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
