import { mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hubPaths } from './paths.mjs';

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
    if (process.platform !== 'win32') {
      const directory = openSync(dirname(file), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

const filename = paths => typeof paths === 'string' ? paths : paths.state;

export function readState(paths = hubPaths()) {
  const state = readJson(filename(paths), { version: 1, apps: {} });
  if (state?.version !== 1 || !state.apps || typeof state.apps !== 'object' || Array.isArray(state.apps)) {
    throw new Error('The hub state file has an unsupported format.');
  }
  return state;
}

export function writeState(paths, state) {
  writeJsonAtomic(filename(paths), state);
}

// A stop by the user must survive hub restarts and hub updates: autostart skips the app until the user starts it.
export function markUserStopped(store, id, stopped) {
  const state = store.read();
  const entry = state.apps[id];
  if (!entry || Boolean(entry.stopped) === stopped) return;
  if (stopped) entry.stopped = true; else delete entry.stopped;
  store.write(state);
}

export class StateStore {
  constructor(paths = hubPaths()) { this.paths = paths; }
  read() { return readState(this.paths); }
  write(state) { writeState(this.paths, state); }
  update(change) {
    const next = change(this.read());
    this.write(next);
    return next;
  }
}
