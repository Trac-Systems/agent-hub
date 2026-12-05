import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createActivity } from '../src/activity.mjs';
import { startDaemon } from '../src/daemon/index.mjs';
import { collectNativeFiles } from '../src/install/native-files.mjs';
import { InstallService } from '../src/install/service.mjs';
import { createRedactor } from '../src/secrets/redact.mjs';
import { SourceStore } from '../src/sources/index.mjs';
import { PINNED_TRAC_KEY } from '../src/sources/registry.mjs';
import { PINNED_REVIEWED_KEY, REVIEWED_KEY_PLACEHOLDER, verifyReviewedList } from '../src/sources/reviewed.mjs';
import { sha256 } from '../src/sources/signatures.mjs';
import { readJson, StateStore } from '../src/state.mjs';
import { Supervisor } from '../src/supervisor/index.mjs';
import { tempHub } from './helpers/fixtures.mjs';
import { api, call, location, ok, post } from './helpers/page-fixture.mjs';
import { archiveUrl, native, nativePath, releaseFixture, repo, reviewedAt, reviewedFixture } from './helpers/reviewed-fixture.mjs';
import { connectAgent, temporary } from './support.mjs';

const approved = { userConfirmed: true, acceptWarnings: true };
const label = 'Reviewed by Trac';
const reference = 'github:' + repo;
const versionRef = (version = '1.0.0') => reference + '@v' + version;
const nativeFiles = { [nativePath]: sha256(native) };

async function installer(t, fixture, options = {}) {
  const { directory, paths } = await tempHub(t);
  const state = new StateStore(paths);
  const activity = createActivity(paths);
  const calls = [];
  const supervisor = {
    status: async id => { calls.push(['status', id]); return { running: true }; },
    start: async id => { calls.push(['start', id]); return { running: true }; },
    stop: async id => { calls.push(['stop', id]); return { running: false }; },
    health: async () => ({ ok: true }),
  };
  function create() {
    const sources = new SourceStore({ paths, activity, ...fixture });
    const service = new InstallService({ paths, state, sources, supervisor, activity, offline: true, ...options });
    return { sources, service };
  }
  return { directory, paths, state, activity, calls, create, ...create() };
}

async function review(service, stagingId) {
  const scan = await service.scan(stagingId);
  assert.notEqual(scan.status, 'fail', JSON.stringify(scan.groups));
  await service.submitReview(stagingId, {
    verdict: 'pass', summary: 'Reviewed the fixture files.',
    checked: ['Tagged source', ...scan.groups.filter(row => row.severity === 'warn').map(row => row.rule)], findings: [],
  });
  return scan;
}

test('PINNED_REVIEWED_KEY must be replaced with the reviewed-list publisher public key before release', () => {
  assert.notEqual(PINNED_REVIEWED_KEY, REVIEWED_KEY_PLACEHOLDER, 'Set PINNED_REVIEWED_KEY in src/sources/reviewed.mjs.');
  assert.notEqual(PINNED_REVIEWED_KEY, PINNED_TRAC_KEY);
  assert.match(PINNED_REVIEWED_KEY, /^ed25519:[A-Za-z0-9+/]{43}=$/);
});

test('the reviewed signature binds raw bytes and invalid entries are skipped independently', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const { entry } = releaseFixture();
  const bytes = Buffer.from(JSON.stringify({ version: 1, generatedAt: reviewedAt,
    apps: [entry, { ...entry, id: 'foreign-field', future: true }, { ...entry, id: 'bad-path', nativeFiles: { '../x': 'a'.repeat(64) } }],
    revoked: [{ id: 'bad-revoke', version: '1.2.3', reason: 'Reason', at: reviewedAt, future: true }],
  }));
  const signature = sign(null, bytes, privateKey);
  const list = verifyReviewedList(bytes, signature, publicKey);
  assert.deepEqual([...list.apps.values()], [entry]);
  assert.equal(list.revoked.size, 0);
  assert.throws(() => verifyReviewedList(Buffer.concat([bytes, Buffer.from('\n')]), signature, publicKey), /signature/);
  assert.throws(() => verifyReviewedList(bytes, undefined, publicKey), /signature/);
  assert.throws(() => verifyReviewedList(bytes, signature, PINNED_TRAC_KEY), /signature/);
  assert.throws(() => verifyReviewedList(bytes, signature, publicKey, { strict: true }), /invalid entry/);
});

test('both lists use the pinned tag, and legacy releases without reviewed assets stay quiet', async t => {
  const release = releaseFixture();
  const fixture = reviewedFixture({ releases: [release] });
  const { service, activity } = await installer(t, fixture);
  fixture.setReviewed({ status: 'legacy' });
  assert.equal((await service.plan(versionRef())).trust, 'community');
  assert.deepEqual(await activity.readActivity(), []);
  assert.ok(fixture.requests.some(url => url.endsWith('/download/list-1/reviewed.json')));
  assert.ok(!fixture.requests.some(url => url.includes('/latest/download/') || url.endsWith('reviewed.json.sig')));
  for (const status of ['invalid', 'missing-signature']) {
    fixture.setReviewed({ apps: [release.entry], status });
    assert.equal((await service.plan(versionRef())).trust, 'community');
  }
  assert.equal((await activity.readActivity()).filter(row => row.kind === 'security').length, 1);
  assert.ok(fixture.requests.some(url => url.endsWith('/download/list-1/reviewed.json.sig')));
});

test('matching releases are labeled in the catalog and keep the normal archive verification and review flow', async t => {
  const release = releaseFixture('1.0.0', { files: { [nativePath]: native } });
  const fixture = reviewedFixture({ releases: [release] });
  fixture.setReviewed({ apps: [{ ...release.entry, nativeFiles }] });
  const { service, sources, state } = await installer(t, fixture);
  const [discovered] = await service.search('fixture-app');
  assert.equal(discovered.sourceId, 'trac-reviewed');
  assert.equal(discovered.trust, 'reviewed');
  fixture.requests.length = 0;
  const curatedPlan = await service.plan('fixture-app');
  assert.equal(curatedPlan.sourceId, 'trac-reviewed');
  assert.deepEqual(fixture.requests.filter(url => ['api.github.com', 'codeload.github.com'].includes(new URL(url).hostname)),
    ['https://codeload.github.com/' + repo + '/legacy.tar.gz/refs/tags/v1.0.0']);
  await service.discardStaging(curatedPlan.stagingId);
  sources.add(repo);
  const [result] = await service.search('fixture-app');
  assert.equal(result.trust, 'reviewed');
  assert.equal(result.trustLabel, label);
  const plan = await service.plan(versionRef());
  assert.equal(plan.trust, 'reviewed');
  assert.equal(plan.trustLabel, label);
  await assert.rejects(service.confirm(plan.stagingId, approved), /security scan/);
  const scan = await review(service, plan.stagingId);
  assert.equal(scan.trustLabel, label);
  assert.deepEqual(scan.nativeFiles, nativeFiles);
  await assert.rejects(service.confirm(plan.stagingId), /explicitly confirm/);
  const installed = await service.confirm(plan.stagingId, approved);
  assert.equal(installed.trustLabel, label);
  assert.equal(state.read().apps[release.manifest.id].trust, 'reviewed');
  assert.deepEqual(state.read().apps[release.manifest.id].nativeFiles, nativeFiles);
});

test('any reviewed identity or detached manifest mismatch leaves the release community', async t => {
  const release = releaseFixture();
  const fixture = reviewedFixture({ releases: [release] });
  const { service, sources } = await installer(t, fixture);
  sources.add(repo);
  for (const changes of [{ id: 'other-app' }, { version: '2.0.0' }, { manifestSha256: 'a'.repeat(64) },
    { archiveSha256: 'b'.repeat(64) }, { source: { ...release.entry.source, repo: 'other/repo' } },
    { source: { ...release.entry.source, tag: 'different' } }]) {
    fixture.setReviewed({ apps: [{ ...release.entry, ...changes }] });
    const plan = await service.plan(versionRef());
    assert.equal(plan.trust, 'community');
    assert.equal(plan.trustLabel, undefined);
    await service.discardStaging(plan.stagingId);
  }
  fixture.setReviewed({ apps: [release.entry] });
  release.bytes = Buffer.concat([release.bytes, Buffer.from('\n')]);
  await sources.policy();
  assert.equal((await service.search('fixture-app'))[0].trust, 'community');
});

test('an archive that changed since review keeps its library badge and fails the install checksum gate', async t => {
  const release = releaseFixture();
  const fixture = reviewedFixture({ releases: [release] });
  fixture.setReviewed({ apps: [release.entry] });
  const { service, sources } = await installer(t, fixture);
  sources.add(repo);
  assert.equal((await service.search('fixture-app'))[0].trust, 'reviewed');
  release.archive = Buffer.concat([release.archive, Buffer.from('changed')]);
  assert.equal((await service.search('fixture-app'))[0].trust, 'reviewed');
  await assert.rejects(service.plan(versionRef()), /checksum does not match/);
  const replacement = releaseFixture('1.0.0', { files: { 'new.txt': 'Updated release' } });
  Object.assign(release, { archive: replacement.archive, bytes: replacement.bytes });
  assert.equal((await service.plan(versionRef())).trust, 'community');
});

test('the Library downloads each pinned reviewed manifest once without using the REST API or archives', async t => {
  const releases = Array.from({ length: 5 }, (_, i) => releaseFixture('1.0.' + i, { id: 'reviewed-app-' + i }));
  const fixture = reviewedFixture({ releases });
  fixture.setReviewed({ apps: releases.map(release => release.entry) });
  const { service, create } = await installer(t, fixture);
  const isRegistryCall = url => new URL(url).pathname.startsWith('/fixture-owner/apps/');
  const manifestUrls = releases.map(({ entry: { source: { repo, tag } } }) =>
    'https://github.com/' + repo + '/releases/download/' + tag + '/agenthub.json');

  const catalog = await service.search('reviewed-app-');
  assert.deepEqual(catalog.map(row => [row.id, row.trust]), releases.map(({ entry }) => [entry.id, 'reviewed']));
  assert.ok(fixture.requests.every(url => new URL(url).hostname === 'github.com'));
  assert.deepEqual(fixture.requests.filter(url => !isRegistryCall(url)).sort(), manifestUrls.sort());

  fixture.requests.length = 0;
  assert.deepEqual(await service.search('reviewed-app-'), catalog);
  assert.deepEqual(fixture.requests, []);

  assert.deepEqual(await create().service.search('reviewed-app-'), catalog);
  assert.ok(fixture.requests.length > 0);
  assert.ok(fixture.requests.every(isRegistryCall));
});

test('a reviewed manifest with different bytes is dropped and reported on the source', async t => {
  const bad = releaseFixture('1.0.0', { id: 'reviewed-app-bad' });
  const good = releaseFixture('1.0.1', { id: 'reviewed-app-good' });
  const fixture = reviewedFixture({ releases: [bad, good] });
  fixture.setReviewed({ apps: [bad.entry, good.entry] });
  bad.bytes = Buffer.concat([bad.bytes, Buffer.from('\n')]);
  const { service, sources } = await installer(t, fixture);
  assert.deepEqual((await service.search('reviewed-app-')).map(row => row.id), [good.entry.id]);
  const status = sources.sourceStatus.get('trac-reviewed');
  assert.equal(status.count, 1);
  assert.match(status.lastError, /manifest checksum does not match/i);
});

test('official IDs are reserved even when only bundled or skipped by this hub', async t => {
  const release = releaseFixture('1.0.0', { id: 'intercom-gator' });
  const future = releaseFixture('2.0.0', { id: 'future-official' });
  const fixture = reviewedFixture({ releases: [future, release], official: [{ manifest: { ...future.manifest,
    unexpectedFutureField: true } }] });
  fixture.setReviewed({ apps: [release.entry, future.entry], revoked: [{ id: 'intercom-gator', version: '1.0.0',
    reason: 'Official IDs are outside the reviewed list', at: reviewedAt }] });
  const { service, sources } = await installer(t, fixture);
  sources.add(repo);
  for (const version of ['1.0.0', '2.0.0']) {
    await assert.rejects(service.plan(versionRef(version)), /This ID belongs to an official app/);
  }
  assert.ok((await service.search('', { includeRevoked: true })).every(row => row.sourceId === 'trac'));
  const policy = await sources.policy();
  assert.ok(policy.officialIds.has(future.manifest.id));
  assert.equal(policy.reviewed.size, 0);
  assert.equal(policy.revoked.size, 0);
  const blocked = await sources.catalog({ includeBlocked: true });
  assert.equal(blocked.find(row => row.manifest.id === future.manifest.id).reviewed, undefined);
});

test('revoked install and update versions are refused and an installed revoked version stays in place', async t => {
  const initial = releaseFixture();
  const update = releaseFixture('1.1.0');
  const fixture = reviewedFixture({ releases: [update, initial] });
  const { service, sources, state, calls, activity, create } = await installer(t, fixture);
  sources.add(repo);
  const plan = await service.plan(versionRef());
  await review(service, plan.stagingId);
  const installed = await service.confirm(plan.stagingId, approved);
  const stagedUpdate = await service.updatePlan('fixture-app');
  await review(service, stagedUpdate.stagingId);
  calls.length = 0;
  const revoke = (version, reason) => ({ id: 'fixture-app', version, reason, at: reviewedAt });
  fixture.setReviewed({ revoked: [revoke('1.0.0', 'Withdrawn initial version'), revoke('1.1.0', 'Withdrawn update')] });
  await assert.rejects(service.plan(versionRef()), /revoked: Withdrawn initial version/);
  await assert.rejects(service.updatePlan('fixture-app'), /revoked: Withdrawn update/);
  await assert.rejects(service.confirm(stagedUpdate.stagingId, approved), /revoked: Withdrawn update/);
  assert.deepEqual(await service.checkUpdates(), []);
  fixture.setReviewed({ status: 'legacy' });
  await create().service.checkUpdates();
  const current = state.read().apps['fixture-app'];
  assert.equal(current.version, installed.version);
  assert.equal(current.app, installed.app);
  assert.match(await readFile(join(installed.app, 'index.mjs'), 'utf8'), /console.log/);
  assert.equal(current.revocation.reason, 'Withdrawn initial version');
  assert.deepEqual(calls, []);
  const rows = await activity.readActivity({ kind: 'security' });
  assert.equal(rows.length, 1);
  assert.match(rows[0].text, /Withdrawn initial version/);
});

test('native hashes persist and a missing or changed native file prevents the supervisor from launching it', async t => {
  const release = releaseFixture('1.0.0', { files: { [nativePath]: native } });
  const { service, state, paths } = await installer(t, reviewedFixture({ releases: [release] }));
  const plan = await service.plan(versionRef());
  assert.equal(plan.trust, 'community');
  const scan = await review(service, plan.stagingId);
  assert.deepEqual(scan.nativeFiles, nativeFiles);
  const installed = await service.confirm(plan.stagingId, approved);
  assert.deepEqual(installed.nativeFiles, nativeFiles);
  assert.deepEqual(readJson(join(paths.apps, 'fixture-app', '.releases', '1.0.0.json')).nativeFiles, nativeFiles);
  const supervisor = new Supervisor({ paths, getEntry: id => state.read().apps[id], redactor: createRedactor(), keychain: {},
    execute: async () => assert.fail('The app must not launch or execute its status command.') });
  t.after(() => supervisor.close());
  await writeFile(join(installed.app, nativePath), Buffer.from('changed'));
  await assert.rejects(supervisor.start('fixture-app'), /Security check refused to start.*bin\/example/);
  await rm(join(installed.app, nativePath));
  await assert.rejects(supervisor.start('fixture-app'), /Security check refused to start.*bin\/example/);
});

test('reviewed native inventories reject extra, missing and changed files', async t => {
  const release = releaseFixture('1.0.0', { files: { [nativePath]: native } });
  const fixture = reviewedFixture({ releases: [release] });
  const { service, calls, state } = await installer(t, fixture);
  for (const [hashes, problem] of [[{}, 'unexpected'], [{ ...nativeFiles, 'old.so': 'a'.repeat(64) }, 'missing'],
    [{ [nativePath]: 'b'.repeat(64) }, 'changed']]) {
    fixture.setReviewed({ apps: [{ ...release.entry, nativeFiles: hashes }] });
    await assert.rejects(service.plan(versionRef()), new RegExp('Native files differ.*' + problem));
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(state.read().apps, {});
});

test('a reviewed install refuses native files created by setup after the agent reviewed the stage', async t => {
  const release = releaseFixture('1.0.0', { files: { [nativePath]: native }, overrides: {
    install: { checks: [{ label: 'Prepare fixture', argv: ['{node}', '{app}/index.mjs'] }] },
  } });
  const fixture = reviewedFixture({ releases: [release] });
  fixture.setReviewed({ apps: [{ ...release.entry, nativeFiles }] });
  const { service, calls, state } = await installer(t, fixture, {
    execute: async (_argv, { cwd }) => {
      await writeFile(join(cwd, 'unlisted.so'), native);
      return { code: 0 };
    },
  });
  const plan = await service.plan(versionRef());
  assert.equal(plan.trust, 'reviewed');
  await review(service, plan.stagingId);
  await assert.rejects(service.confirm(plan.stagingId, approved), /Native files differ.*unlisted.so/);
  assert.deepEqual(calls, []);
  assert.deepEqual(state.read().apps, {});
});

test('the native inventory uses extensions and executable magic in non-executable files', async t => {
  const { directory } = await tempHub(t);
  const root = join(directory, 'release');
  await mkdir(join(root, '.git', 'objects'), { recursive: true });
  const pe = Buffer.alloc(80);
  pe.write('MZ');
  pe.writeUInt32LE(64, 60);
  pe.write('PE\0\0', 64);
  const macho = Buffer.from('feedfacf00000000', 'hex');
  const expected = { 'data.elf': native, 'macho': macho, 'program': pe, 'module.node': 'binary extension' };
  for (const [file, contents] of Object.entries({ ...expected, 'java': Buffer.from('cafebabe0000003d', 'hex'), '.git/objects/ignored.so': native })) {
    await writeFile(join(root, file), contents, { mode: 0o600 });
  }
  assert.deepEqual(await collectNativeFiles(root), Object.fromEntries(Object.entries(expected).map(([file, bytes]) => [file, sha256(bytes)])));
});

test('page source routes, add-by-link plans, both icon sources and MCP expose reviewed metadata', async t => {
  const release = releaseFixture('1.0.0', { files: { [nativePath]: native } });
  const urlRelease = releaseFixture('1.0.0', { id: 'sidecar-app', url: archiveUrl });
  const fixture = reviewedFixture({ releases: [release], urlRelease });
  fixture.setReviewed({ apps: [{ ...release.entry, nativeFiles }] });
  const { paths, cleanup } = await temporary(t);
  const daemon = await startDaemon({ paths, keychain: { get: async () => undefined },
    pageOptions: { defaultPort: 0, fetch: fixture.fetch },
    installFactory: options => new InstallService({ ...options, offline: true, sources: new SourceStore({ ...options, ...fixture }) }),
  });
  cleanup.push(() => daemon.close());
  const page = await location(paths);
  const [curated] = await ok(page, '/api/library');
  assert.deepEqual([curated.id, curated.trust, curated.sourceId, curated.link], ['fixture-app', 'reviewed', 'trac-reviewed', versionRef()]);
  const { source: github } = await post(page, '/api/sources', { url: repo });
  const { source: url } = await post(page, '/api/sources', { url: archiveUrl });
  assert.equal(github.repo, repo);
  assert.equal(github.type, 'github');
  assert.equal(url.type, 'url');
  const found = await ok(page, '/api/sources');
  assert.deepEqual(found.map(row => [row.type, row.count, row.lastError]), [['trac', 0, null], ['reviewed', 1, null], ['github', 1, null], ['url', 1, null]]);
  assert.equal((await post(page, '/api/sources/' + github.id + '/refresh', {})).source.count, 1);
  assert.equal((await post(page, '/api/sources/trac-reviewed/refresh', {})).source.trust, 'reviewed');
  assert.equal((await api(page, '/api/sources/trac-reviewed', { method: 'DELETE' })).status, 400);
  const invalid = await post(page, '/api/sources', { url: 'https://broken.fixture.invalid/release.tgz' });
  assert.equal((await api(page, '/api/sources/' + invalid.source.id + '/refresh', { method: 'POST', data: {} })).status, 502);
  const failed = (await ok(page, '/api/sources')).find(row => row.id === invalid.source.id);
  assert.match(failed.lastError, /HTTP 404/);
  assert.equal(failed.count, 0);
  assert.equal((await api(page, '/api/sources/unknown/refresh', { method: 'POST', data: {} })).status, 404);
  const library = await ok(page, '/api/library');
  const [row, sidecar] = library;
  assert.equal(row.id, 'fixture-app');
  assert.equal(row.trustLabel, label);
  assert.deepEqual([row.trust, row.sourceId, row.revoked], ['reviewed', github.id, false]);
  assert.equal(sidecar.trust, 'community');
  const icons = await ok(page, '/api/icons');
  assert.match(icons[row.iconKey], /^data:image\/svg\+xml;base64,/);
  assert.match(icons[sidecar.iconKey], /^data:image\/svg\+xml;base64,/);

  const add = link => post(page, '/api/library/add-app', { link });
  for (const link of [repo, 'https://github.com/' + repo, 'https://github.com/' + repo + '/releases/tag/v1.0.0']) {
    const planned = await add(link);
    assert.equal(planned.install.trustLabel, label);
    assert.equal(planned.install.step, 'scan');
  }
  assert.equal((await add(archiveUrl)).install.trust, 'community');
  assert.equal((await api(page, '/api/library/add-app', { method: 'POST', data: { link: '/a/local/path' } })).status, 400);
  assert.deepEqual(new StateStore(paths).read().apps, {});

  const agent = await connectAgent(paths, 'Reviewed fixture');
  cleanup.push(() => agent.close());
  const search = await call(agent, 'hub_search', { query: 'fixture-app' });
  assert.match(JSON.stringify(search.structuredContent), /Reviewed by Trac/);
  const plan = (await call(agent, 'hub_install_plan', { ref: versionRef() })).structuredContent;
  assert.equal(plan.trustLabel, label);
  const scan = await call(agent, 'hub_security_scan', { stagingId: plan.stagingId });
  assert.equal(scan.structuredContent.trustLabel, label);
  assert.deepEqual(scan.structuredContent.nativeFiles, nativeFiles);
  assert.deepEqual((await ok(page, '/api/installs/' + plan.stagingId)).scan.nativeFiles, nativeFiles);

  const app = join(paths.apps, row.id, row.version);
  await mkdir(app, { recursive: true });
  await writeFile(join(app, 'index.mjs'), 'console.log(JSON.stringify({ running: false }));\n');
  new StateStore(paths).write({ version: 1, apps: { [row.id]: {
    manifest: release.manifest, app, data: join(paths.data, row.id), version: row.version, sourceId: row.sourceId,
    source: release.manifest.source, trust: 'reviewed', settings: { autostart: false, enabled: false },
  } } });
  assert.equal((await ok(page, '/api/state')).apps[0].trustLabel, label);
  fixture.setReviewed({ revoked: [{ id: 'fixture-app', version: '1.0.0', reason: 'Release withdrawn', at: reviewedAt }] });
  await post(page, '/api/sources/trac/refresh', {});
  await post(page, '/api/sources/trac/refresh', {});
  assert.equal((await ok(page, '/api/state')).apps[0].revoked, true);
  const installed = (await call(agent, 'hub_status')).structuredContent.apps[0];
  assert.deepEqual([installed.trustLabel, installed.revoked, installed.revocation.reason], [label, true, 'Release withdrawn']);
  assert.equal((await ok(page, '/api/activity?kind=security')).filter(event => event.appId === row.id).length, 1);
  assert.equal((await ok(page, '/api/library')).find(item => item.id === row.id).revoked, true);
  assert.match((await api(page, '/api/library/add-app', { method: 'POST', data: { link: repo } })).data.message, /Release withdrawn/);
  await ok(page, '/api/sources/' + url.id, { method: 'DELETE' });
  assert.ok(!(await ok(page, '/api/sources')).some(source => source.id === url.id));
});
