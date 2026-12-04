import { join, isAbsolute } from 'node:path';
import { readJson, writeJsonAtomic } from '../state.mjs';
import { maskEvidence } from './rules.mjs';

const VERDICTS = ['pass', 'warn', 'fail'];
const HASH = /^[a-f0-9]{64}$/;
const required = value => typeof value === 'string' && !!value.trim();
const safeFile = file => required(file) && !isAbsolute(file) && !/[\\:\x00-\x1f]/.test(file) && !file.split('/').includes('..');

function normalizeFinding(value) {
  const location = typeof value?.file === 'string' && value.file.match(/^(.*):(\d+)$/);
  const file = location ? location[1] : value?.file;
  const line = location ? Number(location[2]) : value?.line;
  if (!safeFile(file) || !Number.isSafeInteger(line) || line < 1 || file.length > 4096 ||
      (value.severity !== undefined && !['info', ...VERDICTS].includes(value.severity))) {
    throw new Error('Every review finding needs a relative file and a positive line number.');
  }
  const result = { file, line };
  for (const key of ['severity', 'rule', 'note', 'evidence', 'finding', 'description']) {
    if (value[key] !== undefined && typeof value[key] !== 'string') throw new Error('Review finding fields must be text.');
    if (value[key] !== undefined) result[key] = maskEvidence(value[key]);
  }
  return result;
}

export function validateReview(review) {
  if (!review || !VERDICTS.includes(review.verdict) || !required(review.summary) || review.summary.length > 4096 ||
      !Array.isArray(review.checked) || !review.checked.length || review.checked.length > 500 ||
      review.checked.some(item => !required(item) || item.length > 4096) ||
      !Array.isArray(review.findings) || review.findings.length > 500) {
    throw new Error('The review needs a pass, warn or fail verdict, a summary, a list of what was checked and any findings.');
  }
  const findings = review.findings.map(normalizeFinding);
  if ((review.verdict !== 'fail' && findings.some(item => item.severity === 'fail')) ||
      (review.verdict === 'pass' && findings.some(item => item.severity === 'warn'))) {
    throw new Error('The review verdict must reflect the severity of its findings.');
  }
  return { verdict: review.verdict, summary: maskEvidence(review.summary, 4096),
    checked: review.checked.map(item => maskEvidence(item, 4096)), findings };
}

export const reviewFile = (paths, { id, version }) => join(paths.reviews, id, version + '.json');
export const stagedReviewFile = (paths, stagingId) => join(paths.staging, stagingId, 'review.json');

export function requireWarningReview(scan, review) {
  const checked = new Set(review.checked ?? []);
  const warnings = new Set(scan.findings?.filter(item => item.severity === 'warn').map(item => item.rule));
  const missing = [...warnings].filter(rule => !checked.has(rule)).sort();
  if (missing.length) throw new Error('The agent review must name every warning rule in checked. Still missing ' + missing.join(', ') + '.');
}

export function saveReview(paths, manifest, stagingId, treeHash, review, now = Date.now, scan) {
  if (!stagingId || !HASH.test(treeHash)) throw new Error('The review must be bound to a staged release.');
  const record = { ...validateReview(review), stagingId, treeHash, reviewedAt: new Date(now()).toISOString() };
  if (scan) requireWarningReview(scan, record);
  writeJsonAtomic(reviewFile(paths, manifest), record);
  writeJsonAtomic(stagedReviewFile(paths, stagingId), record);
  return record;
}

export function readReview(paths, manifest, stagingId) {
  const staged = stagingId && readJson(stagedReviewFile(paths, stagingId), null);
  return staged || readJson(reviewFile(paths, manifest), null);
}

export function requireGate({ stagingId, treeHash, verified, trust, scan, review, userConfirmed, acceptWarnings }) {
  if (verified !== true) throw new Error('The staged release did not pass verification.');
  if (!scan || scan.stagingId !== stagingId || scan.treeHash !== treeHash || !VERDICTS.includes(scan.status)) {
    throw new Error('Run the security scan on this exact staged release before confirming.');
  }
  if (scan.status === 'fail' || scan.findings?.some(item => item.severity === 'fail')) {
    throw new Error('The security scan failed. The release cannot be installed.');
  }
  if (!review || review.stagingId !== stagingId || review.treeHash !== treeHash || !VERDICTS.includes(review.verdict)) {
    throw new Error('The staged release needs an agent security review before confirming.');
  }
  if (review.verdict === 'fail' || review.findings?.some(item => item.severity === 'fail')) {
    throw new Error('The agent security review failed. The release cannot be installed.');
  }
  requireWarningReview(scan, review);
  if (userConfirmed !== true) throw new Error('The user must explicitly confirm the installation.');
  if ((trust === 'community' || trust === 'reviewed') && acceptWarnings !== true &&
      (scan.status === 'warn' || review.verdict === 'warn' || scan.findings?.some(item => item.severity === 'warn'))) {
    throw new Error('The user must accept the security warnings before confirming.');
  }
}
