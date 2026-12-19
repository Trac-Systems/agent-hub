import { EventEmitter } from 'node:events';
import { readFile, realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { UriTemplate } from '@modelcontextprotocol/sdk/shared/uriTemplate.js';
import {
  CallToolResultSchema, ErrorCode, McpError, ToolListChangedNotificationSchema,
  PromptListChangedNotificationSchema, ResourceListChangedNotificationSchema,
  ListToolsResultSchema, ListPromptsResultSchema, ListResourcesResultSchema, ListResourceTemplatesResultSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { verifyNativeFiles } from '../install/native-files.mjs';
import { prepareCommand } from '../supervisor/runtime.mjs';
import { withOptionalDeadline } from './sdk.mjs';

const AppClient = withOptionalDeadline(Client);
const LISTS = {
  tools: ['tools/list', 'tools', 'tools', ListToolsResultSchema],
  prompts: ['prompts/list', 'prompts', 'prompts', ListPromptsResultSchema],
  resources: ['resources/list', 'resources', 'resources', ListResourcesResultSchema],
  resourceTemplates: ['resources/templates/list', 'resourceTemplates', 'resources', ListResourceTemplatesResultSchema],
};
const NOTIFICATIONS = {
  tools: ToolListChangedNotificationSchema,
  prompts: PromptListChangedNotificationSchema,
  resources: ResourceListChangedNotificationSchema,
};
const unknown = (type, name) => new McpError(ErrorCode.InvalidParams, `Unknown ${type} "${name}".`);

function forwardParams({ _meta, ...params }) {
  const meta = { ..._meta };
  delete meta.progressToken;
  return { ...params, ...(Object.keys(meta).length && { _meta: meta }) };
}

export function isMoneyTool(manifest, name) {
  return (manifest.permissions?.moneyTools ?? []).some(tool => prefixedName(manifest, tool) === name);
}

export function prefixedName(manifest, name) {
  const prefix = toolPrefix(manifest) + '_';
  return name.startsWith(prefix) ? name : prefix + name;
}

function toolPrefix(manifest) {
  return manifest.toolPrefix ?? manifest.id.replaceAll('-', '');
}

export function skillUri(id) {
  return 'agent-hub://' + id + '/skill';
}

async function skillPath(entry) {
  const app = await realpath(entry.app);
  const file = await realpath(resolve(app, entry.manifest.skill ?? 'SKILL.md'));
  const within = relative(app, file);
  if (!within || within === '..' || within.startsWith('..' + sep) || resolve(app, within) !== file) {
    throw new Error('The app manual must be inside its installed folder.');
  }
  return file;
}

const START_ENV = ['AGENT_HUB_ORIGIN', 'AGENTHUB_APP_API', 'AGENTHUB_APP_TOKEN', 'AGENTHUB_FEATURES'];

export class AppConnection {
  constructor(gateway, entry) {
    this.gateway = gateway;
    this.entry = entry;
    this.configuration = JSON.stringify([entry.app, entry.data, entry.manifest]);
    this.failures = 0;
    this.state = 'starting';
    this.stderr = '';
    this.catalog = new Map();
  }

  launch() {
    this.pending = this.#connect();
  }

  async #connect() {
    const { redactor, keychain, version } = this.gateway;
    const { manifest } = this.entry;
    let client, transport;
    try {
      await verifyNativeFiles(this.entry.app, this.entry.nativeFiles);
      const { argv, cwd, env } = await prepareCommand(this.entry, manifest.mcp, { redactor, keychain, interactive: true });
      // These names belong to the hub. A tool server that starts its own app gets the same values as the app's start
      // command, or the app it starts cannot be shown inside the AgentHub page and cannot reach the App API.
      for (const name of START_ENV) delete env[name];
      if (manifest.mcp.startsApp && manifest.runtime?.type !== 'container') {
        const extra = this.gateway.startEnv?.(this.entry) ?? {};
        for (const name of START_ENV) if (typeof extra[name] === 'string') env[name] = extra[name];
      }
      if (this.closed) return;
      client = new AppClient({ name: 'agent-hub', version });
      transport = new StdioClientTransport({ command: argv[0], args: argv.slice(1), cwd, env, stderr: 'pipe' });
      this.connecting = client;
      const stderr = redactor.stream(text => { this.stderr = (this.stderr + text).slice(-8192); });
      transport.stderr.on('data', chunk => stderr.push(chunk));
      transport.stderr.once('end', () => stderr.flush());
      for (const [kind, schema] of Object.entries(NOTIFICATIONS)) {
        client.setNotificationHandler(schema, () => {
          this.catalog.delete(kind);
          if (kind === 'resources') this.catalog.delete('resourceTemplates');
          this.gateway.changed(kind);
        });
      }
      client.onclose = () => {
        if (this.client !== client) return;
        this.client = undefined;
        this.#failed('The app MCP server exited.');
      };
      await client.connect(transport, { timeout: 10_000 });
      if (this.closed) {
        await client.close();
        return;
      }
      if (!transport.pid) throw new Error('The app MCP server exited.');
      this.client = client;
      this.state = 'ready';
      this.error = undefined;
      this.stable = setTimeout(() => { this.failures = 0; }, 30_000).unref();
      this.gateway.changed();
    } catch (error) {
      await client?.close().catch(() => {});
      if (!this.closed) this.#failed(redactor.text(error.message), !error.nativeIntegrity);
    } finally {
      this.connecting = undefined;
    }
  }

  #failed(message, retry = true) {
    if (this.closed) return;
    clearTimeout(this.stable);
    this.catalog.clear();
    this.error = message;
    this.state = 'failing';
    const { id } = this.entry.manifest;
    this.gateway.log(`MCP for ${id} disconnected. ${message}`);
    this.gateway.changed();
    if (!retry) return;
    const backoff = Math.min(60_000, 1000 * 2 ** this.failures++);
    this.timer = setTimeout(() => this.launch(), backoff).unref();
  }

  async list(kind, refresh) {
    await this.pending;
    const client = this.client;
    if (!client) return [];
    if (refresh || !this.catalog.has(kind)) this.catalog.set(kind, this.#fetchList(kind, client));
    const pending = this.catalog.get(kind);
    const { items, failed } = await pending;
    // A partial list can serve this caller, but must not replace a newer refresh or block a retry.
    if (failed && this.catalog.get(kind) === pending) this.catalog.delete(kind);
    return items;
  }

  async #fetchList(kind, client) {
    const [method, key, capability, schema] = LISTS[kind];
    if (!client.getServerCapabilities()?.[capability]) return { items: [] };
    const items = [];
    const cursors = new Set();
    const deadline = Date.now() + 10_000;
    let cursor;
    try {
      do {
        const params = cursor === undefined ? undefined : { cursor };
        const timeout = deadline - Date.now();
        if (timeout <= 0) throw new Error('The app took too long to report its list.');
        const result = await client.request({ method, params }, schema, { timeout });
        items.push(...result[key]);
        cursor = result.nextCursor;
        if (cursor !== undefined && cursors.has(cursor)) throw new Error('The app repeated a list cursor.');
        cursors.add(cursor);
      } while (cursor !== undefined);
    } catch (error) {
      this.gateway.log(`Could not list ${kind} for ${this.entry.manifest.id}. ${this.gateway.redactor.text(error.message)}`);
      return { items, failed: true };
    }
    return { items };
  }

  status() {
    return {
      mcp: this.state,
      ...(this.error && { mcpError: this.error }),
      ...(this.state === 'failing' && this.stderr && { mcpStderr: this.stderr.trimEnd().split('\n').slice(-8) }),
    };
  }

  async close() {
    this.closed = true;
    clearTimeout(this.stable);
    clearTimeout(this.timer);
    const client = this.client ?? this.connecting;
    this.client = undefined;
    await client?.close().catch(() => {});
    await this.pending;
  }
}

export class Gateway extends EventEmitter {
  #connections = new Map();
  #entries = new Map();
  #pending = Promise.resolve();

  constructor({ keychain, redactor, activity, version, log = () => {}, reservedTools = [], reservedPrompts = [], startEnv }) {
    super();
    Object.assign(this, { keychain, redactor, activity, version, log, startEnv });
    this.reserved = { tools: new Set(reservedTools), prompts: new Set(reservedPrompts) };
  }

  changed(kind) {
    for (const name of kind ? [kind] : Object.keys(NOTIFICATIONS)) {
      this.emit('notification', 'notifications/' + name + '/list_changed');
    }
  }

  reconcile(entries) {
    const operation = this.#pending.then(async () => {
      const installed = new Map(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
      let changed = installed.size !== this.#entries.size;
      for (const [id, entry] of installed) {
        const previous = this.#entries.get(id);
        if (!previous || previous.app !== entry.app || JSON.stringify(previous.manifest) !== JSON.stringify(entry.manifest)) {
          changed = true;
        }
      }
      this.#entries = installed;
      const wanted = new Map([...installed].filter(([, entry]) => entry.manifest.mcp && entry.settings?.enabled !== false));
      for (const [id, connection] of this.#connections) {
        const entry = wanted.get(id);
        if (entry && connection.configuration === JSON.stringify([entry.app, entry.data, entry.manifest])) {
          connection.entry = entry;
          wanted.delete(id);
        } else {
          this.#connections.delete(id);
          changed = true;
          await connection.close();
        }
      }
      for (const [id, entry] of wanted) {
        const connection = new AppConnection(this, entry);
        this.#connections.set(id, connection);
        connection.launch();
      }
      if (changed || wanted.size) this.changed();
    });
    this.#pending = operation.catch(() => {});
    return operation;
  }

  status(id) {
    return this.#connections.get(id)?.status() ?? { mcp: 'disabled' };
  }

  async #catalog(kind, refresh = false, prefix, appId) {
    const connections = [...this.#connections.values()]
      .filter(({ entry: { manifest } }) => (prefix === undefined || toolPrefix(manifest) === prefix) &&
        (appId === undefined || manifest.id === appId))
      .sort((a, b) => a.entry.manifest.id.localeCompare(b.entry.manifest.id));
    const lists = await Promise.all(connections.map(connection => connection.list(kind, refresh)));
    const catalog = new Map();
    const named = kind === 'tools' || kind === 'prompts';
    const key = named ? 'name' : kind === 'resources' ? 'uri' : 'uriTemplate';
    if (kind === 'resources') {
      const skills = await Promise.all([...this.#entries].map(async ([id, entry]) => {
        try {
          const file = await skillPath(entry);
          return { id, entry, file };
        } catch { return undefined; }
      }));
      for (const skill of skills.filter(Boolean)) {
        const { id, entry } = skill;
        const uri = skillUri(id);
        catalog.set(uri, { skill, item: { uri, name: entry.manifest.name + ' manual', mimeType: 'text/markdown' } });
      }
    }
    for (const [index, items] of lists.entries()) {
      const connection = connections[index];
      for (const item of items) {
        const original = item[key];
        const name = named ? prefixedName(connection.entry.manifest, original) : original;
        if (catalog.has(name) || this.reserved[kind]?.has(name)) continue;
        catalog.set(name, { connection, original, item: this.redactor.json({ ...item, [key]: name }) });
      }
    }
    return catalog;
  }

  async list(kind, { appId } = {}) {
    const catalog = await this.#catalog(kind, true, undefined, appId);
    return [...catalog.values()].map(({ item }) => item);
  }

  async toolCount(appId) {
    return (await this.#catalog('tools', false, undefined, appId)).size;
  }

  async #route(kind, type, name, appId) {
    const route = (await this.#catalog(kind, false, name.split('_', 1)[0], appId)).get(name);
    if (!route?.connection.client) throw unknown(type, name);
    return route;
  }

  async callTool(params, { signal, progress, ask, agent, appId, panel, page } = {}) {
    const { name } = params;
    const { connection, original, item } = await this.#route('tools', 'tool', name, appId);
    const { manifest, settings } = connection.entry;
    const { id } = manifest;
    const money = isMoneyTool(manifest, name) || Boolean(page?.amount);
    if (panel && money) throw new Error('Money tools cannot load panel data.');
    if (panel && item.annotations?.readOnlyHint === false) throw new Error('This tool changes app state.');
    if (page) {
      const { app, data, manifest: approvedManifest } = page.entry;
      if (connection.configuration !== JSON.stringify([app, data, approvedManifest])) {
        throw new Error('The app changed. Reload the page and try again.');
      }
      if (money && !page.amount) throw new Error('Confirm the amount on the panel first.');
    }
    let allowed = true;
    if (money && settings?.moneyApproval === 'ask' && !page?.amount) {
      try { allowed = Boolean(await ask?.(manifest.name, name, { id, args: params.arguments })); }
      catch { allowed = false; }
    }
    if (page) signal?.throwIfAborted();
    if (!panel) await this.activity.logActivity({
      kind: page ? 'user' : 'tool', appId: id, money, agent, amount: page?.amount,
      text: allowed ? (page ? 'You ran ' : 'Called ') + name + '.' : 'Approval required for ' + name + '.',
    });
    if (!allowed) {
      return { isError: true, content: [{ type: 'text', text: 'This money tool requires approval from the user.' }] };
    }
    signal?.throwIfAborted();
    const client = connection.client;
    if (!client) throw new McpError(ErrorCode.ConnectionClosed, 'The app MCP server disconnected.');
    return this.#redacted(() => client.request(
      { method: 'tools/call', params: forwardParams({ ...params, name: original }) },
      CallToolResultSchema, { ...this.#options({ signal, progress }), timeout: Infinity },
    ));
  }

  async getPrompt(params, context) {
    const { connection, original } = await this.#route('prompts', 'prompt', params.name, context?.appId);
    return this.#redacted(() => connection.client.getPrompt(forwardParams({ ...params, name: original }), this.#options(context)));
  }

  async readResource(params, context) {
    const { uri } = params;
    let route = (await this.#catalog('resources')).get(uri);
    if (route?.skill) {
      const text = await readFile(route.skill.file, 'utf8');
      return { contents: [{ uri, text: this.redactor.text(text), mimeType: 'text/markdown' }] };
    }
    if (!route) {
      for (const value of (await this.#catalog('resourceTemplates')).values()) {
        try {
          if (new UriTemplate(value.original).match(uri)) {
            route = value;
            break;
          }
        } catch {}
      }
    }
    if (!route?.connection.client) throw unknown('resource', uri);
    return this.#redacted(() => route.connection.client.readResource(forwardParams(params), this.#options(context)));
  }

  #options({ signal, progress } = {}) {
    return { signal, onprogress: progress && (info => progress(this.redactor.json(info))) };
  }

  async #redacted(operation) {
    try { return this.redactor.json(await operation()); }
    catch (error) {
      let message = error.message ?? String(error);
      if (error instanceof McpError) {
        const prefix = 'MCP error ' + error.code + ': ';
        if (message.startsWith(prefix)) message = message.slice(prefix.length);
      }
      const sanitized = new Error(this.redactor.text(message));
      if (Number.isSafeInteger(error.code)) {
        sanitized.code = error.code;
        sanitized.data = this.redactor.json(error.data);
      }
      throw sanitized;
    }
  }

  async close() {
    await this.#pending;
    const connections = [...this.#connections.values()];
    this.#connections.clear();
    await Promise.all(connections.map(connection => connection.close()));
  }
}
