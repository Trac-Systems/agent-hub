import { readFileSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

async function optionalModule(relative) {
  const url = new URL(relative, import.meta.url);
  try { return await import(url.href); }
  catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === url.href) return undefined;
    throw error;
  }
}

function json(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

export async function loadState(paths) {
  const shared = await optionalModule('../state.mjs');
  if (shared) return new shared.StateStore(paths);
  // The daemon can run independently while the install service and shared store are being merged.
  return {
    read() {
      const state = json(paths.state, { version: 1, apps: {} });
      if (state?.version !== 1 || !state.apps || typeof state.apps !== 'object' || Array.isArray(state.apps)) {
        throw new Error('The hub state file has an unsupported format.');
      }
      return state;
    },
    write(state) {
      const temporary = paths.state + '.' + randomUUID() + '.tmp';
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        try {
          writeFileSync(fd, JSON.stringify(state, null, 2) + '\n');
          fsyncSync(fd);
        } finally { closeSync(fd); }
        renameSync(temporary, paths.state);
      } finally { rmSync(temporary, { force: true }); }
    },
  };
}

export async function loadInstall(options) {
  const service = await optionalModule('../install/service.mjs');
  if (!service) return undefined;
  return new service.InstallService(options);
}

export function readInbox(paths) {
  return readInboxState(paths).items;
}

export function readInboxState(paths) {
  const inbox = json(paths.inbox, []);
  const items = Array.isArray(inbox) ? inbox : inbox?.items;
  return {
    items: Array.isArray(items) ? items : [],
    history: Array.isArray(inbox?.history) ? inbox.history : [],
  };
}
