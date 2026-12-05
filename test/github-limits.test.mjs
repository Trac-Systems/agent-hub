import assert from 'node:assert/strict';
import { readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { stageRelease } from '../src/install/archive.mjs';
import { GitHubReleases } from '../src/sources/github.mjs';
import { SourceStore } from '../src/sources/index.mjs';
import { tempHub } from './helpers/fixtures.mjs';
import { releaseFixture, repo } from './helpers/reviewed-fixture.mjs';

const hour = 60 * 60 * 1000;
const listUrl = 'https://api.github.com/repos/' + repo + '/releases?per_page=30';

test('community release lists survive restart, revalidate after an hour and retain results on API failures', async t => {
  const { paths } = await tempHub(t);
  const release = releaseFixture();
  const apiCalls = [];
  let now = Date.now();
  let status = 200;
  const fetch = async (url, { headers } = {}) => {
    if (url === release.githubRelease.assets[0].browser_download_url) return new Response(release.bytes);
    assert.equal(url, listUrl);
    apiCalls.push(headers['if-none-match']);
    if (status === 'offline') throw new TypeError('Fixture connection failed');
    if (status !== 200) return new Response(null, { status, headers: status === 403 ? { 'x-ratelimit-remaining': '0' } : {} });
    return Response.json([release.githubRelease], { headers: { etag: '"fixture"' } });
  };
  const makeStore = () => {
    const store = new SourceStore({ paths, registry: null, fetch });
    store.github.now = () => now;
    return store;
  };
  const store = makeStore();
  const source = store.add(repo);
  const community = async sources => (await sources.catalog()).filter(row => row.sourceId === source.id);
  const first = await community(store);
  assert.equal(first.length, 1);
  assert.deepEqual(apiCalls, [undefined]);

  now += hour - 1;
  assert.deepEqual(await community(store), first);
  const restart = makeStore();
  assert.deepEqual(await community(restart), first);
  assert.deepEqual(apiCalls, [undefined]);

  now++;
  status = 304;
  assert.deepEqual(await community(restart), first);
  assert.deepEqual(apiCalls, [undefined, '"fixture"']);
  now += hour - 1;
  const cachedAfter304 = makeStore();
  assert.deepEqual(await community(cachedAfter304), first);
  assert.deepEqual(apiCalls, [undefined, '"fixture"']);

  now++;
  for (const failure of [429, 403, 'offline']) {
    status = failure;
    assert.deepEqual(await community(cachedAfter304), first);
    const { count, lastError } = cachedAfter304.sourceStatus.get(source.id);
    assert.equal(count, 1);
    assert.match(lastError, failure === 'offline' ? /could not be reached/ : /release limit/);
  }
  assert.deepEqual(apiCalls, [undefined, '"fixture"', '"fixture"', '"fixture"', '"fixture"']);

  status = 200;
  assert.deepEqual(await community(cachedAfter304), first);
  assert.deepEqual(cachedAfter304.sourceStatus.get(source.id), { count: 1, lastError: null });
});

test('successful tag lookups use private disk cache files and misses can be retried', async t => {
  const { paths } = await tempHub(t);
  const cacheDir = join(paths.home, 'github-cache');
  const tag = 'updates/v1.0.0';
  const release = { tag_name: tag };
  let requests = 0;
  let found = false;
  const fetch = async url => {
    assert.equal(url, 'https://api.github.com/repos/' + repo + '/releases/tags/updates%2Fv1.0.0');
    requests++;
    return found ? Response.json(release) : new Response(null, { status: 404 });
  };
  const github = new GitHubReleases(fetch, { cacheDir });
  assert.equal(await github.atTag(repo, tag), undefined);
  found = true;
  assert.deepEqual(await Promise.all([github.atTag(repo, tag), github.atTag(repo, tag)]), [release, release]);
  assert.deepEqual(await github.atTag(repo, tag), release);
  assert.deepEqual(await new GitHubReleases(fetch, { cacheDir }).atTag(repo.toUpperCase(), tag), release);
  assert.equal(requests, 2);

  const [file] = await readdir(cacheDir);
  if (process.platform !== 'win32') {
    assert.equal((await stat(cacheDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(cacheDir, file))).mode & 0o777, 0o600);
  }
  await writeFile(join(cacheDir, file), 'corrupt cache file');
  assert.deepEqual(await new GitHubReleases(fetch, { cacheDir }).atTag(repo, tag), release);
  assert.equal(requests, 3);
});

test('only AGENT_HUB_GITHUB_TOKEN authorizes initial API requests', async t => {
  const { directory } = await tempHub(t);
  for (const name of ['AGENT_HUB_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) {
    const original = process.env[name];
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  delete process.env.AGENT_HUB_GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'ignored-github-token';
  process.env.GH_TOKEN = 'ignored-gh-token';

  const { manifest, entry, archive, bytes, githubRelease } = releaseFixture();
  const { tag } = entry.source;
  const tagUrl = 'https://api.github.com/repos/' + repo + '/releases/tags/' + tag;
  const apiRedirect = 'https://api.github.com/redirected';
  const mirror = 'https://mirror.fixture.invalid/releases';
  const assetUrl = 'https://github.com/' + repo + '/releases/download/' + tag + '/agenthub.json';
  const assetRedirect = 'https://release-assets.githubusercontent.com/fixture';
  const archiveUrl = 'https://codeload.github.com/' + repo + '/legacy.tar.gz/refs/tags/' + tag;
  const archiveRedirect = 'https://downloads.fixture.invalid/archive';
  const redirect = location => new Response(null, { status: 302, headers: { location } });
  const calls = [];
  const fetch = async (url, { headers, redirect: mode } = {}) => {
    assert.equal(mode, 'manual');
    calls.push([url, new Headers(headers).get('authorization')]);
    switch (url) {
      case listUrl: return redirect(apiRedirect);
      case apiRedirect: return redirect(mirror);
      case mirror: return Response.json([]);
      case tagUrl: return Response.json(githubRelease);
      case assetUrl: return redirect(assetRedirect);
      case assetRedirect: return new Response(bytes);
      case archiveUrl: return redirect(archiveRedirect);
      case archiveRedirect: return new Response(archive);
      default: assert.fail('Unexpected fixture request to ' + url);
    }
  };

  assert.deepEqual(await new GitHubReleases(fetch).list(repo), []);
  assert.deepEqual(calls.splice(0), [[listUrl, null], [apiRedirect, null], [mirror, null]]);
  process.env.AGENT_HUB_GITHUB_TOKEN = 'fixture-token';

  const github = new GitHubReleases(fetch);
  await github.list(repo);
  await github.atTag(repo, tag);
  await github.reviewedManifest(repo, tag, entry.manifestSha256, 'trac-reviewed');
  await stageRelease({ manifest, trust: 'community' }, join(directory, 'release'), { fetch });
  assert.deepEqual(calls, [
    [listUrl, 'Bearer fixture-token'], [apiRedirect, null], [mirror, null],
    [tagUrl, 'Bearer fixture-token'],
    [assetUrl, null], [assetRedirect, null],
    [archiveUrl, null], [archiveRedirect, null],
  ]);
});

test('a release whose agenthub.json was deleted after listing is skipped, and the list is fetched again next time', async t => {
  const { paths } = await tempHub(t);
  const releases = ['1.2.0', '1.1.0', '1.0.0'].map(version => releaseFixture(version));
  const gone = new Set([releases[1].githubRelease.assets[0].browser_download_url]);
  const apiCalls = [];
  const fetch = async (url, { headers } = {}) => {
    const asset = releases.find(release => release.githubRelease.assets[0].browser_download_url === url);
    if (asset) return gone.has(url) ? new Response('Not Found', { status: 404 }) : new Response(asset.bytes);
    assert.equal(url, listUrl);
    apiCalls.push(headers['if-none-match']);
    return Response.json(releases.map(release => release.githubRelease), { headers: { etag: '"fixture"' } });
  };
  const store = new SourceStore({ paths, registry: null, fetch });
  const source = { type: 'github', id: 'github-fixture', repo };
  const errors = [];
  const listed = await store.releases(source, { all: true, onError: error => errors.push(error.message) });
  // The update check used to throw on the missing manifest, so no update was offered at all.
  assert.deepEqual(listed.map(release => release.manifest.version), ['1.2.0', '1.0.0']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /v1\.1\.0: The server returned HTTP 404/);
  assert.deepEqual(apiCalls, [undefined]);
  // The cached list is stale now: the next check asks GitHub again instead of waiting an hour.
  gone.clear();
  const again = await store.releases(source, { all: true });
  assert.deepEqual(again.map(release => release.manifest.version), ['1.2.0', '1.1.0', '1.0.0']);
  assert.deepEqual(apiCalls, [undefined, '"fixture"']);
  // An explicit tag still reports the real error.
  gone.add(releases[0].githubRelease.assets[0].browser_download_url);
  await assert.rejects(store.github.manifests(repo, source.id, { tag: 'v1.2.0' }), /HTTP 404/);
});
