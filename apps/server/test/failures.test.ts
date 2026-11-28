import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { boards, events } from '../src/db/schema.ts';
import { runView, taskView } from '../src/db/views.ts';
import { runAction } from '../src/engine/actions.ts';
import { viewCtx } from '../src/engine/context.ts';
import { classifyRunError, resetHint } from '../src/engine/failures.ts';
import { threadDigest } from '../src/engine/imports.ts';
import { implDone, reviewPass, setup, type Harness } from './harness.ts';

let h: Harness;
afterEach(() => h?.cleanup());

const CLAUDE_LIMIT = 'Claude usage limit reached. This turn is paused until the 5-hour limit resets in 2h 15m.';
const CODEX_LIMIT = "You've hit your usage limit. Upgrade to Pro or try again at 3:37 PM.";
const CODEX_CRASH = 'Codex crashed: thread \'main\' panicked at codex-rs/core/src/exec.rs:88:13 (Rust failure) in /Users/me/.t3/worktrees/proj/t3-1';
const WORKSPACE = 'workspace_preparation_failed: fatal: invalid reference: origin/missing-base';

describe('classifyRunError', () => {
  it.each([
    [CLAUDE_LIMIT, 'usage_limit'],
    [CODEX_LIMIT, 'usage_limit'],
    ['Your ChatGPT usage limit was reached. Check ChatGPT Usage settings for your available allowance.', 'usage_limit'],
    ['429 Too Many Requests: rate limit exceeded', 'usage_limit'],
    ['You exceeded your current quota', 'usage_limit'],
    ['Failed to authenticate. API Error: 401 {"type":"authentication_error"}', 'auth'],
    ['Please sign in to Claude to continue', 'auth'],
    ['Not authenticated. Run `codex login`.', 'auth'],
    ['unauthorized: token expired', 'auth'],
    [CODEX_CRASH, 'provider_crash'],
    ['Agent process exited with code 137', 'provider_crash'],
    ['read ECONNRESET', 'provider_crash'],
    [WORKSPACE, 'workspace'],
    ['Workspace preparation failed', 'workspace'],
    ["fatal: 'feature/x' is not a valid branch name", 'workspace'],
    ['invalid branch: yardmaster/x', 'workspace'],
    ["Setup script exited with 1 in '/tmp/wt'.", 'workspace'],
    ['git worktree add failed: exit 128', 'workspace'],
    ['The model refused the request', 'other'],
  ])('%s → %s', (text, kind) => {
    expect(classifyRunError(text, 'failed')).toBe(kind);
  });

  it('is other without text, and for a run the user cancelled', () => {
    expect(classifyRunError(null, 'failed')).toBe('other');
    expect(classifyRunError('', 'failed')).toBe('other');
    expect(classifyRunError(CLAUDE_LIMIT, 'cancelled')).toBe('other');
  });

  it('does not take a "worktrees" path for a workspace failure', () => {
    expect(classifyRunError('Codex crashed in /Users/me/.t3/worktrees/p/t3-1', 'failed')).toBe('provider_crash');
  });

  it('reads the reset time out of a limit message', () => {
    expect(resetHint(CODEX_LIMIT)).toBe('resets at 3:37 PM');
    expect(resetHint('Try again at Nov 11th, 2026 3:37 PM.')).toBe('resets at Nov 11th, 2026 3:37 PM');
    expect(resetHint(CLAUDE_LIMIT)).toBe('resets in 2h 15m');
    expect(resetHint('rate limited')).toBeNull();
  });
});

/** A started task whose implementer turn is running. */
async function running(o: Parameters<typeof setup>[0] = { board: { autoRun: true } }) {
  h = await setup(o);
  const t = h.newTask({ title: 'Add feature' });
  await runAction(h.ctx, t.id, 'start', {});
  const threadId = h.task(t.id).threadId!;
  h.fake.setStatus(threadId, 'running');
  await h.tick();
  return { taskId: t.id, threadId };
}

const board = () => h.db.select().from(boards).where(eq(boards.id, h.board.id)).get()!;
const lastRun = (taskId: string) => h.runsOf(taskId).at(-1)!;

describe('a run that ends with a reason', () => {
  it('a usage limit pauses auto-run, fails the task for a resume, and says when the limit lifts', async () => {
    const { taskId, threadId } = await running();
    expect(board().autoRun).toBe(true);
    h.fake.failRun(threadId, CODEX_LIMIT);
    await h.tick();

    const task = h.task(taskId);
    expect(task).toMatchObject({ stage: 'failed', stageReason: 'run_failed', lastMessage: CODEX_LIMIT });
    expect(h.runsOf(taskId)).toHaveLength(1);
    expect(h.runsOf(taskId)[0]).toMatchObject({ status: 'failed', error: CODEX_LIMIT, errorKind: 'usage_limit' });
    expect(board().autoRun).toBe(false);
    expect(h.db.select().from(events).where(eq(events.type, 'auto_run_paused')).all()).toHaveLength(1);
    const note = h.notifications().find((n) => n.type === 'task_failed')!;
    expect(note.title).toBe('Usage limit reached (resets at 3:37 PM); auto-run paused');
    expect(taskView(h.db, taskId, viewCtx(h.ctx))!.failureKind).toBe('usage_limit');
    expect(runView(lastRun(taskId))).toMatchObject({ error: CODEX_LIMIT, errorKind: 'usage_limit' });

    // The user resumes it with the existing action once the limit is over.
    await runAction(h.ctx, taskId, 'resume', {});
    expect(h.task(taskId).stage).toBe('implementing');
  });

  it('a sign-in problem pauses auto-run and names the provider', async () => {
    const { taskId, threadId } = await running();
    h.fake.failRun(threadId, 'Failed to authenticate. API Error: 401 Unauthorized');
    await h.tick();
    expect(h.task(taskId).stage).toBe('failed');
    expect(lastRun(taskId).errorKind).toBe('auth');
    expect(board().autoRun).toBe(false);
    expect(h.notifications().find((n) => n.type === 'task_failed')!.title).toMatch(/^Sign in to .+ in T3; auto-run paused$/);
  });

  it('a limit leaves auto-run alone when it is already off', async () => {
    const { threadId } = await running({ board: { autoRun: false } });
    h.fake.failRun(threadId, CLAUDE_LIMIT);
    await h.tick();
    expect(h.db.select().from(events).where(eq(events.type, 'auto_run_paused')).all()).toHaveLength(0);
  });

  it('a provider crash resumes the same thread once; the next crash fails the task', async () => {
    const { taskId, threadId } = await running();
    h.fake.failRun(threadId, CODEX_CRASH);
    await h.tick();

    expect(h.task(taskId).stage).toBe('implementing');
    const [first, resume] = h.runsOf(taskId);
    expect(first).toMatchObject({ kind: 'implement', status: 'failed', error: CODEX_CRASH, errorKind: 'provider_crash' });
    expect(resume).toMatchObject({ kind: 'resume', threadId, status: 'active' });
    const sent = h.fake.calls.filter((c) => c.op === 'send').at(-1)!.args as { message: string };
    expect(sent.message).toContain('ended with status `failed`');
    expect(board().autoRun).toBe(true);
    expect(h.db.select().from(events).where(eq(events.type, 'run_retried')).all()).toHaveLength(1);

    h.fake.setStatus(threadId, 'running');
    await h.tick();
    h.fake.failRun(threadId, CODEX_CRASH);
    await h.tick();
    expect(h.task(taskId)).toMatchObject({ stage: 'failed', stageReason: 'run_failed', lastMessage: CODEX_CRASH });
    expect(h.runsOf(taskId)).toHaveLength(2);
    expect(lastRun(taskId)).toMatchObject({ kind: 'resume', status: 'failed', errorKind: 'provider_crash' });
    expect(h.notifications().some((n) => n.type === 'task_failed')).toBe(true);
  });

  it('a resumed crash that finishes well still completes the task as usual', async () => {
    const { taskId, threadId } = await running();
    h.fake.failRun(threadId, CODEX_CRASH);
    await h.tick();
    h.fake.setStatus(threadId, 'running');
    await h.tick();
    h.fake.finishRun(threadId, implDone('recovered'));
    await h.tick();
    expect(h.task(taskId)).toMatchObject({ stage: 'ai_review', lastSummary: 'recovered' });
  });

  it('a workspace failure tells the user what to check', async () => {
    const { taskId, threadId } = await running();
    h.fake.failRun(threadId, WORKSPACE);
    await h.tick();
    expect(h.task(taskId)).toMatchObject({ stage: 'failed', lastMessage: `${WORKSPACE}\nCheck the base branch and the repo state.` });
    expect(lastRun(taskId)).toMatchObject({ error: WORKSPACE, errorKind: 'workspace' });
    expect(board().autoRun).toBe(true);
  });

  it('any other error fails the task with its text; without text the run says how it ended', async () => {
    const a = await running();
    h.fake.failRun(a.threadId, 'The model refused the request');
    await h.tick();
    expect(h.task(a.taskId)).toMatchObject({ stage: 'failed', lastMessage: 'The model refused the request' });
    expect(lastRun(a.taskId)).toMatchObject({ error: 'The model refused the request', errorKind: 'other' });
    h.cleanup();

    const b = await running();
    await h.finish(b.taskId, 'gave up', 'failed');
    expect(h.task(b.taskId)).toMatchObject({ stage: 'failed', lastMessage: 'gave up' });
    expect(lastRun(b.taskId)).toMatchObject({ error: 'run ended failed', errorKind: 'other' });
  });

  it('a failed AI review keeps its reason and pauses auto-run on a limit', async () => {
    const { taskId } = await running();
    await h.finish(taskId, implDone());
    const review = h.openRun(taskId)!;
    h.fake.setStatus(review.threadId!, 'running');
    await h.tick();
    h.fake.failRun(review.threadId!, CLAUDE_LIMIT);
    await h.tick();
    expect(h.task(taskId)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed' });
    expect(h.runsOf(taskId).find((r) => r.id === review.id)).toMatchObject({ status: 'failed', error: CLAUDE_LIMIT, errorKind: 'usage_limit' });
    expect(board().autoRun).toBe(false);
  });

  it('a review that passes after a crashed implementer is unaffected by earlier failures', async () => {
    const { taskId, threadId } = await running();
    h.fake.failRun(threadId, CODEX_CRASH);
    await h.tick();
    h.fake.setStatus(threadId, 'running');
    await h.tick();
    h.fake.finishRun(threadId, implDone());
    await h.tick();
    const review = h.openRun(taskId)!;
    await h.finish(taskId, reviewPass());
    expect(h.runsOf(taskId).find((r) => r.id === review.id)!.status).toBe('completed');
    expect(h.task(taskId).stage).toBe('human_review');
  });
});

describe('what the card shows from T3', () => {
  it('a running turn blocked on a sub-agent says so instead of going quiet', async () => {
    const { taskId, threadId } = await running();
    h.fake.setBlockedOnThreadWait(threadId);
    h.fake.say(threadId, 'Delegating to a sub-agent.');
    await h.tick();
    const v = taskView(h.db, taskId, { ...viewCtx(h.ctx), now: Date.now() + 3 * 3_600_000 })!;
    expect(v.activeRun!.background).toEqual(['a sub-agent']);
    expect(v.quietMinutes).toBeNull();

    h.fake.setBlockedOnThreadWait(threadId, false);
    h.fake.say(threadId, 'Sub-agent is back.');
    await h.tick();
    expect(taskView(h.db, taskId, viewCtx(h.ctx))!.activeRun!.background).toEqual([]);
  });

  it('counts open pull requests on the task', async () => {
    const { taskId, threadId } = await running();
    expect(taskView(h.db, taskId, viewCtx(h.ctx))!.openPullRequests).toBe(0);
    h.fake.setOpenPullRequests(threadId, 2);
    h.fake.say(threadId, 'Opened another PR.');
    await h.tick();
    expect(taskView(h.db, taskId, viewCtx(h.ctx))!.openPullRequests).toBe(2);
    // It keeps counting after the task settles in review.
    h.fake.finishRun(threadId, implDone());
    await h.tick();
    expect(taskView(h.db, taskId, viewCtx(h.ctx))!.openPullRequests).toBe(2);
  });
});

describe('messages T3 writes itself (role system)', () => {
  it('are not the user\'s ask in a thread digest', () => {
    const detail = { threadId: 't', title: 'Fix it', updatedAt: '2026-11-27T10:00:00Z', status: 'idle', runCount: 1, branch: null, worktreePath: null, pullRequests: [], linkedPullRequest: null } as never;
    const digest = threadDigest(
      {
        summary: detail,
        detail,
        messages: [
          { role: 'user', runId: 'run:thread:t:ordinal:1', text: 'Fix the login bug' },
          { role: 'system', runId: 'run:thread:t:ordinal:2', text: 'Continue where you left off.' },
          { role: 'assistant', runId: 'run:thread:t:ordinal:2', text: 'Fixed.' },
        ],
      },
      'main',
    );
    expect(digest).toContain('Fix the login bug');
    expect(digest).not.toContain('Continue where you left off.');
    expect(digest).not.toContain('Latest ask');
  });
});
