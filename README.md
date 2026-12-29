# Ballast 2

A smaller rebuild of Ballast: one local runner and one user-edited TypeScript
file, with no Alchemy and no provider/state engine.

## Single-file shape

A user script declares its OBS connections and contains its runtime handler in
the same file:

```ts
import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";

export default Ballast.script(function* () {
  // Plan phase: records the OBS connection declaration without opening a socket.
  const obs = yield* OBS.connection("main");

  // Runtime phase: only this handler gets a live client.
  yield* Ballast.run(
    Effect.gen(function* () {
      const client = yield* obs.client;
      yield* client.call("SetCurrentProgramScene", { sceneName: "Live" });
    }),
  );
});
```

## Blood runtime (current vertical slice)

The launcher, CLI, and interactive TUI are being rewritten in Blood. The Blood
workspace lives at the repo root (`workspace.blood`, `blood/`); TypeScript stays
as the script authoring SDK and runtime. A Blood command launches a Node worker
(`bridge/main.ts`) over a loopback TCP socket and hands the script to it. From
there Node takes over completely: it evaluates the user's TypeScript/Effect
script and owns config validation, env/.env resolution, plan/preflight/schema,
OBS/Sceneify connections, Twitch, event subscriptions, reconnects, and run
lifetimes. Nothing is proxied back to Blood as a capability RPC — Blood has no
OBS or Twitch protocol code. Node only streams results and display events
(logs, resource/subscription lifecycle, subscription events) to Blood so the
native CLI can print them and the native TUI can render them.

Implemented in this slice:

- `inspect`, `plan`, `preflight`, `schema`, and `run` / `start` (plain output and full-screen
  TUI with Output/Resources/Subscriptions panes, keys, lifecycle entries,
  subscription events, scrolling, and the same session behavior as the
  TypeScript runner).
- **TUI on OpenTUI through Blood FFI:** `libs/opentui` binds OpenTUI's C ABI
  (`opentui.h`, ABI v2) with a small C shim (`shim.c`) behind Blood typed
  extern-service calls, and loads `libopentui.dylib` at runtime via `dlopen`.
  The TUI is rebuilt in Blood on OpenTUI scene nodes with Yoga flex layout,
  truecolor styling, text wrapping, item counts, selection highlighting,
  scroll indicators, resize handling, and OpenTUI-parsed keyboard input
  (arrows, j/k, Tab/Shift+Tab, PgUp/PgDn, Home/End, q/Esc/Ctrl+C). OpenTUI 0.9.18 is
  vendored for macOS arm64 in `libs/opentui/`; see its README for details.
- The existing TypeScript runtime underneath: Sceneify OBS WebSocket client with
  reconnects and waiting calls, Twitch Helix/EventSub wiring, `{env:NAME}` config
  environment references, `.env` loading, and draft-07 config schema output
  (matching the TypeScript CLI byte-for-byte).

Still pending in the Blood slice: `check` remains on the TypeScript CLI
(`pnpm check <script.ts>`) for now.

```sh
bash scripts/bootstrap-blood.sh   # prepares .toolchain/blood and std/ (not committed)
./ballast inspect                         # list packages, resources, events, requests
./ballast inspect twitch --json           # inspect one package as structured JSON
./ballast plan examples/obs/index.ts        # auto-builds .build/ballast when Blood sources change
./ballast preflight examples/obs/index.ts
./ballast schema examples/obs/index.ts
./ballast run examples/obs/index.ts
pnpm blood:build                  # optional explicit build
pnpm test:blood                   # Blood unit tests + Node integration + TUI pty test
```

`./ballast` is a thin launcher: it rebuilds `.build/ballast` only when missing or
when `blood/`, `libs/opentui/`, or `workspace.blood` changed, then executes it with
the same arguments.

`blood/` is the Blood package (CLI, runtime launcher, TUI, JSON/path helpers and
unit tests). `libs/opentui/` is the Blood↔OpenTUI FFI binding package.
`bridge/main.ts` is the Node worker that takes over after launch.
Integration tests (`test/blood-integration.mjs`, `test/blood-tui.py`) run the built
binary against a mock OBS WebSocket server (`test/blood-mock-obs.mjs`).

The project is a pnpm monorepo with four workspace packages under
`packages/`: `@ballast/core` (runner, script API, resources, runtime,
observer, script checker), `@ballast/cli` (commands and TUI), `@ballast/obs`
(OBS connection and event subscriptions), and `@ballast/twitch` (Twitch
account, Helix and EventSub). User scripts import the packages they need.

Three working examples are included, each in its own folder with its own
`ballast.config.json` and generated `ballast.config.schema.json`:
`examples/obs/index.ts` uses the raw OBS socket and declares a top-level OBS
event subscription, `examples/sceneify/index.ts` uses Sceneify declarations
with `Sceneify.layer` over `obs.layer`, and `examples/twitch/index.ts`
declares a Twitch account, calls Helix and subscribes to EventSub topics.

```sh
pnpm plan examples/obs/index.ts
pnpm check examples/obs/index.ts
pnpm preflight examples/obs/index.ts
pnpm schema examples/obs/index.ts
pnpm start examples/obs/index.ts
pnpm start examples/obs/index.ts path/to/other.config.json
pnpm test
```

Every script command takes an explicit script path resolved from the current
working directory; there is no default entrypoint filename. `inspect [package]
[--json]` lists the built-in packages (`@ballast/core`, `@ballast/obs`,
`@ballast/twitch`) with the resources they provide (kind plus config fields),
their subscriptions/events with required scopes, and their request/action names;
a package can be selected by full or short name. `plan` prints the manifest
declarations and a combined config JSON schema without opening a socket. Resource
ids are globally unique across the project and are the only keys used in the
config file. `run` reads the config file, validates the configs, connects the
resources, runs the startup handler, and closes the runtime scope. `preflight`
loads the config and runs config validation plus Twitch credential/scope checks
without connecting any resource. `schema` plans the script, writes the combined
config schema next to the config file, and sets the config file's `$schema`
metadata to reference it.

When `run` is started in an interactive terminal (stdin and stdout are TTYs and
`TERM` is not `dumb`), it opens a full-screen TUI instead of plain output. The
left sidebar has an `stdout` item for script logs, a `RESOURCES` section with
each resource and its connection logs/lifecycle, and a `SUBSCRIPTIONS` section
with each event subscription and the events it has emitted. Resource lifecycle
entries show connecting/connected, auto-reconnect status (reconnecting then
reconnected for OBS and the Twitch EventSub socket), disconnected when the
runtime scope closes, and failures with their error. The right pane
streams the selected item's output, following new lines at the bottom. Use
Up/Down (or Tab) to select a sidebar item, PgUp/PgDn to scroll, End to return to
following live output, and `q` or Ctrl+C to stop the run and close the runtime
scope. When output is not a TTY (pipes, CI), `run` keeps the plain
non-interactive behavior.

## Checking scripts

`pnpm check <script.ts>` (or `node packages/cli/src/cli.ts check <script.ts>`) does not run
the script or connect to anything:

- **Typecheck:** runs local `tsgo` (`@typescript/native-preview`) with a
  temporary tsconfig that extends the project `tsconfig.json`, sets the entry
  as its root file, and points `typeRoots` at the project's
  `node_modules/@types`. TypeScript follows imports, so imported local files
  are checked too.
- **Lint:** runs local `oxlint --deny-warnings --config oxlint.scripts.json`
  on the local non-declaration files in the program reported by
  `tsgo --listFilesOnly`, excluding `node_modules`, `.d.ts`, and Ballast's own
  `packages/` library files, so user scripts and imported local helpers are linted
  without flagging Ballast internals. Oxlint's default rules still apply, and
  warnings fail the check.
- **Capability lint rules** (`oxlint.scripts.json`, all severity **error**):
  direct platform/Node capability usage is rejected with an Effect replacement:
  - `WebSocket`, `new WebSocket`, `globalThis.WebSocket`, `window.WebSocket`,
    and `ws` imports → Effect's `effect/socket` APIs (`Socket.makeWebSocket` /
    `Socket.layerWebSocket`).
  - `fetch`, `XMLHttpRequest`, `EventSource`, `navigator`, `http`/`https`
    imports, and all `node:*` imports → Effect's HTTP client
    (`HttpClient.HttpClient` with `FetchHttpClient.layer` from `effect/http`) or
    socket APIs as appropriate.
  - `console`, `globalThis.console`, imported console modules, and Node
    logging/process paths such as `process.stdout.write` → `Effect.log` (or
    `Effect.logInfo`, `Effect.logWarning`, `Effect.logError`).
  - `setTimeout`/`setInterval`/`setImmediate`/clearing functions and timer
    imports → Effect scheduling APIs (`Effect.sleep`, `Effect.timeout`,
    `Schedule`); `process`/`Buffer`/`require`/`module`/`exports`/`__dirname`/
    `__filename`/`global` and Node modules such as `fs`, `child_process`,
    `worker_threads` → the corresponding Effect/Ballast service or resource
    config guidance.
- Capability diagnostics report both bare globals and accesses through
  `globalThis`/`self`/`window`/`global` (including literal computed access and
  destructuring), plus imports. Static linting cannot see `eval`,
  `new Function`, aliased global objects, or all indirect Node access; it is an
  authoring guide, not a runtime restriction or security boundary.
- Both tools always run and their diagnostics and pass/fail lines are printed.
  The command exits 1 if either fails. It reads no config file.
- The checker is an Effect program using `FileSystem`, `Path`, and
  `ChildProcessSpawner` services (scoped temp config, no `node:fs`/`node:child_process`
  calls in `packages/`).

The project's own `pnpm typecheck` uses `tsc --noEmit`, `pnpm lint` runs
`oxlint --deny-warnings` with `.oxlintrc.json`, and `pnpm test` runs the
Node test suite. `tsconfig.json` includes `"types": ["node"]` so `tsgo`
also resolves Node types.

## Script imports

The CLI imports user scripts directly with Node's TypeScript support; there is
no bundler today. Local imports are followed if written with an explicit `.ts`
extension (e.g. `import { x } from "./helper.ts"`); extensionless local imports
fail under Node ESM. Node only strips erasable TypeScript syntax, so runtime
enums, namespaces and parameter properties fail unless Node's experimental
transform flag is used. Raw imports do no typechecking; `pnpm check` adds
that. Rolldown is not needed for the current local workflow; it would become
worth adding when extensionless imports, runtime-enum/TSX syntax, self-contained
distribution, or build-time transforms are required.

## Config file

`run` and `schema` read `ballast.config.json` next to the script by default;
pass a path as the second argument to use another file. The file is a JSON
object keyed by globally unique resource id (the id passed to
`OBS.connection(id)` or `Twitch.Account(id)`, with no kind prefix):

```json
{
  "$schema": "./ballast.config.schema.json",
  "main": {
    "url": "ws://localhost:4455",
    "password": "change-me"
  }
}
```

For multiple connections, use separate keys such as `"main"` and
`"secondary"`; each has its own `url` (required string) and optional
`password`. Resource ids must be unique across all resource kinds in the
project. Metadata keys such as `$schema` are ignored by config validation. The
manifest's `configSchema` is a combined JSON Schema keyed by resource id, so a
generated schema file can be referenced from the config file's `$schema`.
Config entries for resources the script does not declare are ignored. Every
declared resource needs an entry; all configs are validated with Effect Schema
before any connection opens.

Any string config value containing `{env:NAME}` references resolves
`NAME` from the environment before validation, including nested fields and
arrays. For example, `"password": "{env:OBS_PASSWORD}"` reads
`OBS_PASSWORD`, and references can appear inline (for example
`"Bearer {env:TWITCH_TOKEN}"`). Strings without `{env:...}` references are
left unchanged. Referencing an unset environment variable fails validation
with an error naming the variable and field path. `run` and `preflight` load
a `.env` file next to the config file (for example
`examples/twitch/.env`) before resolving these references; variables already
set in the process environment take precedence.

## Twitch Helix and EventSub

`@ballast/twitch` (in `packages/twitch/`) is an isolated Twitch slice with
the same script shape as the original Ballast's Twitch module:

```ts
import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as Twitch from "@ballast/twitch";

export default Ballast.script(function* () {
  // Plan records resource "broadcaster" without opening a connection.
  const broadcaster = yield* Twitch.Account("broadcaster");

  // Declare one typed Helix request at a time; call it only at runtime.
  const sendChat = yield* broadcaster.helix("sendChatMessage");
  const streamOnline = yield* Twitch.StreamOnline.subscribe(broadcaster, {
    id: "stream-online",
  });

  yield* Ballast.run(
    Effect.gen(function* () {
      const userId = yield* broadcaster.userId;
      yield* sendChat({ broadcaster_id: userId, sender_id: userId, message: "hi" });
      yield* streamOnline.forEach((event) =>
        Effect.log(`${event.broadcaster_user_name} went live`),
      );
    }),
  );
});
```

The full original Helix request table is available as `Twitch.Helix.requests`
and `Twitch.Helix.helixRequests`, including chat, channel, channel points,
polls, predictions, subscriptions, moderation, clips, commercial and EventSub
subscription requests. Inputs and outputs are decoded with Effect Schema;
`HelixError` carries Twitch's status/message and rate-limit headers.

Both OBS and Twitch expose event subscriptions as module event objects that
return an `EventSubscription` handle:
`const sceneChanged = yield* OBS.CurrentProgramSceneChanged.subscribe(obs, { id })` and
`const streamOnline = yield* Twitch.StreamOnline.subscribe(broadcaster, { id })`.
Each handle provides `.list()` and `.forEach(handler)` (which
wraps each event in a per-event tracing span). Every subscription requires a
stable `id` and accepts an optional `display` label for UI rendering. All original Twitch event types are
supported — channel points redemptions and custom rewards, `channel.chat.message`,
`channel.follow`, `channel.subscribe`, `channel.cheer`, `channel.raid`,
`stream.online`, `stream.offline`, `channel.update`, hype train, poll,
prediction and subscription events — with options such as `{ rewardId }`,
`{ broadcaster }` and `{ direction: "outgoing" }` in the options
object. Conditions resolve each referenced account slot to its Twitch user id
at runtime. One EventSub WebSocket is shared
per account: the socket honours keepalive timeouts, reconnects, follows
`session_reconnect`, deduplicates message ids, creates subscriptions through
Helix for each fresh session, and creates late subscriptions on the active
session. `Twitch.EventSub` also exposes the payload schemas, subscription
catalog and socket primitives.

Account credentials come from the config file. `auth.type` is a required
discriminator selecting the authentication mode.

For app-level Helix calls, use `clientCredentials` with your Twitch
application's client id and secret; Ballast obtains an app access token with the
OAuth client-credentials grant and refreshes it on expiry or 401:

```json
{
  "broadcaster": {
    "clientId": "your-twitch-app-client-id",
    "userId": "1337",
    "auth": {
      "type": "clientCredentials",
      "clientSecret": "your-twitch-app-client-secret"
    }
  }
}
```

For user-scoped Helix calls and EventSub WebSocket subscriptions, use
`accessToken` with a pre-obtained user token:

```json
{
  "broadcaster": {
    "clientId": "your-twitch-app-client-id",
    "userId": "1337",
    "auth": {
      "type": "accessToken",
      "accessToken": "user-access-token"
    }
  }
}
```

`clientId`, `userId` and `auth` are required. `userId` is the Twitch user
id the account represents, known upfront so granted scopes can be checked for
that user. `helixUrl` and `eventSubUrl` override the Twitch endpoints for
tests or mock servers, `validateUrl` overrides token validation in
`accessToken` mode, and `auth.tokenUrl` overrides the token endpoint in
`clientCredentials` mode (defaults are `https://api.twitch.tv/helix`,
`wss://eventsub.wss.twitch.tv/ws`, `https://id.twitch.tv/oauth2/validate`
and `https://id.twitch.tv/oauth2/token`). Ballast does not run a browser OAuth
flow or store tokens yet; client credentials need no user interaction, while
user tokens and prior authorizations must be obtained outside Ballast.

Declared Helix requests and EventSub topics are recorded as account
requirements and checked before any resource connects: user tokens are
validated with `/oauth2/validate` against `clientId`, `userId` and required
scopes, while `clientCredentials` accounts fail if they use user-token-only
requests or EventSub WebSocket topics and check prior grants with
`GET /helix/authorization/users`.

## How it works

- **One file, evaluated twice.** The runner imports the same module in plan
  mode to collect declarations and in runtime mode to run handlers. There is no
  generated runtime entrypoint file.
- **Generic resources and core.** A `ResourceDefinition` owns a stable `kind`,
  an Effect Schema for its JSON config, and a scoped `connect` function that
  builds its runtime capability. Core `ScriptHost` records generic
  `{ kind, name }` declarations; core `Runtime` resolves capabilities by stable
  resource identity. Core has no OBS imports, names or methods.
- **Isolated OBS package.** `packages/obs/` owns the `obs.connection` kind, its
  `OBSConfigSchema`, `OBS.connection`, per-resource runtime keys, and Sceneify
  live-socket wiring. The default OBS connection is a stable reconnecting
  `OBSSocket` built on Sceneify's Effect Socket OBS WebSocket client (no
  `obs-websocket-js`): each connection is scoped, calls and request batches
  wait for reconnection when the socket drops, active event streams stay
  attached across reconnects, and lifecycle status is reported to the runtime
  observer. Each connection handle exposes the socket as `obs.client` and as
  the layer `obs.layer`, so it can compose with `Sceneify.layer`. It is
  exported as `@ballast/obs`.
- **Isolated Twitch package.** `packages/twitch/` owns the `twitch.account` kind,
  `TwitchConfigSchema`, the typed Helix requests/client/executor, EventSub
  schemas/subscriptions/WebSocket transport, and script-facing `Twitch.Account`
  with `helix(...)` plus module event objects like OBS's
  `OBS.CurrentProgramSceneChanged.subscribe(...)`. It is exported as `@ballast/twitch`.
  Plan only records the account declaration and config schema; Helix clients and
  EventSub sockets are built by `connect` at runtime and closed by the runtime
  scope.
- **Plan is inert.** Plan provides only `ScriptHost`: declarations are recorded
  with their `configSchema` metadata (for a future UI), and `run` handlers are
  skipped. `obs.client` requires the general `Runtime` service, which plan does
  not provide.
- **Runtime is small.** Runtime evaluates init to collect declarations,
  handler closures, and event subscriptions, validates every declared
  resource's config first, then calls each definition's scoped `connect`,
  provides the resulting capabilities through `Runtime`, runs handlers and
  event subscription streams concurrently (so subscriptions such as
  `OBS.<Event>.subscribe` keep the runtime open), and closes every connection
  when the scope exits.
- **Effect-native CLI and services.** The CLI parses commands with `effect/cli`,
  reads config through Effect's `FileSystem`/`Schema`, and runs on
  `NodeServices.layer` (stdio, terminal, filesystem, path, child processes). The
  runner resolves script URLs with Effect's `Path` service instead of Node
  builtins.
- **One runner, no engine.** No Alchemy, no provider abstraction, no generic DAG
  or diff/apply engine, no generated state files.
- **Deferred.** Cloud accounts/OAuth/relays, token refresh, extra integrations,
  settings UI, hot reload, timers, params and sharing stay out until needed.

## Publishing

The workspace packages are published to JSR under the `@ballast` scope:

- `@ballast/core`
- `@ballast/obs`
- `@ballast/twitch`
- `@ballast/cli`

Each package has a `deno.json` with its JSR name, exports, publish files and
npm dependencies; the root `deno.json` is the Deno workspace. Pushing a `v*`
tag or dispatching `.github/workflows/publish-jsr.yml` with a version stamps
the package versions and runs `deno publish`. Set the `JSR_TOKEN` repository
secret (or link the repository to the JSR scope for OIDC publishing). To check
the package graph locally:

```sh
deno publish --dry-run --allow-dirty --allow-slow-types
```

The stand-alone CLI bundles are published as **GitHub Releases** on the public
`Brendonovich/ballast` repository, with no npm or Anomaly release service
involved. `.github/workflows/release-cli.yml` builds native bundles on Linux,
macOS and Windows runners and attaches them to a `v<version>` release:

- `ballast-cli-<version>-linux-x64.tar.gz`
- `ballast-cli-<version>-macos-arm64.tar.gz`
- `ballast-cli-<version>-windows-x64.zip`

Each archive is self-contained: bundled Node runtime, `main.mjs`, launchers
(`bin/ballast`, `bin/ballast.cmd`), `install.sh` / `install.cmd` + `install.ps1`,
the bundled SDK packages (`@ballast/*`, `effect`, `@sceneify/*`), and the
bundled `tsgo`/`oxlint` used by `ballast check`. Pushing a `v*` tag or
dispatching the workflow with a version creates the GitHub release. Build one
locally for the current host with:

```sh
pnpm build:cli -- --out dist
pnpm build:cli -- --version 0.1.0 --out dist
```

The archive can be installed with its own installer or run directly from
`bin/ballast`; `BALLAST_PREFIX` overrides the default `~/.local` prefix.

## Current slice

1. `examples/obs/index.ts` declares one OBS connection using the raw socket
   and a top-level event subscription, `examples/sceneify/index.ts` declares
   one using Sceneify, `examples/twitch/index.ts` declares a Twitch account
   with Helix and EventSub usage, and `test/two-connections.fixture.ts`
   declares two named OBS connections.
2. Plan returns declarations with stable ids and OBS config JSON schema, without
   connecting to OBS.
3. Runtime rejects invalid or missing config before connecting, supports two
   differently configured OBS connections, calls `SetCurrentProgramScene` on
   each, and closes the runtime scope.
4. `test/plan-only.types.ts` pins the compile-time rule that script init cannot
   obtain `obs.client`. Runtime tests use Sceneify's stateful `MockOBSSocket`.

Real-OBS verification is still pending: tests use Sceneify's `MockOBSSocket`,
not a running OBS instance. The config schema currently checks only that
`url` is a string and `password` is an optional string; it does not validate a
URL format or named per-config connection selection beyond the resource id.
Twitch tests use local HTTP and WebSocket mock servers rather than live Twitch:
they cover plan/config schema, Helix request encoding/decoding and credentials,
EventSub subscription creation through Helix, shared sockets, event decoding,
topic condition resolution, dedupe and `session_reconnect`.
