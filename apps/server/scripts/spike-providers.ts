// Checks that a provider returns results through `t3_submit_output` (`--output-schema`, T3 0.1.13+).
// Spends real agent turns. Usage (from apps/server):
//   pnpm spike:providers --provider <id> [--provider <id> …] [--model <slug>] [--schema implement|review|both] [--keep]
// `--model` applies to every provider given; without it each uses its default model. Provider ids are what
// `server.getConfig` lists (`--list` prints them and exits). Each run starts one thread in the root of a
// scratch repo under the temp folder, waits for it, and reads the output from T3's thread projection.
// The scratch project and its threads are removed at the end unless `--keep`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { ResultKind } from '@yardmaster/shared';
import { execa } from 'execa';
import { OutputSchemaFiles, RESULT_SCHEMAS } from '../src/engine/outputSchemas.ts';
import { CliT3Client } from '../src/t3/CliT3Client.ts';
import { getThreadRuns } from '../src/t3/T3Ws.ts';

const { values: args } = parseArgs({
  options: {
    provider: { type: 'string', multiple: true, default: [] },
    model: { type: 'string' },
    schema: { type: 'string', default: 'both' },
    keep: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
  },
});
const kinds: ResultKind[] = args.schema === 'both' ? ['implement', 'review'] : [args.schema as ResultKind];
if (!kinds.every((k) => k === 'implement' || k === 'review')) throw new Error('--schema takes implement, review or both');

const t3Home = process.env.T3CODE_HOME ?? path.join(os.homedir(), '.t3');
const client = new CliT3Client({ t3Home });
const RUNNING = ['preparing', 'queued', 'starting', 'running'];
const TIMEOUT_MS = 10 * 60_000;

const PROMPTS: Record<'implement' | 'review', string> = {
  implement: 'This is an automated integration check. Do not edit any files. Submit your result: status "done", summary "provider check ok".',
  review: [
    'This is an automated integration check of a code review. Review the last commit of this repo (`git show HEAD`):',
    'it adds a README. Do not edit any files. Submit your verdict: "pass", summary "provider check ok", no findings,',
    'humanReview score 1.',
  ].join(' '),
};

interface Line {
  provider: string;
  model: string;
  kind: ResultKind;
  result: 'valid' | 'invalid' | 'missing' | 'skipped' | 'error';
  detail: string;
}

async function waitFinished(threadId: string) {
  const t0 = Date.now();
  for (;;) {
    const show = await client.show(threadId, { messages: 0 });
    if (show.thread.latestRunId && !RUNNING.includes(show.thread.status)) return show;
    if (Date.now() - t0 > TIMEOUT_MS) throw new Error(`timed out after ${TIMEOUT_MS / 60_000} min (status ${show.thread.status})`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

/** The thread's runs straight from `orchestration.getThreadProjection`, with a session of its own. */
async function projectionRuns(threadId: string): Promise<Array<Record<string, unknown>>> {
  const issued = JSON.parse(await client.execRaw(['auth', 'session', 'issue', '--scope', 'orchestration:read', '--ttl', '5m', '--label', 'Yardmaster provider check', '--json']));
  try {
    const runtime = JSON.parse(fs.readFileSync(path.join(t3Home, 'userdata', 'server-runtime.json'), 'utf8')) as { origin: string };
    return (await getThreadRuns({ origin: runtime.origin, token: issued.token, threadId })).runs as Array<Record<string, unknown>>;
  } finally {
    await client.execRaw(['auth', 'session', 'revoke', issued.sessionId]).catch(() => undefined);
  }
}

async function check(repo: string, schemas: OutputSchemaFiles, providerId: string, model: string, kind: 'implement' | 'review'): Promise<Line> {
  const line = { provider: providerId, model, kind };
  const start = await client.startThread({
    project: repo,
    title: `Yardmaster provider check ${providerId} ${kind}`,
    message: PROMPTS[kind],
    provider: providerId,
    model,
    outputSchemaPath: schemas.path(kind),
  });
  const show = await waitFinished(start.threadId);
  const runs = await projectionRuns(start.threadId);
  const last = runs.at(-1);
  const output = last?.output as { value?: unknown } | undefined;
  if (!output || !('value' in output)) {
    const why = [`run ${String(last?.status ?? show.thread.status)}`, show.error].filter(Boolean).join(': ');
    return { ...line, result: 'missing', detail: why };
  }
  const parsed = RESULT_SCHEMAS[kind].safeParse(output.value);
  if (!parsed.success) return { ...line, result: 'invalid', detail: parsed.error.message.replace(/\s+/g, ' ') };
  return { ...line, result: 'valid', detail: JSON.stringify(output.value).slice(0, 120) };
}

async function makeRepo(): Promise<string> {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yardmaster-provider-check-')));
  await execa('git', ['init', '-b', 'main', repo]);
  fs.writeFileSync(path.join(repo, 'README.md'), '# yardmaster provider check\n');
  await execa('git', ['-C', repo, 'add', '.']);
  await execa('git', ['-C', repo, '-c', 'user.name=yardmaster', '-c', 'user.email=yardmaster@localhost', 'commit', '-m', 'Add README']);
  await client.execRaw(['project', 'add', repo]);
  return repo;
}

/** Removes the scratch project (with its threads), any worktrees of it, the repo and T3's empty worktree folder. */
async function cleanup(repo: string) {
  const out = await client.execRaw(['project', 'remove', '--force', repo]).catch((e) => `ERR ${e}`);
  if (out.startsWith('ERR')) console.warn(`could not remove the T3 project ${repo}: ${out}`);
  const worktrees = (await execa('git', ['-C', repo, 'worktree', 'list', '--porcelain'])).stdout
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length))
    .filter((p) => p !== repo);
  for (const wt of worktrees) await execa('git', ['-C', repo, 'worktree', 'remove', '--force', wt]).catch(() => undefined);
  fs.rmSync(repo, { recursive: true, force: true });
  // T3 makes `<T3 home>/worktrees/<repo name>` for the project and leaves it behind, empty.
  const t3Dir = path.join(t3Home, 'worktrees', path.basename(repo));
  if (fs.existsSync(t3Dir) && !fs.readdirSync(t3Dir).length) fs.rmdirSync(t3Dir);
}

async function main() {
  const health = await client.health();
  if (!health.serverReachable) throw new Error(health.error ?? 'T3 is not reachable');
  const catalog = await client.modelCatalog();
  if (args.list || !args.provider.length) {
    for (const p of catalog.providers) console.log(`${p.id}\t${p.name}\t${p.status}\t${p.models.find((m) => m.isDefault)?.slug ?? p.models[0]?.slug ?? '-'}`);
    if (!args.list) console.log('\npass --provider <id> to run the check');
    return;
  }
  console.log(`T3 ${health.version}, ${new Date().toISOString().slice(0, 10)}`);

  const lines: Line[] = [];
  const todo: Array<{ id: string; model: string }> = [];
  for (const id of args.provider) {
    const p = catalog.providers.find((x) => x.id === id);
    const model = args.model ?? p?.models.find((m) => m.isDefault)?.slug ?? p?.models[0]?.slug;
    const skip = !p ? 'not enabled in T3' : p.status !== 'ready' ? `status ${p.status} (not installed or not signed in?)` : !model ? 'no models' : null;
    if (skip) for (const kind of kinds) lines.push({ provider: id, model: model ?? '-', kind, result: 'skipped', detail: skip });
    else todo.push({ id, model: model! });
  }

  const repo = todo.length ? await makeRepo() : null;
  try {
    const schemas = new OutputSchemaFiles(path.join(os.tmpdir(), 'yardmaster-spike-schemas'));
    // One thread per provider and schema, all at once: each waits on its own agent.
    const results = await Promise.all(
      todo.flatMap(({ id, model }) =>
        kinds.map((kind) =>
          check(repo!, schemas, id, model, kind as 'implement' | 'review').catch(
            (err): Line => ({ provider: id, model, kind, result: 'error', detail: String(err?.message ?? err).replace(/\s+/g, ' ') }),
          ),
        ),
      ),
    );
    lines.push(...results);
  } finally {
    if (repo && !args.keep) await cleanup(repo);
    else if (repo) console.log(`kept scratch repo ${repo}`);
  }

  const label: Record<Line['result'], string> = {
    valid: 'submitted and valid',
    invalid: 'submitted but invalid',
    missing: 'missing',
    skipped: 'skipped',
    error: 'error',
  };
  for (const l of lines) console.log(`${l.provider} ${l.model} ${l.kind}: ${label[l.result]}${l.detail ? ` (${l.detail})` : ''}`);
  if (lines.some((l) => l.result !== 'valid' && l.result !== 'skipped')) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => client.dispose());
