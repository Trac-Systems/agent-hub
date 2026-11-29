// Sparkline (decorative, in cards) and a single-series line chart with a hover crosshair.
// One series per chart, one axis per chart: two measures get two charts.
import { html, useState, useRef } from '../lib/html.js';
import { clock, fmtNum } from '../lib/format.js';

let n = 0;
const ext = (a) => {
  let lo = Math.min(...a), hi = Math.max(...a);
  if (lo === hi) { lo -= 1; hi += 1; }
  return [lo, hi];
};

export function Sparkline({ values = [], tone = 'accent', cls = 'spark' }) {
  const id = useRef('sp' + ++n).current;
  if (values.length < 2) return null;
  const W = 200, H = 34, pad = 3;
  const [lo, hi] = ext(values);
  const pts = values.map((v, i) => [(i / (values.length - 1)) * W, H - pad - ((v - lo) / (hi - lo)) * (H - 2 * pad)]);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
  const c = tone === 'warn' ? 'var(--warn)' : tone === 'muted' ? 'var(--faint)' : 'var(--brand-1)';
  const c2 = tone === 'accent' ? 'var(--brand-2)' : c;
  const last = pts[pts.length - 1];
  return html`<svg class=${cls} viewBox=${`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <linearGradient id=${id + 'f'} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color=${c} stop-opacity=".22" /><stop offset="1" stop-color=${c} stop-opacity="0" /></linearGradient>
      <linearGradient id=${id + 's'} x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color=${c} /><stop offset="1" stop-color=${c2} /></linearGradient>
    </defs>
    <path d=${`${d} L${W},${H} L0,${H} Z`} fill=${`url(#${id}f)`} />
    <path d=${d} fill="none" stroke=${`url(#${id}s)`} stroke-width="1.75" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round" />
    <circle cx=${last[0]} cy=${last[1]} r="2.5" fill=${c2} vector-effect="non-scaling-stroke" />
  </svg>`;
}

export function LineChart({ points = [], unit = '', label = '' }) {
  const id = useRef('lc' + ++n).current;
  const box = useRef(null);
  const [hover, setHover] = useState(null);
  if (points.length < 2) return html`<p class="faint" style="padding:16px">No data yet.</p>`;
  const W = 600, H = 170, L = 0, R = 40, T = 10, B = 22;
  const vals = points.map((p) => p[1]);
  let [lo, hi] = ext(vals);
  const span = hi - lo; lo = Math.max(0, lo - span * 0.25); hi = hi + span * 0.15;
  const x = (i) => L + (i / (points.length - 1)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
  const ticks = [0, 1, 2, 3].map((k) => lo + ((hi - lo) * k) / 3);
  const xt = [0, Math.floor((points.length - 1) / 2), points.length - 1];
  const onMove = (e) => {
    const r = box.current.getBoundingClientRect();
    const rel = (e.clientX - r.left) / r.width * W;
    const i = Math.max(0, Math.min(points.length - 1, Math.round(((rel - L) / (W - L - R)) * (points.length - 1))));
    setHover(i);
  };
  const onKey = (e) => {
    if (e.key === 'ArrowLeft') setHover((h) => Math.max(0, (h ?? points.length) - 1));
    if (e.key === 'ArrowRight') setHover((h) => Math.min(points.length - 1, (h ?? -1) + 1));
    if (e.key === 'Escape') setHover(null);
  };
  const hp = hover != null ? points[hover] : null;
  const fv = (v) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  const latest = points[points.length - 1][1];
  return html`<div class="chart-wrap"><div style="position:relative">
    <svg ref=${box} class="chart" viewBox=${`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" tabindex="0"
      aria-label=${`${label}: latest ${fmtNum(latest)} ${unit}. Use arrow keys to read values.`}
      onMouseMove=${onMove} onMouseLeave=${() => setHover(null)} onKeyDown=${onKey} onBlur=${() => setHover(null)}>
      <defs>
        <linearGradient id=${id + 'f'} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--brand-1)" stop-opacity=".25" /><stop offset="1" stop-color="var(--brand-1)" stop-opacity="0" /></linearGradient>
        <linearGradient id=${id + 's'} x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="var(--brand-1)" /><stop offset="1" stop-color="var(--brand-2)" /></linearGradient>
      </defs>
      ${ticks.map((t) => html`<line class="grid" x1=${L} x2=${W - R} y1=${y(t)} y2=${y(t)} vector-effect="non-scaling-stroke" />
        <text x=${W - R + 6} y=${y(t) + 3.5}>${Math.round(t)}</text>`)}
      ${xt.map((i, k) => html`<text x=${x(i)} y=${H - 4} text-anchor=${k === 0 ? 'start' : k === 2 ? 'end' : 'middle'}>${k === 2 ? 'now' : clock(points[i][0])}</text>`)}
      <path d=${`${d} L${x(points.length - 1)},${H - B} L${L},${H - B} Z`} fill=${`url(#${id}f)`} />
      <path d=${d} fill="none" stroke=${`url(#${id}s)`} stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
      ${hp && html`<line x1=${x(hover)} x2=${x(hover)} y1=${T} y2=${H - B} stroke="var(--faint)" stroke-dasharray="3 3" vector-effect="non-scaling-stroke" />`}
    </svg>
    ${hp && html`<span class="chart-dot" style=${`left:${(x(hover) / W) * 100}%;top:${(y(hp[1]) / H) * 100}%`}></span>
      <div class="chart-tip" style=${`left:${Math.min(88, Math.max(12, (x(hover) / W) * 100))}%`}>${fmtNum(fv(hp[1]))} ${unit}<small>${clock(hp[0])}</small></div>
      <span class="sr" aria-live="polite">${fmtNum(fv(hp[1]))} ${unit} at ${clock(hp[0])}</span>`}
  </div>
  </div>`;
}
