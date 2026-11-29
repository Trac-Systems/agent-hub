import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { hubPaths, ensureHome } from '../../src/paths.mjs';

export async function tempHub(t) {
  const scratch = resolve('.tmp');
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, 'hub-test-'));
  const paths = ensureHome(hubPaths(join(directory, 'hub')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, paths };
}

export function fixtureManifest(source, overrides = {}) {
  return {
    spec: 1, id: 'fixture-app', name: 'Fixture', version: '1.0.0', toolPrefix: 'fixture', source,
    runtime: { install: 'none' },
    run: {
      start: { argv: ['{node}', '{app}/index.mjs'], mode: 'foreground' },
      stop: { argv: ['{node}', '{app}/index.mjs'] },
      status: { argv: ['{node}', '{app}/index.mjs'], json: true, running: 'running' },
    },
    mcp: { transport: 'stdio', argv: ['{node}', '{app}/index.mjs'] },
    ...overrides,
  };
}

export const json = (path, value) => writeFile(path, JSON.stringify(value, null, 2));
export const response = (data, opts) => Response.json(data, opts);
export const emptyLock = { lockfileVersion: 3, packages: { '': { name: 'fixture-app', version: '1.0.0' } } };

export function tarFixture(entries) {
  const blocks = [];
  for (const { path, contents = '', type = '0', target = '', mode = 0o600, size } of entries) {
    const block = Buffer.alloc(512);
    const bytes = Buffer.from(contents);
    const actualSize = size ?? bytes.length;
    block.write(path, 0, 100);
    block.write(mode.toString(8).padStart(7, '0'), 100);
    block.write(actualSize.toString(8).padStart(11, '0'), 124);
    block.fill(32, 148, 156);
    block.write(type, 156);
    block.write(target, 157, 100);
    block.write('ustar\0', 257);
    const checksum = block.reduce((a, b) => a + b, 0);
    block.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(block, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
