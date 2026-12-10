// Optional app features (manifest.features). A feature may need other apps ("requires"): the person turns it on in
// AgentHub, installs the required apps first through the normal reviewed install, and the app learns which features
// are on from AGENTHUB_FEATURES at start. While a feature is on, the app's scheduled agent run may also use the listed
// tools of the required apps, and web search when the feature declares agentLoop.web.
import { prefixedName } from '../gateway/index.mjs';

export class FeatureError extends Error {
  constructor(status, message, fields) { super(message); this.status = status; this.fields = fields; }
}

export const declaredFeatures = manifest => (Array.isArray(manifest?.features) ? manifest.features : []);

/** Page/tool view of an app's features with their state and what is missing. */
export function featureViews(entry, apps) {
  return declaredFeatures(entry.manifest).map(feature => {
    const requires = (feature.requires ?? []).map(need => ({
      id: need.app, name: apps[need.app]?.manifest?.name ?? need.app, installed: Object.hasOwn(apps, need.app),
    }));
    return {
      id: feature.id, title: feature.title, description: feature.description,
      enabled: entry.features?.[feature.id]?.enabled === true, requires, web: feature.agentLoop?.web === true,
      runs: Boolean(feature.agentLoop), schedule: entry.agentLoop?.schedule ?? null,
    };
  });
}

/** Checks a change; returns the new entry.features value. Throws 409 with `needs` when required apps are missing. */
export function changeFeature(entry, apps, featureId, enabled, now = Date.now) {
  const feature = declaredFeatures(entry.manifest).find(f => f.id === featureId);
  if (!feature) throw new FeatureError(404, 'This app has no such feature.');
  if (typeof enabled !== 'boolean') throw new FeatureError(400, 'Choose on or off.');
  if (enabled) {
    const missing = (feature.requires ?? []).filter(need => !Object.hasOwn(apps, need.app));
    if (missing.length) {
      const names = missing.map(need => need.app).join(', ');
      throw new FeatureError(409, `${feature.title} needs ${names}. Install it first, then turn this on.`,
        { needs: missing.map(need => need.app) });
    }
  }
  return { ...(entry.features ?? {}), [featureId]: { enabled, at: new Date(now()).toISOString() } };
}

/** What an agent loop for this app may use besides the app's own tools. */
export function loopExtras(entry, apps) {
  const tools = [];
  let web = false;
  for (const feature of declaredFeatures(entry.manifest)) {
    if (entry.features?.[feature.id]?.enabled !== true) continue;
    if (feature.agentLoop?.web === true) web = true;
    for (const need of feature.requires ?? []) {
      const dep = apps[need.app];
      if (!dep?.manifest?.mcp) continue;
      for (const tool of need.tools ?? []) tools.push({ appId: need.app, name: prefixedName(dep.manifest, tool) });
    }
  }
  return { tools, web };
}

/** Turns a feature on or off and restarts the app if it runs, so it sees the new AGENTHUB_FEATURES. A feature that
 * declares an agent run (feature.agentLoop) also starts or stops the app's schedule (agentLoops.featureOn/featureOff),
 * with the agent the person picked (claude or codex). */
export async function setFeature({ state, supervisor, runAppWork = (_e, run) => run(), activity, now = Date.now, agentLoops }, id, featureId, enabled, { agent } = {}) {
  const snapshot = state.read();
  if (!Object.hasOwn(snapshot.apps, id)) throw new FeatureError(404, 'This app is not installed.');
  const entry = snapshot.apps[id];
  entry.features = changeFeature(entry, snapshot.apps, featureId, enabled, now);
  state.write(snapshot);
  const title = declaredFeatures(entry.manifest).find(f => f.id === featureId).title;
  await activity?.logActivity({ kind: 'user', appId: id, text: `You turned ${enabled ? 'on' : 'off'} ${title} in ${entry.manifest.name}.` });
  const running = (await supervisor.status?.(id))?.running === true;
  if (running) {
    await runAppWork(entry, async () => {
      await supervisor.stop(id);
      await supervisor.start(id);
    });
  }
  const declared = declaredFeatures(entry.manifest).find(f => f.id === featureId);
  let loop;
  if (agentLoops && declared?.agentLoop) {
    loop = enabled ? await agentLoops.featureOn(id, featureId, agent) : await agentLoops.featureOff(id, featureId);
  }
  return { ok: true, restarted: running, ...(loop && { loop }), features: featureViews(state.read().apps[id], state.read().apps) };
}
