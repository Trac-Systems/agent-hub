// Handing a request to the agent. The page queues it in the hub's inbox; the agent reads it when it gets a turn.
// Unless the hub can wake the agent (a push), the user has to tell it, so every place that queues a request shows
// the same next step: who does the work, the one line to tell the agent, which agents are connected, and where the
// request is. Without an agent the line is the request itself, to paste into a new chat.
import { html, useEffect, useState } from '../lib/html.js';
import { useStore, setState } from '../lib/store.js';
import { hrefFor } from '../lib/router.js';
import { closeHandoff, pasteLine, refreshConnect, refreshInbox, patchHandoff, forgetHandoff, removeRequest } from '../lib/actions.js';
import { INBOX_LINE, phaseOf, recordFor, stagingFor, visible, stateText, leadFor, canPush, agentLabel, kindOf, DONE_MS } from '../lib/handoff.js';
import { Icon, Copy, copyText } from './ui.js';
import { Sheet } from './sheets.js';

const AGENTS = 'Claude Code, Codex or Claude Desktop';

/** Re-render every `ms` while `on`: the push grace period and the "waiting 12 s" counters move with the clock. */
export function useNow(on = true, ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [on, ms]);
  return now;
}

function useHandoffState() {
  const hub = useStore((s) => s.hub);
  const inbox = useStore((s) => s.inbox);
  const inboxAt = useStore((s) => s.inboxAt);
  const handoffs = useStore((s) => s.handoffs);
  return { hub, inbox, inboxAt, handoffs };
}

const phaseFor = (entry, { hub, inbox, inboxAt }, now) => phaseOf(entry, {
  record: recordFor(entry.id, hub, inbox), listed: inboxAt > entry.at, agents: hub?.agents || [], staging: stagingFor(entry, hub), now,
});

/** One tracked request (by id, or the newest matching `match`) with its live phase. */
export function useRequest(id, match) {
  const st = useHandoffState();
  const entry = id ? st.handoffs.find((e) => e.id === id) : match ? st.handoffs.filter(match).pop() : undefined;
  const now = useNow(!!entry);
  return entry ? { entry, p: phaseFor(entry, st, now), now } : {};
}

const waited = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`;
};

function AgentsLine({ agents }) {
  if (!agents.length) return null;
  return html`<span class="nx-agents" title="Connected agents">${agents.map((a) => html`<span class="nx-ag" title=${canPush(a) ? `${agentLabel(a.name)} gets requests automatically` : `${agentLabel(a.name)} reads requests when you tell it to`}>
    <span class="dot run"></span>${agentLabel(a.name)}${canPush(a) && html`<small>auto</small>`}</span>`)}</span>`;
}

const ICON = { 'no-agent': 'agents', tell: 'send', sent: 'send', nudge: 'send', 'on-it': 'sparkle', done: 'check' };

/**
 * The next step for one request. `compact` drops the connect commands (the indicator and the panel forms).
 * Phases: no-agent → paste the request into a new chat; tell → tell the agent the inbox line; sent → pushed, wait;
 * nudge → pushed but not read after 20 s, tell it anyway; on-it → the agent has it; done.
 */
export function NextStep({ entry, p, now = Date.now(), compact = false }) {
  const agents = useStore((s) => s.hub?.agents || []);
  const kind = entry.kind || 'ask';
  const name = entry.name || entry.target;
  let title; let text;
  switch (p.phase) {
    case 'no-agent': title = 'Connect your agent, then paste this'; text = `${leadFor(kind)} No agent is connected yet: open ${AGENTS}, start a new chat and paste:`; break;
    case 'tell': title = 'Next: tell your agent'; text = `${leadFor(kind)} Tell it:`; break;
    case 'sent': title = `Sent to ${p.agent} automatically`; text = 'It should start in a moment. Nothing to do yet.'; break;
    case 'nudge': title = `Sent to ${p.agent}`; text = 'Not picked up yet. If your agent is idle, tell it:'; break;
    case 'on-it': title = 'Your agent is on it'; text = p.staging ? stateText(p, kind) + '.' : kind === 'ask' ? `${p.agent || 'It'} read your request.` : `${p.agent || 'It'} read your request and starts the ${kind}${name ? ' of ' + name : ''}.`; break;
    default: title = p.failed ? 'Stopped' : 'Done'; text = stateText(p, kind) === 'Done' ? 'Your agent handled this request.' : stateText(p, kind);
  }
  const line = p.phase === 'no-agent' ? entry.line || pasteLine(entry.text) : INBOX_LINE;
  const since = p.wait ? waited(now - entry.at) : '';
  return html`<section class=${'next ' + p.phase + (compact ? ' compact' : '')} aria-label="Next step">
    <div class="nx-h"><span class="nx-i" aria-hidden="true"><${Icon} name=${ICON[p.phase] || 'inbox'} /></span>
      <div class="nx-t" role="status" aria-live="polite"><b>${title}</b><span>${text}</span></div></div>
    ${p.tell && html`<div class="nx-line"><${Copy} text=${line} prompt label="Copy" /></div>`}
    ${p.phase === 'no-agent' && !compact && html`<details class="nx-more"><summary>Not connected yet?</summary>
      <p class="note"><${Icon} name="info" cls="ic-sm" /><span>Run the command for your agent once in a terminal, then restart the agent. This notices when it connects.</span></p>
      <${ConnectList} /></details>`}
    <div class="nx-f">
      ${p.phase === 'no-agent' ? html`<span class="nx-ag none"><span class="dot off"></span>No agent connected</span>` : html`<${AgentsLine} agents=${agents} />`}
      <span class="nx-s"><span class=${'dot ' + (p.phase === 'done' ? (p.failed ? 'bad' : 'run') : p.phase === 'on-it' || p.phase === 'sent' ? 'busy' : 'wait')}></span>
        ${p.phase === 'tell' || p.phase === 'no-agent' ? 'Waiting' : p.phase === 'nudge' ? 'Not read yet' : p.phase === 'sent' ? 'Delivered' : p.phase === 'on-it' ? 'Working' : title}${since && html` · <span class="num">${since}</span>`}</span>
    </div>
  </section>`;
}

/** The next step for a request this page queued, by id. Renders nothing once the request is gone and done. */
export function RequestStatus({ id, compact = true }) {
  const { entry, p, now } = useRequest(id);
  if (!entry) return null;
  return html`<${NextStep} entry=${entry} p=${p} now=${now} compact=${compact} />`;
}

// The connect command per agent, as the hub hands them out (src/connector).
export function ConnectList() {
  const connect = useStore((s) => s.connect);
  useEffect(() => { refreshConnect(); }, []);
  if (!connect.length) return null;
  return html`<div class="connect-list">${connect.map((c) => html`<div class="cl-row">
    <span class="cl-a">${c.agent}</span><${Copy} text=${c.command} label="Copy" />
  </div>`)}</div>`;
}

/**
 * A request queued with no agent connected (⌘K, panel forms): the line to paste, and the connect commands. When an
 * agent connects it says so and shows the inbox line until the agent has the request, then closes by itself.
 */
export function NoAgentSheet() {
  const handoff = useStore((s) => s.handoff);
  const agents = useStore((s) => s.hub?.agents || []);
  const { entry, p, now } = useRequest(handoff?.id || '-');
  const [connected, setConnected] = useState(null);
  useEffect(() => { if (!handoff) setConnected(null); }, [handoff]);
  useEffect(() => {
    if (!handoff || !agents.length || connected) return;
    setConnected(agentLabel(agents[0].name));
  }, [handoff, agents.length]);
  const settled = !!connected && (!entry || p.phase === 'on-it' || p.phase === 'done');
  useEffect(() => {
    if (!settled) return;
    const t = setTimeout(closeHandoff, 2400);
    return () => clearTimeout(t);
  }, [settled]);
  if (!handoff) return null;

  if (connected) {
    return html`<${Sheet} label="Agent connected" onClose=${closeHandoff} cls="handoff">
      <div class=${'sheet-b' + (settled ? ' ho-done' : '')} role="status">
        <span class="ho-ok"><${Icon} name="check" /></span>
        <h2>Agent connected</h2>
        ${settled ? html`<p class="muted">${p?.phase === 'on-it' || p?.phase === 'done' ? `${p.agent || connected} has your request.` : `${connected} is connected.`}</p>`
          : html`<p class="muted">${connected} is connected. If you pasted the line, it is already on it.</p>
            <${NextStep} entry=${entry} p=${p} now=${now} compact />`}
      </div>
      ${!settled && html`<div class="sheet-f"><span class="end"><button class="btn sm" onClick=${closeHandoff}>Done</button></span></div>`}
    <//>`;
  }

  return html`<${Sheet} label="No agent connected" onClose=${closeHandoff} cls="handoff">
    <div class="sheet-h"><span class="ho-av"><${Icon} name="agents" /><span class="dot off"></span></span>
      <div><h2>No agent connected</h2><div class="sub"><${Icon} name="inbox" cls="ic-sm" /><span>Your request waits in the inbox</span></div></div>
      <button class="btn ghost icon x" aria-label="Close" onClick=${closeHandoff}><${Icon} name="x" /></button></div>
    <div class="sheet-b">
      <section class="next no-agent stack-sm" aria-labelledby="ho-paste">
        <div class="nx-h"><span class="nx-i" aria-hidden="true"><${Icon} name="agents" /></span>
          <div class="nx-t"><b id="ho-paste">Next: paste this into your agent</b><span>Your agent takes it from here. Open ${AGENTS}, start a new chat and paste this line:</span></div></div>
        <div class="nx-line"><${Copy} text=${handoff.line} prompt label="Copy" /></div>
      </section>
      <section class="ho-connect stack-sm" aria-labelledby="ho-nc">
        <div class="sec-title" id="ho-nc">Not connected yet?</div>
        <p class="note"><${Icon} name="info" cls="ic-sm" /><span>Run the command for your agent once in a terminal, then restart the agent. This sheet notices when it connects.</span></p>
        <${ConnectList} />
      </section>
    </div>
    <div class="sheet-f">
      <span class="ho-wait"><span class="dot off"></span>Waiting for an agent…</span>
      <span class="end"><a class="btn ghost sm" href=${hrefFor.agents()} onClick=${closeHandoff}>Agents</a><button class="btn sm" onClick=${closeHandoff}>Done</button></span>
    </div>
  <//>`;
}

// Pending inbox requests with their paste lines: one small button per request.
export function PasteLines({ items, max = 3 }) {
  return html`<div class="paste-lines">${items.slice(0, max).map((r) => {
    const line = r.line || pasteLine(r.text);
    return html`<button type="button" class="paste-line" title=${line} aria-label=${'Copy: ' + line}
      onClick=${() => copyText(line, 'Line copied. Paste it into a new agent chat.')}>
      <span>${line}</span><${Icon} name="copy" cls="ic-sm" /></button>`;
  })}</div>`;
}

/** Every request the user should know about: what waits in the hub, plus what this page queued and is still settling. */
export function useRequests() {
  const st = useHandoffState();
  const pending = st.inbox.map((r) => {
    const tracked = st.handoffs.find((e) => e.id === r.id);
    return tracked || { id: r.id, at: Date.parse(r.at) || Date.now(), text: r.text, line: pasteLine(r.text), appId: r.appId, ...kindOf(r.text), untracked: true };
  });
  const extra = st.handoffs.filter((e) => !pending.some((x) => x.id === e.id));
  const all = [...pending, ...extra];
  const now = useNow(all.length > 0);
  const rows = all.map((entry) => ({ entry, p: phaseFor(entry, st, now) }));
  return { rows, now };
}

/**
 * The global indicator: bottom right, over every view, until each request is with the agent. Collapsed it is one
 * line with the copy button; expanded it lists the requests and their state. It also stamps when a request reached
 * the agent, so it can let go of it a little later.
 */
export function HandoffDock() {
  const open = useStore((s) => s.dockOpen);
  const route = useStore((s) => s.route);
  const overlay = useStore((s) => s.overlay);
  const sheet = useStore((s) => s.handoff);
  const { rows, now } = useRequests();

  useEffect(() => {
    for (const { entry, p } of rows) {
      if (entry.untracked) continue;
      if ((p.phase === 'on-it') && !entry.onItAt) patchHandoff(entry.id, { onItAt: now });
      else if (p.phase === 'done' && !entry.doneAt) patchHandoff(entry.id, { doneAt: now });
      else if (p.phase === 'done' && now - entry.doneAt > DONE_MS * 10) forgetHandoff(entry.id);
    }
  });

  // State events can arrive coalesced, so a request the agent took may never change the inbox count the page saw.
  // While one of ours waits, read the inbox every few seconds too (local and small).
  const polling = rows.some(({ entry, p }) => !entry.untracked && p.wait);
  useEffect(() => {
    if (!polling) return;
    const t = setInterval(refreshInbox, 3000);
    return () => clearInterval(t);
  }, [polling]);

  const shown = rows.filter(({ entry, p }) => visible(entry, p, now));
  if (!shown.length || route.name === 'agents' || sheet || overlay?.type === 'install' || overlay?.type === 'update') return null;
  const waiting = shown.filter(({ p }) => p.wait);
  const tell = shown.find(({ p }) => p.tell);
  const noAgent = shown.some(({ p }) => p.phase === 'no-agent');
  const sent = shown.find(({ p }) => p.phase === 'sent');
  const lead = waiting.length ? (noAgent ? 'No agent connected' : tell ? 'Tell your agent' : `Sent to ${sent.p.agent}`) : shown.some(({ p }) => p.phase === 'on-it') ? 'Your agent is on it' : 'Done';
  const tone = !waiting.length ? (shown.some(({ p }) => p.phase === 'on-it') ? 'busy' : 'run') : tell ? 'wait' : 'busy';
  const toggle = () => setState({ dockOpen: !open });

  return html`<aside class=${'dock' + (open ? ' open' : '')} aria-label="Requests for your agent">
    <div class="dock-bar">
      <button type="button" class="dock-sum" aria-expanded=${String(!!open)} onClick=${toggle}>
        <span class=${'dot ' + tone}></span>
        <span class="dock-l"><b>${lead}</b>${tell && !noAgent && !open ? html`<span>: <q>${INBOX_LINE}</q></span>` : waiting.length > 1 ? html`<span> · ${waiting.length} requests</span>` : ''}</span>
        <${Icon} name="chev" cls="ic-sm dock-chev" />
      </button>
      ${tell && !noAgent && !open && html`<button type="button" class="btn sm dock-copy" onClick=${() => copyText(INBOX_LINE, 'Copied. Paste it to your agent.')} aria-label=${'Copy: ' + INBOX_LINE}><${Icon} name="copy" cls="ic-sm" />Copy</button>`}
    </div>
    ${open && html`<div class="dock-b">
      ${shown.length === 1 ? html`<${NextStep} entry=${shown[0].entry} p=${shown[0].p} now=${now} compact />` : html`
        ${tell && !noAgent && html`<div class="nx-line"><p class="nx-lead">Your agent does the work. Tell it:</p><${Copy} text=${INBOX_LINE} prompt label="Copy" /></div>`}
        ${noAgent && html`<div class="nx-line"><p class="nx-lead">No agent is connected. Paste a line into a new chat with your agent:</p>
          <${PasteLines} items=${shown.filter(({ p }) => p.phase === 'no-agent').map(({ entry }) => entry)} /></div>`}
        <ul class="dock-list">${shown.map(({ entry, p }) => html`<li>
          <span class=${'dot ' + (p.phase === 'done' ? (p.failed ? 'bad' : 'run') : p.tell ? 'wait' : 'busy')}></span>
          <span class="dl-m"><b title=${entry.text}>${entry.text}</b><span>${stateText(p, entry.kind)}</span></span>
          ${p.wait && html`<button class="btn sm ghost" onClick=${() => removeRequest(entry.id)} aria-label=${'Remove request: ' + entry.text}>Remove</button>`}
        </li>`)}</ul>`}
      <div class="dock-f"><a class="link" href=${hrefFor.agents()}>${noAgent ? 'Connect an agent' : 'All requests'}</a>
        ${shown.length === 1 && shown[0].p.wait && html`<button class="link" onClick=${() => removeRequest(shown[0].entry.id)}>Remove request</button>`}</div>
    </div>`}
  </aside>`;
}

/**
 * A button that opens an install or update sheet. While a request for it waits for the agent it says so, so the
 * card the user clicked shows that the next move is the agent's (the sheet has the line to tell it).
 */
export function RequestButton({ kind, target, cls = 'btn sm', onClick, children }) {
  const { entry, p } = useRequest(null, (e) => e.kind === kind && e.target === target);
  if (!entry || !p.wait) return html`<button class=${cls} onClick=${onClick}>${children}</button>`;
  const label = p.phase === 'sent' ? 'Sent to your agent' : p.phase === 'no-agent' ? 'Waiting for an agent' : 'Waiting for your agent';
  return html`<button class=${cls + ' waiting'} onClick=${onClick} title=${stateText(p, kind)}><span class=${'dot ' + (p.phase === 'sent' ? 'busy' : 'wait')}></span>${label}</button>`;
}
