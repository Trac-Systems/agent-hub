import { HubCompatibilityError, unmetHubRequirement } from '../manifest/compatibility.mjs';
import { compareVersions } from '../manifest/semver.mjs';

export const UPDATE_INTERVAL_MS = 60 * 60 * 1000;
export const securityRelease = release => release.security === true || /\bsecurity\b/i.test(release.releaseNotes ?? '');

export const HUB_ID = 'agent-hub';
export const trustedHubRelease = ({ manifest, trust, sourceId }) =>
  manifest.id === HUB_ID && manifest.kind === 'hub' && trust === 'verified' && sourceId === 'trac' &&
  ['github', 'url'].includes(manifest.source.type);

export function selectHubUpdate(candidates, hubVersion) {
  return candidates.filter(release => trustedHubRelease(release) &&
    compareVersions(release.manifest.version, hubVersion) > 0 && !unmetHubRequirement(release.manifest, hubVersion))
    .sort((a, b) => compareVersions(b.manifest.version, a.manifest.version))[0];
}

export function selectUpdate(installed, candidates, hubVersion) {
  if (installed.hold || installed.source?.type === 'local') return undefined;
  return candidates.filter(({ manifest }) => manifest.id === installed.manifest.id &&
    compareVersions(manifest.version, installed.version) > 0 && !(installed.skip ?? []).includes(manifest.version) &&
    (hubVersion === undefined || !unmetHubRequirement(manifest, hubVersion)))
    .sort((a, b) => compareVersions(b.manifest.version, a.manifest.version) ||
      Number(b.trust === 'verified') - Number(a.trust === 'verified'))[0];
}

function selectAppUpdate(installed, candidates, hubVersion) {
  return selectUpdate(installed, candidates, hubVersion) ?? selectUpdate(installed, candidates);
}

export function publisherChanged(installed, manifest) {
  if (!installed) return false;
  return (installed.publisherKey ?? installed.manifest.publisher?.key ?? null) !== (manifest.publisher?.key ?? null);
}

export function updateView(installed, candidate, hubVersion) {
  const manifest = candidate.manifest;
  const range = hubVersion && unmetHubRequirement(manifest, hubVersion);
  return {
    id: manifest.id, name: manifest.name, currentVersion: installed.version, version: manifest.version,
    sourceId: candidate.sourceId, trust: candidate.trust, security: securityRelease(candidate),
    releaseNotes: candidate.releaseNotes ?? '', publisherKeyChanged: publisherChanged(installed, manifest),
    compat: manifest.compat ?? {},
    ...(range && { requiresAgentHub: new HubCompatibilityError(manifest, range, hubVersion).requirement }),
  };
}

export function hubUpdateView(hubVersion, candidate) {
  return { ...updateView({ version: hubVersion, manifest: candidate.manifest }, candidate),
    kind: 'hub', message: 'AgentHub update available.' };
}

export class UpdateTracker {
  #pending = new Map();
  #checking;
  #refused = new Map();

  constructor({ state, sources, hubVersion }) {
    this.state = state;
    this.sources = sources;
    this.hubVersion = hubVersion;
    this.errors = [];
  }

  async pending() {
    const { apps } = await this.state.read();
    const hub = this.#pending.get(HUB_ID);
    return [...this.#pending.entries()].flatMap(([id, candidate]) => {
      if (this.sources.blockedReason?.(candidate)) return [];
      if (id === HUB_ID) return [hubUpdateView(this.hubVersion, candidate)];
      const installed = Object.hasOwn(apps, id) ? apps[id] : undefined;
      if (!installed || !selectAppUpdate(installed, [candidate], this.hubVersion)) return [];
      const view = updateView(installed, candidate, this.hubVersion);
      if (view.requiresAgentHub && hub && !this.sources.blockedReason?.(hub) && !unmetHubRequirement(candidate.manifest, hub.manifest.version)) {
        view.hubUpdate = hubUpdateView(this.hubVersion, hub);
      }
      return [view];
    }).sort((a, b) => Number(b.kind === 'hub') - Number(a.kind === 'hub') ||
      Number(b.security) - Number(a.security) || a.id.localeCompare(b.id, 'en'));
  }

  async candidate(id) {
    const { apps } = await this.state.read();
    const stored = this.#pending.get(id);
    if (stored && this.sources.blockedReason?.(stored)) return;
    if (id === HUB_ID) return stored;
    if (stored && Object.hasOwn(apps, id)) return selectAppUpdate(apps[id], [stored], this.hubVersion);
  }

  refusal(id) {
    const stored = this.#pending.get(id);
    return this.#refused.get(id) ?? (stored && this.sources.blockedReason?.(stored));
  }

  forget(id) {
    this.#pending.delete(id);
    this.#refused.delete(id);
  }

  check() {
    if (!this.#checking) this.#checking = this.#check().finally(() => { this.#checking = undefined; });
    return this.#checking;
  }

  async #check() {
    const { apps } = await this.state.read();
    const sources = await this.sources.list();
    const fetched = new Map();
    const load = (source, installedVersion) => {
      // One GitHub release list and one source catalog per check, even when several apps share a source.
      const key = source.type === 'github' ? 'github:' + source.repo.toLowerCase() : source.id;
      if (!fetched.has(key)) {
        const promise = Promise.resolve().then(() => this.sources.releases(source, {
          includeBlocked: true, all: source.type === 'github', installedVersion: source.type === 'github' ? undefined : installedVersion,
        }));
        fetched.set(key, promise);
      }
      return fetched.get(key);
    };

    const ids = [HUB_ID, ...Object.keys(apps).filter(id => id !== HUB_ID)];
    const results = await Promise.allSettled(ids.map(async id => {
      if (id === HUB_ID) {
        const registry = sources.find(source => source.id === 'trac' && source.type === 'trac');
        const candidates = registry ? await load(registry) : [];
        return [id, selectHubUpdate(candidates.filter(candidate => !candidate.blocked), this.hubVersion),
          selectHubUpdate(candidates.filter(candidate => candidate.blocked), this.hubVersion)?.blocked];
      }
      const installed = apps[id];
      if (installed.hold || installed.source?.type === 'local') return [id, undefined];
      const catalog = sources.find(source => source.id === installed.sourceId);
      const channel = installed.manifest.update?.channel ?? (installed.source.type === 'github' ? 'github-releases' : undefined);
      const feeds = [];
      if (catalog && (channel !== 'registry' || catalog.type === 'trac')) feeds.push(catalog);
      if (channel === 'github-releases' && installed.source.type === 'github' && catalog?.type !== 'github') {
        feeds.push({ type: 'github', id: installed.sourceId, repo: installed.source.repo });
      }
      if (!catalog && installed.source.type === 'url') {
        feeds.push({ id: installed.sourceId, ...installed.source });
      }
      const check = await Promise.allSettled(feeds.map(feed => load(feed, installed.version)));
      const candidates = check.flatMap((result, i) => result.status === 'fulfilled'
        ? result.value.map(candidate => feeds[i].type === 'github' ? { ...candidate, sourceId: installed.sourceId } : candidate)
        : []);
      const rejected = check.find(result => result.status === 'rejected');
      const candidate = selectAppUpdate(installed, candidates.filter(candidate => !candidate.blocked), this.hubVersion);
      const refused = selectAppUpdate(installed, candidates.filter(candidate => candidate.blocked), this.hubVersion)?.blocked;
      if (!candidate && !refused && rejected) throw rejected.reason;
      return [id, candidate, refused];
    }));

    this.errors = [];
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') this.errors.push({ id: ids[i], error: result.reason });
      else {
        const [id, candidate, refused] = result.value;
        if (candidate) this.#pending.set(id, candidate);
        else this.#pending.delete(id);
        if (refused) this.#refused.set(id, refused);
        else this.#refused.delete(id);
      }
    }
    for (const id of this.#pending.keys()) if (id !== HUB_ID && !Object.hasOwn(apps, id)) this.#pending.delete(id);
    return this.pending();
  }
}

export const checkUpdates = service => service.checkUpdates();

export function scheduleUpdates(service, { intervalMs = UPDATE_INTERVAL_MS, onError = () => {} } = {}) {
  const check = () => Promise.resolve().then(() => checkUpdates(service)).catch(onError);
  const ready = check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return { ready, stop: () => clearInterval(timer) };
}
