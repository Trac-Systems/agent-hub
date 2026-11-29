import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [app, data] = process.argv.slice(2);
const dex = file => import(pathToFileURL(join(app, file)));
const [
  { Trader }, { WalletManager }, { openStore }, { controlHandler }, { lifecycleHandler },
  { acquireLock, saveLock, releaseLock }, { startDashboard }, { logPaths },
  { fixture: spotFixture, hex, MINT, SOL2, tracAddress }, { fixture: locksFixture },
  { encodeKey },
] = await Promise.all([
  dex('src/roles/trader.js'), dex('src/wallets/manager.js'), dex('src/roles/store.js'),
  dex('src/roles/control.js'), dex('src/lifecycle/control.js'), dex('src/lifecycle/lock.js'),
  dex('src/dashboard/server.js'), dex('src/lifecycle/logs.js'), dex('tests/unit/core/helpers.mjs'),
  dex('tests/unit/locks-products/helpers.mjs'), dex('src/core/keys.js'),
]);

const underlyingFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  if (new URL(input).hostname !== '127.0.0.1') throw new Error('DEX parity allows loopback requests only.');
  return underlyingFetch(input, options);
};

const spot = spotFixture();
const dexKey = encodeKey(spot.buyer.publicKey);
const { options: locks } = locksFixture();
const bridge = Object.assign(new EventEmitter(), {
  info: async () => ({ info: {} }), setRelays: async () => {}, join: async () => {}, leave: async () => {},
});
const store = openStore(data, randomBytes(32));
const role = new Trader({
  bridge, store, locks, mint: MINT, platformCollector: SOL2, proof: { zkey: join(data, 'unused.zkey') },
  identity: { publicKey: dexKey, secretKey: spot.buyer.secretKey },
  me: { dexKey, tracAddr: tracAddress(dexKey), solAddr: SOL2 },
  serviceKey: encodeKey(spot.service.publicKey), log() {},
});
role.registry.current = spot.registry;
role.book.set('TNK/USDC', { bids: [{ price: '1', amount: '10' }], asks: [] });
role.tickers.set('TNK/USDC', { last: '1' });

const token = randomBytes(32).toString('base64url');
const tokenFile = join(data, 'control.token');
await writeFile(tokenFile, token, { mode: 0o600 });
const control = createServer().listen(0, '127.0.0.1');
await once(control, 'listening');
const bootstrap = ['127.0.0.1:1'];
const config = {
  network: 'local', role: 'trader', dataDir: data, control: { port: control.address().port, tokenFile },
  platformCollector: SOL2, peer: {
    msbBootstrap: hex(), msbChannel: 'parity-msb', msbNetworkId: 918,
    msbDhtBootstrap: bootstrap, peerDhtBootstrap: bootstrap,
    trac: { reset: { bootstrap: hex(), channel: 'parity-reset', dhtBootstrap: bootstrap } },
  },
  dashboard: { port: 0 },
};
const configFile = join(data, 'trader.json');
await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
const wallets = new WalletManager({
  config, configFile, store, role, addresses: { solana: role.me.solAddr, trac: role.me.tracAddr },
  solana: { walletBalances: async () => ({ SOL: '0', USDC: '0' }) },
  trac: { balances: async () => ({ TNK: '0', RESET: '0', feeTnk: '0' }) },
});
const dashboard = await startDashboard({ config, role, wallets, bridge });
const record = acquireLock(data);
saveLock({ ...record, phase: 'running', peerPid: process.pid, traderPid: process.pid });
await writeFile(logPaths(data).trader, 'Loopback parity trader ready.\n', { mode: 0o600 });

let closing;
function close() {
  return closing ??= (async () => {
    control.closeAllConnections();
    await Promise.all([dashboard.close(), new Promise(resolve => control.close(resolve))]);
    releaseLock(record);
    if (process.connected) process.disconnect();
  })();
}
const handle = lifecycleHandler({
  id: record.id, config, role, wallets, dashboard: () => dashboard.url,
  stop: () => setTimeout(close, 50),
  fallback: controlHandler({ role, wallets, token }),
});
control.on('request', (req, res) => {
  if (req.headers.authorization !== 'Bearer ' + token) {
    res.writeHead(401).end();
    return;
  }
  // A mutated tool call must never reach a money or publication handler.
  if (req.method !== 'GET' && req.url !== '/lifecycle/stop') {
    res.writeHead(405, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Write route reached' }));
    return;
  }
  handle(req, res);
});
process.on('disconnect', () => void close());
process.on('SIGTERM', () => void close());
process.send({ ready: true });
