// Embedded app dashboards: the opt-in height protocol (see page/API.md, "Dashboard height").
// An app page posts `parent.postMessage({ type: 'agenthub:height', height: <px> }, '*')`; the hub sizes the iframe
// so the page scrolls as one. Pure helpers here, so node --test can check them without a browser.

export const MIN_HEIGHT = 200;
export const MAX_HEIGHT = 20000;

// The hub opens a dashboard through its own redirect and only ever lands on a loopback http origin other than its
// own (src/page/dashboard.mjs). Those are the origins a dashboard can have.
export function dashboardOrigin(origin, hubOrigin) {
  if (typeof origin !== 'string' || origin === hubOrigin) return false;
  let url;
  try { url = new URL(origin); } catch { return false; }
  return url.origin === origin && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
}

// Returns the clamped height to use, or null to ignore the message.
// pin: { origin } shared across messages for one iframe load; the first accepted origin is kept and later messages
// must come from it.
export function acceptHeight(event, frameWindow, hubOrigin, pin = {}) {
  if (!event || !frameWindow || event.source !== frameWindow) return null;
  const data = event.data;
  if (!data || typeof data !== 'object' || data.type !== 'agenthub:height') return null;
  if (typeof data.height !== 'number' || !Number.isFinite(data.height)) return null;
  if (pin.origin ? event.origin !== pin.origin : !dashboardOrigin(event.origin, hubOrigin)) return null;
  pin.origin = event.origin;
  return Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, data.height)));
}

// Browser features for the frame (manifest dashboard.allow). The frame lands on the app's own origin after the hub's
// sign-in redirect, so 'src' would not match it; '*' is limited to the features the app's manifest declares, and the
// browser still asks the user before a page uses the microphone or camera.
const FRAME_FEATURES = ['microphone', 'camera', 'display-capture', 'autoplay', 'fullscreen'];
export const frameAllow = (features) => (Array.isArray(features) ? features : [])
  .filter((f) => FRAME_FEATURES.includes(f)).map((f) => f + ' *').join('; ') || undefined;

// An app's own page may ask the hub to open one of a few hub screens (for example "Turn on in AgentHub" or "Pair a
// computer"). The frame sandbox forbids top navigation, so the app posts { type: 'agenthub:navigate', route } instead.
// Only these routes are accepted, and only the app's own settings: never installs, keys or another app.
export function acceptNavigate(event, frameWindow, hubOrigin, appId, pin = {}) {
  if (!event || !frameWindow || event.source !== frameWindow) return null;
  const data = event.data;
  if (!data || typeof data !== 'object' || data.type !== 'agenthub:navigate' || typeof data.route !== 'string') return null;
  if (pin.origin ? event.origin !== pin.origin : !dashboardOrigin(event.origin, hubOrigin)) return null;
  const route = data.route.replace(/^#?\/?/, '#/');
  // The app's own pages too: its dock in the hub (page/lib/kept.js) opens the app again.
  const allowed = ['#/computers', '#/settings', '#/agents', `#/app/${appId}/settings`, `#/app/${appId}`, `#/app/${appId}/dashboard`];
  return allowed.includes(route) ? route : null;
}

// "Keep running": an app page in the middle of something live (a call, a shared screen) asks the hub to keep its frame
// when the person opens another hub page (page/lib/kept.js). { type: 'agenthub:keep', on: boolean, label?: string }.
// Returns { on, label } or null to ignore. label: a short plain line for the dock's tooltip (at most 60 characters).
export function acceptKeep(event, frameWindow, hubOrigin, pin = {}) {
  if (!event || !frameWindow || event.source !== frameWindow) return null;
  const data = event.data;
  if (!data || typeof data !== 'object' || data.type !== 'agenthub:keep' || typeof data.on !== 'boolean') return null;
  if (pin.origin ? event.origin !== pin.origin : !dashboardOrigin(event.origin, hubOrigin)) return null;
  pin.origin = event.origin;
  const label = typeof data.label === 'string' ? data.label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60) : '';
  return { on: data.on, label };
}
