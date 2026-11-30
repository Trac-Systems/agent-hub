import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalPath } from '../install/data-archive.mjs';
import { inside } from '../install/tree.mjs';
import { expandString } from '../manifest/expand.mjs';
import { keyPathTemplate, keyRelativePath } from '../manifest/key-path.mjs';
import { decodeBase64, MAX_FILE_BYTES, MAX_PLAINTEXT_BYTES, MAX_RECORDS } from './backup.mjs';
import { KeysError } from './error.mjs';

export const missing = error => { if (error.code !== 'ENOENT') throw error; };
const folded = path => path.normalize('NFC').toLowerCase();
export const under = (root, path) => path === root || path.startsWith(root + '/');
const maxData = Math.floor(MAX_PLAINTEXT_BYTES * 3 / 4);

export async function keyLayout(entry, paths) {
  const root = await canonicalPath(entry.data);
  const home = await realpath(paths.home);
  if (!isAbsolute(entry.data) || ((inside(home, root) || inside(root, home)) &&
      root !== join(home, 'data', entry.manifest.id))) throw new KeysError('The app data folder is unsafe for key operations.');
  const keys = new Map();
  const seen = new Set();
  for (const key of entry.manifest.keys ?? []) {
    const roots = key.files.map(file => {
      if (!keyPathTemplate(file)) throw new KeysError('A declared key path is outside the app data folder.');
      const template = file === '{config}' ? entry.manifest.paths.config : file;
      const expanded = expandString(template, { data: entry.data });
      const path = relative(entry.data, resolve(entry.data, expanded)).split(sep).join('/');
      if (!keyRelativePath(path) || !inside(entry.data, resolve(entry.data, expanded))) {
        throw new KeysError('A declared key path is outside the app data folder.');
      }
      const name = folded(path);
      if ([...seen].some(other => under(other, name) || under(name, other))) {
        throw new KeysError('Declared key paths overlap.');
      }
      seen.add(name);
      return path;
    });
    keys.set(key.id, { ...key, roots });
  }
  return { root, keys };
}

// Check each component so a dangling link or a link in a parent cannot redirect access.
async function locate(root, path) {
  let target = root;
  const parts = path.split('/');
  for (let i = 0; i <= parts.length; i++) {
    const stat = await lstat(target).catch(missing);
    if (stat?.isSymbolicLink() || (stat && i < parts.length && !stat.isDirectory())) {
      throw new KeysError('Declared key paths must use regular files and directories with no symlinks.');
    }
    if (i === parts.length) return { target, stat };
    if (!stat) return { target: join(root, path) };
    target = join(target, parts[i]);
  }
}

const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

export function recordBudget() {
  let count = 0, size = 0;
  return (path, bytes = 0) => {
    size += bytes;
    if (!keyRelativePath(path) || ++count > MAX_RECORDS || size > maxData) {
      throw new KeysError('This selection exceeds the backup file count or size limit.');
    }
  };
}

async function readKeyFile(target, stat) {
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new KeysError('Each key file must be a regular file no larger than 1 MiB.');
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const buffer = Buffer.alloc(stat.size + 1);
  try {
    const before = await file.stat();
    if (identity(before) !== identity(stat) || (await realpath(target)) !== target) {
      throw new KeysError('A key file changed while AgentHub read it.');
    }
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size || identity(await file.stat()) !== identity(stat)) {
      throw new KeysError('A key file changed while AgentHub read it.');
    }
    return buffer.subarray(0, offset).toString('base64');
  } finally {
    buffer.fill(0);
    await file.close();
  }
}

export async function snapshot(root, roots, budget = recordBudget(), { metadataOnly = false, rejectHardLinks = false } = {}) {
  const records = [];
  const names = new Set();
  async function visit(path, top = false) {
    const { target, stat } = await locate(root, path);
    if (!stat && top) return;
    if (!stat) throw new KeysError('A key file changed while AgentHub read it.');
    const name = folded(path);
    if (names.has(name)) throw new KeysError('Key files must have distinct names across case and Unicode normalization.');
    names.add(name);
    const mode = stat.mode & 0o777;
    if (stat.isDirectory()) {
      budget(path);
      records.push({ path, type: 'directory', mode });
      for (const name of (await readdir(target)).sort()) await visit(path + '/' + name);
      if (identity(await lstat(target)) !== identity(stat)) throw new KeysError('A key directory changed while AgentHub read it.');
    } else {
      if (!stat.isFile()) throw new KeysError('Declared keys must use regular files and directories.');
      if (rejectHardLinks && stat.nlink !== 1) throw new KeysError('Shared key files must have no hard links.');
      budget(path, metadataOnly ? 0 : stat.size);
      records.push({ path, type: 'file', mode, ...(!metadataOnly && { bytes: await readKeyFile(target, stat) }) });
    }
  }
  for (const path of roots) await visit(path, true);
  return records;
}

export function validateRecords(records, roots, budget) {
  if (!Array.isArray(records) || !records.length || records.length > MAX_RECORDS) throw new KeysError('The backup has an invalid key file list.');
  const byPath = new Map();
  const names = new Set();
  for (const item of records) {
    if (!keyRelativePath(item?.path) || !roots.some(root => under(root, item.path)) || names.has(folded(item.path)) ||
        !Number.isInteger(item.mode) || item.mode < 0 || item.mode > 0o777 || !['file', 'directory'].includes(item.type)) {
      throw new KeysError('The backup contains a path outside the declared key files or has invalid metadata.');
    }
    const bytes = item.type === 'file' ? decodeBase64(item.bytes, MAX_FILE_BYTES).length : 0;
    budget(item.path, bytes);
    byPath.set(item.path, { path: item.path, type: item.type, mode: item.mode, ...(item.type === 'file' && { bytes: item.bytes }) });
    names.add(folded(item.path));
  }
  const present = roots.filter(root => byPath.has(root));
  for (const path of byPath.keys()) {
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (!present.includes(path) && byPath.get(parent)?.type !== 'directory') {
      throw new KeysError('The backup has an incomplete key directory.');
    }
  }
  return { roots: present, records: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path, 'en')) };
}

export async function writeRecords(root, records) {
  for (const item of records) {
    const dest = join(root, item.path);
    if (item.type === 'directory') {
      await mkdir(dest, { mode: 0o700, recursive: true });
    } else {
      await mkdir(dirname(dest), { mode: 0o700, recursive: true });
      const file = await open(dest, 'wx', 0o600);
      const bytes = Buffer.from(item.bytes, 'base64');
      try {
        if (process.platform !== 'win32') await file.chmod(0o600);
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        bytes.fill(0);
        await file.close();
      }
    }
  }
}

async function ensureKeyParent(root, path) {
  if (await canonicalPath(root) !== root) throw new KeysError('The app data folder changed during restore.');
  const { target } = await locate(root, path);
  await mkdir(dirname(target), { mode: 0o700, recursive: true });
  if (await realpath(dirname(target)) !== dirname(target)) throw new KeysError('The key’s parent folder changed during restore.');
  return locate(root, path);
}

export async function stageReplacement(root, path, records, before, scratch) {
  const { target, stat } = await ensureKeyParent(root, path);
  const original = before.find(file => file.path === path);
  if (Boolean(stat) !== Boolean(original) || (stat && original.type !== (stat.isFile() ? 'file' : 'directory')) ||
      (stat && !stat.isFile() && !stat.isDirectory())) throw new KeysError('A key file changed during restore.');
  const dir = await mkdtemp(join(dirname(target), '.agenthub-keys-'));
  scratch.push(dir);
  await writeRecords(dir, records.filter(file => under(path, file.path))
    .map(file => ({ ...file, path: 'new' + file.path.slice(path.length) })));
  if (original?.type === 'file') {
    await writeRecords(dir, [{ ...original, path: 'old' }]);
    if (process.platform !== 'win32') await chmod(join(dir, 'old'), original.mode);
  }
  return { root, path, dir, target, originalType: original?.type, originalIdentity: stat && identity(stat) };
}

export async function activateReplacement(swap) {
  const { target, stat } = await locate(swap.root, swap.path);
  if ((stat && identity(stat)) !== swap.originalIdentity || await realpath(dirname(target)) !== dirname(target)) {
    throw new KeysError('A key file changed during restore.');
  }
  if (swap.originalType === 'directory') {
    await rename(target, join(swap.dir, 'old'));
    swap.moved = true;
  }
  await rename(join(swap.dir, 'new'), target);
  swap.installed = true;
}

export async function undoReplacement(swap) {
  if (!swap.installed && !swap.moved) return;
  const { dir, target, originalType, installed, moved } = swap;
  await locate(swap.root, swap.path);
  if (await realpath(dirname(target)) !== dirname(target)) throw new KeysError('The key’s parent folder changed during recovery.');
  const old = join(dir, 'old');
  if (installed && originalType === 'file') return rename(old, target);
  if (installed) await rename(target, join(dir, 'failed')).catch(missing);
  if (moved) await rename(old, target);
}

export async function archiveSize(root) {
  let size = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const stat = await lstat(path).catch(missing);
    if (stat?.isDirectory()) size += await archiveSize(path);
    else if (stat?.isFile()) size += stat.size;
  }
  return size;
}
