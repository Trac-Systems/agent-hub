import assert from 'node:assert/strict';
import test from 'node:test';
import { validateManifest } from '../src/manifest/validate.mjs';
import { missingSecrets } from '../src/secrets/keychain.mjs';
import { fixtureManifest } from './helpers/fixtures.mjs';
import { prepareCommand } from '../src/supervisor/runtime.mjs';

function manifest(...names) {
  const source = { type: 'url', url: 'https://fixture.invalid/release.tar.gz', sha256: 'f'.repeat(64) };
  return fixtureManifest(source, {
    secrets: names.map(env => ({ env, label: env, required: false })),
  });
}

function prepare(app, get) {
  return prepareCommand({ manifest: app }, app.mcp, {
    keychain: { get }, redactor: { add() {} },
  }, { app: '/app', node: process.execPath });
}

test('app-specific secret names still validate and reach the command', async () => {
  const app = manifest('APP_TOKEN', 'HOME_API_KEY', 'CUSTOM_PATH', 'HTTP_PROXY_TOKEN');
  assert.deepEqual(validateManifest(app).errors, []);
  const { env } = await prepare(app, async () => 'fixture');
  for (const secret of app.secrets) assert.equal(env[secret.env], 'fixture');
});

test('secret declarations cannot claim hub routing, trust or runtime variables', () => {
  for (const name of [
    'HTTP_PROXY', 'https_proxy', 'All_Proxy', 'NO_PROXY', 'npm_config_proxy',
    'NPM_CONFIG_HTTPS_PROXY', 'npm_config_noproxy', 'NPM_CONFIG_CAFILE',
    'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'NODE_OPTIONS', 'NODE_PATH', 'Path', 'HOME', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES', 'dyld_library_path',
  ]) {
    const { errors } = validateManifest(manifest(name));
    assert.ok(errors.some(error => error.includes('secrets') && error.includes('env')), name);
  }
});

test('previously installed manifests fail before the first secret lookup', async () => {
  let reads = 0;
  const app = manifest('APP_TOKEN', 'Https_Proxy');
  app.secrets[0].required = true;
  const get = async () => { reads++; return 'fixture'; };
  await assert.rejects(prepare(app, get), /Https_Proxy.*reserved/);
  await assert.rejects(missingSecrets(app, { get }), /Https_Proxy.*reserved/);
  assert.equal(reads, 0);
});
