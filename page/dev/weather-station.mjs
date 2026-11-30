// Fictional readings and tool responses for the local page preview.
const MIN = 60_000;
const COST = 2.5;
const usd = value => value.toFixed(2);
const RAIN_ALERT = 'Rain gauge stopped reporting';
// Fictional, not a real wallet: 9 + 58 characters like a Trac testnet address.
const STATION_ADDRESS = 'demostat1' + 'qx7k2m9w4r8t3v6y0p5s1d'.repeat(3).slice(0, 58);

export const WEATHER_APP = {
  id: 'weather-station', name: 'Weather Station', version: '0.2.0', trust: 'community',
  description: 'A fictional weather station for the AgentHub preview.', publisher: 'Example Apps',
};

export function makeStation(now) {
  const ago = minutes => new Date(now - minutes * MIN).toISOString();
  return {
    mode: 'calibrated', balance: 10,
    checks: [
      { id: 'temperature', label: 'Temperature', state: 'pass', passed: 12, total: 12, lastRun: ago(4) },
      { id: 'rain', label: 'Rain gauge', state: 'fail', passed: 10, total: 11, lastRun: ago(2), text: RAIN_ALERT, tab: 'alerts' },
      { id: 'wind', label: 'Wind speed', state: 'pass', passed: 6, total: 6, lastRun: ago(18) },
      { id: 'humidity', label: 'Humidity', state: 'pass', passed: 14, total: 14, lastRun: ago(31) },
      { id: 'solar', label: 'Sunlight', state: 'blocked', text: 'Waiting for daylight' },
      { id: 'pressure', label: 'Air pressure', state: 'running', passed: 4, total: 4, lastRun: ago(1), text: 'Reading sensor' },
      { id: 'battery', label: 'Battery', state: 'idle', passed: 0, total: 5 },
    ],
  };
}

const STEPS = ['Pair', 'Ready', 'Calibrate', 'Done'];
const MODES = {
  disconnected: {
    label: 'Sensor disconnected', step: 0, text: 'Pair the temperature sensor to start setup.',
    action: { label: 'Pair sensor', tool: 'weather_pair_sensor', args: {}, primary: true },
  },
  pairing: { label: 'Pairing…', step: 0, tone: 'info', busy: true, text: 'Looking for the temperature sensor.' },
  ready: { label: 'Ready to calibrate', step: 1, tone: 'info', text: 'The temperature sensor is connected.' },
  calibrating: { label: 'Calibrating…', step: 2, tone: 'info', busy: true, text: 'Comparing the sensor with a reference reading.' },
  calibrated: {
    label: 'Calibrated', step: 3, tone: 'ok', facts: [{ label: 'Temperature offset', value: '+0.2 °C' }],
    action: { label: 'Disconnect sensor', tool: 'weather_disconnect_sensor', args: {}, confirm: 'This pauses temperature readings.' },
  },
  expired: { label: 'Calibration expired', step: 1, tone: 'warn', off: true, text: 'Calibrate again to verify new readings.' },
  fault: { label: 'Sensor error', step: 0, tone: 'bad', off: true, text: 'No reading received. Check the sensor cable.' },
};

function calibration(station) {
  const { mode, balance } = station;
  const status = { ...MODES[mode], steps: STEPS, state: mode };
  if (mode === 'ready' || mode === 'expired') {
    status.action = {
      label: 'Calibrate sensor', tool: 'weather_calibrate_sensor', args: {}, primary: true,
      money: { value: usd(COST), unit: 'USD', text: 'Uses $2.50 of the demo station balance for one calibration.' },
      disabled: balance < COST ? 'Requires a balance of $2.50.' : undefined,
    };
  }
  return status;
}

const checkTones = { pass: 'ok', fail: 'bad', running: 'info', blocked: 'off', idle: 'off' };
const checkWords = { pass: 'passed', fail: 'failing', running: 'running', blocked: 'waiting', idle: 'not run' };
export function weatherSummary(station) {
  const ran = station.checks.filter(check => ['pass', 'fail', 'running'].includes(check.state));
  return {
    keyNumber: {
      label: MODES[station.mode].label,
      value: ran.reduce((total, check) => total + check.passed, 0),
      of: ran.reduce((total, check) => total + check.total, 0),
      unit: 'passed today',
      segments: station.checks.map(({ label, state }) => ({ label, tone: checkTones[state], text: checkWords[state] })),
    },
    tabs: [
      { id: 'sensors', label: 'Sensors' },
      { id: 'sampling', label: 'Sampling' },
      { id: 'alerts', label: 'Alerts', count: 1, tone: 'bad' },
    ],
    attention: [{ kind: 'error', text: '1 sensor alert needs review', action: 'review', tab: 'alerts' }],
  };
}

export function weatherDetail(station) {
  return {
    status: { mode: station.mode, balance: usd(station.balance), temperature: 14.2 },
    panels: [
      { type: 'kv', title: 'Current readings', data: {
        lead: { value: 14.2, unit: '°C' }, more: { label: 'Sensors', tab: 'sensors' },
        items: [{ label: 'Humidity', value: '68%' }, { label: 'Wind', value: '12 km/h NW' }],
      } },
      { type: 'kv', title: 'Station balance', data: {
        lead: { value: usd(station.balance), unit: 'USD', caption: 'Demo balance' },
        items: [{ label: 'Calibration', value: '$2.50 per sensor' }],
      } },
      { type: 'status', title: 'Temperature sensor', data: calibration(station) },
      { type: 'checks', title: 'Sensor checks', data: { items: station.checks } },
      // A wide kv card with a QR code, like the MSB Beta Lab's Deposit TNK box (page/API.md, kv `qr`, `wrap`, `text`).
      { type: 'kv', title: 'Top up the station', tab: 'sensors', wide: true, data: {
        lead: { value: usd(station.balance), unit: 'USD', caption: 'Demo balance' },
        text: 'Send demo credit to this station address. It shows up here once confirmed.',
        items: [{ label: 'Station address', value: STATION_ADDRESS, mono: true, copy: true, qr: true }],
      } },
      { type: 'kv', title: 'Sensor details', tab: 'sensors', data: {
        items: [
          { label: 'Station', value: 'Willow Ridge (fictional)' },
          { label: 'Station ID', value: 'DEMO-WR-0001', mono: true, copy: true },
          { label: 'Pressure', value: '1,019 hPa' },
          { label: 'Temperature', value: '14.2 °C' },
          { label: 'Wind', value: '12 km/h NW' },
        ],
      } },
      { type: 'form', title: 'Request a sampling change', tab: 'sampling', wide: true, data: {
        layout: 'row', meter: { label: 'Daily readings', value: 72, caption: 'of 144', ratio: 0.5 },
        fields: [
          { name: 'sensor', label: 'Sensor', type: 'select', options: ['Temperature', 'Humidity', 'Air pressure'], value: 'Temperature' },
          { name: 'interval', label: 'Interval (minutes)', type: 'number', value: 10 },
        ],
        submit: { label: 'Send request', to: 'inbox', template: 'Weather Station: sample {sensor} every {interval} minutes' },
      } },
      { type: 'kv', title: RAIN_ALERT, tab: 'alerts', wide: true, data: {
        lead: { value: 'No signal', tone: 'bad', dot: true },
        items: [{ label: 'Sensor', value: 'Rain gauge' }, { label: 'Last reading', value: '0.4 mm' },
          { label: 'Next step', value: 'Check the battery and cable.' }],
      } },
    ],
  };
}

export function weatherCall(station, { tool, confirm }, { step, log, later }) {
  const action = calibration(station).action;
  const refused = message => ({ status: 409, body: { ok: false, message } });
  if (!action || tool !== action.tool || action.disabled) return refused(action?.disabled || 'Action unavailable in this sensor state.');
  if (tool === 'weather_calibrate_sensor') {
    const { value, unit } = action.money;
    if (confirm?.value !== value || confirm?.unit !== unit) return refused(`Confirm ${value} ${unit} first.`);
    station.balance -= COST;
    station.mode = 'calibrating';
    log({ kind: 'money', text: 'You paid $2.50 to calibrate the temperature sensor.', amount: '2.50 USD' });
    later(() => { station.mode = 'calibrated'; }, step);
  } else if (tool === 'weather_pair_sensor') {
    station.mode = 'pairing';
    later(() => { station.mode = 'ready'; }, step);
  } else if (tool === 'weather_disconnect_sensor') {
    if (confirm !== true) return refused('Confirm before disconnecting the sensor.');
    station.mode = 'disconnected';
  }
  return { status: 200, body: { ok: true, message: 'Sensor action accepted.' } };
}

export function setStationState(station, { mode, balance }) {
  if (Object.hasOwn(MODES, mode)) station.mode = mode;
  if (Number.isFinite(balance) && balance >= 0) station.balance = balance;
}
