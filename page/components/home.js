import { html, useEffect, useState } from '../lib/html.js';
import { useStore } from '../lib/store.js';
import { api } from '../lib/api.js';
import { hrefFor, go } from '../lib/router.js';
import { answerApproval, openUpdate } from '../lib/actions.js';
import { Icon, Glyph, Dot, HubMark, Trust } from './ui.js';
import { Sparkline } from './charts.js';
import { fmtNum, plural } from '../lib/format.js';
import { Timeline } from './activity.js';
import { KeysHint, scopeText } from './keys.js';
import { AlertsStrip } from './notify.js';

export function Home() {
  const hub = useStore((s) => s.hub);
  const approvals = useStore((s) => s.approvals);
  const keys = useStore((s) => s.keys);
  const tick = useStore((s) => s.activityTick);
  const [recent, setRecent] = useState(null);
  useEffect(() => { api.get('/api/activity?limit=5').then(setRecent).catch(() => setRecent([])); }, [tick]);

  if (!hub) return null;
  const hs = hub.apps;
  const hubUpdate = hub.hub?.update;
  const offer = hubUpdate && html`<div class="strip update">
    <span class="si"><${Icon} name="update" /></span>
    <div class="txt"><b>AgentHub ${hubUpdate.to}</b><span>${hubUpdate.message}</span></div>
    <button class="btn" onClick=${() => openUpdate('agent-hub')}>${hubUpdate.status ? 'View update' : 'Update AgentHub'}</button>
  </div>`;
  if (!hs.length) return html`${offer && html`<div class="needs" aria-label="Needs you">${offer}</div>`}<${FirstRun} hub=${hub} />`;

  const running = hs.filter((h) => h.running).length;
  const needs = offer ? [offer] : [];
  for (const a of approvals) {
    const h = hs.find((x) => x.id === a.appId);
    needs.push(html`<div class="strip money" role="group" aria-label="Money action waiting">
      <span class="si"><${Icon} name="coin" /></span>
      <div class="txt"><b>${a.summary.split('.')[0]}</b><span>${h?.name || a.appId} · waiting for your OK</span></div>
      <span class="amt num">${a.amount.value} ${a.amount.unit}</span>
      <div class="acts"><button class="btn ghost" onClick=${() => answerApproval(a, false)}>Decline</button>
        <button class="btn money" onClick=${() => answerApproval(a, true)}>Approve</button></div>
    </div>`);
  }
  for (const h of hs) {
    for (const a of (h.attention || []).filter((x) => x.kind !== 'money')) {
      needs.push(html`<div class=${'strip ' + (a.kind === 'finding' ? 'bad' : '')}>
        <span class="si"><${Icon} name=${a.kind === 'finding' ? 'bug' : 'alert'} /></span>
        <div class="txt"><b>${a.text}</b><span>${h.name}</span></div>
        <a class="btn pri" href=${hrefFor.app(h.id, a.tab)}>Review</a>
      </div>`);
    }
  }
  for (const r of keys?.requests || []) {
    needs.push(html`<div class="strip">
      <span class="si"><${Icon} name="key" /></span>
      <div class="txt"><b>${r.action === 'backup' ? `Your agent asked to back up ${scopeText(keys, r.selection)}` : 'Your agent asked to restore keys from a backup'}</b><span>Waiting for you on the Keys page</span></div>
      <a class="btn pri" href=${hrefFor.keys()}>Open Keys</a>
    </div>`);
  }
  for (const h of hs.filter((x) => x.update)) {
    needs.push(html`<div class="strip update">
      <span class="si"><${Icon} name=${h.update.security ? 'shield' : 'update'} /></span>
      <div class="txt"><b>${h.name} ${h.update.version}${h.update.security ? ' · security fix' : ''}</b><span>${h.update.requiresAgentHub?.message ?? h.update.summary}</span></div>
      <button class="btn" onClick=${() => openUpdate(h.id)}>${h.update.requiresAgentHub ? 'Details' : 'Update'}</button>
    </div>`);
  }

  const parts = [`${running} running`];
  if (hs.length - running) parts.push(`${hs.length - running} stopped`);
  if (needs.length) parts.push(`${needs.length} need${needs.length === 1 ? 's' : ''} you`);

  return html`<section class="view" aria-labelledby="h-home">
    <header class="vh"><div><h1 id="h-home">Home</h1><div class="sub">${parts.join(' · ')}</div></div></header>

    ${needs.length > 0 && html`<div class="needs" aria-label="Needs you">${needs}</div>`}
    <${AlertsStrip} />

    <div class="hgrid">${hs.map((h) => html`<${HCard} h=${h} />`)}</div>
    <${KeysHint} />

    <div class="card">
      <div class="card-h"><h2>Recent</h2><div class="end"><a class="link" href=${hrefFor.activity()}>All activity <${Icon} name="arrow" cls="ic-sm" /></a></div></div>
      ${recent ? html`<${Timeline} items=${recent} apps=${hs} compact />` : html`<div style="height:220px"></div>`}
    </div>
  </section>`;
}

function HCard({ h }) {
  const k = h.keyNumber || {};
  return html`<a class=${'hcard' + (h.running ? '' : ' off')} href=${hrefFor.app(h.id)} aria-label=${`${h.name}, ${h.running ? 'running' : 'stopped'}, ${k.label}: ${fmtNum(k.value)}${k.of != null ? ' of ' + fmtNum(k.of) : ''} ${k.unit || ''}`}>
    <div class="t"><${Glyph} id=${h.id} name=${h.name} size="sm" /><b>${h.name}</b>
      <span class="end">${h.update && html`<span class=${'pill-upd' + (h.update.security ? ' sec' : '')}>Update</span>`}<${Dot} h=${h} /></span></div>
    <div>
      <div class="big"><span class="tick" key=${k.value}>${fmtNum(k.value)}</span>${k.of != null && html`<span class="of">/${fmtNum(k.of)}</span>`}${k.unit && html`<span class="u">${k.unit}</span>`}</div>
      <div class="cap"><span>${h.running ? caption(h) : 'Stopped · last known'}</span></div>
    </div>
    ${h.running && k.segments?.length ? html`<${Segments} items=${k.segments} />`
      : h.running && h.trend?.length > 1
      ? html`<${Sparkline} values=${h.trend} />`
      : html`<div class="spark-empty">${h.running ? (h.keyNumber ? 'Collecting data…' : 'Running') : 'Open to start it'}</div>`}
  </a>`;
}

// Parts of the key number (e.g. the Lab's test areas): one bar each, and a line naming the ones that are not fine.
function Segments({ items }) {
  const odd = items.filter((s) => s.tone === 'bad' || s.tone === 'warn');
  return html`<div class="segs">
    <div class="sb">${items.map((s) => html`<i class=${'t-' + (s.tone || 'off')} title=${`${s.label}: ${s.text || ''}`}></i>`)}</div>
    <div class="sl">${odd.length ? odd.map((s, i) => html`${i > 0 && ' · '}<span class=${'t-' + (s.tone || 'off')}>${s.label} ${s.text}</span>`) : 'No failures'}</div>
  </div>`;
}

// Key number caption: the phase only when it adds something the number does not already say.
function caption(h) {
  const k = h.keyNumber || {};
  const phase = h.phase && !['Running', 'Starting'].includes(h.phase) && !/\d/.test(h.phase) ? h.phase : '';
  return [phase, k.label].filter(Boolean).join(' · ');
}

function FirstRun({ hub }) {
  const agent = hub.agents.length > 0;
  return html`<section class="view" aria-labelledby="h-first">
    <div class="hero-empty">
      <${HubMark} cls="mark" />
      <h1 id="h-first">Welcome to AgentHub</h1>
      <p>Two steps and your agent runs Trac apps for you.</p>
    </div>
    <div class="first">
      <div class="card">
        <span class=${'n' + (agent ? ' done' : '')}>${agent ? html`<${Icon} name="check" cls="ic-sm" />` : '1'}</span>
        <h3>Connect your agent</h3>
        <p>${agent ? `${hub.agents.map((a) => a.name).join(' and ')} connected.` : 'Claude Code, Codex or Claude Desktop. One line in your terminal.'}</p>
        <div><a class=${'btn' + (agent ? '' : ' pri')} href=${hrefFor.agents()}>${agent ? 'See agents' : 'Connect your agent'}</a></div>
      </div>
      <div class="card">
        <span class="n">2</span>
        <h3>Install an app</h3>
        <p>Pick one from the library. Your agent installs it, the hub checks it.</p>
        <div><a class=${'btn' + (agent ? ' pri' : '')} href=${hrefFor.library()}>Browse library</a></div>
      </div>
    </div>
  </section>`;
}
