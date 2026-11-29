import { RULES } from './rules.mjs';

const MAX_KNOWN = 200;
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max;

// Known findings come only from the signed app list. Each names a rule, a file and the publisher's reason.
export function readKnownFindings(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_KNOWN) throw new Error('The known findings in the app list have an unsupported format.');
  return value.map(item => {
    if (!item || !Object.hasOwn(RULES, item.rule) || !text(item.file, 4096) || !text(item.reason, 1000) ||
        (item.evidence !== undefined && !text(item.evidence, 300))) {
      throw new Error('Every known finding needs a scan rule, a file and a reason.');
    }
    return { rule: item.rule, file: item.file, reason: item.reason.trim(), ...(item.evidence && { evidence: item.evidence }) };
  });
}

// Failures the publisher may explain: only an advisory for a loaded package, named by its exact advisory ID
// (for example a vulnerable function the app never calls). Malware and code findings always stay failures.
const EXPLAINABLE_FAILURES = new Set(['SEC-OSV-HIGH-RUNTIME']);

// A known warning becomes a note with the publisher's reason. Other failures always stay failures.
export function applyKnownFindings(result, known = []) {
  if (!known.length) return result;
  const findings = result.findings.map(item => {
    if (item.severity !== 'warn' && !(item.severity === 'fail' && EXPLAINABLE_FAILURES.has(item.rule))) return item;
    const match = known.find(entry => entry.rule === item.rule && entry.file === item.file &&
      (item.severity === 'fail' ? !!entry.evidence && String(item.evidence).split(' ').includes(entry.evidence)
        : !entry.evidence || String(item.evidence).includes(entry.evidence)));
    return match ? { ...item, severity: 'info', known: true, note: item.note + ' Known to the publisher: ' + match.reason } : item;
  });
  const status = findings.some(item => item.severity === 'fail') ? 'fail' : findings.some(item => item.severity === 'warn') ? 'warn' : 'pass';
  return { ...result, status, findings };
}
