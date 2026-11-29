const NUMBER = '(?:0|[1-9]\\d*)';
const PRERELEASE_ID = '(?:' + NUMBER + '|\\d*[a-zA-Z-][0-9a-zA-Z-]*)';
export const SEMVER_PATTERN = '^' + [NUMBER, NUMBER, NUMBER].join('\\.') +
  '(?:-' + PRERELEASE_ID + '(?:\\.' + PRERELEASE_ID + ')*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?$';
const SEMVER = new RegExp(SEMVER_PATTERN);

function parse(version) {
  if (typeof version !== 'string' || !SEMVER.test(version)) throw new Error('Invalid version: ' + version);
  const coreAndPre = version.split('+')[0];
  const dash = coreAndPre.indexOf('-');
  const core = (dash < 0 ? coreAndPre : coreAndPre.slice(0, dash)).split('.').map(BigInt);
  const pre = dash < 0 ? [] : coreAndPre.slice(dash + 1).split('.');
  return { core, pre };
}

function compare(a, b) {
  for (const i of [0, 1, 2]) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (!a.pre.length || !b.pre.length) return Number(!a.pre.length) - Number(!b.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const left = a.pre[i], right = b.pre[i];
    if (left === right) continue;
    const leftNumber = /^\d+$/.test(left), rightNumber = /^\d+$/.test(right);
    if (leftNumber && rightNumber) return BigInt(left) > BigInt(right) ? 1 : -1;
    if (leftNumber !== rightNumber) return leftNumber ? -1 : 1;
    return left > right ? 1 : -1;
  }
  return Math.sign(a.pre.length - b.pre.length);
}

export const compareVersions = (a, b) => compare(parse(a), parse(b));

function partial(value) {
  const text = value.replace(/^v/, '');
  if (SEMVER.test(text)) return { low: parse(text), count: 3 };
  const parts = text.split('.');
  const count = parts.findIndex(part => /^(?:x|\*)$/i.test(part));
  const digits = count < 0 ? parts : parts.slice(0, count);
  if (parts.length > 3 || !digits.every(part => /^(0|[1-9]\d*)$/.test(part)) ||
      (count >= 0 && !parts.slice(count).every(part => /^(?:x|\*)$/i.test(part)))) {
    throw new Error('Invalid version range: ' + value);
  }
  return { low: { core: [...digits.map(BigInt), 0n, 0n, 0n].slice(0, 3), pre: [] }, count: digits.length };
}

function upper(low, index) {
  return { core: low.core.map((value, i) => i < index ? value : i === index ? value + 1n : 0n), pre: ['0'] };
}

function comparators(token) {
  const [, op = '', value] = token.match(/^(<=|>=|[<>=~^])?(.*)$/);
  const { low, count } = partial(value || '*');
  if (count === 0) return ['<', '>'].includes(op) ? [['<', parse('0.0.0-0')]] : [];
  if (op === '^') {
    const firstNonzero = low.core.findIndex(n => n !== 0n);
    return [['>=', low], ['<', upper(low, firstNonzero < 0 ? count - 1 : Math.min(firstNonzero, count - 1))]];
  }
  if (op === '~') return [['>=', low], ['<', upper(low, Math.min(1, count - 1))]];
  if (count === 3) return [[op || '=', low]];
  if (op === '>') return [['>=', { ...upper(low, count - 1), pre: [] }]];
  if (op === '<=') return [['<', upper(low, count - 1)]];
  if (op === '<') return [['<', { ...low, pre: ['0'] }]];
  if (op === '>=') return [[op, low]];
  return [['>=', low], ['<', upper(low, count - 1)]];
}

const RELATION = {
  '=': value => value === 0,
  '<': value => value < 0,
  '>': value => value > 0,
  '<=': value => value <= 0,
  '>=': value => value >= 0,
};

function parseRange(range) {
  if (typeof range !== 'string' || !range.trim()) throw new Error('A version range is required.');
  return range.split('||').map(alternative => {
    const text = alternative.trim().replace(/([^\s]+)\s+-\s+([^\s]+)/g, '>=$1 <=$2')
      .replace(/([<>=~^]+)\s+/g, '$1');
    if (!text) throw new Error('Empty version range alternative.');
    return text.split(/\s+/).flatMap(comparators);
  });
}

export function validRange(range) {
  try { parseRange(range); return true; } catch { return false; }
}

export function satisfiesVersion(version, range) {
  const parsed = parse(version);
  return parseRange(range).some(set => {
    if (parsed.pre.length && !set.some(([, bound]) => bound.pre.length && bound.core.every((n, i) => n === parsed.core[i]))) {
      return false;
    }
    return set.every(([op, bound]) => RELATION[op](compare(parsed, bound)));
  });
}
