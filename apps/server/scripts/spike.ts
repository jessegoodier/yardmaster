// M0 spike (spec §4.5, §19): exercises the real t3 CLI end to end and records what it returns.
// Usage: pnpm --filter @yardmaster/server spike [scratch-repo-dir] [out.json]. Relative paths resolve from
// apps/server. With no dir it uses a scratch repo in the temp folder; a dir that is not a git repo is created.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { CliT3Client } from '../src/t3/CliT3Client.ts';
import { OutputSchemaFiles } from '../src/engine/outputSchemas.ts';
import { getThreadRuns } from '../src/t3/T3Ws.ts';

const repo = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'yardmaster-spike-repo'));
const outFile = process.argv[3] ? path.resolve(process.argv[3]) : path.join(repo, '..', 'yardmaster-spike.json');
const t3Home = process.env.T3CODE_HOME ?? path.join(os.homedir(), '.t3');
const client = new CliT3Client({ t3Home });
const report: Record<string, unknown> = { startedAt: new Date().toISOString(), repo };
const save = () => fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

async function git(...args: string[]) {
  return (await execa('git', ['-C', repo, ...args])).stdout;
}

async function waitFinished(threadId: string, label: string, baseline: string | null) {
  const seen: Array<{ t: number; status: string; latestRunId: string | null; pending: number; items: number }> = [];
  const t0 = Date.now();
  for (;;) {
    const { thread, messages } = await client.show(threadId, { messages: 10 });
    const last = seen.at(-1);
    if (!last || last.status !== thread.status || last.latestRunId !== thread.latestRunId || last.pending !== thread.pendingRequestCount) {
      seen.push({ t: Date.now() - t0, status: thread.status, latestRunId: thread.latestRunId, pending: thread.pendingRequestCount, items: thread.itemCount });
      console.log(`[${label}] +${Date.now() - t0}ms status=${thread.status} run=${thread.latestRunId} pending=${thread.pendingRequestCount}`);
    }
    const started = thread.latestRunId !== baseline;
    if (started && !['preparing', 'queued', 'starting', 'running'].includes(thread.status)) {
      return { seen, thread, messages };
    }
    if (Date.now() - t0 > 10 * 60_000) throw new Error(`${label}: timed out waiting`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function main() {
  report.health = await client.health();
  console.log('health', report.health);
  report.launcher = client.getLauncher();

  if (!fs.existsSync(path.join(repo, '.git'))) {
    fs.mkdirSync(repo, { recursive: true });
    await execa('git', ['init', '-b', 'main', repo]);
    fs.writeFileSync(path.join(repo, 'README.md'), '# yardmaster spike repo\n');
    await git('add', '.');
    await git('-c', 'user.name=yardmaster', '-c', 'user.email=yardmaster@localhost', 'commit', '-m', 'init');
  }

  try {
    await client.list(repo);
    report.projectKnown = true;
  } catch (err) {
    report.projectKnown = false;
    report.listError = String(err);
    console.log('adding project to T3…');
    report.addProjectOut = await client.execRaw(['project', 'add', repo]).catch((e) => `ERR ${e}`);
  }

  // 1) plain thread in the project root, returning its result through `t3_submit_output` (T3 0.1.13+),
  //    on T3's default provider and model with one model option set (`--option`).
  const schemas = new OutputSchemaFiles(path.join(os.tmpdir(), 'yardmaster-spike-schemas'));
  const implementSchema = schemas.path('implement');
  const catalog = await client.modelCatalog();
  // A model with a reasoning-effort option, so `--option` and the escalation in 2b are exercised
  // (T3's default model may have none, e.g. Kiro's `default`). T3's default provider and models first.
  const hasEffort = (m: (typeof catalog.providers)[number]['models'][number]) =>
    m.options.some((o) => o.type === 'select' && /effort|reasoning/i.test(o.id) && ['low', 'high'].every((c) => o.choices.some((x) => x.id === c)));
  const providers = [...catalog.providers].sort((a, b) => Number(b.id === catalog.defaultProvider) - Number(a.id === catalog.defaultProvider));
  const candidates = providers.flatMap((p) => [...p.models].sort((a, b) => Number(b.isDefault) - Number(a.isDefault)).map((m) => ({ p, m })));
  const picked = candidates.find(({ m }) => !m.hidden && hasEffort(m)) ?? candidates[0];
  const provider = picked?.p;
  const model = picked?.m;
  const effort = model?.options.find((o) => o.type === 'select' && /effort|reasoning/i.test(o.id));
  const low = effort?.choices.find((c) => c.id === 'low') ?? effort?.choices[0];
  report.selection = { provider: provider?.id, model: model?.slug, option: effort && low ? { [effort.id]: low.id } : null };
  const prompt1 = 'This is an automated integration check. Do not edit any files. Reply with one short sentence; your summary is "spike ok".';
  const start = await client.startThread({
    project: repo,
    title: 'Yardmaster spike [tb spik-1]',
    message: prompt1,
    provider: provider?.id,
    model: model?.slug,
    options: effort && low ? { [effort.id]: low.id } : null,
    outputSchemaPath: implementSchema,
  });
  report.start = start;
  console.log('start:', start);
  const threadId = start.threadId;
  report.threadId = threadId;
  const run1 = await waitFinished(threadId, 'run1', null);
  report.run1 = { seen: run1.seen, thread: run1.thread, messages: run1.messages };
  report.run1Outputs = await client.runOutputs(threadId);
  console.log('run1 outputs:', report.run1Outputs);
  save();

  // 2) a follow-up with the same schema: its result is the newer output
  const baseline = run1.thread.latestRunId;
  report.send = await client.send(threadId, 'Second check. Do not edit files. Your summary is "send ok".', { outputSchemaPath: implementSchema });
  const run2 = await waitFinished(threadId, 'run2', baseline);
  report.run2 = { seen: run2.seen, thread: run2.thread, messages: run2.messages };
  report.run2Outputs = await client.runOutputs(threadId);
  console.log('run2 outputs:', report.run2Outputs);
  save();

  // 2b) raise the effort over /ws (`thread.model-selection.set`), then check the next turn runs with it
  const high = effort?.choices.find((c) => c.id === 'high');
  if (provider && model && effort && high) {
    await client.setModelSelection(threadId, { provider: provider.id, model: model.slug, options: { [effort.id]: high.id } });
    report.send3 = await client.send(threadId, 'Third check. Do not edit files. Your summary is "effort ok".', { outputSchemaPath: implementSchema });
    const run2b = await waitFinished(threadId, 'run2b', run2.thread.latestRunId);
    report.run2b = { seen: run2b.seen, thread: run2b.thread };
  } else {
    console.log('2b skipped: no enabled model has a reasoning-effort option');
  }

  // 2c) how big the projection is that results are read from, and how long it takes
  const issued = JSON.parse(await client.execRaw(['auth', 'session', 'issue', '--scope', 'orchestration:read', '--ttl', '5m', '--label', 'Yardmaster spike', '--json']));
  try {
    const runtime = JSON.parse(fs.readFileSync(path.join(t3Home, 'userdata', 'server-runtime.json'), 'utf8')) as { origin: string };
    const t0 = Date.now();
    const { runs } = await getThreadRuns({ origin: runtime.origin, token: issued.token, threadId });
    const ms = Date.now() - t0;
    // Each run's model and options as T3 ran it: after 2b, the last run should carry the higher effort.
    const selections = (runs as Array<{ ordinal?: number; modelSelection?: unknown }>).map((r) => ({ ordinal: r.ordinal, modelSelection: r.modelSelection }));
    report.projection = { ms, bytes: JSON.stringify(runs).length, runs: runs.length, selections, lastRun: runs.at(-1) };
    console.log('projection:', { ms, runs: runs.length }, JSON.stringify(selections));
  } finally {
    await client.execRaw(['auth', 'session', 'revoke', issued.sessionId]).catch(() => undefined);
  }
  save();

  // 3) worktree thread that commits a file
  const branch = `yardmaster/spike/1-hello-${Date.now().toString(36)}`;
  const wtPrompt = [
    'Automated integration check. Create a file named hello.txt containing the single line "hi",',
    'commit it with message "#1: add hello" and leave no uncommitted changes. Do nothing else.',
  ].join('\n');
  const wt = await client.startThread({
    project: repo,
    title: '#1 Spike worktree [tb spik-2]',
    message: wtPrompt,
    worktree: { baseRef: 'main', branch },
    outputSchemaPath: implementSchema,
  });
  report.worktreeStart = wt;
  const wtId = wt.threadId;
  const run3 = await waitFinished(wtId, 'run3', null);
  report.run3 = { seen: run3.seen, thread: run3.thread, messages: run3.messages };
  report.run3Outputs = await client.runOutputs(wtId);
  if (run3.thread.worktreePath) {
    report.run3Git = {
      log: (await execa('git', ['-C', run3.thread.worktreePath, 'log', '--oneline', '-3'])).stdout,
      status: (await execa('git', ['-C', run3.thread.worktreePath, 'status', '--porcelain'])).stdout,
      branch: (await execa('git', ['-C', run3.thread.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'])).stdout,
    };
  }

  report.listAfter = await client.list(repo);
  report.finishedAt = new Date().toISOString();
  save();
  console.log(`\nreport written to ${outFile}`);
}

main()
  .catch((err) => {
    report.error = String(err?.stack ?? err);
    save();
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => client.dispose());
