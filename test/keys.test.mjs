import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
