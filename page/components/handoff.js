// No agent connected: the request is queued, and the user gets the one line to paste into their agent.
import { html, useEffect, useState } from '../lib/html.js';
import { useStore } from '../lib/store.js';
import { hrefFor } from '../lib/router.js';
import { closeHandoff, pasteLine, refreshConnect } from '../lib/actions.js';
import { Icon, Copy, copyText } from './ui.js';
import { Sheet } from './sheets.js';

const AGENTS = 'Claude Code, Codex or Claude Desktop';

// The connect command per agent, as the hub hands them out (src/connector).
export function ConnectList() {
  const connect = useStore((s) => s.connect);
  useEffect(() => { refreshConnect(); }, []);
  if (!connect.length) return null;
  return html`<div class="connect-list">${connect.map((c) => html`<div class="cl-row">
    <span class="cl-a">${c.agent}</span><${Copy} text=${c.command} label="Copy" />
  </div>`)}</div>`;
}

export function NoAgentSheet() {
  const handoff = useStore((s) => s.handoff);
  const agents = useStore((s) => s.hub?.agents || []);
  const [connected, setConnected] = useState(null);
  useEffect(() => { if (!handoff) setConnected(null); }, [handoff]);
  useEffect(() => {
    if (!handoff || !agents.length || connected) return;
    setConnected(agents[0].name);
  }, [handoff, agents.length]);
  useEffect(() => {
    if (!connected) return;
    const t = setTimeout(closeHandoff, 2400);
    return () => clearTimeout(t);
  }, [connected]);
  if (!handoff) return null;

  if (connected) {
    return html`<${Sheet} label="Agent connected" onClose=${closeHandoff} cls="handoff">
      <div class="sheet-b ho-done" role="status">
        <span class="ho-ok"><${Icon} name="check" /></span>
        <h2>Agent connected</h2>
        <p class="muted">${connected} picks up your request at its next turn.</p>
      </div>
    <//>`;
  }

  return html`<${Sheet} label="No agent connected" onClose=${closeHandoff} cls="handoff">
    <div class="sheet-h"><span class="ho-av"><${Icon} name="agents" /><span class="dot off"></span></span>
      <div><h2>No agent connected</h2><div class="sub"><${Icon} name="inbox" cls="ic-sm" /><span>Your request waits in the inbox</span></div></div>
      <button class="btn ghost icon x" aria-label="Close" onClick=${closeHandoff}><${Icon} name="x" /></button></div>
    <div class="sheet-b">
      <section class="stack-sm" aria-labelledby="ho-paste">
        <p id="ho-paste" class="ho-lead">Open your agent (${AGENTS}), start a new chat and paste this line:</p>
        <${Copy} text=${handoff.line} prompt label="Copy" />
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

// Pending inbox requests with their paste lines: one small button per request (sidebar).
export function PasteLines({ items, max = 3 }) {
  return html`<div class="paste-lines">${items.slice(0, max).map((r) => {
    const line = pasteLine(r.text);
    return html`<button type="button" class="paste-line" title=${line} aria-label=${'Copy: ' + line}
      onClick=${() => copyText(line, 'Line copied. Paste it into a new agent chat.')}>
      <span>${line}</span><${Icon} name="copy" cls="ic-sm" /></button>`;
  })}</div>`;
}
