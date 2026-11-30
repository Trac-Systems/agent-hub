// Local API client. The session token arrives once as /#t=<token>, lives in sessionStorage, and leaves the URL.
const KEY = 'agent-hub.token';

export function takeToken() {
  const m = /(?:^#|[#&])t=([A-Za-z0-9._~-]+)/.exec(location.hash);
  if (m) {
    sessionStorage.setItem(KEY, m[1]);
    history.replaceState(null, '', location.pathname + location.search + '#/');
  }
  return sessionStorage.getItem(KEY);
}
const token = () => sessionStorage.getItem(KEY) || '';

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || body?.error || `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function call(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'X-Hub-Token': token(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

// POST that answers with a file (Keys backup): returns the bytes and the attachment's file name.
async function download(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'X-Hub-Token': token(), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    throw new ApiError(res.status, data);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1];
  return { blob: await res.blob(), filename: name || 'agenthub-keys.akb' };
}

export const api = {
  get: (p) => call('GET', p),
  post: (p, b = {}) => call('POST', p, b),
  del: (p) => call('DELETE', p),
  download,
};

// Server-sent events. EventSource cannot send headers, so the token goes in the query for this one route.
export function events(handlers, onStatus) {
  let es;
  let retry = 1000;
  const open = () => {
    es = new EventSource(`/api/events?token=${encodeURIComponent(token())}`);
    es.onopen = () => { retry = 1000; onStatus(true); };
    es.onerror = () => {
      onStatus(false);
      es.close();
      setTimeout(open, retry);
      retry = Math.min(retry * 2, 15000);
    };
    for (const [name, fn] of Object.entries(handlers)) {
      es.addEventListener(name, (e) => { try { fn(JSON.parse(e.data)); } catch (err) { console.error(err); } });
    }
  };
  open();
  return () => es && es.close();
}
