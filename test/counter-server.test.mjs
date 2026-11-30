import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCounter, createCounterServer } from '../counter/server.mjs';

const id = n => n.toString(16).padStart(32, '0');

test('the counter service counts installs, limits new IDs per source and keeps no addresses', async t => {
  let clock = 1_800_000_000_000;
  const file = join(mkdtempSync(join(tmpdir(), 'counter-')), 'c.db');
  const counter = createCounter({ file, now: () => clock, newPerSourcePerDay: 2 });
  const server = createCounterServer(counter);
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.close(); counter.close(); });
  const url = `http://127.0.0.1:${server.address().port}/agenthub/v1`;
  const ping = (body, from = '1.2.3.4') => fetch(url + '/ping', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify(body) }).then(r => r.status);
  assert.equal(await ping({ id: id(1), version: '0.2.7' }), 204);
  assert.equal(await ping({ id: id(1), version: '0.2.8' }), 204, 'a known ID is updated');
  assert.equal(await ping({ id: id(2) }), 204);
  assert.equal(await ping({ id: id(3) }), 429, 'a third new ID from one source in a day is refused');
  assert.equal(await ping({ id: id(3) }, '5.6.7.8'), 204);
  assert.equal(await ping({ id: 'nope' }), 400);
  assert.equal(await ping({ id: id(4), version: '1; drop' }, '9.9.9.9'), 400);
  assert.deepEqual(await fetch(url + '/count').then(r => r.json()), { installs: 3, active7d: 3, active1d: 3 });
  clock += 8 * 86_400_000;
  const later = createCounter({ file, now: () => clock });
  assert.deepEqual(later.count(), { installs: 3, active7d: 0, active1d: 0 });
  later.close();
  const { DatabaseSync } = await import('node:sqlite');
  const columns = new DatabaseSync(file).prepare('PRAGMA table_info(installs)').all().map(c => c.name);
  assert.deepEqual(columns, ['id', 'first_day', 'last_day', 'version']);
});
