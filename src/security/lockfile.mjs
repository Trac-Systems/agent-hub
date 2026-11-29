import { join } from 'node:path';
import { npmProjectPaths } from '../install/npm.mjs';
import { readReleaseJson } from '../install/tree.mjs';

export function npmPackages(lock) {
  const entries = [];
  if (lock.packages && typeof lock.packages === 'object') {
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!path || !entry || typeof entry !== 'object' || entry.link) continue;
      if (!path.includes('node_modules/')) continue;
      entries.push({ ...entry, name: entry.name ?? path.split('node_modules/').at(-1), path });
    }
  } else {
    const walk = (deps, prefix = '') => {
      for (const [name, entry] of Object.entries(deps ?? {})) {
        const path = prefix + 'node_modules/' + name;
        entries.push({ ...entry, name, path });
        walk(entry.dependencies, path + '/');
      }
    };
    walk(lock.dependencies);
  }
  return entries;
}

export const readLockfile = directory => readReleaseJson(directory, join(directory, 'package-lock.json'), null);

export function npmLockfiles(directory, manifest, invalid = () => {}) {
  return npmProjectPaths(manifest).flatMap(project => {
    const file = project ? project + '/package-lock.json' : 'package-lock.json';
    try {
      const lock = readLockfile(join(directory, project));
      if (lock === null) invalid('SEC-LOCK-MISSING', file, 1, 'Missing package-lock.json');
      else if (![1, 2, 3].includes(lock.lockfileVersion)) invalid('SEC-LOCK-INVALID', file, 1, 'Unsupported npm lockfile version');
      else return [{ file, packages: npmPackages(lock).map(pkg => ({
        ...pkg, path: project ? project + '/' + pkg.path : pkg.path, lockfile: file,
      })) }];
    } catch { invalid('SEC-LOCK-INVALID', file, 1, 'Invalid JSON'); }
    return [];
  });
}
