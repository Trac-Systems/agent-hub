import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { pidAlive, readPid } from '../daemon/instance.mjs';
import { readJson } from '../state.mjs';

export function keeperPaths(paths, id) {
  if (!/^[a-z0-9-]{2,40}$/.test(id)) throw new Error('Invalid foreground app ID.');
  return { home: paths.keepers, pidFile: join(paths.keepers, id + '.pid'), state: join(paths.keepers, id + '.json') };
}

export function readKeeper(paths) {
  const pid = readPid(paths.pidFile);
  if (!pidAlive(pid)) return undefined;
  const state = readJson(paths.state, null);
  return state?.keeperPid === pid && !state.exit ? state : { keeperPid: pid };
}

export async function launchKeeper(paths, configuration, signal) {
  const token = randomUUID();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./keeper-run.mjs', import.meta.url))], {
    detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  });
  let failed = false;
  child.once('error', () => { failed = true; });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ ...configuration, paths, token }));
  child.unref();
  const deadline = Date.now() + 5000;
  do {
    // A previous daemon may have died while its keeper was still starting.
    const current = readKeeper(paths);
    if (current?.pid) return { ...current, owned: current.token === token };
    if (!current && (failed || child.exitCode !== null || child.signalCode !== null)) break;
    await delay(25, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error('Could not launch the foreground app keeper.');
}
