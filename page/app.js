// AgentHub page: boot, live state over SSE, routing, overlays, keyboard.
import { html, render, useEffect } from './lib/html.js';
import { takeToken, events } from './lib/api.js';
import { useStore, setState, getState, applyTheme } from './lib/store.js';
import { startRouter } from './lib/router.js';
import { refreshState, refreshLibrary, refreshUpdates, refreshApprovals, refreshInbox, refreshConnect, refreshKeys, refreshIcons, openPalette, closeOverlay, closeHandoff, loadHandoffs } from './lib/actions.js';
import { Sidebar } from './components/sidebar.js';
import { Home } from './components/home.js';
import { AppView } from './components/app.js';
import { Library, AddSource, AddApp } from './components/library.js';
import { Activity } from './components/activity.js';
import { Keys, BackupSheet, RestoreSheet, RevealSheet, ShareSheet } from './components/keys.js';
import { Agents, SettingsView } from './components/agents.js';
import { ComputersView } from './components/notify.js';
import { Palette } from './components/palette.js';
import { InstallSheet, UpdateSheet } from './components/sheets.js';
import { NoAgentSheet, HandoffDock } from './components/handoff.js';
import { Icon, HubMark } from './components/ui.js';

applyTheme(getState().theme);
setState({ handoffs: loadHandoffs() });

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
  if (o.type === 'keys-backup') return html`<${BackupSheet} selection=${o.selection} requestId=${o.requestId} />`;
  if (o.type === 'keys-restore') return html`<${RestoreSheet} requestId=${o.requestId} />`;
  if (o.type === 'keys-reveal') return html`<${RevealSheet} appId=${o.appId} keyId=${o.keyId} />`;
  if (o.type === 'keys-share') return html`<${ShareSheet} fromApp=${o.fromApp} fromKey=${o.fromKey} toApp=${o.toApp} toKey=${o.toKey} />`;
  if (o.type === 'source') return html`<div class="scrim" onClick=${closeOverlay}></div><${AddSource} onClose=${closeOverlay} />`;
  if (o.type === 'add-app') return html`<div class="scrim" onClick=${closeOverlay}></div><${AddApp} onClose=${closeOverlay} />`;
  return null;
}

function View() {
  const r = useStore((s) => s.route);
  switch (r.name) {
    case 'app': return html`<${AppView} id=${r.params.id} tab=${r.params.tab} />`;
    case 'library': return html`<${Library} />`;
    case 'activity': return html`<${Activity} />`;
    case 'keys': return html`<${Keys} />`;
    case 'agents': return html`<${Agents} />`;
    case 'settings': return html`<${SettingsView} />`;
    case 'computers': return html`<${ComputersView} />`;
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
    return html`<main class="lock"><div><${HubMark} cls="mark" /><h1 style="font-size:20px">Open AgentHub from your terminal</h1>
      <p class="muted">This page needs the session key the hub hands out. Run <code class="mono">agent-hub open</code> and it opens the right link.</p></div></main>`;
  }
  return html`<div class=${'shell' + (collapsed ? ' collapsed' : '')}>
    <${Sidebar} />
    <main class="main" id="main"><${View} /></main>
  </div>
  <${HandoffDock} /><${Overlay} /><${NoAgentSheet} /><${Toasts} /><${Offline} />`;
}

async function boot() {
  const token = takeToken();
  if (!token) { setState({ locked: true }); render(html`<${App} />`, document.getElementById('root')); return; }
  startRouter();
  render(html`<${App} />`, document.getElementById('root'));
  await refreshState();
  refreshLibrary(); refreshUpdates(); refreshApprovals(); refreshInbox(); refreshConnect(); refreshKeys(); refreshIcons();
  events({
    state: (s) => {
      const before = getState().hub;
      setState({ hub: s });
      if (s.inbox !== before?.inbox || JSON.stringify(s.inboxItems) !== JSON.stringify(before?.inboxItems)) refreshInbox();
      // Installed apps changed (install, uninstall, update): their keys may have too.
      const ids = (h) => (h?.apps || []).map((a) => a.id + '@' + a.version).join();
      if (before && ids(s) !== ids(before)) { refreshKeys(); refreshIcons(); }
    },
    activity: () => setState((st) => ({ activityTick: st.activityTick + 1 })),
    install: (s) => {
      setState((st) => ({ installLive: { ...(st.installLive || {}), [s.stagingId]: s } }));
      if (s.step === 'done') { refreshLibrary(); refreshIcons(); }
    },
    update: () => refreshUpdates(),
    approval: () => refreshApprovals(),
    keys: () => refreshKeys(),
    loop: () => setState((st) => ({ loopTick: st.loopTick + 1 })),
    alerts: () => setState((st) => ({ tick: { ...st.tick, alerts: (st.tick?.alerts || 0) + 1 } })),
    telegram: () => setState((st) => ({ tick: { ...st.tick, telegram: (st.tick?.telegram || 0) + 1 } })),
    machines: () => setState((st) => ({ tick: { ...st.tick, machines: (st.tick?.machines || 0) + 1 } })),
  }, (ok) => {
    setState({ online: ok });
    if (ok) { refreshUpdates(); refreshApprovals(); refreshKeys(); }
  });
}
boot();
