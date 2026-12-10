import { setTimeout as delay } from 'node:timers/promises';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseJsonOutput, run } from '../exec.mjs';
import { evaluateExpect, expandString, getPath } from '../manifest/expand.mjs';
import { hidePrivateLinks } from '../secrets/public-data.mjs';
import { appSecrets } from '../secrets/keychain.mjs';
import { containerLogs, containerStatus, startContainer, stopContainer } from '../runtime/container.mjs';
import { verifyNativeFiles } from '../install/native-files.mjs';
import { capturedPath, tailLogs } from './logs.mjs';
import { prepareCommand, runtimeVars } from './runtime.mjs';
import { keeperPaths, launchKeeper, readKeeper } from './keeper.mjs';
import { pidAlive } from '../daemon/instance.mjs';
import { readJson } from '../state.mjs';

const backoff = failures => Math.min(60_000, 1000 * 2 ** (failures - 1));
const isContainer = entry => entry.manifest.runtime?.type === 'container';
// Tries for a status or health command that times out before the hub decides (each try waits up to 15 s).
const SLOW_STATUS_ATTEMPTS = 3;
const isForeground = entry => entry.manifest.run.start?.mode === 'foreground';
const keeperIdentity = entry => JSON.stringify([entry.app, entry.data]);

const FINISHED_TRADE_PHASES = new Set(['complete', 'refunded', 'lost', 'published', 'expired', 'aborted']);

export class Supervisor {
  #entries = new Map();
  #closing = new AbortController();

  constructor({ paths, getEntry, keychain, redactor, execute = run, fetch = globalThis.fetch,
    log = () => {}, startTimeout = 120_000, startupGrace = 10 * 60_000, stopTimeout = 45_000, pollInterval = 250, hubOrigin, exitWait = 5 * 60_000,
    staleKeeperGrace = 10_000, appEnv }) {
    Object.assign(this, { appEnv, paths, getEntry, keychain, redactor, execute, fetch, log, startTimeout, startupGrace, stopTimeout, pollInterval, hubOrigin, exitWait,
      staleKeeperGrace });
  }

  #entry(id) {
    if (typeof id === 'object' && id?.manifest) return id;
    const entry = this.getEntry(id);
    if (!entry) throw new Error(`App "${id}" is not installed.`);
    return entry;
  }

  #record(id) {
    if (!this.#entries.has(id)) this.#entries.set(id, {});
    return this.#entries.get(id);
  }

  #serialize(record, operation) {
    const result = (record.pending ?? Promise.resolve()).then(operation);
    record.pending = result.catch(() => {});
    return result;
  }

  async #prepare(entry, command, requireSecrets) {
    const container = isContainer(entry);
    const starting = command === entry.manifest.run.start;
    const prepared = await prepareCommand(entry, command, {
      keychain: this.keychain, redactor: this.redactor, baseEnv: container ? {} : getDefaultEnvironment(), requireSecrets,
    });
    delete prepared.env.AGENT_HUB_ORIGIN;
    for (const name of ['AGENTHUB_APP_API', 'AGENTHUB_APP_TOKEN', 'AGENTHUB_FEATURES']) delete prepared.env[name];
    if (starting && this.hubOrigin) {
      prepared.env.AGENT_HUB_ORIGIN = this.hubOrigin;
    }
    // App API (alerts, tasks, computers) and the optional features the person turned on. Not for containers: their
    // loopback is not the hub's.
    if (starting && !container && this.appEnv) Object.assign(prepared.env, this.appEnv(entry));
    return prepared;
  }

  async #run(entry, command, timeoutMs = 15_000, requireSecrets = false, onLaunch) {
    const { argv, ...options } = await this.#prepare(entry, command, requireSecrets);
    onLaunch?.();
    return this.execute(argv, { ...options, timeoutMs });
  }

  #observeKeeper(entry, record, current, owned = false) {
    if (!current?.pid || current.identity !== keeperIdentity(entry) || this.#closing.signal.aborted) return;
    if (record.keeper?.token === current.token) {
      if (owned) record.keeper.owned = true;
      return;
    }
    clearTimeout(record.monitor);
    record.keeper = { ...current, owned };
    record.entry = entry;
    record.wanted = true;
    const paths = keeperPaths(this.paths, entry.manifest.id);
    record.monitor = setInterval(() => {
      if (readKeeper(paths)?.token === current.token) return;
      clearInterval(record.monitor);
      record.keeper = undefined;
      this.#retry(record);
    }, this.pollInterval).unref();
  }

  reattach(entries) {
    for (const entry of Object.values(entries)) {
      if (!isForeground(entry)) continue;
      const { id } = entry.manifest;
      this.#observeKeeper(entry, this.#record(id), readKeeper(keeperPaths(this.paths, id)));
    }
  }

  /** status() that retries a timed-out answer: one slow reply from a busy app is not a verdict. */
  async patientStatus(id, timeoutMs) {
    for (let attempt = 1; ; attempt++) {
      try { return await this.status(id, timeoutMs); }
      catch (error) { if (!error.timedOut || attempt >= SLOW_STATUS_ATTEMPTS) throw error; }
    }
  }

  async status(id, timeoutMs, { owner = false } = {}) {
    const entry = this.#entry(id);
    if (isContainer(entry)) {
      const details = await containerStatus(entry, this.paths, this.execute, timeoutMs);
      return { running: details.running, owned: false, attached: details.running, details };
    }
    const runStatus = entry.manifest.run.status;
    const result = await this.#run(entry, runStatus, timeoutMs);
    if (result.error || result.timedOut || result.truncated || result.code === null) {
      const error = new Error(`Could not check whether ${entry.manifest.name} is running.`);
      // A busy app can miss one status deadline (a large node under startup load). Callers may retry these.
      if (result.timedOut) error.timedOut = true;
      throw error;
    }
    let details;
    if ((runStatus.json || runStatus.running || runStatus.starting || runStatus.step) && (result.code === 0 || result.stdout.trim())) {
      details = parseJsonOutput(result.stdout);
    }
    const running = runStatus.running ? Boolean(getPath(details, runStatus.running)) : result.code === 0;
    const privatePath = entry.manifest.dashboard?.fromStatus;
    if (!owner && privatePath && details) {
      const parts = privatePath.split('.');
      const key = parts.pop();
      const object = parts.length ? getPath(details, parts.join('.')) : details;
      if (object && Object.hasOwn(object, key)) delete object[key];
    }
    const rawStep = runStatus.step && getPath(details, runStatus.step);
    const step = typeof rawStep === 'string' && [...hidePrivateLinks(this.redactor.text(rawStep)).trim()].slice(0, 80).join('').trimEnd();
    let keeper, owned = false;
    if (isForeground(entry)) {
      const { id } = entry.manifest;
      const record = this.#record(id);
      keeper = readKeeper(keeperPaths(this.paths, id));
      this.#observeKeeper(entry, record, keeper);
      if (record.keeper?.token !== keeper?.token || !keeper?.pid) keeper = undefined;
      owned = Boolean(keeper && record.keeper.owned);
    }
    return { running, owned, attached: running && !owned, details: this.redactor.json(details),
      ...(runStatus.starting && { starting: !running && Boolean(getPath(details, runStatus.starting)) }),
      ...(step && { step }),
      ...(keeper && { keeperPid: keeper.keeperPid, appPid: keeper.pid }) };
  }

  // A foreground app whose process is alive. Its status command can time out while the app is busy; that app is
  // not answering, not stopped.
  alive(id) {
    const entry = this.#entry(id);
    if (!isForeground(entry)) return false;
    const keeper = readKeeper(keeperPaths(this.paths, entry.manifest.id));
    return Boolean(keeper?.pid && !keeper.exit && pidAlive(keeper.pid));
  }

  // Status for display. A failed status command (non-zero exit, no JSON) while the managed process is alive means the
  // app is not answering, not that it stopped. Start/stop logic keeps using status() itself.
  async observedStatus(id, timeoutMs) {
    let status;
    try { status = await this.status(id, timeoutMs); }
    catch (error) {
      if (this.alive(id)) return { running: true, unresponsive: true };
      throw error;
    }
    if (!status.running && status.details === undefined && !status.starting && this.alive(id)) {
      return { ...status, running: true, attached: false, unresponsive: true };
    }
    return status;
  }

  isStarting(id) {
    return Boolean(this.#entries.get(id)?.starting);
  }

  async pauseRestarts(ids) {
    const records = ids.map(id => this.#record(id));
    for (const record of records) {
      record.restartsPaused = true;
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    await Promise.all(records.map(record => record.pending));
    return () => {
      for (const record of records) {
        record.restartsPaused = false;
        if (!record.keeper) this.#retry(record);
      }
    };
  }

  start(id) {
    const entry = this.#entry(id);
    const record = this.#record(entry.manifest.id);
    const operation = this.#serialize(record, async () => {
      let launchAttempted = false;
      try { return await this.#start(entry, record, () => { launchAttempted = true; }); }
      catch (error) {
        if (!launchAttempted && !this.alive(entry)) error.appLaunchAttempted = false;
        throw error;
      }
    });
    record.starting = operation;
    return operation.finally(() => {
      if (record.starting === operation) record.starting = undefined;
    });
  }

  async #start(entry, record, onLaunch = () => {}) {
    this.#closing.signal.throwIfAborted();
    const { manifest } = entry;
    await verifyNativeFiles(entry.app, entry.nativeFiles);
    const current = await this.patientStatus(entry);
    if (current.running) {
      // Another version's process can answer for the shared data folder. That is not this version running.
      const owner = isForeground(entry) ? readKeeper(keeperPaths(this.paths, manifest.id)) : undefined;
      if (owner?.pid && owner.identity && owner.identity !== keeperIdentity(entry) && pidAlive(owner.pid)) {
        throw new Error('Another version of this app is still running.');
      }
      return current;
    }
    const command = manifest.run.start;
    let keeper, keeperFiles;
    let deadline = Date.now() + this.startTimeout;
    if (isContainer(entry)) {
      const prepared = await prepareCommand(entry, command ?? {}, {
        keychain: this.keychain, redactor: this.redactor, requireSecrets: true, containerStart: true,
      });
      delete prepared.env.AGENT_HUB_ORIGIN;
      if (this.hubOrigin) prepared.env.AGENT_HUB_ORIGIN = this.hubOrigin;
      this.#closing.signal.throwIfAborted();
      onLaunch();
      await startContainer(entry, this.paths, prepared, this.execute, this.startTimeout);
    } else if (isForeground(entry)) {
      keeperFiles = keeperPaths(this.paths, manifest.id);
      clearTimeout(record.timer);
      record.timer = undefined;
      keeper = readKeeper(keeperFiles);
      // The status already says the app is not running, so a keeper for another version (or one that is closing) is
      // still on its way out: an app can report stopped and then take minutes to flush its data and exit. Wait for it.
      if (keeper && (keeper.exit || keeper.identity !== keeperIdentity(entry))) {
        const gone = Date.now() + this.exitWait;
        let appGoneSince = null, ended = false;
        while (readKeeper(keeperFiles)?.keeperPid === keeper.keeperPid && Date.now() < gone) {
          this.#closing.signal.throwIfAborted();
          // A keeper whose app already exited has nothing left to protect. If it lingers past a short grace,
          // end it instead of holding the new version back for the whole wait (11-30: a 6-minute Gator outage).
          const recorded = readJson(keeperFiles.state, null);
          const appGone = recorded?.keeperPid === keeper.keeperPid && (recorded.exit || (recorded.pid && !pidAlive(recorded.pid)));
          if (appGone) appGoneSince ??= Date.now();
          if (appGone && !ended && Date.now() - appGoneSince >= this.staleKeeperGrace) {
            ended = true;
            try { process.kill(keeper.keeperPid, 'SIGTERM'); } catch {}
            this.log(`${manifest.name}: ended a previous keeper that outlived its app.`);
          }
          await delay(Math.min(this.pollInterval * 2, Math.max(1, gone - Date.now())), undefined, { signal: this.#closing.signal });
        }
        keeper = readKeeper(keeperFiles);
        deadline = Date.now() + this.startTimeout;
      }
      if (!keeper?.pid) {
        const prepared = await this.#prepare(entry, command, true);
        const secrets = (manifest.secrets ?? []).map(({ env }) => prepared.env[env]);
        this.#closing.signal.throwIfAborted();
        record.entry = entry;
        record.wanted = true;
        try {
          onLaunch();
          keeper = await launchKeeper(keeperFiles, { ...prepared, secrets,
            identity: keeperIdentity(entry), logFile: capturedPath(this.paths, manifest.id),
          }, this.#closing.signal);
        } catch (error) {
          this.#retry(record);
          throw error;
        }
        this.#observeKeeper(entry, record, keeper, keeper.owned);
      }
      if (keeper.identity !== keeperIdentity(entry)) throw new Error('Another version of this app is still running.');
      this.#observeKeeper(entry, record, keeper);
    } else {
      const result = await this.#run(entry, command, this.startTimeout, true, onLaunch);
      if (result.code !== 0) throw this.#commandError(entry, 'start', result);
    }

    const waitStart = Date.now();
    const declaredStarting = Boolean(manifest.run.status?.starting);
    let lastStarting = current.starting, startingLogged = false, previousStep;
    let slowStart = false;
    for (;;) {
      const now = Date.now();
      let pollDeadline = deadline;
      if (declaredStarting && now >= deadline) {
        pollDeadline = waitStart + this.startupGrace;
        if (!lastStarting || now >= pollDeadline) break;
      } else if (now >= deadline) {
        // A foreground app whose process is still alive is still starting: opening a large local database can take
        // minutes (11-30: Gator needed just over 120 s and its update rolled back). Keep waiting up to startupGrace.
        const current = keeper && readKeeper(keeperFiles);
        const alive = current?.token === keeper?.token && current?.pid && !current.exit && pidAlive(current.pid);
        if (!alive || now >= waitStart + this.startupGrace) break;
        deadline = Math.min(now + this.startTimeout, waitStart + this.startupGrace);
        pollDeadline = deadline;
        if (!slowStart) this.log(`${manifest.name} is still starting.`);
        slowStart = true;
      }
      this.#closing.signal.throwIfAborted();
      if (keeper && readKeeper(keeperFiles)?.token !== keeper.token) {
        throw new Error(`${manifest.name} exited before it was ready.`);
      }
      let status = null;
      try { status = await this.status(entry, Math.min(15_000, Math.max(1, pollDeadline - Date.now()))); }
      catch (error) {
        // A status command that times out while the app starts means "not ready yet", not a failed start; the loop
        // head decides whether the start deadline (or the startup grace) has run out.
        if (!error.timedOut) throw error;
      }
      if (status && isContainer(entry) && !status.running) throw new Error(`${manifest.name}’s container exited before it was ready.`);
      if (status?.running && (!isContainer(entry) || !manifest.run.health || (await this.health(entry)).ok)) {
        // Keep backoff on crashes immediately after the command reports ready.
        clearTimeout(record.stable);
        record.stable = setTimeout(() => { record.failures = 0; }, 30_000).unref();
        return status;
      }
      if (declaredStarting && status) {
        lastStarting = status.starting;
        if (lastStarting) {
          if (!startingLogged) this.log(`${manifest.name} is starting.`);
          startingLogged = true;
          if (status.step && status.step !== previousStep) {
            this.log(`${manifest.name} is starting: ${status.step}`);
            previousStep = status.step;
          }
        } else if (Date.now() >= deadline) break;
      }
      await delay(Math.min(this.pollInterval, Math.max(0, pollDeadline - Date.now())), undefined, { signal: this.#closing.signal });
    }
    throw new Error(`${manifest.name} did not report that it started.`);
  }

  #retry(record) {
    clearTimeout(record.stable);
    if (record.timer || !record.wanted || record.restartsPaused || this.#closing.signal.aborted) return;
    record.failures = (record.failures ?? 0) + 1;
    record.timer = setTimeout(() => {
      record.timer = undefined;
      this.#serialize(record, async () => {
        if (record.wanted && !record.restartsPaused && !this.#closing.signal.aborted) await this.#start(record.entry, record);
      }).catch(error => {
        if (error.nativeIntegrity) {
          record.wanted = false;
          this.log(error.message);
        } else if (!record.keeper && !this.#closing.signal.aborted) this.#retry(record);
      });
    }, backoff(record.failures)).unref();
  }

  async stopGuard(id) {
    const entry = this.#entry(id);
    const guard = entry.manifest.run.stopGuard;
    if (!guard) return { ok: true };
    if (isContainer(entry) && !(await this.status(entry)).running) return { ok: true };
    const result = await this.#run(entry, guard);
    let ok = false;
    if (result.code === 0 && !result.truncated) {
      try { ok = !guard.expect || evaluateExpect(guard.expect, parseJsonOutput(result.stdout)); } catch {}
    }
    return { ok, label: guard.label };
  }

  async idleForHubUpdate(entry) {
    if (!entry.manifest.update?.whenIdle) return true;
    const status = await this.status(entry);
    if (!status.running) {
      const reported = entry.manifest.run.status?.running;
      return !reported || getPath(status.details, reported) !== undefined;
    }
    if (entry.manifest.run.stopGuard) return (await this.stopGuard(entry)).ok;
    // The signed spec 1 DEX release lists every trade it remembers in status, finished ones included.
    // Only unfinished trades hold a hub update (background apps keep running across it anyway).
    if (entry.manifest.id !== 'intercom-dex') return false;
    if (Number.isInteger(status.details?.openTrades)) return status.details.openTrades === 0;
    return Array.isArray(status.details?.trades) &&
      status.details.trades.every(trade => FINISHED_TRADE_PHASES.has(trade?.phase));
  }

  async stopAll(entries) {
    const running = await Promise.all(Object.values(entries).map(async entry =>
      this.isStarting(entry.manifest.id) || (await this.status(entry)).running ? entry : undefined));
    for (const entry of running.filter(Boolean)) await this.stop(entry);
  }

  stop(id, options = {}) {
    const entry = this.#entry(id);
    const record = this.#record(entry.manifest.id);
    return this.#serialize(record, () => this.#stop(entry, record, options));
  }

  async #stop(entry, record, { force = false } = {}) {
    const { manifest } = entry;
    const command = manifest.run.stop;
    const forceArgv = force && command?.forceArgv;
    const guard = await this.stopGuard(entry);
    if (!guard.ok && !forceArgv) {
      const label = guard.label ? ` (${guard.label})` : '';
      throw Object.assign(new Error(`${manifest.name} cannot stop safely${label}. Try again when it is safe to stop.`), {
        guard: guard.label, blocked: true, canForce: Boolean(command?.forceArgv),
      });
    }
    const keeperFiles = isForeground(entry) ? keeperPaths(this.paths, manifest.id) : undefined;
    const keeper = keeperFiles && readKeeper(keeperFiles);
    this.#observeKeeper(entry, record, keeper);
    const wanted = record.wanted;
    record.wanted = false;
    clearTimeout(record.timer);
    record.timer = undefined;
    clearTimeout(record.stable);
    try {
      if (isContainer(entry)) {
        await stopContainer(entry, this.execute, this.stopTimeout);
      } else {
        const timeout = manifest.run.start.mode === 'background' ? this.startTimeout : undefined;
        const result = await this.#run(entry, forceArgv ? { ...command, argv: forceArgv } : command, timeout);
        if (result.code !== 0) throw this.#commandError(entry, 'stop', result);
      }
    } catch (error) {
      record.wanted = wanted;
      if (!record.keeper && wanted) this.#retry(record);
      throw error;
    }
    if (keeper) {
      const deadline = Date.now() + this.stopTimeout;
      while (readKeeper(keeperFiles)?.keeperPid === keeper.keeperPid) {
        if (Date.now() >= deadline) throw new Error(`${manifest.name} is still stopping.`);
        await delay(Math.min(this.pollInterval, deadline - Date.now()));
      }
    }
    return { running: false };
  }

  #commandError(entry, operation, result) {
    const detail = hidePrivateLinks(this.redactor.text((result.stderr || result.stdout).trim())).slice(0, 1500);
    return new Error(`Could not ${operation} ${entry.manifest.name}.${detail ? ' ' + detail : ''}`);
  }

  async health(id) {
    const entry = this.#entry(id);
    const health = entry.manifest.run.health;
    if (!health) return { ok: (await this.patientStatus(entry)).running };
    if (health.http) {
      const url = expandString(health.http, runtimeVars(entry));
      try {
        const response = await this.fetch(url, {
          signal: AbortSignal.timeout(5000), redirect: 'error',
        });
        await response.body?.cancel();
        return { ok: response.ok };
      } catch { return { ok: false }; }
    }
    let result;
    for (let attempt = 1; attempt <= SLOW_STATUS_ATTEMPTS; attempt++) {
      result = await this.#run(entry, health);
      if (!result.timedOut) break;
    }
    if (result.code !== 0 || result.truncated) return { ok: false };
    try {
      return { ok: !health.expect || evaluateExpect(health.expect, parseJsonOutput(result.stdout)) };
    } catch { return { ok: false }; }
  }

  // Called by the owner's dashboard service, never by MCP.
  async dashboard(id) {
    const entry = this.#entry(id);
    const dashboard = entry.manifest.dashboard;
    if (!dashboard) return;
    let link;
    if (dashboard.ticket) {
      const result = await this.#run(entry, { argv: dashboard.ticket });
      if (result.code !== 0 || result.truncated) throw new Error('Could not open the dashboard.');
      link = parseJsonOutput(result.stdout);
    } else if (dashboard.fromStatus) {
      const { details } = await this.status(entry, undefined, { owner: true });
      link = { url: getPath(details, dashboard.fromStatus) };
    } else {
      link = { url: expandString(dashboard.url, runtimeVars(entry)) };
    }
    if (typeof link?.url !== 'string') throw new Error('Dashboard is unavailable.');
    const url = URL.parse(link.url);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        ((dashboard.ticket || dashboard.fromStatus) && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
      throw new Error('Dashboard returned an invalid link.');
    }
    return { url: link.url, ...(Number.isSafeInteger(link.expiresIn) && { expiresIn: link.expiresIn }) };
  }

  async logs(id, lines = 50) {
    const entry = this.#entry(id);
    const { manifest } = entry;
    const command = manifest.run.logs;
    if (isContainer(entry) && !command) {
      this.redactor.add(await appSecrets(manifest, this.keychain, { required: false }));
      return hidePrivateLinks(this.redactor.text(await containerLogs(entry, this.execute, lines)));
    }
    const vars = runtimeVars(entry);
    if (command?.argv) {
      const result = await this.#run(entry, command);
      if (result.code !== 0) throw this.#commandError(entry, 'read logs for', result);
      return hidePrivateLinks(this.redactor.text(result.stdout)).replace(/\r?\n$/, '').split(/\r?\n/).slice(-lines).join('\n');
    }
    const useCaptured = command?.captured || (!command && manifest.run.start?.mode === 'foreground');
    if (!useCaptured) this.redactor.add(await appSecrets(manifest, this.keychain, { required: false }));
    const result = await tailLogs({
      captured: useCaptured ? capturedPath(this.paths, manifest.id) : undefined,
      patterns: command?.files?.map(pattern => expandString(pattern, vars)),
      cwd: vars.app, lines,
    });
    return hidePrivateLinks(this.redactor.text(result));
  }

  async close() {
    this.#closing.abort(new Error('AgentHub is stopping.'));
    await Promise.all([...this.#entries.values()].map(async record => {
      clearInterval(record.monitor);
      clearTimeout(record.timer);
      clearTimeout(record.stable);
      await record.pending;
    }));
  }
}
