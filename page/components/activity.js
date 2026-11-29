import { html, useEffect, useState } from '../lib/html.js';
import { useStore } from '../lib/store.js';
import { api } from '../lib/api.js';
import { hrefFor } from '../lib/router.js';
import { clock, ago, dayLabel } from '../lib/format.js';
import { Glyph, Icon } from './ui.js';

const MK = { agent: 'sparkle', user: 'check', money: 'coin', finding: 'bug', update: 'update', security: 'shieldCheck', app: 'dots' };
const WHO = { user: 'you', app: 'app', update: 'hub', security: 'hub' };

export function Timeline({ items, apps = [], compact = false, bare = false }) {
  if (!items.length) return html`<p class="faint" style="padding:16px">Nothing yet.</p>`;
  const nameOf = (id) => apps.find((h) => h.id === id)?.name;
  let lastDay = null;
  const out = [];
  for (const e of items) {
    if (!compact) {
      const dl = dayLabel(e.at);
      if (dl !== lastDay) { out.push(html`<div class="day" role="heading" aria-level="3">${dl}</div>`); lastDay = dl; }
    }
    const who = e.agent || WHO[e.kind] || (e.kind === 'money' ? 'app' : 'agent');
    const hn = nameOf(e.appId);
    out.push(html`<div class=${'ev ' + e.kind}>
      <time datetime=${e.at} title=${new Date(e.at).toLocaleString()}>${compact ? ago(e.at).replace(' ago', '') : clock(e.at)}</time>
      <span class=${'mk ' + e.kind} aria-hidden="true"><${Icon} name=${MK[e.kind] || 'dots'} cls="ic-sm" /></span>
      <div><p>${e.text}</p>
        ${!bare && html`<div class="w">
          ${hn && html`<a class="hchip" href=${hrefFor.app(e.appId)}><${Glyph} id=${e.appId} name=${hn} size="sm" />${hn}</a>`}
          ${hn && html`<span aria-hidden="true">·</span>`}<span>${who}</span>
        </div>`}
      </div>
    </div>`);
  }
  return html`<div class="tl">${out}</div>`;
}

const FILTERS = [
  { id: '', label: 'All' },
  { id: 'money', label: 'Money', color: 'var(--money)' },
  { id: 'finding', label: 'Findings', color: 'var(--bad)' },
  { id: 'agent', label: 'Agent', color: 'var(--accent)' },
  { id: 'user', label: 'You', color: 'var(--ink)' },
  { id: 'update', label: 'Updates', color: 'var(--info)' },
  { id: 'security', label: 'Security', color: 'var(--ok)' },
];

export function Activity() {
  const hub = useStore((s) => s.hub);
  const tick = useStore((s) => s.activityTick);
  const [kind, setKind] = useState('');
  const [hid, setHid] = useState('');
  const [items, setItems] = useState(null);
  useEffect(() => {
    const q = new URLSearchParams({ limit: '200' });
    if (kind) q.set('kind', kind);
    if (hid) q.set('appId', hid);
    api.get('/api/activity?' + q).then(setItems).catch(() => setItems([]));
  }, [kind, hid, tick]);
  const hs = hub?.apps || [];

  return html`<section class="view" aria-labelledby="h-act">
    <header class="vh"><div><h1 id="h-act">Activity</h1><div class="sub">What your agents, your apps and you did</div></div></header>
    <div class="toolbar">
      <div class="filters" role="group" aria-label="Filter by kind">
        ${FILTERS.map((f) => html`<button class="fchip" aria-pressed=${String(kind === f.id)} onClick=${() => setKind(f.id)}>
          ${f.id && html`<span style=${`color:${f.color};display:inline-flex`}><${Icon} name=${MK[f.id]} cls="ic-sm" /></span>`}${f.label}</button>`)}
      </div>
      ${hs.length > 1 && html`<select class="select" style="width:auto;margin-left:auto;height:32px" aria-label="Filter by app" value=${hid} onChange=${(e) => setHid(e.target.value)}>
        <option value="">All apps</option>${hs.map((h) => html`<option value=${h.id}>${h.name}</option>`)}</select>`}
    </div>
    <div class="card">${items ? (items.length ? html`<${Timeline} items=${items} apps=${hs} />`
      : html`<div class="empty" style="padding:40px"><${Icon} name="activity" /><p>Nothing matches this filter.</p></div>`)
      : html`<div style="height:300px"></div>`}</div>
  </section>`;
}
