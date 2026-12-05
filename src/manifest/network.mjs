import { BlockList, isIP } from 'node:net';

/**
 * `web` in permissions.network: the app may contact any public web address it is given at run time (for example
 * link previews of URLs in posts). It never covers localhost, private or link-local addresses; name those explicitly.
 * Older hubs read `web` as a plain host name, so declaring it never makes a manifest unreadable.
 */
export const PUBLIC_WEB = 'web';
export const PUBLIC_WEB_NOTE = 'web: the app may contact any public web address it is given at run time (for example link ' +
  'previews of links in posts). It must refuse localhost, private and link-local addresses.';

// Addresses `web` never covers (RFC 1918, loopback, link-local, CGNAT, unique local, unspecified).
const PRIVATE = new BlockList();
for (const [address, prefix, type] of [['0.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'],
  ['::', 128, 'ipv6'], ['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6']]) PRIVATE.addSubnet(address, prefix, type);

/** A host the `web` permission covers: a public name or address, never localhost, .local/.internal or a private IP. */
export function publicWebHost(host) {
  const value = networkHost(host);
  if (!value || value === 'localhost' || value === 'p2p') return false;
  const address = value.replace(/^\[|\]$/g, '');
  const family = isIP(address);
  if (family) return !PRIVATE.check(address, family === 6 ? 'ipv6' : 'ipv4');
  return value.includes('.') && !/\.(?:localhost|local|internal|lan|home\.arpa)$/.test(value);
}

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
