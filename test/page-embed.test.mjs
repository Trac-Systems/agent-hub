import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptHeight, dashboardOrigin, MAX_HEIGHT, MIN_HEIGHT } from '../page/lib/embed.js';

const hub = 'http://127.0.0.1:4317';
const frame = { name: 'dashboard frame' };
const msg = (height, origin = 'http://127.0.0.1:7420', source = frame, type = 'agenthub:height') =>
  ({ source, origin, data: { type, height } });

test('dashboard origins are loopback http origins other than the hub page', () => {
  assert.equal(dashboardOrigin('http://127.0.0.1:7420', hub), true);
  assert.equal(dashboardOrigin('http://localhost:7420', hub), true);
  assert.equal(dashboardOrigin(hub, hub), false);
  for (const bad of ['https://127.0.0.1:7420', 'http://evil.example', 'http://127.0.0.2:7420', 'http://[::1]:7420',
    'null', '', undefined, 'http://127.0.0.1:7420/path', 'http://user@127.0.0.1:7420']) {
    assert.equal(dashboardOrigin(bad, hub), false, String(bad));
  }
});

test('heights are taken only from the frame window and a dashboard origin, then clamped', () => {
  assert.equal(acceptHeight(msg(1234.4), frame, hub), 1234);
  assert.equal(acceptHeight(msg(10), frame, hub), MIN_HEIGHT);
  assert.equal(acceptHeight(msg(1e9), frame, hub), MAX_HEIGHT);
  assert.equal(acceptHeight(msg(800, 'http://127.0.0.1:7420', { other: true }), frame, hub), null);
  assert.equal(acceptHeight(msg(800, 'http://evil.example'), frame, hub), null);
  assert.equal(acceptHeight(msg(800, hub), frame, hub), null);
  assert.equal(acceptHeight(msg(800, undefined, frame, 'other'), frame, hub), null);
  for (const height of ['800', NaN, Infinity, null, undefined]) assert.equal(acceptHeight(msg(height), frame, hub), null);
  assert.equal(acceptHeight({ source: frame, origin: 'http://127.0.0.1:7420', data: 'agenthub:height' }, frame, hub), null);
  assert.equal(acceptHeight(msg(800), undefined, hub), null);
});

test('the first accepted origin is pinned for the frame', () => {
  const pin = {};
  assert.equal(acceptHeight(msg(900, 'http://127.0.0.1:7420'), frame, hub, pin), 900);
  assert.equal(pin.origin, 'http://127.0.0.1:7420');
  assert.equal(acceptHeight(msg(950, 'http://localhost:7421'), frame, hub, pin), null);
  assert.equal(acceptHeight(msg(1000, 'http://127.0.0.1:7420'), frame, hub, pin), 1000);
});
