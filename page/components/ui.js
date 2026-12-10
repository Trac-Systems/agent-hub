// Shared parts. These components give app views a consistent style.
import { html, useState, useEffect, useRef } from '../lib/html.js';
import { glyphOf } from '../lib/format.js';
import { toast, useStore } from '../lib/store.js';

const P = {
  home: 'M2.5 7.2 8 2.6l5.5 4.6V13a.5.5 0 0 1-.5.5H10V10H6v3.5H3a.5.5 0 0 1-.5-.5z',
  library: 'M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM11.5 9v5M9 11.5h5',
  activity: 'M1.5 8h3l2-5 3 10 2-5h3',
  agents: 'M2 3.5h12v9H2zM4.5 7l2 1.5-2 1.5M8.5 10h3',
  settings: 'M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4ZM13.2 9.4l1.1.9-1.3 2.3-1.4-.5a5 5 0 0 1-1.5.9L9.9 14.5H7.1l-.3-1.5a5 5 0 0 1-1.5-.9l-1.4.5-1.3-2.3 1.1-.9a5 5 0 0 1 0-1.8l-1.1-.9 1.3-2.3 1.4.5a5 5 0 0 1 1.5-.9l.3-1.5h2.8l.3 1.5a5 5 0 0 1 1.5.9l1.4-.5 1.3 2.3-1.1.9a5 5 0 0 1 0 1.8Z',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10ZM11 11l3 3',
  check: 'm3.5 8.5 3 3 6-7',
  x: 'm4 4 8 8M12 4l-8 8',
  chev: 'm6 3.5 4.5 4.5L6 12.5',
  arrow: 'M3 8h10M9 4l4 4-4 4',
  copy: 'M5.5 5.5h7v8h-7zM3.5 10.5v-8h7',
  send: 'M2.5 8 13.5 2.5 10 13.5 7.5 9zM7.5 9l6-6.5',
  play: 'M5 3.5v9l7-4.5z',
  stop: 'M4.5 4.5h7v7h-7z',
  update: 'M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3',
  shield: 'M8 1.8 13 3.6v4c0 3.2-2.2 5.4-5 6.6-2.8-1.2-5-3.4-5-6.6v-4z',
  shieldCheck: 'M8 1.8 13 3.6v4c0 3.2-2.2 5.4-5 6.6-2.8-1.2-5-3.4-5-6.6v-4zM5.6 8l1.7 1.7 3.2-3.4',
  alert: 'M8 2.2 14.2 13H1.8zM8 6.5v3M8 11.2v.1',
  info: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM8 7.3v3.7M8 5v.1',
  coin: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM10 6.2C9.6 5.5 8.9 5.2 8 5.2c-1.2 0-2 .6-2 1.4 0 1.9 4.2 1 4.2 3 0 .8-.9 1.4-2.2 1.4-1 0-1.7-.4-2.1-1M8 4.2v1M8 11v1',
  bug: 'M5.5 6.5h5v4a2.5 2.5 0 0 1-5 0zM6 6.5V5.5a2 2 0 0 1 4 0v1M3 8.5h2.5M10.5 8.5H13M3.5 5.5l2 1.5M12.5 5.5l-2 1.5M3.5 12.5l2-1.5M12.5 12.5l-2-1.5',
  external: 'M9.5 2.5h4v4M13.5 2.5 8 8M11.5 9.5v4h-9v-9h4',
  plus: 'M8 3v10M3 8h10',
  sun: 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3 3l1 1M12 12l1 1M3 13l1-1M12 4l1-1',
  globe: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM2 8h12M8 2c1.7 1.7 2.5 3.7 2.5 6S9.7 12.3 8 14C6.3 12.3 5.5 10.3 5.5 8S6.3 3.7 8 2Z',
  key: 'M10.5 9a3 3 0 1 0-2.8-2L2.5 12.2V14H5v-1.5h1.5V11H8l1.3-1.3c.4.2.8.3 1.2.3ZM11 5.5v.1',
  folder: 'M2 4.5v8h12V6H7.5L6 4.5z',
  inbox: 'M2.5 9.5 4 3.5h8l1.5 6v3h-11zM2.5 9.5H6l.5 1.5h3l.5-1.5h3.5',
  monitor: 'M2 3h12v8H2zM6 14h4M8 11v3',
  bell: 'M4 11V7a4 4 0 0 1 8 0v4l1 1.5H3zM6.5 14h3',
  pause: 'M5 3.5v9M11 3.5v9',
  dots: 'M3.5 8h.1M8 8h.1M12.5 8h.1',
  sparkle: 'M8 2.5 9.3 6.7 13.5 8l-4.2 1.3L8 13.5 6.7 9.3 2.5 8l4.2-1.3z',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9',
  file: 'M4 1.8h5.5L12.5 5v9.2H4zM9.5 1.8V5h3',
  box: 'M8 1.8 13.5 4.8v6.4L8 14.2 2.5 11.2V4.8zM2.5 4.8 8 7.8l5.5-3M8 7.8v6.4',
  down: 'M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10',
};

export function Icon({ name, cls = '', title }) {
  return html`<svg class=${'ic ' + cls} viewBox="0 0 16 16" fill="none" aria-hidden=${title ? undefined : 'true'} role=${title ? 'img' : undefined}>
    ${title && html`<title>${title}</title>`}
    <path d=${P[name] || P.dots} stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>`;
}

// The Trac T. Gradient fill so the mark is the brand's one bold moment.
let gradN = 0;
/** The AgentHub mark (page/assets/agenthub-mark.svg): an app package seen from its corner, with the hub where its
 *  faces meet. The gradient follows the theme (--mark-1/--mark-2 in styles.css). */
export function HubMark({ cls = '' }) {
  const id = useRef('hm' + ++gradN).current;
  return html`<svg class=${cls} viewBox="0 0 64 64" aria-hidden="true">
    <defs><linearGradient id=${id} gradientUnits="userSpaceOnUse" x1="9" y1="5" x2="55" y2="59"><stop offset="0" class="hm-a" /><stop offset="1" class="hm-b" /></linearGradient></defs>
    <g fill="none" stroke=${`url(#${id})`} stroke-width="6.5" stroke-linejoin="round" stroke-linecap="round"><path d="M32 5 55 18v28L32 59 9 46V18Z" /><path d="M32 32V56M32 32 12 20.5M32 32l20-11.5" /></g>
    <circle cx="32" cy="32" r="8.5" fill=${`url(#${id})`} />
  </svg>`;
}

export function Glyph({ id, iconKey = id, name, size = '' }) {
  // Select the whole map: useStore keeps its first selector, and one Glyph is reused when the app page switches apps.
  const icon = useStore((s) => s.icons)?.[iconKey];
  if (icon) return html`<span class=${'glyph img ' + size} aria-hidden="true"><img src=${icon} alt="" draggable="false" /></span>`;
  const g = glyphOf(id, name);
  return html`<span class=${'glyph ' + size} style=${`--g:${g.color}`} aria-hidden="true">${g.letters}</span>`;
}

// Trust tiers (page/API.md "Library and sources"): Official (Trac's own signed apps), Reviewed (a release Trac checked
// and pinned; the label comes from the hub), Community (everything else, reviewed by your agent at install).
const TRUST = {
  verified: { text: 'Official', icon: 'shieldCheck', tip: 'Published and signed by Trac Systems.' },
  reviewed: { text: 'Reviewed by Trac', icon: 'shieldCheck', tip: 'Made by someone else. Trac reviewed this exact release and pinned its files.' },
  community: { text: 'Community', icon: 'globe', tip: 'Made by someone else and not reviewed by Trac. Your agent reviews it before you install.' },
};
export const trustText = (trust, label) => (trust === 'reviewed' && label) || (TRUST[trust] || TRUST.community).text;

export function Trust({ trust, trustLabel, label = true, pos = 'below' }) {
  const t = TRUST[trust] || TRUST.community;
  const text = trustText(trust, trustLabel);
  return html`<span class="tip-wrap"><span class=${'trust ' + (TRUST[trust] ? trust : 'community')} tabindex="0" aria-label=${text + '. ' + t.tip}>
      <${Icon} name=${t.icon} />${label && text}</span>
    <span class=${'tip ' + pos} role="tooltip">${t.tip}</span></span>`;
}

// A revoked release: Trac withdrew it. One line, the hub's reason as is.
export function Revoked({ revocation, compact = false }) {
  const reason = revocation?.reason;
  return html`<div class=${'revoked' + (compact ? ' sm' : '')} role="note"><${Icon} name="alert" cls="ic-sm" />
    <span><b>Revoked by Trac</b>${reason ? ': ' + reason : ''}</span></div>`;
}

export function Tip({ text, pos = '', label = 'More info', children }) {
  return html`<span class="tip-wrap">
    ${children || html`<button type="button" class="tip-i" aria-label=${label}>i</button>`}
    <span class=${'tip ' + pos} role="tooltip">${text}</span>
  </span>`;
}

export function Dot({ h }) {
  if (!h) return html`<span class="dot off"></span>`;
  if (h.phase === 'Starting') return html`<span class="dot busy" aria-label="Starting"></span>`;
  if (!h.running) return html`<span class="dot off" aria-label="Stopped"></span>`;
  if (h.mcp === 'failing') return html`<span class="dot bad" aria-label="Agent tools failing"></span>`;
  if (h.attention?.length) return html`<span class="dot wait pulse" aria-label="Needs you"></span>`;
  return html`<span class="dot run" aria-label="Running"></span>`;
}

export function Chip({ tone = '', icon, children }) {
  return html`<span class=${'chip ' + tone}>${icon && html`<${Icon} name=${icon} />`}${children}</span>`;
}

export function Toggle({ checked, onChange, label }) {
  return html`<button type="button" class="toggle" role="switch" aria-checked=${String(!!checked)} aria-label=${label}
    onClick=${() => onChange(!checked)}></button>`;
}

export function Seg({ value, options, onChange, label }) {
  return html`<div class="seg" role="group" aria-label=${label}>
    ${options.map((o) => html`<button type="button" aria-pressed=${String(o.value === value)} onClick=${() => onChange(o.value)}>${o.label}</button>`)}
  </div>`;
}

export async function copyText(text, msg = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.append(ta); ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  toast(msg);
}

export function Copy({ text, prompt = false, label = 'Copy', onCopied }) {
  const [done, setDone] = useState(false);
  useEffect(() => { if (!done) return; const t = setTimeout(() => setDone(false), 1600); return () => clearTimeout(t); }, [done]);
  return html`<div class=${'copy' + (prompt ? ' prompt' : '')}>
    <code title=${text}>${text}</code>
    <button type="button" class="btn sm" onClick=${async () => { await copyText(text, prompt ? 'Prompt copied. Paste it to your agent.' : 'Copied'); setDone(true); onCopied && onCopied(); }}
      aria-label=${label + ': ' + text}>
      <${Icon} name=${done ? 'check' : 'copy'} cls="ic-sm" />${done ? 'Copied' : label}
    </button>
  </div>`;
}

export function Kbd({ children }) {
  return html`<span class="kbd">${children}</span>`;
}
export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const modKey = isMac ? '⌘' : 'Ctrl ';

export function Skeleton({ h = 120 }) {
  return html`<div class="skel" style=${`height:${h}px`} aria-hidden="true"></div>`;
}
