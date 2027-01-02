# Ballast 2

Upgrading? See [MIGRATION-0.5.md](./MIGRATION-0.5.md) (0.4.0 → 0.5.0), [MIGRATION-0.4.md](./MIGRATION-0.4.md) (0.3.0 → 0.4.0), [MIGRATION-0.3.md](./MIGRATION-0.3.md) (0.2.0 → 0.3.0) or [MIGRATION-0.2.md](./MIGRATION-0.2.md) (0.1.x → 0.2.0).

A smaller rebuild of Ballast: one local runner and one user-edited TypeScript
file, with no Alchemy and no provider/state engine.

## Single-file shape

A user script declares its OBS connections and returns its runtime Effect from
the same file:

```ts
import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";

export default Ballast.script(function* () {
  // Plan phase: records the OBS connection declaration without opening a socket.
  const obs = yield* OBS.connection("main");

  // Runtime phase: only the returned program gets a live client.
  return Effect.gen(function* () {
    const client = yield* obs.client;
    yield* client.call("SetCurrentProgramScene", { sceneName: "Live" });
  });
});
```

The initializer's `yield*` operations are declarations. Its return value must
be one runtime Effect; declaration-only scripts return `Effect.void`.
This is a breaking change from registering runtime handlers and cached layers.
Compose concurrent handlers with `Effect.all([...], { concurrency: "unbounded" })`
and provide shared layers once around that whole returned Effect. For example,
`Sceneify.layer.pipe(Layer.provideMerge(mainObs.layer))` is built once when
provided around the entire program, never during plan/preflight.

The returned program owns the runtime lifetime. Successful completion closes
its scope and stops subscription producers, API servers and resource
connections. Program or producer failure interrupts the other branch and fails
the run. A subscription declaration alone does not keep the run alive: include
its `.forEach(...)` Effect in the returned program, or return `Effect.never`
for an API-only service. The runner supplies `Runtime`,
`Socket.WebSocketConstructor`, `StoreHost`, `HttpClient.HttpClient`
(backed by `FetchHttpClient`) and `ChildProcessSpawner.ChildProcessSpawner`
(backed by the Node child process spawner, with `windowsHide: true` forced on
every command so Windows never opens a console window); all other required
services must be provided by the program.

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
pnpm test:blood                   # Blood unit tests + Node integrations + Artery OAuth tests + TUI pty test
bash scripts/bootstrap-artery.sh  # Blood 0.0.19 toolchain for the Artery OAuth Worker
pnpm oauth:test                   # Artery native tests for services/oauth
pnpm oauth:build                  # build the Cloudflare Worker wasm + JS shim
```

`./ballast` is a thin launcher: it rebuilds `.build/ballast` only when missing or
when `blood/`, `libs/opentui/`, or `workspace.blood` changed, then executes it with
the same arguments.

`blood/` is the Blood package (CLI, runtime launcher, TUI, JSON/path helpers and
unit tests). `libs/opentui/` is the Blood↔OpenTUI FFI binding package.
`bridge/main.ts` is the Node worker that takes over after launch.
Integration tests (`test/blood-integration.mjs`, `test/blood-tui.py`) run the built
binary against a mock OBS WebSocket server (`test/blood-mock-obs.mjs`).

The project is a pnpm monorepo with workspace packages under
`packages/`: `@ballast/core` (runner, script API, resources, runtime,
observer, script checker, artifacts), `@ballast/cli` (commands, TUI and the
local artifact gateway), `@ballast/effect-lifx`, `@ballast/effect-twitch`,
`@ballast/effect-elgato-keylight` (Ballast-free Effect logic), `@ballast/obs`
(OBS connection and event subscriptions),
`@ballast/twitch` (Twitch account, Helix and EventSub), `@ballast/lifx` (LIFX
socket and bulb resources), `@ballast/elgato-keylight` (Elgato Key Light local
HTTP resource), `@ballast/sqlite` (local SQLite database resource),
`@ballast/websocket` (top-level WebSocket server resource), and
`@ballast/artifact` (browser-side artifact client and Solid helpers). User
scripts import the packages they need.

Seven working examples are included, each in its own folder with its own
`ballast.config.json` and generated `.ballast/ballast.config.schema.json`:
`examples/obs/index.ts` uses the raw OBS socket and declares a top-level OBS
event subscription, `examples/sceneify/index.ts` uses Sceneify declarations
with `Sceneify.layer` over `obs.layer`, `examples/twitch/index.ts`
declares a Twitch account, calls Helix, subscribes to EventSub topics and serves
a chat-message artifact, `examples/keylight/index.ts` controls an Elgato Key
Light over local HTTP, `examples/artifact/index.ts` declares a Solid
dashboard artifact with a counter store and typed Effect RPC API, and
`examples/websocket/index.ts` declares a top-level
`WebSocket.WebSocketServer("echo")` resource from `@ballast/websocket` and runs a
`Socket.makeWebSocket` client exchanging messages with its echo server every
2 seconds.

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
working directory; there is no default entrypoint filename. `install
[directory]` runs the bundled pnpm in the nearest project `package.json`
directory (from the current directory walking up, or an explicit directory).
`ballast install` adds the base Ballast runtime dependencies automatically.
Add integrations to a project with `pnpm add` in that directory, for example
`pnpm add jsr:@ballast/lifx`. Ballast does not manage integration dependencies. `ballast install` writes and
uses the project's `pnpm-lock.yaml` and `node_modules`, like a normal pnpm
project, and refreshes the project files: `.ballast/tsconfig.generated.json`
with the root `tsconfig.json` extending it, plus `.ballast/AGENTS.md` with
the root `AGENTS.md` referencing it. Existing project-level `AGENTS.md` content
is preserved (only the reference is appended), and generated files are safe to
regenerate. In a source checkout without a bundled pnpm it falls back to `pnpm` on
`PATH`; `BALLAST_PNPM` overrides the binary. Commands that load a script fail
before running if its nearest `package.json` declares dependencies that are not
installed, with a hint to run `ballast install`. Ballast does not bundle or
provide packages at runtime: `effect`, `@ballast/core` and every integration
are ordinary project dependencies. Resource declarations carry their
`ResourceDefinition`, so `plan`, `preflight`, `schema` and `run` only collect the
definitions for resources the script actually declares. `inspect [package] [--json]` discovers installed packages at runtime
from project `node_modules`, looking for a `"ballast"` entry point in
`package.json` whose module exports `ballastPackage`, and lists them with the resources they provide (kind plus config fields), their
subscriptions/events with required scopes, and their request/action names; a
package can be selected by full or short name. `plan` prints the manifest
declarations and a combined config JSON schema without opening a socket. Resource
ids are globally unique across the project and are the only keys used in the
config file. `run` reads the config file, validates the configs, connects the
resources, runs the startup handler, and closes the runtime scope. Before
connecting anything, `run`/`start` runs a non-interactive preflight that
validates configs and resource preflight checks and checks that stored credential
access tokens exist and are valid, without network requests or prompts.
`preflight` loads the config and runs the same checks without connecting any
declared resource; on an interactive terminal it may authorize referenced OAuth
credentials (opening the browser when needed) and resolve credential fields.
Non-interactive preflight validates stored credentials locally only and makes no
network requests. It prints separate `Credentials` and `Resources` sections
(credential checks are reported by credential id and OAuth domain, independent
of resources). In the native Blood CLI on an interactive terminal, preflight
uses OpenTUI's split-footer scrollback mode: completed credential/resource lines
are committed to terminal scrollback progressively, while the currently
authorizing credential and `Press Enter...` prompt are rendered in the temporary
footer. `schema` plans the script, writes the combined
config schema under `.ballast/` next to the config file, and sets the config
file's `$schema` metadata to reference it.

When `run` is started in an interactive terminal (stdin and stdout are TTYs and
`TERM` is not `dumb`), it opens a full-screen TUI instead of plain output. The
left sidebar has a `stdout` item for script logs, an `ARTIFACTS` section listing
each declared artifact, a `RESOURCES` section with each resource and its
connection logs/lifecycle, a `WEBSOCKETS` section for client Effect socket
activity, and a `SUBSCRIPTIONS` section with each event subscription and the
events it has emitted. Selecting an artifact prints its stable URL pinned at the
top as a clickable link; Enter opens it in the browser, with the artifact's API
request log scrolling below it. Resource lifecycle entries show
connecting/connected, auto-reconnect status (reconnecting then reconnected for
OBS and the Twitch EventSub socket), startup connection failures that report
the error and keep retrying while the rest of the script starts, disconnected
when the runtime scope closes, and failures with their error. WebSocket panes show connection status
and inbound/outbound message metadata (direction, text/binary, bytes, text
preview). A WebSocket server resource's pane under `RESOURCES` also shows its
bound address, active client count, client connect/disconnect lines (with
remote address and request path when available), and per-client message
metadata. Runtime provides an observed
`Socket.WebSocketConstructor`, `HttpClient.HttpClient` and
`ChildProcessSpawner.ChildProcessSpawner` to handlers, subscriptions,
resource connects and layers provided around the returned program, and an
observed `SocketServer.SocketServer` when a
server resource is declared at the top level with
`import * as WebSocket from "@ballast/websocket"` and
`const echo = yield* WebSocket.WebSocketServer("echo")`; its `host`/`port`
live in config under `"echo"`; handlers call
`yield* echo.run((socket) => ...)`. User scripts use `effect/socket`'s
`Socket` directly for clients without importing `ws` or platform packages, and
the runtime wraps the resource's bound `SocketServer` automatically. The right pane
streams the selected item's output, following new lines at the bottom. Use
Up/Down (or Tab) to select a sidebar item, PgUp/PgDn or the mouse wheel over
the right pane to scroll its content, End to return to following live output,
and `q` or Ctrl+C to stop the run and close the runtime scope. When output is not a TTY (pipes, CI), `run` keeps the plain
non-interactive behavior.

By default, a resource that fails to connect during startup does not abort the
run: Ballast logs the failure, marks the resource as reconnecting, retries the
connection with the configured delay (one second by default), and lets the
rest of the script start. Resource-dependent operations wait for their resource
to connect. Pass `--fail-fast` to `ballast run` to exit immediately on the
first startup connection failure and mark the resource failed, as previous
versions always did.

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
  - WebSocket APIs: `WebSocket`, `WebSocketStream` (bare or through
    `globalThis`/`self`/`window`/`global`), `ws` imports and `ws/*` subpaths,
    and raw Node socket modules (`net`, `tls`, `dgram`, HTTP upgrades) → Effect's
    `effect/socket` APIs: `Socket.makeWebSocket` / `Socket.layerWebSocket` for
    clients and `SocketServer` for servers. `@effect/platform*` packages
    (including `@effect/platform-node`) are also restricted — the Ballast runtime
    provides the platform layers, and server listeners use the top-level
    `WebSocket.WebSocketServer("id")` resource from `@ballast/websocket`. Linting applies
    only to script files and local helpers, not `node_modules` dependencies.
  - `fetch`, `XMLHttpRequest`, `EventSource`, `navigator`, `http`/`https`
    imports, and all `node:*` imports → Effect's HTTP client
    (`HttpClient.HttpClient` from `effect/http`, provided by the Ballast runtime)
    or socket APIs as appropriate. Shell commands use Effect's `ChildProcess`
    API from `effect/process`, backed by the runtime-provided
    `ChildProcessSpawner.ChildProcessSpawner`. Importing `FetchHttpClient` or
    providing a `Socket.layerWebSocketConstructorGlobal` layer is rejected
    because those platform layers are supplied at runtime.
  - `console`, `globalThis.console`, imported console modules, and Node
    logging/process paths such as `process.stdout.write` → `Effect.log` (or
    `Effect.logInfo`, `Effect.logWarning`, `Effect.logError`).
  - `setTimeout`/`setInterval`/`setImmediate`/clearing functions and timer
    imports → Effect scheduling APIs (`Effect.sleep`, `Effect.timeout`,
    `Schedule`); `process`/`Buffer`/`require`/`module`/`exports`/`__dirname`/
    `__filename`/`global` and Node modules such as `fs`, `worker_threads`
    → the corresponding Effect/Ballast service or resource config guidance.
    `child_process` and `node:child_process` map to `effect/process`.
- **Ballast script lint rules** (`packages/core/oxlint.plugin.js`, all severity **error**):
  - `no-module-scope-let` / `no-state-ref-params`: keep shared state in Effect
    services instead of module-scope mutables or Ref/SubscriptionRef parameters.
  - `no-effect-run`: return Effects instead of starting Effect runtimes inside
    scripts; use `Effect.fork`/`Effect.forkScoped`/`Effect.forkDetach` when needed.
  - `no-module-effect-gen`: use `Effect.fn` for module-level functions that
    would otherwise return `Effect.gen(...)`.
  - `no-impure-jsx`: compute impure values such as `Date.now()`, `new Date()`,
    `Math.random()`, or `performance.now()` in a signal, memo, action, or server
    snapshot instead of calling them directly in artifact JSX.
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
object with top-level `credentials` and `resources` sections (plus the ignored
`$schema` metadata key). Resource configs live under `resources`, keyed by
globally unique resource id (the id passed to `OBS.connection(id)` or
`Twitch.Account(id)`, with no kind prefix):

```json
{
  "$schema": "./.ballast/ballast.config.schema.json",
  "resources": {
    "main": {
      "url": "ws://localhost:4455",
      "password": "change-me"
    }
  }
}
```

For multiple connections, use separate keys such as `"main"` and
`"secondary"` under `resources`; each has its own `url` (required string) and
optional `password`. Resource ids must be unique across all resource kinds in
the project. Any other top-level key is rejected; put resource configs under
`resources`. The manifest's `configSchema` is a combined JSON Schema describing
the top-level sections and keyed by resource id under `resources`, so a
generated schema file can be referenced from the config file's `$schema`.
Legacy configs with top-level resource entries or `{oauth:id.field}` references
are migrated in place automatically when `run`, `preflight`, or `schema` reads
them. Config entries for resources the script does not declare are ignored.
Every declared resource needs an entry under `resources`; all configs are
validated with Effect Schema before any connection opens.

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

  return Effect.gen(function* () {
    const userId = yield* broadcaster.userId;
    yield* sendChat({ broadcaster_id: userId, sender_id: userId, message: "hi" });
    yield* streamOnline.forEach((event) =>
      Effect.log(`${event.broadcaster_user_name} went live`),
    );
  });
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

For user-scoped Helix calls and EventSub WebSocket subscriptions you can
supply a pre-obtained user token with `accessToken`, or reference a shared OAuth
credential's fields. OAuth credentials live in the reserved top-level
`credentials` section of the config file, keyed by user-defined credential ids.
Each entry's required `oauth` is the provider id: the site domain or
domain/subpath (URLs such as `https://twitch.tv/bot` are normalized to the
same form). It selects the credential provider by domain, and the full
`domain/subpath` is forwarded to the OAuth relay as the provider id (for
example `twitch.tv` or `twitch.tv/bot`):

```json
{
  "credentials": {
    "broadcaster-twitch": { "oauth": "twitch.tv" },
    "bot-twitch": { "oauth": "twitch.tv/bot", "userId": "1234" }
  },
  "resources": {
    "broadcaster": {
      "auth": {
        "type": "accessToken",
        "accessToken": "{credential:broadcaster-twitch.accessToken}"
      }
    },
    "bot": {
      "auth": {
        "type": "accessToken",
        "accessToken": "{credential:bot-twitch.accessToken}"
      }
    }
  }
}
```

Each credential is authorized once per run and shared by every resource
referencing it; requested scopes are the union of all referencing resources'
script requirements plus optional `scopes` in the credential config. Every
referenced credential id must be declared in `credentials`. Credential
providers are registered by packages through their package descriptors (for
example `@ballast/twitch` registers the `twitch.tv` provider), and the CLI
discovers them from installed packages. The CLI supplies the provider-agnostic
OAuth relay client, local token store and interactive prompts
(`packages/cli/src/oauth/`); the Cloudflare relay lives in `services/oauth`.
For `twitch.tv`, credential config fields
are optional: `serviceUrl` (or `BALLAST_OAUTH_URL`, defaulting to the Ballast
relay at `https://ballast-oauth.brendonovich.workers.dev`),
`clientId`/`userId` token constraints, `validateUrl`, and extra `scopes`. In
Twitch `accessToken` mode, top-level `clientId` and `userId` are optional:
when omitted they are resolved from token validation, and when supplied they are
checked against the token. Ballast opens the browser with Twitch's
`force_verify=true` parameter so the account chooser and consent screen always
appear, receives tokens on an ephemeral `127.0.0.1` callback server, validates
the token with Twitch, and checks referencing resources' granted scopes. It logs
the credential and resources being authorized and, in an interactive terminal,
waits for Enter (Ctrl+C cancels). OAuth tokens are saved locally in
`~/.local/share/ballast/oauth.json` (mode `0600`; override with
`BALLAST_OAUTH_STORE`) keyed by credential `oauth` source. When a valid stored
authorization exists and grants every scope required by the assigned resources
(plus configured `scopes`), it is reused automatically without prompting.
Stored tokens missing required scopes are not reused and force re-authorization;
a newly issued token that still lacks required scopes fails the credential with
the missing-scope error. Non-interactive preflight checks only local stored
token presence, expiry, config constraints, and granted scopes without network
requests, and reports missing or expired tokens as failures. Refreshes go
through the relay so the Twitch client secret never leaves the cloud service,
and rotated refresh tokens are written back to the store. Interactive preflight
authorizes referenced credentials (opening the browser when needed), validates
the config, token, and scopes, and does not connect any declared resource.

Credentials expose runtime fields that config values can reference inline,
analogous to `{env:NAME}`: `{credential:<credential-id>.<field>}`. For a `twitch.tv` credential the
fields are `accessToken`, `refreshToken`, `expiresAt`, `tokenType`,
`scopes` (space-joined), `clientId`, `userId` and `login`. For example
`"accessToken": "{credential:broadcaster-twitch.accessToken}"` resolves from
the credential with that id. Field references are resolved at `run` and
`preflight` start after credentials validate or authorize, and the resolved
values are what resources receive; credential providers own their
domain-specific validation and scope rules while the CLI supplies the shared
OAuth machinery. Interactive `preflight` runs the same credential authorization
flow as `run` but stops after validation and never connects resources;
non-interactive `preflight` (including the check `run`/`start` performs first)
only validates stored credentials locally without network requests.

The relay lives in `services/oauth`, an `artery` Cloudflare Worker written in
Blood. Provider ids are the normalized `oauth` domain/subpath (for Twitch,
`twitch.tv`, with URL-encoded subpaths such as `twitch.tv%2Fbot`), and the
Worker resolves each id from its `OAUTH_PROVIDERS` JSON configuration. Its
`GET /oauth/<provider>/authorize` endpoint only accepts loopback
`http://localhost:port`, `http://127.0.0.1:port` or `http://[::1]:port`
redirect URIs, signs its state with HMAC-SHA256, exchanges the provider
authorization code server-side with `artery.Fetch`, and auto-POSTs the tokens
to the localhost callback without storing them. `POST /oauth/<provider>/refresh`
exchanges refresh tokens with the same no-storage rule, and secrets come from
`artery.Vars`. See `services/oauth/README.md` for building, testing and
deploying it.

`auth` is required for all Twitch accounts; `clientId` and `userId` are
required for `clientCredentials` auth and optional for `accessToken` auth (when
supplied they must match the token). `helixUrl` and `eventSubUrl` override the Twitch
endpoints for tests or mock servers, resource-level `validateUrl` overrides
token validation for `accessToken` auth, and `auth.tokenUrl` overrides the
token endpoint in `clientCredentials` mode (defaults are
`https://api.twitch.tv/helix`, `wss://eventsub.wss.twitch.tv/ws`,
`https://id.twitch.tv/oauth2/validate` and
`https://id.twitch.tv/oauth2/token`). Credential config `validateUrl`
overrides token validation while issuing a credential; resource-level
`validateUrl` overrides Twitch account validation.

Declared Helix requests and EventSub topics are recorded as account
requirements and checked before any resource connects: user tokens are
validated with `/oauth2/validate` against any configured `clientId`/`userId`
and the required scopes, while `clientCredentials` accounts fail if they use user-token-only
requests or EventSub WebSocket topics and check prior grants with
`GET /helix/authorization/users`.

## Artifacts

Ballast 2 supports project artifacts: custom browser UI declared from the same
script as the runtime, backed by typed Effect RPC, counters and a local artifact
gateway.

```ts
import * as Ballast from "@ballast/core";
import { Effect, Stream } from "effect";
import { DashboardApi } from "./src/api.ts";

export default Ballast.script(function* () {
  const count = yield* Ballast.Store.counter("count", { initial: 0 });

  const overlay = yield* Ballast.Artifact("overlay", {
    title: "Alert overlay",
    entry: "./artifacts/overlay/main.tsx",
    transparent: true,
  });

  yield* Ballast.Api.serve(DashboardApi, {
    Snapshot: () => Effect.map(count.get, (value) => ({ value })),
    Reset: () => Effect.tap(count.reset, () => count.get),
    Events: () => Stream.tick("1 second").pipe(Stream.mapEffect(() => count.get)),
  });

  return Effect.forever(Effect.zipRight(count.increment(1), Effect.sleep("1 second")));
});
```

- `Ballast.Artifact(name, options)` records the artifact entry and returns a
  handle whose `.url` is a plain stable string during `run`, usable from init
  (for example in an OBS browser-source declaration). During standalone
  `plan` it is a marked placeholder that records an `unresolved` manifest
  entry if read; runtime without an artifact host throws
  `ArtifactUrlUnavailableError`.
- `Ballast.Api.serve(group, handlers)` records the Effect RPC group in the
  plan manifest (`manifest.api`) and serves it during `run`. Handlers run with
  `Ballast.Runtime`, support streams, and call the same `Store.counter`
  instances as the rest of the script.
- `Ballast.Store.counter(name, { initial })` declares a persistent counter in
  `manifest.stores`; values are stored under `.ballast/stores/` when run
  through the CLI or Blood bridge.
- `@ballast/artifact` is the browser client (`connect`, `createArtifact`,
  `ArtifactMetadata`, plus `@ballast/artifact/solid` helpers for Solid 2).
  Artifact entries are bundled to `.ballast/artifacts/<name>/` with Solid JSX
  support and served at `/a/<token>/<artifact>/index.html`.
- The artifact gateway binds `127.0.0.1` on port `47831` by default
  (`BALLAST_ARTIFACT_PORT` overrides it; `0` picks an ephemeral port). The
  stable token is derived from `.ballast/artifact-secret`, so copied URLs and
  the URL visible in init survive restarts. Pages get a strict CSP,
  `/rpc` carries the project API, and `/metadata` carries the metadata API
  (`Project`, `Units`, `Params`, `Logs`, `Events`, `EventHistory`,
  `Timers`, `Workflows`, `SetParam`, `CancelTimer`; params and timers are
  not implemented in this runner yet and return explicit errors/empty lists).
- Every artifact API and metadata request is appended as JSON Lines to
  `.ballast/logs/artifact-requests.jsonl` (`at`, `artifact`, `channel`,
  `procedure`, `payload`) and streamed into the selected artifact's TUI pane,
  so you can watch requests while developing a page.
- `ballast check` typechecks artifact sources under `artifacts/` with a
  second DOM/Solid tsconfig and lints them with the same capability and Ballast
  script rules, including `no-impure-jsx`.

```sh
pnpm plan examples/artifact/index.ts   # prints artifacts, api procedures, stores
pnpm check examples/artifact/index.ts
pnpm start examples/artifact/index.ts  # serves the dashboard until stopped
```

## Databases

`@ballast/sqlite` declares local SQLite databases in init. Each database is
persisted as a SQLite file in its resource data directory, survives restarts
and stays writable while the script runs. Queries use the regular `effect/sql`
`SqlClient`, so tagged templates, `sql.withTransaction` and typed `SqlError`s
work as usual.

```ts
import * as Ballast from "@ballast/core";
import * as Sqlite from "@ballast/sqlite";
import { Effect } from "effect";

export default Ballast.script(function* () {
  const db = yield* Sqlite.Database("main");

  return Effect.gen(function* () {
    const sql = yield* db.handle;
    yield* sql`CREATE TABLE IF NOT EXISTS ticks (n INTEGER PRIMARY KEY, at INTEGER NOT NULL)`;
    yield* sql`INSERT INTO ticks (n, at) VALUES (${1}, ${Date.now()})`;
    const rows = yield* sql`SELECT n, at FROM ticks`;
    yield* Effect.log(`ticks: ${rows.length}`);
  });
});
```

- `Sqlite.Database(name)` is an init declaration recorded as a
  `sqlite.database` resource; names may contain letters, digits, `_` and `-`.
  The resource is config-optional, so it needs no entry in
  `ballast.config.json`. `plan` records it without opening any file.
- `db.handle` resolves the plain `effect/sql` `SqlClient`. It requires
  `Ballast.Runtime`, so it only works in the returned program, handlers or
  subscriptions.
- Schema creation and changes are the script's own business (`CREATE TABLE IF
  NOT EXISTS` etc.). The package opens connections lazily, one per declared
  database per run, enables SQLite WAL and busy timeout by default through
  `@effect/sql-sqlite-node` (Node's built-in `node:sqlite`, no native
  dependency), and closes them when the run scope closes. It never deletes
  database files. Install it like any integration: `pnpm add jsr:@ballast/sqlite`.

## How it works

- **One file, evaluated twice.** The runner imports the same module in plan
  mode to collect declarations and in runtime mode to run handlers. There is no
  generated runtime entrypoint file.
- **Generic resources and core.** A `ResourceDefinition` owns a stable `kind`,
  an Effect Schema for its JSON config, and a scoped `connect` function that
  builds its runtime capability. Core `ScriptHost` records generic
  `{ kind, name }` declarations; core `Runtime` resolves capabilities by stable
  resource identity. Each resource's connect context also exposes a persistent
  `dataDirectory` under `<script directory>/.ballast/resources/<encoded resource id>`
  (created lazily when read; `runScript`'s `dataRoot` option overrides the root).
  Core has no OBS imports, names or methods.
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
- **Isolated WebSocket package.** `packages/websocket/` owns the
  `websocket.server` kind, its `{ host?, port }` config schema, and the
  top-level `WebSocketServer("id")` declaration helper/handle. Core's runner
  still provides the observed `Socket.WebSocketConstructor` and wraps any
  `SocketServer` resource capability with connection/message observability.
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
- **Deferred.** Cloud accounts, extra integrations, settings UI, hot reload,
  timers, params and sharing stay out until needed. The OAuth credential
  provider and local token store live in the CLI and the stateless
  relay/refresh flow lives in `services/oauth`; `@ballast/twitch` only consumes
  access tokens.

## Publishing

The workspace packages are published to JSR under the `@ballast` scope:

- `@ballast/artifact`
- `@ballast/core`
- `@ballast/effect-lifx`
- `@ballast/effect-twitch`
- `@ballast/effect-elgato-keylight`
- `@ballast/lifx`
- `@ballast/elgato-keylight`
- `@ballast/sqlite`
- `@ballast/obs`
- `@ballast/twitch`
- `@ballast/websocket`
- `@ballast/cli`

Each package has a `deno.json` with its JSR name, exports, publish files and
npm dependencies; the root `deno.json` is the Deno workspace. Packages are
versioned independently in their own `deno.json`. Pushing a `v*` tag or
dispatching `.github/workflows/publish-jsr.yml` checks each package's version
and publishes only versions not already on JSR; unchanged packages are skipped.
Set the `JSR_TOKEN` repository secret (or link the repository to the JSR scope
for OIDC publishing). To check the package graph locally:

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

Each archive is self-contained: the native Blood runner
(`libexec/ballast` or `libexec/ballast.exe`), the bundled script bridge
(`bridge/main.mjs`), OpenTUI's native library (`libs/opentui/libopentui.dylib`,
`opentui.dll` or `libopentui.so`), bundled Node runtime, `main.mjs` (used by
`check`, `install` and other commands not yet ported to Blood), launchers (`bin/ballast`,
`bin/ballast.cmd`), `install.sh` / `install.cmd` + `install.ps1`,
Rolldown's native binding, the bundled pnpm binary used by `ballast install`,
and the bundled `tsgo`/`oxlint` used by `ballast
check`. Pushing a `v*` tag or dispatching the workflow with a version creates
the GitHub release. The workflow installs a Blood toolchain for the host via
`scripts/bootstrap-blood.mjs` (override the release with a `BLOOD_VERSION`
repository variable; an existing `.toolchain/blood` is reused locally). Build
one locally for the current host with:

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
