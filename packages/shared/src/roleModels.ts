// Board model settings per role (spec §9.3): which role a run has, and the board's effective settings.
import type { RoleModelSetting, RoleModels } from './contracts.ts';
import type { ModelRole, RunKind, ThreadRole } from './enums.ts';

export const ROLE_LABELS: Record<ModelRole, string> = {
  planner: 'Planner',
  implementer: 'Implementer',
  reviewer: 'Reviewer',
  fixer: 'Fixer',
  other: 'Other agents',
};

/** What each role runs, shown under its name in the settings. */
export const ROLE_HINTS: Record<ModelRole, string> = {
  planner: 'Specs and plans',
  implementer: 'Building tasks, design rounds, changes, follow-ups, rebases and PRs',
  reviewer: 'AI reviews',
  fixer: 'Fixing review findings',
  other: 'Imports, ideas, security audits, knowledge builds and insights',
};

/** The role a run belongs to. `kind` only matters on the task thread, where fix runs are the fixer's. */
export function modelRoleOf(threadRole: ThreadRole, kind?: RunKind | null): ModelRole {
  if (threadRole === 'plan') return 'planner';
  if (threadRole === 'review') return 'reviewer';
  if (threadRole === 'task') return kind === 'fix' ? 'fixer' : 'implementer';
  return 'other';
}

export const EMPTY_ROLE_SETTING: RoleModelSetting = { provider: null, model: null, options: {} };

/**
 * The board's role settings. A board that never saved any (`roleModels` null) gets them from the older
 * columns, so it keeps running as before: its planner model also served the other agents, which read the
 * code the way the planner does. The board default (`defaultProvider`, `defaultModel`) stays the fallback
 * for every role.
 */
export function effectiveRoleModels(b: {
  roleModels: RoleModels | null;
  plannerModel: string | null;
  reviewerModel: string | null;
}): RoleModels {
  if (b.roleModels) return b.roleModels;
  const only = (model: string | null): RoleModelSetting | undefined => (model ? { provider: null, model, options: {} } : undefined);
  const roles: RoleModels['roles'] = {};
  const set = (role: ModelRole, s: RoleModelSetting | undefined) => {
    if (s) roles[role] = s;
  };
  set('planner', only(b.plannerModel));
  set('other', only(b.plannerModel));
  set('reviewer', only(b.reviewerModel));
  return { roles, escalation: null };
}
