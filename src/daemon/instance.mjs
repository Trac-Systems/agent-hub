import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function connectSocket(socketPath, timeoutMs = 500) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      const error = Object.assign(new Error('AgentHub did not answer.'), { code: 'ETIMEDOUT' });
      socket.destroy(error);
    }, timeoutMs);
    socket.once('error', error => { clearTimeout(timer); reject(error); });
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
  });
}

export async function probeSocket(socketPath) {
  if (process.platform !== 'win32') {
    try {
      if (!lstatSync(socketPath).isSocket()) throw new Error('The AgentHub socket path is already used by another file.');
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  try {
    const socket = await connectSocket(socketPath);
    socket.destroy();
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') return false;
    throw error;
  }
}

function snapshot(file) {
  try {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error('The AgentHub PID path must be a regular file.');
    const pid = Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
    return { pid, identity: [stat.dev, stat.ino, stat.birthtimeNs].join('-') };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

export function readPid(file) {
  return snapshot(file)?.pid;
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    return true;
  }
}

export function acquirePid(paths) {
  const candidate = join(paths.home, 'pid-' + randomUUID() + '.tmp');
  writeFileSync(candidate, String(process.pid) + '\n', { flag: 'wx', mode: 0o600 });

  function claim(file) {
    try {
      // The link publishes a complete PID file with exclusive creation.
      linkSync(candidate, file);
      const owned = snapshot(file);
      return () => {
        if (snapshot(file)?.identity === owned.identity) unlinkSync(file);
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const current = snapshot(file);
      if (!current) return claim(file);
      if (pidAlive(current.pid)) return undefined;
      // Only one contender may remove a particular stale file.
      const release = claim(join(paths.home, 'pid-clean-' + current.identity));
      if (!release) return undefined;
      try {
        if (snapshot(file)?.identity === current.identity) unlinkSync(file);
      } finally {
        release();
      }
      return claim(file);
    }
  }

  try { return claim(paths.pidFile); }
  finally { unlinkSync(candidate); }
}

export async function clearStaleSocket(socketPath) {
  if (await probeSocket(socketPath)) return false;
  if (process.platform === 'win32') return true;
  try {
    if (!lstatSync(socketPath).isSocket()) throw new Error('The AgentHub socket path is already used by another file.');
    unlinkSync(socketPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return true;
}
