// AgentHub 0.2.43: alerts from apps, Telegram delivery, paired computers ("Computers") and optional app features.
import { html, useEffect, useState } from '../lib/html.js';
import { toast, useStore } from '../lib/store.js';
import { api } from '../lib/api.js';
import { hrefFor } from '../lib/router.js';
import { qrMatrix } from '../lib/qr.js';
import { ago, plural } from '../lib/format.js';
import { Chip, Icon, Seg, Toggle, copyText } from './ui.js';

function useJson(path, deps = []) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = async () => {
    try { setData(await api.get(path)); setError(null); } catch (e) { setError(e); }
  };
  useEffect(() => { load(); }, deps);
  return [data, load, error];
}

const run = async (work, ok) => {
  try { const result = await work(); if (ok) toast(ok); return result; }
  catch (e) { toast(e.message, { error: true }); return null; }
};

function Qr({ value, label }) {
  let m;
  try { m = qrMatrix(value); } catch { return null; }
  const n = m.length + 8;
  let path = '';
  m.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += `M${x + 4} ${y + 4}h1v1h-1z`; }));
  return html`<figure class="qr"><svg viewBox=${`0 0 ${n} ${n}`} shape-rendering="crispEdges" role="img" aria-label=${'QR code: ' + label}>
    <rect width=${n} height=${n} fill="#fff" /><path d=${path} fill="#000" /></svg><figcaption>${label}</figcaption></figure>`;
}

// ---------- System notifications (Settings) ----------
export function SystemNotifyCard() {
  const tick = useStore((s) => s.tick?.['system-notify']);
  const [sys, load] = useJson('/api/system-notify', [tick]);
  if (!sys || !sys.available) return null;
  const set = (patch) => run(() => api.post('/api/system-notify', patch)).then((r) => r && load());
  return html`<div class="card" id="system-notify">
    <div class="card-h"><h2>Alerts on this computer</h2>${sys.enabled ? html`<${Chip} tone="ok" icon="check">On<//>` : html`<${Chip}>Off<//>`}</div>
    <div class="set">
      <div class="set-row"><div><div class="l">System notifications</div><div class="d">Alerts from your apps also pop up as notifications on this computer.</div></div>
        <div class="ctl"><${Toggle} label="System notifications" checked=${sys.enabled} onChange=${(v) => set({ enabled: v })} /></div></div>
      ${sys.enabled && html`
        <div class="set-row"><div><div class="l">What to show</div><div class="d">Danger only is quiet; warnings add things like low disk space.</div></div>
          <div class="ctl"><${Seg} label="What to show" value=${sys.minLevel} onChange=${(v) => set({ minLevel: v })}
            options=${[{ value: 'alarm', label: 'Danger only' }, { value: 'warn', label: 'Danger and warnings' }]} /></div></div>
        <div class="set-row"><div><div class="l">Test</div><div class="d">If nothing appears, allow notifications for Script Editor (macOS) or PowerShell (Windows) in your system settings.</div></div>
          <div class="ctl"><button class="btn sm" onClick=${() => run(() => api.post('/api/system-notify/test'), 'Test notification sent')}>Send a test</button></div></div>`}
    </div></div>`;
}

// ---------- Telegram (Settings) ----------
export function TelegramCard() {
  const apps = useStore((s) => s.hub?.apps) || [];
  const tick = useStore((s) => s.tick?.telegram);
  const [tg, load] = useJson('/api/telegram', [tick]);
  const [pairing, setPairing] = useState(null);
  useEffect(() => {
    if (!pairing || tg?.paired) return undefined;
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
  }, [pairing, tg?.paired]);
  useEffect(() => { if (tg?.paired) setPairing(null); }, [tg?.paired]);
  if (!tg) return null;
  if (!tg.available) return html`<div class="card set" id="telegram"><div class="set-row"><div><div class="l">Telegram alerts</div>
    <div class="d">Turned off on this hub (AGENT_HUB_NOTIFY=off).</div></div><div class="ctl"></div></div></div>`;
  const connect = async () => { const p = await run(() => api.post('/api/telegram/pair')); if (p) setPairing(p); };
  const set = (patch) => run(() => api.post('/api/telegram', patch)).then((r) => r && load());
  const snoozed = tg.snoozedUntil && Date.parse(tg.snoozedUntil) > Date.now();
  return html`<div class="card" id="telegram">
    <div class="card-h"><h2>Alerts on your phone</h2>
      ${tg.paired ? html`<${Chip} tone="ok" icon="check">Telegram connected<//>` : html`<${Chip}>Off<//>`}</div>
    <div class="set">
      ${!tg.paired && !pairing && html`<div class="set-row"><div><div class="l">Telegram</div>
        <div class="d">Your apps can warn you on your phone, for example when a disk is almost full or Kempt finds a real danger. Messages go through AgentHub's shared Telegram bot and say only the app and a short title, never file names or details.</div></div>
        <div class="ctl"><button class="btn sm primary" onClick=${connect}>Connect Telegram</button></div></div>`}
      ${!tg.paired && pairing && html`<div class="set-row tg-pair"><div><div class="l">Open this link on your phone</div>
        <div class="d">Telegram opens the AgentHub bot. Press Start and this page updates by itself. The link works once, for 15 minutes.</div>
        <div class="row" style="gap:8px;margin-top:8px"><a class="btn sm primary" href=${pairing.link} target="_blank" rel="noopener">Open Telegram<${Icon} name="external" cls="ic-sm" /></a>
          <button class="btn sm" onClick=${() => copyText(pairing.link, 'Link copied')}><${Icon} name="copy" cls="ic-sm" />Copy link</button>
          <button class="btn sm ghost" onClick=${() => setPairing(null)}>Cancel</button></div></div>
        <div class="ctl"><${Qr} value=${pairing.link} label="Scan with your phone" /></div></div>`}
      ${tg.paired && html`
        <div class="set-row"><div><div class="l">Connected</div><div class="d">${tg.label || 'Telegram'}${snoozed ? ' · quiet until ' + new Date(tg.snoozedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}</div></div>
          <div class="ctl row" style="gap:8px"><button class="btn sm" onClick=${() => run(() => api.post('/api/telegram/test'), 'Test alert sent')}>Send a test</button>
            <button class="btn sm danger" onClick=${() => run(() => api.post('/api/telegram/unpair'), 'Telegram disconnected').then(load)}>Disconnect</button></div></div>
        <div class="set-row"><div><div class="l">What to send</div><div class="d">Danger only is quiet; warnings add things like low disk space.</div></div>
          <div class="ctl"><${Seg} label="What to send" value=${tg.minLevel} onChange=${(v) => set({ minLevel: v })}
            options=${[{ value: 'alarm', label: 'Danger only' }, { value: 'warn', label: 'Danger and warnings' }]} /></div></div>
        <div class="set-row"><div><div class="l">Quiet for a while</div><div class="d">The buttons under each Telegram alert do the same.</div></div>
          <div class="ctl"><${Seg} label="Quiet" value=${snoozed ? 'on' : 0} onChange=${(v) => set({ snoozeHours: v === 'on' ? 0 : v })}
            options=${[{ value: 0, label: 'Off' }, { value: 1, label: '1 h' }, { value: 8, label: '8 h' }, { value: 24, label: '1 day' }]} /></div></div>
        ${apps.length > 0 && html`<div class="set-row"><div><div class="l">Apps</div><div class="d">Which apps may send to Telegram.</div>
          <div class="tg-apps">${apps.map((a) => html`<label class="row" style="gap:8px;margin-top:6px"><${Toggle} label=${a.name} checked=${tg.apps?.[a.id] !== false}
            onChange=${(v) => set({ apps: { [a.id]: v } })} /> ${a.name}</label>`)}</div></div><div class="ctl"></div></div>`}
        ${tg.muted?.length > 0 && html`<div class="set-row"><div><div class="l">Muted alerts</div><div class="d">${plural(tg.muted.length, 'alert')} muted from Telegram.</div></div>
          <div class="ctl"><button class="btn sm" onClick=${() => set({ unmuteAll: true })}>Unmute all</button></div></div>`}`}
    </div></div>`;
}

// ---------- Alerts (Home) ----------
export function AlertsStrip() {
  const tick = useStore((s) => s.tick?.alerts);
  const apps = useStore((s) => s.hub?.apps) || [];
  const [data, load] = useJson('/api/alerts', [tick]);
  const list = data?.alerts || [];
  if (!list.length) return null;
  const name = (id) => apps.find((a) => a.id === id)?.name || id;
  return html`<div class="card alerts" aria-label="Alerts">
    <div class="card-h"><h2>Alerts</h2><a class="link" style="margin-left:auto" href=${hrefFor.settings() + '?section=telegram'}>Phone alerts</a></div>
    ${list.slice(0, 6).map((a) => html`<div class=${'alert-row ' + a.level}>
      <span class=${'dot ' + (a.level === 'alarm' ? 'bad' : 'warn')}></span>
      <div class="t"><b>${a.title}</b><small>${name(a.appId)} · ${ago(a.updatedAt)}${a.text ? ' · ' + a.text : ''}</small></div>
      <a class="btn sm" href=${hrefFor.app(a.appId)}>Open</a>
      <button class="btn sm ghost" aria-label="Dismiss" onClick=${() => run(() => api.post('/api/alerts/' + a.id + '/dismiss')).then(load)}><${Icon} name="x" cls="ic-sm" /></button>
    </div>`)}
  </div>`;
}

// ---------- Computers ----------
const OS = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };
export function ComputersView() {
  const tick = useStore((s) => s.tick?.machines);
  const local = useStore((s) => s.hub?.apps) || [];
  const appName = (id) => local.find((a) => a.id === id)?.name || id.replace(/^intercom-/, '').replace(/^./, (c) => c.toUpperCase());
  const [m, load] = useJson('/api/machines', [tick]);
  const [invite, setInvite] = useState(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  if (!m) return html`<section class="view"><header class="vh"><div><h1>Computers</h1></div></header></section>`;
  const stale = (iso) => !iso || Date.now() - Date.parse(iso) > 3 * 3_600_000;
  const doInvite = async () => { setBusy(true); const r = await run(() => api.post('/api/machines/invite')); setBusy(false); if (r) { setInvite(r); load(); } };
  const doJoin = async () => { setBusy(true); const r = await run(() => api.post('/api/machines/join', { code }), 'Paired'); setBusy(false); if (r) { setCode(''); load(); } };
  return html`<section class="view" aria-labelledby="h-comp">
    <header class="vh"><div><h1 id="h-comp">Computers</h1><p class="sub">Apps like Kempt on your other computers report here: health, disks, alerts. Each computer runs its own AgentHub.</p></div></header>
    <div class="card">
      <div class="card-h"><h2>This computer</h2><${Chip}>${OS[m.self.os] || m.self.os}<//></div>
      <div class="set"><div class="set-row"><div><div class="l">${m.self.name}</div><div class="d">The name other computers see.</div></div>
        <div class="ctl"><button class="btn sm" onClick=${async () => { const n = prompt('Name for this computer', m.self.name); if (n) { await run(() => api.post('/api/machines/rename', { name: n }), 'Renamed'); load(); } }}>Rename</button></div></div></div>
    </div>
    ${m.machines.length > 0 && html`<div class="card"><div class="card-h"><h2>Paired computers</h2><span class="faint">${plural(m.machines.length, 'computer')}</span></div>
      <div class="set">${m.machines.map((c) => html`<div class="set-row"><div><div class="l">${c.name || c.id}</div>
        <div class="d">${OS[c.os] || c.os || ''} · ${c.lastSeen ? 'last seen ' + ago(c.lastSeen) : 'not seen yet'}${c.apps?.length ? ' · ' + c.apps.map(appName).join(', ') : ''}</div></div>
        <div class="ctl">${stale(c.lastSeen) ? html`<${Chip} tone="warn">Not seen for a while<//>` : html`<${Chip} tone="ok">Online<//>`}</div></div>`)}</div></div>`}
    <div class="card"><div class="card-h"><h2>Add a computer</h2></div>
      <ol class="steps">
        <li>Install AgentHub on the other computer and add the same apps there (for example Kempt).</li>
        <li>Here: <button class="btn sm primary" disabled=${busy} onClick=${doInvite}>Show a pairing code</button></li>
        <li>There: open Computers in AgentHub and enter the code.</li>
      </ol>
      ${invite && html`<div class="pair-code"><span class="mono big">${invite.code}</span><small>Works once, for 15 minutes.</small>
        <button class="btn sm" onClick=${() => copyText(invite.code, 'Code copied')}><${Icon} name="copy" cls="ic-sm" />Copy</button></div>`}
      <div class="join-code"><div class="l">Got a code from another computer?</div><div class="d">Enter it here to join that computer's group.</div>
        <div class="row" style="gap:8px;margin-top:8px"><input class="input mono" aria-label="Pairing code" placeholder="ABCD-EF23" value=${code} onInput=${(e) => setCode(e.target.value)} maxlength="12" style="width:150px" />
          <button class="btn sm" disabled=${busy || code.replace(/[^A-Za-z0-9]/g, '').length !== 8} onClick=${doJoin}>Pair</button></div></div>
      <p class="faint" style="font-size:12.5px;padding:0 16px 14px;margin:0">Summaries travel through the AgentHub relay, encrypted end to end with a key only your paired computers hold. They carry counts, disk space and alert titles, never files or findings.</p>
    </div>
    ${m.paired && html`<div class="card set"><div class="set-row"><div><div class="l">Leave the group</div><div class="d">This computer stops sharing and forgets the others.</div></div>
      <div class="ctl"><button class="btn sm danger" onClick=${async () => { if (confirm('Leave the group of paired computers?')) { await run(() => api.post('/api/machines/leave'), 'Left the group'); load(); } }}>Leave</button></div></div></div>`}
  </section>`;
}

// ---------- Optional features (app Settings tab) ----------
// A feature that works through the app's agent run: off = pick the agent that will run it; on = when it runs.
function FeatureRuns({ f, pick, agentName, onPick }) {
  const s = f.schedule;
  const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (!f.enabled) {
    return html`<div class="d row" style="gap:8px;margin-top:8px;align-items:center;flex-wrap:wrap"><span>Runs with</span>
      <${Seg} label="Agent" value=${pick} onChange=${onPick} options=${[{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }]} />
      <span>every 8 hours, first run when you turn it on.</span></div>`;
  }
  if (!s?.enabled) return html`<div class="d" style="margin-top:4px">No agent schedule is on, so it does not run. Turn on Keep it running below.</div>`;
  return html`<div class="d" style="margin-top:4px">Runs every ${s.everyHours} h with ${agentName[s.agent] || s.agent}${s.nextRun ? ' · next run ' + (Date.parse(s.nextRun) <= Date.now() ? 'now' : clock(s.nextRun)) : ''}.</div>`;
}

export function FeaturesCard({ h, onChanged }) {
  const features = h.features || [];
  const [busy, setBusy] = useState('');
  const [agents, setAgents] = useState({});
  if (!features.length) return null;
  const AGENT = { claude: 'Claude Code', codex: 'Codex' };
  const pickFor = (f) => agents[f.id] || f.schedule?.agent || 'claude';
  const toggle = async (f, enabled) => {
    setBusy(f.id);
    try {
      const r = await api.post(`/api/app/${h.id}/features/${f.id}`, { enabled, ...(f.runs && { agent: pickFor(f) }) });
      const loop = r.loop?.schedule === 'started' ? `; ${AGENT[r.loop.agent]} runs it every 8 hours, first run now`
        : r.loop?.schedule === 'stopped' ? '; its agent schedule is off' : '';
      toast(enabled ? `${f.title} is on${loop}${r.restarted ? '; ' + h.name + ' restarted' : ''}` : `${f.title} is off${loop}`);
      onChanged?.();
    } catch (e) { toast(e.message, { error: true }); }
    setBusy('');
  };
  return html`<div class="card" aria-label="Optional features">
    <div class="card-h"><h2>Optional features</h2></div>
    <div class="set">${features.map((f) => {
      const missing = f.requires.filter((r) => !r.installed);
      return html`<div class="set-row"><div><div class="l">${f.title}</div><div class="d">${f.description}</div>
        ${f.requires.length > 0 && html`<div class="d" style="margin-top:4px">Needs ${f.requires.map((r) => r.name).join(', ')}${missing.length ? '' : ' (installed)'}.${f.web ? ' Its scheduled agent run may search the web.' : ''}</div>`}
        ${f.runs && !missing.length && html`<${FeatureRuns} f=${f} pick=${pickFor(f)} agentName=${AGENT} onPick=${(agent) => setAgents({ ...agents, [f.id]: agent })} />`}
        ${missing.length > 0 && html`<div class="row" style="gap:8px;margin-top:8px">${missing.map((r) => html`<a class="btn sm primary" href=${hrefFor.library() + '?install=' + r.id}>Install ${r.name} first</a>`)}</div>`}</div>
        <div class="ctl"><${Toggle} label=${f.title} checked=${f.enabled} onChange=${(v) => (busy ? null : (missing.length && v ? toast(`Install ${missing[0].name} first`, { error: true }) : toggle(f, v)))} /></div></div>`;
    })}</div></div>`;
}
