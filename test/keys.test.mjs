import assert from 'node:assert/strict';
import { test } from 'node:test';
import { link, mkdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createActivity } from '../src/activity.mjs';
import { startDaemon } from '../src/daemon/index.mjs';
import { InstallService } from '../src/install/service.mjs';
import { KeysService } from '../src/keys/index.mjs';
import { encryptBackup } from '../src/keys/backup.mjs';
import { validateManifest } from '../src/manifest/validate.mjs';
import { StateStore } from '../src/state.mjs';
import { api, call, location, ok, post } from './helpers/page-fixture.mjs';
import { connectAgent, entry, fixture, temporary } from './support.mjs';

const passphrase = 'fixture passphrase only';
const importedSecret = 'synthetic key one';
const currentSecret = 'synthetic key two';
const disabled = { enabled: false, autostart: false };
const id = 'echo-app';
const definition = {
  id: 'wallet', label: 'Fixture wallet', kind: 'custom-chain', files: ['{data}/wallet/key.json', 'auxiliary'],
  public: { argv: ['{node}', '{app}/keys.mjs', 'public', '{data}/wallet/key.json'], json: true },
  check: { argv: ['{node}', '{app}/keys.mjs', 'check', '{keyFile}'], json: true },
  reveal: { argv: ['{node}', '{app}/keys.mjs', 'reveal', '{data}/wallet/key.json'], json: true },
};

async function setup(t) {
  const { paths, home, cleanup } = await temporary(t);
  const app = entry(home, disabled);
  app.data = join(paths.data, id);
  app.app = join(paths.apps, id, app.version);
  app.manifest.keys = [definition, { id: 'identity', label: 'Network identity', kind: 'network-identity', files: ['identity.bin'] }];
  const extra = entry(home, disabled, { id: 'plain-app' });
  await mkdir(app.app, { recursive: true });
  await writeFile(join(app.app, 'cli.mjs'), 'console.log(JSON.stringify({ running: false }));');
  await writeFile(join(app.app, 'keys.mjs'), `
    import { readFileSync } from 'node:fs';
    const [, , operation, file] = process.argv;
    const { address, data } = JSON.parse(readFileSync(file, 'utf8'));
    if (operation === 'check' && address === 'invalid-address') process.exit(1);
    console.log(JSON.stringify(operation === 'reveal' ? { value: data, noise: 'irrelevant' } :
      { address, note: 'Fixture note', seed: data, extra: { privateKey: data } }));
  `);
  const wallet = join(app.data, 'wallet', 'key.json');
  await mkdir(join(app.data, 'wallet'), { recursive: true });
  const changeWallet = (address, data) => writeFile(wallet, JSON.stringify({ address, data }));
  await changeWallet('first-address', importedSecret);
  await mkdir(join(app.data, 'auxiliary', 'empty'), { recursive: true });
  await writeFile(join(app.data, 'auxiliary', 'material'), 'auxiliary fixture bytes');
  await writeFile(join(app.data, 'identity.bin'), 'fixture network identity');
  const state = new StateStore(paths);
  state.write({ version: 1, apps: { [id]: app, [extra.manifest.id]: extra } });
  const calls = [];
  let running = true;
  const supervisor = {
    status: () => ({ running }),
    start: () => { calls.push('start'); running = true; return { running }; },
    stop: () => { calls.push('stop'); running = false; return { running }; },
  };
  const keys = new KeysService({ paths, state, supervisor });
  cleanup.push(() => keys.close());
  return { keys, paths, home, app, state, supervisor, calls, wallet, changeWallet, cleanup };
}

test('key declarations validate portable paths, command placeholders and unique IDs', () => {
  const check = keys => validateManifest({ ...fixture, keys });
  assert.equal(check([definition]).ok, true);
  for (const file of ['../secret', '{data}/a/../secret', '{data}', '/etc/secret', 'C:\\another\\secret', 'nested\\..\\escape', '{app}/secret']) {
    assert.ok(check([{ ...definition, files: [file] }]).errors.some(error => /files\[0\].*inside \{data\}/.test(error)));
  }
  assert.match(check([definition, definition]).errors.join(' '), /must be unique/);
  assert.match(check([{ ...definition, check: { argv: ['{node}'], json: true } }]).errors.join(' '), /include \{keyFile\}/);
  assert.match(check([{ ...definition, public: { argv: ['{node}', '{keyFile}'], json: true } }]).errors.join(' '), /unsupported placeholder/);
  assert.equal(check([{ ...definition, kind: 'network-identity', shareable: true }]).ok, true);
  assert.match(check([{ ...definition, shareable: true }]).errors.join(' '), /kind must be "network-identity"/);
});

async function setupShare(t, { mismatch = false, targetRunning = false } = {}) {
  const { paths, state, home, app: source, cleanup } = await setup(t);
  const target = entry(home, disabled, { id: 'target-app' });
  source.manifest.name = 'Source';
  target.manifest.name = 'Target';
  target.data = join(paths.data, target.manifest.id);
  target.app = source.app;
  await writeFile(join(source.app, 'identity.mjs'), `
    import { readFileSync } from 'node:fs';
    const [, , file, mode] = process.argv;
    const { publicKey, data } = JSON.parse(readFileSync(file, 'utf8'));
    console.log(JSON.stringify({ publicKey: mode === 'mismatch' ? 'mismatch-' + publicKey : publicKey, seed: data }));
  `);
  const identity = (id, file, directory, mode = 'match') => ({
    id, kind: 'network-identity', label: 'Network identity', shareable: true, files: [file, directory],
    public: { argv: ['{node}', '{app}/identity.mjs', '{data}/' + file, mode], json: true },
  });
  source.manifest.keys[1] = identity('identity', 'identity.bin', 'identity-extra');
  target.manifest.keys = [
    { ...source.manifest.keys[0], files: ['wallet/key.json'] },
    identity('peer', 'network/peer.json', 'network/extra', mismatch ? 'mismatch' : 'match'),
  ];
  await mkdir(join(source.data, 'identity-extra'));
  await mkdir(join(target.data, 'network', 'extra'), { recursive: true });
  await mkdir(join(target.data, 'wallet'));
  const sourceFile = join(source.data, 'identity.bin');
  const targetFile = join(target.data, 'network', 'peer.json');
  const old = JSON.stringify({ publicKey: 'before', data: currentSecret });
  const incoming = JSON.stringify({ publicKey: 'shared', data: importedSecret });
  await writeFile(sourceFile, incoming);
  await writeFile(targetFile, old);
  await writeFile(join(source.data, 'identity-extra', 'material'), 'source extra');
  await writeFile(join(target.data, 'network', 'extra', 'material'), 'target extra');
  await writeFile(join(target.data, 'wallet', 'key.json'), JSON.stringify({ address: 'unrelated' }));
  state.write({ version: 1, apps: { [id]: source, [target.manifest.id]: target } });
  const calls = [];
  let running = targetRunning;
  const supervisor = {
    status: appId => { assert.equal(appId, target.manifest.id); return { running }; },
    stop: appId => {
      assert.equal(appId, target.manifest.id);
      calls.push('stop');
      running = false;
      return { running };
    },
    start: async appId => {
      assert.equal(appId, target.manifest.id);
      calls.push(['start', await readFile(targetFile, 'utf8')]);
      running = true;
      return { running };
    },
  };
  const activity = createActivity(paths);
  const keys = new KeysService({ paths, state, supervisor, activity });
  cleanup.push(() => keys.close());
  const args = { fromApp: id, fromKey: 'identity', toApp: target.manifest.id, toKey: 'peer' };
  const share = () => keys.share(args.fromApp, args.fromKey, args.toApp, args.toKey);
  return { paths, state, cleanup, source, target, args, share, keys, activity, sourceFile, targetFile, old, incoming, calls };
}

test('sharing copies the selected identity to the target paths, archives the previous files and restarts the running target', async t => {
  const { share, keys, activity, sourceFile, targetFile, target, old, incoming, calls } = await setupShare(t, { targetRunning: true });
  const targets = async () => (await keys.list()).apps.find(app => app.id === id).keys.find(key => key.id === 'identity').shareTargets;
  const candidate = { appId: target.manifest.id, appName: 'Target', keyId: 'peer', keyLabel: 'Network identity' };
  assert.deepEqual(await targets(), [{ ...candidate, samePublicKey: false }]);
  const result = await share();
  assert.equal(result.ok, true);
  const archive = result.archives[0].path;
  assert.equal(await readFile(sourceFile, 'utf8'), incoming);
  assert.equal(await readFile(targetFile, 'utf8'), incoming);
  assert.equal(await readFile(join(target.data, 'network', 'extra', 'material'), 'utf8'), 'source extra');
  assert.equal(await readFile(join(target.data, 'wallet', 'key.json'), 'utf8'), '{"address":"unrelated"}');
  assert.equal(await readFile(join(archive, 'network', 'peer.json'), 'utf8'), old);
  assert.equal(await readFile(join(archive, 'network', 'extra', 'material'), 'utf8'), 'target extra');
  assert.equal((await stat(join(archive, 'network', 'peer.json'))).mode & 0o777, 0o600);
  assert.deepEqual(calls, ['stop', ['start', incoming]]);
  assert.deepEqual(await targets(), [{ ...candidate, samePublicKey: true, status: 'shared with Target' }]);
  assert.equal((await activity.readActivity())[0].text, 'Target now uses the same identity as Source.');
});

test('sharing refuses a non-shareable source or target before changing either app', async t => {
  const { keys, targetFile, old, calls, args } = await setupShare(t);
  await assert.rejects(keys.share(args.fromApp, 'wallet', args.toApp, args.toKey), /shareable network identities/);
  await assert.rejects(keys.share(args.fromApp, args.fromKey, args.toApp, 'wallet'), /shareable network identities/);
  assert.equal(await readFile(targetFile, 'utf8'), old);
  assert.deepEqual(calls, []);
  assert.deepEqual((await keys.list()).archives, []);
});

test('sharing refuses a source file hard-linked to a different declared key', async t => {
  const { share, source, sourceFile, targetFile, old, calls } = await setupShare(t);
  await rename(sourceFile, sourceFile + '.out');
  await link(join(source.data, 'wallet', 'key.json'), sourceFile);
  await assert.rejects(share(), /no hard links/);
  assert.equal(await readFile(targetFile, 'utf8'), old);
  assert.deepEqual(calls, []);
});

test('sharing refuses a source whose data folder overlaps another installed app', async t => {
  const { share, state, source, targetFile, old, calls } = await setupShare(t);
  const third = entry(source.data, disabled, { id: 'third-app' });
  third.data = join(source.data, 'identity-extra');
  const current = state.read();
  state.write({ ...current, apps: { ...current.apps, [third.manifest.id]: third } });
  await assert.rejects(share(), /data folder that no other installed app shares/);
  assert.equal(await readFile(targetFile, 'utf8'), old);
  assert.deepEqual(calls, []);
});

test('sharing restores the previous files when the copied identity reports a different public key', async t => {
  const { share, keys, activity, targetFile, target, old, calls } = await setupShare(t, { mismatch: true, targetRunning: true });
  await assert.rejects(share(), /target public key does not match.*previous keys were preserved/i);
  assert.equal(await readFile(targetFile, 'utf8'), old);
  assert.equal(await readFile(join(target.data, 'network', 'extra', 'material'), 'utf8'), 'target extra');
  assert.deepEqual(calls, ['stop', ['start', old]]);
  const [backup] = (await keys.list()).archives;
  assert.equal(await readFile(join(backup.path, 'network', 'peer.json'), 'utf8'), old);
  assert.deepEqual(await activity.readActivity(), []);
});

test('MCP and the page API require explicit identity confirmation and publish the result', async t => {
  const { paths, cleanup, args, old, incoming, targetFile } = await setupShare(t);
  const daemon = await startDaemon({ paths, keychain: { get: async () => undefined }, pageOptions: { defaultPort: 0 },
    installFactory: async () => ({ updates: async () => [] }) });
  cleanup.push(() => daemon.close());
  const client = await connectAgent(paths, 'keys-share-fixture');
  cleanup.push(() => client.close());
  const page = await location(paths);
  for (const userConfirmed of [undefined, false]) {
    const result = await call(client, 'hub_keys_share', { ...args, userConfirmed });
    assert.equal(result.isError, true);
  }
  assert.equal((await api(page, '/api/keys/share', { method: 'POST', data: args })).status, 409);
  assert.equal(await readFile(targetFile, 'utf8'), old);
  const result = await call(client, 'hub_keys_share', { ...args, userConfirmed: true });
  assert.equal(result.structuredContent?.ok, true, result.content[0]?.text);
  assert.equal(JSON.stringify(result).includes(importedSecret), false);
  assert.equal(await readFile(targetFile, 'utf8'), incoming);
  await writeFile(targetFile, old);
  assert.equal((await post(page, '/api/keys/share', { ...args, confirm: true })).ok, true);
  const listing = (await call(client, 'hub_keys')).structuredContent;
  assert.equal(listing.apps.find(app => app.id === id).keys[1].shareTargets[0].status, 'shared with Target');
  assert.equal(await readFile(targetFile, 'utf8'), incoming);
  assert.equal((await createActivity(paths).readActivity()).filter(row => row.text === 'Target now uses the same identity as Source.').length, 2);
});

test('backup restores files and directories, archives the previous keys and skips a same-key restore', async t => {
  const { keys, home, app, calls, wallet, changeWallet } = await setup(t);
  const list = await keys.list();
  assert.equal(list.apps.find(app => app.id === 'plain-app').declared, false);
  assert.deepEqual(list.apps[0].keys[0].public, { address: 'first-address', note: 'Fixture note' });
  const backup = await keys.backup({ passphrase, selection: { appId: id, keyId: 'wallet' }, directory: home });
  assert.match(backup.filename, /^agenthub-keys-\d{8}T\d{6}Z\.akb$/);
  assert.ok((await readFile(backup.path)).equals(backup.bytes));
  assert.equal((await stat(backup.path)).mode & 0o777, 0o600);
  assert.equal(backup.bytes.includes(importedSecret), false);
  assert.ok((await keys.list()).apps[0].keys[0].lastBackupAt);

  let preview = await keys.previewRestore({ bytes: backup.bytes, passphrase });
  assert.deepEqual(await keys.confirmRestore({ previewId: preview.previewId, confirm: true }), { ok: true, changed: false, archives: [] });
  assert.deepEqual(calls, []);
  await changeWallet('second-address', currentSecret);
  await writeFile(join(app.data, 'auxiliary', 'new-only'), 'present only in the current key directory');
  await writeFile(join(app.data, 'identity.bin'), 'unselected edited identity');

  preview = await keys.previewRestore({ bytes: backup.bytes, passphrase });
  assert.equal(preview.keys[0].current.address, 'second-address');
  assert.equal(preview.keys[0].imported.address, 'first-address');
  assert.equal(preview.keys[0].changed, true);
  await assert.rejects(keys.confirmRestore({ previewId: preview.previewId }), /confirm/i);
  const restored = await keys.confirmRestore({ previewId: preview.previewId, confirm: true });
  assert.deepEqual(calls, ['stop', 'start']);
  assert.deepEqual(JSON.parse(await readFile(wallet, 'utf8')), { address: 'first-address', data: importedSecret });
  assert.equal((await stat(wallet)).mode & 0o777, 0o600);
  assert.equal(await readFile(join(app.data, 'identity.bin'), 'utf8'), 'unselected edited identity');
  assert.ok((await stat(join(app.data, 'auxiliary', 'empty'))).isDirectory());
  await assert.rejects(stat(join(app.data, 'auxiliary', 'new-only')), { code: 'ENOENT' });
  const archive = restored.archives[0].path;
  assert.match(archive, /\/echo-app-keys-\d{8}T\d{6}Z$/);
  assert.deepEqual(JSON.parse(await readFile(join(archive, 'wallet', 'key.json'), 'utf8')),
    { address: 'second-address', data: currentSecret });
  assert.ok((await stat(join(archive, 'auxiliary', 'new-only'))).isFile());
  const [archived] = (await keys.list()).archives;
  assert.equal(archived.appId, id);
  assert.equal(archived.kind, 'keys');
  assert.ok(archived.size > 0);
  await assert.rejects(keys.confirmRestore({ previewId: preview.previewId, confirm: true }), /already used/);
});

test('wrong passphrases, tampering, forged paths and escaping symlinks fail', async t => {
  const { keys, wallet, app, home } = await setup(t);
  const { bytes } = await keys.backup({ passphrase });
  await assert.rejects(keys.previewRestore({ bytes, passphrase: 'incorrect password' }), /authenticate/);
  const envelope = JSON.parse(bytes);
  envelope.ciphertext = (envelope.ciphertext[0] === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(1);
  await assert.rejects(keys.previewRestore({ bytes: Buffer.from(JSON.stringify(envelope)), passphrase }), /authenticate/);

  const forged = await encryptBackup({ version: 1, apps: [{ id, version: app.version, keys: [
    { id: 'wallet', files: [{ path: 'wallet/../../outside', type: 'file', mode: 0o600, bytes: '' }] },
  ] }] }, passphrase);
  await assert.rejects(keys.previewRestore({ bytes: forged, passphrase }), /outside the declared key/);
  await symlink(wallet, join(app.data, 'auxiliary', 'outside'));
  await assert.rejects(keys.backup({ passphrase }), /symlinks/);
  assert.ok((await stat(home)).isDirectory());
});

test('a rejected candidate leaves the working keys in place and restarts the original app', async t => {
  const { keys, calls, wallet, changeWallet } = await setup(t);
  await changeWallet('invalid-address', importedSecret);
  const { bytes } = await keys.backup({ passphrase });
  await changeWallet('second-address', currentSecret);
  const preview = await keys.previewRestore({ bytes, passphrase });
  await assert.rejects(keys.confirmRestore({ previewId: preview.previewId, confirm: true }), /key check command failed.*previous keys were preserved/i);
  assert.deepEqual(calls, ['stop', 'start']);
  assert.deepEqual(JSON.parse(await readFile(wallet, 'utf8')), { address: 'second-address', data: currentSecret });
  assert.equal((await keys.list()).archives.length, 1);
});

test('a startup failure after replacement rolls back the files and retains the archive', async t => {
  const { keys, supervisor, calls, wallet, changeWallet } = await setup(t);
  const { bytes } = await keys.backup({ passphrase });
  await changeWallet('second-address', currentSecret);
  const start = supervisor.start;
  supervisor.start = () => {
    supervisor.start = start;
    calls.push('failed start');
    return { running: false };
  };
  const preview = await keys.previewRestore({ bytes, passphrase });
  await assert.rejects(keys.confirmRestore({ previewId: preview.previewId, confirm: true }), /did not restart/i);
  assert.deepEqual(calls, ['stop', 'failed start', 'stop', 'start']);
  assert.deepEqual(JSON.parse(await readFile(wallet, 'utf8')), { address: 'second-address', data: currentSecret });
  assert.equal((await keys.list()).archives.length, 1);
});

test('MCP keys tools expose public info or queue owner requests, and the page uses header auth', async t => {
  const { paths, state, cleanup, changeWallet } = await setup(t);
  const daemon = await startDaemon({ paths, keychain: { get: async () => undefined }, pageOptions: { defaultPort: 0 },
    installFactory: async () => ({ updates: async () => [] }) });
  cleanup.push(() => daemon.close());
  const client = await connectAgent(paths, 'keys-fixture');
  cleanup.push(() => client.close());
  const page = await location(paths);
  const keyListing = await call(client, 'hub_keys');
  assert.equal(keyListing.structuredContent.apps[0].keys[0].public.address, 'first-address');
  assert.equal(JSON.stringify(keyListing).includes(importedSecret), false);
  assert.ok((await client.listTools()).tools.every(tool => tool.name !== 'hub_keys_reveal'));
  for (const [name, args] of [['hub_keys_backup', { passphrase }], ['hub_keys_restore', { backup: importedSecret, passphrase }]]) {
    const rejected = await call(client, name, args);
    assert.equal(rejected.isError, true);
    assert.equal(JSON.stringify(rejected).includes(passphrase), false);
    assert.equal(JSON.stringify(rejected).includes(importedSecret), false);
  }
  const handoff = (await call(client, 'hub_keys_backup', { appId: id, keyId: 'wallet' })).structuredContent;
  assert.equal(handoff.message, 'Open the AgentHub page → Keys to finish');
  assert.equal((await fetch(page.origin + '/api/keys?token=' + page.token)).status, 401);
  const list = await ok(page, '/api/keys');
  assert.equal(list.requests[0].id, handoff.requestId);
  assert.equal((await api(page, '/api/keys/reveal', { method: 'POST', data: { appId: id, keyId: 'wallet' } })).status, 409);
  const reveal = await post(page, '/api/keys/reveal', { appId: id, keyId: 'wallet', confirm: true });
  assert.ok(reveal.value === importedSecret);
  const download = await fetch(page.origin + '/api/keys/backup', {
    method: 'POST', headers: { Origin: page.origin, 'X-Hub-Token': page.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: handoff.requestId, passphrase }),
  });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment; filename="agenthub-keys-/);
  const backup = await download.text();
  assert.equal(backup.includes(importedSecret), false);
  const restore = (await call(client, 'hub_keys_restore')).structuredContent;
  assert.equal(restore.message, handoff.message);
  await changeWallet('second-address', currentSecret);
  const large = await api(page, '/api/keys/restore/preview', { method: 'POST', data: { backup: 'x'.repeat(10 * 1024 * 1024 + 1), passphrase } });
  assert.equal(large.status, 413);
  const preview = await post(page, '/api/keys/restore/preview', { backup, passphrase, requestId: restore.requestId });
  assert.equal(preview.keys[0].current.address, 'second-address');
  assert.equal(preview.keys[0].imported.address, 'first-address');

  const restored = await post(page, '/api/keys/restore/confirm', { previewId: preview.previewId, confirm: true });
  assert.equal(restored.changed, true);
  assert.deepEqual((await ok(page, '/api/keys')).requests, []);
  assert.equal(state.read().apps[id].stopped, undefined);
});

test('uninstall points owners to Keys for apps with declared identities', async t => {
  const { paths, state, supervisor } = await setup(t);
  const installs = new InstallService({ paths, state, supervisor, offline: true });
  const removed = await installs.uninstall(id);
  assert.equal(removed.keys, true);
  assert.match(removed.message, /AgentHub page → Keys/);
});
