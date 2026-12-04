import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { InstallService } from '../../src/install/service.mjs';
import { SourceStore } from '../../src/sources/index.mjs';

const [registry, distribution] = process.argv.slice(2);
const { startDaemon } = distribution
  ? await import(pathToFileURL(join(distribution, 'src/daemon/index.mjs')).href)
  : await import('../../src/daemon/index.mjs');
const fetch = async url => {
  const match = /^https:\/\/fixture\.example\/([a-z0-9.-]+)$/.exec(String(url));
  if (!match) throw new Error('Unexpected test registry request.');
  if (match[1] === 'reviewed.json') return new Response(null, { status: 404 });
  return new Response(await readFile(join(registry, match[1])));
};
await startDaemon({
  keychain: { get: async () => undefined },
  pageOptions: { defaultPort: 0 },
  installFactory(options) {
    const sources = new SourceStore({ ...options, fetch,
      registry: 'https://fixture.example/index.json',
      registryKey: process.env.A4_FIXTURE_REGISTRY_KEY,
    });
    return new InstallService({ ...options, sources, offline: true });
  },
});
