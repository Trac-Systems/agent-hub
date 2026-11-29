import { satisfiesVersion } from './semver.mjs';

const CLAUSE = /^(~=|==|!=|>=|<=|[<>=])?\s*(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(\.\*)?$/;

export function pythonRange(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  // Accept comma-separated Python specifiers and space-separated comparisons.
  const clauses = value.trim().replace(/([<>=!~]+)\s+/g, '$1').split(/\s*,\s*|\s+/);
  const include = [], exclude = [];
  for (const clause of clauses) {
    const match = CLAUSE.exec(clause);
    if (!match) return null;
    const [, operator = '', major, minor, patch, wildcard] = match;
    const parts = [major, minor, patch].filter(part => part !== undefined);
    const exact = [...parts, '0', '0'].slice(0, 3).join('.');
    const prefix = parts.join('.');
    if (wildcard && (parts.length === 3 || !['', '=', '==', '!='].includes(operator))) return null;
    if (operator === '~=') {
      if (parts.length < 2) return null;
      const limit = parts.length === 2 ? (BigInt(major) + 1n) + '.0.0' : major + '.' + (BigInt(minor) + 1n) + '.0';
      include.push('>=' + exact, '<' + limit);
    } else if (operator === '!=') {
      exclude.push('=' + (wildcard ? prefix : exact));
    } else if (['', '=', '=='].includes(operator)) {
      include.push('=' + (wildcard || !operator ? prefix : exact));
    } else {
      include.push(operator + exact);
    }
  }
  return { include: include.join(' ') || '*', exclude };
}

export function matchesPython(version, range) {
  const rules = pythonRange(range);
  return Boolean(rules && satisfiesVersion(version, rules.include) &&
    !rules.exclude.some(clause => satisfiesVersion(version, clause)));
}
