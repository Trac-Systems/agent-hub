import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveEntries, canonicalPath, createArchive } from '../install/data-archive.mjs';
import { inside } from '../install/tree.mjs';
import { run } from '../exec.mjs';
import { readJson, writeJsonAtomic } from '../state.mjs';
import { checkPassphrase, decryptBackup, encryptBackup } from './backup.mjs';
import { keyCommand, publicFields } from './commands.mjs';
import { activateReplacement, archiveSize, keyLayout, recordBudget, snapshot, stageReplacement,
  undoReplacement, under, validateRecords, writeRecords } from './files.mjs';
import { KeysError } from './error.mjs';

const appIdPattern = /^[a-z0-9-]{2,40}$/;
const keyIdPattern = /^[a-z0-9][a-z0-9-]{0,39}$/;
const previewTtl = 5 * 60_000;
const publicTtl = 30_000;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sortRecords = records => records.sort((a, b) => a.path.localeCompare(b.path, 'en'));
const same = (before, after) => digest(before.map(({ mode, ...file }) => file)) === digest(after.map(({ mode, ...file }) => file));
const runDirect = operation => operation();
const refused = result => result === false || result?.ok === false || result?.success === false;
const running = result => result === true || result?.running === true || ['running', 'attached'].includes(result?.status);
const shareable = key => key?.kind === 'network-identity' && key.shareable === true;

function selection(input = {}) {
  const { appId, keyId } = input;
  if ((appId !== undefined && (typeof appId !== 'string' || !appIdPattern.test(appId))) ||
      (keyId !== undefined && (!appId || typeof keyId !== 'string' || !keyIdPattern.test(keyId)))) {
    throw new KeysError('Choose a valid app and, optionally, a declared key.');
  }
  return { ...(appId && { appId }), ...(keyId && { keyId }) };
}

function archiveDate(stamp) {
  return stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z');
}

function matchPublic(recorded, actual) {
  for (const field of ['address', 'publicKey']) {
    if (recorded[field] && actual[field] && recorded[field] !== actual[field]) {
      throw new KeysError('The imported public information differs from the backup preview.');
    }
  }
}

export class KeysService {
  #preview;
  #busy = false;
  #listing;
  #public = new Map();

  constructor({ paths, state, supervisor, now = Date.now, execute = run, stable = runDirect,
    withAppMaintenance = (_ids, operation) => operation(), keychain, redactor, activity }) {
    Object.assign(this, { paths, state, supervisor, now, execute, stable, withAppMaintenance, keychain, redactor, activity });
  }

  #entry(id) {
    const { apps } = this.state.read();
    if (!Object.hasOwn(apps, id)) throw new KeysError('The app is not installed.');
    return apps[id];
  }

  validateSelection(input) {
    const filter = selection(input);
    if (filter.appId) {
      const entry = this.#entry(filter.appId);
      if (!entry.manifest.keys?.some(key => filter.keyId === undefined || filter.keyId === key.id)) {
        throw new KeysError('This app or key has no declared key files.');
      }
    }
    return filter;
  }

  #metadata() {
    return readJson(this.paths.keyBackups, {});
  }

  #command(entry, key, name, data, keyFile) {
    return keyCommand(this.execute, entry, key, name, { data, keyFile, paths: this.paths, keychain: this.keychain, redactor: this.redactor });
  }

  async #inspect(entry, key, root, { cache = true } = {}) {
    if (!key.public) return {};
    const id = entry.manifest.id + '/' + key.id;
    const signature = digest([entry.version, entry.installedAt, entry.app, root, key]);
    const cached = this.#public.get(id);
    if (cache && cached?.signature === signature && cached.until > this.now()) return cached.view;
    let view = {};
    try { view = { public: await this.#command(entry, key, 'public', root) }; }
    catch { view = { publicUnavailable: true }; }
    if (cache) this.#public.set(id, { signature, until: this.now() + publicTtl, view });
    return view;
  }

  list() {
    if (!this.#listing) this.#listing = this.stable(() => this.#list()).finally(() => { this.#listing = undefined; });
    return this.#listing;
  }

  async #list() {
    const data = this.#metadata();
    const apps = [];
    const keysSeen = new Set();
    const candidates = [];
    for (const entry of Object.values(this.state.read().apps)) {
      const { id, name } = entry.manifest;
      const app = { id, name, dataDir: entry.data, declared: Boolean(entry.manifest.keys?.length), keys: [] };
      apps.push(app);
      if (!app.declared) continue;
      let layout;
      try { layout = await keyLayout(entry, this.paths); }
      catch { app.error = 'The app’s declared key paths are unavailable.'; }
      for (const definition of entry.manifest.keys) {
        const { id: keyId, label, kind, reveal } = definition;
        const metadataId = id + '/' + keyId;
        keysSeen.add(metadataId);
        const basic = { id: keyId, label, kind, lastBackupAt: data[metadataId] ?? null,
          ...(shareable(definition) && { shareable: true, shareTargets: [] }) };
        if (!layout) {
          app.keys.push({ ...basic, files: [], available: false, canReveal: false });
          continue;
        }
        const key = layout.keys.get(keyId);
        const files = key.roots.map(path => join(entry.data, path));
        let records = [], pathError = false;
        try { records = await snapshot(layout.root, key.roots, undefined, { metadataOnly: true }); }
        catch { pathError = true; }
        const available = records.length > 0;
        const info = available ? await this.#inspect(entry, key, layout.root) : {};
        const view = { ...basic, files, available, canReveal: Boolean(reveal) && available, ...info,
          ...(pathError && { error: 'A key path is unsafe or unavailable.' }) };
        app.keys.push(view);
        if (view.shareable && key.public && !pathError) {
          const present = new Set(records.map(record => record.path));
          candidates.push({ app, view, complete: key.roots.every(path => present.has(path)) });
        }
      }
    }
    for (const { app, view, complete } of candidates) {
      const publicKey = view.public?.publicKey;
      if (!complete || !publicKey) continue;
      view.shareTargets = candidates.filter(other => other.app.id !== app.id && other.view.files.length === view.files.length)
        .map(({ app: target, view: key }) => {
          const samePublicKey = publicKey === key.public?.publicKey;
          return { appId: target.id, appName: target.name, keyId: key.id, keyLabel: key.label, samePublicKey,
            ...(samePublicKey && { status: `shared with ${target.name}` }) };
        });
    }
    for (const id of this.#public.keys()) if (!keysSeen.has(id)) this.#public.delete(id);
    let archives = [], archiveUnavailable = false;
    try {
      archives = await Promise.all((await archiveEntries(this.paths)).map(async ({ appId, path, stamp, keyArchive }) => ({
        appId, path, date: archiveDate(stamp), size: await archiveSize(path).catch(() => null), kind: keyArchive ? 'keys' : 'data',
      })));
    } catch { archiveUnavailable = true; }
    return { apps, archives, ...(archiveUnavailable && { archiveUnavailable }) };
  }

  async #exclusive(operation) {
    if (this.#busy) throw new KeysError('Another Keys operation is in progress.');
    this.#busy = true;
    try { return await this.stable(operation); }
    finally { this.#busy = false; }
  }

  backup({ selection: filter, passphrase, directory } = {}) {
    return this.#exclusive(async () => {
      checkPassphrase(passphrase);
      const { appId, keyId } = this.validateSelection(filter);
      const entries = appId ? [this.#entry(appId)] : Object.values(this.state.read().apps);
      const budget = recordBudget();
      const createdAt = new Date(this.now()).toISOString();
      const apps = [];
      for (const entry of entries) {
        if (!entry.manifest.keys?.length) continue;
        const { root, keys } = await keyLayout(entry, this.paths);
        const saved = [];
        for (const key of keys.values()) {
          if (keyId && keyId !== key.id) continue;
          const files = await snapshot(root, key.roots, budget);
          if (!files.length) {
            if (keyId) throw new KeysError('The declared key files do not exist yet.');
            continue;
          }
          const info = await this.#inspect(entry, key, root, { cache: false });
          if (key.public && digest(files) !== digest(await snapshot(root, key.roots))) {
            throw new KeysError('The key files changed during backup. Try again.');
          }
          saved.push({ id: key.id, files, public: info.public ?? {} });
        }
        if (saved.length) apps.push({ id: entry.manifest.id, version: entry.version ?? entry.manifest.version, keys: saved });
      }
      if (!apps.length) throw new KeysError('There are no declared key files to back up.');
      const bytes = await encryptBackup({ version: 1, createdAt, apps }, passphrase);
      const filename = 'agenthub-keys-' + createdAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z') + '.akb';
      const output = directory && join(directory, filename);
      if (output) {
        const file = await open(output, 'wx', 0o600);
        try {
          if (process.platform !== 'win32') await file.chmod(0o600);
          await file.writeFile(bytes);
          await file.sync();
        } catch (error) {
          await file.close();
          await rm(output, { force: true });
          throw error;
        }
        await file.close();
      }
      const metadata = this.#metadata();
      for (const app of apps) for (const key of app.keys) metadata[app.id + '/' + key.id] = createdAt;
      writeJsonAtomic(this.paths.keyBackups, metadata);
      return { filename, bytes, ...(output && { path: output }) };
    });
  }

  #clearPreview() {
    clearTimeout(this.#preview?.timer);
    this.#preview = undefined;
  }

  close() { this.#clearPreview(); }

  async #prepare(payload) {
    if (payload?.version !== 1 || !Array.isArray(payload.apps) || !payload.apps.length) {
      throw new KeysError('The backup payload has an invalid app list.');
    }
    const beforeBudget = recordBudget(), importedBudget = recordBudget();
    const apps = [];
    const seen = new Set();
    for (const saved of payload.apps) {
      if (typeof saved?.id !== 'string' || !appIdPattern.test(saved.id) || seen.has(saved.id) ||
          typeof saved.version !== 'string' || saved.version.length > 512 ||
          !Array.isArray(saved.keys) || !saved.keys.length || saved.keys.length > 64) {
        throw new KeysError('The backup has an invalid app record.');
      }
      seen.add(saved.id);
      const entry = this.#entry(saved.id);
      const { root, keys } = await keyLayout(entry, this.paths);
      const items = [];
      const backupKeys = new Set();
      for (const record of saved.keys) {
        const key = keys.get(record?.id);
        if (!key || backupKeys.has(record.id)) throw new KeysError('The backup refers to a missing or repeated key declaration.');
        backupKeys.add(record.id);
        const { roots, records } = validateRecords(record.files, key.roots, importedBudget);
        const before = sortRecords(await snapshot(root, roots, beforeBudget));
        if (roots.some(path => {
          const current = before.find(file => file.path === path);
          return current && current.type !== records.find(file => file.path === path).type;
        })) throw new KeysError('A key’s file or directory type differs from the backup.');
        items.push({ key, roots, records, before, changed: !same(before, records), imported: publicFields(record.public) });
      }
      apps.push({ id: saved.id, entry, root, version: saved.version, items });
    }
    return apps;
  }

  #fingerprint(apps) {
    return digest(apps.map(({ entry, root, items }) =>
      [entry.app, entry.installedAt, entry.manifest.keys, root, items.map(item => item.before)]));
  }

  previewRestore({ bytes, passphrase, requestId } = {}) {
    return this.#exclusive(async () => {
      const payload = await decryptBackup(bytes, passphrase);
      const apps = await this.#prepare(payload);
      const preview = [];
      for (const { id, entry, root, version, items } of apps) {
        for (const { key, before, changed, imported } of items) {
          const current = before.length ? await this.#inspect(entry, key, root, { cache: false }) : {};
          preview.push({ appId: id, keyId: key.id, label: key.label, version: entry.version ?? entry.manifest.version,
            backupVersion: version, current: current.public ?? {}, imported, changed });
        }
      }
      this.#clearPreview();
      const previewId = randomUUID();
      const timer = setTimeout(() => this.#clearPreview(), previewTtl).unref();
      this.#preview = { id: previewId, until: this.now() + previewTtl, timer, payload, requestId, fingerprint: this.#fingerprint(apps) };
      return { previewId, expiresAt: new Date(this.#preview.until).toISOString(), keys: preview };
    });
  }

  confirmRestore({ previewId, confirm } = {}) {
    return this.#exclusive(async () => {
      if (confirm !== true) throw new KeysError('Confirm the key restore first.');
      const preview = this.#preview;
      if (typeof previewId !== 'string' || preview?.id !== previewId || preview.until <= this.now()) {
        throw new KeysError('This restore preview expired or was already used. Preview the backup again.');
      }
      this.#clearPreview();
      const apps = await this.#prepare(preview.payload);
      this.#matchPreview(apps, preview);
      const changed = apps.filter(app => app.items.some(item => item.changed));
      const result = changed.length
        ? await this.withAppMaintenance(changed.map(app => app.id), () =>
          this.#replaceKeys(changed, () => this.#recheckRestore(preview)))
        : { ok: true, changed: false, archives: [] };
      return { ...result, ...(preview.requestId && { requestId: preview.requestId }) };
    });
  }

  #matchPreview(apps, preview) {
    if (this.#fingerprint(apps) !== preview.fingerprint) {
      throw new KeysError('An app or its key files changed after preview. Preview the backup again.');
    }
  }

  async #recheckRestore(preview) {
    this.#matchPreview(await this.#prepare(preview.payload), preview);
  }

  async #requireExclusiveData(id, root, operation) {
    for (const [other, entry] of Object.entries(this.state.read().apps)) {
      if (other === id) continue;
      const data = await canonicalPath(entry.data);
      if (inside(data, root) || inside(root, data)) {
        throw new KeysError(`${operation} requires an app data folder that no other installed app shares.`);
      }
    }
  }

  share(fromAppId, fromKeyId, toAppId, toKeyId) {
    return this.#exclusive(async () => {
      if (!fromAppId || !fromKeyId || !toAppId || !toKeyId || fromAppId === toAppId) {
        throw new KeysError('Choose a source key and a target key in different apps.');
      }
      this.validateSelection({ appId: fromAppId, keyId: fromKeyId });
      this.validateSelection({ appId: toAppId, keyId: toKeyId });
      const source = this.#entry(fromAppId), target = this.#entry(toAppId);
      if (!shareable(source.manifest.keys.find(key => key.id === fromKeyId)) ||
          !shareable(target.manifest.keys.find(key => key.id === toKeyId))) {
        throw new KeysError('Both keys must be shareable network identities.');
      }
      const from = await keyLayout(source, this.paths), to = await keyLayout(target, this.paths);
      const fromKey = from.keys.get(fromKeyId), toKey = to.keys.get(toKeyId);
      if (!fromKey.public || !toKey.public) throw new KeysError('Both keys need a public key command to share an identity.');
      if (fromKey.roots.length !== toKey.roots.length) throw new KeysError('The keys declare different numbers of file paths.');

      await this.#requireExclusiveData(fromAppId, from.root, 'Identity sharing');
      const sourceSnapshot = () => snapshot(from.root, fromKey.roots, undefined, { rejectHardLinks: true });
      const sourceFiles = await sourceSnapshot();
      const paths = new Set(sourceFiles.map(file => file.path));
      if (!fromKey.roots.every(path => paths.has(path))) throw new KeysError('The source key is missing declared files.');
      const { publicKey } = await this.#command(source, fromKey, 'public', from.root);
      if (!publicKey) throw new KeysError('The source app did not report a public key.');
      if (digest(sourceFiles) !== digest(await sourceSnapshot())) {
        throw new KeysError('The source key files changed while reading them. Try again.');
      }

      const files = sourceFiles.map(file => {
        const index = fromKey.roots.findIndex(path => under(path, file.path));
        return { ...file, path: toKey.roots[index] + file.path.slice(fromKey.roots[index].length) };
      });
      const payload = { version: 1, apps: [{ id: toAppId, version: target.version ?? target.manifest.version,
        keys: [{ id: toKeyId, files, public: { publicKey } }] }] };
      const apps = await this.#prepare(payload);
      const fingerprint = this.#fingerprint(apps);
      apps[0].items[0].changed = true;
      const recheck = async () => {
        if (this.#fingerprint(await this.#prepare(payload)) !== fingerprint) {
          throw new KeysError('The target app or its key files changed during sharing. Try again.');
        }
      };
      const result = await this.withAppMaintenance([toAppId], () => this.#replaceKeys(apps, recheck, { sharing: true }));
      await this.activity?.logActivity({ kind: 'app', appId: toAppId,
        text: `${target.manifest.name} now uses the same identity as ${source.manifest.name}.` }).catch(() => {});
      return result;
    });
  }

  async #start(id) {
    const result = await this.supervisor.start(id);
    if (refused(result) || result?.running === false || result?.status === 'stopped') throw new KeysError('The app did not restart.');
  }

  async #stop(id) {
    const result = await this.supervisor.stop(id);
    if (refused(result) || running(result)) throw new KeysError('The app did not stop.');
  }

  async #replaceKeys(changed, recheck, { sharing = false } = {}) {
    const beforeRun = [], startup = [], swaps = [], scratch = [], archives = [];
    const operation = sharing ? 'Identity sharing' : 'Restore';
    let failure = `${operation} failed.`;
    try {
      for (const { id, root } of changed) {
        await this.#requireExclusiveData(id, root, sharing ? operation : 'Key restore');
        if (this.supervisor.isStarting?.(id)) {
          throw new KeysError(`Wait for the app to start before ${sharing ? 'sharing' : 'restoring'} keys.`);
        }
        const status = await this.supervisor.status(id);
        if (running(status) || (sharing && (status?.starting === true || this.supervisor.alive?.(id)))) {
          beforeRun.push(id);
          await this.#stop(id);
        }
      }
      await recheck();

      for (const { id, items } of changed) {
        const old = items.filter(item => item.changed).flatMap(item => item.before);
        if (!old.length) continue;
        const path = await createArchive(this.paths, id + '-keys', this.now(), async target => {
          await mkdir(target, { mode: 0o700 });
          await writeFile(target + '.keys', '', { mode: 0o600, flag: 'wx' });
          await writeRecords(target, old);
        });
        archives.push({ appId: id, path });
      }

      failure = `${operation} failed because the app could not validate the candidate keys.`;
      for (const { entry, items } of changed) {
        const needingCheck = items.filter(item => item.changed && item.key.check);
        if (!needingCheck.length) continue;
        const candidate = await mkdtemp(join(await realpath(tmpdir()), 'agenthub-keys-check-'));
        scratch.push(candidate);
        for (const item of items) await writeRecords(candidate, item.records);
        for (const { key, roots, imported } of needingCheck) {
          matchPublic(imported, await this.#command(entry, key, 'check', candidate, join(candidate, roots[0])));
        }
      }

      failure = `${operation} failed.`;
      for (const { id, root, items } of changed) {
        const replaced = items.filter(item => item.changed);
        for (const { roots, records, before } of replaced) {
          for (const path of roots) {
            swaps.push({ id, ...await stageReplacement(root, path, records, before, scratch) });
          }
        }
      }
      for (const swap of swaps) await activateReplacement(swap);
      failure = `${operation} failed because the app could not read the imported public information.`;
      for (const { entry, root, items } of changed) for (const { key, imported, changed: replace } of items) {
        if (!replace || !key.public) continue;
        const actual = await this.#command(entry, key, 'public', root);
        if (sharing) {
          if (actual.publicKey !== imported.publicKey) throw new KeysError('The target public key does not match the source public key.');
        } else matchPublic(imported, actual);
      }
      failure = `${operation} failed because an app could not restart.`;
      for (const id of beforeRun) {
        startup.push(id);
        await this.#start(id);
      }
      return { ok: true, changed: true, archives };
    } catch (error) {
      const failed = new Set();
      const recover = async (id, operation) => {
        try { await operation(); }
        catch { failed.add(id); }
      };
      for (const id of startup.reverse()) await recover(id, () => this.#stop(id));
      const unsafe = new Set(failed);
      for (const swap of swaps.reverse()) {
        if (!unsafe.has(swap.id)) await recover(swap.id, () => undoReplacement(swap));
      }
      for (const id of beforeRun) if (!failed.has(id)) await recover(id, () => this.#start(id));
      if (failed.size) {
        // Leave files from incomplete swaps in their private staging directories.
        const retain = new Set(swaps.filter(swap => failed.has(swap.id)).map(swap => swap.dir));
        for (const dir of scratch) if (!retain.has(dir)) await rm(dir, { recursive: true, force: true }).catch(() => {});
        scratch.length = 0;
        throw Object.assign(new KeysError(`${operation} failed and recovery could not fully complete. Check the previous key files in the hub data archive.`), { archives });
      }
      throw Object.assign(new KeysError((error instanceof KeysError ? error.message : failure) + ' The previous keys were preserved.'), { archives });
    } finally {
      this.#public.clear();
      for (const dir of scratch) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  reveal({ appId, keyId, confirm } = {}) {
    return this.#exclusive(async () => {
      if (confirm !== true) throw new KeysError('Confirm that you want to reveal this key.');
      if (!appId || !keyId) throw new KeysError('Choose a declared key.');
      this.validateSelection({ appId, keyId });
      const entry = this.#entry(appId);
      const { root, keys } = await keyLayout(entry, this.paths);
      const key = keys.get(keyId);
      if (!key.reveal) throw new KeysError('This key does not provide a reveal command.');
      const available = (await snapshot(root, key.roots, undefined, { metadataOnly: true })).length > 0;
      if (!available) throw new KeysError('The declared key files do not exist yet.');
      return this.#command(entry, key, 'reveal', root);
    });
  }
}
