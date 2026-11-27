// Why a run ended badly, sorted from the error text T3 reports (`thread show`'s `error`).
// The wording comes from T3's own messages: Claude "usage limit reached … resets in 2h 15m", Codex
// "usage limit … try again at 3:37 PM.", "Workspace preparation failed", "Setup script exited with 1".
import type { RunErrorKind } from '@yardmaster/shared';

// Order matters: the first rule that matches wins. Workspace goes before crash because git and setup
// script failures also say "exited with", and usage limit goes before auth because 429 text can mention keys.
const RULES: Array<[RunErrorKind, RegExp]> = [
  // `\bworktree\b`, not `worktree`: thread paths contain ".../worktrees/..." and must not count.
  ['workspace', /workspace[_ ]preparation|\bworktree\b|invalid (?:reference|branch|ref)\b|not a valid (?:branch|ref)|setup script/i],
  ['usage_limit', /usage limit|rate[ _-]?limit|quota|\b429\b|try again at|limit resets/i],
  ['auth', /\bsign[ -]?in\b|\blog[ -]?in\b|unauthori[sz]ed|\b401\b|expired token|token (?:has )?expired|not authenticated|authentication (?:failed|required|error)/i],
  ['provider_crash', /crash|exited with|ECONNRESET|\bpanic|rust failure|segfault|killed by signal/i],
];

/** A cancelled run was stopped on purpose, so whatever its text says it is not a limit or a crash. */
export function classifyRunError(text: string | null, threadStatus: string): RunErrorKind {
  if (!text || threadStatus === 'cancelled') return 'other';
  return RULES.find(([, re]) => re.test(text))?.[0] ?? 'other';
}

/** "resets at 3:37 PM" or "resets in 2h 15m" when the text says when a usage limit lifts. */
export function resetHint(text: string): string | null {
  const at = /try again at ((?:[A-Z][a-z]{2} \d{1,2}(?:st|nd|rd|th), \d{4} )?\d{1,2}:\d{2} [AP]M)/i.exec(text);
  if (at) return `resets at ${at[1]}`;
  const inn = /resets? in (\d+h(?: \d+m)?|\d+m)\b/i.exec(text);
  return inn ? `resets in ${inn[1]}` : null;
}

export const WORKSPACE_HINT = 'Check the base branch and the repo state.';

/** What the user reads in the notification for a run that stopped on a usage limit or sign-in problem. */
export function pauseNotice(kind: 'usage_limit' | 'auth', text: string, provider: string | null): { title: string; body: string } {
  if (kind === 'auth') {
    return { title: `Sign in to ${provider ?? 'the provider'} in T3; auto-run paused`, body: 'Turn auto-run back on and resume the task once you are signed in.' };
  }
  const reset = resetHint(text);
  return {
    title: `Usage limit reached${reset ? ` (${reset})` : ''}; auto-run paused`,
    body: 'Turn auto-run back on and resume the task when the limit has lifted.',
  };
}
