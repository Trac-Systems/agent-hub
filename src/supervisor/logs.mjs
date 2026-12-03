import { appendFileSync, renameSync, statSync } from 'node:fs';
import { glob, open } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_READ_BYTES = MAX_LOG_BYTES;

export function capturedPath(paths, id) {
  return join(paths.logs, id + '.log');
}

export function captureLogs(child, file, redactor, { maxBytes = MAX_LOG_BYTES, copies = 3, onError = () => {} } = {}) {
  let size = fileSize(file);
  const write = value => {
    try {
      const data = Buffer.from(value);
      for (let offset = 0; offset < data.length;) {
        if (size >= maxBytes) {
          for (let index = copies; index >= 1; index--) {
            const previous = index === 1 ? file : file + '.' + (index - 1);
            try { renameSync(previous, file + '.' + index); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
          size = 0;
        }
        const part = data.subarray(offset, offset + maxBytes - size);
        appendFileSync(file, part, { mode: 0o600 });
        offset += part.length;
        size += part.length;
      }
    } catch { onError(); }
  };
  for (const source of [child.stdout, child.stderr]) {
    const stream = redactor.stream(write);
    source.on('data', chunk => stream.push(chunk));
    source.once('close', () => stream.flush());
  }
  return write;
}

function fileSize(file) {
  try { return statSync(file).size; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return 0; }
}

async function tailBuffer(file, limit) {
  const handle = await open(file, 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!handle) return;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return;
    const { size } = stat;
    const length = Math.min(size, limit);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return { data: buffer.subarray(0, bytesRead), truncated: size > length };
  } finally {
    await handle.close();
  }
}

function logLines(text, lines, truncated) {
  const result = text.replace(/\r?\n$/, '').split(/\r?\n/);
  if (truncated) result.shift();
  return result.length === 1 && result[0] === '' ? [] : result.slice(-lines);
}

async function tailCaptured(file, lines) {
  const buffers = [];
  let remaining = MAX_READ_BYTES, breaks = 0, truncated = false;
  for (const path of [file, ...[1, 2, 3].map(index => file + '.' + index)]) {
    const part = await tailBuffer(path, remaining);
    if (!part) continue;
    buffers.unshift(part.data);
    remaining -= part.data.length;
    truncated = part.truncated;
    for (const byte of part.data) if (byte === 10) breaks++;
    if (breaks > lines || remaining === 0) break;
  }
  return logLines(Buffer.concat(buffers).toString('utf8'), lines, truncated).join('\n');
}

export async function tailLogs({ patterns = [], captured, cwd, lines }) {
  if (captured) return tailCaptured(captured, lines);
  const matching = new Set();
  for (const pattern of patterns) {
    for await (const file of glob(pattern, { cwd })) matching.add(resolve(cwd, file));
  }
  const files = [...matching].map(file => ({ file, time: statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.time - a.time);
  let result = [];
  for (const { file } of files) {
    const part = await tailBuffer(file, MAX_READ_BYTES);
    if (!part) continue;
    result = [...logLines(part.data.toString('utf8'), lines - result.length, part.truncated), ...result];
    if (result.length >= lines) break;
  }
  return result.join('\n');
}
