// Boot (spec §11.1): settings → migrate DB → health → reconciler → HTTP.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { adoptPreRenameData, env, loadConfig } from './config.ts';
import { openDb } from './db/client.ts';
import { Engine } from './engine/engine.ts';
import { createApp } from './http/app.ts';
import { initLogger } from './log.ts';
import { createDesktopSink } from './notify/notifier.ts';
import { CliT3Client } from './t3/CliT3Client.ts';
import { FakeT3Client } from './t3/FakeT3Client.ts';
import type { T3Client } from './t3/T3Client.ts';

function findWebDist(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '../../web/dist'), path.resolve(here, '../web/dist')];
  return candidates.find((p) => fs.existsSync(path.join(p, 'index.html'))) ?? null;
}

/** Resolves when nothing listens on host:port, rejects with EADDRINUSE (or another bind error) otherwise. */
function checkPortFree(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(port, host, () => probe.close(() => resolve()));
  });
}

async function main() {
  const loaded = loadConfig();
  // Before the database: a second copy on the same port is usually a second copy on the same data dir, and
  // its engine would run the same boards as the first one.
  try {
    await checkPortFree(loaded.host, loaded.port);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    console.error(
      `Port ${loaded.port} is already in use, probably by another copy of Yardmaster. Stop it, or run this one ` +
        'next to it with other ports and its own data, e.g. YARDMASTER_PORT=4418 YARDMASTER_WEB_PORT=5174 ' +
        'YARDMASTER_HOME=~/.yardmaster-dev.',
    );
    process.exit(1);
  }
  const config = adoptPreRenameData(loaded);
  const log = initLogger(config.logsDir);
  log.info({ dataDir: config.dataDir, port: config.port, fakeT3: config.fakeT3 }, 'Yardmaster starting');

  const db = openDb(config.dbPath);
  let engine: Engine | null = null;
  const t3: T3Client = config.fakeT3
    ? new FakeT3Client({
        autoplay: true,
        gitDir: path.join(config.dataDir, 'fake-worktrees'),
        timeScale: Number(env('FAKE_SPEED') ?? 1) || 1,
      })
    : new CliT3Client({ t3Home: config.t3Home, cliPath: () => engine?.ctx.settings.get().t3CliPath ?? null });

  engine = new Engine({ db, t3, config, desktop: await createDesktopSink() });
  const webDistDir = config.isDev ? null : findWebDist();
  const app = createApp({ engine, port: config.port, webDistDir });

  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    log.info(`Yardmaster listening on http://${config.host}:${info.port}`);
  });

  await engine.start();

  if (process.argv.includes('--open')) {
    const { default: open } = await import('open');
    void open(`http://127.0.0.1:${config.port}`).catch(() => undefined);
  }

  const shutdown = () => {
    log.info('shutting down');
    engine.stop();
    server.close();
    db.$client.close();
    // Revoke the reused T3 session, but don't hang on it: it expires by itself within 5 minutes.
    const revoked = t3 instanceof CliT3Client ? t3.dispose() : Promise.resolve();
    void Promise.race([revoked, new Promise((r) => setTimeout(r, 2000))]).finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
