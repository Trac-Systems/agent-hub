import { html, useEffect, useState } from '../lib/html.js';
import { useStore, applyTheme, toast } from '../lib/store.js';
import { api } from '../lib/api.js';
import { refreshState, refreshLibrary, refreshInbox, refreshConnect, pasteLine } from '../lib/actions.js';
import { Icon, Copy, Seg, Trust, Tip, Toggle } from './ui.js';
import { ago, plural } from '../lib/format.js';

export function Agents() {
  const hub = useStore((s) => s.hub);
  const connect = useStore((s) => s.connect);
  const [pick, setPick] = useState('Claude Code');
  const inbox = useStore((s) => s.inbox);
  useEffect(() => { refreshConnect(); refreshInbox(); }, []);
  if (!hub) return null;
  const agents = hub.agents;
  const c = connect.find((x) => x.agent === pick);

  return html`<section class="view" aria-labelledby="h-ag">
    <header class="vh"><div><h1 id="h-ag">Agents</h1><div class="sub">${agents.length ? plural(agents.length, 'agent') + ' connected' : 'No agent connected yet'}
      <${Tip} text="Your agent reaches every installed app through the hub. Connect once; new apps show up by themselves." /></div></div></header>

    ${agents.length > 0 && html`<div class="card" aria-label="Connected">
      ${agents.map((a) => html`<div class="agent-row"><span class="av"><${Icon} name=${a.kind === 'terminal' ? 'agents' : 'box'} /></span>
        <div class="m"><b>${a.name}</b><span>${a.kind === 'terminal' ? 'Terminal' : 'Desktop extension'} · connected ${ago(a.connectedAt)}</span></div>
        <span class="chip ok"><span class="dot run" style="box-shadow:none;width:6px;height:6px"></span>${a.tools} tools</span></div>`)}
    </div>`}

    ${inbox.length > 0 && html`<div class=${'card' + (agents.length ? '' : ' inbox-wait')} aria-label="Inbox">
      <div class="card-h"><h2>${agents.length ? 'Waiting for your agent' : 'Waiting for an agent'}</h2><span class="count">${inbox.length}</span>
        <${Tip} text="Requests from this page. Your agent reads them with hub_inbox at its next turn." /></div>
      ${!agents.length && html`<p class="note inbox-how"><${Icon} name="info" cls="ic-sm" /><span>No agent is connected. Open your agent (Claude Code, Codex or Claude Desktop), start a new chat and paste the line under a request. Or connect one below.</span></p>`}
      ${inbox.map((r) => html`<div class="agent-row"><span class="av"><${Icon} name="inbox" /></span>
        <div class="m"><b class="rq" style="font-weight:500" title=${r.text}>${r.text}</b><span>${ago(r.at)}</span></div>
        <button class="btn sm ghost" onClick=${async () => { await api.del('/api/inbox/' + r.id); refreshState(); refreshInbox(); }}>Remove</button>
        ${!agents.length && html`<div class="paste"><${Copy} text=${pasteLine(r.text)} prompt label="Copy" /></div>`}</div>`)}
    </div>`}

    <div class="card">
      <div class="card-h"><h2>${agents.length ? 'Connect another agent' : 'Connect your agent'}</h2></div>
      <div class="card-b connect">
        <${Seg} label="Agent" value=${pick} onChange=${setPick} options=${connect.map((x) => ({ value: x.agent, label: x.agent }))} />
        ${c && html`<${Copy} text=${c.command} />
          <p class="note"><${Icon} name="info" cls="ic-sm" /><span>${c.note}</span></p>`}
      </div>
    </div>
  </section>`;
}

export function SettingsView() {
  const hub = useStore((s) => s.hub);
  const theme = useStore((s) => s.theme);
  const [sources, setSources] = useState([]);
  const load = () => api.get('/api/sources').then(setSources).catch(() => {});
  useEffect(() => { load(); }, []);
  const remove = async (s) => { await api.del('/api/sources/' + s.id); toast(`Removed ${s.name}`); load(); refreshLibrary(); };
  return html`<section class="view" aria-labelledby="h-set">
    <header class="vh"><div><h1 id="h-set">Settings</h1></div></header>
    <div class="card set">
      <div class="set-row"><div><div class="l">Theme</div><div class="d">System follows your OS.</div></div>
        <div class="ctl"><${Seg} label="Theme" value=${theme} onChange=${applyTheme} options=${[{ value: 'system', label: 'System' }, { value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]} /></div></div>
    </div>
    <div class="card">
      <div class="card-h"><h2>Sources</h2><${Tip} text="Where the library comes from. Trac's registry is built in. Apps from other sources show as Community." /></div>
      <div class="set">${sources.map((s) => html`<div class="set-row">
        <div><div class="l">${s.name} <${Trust} trust=${s.trust} /></div><div class="d mono">${s.url}</div></div>
        <div class="ctl">${s.builtIn ? html`<span class="faint" style="font-size:12.5px">Built in</span>` : html`<button class="btn sm ghost danger" onClick=${() => remove(s)}><${Icon} name="trash" cls="ic-sm" />Remove</button>`}</div>
      </div>`)}</div>
    </div>
    ${hub?.hub?.counter !== undefined && html`<div class="card set">
      <div class="set-row"><div><div class="l">Count this install</div><div class="d">Once a day AgentHub sends a random install ID and its version, nothing else, so the menu can show how many hubs exist.</div></div>
        <div class="ctl"><${Toggle} label="Count this install" checked=${hub.hub.counter} onChange=${async (v) => { try { await api.post('/api/counter', { enabled: v }); toast(v ? 'This install is counted' : 'This install is no longer counted'); } catch (e) { toast(e.message, { error: true }); } }} /></div></div>
    </div>`}
    <div class="card set">
      <div class="set-row"><div><div class="l">AgentHub</div><div class="d"><span class="mono">v${hub?.hub?.version}</span> · listens on 127.0.0.1 only</div></div><div class="ctl"></div></div>
    </div>
  </section>`;
}
