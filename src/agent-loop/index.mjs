import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mcpServerCommand } from '../connector/connect.mjs';
import { prefixedName } from '../gateway/index.mjs';
import { loopExtras } from '../manifest/features.mjs';
import { tailLogs } from '../supervisor/logs.mjs';
import { agentCommand, agentEnvironment, loopTokenVariable, runAgentCommand } from './process.mjs';

export const loopAgents = ['claude', 'codex'];
export const loopIntervals = [1, 2, 4, 8, 12, 24];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEFAULT_MINUTES = 45;
// Schedule a feature starts when the person turns it on (see featureOn).
export const FEATURE_LOOP = { everyHours: 8, maxMinutes: 15 };
const HISTORY_LIMIT = 50;
const appId = /^[a-z0-9-]{2,40}$/;
const settingNames = new Set(['enabled', 'agent', 'everyHours', 'maxMinutes']);
const iso = time => new Date(time).toISOString();

class LoopError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function scheduleFor(patch, current, now) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
      !Object.keys(patch).length || Object.keys(patch).some(key => !settingNames.has(key))) {
    throw new LoopError(400, 'Enter agent loop settings.');
  }
  const enabled = patch.enabled ?? current?.enabled ?? true;
  const agent = Object.hasOwn(patch, 'agent') ? patch.agent : current?.agent;
  const everyHours = Object.hasOwn(patch, 'everyHours') ? patch.everyHours : current?.everyHours;
  const maxMinutes = Object.hasOwn(patch, 'maxMinutes') ? patch.maxMinutes : current?.maxMinutes ?? DEFAULT_MINUTES;
  if (Object.hasOwn(patch, 'enabled') && typeof patch.enabled !== 'boolean') {
    throw new LoopError(400, 'Choose whether to enable the agent loop.');
  }
  if (enabled === false && !current && Object.keys(patch).length === 1) return null;
  if (!loopAgents.includes(agent)) throw new LoopError(400, 'Choose Claude Code or Codex for the agent loop.');
  if (!loopIntervals.includes(everyHours)) throw new LoopError(400, 'Choose an interval of 1, 2, 4, 8, 12, or 24 hours.');
  if (!Number.isInteger(maxMinutes) || maxMinutes < 10 || maxMinutes > 120) {
    throw new LoopError(400, 'Enter a run limit from 10 to 120 minutes.');
  }
  // A run must end well before the next one is due, or back-to-back runs would keep the app busy (and never idle for updates).
  if (maxMinutes > everyHours * 60 - 10) throw new LoopError(400, 'Choose a run limit at least 10 minutes shorter than the interval.');
  const nextRun = !enabled ? null : current?.enabled && current.everyHours === everyHours
    ? current.nextRun : iso(now + everyHours * HOUR);
  return { enabled, agent, everyHours, maxMinutes, lastRun: current?.lastRun ?? null, nextRun };
}

function sameApp(first, second) {
  return first && second && first.app === second.app && first.installedAt === second.installedAt &&
    second.settings?.enabled !== false && !second.failedInstall;
}

export function createAgentLoops({
  paths, state, gateway, redactor, log = () => {}, changed = () => {},
  now = Date.now, timeoutFor = minutes => minutes * MINUTE, interval = 5000, env = process.env,
  runAppWork = (_entry, run) => run(), canStart = () => true,
}) {
  const active = new Map();
  const tokens = new Map();
  const data = join(paths.data, '.agent-loops');
  const logs = join(paths.logs, '.agent-loops');
  const logFile = id => join(logs, id + '.log');
  let timer, closed = false, scheduling;

  function find(id) {
    if (typeof id !== 'string' || !appId.test(id)) throw new LoopError(400, 'Enter an installed app ID.');
    const { apps } = state.read();
    return Object.hasOwn(apps, id) ? apps[id] : undefined;
  }

  function entryFor(id) {
    const entry = find(id);
    if (!entry) throw new LoopError(404, 'This app is not installed.');
    return entry;
  }

  function change(id, changeLoop) {
    const snapshot = state.read();
    if (!Object.hasOwn(snapshot.apps, id)) return;
    const entry = snapshot.apps[id];
    const loop = changeLoop(entry.agentLoop ?? {}, entry);
    if (!loop) return;
    entry.agentLoop = loop;
    state.write(snapshot);
    return loop;
  }

  async function startName(entry) {
    if (!entry.manifest.mcp || entry.failedInstall || entry.settings?.enabled === false) return;
    const { id } = entry.manifest;
    const name = prefixedName(entry.manifest, 'start');
    const prompts = await gateway.list('prompts', { appId: id });
    if (!sameApp(entry, find(id))) return;
    if (prompts.some(prompt => prompt.name === name && !prompt.arguments?.some(argument => argument.required))) return name;
  }

  async function promptText(entry, name, signal) {
    const result = await gateway.getPrompt({ name }, { appId: entry.manifest.id, signal });
    const text = result.messages.filter(({ content }) => content.type === 'text').map(({ content }) => content.text).join('\n\n');
    if (!text.trim()) throw new LoopError(409, 'The app’s start prompt has no text.');
    return text;
  }

  async function prompt(id) {
    const entry = entryFor(id);
    const name = await startName(entry);
    if (!name) return { start: null };
    return runAppWork(entry, async () => ({ start: { name, text: await promptText(entry, name) } }));
  }

  function view(id, available, entry = entryFor(id)) {
    const current = active.get(id);
    return {
      id, available, schedule: entry.agentLoop?.schedule ?? null,
      running: current ? { startedAt: current.startedAt, agent: current.agent } : null,
    };
  }

  async function get(id) {
    return view(id, Boolean(await startName(entryFor(id))));
  }

  async function list() {
    const rows = await Promise.all(Object.keys(state.read().apps).sort().map(async id => {
      const entry = find(id);
      if (entry && await startName(entry)) return view(id, true);
    }));
    return rows.filter(Boolean);
  }

  async function set(id, patch) {
    const entry = entryFor(id);
    const available = Boolean(await startName(entry));
    const off = patch?.enabled === false && Object.keys(patch).length === 1;
    if (!available && !off) throw new LoopError(409, 'This app does not offer a start prompt.');
    entryFor(id);
    const configured = change(id, loop => {
      const schedule = scheduleFor(patch, loop.schedule, now());
      if (schedule) return { ...loop, schedule };
    });
    if (configured) changed(id);
    return view(id, available);
  }

  async function execute(run, entry, name, maxMinutes) {
    const { id, agent, token, controller: { signal } } = run;
    let config, exitCode = null, reason = 'prompt-unavailable';
    const deadline = setTimeout(() => run.controller.abort('timed-out'), timeoutFor(maxMinutes));
    deadline.unref();
    try {
      const text = await promptText(entry, name, signal);
      signal.throwIfAborted();
      reason = 'could-not-start';
      if (Buffer.byteLength(text) > 64 * 1024) throw new Error('The app’s start prompt is too large to run.');
      mkdirSync(logs, { recursive: true, mode: 0o700 });
      const cwd = join(data, id);
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const server = mcpServerCommand();
      const sessionEnv = { AGENT_HUB_HOME: paths.home, [loopTokenVariable]: token };
      let configFile;
      if (agent === 'claude') {
        config = mkdtempSync(join(logs, 'config-'));
        configFile = join(config, 'mcp.json');
        writeFileSync(configFile, JSON.stringify({ mcpServers: { 'agent-hub': { ...server, env: sessionEnv } } }),
          { mode: 0o600, flag: 'wx' });
      }
      const prefix = prefixedName(entry.manifest, '').slice(0, -1);
      const extras = loopExtras(entry, state.read().apps);
      const argv = agentCommand(agent, { prompt: text, prefix, server, configFile, extraTools: extras.tools.map(t => t.name), web: extras.web });
      const childEnv = { ...agentEnvironment(env), ...(agent === 'codex' && sessionEnv) };
      ({ exitCode, reason } = await runAgentCommand(argv, {
        cwd, env: childEnv, file: logFile(id), token, redactor, signal, log,
      }));
    } catch {
      if (!signal.aborted) log('Could not run the agent loop for ' + id + ' (' + reason + ').');
    } finally {
      clearTimeout(deadline);
      if (config) {
        try { rmSync(config, { recursive: true, force: true }); }
        catch { log('Could not remove the temporary agent loop configuration.'); }
      }
    }
    return { exitCode, reason: signal.aborted ? signal.reason : reason };
  }

  function finish(run, result) {
    const { id, startedAt, agent, token } = run;
    tokens.delete(token);
    active.delete(id);
    try {
      change(id, loop => {
        if (loop.pending?.startedAt !== startedAt) return;
        return { ...loop, pending: undefined, history: [
          { startedAt, endedAt: iso(now()), ...result, agent }, ...(loop.history ?? []),
        ].slice(0, HISTORY_LIMIT) };
      });
    } catch { log('Could not save an agent run for ' + id + '.'); }
    changed(id);
  }

  function begin(entry, name, { scheduled = false } = {}) {
    const { id } = entry.manifest;
    if (closed || !canStart(id)) throw new LoopError(409, 'Wait for AgentHub’s current work to finish.');
    if (active.has(id)) throw new LoopError(409, 'An agent loop run is already active for this app.');
    const fresh = entryFor(id);
    if (!sameApp(entry, fresh)) throw new LoopError(409, 'The app changed. Try again.');
    const schedule = fresh.agentLoop?.schedule;
    if (!schedule) throw new LoopError(409, 'Set up an agent loop for this app first.');
    const time = now();
    const due = Date.parse(schedule.nextRun);
    if (scheduled && (!schedule.enabled || !(due <= time) || [...active.values()].some(run => run.scheduled))) return;
    const { agent, maxMinutes } = schedule;
    const startedAt = iso(time);
    const nextRun = scheduled
      ? iso(due + (Math.floor((time - due) / (schedule.everyHours * HOUR)) + 1) * schedule.everyHours * HOUR)
      : schedule.nextRun;
    const run = { id, entry, agent, startedAt, scheduled, token: randomBytes(32).toString('base64url'), controller: new AbortController() };
    change(id, loop => ({
      ...loop, schedule: { ...schedule, lastRun: startedAt, nextRun }, pending: { startedAt, agent },
    }));
    active.set(id, run);
    tokens.set(run.token, run);
    run.done = Promise.resolve().then(() => runAppWork(entry, () => execute(run, entry, name, maxMinutes))).then(
      result => finish(run, result),
      () => finish(run, { exitCode: null, reason: 'could-not-start' }),
    );
    changed(id);
    return view(id, true);
  }

  async function runNow(id) {
    const entry = entryFor(id);
    const name = await startName(entry);
    if (!name) throw new LoopError(409, 'This app does not offer a start prompt.');
    return begin(entry, name);
  }

  async function stop(id) {
    entryFor(id);
    const run = active.get(id);
    run?.controller.abort('stopped');
    await run?.done;
    return { id, stopped: Boolean(run) };
  }

  async function history(id, lines = 100) {
    const entry = entryFor(id);
    if (!Number.isInteger(lines) || lines < 1 || lines > 1000) throw new LoopError(400, 'Enter a log limit from 1 to 1000 lines.');
    return { id, runs: entry.agentLoop?.history ?? [], log: await tailLogs({ captured: logFile(id), lines }) };
  }

  function reconcile() {
    for (const run of active.values()) {
      if (!sameApp(run.entry, find(run.id))) run.controller.abort('app-changed');
    }
  }

  async function checkDue() {
    if (closed || [...active.values()].some(run => run.scheduled)) return;
    const entries = Object.values(state.read().apps).filter(({ manifest: { id }, agentLoop }) =>
      agentLoop?.schedule?.enabled && Date.parse(agentLoop.schedule.nextRun) <= now() && !active.has(id) && canStart(id));
    entries.sort((a, b) => Date.parse(a.agentLoop.schedule.nextRun) - Date.parse(b.agentLoop.schedule.nextRun));
    for (const entry of entries) {
      const name = await startName(entry);
      if (closed) return;
      if (name && !active.has(entry.manifest.id) && canStart(entry.manifest.id) && begin(entry, name, { scheduled: true })) return;
    }
  }

  function tick() {
    scheduling ??= checkDue().catch(() => log('Could not check the agent loop schedule.'))
      .finally(() => { scheduling = undefined; });
    return scheduling;
  }

  // A feature that declares an agent run (manifest feature.agentLoop, for example Kempt's Community intel) needs the
  // app's schedule to do anything. Turning it on starts one with the person's agent (every 8 h, up to 15 min), first
  // run due at once, unless a schedule is already on. The schedule remembers the feature (byFeature): turning the
  // feature off stops that schedule and its run. A schedule the person set or changed themselves is left alone.
  async function featureOn(id, featureId, agent) {
    const entry = entryFor(id);
    const current = entry.agentLoop?.schedule;
    if (current?.enabled) return { schedule: 'kept', loop: view(id, true) };
    if (!await startName(entry)) return { schedule: 'unavailable' };
    const pick = loopAgents.includes(agent) ? agent : loopAgents.includes(current?.agent) ? current.agent : 'claude';
    // The first run is due at once; the scheduler starts it when AgentHub's current work (this change) is done.
    change(id, loop => ({ ...loop, schedule: {
      ...scheduleFor({ enabled: true, agent: pick, ...FEATURE_LOOP }, null, now()), nextRun: iso(now()), byFeature: featureId } }));
    changed(id);
    return { schedule: 'started', agent: pick, loop: view(id, true) };
  }

  async function featureOff(id, featureId) {
    const entry = find(id);
    if (entry?.agentLoop?.schedule?.byFeature !== featureId) return { schedule: 'kept' };
    change(id, loop => ({ ...loop, schedule: { ...loop.schedule, enabled: false, nextRun: null, byFeature: undefined } }));
    changed(id);
    await stop(id);
    return { schedule: 'stopped' };
  }

  return {
    prompt, get, list, set, runNow, stop, history, reconcile, tick, featureOn, featureOff,
    scope(token) {
      const run = tokens.get(token);
      if (run && !run.controller.signal.aborted && sameApp(run.entry, find(run.id))) {
        return { id: run.id, signal: run.controller.signal };
      }
    },
    start() {
      if (timer || closed) return;
      try {
        for (const name of readdirSync(logs)) {
          if (/^config-[a-zA-Z0-9]{6}$/.test(name)) rmSync(join(logs, name), { recursive: true, force: true });
        }
      } catch (error) {
        if (error.code !== 'ENOENT') log('Could not remove a temporary agent loop configuration.');
      }
      for (const [id, entry] of Object.entries(state.read().apps)) {
        const pending = entry.agentLoop?.pending;
        if (!pending) continue;
        change(id, loop => ({ ...loop, pending: undefined, history: [
          { ...pending, endedAt: iso(now()), exitCode: null, reason: 'interrupted' }, ...(loop.history ?? []),
        ].slice(0, HISTORY_LIMIT) }));
      }
      timer = setInterval(tick, interval);
      timer.unref();
      void tick();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      for (const run of active.values()) run.controller.abort('hub-stopped');
      await Promise.all([...active.values()].map(run => run.done));
    },
  };
}
