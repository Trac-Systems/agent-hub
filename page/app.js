// AgentHub page: boot, live state over SSE, routing, overlays, keyboard.
import { html, render, useEffect } from './lib/html.js';
import { takeToken, events } from './lib/api.js';
import { useStore, setState, getState, applyTheme } from './lib/store.js';
import { startRouter } from './lib/router.js';
import { refreshState, refreshLibrary, refreshUpdates, refreshApprovals, refreshInbox, refreshConnect, openPalette, closeOverlay, closeHandoff } from './lib/actions.js';
import { Sidebar } from './components/sidebar.js';
import { Home } from './components/home.js';
import { AppView } from './components/app.js';
import { Library, AddSource } from './components/library.js';
import { Activity } from './components/activity.js';
import { Agents, SettingsView } from './components/agents.js';
import { Palette } from './components/palette.js';
import { InstallSheet, UpdateSheet } from './components/sheets.js';
import { NoAgentSheet } from './components/handoff.js';
import { Icon, TracMark } from './components/ui.js';

applyTheme(getState().theme);

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return html`<div class="toasts" role="status" aria-live="polite">
    ${toasts.map((t) => html`<div class=${'toast' + (t.error ? ' err' : '')}><${Icon} name=${t.error ? 'alert' : 'check'} cls="ic-sm" />${t.text}</div>`)}
  </div>`;
}

function Overlay() {
  const o = useStore((s) => s.overlay);
  if (!o) return null;
  if (o.type === 'palette') return html`<${Palette} prefill=${o.prefill} />`;
  if (o.type === 'install') return html`<${InstallSheet} id=${o.id} />`;
  if (o.type === 'update') return html`<${UpdateSheet} id=${o.id} />`;
  if (o.type === 'source') return html`<div class="scrim" onClick=${closeOverlay}></div><${AddSource} onClose=${closeOverlay} />`;
  return null;
}

function View() {
  const r = useStore((s) => s.route);
  switch (r.name) {
    case 'app': return html`<${AppView} id=${r.params.id} tab=${r.params.tab} />`;
    case 'library': return html`<${Library} />`;
    case 'activity': return html`<${Activity} />`;
    case 'agents': return html`<${Agents} />`;
    case 'settings': return html`<${SettingsView} />`;
    default: return html`<${Home} />`;
  }
}

function Offline() {
  const online = useStore((s) => s.online);
  const hub = useStore((s) => s.hub);
  if (online || !hub) return null;
  return html`<div class="toasts" style="bottom:auto;top:14px"><div class="toast err"><${Icon} name="alert" cls="ic-sm" />Lost the hub. Reconnecting…</div></div>`;
}

function App() {
  const locked = useStore((s) => s.locked);
  const collapsed = useStore((s) => s.sideCollapsed);
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        getState().overlay?.type === 'palette' ? closeOverlay() : openPalette();
      } else if (e.key === 'Escape' && getState().handoff) {
        e.preventDefault();
        closeHandoff();
      } else if (e.key === 'Escape' && getState().overlay) {
        e.preventDefault();
        closeOverlay();
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  if (locked) {
    return html`<main class="lock"><div><${TracMark} cls="mark" /><h1 style="font-size:20px">Open AgentHub from your terminal</h1>
      <p class="muted">This page needs the session key the hub hands out. Run <code class="mono">agent-hub open</code> and it opens the right link.</p></div></main>`;
  }
  return html`<div class=${'shell' + (collapsed ? ' collapsed' : '')}>
    <${Sidebar} />
    <main class="main" id="main"><${View} /></main>
  </div>
  <${Overlay} /><${NoAgentSheet} /><${Toasts} /><${Offline} />`;
}

async function boot() {
  const token = takeToken();
  if (!token) { setState({ locked: true }); render(html`<${App} />`, document.getElementById('root')); return; }
  startRouter();
  render(html`<${App} />`, document.getElementById('root'));
  await refreshState();
  refreshLibrary(); refreshUpdates(); refreshApprovals(); refreshInbox(); refreshConnect();
  events({
    state: (s) => {
      const before = getState().hub?.inbox;
      setState({ hub: s });
      if (s.inbox !== before) refreshInbox();
    },
    activity: () => setState((st) => ({ activityTick: st.activityTick + 1 })),
    install: (s) => {
      setState((st) => ({ installLive: { ...(st.installLive || {}), [s.stagingId]: s } }));
      if (s.step === 'done') refreshLibrary();
    },
    update: () => refreshUpdates(),
    approval: () => refreshApprovals(),
  }, (ok) => {
    setState({ online: ok });
    if (ok) { refreshUpdates(); refreshApprovals(); }
  });
}
boot();
