import assert from 'node:assert/strict';
import test from 'node:test';
import { AppConnection } from '../src/gateway/index.mjs';

function connection(request) {
  const gateway = { log() {}, redactor: { text: message => message } };
  const app = new AppConnection(gateway, { manifest: { id: 'demo' } });
  app.client = { getServerCapabilities: () => ({ tools: {} }), request };
  return app;
}

test('a partial list is available for this call but the next lookup retries from page one', async () => {
  const cursors = [];
  const app = connection(async ({ params }) => {
    cursors.push(params?.cursor);
    if (!params) return { tools: [{ name: 'first' }], nextCursor: 'next' };
    if (cursors.length === 2) throw new Error('temporary failure');
    return { tools: [{ name: 'second' }] };
  });
  const complete = [{ name: 'first' }, { name: 'second' }];
  assert.deepEqual(await app.list('tools', true), [{ name: 'first' }]);
  assert.deepEqual(await app.list('tools'), complete);
  assert.deepEqual(await app.list('tools'), complete);
  assert.deepEqual(cursors, [undefined, 'next', undefined, 'next']);
});

test('a failed first page is shared by concurrent callers but not cached', async () => {
  let calls = 0;
  const app = connection(async () => {
    if (++calls === 1) throw new Error('temporary failure');
    return { tools: [{ name: 'recovered' }] };
  });
  assert.deepEqual(await Promise.all([app.list('tools'), app.list('tools')]), [[], []]);
  assert.deepEqual(await app.list('tools'), [{ name: 'recovered' }]);
  assert.equal(calls, 2);
});

test('a late failure cannot evict a newer refresh', async () => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const app = connection(async () => ++calls === 1 ? pending.promise : { tools: [{ name: 'fresh' }] });
  const first = app.list('tools');
  const fresh = await app.list('tools', true);
  pending.reject(new Error('late response'));
  assert.deepEqual(await first, []);
  assert.deepEqual(await app.list('tools'), fresh);
  assert.equal(calls, 2);
});
