import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, readdir, readlink, realpath, mkdir, copyFile, chmod, symlink } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';

export const TREE_LIMITS = { maxFiles: 50_000, maxTotalBytes: 1024 * 1024 * 1024 };

export function inside(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function readReleaseJson(root, path, fallback) {
  let file;
  try { file = realpathSync(path); }
  catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
  if (!inside(realpathSync(root), file)) throw new Error('A release file points outside the release.');
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('A release metadata file is not a regular file within the size limit.');
  return JSON.parse(readFileSync(file, 'utf8'));
}

export async function* walkTree(root, { skip = () => false, limits = TREE_LIMITS } = {}) {
  let entries = 0;
  let bytes = 0;
  async function* visit(prefix) {
    const dir = join(root, prefix);
    for (const name of (await readdir(dir)).sort()) {
      const file = prefix ? prefix + '/' + name : name;
      if (skip(file, name)) continue;
      const path = join(root, file);
      const stat = await lstat(path);
      if (++entries > limits.maxFiles) throw new Error('The release has too many files.');
      if (stat.isFile() && (bytes += stat.size) > limits.maxTotalBytes) throw new Error('The release exceeds the unpacked size limit.');
      if (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink()) {
        throw new Error('The release contains a special file.');
      }
      yield { file, path, stat };
      if (stat.isDirectory()) yield* visit(file);
    }
  }
  yield* visit('');
}

export async function safeLink(root, path) {
  const target = await readlink(path);
  if (!inside(root, resolve(path, '..', target)) || isAbsolute(target) ||
      !inside(await realpath(root), await realpath(path))) {
    throw new Error('A release link points outside the release.');
  }
  return target;
}

export async function treeSnapshot(root) {
  if (!(await lstat(root)).isDirectory()) throw new Error('The staged release folder is missing.');
  const hash = createHash('sha256');
  const files = [];
  for await (const { path, file, stat } of walkTree(root)) {
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([file, 'directory', stat.mode & 0o777]) + '\n');
    } else if (stat.isSymbolicLink()) {
      hash.update(JSON.stringify([file, 'link', await safeLink(root, path)]) + '\n');
      files.push(file);
    } else {
      const fileHash = createHash('sha256');
      for await (const chunk of createReadStream(path)) fileHash.update(chunk);
      hash.update(JSON.stringify([file, 'file', stat.mode & 0o777, fileHash.digest('hex')]) + '\n');
      files.push(file);
    }
  }
  return { treeHash: hash.digest('hex'), files };
}

export async function copyLocalTree(source, destination) {
  if (inside(source, destination)) throw new Error('The staging folder cannot be inside the local release.');
  await mkdir(destination, { mode: 0o700 });
  const links = [];
  for await (const { file, path, stat } of walkTree(source, {
    skip: (_, name) => ['.git', 'node_modules'].includes(name.toLowerCase()),
  })) {
    const target = join(destination, file);
    if (stat.isDirectory()) await mkdir(target, { mode: 0o700 });
    else if (stat.isSymbolicLink()) links.push({ path: target, target: await safeLink(source, path) });
    else {
      await copyFile(path, target);
      await chmod(target, stat.mode & 0o111 ? 0o700 : 0o600);
    }
  }
  for (const link of links) await symlink(link.target, link.path);
  for (const link of links) await safeLink(destination, link.path);
}
