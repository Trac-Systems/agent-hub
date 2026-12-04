// App icons. An app names one file in its manifest (`"icon": "assets/icon.svg"`), kept in its GitHub repo at the
// release tag. An installed app's icon comes from its installed folder, which the hub downloaded and checked against
// the release digest. An app in the library that is not installed yet shows the same file read from GitHub at the
// listed tag or from a sidecar next to an HTTPS archive. The page renders data URLs as images.
import { readFile, realpath, lstat } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { httpsUrl, request, responseBytes } from '../sources/http.mjs';
import { REPO } from '../sources/github.mjs';
import { HUB_ID } from '../updates/index.mjs';

// AgentHub's own entry in the library uses the mark this hub ships with: no download, same file as the favicon.
const HUB_MARK = new URL('../../page/assets/agenthub-mark.svg', import.meta.url);

export const ICON_LIMITS = { svg: 64 * 1024, png: 256 * 1024, minPx: 128, maxPx: 2048 };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Returns a data URL, or undefined when the file is not a usable icon.
export function iconDataUrl(bytes, path) {
  const ext = /\.(svg|png)$/i.exec(path)?.[1]?.toLowerCase();
  if (!ext || !Buffer.isBuffer(bytes) || bytes.length > ICON_LIMITS[ext]) return;
  if (ext === 'png') {
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG) || bytes.toString('latin1', 12, 16) !== 'IHDR') return;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width !== height || width < ICON_LIMITS.minPx || width > ICON_LIMITS.maxPx) return;
    return 'data:image/png;base64,' + bytes.toString('base64');
  }
  const text = bytes.toString('utf8');
  if (text.includes('\0') || !/^﻿?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text)) return;
  return 'data:image/svg+xml;base64,' + bytes.toString('base64');
}

async function installedIcon(entry, path = entry.manifest.icon) {
  if (typeof path !== 'string' || !entry.app) return;
  try {
    const app = await realpath(entry.app);
    const file = await realpath(resolve(app, path));
    const within = relative(app, file);
    if (!within || within === '..' || within.startsWith('..' + sep)) return;
    const info = await lstat(file);
    const ext = /\.(svg|png)$/i.exec(path)?.[1]?.toLowerCase();
    if (!info.isFile() || !ext || info.size > ICON_LIMITS[ext]) return;
    return iconDataUrl(await readFile(file), path);
  } catch { return undefined; }
}

export function iconUrl(manifest) {
  const { icon, source } = manifest ?? {};
  if (typeof icon !== 'string' || /[\\:\x00-\x1f]/.test(icon) || !/\.(svg|png)$/i.test(icon)) return;
  const parts = icon.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return;
  const path = parts.map(encodeURIComponent).join('/');
  if (source?.type === 'github' && REPO.test(source.repo ?? '') && typeof source.tag === 'string' &&
      source.tag && !/^\.{1,2}$/.test(source.tag)) {
    return 'https://raw.githubusercontent.com/' + source.repo + '/refs/tags/' + encodeURIComponent(source.tag) + '/' + path;
  }
  if (source?.type === 'url') {
    try { return new URL(path, httpsUrl(source.url)).href; } catch { return undefined; }
  }
}

export function createIcons({ fetch = globalThis.fetch, now = Date.now } = {}) {
  const remote = new Map();   // url -> { at, url?: dataUrl }
  const RETRY_MS = 10 * 60_000;

  async function fromSource(manifest) {
    const url = iconUrl(manifest);
    if (!url) return;
    const cached = remote.get(url);
    if (cached?.work) return cached.work;
    if (cached && (cached.data || now() - cached.at < RETRY_MS)) return cached.data;
    const work = (async () => {
      try {
        const ext = /\.(svg|png)$/i.exec(manifest.icon)[1].toLowerCase();
        const bytes = await responseBytes(await request(fetch, url, { timeoutMs: 8000 }), ICON_LIMITS[ext]);
        return iconDataUrl(bytes, manifest.icon);
      } catch { return undefined; }
    })();
    remote.set(url, { at: now(), work });
    const data = await work;
    remote.set(url, { at: now(), data });
    return data;
  }

  // installed: state entries; listed: newest catalog release per app id that is not installed.
  let hubMark;
  async function ownMark() {
    hubMark ??= readFile(HUB_MARK).then(bytes => iconDataUrl(bytes, HUB_MARK.pathname), () => undefined);
    return hubMark;
  }

  return async function icons(installed, listed = []) {
    const out = {};
    const releases = listed.map(item => item.manifest ? item : { manifest: item });
    const installedById = new Map(installed.map(entry => [entry.manifest.id, entry]));
    const [mark, installedIcons, listedIcons] = await Promise.all([
      ownMark(),
      Promise.all(installed.map(async entry => {
        const candidates = releases.filter(({ manifest, sourceId }) => manifest.id === entry.manifest.id &&
          (!sourceId || !entry.sourceId || sourceId === entry.sourceId));
        const same = candidates.find(({ manifest }) => manifest.version === entry.manifest.version);
        const data = await installedIcon(entry, entry.manifest.icon ?? same?.manifest.icon) ?? await fromSource(entry.manifest)
          ?? (candidates[0] && await fromSource(candidates[0].manifest));
        return [entry.manifest.id, data];
      })),
      Promise.all(releases.map(async ({ manifest, sourceId }) => {
        if (manifest.id === HUB_ID) return { id: manifest.id, sourceId, data: await ownMark() };
        const entry = installedById.get(manifest.id);
        const matching = entry?.sourceId === sourceId && entry?.manifest.version === manifest.version;
        const local = matching && entry && await installedIcon(entry, manifest.icon);
        return { id: manifest.id, sourceId, data: local || await fromSource(manifest) };
      })),
    ]);
    if (mark) out[HUB_ID] = mark;
    for (const [id, data] of installedIcons) if (data) out[id] = data;
    for (const { id, sourceId, data } of listedIcons) {
      if (!data) continue;
      if (sourceId) out[sourceId + '/' + id] = data;
      if (!out[id]) out[id] = data;
    }
    return out;
  };
}
