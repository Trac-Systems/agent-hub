const VERSION = /^(0|[1-9]\d*|x|\*)(?:\.(0|[1-9]\d*|x|\*))?(?:\.(0|[1-9]\d*|x|\*))?(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;

function parse(value) {
  const match = value.replace(/^[v=]/i, '').match(VERSION);
  if (!match) throw new Error('Invalid Node version range');
  const parts = match.slice(1, 4);
  const wildcard = parts.findIndex(part => !part || /^(x|\*)$/i.test(part));
  const precision = wildcard === -1 ? 3 : wildcard;
  const pre = match[4]?.split('.') ?? [];
  if (pre.length && (precision !== 3 || pre.some(part => /^0\d+$/.test(part)))) {
    throw new Error('Invalid Node version range');
  }
  return { core: parts.map((part, index) => index < precision ? BigInt(part) : 0n), precision, pre };
}

function compare(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (!a.pre.length || !b.pre.length) return Math.sign(b.pre.length - a.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const left = a.pre[i];
    const right = b.pre[i];
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return BigInt(left) < BigInt(right) ? -1 : 1;
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return Math.sign(a.pre.length - b.pre.length);
}

function next(version, index) {
  const core = version.core.map((part, i) => i < index ? part : i === index ? part + 1n : 0n);
  return { core, pre: ['0'] };
}

function comparator(token) {
  const [, op, value] = token.match(/^(>=|<=|>|<|=|\^|~>?|)(.+)$/) ?? [];
  if (!value) throw new Error('Invalid Node version range');
  const version = parse(value);
  const { core, precision } = version;
  if (precision === 0) return ['<', '>'].includes(op) ? [['<', { core, pre: ['0'] }]] : [];
  if (op === '^' || op.startsWith('~')) {
    const nonzero = core.findIndex(part => part !== 0n);
    const limit = op === '^'
      ? (nonzero === -1 ? precision - 1 : Math.min(nonzero, precision - 1))
      : Math.min(1, precision - 1);
    return [['>=', version], ['<', next(version, limit)]];
  }
  if (precision === 3) return [[op || '=', version]];
  const ceiling = next(version, precision - 1);
  if (op === '>') return [['>=', { ...ceiling, pre: [] }]];
  if (op === '>=') return [['>=', version]];
  if (op === '<') return [['<', { ...version, pre: ['0'] }]];
  if (op === '<=') return [['<', ceiling]];
  return [['>=', version], ['<', ceiling]];
}

const compareOperator = {
  '=': result => result === 0,
  '<': result => result < 0,
  '<=': result => result <= 0,
  '>': result => result > 0,
  '>=': result => result >= 0,
};

export function satisfiesNodeRange(value, range) {
  const version = parse(value);
  return range.split('||').some(alternative => {
    const expression = alternative.trim().replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2')
      .replace(/([<>=~^]+)\s+/g, '$1');
    const rules = expression ? expression.split(/\s+/).flatMap(comparator) : [];
    if (!rules.every(([op, bound]) => compareOperator[op](compare(version, bound)))) return false;
    return version.pre.length === 0 || rules.some(([, bound]) =>
      bound.pre.length && bound.core.every((part, index) => part === version.core[index]));
  });
}
