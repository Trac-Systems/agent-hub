import { readFile } from 'node:fs/promises';
import { requireManifest } from '../manifest/validate.mjs';
import { bundledRegistry, BUNDLED_REGISTRY } from '../sources/registry.mjs';
import { readState } from '../state.mjs';
import { version } from '../version.mjs';

export async function selfTest(paths, expected = version) {
  if (version !== expected) throw new Error('The installed AgentHub version differs from the signed release.');
  for (const [id, entry] of Object.entries(readState(paths).apps)) {
    if (requireManifest(entry.manifest).id !== id) throw new Error('An installed manifest has the wrong app ID.');
  }
  await Promise.all([bundledRegistry(BUNDLED_REGISTRY), readFile(new URL('../../page/index.html', import.meta.url))]);
  return { ok: true, version };
}
