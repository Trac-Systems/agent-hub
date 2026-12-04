import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join, sep, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractTarGz } from '../src/install/tar.mjs';
import { createActivity } from '../src/activity.mjs';
import { stageRelease } from '../src/install/archive.mjs';
import { relativeLinkPath, safeLink, treeSnapshot } from '../src/install/tree.mjs';
import { download } from '../src/sources/http.mjs';
import { SourceStore } from '../src/sources/index.mjs';
import { BUNDLED_REGISTRY, registryReleases } from '../src/sources/registry.mjs';
import { GitHubReleases, githubArchive } from '../src/sources/github.mjs';
import { releaseSignatureBytes, sha256 } from '../src/sources/signatures.mjs';
import { fixtureManifest, tempHub, tarFixture, response } from './helpers/fixtures.mjs';

test('tar handles nested files, executable mode and in-tree links', async t => {
  const { directory } = await tempHub(t);
  const destination = join(directory, 'tar');
  const data = Buffer.alloc(32_000, 65);
  await extractTarGz(tarFixture([
    { path: 'pkg/main.js', contents: data, mode: 0o755 },
    { path: 'pkg', type: '5' },
    { path: 'pkg/alias', type: '2', target: 'main.js' },
    { path: 'alias', type: '1', target: 'pkg/main.js' },
  ]), destination);
  assert.deepEqual(await readFile(join(destination, 'pkg/alias')), data);
  assert.deepEqual(await readFile(join(destination, 'alias')), data);
  assert.ok((await stat(join(destination, 'pkg/main.js'))).mode & 0o100);
});

test('tar rejects path escapes, bad links, special files and huge entries', async t => {
  const { directory } = await tempHub(t);
  const guarded = join(directory, 'sentinel');
  await writeFile(guarded, 'untouched');
  for (const [name, entries, limits, error] of [
    ['dotdot', [{ path: '../sentinel' }], {}, /unsafe path/],
    ['absolute', [{ path: guarded }], {}, /unsafe path/],
    ['portable', [{ path: 'C:\\sentinel' }], {}, /unsafe path/],
    ['symlink', [{ path: 'a', type: '2', target: '../sentinel' }], {}, /outside/],
    ['hardlink', [{ path: 'a', type: '1', target: '../sentinel' }], {}, /unsafe path/],
    ['link-parent', [{ path: 'a', type: '2', target: 'b' }, { path: 'a/child' }], {}, /through a file or link/],
    ['link-chain', [{ path: 'd/e/f', contents: '' }, { path: 'l', type: '2', target: 'd' },
      { path: 'd/k', type: '2', target: '../l/../../sentinel' }], {}, /outside/],
    ['device', [{ path: 'device', type: '3' }], {}, /unsupported file type/],
    ['huge', [{ path: 'big', size: 100_000_000 }], { maxTotalBytes: 100 }, /unpacked size/],
    ['too-many', [{ path: 'x/y/z' }], { maxFiles: 2 }, /too many/],
  ]) {
    const destination = join(directory, name);
    await assert.rejects(extractTarGz(tarFixture(entries), destination, limits), error, name);
    await assert.rejects(stat(destination), { code: 'ENOENT' });
  }
  assert.equal(await readFile(guarded, 'utf8'), 'untouched');
});

test('Windows workspace target paths are case-insensitive, portable and bounded to the release', () => {
  const root = String.raw`C:\Hub\Release`;
  const link = win32.join(root, 'node_modules', 'workspace');
  for (const [target, expected] of [
    [String.raw`c:\hub\release\packages\workspace`, 'packages/workspace'],
    [String.raw`\\?\C:\Hub\Release\packages\workspace`, 'packages/workspace'],
    [String.raw`..\packages\workspace`, 'packages/workspace'],
    [String.raw`C:\Hub\ReleaseElse\packages\workspace`, undefined],
    [String.raw`C:\Hub\Release\..\shared\workspace`, undefined],
    [String.raw`D:\Hub\Release\packages\workspace`, undefined],
  ]) assert.equal(relativeLinkPath(root, link, target, win32), expected, target);
  const network = String.raw`\\host\share\release`;
  assert.equal(relativeLinkPath(network, win32.join(network, 'link'),
    String.raw`\\?\UNC\host\share\release\packages\workspace`, win32), 'packages/workspace');
});

test('absolute in-tree links hash independently of the release location and escaping links still fail', async t => {
  const { directory } = await tempHub(t);
  const roots = ['one', 'two', 'relative'].map(name => join(directory, name));
  for (const root of roots) {
    await mkdir(join(root, 'packages'), { recursive: true });
    await writeFile(join(root, 'packages', 'workspace.js'), 'export const fixture = true;');
    await symlink(root === roots[2] ? join('packages', 'workspace.js') : join(root, 'packages', 'workspace.js'), join(root, 'link.js'));
  }
  const snapshots = await Promise.all(roots.map(root => treeSnapshot(root)));
  assert.deepEqual(snapshots, [snapshots[0], snapshots[0], snapshots[0]]);

  const root = roots[0];
  const outside = join(roots[1], 'packages', 'workspace.js');
  await symlink(outside, join(root, 'escape.js'));
  await symlink(join(root, 'escape.js'), join(root, 'chain.js'));
  await assert.rejects(safeLink(root, join(root, 'escape.js')), /points outside the release/);
  await assert.rejects(safeLink(root, join(root, 'chain.js')), /points outside the release/);
});

test('downloads enforce header and streamed size limits and HTTPS redirects', async () => {
  await assert.rejects(download(async () => new Response('big', { headers: { 'content-length': '1000' } }),
    'https://fixture.invalid/archive', { maxBytes: 100 }), /size limit/);
  await assert.rejects(download(async () => new Response('big'), 'https://fixture.invalid/archive', { maxBytes: 2 }), /size limit/);
  await assert.rejects(download(async () => Response.redirect('http://fixture.invalid/archive', 302),
    'https://fixture.invalid/archive'), /HTTPS/);
  await assert.rejects(download(async (_, { signal }) => {
    const hold = setTimeout(() => {}, 50);
    try { await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))); }
    finally { clearTimeout(hold); }
  }, 'https://fixture.invalid/archive', { timeoutMs: 5 }), { name: 'TimeoutError' });
});

test('registry verification binds raw index bytes and detached manifest digest', async t => {
  const { paths } = await tempHub(t);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const manifest = fixtureManifest({ type: 'url', url: 'https://fixture.invalid/release.tar.gz', sha256: 'd'.repeat(64) });
  const manifestBytes = JSON.stringify(manifest);
  const index = JSON.stringify({ version: 1, apps: [{ manifest: 'manifest.json', manifestSha256: sha256(manifestBytes) }] });
  const signature = sign(null, Buffer.from(index), privateKey);
  let indexBytes = index;
  let detached = manifestBytes;
  const fetch = async url => {
    if (url.endsWith('/reviewed.json')) return new Response(null, { status: 404 });
    const res = { '/index.json': indexBytes, '/index.json.sig': signature, '/manifest.json': detached }[new URL(url).pathname];
    assert.ok(res, url);
    return new Response(res);
  };
  const source = { id: 'trac', url: 'https://fixture.invalid/index.json' };
  const store = new SourceStore({ paths, fetch, registry: source.url, registryKey: publicKey });
  const r = await store.resolve('fixture-app');
  assert.equal(r.trust, 'verified');
  assert.equal(r.sourceId, 'trac');
  const url = store.add('https://elsewhere.invalid/archive.tar.gz');
  assert.equal(store.list().length, 2);
  assert.equal(store.add(url.url).id, url.id);
  assert.equal(store.remove(url.id), true);
  assert.equal(store.remove(url.id), false);
  assert.throws(() => store.remove('trac'), /cannot be removed/);
  indexBytes += '\n';
  await assert.rejects(registryReleases(source, { fetch, publicKey }), /registry signature could not be verified/);
  indexBytes = index;
  detached += '\n';
  await assert.rejects(registryReleases(source, { fetch, publicKey }), /checksum/);
  await assert.rejects(registryReleases(source, { fetch, publicKey: null }), /public key/);
  await assert.rejects(registryReleases(source, { fetch }), /registry signature could not be verified/);
});

test('the bundled registry is first, refreshable, and rejected if its bytes change', async t => {
  const { directory, paths } = await tempHub(t);
  const bundled = pathToFileURL(directory + sep);
  const bytes = await readFile(new URL('index.json', BUNDLED_REGISTRY));
  const releases = JSON.parse(bytes).apps.length;
  await writeFile(new URL('index.json', bundled), bytes);
  await copyFile(new URL('index.json.sig', BUNDLED_REGISTRY), new URL('index.json.sig', bundled));
  const seen = [];
  const store = new SourceStore({ paths, bundled, registry: null,
    fetch: async () => { assert.fail('The bundled registry needs no network.'); },
    activity: { logActivity: row => seen.push(row) } });
  const added = store.add('https://example.invalid/archive.tar.gz');
  assert.deepEqual(store.list().map(({ id }) => id), ['trac', added.id]);
  assert.throws(() => store.remove('trac'), /cannot be removed/);
  assert.deepEqual(await store.refresh('trac'), { id: 'trac', releases });
  await writeFile(new URL('index.json', bundled), Buffer.concat([bytes, Buffer.from('\n')]));
  await assert.rejects(store.refresh('trac'), /bundled Trac registry could not be verified/);
  store.remove(added.id);
  await assert.rejects(store.catalog(), /bundled Trac registry could not be verified/);
  assert.equal(seen.length, 1);
  await writeFile(new URL('index.json', bundled), bytes);
  assert.deepEqual(await store.refresh('trac'), { id: 'trac', releases });
});

test('the built-in source selects a newer signed remote and reports invalid remote signatures in Activity', async t => {
  const { paths } = await tempHub(t);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const index = JSON.parse(await readFile(new URL('index.json', BUNDLED_REGISTRY)));
  const dex = index.apps.find(app => app.manifest.id === 'intercom-dex');
  const gator = index.apps.find(app => app.manifest.id === 'intercom-gator');
  const bump = (version, by) => version.replace(/\d+$/, n => String(Number(n) + by));
  const bundledGator = gator.manifest.version, newer = bump(bundledGator, 1), older = bump(bundledGator, -1);
  const newerGator = { manifest: { ...gator.manifest, version: newer } };
  // A list signed after the bundled one (the bundled list may carry its own generatedAt).
  const later = new Date(Math.max(Date.parse(index.generatedAt ?? 0) || 0, Date.parse('2026-11-28T00:00:00Z')) + 1000).toISOString();
  function signed(apps, generatedAt) {
    const bytes = Buffer.from(JSON.stringify({ version: 1, apps, generatedAt }));
    return { bytes, signature: sign(null, bytes, privateKey) };
  }
  let remote = signed([dex, gator]);
  const activity = createActivity(paths);
  const store = new SourceStore({ paths, registry: 'https://fixture.invalid/index.json', registryKey: publicKey,
    fetch: async url => url.endsWith('/reviewed.json') ? new Response(null, { status: 404 }) :
      new Response(url.endsWith('.sig') ? remote.signature : remote.bytes), activity });
  const gatorVersion = async () => (await store.resolve('intercom-gator')).manifest.version;
  assert.equal(await gatorVersion(), bundledGator);
  remote = signed([dex, { ...gator, releaseNotes: 'Updated release notes.' }], later);
  assert.equal((await store.resolve('intercom-gator')).releaseNotes, 'Updated release notes.');
  remote = signed([dex, newerGator]);
  assert.equal(await gatorVersion(), newer);
  remote = signed([dex, { manifest: { ...gator.manifest, version: older } }], later);
  assert.equal(await gatorVersion(), bundledGator);
  remote = signed([dex, newerGator]);
  remote.bytes = Buffer.concat([remote.bytes, Buffer.from('\n')]);
  assert.deepEqual(await Promise.all([gatorVersion(), gatorVersion()]), [bundledGator, bundledGator]);
  const seen = await activity.readActivity();
  assert.deepEqual(seen.map(({ kind }) => kind), ['security']);
  assert.match(seen[0].text, /could not be loaded or verified/);
});

test('GitHub fetch uses a single conditional release list lookup and accepts explicit tags', async () => {
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push([url, opts.headers?.['if-none-match']]);
    if (url.includes('/releases?')) {
      if (opts.headers['if-none-match'] === '"releases"') return new Response(null, { status: 304 });
      return response([{ tag_name: 'v1.0.0', body: 'security fix', security_advisory: true,
        assets: [{ name: 'agenthub.json', browser_download_url: 'https://fixture.invalid/manifest' }] }],
      { headers: { etag: '"releases"' } });
    }
    assert.equal(url, 'https://fixture.invalid/manifest');
    return response(fixtureManifest({ type: 'github', repo: 'trac/fixture', tag: 'v1.0.0', sha256: 'a'.repeat(64) }));
  };
  const github = new GitHubReleases(fetch);
  await Promise.all([github.list('trac/fixture'), github.list('TRAC/FIXTURE')]);
  assert.equal(calls.length, 1);
  const releases = await github.manifests('trac/fixture', 'fixture', { tag: 'v1.0.0' });
  assert.equal(calls.length, 3);
  assert.equal(calls[1][1], '"releases"');
  assert.equal(releases[0].trust, 'community');
  assert.equal(releases[0].security, true);
  assert.match(githubArchive('trac/fixture', 'updates/v1.0.0'), /updates%2Fv1.0.0$/);
  const limited = new GitHubReleases(async () => new Response(null, { status: 429 }));
  await assert.rejects(limited.list('trac/fixture'), /release limit/);
});

test('archives fail closed on checksum and detached signature errors', async t => {
  const { directory } = await tempHub(t);
  const source = { type: 'url', url: 'https://fixture.invalid/pkg.tar.gz', sha256: 'a'.repeat(64) };
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { privateKey: wrong } = generateKeyPairSync('ed25519');
  const key = 'ed25519:' + publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const release = { manifest: fixtureManifest(source, { publisher: { name: 'Fixture', key } }), trust: 'community' };
  const archive = tarFixture([
    { path: 'release/agenthub.json', contents: JSON.stringify(release.manifest) },
    { path: 'release/package-lock.json', contents: '{}' },
  ]);
  const fetch = async url => {
    assert.equal(url, source.url);
    return new Response(archive);
  };
  await assert.rejects(stageRelease(release, join(directory, 'digest'), { fetch }), /checksum/);
  source.sha256 = sha256(archive);
  release.signature = sign(null, releaseSignatureBytes(release.manifest), wrong);
  await assert.rejects(stageRelease(release, join(directory, 'signature'), { fetch }), /signature could not be verified/);
  release.signature = sign(null, releaseSignatureBytes(release.manifest), privateKey);
  const result = await stageRelease(release, join(directory, 'ok'), { fetch });
  assert.equal(result.publisherVerified, true);
  assert.equal(await readFile(join(result.dir, 'package-lock.json'), 'utf8'), '{}');
});

test('a signed registry can supply the manifest for an archive without an embedded one', async t => {
  const { directory } = await tempHub(t);
  const archive = tarFixture([{ path: 'package-lock.json', contents: '{}' }]);
  const source = { type: 'url', url: 'https://fixture.invalid/pkg.tar.gz', sha256: sha256(archive) };
  const manifest = fixtureManifest(source);
  const options = { fetch: async () => new Response(archive) };
  await assert.rejects(stageRelease({ manifest, trust: 'community' }, join(directory, 'community'), options), /at its root/);
  const result = await stageRelease({ manifest, trust: 'verified' }, join(directory, 'registry'), options);
  assert.deepEqual(result.manifest, manifest);
});

test('direct HTTPS release requires a checksum manifest next to the archive', async t => {
  const { paths } = await tempHub(t);
  const url = 'https://fixture.invalid/releases/v1.0.0/archive.tar.gz';
  const store = new SourceStore({ paths, fetch: async href => {
    const path = new URL(href).pathname;
    if (path.endsWith('/agenthub.sig')) return new Response(null, { status: 404 });
    assert.equal(path, '/releases/v1.0.0/agenthub.json');
    return response(fixtureManifest({ type: 'url', url, sha256: 'b'.repeat(64) }));
  } });
  const release = await store.resolve(url);
  assert.equal(release.manifest.source.url, url);
  assert.equal(release.trust, 'community');
});
