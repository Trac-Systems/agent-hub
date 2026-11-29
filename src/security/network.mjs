import { join } from 'node:path';
import { readReleaseJson } from '../install/tree.mjs';
import { networkHost, networkJsonPath, releaseNetworkPath } from '../manifest/network.mjs';

function* select(value, parts, depth = 0) {
  if (depth === parts.length) {
    if (Array.isArray(value)) yield* value;
    else if (value != null) yield value;
    return;
  }
  if (!value || typeof value !== 'object') return;
  const { property, index } = parts[depth];
  if (index !== undefined && !Array.isArray(value)) return;
  const key = property ?? index;
  if (key === '*') {
    for (const item of Object.values(value)) yield* select(item, parts, depth + 1);
  } else if (Object.hasOwn(value, key)) {
    yield* select(value[key], parts, depth + 1);
  }
}

function selectedHost(value) {
  if (typeof value !== 'string') return null;
  if (!/^(?:https?|wss?):\/\//i.test(value)) return networkHost(value);
  // Absolute endpoints may have placeholders in their path, but never in the host.
  try {
    const authority = value.match(/^[^/]+\/\/([^/?#]+)/)?.[1];
    if (!authority || /[{}$\\]/.test(authority)) return null;
    return networkHost(new URL(value).hostname);
  } catch { return null; }
}

export function releaseNetworkHosts(directory, declarations = [], add) {
  const hosts = new Set();
  const sources = new Map();
  for (const item of declarations) {
    if (typeof item === 'string') {
      const host = networkHost(item, { glob: true });
      if (host) hosts.add(host);
      continue;
    }
    const file = item?.fromFile;
    const parts = networkJsonPath(item?.jsonPath);
    if (!releaseNetworkPath(file) || !parts) {
      add('SEC-NETWORK-DATA', 'agenthub.json', 1, 'The network file or JSON path is invalid.');
      continue;
    }
    if (!sources.has(file)) {
      try { sources.set(file, readReleaseJson(directory, join(directory, file))); }
      catch { sources.set(file, undefined); }
    }
    const data = sources.get(file);
    if (data === undefined) {
      add('SEC-NETWORK-DATA', file, 1, 'Could not read this network data file inside the release.');
      continue;
    }
    let found = false;
    for (const value of select(data, parts)) {
      const host = selectedHost(value);
      if (host) {
        hosts.add(host);
        found = true;
      }
    }
    if (!found) add('SEC-NETWORK-DATA', file, 1, 'No hosts found at ' + item.jsonPath);
  }
  return [...hosts];
}
