// Which provider, model and model options a run gets (spec §9.3), and keeping a task thread on them.
import {
  effectiveRoleModels,
  EMPTY_ROLE_SETTING,
  modelRoleOf,
  ROLE_LABELS,
  type ModelOptionValues,
  type RunKind,
  type T3ModelView,
  type ThreadRole,
} from '@yardmaster/shared';
import { and, asc, desc, eq, isNotNull } from 'drizzle-orm';
import { boards, events, runs, tasks, type BoardRow, type RunLaunch, type RunRow, type TaskRow } from '../db/schema.ts';
import { setModelWarning } from '../db/modelWarnings.ts';
import { childLog } from '../log.ts';
import { resolveModelSelection } from '../t3/T3Client.ts';
import { errorMessage } from '../util.ts';
import { addEvent, emitBoard, type EngineContext } from './context.ts';

const log = childLog('models');

export interface ModelChoice {
  /** Null: T3's project default. */
  provider: string | null;
  model: string | null;
  /** As saved: not yet checked against what the model offers. */
  options: ModelOptionValues;
}

/**
 * The model a run gets. Provider and model, first match wins: the task's own override (task thread only),
 * `o.model` (a model picked for this one plan or audit), the run's role, the board default, then T3's
 * project default (null). A model belongs to the provider it was chosen with, so one picked for another
 * provider is skipped. Options come from the role alone: an override means a different model than the
 * one they were chosen for, so it runs without. A fix run from `escalation.fromFixRound` on adds the
 * escalation options (`o.round` is the fix round, which `runs.round` holds for fix runs).
 */
export function modelFor(
  board: Pick<BoardRow, 'defaultProvider' | 'defaultModel' | 'plannerModel' | 'reviewerModel' | 'roleModels'>,
  task: Pick<TaskRow, 'providerOverride' | 'modelOverride'> | null,
  threadRole: ThreadRole,
  o: { model?: string | null; kind?: RunKind | null; round?: number | null } = {},
): ModelChoice {
  const models = effectiveRoleModels(board);
  const role = modelRoleOf(threadRole, o.kind);
  const s = models.roles[role] ?? EMPTY_ROLE_SETTING;
  const own = task && (role === 'implementer' || role === 'fixer') ? { provider: task.providerOverride, model: task.modelOverride } : null;
  const provider = own?.provider || s.provider || board.defaultProvider;
  const model =
    own?.model ||
    o.model ||
    (provider === (s.provider || board.defaultProvider) ? s.model : null) ||
    (provider === board.defaultProvider ? board.defaultModel : null);
  if (own?.provider || own?.model || o.model) return { provider, model, options: {} };
  const options = { ...s.options };
  const esc = models.escalation;
  if (role === 'fixer' && esc && (o.round ?? 0) >= esc.fromFixRound) Object.assign(options, esc.options);
  return { provider, model, options };
}

/** Keeps the options a model offers: a select option's value must be one of its choices, a boolean option takes a boolean. */
export function fitOptions(wanted: ModelOptionValues, model: Pick<T3ModelView, 'options'> | undefined): { options: ModelOptionValues; dropped: string[] } {
  const options: ModelOptionValues = {};
  const dropped: string[] = [];
  for (const [id, value] of Object.entries(wanted)) {
    const d = model?.options.find((x) => x.id === id);
    const ok = d && (d.type === 'boolean' ? typeof value === 'boolean' : typeof value === 'string' && d.choices.some((c) => c.id === value));
    if (ok) options[id] = value;
    else dropped.push(`${id}=${String(value)}`);
  }
  return { options, dropped };
}

/**
 * The options to start a thread with: the launch's, minus what the resolved model doesn't offer. A drop is
 * logged and shown as a board warning; an unreadable catalog means no options. Never throws.
 */
export async function launchOptions(ctx: EngineContext, run: Pick<RunRow, 'boardId' | 'threadRole' | 'kind'>, launch: RunLaunch): Promise<ModelOptionValues> {
  const role = modelRoleOf(run.threadRole, run.kind);
  const wanted = launch.options ?? {};
  let options: ModelOptionValues = {};
  let warning: string | null = null;
  if (Object.keys(wanted).length) {
    try {
      const sel = await resolveModel(ctx, launch);
      const fit = fitOptions(wanted, sel.entry);
      options = fit.options;
      if (fit.dropped.length) warning = `${ROLE_LABELS[role]}: ${fit.dropped.join(', ')} left out, because ${sel.slug} doesn't offer ${fit.dropped.length > 1 ? 'them' : 'it'}.`;
    } catch (err) {
      warning = `${ROLE_LABELS[role]}: model options left out, because the model list couldn't be read.`;
      log.warn({ boardId: run.boardId, err: errorMessage(err) }, 'model options left out; catalog unreadable');
    }
    if (warning) log.warn({ boardId: run.boardId, role, wanted, warning }, 'model options dropped');
  }
  if (setModelWarning(run.boardId, role, warning)) emitBoard(ctx, run.boardId);
  return options;
}

/** The catalog entry of a launch's provider and model (T3's defaults fill in a missing half, as the CLI does). */
async function resolveModel(ctx: EngineContext, sel: { provider?: string | null; model?: string | null }) {
  const catalog = await ctx.t3.modelCatalog();
  const picked = resolveModelSelection(catalog, sel.provider || (sel.model ? null : catalog.defaultProvider), sel.model);
  if (!picked) throw new Error('T3 has no default provider');
  const entry = catalog.providers.find((p) => p.id === picked.provider)?.models.find((m) => m.slug === picked.model);
  return { provider: picked.provider, slug: picked.model, entry };
}

const same = (a: ModelChoice, b: ModelChoice) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const canon = (c: ModelChoice) => [c.provider, c.model, Object.entries(c.options).sort(([x], [y]) => x.localeCompare(y))];

/**
 * What the task's thread runs with now: the last selection set by this function, else what the thread was
 * started with, else (a thread Yardmaster didn't start) what the implementer gets.
 */
function threadSelection(ctx: EngineContext, task: TaskRow, board: BoardRow): ModelChoice {
  const threadId = task.threadId!;
  const set = ctx.db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, task.id), eq(events.type, 'model_selection_set')))
    .orderBy(desc(events.id))
    .all()
    .find((e) => e.payload.threadId === threadId);
  if (set) return set.payload.selection as ModelChoice;
  const started = ctx.db
    .select({ launch: runs.launch })
    .from(runs)
    .where(and(eq(runs.threadId, threadId), isNotNull(runs.launch)))
    .orderBy(asc(runs.startedAt))
    .get();
  if (started?.launch) return { provider: started.launch.provider ?? null, model: started.launch.model ?? null, options: started.launch.options ?? {} };
  return modelFor(board, task, 'task', { kind: 'implement' });
}

/**
 * Before a run sends to the task thread (which can't pass a model): sets the thread's model and options
 * when the board's settings for this run's role differ from what the thread has, e.g. a fix round with
 * escalation, or the implementer's again after one. The change is recorded as an event so the next send
 * can tell. Boards without role settings are left alone. A failure is logged and the send goes on.
 */
export async function applyThreadModel(ctx: EngineContext, run: RunRow): Promise<void> {
  if (run.threadRole !== 'task' || !run.taskId || !run.threadId) return;
  try {
    const task = ctx.db.select().from(tasks).where(eq(tasks.id, run.taskId)).get();
    const board = task && ctx.db.select().from(boards).where(eq(boards.id, run.boardId)).get();
    if (!task || !board?.roleModels || task.threadId !== run.threadId) return;
    const want = modelFor(board, task, 'task', { kind: run.kind, round: run.round });
    if (same(want, threadSelection(ctx, task, board))) return;
    const sel = await resolveModel(ctx, want);
    const { options, dropped } = fitOptions(want.options, sel.entry);
    if (dropped.length) {
      const role = modelRoleOf(run.threadRole, run.kind);
      setModelWarning(board.id, role, `${ROLE_LABELS[role]}: ${dropped.join(', ')} left out, because ${sel.slug} doesn't offer ${dropped.length > 1 ? 'them' : 'it'}.`);
      emitBoard(ctx, board.id);
    }
    await ctx.t3.setModelSelection(run.threadId, { provider: sel.provider, model: sel.slug, options });
    addEvent(ctx.db, { boardId: board.id, taskId: task.id, runId: run.id, type: 'model_selection_set', payload: { threadId: run.threadId, kind: run.kind, selection: want } });
    log.info({ runId: run.id, kind: run.kind, selection: want }, 'task thread model set');
  } catch (err) {
    log.warn({ runId: run.id, err: errorMessage(err) }, 'could not set the thread model; sending anyway');
  }
}
