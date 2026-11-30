// Prompt template loading and rendering (spec §9). Templates live in apps/server/prompts/*.md;
// files in <dataDir>/prompts/*.md override them. `{{> name}}` includes another template.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Mustache from 'mustache';

export const TEMPLATE_NAMES = [
  'planner',
  'plan-correction',
  'plan-refine',
  /** Shared by planner and spec-plan: how to cut tasks, and the result block. */
  'plan-rules',
  'plan-output',
  'spec',
  'spec-refine',
  'spec-plan',
  'implement',
  'review',
  'fix',
  'changes',
  'design',
  'followup',
  'resume',
  'rebase',
  'pr',
  'run-fix',
  'insight',
  'ideas',
  'ideas-correction',
  'marketing',
  'import',
  'import-correction',
  'security-audit',
  'security-audit-correction',
  'knowledge',
  'knowledge-correction',
  /** Sent once when a run ends without submitting its result through `t3_submit_output`. */
  'output-missing',
] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];

export function builtinPromptsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '../../prompts'), path.resolve(here, '../prompts')];
  return candidates.find((p) => fs.existsSync(path.join(p, 'planner.md'))) ?? candidates[0]!;
}

export class PromptStore {
  constructor(
    private readonly overrideDir: string | null,
    private readonly builtinDir = builtinPromptsDir(),
  ) {}

  /** Template names that have an override file. */
  overridden(): string[] {
    if (!this.overrideDir) return [];
    return TEMPLATE_NAMES.filter((n) => fs.existsSync(path.join(this.overrideDir!, `${n}.md`)));
  }

  /**
   * Overrides written for the old fenced result block (```yardmaster-result). Agents now submit
   * results through `t3_submit_output`, so those instructions would contradict what T3 adds.
   */
  outdated(): string[] {
    return this.overridden().filter((n) => hasFencedResult(fs.readFileSync(path.join(this.overrideDir!, `${n}.md`), 'utf8')));
  }

  load(name: TemplateName): string {
    if (this.overrideDir) {
      const o = path.join(this.overrideDir, `${name}.md`);
      if (fs.existsSync(o)) return stripFencedResult(lf(fs.readFileSync(o, 'utf8')));
    }
    return lf(fs.readFileSync(path.join(this.builtinDir, `${name}.md`), 'utf8'));
  }

  render(name: TemplateName, view: Record<string, unknown>): string {
    return renderTemplate(this.load(name), view, (partial) =>
      (TEMPLATE_NAMES as readonly string[]).includes(partial) ? this.load(partial as TemplateName) : undefined,
    );
  }
}

/** Templates are sent with LF line ends, whatever git (core.autocrlf) or an editor wrote. */
const lf = (s: string) => s.replace(/\r\n?/g, '\n');

// t3board-result: the name before the rename.
const FENCED_RESULT_RE = /(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*(?:yardmaster|t3board)-result[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*\2[ \t]*(?=\r?\n|$)/gi;
/** The line that introduced the block, e.g. "End your final message with exactly one block:". */
const BLOCK_INTRO_RE = /^[^\n]*\b(?:end|finish)\b[^\n]*\bblock\b[^\n]*:[ \t]*\r?$\n?/gim;
const FENCED_MENTION_RE = /(?:yardmaster|t3board)-result/i;

export function hasFencedResult(template: string): boolean {
  return FENCED_MENTION_RE.test(template);
}

/**
 * Removes an old fenced result example and the "End your final message with … block:" line before it,
 * and points the agent at `t3_submit_output` instead. Best effort: Settings flags such overrides too.
 */
export function stripFencedResult(template: string): string {
  if (!hasFencedResult(template)) return template;
  const out = template.replace(FENCED_RESULT_RE, '$1');
  if (out === template) return template;
  return `${out.replace(BLOCK_INTRO_RE, '').trimEnd()}\n\nWhen you're done, submit your result with \`t3_submit_output\`.\n`;
}

/** Mustache without HTML escaping; collapses runs of 3+ blank lines left by empty sections. */
export function renderTemplate(
  template: string,
  view: Record<string, unknown>,
  partials: (name: string) => string | undefined = () => undefined,
): string {
  const out = Mustache.render(template, view, partials, { escape: (s: string) => s });
  return out.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
