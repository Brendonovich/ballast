# Migrating Ballast scripts to Ballast 2 (agent guide)

This guide is for coding agents converting a Ballast 1 script/project into a
Ballast 2 script. Ballast 2 is a clean rebuild, not a compatibility layer: keep
the Effect style and most OBS/Twitch/artifact concepts, but expect to rewrite
the script entrypoint, event wiring, configuration, and CLI workflow.

Always inspect this repo's `examples/` and `README.md` before inventing an API.
When an old feature has no replacement here, surface that gap instead of
inventing one.

## Rules to apply first

1. **Entrypoint:** every migrated script default-exports
   `Ballast.script(function* () { ...; return program; })`. Do not keep a bare
   `export default Effect.gen(...) satisfies Ballast.Project` shape.
2. **Init declares, runtime acts:** declarations (`OBS.connection`,
   `Twitch.Account`, `*.subscribe`, `Ballast.Artifact`, `Ballast.Store.counter`,
   `Ballast.Api.serve`) go in the script generator. Every I/O call, resource
   `.client`, subscription `.forEach`/`.list`, and handler goes inside
   the returned runtime Effect (or an `Api.serve` handler). Init must not perform I/O.
3. **Subscriptions no longer take handlers:** declare with
   `subscribe(connection, { id, ...options })`, then run
   `handle.forEach(handler)` inside the returned program.
4. **Return one runtime Effect:** compose the former runtime handlers with
   `Effect.all([...], { concurrency: "unbounded" })` and return it. Declare-only
   scripts return `Effect.void`. Its completion closes the runtime scope,
   including subscription producers and API servers; a producer or program
   failure interrupts the other branch. Keep a `.forEach(...)`, loop or
   `Effect.never` in the program when it must stay running.
5. **No background service or project engine:** Ballast 1's detached
   `ballast serve`, desktop shell, projects, state/diff/apply, cloud, MCP, and
   sharing are gone. Ballast 2 is a foreground `ballast run <script.ts> [config]`
   process. See "Removed features" before trying to preserve them.
6. **Package names changed:** update imports before chasing type errors. See the
   package map below.

## Package map

| Ballast 1 import | Ballast 2 import | Notes |
| --- | --- | --- |
| `@ballast/core` | `@ballast/core` | Same name, smaller API. |
| `@ballast/module-obs` | `@ballast/obs` | `OBS` namespace export; lower-case `OBS.connection`; raw socket via `obs.client`. |
| `@ballast/module-twitch` | `@ballast/twitch` | `Twitch` namespace; subscribe signature/options changed. |
| `@ballast/module-sceneify` | `@sceneify/core` (+ `@sceneify/sources`) | Use upstream Sceneify directly with `obs.layer` / `Sceneify.layer`. |
| `@ballast/artifact` | `@ballast/artifact` + `@ballast/artifact/solid` | Browser client/api unchanged in shape; use `createArtifact`. |
| `@ballast/module-keyboard`, `module-midi`, `module-vtube-studio`, `module-websocket`, `@ballast/harness` | none | Not present in Ballast 2. Do not import or fake them. |
| `@ballast/mcp`, `@ballast/planner`, `@ballast/cloud-*`, `@ballast/shares-api`, `@ballast/workflow`, `@ballast/agent-protocol` | none | Removed with the service/cloud/project stack. |

User scripts should import only `effect`, `@ballast/*`, and the Sceneify
packages. `ballast check` rejects direct Node/browser/global capability usage in
scripts.

## Script shape: before and after

### Ballast 1

Older projects exported `Effect.gen(...) satisfies Ballast.Project`, declared
`OBS.Connection("main")`, and registered named runtime handlers separately.
Remove those registrations and return their composed Effect instead. Params
such as `Ballast.Param.string("message", ...)` must be inlined or replaced by
the user's chosen configuration.

### Ballast 2

```ts
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";
import { Effect } from "effect";

export default Ballast.script(function* () {
  // Init/plan: declarations only, no sockets or calls.
  const obs = yield* OBS.connection("main");
  const sceneChanged = yield* OBS.CurrentProgramSceneChanged.subscribe(obs, {
    id: "scene-changed",
  });

  // Runtime: everything that talks to OBS.
  return Effect.gen(function* () {
    const client = yield* obs.client;
    yield* client.call("SetCurrentProgramScene", { sceneName: "BRB" });

    yield* Effect.all(
      [
        sceneChanged.forEach((event) =>
          Effect.log(`scene now ${event.sceneName}`),
        ),
        Effect.never, // optional when a live forEach branch already keeps it open
      ],
      { concurrency: "unbounded" },
    );
  });
});
```

Ballast 1's params are gone in this runner; `message` above is inlined or
replaced by the user's chosen value. See "Removed features".

## API mapping

| Ballast 1 | Ballast 2 | Migration note |
| --- | --- | --- |
| `export default Effect.gen(...) satisfies Ballast.Project` | `export default Ballast.script(function* () { ... })` | Required entry shape. `Ballast.script` also accepts an init Effect that returns a runtime Effect. |
| `OBS.Connection("main")` | `OBS.connection("main")` | Resource id is `"main"` in config (no `obs/` prefix). |
| `obs.SetCurrentProgramScene({...})` | `(yield* obs.client).call("SetCurrentProgramScene", {...})` | Client is runtime-only. Use `undefined` as payload for no-input requests, e.g. `call("GetSceneList", undefined)`. |
| `OBS.EventName.subscribe("id", obs, handler, opts?)` | `const h = yield* OBS.EventName.subscribe(obs, { id: "id", display? }); ... h.forEach(handler)` | Handler is part of the returned program; init returns a handle. Stream-transform form `h.forEach(stream => ..., handler)` is available. |
| `subscription.query(...)` / `subscription.watch()` / history options | `subscription.list()` (current runtime session only) + explicit `PubSub`/`Stream` if needed | Durable event history and `history: {...}` options are gone. `.list()` needs `Runtime`, so call it inside a run/handler. |
| `Twitch.Account("broadcaster")` | `Twitch.Account("broadcaster")` | Same idea; config schema changed. |
| `const send = yield* account.helix("sendChatMessage")` | same | Call `send(input)` only at runtime. |
| `Twitch.Topic.subscribe("id", account, handler, options?)` | `const h = yield* Twitch.Topic.subscribe(account, { id: "id", ...options }); ... h.forEach(handler)` | Topic-specific options (`rewardId`, `broadcaster`, `direction`) merge into the same options object as `id`. |
| `account` Twitch user id | `yield* account.userId` | Runtime-only; use inside handlers. |
| `Sceneify.make(obs)` + `sceneify.scene(decl).get` (from `@ballast/module-sceneify`) | `Sceneify.layer.pipe(Layer.provide(obs.layer))` / `Layer.provideMerge` + `Scene.sync(decl)` (from `@sceneify/core`) | See Sceneify recipe below. Declarations still at module scope. |
| Named/registered runtime handlers | `return Effect.all([...], { concurrency: "unbounded" })` | Return one runtime Effect; completion or failure ends the run. |
| Runtime-cached layer registrations | `program.pipe(Effect.provide(layer))` | Provide once around the whole program to share one scoped instance. |
| `Ballast.Param.string/number/boolean/strings/enum(...)` | removed | No script param surface yet. Inline values, split scripts, or use resource config fields where they exist. `OBS.scenes(obs)` dynamic options are also gone. |
| `Ballast.Timer.subscribe` / `timer.after/cancel` | removed | Use `Effect.sleep`/`Schedule` inside the returned program for in-memory timing; not durable across restarts. |
| `Ballast.Database("name")` / `db.client` | `Sqlite.Database("name")` / `db.handle` from `@ballast/sqlite` | Same declaration shape; query through the `effect/sql` `SqlClient` against the database's resource data directory. Schema setup stays in the script. |
| `Ballast.Workflow` | removed | Not implemented in this runner. |
| `Ballast.Topic`, `Ballast.Connection`, `Ballast.Request`, `Ballast.HistoryEntry`, `withUnit` | removed | Custom integrations use `ResourceDefinition`/`describePackage` from `@ballast/core` (see its exports), not old script primitives. |
| `Ballast.Store.counter` | `Ballast.Store.counter` | Same declaration shape; `.get`, `.increment(by?)`, `.reset` require `Runtime`. |
| `Ballast.Artifact(name, options)` | `Ballast.Artifact(name, options)` | Same shape; `ballast run` now provides the local artifact host/gateway itself. |
| `Ballast.Api.serve(group, handlers)` | `Ballast.Api.serve(group, handlers)` | Same shape; one API per project. |
| `export const title = "..."` / named unit exports | optional / no unit concept | Subscriptions still have stable `id`s; the runtime program has no unit name. |

## Rewrite recipes

### 1. OBS event subscription

Ballast 1:

```ts
yield* OBS.CurrentProgramSceneChanged.subscribe("scene-changed", obs, (event) =>
  Effect.log(`scene now ${event.sceneName}`),
);
```

Ballast 2:

```ts
const sceneChanged = yield* OBS.CurrentProgramSceneChanged.subscribe(obs, {
  id: "scene-changed",
});

return sceneChanged.forEach((event) => Effect.log(`scene now ${event.sceneName}`));
```

To combine a loop and handlers, return one
`Effect.all([...], { concurrency: "unbounded" })`.

### 2. Twitch redemption (with topic options)

Ballast 1:

```ts
import * as Twitch from "@ballast/module-twitch";

yield* Twitch.ChannelPointsRedemption.subscribe(
  "redemption",
  broadcaster,
  (e) => Effect.gen(function* () {
    if (e.reward.title !== "Hydrate") return;
    yield* obs.SetCurrentProgramScene({ sceneName: "BRB" });
  }),
  { rewardId: "abc" },
);
```

Ballast 2:

```ts
import * as Twitch from "@ballast/twitch";

const redemption = yield* Twitch.ChannelPointsRedemption.subscribe(broadcaster, {
  id: "redemption",
  rewardId: "abc",
});

return Effect.gen(function* () {
  const obsClient = yield* obs.client;
  yield* redemption.forEach((e) =>
    Effect.gen(function* () {
      if (e.reward.title !== "Hydrate") return;
      yield* obsClient.call("SetCurrentProgramScene", { sceneName: "BRB" });
    }),
  );
});
```

For `ChatMessage`/`Follow`, put `broadcaster: otherAccount` in the same
options object as `id`. For `Raid`, put `direction: "incoming" | "outgoing"`
there. See `examples/twitch/index.ts`.

### 3. Sceneify

Ballast 1 used `@ballast/module-sceneify` and `Sceneify.make(obs)`:
`sceneify.scene(decl)` synced on first `.get`.

Ballast 2 uses upstream Sceneify directly:

```ts
import { Effect, Layer } from "effect";
import { Input, Scene, Sceneify } from "@sceneify/core";
import { ColorSource } from "@sceneify/sources";
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";

const background = Input.declare(ColorSource, {
  name: "Background",
  settings: { color: 0xff101014, width: 1920, height: 1080 },
});
const main = Scene.declare({
  name: "Main",
  items: { background: { source: background } },
});

export default Ballast.script(function* () {
  const obs = yield* OBS.connection("main");

  return Effect.gen(function* () {
    const scene = yield* Scene.sync(main);
    yield* scene.makeProgramScene;
  }).pipe(Effect.provide(Sceneify.layer.pipe(Layer.provide(obs.layer))));
});
```

- `obs.layer` provides the connection's Sceneify OBS socket; compose it with
  `Sceneify.layer` via `Layer.provide` / `Layer.provideMerge`.
- If several handlers need the same layer instance, provide the layer once
  around their whole returned `Effect.all` program. Ordinary Effect layer
  scoping builds it once and finalizes it when that program ends.
- Browser sources come from `@sceneify/sources` (`BrowserSource`); see
  `examples/sceneify/` and `test/sceneify.fixture.ts`.
- Old `@ballast/module-sceneify` wrappers (`Sceneify.make(obs)` and
  `sceneify.scene(decl)` sync-on-first-`.get` handles) are gone; port to the
  Sceneify 0.1.1 API: `Scene.sync(decl)` returns the scene object whose methods
  (`createItem`, `makeProgramScene`, item/input/filter controls) are used inside
  handlers.

### 4. Artifacts and API

The script-side declarations are essentially unchanged:

```ts
const count = yield* Ballast.Store.counter("count", { initial: 0 });
const overlay = yield* Ballast.Artifact("overlay", {
  title: "Alert overlay",
  entry: "./artifacts/overlay/main.tsx",
  transparent: true,
});
yield* Ballast.Api.serve(DashboardApi, handlers);
```

- Artifact entrypoint still defaults to
  `createArtifact(Api, (client, root) => ...)` from `@ballast/artifact`, with
  `@ballast/artifact/solid` helpers. See `examples/artifact/` and
  `examples/twitch/artifacts/chat/main.tsx`.
- `ballast run` now serves artifacts on `127.0.0.1:47831` by default
  (`BALLAST_ARTIFACT_PORT`; `0` is ephemeral) and bundles entries into
  `.ballast/artifacts/`. URLs stay stable via `.ballast/artifact-secret`.
- The artifact metadata RPCs for params/timers/workflows still exist in the
  protocol but are not implemented by this runner; do not build on them.
- Old durable `subscription.query()`/`.watch()` history should become an
  in-memory list + `PubSub` stream (as in `examples/twitch/index.ts`), or a
  `subscription.list()` snapshot for current-session events only.

## Configuration and credentials

Ballast 1 passed params/connections as CLI flags or stored them in the agent
service / cloud. Ballast 2 reads a JSON config file next to the script
(`ballast.config.json` by default, or the second argument to `run`/`schema`);
every declared resource needs an entry under the top-level `resources`
section, keyed by its resource id. Legacy configs with resource entries at the
top level or `{oauth:id.field}` references are migrated in place automatically
when `run`, `preflight`, or `schema` reads them. There are no `--param`,
`--connection`, `--connection-secret`, or `--connection-mode` flags.

OBS:

```json
{
  "$schema": "./ballast.config.schema.json",
  "resources": {
    "main": {
      "url": "ws://localhost:4455",
      "password": "{env:OBS_PASSWORD}"
    }
  }
}
```

- Config strings support `{env:NAME}` inline references; `.env` next to the
  config is loaded for `run`/`preflight` (process env takes precedence).
- `url` is required (old default flags/env are gone).

Twitch account config now uses an explicit `auth` discriminated union:

```json
{
  "credentials": {
    "twitch": { "oauth": "twitch.tv" }
  },
  "resources": {
    "broadcaster": {
      "auth": {
        "type": "accessToken",
        "accessToken": "{credential:twitch.accessToken}"
      }
    }
  }
}
```

or app-level calls:

```json
{
  "resources": {
    "broadcaster": {
      "clientId": "your-client-id",
      "userId": "1337",
      "auth": {
        "type": "clientCredentials",
        "clientSecret": "{env:TWITCH_CLIENT_SECRET}"
      }
    }
  }
}
```

- `accessToken` auth may supply `clientId`/`userId` or let them resolve from
  token validation; `clientCredentials` requires both.
- OAuth credentials live in the reserved top-level `credentials` object
  (`oauth: "twitch.tv"` or subpath). Reference fields with
  `{credential:id.field}` (e.g. `accessToken`, `login`, `userId`).
- Interactive `preflight` authorizes referenced credentials via the browser/local
  callback and validates resources without connecting them; non-interactive
  preflight only checks stored credentials locally without network requests.
  `run`/`start` run that non-interactive preflight first, then connects. Tokens
  are stored at `~/.local/share/ballast/oauth.json` (override
  `BALLAST_OAUTH_STORE`).
- Old `ballast auth connection twitch ...`, token files under the old data
  dir, `ballast pair`, and cloud/local mode flags have no configuration
  equivalent; migrate credentials through `credentials` + config entries.
- Resource overrides `helixUrl`, `eventSubUrl`, `validateUrl`, and
  `auth.tokenUrl` remain supported for mocks/tests.

## CLI and runtime operations

| Ballast 1 | Ballast 2 |
| --- | --- |
| `ballast serve` (detached background service), `ballast service start/stop/restart/status` | Removed. Nothing daemonizes; `ballast run` is foreground and exits on `q`/`Ctrl+C` (TUI) or terminal close. Use `nohup`/tmux externally if needed. |
| `ballast plan <entry-or-dir>` (JSON manifest, `--diff`) | `./ballast plan <script.ts>` (explicit file path; JSON manifest of declarations). No directory/default `ballast.ts` entry. |
| `ballast run <entry-or-dir> --param ... --connection ...` | `./ballast run <script.ts> [config.json]`; plain output or full TUI on a TTY. |
| `ballast auth connection ...`, `ballast connections ...` | Removed; configure resources/credentials in `ballast.config.json`. |
| `ballast projects ...`, `dependencies`, `shares`, `cloud`, `pair`, `mcp`, `status`, `upgrade` | Removed in this slice. |
| `ballast_dependency_*` / project dependency add or remove | Removed; manage `package.json` with `pnpm add`/`pnpm remove` and run `./ballast install [directory]` to install declared dependencies with the bundled pnpm. |
| (none) | `./ballast inspect [package] [--json]`, `./ballast preflight <script.ts> [cfg]`, `./ballast schema <script.ts> [cfg]`. |
| check command | In this repo `pnpm check <script.ts>` runs tsgo + oxlint capability checks (the Blood CLI does not implement `check` yet; published CLI bundles include it). |

The `./ballast` launcher in this repo auto-builds `.build/ballast` when Blood
sources change. In an installed Ballast 2 CLI, use `ballast ...` directly.

## Removed features: how to handle them

Do not reimplement these behind the script's back. Choose one of: remove the
behavior, inline an explicit constant, or stop and report that the migration
needs a product decision.

| Ballast 1 feature | Ballast 2 status | Agent action |
| --- | --- | --- |
| Params/settings UI (`Ballast.Param.*`, `OBS.scenes`) | Removed in runner | Inline the value or split scripts. Do not leave references to `Ballast.Param`. |
| Durable timers (`Ballast.Timer.subscribe/after/cancel`) | Not implemented | Replace with `Effect.sleep`/`Schedule` inside the returned program, and document that timing is lost on restart. |
| Local SQLite databases (`Ballast.Database`) | Restored in `@ballast/sqlite` | Declare the database with `Sqlite.Database(name)` in init and run SQL with `const sql = yield* db.handle` in the returned program or handlers. |
| Workflows | Removed/deferred | Remove; use plain Effect loops/handlers. |
| Durable event history (`query`/`watch`, history policies) | Removed | Use `subscription.list()` for session events and/or an in-memory `PubSub` stream. |
| Cloud accounts, relay, Twitch cloud mode, webhooks, sharing | Removed | Use local Twitch config (`clientCredentials` or `credentials` OAuth). |
| Desktop app, web UI, agent service, MCP server | Removed | Run scripts with the CLI; scripts are not auto-discovered. |
| Other integrations (keyboard, MIDI, VTube Studio, WebSocket, harness) | Not present | Remove usage or build a new integration with `ResourceDefinition` if explicitly in scope. |
| Project bundles/hot reload/state/diff/apply, `.ballast/applied.json` etc. | Replaced by one-file scripts + explicit config | Migrate the entry file; keep helper modules as explicit `.ts` relative imports. No automatic `ballast.ts` discovery. |
| Named units / unit source links / history metadata | Simplified/removed | Drop unit-name arguments; keep stable subscription ids. |
| Old service-backed artifact host | Local runner serves artifacts | Remove assumptions that a background service must be running; keep `BALLAST_ARTIFACT_PORT` stable if URLs matter. |

## Verification checklist for agents

Run these before calling a migration done:

1. **Import/API sweep**
   ```sh
   rg '@ballast/module-|Ballast\.(Param|Timer|Database|Workflow|Connection|Topic|HistoryEntry)|OBS\.Connection|--connection|--param' <script>
   ```
   Only intentional matches should remain.
2. **Typecheck + capability lint** (from this repo):
   ```sh
   pnpm check <script.ts>
   ```
3. **Plan** (must not connect or fail on missing runtime services):
   ```sh
   ./ballast plan <script.ts>
   ```
4. **Config schema** (updates `$schema` and writes
   `ballast.config.schema.json`):
   ```sh
   ./ballast schema <script.ts> [config.json]
   ```
5. **Preflight** (validates config and credentials, no resource sockets):
   ```sh
   ./ballast preflight <script.ts> [config.json]
   ```
6. **Run** against a mock or the user's real tools:
   ```sh
   ./ballast run <script.ts> [config.json]
   ```
7. **Behavior review**
   - All declared resource ids have config entries under top-level `resources`
     (and credential refs have top-level `credentials` entries).
   - No I/O or `.client`/`.forEach`/`.list` access in init.
   - Handlers are started inside the returned program; long-running scripts have an
     active `.forEach(...)` branch or loop so `run` does not exit immediately.
   - Failures that should not kill the run are caught inside handlers (a
     failing handler fails the run scope).
   - No background process/service is expected; the script runs in the
     foreground.

## Common failure modes

- **"must default-export Ballast.script(...)"** — entry still uses old
  `satisfies Ballast.Project` shape or no default export.
- **Type error on `obs.client` / `.forEach` / `.list()` / `account.userId`**
  — used in init instead of inside the returned program or handler.
- **Events never arrive** — subscription declared but `.forEach(handler)` not
  started inside the returned program.
- **Script exits immediately** — the returned program completed. Declarations
  do not keep the scope open; return `Effect.never`, a loop, or a live
  subscription `.forEach(...)` branch.
- **Config error for resource id** — config keyed by `obs/main` or with old
  flags; resource ids are the plain ids passed to `OBS.connection`/
  `Twitch.Account` (`"main"`, `"broadcaster"`).
- **Imports fail** — still importing `@ballast/module-*` or using
  `Sceneify.make` from the old wrapper.
