import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ElicitResultSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { version } from '../version.mjs';
import { hubPaths } from '../paths.mjs';
import { instructionsFor } from '../instructions.mjs';
import { mcpServerCommand } from './connect.mjs';
import { ensureDaemon } from '../daemon/control.mjs';
import { connectSocket } from '../daemon/instance.mjs';
import { RpcDisconnected, RpcPeer } from '../daemon/rpc.mjs';
import { withOptionalDeadline } from '../gateway/sdk.mjs';
import { loopTokenVariable } from '../agent-loop/process.mjs';

class Connector extends withOptionalDeadline(Server) {
  constructor(...args) {
    super(...args);
    // SDK 1.32.2 ignores cancellation notifications for request ID zero.
    this._requestMessageId = 1;
  }
}
const methods = [
  ListToolsRequestSchema, CallToolRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema,
  ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ReadResourceRequestSchema,
];
const TOOLS_CHANGED = 'notifications/tools/list_changed';
const listChanges = new Set(['tools', 'prompts', 'resources'].map(kind => 'notifications/' + kind + '/list_changed'));
const CLAUDE_CHANNEL = 'claude/channel';

function supportsForm(capabilities) {
  const elicitation = capabilities?.elicitation;
  return Boolean(elicitation && (elicitation.form || Object.keys(elicitation).length === 0));
}

function supportsInboxPush(server) {
  if (server.getClientCapabilities()?.experimental?.[CLAUDE_CHANNEL]) return true;
  // Claude Code advertises the server side of Channels only. Its launch configuration supplies the opt-in.
  return process.env.AGENT_HUB_CLAUDE_CHANNEL === '1' &&
    /^(claude-code|claude code)$/i.test(server.getClientVersion()?.name ?? '');
}

// The watcher command with absolute paths, so it works without agent-hub on the agent's PATH.
function inboxWaitCommand() {
  const { command, args } = mcpServerCommand();
  const quote = value => /^[\w@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
  return [command, args[0], 'inbox', 'wait'].map(quote).join(' ');
}

export async function startConnector({
  paths = hubPaths(), transport = new StdioServerTransport(), loopToken = process.env[loopTokenVariable],
} = {}) {
  const scoped = loopToken !== undefined;
  if (!scoped) await ensureDaemon(paths);
  const server = new Connector({ name: 'agent-hub', version }, {
    instructions: scoped ? 'Follow the app’s start prompt using its tools.' : instructionsFor(inboxWaitCommand()),
    capabilities: {
      experimental: { [CLAUDE_CHANNEL]: {} },
      tools: { listChanged: true }, prompts: { listChanged: true }, resources: { listChanged: true },
    },
  });
  const lifetime = new AbortController();
  let peer, connecting, tools;
  const notify = (method, params) => void server.notification({ method, params }).catch(() => {});
  const handleDaemonRequest = {
    handle: async (method, params, { parent, signal }) => {
      if (method === 'inbox/push') {
        if (!supportsInboxPush(server)) throw new McpError(ErrorCode.MethodNotFound, 'Inbox push is disabled for this agent.');
        signal.throwIfAborted();
        await server.notification({ method: 'notifications/' + CLAUDE_CHANNEL, params });
        return { pushedAt: new Date().toISOString() };
      }
      if (method !== 'elicitation/create' || !parent || !supportsForm(server.getClientCapabilities())) {
        throw new McpError(ErrorCode.MethodNotFound, 'This agent cannot ask the user for approval.');
      }
      return parent.sendRequest({
        method,
        params: {
          mode: 'form', message: params.message,
          requestedSchema: {
            type: 'object', properties: { approve: { type: 'boolean', title: 'Approve' } }, required: ['approve'],
          },
        },
      }, ElicitResultSchema, { signal, timeout: Infinity });
    },
  };

  function rememberTools(connection, result, previous) {
    if (peer !== connection || !Array.isArray(result?.tools)) return;
    const next = [...result.tools].sort((a, b) => a.name.localeCompare(b.name));
    if (previous && !isDeepStrictEqual(next, previous)) notify(TOOLS_CHANGED);
    tools = next;
  }

  async function connect() {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(55_000)]);
    for (let backoff = 50;; backoff = Math.min(backoff * 2, 1000)) {
      signal.throwIfAborted();
      let connection;
      try {
        connection = new RpcPeer(await connectSocket(paths.socket), handleDaemonRequest);
        await connection.request('hello', {
          agent: server.getClientVersion(), pid: process.pid,
          ...(scoped ? { role: 'agent-loop', loopToken } : {
            elicitation: supportsForm(server.getClientCapabilities()), canReceiveInboxPush: supportsInboxPush(server),
          }),
        }, { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
        signal.throwIfAborted();
        peer = connection;
        const previous = tools;
        let comparing = Boolean(previous), refreshAgain = false;
        const refresh = async baseline => {
          try {
            const result = await connection.request('tools/list', {}, {
              signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
            });
            rememberTools(connection, result, baseline);
          } catch {}
        };
        connection.on('notification', (method, params) => {
          if (!listChanges.has(method)) return;
          if (method !== TOOLS_CHANGED) notify(method, params);
          else if (comparing) refreshAgain = true;
          else {
            notify(method, params);
            void refresh();
          }
        });
        connection.once('close', () => {
          if (peer !== connection) return;
          peer = undefined;
          if (!lifetime.signal.aborted) void getConnection().catch(() => {});
        });
        void refresh(previous).then(() => {
          comparing = false;
          if (refreshAgain && peer === connection) void refresh(tools);
        });
        return connection;
      } catch (error) {
        connection?.close();
        if (scoped) throw error;
        await delay(backoff, undefined, { signal });
      }
    }
  }

  function getConnection() {
    if (peer) return Promise.resolve(peer);
    connecting ??= connect().finally(() => { connecting = undefined; });
    return connecting;
  }

  async function connectionFor(signal) {
    signal.throwIfAborted();
    let listener;
    const aborted = new Promise((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    });
    try { return await Promise.race([getConnection(), aborted]); }
    finally { listener[Symbol.dispose](); }
  }

  server.oninitialized = () => { void getConnection().catch(() => {}); };
  server.onclose = () => {
    lifetime.abort();
    peer?.close();
  };
  for (const schema of methods) {
    server.setRequestHandler(schema, async ({ method, params }, extra) => {
      const progressToken = params?._meta?.progressToken;
      const options = {
        signal: extra.signal,
        context: extra,
        onprogress: progressToken === undefined ? undefined : value => {
          void extra.sendNotification({
            method: 'notifications/progress', params: { ...value, progressToken },
          }).catch(() => {});
        },
      };
      for (let attempt = 0;; attempt++) {
        const connection = await connectionFor(extra.signal);
        try {
          const result = await connection.request(method, params, options);
          if (method === 'tools/list') rememberTools(connection, result);
          return result;
        } catch (error) {
          if (attempt > 0 || !(error instanceof RpcDisconnected) || extra.signal.aborted) throw error;
          if (peer === connection) peer = undefined;
          connection.close();
        }
      }
    });
  }
  try { await server.connect(transport); }
  catch (error) { server.onclose(); throw error; }
  return server;
}
