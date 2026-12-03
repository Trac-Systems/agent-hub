import { createHash } from 'node:crypto';
import { constants, createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, readdir, readlink, realpath, mkdir, copyFile, chmod, symlink, stat, unlink } from 'node:fs/promises';
import pathTools, { dirname, join, relative, isAbsolute, sep } from 'node:path';
import { renameInstallPath } from './rename.mjs';

export const TREE_LIMITS = { maxFiles: 50_000, maxTotalBytes: 1024 * 1024 * 1024 };

function insideRelative(rel, paths) {
  return rel !== '..' && !rel.startsWith('..' + paths.sep) && !paths.isAbsolute(rel);
}

export const inside = (root, path) => insideRelative(relative(root, path), pathTools);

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

function unnamespace(path, paths) {
  // Junctions may be returned with the Windows extended-length path prefix.
  return paths.sep === '\\' ? path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '') : path;
}

export function relativeLinkPath(root, path, target, paths = pathTools) {
  const resolved = paths.resolve(paths.dirname(unnamespace(path, paths)), unnamespace(target, paths));
  const rel = paths.relative(unnamespace(root, paths), resolved);
  return insideRelative(rel, paths) ? rel.split(paths.sep).join('/') || '.' : undefined;
}

async function inspectLink(root, path, target) {
  target ??= await readlink(path);
  const absolute = isAbsolute(target);
  const realRoot = await realpath(root);
  if (!relativeLinkPath(root, path, target) && !(absolute && relativeLinkPath(realRoot, path, target))) {
    throw new Error('A release link points outside the release.');
  }
  const normalized = relativeLinkPath(realRoot, path, await realpath(path));
  if (!normalized) throw new Error('A release link points outside the release.');
  return { target, absolute, normalized };
}

export async function safeLink(root, path) {
  return (await inspectLink(root, path)).target;
}

export async function treeSnapshot(root, { legacyLinks = false } = {}) {
  if (!(await lstat(root)).isDirectory()) throw new Error('The staged release folder is missing.');
  const hash = createHash('sha256');
  const files = [];
  for await (const { path, file, stat } of walkTree(root)) {
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([file, 'directory', stat.mode & 0o777]) + '\n');
    } else if (stat.isSymbolicLink()) {
      const { target, absolute, normalized } = await inspectLink(root, path);
      hash.update(JSON.stringify([file, 'link', legacyLinks && !absolute ? target : normalized]) + '\n');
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

async function writeRebasedLink(root, path, { normalized, directory }, preserveAbsolute = false) {
  const target = join(root, normalized);
  if (process.platform === 'win32') await symlink(target, path, directory ? 'junction' : 'file');
  else await symlink(preserveAbsolute ? target : relative(dirname(path), target) || '.', path);
}

export async function moveReleaseTree(source, destination, onMoved, renamePath = renameInstallPath) {
  const links = [];
  for await (const { file, path, stat: info } of walkTree(source)) {
    if (!info.isSymbolicLink()) continue;
    const target = await readlink(path);
    if (!isAbsolute(target)) continue;
    const { normalized } = await inspectLink(source, path, target);
    links.push({ file, normalized, directory: (await stat(path)).isDirectory() });
  }
  await renamePath(source, destination);
  onMoved();
  for (const link of links) {
    const path = join(destination, link.file);
    await unlink(path);
    await writeRebasedLink(destination, path, link);
  }
}

async function copyTree(source, destination, { skip, preserveModes = false } = {}) {
  if (inside(source, destination)) throw new Error('The staging folder cannot be inside the local release.');
  await mkdir(destination, { mode: 0o700 });
  const links = [];
  const directories = [];
  for await (const { file, path, stat: info } of walkTree(source, { skip })) {
    const target = join(destination, file);
    if (info.isDirectory()) {
      await mkdir(target, { mode: 0o700 });
      if (preserveModes) directories.push({ target, mode: info.mode & 0o777 });
    } else if (info.isSymbolicLink()) {
      const link = await inspectLink(source, path);
      links.push({ ...link, path: target, directory: (link.absolute || process.platform === 'win32') && (await stat(path)).isDirectory() });
    } else {
      await copyFile(path, target, preserveModes ? constants.COPYFILE_FICLONE : 0);
      await chmod(target, preserveModes ? info.mode & 0o777 : info.mode & 0o111 ? 0o700 : 0o600);
    }
  }
  for (const link of links) {
    if (link.absolute) await writeRebasedLink(destination, link.path, link, preserveModes);
    else await symlink(link.target, link.path, link.directory ? 'dir' : 'file');
  }
  for (const link of links) await safeLink(destination, link.path);
  for (const { target, mode } of directories.reverse()) await chmod(target, mode);
}

export function copyLocalTree(source, destination) {
  return copyTree(source, destination, { skip: (_, name) => ['.git', 'node_modules'].includes(name.toLowerCase()) });
}

export function copyReviewedTree(source, destination) {
  return copyTree(source, destination, { preserveModes: true });
}
