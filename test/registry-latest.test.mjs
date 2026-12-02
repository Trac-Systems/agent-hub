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

test('a release with a manifest field this hub does not know is skipped, the rest of the list stays', async () => {
  const { readFileSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = 'ed25519:' + publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const base = JSON.parse(readFileSync(new URL('./fixtures/echo-app/agenthub.json', import.meta.url), 'utf8'));
  const known = { ...base, source: { type: 'github', repo: 'o/echo', tag: 'v1.0.0', sha256: 'a'.repeat(64) } };
  const future = { ...known, id: 'future-app', toolPrefix: 'future',
    keys: [{ id: 'identity', label: 'Identity', kind: 'network-identity', files: ['{data}/key'], futureFlag: true }] };
  const files = { 'known.json': Buffer.from(JSON.stringify(known)), 'future.json': Buffer.from(JSON.stringify(future)) };
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const serve = apps => {
    const bytes = Buffer.from(JSON.stringify({ version: 1, apps }));
    return async url => {
      if (url.endsWith('/releases/latest')) return new Response(null, { status: 302, headers: { location: 'https://github.com/o/list/releases/tag/list-3' } });
      if (url.endsWith('/index.json')) return new Response(bytes);
      if (url.endsWith('/index.json.sig')) return new Response(sign(null, bytes, privateKey));
      const name = url.split('/').pop();
      return files[name] ? new Response(files[name]) : new Response('missing', { status: 404 });
    };
  };
  const source = { id: 'trac', url: 'https://github.com/o/list/releases/latest/download/index.json' };
  const entries = [{ manifest: 'known.json', manifestSha256: digest(files['known.json']) },
    { manifest: 'future.json', manifestSha256: digest(files['future.json']) }];
  const result = await remoteRegistry(source, { fetch: serve(entries), publicKey: key });
  assert.deepEqual(result.releases.map(r => r.manifest.id), ['echo-app']);
  assert.deepEqual(result.skipped.map(s => [s.id, s.version]), [['future-app', '1.0.0']]);
  // A checksum mismatch is not a newer format: it still rejects the whole list.
  const tampered = [entries[0], { manifest: 'future.json', manifestSha256: 'b'.repeat(64) }];
  await assert.rejects(remoteRegistry(source, { fetch: serve(tampered), publicKey: key }));
});
