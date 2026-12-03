import { html, useEffect, useState } from '../lib/html.js';
import { useStore, toast } from '../lib/store.js';
import { api } from '../lib/api.js';
import { ago, clock } from '../lib/format.js';
import { Icon, Tip, Toggle, Seg, Chip, copyText } from './ui.js';

// Apps that expose a `<prefix>_start` prompt can run continuously: copy the prompt into an agent now, or let AgentHub
// start the user's own Claude Code or Codex on a schedule with only this app's tools (src/agent-loop).
const AGENTS = [{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }];
const agentName = (a) => AGENTS.find((x) => x.value === a)?.label || a;
const EVERY = [1, 2, 4, 8, 12, 24];
const LIMITS = [10, 15, 20, 30, 45, 60, 90, 120];
const DEFAULTS = { agent: 'claude', everyHours: 4, maxMinutes: 45 };
const REASONS = {
  completed: ['ok', 'Finished'], failed: ['bad', 'Ended with an error'], stopped: ['', 'Stopped'],
  'timed-out': ['warn', 'Reached its time limit'], 'missing-cli': ['bad', 'Agent CLI not found'],
  'could-not-start': ['bad', 'Could not start'], 'prompt-unavailable': ['bad', 'App was not answering'],
  interrupted: ['warn', 'Interrupted'], 'hub-stopped': ['warn', 'AgentHub stopped'], 'app-changed': ['warn', 'App changed'],
};
const fitsLimit = (minutes, every) => minutes <= every * 60 - 10;
const minutesBetween = (a, b) => Math.max(1, Math.round((new Date(b) - new Date(a)) / 60000));
function when(iso) {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? clock(iso) : d.toLocaleDateString([], { weekday: 'short' }) + ' ' + clock(iso);
}

export function LoopCard({ h }) {
  const tick = useStore((s) => s.loopTick);
  const [info, setInfo] = useState(null);
  const [runs, setRuns] = useState([]);
  const [output, setOutput] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const next = await api.get(`/api/app/${h.id}/loop`);
      setInfo(next);
      if (next.available) {
        const hist = await api.get(`/api/app/${h.id}/loop/history?lines=${output === null ? 1 : 200}`);
        setRuns(hist.runs || []);
        if (output !== null) setOutput(hist.log || '');
      }
    } catch { setInfo(null); }
  };
  useEffect(() => { setInfo(null); setRuns([]); setOutput(null); }, [h.id]);
  useEffect(() => { load(); }, [h.id, tick, h.running]);

  if (!info?.available) return null;
  const s = info.schedule;
  const on = Boolean(s?.enabled);
  const running = info.running;
  const last = runs[0];

  const act = async (fn, ok) => {
    setBusy(true);
    try { await fn(); if (ok) toast(ok); } catch (e) { toast(e.message, { error: true }); }
    setBusy(false);
    load();
  };
  const save = (patch) => act(() => api.post(`/api/app/${h.id}/loop`, patch));
  const toggle = (v) => save(v ? (s ? { enabled: true } : { enabled: true, ...DEFAULTS }) : { enabled: false });
  const setEvery = (every) => save(fitsLimit(s.maxMinutes, every) ? { everyHours: every }
    : { everyHours: every, maxMinutes: LIMITS.filter((m) => fitsLimit(m, every)).at(-1) });
  const copyPrompt = () => act(async () => {
    const { start } = await api.get(`/api/app/${h.id}/prompts`);
    if (!start) throw new Error(`${h.name} has no start prompt right now.`);
    await copyText(start.text, 'Start prompt copied. Paste it into Claude Code or Codex.');
  });
  const showOutput = async () => {
    if (output !== null) { setOutput(null); return; }
    try { setOutput((await api.get(`/api/app/${h.id}/loop/history?lines=200`)).log || ''); } catch (e) { toast(e.message, { error: true }); }
  };

  const status = running ? html`Running now with ${agentName(running.agent)} since ${clock(running.startedAt)}.`
    : on ? html`Next run ${when(s.nextRun)} with ${agentName(s.agent)}, up to ${s.maxMinutes} min.`
    : `Starts ${s ? agentName(s.agent) : 'Claude Code or Codex'} on a schedule, with only ${h.name}'s tools.`;
  const [tone, label] = last ? REASONS[last.reason] || ['', last.reason] : [];

  return html`<div class="card loop" aria-label="Keep it running">
    <div class="card-h"><h2>Keep it running</h2>
      <${Tip} text=${`${h.name} has a start prompt for continuous work. Paste it into your agent, or let AgentHub start your own signed-in Claude Code or Codex on a schedule. Runs use only ${h.name}'s tools and happen while AgentHub is running.`} />
      <span class="end">${running ? html`<${Chip} tone="ok"><span class="dot run pulse"></span>Running<//>` : on ? html`<${Chip} tone="acc">On<//>` : null}</span>
    </div>
    <div class="set">
      <div class="set-row"><div><div class="l">Start prompt</div><div class="d">Paste it into Claude Code or Codex to start a session now.</div></div>
        <div class="ctl"><button class="btn sm" disabled=${busy} onClick=${copyPrompt}><${Icon} name="copy" cls="ic-sm" />Copy start prompt</button></div></div>
      <div class="set-row"><div><div class="l">Agent loop</div><div class="d">${status}</div></div>
        <div class="ctl"><${Toggle} label="Agent loop" checked=${on} onChange=${toggle} /></div></div>
      ${s && html`<div class="set-row loop-opts">
        <div class="loop-fields">
          <${Seg} label="Agent" value=${s.agent} onChange=${(agent) => save({ agent })} options=${AGENTS} />
          <label class="loop-field"><span>Every</span>
            <select class="select" value=${s.everyHours} onChange=${(e) => setEvery(Number(e.target.value))}>
              ${EVERY.map((n) => html`<option value=${n}>${n} h</option>`)}</select></label>
          <label class="loop-field"><span>Up to</span>
            <select class="select" value=${s.maxMinutes} onChange=${(e) => save({ maxMinutes: Number(e.target.value) })}>
              ${LIMITS.filter((m) => fitsLimit(m, s.everyHours)).map((m) => html`<option value=${m}>${m} min</option>`)}</select></label>
        </div>
        <div class="ctl">${running
          ? html`<button class="btn sm" disabled=${busy} onClick=${() => act(() => api.post(`/api/app/${h.id}/loop/stop`), 'Stopped')}><${Icon} name="stop" cls="ic-sm" />Stop run</button>`
          : html`<button class="btn sm" disabled=${busy} onClick=${() => act(() => api.post(`/api/app/${h.id}/loop/run`), 'Run started')}><${Icon} name="play" cls="ic-sm" />Run now</button>`}</div>
      </div>`}
      ${last && html`<div class="set-row"><div><div class="l">Last run <${Chip} tone=${tone}>${label}<//></div>
          <div class="d">${agentName(last.agent)} · ${ago(last.startedAt)} · ${minutesBetween(last.startedAt, last.endedAt)} min${runs.length > 1 ? ` · ${runs.length} runs kept` : ''}${last.reason === 'missing-cli' ? ` · Install ${agentName(last.agent)} and sign in, then restart AgentHub from that terminal.` : ''}</div></div>
        <div class="ctl"><button class="btn sm ghost" aria-expanded=${String(output !== null)} onClick=${showOutput}>${output !== null ? 'Hide output' : 'Show output'}</button></div></div>`}
      ${output !== null && html`<div class="logview loop-log" role="log" aria-label=${h.name + ' agent loop output'}>${output.trim()
        ? output.trimEnd().split('\n').map((l) => html`<div class="logline"><span class="msg">${l}</span></div>`)
        : html`<p class="faint" style="padding:0 16px">No output yet.</p>`}</div>`}
    </div>
  </div>`;
}
