import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { iconDataUrl, iconUrl, createIcons } from '../src/page/icons.mjs';
import { validateManifest } from '../src/manifest/validate.mjs';

const svg = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64"/></svg>');
function png(width, height) {
  const bytes = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}
const manifest = (extra = {}) => ({
  id: 'demo-app', source: { type: 'github', repo: 'Example/demo-app', tag: 'v1.2.0' }, icon: 'assets/icon.svg', ...extra,
});

test('an icon is an SVG or a square PNG within the size limits', () => {
  assert.match(iconDataUrl(svg, 'icon.svg'), /^data:image\/svg\+xml;base64,/);
  assert.match(iconDataUrl(png(256, 256), 'icon.png'), /^data:image\/png;base64,/);
  assert.equal(iconDataUrl(png(256, 128), 'icon.png'), undefined, 'not square');
  assert.equal(iconDataUrl(png(64, 64), 'icon.png'), undefined, 'too small');
  assert.equal(iconDataUrl(Buffer.from('<html><svg></svg></html>'), 'icon.svg'), undefined, 'not an SVG document');
  assert.equal(iconDataUrl(Buffer.alloc(70 * 1024, 32), 'icon.svg'), undefined, 'too large');
  assert.equal(iconDataUrl(svg, 'icon.gif'), undefined, 'other formats');
});

test('a listed app icon is read from GitHub at the release tag', () => {
  assert.equal(iconUrl(manifest()), 'https://raw.githubusercontent.com/Example/demo-app/refs/tags/v1.2.0/assets/icon.svg');
  assert.equal(iconUrl(manifest({ icon: '../x.svg' })), undefined);
  assert.equal(iconUrl(manifest({ source: { type: 'url', url: 'https://example.com/release/a.tgz?public=1' } })),
    'https://example.com/release/assets/icon.svg');
  assert.equal(iconUrl({ id: 'x' }), undefined);
});

test('the manifest icon field takes a relative SVG or PNG path', () => {
  const base = JSON.parse(JSON.stringify({ spec: 1, id: 'demo-app', name: 'Demo', version: '1.2.0', toolPrefix: 'demo',
    source: { type: 'github', repo: 'Example/demo-app', tag: 'v1.2.0', sha256: 'a'.repeat(64) },
    runtime: { node: '>=22' }, run: { start: { argv: ['{node}', '{app}/x.js'] } } }));
  const errors = icon => validateManifest({ ...base, icon }).errors.filter(error => error.includes('icon'));
  assert.deepEqual(errors('assets/icon.svg'), []);
  assert.deepEqual(errors('icon.png'), []);
  for (const bad of ['../icon.svg', '/icon.svg', 'a/./icon.svg', 'icon.jpg', 'C:/icon.svg']) assert.ok(errors(bad).length, bad);
});

test('an installed app icon comes from its installed folder and never from outside it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-icons-'));
  const app = join(root, 'app');
  mkdirSync(join(app, 'assets'), { recursive: true });
  writeFileSync(join(app, 'assets', 'icon.svg'), svg);
  writeFileSync(join(root, 'outside.svg'), svg);
  symlinkSync(join(root, 'outside.svg'), join(app, 'assets', 'link.svg'));
  const fetched = [];
  const fetch = async url => { fetched.push(url); return new Response(svg, { status: 200 }); };
  const icons = createIcons({ fetch });
  const local = await icons([{ app, manifest: { ...manifest(), source: undefined } }]);
  assert.match(local['demo-app'], /^data:image\/svg\+xml/);
  assert.deepEqual(fetched, []);
  const escaped = await icons([{ app, manifest: { ...manifest({ icon: 'assets/link.svg' }), source: undefined } }]);
  assert.equal(escaped['demo-app'], undefined);
});

test('library icons are fetched once and failures are retried later, not on every page load', async () => {
  let calls = 0;
  let clock = 0;
  const fetch = async () => { calls++; return new Response('nope', { status: 404 }); };
  const icons = createIcons({ fetch, now: () => clock });
  assert.equal((await icons([], [manifest()]))['demo-app'], undefined);
  assert.equal((await icons([], [manifest()]))['demo-app'], undefined);
  assert.equal(calls, 1);
  clock += 11 * 60_000;
  await icons([], [manifest()]);
  assert.equal(calls, 2);
  let good = 0;
  const ok = createIcons({ fetch: async () => { good++; return new Response(svg, { status: 200 }); } });
  const [a, b] = await Promise.all([ok([], [manifest()]), ok([], [manifest()])]);
  assert.match(a['demo-app'], /^data:image\/svg/);
  assert.deepEqual(a, b);
  assert.equal(good, 1);
});

test('an app installed before its list entry named an icon uses the file from its installed folder', async () => {
  const app = mkdtempSync(join(tmpdir(), 'hub-icons-old-'));
  mkdirSync(join(app, 'ui'));
  writeFileSync(join(app, 'ui', 'mark.svg'), svg);
  const icons = createIcons({ fetch: async () => { throw new Error('no network'); } });
  const installed = { app, manifest: { id: 'demo-app', version: '1.2.0', source: { type: 'github', repo: 'Example/demo-app', tag: 'v1.2.0' } } };
  const out = await icons([installed], [{ ...manifest({ icon: 'ui/mark.svg' }), version: '1.2.0' }]);
  assert.match(out['demo-app'], /^data:image\/svg\+xml/);
});

test('the AgentHub library entry uses the mark the hub ships with, without a download', async () => {
  const icons = createIcons({ fetch: async () => { throw new Error('no network'); } });
  const out = await icons([], [{ id: 'agent-hub', kind: 'hub', name: 'AgentHub', version: '9.9.9' }]);
  assert.match(out['agent-hub'], /^data:image\/svg\+xml;base64,/);
  assert.match(Buffer.from(out['agent-hub'].split(',')[1], 'base64').toString(), /aria-label="AgentHub"/);
});
