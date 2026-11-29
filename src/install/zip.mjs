import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import { archivePath } from './tar.mjs';
import { TREE_LIMITS } from './tree.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true });
const invalid = () => new Error('The ZIP archive is malformed or uses an unsupported feature.');

function directory(archive) {
  const minimum = Math.max(0, archive.length - 22 - 0xffff);
  for (let offset = archive.length - 22; offset >= minimum; offset--) {
    if (archive.readUInt32LE(offset) !== 0x06054b50 || offset + 22 + archive.readUInt16LE(offset + 20) !== archive.length) continue;
    const count = archive.readUInt16LE(offset + 10);
    const size = archive.readUInt32LE(offset + 12);
    const start = archive.readUInt32LE(offset + 16);
    if (archive.readUInt32LE(offset + 4) || archive.readUInt16LE(offset + 8) !== count ||
        count === 0xffff || start + size !== offset) throw invalid();
    return { count, start, end: offset };
  }
  throw invalid();
}

function entries(archive, { maxFiles, maxTotalBytes }) {
  const { count, start, end } = directory(archive);
  if (count > maxFiles) throw new Error('The release has too many archive entries.');
  const paths = new Set();
  const ranges = [];
  const files = [];
  let total = 0;
  let offset = start;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || archive.readUInt32LE(offset) !== 0x02014b50) throw invalid();
    const flags = archive.readUInt16LE(offset + 8);
    const method = archive.readUInt16LE(offset + 10);
    const checksum = archive.readUInt32LE(offset + 16);
    const compressed = archive.readUInt32LE(offset + 20);
    const length = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const nameEnd = offset + 46 + nameLength;
    const next = nameEnd + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
    const mode = archive.readUInt32LE(offset + 38) >>> 16;
    const local = archive.readUInt32LE(offset + 42);
    const fileType = mode & 0o170000;
    if (next > end || archive.readUInt16LE(offset + 34) || flags & ~0x080e ||
        ![0, 8].includes(method) || ![0, 0o100000, 0o040000].includes(fileType) ||
        (method === 0 && compressed !== length)) throw invalid();
    const nameBytes = archive.subarray(offset + 46, nameEnd);
    const rawName = decoder.decode(nameBytes);
    const folder = rawName.endsWith('/');
    const name = archivePath(rawName);
    if (!name || paths.has(name) || (folder && length) || (fileType === 0o040000 && !folder) ||
        (fileType === 0o100000 && folder)) throw invalid();
    if ((total += length) > maxTotalBytes) throw new Error('The release exceeds the unpacked size limit.');
    paths.add(name);
    if (local + 30 > start || archive.readUInt32LE(local) !== 0x04034b50 ||
        archive.readUInt16LE(local + 6) !== flags || archive.readUInt16LE(local + 8) !== method ||
        archive.readUInt16LE(local + 26) !== nameLength ||
        !archive.subarray(local + 30, local + 30 + nameLength).equals(nameBytes)) throw invalid();
    const data = local + 30 + nameLength + archive.readUInt16LE(local + 28);
    if (data + compressed > start) throw invalid();
    ranges.push([local, data + compressed]);
    offset = next;
    files.push({ name, folder, mode, method, length, checksum, bytes: archive.subarray(data, data + compressed) });
  }
  ranges.sort((a, b) => a[0] - b[0]);
  if (offset !== end || ranges.some(([start], i) => i && ranges[i - 1][1] > start)) throw invalid();
  return files;
}

async function unpackEntry(file, path) {
  let length = 0, checksum = 0;
  const output = file.folder ? new Writable({ write: (_chunk, _encoding, done) => done() }) :
    createWriteStream(path, { flags: 'wx', mode: file.mode & 0o111 ? 0o700 : 0o600 });
  await pipeline(Readable.from([file.bytes]), ...(file.method === 0 ? [] : [createInflateRaw()]), async function* (source) {
    for await (const chunk of source) {
      length += chunk.length;
      if (length > file.length) throw invalid();
      checksum = crc32(chunk, checksum);
      yield chunk;
    }
    if (length !== file.length || checksum !== file.checksum) throw invalid();
  }, output);
}

export async function extractZip(archive, destination, options = {}) {
  const limits = { ...TREE_LIMITS, ...options };
  const files = entries(archive, limits);
  await mkdir(destination, { mode: 0o700 });
  try {
    const directories = new Set();
    const regulars = new Set(files.filter(file => !file.folder).map(file => file.name));
    for (const file of files) {
      const parts = file.name.split('/');
      if (!file.folder) parts.pop();
      let prefix = '';
      for (const part of parts) {
        prefix = prefix ? prefix + '/' + part : part;
        if (directories.has(prefix)) continue;
        if (regulars.has(prefix)) throw invalid();
        directories.add(prefix);
        if (regulars.size + directories.size > limits.maxFiles) throw new Error('The release has too many unpacked paths.');
        await mkdir(join(destination, prefix), { mode: 0o700 });
      }
      await unpackEntry(file, join(destination, file.name));
    }
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}
