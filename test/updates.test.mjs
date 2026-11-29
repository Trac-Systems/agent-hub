import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { scheduleUpdates, selectHubUpdate, selectUpdate, UpdateTracker } from '../src/updates/index.mjs';
import { fixtureManifest } from './helpers/fixtures.mjs';

const repo = { type: 'github', repo: 'trac/fixture', tag: 'v1.0.0', sha256: 'a'.repeat(64) };

function installed(id, options = {}) {
  const manifest = fixtureManifest(repo, { id });
  return { manifest, version: manifest.version, source: repo, sourceId: 'fixture-feed', ...options };
}

const release = (id, version, options = {}) => ({
  manifest: fixtureManifest({ ...repo, tag: 'v' + version }, { id, version, ...options.manifest }),
  sourceId: 'fixture-feed', trust: options.trust ?? 'community', security: options.security,
  releaseNotes: options.releaseNotes,
});

test('update selection honors version ordering, compatibility, holds, skips and trust', () => {
  const active = installed('fixture');
  const releases = [
    release('fixture', '1.2.0', { manifest: { compat: { hub: '>=5.0' } } }),
    release('different', '4.0.0'), release('fixture', '1.0.2'),
    release('fixture', '1.1.0'), release('fixture', '1.1.0', { trust: 'verified' }),
    release('fixture', '1.0.0'),
  ];
  assert.equal(selectUpdate(active, releases, '0.1.0').trust, 'verified');
  assert.equal(selectUpdate({ ...active, skip: ['1.1.0'] }, releases, '0.1.0').manifest.version, '1.0.2');
  assert.equal(selectUpdate({ ...active, hold: true }, releases, '0.1.0'), undefined);
  assert.equal(selectUpdate({ ...active, source: { type: 'local', path: '/tmp/example' } }, releases, '0.1.0'), undefined);
});

test('only the built-in signed list can offer a newer AgentHub release', () => {
  const verified = (version, sourceId = 'trac') => ({
    ...release('agent-hub', version, { manifest: { kind: 'hub' }, trust: 'verified' }), sourceId,
  });
  const offered = selectHubUpdate([
    verified('9.0.0', 'added-registry'), { ...verified('8.0.0'), trust: 'community' },
    verified('0.1.0'), verified('0.1.1'),
  ], '0.1.0');
  assert.equal(offered.manifest.version, '0.1.1');
});

test('one source check covers multiple installs and lists security releases first', async () => {
  const state = { apps: { alpha: installed('alpha'), beta: installed('beta') } };
  const source = { type: 'github', id: 'fixture-feed', repo: repo.repo };
  let checks = 0;
  let reject = false;
  const tracker = new UpdateTracker({ hubVersion: '0.1.0', state: { read: () => state },
    sources: {
      list: () => [source],
      releases: async (feed, options) => {
        checks++;
        assert.equal(feed, source);
        assert.equal(options.all, true);
        if (reject) throw new Error('Fixture rate limit.');
        return [release('alpha', '1.1.0'), release('beta', '1.1.0', { releaseNotes: 'Security update' })];
      },
    },
  });
  const [first, second] = await Promise.all([tracker.check(), tracker.check()]);
  assert.equal(checks, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(first.map(x => [x.id, x.security]), [['beta', true], ['alpha', false]]);
  assert.equal(state.apps.beta.version, '1.0.0');
  state.apps.beta.hold = true;
  assert.equal((await tracker.candidate('beta')), undefined);
  assert.deepEqual((await tracker.pending()).map(x => x.id), ['alpha']);
  reject = true;
  assert.deepEqual((await tracker.check()).map(x => x.id), ['alpha']);
  assert.equal(tracker.errors.length, 1);
});

test('the daemon helper checks at startup and schedules refreshes', async t => {
  let checks = 0;
  let second;
  const checkedAgain = new Promise(resolve => { second = resolve; });
  const scheduled = scheduleUpdates({ checkUpdates() {
    checks++;
    if (checks === 2) second();
    return [];
  } }, { intervalMs: 5 });
  t.after(scheduled.stop);
  assert.deepEqual(await scheduled.ready, []);
  await Promise.race([checkedAgain, delay(1000, null, { signal: AbortSignal.timeout(100) }).catch(() => {
    assert.ok(checks > 1, 'Scheduled refresh did not run.');
  })]);
  scheduled.stop();
  assert.ok(checks >= 2);
});
