// Panel renderer. An app declares panels (number, chart, table, list, timeline, form); the hub draws them here.
import { html, useState } from '../lib/html.js';
import { Icon, Tip, Chip, copyText } from './ui.js';
import { Sparkline, LineChart } from './charts.js';
import { fmtNum } from '../lib/format.js';
import { askAgent, callTool } from '../lib/actions.js';
import { RequestStatus } from './handoff.js';
import { hrefFor } from '../lib/router.js';
import { ago } from '../lib/format.js';
import { Timeline } from './activity.js';
import { qrMatrix } from '../lib/qr.js';

// Layout: number tiles in a row; kv/status cards marked `wide` each on a row of their own, then the other cards in a
// row of up to three; tables, checks, row forms and panels marked `wide` full width; everything else in two columns.
// Order inside each group follows the manifest.
const CARD = new Set(['kv', 'status']);
const isWide = (p) => p.wide || p.type === 'table' || p.type === 'checks' || (p.type === 'form' && p.data.layout === 'row');

// Long tables, lists and timelines draw STEP rows at a time; the panel reloads every few seconds, so drawing
// thousands of rows on each reload would cost the browser real memory and CPU.
const STEP = 200;
function useStep() {
  const [shown, setShown] = useState(STEP);
  return [shown, () => setShown(shown + STEP)];
}
// `sent` rows reached the page; `total` is how many the app had (the hub sends at most 1000).
function ShowMore({ shown, sent, total, more }) {
  const all = Math.max(total || 0, sent);
  if (shown >= all) return null;
  const drawn = Math.min(shown, sent);
  return html`<div class="more showmore"><span>Showing ${fmtNum(drawn)} of ${fmtNum(all)}</span>
    ${shown < sent ? html`<button class="btn sm" onClick=${more}>Show ${fmtNum(Math.min(STEP, sent - shown))} more</button>`
      : html`<span>Ask your agent for the rest.</span>`}</div>`;
}

export function Panels({ panels, appSummary }) {
  const numbers = panels.filter((p) => p.type === 'number');
  const wideCards = panels.filter((p) => CARD.has(p.type) && p.wide);
  const cards = panels.filter((p) => CARD.has(p.type) && !p.wide);
  const rest = panels.filter((p) => p.type !== 'number' && !CARD.has(p.type));
  const wide = rest.filter(isWide);
  const cols = rest.filter((p) => !isWide(p));
  return html`
    ${numbers.length > 0 && html`<div class=${'tiles' + (numbers.length < 4 ? ' n' + numbers.length : '')}>${numbers.map((p) => html`<${NumberPanel} p=${p} />`)}</div>`}
    ${wideCards.map((p) => html`<div class="srow n1"><${CardPanel} p=${p} appSummary=${appSummary} solo=${true} /></div>`)}
    ${cards.length > 0 && html`<div class=${'srow n' + Math.min(cards.length, 3)}>${cards.map((p) => html`<${CardPanel} p=${p} appSummary=${appSummary} solo=${cards.length === 1} />`)}</div>`}
    ${wide.map((p) => html`<${Panel} p=${p} appSummary=${appSummary} />`)}
    ${cols.length === 1 ? html`<${Panel} p=${cols[0]} appSummary=${appSummary} />`
      : cols.length > 1 && html`<div class="pcols">
        <div>${cols.filter((_, i) => i % 2 === 0).map((p) => html`<${Panel} p=${p} appSummary=${appSummary} />`)}</div>
        <div>${cols.filter((_, i) => i % 2 === 1).map((p) => html`<${Panel} p=${p} appSummary=${appSummary} />`)}</div>
      </div>`}`;
}

function Panel({ p, appSummary }) {
  const C = { chart: ChartPanel, table: TablePanel, list: ListPanel, timeline: TimelinePanel, form: FormPanel, checks: ChecksPanel }[p.type];
  if (!C) return null;
  const count = p.type === 'list' && p.data.items?.length && p.data.items.some((x) => x.actions) ? p.data.items.length : null;
  return html`<section class=${'card' + (p.type === 'checks' ? ' ck-card' : '')} aria-label=${p.title}>
    <div class="card-h"><h2>${p.title}</h2>
      ${count && html`<span class="count">${count}</span>`}
      ${p.data.tip && html`<${Tip} text=${p.data.tip} />`}
      <div class="end">${p.type === 'chart' && html`<span class="faint" style="font-size:12px">${p.data.unit} · last ${p.data.window}</span>`}
        ${p.type === 'checks' && html`<${ChecksSummary} items=${p.data.items} />`}</div>
    </div>
    <${C} p=${p} appSummary=${appSummary} />
  </section>`;
}

// ---------- compact status cards: kv and status ----------

function CardPanel({ p, appSummary, solo }) {
  const d = p.data;
  const C = p.type === 'status' ? StatusBody : KvBody;
  // A kv card with a QR code keeps the QR on its right; the solo grid would split lead and values instead.
  const qr = p.type === 'kv' && qrItem(d);
  return html`<section class=${'card scard ' + p.type + (qr ? ' has-qr' : solo ? ' solo' : '')} aria-label=${p.title}>
    <div class="sh"><h2>${p.title}</h2>${d.tip && html`<${Tip} text=${d.tip} />`}
      ${d.more && html`<a class="link sh-more" href=${hrefFor.app(appSummary.id, d.more.tab)}>${d.more.label}<${Icon} name="arrow" cls="ic-sm" /></a>`}</div>
    <${C} d=${d} appSummary=${appSummary} />
  </section>`;
}

function Lead({ v }) {
  if (!v) return null;
  return html`<div class=${'lead' + (v.tone ? ' tone-' + v.tone : '')}>
    <div class="lv">${v.dot && html`<span class=${'dot ' + ({ ok: 'run', info: 'busy', warn: 'wait', bad: 'bad' }[v.tone] || 'off')}></span>`}
      <span class="tick" key=${String(v.value)}>${fmtNum(v.value)}</span>${v.unit && html`<span class="u">${v.unit}</span>`}</div>
    ${v.caption && html`<div class="lc">${v.caption}</div>`}
  </div>`;
}

const shorten = (s) => (s.length > 18 ? `${s.slice(0, 9)}…${s.slice(-4)}` : s);

// The first item marked `qr` with a string value short enough for a QR code (versions 1-10 hold 213 bytes at M).
const QR_MAX = 200;
const qrItem = (d) => d.items?.find((it) => it.qr && typeof it.value === 'string' && it.value && new TextEncoder().encode(it.value).length <= QR_MAX);

function QrCode({ value, label }) {
  let m;
  try { m = qrMatrix(value); } catch { return null; }
  const n = m.length + 8;
  let path = '';
  m.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += `M${x + 4} ${y + 4}h1v1h-1z`; }));
  return html`<figure class="qr"><svg viewBox=${`0 0 ${n} ${n}`} shape-rendering="crispEdges" role="img" aria-label=${'QR code: ' + label}>
    <rect width=${n} height=${n} fill="#fff" /><path d=${path} fill="#000" /></svg><figcaption>Scan to send</figcaption></figure>`;
}

function KvBody({ d }) {
  const qr = qrItem(d);
  return html`<${Lead} v=${d.lead} />
    ${typeof d.text === 'string' && d.text && html`<p class="kv-text">${d.text}</p>`}
    ${d.items?.length > 0 && html`<dl class="kvs">${d.items.map((it) => html`<div class=${it.short || it.wrap || it === qr ? 'full' : ''}>
      <dt>${it.label}${it.tip && html`<${Tip} text=${it.tip} />`}</dt>
      <dd class=${(it.mono ? 'mono' : '') + (it.tone ? ' t-' + it.tone : '') + (it.wrap || it === qr ? ' wrap' : '')} title=${it.short ? it.value : undefined}>
        <span class="v">${it.short && !it.wrap ? shorten(it.value) : it.value}</span>
        ${it.copy && html`<button type="button" class="btn ghost sm icon cp" aria-label=${'Copy ' + it.label.toLowerCase()} onClick=${() => copyText(it.copy === true ? it.value : it.copy, it.label + ' copied')}><${Icon} name="copy" cls="ic-sm" /></button>`}
      </dd></div>`)}</dl>`}
    ${d.link && html`<div class="sf"><a class=${'btn sm' + (d.link.primary ? ' warn' : '')} href=${d.link.href} target="_blank" rel="noopener noreferrer">${d.link.label}<${Icon} name="external" cls="ic-sm" /></a></div>`}
    ${qr && html`<${QrCode} value=${qr.value} label=${qr.label} />`}`;
}

const STATUS_ICON = { ok: 'shieldCheck', bad: 'alert', warn: 'alert', info: 'shield' };

function PanelAction({ a, appSummary }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async (confirm) => {
    setBusy(true);
    const r = await callTool(appSummary.id, a.tool, a.args, confirm);
    setBusy(false);
    if (r) setConfirming(false);
  };
  if (confirming && !a.disabled) return html`<div class=${'confirm' + (a.money ? ' money' : '')} role="group" aria-label=${'Confirm ' + a.label}>
    <p>${a.money ? a.money.text : a.confirm}</p>
    <div class="row"><button class="btn ghost sm" onClick=${() => setConfirming(false)}>Cancel</button>
      <button class=${'btn sm ' + (a.money ? 'money' : 'danger')} data-autofocus disabled=${busy}
        onClick=${() => run(a.money ? { value: a.money.value, unit: a.money.unit } : true)}>${a.money ? `Confirm · ${a.money.value} ${a.money.unit}` : a.label}</button></div>
  </div>`;
  return html`<button class=${'btn sm' + (a.primary ? ' pri' : a.confirm ? ' ghost' : '')} disabled=${!!a.disabled || busy}
    onClick=${() => (a.money || a.confirm ? setConfirming(true) : run())}>${a.label}${a.money && html`<span class="amt">${a.money.value} ${a.money.unit}</span>`}</button>
    ${a.disabled && html`<span class="why">${a.disabled}</span>`}`;
}

function StatusBody({ d, appSummary }) {
  const a = d.action;
  const steps = d.steps || [];
  return html`<div class=${'lead' + (d.tone ? ' tone-' + d.tone : '')}>
      <div class="lv"><${Icon} name=${STATUS_ICON[d.tone] || 'shield'} cls="st-ic" /><span class="tick" key=${d.state}>${d.label}</span>
        ${d.sinceText && html`<span class="since">for ${d.sinceText}</span>`}</div>
    </div>
    ${d.facts ? html`<dl class="kvs">${d.facts.map((f) => html`<div><dt>${f.label}</dt><dd class="mono">${f.value}</dd></div>`)}</dl>`
      : d.text && html`<p class="st-text">${d.text}</p>`}
    ${steps.length > 0 && html`<ol class=${'stepper' + (d.off ? ' off t-' + d.tone : '')} style=${`--n:${steps.length}`} aria-label=${`Step ${d.step + 1} of ${steps.length}: ${d.label}`}>
      ${steps.map((s, i) => html`<li class=${i < d.step ? 'done' : i === d.step ? 'now' + (d.busy ? ' busy' : '') : ''}><i></i><span>${s}</span></li>`)}
    </ol>`}
    ${a && html`<div class="sf"><${PanelAction} key=${JSON.stringify(a)} a=${a} appSummary=${appSummary} /></div>`}`;
}

// ---------- checks: a row of areas with pass/fail and the last run ----------

const CHECK = {
  pass: { icon: 'check', word: 'Passed' }, fail: { icon: 'x', word: 'Failing' }, running: { icon: 'play', word: 'Running' },
  blocked: { icon: 'pause', word: 'Waiting' }, idle: { icon: 'dots', word: 'Not run' },
};

// The header counts only areas that ran: a waiting or not-run area has missions but no result yet.
const RAN = new Set(['pass', 'fail', 'running']);
function ChecksSummary({ items }) {
  const run = items.filter((i) => i.total && RAN.has(i.state));
  const passed = run.reduce((n, i) => n + (i.passed || 0), 0);
  const total = run.reduce((n, i) => n + i.total, 0);
  return html`<span class="faint" style="font-size:12px"><span class="mono">${passed}/${total}</span> passed today</span>`;
}

// Balanced rows for any number of areas: with at most `max` columns, use as few rows as possible and spread the
// cells evenly over them (7 areas: one row of 7, or 4 + 3; never 6 + 1). CSS container queries pick the tier
// (7, 4 or 2 columns at most) that fits the card's width, so the row never scrolls sideways.
const balanced = (n, max) => (n <= max ? n : Math.ceil(n / Math.ceil(n / max)));

function ChecksPanel({ p, appSummary }) {
  const items = p.data.items;
  const n = items.length;
  const cols = `--c7:${balanced(n, 7)};--c4:${balanced(n, 4)};--c2:${balanced(n, 2)}`;
  return html`<div class="ck-clip"><div class="checks" style=${cols}>${items.map((it) => {
    const c = CHECK[it.state] || CHECK.idle;
    const when = it.lastRun ? ago(it.lastRun) : it.state === 'idle' ? 'Not run yet' : it.state === 'blocked' ? 'Waiting' : '';
    const why = it.text && html`<span class=${'ck-why' + (it.tab && it.state === 'fail' ? ' as-link' : '')}>${it.text}${it.tab && it.state === 'fail' && html`<${Icon} name="arrow" cls="ic-sm" />`}</span>`;
    const body = html`
      <b class="ck-l">${it.label}</b>
      <span class="ck-m"><span class="ck-ic"><${Icon} name=${c.icon} cls="ic-sm" /></span>
        ${it.total ? html`<span class="ck-n mono">${it.passed || 0}/${it.total}</span>` : ''}
        ${when && html`<span class="ck-t">${when}</span>`}</span>
      ${why}`;
    const label = `${it.label}: ${c.word}${it.total ? `, ${it.passed || 0} of ${it.total}` : ''}${it.text ? '. ' + it.text : ''}${it.lastRun ? ', ' + ago(it.lastRun) : ''}${it.tip ? '. ' + it.tip : ''}`;
    return it.tab
      ? html`<a class=${'ck s-' + it.state} href=${hrefFor.app(appSummary.id, it.tab)} title=${it.tip || ''} aria-label=${label}>${body}</a>`
      : html`<div class=${'ck s-' + it.state} title=${it.tip || ''} aria-label=${label} role="group">${body}</div>`;
  })}</div></div>`;
}

function NumberPanel({ p }) {
  const d = p.data;
  return html`<section class=${'card tile' + (d.tone ? ' tone-' + d.tone : '')} aria-label=${p.title}>
    <div class="l">${p.title}${d.tip && html`<${Tip} text=${d.tip} />`}</div>
    <div class="big"><span class="tick" key=${String(d.value)}>${fmtNum(d.value)}</span>${d.of != null && html`<span class="of">/ ${d.of}</span>`}${d.unit && html`<span class="u">${d.unit}</span>`}</div>
    ${d.ratio != null && html`<div class="bar" role="progressbar" aria-valuenow=${Math.round(d.ratio * 100)} aria-valuemin="0" aria-valuemax="100"><i style=${`width:${d.ratio * 100}%`}></i></div>`}
    ${d.trend ? html`<${Sparkline} values=${d.trend} />` : html`<div class="cap" title=${d.caption || ''}>${d.caption || ''}</div>`}
  </section>`;
}

function ChartPanel({ p }) {
  const s = p.data.series[0];
  return html`<${LineChart} points=${s.points} unit=${p.data.unit} label=${p.title} />`;
}

function cell(col, v) {
  if (col.format === 'pct') {
    const n = Number(v);
    return html`<span class=${n > 0 ? 'up' : n < 0 ? 'dn' : 'faint'}>${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%</span>`;
  }
  if (col.format === 'trust') {
    return html`<span class=${'tbars' + (v < 4 ? ' mid' : '')} role="img" aria-label=${`${v} of 5 peers agree`}>${[1, 2, 3, 4, 5].map((i) => html`<i class=${i <= v ? 'f' : ''}></i>`)}</span>`;
  }
  if (col.format === 'chip' && v && typeof v === 'object') return html`<${Chip} tone=${v.tone}>${v.text}<//>`;
  return v;
}

function TablePanel({ p }) {
  const { columns, rows: all } = p.data;
  const [shown, more] = useStep();
  const rows = all.slice(0, shown);
  if (!rows.length) return html`<p class="faint" style="padding:16px">${p.data.empty || 'Nothing here yet.'}</p>`;
  return html`<div style="overflow-x:auto"><table class="t">
    <thead><tr>${columns.map((c) => html`<th class=${c.align === 'end' ? 'end' : ''} scope="col">${c.label}${c.tip && html`<${Tip} text=${c.tip} pos="below" />`}</th>`)}</tr></thead>
    <tbody>${rows.map((r) => html`<tr>${columns.map((c, i) => html`<td class=${[c.align === 'end' ? 'end' : '', c.format === 'mono' || c.format === 'pct' ? 'mono' : ''].join(' ')}>${i === 0 && c.format !== 'mono' ? html`<b>${cell(c, r[c.key])}</b>` : cell(c, r[c.key])}</td>`)}</tr>`)}</tbody>
  </table></div><${ShowMore} shown=${shown} sent=${all.length} total=${p.data.rowsTotal} more=${more} />`;
}

function ListPanel({ p, appSummary }) {
  const [open, setOpen] = useState(null);
  const [shown, more] = useStep();
  const all = p.data.items || [];
  const items = all.slice(0, shown);
  if (!items.length) return html`<p class="faint" style="padding:16px">${p.data.empty || 'Nothing here yet.'}</p>`;
  return html`<div class="rows">
    ${items.map((it, i) => {
      const expandable = !!(it.detail || it.actions);
      const isOpen = open === i;
      const row = html`<div class=${'row-i' + (expandable ? ' click' : '')} role=${expandable ? 'button' : undefined} tabindex=${expandable ? 0 : undefined}
          aria-expanded=${expandable ? String(isOpen) : undefined}
          onClick=${() => expandable && setOpen(isOpen ? null : i)}
          onKeyDown=${(e) => expandable && (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setOpen(isOpen ? null : i))}>
        <span class=${'sev ' + (it.tone || '')}></span>
        <div class="m"><b>${it.title}</b><span>${it.text}</span></div>
        <span style="display:flex;gap:8px;align-items:center">${it.badge && html`<${Chip} tone=${it.tone}>${it.badge}<//>`}${expandable && html`<${Icon} name="chev" cls="ic-sm chev" />`}</span>
      </div>`;
      if (!expandable) return row;
      return html`<div class="row-x">${row}
        ${isOpen && html`<div class="detail">
          ${it.detail?.text && html`<p>${it.detail.text}</p>`}
          ${it.detail?.code && html`<pre class="code">${it.detail.code}</pre>`}
          ${it.actions && html`<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            ${it.actions.map((a) => html`<${PanelAction} key=${JSON.stringify(a)} a=${a} appSummary=${appSummary} />
              ${a.tip && html`<${Tip} text=${a.tip} />`}`)}
            ${it.detail?.note && html`<span class="faint" style="font-size:12.5px;margin-left:auto">${it.detail.note}</span>`}
          </div>`}
        </div>`}
      </div>`;
    })}
    <${ShowMore} shown=${shown} sent=${all.length} total=${p.data.itemsTotal} more=${more} />
    ${p.data.more > 0 && html`<div class="more">${p.data.more} more queued</div>`}
  </div>`;
}

function TimelinePanel({ p }) {
  const [shown, more] = useStep();
  return html`<${Timeline} items=${p.data.items.slice(0, shown)} compact bare />
    <${ShowMore} shown=${shown} sent=${p.data.items.length} total=${p.data.itemsTotal} more=${more} />`;
}

function FormPanel({ p, appSummary }) {
  const d = p.data;
  const [vals, setVals] = useState(() => Object.fromEntries(d.fields.map((f) => {
    const fallback = f.type === 'select' ? f.options?.[0] : undefined;
    return [f.name, f.value ?? fallback ?? ''];
  })));
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [sent, setSent] = useState(null); // the inbox request this form queued: its next step shows under the button
  const money = d.submit.to === 'tool' && d.submit.money;
  const fill = (t) => t.replace(/\{(\w+)\}/g, (_, k) => String(vals[k]));
  const runTool = async () => {
    setBusy(true);
    const args = Object.fromEntries(d.fields.map((f) => [f.name, f.type === 'number' ? Number(vals[f.name]) : vals[f.name]]));
    const r = await callTool(appSummary.id, d.submit.tool, args, money ? { value: String(vals[money.field]), unit: money.unit } : undefined);
    setBusy(false);
    if (r) setConfirming(false);
  };
  const submit = async (e) => {
    e.preventDefault();
    if (money) { setConfirming(true); return; }
    if (d.submit.to === 'tool') { await runTool(); return; }
    setBusy(true);
    const text = d.submit.template.replace(/\{(\w+)\}/g, (_, k) => String(vals[k]).toLowerCase());
    const id = await askAgent(text, appSummary.id, undefined, { inline: true, noAgentSheet: true });
    if (typeof id === 'string') setSent(id);
    setBusy(false);
  };
  const m = d.meter;
  return html`<form class=${'card-b form' + (d.layout === 'row' ? ' frow' : '')} onSubmit=${submit}>
    ${m && html`<div class="meter">
      <div class="ml">${m.label}</div>
      <div class="mv"><span class="num">${m.value}</span>${m.caption && html`<span class="faint">${m.caption}</span>`}</div>
      <div class="bar" role="progressbar" aria-label=${m.label} aria-valuenow=${Math.round(m.ratio * 100)} aria-valuemin="0" aria-valuemax="100"><i style=${`width:${m.ratio * 100}%`}></i></div>
    </div>`}
    ${d.fields.map((f) => html`<div class="field">
      <label for=${'f-' + f.name}>${f.label}</label>
      ${f.type === 'select'
        ? html`<select id=${'f-' + f.name} class="select" value=${vals[f.name]} onChange=${(e) => setVals({ ...vals, [f.name]: e.target.value })}>${(f.options ?? []).map((o) => html`<option>${o}</option>`)}</select>`
        : html`<input id=${'f-' + f.name} class="input" type=${f.type || 'text'} value=${vals[f.name]} onInput=${(e) => setVals({ ...vals, [f.name]: e.target.value })} />`}
    </div>`)}
    ${confirming && money
      ? html`<div class="confirm money" role="group" aria-label=${'Confirm ' + d.submit.label}>
          <p>${fill(money.text || 'This spends {' + money.field + '} ' + money.unit + '.')}</p>
          <div class="row"><button class="btn ghost sm" type="button" onClick=${() => setConfirming(false)}>Cancel</button>
            <button class="btn sm money" type="button" data-autofocus disabled=${busy} onClick=${runTool}>Confirm · ${vals[money.field]} ${money.unit}</button></div>
        </div>`
      : html`<div class="fsub"><button class="btn" type="submit" disabled=${busy}><${Icon} name="send" cls="ic-sm" />${d.submit.label}</button></div>`}
    ${sent && html`<div class="fnext"><${RequestStatus} id=${sent} /></div>`}
  </form>`;
}
