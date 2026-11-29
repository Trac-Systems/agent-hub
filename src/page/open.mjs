import { readFile } from 'node:fs/promises';
import { ensureDaemon } from '../daemon/control.mjs';
import { run } from '../exec.mjs';

export async function openPage(paths, { print, input, output, execute = run, platform = process.platform }) {
  if (print && !(input.isTTY && output.isTTY)) {
    throw new Error('Use agent-hub open --print in an interactive terminal.');
  }
  await ensureDaemon(paths);
  const [{ port }, raw] = await Promise.all([
    readFile(paths.page, 'utf8').then(JSON.parse),
    readFile(paths.pageToken, 'utf8'),
  ]).catch(() => { throw new Error('The AgentHub page is unavailable. Restart AgentHub and try again.'); });
  const token = raw.trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('The AgentHub page address is invalid. Restart AgentHub and try again.');
  }
  const url = `http://127.0.0.1:${port}/#t=${token}`;
  if (print) {
    output.write(url + '\n');
    return;
  }
  const command = platform === 'win32' ? ['cmd.exe', '/d', '/v:off', '/c', 'start', '', url]
    : [platform === 'darwin' ? 'open' : 'xdg-open', url];
  const result = await execute(command, { timeoutMs: 10_000 });
  if (result.code !== 0) throw new Error('Could not open your browser. Run agent-hub open --print to get the link.');
}
