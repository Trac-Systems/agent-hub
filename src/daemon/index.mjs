import { createServer } from 'node:net';
import { appendFileSync, chmodSync, readFileSync, rmSync, renameSync, watch, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { version } from '../version.mjs';
import { createAppUsage } from '../notify/app-usage.mjs';
import { ensureHome, hubPaths } from '../paths.mjs';
import { createActivity } from '../activity.mjs';
import { createKeychain, missingSecrets } from '../secrets/keychain.mjs';
import { createRedactor } from '../secrets/redact.mjs';
import { Gateway, prefixedName, skillUri } from '../gateway/index.mjs';
import { Supervisor } from '../supervisor/index.mjs';
import { createHubTools, hubPromptNames, hubToolNames } from '../tools/hub-tools.mjs';
import { acquirePid, clearStaleSocket } from './instance.mjs';
import { RpcError, RpcPeer } from './rpc.mjs';
import { loadInstall, loadState } from './services.mjs';
import { writeJsonAtomic } from '../state.mjs';
import { listenPage } from '../page/server.mjs';
import { createPageEvents } from '../page/events.mjs';
import { createApprovals } from '../page/approvals.mjs';
import { createInbox } from '../page/inbox.mjs';
import { createAlerts } from '../notify/alerts.mjs';
import { loopExtras } from '../manifest/features.mjs';
import { createMachines } from '../notify/machines.mjs';
import { appApiEnv, appApiSecret, createAppApi } from '../notify/app-api.mjs';
import { createKeyRequests } from '../page/key-requests.mjs';
import { KeysService } from '../keys/index.mjs';
import { KeysError } from '../keys/error.mjs';
import { createPageInstalls } from '../page/installs.mjs';
import { createPageApi } from '../page/api.mjs';
import { hidePrivateLinks } from '../secrets/public-data.mjs';
import { activityView } from '../page/views.mjs';
import { HubUpdater, launchHandoff } from '../updates/hub.mjs';
import { pendingHandoff } from '../updates/hub-launch.mjs';
import { createInstallCounter } from '../counter.mjs';
import { createAgentLoops } from '../agent-loop/index.mjs';

const ELICITATION = 'elicitation/create';

export async function startDaemon({
  paths = hubPaths(), keychain = createKeychain({ paths }), installFactory = loadInstall,
  supervisorOptions = {}, pageOptions = {}, handoffId, counterOptions = {}, loopOptions = {}, notifyOptions = {},
} = {}) {
  ensureHome(paths);
  const release = acquirePid(paths);
  if (!release) return undefined;
  const redactor = createRedactor();
  function log(message) {
    try {
      appendFileSync(join(paths.logs, 'hub.log'), new Date().toISOString() + ' ' + hidePrivateLinks(redactor.text(message)) + '\n', { mode: 0o600 });
    } catch {}
  }

  let server, gateway, supervisor, watcher, install, updateSchedule, stagingPrune, closing, starting;
  let page, events, approvals, keys, hubUpdater, handoff, ready, counter, agentLoops, alerts, machines, pagePublished = false;
  const peers = new Set();
  const agents = new Map();
  const mutations = new Set();
  const appWork = new Map();
  const keyMaintenance = new Set();
  const deferredMcp = new Map();
  let gatingWork = 0, epoch = 0;
  const stopSignals = ['SIGTERM', 'SIGINT'];
  const shutdown = () => { void close().catch(error => log(error.message)); };

  function close() {
    if (!closing) closing = (async () => {
      for (const signal of stopSignals) process.removeListener(signal, shutdown);
      watcher?.close();
      updateSchedule?.stop();
      clearInterval(stagingPrune);
      counter?.stop();
      hubUpdater?.close();
      approvals?.close();
      events?.close();
      const loopsClosed = agentLoops?.close();
      alerts?.close();
      machines?.close();
      const pageClosed = page?.close();
      const closed = new Promise(resolve => server ? server.close(resolve) : resolve());
      for (const peer of peers) peer.close();
      try {
        await Promise.allSettled([...mutations]);
        keys?.close();
        const results = await Promise.allSettled([
          loopsClosed, gateway?.close(), supervisor?.close(), starting, Promise.resolve().then(() => install?.close?.()),
        ]);
        for (const result of results) if (result.status === 'rejected') log(result.reason.message);
        await Promise.all([closed, pageClosed]);
        log('AgentHub stopped.');
      } finally {
        try {
          if (pagePublished && !handoff && !(handoffId && pendingHandoff(paths)?.id === handoffId)) {
            rmSync(paths.page, { force: true });
            rmSync(paths.pageToken, { force: true });
          }
        } finally { release(); }
      }
    })();
    return closing;
  }

  function runMutation(operation) {
    if (closing) throw new Error('AgentHub is stopping.');
    epoch++;
    const mutation = Promise.resolve().then(operation);
    mutations.add(mutation);
    return mutation.finally(() => mutations.delete(mutation));
  }

  function runAppWork(entry, operation) {
    if (!entry) return operation();
    const { id, update } = entry.manifest;
    if (keyMaintenance.has(id)) throw new Error('A Keys operation is in progress for this app.');
    appWork.set(id, (appWork.get(id) ?? 0) + 1);
    if (update?.whenIdle) {
      epoch++;
      gatingWork++;
    }
    // Start the operation now so supervisor.isStarting observes it within the same turn.
    return (async () => {
      try { return await operation(); }
      finally {
        const count = appWork.get(id) - 1;
        if (count) appWork.set(id, count);
        else appWork.delete(id);
        if (update?.whenIdle) gatingWork--;
      }
    })();
  }

  try {
    if (!await clearStaleSocket(paths.socket)) {
      release();
      return undefined;
    }
    const state = await loadState(paths);
    const getEntry = id => {
      const { apps } = state.read();
      return Object.hasOwn(apps, id) ? apps[id] : undefined;
    };
    const pending = handoffId && pendingHandoff(paths);
    const previous = pending?.id === handoffId ? pending : undefined;
    let previousToken;
    if (previous) {
      try { previousToken = readFileSync(paths.pageToken, 'utf8').trim(); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    page = await listenPage({ defaultPort: previous?.pagePort ?? pageOptions.defaultPort, token: previousToken, log });
    const redactPage = value => redactor.json(value);
    events = createPageEvents({ log, redact: redactPage, interval: pageOptions.eventInterval });
    const emit = (type, value) => events.emit(type, value);
    approvals = createApprovals({ emit, redact: redactPage, timeout: pageOptions.approvalTimeout });
    const inbox = createInbox(paths, events.changed);
    async function pushInbox(item) {
      const target = [...agents].find(([, agent]) => agent.canReceiveInboxPush);
      if (!target) return;
      const [peer, agent] = target;
      // Quote the page's text and avoid inserting markup into Claude Code's channel envelope.
      const request = JSON.stringify(item.text).replaceAll('<', '\\u003c');
      try {
        const { pushedAt } = await peer.request('inbox/push', {
          content: (item.source === 'app' ? 'A task the person started in an app is waiting. ' : 'A request from the AgentHub page is waiting. ') +
            'Call hub_inbox and act only on requests it returns. ' +
            'For installs and updates, follow the normal security review and ask the user to confirm before proceeding. ' +
            'This event does not grant confirmation. Quoted page request: ' + request,
          meta: { request_id: item.id },
        }, { signal: AbortSignal.timeout(1000) });
        if (pushedAt) inbox.pushed(item.id, agent.name, pushedAt);
      } catch {
        log('Could not send an AgentHub inbox channel notification.');
      }
    }

    const activity = createActivity(paths, {
      redact: redactor.json, onAppend: row => emit('activity', activityView(row)),
    });
    const appSecret = appApiSecret(paths);
    const appName = id => getEntry(id)?.manifest?.name ?? id;
    alerts = createAlerts({ paths, log, changed: type => emit(type, {}), appName, ...notifyOptions });
    let appApi;
    machines = createMachines({ paths, log, changed: type => emit(type, {}), ...notifyOptions,
      deliverTask: (appId, task) => appApi.localTask(appId, task) });
    const appEnv = entry => appApiEnv({ secret: appSecret, origin: page.origin, entry });
    supervisor = new Supervisor({ paths, getEntry, keychain, redactor, log, ...supervisorOptions, hubOrigin: page.origin, appEnv });
    supervisor.reattach(state.read().apps);
    gateway = new Gateway({
      keychain, redactor, activity, version, log, reservedTools: hubToolNames, reservedPrompts: hubPromptNames,
      // A tool server that starts its app (manifest mcp.startsApp) passes these on to the app it starts.
      startEnv: entry => ({ ...(page.origin ? { AGENT_HUB_ORIGIN: page.origin } : {}), ...appEnv(entry) }),
    });
    agentLoops = createAgentLoops({
      paths, state, gateway, redactor, log, changed: id => emit('loop', { id }), runAppWork,
      canStart: id => !closing && !mutations.size && !keyMaintenance.has(id), ...loopOptions,
    });
    hubUpdater = new HubUpdater({
      paths, state, supervisor, activity, changed: events.changed,
      switchEpoch: () => closing || gatingWork || mutations.size ? undefined : epoch,
      startSwitch(target) {
        handoff = launchHandoff(paths, { target, pagePort: page.port });
        shutdown();
      },
    });
    install = await installFactory({ paths, state, activity, supervisor, hubUpdater, keychain, now: Date.now });
    async function reconcileApps() {
      agentLoops.reconcile();
      const { apps } = state.read();
      for (const [id, installedApp] of deferredMcp) {
        const entry = apps[id];
        if (entry?.app !== installedApp || (await supervisor.status(id).catch(() => ({}))).running) deferredMcp.delete(id);
      }
      const enabled = Object.fromEntries(Object.entries(apps).map(([id, entry]) => [id,
        entry.failedInstall || keyMaintenance.has(id) || deferredMcp.has(id)
          ? { ...entry, settings: { ...entry.settings, enabled: false } } : entry]));
      await gateway.reconcile(enabled);
    }
    const keyRequests = createKeyRequests(() => emit('keys', {}));
    keys = new KeysService({
      paths, state, supervisor, keychain, redactor, activity,
      stable: operation => install?.withInstalledApps ? install.withInstalledApps(operation) : Promise.resolve().then(operation),
      async withAppMaintenance(ids, operation) {
        if (ids.some(id => appWork.has(id) || supervisor.isStarting(id))) {
          throw new KeysError('Wait for the app’s current work to finish, then try the Keys operation again.');
        }
        for (const id of ids) keyMaintenance.add(id);
        let resume;
        try {
          resume = await supervisor.pauseRestarts(ids);
          await reconcileApps();
          return await operation();
        } finally {
          try {
            // A tool server that starts the app must wait until a stopped app is started.
            for (const id of ids) {
              const entry = getEntry(id);
              if (entry?.manifest.mcp?.startsApp) deferredMcp.set(id, entry.app);
              keyMaintenance.delete(id);
            }
            await reconcileApps();
          } catch { log('Could not reconnect app tools after the Keys operation.'); }
          finally { resume?.(); }
        }
      },
    });
    const synchronize = async () => {
      // The install service selects the release in state before its startup and health checks finish.
      if (closing || mutations.size) return;
      try { await reconcileApps(); }
      catch (error) { log('Could not refresh the app list. ' + error.message); }
      events.changed();
    };
    const pageInstalls = createPageInstalls({ paths, state, emit, redact: hidePrivateLinks, log,
      missingSecrets: manifest => missingSecrets(manifest, keychain, { requireKeychain: true }), mutate: operation =>
      runMutation(operation).finally(synchronize) });
    const tools = createHubTools({
      supervisor, gateway, activity, state, install: () => install,
      hubUpdateStatus: () => hubUpdater.status,
      agents: () => [...agents.values()].map(({ name, version, pid }) => ({ name, version, pid })),
      readInbox: inbox.read, takeInbox: inbox.take, acknowledgeInbox: inbox.acknowledge,
      onChange: synchronize, runMutation, pageInstalls, keys, keyRequests, runAppWork,
      onKeysChange: () => emit('keys', {}), agentLoops,
    });
    counter = createInstallCounter({ paths, version, log, changed: () => events.changed?.(), ...counterOptions });
    counter.start();
    page.setHandler(createPageApi({
      paths,
      state, supervisor, gateway, keychain, activity, install, installs: pageInstalls, inbox, pushInbox, approvals, events,
      hubUpdateStatus: () => hubUpdater.status,
      agents: () => [...agents.values()], synchronize, runAppWork, redact: redactPage, log, fetch: pageOptions.fetch,
      keys, keyRequests, runMutation, counter, agentLoops, alerts, machines,
    }));
    appApi = createAppApi({ secret: appSecret, state, alerts, machines, inbox, pushInbox, prefixedName,
      appUsage: createAppUsage({ paths, state, version }),
      agentLoop: id => agentLoops.get(id).catch(() => null),
      connectedAgents: () => [...agents.values()].filter(agent => agent.role !== 'agent-loop' && agent.role !== 'cli') });
    page.setAppApi(appApi.handle);
    alerts.start();
    machines.start();
    pagePublished = true;
    const tokenFile = paths.pageToken + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tokenFile, page.token + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(tokenFile, paths.pageToken);
    } finally { rmSync(tokenFile, { force: true }); }
    writeJsonAtomic(paths.page, { port: page.port });
    await synchronize();
    watcher = watch(paths.home, (_event, filename) => {
      if (filename === null || filename === basename(paths.state)) void synchronize();
    });
    watcher.on('error', () => log('Could not watch the installed app list.'));
    gateway.on('notification', method => {
      for (const peer of agents.keys()) peer.notify(method);
      events.changed();
    });

    async function scopedAgentRequest(appId, method, params, context) {
      // Tools of apps that a turned-on feature requires, as listed by that feature (for example Rocket's community tools).
      const extras = () => {
        const entry = getEntry(appId);
        return entry ? loopExtras(entry, state.read().apps).tools : [];
      };
      switch (method) {
        case 'tools/list': {
          const own = await gateway.list('tools', { appId });
          const more = [];
          for (const [depId, names] of Map.groupBy(extras(), t => t.appId)) {
            const allowed = new Set(names.map(t => t.name));
            more.push(...(await gateway.list('tools', { appId: depId })).filter(tool => allowed.has(tool.name)));
          }
          return { tools: [...own, ...more] };
        }
        case 'tools/call': {
          if (typeof params.name !== 'string' || hubToolNames.includes(params.name)) {
            throw new RpcError(-32602, 'Only this app’s tools are available during an agent loop.');
          }
          const extra = extras().find(t => t.name === params.name);
          if (extra) return runAppWork(getEntry(extra.appId), () => gateway.callTool(params, { ...context, appId: extra.appId }));
          return runAppWork(getEntry(appId), () => gateway.callTool(params, { ...context, appId }));
        }
        case 'prompts/list': return { prompts: [] };
        // The app's own manual (SKILL.md) only: start prompts point the agent to it for formats and rules.
        case 'resources/list':
          return { resources: (await gateway.list('resources', { appId })).filter(({ uri }) => uri === skillUri(appId)) };
        case 'resources/read':
          if (params?.uri !== skillUri(appId)) throw new RpcError(-32602, 'Only this app’s manual is available during an agent loop.');
          return gateway.readResource(params, context);
        case 'resources/templates/list': return { resourceTemplates: [] };
        default: throw new RpcError(-32601, 'Only this app’s tools are available during an agent loop.');
      }
    }

    server = createServer(socket => {
      let session;
      const peer = new RpcPeer(socket, {
        redact: redactor.json,
        handle: async (method, params, context) => {
          if (method === 'hello' && !session) {
            const { agent, pid, role, elicitation, canReceiveInboxPush, loopToken } = params;
            if (typeof agent?.name !== 'string' || typeof agent.version !== 'string' || !Number.isSafeInteger(pid) || pid < 1) {
              throw new RpcError(-32602, 'Send the agent name, version, and process ID.');
            }
            if (role === 'agent-loop' && !agentLoops.scope(loopToken)) {
              throw new RpcError(-32602, 'This agent loop is no longer active.');
            }
            session = { name: agent.name, version: agent.version, pid, role, loopToken, elicitation: elicitation === true };
            if (role !== 'cli' && role !== 'agent-loop') {
              const kind = /desktop|extension|vscode|cursor/i.test(session.name) ? 'extension' : 'terminal';
              agents.set(peer, {
                name: session.name, version: session.version, pid, kind, connectedAt: new Date().toISOString(),
                canReceiveInboxPush: canReceiveInboxPush === true,
              });
              events.changed();
            }
            return { version };
          }
          if (!session) throw new RpcError(-32600, 'Send hello to AgentHub first.');
          const { id, signal } = context;
          const progress = params?._meta?.progressToken !== undefined
            ? value => peer.notify('notifications/progress', { requestId: id, value })
            : undefined;
          if (session.role === 'agent-loop') {
            const scope = agentLoops.scope(session.loopToken);
            if (!scope) throw new RpcError(-32600, 'This agent loop is no longer active.');
            return scopedAgentRequest(scope.id, method, params, {
              signal: AbortSignal.any([signal, scope.signal]), progress, agent: session.name,
            });
          }
          if (method.startsWith('agent-loop/')) {
            if (session.role !== 'cli') throw new RpcError(-32601, 'Use agent-hub loop.');
            switch (method) {
              case 'agent-loop/list': return agentLoops.list();
              case 'agent-loop/get': return agentLoops.get(params.id);
              case 'agent-loop/set': return agentLoops.set(params.id, params.schedule);
              case 'agent-loop/run': return agentLoops.runNow(params.id);
              default: throw new RpcError(-32601, 'Unknown agent loop command.');
            }
          }
          switch (method) {
            case 'daemon/health':
              return { ready: ready === true && !closing, pid: process.pid, version };
            case 'daemon/status':
              return redactor.json({ running: true, pid: process.pid, version, ...await tools.status() });
            case 'daemon/stop':
              if (session.role !== 'cli') throw new RpcError(-32601, 'Use agent-hub stop.');
              if (params.all === true) await runMutation(() => {
                if (keyMaintenance.size) throw new Error('Wait for the Keys operation before stopping the apps.');
                return supervisor.stopAll(state.read().apps);
              });
              setImmediate(shutdown);
              return { pid: process.pid };
            case 'tools/list':
              return { tools: [...tools.tools, ...await gateway.list('tools')] };
            case 'tools/call': {
              const call = async () => {
                if (hubToolNames.includes(params.name)) return redactor.json(await tools.call(params, { agent: session.name }));
                const entry = typeof params.name === 'string' && Object.values(state.read().apps).find(item =>
                  params.name.startsWith(prefixedName(item.manifest, '')));
                return runAppWork(entry, () => gateway.callTool(params, {
                  signal, progress, agent: session.name,
                  ask: (name, tool, details) => approvals.request({
                    ...details, name, tool, signal,
                    ask: session.elicitation ? async (_name, _tool, promptSignal, message) => {
                      const result = await peer.request(ELICITATION, { requestId: id, message }, { signal: promptSignal });
                      return result?.action === 'accept' && result.content?.approve === true;
                    } : undefined,
                  }),
                }));
              };
              const result = await call();
              if (session.role === 'cli' || signal.aborted) return result;
              try {
                const note = inbox.reminder();
                if (note) {
                  const withNote = { ...result, content: [...(result.content ?? []), note] };
                  // Clients such as Claude Code show structuredContent instead of content when both exist, so the note
                  // goes there too, unless the tool declares an output schema that an extra field could break.
                  const structured = result.structuredContent;
                  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
                    const definition = [...tools.tools, ...await gateway.list('tools')].find(tool => tool.name === params.name);
                    if (!definition?.outputSchema) withNote.structuredContent = { ...structured, agentHubInbox: note.text };
                  }
                  return withNote;
                }
              } catch {
                log('Could not record an AgentHub inbox reminder.');
              }
              return result;
            }
            case 'prompts/list':
              return { prompts: [...tools.prompts, ...await gateway.list('prompts')] };
            case 'prompts/get':
              return hubPromptNames.includes(params.name) ? tools.getPrompt(params) : gateway.getPrompt(params, { signal, progress });
            case 'resources/list':
              return { resources: await gateway.list('resources') };
            case 'resources/templates/list':
              return { resourceTemplates: await gateway.list('resourceTemplates') };
            case 'resources/read':
              return gateway.readResource(params, { signal, progress });
            default:
              throw new RpcError(-32601, 'Unknown AgentHub method.');
          }
        },
      });
      peers.add(peer);
      peer.once('close', () => {
        peers.delete(peer);
        if (agents.delete(peer)) events.changed();
      });
    });

    for (const signal of stopSignals) process.once(signal, shutdown);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(paths.socket, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    server.on('error', error => log(error.message));
    if (process.platform !== 'win32') chmodSync(paths.socket, 0o600);
    ready = true;
    agentLoops.start();
    log('AgentHub is running.');
    updateSchedule = install?.scheduleUpdates?.({ onError: error => log('Could not check for updates. ' + error.message) });
    // Unfinished installs left from earlier sessions would show as "installing" forever.
    const prune = () => install?.pruneStaging?.().catch(error => log('Could not clean up staged releases. ' + error.message));
    prune();
    stagingPrune = setInterval(prune, 60 * 60_000);
    stagingPrune.unref?.();
    starting = Promise.allSettled(Object.entries(state.read().apps)
      .filter(([, entry]) => entry.settings?.autostart && entry.settings?.enabled !== false && !entry.stopped && !entry.failedInstall)
      .map(([id]) => supervisor.start(id).catch(error => log('Could not start ' + id + '. ' + error.message))));
    return { close, dashboard: id => supervisor.dashboard(id) };
  } catch (error) {
    log(error.message);
    await close();
    throw error;
  }
}
