import { featureViews, setFeature } from '../manifest/features.mjs';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { reviewPrompt } from '../instructions.mjs';
import { trustLabel } from '../sources/reviewed.mjs';
import { sourceView } from '../sources/index.mjs';
import { markUserStopped } from '../state.mjs';
import { scanSummaryText } from '../security/report.mjs';
import { KeysError } from '../keys/error.mjs';
import { loopAgents, loopIntervals } from '../agent-loop/index.mjs';

const string = { type: 'string', minLength: 1 };
const bool = { type: 'boolean' };
const id = { type: 'string', pattern: '^[a-z0-9-]{2,40}$' };
const choice = (...values) => ({ type: 'string', enum: values });
const integer = (min, max) => ({ type: 'integer', minimum: min, maximum: max });
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const array = items => ({ type: 'array', items });
const staged = { stagingId: string };
const confirm = { ...staged, userConfirmed: bool, data: string,
  acceptWarnings: { ...bool, description: 'Set only after the user explicitly accepts warnings for a community release.' } };

const tools = [
  ['status', 'Show installed apps, pending updates, connected agents, and the inbox count.', {}],
  ['start', 'Start an app or attach to the running copy.', { id }, ['id']],
  ['stop', 'Stop an app after checking whether it is safe to stop.', { id, force: bool }, ['id']],
  ['logs', 'Read recent lines from an app log.', { id, lines: integer(1, 1000) }, ['id']],
  ['activity', 'Read recent hub activity.', { limit: integer(0, 1000), kind: string }],
  ['inbox', 'Claim waiting AgentHub page requests. To mark claimed requests handled, call again with handledIds after dealing with them.', {
    handledIds: { ...array(string), description: 'IDs of requests already handled. This call only acknowledges those requests.' },
  }],
  ['settings', 'Read or change an app’s autostart and money approval settings.', {
    id, autostart: bool, moneyApproval: choice('agent', 'ask'),
  }, ['id']],
  ['agent_loop', 'List apps with an agent loop, read an app’s settings, or change them after the user explicitly agrees.', {
    id, enabled: bool, agent: choice(...loopAgents), everyHours: { type: 'integer', enum: loopIntervals }, maxMinutes: integer(10, 120),
    userConfirmed: { ...bool, description: 'Set to true only after the user explicitly agrees to these agent loop settings.' },
  }],
  ['feature', 'List an app’s optional features, or turn one on or off after the user explicitly agrees. A feature that needs another app answers with the app to install first (use hub_install_plan for it).', {
    id, feature: { type: 'string', pattern: '^[a-z0-9-]{2,30}$' }, enabled: bool,
    agent: { type: 'string', enum: ['claude', 'codex'], description: 'For a feature that runs the app’s agent: the agent the user picked. Turning it on starts the schedule (every 8 h, first run now).' },
    userConfirmed: { ...bool, description: 'Set to true only after the user explicitly agrees to turn this feature on or off.' },
  }, ['id']],
  ['search', 'Search the configured sources for apps. Leave the query empty to list every app.', {
    query: { type: 'string', description: 'Words to match in the id, name or description. Empty lists all.' },
  }],
  ['install_plan', 'Stage an app for review before installing it.', { ref: string }, ['ref']],
  ['security_scan', 'Scan a staged app before review or read a page of findings from its scan.', {
    ...staged, rule: { ...string, description: 'A rule ID from the scan summary.' },
    page: { ...integer(1, 1_000_000), description: 'Findings page, starting at 1.' },
  }, ['stagingId']],
  ['submit_review', 'Record the security review for this staged release with file and line evidence.', {
    ...staged,
    review: object({
      verdict: choice('pass', 'warn', 'fail'), summary: string,
      findings: array({
        type: 'object', properties: { file: string, line: { type: 'integer', minimum: 1 }, evidence: string },
        required: ['file', 'evidence'],
        anyOf: [{ required: ['line'] }, { properties: { file: { pattern: ':[1-9][0-9]*$' } } }],
      }),
      checked: { ...array(string), minItems: 1, description: 'Include the exact rule ID of every warning group you reviewed.' },
    }, ['verdict', 'summary', 'findings', 'checked']),
  }, ['stagingId', 'review']],
  ['confirm_install', 'Install the reviewed release after the user confirms.', confirm, ['stagingId']],
  ['update_plan', 'Stage the next release for review and show what changed.', { id }, ['id']],
  ['confirm_update', 'Update to the reviewed release after the user confirms.', {
    ...confirm, acceptNewPublisherKey: { ...bool, description: 'Set only after the user approves a changed publisher key.' },
  }, ['stagingId']],
  ['rollback', 'Switch to the previously installed release.', { id }, ['id']],
  ['uninstall', "Uninstall an app. An app's data, including its wallets and keys, is never deleted. Removing the data folder moves it to the hub's archive. Set keepData to false to archive managed data.", { id, keepData: bool }, ['id']],
  ['keys', 'List app key declarations, public information, identity sharing targets and data archives.', {}],
  ['keys_backup', 'Ask the owner to create an encrypted key backup on the AgentHub page.', { appId: id, keyId: string }],
  ['keys_restore', 'Ask the owner to preview and confirm a key restore on the AgentHub page.', {}],
  ['keys_share', 'Copy a shareable network identity to another app after the user explicitly confirms.',
    { fromApp: id, fromKey: string, toApp: id, toKey: string, userConfirmed: bool },
    ['fromApp', 'fromKey', 'toApp', 'toKey', 'userConfirmed']],
  ['sources', 'List, refresh, add, or remove app sources. Each source has a trust level: the built-in Trac list is ' +
    'official ("verified"); "Reviewed by Trac" (built in) marks exact community releases Trac reviewed and co-signed; every ' +
    'other source is community. App IDs of official apps are reserved: no other source can offer or install an app with an ' +
    'official app\'s ID. Every install, whatever its source, still gets the security review and the user\'s approval.', {
    action: choice('list', 'refresh', 'add', 'remove'), url: string, id: string,
  }],
  ['hold', 'Pause or resume update offers for an app.', { id, hold: bool }, ['id', 'hold']],
  ['skip', 'Skip a specific app update.', { id, version: string }, ['id', 'version']],
].map(([name, description, properties, required]) => ({
  name: 'hub_' + name, description, inputSchema: object(properties, required),
}));

export const hubToolNames = tools.map(tool => tool.name);
export const hubPromptNames = ['install', 'update'];
const validator = new AjvJsonSchemaValidator();
const validations = new Map(tools.map(({ name, inputSchema }) => [name, validator.getValidator(inputSchema)]));

function response(value, compact = false) {
  const result = Array.isArray(value) ? { items: value } : (value ?? { ok: true });
  const structuredContent = typeof result === 'object' ? result : { value: result };
  const text = compact && Array.isArray(structuredContent.groups) && structuredContent.counts
    ? scanSummaryText(structuredContent) : JSON.stringify(structuredContent, null, compact ? 0 : 2);
  return { content: [{ type: 'text', text }], structuredContent };
}

function failure(error) {
  return { content: [{ type: 'text', text: error.message ?? String(error) }], isError: true,
    ...(error.requirement && { structuredContent: { requiresAgentHub: error.requirement, hubUpdate: error.hubUpdate } }),
  };
}

export function createHubTools({
  supervisor, gateway, activity, state, install, agents, readInbox, onChange, runMutation = run => run(),
  takeInbox = readInbox, acknowledgeInbox = () => {}, pageInstalls, hubUpdateStatus = () => undefined,
  keys, keyRequests, agentLoops, onKeysChange = () => {}, runAppWork = (_entry, run) => run(),
}) {
  const service = async () => {
    const instance = await install();
    if (!instance) throw new Error('Install and update support is unavailable in this build.');
    return instance;
  };
  const change = async run => {
    try { return await runMutation(run); }
    finally { await onChange(); }
  };
  const lookup = (entries, key) => {
    if (!Object.hasOwn(entries, key)) throw new Error(`App "${key}" is not installed.`);
    return entries[key];
  };
  function keysService() {
    if (!keys || !keyRequests) throw new KeysError('Keys are unavailable in this build.');
    return keys;
  }
  async function status() {
    const entries = state.read().apps;
    const updates = async () => {
      try { return { pending: await (await install())?.updates() ?? [] }; }
      catch (error) { return { pending: [], updatesError: error.message }; }
    };
    const processes = Object.entries(entries).map(async ([id, entry]) => {
      let process;
      try { process = await (supervisor.observedStatus?.(entry) ?? supervisor.status(entry)); }
      catch (error) { process = { running: null, statusError: error.message }; }
      return {
        id, version: entry.version ?? entry.manifest.version, trust: entry.trust ?? 'community', ...trustLabel(entry.trust),
        ...(entry.sourceId && { sourceId: entry.sourceId }),
        ...process, ...gateway.status(id),
      };
    });
    const [apps, { pending, updatesError }, inbox] = await Promise.all([
      Promise.all(processes), updates(), readInbox(),
    ]);
    const items = Array.isArray(pending) ? pending : pending?.items ?? [];
    const current = state.read().apps;
    for (const summary of apps) {
      const revocation = current[summary.id]?.revocation;
      if (revocation && summary.version === revocation.version) Object.assign(summary, { revoked: true, revocation });
      summary.pendingUpdates = items.filter(update => (update.id ?? update.appId) === summary.id);
    }
    const hubUpdate = items.find(update => update.kind === 'hub');
    const updateStatus = hubUpdateStatus();
    return { apps, agents: agents(), inboxCount: inbox.length, ...(updatesError && { updatesError }),
      ...((hubUpdate || updateStatus) && { hubUpdate: { ...hubUpdate, ...updateStatus } }),
    };
  }

  const handlers = {
    hub_status: status,
    hub_start: ({ id }) => runAppWork(lookup(state.read().apps, id), () => {
      markUserStopped(state, id, false);
      return Promise.resolve(supervisor.start(id)).then(async result => {
        await onChange();
        return result;
      });
    }),
    hub_stop: ({ id, force }) => runAppWork(lookup(state.read().apps, id), async () => {
      const result = await supervisor.stop(id, { force });
      markUserStopped(state, id, true);
      return result;
    }),
    hub_logs: async ({ id, lines = 50 }) => ({ id, logs: await supervisor.logs(id, lines) }),
    hub_activity: args => activity.readActivity(args),
    hub_inbox: ({ handledIds }) => {
      if (handledIds === undefined) return takeInbox();
      acknowledgeInbox(handledIds);
    },
    hub_settings: async ({ id, autostart, moneyApproval }) => {
      const snapshot = state.read();
      const entry = lookup(snapshot.apps, id);
      const settings = { autostart: false, moneyApproval: 'agent', ...entry.settings };
      if (autostart !== undefined || moneyApproval !== undefined) {
        if (autostart !== undefined) settings.autostart = autostart;
        if (moneyApproval !== undefined) settings.moneyApproval = moneyApproval;
        entry.settings = settings;
        state.write(snapshot);
        await onChange();
      }
      return { id, ...settings };
    },
    hub_agent_loop: ({ id, userConfirmed, ...schedule }) => {
      if (!Object.keys(schedule).length) return id ? agentLoops.get(id) : agentLoops.list();
      if (userConfirmed !== true) throw new Error('The user must explicitly confirm changes to the agent loop.');
      if (!id) throw new Error('Enter the app ID for the agent loop.');
      return agentLoops.set(id, schedule);
    },
    hub_feature: async ({ id, feature, enabled, agent, userConfirmed }) => {
      const { apps } = state.read();
      if (!Object.hasOwn(apps, id)) throw new Error('This app is not installed.');
      if (feature === undefined || enabled === undefined) return { id, features: featureViews(apps[id], apps) };
      if (userConfirmed !== true) throw new Error('The user must explicitly agree to turn this feature on or off.');
      try { return await change(() => setFeature({ state, supervisor, runAppWork, activity, agentLoops }, id, feature, enabled, { agent })); }
      catch (error) { if (error.fields?.needs) error.message += ' Needed apps: ' + error.fields.needs.join(', ') + '.'; throw error; }
    },
    hub_search: async ({ query = '' }) => (await service()).search(query),
    hub_install_plan: ({ ref }) => plan(() => service().then(installer => installer.plan(ref)), { ref }),
    hub_security_scan: ({ stagingId, rule, page }) => track('scan', async () => {
      const instance = await service();
      return rule === undefined && page === undefined ? instance.scan(stagingId) : instance.scan(stagingId, { rule, page });
    }, { stagingId }),
    hub_submit_review: ({ stagingId, review }, { agent }) =>
      track('review', async () => (await service()).submitReview(stagingId, review), { stagingId, agent }),
    hub_confirm_install: confirmRelease,
    hub_update_plan: ({ id }) => plan(() => service().then(installer => installer.updatePlan(id)), { id }),
    hub_confirm_update: confirmRelease,
    hub_rollback: ({ id }) => change(async () => (await service()).rollback(id)),
    hub_uninstall: ({ id, keepData = true }) => change(async () => (await service()).uninstall(id, { keepData })),
    hub_keys: () => keysService().list(),
    hub_keys_backup: args => {
      const filter = keysService().validateSelection(args);
      return keyRequests.create('backup', filter);
    },
    hub_keys_restore: () => {
      keysService();
      return keyRequests.create('restore');
    },
    hub_keys_share: ({ fromApp, fromKey, toApp, toKey, userConfirmed }) => {
      if (userConfirmed !== true) throw new KeysError('The user must explicitly confirm identity sharing.');
      return change(() => keysService().share(fromApp, fromKey, toApp, toKey)).finally(onKeysChange);
    },
    hub_sources: async ({ action = 'list', url, id }) => {
      const { sources } = await service();
      if (action === 'add') {
        if (!url) throw new Error('Enter the source URL.');
        return sources.add(url);
      }
      if (action === 'remove') {
        if (!id) throw new Error('Enter the source ID.');
        return sources.remove(id);
      }
      if (action === 'refresh') {
        if (!id) throw new Error('Enter the source ID.');
        return sources.refresh(id);
      }
      // Same shape as before (agents get it as `items`), now with each source's name and trust level.
      const all = await (sources.catalogSources?.() ?? sources.list());
      return all.map(source => {
        const { count, lastError, ...view } = sourceView(source, sources.sourceStatus?.get(source.id));
        return { ...view, ...(lastError && { lastError }) };
      });
    },
    hub_hold: async ({ id, hold }) => (await service()).hold(id, hold),
    hub_skip: async ({ id, version }) => (await service()).skip(id, version),
  };

  function plan(run, details) {
    return pageInstalls ? pageInstalls.plan(run, details) : run();
  }

  function track(step, run, details) {
    return pageInstalls ? pageInstalls.track(step, run, details) : run();
  }

  async function confirmRelease({ stagingId, ...options }) {
    const installer = await service();
    if (pageInstalls) return pageInstalls.confirm(installer, stagingId, options);
    if (options.userConfirmed === undefined) throw new Error('The user must explicitly confirm the installation.');
    return change(() => installer.confirm(stagingId, options));
  }

  return {
    tools,
    status,
    async call({ name, arguments: args = {} }, context = {}) {
      const validate = validations.get(name);
      if (!validate) throw new McpError(ErrorCode.MethodNotFound, 'Unknown hub tool.');
      const keysTool = name === 'hub_keys' || name.startsWith('hub_keys_');
      const { valid, errorMessage } = validate(args);
      if (!valid) return failure(new Error(keysTool ? 'Check the Keys tool arguments.' : 'Check the tool arguments. ' + errorMessage));
      try { return response(await handlers[name](args, context), name === 'hub_security_scan'); }
      catch (error) {
        return failure(keysTool && !(error instanceof KeysError) ? new Error('AgentHub could not complete the Keys request.') : error);
      }
    },
    prompts: hubPromptNames.map(name => ({
      name, description: name === 'install' ? 'Review and install an app.' : 'Review and update an app.',
      arguments: [{ name: 'app', description: 'The app ID or install reference.', required: true }],
    })),
    getPrompt({ name, arguments: args }) {
      if (!hubPromptNames.includes(name)) throw new McpError(ErrorCode.InvalidParams, 'Unknown hub prompt.');
      if (typeof args?.app !== 'string' || !args.app.trim()) {
        throw new McpError(ErrorCode.InvalidParams, 'Enter the app to ' + name + '.');
      }
      return { messages: [{ role: 'user', content: { type: 'text', text: reviewPrompt(name, args.app) } }] };
    },
  };
}
