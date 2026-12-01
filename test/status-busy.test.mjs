import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Supervisor } from '../src/supervisor/index.mjs';
import { createRedactor } from '../src/secrets/redact.mjs';
import { appSummary } from '../src/page/views.mjs';
import { entry, temporary } from './support.mjs';

test('a busy app whose status check times out shows as running and not answering, not as stopped', async t => {
  const { home, paths } = await temporary(t);
  const installed = entry(home);
  const supervisor = new Supervisor({ paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor: createRedactor() });
  assert.equal(supervisor.alive(installed), false);
  const app = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
  t.after(() => app.kill());
  mkdirSync(paths.keepers, { recursive: true });
  writeFileSync(join(paths.keepers, installed.manifest.id + '.pid'), String(app.pid));
  writeFileSync(join(paths.keepers, installed.manifest.id + '.json'), JSON.stringify({ keeperPid: app.pid, pid: app.pid, identity: 'x', token: 't' }));
  assert.equal(supervisor.alive(installed), true);
  const summary = appSummary(installed, { running: true, unresponsive: true }, 'ok', undefined, [], false);
  assert.equal(summary.running, true);
  assert.equal(summary.phase, 'Not answering');
});

test('cards without an app trend get a hub-recorded sparkline', async () => {
  const { recordTrend, TREND_STEP_MS } = await import('../src/page/views.mjs');
  const id = 'trend-fixture-' + Math.random();
  assert.deepEqual(recordTrend(id, 5, 0), [5]);
  assert.deepEqual(recordTrend(id, 6, 1000), [6]);
  assert.deepEqual(recordTrend(id, 7, TREND_STEP_MS), [6, 7]);
  let values;
  for (let i = 2; i < 40; i++) values = recordTrend(id, i, i * TREND_STEP_MS);
  assert.equal(values.length, 24);
  assert.equal(values.at(-1), 39);
});

test('a status command that fails without JSON while the app process lives shows as not answering, not stopped', async t => {
  const { home, paths } = await temporary(t);
  const installed = entry(home);
  // The CLI could not reach its own busy daemon: exit 1, a message on stderr, no JSON.
  installed.manifest.run.status.argv = ['{node}', '-e', "console.error('Daemon unavailable.'); process.exit(1)"];
  const supervisor = new Supervisor({ paths, getEntry: () => installed, keychain: { get: async () => undefined }, redactor: createRedactor() });
  assert.equal((await supervisor.observedStatus(installed)).running, false, 'no live process: stopped');
  const app = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
  t.after(() => app.kill());
  mkdirSync(paths.keepers, { recursive: true });
  writeFileSync(join(paths.keepers, installed.manifest.id + '.pid'), String(app.pid));
  writeFileSync(join(paths.keepers, installed.manifest.id + '.json'), JSON.stringify({ keeperPid: app.pid, pid: app.pid, identity: 'x', token: 't' }));
  assert.equal((await supervisor.status(installed)).running, false, 'start/stop logic still sees the raw answer');
  const shown = await supervisor.observedStatus(installed);
  assert.equal(shown.running, true);
  assert.equal(shown.unresponsive, true);
  assert.equal(appSummary(installed, shown, 'ok', undefined, [], false).phase, 'Not answering');
});
