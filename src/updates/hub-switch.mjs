import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createActivity } from '../activity.mjs';
import { daemonRequest } from '../daemon/control.mjs';
import { pidAlive, readPid } from '../daemon/instance.mjs';
import { hubPaths } from '../paths.mjs';
import { writeJsonAtomic } from '../state.mjs';
import { currentRelease, daemonEntry, handoffFile, pendingHandoff, pointerFile, releaseDirectory, spawnDaemon } from './hub-launch.mjs';

const START_TIMEOUT = 10_000;
const STOP_TIMEOUT = 25_000;

async function waitUntil(test, timeout) {
  const deadline = Date.now() + timeout;
  do {
    if (await test()) return true;
    await delay(50);
  } while (Date.now() < deadline);
  return false;
}

async function startVersion(paths, entry, version, job) {
  const child = spawnDaemon(paths, entry, job.id);
  let exited = !child.pid;
  child.on('error', () => { exited = true; });
  child.on('exit', () => { exited = true; });
  const answered = await waitUntil(async () => {
    if (exited) return true;
    const health = await daemonRequest(paths, 'daemon/health', {}, 500).catch(() => undefined);
    return health?.pid === child.pid && health.version === version && health.ready === true;
  }, START_TIMEOUT);
  if (answered && !exited) {
    child.unref();
    return child;
  }
  await stopVersion(child);
}

async function stopVersion(child) {
  if (!pidAlive(child.pid)) return;
  child.kill('SIGTERM');
  if (await waitUntil(() => !pidAlive(child.pid), 1000)) return;
  child.kill('SIGKILL');
  await waitUntil(() => !pidAlive(child.pid), 1000);
}

async function switchVersion(paths, job) {
  const { version, previousVersion, previousEntry } = job;
  const activity = createActivity(paths);
  const record = (kind, text) => activity.logActivity({ kind, appId: 'agent-hub', text });
  if (!await waitUntil(() => readPid(paths.pidFile) !== job.oldPid || !pidAlive(job.oldPid), STOP_TIMEOUT)) {
    await record('update-failed', `AgentHub ${version} could not take over because the previous daemon did not stop.`);
    return;
  }

  let candidate;
  const previousPointer = currentRelease(paths);
  try {
    candidate = await startVersion(paths, daemonEntry(releaseDirectory(paths, version)), version, job);
    if (!candidate) throw new Error('The new daemon did not become healthy.');
    writeJsonAtomic(pointerFile(paths), { version, previous: previousVersion });
  } catch {
    if (candidate) await stopVersion(candidate);
    // A filesystem error can occur after the new pointer was renamed into place.
    try {
      if (currentRelease(paths)?.version === version) {
        if (previousPointer) writeJsonAtomic(pointerFile(paths), previousPointer);
        else await rm(pointerFile(paths), { force: true });
      }
    } catch {
      await record('update-failed', 'AgentHub could not restore the current version pointer.');
    }
    const restored = await startVersion(paths, previousEntry, previousVersion, job).catch(() => undefined);
    await record('update-failed', restored
      ? `AgentHub ${version} did not start successfully. Restored AgentHub ${previousVersion}.`
      : `AgentHub ${version} did not start successfully. AgentHub ${previousVersion} could not be restarted. Start AgentHub again to retry the previous version.`);
    return;
  }
  await record('update', `AgentHub updated from ${previousVersion} to ${version}.`);
}

const paths = hubPaths();
let ready = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) ready += chunk;
const job = ready && pendingHandoff(paths);
if (job?.id === ready && job.id === process.argv[2] && job.workerPid === process.pid) {
  try { await switchVersion(paths, job); }
  finally { await rm(handoffFile(paths), { force: true }); }
}
