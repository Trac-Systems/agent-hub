import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const [id, offers = 'yes'] = process.argv.slice(2);
const server = new Server({ name: id, version: '1.0.0' }, { capabilities: { prompts: {}, tools: {} } });
const text = text => ({ type: 'text', text });
server.setRequestHandler(ListPromptsRequestSchema, () => ({
  prompts: [
    { name: 'manual' },
    ...(offers === 'no' ? [] : [{ name: 'start', ...(offers === 'required' && {
      arguments: [{ name: 'account', required: true }],
    }) }]),
  ],
}));
server.setRequestHandler(GetPromptRequestSchema, ({ params }) => ({
  messages: [{ role: 'user', content: text(params.name === 'start' ? 'Start ' + id + ' from saved state.' : 'Manual') }],
}));
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [{ name: 'work', inputSchema: { type: 'object' } }],
}));
server.setRequestHandler(CallToolRequestSchema, () => ({ content: [text(id)] }));
await server.connect(new StdioServerTransport());
