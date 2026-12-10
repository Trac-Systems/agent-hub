// App usage for machine-health apps: which installed apps run which processes and how much disk each one uses.
// Served on GET /app-api/v1/apps, only to apps that declare permissions.inspect (apps that check the machine itself).
// The hub measures its own app folders, so a health app never has to open another app's folders: it gets the app
// name, version, process IDs and sizes, never paths or file contents.
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { keeperPaths, readKeeper } from '../supervisor/keeper.mjs';

const HOUR = 3_600_000;
const FOLDER_LIMITS = { maxEntries: 200_000, maxMs: 4000 };

/** Bounded size of a folder: no symlinks followed, stops at the entry or time limit (then partial). */
export async function folderBytes(dir, { maxEntries, maxMs, skipTop = [] } = FOLDER_LIMITS, now = Date.now) {
  const started = now();
  let bytes = 0, entries = 0, partial = false;
  const stack = [dir];
  while (stack.length) {
    if (entries >= maxEntries || now() - started > maxMs) { partial = true; break; }
    const current = stack.pop();
    let list;
    try { list = await readdir(current, { withFileTypes: true }); }
    catch (error) { if (current === dir && error.code === 'ENOENT') return { bytes: 0, partial: false, missing: true }; partial = true; continue; }
    for (const item of list) {
      entries++;
      const path = join(current, item.name);
      if (item.isDirectory()) { if (!(current === dir && skipTop.includes(item.name))) stack.push(path); continue; }
      if (item.isSymbolicLink()) continue;
      try { bytes += (await lstat(path)).size; } catch { partial = true; }
    }
  }
  return { bytes, partial };
}

export function createAppUsage({ paths, state, now = Date.now, cacheMs = 6 * HOUR, measure = folderBytes, version }) {
  const cache = new Map(); // path -> { at, bytes, partial, pending }
  let queue = Promise.resolve();

  function size(path, options) {
    if (typeof path !== 'string' || !path) return { bytes: null, measuring: false };
    let row = cache.get(path);
    if (!row || (!row.pending && now() - row.at > cacheMs)) {
      row = { ...(row ?? { bytes: null, partial: false, at: 0 }), pending: true };
      cache.set(path, row);
      // One folder at a time keeps the hub responsive; the next request picks up the result.
      queue = queue.then(() => measure(path, options ? { ...FOLDER_LIMITS, ...options } : undefined)).then(result => {
        cache.set(path, { at: now(), bytes: result.missing ? 0 : result.bytes, partial: result.partial, pending: false });
      }, () => cache.set(path, { at: now(), bytes: null, partial: true, pending: false }));
    }
    return { bytes: row.bytes, partial: row.partial, measuring: row.pending, measuredAt: row.at || null };
  }

  function pids(id, entry) {
    if (entry.manifest?.run?.start?.mode !== 'foreground') return [];
    try {
      const keeper = readKeeper(keeperPaths(paths, id));
      return [keeper?.keeperPid, keeper?.pid].filter(pid => Number.isSafeInteger(pid) && pid > 0);
    } catch { return []; }
  }

  function view() {
    const apps = Object.entries(state.read().apps).map(([id, entry]) => {
      const install = size(entry.app), data = size(entry.data);
      return {
        id, name: String(entry.manifest?.name ?? id).slice(0, 80), version: String(entry.version ?? '').slice(0, 40),
        pids: pids(id, entry),
        installBytes: install.bytes, dataBytes: data.bytes,
        partial: Boolean(install.partial || data.partial), measuring: Boolean(install.measuring || data.measuring),
        measuredAt: Math.min(...[install.measuredAt, data.measuredAt].filter(Boolean)) || null,
      };
    });
    // The hub's own folder without the installed apps (those are counted per app above).
    const own = size(paths.home, { skipTop: ['apps'] });
    return { hub: { name: 'AgentHub', version: version ?? null, pid: process.pid, bytes: own.bytes, partial: Boolean(own.partial), measuring: own.measuring }, apps };
  }

  return { view, settled: () => queue };
}

/** Apps that check the machine itself declare permissions.inspect; only they may read other apps' usage. */
export const mayReadAppUsage = manifest => Array.isArray(manifest?.permissions?.inspect) && manifest.permissions.inspect.length > 0;
