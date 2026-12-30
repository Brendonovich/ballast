# Migrating from Ballast 2 0.2.0 to 0.3.0

0.3.0 makes the script initializer return its runtime Effect directly and adds
project dependency/project-file management through `ballast install`.

## Breaking change: initializer returns the runtime program

`Ballast.run(...)` and `Ballast.layer(...)` are removed. A script init now
returns one runtime `Effect` instead of registering runtime handlers or cached
layers.

### Before (0.2.0)

```ts
export default Ballast.script(function* () {
  const obs = yield* OBS.connection("main");
  const sceneChanged = yield* OBS.CurrentProgramSceneChanged.subscribe(obs, {
    id: "scene-changed",
  });

  yield* Ballast.run(
    Effect.gen(function* () {
      const client = yield* obs.client;
      yield* client.call("SetCurrentProgramScene", { sceneName: "Live" });
      yield* sceneChanged.forEach((event) =>
        Effect.log(`Program scene: ${event.sceneName}`),
      );
    }),
  );
});
```

### After (0.3.0)

```ts
export default Ballast.script(function* () {
  const obs = yield* OBS.connection("main");
  const sceneChanged = yield* OBS.CurrentProgramSceneChanged.subscribe(obs, {
    id: "scene-changed",
  });

  return Effect.all(
    [
      Effect.gen(function* () {
        const client = yield* obs.client;
        yield* client.call("SetCurrentProgramScene", { sceneName: "Live" });
      }),
      sceneChanged.forEach((event) =>
        Effect.log(`Program scene: ${event.sceneName}`),
      ),
    ],
    { concurrency: "unbounded" },
  );
});
```

- Compose concurrent runtime branches with
  `Effect.all([...], { concurrency: "unbounded" })`.
- Declaration-only scripts return `Effect.void`.
- API-only services that must stay alive return `Effect.never`.
- Provide shared layers once around the whole returned program with
  `Effect.provide`, e.g.
  `Sceneify.layer.pipe(Layer.provideMerge(mainObs.layer))`; do not use
  `Ballast.layer`.
- The returned program owns the runtime lifetime. Completing it closes
  resources, API servers and subscription producers; a producer or program
  failure interrupts the other branch. Subscription producers alone do not keep
  a run alive; include their `.forEach(...)` in the returned program.
- The runtime supplies `Runtime`, `Socket.WebSocketConstructor` and
  `StoreHost`; everything else must be provided by the returned program.

## New: `ballast install` and project files

`ballast install [directory]` runs the bundled pnpm against the nearest project
`package.json`. Commands that load a script (`check`, `plan`, `preflight`,
`schema`, `run`) fail with a `ballast install` hint when declared third-party
dependencies are missing; packages owned by Ballast (`@ballast/*`) do not
require a project install.

After a successful install, Ballast refreshes project setup files:

- `.ballast/tsconfig.generated.json` contains machine-local SDK paths and strict
  compiler options.
- Root `tsconfig.json` extends `./.ballast/tsconfig.generated.json`. An existing
  root config is preserved and gets the generated config prepended to its
  `extends`.
- `.ballast/AGENTS.md` contains the base Ballast authoring instructions.
- Root `AGENTS.md` references `.ballast/AGENTS.md`. Existing project-level
  instructions are preserved; only the reference is appended when absent.

Add packages to a project with `pnpm add`; Ballast does not edit project
dependencies itself.

## Upgrade checklist

1. Upgrade the CLI and JSR packages to 0.3.0.
2. Replace every `yield* Ballast.run(effect)` with returning the composed
   runtime Effect from the script initializer.
3. Replace `Ballast.layer(layer)` usage by providing the layer once around the
   returned program (`Effect.provide(...)`).
4. Return `Effect.void` for declaration-only scripts and include `.forEach(...)`
   or `Effect.never` when the script must stay running.
5. Run `ballast install` in existing projects to generate/refresh the project
   tsconfig and AGENTS files.
6. Run `ballast check <script.ts>` and `ballast plan <script.ts>` to verify.

See `examples/` for updated OBS, Sceneify, Twitch, artifact and WebSocket
scripts. For 0.1.x upgrades, see `MIGRATION-0.2.md`.