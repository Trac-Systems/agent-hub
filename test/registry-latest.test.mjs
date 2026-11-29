import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { remoteRegistry } from '../src/sources/registry.mjs';

test('a "latest" list URL reads the index and its signature from one resolved release tag', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = 'ed25519:' + publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const bytes = Buffer.from(JSON.stringify({ version: 1, apps: [] }));
  const requested = [];
  const fetch = async (url, options = {}) => {
    requested.push(url);
    if (url.endsWith('/releases/latest')) {
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: 'https://github.com/o/list/releases/tag/list-2' } });
    }
    if (url.endsWith('/download/list-2/index.json')) return new Response(bytes);
    if (url.endsWith('/download/list-2/index.json.sig')) return new Response(sign(null, bytes, privateKey));
    return new Response('stale', { status: 404 });
  };
  const result = await remoteRegistry({ id: 'trac', url: 'https://github.com/o/list/releases/latest/download/index.json' },
    { fetch, publicKey: key });
  assert.deepEqual(result.releases, []);
  assert.ok(requested.every(url => !url.includes('/latest/download/')));
});
