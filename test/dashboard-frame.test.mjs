import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDashboard } from '../src/page/dashboard.mjs';

test('a slow dashboard probe keeps the last frame answer instead of falling back', async () => {
  const origin = 'http://127.0.0.1:4317';
  let slow = false;
  const fetch = async () => {
    if (slow) throw new DOMException('The operation timed out.', 'TimeoutError');
    return new Response(null, { headers: { 'content-security-policy': `frame-ancestors 'self' ${origin}` } });
  };
  const supervisor = { dashboard: async () => ({ url: 'http://127.0.0.1:7421/auth?t=x' }) };
  const dashboard = createDashboard({ supervisor, entryFor: () => null, fetch });
  assert.equal((await dashboard.ownerLink('slow-app', origin)).frameable, true);
  slow = true;
  assert.equal((await dashboard.ownerLink('slow-app', origin)).frameable, true);
  assert.equal((await dashboard.ownerLink('slow-app', 'http://127.0.0.1:4999')).frameable, false);
});
