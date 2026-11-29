import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

function* pathDirectories() {
  yield* new Set((process.env.PATH ?? '').split(delimiter).filter(isAbsolute));
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

export function findTool(name) {
  const file = process.platform === 'win32' ? name + '.exe' : name;
  for (const directory of pathDirectories()) {
    const candidate = join(directory, file);
    if (executable(candidate)) return candidate;
  }
}

export function pythonCandidates() {
  const candidates = new Set([findTool('python3'), findTool('python')]);
  for (const directory of pathDirectories()) {
    let names;
    try { names = readdirSync(directory); } catch { continue; }
    for (const name of names) {
      const pattern = process.platform === 'win32' ? /^python3\.\d+\.exe$/i : /^python3\.\d+$/;
      const candidate = join(directory, name);
      if (pattern.test(name) && executable(candidate)) candidates.add(candidate);
    }
  }
  candidates.delete(undefined);
  return [...candidates];
}
