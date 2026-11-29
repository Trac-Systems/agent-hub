import { spawnSync } from 'node:child_process';
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { compareVersions, SEMVER_PATTERN } from '../manifest/semver.mjs';
import { satisfiesNodeRange } from '../manifest/node-range.mjs';

const semver = new RegExp(SEMVER_PATTERN);
const installedVersions = new Map();

function entries(directory, pattern) {
  if (!directory || !isAbsolute(directory)) return [];
  try {
    return readdirSync(directory).filter(name => pattern.test(name)).map(name => join(directory, name));
  } catch { return []; }
}

function* nodeBins(home, env, homebrew) {
  const versions = /^v?\d/;
  for (const directory of entries(join(env.NVM_DIR || join(home, '.nvm'), 'versions', 'node'), versions)) {
    yield join(directory, 'bin');
  }
  const fnmRoots = new Set([env.FNM_DIR, env.XDG_DATA_HOME && join(env.XDG_DATA_HOME, 'fnm'),
    join(home, '.local', 'share', 'fnm'), join(home, 'Library', 'Application Support', 'fnm'), join(home, '.fnm')]);
  for (const root of fnmRoots) {
    if (!root) continue;
    for (const directory of entries(join(root, 'node-versions'), versions)) {
      yield join(directory, 'installation', 'bin');
      yield join(directory, 'installation');
    }
  }
  for (const directory of entries(join(env.VOLTA_HOME || join(home, '.volta'), 'tools', 'image', 'node'), versions)) {
    yield join(directory, 'bin');
    yield directory;
  }
  for (const directory of entries(join(env.ASDF_DATA_DIR || join(home, '.asdf'), 'installs', 'nodejs'), versions)) {
    yield join(directory, 'bin');
  }
  for (const prefix of homebrew) {
    for (const directory of entries(join(prefix, 'opt'), /^node(?:@\d+)?$/)) yield join(directory, 'bin');
    yield join(prefix, 'bin');
  }
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    if (isAbsolute(directory)) yield directory;
  }
}

function probe(path, env) {
  const stat = statSync(path);
  if (!stat.isFile()) return;
  const signature = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  const cached = installedVersions.get(path);
  if (cached?.signature === signature) return cached.version;
  const result = spawnSync(path, ['--version'], {
    env: { ...(env.SystemRoot && { SystemRoot: env.SystemRoot }) },
    encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 4096, windowsHide: true,
  });
  const version = result.status === 0 && result.stdout?.trim().replace(/^v/, '');
  if (version && semver.test(version)) {
    installedVersions.set(path, { signature, version });
    return version;
  }
}

export function selectNode(manifest, {
  path = process.execPath, version = process.versions.node, home = homedir(), env = process.env,
  homebrew = ['/opt/homebrew', '/usr/local'],
} = {}) {
  const range = manifest.runtime?.node;
  if (!range || satisfiesNodeRange(version, range)) return path;
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  const seen = new Set();
  let best;
  for (const directory of nodeBins(home, env, homebrew)) {
    try {
      const candidate = realpathSync(join(directory, executable));
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      accessSync(candidate, constants.X_OK);
      const installed = probe(candidate, env);
      if (installed && satisfiesNodeRange(installed, range) && (!best || compareVersions(installed, best.version) > 0)) {
        best = { path: candidate, version: installed };
      }
    } catch { /* Ignore unavailable executables. */ }
  }
  if (best) return best.path;
  throw new Error(`${manifest.name} needs Node.js ${range}. Install a matching version and try again.`);
}
