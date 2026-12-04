// Tiny global store: one object, shallow-merged updates, subscribers re-render.
import { useEffect, useState } from './html.js';

let state = {
  hub: null, // GET /api/state
  online: false,
  library: null,
  sources: null, // GET /api/sources, or { failed } when it could not be read
  icons: {}, // GET /api/icons: app id -> data URL
  updates: [],
  approvals: [],
  keys: null, // GET /api/keys: apps with their keys, archives, agent requests (never secrets)
  inbox: [], // GET /api/inbox: requests waiting for an agent
  inboxAt: 0, // when the page last read the inbox
  handoffs: [], // requests this page queued, with where they are (lib/handoff.js, actions.js)
  dockOpen: false, // the global "tell your agent" indicator is expanded
  connect: [], // GET /api/connect: one connect command per agent
  handoff: null, // { line, id }: the "no agent connected" sheet with the line to paste
  activityTick: 0,
  detailTick: 0, // bumped after a panel action so the open app reloads at once
  loopTick: 0, // bumped on every agent loop change (SSE `loop`)
  route: { name: 'home', params: {}, query: {} },
  overlay: null, // { type: 'install'|'update'|'source'|'add-app', id } | { type: 'palette' }
  toasts: [],
  theme: localStorage.getItem('agent-hub.theme') || 'system',
  sideCollapsed: readPref('agent-hub.side') === 'collapsed', // the menu shows icons only
};

function readPref(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function setSideCollapsed(collapsed) {
  try { localStorage.setItem('agent-hub.side', collapsed ? 'collapsed' : 'expanded'); } catch {}
  setState({ sideCollapsed: collapsed });
}
const subs = new Set();

export const getState = () => state;
export function setState(patch) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  for (const fn of subs) fn(state);
}
export function useStore(sel = (s) => s) {
  const [v, set] = useState(() => sel(state));
  useEffect(() => {
    const fn = (s) => set(() => sel(s));
    subs.add(fn);
    fn(state);
    return () => subs.delete(fn);
  }, []);
  return v;
}

let tid = 0;
export function toast(text, { error = false, ms = 2600 } = {}) {
  const id = ++tid;
  setState((s) => ({ toasts: [...s.toasts, { id, text, error }].slice(-3) }));
  setTimeout(() => setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), ms);
}

export function applyTheme(theme) {
  localStorage.setItem('agent-hub.theme', theme);
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  setState({ theme });
}
