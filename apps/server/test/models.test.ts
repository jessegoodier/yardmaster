import { afterEach, describe, expect, it } from 'vitest';
import { effectiveRoleModels, type RoleModels } from '@yardmaster/shared';
import { modelWarningsOf } from '../src/db/modelWarnings.ts';
import { patchBoard } from '../src/engine/boards.ts';
import { runAction } from '../src/engine/actions.ts';
import { fitOptions, modelFor } from '../src/engine/models.ts';
import { FakeT3Client } from '../src/t3/FakeT3Client.ts';
import { implDone, reviewChanges, reviewPass, setup, type Harness } from './harness.ts';

let h: Harness;
afterEach(() => h?.cleanup());

const board = (o: Partial<Parameters<typeof modelFor>[0]> = {}): Parameters<typeof modelFor>[0] => ({
  defaultProvider: null,
  defaultModel: null,
  plannerModel: null,
  reviewerModel: null,
  roleModels: null,
  ...o,
});
const roles = (r: RoleModels['roles'], escalation: RoleModels['escalation'] = null): RoleModels => ({ roles: r, escalation });
const none = { provider: null, model: null, options: {} };

describe('model resolution', () => {
  it('follows the precedence: task override, per-call model, role, board default, T3 default', () => {
    const b = board({ defaultProvider: 'claudeAgent', defaultModel: 'claude-sonnet-5-5', roleModels: roles({ planner: { provider: null, model: 'claude-opus-5-5', options: { effort: 'high' } } }) });
    expect(modelFor(board(), null, 'plan')).toEqual(none);
    expect(modelFor(b, null, 'ideas')).toMatchObject({ provider: 'claudeAgent', model: 'claude-sonnet-5-5' });
    expect(modelFor(b, null, 'plan')).toEqual({ provider: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'high' } });
    // A model picked for one plan wins over the role, and runs without the role's options.
    expect(modelFor(b, null, 'plan', { model: 'claude-haiku-5-5' })).toEqual({ provider: 'claudeAgent', model: 'claude-haiku-5-5', options: {} });
    const t = { providerOverride: null, modelOverride: 'claude-haiku-5-5' };
    const impl = board({ ...b, roleModels: roles({ implementer: { provider: 'codex', model: 'gpt-5.5', options: { reasoningEffort: 'high' } } }) });
    expect(modelFor(impl, null, 'task')).toEqual({ provider: 'codex', model: 'gpt-5.5', options: { reasoningEffort: 'high' } });
    expect(modelFor(impl, t, 'task')).toEqual({ provider: 'codex', model: 'claude-haiku-5-5', options: {} });
    expect(modelFor(impl, { providerOverride: 'claudeAgent', modelOverride: null }, 'task')).toEqual({ provider: 'claudeAgent', model: 'claude-sonnet-5-5', options: {} });
    // The task override is for the task thread only.
    expect(modelFor(impl, t, 'review')).toMatchObject({ provider: 'claudeAgent', model: 'claude-sonnet-5-5' });
  });

  it('a role model of another provider is not used with the board provider', () => {
    const b = board({ defaultProvider: 'claudeAgent', defaultModel: 'claude-sonnet-5-5', roleModels: roles({ reviewer: { provider: 'codex', model: null, options: {} } }) });
    expect(modelFor(b, null, 'review')).toEqual({ provider: 'codex', model: null, options: {} });
  });

  it('migrates the old columns lazily', () => {
    const b = board({ defaultProvider: 'claudeAgent', defaultModel: 'claude-sonnet-5-5', plannerModel: 'claude-opus-5-5', reviewerModel: 'claude-haiku-5-5' });
    expect(effectiveRoleModels(b)).toEqual({
      roles: { planner: { provider: null, model: 'claude-opus-5-5', options: {} }, other: { provider: null, model: 'claude-opus-5-5', options: {} }, reviewer: { provider: null, model: 'claude-haiku-5-5', options: {} } },
      escalation: null,
    });
    // Same models as before the roles existed.
    expect(modelFor(b, null, 'plan').model).toBe('claude-opus-5-5');
    expect(modelFor(b, null, 'security').model).toBe('claude-opus-5-5');
    expect(modelFor(b, null, 'review').model).toBe('claude-haiku-5-5');
    expect(modelFor(b, null, 'task').model).toBe('claude-sonnet-5-5');
    expect(effectiveRoleModels(board())).toEqual({ roles: {}, escalation: null });
  });

  it('adds the escalation options to fix runs from the set round on', () => {
    const b = board({ roleModels: roles({ fixer: { provider: null, model: null, options: { effort: 'low', fastMode: true } } }, { fromFixRound: 2, options: { effort: 'high' } }) });
    expect(modelFor(b, null, 'task', { kind: 'fix', round: 1 }).options).toEqual({ effort: 'low', fastMode: true });
    expect(modelFor(b, null, 'task', { kind: 'fix', round: 2 }).options).toEqual({ effort: 'high', fastMode: true });
    expect(modelFor(b, null, 'task', { kind: 'changes', round: 3 }).options).toEqual({});
  });
});

describe('option filtering', () => {
  it('drops ids and values the model does not offer', async () => {
    const catalog = await new FakeT3Client().modelCatalog();
    const opus = catalog.providers[0]!.models[0]!;
    expect(fitOptions({ effort: 'high', fastMode: true }, opus)).toEqual({ options: { effort: 'high', fastMode: true }, dropped: [] });
    expect(fitOptions({ effort: 'ultra', fastMode: 'yes', serviceTier: 'fast' }, opus)).toEqual({ options: {}, dropped: ['effort=ultra', 'fastMode=yes', 'serviceTier=fast'] });
    expect(fitOptions({ effort: 'high' }, undefined).dropped).toEqual(['effort=high']);
  });

  it('starts a thread with the offered options only, and warns on the board about the rest', async () => {
    h = await setup({ board: { roleModels: roles({ implementer: { provider: null, model: null, options: { effort: 'high', fastMode: 'yes' } } }) } });
    const t = h.newTask({ title: 'Add feature' });
    await runAction(h.ctx, t.id, 'start', {});
    const start = h.fake.calls.find((c) => c.op === 'start')!.args as { options: Record<string, unknown> };
    expect(start.options).toEqual({ effort: 'high' });
    expect(modelWarningsOf(h.board.id)).toEqual([expect.stringContaining('fastMode=yes')]);
    // Saving new settings clears the warning.
    await patchBoard(h.ctx, h.board.id, { roleModels: null });
    expect(modelWarningsOf(h.board.id)).toEqual([]);
  });

  it('starts without options when the model list cannot be read', async () => {
    h = await setup({ board: { roleModels: roles({ implementer: { provider: null, model: null, options: { effort: 'high' } } }) } });
    h.fake.modelCatalog = async () => {
      throw new Error('no catalog');
    };
    const t = h.newTask({ title: 'Add feature' });
    await runAction(h.ctx, t.id, 'start', {});
    const start = h.fake.calls.find((c) => c.op === 'start')!.args as { options: Record<string, unknown>; message: string };
    expect(start.options).toEqual({});
    expect(h.task(t.id).threadId).toBeTruthy();
  });
});

describe('the task thread through fix rounds', () => {
  const escalating = roles(
    { implementer: { provider: null, model: null, options: { effort: 'medium' } }, fixer: { provider: null, model: null, options: { effort: 'medium' } } },
    { fromFixRound: 2, options: { effort: 'high' } },
  );
  const ops = () => h.fake.calls.filter((c) => c.op === 'setModelSelection' || c.op === 'send').map((c) => [c.op, c.op === 'send' ? (c.args as { message: string }).message.slice(0, 20) : (c.args as { options: unknown }).options] as const);

  it('sets the escalated options before the fix send and restores them before the next implementer send', async () => {
    h = await setup({ board: { maxFixRounds: 3, roleModels: escalating } });
    const t = h.newTask({ title: 'Add feature' });
    await runAction(h.ctx, t.id, 'start', {});
    expect((h.fake.calls.find((c) => c.op === 'start')!.args as { options: unknown }).options).toEqual({ effort: 'medium' });
    await h.finish(t.id, implDone());
    await h.finish(t.id, reviewChanges()); // fix round 1: same as the start
    expect(h.fake.calls.some((c) => c.op === 'setModelSelection')).toBe(false);
    await h.finish(t.id, implDone());
    await h.finish(t.id, reviewChanges()); // fix round 2: escalated
    expect(h.openRun(t.id)!.round).toBe(2);
    const calls = h.fake.calls.map((c) => c.op);
    const setAt = calls.lastIndexOf('setModelSelection');
    expect(setAt).toBeGreaterThan(-1);
    expect(calls[setAt + 1]).toBe('send');
    expect(h.fake.calls[setAt]!.args).toMatchObject({ threadId: h.task(t.id).threadId, provider: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'high' } });
    await h.finish(t.id, implDone());
    await h.finish(t.id, reviewPass());
    // The user asks for changes: the implementer's selection comes back.
    await runAction(h.ctx, t.id, 'request-changes', { text: 'rename it' });
    expect(h.openRun(t.id)!.kind).toBe('changes');
    expect(h.fake.calls.filter((c) => c.op === 'setModelSelection').map((c) => (c.args as { options: unknown }).options)).toEqual([{ effort: 'high' }, { effort: 'medium' }]);
    expect(ops().at(-2)).toEqual(['setModelSelection', { effort: 'medium' }]);
    expect(ops().at(-1)![0]).toBe('send');
  });

  it('a failing setModelSelection does not block the send', async () => {
    h = await setup({ board: { maxFixRounds: 3, roleModels: roles({ fixer: { provider: null, model: null, options: { effort: 'high' } } }) } });
    h.fake.setModelSelection = async () => {
      throw new Error('ws is down');
    };
    const t = h.newTask({ title: 'Add feature' });
    await runAction(h.ctx, t.id, 'start', {});
    await h.finish(t.id, implDone());
    await h.finish(t.id, reviewChanges());
    const fix = h.openRun(t.id)!;
    expect(fix.kind).toBe('fix');
    expect(fix.status).toBe('active');
    expect(h.fake.calls.filter((c) => c.op === 'send')).toHaveLength(1);
  });

  it('makes no model changes on a board without role settings', async () => {
    h = await setup({ board: { maxFixRounds: 3, defaultModel: 'claude-sonnet-5-5' } });
    const t = h.newTask({ title: 'Add feature' });
    await runAction(h.ctx, t.id, 'start', {});
    await h.finish(t.id, implDone());
    await h.finish(t.id, reviewChanges());
    await h.finish(t.id, implDone());
    await h.finish(t.id, reviewPass());
    await runAction(h.ctx, t.id, 'request-changes', { text: 'rename it' });
    expect(h.fake.calls.filter((c) => c.op === 'send').length).toBeGreaterThanOrEqual(2);
    expect(h.fake.calls.some((c) => c.op === 'setModelSelection')).toBe(false);
  });
});
