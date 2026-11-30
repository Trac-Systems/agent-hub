// Keys for the mock hub (page/API.md → "Keys"). Fictional keys, addresses and paths only.
// Gator declares two keys (a wallet that can be revealed and was never backed up, and a peer identity), DEX declares
// a backed-up wallet and a USDC wallet whose file does not exist yet, the other apps have not declared keys.
// A mock backup is not encrypted: it is a small JSON file with a hash of the passphrase, enough to drive the page.
// The restore preview pretends every backup also comes from a computer where DEX's USDC wallet existed and Gator's
// peer identity was different, so one preview shows "same", "different" and "new".
import { createHash, randomUUID } from 'node:crypto';

const HOME = '/Users/you';
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const abs = (dir) => String(dir || '').replace(/^~(?=\/)/, HOME);
const hash = (s) => createHash('sha256').update(String(s)).digest('hex');
const stamp = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

const DECLARED = {
  'intercom-gator': (dir, now) => [
    { id: 'wallet', label: 'Trac wallet', kind: 'trac-wallet', files: [`${dir}/wallet/keypair.json`], available: true, lastBackupAt: null,
      public: { address: 'trac1q8v4m3l0xz7kq2w9d6n5c4h8j0r3t7y2u6e5a9s4f1g3k8p0l2x7' }, canReveal: true },
    { id: 'peer', label: 'Peer identity', kind: 'network-identity', files: [`${dir}/store/keystore.json`, `${dir}/store/swarm.json`], available: true,
      lastBackupAt: new Date(now - 12 * DAY).toISOString(),
      public: { publicKey: '3f9a1c7e5b2d8046f1a9c3e7b5d2f8a0c6e4b1d9f7a3c5e8b2d0f6a4c1e9b7d3', note: 'Other peers know this node by this key.' }, canReveal: false,
      shareable: true, shareTargets: [{ appId: 'intercom-rocket', appName: 'Rocket', keyId: 'signing', keyLabel: 'Rocket identity', samePublicKey: false },
        { appId: 'gator-social', appName: 'gator-social', keyId: 'signing', keyLabel: 'Identity', samePublicKey: true, status: 'shared with gator-social' }] },
  ],
  'intercom-dex': (dir, now) => [
    { id: 'wallet', label: 'Trading wallet', kind: 'trac-wallet', files: [`${dir}/wallet/keypair.json`], available: true,
      lastBackupAt: new Date(now - 2 * DAY - 3 * HOUR).toISOString(), public: { address: 'trac1p0d3x9k2m7v4n8q1w6e3r5t9y0u2i4o7a1s8d3f6g9h2j5k0l4z1x' }, canReveal: false },
    { id: 'usdc', label: 'USDC wallet', kind: 'evm-wallet', files: [], available: false, lastBackupAt: null, canReveal: false },
  ],
};
const FROM_BACKUP = {
  'intercom-gator/peer': { publicKey: '9c2e7a4f1b8d3065e2a7c9f4b1d6e8a3c0f5b2d7e9a1c4f6b8d0e3a5c7f9b2d4' },
  'intercom-dex/usdc': { address: '0x7A3f9C2e5B8d1F4a6C0e9B2d7F5a3C8e1B4d6F9a' },
};
const REVEAL = 'orbit maple tunnel crisp velvet harbor lemon quiet ember fossil prism canyon';

export function makeKeys({ now = Date.now(), fresh = false } = {}) {
  return {
    keys: {}, // appId → key rows, filled lazily for installed apps
    archives: fresh ? [] : [
      { appId: 'openmayhem', kind: 'data', date: new Date(now - 20 * DAY).toISOString(), size: 18_403_221, path: `${HOME}/.agent-hub/data-archive/openmayhem-${stamp(now - 20 * DAY)}` },
      { appId: 'intercom-gator', kind: 'keys', date: new Date(now - 41 * DAY).toISOString(), size: 1204, path: `${HOME}/.agent-hub/data-archive/intercom-gator-keys-${stamp(now - 41 * DAY)}` },
    ],
    requests: fresh ? [] : [{ id: randomUUID(), action: 'backup', selection: { appId: 'intercom-gator' }, at: new Date(now - 4 * MIN).toISOString() }],
    preview: null,
  };
}

function rows(k, apps, details) {
  const now = Date.now();
  return apps.map((app) => {
    const dir = abs(details[app.id]?.dataDir || `~/.${app.id}`);
    const make = DECLARED[app.id];
    if (make && !k.keys[app.id]) k.keys[app.id] = make(dir, now);
    return make ? { id: app.id, name: app.name, dataDir: dir, declared: true, keys: k.keys[app.id] }
      : { id: app.id, name: app.name, dataDir: dir, declared: false, keys: [] };
  });
}

export const keysView = (k, apps, details) => ({ apps: rows(k, apps, details), archives: k.archives, requests: k.requests });

// Returns { status, body } or { file: { filename, bytes } }. `changed()` emits the `keys` event.
export function keysRoute(k, { method, path, body, apps, details, changed, log }) {
  const fail = (message, status = 409, extra) => ({ status, body: { ok: false, message, ...extra } });
  const view = rows(k, apps, details);
  const findKey = (appId, keyId) => view.find((a) => a.id === appId)?.keys.find((x) => x.id === keyId);
  const request = (id, action) => {
    if (id === undefined) return null;
    const r = k.requests.find((x) => x.id === id && x.action === action);
    if (!r) throw fail('This Keys request expired or was dismissed.');
    return r;
  };
  try {
    if (method === 'GET' && path === '/api/keys') return { status: 200, body: { apps: view, archives: k.archives, requests: k.requests } };
    const del = /^\/api\/keys\/requests\/([a-f0-9-]+)$/.exec(path);
    if (method === 'DELETE' && del) {
      k.requests = k.requests.filter((r) => r.id !== del[1]);
      changed();
      return { status: 200, body: { ok: true } };
    }
    if (method !== 'POST') return fail('Page not found.', 404);

    if (path === '/api/keys/backup') {
      const r = request(body.requestId, 'backup');
      const sel = r?.selection ?? { appId: body.appId, keyId: body.keyId };
      if (typeof body.passphrase !== 'string' || body.passphrase.length < 10) return fail('Use a passphrase with at least 10 characters.', 400);
      const picked = view.filter((a) => !sel.appId || a.id === sel.appId)
        .flatMap((a) => a.keys.filter((x) => x.available && (!sel.keyId || x.id === sel.keyId)).map((x) => ({ appId: a.id, key: x })));
      if (!picked.length) return fail('There are no key files to back up.');
      const at = new Date().toISOString();
      for (const p of picked) p.key.lastBackupAt = at;
      if (r) k.requests = k.requests.filter((x) => x !== r);
      log(`You backed up ${picked.length === 1 ? 'one key' : picked.length + ' keys'} to an encrypted file.`);
      changed();
      const file = { format: 'agenthub-keys', version: 1, mock: true, check: hash('mock:' + body.passphrase),
        keys: picked.map((p) => ({ appId: p.appId, keyId: p.key.id, public: p.key.public || {} })) };
      return { file: { filename: `agenthub-keys-${stamp(Date.now())}.akb`, bytes: Buffer.from(JSON.stringify(file)) } };
    }

    if (path === '/api/keys/restore/preview') {
      request(body.requestId, 'restore');
      let file;
      try { file = JSON.parse(body.backup); } catch { /* below */ }
      if (file?.format !== 'agenthub-keys' || file.check !== hash('mock:' + body.passphrase)) {
        return fail('AgentHub could not open this backup. Check the file and the passphrase.');
      }
      const list = [...file.keys];
      if (!list.some((x) => x.appId === 'intercom-dex' && x.keyId === 'usdc')) list.push({ appId: 'intercom-dex', keyId: 'usdc' });
      const out = [];
      for (const item of list) {
        const app = view.find((a) => a.id === item.appId);
        const key = findKey(item.appId, item.keyId);
        if (!app || !key) continue;
        const imported = FROM_BACKUP[`${item.appId}/${item.keyId}`] || item.public || key.public || {};
        const current = key.available ? key.public || {} : {};
        const changedKey = !key.available || JSON.stringify(imported) !== JSON.stringify(current);
        const version = apps.find((a) => a.id === item.appId)?.version;
        out.push({ appId: item.appId, keyId: item.keyId, label: key.label, version, backupVersion: version, current, imported, changed: changedKey });
      }
      k.preview = { previewId: randomUUID(), expiresAt: new Date(Date.now() + 5 * MIN).toISOString(), keys: out, requestId: body.requestId };
      const { requestId, ...shown } = k.preview;
      return { status: 200, body: shown };
    }

    if (path === '/api/keys/restore/confirm') {
      const p = k.preview;
      if (!p || p.previewId !== body.previewId || Date.parse(p.expiresAt) < Date.now()) return fail('An app or its key files changed after preview. Preview the backup again.');
      if (body.confirm !== true) return fail('Confirm the restore first.', 400);
      k.preview = null;
      const changedRows = p.keys.filter((r) => r.changed);
      const archives = [];
      for (const appId of new Set(changedRows.map((r) => r.appId))) {
        const t = Date.now();
        const path = `${HOME}/.agent-hub/data-archive/${appId}-keys-${stamp(t)}`;
        k.archives.push({ appId, kind: 'keys', date: new Date(t).toISOString(), size: 1180, path });
        archives.push({ appId, path });
      }
      for (const r of changedRows) {
        const key = findKey(r.appId, r.keyId);
        key.public = r.imported;
        if (!key.available) {
          key.available = true;
          key.files = [`${view.find((a) => a.id === r.appId).dataDir}/wallet/${r.keyId}.json`];
        }
      }
      if (p.requestId) k.requests = k.requests.filter((x) => x.id !== p.requestId);
      if (changedRows.length) log(`You restored ${changedRows.length === 1 ? 'one key' : changedRows.length + ' keys'} from a backup. The old ones are in the archive.`);
      changed();
      return { status: 200, body: { ok: true, changed: changedRows.length > 0, archives } };
    }

    if (path === '/api/keys/reveal') {
      const key = findKey(body.appId, body.keyId);
      if (!key?.canReveal) return fail('This key cannot be revealed.');
      if (body.confirm !== true) return fail('Confirm first.', 400);
      return { status: 200, body: { value: REVEAL } };
    }
    return fail('Page not found.', 404);
  } catch (error) {
    if (error.status) return error;
    throw error;
  }
}

// Dev helper: queue an agent request like hub_keys_backup / hub_keys_restore would.
export function addRequest(k, { action = 'backup', selection = {} } = {}) {
  const r = { id: randomUUID(), action, selection, at: new Date().toISOString() };
  k.requests.push(r);
  return r;
}
