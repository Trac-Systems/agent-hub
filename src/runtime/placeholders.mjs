import { binaryAsset, binaryExecutable } from './binary.mjs';
import { selectNode } from './node.mjs';
import { venvPython } from './python.mjs';

export function runtimePlaceholders(manifest, app, node = selectNode(manifest)) {
  const type = manifest.runtime?.type;
  return { node, ...(type === 'python' && { python: venvPython(app) }),
    ...(type === 'binary' && { binary: binaryExecutable(app, binaryAsset(manifest)) }) };
}
