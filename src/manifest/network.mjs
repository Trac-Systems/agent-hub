import { isIP } from 'node:net';

const HOST = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*$/i;
const PATH_PART = /\.([A-Za-z_][\w-]*|\*)|\[(\d{1,9}|\*)\]/gy;

export function networkHost(value, { glob = false } = {}) {
  if (typeof value !== 'string' || value.length > 254) return null;
  const lower = value.toLowerCase().replace(/\.$/, '');
  const ip = lower.replace(/^\[([^\]]+)\]$/, '$1');
  if (isIP(ip) === 6) return new URL('http://[' + ip + ']').hostname;
  if (HOST.test(lower)) return lower;
  if (glob && lower.startsWith('*.') && HOST.test(lower.slice(2)) && !isIP(lower.slice(2))) return lower;
  return null;
}

export function networkJsonPath(path) {
  if (typeof path !== 'string' || !path.startsWith('$') || path.length > 256) return null;
  const parts = [];
  let end = 1;
  while (end < path.length) {
    PATH_PART.lastIndex = end;
    const match = PATH_PART.exec(path);
    if (!match) return null;
    const [, property, index] = match;
    parts.push(property ? { property } : { index });
    end = PATH_PART.lastIndex;
  }
  return parts;
}

export function releaseNetworkPath(file) {
  return typeof file === 'string' && file.length <= 512 && !/[\\:\x00-\x1f\x7f]/.test(file) &&
    file.split('/').every(part => part && part !== '.' && part !== '..');
}
