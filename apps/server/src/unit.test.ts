import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { meetsMinT3Version, RESULT_KINDS } from '@yardmaster/shared';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { defaultResultKind, OutputSchemaFiles, outputJsonSchema, T3_MAX_SCHEMA_CHARS, withoutPatterns } from './engine/outputSchemas.ts';
import { parseImplementResult, parsePlanResult, parseReviewResult } from './engine/results.ts';
import { hasFencedResult, PromptStore, renderTemplate, stripFencedResult, TEMPLATE_NAMES } from './engine/prompts.ts';
import { splitFakeResult } from './t3/FakeT3Client.ts';
import { buildArgs, findOnPath, parseT3Cmd, resolveLauncher, SAFE_ARG, type Launcher } from './t3/launcher.ts';
import { parseStartOutput } from './t3/CliT3Client.ts';
import { normalizeModelCatalog, normalizeRunOutputs, normalizeSummary, prUrlOf, prStateOf, resolveModelSelection } from './t3/T3Client.ts';
import { isHealthy } from './t3/health.ts';
import { parseNumstat } from './git/git.ts';
import { slugify, taskBranchName } from './util.ts';

const sub = (value: unknown) => ({ value });

describe('submitted results (spec §9.1)', () => {
  it('reports a run that submitted nothing', () => {
    const r = parseImplementResult(null);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.missing).toBe(true);
      expect(r.raw).toBeNull();
    }
  });

  it('validates with zod and applies defaults and transforms', () => {
    const r = parseImplementResult(sub({ status: 'done', summary: 's' }));
    expect(r.ok && r.value.changes).toEqual([]);
    expect(r.ok && r.value.tldr).toBeUndefined(); // optional: older results have none
    expect(r.ok && r.raw).toBe('{"status":"done","summary":"s"}');
    const withTldr = parseImplementResult(sub({ status: 'done', tldr: 'Short.', summary: 's' }));
    expect(withTldr.ok && withTldr.value.tldr).toBe('Short.');
    const bad = parseReviewResult(sub({ verdict: 'maybe', summary: 's' }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.missing).toBe(false);
    const scored = parseReviewResult(sub({ verdict: 'pass', summary: 's', humanReview: { score: 3.6, reason: 'docs' } }));
    expect(scored.ok && scored.value.humanReview).toEqual({ score: 4, reason: 'docs' });
    // A malformed score is dropped (the task then goes to the human); it never fails the review.
    for (const humanReview of [{ score: 11 }, { score: 'low' }, 7]) {
      const r = parseReviewResult(sub({ verdict: 'pass', summary: 's', humanReview }));
      expect(r.ok && r.value.humanReview, JSON.stringify(humanReview)).toBeUndefined();
    }
    // Refinements JSON Schema can't express still fail here, and go back to the agent as corrections.
    const plan = parsePlanResult(sub({ summary: 's', tasks: [{ key: 'T1', title: 'Do it', description: 'd', acceptanceCriteria: ['a'], complexity: 'small', category: 'feature', dependsOn: ['T2'] }] }));
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.errors.join()).toMatch(/unknown key T2/);
  });

  it('gives every run kind the result it returns', () => {
    expect(defaultResultKind('implement')).toBe('implement');
    expect(defaultResultKind('fix')).toBe('implement');
    expect(defaultResultKind('options')).toBe('implement');
    expect(defaultResultKind('security')).toBe('audit');
    expect(defaultResultKind('spec')).toBe('spec');
    expect(defaultResultKind('insight')).toBeNull();
  });
});

describe('output schemas for T3 (--output-schema)', () => {
  it('converts every result schema to JSON Schema within T3s size limit', () => {
    for (const kind of RESULT_KINDS) {
      const schema = outputJsonSchema(kind);
      expect(schema.type, kind).toBe('object');
      expect(JSON.stringify(schema).length, kind).toBeLessThan(T3_MAX_SCHEMA_CHARS);
    }
    // Fields with defaults are optional for the agent (io: 'input').
    const implement = outputJsonSchema('implement') as { required?: string[] };
    expect(implement.required).toContain('status');
    expect(implement.required).not.toContain('changes');
  });

  it('leaves out regex patterns, which T3 refuses, but keeps properties named like keywords', () => {
    for (const kind of RESULT_KINDS) expect(JSON.stringify(outputJsonSchema(kind)), kind).not.toMatch(/"pattern":"/);
    expect(withoutPatterns({ type: 'object', properties: { pattern: { type: 'string', pattern: '^a' } } })).toEqual({ type: 'object', properties: { pattern: { type: 'string' } } });
  });

  // T3 compiles output schemas with Effect (runOutput.ts). Point T3_EFFECT_DIR at a folder holding
  // T3's effect package (e.g. the t3code checkout after `pnpm install`) to check them the same way.
  const effectDir = process.env.T3_EFFECT_DIR ?? path.resolve(import.meta.dirname, '../../../../t3code/node_modules');
  it.skipIf(!fs.existsSync(path.join(effectDir, 'effect', 'package.json')))('compiles with the JSON Schema reader T3 uses', async () => {
    const load = (m: string) => import(pathToFileURL(createRequire(path.join(effectDir, 'x.js')).resolve(m)).href);
    const JsonSchema = await load('effect/JsonSchema');
    const SchemaRepresentation = await load('effect/SchemaRepresentation');
    for (const kind of RESULT_KINDS) {
      expect(() => SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(outputJsonSchema(kind))), kind).not.toThrow();
    }
  });

  it('writes the schema files once and leaves unchanged files alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ym-schemas-'));
    const files = new OutputSchemaFiles(dir);
    const file = files.path('review');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(outputJsonSchema('review'));
    const mtime = fs.statSync(file).mtimeMs;
    expect(new OutputSchemaFiles(dir).path('review')).toBe(file);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('prompt overrides written for the fenced result block', () => {
  const old = [
    '## Output',
    'End your final message with exactly one block:',
    '',
    '```yardmaster-result',
    '{ "status": "done | blocked" }',
    '```',
    'Leave out `options` unless status is `options`.',
  ].join('\n');

  it('are detected and stripped of the block', () => {
    expect(hasFencedResult(old)).toBe(true);
    const out = stripFencedResult(old);
    expect(out).not.toMatch(/yardmaster-result|exactly one block/);
    expect(out).toContain('Leave out `options` unless status is `options`.');
    expect(out).toContain('t3_submit_output');
    expect(stripFencedResult('## Output\nSubmit it.')).toBe('## Output\nSubmit it.');
  });

  it('are listed as outdated, and rendered without the block', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ym-prompts-'));
    fs.writeFileSync(path.join(dir, 'review.md'), old);
    fs.writeFileSync(path.join(dir, 'fix.md'), 'Fix it, then submit your result.');
    const store = new PromptStore(dir);
    expect(store.outdated()).toEqual(['review']);
    expect(store.render('review', {})).not.toContain('yardmaster-result');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('the fake agent', () => {
  it('submits a fenced result block from a scripted reply and keeps the prose', () => {
    expect(splitFakeResult('Done.\n\n```yardmaster-result\n{"a":1}\n```')).toEqual({ prose: 'Done.', result: { value: { a: 1 } } });
    expect(splitFakeResult('Done.')).toEqual({ prose: 'Done.' });
    // T3 turns down text that isn't JSON, so nothing is submitted.
    expect(splitFakeResult('x\n```yardmaster-result\n{ "a": \n```')).toEqual({ prose: 'x' });
  });
});

describe('prompt rendering', () => {
  const store = new PromptStore(null);

  it('loads every template', () => {
    for (const name of TEMPLATE_NAMES) expect(store.load(name).length).toBeGreaterThan(10);
  });

  it('does not HTML-escape and renders sections', () => {
    const out = renderTemplate('{{a}} {{#list}}- {{.}}\n{{/list}}{{^list}}none{{/list}}', { a: '<b>&"', list: ['x', 'y'] });
    expect(out).toBe('<b>&" - x\n- y\n');
  });

  it('renders the implementer prompt with the result contract', () => {
    const out = store.render('implement', {
      num: 7,
      boardName: 'B',
      branch: 'yardmaster/b/7-x',
      baseBranch: 'main',
      title: 'Add <thing>',
      description: 'desc',
      acceptanceCriteria: ['one', 'two'],
      boardBrief: 'brief',
      deps: [{ num: 3, title: 'Dep', summary: 'did stuff' }],
    });
    expect(out).toContain('task #7 of the board "B"');
    expect(out).toContain('## Task: Add <thing>');
    expect(out).toContain('- one\n- two');
    expect(out).toContain('- #3 Dep: did stuff');
    expect(out).toContain('t3_submit_output');
    expect(out).not.toContain('yardmaster-result');
    expect(out).not.toMatch(/\n{3,}/);
  });

  it('omits the question rule when askQuestions is off', () => {
    const view = { baseBranch: 'main', maxTasks: 5, boardBrief: '', prompt: 'goal', extraGuidance: '' };
    expect(store.render('planner', { ...view, askQuestions: true })).toContain('clarifying questions');
    expect(store.render('planner', { ...view, askQuestions: false })).not.toContain('clarifying questions');
    expect(store.render('planner', { ...view, askQuestions: false })).not.toContain('Extra guidance');
  });

  it('renders fix findings', () => {
    const out = store.render('fix', { num: 2, round: 1, findings: [{ severity: 'major', file: 'a.ts', line: 3, title: 'Bug', detail: 'bad', suggestion: 'fix' }, { severity: 'minor', file: 'b.ts', line: null, title: 'Nit', detail: 'meh', suggestion: null }] });
    expect(out).toContain('- [major] a.ts:3: Bug');
    expect(out).toContain('- [minor] b.ts: Nit');
    expect(out).toContain('Suggested: fix');
  });
});

describe('branch names', () => {
  it('slugifies titles', () => {
    expect(slugify('Add OAuth callback (Google)!')).toBe('add-oauth-callback-google');
    expect(slugify('Ünïcödé — test')).toBe('unicode-test');
    expect(slugify('***')).toBe('task');
    expect(slugify('a'.repeat(60)).length).toBe(40);
  });

  it('builds board branch names with retry suffix', () => {
    expect(taskBranchName('my-app', 4, 'Add OAuth callback')).toBe('yardmaster/my-app/4-add-oauth-callback');
    expect(taskBranchName('my-app', 4, 'Add OAuth callback', 2)).toBe('yardmaster/my-app/4-add-oauth-callback-r2');
  });
});

describe('t3.cmd launcher parsing', () => {
  const fixture = [
    '@echo off',
    'rem Written by T3 Code: runs the desktop app\'s bundled t3 CLI.',
    'setlocal EnableExtensions DisableDelayedExpansion',
    'set "T3CODE_CLI_PATH=C:\\Users\\me\\.t3\\bin\\t3.cmd"',
    'if not defined T3CODE_HOME set "T3CODE_HOME=C:\\Users\\me\\.t3"',
    'set "ELECTRON_RUN_AS_NODE=1"',
    'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"',
    'if exist "C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe" goto run',
    'echo T3 Code has moved or been removed. Open the app once to update this command. 1>&2',
    'exit /b 127',
    ':run',
    '"C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe" "C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\resources\\server.asar\\apps\\server\\dist\\bin.mjs" %*',
    'set "t3_exit=%ERRORLEVEL%"',
    'exit /b %t3_exit%',
  ].join('\r\n');

  it('extracts exe, entry and env', () => {
    const p = parseT3Cmd(fixture)!;
    expect(p.exe).toBe('C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe');
    expect(p.entry).toMatch(/server\.asar\\apps\\server\\dist\\bin\.mjs$/);
    expect(p.env).toMatchObject({ T3CODE_CLI_PATH: 'C:\\Users\\me\\.t3\\bin\\t3.cmd', ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1' });
    expect(p.defaultEnv).toEqual({ T3CODE_HOME: 'C:\\Users\\me\\.t3' });
  });

  it('returns null for unknown shapes', () => {
    expect(parseT3Cmd('@echo off\nnode cli.js %*')).toBeNull();
  });

  it('cmd fallback only passes allow-listed args', () => {
    const l: Launcher = { kind: 'cmd', command: 'cmd.exe', prefixArgs: [], env: {}, cliPath: 'C:\\t3\\t3.cmd' };
    expect(buildArgs(l, ['thread', 'show', 'mcp:abc-1', '--json'])).toEqual(['/d', '/s', '/c', '"C:\\t3\\t3.cmd thread show mcp:abc-1 --json"']);
    expect(buildArgs(l, ['--project', 'C:\\My Repo'])[3]).toBe('"C:\\t3\\t3.cmd --project "C:\\My Repo""');
    expect(() => buildArgs(l, ['--title', '#1 foo & calc'])).toThrow();
    expect(SAFE_ARG.test('a|b')).toBe(false);
    expect(SAFE_ARG.test('%PATH%')).toBe(false);
  });

  it('direct mode passes args through untouched', () => {
    const l: Launcher = { kind: 'direct', command: 'x.exe', prefixArgs: ['bin.mjs'], env: {}, cliPath: 't3.cmd' };
    expect(buildArgs(l, ['--title', '#1 a & b'])).toEqual(['bin.mjs', '--title', '#1 a & b']);
  });
});

describe.skipIf(process.platform === 'win32')('t3 launcher on macOS and Linux', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ym-launcher-')));
  const exe = (p: string) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '#!/bin/sh\n', { mode: 0o755 });
    return p;
  };
  const t3Home = path.join(tmp, '.t3');
  const bundled = exe(path.join(t3Home, 'bin', 't3'));
  const onPath = exe(path.join(tmp, 'local-bin', 't3'));
  fs.writeFileSync(path.join(tmp, 'plain-bin-t3'), 'not executable', { mode: 0o644 });

  it('takes t3 from PATH first', () => {
    const pathEnv = [path.join(tmp, 'missing'), path.dirname(onPath)].join(path.delimiter);
    expect(findOnPath('t3', pathEnv)).toBe(onPath);
    expect(resolveLauncher({ t3Home, pathEnv })).toMatchObject({ kind: 'direct', command: onPath, cliPath: onPath, prefixArgs: [] });
  });

  it('falls back to the launcher in ~/.t3/bin when PATH lacks t3 (apps started outside a login shell)', () => {
    expect(resolveLauncher({ t3Home, pathEnv: '/usr/bin:/bin' })).toMatchObject({ kind: 'direct', command: bundled });
  });

  it('reports a missing CLI instead of claiming it was found', () => {
    expect(() => resolveLauncher({ t3Home: path.join(tmp, 'nope'), pathEnv: '/usr/bin:/bin' })).toThrow(/not found on PATH or at/);
    expect(() => resolveLauncher({ t3Home, cliPath: path.join(tmp, 'plain-bin-t3'), pathEnv: '' })).toThrow(/not found at/);
  });

  it('uses an explicit CLI path from Settings as given', () => {
    expect(resolveLauncher({ t3Home, cliPath: onPath, pathEnv: '' }).command).toBe(onPath);
  });
});

describe('CLI output parsing (docs/t3-cli-notes.md)', () => {
  it('parses thread start output', () => {
    expect(parseStartOutput({ threadId: 'mcp:1', projectId: 'p', runId: 'run:thread:mcp%3A1:ordinal:1' })).toEqual({ threadId: 'mcp:1', runId: 'run:thread:mcp%3A1:ordinal:1', link: undefined });
    expect(() => parseStartOutput({})).toThrow();
  });

  it('reads PR urls and states leniently', () => {
    expect(prUrlOf({ linkedPullRequest: null, pullRequests: [{ url: 'https://x/pull/1', state: 'OPEN' }] })).toBe('https://x/pull/1');
    expect(prStateOf({ linkedPullRequest: { url: 'u', state: 'MERGED' }, pullRequests: [] })).toBe('merged');
    expect(prStateOf({ linkedPullRequest: null, pullRequests: [] })).toBeNull();
  });
});

describe('T3 0.1.13 surfaces', () => {
  it('compares T3 versions against the minimum, counting pre-releases as their base version', () => {
    expect(meetsMinT3Version('0.1.13')).toBe(true);
    expect(meetsMinT3Version('v0.1.14-nightly.20261127.5332')).toBe(true);
    expect(meetsMinT3Version('0.1.13-nightly.20261125.5245')).toBe(true);
    expect(meetsMinT3Version('0.2.0')).toBe(true);
    expect(meetsMinT3Version('1.0.0-preview.1')).toBe(true);
    expect(meetsMinT3Version('0.1.12')).toBe(false);
    expect(meetsMinT3Version('0.1.8-nightly.20261104.4165')).toBe(false);
    expect(meetsMinT3Version('0.0.99')).toBe(false);
    expect(meetsMinT3Version('fake')).toBeNull();
    expect(isHealthy({ cliFound: true, serverReachable: true })).toBe(true);
    expect(isHealthy({ cliFound: true, serverReachable: true, versionOk: true })).toBe(true);
    expect(isHealthy({ cliFound: true, serverReachable: true, versionOk: false })).toBe(false);
  });

  it('reads submitted results out of a thread projection, oldest run first', () => {
    const projection = {
      thread: { id: 't1' },
      runs: [
        { id: 'run:2', ordinal: 2, status: 'completed', output: { value: { status: 'done' }, submittedAt: '2026-11-27T10:00:00.000Z' } },
        { id: 'run:1', ordinal: 1, status: 'completed', output: { value: null, submittedAt: '2026-11-27T09:00:00.000Z' } },
        { id: 'run:3', ordinal: 3, status: 'completed', outputSchema: { type: 'object' } },
        null,
      ],
      messages: [{ text: 'ignored' }],
    };
    expect(normalizeRunOutputs(projection)).toEqual([
      { runId: 'run:1', value: null, submittedAt: '2026-11-27T09:00:00.000Z' },
      { runId: 'run:2', value: { status: 'done' }, submittedAt: '2026-11-27T10:00:00.000Z' },
    ]);
    expect(normalizeRunOutputs(null)).toEqual([]);
  });

  it('reads background work and thread-wait state from thread list items', () => {
    const t = normalizeSummary({
      threadId: 't1',
      pendingBackgroundTasks: [{ taskId: 'bg1', kind: 'subagent', description: ' tests ', awaited: true }, { kind: 'command' }],
      blockedOnThreadWait: true,
      openPullRequestCount: 2,
    });
    expect(t.pendingBackgroundTasks).toEqual([{ taskId: 'bg1', kind: 'subagent', description: 'tests', awaited: true }]);
    expect(t.blockedOnThreadWait).toBe(true);
    expect(t.openPullRequestCount).toBe(2);
    const old = normalizeSummary({ threadId: 't2' });
    expect(old.pendingBackgroundTasks).toBeUndefined();
    expect(old.blockedOnThreadWait).toBeUndefined();
  });
});

describe('T3 model catalog (server.getConfig)', () => {
  // Trimmed from a real T3 0.1.8 config.
  const config = {
    providers: [
      { instanceId: 'codex', displayName: 'Codex', enabled: false, status: 'disabled', models: [] },
      {
        instanceId: 'claudeAgent',
        displayName: 'Claude',
        enabled: true,
        status: 'ready',
        models: [
          { slug: 'claude-opus-5-5', name: 'Claude Opus 5.5', isDefault: true },
          {
            slug: 'claude-sonnet-5-5',
            name: 'Claude Sonnet 5.5',
            capabilities: {
              optionDescriptors: [
                { id: 'effort', label: 'Reasoning', type: 'select', options: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High', isDefault: true, description: 'Slower' }] },
                { id: 'fastMode', label: 'Fast Mode', type: 'boolean' },
                { id: 'future', label: 'Some new kind', type: 'slider' },
              ],
            },
          },
          { slug: 'claude-opus-4-8', name: 'Claude Opus 4.8', isLegacy: true },
          { name: 'no slug' },
        ],
      },
      { instanceId: 'pi', displayName: 'Pi', enabled: true, status: 'error', models: [{ slug: 'default', name: 'Pi default' }] },
    ],
    settings: {
      defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
      providerModelPreferences: { claudeAgent: { hiddenModels: ['claude-opus-4-8'], modelOrder: ['claude-sonnet-5-5'] } },
    },
  };
  const catalog = normalizeModelCatalog(config);

  it('keeps enabled providers, flags hidden models and applies the model order', () => {
    expect(catalog.defaultProvider).toBe('claudeAgent');
    expect(catalog.providers.map((p) => p.id)).toEqual(['claudeAgent', 'pi']);
    expect(catalog.providers[0]!.models).toEqual([
      {
        slug: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        isDefault: false,
        hidden: false,
        options: [
          {
            id: 'effort',
            label: 'Reasoning',
            type: 'select',
            choices: [
              { id: 'low', label: 'Low', isDefault: false },
              { id: 'high', label: 'High', description: 'Slower', isDefault: true },
            ],
          },
          { id: 'fastMode', label: 'Fast Mode', type: 'boolean', choices: [] },
        ],
      },
      { slug: 'claude-opus-5-5', name: 'Claude Opus 5.5', isDefault: true, hidden: false, options: [] },
      { slug: 'claude-opus-4-8', name: 'Claude Opus 4.8', isDefault: false, hidden: true, options: [] },
    ]);
    expect(normalizeModelCatalog(null)).toEqual({ defaultProvider: null, providers: [] });
  });

  it('fills in the half of --provider/--model that is missing', () => {
    expect(resolveModelSelection(catalog, null, null)).toBeNull();
    expect(resolveModelSelection(catalog, 'x', 'y')).toEqual({ provider: 'x', model: 'y' });
    expect(resolveModelSelection(catalog, null, 'claude-sonnet-5-5')).toEqual({ provider: 'claudeAgent', model: 'claude-sonnet-5-5' });
    expect(resolveModelSelection(catalog, null, 'claude-opus-4-8')).toEqual({ provider: 'claudeAgent', model: 'claude-opus-4-8' });
    expect(resolveModelSelection(catalog, null, 'default')).toEqual({ provider: 'pi', model: 'default' });
    expect(resolveModelSelection(catalog, 'claudeAgent', null)).toEqual({ provider: 'claudeAgent', model: 'claude-opus-5-5' });
    expect(resolveModelSelection(catalog, 'pi', null)).toEqual({ provider: 'pi', model: 'default' });
    expect(() => resolveModelSelection(catalog, null, 'gpt-5.5')).toThrow(/no provider enabled in T3 offers/);
    expect(() => resolveModelSelection(catalog, 'codex', null)).toThrow(/not enabled/);
  });
});

describe('numstat parsing', () => {
  it('parses text and binary rows', () => {
    expect(parseNumstat('10\t2\tsrc/a.ts\n-\t-\timg.png\n')).toEqual([
      { path: 'src/a.ts', added: 10, removed: 2, binary: false },
      { path: 'img.png', added: 0, removed: 0, binary: true },
    ]);
  });
});
