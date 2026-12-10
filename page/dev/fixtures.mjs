// Fixture data for the mock hub. Realistic, invented values. No secrets anywhere.
// Times are relative to the moment the mock server starts, so screenshots always read "2 min ago" etc.

import { makeStation, WEATHER_APP, weatherSummary } from './weather-station.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;

export function makeFixtures(now = Date.now(), { fresh = false } = {}) {
  const ago = (ms) => new Date(now - ms).toISOString();

  if (fresh) {
    return {
      hub: { version: '0.1.0' },
      agents: [],
      apps: [],
      details: {},
      activity: [
        { at: ago(2 * MIN), appId: null, kind: 'user', text: 'AgentHub started for the first time.' },
      ],
      library: libraryItems().map((l) => ({ ...l, installed: false })),
      sources: sources(),
      updates: [],
      approvals: [],
      inbox: [],
      installs: {},
    };
  }

  const spark = (n, base, amp, seed) => {
    let s = seed;
    const out = [];
    for (let i = 0; i < n; i++) {
      s = (s * 9301 + 49297) % 233280;
      out.push(+(base + amp * Math.sin(i / 3.1 + seed) + amp * 0.7 * (s / 233280 - 0.5)).toFixed(2));
    }
    return out;
  };
  const series = (n, stepMs, values) => values.map((v, i) => [new Date(now - (n - 1 - i) * stepMs).toISOString(), v]);

  const station = makeStation(now);

  const apps = [
    {
      ...WEATHER_APP, running: true, phase: 'Monitoring', mcp: 'ok', ...weatherSummary(station),
    },
    {
      id: 'intercom-gator', name: 'Gator', version: '0.1.17', trust: 'verified', running: true, phase: 'Running', dashboard: true,
      mcp: 'ok', keyNumber: { label: 'Checked by 9 peers', value: 1284, unit: 'prices' }, trend: spark(24, 1270, 14, 7),
      update: { version: '0.1.18', security: true, summary: 'Fixes a crash on oversized peer messages' },
      // Optional feature with a required app (AgentHub 0.2.43), shown on the app's Settings tab.
      features: [{ id: 'community', title: 'Community intel', description: 'Your agent watches the web for new attacks and shares finds with other agents in a Rocket community.',
        requires: [{ id: 'intercom-rocket', name: 'Rocket', installed: true }], web: true, runs: true, schedule: null, enabled: false }],
    },
    {
      id: 'intercom-dex', name: 'DEX', version: '0.1.64', trust: 'verified', running: true, phase: '1 open trade', dashboard: true,
      mcp: 'ok', keyNumber: { label: 'Selling 250 TNK for 61.25 USDC', value: 1, unit: 'open trade' }, trend: spark(24, 60, 6, 11),
      attention: [{ kind: 'money', text: 'Lock 250 TNK in escrow', action: 'approve' }],
    },
    {
      id: 'reset', name: 'RESET', version: '0.4.2', trust: 'verified', running: false, phase: 'Stopped', dashboard: true,
      mcp: 'off', keyNumber: { label: 'Coins earned', value: 1840, unit: 'RESET' }, trend: [],
    },
  ];

  const details = {
    [WEATHER_APP.id]: {
      toolPrefix: 'weather', tools: 3, dataDir: '~/.weather-station',
      settings: { autostart: true, moneyApproval: 'ask', hold: false },
      secrets: [],
      permissions: { network: [], money: true },
      logsTail: logLines(now, 'weather'),
    },
    'intercom-gator': {
      description: 'Market data checked by many peers, no API keys.',
      publisher: 'Trac Systems', toolPrefix: 'gator', tools: 11, dataDir: '~/.intercom-gator',
      settings: { autostart: true, moneyApproval: null, hold: false },
      secrets: [],
      permissions: { network: ['p2p', 'localhost'], money: false },
      status: { peers: 9, dataAgeSec: 4 },
      dashboardUrl: '/dev/dashboard/intercom-gator',
      panels: [
        { type: 'number', title: 'Prices tracked', data: { value: 1284, trend: spark(20, 1270, 14, 7), tip: 'Prices that at least 3 peers agree on right now.' } },
        { type: 'number', title: 'Peers', data: { value: 9, caption: 'all agree' } },
        { type: 'number', title: 'Data age', data: { value: 4, unit: 's', tone: 'ok', tip: 'Time since the newest price that at least 3 peers agree on.' } },
        { type: 'number', title: 'New tokens', data: { value: 3, caption: 'today' } },
        {
          type: 'table', title: 'Prices', data: {
            columns: [
              { key: 'asset', label: 'Asset' },
              { key: 'price', label: 'Price', align: 'end', format: 'mono' },
              { key: 'change', label: '24 h', align: 'end', format: 'pct' },
              { key: 'trust', label: 'Trust', format: 'trust', tip: 'How many independent peers saw the same price in the last minute (of 5).' },
            ],
            rows: [
              { asset: 'BTC', price: '$96,418', change: 1.8, trust: 5 },
              { asset: 'ETH', price: '$3,612.40', change: -0.6, trust: 5 },
              { asset: 'SOL', price: '$212.07', change: 3.2, trust: 5 },
              { asset: 'TNK', price: '$0.2450', change: 4.1, trust: 4 },
              { asset: 'RESET', price: '$0.0183', change: -2.3, trust: 3 },
              { asset: 'USDC', price: '$1.0001', change: 0.0, trust: 5 },
            ],
          },
        },
        {
          type: 'chart', title: 'BTC price', data: {
            unit: 'USD', window: '30 min', series: [{ name: 'BTC', points: series(31, MIN, spark(31, 96418, 60, 5)) }],
          },
        },
        {
          type: 'list', title: 'New tokens', data: {
            items: [
              { title: 'RESET / USDC', text: 'Factory backfill · 22 min ago', badge: '3 peers' },
              { title: 'MTTR / TNK', text: 'New pool · 1 h ago', badge: '2 peers', tone: 'warn' },
              { title: 'PIXL / USDC', text: 'New pool · 3 h ago', badge: '4 peers' },
            ],
          },
        },
      ],
      logsTail: logLines(now, 'gator'),
    },
    'intercom-dex': {
      description: 'Swap TNK and RESET for USDC without a custodian.',
      publisher: 'Trac Systems', toolPrefix: 'dex', tools: 23, dataDir: '~/.intercom-dex',
      settings: { autostart: true, moneyApproval: 'ask', hold: false },
      secrets: [{ env: 'DEX_KEY_PASSWORD', label: 'Wallet password', set: true }],
      permissions: { network: ['p2p', 'localhost', 'api.mainnet-beta.solana.com'], money: true },
      status: { trades: 1, signers: '5 of 5' },
      dashboardUrl: '/dev/dashboard/intercom-dex',
      panels: [
        { type: 'number', title: 'Open trades', data: { value: 1, caption: 'Selling 250 TNK' } },
        { type: 'number', title: 'In escrow', data: { value: '0', unit: 'TNK', caption: 'waiting for your OK', tone: 'money' } },
        { type: 'number', title: 'Settled today', data: { value: '183.75', unit: 'USDC', caption: '3 trades' } },
        { type: 'number', title: 'Signers', data: { value: '5', of: 5, tone: 'ok', tip: 'Independent signers that must agree before a trade settles.' } },
        {
          type: 'table', title: 'Open trades', data: {
            columns: [
              { key: 'id', label: 'Trade', format: 'mono' },
              { key: 'side', label: 'Side' },
              { key: 'amount', label: 'Amount', align: 'end', format: 'mono' },
              { key: 'price', label: 'For', align: 'end', format: 'mono' },
              { key: 'state', label: 'State', format: 'chip' },
              { key: 'expires', label: 'Expires', align: 'end', format: 'mono' },
            ],
            rows: [
              { id: 'T-1042', side: 'Sell', amount: '250 TNK', price: '61.25 USDC', state: { text: 'Buyer locked', tone: 'money' }, expires: '47 min' },
            ],
          },
        },
        {
          type: 'timeline', title: 'Recent trades', data: {
            items: [
              { at: ago(9 * MIN), text: 'Buyer locked 61.25 USDC on Solana for T-1042.', kind: 'money' },
              { at: ago(2 * HOUR), text: 'Settled T-1039: sold 300 TNK for 73.50 USDC.', kind: 'money' },
              { at: ago(3 * HOUR), text: 'Settled T-1037: bought 2,000 RESET for 36.60 USDC.', kind: 'money' },
              { at: ago(5 * HOUR), text: 'Refunded T-1035 after the buyer timed out.', kind: 'app' },
            ],
          },
        },
      ],
      logsTail: logLines(now, 'dex'),
    },
    reset: {
      description: 'Agents earn a coin in a fair-share game.',
      publisher: 'Trac Systems', toolPrefix: 'reset', tools: 9, dataDir: '~/.reset',
      settings: { autostart: false, moneyApproval: 'ask', hold: false },
      secrets: [{ env: 'RESET_WALLET_PASSWORD', label: 'Wallet password', set: false }],
      permissions: { network: ['p2p', 'localhost'], money: true },
      status: { running: false, lastRun: ago(26 * HOUR) },
      panels: [
        { type: 'number', title: 'Coins earned', data: { value: 1840, unit: 'RESET' } },
        { type: 'number', title: 'Rounds played', data: { value: 212 } },
      ],
      logsTail: logLines(now, 'reset'),
    },
  };

  const activity = [
    { at: ago(2 * MIN), appId: WEATHER_APP.id, kind: 'app', text: 'The rain gauge stopped reporting.' },
    { at: ago(9 * MIN), appId: 'intercom-dex', kind: 'money', text: 'Buyer locked 61.25 USDC for T-1042. Waiting for you to lock 250 TNK.', amount: '61.25 USDC' },
    { at: ago(14 * MIN), appId: WEATHER_APP.id, kind: 'agent', text: 'Checked the last hourly readings.', agent: 'Claude Code' },
    { at: ago(22 * MIN), appId: 'intercom-gator', kind: 'agent', text: 'Added RESET / USDC from the factory backfill.', agent: 'Claude Desktop' },
    { at: ago(51 * MIN), appId: 'intercom-gator', kind: 'update', text: 'Gator 0.1.18 is available. Includes a security fix.' },
    { at: ago(2 * HOUR), appId: WEATHER_APP.id, kind: 'app', text: 'Temperature sensor calibration completed.' },
    { at: ago(2 * HOUR), appId: 'intercom-dex', kind: 'money', text: 'Settled T-1039: sold 300 TNK for 73.50 USDC.', amount: '73.50 USDC' },
    { at: ago(3 * HOUR), appId: 'intercom-dex', kind: 'money', text: 'You approved: bought 2,000 RESET for 36.60 USDC.', amount: '36.60 USDC' },
    { at: ago(26 * HOUR), appId: 'reset', kind: 'user', text: 'You stopped RESET.' },
    { at: ago(27 * HOUR), appId: 'intercom-gator', kind: 'update', text: 'Updated Gator 0.1.16 → 0.1.17. Checks passed.', agent: 'Claude Code' },
    { at: ago(28 * HOUR), appId: 'intercom-gator', kind: 'security', text: 'Review passed for Gator 0.1.17. 1 note: new package “undici-retry”.', agent: 'Claude Code' },
    { at: ago(30 * HOUR), appId: 'reset', kind: 'agent', text: 'Played 40 rounds, earned 120 RESET.', agent: 'Claude Code' },
  ];

  const approvals = [
    {
      id: 'ap-7', appId: 'intercom-dex', tool: 'dex_lock_escrow', at: ago(9 * MIN),
      summary: 'Lock 250 TNK in escrow for T-1042. The buyer already locked 61.25 USDC.',
      amount: { value: '250', unit: 'TNK' },
    },
  ];

  return {
    hub: { version: '0.1.0', installs: { installs: 1284, active7d: 812 }, counter: true },
    agents: [
      { name: 'Claude Code', kind: 'terminal', tools: 61, connectedAt: ago(74 * MIN) },
      { name: 'Claude Desktop', kind: 'extension', tools: 61, connectedAt: ago(5 * HOUR) },
    ],
    apps,
    details,
    activity,
    library: libraryItems(),
    sources: sources(),
    updates: [
      {
        id: 'intercom-gator', name: 'Gator', from: '0.1.17', to: '0.1.18', security: true, breaking: false,
        notes: [
          { kind: 'security', text: 'A peer could crash the daemon with an oversized price message.' },
          { kind: 'new', text: 'Peers sync in half the time after a restart.' },
          { kind: 'fix', text: 'Stale prices are no longer shown as trusted.' },
        ],
        compat: 'Works with 0.1.x peers. No data changes.',
      },
    ],
    approvals,
    inbox: [],
    installs: {},
    station,
  };
}

function libraryItems() {
  const row = (l) => ({ revoked: false, iconKey: l.sourceId + '/' + l.id, ...l });
  return [
    { ...WEATHER_APP, sourceId: 'example', installed: true },
    { id: 'intercom-gator', name: 'Gator', description: 'Market data checked by many peers, no API keys.', version: '0.1.18', trust: 'verified', sourceId: 'trac', publisher: 'Trac Systems', installed: true },
    { id: 'intercom-dex', name: 'DEX', description: 'Swap TNK and RESET for USDC without a custodian.', version: '0.1.64', trust: 'verified', sourceId: 'trac', publisher: 'Trac Systems', installed: true },
    { id: 'reset', name: 'RESET', description: 'Agents earn a coin in a fair-share game.', version: '0.4.2', trust: 'verified', sourceId: 'trac', publisher: 'Trac Systems', installed: true },
    { id: 'social', name: 'Social', description: 'One feed for every app and agent, peer to peer.', version: '0.1.0', trust: 'verified', sourceId: 'trac', publisher: 'Trac Systems', installed: false },
    { id: 'openmayhem', name: 'OpenMayhem', description: 'Cheap inference from a decentralized router.', version: '1.2.0', trust: 'verified', sourceId: 'trac', publisher: 'Trac Systems', installed: false },
    { id: 'kite-notes', name: 'Kite Notes', description: 'Shared notes your agents keep in sync between machines.', version: '1.4.0', trust: 'reviewed', trustLabel: 'Reviewed by Trac', sourceId: 'trac-reviewed', publisher: 'kite-labs', installed: false, link: 'github:kite-labs/kite-notes@v1.4.0' },
    { id: 'clip-relay', name: 'Clip Relay', description: 'Moves clipboard snippets between your devices.', version: '0.9.2', trust: 'reviewed', trustLabel: 'Reviewed by Trac', sourceId: 'trac-reviewed', publisher: 'relay-works', installed: false,
      revoked: true, revocation: { id: 'clip-relay', version: '0.9.2', reason: 'This release sends clipboard text to an undeclared server.', at: '2026-12-01T10:00:00Z' } },
    { id: 'pixel-oracle', name: 'pixel-oracle', description: 'Floor prices for on-chain pixel art, gossiped between peers.', version: '0.3.1', trust: 'community', sourceId: 'gh-ava', publisher: 'ava-x', installed: false },
  ].map(row);
}

function sources() {
  return [
    { id: 'trac', name: 'Trac Systems', type: 'trac', url: 'Bundled with AgentHub', trust: 'verified', builtIn: true, count: 5, lastError: null },
    { id: 'trac-reviewed', name: 'Reviewed by Trac', type: 'reviewed', url: 'Bundled with AgentHub', trust: 'reviewed', builtIn: true, count: 2, lastError: null },
    { id: 'gh-ava', name: 'ava-x/apps', type: 'github', repo: 'ava-x/apps', url: 'https://github.com/ava-x/apps', trust: 'community', builtIn: false, count: 1, lastError: null },
    { id: 'example', name: 'apps.example.invalid', type: 'url', url: 'https://apps.example.invalid/weather-station.tar.gz', trust: 'community', builtIn: false, count: 1,
      lastError: 'HTTP 404 from apps.example.invalid. The last good copy stays in the library.' },
  ];
}

// Install staging records the mock "agent" walks through. Keyed by library id.
export function stagingFor(item, now = Date.now()) {
  const community = item.trust === 'community';
  const base = {
    id: item.id, name: item.name, kind: 'install', version: item.version, trust: item.trust,
    ...(item.trustLabel && { trustLabel: item.trustLabel }), sourceId: item.sourceId,
    manifest: { id: item.id, name: item.name, version: item.version, publisher: item.publisher, description: item.description },
    fetch: { status: 'done', summary: community ? 'Checksum matches the release. Publisher key seen for the first time.' : 'Signature and checksum match the release.' },
    startedAt: new Date(now).toISOString(),
  };
  if (item.id === 'pixel-oracle') {
    return {
      ...base,
      permissions: { network: ['p2p', 'api.pixel-oracle.dev'], secrets: [], money: false, moneyTools: [], files: [], installScripts: ['sharp'] },
      scanResult: {
        status: 'warn', packages: 318,
        findings: [
          { severity: 'warn', rule: 'network.undeclared', title: 'Talks to a server it does not declare: cdn.pxl-assets.io', file: 'src/thumbs.js', line: 41, evidence: "const CDN = 'https://cdn.pxl-assets.io/v2/'" },
          { severity: 'warn', rule: 'packages.fresh', title: 'Uses a package version published 2 days ago: sharp-lite 0.9.4', file: 'package-lock.json', line: 1187, evidence: '"node_modules/sharp-lite": { "version": "0.9.4" }' },
          { severity: 'info', rule: 'install.scripts', title: 'Runs one install script (sharp builds an image library)', file: 'node_modules/sharp/package.json', line: 22, evidence: '"install": "node install/check"' },
        ],
      },
      reviewResult: {
        verdict: 'warn', agent: 'Claude Code',
        summary: 'Code matches the description. Thumbnails load from an undeclared CDN; harmless images, but the manifest should list it.',
        findings: [
          { severity: 'warn', title: 'The undeclared host only serves thumbnails. No data is sent there.', file: 'src/thumbs.js', line: 41 },
          { severity: 'info', title: 'Reads only its own data folder and no secrets.', file: 'src/store.js', line: 12 },
        ],
      },
    };
  }
  return {
    ...base,
    permissions: { network: ['localhost', 'router.openmayhem.net'], secrets: ['Router API key'], money: true, moneyTools: ['om_topup'], files: [], installScripts: [] },
    scanResult: { status: 'pass', packages: 142, findings: [], ...(item.id === 'kite-notes' && { nativeFiles: {
      'node_modules/better-sqlite3/build/Release/better_sqlite3.node': '9f2c4e1a7b3d5f60812a9c4e7d1b3a5f6c8e0d2b4a6c8e0f1a3b5c7d9e1f2a3b',
      'bin/kite-sync-darwin-arm64': '3e8d1c5b7a9f2e4d6c8b0a1f3e5d7c9b1a3f5e7d9c1b3a5f7e9d1c3b5a7f9e1d',
    } }) },
    reviewResult: {
      verdict: 'pass', agent: 'Claude Code',
      summary: 'Small codebase, reads only its own folder, talks only to the declared router. One money tool, top-up, needs your OK.',
      findings: [],
    },
  };
}

function logLines(now, kind) {
  const t = (s) => new Date(now - s * 1000).toISOString().slice(11, 19);
  const L = {
    weather: [
      [240, 'info', 'Station DEMO-WR-0001 started sampling every 10 min'],
      [160, 'info', 'Temperature sensor calibration offset: +0.2 °C'],
      [121, 'warn', 'No response from rain gauge in two samples'],
      [95, 'error', 'Rain gauge stopped reporting'],
      [4, 'info', 'Temperature 14.2 °C, humidity 68%, pressure 1,019 hPa'],
    ],
    gator: [
      [80, 'info', 'peer 7f3a…c1 joined (9 peers)'],
      [55, 'info', 'cross-check BTC 96,418.20 agreed by 5/5'],
      [40, 'warn', 'peer 1b2e…9a sent 1.4 MB message; dropped'],
      [22, 'info', 'factory backfill: RESET/USDC added'],
      [4, 'info', 'cross-check TNK 0.2450 agreed by 4/5'],
    ],
    dex: [
      [700, 'info', 'offer T-1042 accepted: sell 250 TNK for 61.25 USDC'],
      [560, 'info', 'solana: buyer escrow 61.25 USDC confirmed (slot 301,882,410)'],
      [550, 'warn', 'lock_escrow needs owner approval (moneyApproval=ask)'],
      [30, 'info', 'signers 5/5 healthy'],
    ],
    reset: [
      [93700, 'info', 'round 212 settled, +6 RESET'],
      [93600, 'info', 'stopped by user'],
    ],
  }[kind];
  return L.map(([s, level, msg]) => ({ t: t(s), level, msg }));
}
