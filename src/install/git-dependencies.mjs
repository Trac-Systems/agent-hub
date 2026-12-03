import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { download } from '../sources/http.mjs';
import { renameInstallPath } from './rename.mjs';
import { extractTarGz } from './tar.mjs';
import { readReleaseJson, walkTree } from './tree.mjs';

const ARCHIVES = '.agent-hub-git';
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_COMMITS = 16;
const GITHUB_SPEC = /^(?:github:|(?:git\+)?https:\/\/github\.com\/|(?:git\+)?ssh:\/\/git@github\.com\/|git:\/\/github\.com\/|git@github\.com:)?([a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+)(?:#(.*))?$/i;
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/;
const PACKAGE_VERSION = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;

export function gitPin(spec) {
  if (typeof spec !== 'string') return;
  if (spec.length > 2048 || /[\x00-\x1f]/.test(spec)) return;
  const match = GITHUB_SPEC.exec(spec);
  if (!match) {
    if (!/^(?:git[+:]|github:|gitlab:|bitbucket:|ssh:|git@)/i.test(spec)) return;
    throw new Error('The hub can only install Git dependencies from public GitHub repositories.');
  }
  const repo = match[1].replace(/\.git$/i, '');
  if (!/^[a-z0-9-]+\/[a-z0-9_-][a-z0-9_.-]*$/i.test(repo) || !/^[a-f0-9]{40}$/i.test(match[2] ?? '')) {
    throw new Error('Git dependencies must use a full 40-character commit SHA. Branches, tags and short SHAs are not supported.');
  }
  const commit = match[2].toLowerCase();
  return { repo, commit, id: repo.toLowerCase() + '#' + commit };
}

const CODELOAD = /^https:\/\/codeload\.github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/tar\.gz\/([a-f0-9]{40})$/i;

/** A lockfile entry that installs a GitHub commit archive with a locked digest. */
export function archivePin(entry) {
  const match = typeof entry?.resolved === 'string' && !entry.link && CODELOAD.exec(entry.resolved);
  if (!match || typeof entry.integrity !== 'string' || !entry.integrity) return;
  return { repo: match[1], commit: match[2].toLowerCase(), id: match[1].toLowerCase() + '#' + match[2].toLowerCase() };
}

function specMaps(pkg) {
  return SECTIONS.map(section => pkg[section] ?? {});
}

async function digest(file) {
  const hashes = ['sha256', 'sha384', 'sha512'].map(algorithm => [algorithm, createHash(algorithm)]);
  for await (const chunk of createReadStream(file)) for (const [, hash] of hashes) hash.update(chunk);
  return Object.fromEntries(hashes.map(([algorithm, hash]) => [algorithm, algorithm + '-' + hash.digest('base64')]));
}

async function packCommit(scratch, pin, fetch, pack) {
  const url = 'https://codeload.github.com/' + pin.repo + '/tar.gz/' + pin.commit;
  const archive = await download((target, options) => {
    if (new URL(target).origin !== 'https://codeload.github.com') {
      throw new Error('The pinned GitHub download redirected away from GitHub.');
    }
    return fetch(target, options);
  }, url, { maxBytes: MAX_BYTES, timeoutMs: 30_000 });
  const extracted = join(scratch, 'source');
  const packed = join(scratch, 'packed');
  await extractTarGz(archive, extracted, { maxFiles: 5000, maxTotalBytes: 64 * 1024 * 1024 });
  const roots = await readdir(extracted, { withFileTypes: true });
  if (roots.length !== 1 || !roots[0].isDirectory() || !roots[0].name.endsWith('-' + pin.commit)) {
    throw new Error('The GitHub archive does not identify the exact commit in the lockfile.');
  }
  const source = join(extracted, roots[0].name);
  if (!(await lstat(join(source, 'package.json'))).isFile()) throw new Error('The GitHub commit needs a regular package.json.');
  const pkg = readReleaseJson(source, join(source, 'package.json'));
  if (!PACKAGE_NAME.test(pkg.name ?? '') || !PACKAGE_VERSION.test(pkg.version ?? '')) {
    throw new Error('The GitHub dependency needs a valid npm package name and version.');
  }
  // Some npm versions run prepare while packing a directory even with --ignore-scripts.
  if (pkg.scripts?.prepare || pkg.workspaces || pkg.bundleDependencies || pkg.bundledDependencies) {
    throw new Error('This Git dependency needs preparation before packaging. Use a locked npm tarball for this package.');
  }
  for await (const { file, path, stat } of walkTree(source)) {
    if (/(?:^|\/)(?:node_modules|\.npmrc|npm-shrinkwrap\.json)(?:\/|$)/i.test(file)) {
      throw new Error('The GitHub dependency contains preinstalled packages or unsupported npm configuration.');
    }
    // The private extraction directory protects these files. npm packs the Git file modes.
    if (stat.isFile()) await chmod(path, stat.mode & 0o100 ? 0o755 : 0o644);
  }
  await mkdir(packed);
  await pack(source, packed, scratch);
  const files = await readdir(packed, { withFileTypes: true });
  if (files.length !== 1 || !files[0].isFile() || !files[0].name.endsWith('.tgz')) {
    throw new Error('The hub could not package the pinned GitHub dependency.');
  }
  const tarball = join(packed, files[0].name);
  if ((await lstat(tarball)).size > MAX_BYTES) throw new Error('The packaged Git dependency exceeds the size limit.');
  const integrity = await digest(tarball);
  return { pkg, integrity, tarball };
}

// Official Node.js builds ship Chromium's zlib ("-motley"). Builds linked to another zlib, such as Homebrew's Node with
// macOS zlib 1.2.12, compress the repacked package differently, so its digest cannot match (11-30, intercom-dex 0.1.68).
export function otherCompressor(zlib) {
  if (!zlib || zlib.includes('motley')) return '';
  return ' This Node.js build uses a different compression library than the official builds, which changes the packed ' +
    'bytes. Install Node.js from nodejs.org (or ask the app publisher to pin the GitHub archive URL) and try again.';
}

function integrityMismatch(locked, integrity) {
  if (locked === undefined) return;
  const expected = typeof locked === 'string' ? locked.split(/\s+/) : [];
  const strongest = Object.keys(integrity).reverse().find(algorithm => expected.some(value => value.startsWith(algorithm + '-')));
  const computed = integrity[strongest];
  if (!strongest || !expected.includes(computed)) {
    const digests = expected.filter(value =>
      strongest && value.startsWith(strongest + '-') && /^sha(?:256|384|512)-[A-Za-z0-9+/=]{1,88}$/.test(value));
    return { expected: digests.join(' ') || '(no supported digest)', computed: computed ?? integrity.sha512 };
  }
}

export async function stageGitDependencies(directory, lock, manifests, { fetch, pack, inspectPackage, toolVersions }) {
  const pins = new Map();
  const locked = [];
  // A dependency's own package.json may still name a commit by Git (11-30: trac-peer -> trac-msb) while the lockfile
  // installs that same commit as a GitHub archive with a digest. npm uses the locked archive; nothing comes from Git.
  const archivePinned = new Set(Object.values(lock.packages).map(archivePin).filter(Boolean).map(pin => pin.id));
  for (const [path, entry] of Object.entries(lock.packages)) {
    const pin = !entry.link && gitPin(entry.resolved);
    if (!pin) continue;
    if (!path.split('/').includes('node_modules')) throw new Error('The Git dependency is missing its locked install path.');
    pins.set(pin.id, pin);
    const name = entry.name ?? path.split('node_modules/').at(-1);
    locked.push({ path, entry, pin, name, source: entry.resolved });
  }

  const rewrites = [];
  function collect(pkg, base, file) {
    for (const map of specMaps(pkg)) {
      for (const [name, spec] of Object.entries(map)) {
        const pin = gitPin(spec);
        if (!pin) continue;
        if (!pins.has(pin.id) && archivePinned.has(pin.id)) continue;
        if (!pins.has(pin.id)) throw new Error('A Git dependency is missing its exact commit in the npm lockfile.');
        rewrites.push({ map, name, pin, base, file });
      }
    }
  }
  for (const [path, pkg] of Object.entries(lock.packages)) {
    collect(pkg, path, 'package-lock.json');
  }
  for (const [base, pkg] of manifests) collect(pkg, base, posix.join(base, 'package.json'));
  if (!locked.length) return [];
  if (pins.size > MAX_COMMITS) throw new Error('The npm project locks too many separate Git commits.');

  const archives = join(directory, ARCHIVES);
  await mkdir(archives, { mode: 0o700 });
  const packages = new Map();
  for (const pin of pins.values()) {
    const entries = locked.filter(item => item.pin.id === pin.id);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const scratch = await mkdtemp(join(archives, 'pack-'));
      try {
        const { pkg, integrity, tarball } = await packCommit(scratch, pin, fetch, pack);
        let mismatch;
        for (const { name, entry } of entries) {
          if (pkg.name !== name || (pkg.version !== entry.version && gitPin(entry.version)?.id !== pin.id)) {
            throw new Error('A packed Git dependency does not match its locked name and version.');
          }
          mismatch ??= integrityMismatch(entry.integrity, integrity);
        }
        if (mismatch) {
          if (attempt === 1) continue;
          const versions = await toolVersions?.(scratch);
          throw new Error(`The packed Git dependency ${pkg.name} (${pin.repo}#${pin.commit}) does not match its locked integrity digest. ` +
            `Expected ${mismatch.expected}, computed ${mismatch.computed} (Node.js ${versions?.node ?? 'unknown'}, npm ${versions?.npm ?? 'unknown'}` +
            `${versions?.zlib ? ', zlib ' + versions.zlib : ''}).` + otherCompressor(versions?.zlib));
        }
        // Validate Git specs from the actual tarball input too. They can only refer to already locked commits.
        await inspectPackage(pkg, pins);
        const local = ARCHIVES + '/' + pin.repo.toLowerCase().replace('/', '+') + '+' + pin.commit + '.tgz';
        await renameInstallPath(tarball, join(directory, local));
        packages.set(pin.id, { pkg, integrity, local });
        break;
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
  }
  const filesByPin = new Map([...pins.keys()].map(id => [id, new Set(['package-lock.json'])]));
  for (const { map, name, pin, base, file } of rewrites) {
    map[name] = 'file:' + posix.relative(base, packages.get(pin.id).local);
    filesByPin.get(pin.id).add(file);
  }
  const provenance = locked.map(({ path, entry, pin, name, source }) => {
    const { pkg, integrity, local } = packages.get(pin.id);
    entry.version = pkg.version;
    entry.resolved = 'file:' + local;
    entry.integrity = integrity.sha512;
    return { name, path, source, commit: pin.commit, archive: local, integrity: entry.integrity,
      rewrittenFiles: [...filesByPin.get(pin.id)].sort() };
  });
  // npm 7+ reads the packages map. Drop the v2 compatibility tree so it cannot retain Git references.
  lock.lockfileVersion = 3;
  delete lock.dependencies;
  const files = new Set(provenance.flatMap(pin => pin.rewrittenFiles));
  await writeFile(join(directory, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
  for (const [base, pkg] of manifests) {
    const file = posix.join(base, 'package.json');
    if (!files.has(file)) continue;
    if (!(await lstat(join(directory, file))).isFile()) throw new Error('The Git dependency is declared in a linked package file.');
    await writeFile(join(directory, file), JSON.stringify(pkg, null, 2) + '\n');
  }
  return provenance;
}
