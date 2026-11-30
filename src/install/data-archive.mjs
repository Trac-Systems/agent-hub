import { chmod, lstat, mkdir, readdir, realpath, rmdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export async function canonicalPath(path) {
  try { return await realpath(path); }
  catch (error) {
    const parent = dirname(path);
    if (error.code !== 'ENOENT' || parent === path) throw error;
    return resolve(await canonicalPath(parent), basename(path));
  }
}

export async function archiveRoot(paths, { create = false } = {}) {
  const root = paths.dataArchive;
  if (create) await mkdir(root, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await lstat(root).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return;
  if (!info.isDirectory() || (process.getuid && process.getuid() !== info.uid)) {
    throw new Error('The app data archive must be a private directory owned by you.');
  }
  if (create && process.platform !== 'win32' && (info.mode & 0o077)) await chmod(root, 0o700);
  return root;
}

export async function createArchive(paths, prefix, now, create) {
  const root = await archiveRoot(paths, { create: true });
  for (let offset = 0; ; offset += 1000) {
    const stamp = new Date(now + offset).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const path = join(root, prefix + '-' + stamp);
    const lock = path + '.lock';
    try {
      await mkdir(lock, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      continue;
    }
    try {
      if (await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      })) continue;
      await create(path);
      return path;
    } finally {
      await rmdir(lock).catch(() => {});
    }
  }
}

export async function archiveEntries(paths) {
  const root = await archiveRoot(paths);
  if (!root) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const markers = new Set(entries.filter(entry => entry.isFile() && entry.name.endsWith('.keys')).map(entry => entry.name));
  return entries.flatMap(entry => {
    const keyArchive = markers.has(entry.name + '.keys');
    const match = entry.isDirectory() && (keyArchive ? /^([a-z0-9-]{2,40})-keys-(\d{8}T\d{6}Z)$/
      : /^([a-z0-9-]{2,40})-(\d{8}T\d{6}Z)$/).exec(entry.name);
    return match ? [{ appId: match[1], stamp: match[2], path: join(root, entry.name), keyArchive }] : [];
  }).sort((a, b) => b.stamp.localeCompare(a.stamp));
}
