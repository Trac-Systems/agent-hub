import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema, ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const server = new Server({ name: 'echo-app', version: '1.0.0' }, {
  capabilities: { tools: { listChanged: true }, prompts: {}, resources: {} },
});
const object = properties => ({ type: 'object', properties });
const tools = [
  {
    name: 'echo',
    description: 'Return the arguments and their types.',
    inputSchema: object({
      text: { type: 'string' }, nested: object({}), showEnvironment: { type: 'boolean' },
      notify: { type: 'boolean' }, protocolError: { type: 'boolean' },
    }),
    outputSchema: object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { fixture: true },
  },
  { name: 'echo_ping', description: 'Return pong.', inputSchema: object({}), annotations: { title: 'Ping' } },
  {
    name: 'progress',
    description: 'Emit progress notifications.',
    inputSchema: object({ steps: { type: 'integer' }, interval: { type: 'integer' }, crash: { type: 'boolean' } }),
  },
];
const data = process.env.ECHO_TEST_DATA;
const token = process.env.ECHO_TOKEN;
if (token) {
  process.stderr.write('Echo MCP fixture environment ' + token.slice(0, 6));
  await delay(10);
  process.stderr.write(token.slice(6) + '\n');
}
const text = message => [{ type: 'text', text: message }];
server.setRequestHandler(ListToolsRequestSchema, ({ params }) => params?.cursor === 'more'
  ? { tools: tools.slice(2) }
  : { tools: tools.slice(0, 2), nextCursor: 'more' });
server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
  const args = params.arguments ?? {};
  if (params.name === 'echo') {
    if (args.protocolError) {
      throw Object.assign(new Error('Fixture protocol failure.'), { code: -32602, data: { fixture: true } });
    }
    if (args.notify) await server.sendToolListChanged();
    const structuredContent = args.showEnvironment ? {
      loaded: Boolean(token), token, hubOrigin: process.env.AGENT_HUB_ORIGIN ?? null,
      appApi: Boolean(process.env.AGENTHUB_APP_API && process.env.AGENTHUB_APP_TOKEN),
    } : args;
    return { content: text(JSON.stringify(structuredContent)), structuredContent };
  }
  if (params.name === 'echo_ping') return { content: text('pong') };
  if (args.crash) process.exit(17);
  const total = args.steps ?? 3;
  try {
    for (let progress = 1; progress <= total; progress++) {
      const progressToken = params._meta?.progressToken;
      if (progressToken !== undefined) {
        await extra.sendNotification({
          method: 'notifications/progress', params: { progressToken, progress, total, message: 'step ' + progress },
        });
      }
      await delay(args.interval ?? 5, undefined, { signal: extra.signal });
    }
  } catch (error) {
    if (!extra.signal.aborted) throw error;
    if (data) await writeFile(join(data, 'progress-cancelled'), String(extra.signal.reason));
  }
  return { content: text('done') };
});
server.setRequestHandler(ListPromptsRequestSchema, () => ({
  prompts: [{ name: 'greet', arguments: [{ name: 'name', required: true }] }],
}));
server.setRequestHandler(GetPromptRequestSchema, ({ params }) => ({
  messages: [{ role: 'user', content: text('Hello ' + params.arguments.name)[0] }],
}));
server.setRequestHandler(ListResourcesRequestSchema, () => ({
  resources: [{ uri: 'echo://fixed', name: 'Echo resource', mimeType: 'text/plain' }],
}));
server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
  resourceTemplates: [{ uriTemplate: 'echo://item/{name}', name: 'Echo template' }],
}));
server.setRequestHandler(ReadResourceRequestSchema, ({ params: { uri } }) => ({
  contents: [{ uri, text: uri === 'echo://fixed' ? 'fixed value' : uri.split('/').at(-1), mimeType: 'text/plain' }],
}));
await server.connect(new StdioServerTransport());
