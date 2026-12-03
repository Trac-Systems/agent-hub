import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appSecrets, createKeychain, missingSecrets } from '../src/secrets/keychain.mjs';

const APP = 'fixture-app';
const ENV = 'FIXTURE_VALUE';
const VALUE = 'fixture value "with spaces"\nand Unicode 🐾';
const UNAVAILABLE = { message: 'AgentHub could not use your system keychain.' };
const ok = { code: 0, stdout: '' };

async function windowsFixture(t, execute) {
  const home = await mkdtemp(join(tmpdir(), 'agent-hub-windows-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = { home };
  return { home, keychain: createKeychain({ paths, platform: 'win32', execute }) };
}

test('Windows saves and replaces a DPAPI file, reads it back and removes it', async t => {
  const values = new Map();
  const { home, keychain } = await windowsFixture(t, async (argv, { input }) => {
    assert.deepEqual(argv.slice(0, -1), ['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(argv.at(-1), 'base64').toString('utf16le');
    assert.match(script, /DataProtectionScope\]::CurrentUser/);
    for (const value of [VALUE, VALUE + '!']) {
      const encoded = Buffer.from(value).toString('base64');
      assert.ok(argv.every(arg => !arg.includes(value) && !arg.includes(encoded)));
      assert.ok(!script.includes(value) && !script.includes(encoded));
    }
    if (script.includes('::Protect(')) {
      assert.match(script, /SetAccessRuleProtection\(\$true, \$false\)/);
      const [path, value] = input.trim().split('\n');
      const temporary = Buffer.from(path, 'base64').toString('utf8');
      assert.match(temporary, /\.dpapi\.[a-f0-9-]+\.tmp$/);
      assert.ok([VALUE, VALUE + '!'].includes(Buffer.from(value, 'base64').toString('utf8')));
      const encrypted = Buffer.from('fake ciphertext ' + values.size);
      values.set(encrypted.toString('base64'), value);
      await writeFile(temporary, encrypted, { flag: 'wx', mode: 0o600 });
      return ok;
    }
    assert.match(script, /::Unprotect\(/);
    assert.ok(values.has(input.trim()));
    return { ...ok, stdout: values.get(input.trim()) + '\r\n' };
  });
  assert.equal(await keychain.get(APP, ENV), undefined);
  await keychain.set(APP, ENV, VALUE);
  assert.equal(await keychain.get(APP, ENV), VALUE);
  await keychain.set(APP, ENV, VALUE + '!');
  assert.equal(await keychain.get(APP, ENV), VALUE + '!');
  assert.equal(await keychain.get(APP, ENV.toLowerCase()), undefined);
  const [file] = await readdir(join(home, 'secrets'));
  assert.match(file, /^agent-hub-[a-f0-9]+$/);
  const dir = join(home, 'secrets', file, 'app-' + APP);
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /\.dpapi$/);
  assert.equal(await readFile(join(dir, files[0]), 'utf8'), 'fake ciphertext 1');
  await keychain.remove(APP, ENV);
  await keychain.remove(APP, ENV);
  assert.equal(await keychain.get(APP, ENV, { required: true }), undefined);
  assert.deepEqual(await readdir(dir), []);
});

test('Windows probes DPAPI in memory with a three-second timeout', async t => {
  const { home, keychain } = await windowsFixture(t, (argv, { input, timeoutMs }) => {
    assert.equal(input, '');
    assert.equal(timeoutMs, 3000);
    const script = Buffer.from(argv.at(-1), 'base64').toString('utf16le');
    assert.match(script, /::Protect\(/);
    assert.match(script, /::Unprotect\(/);
    return ok;
  });
  assert.deepEqual(await keychain.available(), { available: true, backend: 'Windows DPAPI' });
  assert.deepEqual(await readdir(home), []);
});

test('Windows reports a plain error when DPAPI fails and cleans up the temporary file', async t => {
  let canWrite = false;
  const { home, keychain } = await windowsFixture(t, async (_argv, { input }) => {
    const [path, value] = input.trim().split('\n');
    if (value) {
      await writeFile(Buffer.from(path, 'base64').toString('utf8'), 'fake ciphertext');
      if (canWrite) return ok;
    }
    return { code: 1, stdout: '', stderr: 'PowerShell details' };
  });
  await assert.rejects(keychain.set(APP, ENV, VALUE), UNAVAILABLE);
  const root = join(home, 'secrets');
  assert.ok((await readdir(root, { recursive: true })).every(path => !/\.(?:tmp|dpapi)$/.test(path)));
  assert.deepEqual(await keychain.available(), { available: false, backend: 'Windows DPAPI', ...UNAVAILABLE });
  canWrite = true;
  await keychain.set(APP, ENV, VALUE);
  await assert.rejects(keychain.get(APP, ENV), UNAVAILABLE);
});

test('Windows validates secret names before using the filesystem or PowerShell', async t => {
  const { home, keychain } = await windowsFixture(t, () => assert.fail('Unexpected PowerShell call.'));
  for (const [id, env] of [['Bad Id', 'X'], ['valid-id', '../X']]) {
    await assert.rejects(keychain.get(id, env), /Enter an app ID/);
    await assert.rejects(keychain.set(id, env, VALUE), /Enter an app ID/);
    await assert.rejects(keychain.remove(id, env), /Enter an app ID/);
  }
  for (const value of ['', 'x\0y']) await assert.rejects(keychain.set(APP, ENV, value), /Enter a non-empty value/);
  assert.deepEqual(await readdir(home), []);
});

test('Windows leaves missing optional secrets unset and asks for missing required secrets', async t => {
  const { keychain } = await windowsFixture(t, () => assert.fail('Unexpected PowerShell call.'));
  const manifest = { id: APP, name: 'Fixture App', secrets: [{ env: ENV, required: false }] };
  assert.deepEqual(await appSecrets(manifest, keychain), {});
  assert.deepEqual(await missingSecrets(manifest, keychain), []);
  manifest.secrets[0].required = true;
  await assert.rejects(appSecrets(manifest, keychain), /agent-hub secret set/);
});
