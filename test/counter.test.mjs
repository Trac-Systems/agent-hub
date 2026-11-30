import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInstallCounter, counterDisabledByEnv } from '../src/counter.mjs';

test('the install counter sends only a random ID and the version, once a day, and stops when turned off', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hub-counter-'));
  const calls = [];
  let clock = 1_000_000_000_000;
  const fetch = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body && JSON.parse(options.body) });
    return url.endsWith('/count') ? new Response(JSON.stringify({ installs: 42, active7d: 30 })) : new Response(null, { status: 204 });
  };
  const counter = createInstallCounter({ paths: { home }, version: '9.9.9', fetch, now: () => clock, url: 'https://counter.example/v1', disabled: false });
  assert.equal(await counter.ping(), true);
  assert.equal(await counter.ping(), false, 'not twice a day');
  const sent = calls.find(call => call.method === 'POST');
  assert.deepEqual(Object.keys(sent.body).sort(), ['id', 'version']);
  assert.match(sent.body.id, /^[0-9a-f]{32}$/);
  assert.equal(sent.body.version, '9.9.9');
  assert.equal(JSON.parse(readFileSync(join(home, 'counter.json'), 'utf8')).id, sent.body.id);
  await counter.refresh();
  assert.deepEqual(counter.count(), { installs: 42, active7d: 30 });
  assert.equal(calls.at(-1).body, undefined, 'reading the total sends no ID');
  counter.setEnabled(false);
  clock += 2 * 86_400_000;
  assert.equal(await counter.ping(), false);
  assert.equal(counter.enabled(), false);
  counter.setEnabled(true);
  assert.equal(await counter.ping(), true);
  assert.equal(calls.filter(call => call.method === 'POST').at(-1).body.id, sent.body.id, 'same ID after turning it on again');
});

test('tests and AGENT_HUB_COUNTER=off never count', () => {
  assert.equal(counterDisabledByEnv({ AGENT_HUB_COUNTER: 'off' }), true);
  assert.equal(counterDisabledByEnv({ NODE_TEST_CONTEXT: 'child-v8' }), true);
  assert.equal(counterDisabledByEnv({}), false);
});
