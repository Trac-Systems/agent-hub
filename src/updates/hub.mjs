import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { run } from '../exec.mjs';
import { npmEnvironment } from '../install/npm.mjs';
import { moveReleaseTree, treeSnapshot } from '../install/tree.mjs';
import { writeJsonAtomic } from '../state.mjs';
import { version } from '../version.mjs';
import { HUB_ID, trustedHubRelease } from './index.mjs';
import { daemonEntry, handoffFile, pendingHandoff, releaseDirectory, runningDaemonEntry } from './hub-launch.mjs';

const workerEntry = fileURLToPath(new URL('./hub-switch.mjs', import.meta.url));

export function requireHubApproval(stage, { userConfirmed }) {
  if (!trustedHubRelease(stage) || stage.verified !== true || stage.publisherVerified !== true) {
    throw new Error('AgentHub updates require a verified release from the signed Trac app list.');
  }
  if (userConfirmed !== true) throw new Error('The user must explicitly confirm the AgentHub update.');
}

export function launchHandoff(paths, { target, pagePort }) {
  if (pendingHandoff(paths)) throw new Error('An AgentHub update is already switching versions.');
  const id = randomUUID();
  const child = spawn(process.execPath, [workerEntry, id], {
    detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
    env: { ...process.env, AGENT_HUB_HOME: paths.home },
  });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.unref();
  try {
    if (!child.pid) throw new Error('Could not launch the AgentHub update process.');
    writeJsonAtomic(handoffFile(paths), { id, workerPid: child.pid, oldPid: process.pid, pagePort,
      version: target, previousVersion: version, previousEntry: runningDaemonEntry() });
    child.stdin.end(id);
    return id;
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end();
  }
}

export class HubUpdater {
  #pending;
  #timer;
  #closed = false;

  constructor({ paths, state, supervisor, activity, switchEpoch, startSwitch, changed, pollInterval = 1000 }) {
    Object.assign(this, { paths, state, supervisor, activity, switchEpoch, startSwitch, changed, pollInterval });
  }

  get status() { return this.#pending; }

  async #waitingFor() {
    const entries = Object.values(this.state.read().apps).filter(entry => entry.manifest.update?.whenIdle);
    const waiting = await Promise.all(entries.map(async entry => {
      const { id, name } = entry.manifest;
      try {
        if (!this.supervisor.isStarting(id) && await this.supervisor.idleForHubUpdate(entry)) return undefined;
      } catch {}
      return { id, name };
    }));
    return waiting.filter(Boolean);
  }

  async activate(stage) {
    if (this.#closed) throw new Error('AgentHub is stopping.');
    if (this.#pending) {
      if (this.#pending.version === stage.manifest.version) return this.#pending;
      throw new Error('An AgentHub update is already scheduled.');
    }
    const target = stage.manifest.version;
    const directory = releaseDirectory(this.paths, target);
    const present = await lstat(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    let moved = false;
    try {
      if (!present) await moveReleaseTree(stage.dir, directory, () => { moved = true; });
      else if (!present.isDirectory() ||
        (await treeSnapshot(directory, { legacyLinks: stage.treeHashVersion === undefined })).treeHash !== stage.plannedTreeHash) {
        throw new Error('A different AgentHub release already uses this version folder.');
      }
      const test = await run([process.execPath, daemonEntry(directory), '--self-test', target], {
        cwd: directory, env: { ...npmEnvironment(process.execPath), AGENT_HUB_HOME: this.paths.home },
        timeoutMs: 10_000, maxBytes: 4096,
      });
      let result;
      try { result = JSON.parse(test.stdout); } catch {}
      if (test.code !== 0 || result?.ok !== true || result.version !== target) {
        await this.activity.logActivity({
          kind: 'update-failed', appId: HUB_ID, text: `AgentHub ${target} failed its self-check. AgentHub ${version} is still running.`,
        });
        throw new Error('The new AgentHub version failed its self-check. The current version is still running.');
      }
      const waiting = await this.#waitingFor();
      if (this.#closed) throw new Error('AgentHub is stopping.');
      this.#setStatus(target, waiting);
      // Let the confirmation response reach the caller before the socket is closed.
      this.#schedule(100);
      return this.#pending;
    } catch (error) {
      this.#pending = undefined;
      if (moved) {
        try { await rm(directory, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 4 : 0 }); }
        catch {
          throw Object.assign(new Error('AgentHub could not remove the failed update.'), { installRollbackFailed: true });
        }
      }
      throw error;
    }
  }

  #setStatus(version, waitingFor) {
    const next = waitingFor.length
      ? { id: HUB_ID, version, status: 'waiting', waitingFor,
        message: 'Waiting for ' + waitingFor.map(app => app.name).join(', ') + ' to report idle.' }
      : { id: HUB_ID, version, status: 'switching', message: 'AgentHub is switching versions.' };
    if (JSON.stringify(this.#pending) !== JSON.stringify(next)) {
      this.#pending = next;
      this.changed();
    }
  }

  #schedule(delay) {
    this.#timer = setTimeout(() => void this.#poll(), delay).unref();
  }

  async #poll() {
    const { version: target } = this.#pending;
    try {
      const epoch = this.switchEpoch();
      const waiting = await this.#waitingFor();
      if (this.#closed) return;
      if (!waiting.length && epoch !== undefined && epoch === this.switchEpoch()) {
        this.#setStatus(target, waiting);
        this.startSwitch(target);
        return;
      }
      this.#setStatus(target, waiting);
      this.#schedule(this.pollInterval);
    } catch {
      if (this.#closed) return;
      this.#pending = undefined;
      this.changed();
      await this.activity.logActivity({
        kind: 'update-failed', appId: HUB_ID, text: `AgentHub ${target} could not start switching versions.`,
      }).catch(() => {});
    }
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
  }
}
