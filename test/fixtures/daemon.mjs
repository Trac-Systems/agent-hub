import { startDaemon } from '../../src/daemon/index.mjs';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const fixtureValue = Buffer.concat(chunks).toString('utf8');
await startDaemon({
  keychain: { get: async (id, name) => id === 'echo-app' && name === 'ECHO_TOKEN' ? fixtureValue : undefined },
  installFactory: async () => ({
    updates: async () => [{ id: 'echo-app', version: '1.1.0' }],
  }),
});
process.send?.('ready');
