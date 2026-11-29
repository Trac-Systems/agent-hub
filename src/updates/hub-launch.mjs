import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { pidAlive } from '../daemon/instance.mjs';
import { SEMVER_PATTERN } from '../manifest/semver.mjs';
import { readJson } from '../state.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const semver = new RegExp(SEMVER_PATTERN);

export function releaseDirectory(paths, version) {
  if (typeof version !== 'string' || !semver.test(version) || version.endsWith('\n')) {
    throw new Error('The AgentHub release version is invalid.');
  }
  return join(paths.hub, version);
}

export const pointerFile = paths => join(paths.hub, 'current.json');
export const handoffFile = paths => join(paths.hub, 'handoff.json');
export const currentRelease = paths => readJson(pointerFile(paths), null);

export function currentDirectory(paths) {
  const current = currentRelease(paths);
  return current ? releaseDirectory(paths, current.version) : root;
}

export const daemonEntry = directory => join(directory, 'src', 'daemon', 'run.mjs');
export const runningDaemonEntry = () => daemonEntry(root);

export function pendingHandoff(paths) {
  const handoff = readJson(handoffFile(paths), null);
  return pidAlive(handoff?.workerPid) ? handoff : undefined;
}

export function spawnDaemon(paths, entry, handoffId) {
  return spawn(process.execPath, [entry, ...(handoffId ? [handoffId] : [])], {
    detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, AGENT_HUB_HOME: paths.home },
  });
}
