// Hash routes: #/  #/app/<id>[/<tab>] (no tab: the app's first tab, its dashboard when it has one)  #/library[/sources]  #/activity  #/keys  #/agents  #/settings ; sheets via ?install=<id> or ?update=<id>
import { setState, getState } from './store.js';

export function parse(hash = location.hash) {
  const raw = hash.replace(/^#/, '') || '/';
  const [p, qs = ''] = raw.split('?');
  const query = Object.fromEntries(new URLSearchParams(qs));
  const parts = p.split('/').filter(Boolean);
  if (parts[0] === 'app' && parts[1]) return { name: 'app', params: { id: parts[1], tab: parts[2] || '' }, query };
  if (parts[0] === 'library') return { name: 'library', params: { tab: parts[1] === 'sources' ? 'sources' : '' }, query };
  if (['library', 'activity', 'keys', 'agents', 'settings', 'computers'].includes(parts[0])) return { name: parts[0], params: {}, query };
  return { name: 'home', params: {}, query };
}

export function go(path) {
  if (location.hash === '#' + path) return;
  location.hash = path;
}

export const hrefFor = {
  home: () => '#/',
  app: (id, tab) => `#/app/${id}${tab ? '/' + tab : ''}`,
  library: (tab) => `#/library${tab ? '/' + tab : ''}`,
  activity: () => '#/activity',
  keys: () => '#/keys',
  agents: () => '#/agents',
  settings: () => '#/settings',
  computers: () => '#/computers',
};

export function startRouter() {
  const sync = () => {
    const route = parse();
    const prev = getState().route;
    const patch = { route };
    if (route.query.install) patch.overlay = { type: 'install', id: route.query.install };
    else if (route.query.update) patch.overlay = { type: 'update', id: route.query.update };
    else if (getState().overlay && ['install', 'update'].includes(getState().overlay.type)) patch.overlay = null;
    setState(patch);
    if (prev.name !== route.name || prev.params.id !== route.params.id) {
      document.querySelector('.main')?.scrollTo({ top: 0 });
    }
  };
  addEventListener('hashchange', sync);
  sync();
}

// Close a ?install= / ?update= sheet by dropping the query.
export function dropQuery() {
  const raw = location.hash.replace(/^#/, '') || '/';
  go(raw.split('?')[0]);
}
