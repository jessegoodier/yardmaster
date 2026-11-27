// Board-level notes about model settings that could not be applied (an option the model no longer offers).
// Kept in memory: each start of a run re-checks its role, so a lost warning comes back with the next start.
// shortcut: not persisted, so a restart hides a warning until the next run of that role.
const warnings = new Map<string, Map<string, string>>();

/** Sets (or, with null, clears) the warning of a board's role. Returns whether anything changed. */
export function setModelWarning(boardId: string, role: string, message: string | null): boolean {
  const board = warnings.get(boardId) ?? new Map<string, string>();
  const before = board.get(role) ?? null;
  if (before === message) return false;
  if (message) board.set(role, message);
  else board.delete(role);
  warnings.set(boardId, board);
  return true;
}

export function clearModelWarnings(boardId: string): void {
  warnings.delete(boardId);
}

export function modelWarningsOf(boardId: string): string[] {
  return [...(warnings.get(boardId)?.values() ?? [])];
}
