// `pnpm dev`: the server and Vite side by side. When another copy of Yardmaster already holds the ports (often
// the one you work with, running this repo through its own "Run project"), this copy moves to the next free
// ports and its own data dir, so it doesn't run the same boards as the first one.
import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const env = { ...process.env };
const SERVER_DEFAULT = 4417;
const WEB_DEFAULT = 5173;

/** Something listens on the port, on IPv4 or IPv6 localhost (Vite binds `localhost`, which can be ::1). */
function inUse(port) {
  const probe = (host) =>
    new Promise((resolve) => {
      const s = net.connect({ port, host });
      s.setTimeout(1000);
      s.once('connect', () => (s.destroy(), resolve(true)));
      s.once('timeout', () => (s.destroy(), resolve(false)));
      s.once('error', () => resolve(false));
    });
  return Promise.all([probe('127.0.0.1'), probe('::1')]).then(([a, b]) => a || b);
}

async function freeFrom(port) {
  for (let p = port; p < port + 50; p++) if (!(await inUse(p))) return p;
  throw new Error(`No free port between ${port} and ${port + 49}`);
}

/** Same default as apps/server/src/config.ts. */
function defaultDataDir() {
  if (process.platform === 'win32') return path.join(env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'yardmaster');
  return path.join(os.homedir(), '.yardmaster');
}

const serverPort = Number(env.YARDMASTER_PORT || SERVER_DEFAULT);
const webPort = Number(env.YARDMASTER_WEB_PORT || WEB_DEFAULT);
const [serverBusy, webBusy] = await Promise.all([inUse(serverPort), inUse(webPort)]);
if (serverBusy || webBusy) {
  // Set ports are kept: the server or Vite then says the port is taken, as you asked for that one.
  if (!env.YARDMASTER_PORT) env.YARDMASTER_PORT = String(await freeFrom(serverPort + 1));
  if (!env.YARDMASTER_WEB_PORT) env.YARDMASTER_WEB_PORT = String(await freeFrom(webPort + 1));
  if (!env.YARDMASTER_HOME && !env.T3BOARD_HOME) {
    env.YARDMASTER_HOME = `${defaultDataDir()}${env.YARDMASTER_FAKE_T3 === '1' ? '-fake' : ''}-dev`;
  }
  console.log(
    `Another copy of Yardmaster is running on ${serverPort}/${webPort}. This one uses ports ` +
      `${env.YARDMASTER_PORT}/${env.YARDMASTER_WEB_PORT} and the data in ${env.YARDMASTER_HOME ?? env.T3BOARD_HOME}.`,
  );
}

const child = spawn(
  'concurrently -k -n server,web -c blue,magenta "pnpm --filter @yardmaster/server dev" "pnpm --filter @yardmaster/web dev"',
  { stdio: 'inherit', shell: true, env },
);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
