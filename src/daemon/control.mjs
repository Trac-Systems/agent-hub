import { setTimeout as delay } from 'node:timers/promises';
import { version } from '../version.mjs';
import { ensureHome, hubPaths } from '../paths.mjs';
import { connectSocket, probeSocket, readPid } from './instance.mjs';
import { RpcPeer } from './rpc.mjs';
import { currentDirectory, daemonEntry, pendingHandoff, spawnDaemon } from '../updates/hub-launch.mjs';

async function waitForHandoff(paths) {
  const deadline = Date.now() + 55_000;
  while (pendingHandoff(paths)) {
    if (Date.now() >= deadline) throw new Error('AgentHub is still switching versions.');
    await delay(100);
  }
}

export async function ensureDaemon(paths = hubPaths()) {
  do {
    await waitForHandoff(paths);
    if (await probeSocket(paths.socket)) return { alreadyRunning: true };
  } while (pendingHandoff(paths));
  ensureHome(paths);
  const child = spawnDaemon(paths, daemonEntry(currentDirectory(paths)));
  let failed;
  child.on('error', error => { failed = error; });
  child.unref();
  const deadline = Date.now() + 10_000;
  do {
    if (failed) throw new Error('Could not launch AgentHub.');
    if (await probeSocket(paths.socket)) return { alreadyRunning: false };
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error('AgentHub did not start. See logs/hub.log in the AgentHub folder.');
}

export async function daemonRequest(paths, method, params = {}, timeout = 30_000) {
  let socket;
  try { socket = await connectSocket(paths.socket); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') return undefined;
    throw error;
  }
  const peer = new RpcPeer(socket);
  const signal = AbortSignal.timeout(timeout);
  try {
    await peer.request('hello', { agent: { name: 'agent-hub', version }, pid: process.pid, role: 'cli' }, { signal });
    return await peer.request(method, params, { signal });
  } finally {
    peer.close();
  }
}

export async function daemonStatus(paths = hubPaths()) {
  return await daemonRequest(paths, 'daemon/status') ?? { running: false, version };
}

export async function stopDaemon(paths = hubPaths(), { all = false } = {}) {
  await waitForHandoff(paths);
  const result = await daemonRequest(paths, 'daemon/stop', { all });
  if (!result) return false;
  const deadline = Date.now() + 30_000;
  while (readPid(paths.pidFile) === result.pid) {
    if (Date.now() >= deadline) throw new Error('AgentHub is still stopping.');
    await delay(50);
  }
  return true;
}
