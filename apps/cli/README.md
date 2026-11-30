# @ballast/cli

The `ballast` CLI and the long-running local service (`ballast serve`).

## Install

macOS arm64, Linux x64 and Windows x64; needs Node >= 22.18 and tar (plus curl, cp and ln on
macOS and Linux).

```sh
# stable; use .../cli/dev/install.sh for dev builds
curl -fsSL https://ballast-release.brendonovich.workers.dev/release/ballast/cli/stable/install.sh | sh
```

```powershell
irm https://ballast-release.brendonovich.workers.dev/release/ballast/cli/stable/install.ps1 | iex
```

The installer downloads the channel's current archive, verifies its SHA-256 and runs its
installer. `BALLAST_PREFIX` chooses the prefix (`~/.local` on macOS and Linux,
`%LOCALAPPDATA%\ballast-cli` on Windows).

## Development

```bash
pnpm --filter @ballast/cli typecheck
pnpm --filter @ballast/cli test
pnpm --filter @ballast/cli serve        # long-running service
pnpm --filter @ballast/cli serve --port 0 --dev
```

`plan` and `run` remain in-process development commands; everything else (`status`, `projects`, `scripts`,
`connections`, `cloud`, `consent`, `service`) is a client of a running `serve` discovered through
`service.json`. When none is running, those commands start one in the background first (except
`ballast status`, and not when `BALLAST_SERVICE_URL` is set).

## Upgrades

Release builds stamp `release.json` with their channel and release service. `ballast upgrade`
downloads the current build for this platform and channel, verifies the archive against the
release manifest, runs its installer (`install.sh`, or `install.ps1` on Windows) into the same
prefix, and stops the running service so the next command starts the new build. Local builds
have no stamp and refuse to update themselves.

```bash
ballast upgrade                    # current release on this build's channel
ballast upgrade --channel dev      # override the channel
ballast upgrade --release <url>    # override the release service
ballast upgrade --force            # reinstall the current version
```

For a build without a stamp, pass `--release <url>` and set `BALLAST_PREFIX` to the prefix to
install into.

## Background service

```bash
ballast service start     # spawn a detached `ballast serve` (no-op if one is running)
ballast service status
ballast service restart   # stop + spawn
ballast service stop      # ShutdownService, then SIGTERM/SIGKILL
ballast service pair      # browser links, token included, for every admitted origin
```

`ballast service pair` prints one link per origin the running service will answer: the trusted
origins first, then the bound address or loopback. The token is in the query string, so the link
sets the session cookie on first open. When only loopback is available it also prints the SSH
port forward to use from another machine.

### Reverse proxies

The service listens on loopback and checks the `Host` and `Origin` headers, so a proxy such as
`tailscale serve --bg --https=8446 http://127.0.0.1:<port>` is refused unless its origin is
trusted. Pass it with `--trusted-origin <origin>` to `serve` (repeatable) or
`BALLAST_TRUSTED_ORIGINS` as a comma-separated list, then restart the service:

```bash
BALLAST_TRUSTED_ORIGINS=https://box.tailnet.ts.net:8446 ballast service restart
```

Only those exact origins' hosts are accepted in `Host` and `Origin`; the service token is
still required, and the listener stays on loopback. `BALLAST_TRUSTED_ORIGINS` must be set in
the environment that starts the service (it is inherited by the detached process), or saved
with `ballast service config --trusted-origin` (see below).

### Exposing on an interface

To reach the service directly at a non-loopback address (for example a Tailscale IP), bind it
and pin a port so the URL survives restarts. Save the settings once, then restart:

```bash
ballast service config --host 100.88.38.104 --port 47832
ballast service restart
```

`service start` and `service restart` accept the same `--host`/`--port` flags and save
them before starting, so `ballast service restart --host 100.88.38.104 --port 47832` is a
one-liner. `ballast service config` with no flags prints the saved values and the file they
live in; `--reset` clears them. Settings live in `<stateDir>/service-config.json`, so they
survive restarts and do not need environment variables. A flag or `BALLAST_SERVICE_HOST` /
`BALLAST_SERVICE_PORT` still wins for one run, then the saved value applies again.

Only the bound address (scheme, host and port) is admitted in `Host` and `Origin`; requests
for any other address are still refused. Hostnames (for example a MagicDNS name) are a
different origin from the bound IP, so add the exact one you type:

```bash
ballast service config --trusted-origin http://brendan-box:47832 \
  --trusted-origin http://brendan-box.tailnet.ts.net:47832
ballast service restart
```

`--trusted-origin` is repeatable and adds to the saved list (deduplicated). A wildcard bind
(`0.0.0.0` or `::`) listens everywhere and advertises loopback to local clients, so it
almost always needs these explicit origins too. The token is still required. Binding beyond
loopback is an explicit opt-in: the default remains `127.0.0.1`.

`ballast service pair` lists the links that work with the current settings, for example
`http://brendan-box:47832/?token=<token>` after the config above is applied and the service
restarted.

There is no OS supervisor (no LaunchAgent, Scheduled Task or start at login). `service start`
re-runs the CLI's own runtime and entry with `serve` as a detached process (stdin ignored,
output appended to `<logDir>/service.log` / `service.err.log`); it outlives the CLI and has no
idle exit. `service.lock` (created exclusively) keeps one service per user, and the service always
exits 0 on shutdown. `serve --supervised` instead exits when its parent closes stdin.

## MCP for coding agents

`ballast mcp` serves the Ballast MCP tools over stdio. It discovers the running
service through `service.json`, so start the service first. In OpenCode, add a
local server:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "ballast": {
        "type": "local",
        "command": [
          "node",
          "--experimental-strip-types",
          "--no-warnings=ExperimentalWarning",
          "/absolute/path/to/ballast/apps/cli/src/bin.ts",
          "mcp"
        ]
      }
    }
  }
}
```

The staged service bundle is also an MCP server: run `main.mjs mcp` from
`dist-service` (or the desktop's staged `service/<version>/main.mjs`) with a
Node 22.18+ binary, or `ELECTRON_RUN_AS_NODE=1` with the app binary. See
`packages/mcp/README.md` for the shipped config and the tool list.

## Service build for the desktop shell

```bash
pnpm --filter @ballast/cli build:service
```

Writes `apps/cli/dist-service/`:

```
main.mjs           bundled `ballast` CLI (`main.mjs serve` runs the service)
plan-worker.mjs    bundled planner worker (main.mjs points at it)
web/               copy of apps/web/dist, or a placeholder page
version.json       { "version": "..." }
node_modules/      service dependencies, each discovered integration's npm
                   dependency closure, and @ballast/* source used by runtime
                   script bundling and the plan worker
```

### CLI package for releases

```bash
pnpm --filter @ballast/cli build:cli
# or: node scripts/build-cli.mjs [--out <dir>]
```

Builds `apps/web` and `apps/cli/dist-service`, then writes
`apps/cli/dist/cli-release/ballast-cli-<version>-<target>.tar.gz` with `bin/ballast`
(a symlink-aware launcher), `install.sh` (installs under `~/.local`, honours `BALLAST_PREFIX`) and
the whole service stage. `BALLAST_VERSION` stamps the version. `.github/workflows/cli.yml`
publishes the Linux x64 and macOS arm64 archives as `ballast/cli/<channel>` on the release
service; see `docs/releasing.md`.

The native `rolldown` package is deliberately external to the bundle and copied with its
`@rolldown/*` binding, because script bundles are produced at runtime. Run the stage with
`ELECTRON_RUN_AS_NODE=1 <electron> <stage>/main.mjs serve` (the desktop launcher spawns this detached).
`BALLAST_STATE_DIR`, `BALLAST_DATA_DIR`, `BALLAST_LOG_DIR`, `BALLAST_SERVICE_PORT` and
`BALLAST_SERVICE_VERSION` are honoured.

## Shell permissions and approvals

The desktop shell owns macOS Accessibility (`systemPreferences.isTrustedAccessibilityClient`) and
reports it with `ReportShellPermission`; `GetHealth.permissions.accessibility` and each affected
connection's `approval` reflect it. Integrations with their own approval prompts use the same
`ConnectionSummary.approval` flag and can leave the status `connecting` rather than
`reauth-required`.

The desktop main process uses Node's global WebSocket, so it authenticates the RPC upgrade with
`/rpc?token=...`; the CLI continues to use `Authorization: Bearer`. `/health` stays
unauthenticated and other HTTP routes keep cookie/header auth.

## Durable timers

A script declares a timer in init (`Ballast.Timer.subscribe`), schedules instances from handlers
or `Ballast.run`, and handles each fire as an event. The service stores each project's instances
in `<project>/.ballast/timers.json`; writes are atomic 0600 and serialized per project, and a
corrupt file is renamed to `timers.json.corrupt-<timestamp>` before starting empty. Pending
instances survive stop/disable and service restarts; a fire is persisted as `fired` before it is
posted to the active worker generation (at-most-once). A changed payload fingerprint or a removed
declaration drops pending instances with `timer-schema-changed` / `timer-declaration-removed`.
Identity is project + timer name + key; the script id is retained as metadata for the transition
to decision 0008's one-bundle projects.

Projects with `ballast.ts` (or `package.json#ballast.entry`) run as one bundle and one
worker through `ProjectRuntime`. File changes are planned with the `tsgo` gate, diffed by unit
kind/name, and either applied straight away or held behind one project consent. A failed
typecheck/bundle/plan keeps the previous worker and records the file/line; a successful cutover
starts the new worker before the old one is closed after a 30s grace period.

`CreateProject` scaffolds `ballast.ts`, `package.json`, `tsconfig.json` and `AGENTS.md`
(never into a non-empty folder). The base directory is `BALLAST_PROJECTS_DIR`, defaulting to
`<home>/ballast-projects`. `CheckProject` runs the typecheck/bundle/plan/diff gate without
applying; the shipped service includes `tsgo`, `@types/node` and the Ballast/effect sources.

The worker-facing RPCs are `RegisterTimer`, `ScheduleTimer` and `CancelTimer`. The public
`AgentRpcs` surface adds `ListTimers`, `CancelTimer`, `ScriptManifest.timers` and the
`timer-fired` service event. `ballast run` keeps timers in memory; the service is the durable
path.
