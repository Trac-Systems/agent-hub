// Runs an argv array without a shell, with a timeout and an output cap. Never logs env values.
import { spawn } from 'node:child_process';

export function run(argv, { cwd, env, timeoutMs = 60_000, maxBytes = 4 * 1024 * 1024, input } = {}) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(a => typeof a !== 'string')) {
    return Promise.reject(new TypeError('argv must be a non-empty array of strings'));
  }
  return new Promise(resolvePromise => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, shell: false, windowsHide: true,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    const out = [], err = []; let size = 0, truncated = false, timedOut = false;
    const take = (chunks) => (buf) => {
      if (size >= maxBytes) { truncated = true; return; }
      const slice = buf.subarray(0, maxBytes - size); size += slice.length; chunks.push(slice);
      if (slice.length < buf.length) truncated = true;
    };
    child.stdout.on('data', take(out)); child.stderr.on('data', take(err));
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000).unref(); }, timeoutMs);
    child.on('error', error => { clearTimeout(timer); resolvePromise({ code: null, stdout: '', stderr: error.message, timedOut, truncated, error }); });
    child.on('close', code => {
      clearTimeout(timer);
      resolvePromise({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut, truncated });
    });
  });
}

/** Parses the last JSON value in a command's stdout (app CLIs may print a line before their JSON). */
export function parseJsonOutput(stdout) {
  const text = stdout.trim();
  try { return JSON.parse(text); } catch {}
  for (let i = text.lastIndexOf('\n{'); i >= 0; i = text.lastIndexOf('\n{', i - 1)) {
    try { return JSON.parse(text.slice(i + 1)); } catch {}
    if (i === 0) break;
  }
  if (text.startsWith('{')) { try { return JSON.parse(text); } catch {} }
  throw new Error('Command did not print JSON');
}
