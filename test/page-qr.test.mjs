import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alignmentPositions, dataCodewords, formatBits, qrMatrix, qrSvg, rsRemainder, versionBits } from '../page/lib/qr.js';

// A Lab testnet address shape: testtrac1 + 58 bech32m characters.
const ADDRESS = 'testtrac1' + 'qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce'.slice(0, 58);

test('Reed-Solomon, format and version bits match published vectors', () => {
  // "HELLO WORLD" 1-M (thonky.com QR tutorial): data codewords and their 10 error correction codewords.
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(rsRemainder(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  // ISO 18004 table C.1 / thonky format string table.
  assert.equal(formatBits('L', 4), 0b110011000101111);
  assert.equal(formatBits('M', 0), 0b101010000010010);
  assert.equal(formatBits('H', 1), 0b001001110111110);
  assert.equal(formatBits('H', 7), 0b000100000111011);
  // Version information for version 7 (ISO 18004 table D.1).
  assert.equal(versionBits(7), 0x07c94);
  assert.equal(versionBits(10), 0x0a4d3);
});

// ISO 18004 tables for level M, versions 1-10: alignment centres and [blocks, total, data] groups.
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const M_BLOCKS = [[[1, 26, 16]], [[1, 44, 28]], [[1, 70, 44]], [[2, 50, 32]], [[2, 67, 43]], [[4, 43, 27]], [[4, 49, 31]],
  [[2, 60, 38], [2, 61, 39]], [[3, 58, 36], [2, 59, 37]], [[4, 69, 43], [1, 70, 44]]];

test('layout tables agree with the standard', () => {
  for (let v = 1; v <= 10; v++) {
    assert.deepEqual(alignmentPositions(v), ALIGN[v - 1], 'alignment v' + v);
    assert.equal(dataCodewords(v, 1), M_BLOCKS[v - 1].reduce((s, [n, , d]) => s + n * d, 0), 'data codewords v' + v);
  }
});

// An independent decoder: spec tables, BCH check by division, Reed-Solomon by syndromes.
const EXP = [], LOG = [];
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x = (x << 1) ^ (x & 0x80 ? 0x11d : 0); }
const gmul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

function decode(m) {
  const n = m.length, ver = (n - 17) / 4;
  assert.ok(Number.isInteger(ver) && ver >= 1 && ver <= 10, 'size');
  // Finder patterns, all three corners.
  for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
    for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) {
      const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
      assert.equal(m[r0 + r][c0 + c], ring !== 2, `finder ${r0},${c0}`);
    }
  }
  for (let i = 8; i < n - 8; i++) { assert.equal(m[6][i], i % 2 === 0, 'timing row'); assert.equal(m[i][6], i % 2 === 0, 'timing col'); }
  assert.equal(m[n - 8][8], true, 'dark module');
  // Format information, both copies; must be a BCH(15,5) codeword after unmasking.
  const a = [], b = [];
  for (const c of [0, 1, 2, 3, 4, 5, 7, 8]) a.push(m[8][c]);
  for (const r of [7, 5, 4, 3, 2, 1, 0]) a.push(m[r][8]);
  for (let r = n - 1; r >= n - 7; r--) b.push(m[r][8]);
  for (let c = n - 8; c < n; c++) b.push(m[8][c]);
  const word = (bits) => bits.reduce((x, d) => (x << 1) | (d ? 1 : 0), 0);
  // Bit 14 is read first in both copies.
  assert.equal(word(a), word(b), 'format copies agree');
  const fmt = word(a) ^ 0x5412;
  let rem = fmt;
  for (let i = 14; i >= 10; i--) if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  assert.equal(rem, 0, 'format BCH');
  const level = fmt >> 13, mask = (fmt >> 10) & 7;
  assert.equal(level, 0, 'level M');
  if (ver >= 7) {
    let v = 0;
    for (let i = 17; i >= 0; i--) v = (v << 1) | (m[Math.floor(i / 3)][n - 11 + (i % 3)] ? 1 : 0);
    let r = v;
    for (let i = 17; i >= 12; i--) if (r & (1 << i)) r ^= 0x1f25 << (i - 12);
    assert.equal(r, 0, 'version BCH');
    assert.equal(v >> 12, ver, 'version number');
  }
  // Which modules carry data.
  const reserved = Array.from({ length: n }, () => new Array(n).fill(false));
  const mark = (r, c) => { if (r >= 0 && c >= 0 && r < n && c < n) reserved[r][c] = true; };
  for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) { mark(r, c); mark(r, n - 9 + c + 1); mark(n - 9 + r + 1, c); }
  for (let i = 0; i < n; i++) { mark(6, i); mark(i, 6); }
  const al = ALIGN[ver - 1];
  for (const r of al) for (const c of al) {
    // Every combination except the three that would overlap a finder pattern (those on the timing lines stay).
    if ((r < 9 && c < 9) || (r < 9 && c > n - 9) || (r > n - 9 && c < 9)) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) mark(r + dr, c + dc);
  }
  if (ver >= 7) for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) { mark(i, n - 11 + j); mark(n - 11 + j, i); }
  const masks = [(r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0];
  const bits = [];
  let upward = true;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let k = 0; k < n; k++) {
      const r = upward ? n - 1 - k : k;
      for (const c of [col, col - 1]) if (!reserved[r][c]) bits.push(m[r][c] !== masks[mask](r, c));
    }
    upward = !upward;
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(word(bits.slice(i, i + 8)));
  // De-interleave into blocks and check every block's syndromes.
  const groups = M_BLOCKS[ver - 1].flatMap(([count, total, data]) => Array.from({ length: count }, () => ({ total, data })));
  const blocks = groups.map(() => []);
  let k = 0;
  const maxData = Math.max(...groups.map((g) => g.data));
  for (let i = 0; i < maxData; i++) groups.forEach((g, j) => { if (i < g.data) blocks[j].push(bytes[k++]); });
  const ecc = groups[0].total - groups[0].data;
  for (let i = 0; i < ecc; i++) groups.forEach((g, j) => blocks[j].push(bytes[k++]));
  for (const block of blocks) {
    for (let i = 0; i < ecc; i++) {
      const s = block.reduce((acc, byte) => gmul(acc, EXP[i]) ^ byte, 0);
      assert.equal(s, 0, 'syndrome ' + i);
    }
  }
  const data = blocks.flatMap((block, j) => block.slice(0, groups[j].data));
  const stream = data.flatMap((byte) => Array.from({ length: 8 }, (_, i) => (byte >> (7 - i)) & 1));
  const read = (len) => stream.splice(0, len).reduce((x, d) => (x << 1) | d, 0);
  assert.equal(read(4), 0b0100, 'byte mode');
  const len = read(ver < 10 ? 8 : 16);
  return { ver, mask, text: new TextDecoder().decode(Uint8Array.from({ length: len }, () => read(8))) };
}

test('codes decode back to the text with an independent reader', () => {
  const lab = decode(qrMatrix(ADDRESS));
  assert.equal(ADDRESS.length, 67);
  assert.deepEqual([lab.ver, lab.text], [5, ADDRESS]);
  for (const text of ['A', 'https://faucet.trac.network', 'x'.repeat(130), 'Grüße ✓ ' + 'y'.repeat(150), 'z'.repeat(213)]) {
    assert.equal(decode(qrMatrix(text)).text, text);
  }
  for (let mask = 0; mask < 8; mask++) assert.equal(decode(qrMatrix(ADDRESS, { mask })).mask, mask);
  assert.equal(decode(qrMatrix('z'.repeat(213))).ver, 10);
  assert.throws(() => qrMatrix('z'.repeat(214)), /too long/);
});

test('svg has a quiet zone and one dark path', () => {
  const svg = qrSvg(ADDRESS);
  assert.match(svg, /^<svg [^>]*viewBox="0 0 45 45"/); // version 5 = 37 modules + 2 × 4 quiet zone
  assert.equal((svg.match(/<path /g) || []).length, 1);
});
