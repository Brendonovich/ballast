# Ballast

## Package design

Ballast packages are thin Ballast bindings over ordinary Effect code. Integration
logic should be useful, testable, and distributable without Ballast; Ballast only
owns resource declaration, config validation, and runtime wiring.

## Two layers

1. **Logic layer — plain Effect.** Types, functions, and Effect services that
   implement the integration. Their requirements are domain services only and
   their errors are domain errors. They live in separate `@ballast/effect-<name>`
   packages, must not import `Runtime` or `ScriptHost` from `@ballast/core`, and
   are usable from any Effect app. Provider-neutral services and layers are how
   general app logic avoids depending on a specific backend or prop-drilling
   bound functions.
2. **Ballast binding — the edge.** Resource definitions, config schemas,
   declaration helpers, and subscription helpers. This is the only layer that
   mentions `ScriptHost` and `Runtime`. Ballast packages depend on and re-export
   their `@ballast/effect-<name>` logic package.

## Dual surface on handles

Ballast handles expose two surfaces:

- **Direct Runtime-bound convenience methods** for scripts: `bulb.set(...)`,
  `echo.run(...)`, etc. These may require `Runtime`; like Alchemy's
  `RuntimeContext`, that requirement acts as a generic runtime/phase marker
  and keeps simple scripts concise.
- **A de-ballastifying `.handle` effect** that resolves the plain, non-Ballast
  API once resources are connected:
  ```ts
  interface BallastHandle<Api> {
    readonly handle: Effect.Effect<Api, never, Runtime>;
  }
  ```
  The resolved `Api` has no `Runtime` or `ScriptHost` requirement and can be
  passed into non-Ballast packages, stored in closures, or tested with Effect
  layers. Existing names such as `obs.client` are aliases for the same idea;
  `.layer` is optional when a Context service should be provided directly.

Properties:

- Resolving `.handle` requires `Runtime`, so it cannot run during
  plan/preflight and only works inside the returned runtime program or
  subscription producers after resources are connected.
- Direct methods should delegate to the plain API rather than duplicating logic.
- **Keep declarations visible to plan/preflight.** Do not let a de-ballastified
  API bypass requirement recording. See "Plan-time bindings" below.
- Ballast-specific surfaces (resource declaration, config schemas, event
  subscriptions, artifacts, stores, APIs) legitimately require `ScriptHost` or
  `Runtime` and stay in the Ballast binding layer.

## Plan-time bindings and permissions

Some capabilities have per-operation requirements that must be observed in
init (for example Twitch Helix request scopes or EventSub topics). These are
**plan-time bindings**, not plain runtime resource capabilities:

- The declaration/bind call takes `ScriptHost` and must stay in init. It
  records the resource, requirement, or permission and returns a bound handle
  or callable for the already-declared operation.
- A de-ballastified `.handle` is safe on a resource handle only when it exposes
  fixed capabilities of that resource (for example LIFX bulb `get`/`set` or the
  OBS socket). It must not expose arbitrary permissioned operations that were
  never declared; those would bypass plan/preflight.
- For permissioned operations, put the declaration at the bind call, like
  Alchemy's `S3.GetObject(bucket)` recording IAM and returning a callable:
  `const sendChat = yield* account.helix("sendChatMessage")` records the scope
  and returns the Runtime-bound callable. If such an operation is
  de-ballastified, the `.handle` belongs on that declared binding/callable, not
  on the generic account handle.
- Broadly: `ScriptHost`-requiring declaration effects never become runtime
  effects; `.handle` resolves use of something already declared. Runtime APIs
  must not be able to add declarations/permissions or invoke undeclared
  operations.

## Current packages

- **Effect logic:** `@ballast/effect-lifx`, `@ballast/effect-twitch`,
  `@ballast/effect-elgato-keylight`, `@ballast/effect-adb` and
  `@ballast/effect-google-cast` hold the Ballast-free logic used by the
  integration packages below. OBS uses
  Sceneify's `OBSSocket` directly; WebSocket uses Effect's `SocketServer`
  directly. Their reconnect/setup helpers remain private inside `@ballast/obs`
  and `@ballast/websocket`.
- **OBS (reference):** `OBS.connection(id)` exposes `handle` (`client` is an
  alias) and `layer`, yielding Sceneify's raw `OBSSocket` with no Ballast
  dependency. `OBS.<Event>.subscribe` is Ballast-specific and stays on the
  declaration surface.
- **LIFX:** plain driver already exists; expose it via `.handle` on
  `LifxBulbHandle` while keeping direct `get`/`set` convenience methods.
- **Key Light:** plain HTTP driver in native percent/mireds units lives in
  `@ballast/effect-elgato-keylight`; `@ballast/elgato-keylight` exposes it via
  `.handle` on `KeyLightHandle` with direct `get`/`set`. Config adds
  `fallbackHost` for Windows `.local` resolution flakiness; the initial probe
  reports `disconnected` without failing connect. Transitions and
  provider-neutral light abstractions stay outside both packages.
- **ADB:** `@ballast/effect-adb` wraps the runtime `ChildProcessSpawner` for
  `adb connect/get-state/shell`, foreground activity and media-session parsing;
  `@ballast/adb` exposes `.handle` and direct methods on `AdbDeviceHandle`.
  Network serials auto-connect and retry once after an unreachable result.
- **Google Cast:** `@ballast/effect-google-cast` implements Cast v2 TLS
  transport, framing, protobuf codec and `GET_STATUS`; `@ballast/google-cast`
  exposes `.handle` and direct `getStatus` on `GoogleCastHandle`. Connections are
  lazy and reused; failures/timeouts close the connection for the next query.
- **Zigbee:** `@ballast/effect-zigbee` wraps `zigbee-herdsman` and
  `zigbee-herdsman-converters` as a coordinator network driver with USB adapter
  autodetection, database/backup persistence defaulting to the core-provided
  resource data directory (overridable via `databaseDirectory`), background
  reconnect/retry, decoded device events, `devices()` and `permitJoin()`.
  `@ballast/zigbee` exposes `Zigbee.Network` (handle, direct
  `events`/`devices`/`permitJoin`), light-weight `Zigbee.Device` views
  (non-owning, IEEE selected in config, filtered events/info), and
  `Zigbee.Events.subscribe` for either source.
- **WebSocket:** expose a plain resolved server API (address/run) via
  `.handle`, keeping direct convenience methods.
- **Twitch:** `helix(request)` stays bind-and-use with Runtime for permission
  declarations and also exposes `.handle` for the already-declared plain
  callable; `Account.handle`/`client` resolve plain `{ clientId, userId }`, and
  the account capability contract has no accidental `Runtime` requirements.
- **SQLite:** `@ballast/sqlite` wraps `@effect/sql-sqlite-node` with a lazily opened, scoped, shared `effect/sql` client; it declares `Sqlite.Database(name)` as a config-optional `sqlite.database` resource, stores it under the core resource data directory, and exposes `.handle` as the plain `effect/sql` `SqlClient`.
- **Artifact:** pure non-Ballast package; no handle needed.
- **Core:** owns `Runtime`/`ScriptHost`; its public handles may stay
  Runtime-bound.
- **CLI:** host/tooling, exempt.
