// Kept dashboards: an app page that is in the middle of something live (Rocket in a Relay: voice, camera, a shared
// screen) asks the hub to keep it running while the person opens other hub pages. Leaving the app's Dashboard tab
// then moves its frame into a small dock at the bottom of the hub instead of closing it, and opening the tab again
// moves it back. `Element.moveBefore` moves a frame without reloading it (sound, mic and connections keep going);
// a browser without it closes the frame as before.
//
// Messages (see page/API.md, "Keep running"):
//   app -> hub  { type: 'agenthub:keep', on: true|false, label?: string }   while on, the frame is kept
//   app -> hub  { type: 'agenthub:navigate', route: '#/app/<id>' }          from the dock: back to the app
//   hub -> app  { type: 'agenthub:docked', on: true|false }                 the frame is in the dock / back on its tab
import { acceptKeep, acceptNavigate } from './embed.js';

export const MAX_KEPT = 2; // at most two apps keep a frame; a third app's ask is ignored
export const DOCK_HEIGHT = 64;
const entries = new Map(); // appId -> { frame, url, pin, keep: null | { label }, docked, name, height }
let dock = null;
let listening = false;

export const canKeep = () => typeof Element === 'function' && typeof Element.prototype.moveBefore === 'function';

function move(parent, node) {
  if (canKeep() && parent.isConnected && node.isConnected) parent.moveBefore(node, null);
  else parent.appendChild(node);
}

function post(entry, data) {
  if (entry.pin.origin) {
    try { entry.frame.contentWindow?.postMessage(data, entry.pin.origin); } catch { /* frame gone */ }
  }
}

function dockHost() {
  if (dock?.isConnected) return dock;
  dock = document.createElement('div');
  dock.className = 'kept-dock';
  dock.setAttribute('role', 'region');
  dock.setAttribute('aria-label', 'Apps running in the background');
  document.body.appendChild(dock);
  return dock;
}

function drop(appId) {
  const entry = entries.get(appId);
  if (!entry) return;
  entries.delete(appId);
  entry.frame.remove();
  entry.row?.remove();
  if (dock && !dock.children.length) dock.hidden = true;
}

function listen() {
  if (listening) return;
  listening = true;
  addEventListener('message', (e) => {
    for (const [appId, entry] of entries) {
      const win = entry.frame.contentWindow;
      if (!win || e.source !== win) continue;
      const keep = acceptKeep(e, win, location.origin, entry.pin);
      if (keep) {
        if (keep.on) {
          const kept = [...entries.values()].filter((x) => x.keep && x !== entry).length;
          if (kept < MAX_KEPT) entry.keep = { label: keep.label };
        } else {
          entry.keep = null;
          if (entry.docked) drop(appId);
        }
        return;
      }
      if (entry.docked) {
        const route = acceptNavigate(e, win, location.origin, appId, entry.pin);
        if (route) location.hash = route;
      }
      return;
    }
  });
}

/**
 * The frame for an app's Dashboard tab: the kept one when there is one for the same page, else a new one.
 * `create` builds the iframe element (attributes are the tab's business).
 */
export function frameFor(appId, url, create) {
  listen();
  const entry = entries.get(appId);
  if (entry && entry.url === url) return entry;
  if (entry) drop(appId);
  const fresh = { frame: create(), url, pin: {}, keep: null, docked: false, height: null, row: null };
  entries.set(appId, fresh);
  return fresh;
}

/** The Dashboard tab shows the frame: move it into the tab (from the dock when it was there). */
export function attach(appId, slot) {
  const entry = entries.get(appId);
  if (!entry) return null;
  move(slot, entry.frame);
  if (entry.docked) {
    entry.docked = false;
    entry.row?.remove();
    entry.row = null;
    if (dock && !dock.children.length) dock.hidden = true;
    post(entry, { type: 'agenthub:docked', on: false });
  }
  return entry;
}

/** The Dashboard tab closes: a kept frame goes to the dock (when the browser can move it intact), any other closes. */
export function detach(appId, { name, href } = {}) {
  const entry = entries.get(appId);
  if (!entry) return;
  if (!entry.keep || !canKeep()) { drop(appId); return; }
  const host = dockHost();
  host.hidden = false;
  const row = document.createElement('div');
  row.className = 'kept';
  row.dataset.app = appId;
  const back = document.createElement('a');
  back.className = 'kept-back';
  back.href = href || `#/app/${appId}`;
  back.title = `Back to ${name || appId}`;
  back.setAttribute('aria-label', `Back to ${name || appId}${entry.keep.label ? ': ' + entry.keep.label : ''}`);
  back.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4h12v12M20 4 4 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  row.append(back);
  host.appendChild(row);
  move(row, entry.frame);
  entry.row = row;
  entry.docked = true;
  post(entry, { type: 'agenthub:docked', on: true });
}

/** For tests and the hub's own state. */
export const keptApps = () => [...entries].filter(([, e]) => e.keep).map(([id, e]) => ({ id, docked: e.docked, label: e.keep.label }));
