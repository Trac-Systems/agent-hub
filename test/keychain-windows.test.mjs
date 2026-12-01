import assert from 'node:assert/strict';
import test from 'node:test';
import { appSecrets, createKeychain, missingSecrets } from '../src/secrets/keychain.mjs';

const paths = { home: '/tmp/agent-hub-windows-test' };
const execute = () => { throw new Error('no system keychain command on Windows'); };
const manifest = {
  id: 'trac-testnet-challenge', name: 'Trac Challenge',
  secrets: [{ env: 'CHALLENGE_WALLET_PASSWORD', label: 'Wallet password', required: false }],
};

test('Windows reads every secret as not set instead of failing', async () => {
  const keychain = createKeychain({ paths, platform: 'win32', execute });
  assert.equal(await keychain.get('trac-testnet-challenge', 'CHALLENGE_WALLET_PASSWORD'), undefined);
  await assert.rejects(keychain.get('Bad Id', 'X'), /Enter an app ID/);
});

test('Windows starts an app whose only secret is optional', async () => {
  const keychain = createKeychain({ paths, platform: 'win32', execute });
  assert.deepEqual(await appSecrets(manifest, keychain), {});
  assert.deepEqual(await missingSecrets(manifest, keychain), []);
});

test('Windows still explains that secrets cannot be stored yet', async () => {
  const keychain = createKeychain({ paths, platform: 'win32', execute });
  await assert.rejects(keychain.set('trac-testnet-challenge', 'CHALLENGE_WALLET_PASSWORD', 'x'), /Windows secret storage/);
  assert.deepEqual(await keychain.available(), { available: false, message: 'AgentHub does not support Windows secret storage yet.' });
  const required = { ...manifest, secrets: [{ env: 'TOKEN', required: true }] };
  await assert.rejects(appSecrets(required, keychain), /agent-hub secret set/);
});
