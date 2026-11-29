import { open, mkdir, link, lstat, rm, symlink } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { Readable, pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { safeLink, TREE_LIMITS } from './tree.mjs';

const BLOCK = 512;
const META_LIMIT = 1024 * 1024;
const text = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytes.indexOf(0) < 0 ? bytes.length : bytes.indexOf(0)));

function number(bytes) {
  if (bytes[0] === 0x80) {
    const value = Number(BigInt('0x' + Buffer.from(bytes.subarray(1)).toString('hex')));
    if (Number.isSafeInteger(value)) return value;
  }
  const value = text(bytes).trim();
  if (/^[0-7]*$/.test(value)) return parseInt(value || '0', 8);
  throw new Error('The tar archive contains an invalid number.');
}

function header(block) {
  const checksum = block.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
  if (number(block.subarray(148, 156)) !== checksum) throw new Error('A tar header checksum is invalid.');
  const prefix = block.subarray(257, 263).equals(Buffer.from('ustar\0')) ? text(block.subarray(345, 500)) : '';
  const name = text(block.subarray(0, 100));
  return {
    type: String.fromCharCode(block[156] || 48),
    name: prefix ? prefix + '/' + name : name,
    link: text(block.subarray(157, 257)),
    size: number(block.subarray(124, 136)),
    mode: number(block.subarray(100, 108)),
  };
}

class TarReader {
  #chunk = Buffer.alloc(0);
  constructor(stream) { this.stream = stream[Symbol.asyncIterator](); }
  async take(size, sink) {
    while (size) {
      if (!this.#chunk.length) {
        const next = await this.stream.next();
        if (next.done) throw new Error('The tar archive is incomplete.');
        this.#chunk = next.value;
      }
      const length = Math.min(size, this.#chunk.length);
      if (sink) await sink(this.#chunk.subarray(0, length));
      this.#chunk = this.#chunk.subarray(length);
      size -= length;
    }
  }
  async bytes(size) {
    const chunks = [];
    await this.take(size, chunk => chunks.push(chunk));
    return Buffer.concat(chunks, size);
  }
  async trailing() {
    let total = this.#chunk.length;
    if (this.#chunk.some(Boolean)) throw new Error('The tar archive contains data after its end.');
    for (;;) {
      const next = await this.stream.next();
      if (next.done) return;
      total += next.value.length;
      if (total > META_LIMIT || next.value.some(Boolean)) throw new Error('The tar archive contains data after its end.');
    }
  }
}

function pax(buffer) {
  const entries = Object.create(null);
  let start = 0;
  while (start < buffer.length) {
    const space = buffer.indexOf(32, start);
    const count = space < 0 ? '' : buffer.toString('ascii', start, space);
    const end = start + Number(count);
    const eq = buffer.indexOf(61, space + 1);
    if (!/^\d{1,7}$/.test(count) || eq <= space || eq >= end - 1 || buffer[end - 1] !== 10 || end > buffer.length) {
      throw new Error('The tar archive has invalid extended metadata.');
    }
    const key = text(buffer.subarray(space + 1, eq));
    if (key.startsWith('GNU.sparse') || key.startsWith('SCHILY.realsize')) throw new Error('Sparse tar files are unsupported.');
    entries[key] = text(buffer.subarray(eq + 1, end - 1));
    start = end;
  }
  return entries;
}

export function archivePath(value, linkTarget = false) {
  if (!value || value.length > 4096 || /[\\:\x00-\x1f]/.test(value) || value.startsWith('/')) {
    throw new Error('The archive contains an unsafe path.');
  }
  const parts = value.split('/').filter(part => part && part !== '.');
  const invalid = part => part === '..' ? !linkTarget :
    /[. ]$/.test(part) || /^\.git$/i.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
  if (parts.some(invalid)) {
    throw new Error('The archive contains an unsafe path.');
  }
  return parts.join('/');
}

async function parseTar(reader, root, { maxFiles, maxTotalBytes }) {
  const seen = new Set();
  const directories = new Set(['']);
  const regulars = new Set();
  const links = [];
  let global = {}, entry = {}, count = 0, materialized = 0, expanded = 0;

  function countPath() {
    if (++materialized > maxFiles) throw new Error('The release has too many unpacked paths.');
  }

  async function parentFor(name) {
    let prefix = '';
    for (const part of name.split('/').slice(0, -1)) {
      prefix = prefix ? prefix + '/' + part : part;
      if (directories.has(prefix)) continue;
      if (seen.has(prefix)) throw new Error('A tar entry would pass through a file or link.');
      countPath();
      await mkdir(join(root, prefix), { mode: 0o700 });
      directories.add(prefix);
    }
  }

  for (;;) {
    const block = await reader.bytes(BLOCK);
    if (block.every(byte => byte === 0)) {
      if ((await reader.bytes(BLOCK)).some(Boolean)) throw new Error('The tar end marker is invalid.');
      await reader.trailing();
      break;
    }
    if (++count > maxFiles) throw new Error('The release has too many archive entries.');
    const item = header(block);
    if (['x', 'g', 'L', 'K'].includes(item.type)) {
      if (item.size > META_LIMIT || (expanded += item.size) > maxTotalBytes) throw new Error('The tar metadata exceeds the size limit.');
      const buffer = await reader.bytes(item.size);
      await reader.take((BLOCK - item.size % BLOCK) % BLOCK);
      if (item.type === 'g') {
        const metadata = pax(buffer);
        if (['path', 'linkpath', 'size'].some(key => Object.hasOwn(metadata, key))) throw new Error('Global tar metadata changes file paths or sizes.');
        global = { ...global, ...metadata };
      } else if (item.type === 'x') entry = { ...entry, ...pax(buffer) };
      else entry[item.type === 'L' ? 'path' : 'linkpath'] = text(buffer);
      continue;
    }
    const metadata = { ...global, ...entry };
    entry = {};
    const name = archivePath(metadata.path ?? item.name);
    const size = Object.hasOwn(metadata, 'size') && /^\d+$/.test(metadata.size) ? Number(metadata.size) : item.size;
    if (Object.hasOwn(metadata, 'size') && !/^\d+$/.test(metadata.size)) throw new Error('The tar entry has an invalid size.');
    if (!Number.isSafeInteger(size) || size < 0 || (expanded += size) > maxTotalBytes) throw new Error('The release exceeds the unpacked size limit.');
    if (!['0', '1', '2', '5'].includes(item.type)) throw new Error('The tar archive contains an unsupported file type.');
    if (item.type !== '0' && size !== 0) throw new Error('A tar directory or link has unexpected content.');
    if ((!name && item.type !== '5') || seen.has(name) || (directories.has(name) && item.type !== '5')) {
      throw new Error('The tar archive contains conflicting paths.');
    }
    seen.add(name);
    await parentFor(name);
    const path = join(root, name);
    if (item.type === '5') {
      if (!directories.has(name)) {
        countPath();
        await mkdir(path, { mode: 0o700 });
      }
      directories.add(name);
      continue;
    }
    countPath();
    if (item.type === '0') {
      const fd = await open(path, 'wx', item.mode & 0o111 ? 0o700 : 0o600);
      try { await reader.take(size, chunk => fd.writeFile(chunk)); } finally { await fd.close(); }
      regulars.add(name);
    } else {
      const target = archivePath(metadata.linkpath ?? item.link, item.type === '2') || '.';
      const pathFromRoot = item.type === '2' ? posix.normalize(posix.join(dirname(name), target)) : target;
      if (pathFromRoot === '..' || pathFromRoot.startsWith('../')) throw new Error('A tar link points outside the release.');
      links.push({ type: item.type, path, target });
    }
    await reader.take((BLOCK - size % BLOCK) % BLOCK);
  }

  for (const item of links.filter(item => item.type === '1')) {
    if (!regulars.has(item.target) || !(await lstat(join(root, item.target))).isFile()) {
      throw new Error('A tar hardlink must point to a regular file inside the archive.');
    }
    await link(join(root, item.target), item.path);
  }
  for (const item of links.filter(item => item.type === '2')) await symlink(item.target, item.path);
  for (const item of links.filter(item => item.type === '2')) await safeLink(root, item.path);
}

export async function extractTarGz(archive, destination, options = {}) {
  await mkdir(destination, { mode: 0o700 });
  const gunzip = createGunzip();
  pipeline(Readable.from([archive]), gunzip, () => {});
  try {
    await parseTar(new TarReader(gunzip), destination, { ...TREE_LIMITS, ...options });
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  } finally {
    gunzip.destroy();
  }
}
