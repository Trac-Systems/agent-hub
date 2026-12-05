# AgentHub architecture (phase 1: hub without a page)

The hub is one Node program, `agent-hub`, running as the user. It has no native dependencies. Its only npm dependency is
`@modelcontextprotocol/sdk` (pinned exactly). Node >= 22.13.

```
  agent (Claude Code, Codex, Claude Desktop)
     │ stdio MCP
  agent-hub mcp            ← thin connector, one per agent session
     │ JSON-RPC over unix socket (~/.agent-hub/hub.sock, mode 0600) / named pipe on Windows
  agent-hub daemon         ← one per user
     ├─ supervisor        starts/stops/attaches apps with their own commands
     ├─ gateway           one MCP client per app (its own stdio MCP server), shared by all connectors
     ├─ hub tools         hub_* tools (status, install, review, update, sources, activity …)
     ├─ install service   sources, fetch + verify, staging, security scan, review gate, activate, rollback, updates
     ├─ keychain          secrets → env of app processes only
     └─ activity log      JSONL
```

## Files

| Path | Owner | What |
|---|---|---|
| `bin/agent-hub.mjs` | A | CLI entry: `start`, `stop`, `status`, `mcp`, `secret set|remove <id> <ENV>`, `doctor`, `version` |
| `src/paths.mjs` | shared (done) | hub folder layout |
| `src/exec.mjs` | shared (done) | `run(argv, opts)` without a shell; `parseJsonOutput` |
| `src/manifest/expand.mjs` | shared (done) | placeholders, `resolveVars`, `evaluateExpect` |
| `src/manifest/validate.mjs` + `schema/agenthub.v1.schema.json` | B | `validateManifest(obj) → { ok, errors[] }` |
| `src/state.mjs` | B | read/write `state.json` atomically (see below) |
| `src/daemon/*.mjs` | A | daemon process, socket JSON-RPC server, single-instance lock |
| `src/connector/mcp.mjs` | A | `agent-hub mcp`: stdio MCP server that forwards to the daemon |
| `src/supervisor/*.mjs` | A | run/attach/stop/status/logs/health per manifest, foreground child management, captured logs |
| `src/runtime/*.mjs` | | Node selection, binary asset staging, Python environments and container commands |
| `src/gateway/*.mjs` | A | app MCP clients, tool/prompt/resource aggregation, prefixing, routing, `list_changed` |
| `src/tools/hub-tools.mjs` | A | hub tool definitions; install/update tools call B's `InstallService` |
| `src/instructions.mjs` | A | MCP server instructions text (security rule, how to use the hub) |
| `src/activity.mjs` | A | `logActivity({ kind, appId, text, money?, agent? })`, `readActivity({ limit, kind })` |
| `src/secrets/keychain.mjs` | A | macOS `security`, Linux `secret-tool`, Windows DPAPI files under the hub home's `secrets/` folder |
| `src/sources/*.mjs` | B | Trac registry (signed index), GitHub repo/releases, URL, local; add/remove/list sources |
| `src/install/*.mjs` | B | fetch, verification, staging, runtime preparation, checks, activate, rollback |
| `src/security/*.mjs` | B | `scan(dir, manifest) → report`, review records, gate |
| `src/updates/*.mjs` | B | update check (start + hourly), pending list, skip/hold |
| `registry/` | me | Trac registry: `index.json` (signed), `manifests/<id>.json` |

## state.json

```json
{
  "version": 1,
  "apps": {
    "intercom-dex": {
      "manifest": { "...": "the manifest of the active version" },
      "version": "0.1.64",
      "previous": "0.1.63",
      "app": "/Users/x/.agent-hub/apps/intercom-dex/0.1.64",
      "data": "/Users/x/.intercom-dex",
      "source": { "type": "github", "repo": "Trac-Systems/intercom-dex" },
      "sourceId": "trac",
      "trust": "verified",
      "publisherKey": "ed25519:…",
      "installedAt": "2026-11-28T15:00:00Z",
      "hold": false,
      "skip": [],
      "settings": { "autostart": true, "moneyApproval": "agent" }
    }
  }
}
```

Writes are atomic (write temp file, fsync, rename). Only the daemon writes it.

## Socket protocol (connector ⇄ daemon)

Newline-delimited JSON-RPC 2.0. The socket file is mode 0600 inside the 0700 hub folder; that is the access control.
The connector sends `hello { agent: { name, version }, pid }` first. Methods:

- `tools/list` → `{ tools }` (hub tools + every app tool, prefixed)
- `tools/call { name, arguments }` → MCP `CallToolResult`
- `prompts/list`, `prompts/get { name, arguments }`
- `resources/list`, `resources/templates/list`, `resources/read { uri }`
- notifications from the daemon: `notifications/tools/list_changed`, `…/prompts/list_changed`, `…/resources/list_changed`

The connector forwards these requests through the MCP SDK. It keeps a snapshot of the tool list so it can compare
the catalog after a reconnect. Calls to list tools still go to the daemon.

## Gateway rules

- One MCP client per installed and enabled app, started with the manifest's `mcp.argv`, `mcp.env`, the keychain
  secrets for that app, cwd `{app}`. Restarted with backoff (1 s → 60 s cap) if it exits; an app whose MCP
  server keeps failing is shown as `mcp: failing` in `hub_status` with the last stderr lines (secrets never logged).
- Names: `<toolPrefix>_<name>`, except names that already start with `<toolPrefix>_`. Prompts the same. Resources keep
  their URIs. Every tool's description, input schema, output schema and annotations pass through unchanged.
- Calls are forwarded with the agent's arguments unchanged; results come back unchanged. Progress notifications and
  cancellation pass through.
- The app's SKILL.md is served as resource `agent-hub://<id>/skill` (text/markdown).
- Money tools (manifest `permissions.moneyTools`): with setting `moneyApproval: "agent"` (default, same as standalone)
  they pass through; with `"ask"` the hub asks the user through MCP elicitation and refuses if the client cannot ask.
  Every money call is written to Activity either way.

## Supervisor rules

- `start`: if `status` says running, attach (no second copy). Otherwise run `run.start`. `background`: wait for status
  running (timeout 120 s). For `foreground`, a detached keeper starts the app, captures its stdout and stderr in
  `logs/<id>.log` (rotate at 10 MB, keep 3), and records its PID and exit status. The daemon restarts crashed apps
  with backoff while it is running.
- `stop`: check `run.stopGuard` first; refuse with its label if it fails (the user can pass `force`, which is passed to
  the app only if its own CLI supports it). Then `run.stop`.
- `autostart`: apps with `settings.autostart` start when the daemon starts.
- `agent-hub stop` leaves apps running. A restarted daemon attaches to surviving background apps and foreground
  keepers. `agent-hub stop --all` explicitly stops the installed apps through their normal stop commands and guards.
- The same supervisor expands Node, binary and Python commands for start, stop, status, logs and health. The
  gateway uses the same runtime variables for app stdio.
- The container adapter keeps the selected engine with the installed version. It creates a digest-pinned
  container, checks its mount and port configuration, and starts it. Status inspects the named container.
  On daemon restart, the hub recognizes the running container and re-attaches. Stop and default logs go through
  the engine, and stdio MCP connects through the running container.
- The app owns its database and places persistent state under its data folder. Containers get one bind mount for that
  folder and publish only the declared ports to `127.0.0.1`.

## Install, review, update (B)

`InstallService` (in `src/install/service.mjs`), used by the hub tools:

```js
const svc = new InstallService({ paths, state, sources, activity, supervisor, now });
await svc.search(query)                       // → [{ id, name, description, version, sourceId, trust }]
await svc.plan(ref)                           // fetch + verify + stage + deps without scripts → { stagingId, manifest, trust, files, review checklist, permissions }
await svc.scan(stagingId)                     // → { stagingId, status, counts: { fail, warn, info }, groups }
await svc.scan(stagingId, { rule, page: 1 })   // → { stagingId, status, rule, page, pageSize, total, nextPage, findings }
await svc.submitReview(stagingId, review)     // agent's review { verdict: 'pass'|'warn'|'fail', summary, findings[], checked[] }
await svc.confirm(stagingId, { userConfirmed, data, acceptWarnings })  // gate → scripts → activate → install checks → start → health; rollback on failure
await svc.updates()                           // pending updates
await svc.updatePlan(id)                      // = plan() for the newer version + release notes + diff summary
await svc.rollback(id), svc.uninstall(id, { keepData: true }), svc.hold(id, bool), svc.skip(id, version)
await svc.sources.list(), add(url), remove(id)
```

An app's data, including its wallets and keys, is never deleted. Removing the data folder moves it to the hub's archive.
Uninstall returns `{ id, keptData, archivedData? }`. With `keepData: false`, AgentHub moves managed data to `data-archive/<id>-<UTC timestamp>`. Reinstall reports matching `archivedData` paths for manual recovery.

`ref` is `"<id>"` (search the sources), `"<id>@<version>"`, `"github:owner/repo[@tag]"`, an `https://` archive URL or
`"local:/abs/path"`.

The hub checks the release checksum and any required signature before review. Both verified and community releases
need a scan and an agent review for the exact staged files. Any failure blocks confirmation. The review lists every
scan warning's rule ID in `checked`, and the user must explicitly confirm the action. If a community release's scan
or review has warnings, the user must also explicitly accept them with `acceptWarnings`.

The install plan lists GitHub dependencies under `gitDependencies`, with their full commit IDs, original lockfile
URLs, local archives, integrity digests and rewritten files. The hub accepts public GitHub repositories at a
full 40-character commit SHA in both the dependency declaration and npm lockfile. For Git references it downloads the commit archive,
checks its size, packs it without scripts, verifies any existing lockfile digest, and gives npm a local archive with
a SHA-512 digest. All metadata edits happen in the staged copy. The scan checks the installed packages and all
declared npm project lockfiles. A Git package that requires a prepack build, npm workspaces or npm bundles needs
an already built, locked npm tarball. A direct HTTPS GitHub codeload tarball needs a full commit SHA and a strong
lockfile integrity digest. [npm lifecycle documentation](https://docs.npmjs.com/cli/v10/using-npm/scripts/)

Node preparation remains the default in manifest spec 1. Binary plans download the exact platform asset,
verify its checksum and optionally verify the GitHub build attestation before adding the executable to the
reviewed tree. Python plans choose a compatible interpreter and validate the lockfile. After confirmation, the hub
creates the venv at the final app path so generated launchers keep working after activation. Container plans check
engine readiness, then pull the pinned digest after confirmation. The install service keeps the prior version
available for rollback.

`hub_security_scan` groups findings by rule and severity. Each group gives a count, a note, counts for files that
the scanner did and did not reach, and up to five example locations. Read every finding by passing the same
`stagingId` with `rule` and `page: 1`, then following `nextPage`. Each finding includes `runtime`. Files the scan
cannot reach from an entry point drop one severity level. Lifecycle scripts and native binaries keep their
original severity. The scan warns when it cannot follow a computed module name.

The Node scanner traces entry points to determine reachability. Binary, Python and container findings report
unknown reachability and retain their original severity. Binary source lockfiles supply crates.io and Go versions
to OSV. Python supplies PyPI versions from its selected lock. Container source archives can include lockfiles
for any of these ecosystems or npm. The scan uses the staged source tree, and the agent review compares it
with the build provenance and runtime configuration. [OSV ecosystem definitions](https://ossf.github.io/osv-schema/)

The result reaches the user in three levels, so harmless findings never scare anyone off. The scan summary carries
`level` (`stop` or `go`) and `tellUser`:

- **Stop** (rare): any failure. Examples are malware, a bad checksum or signature, an undeclared install script, and a
  high or critical advisory for a package the app loads when it runs (`SEC-OSV-HIGH-RUNTIME`). The agent explains it,
  and the app cannot be installed.
- **Notes**: everything else, such as advisories for packages the app never loads (lowered to notes), low and medium
  findings, and findings the publisher already explained. The agent mentions them in one line and asks one question:
  install now?
- **Known findings**: an entry in the signed app list can carry `knownFindings` (rule, file, reason, optional evidence
  text). The list repository keeps them in `known/<app id>.json`. A matching warning becomes a note with the
  publisher's reason. The only failure a publisher can explain is a runtime advisory
  (`SEC-OSV-HIGH-RUNTIME`), and only by its exact advisory ID, so a new advisory still stops the install. Malware and
  code findings always stay failures. Only releases from the signed list (`verified`) use known findings.

## The signed app list

AgentHub ships no app list of its own beyond a signed fallback copy (`registry/`). Once an hour it reads the latest
release of [Trac-Systems/agent-hub-apps](https://github.com/Trac-Systems/agent-hub-apps): `index.json` and
`index.json.sig` (Ed25519, checked against `PINNED_TRAC_KEY`). A new entry is a new app; a higher version is an update.
The maintainer builds and signs the list offline with `scripts/registry-build.mjs` (the list repo's `scripts/publish.sh`
wraps it and publishes the release). The signing key never goes to CI. `TRAC_INDEX_URL` overrides the address; `off`
uses only the bundled copy.

The Library reuses the latest verified registry policy for one minute. Install planning and confirmation check for a
fresh policy. Reviewed manifests are downloaded as release assets and cached by SHA-256. GitHub source archives use
codeload, and the install plan verifies their checksum. Community GitHub release lists are cached per repository for
one hour and refreshed conditionally with their ETag. `AGENT_HUB_GITHUB_TOKEN` optionally authenticates release
lookups to `https://api.github.com`. Redirects and downloads omit the token.

## Updating AgentHub

AgentHub checks the signed app list for a newer release with ID `agent-hub` and kind `hub`. The update appears first
in the page and in `hub_status`. You can verify and approve the release on the page or ask your agent to update
AgentHub. The updater verifies the signed list and archive checksum, prepares the locked dependencies with install
scripts disabled, and waits for your approval before running the new code.

Each approved release gets its own folder under `~/.agent-hub/hub/<version>/`. The new version runs a self-check
that loads its code, opens the saved state read-only, and validates all installed app manifests. When an app declares
`update.whenIdle`, AgentHub waits for its stop guard to pass. The original DEX manifest reports idle through its
list of open trades. The update proceeds when DEX reports zero open trades. You can see what the update is waiting
for on the page or through `hub_status`.

A separate process waits for the old daemon to give up the socket and starts the new daemon on that socket. Once the
new daemon answers with the expected version and reports ready, the updater records it in `hub/current.json`.
If it exits early or fails to report ready within ten seconds, the updater restarts the previous version and records
the failure in Activity. The prior release stays on disk, including the original distribution on the first update.
The command-line and desktop launchers load the release named by the current pointer on their next launch.

The running app processes keep their PIDs. The daemon reconnects to the apps and starts fresh MCP adapters when
needed. Your agent's stdio session stays open. Its connector opens a new socket with bounded backoff, retries an
interrupted request once, and announces a changed tool list. A call whose response was lost can reach the app
twice. Apps that make changes control whether a repeated request has a second effect.

New app releases can declare a requirement such as `"compatibility": { "agentHub": ">=0.1.1" }`. When the running
hub fails that requirement, the tool and page show “Update AgentHub first” and offer an applicable hub release.
AgentHub chooses the manifest schema by `spec` and continues to read older schemas and the original `compat.hub` field.
