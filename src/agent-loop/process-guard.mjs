import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { windowsCommand } from './windows-command.mjs';

const windows = process.platform === 'win32';
let child, stopped;

function stop() {
  if (stopped || !child?.pid) return stopped;
  stopped = (async () => {
    if (windows) {
      const system = process.env.SystemRoot ?? 'C:\\Windows';
      await new Promise(resolve => {
        execFile(join(system, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
          { windowsHide: true }, error => {
            if (error) child.kill();
            resolve();
          });
      });
      return;
    }
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) {
      if (error.code !== 'ESRCH') child.kill('SIGKILL');
    }
  })();
  return stopped;
}

// The pipe closes even if AgentHub is killed before its shutdown handler runs.
process.once('disconnect', stop);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
process.on('message', ({ argv, cwd, env, stop: requestedStop }) => {
  if (requestedStop) { void stop(); return; }
  if (child || !process.connected) return;
  let launchError;
  let command = argv;
  if (windows) {
    const found = windowsCommand(argv, env);
    if (found.unsupported) {
      send({ exitCode: null, launchError: 'EUNSUPPORTED', launcher: found.unsupported });
      return;
    }
    command = found.argv;
  }
  try {
    child = spawn(command[0], command.slice(1), {
      cwd, env, detached: !windows, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
    });
  } catch (error) {
    send({ exitCode: null, launchError: error.code ?? 'unknown' });
    return;
  }
  child.once('error', error => { launchError = error.code ?? 'unknown'; });
  if (!windows) child.once('exit', stop);
  child.once('close', async (exitCode, exitSignal) => {
    await stopped;
    send({ exitCode, exitSignal, launchError });
  });
});

function send(result) {
  process.removeListener('disconnect', stop);
  if (process.connected) process.send(result, () => { if (process.connected) process.disconnect(); });
}
