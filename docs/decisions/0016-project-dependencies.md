# 0016 — Project dependencies and dynamic integrations

*Status: accepted · phases 1–3 implemented · amends 0008 and 0011*

## Context

Projects are portable folders with one `ballast.ts` entry. Today the planner
and runtime resolve `effect`, `@ballast/*` and (for artifacts)
`solid-js`/`@solidjs/web` from the service's own bundle, so a project has no
`node_modules` and installing a dependency is not possible. Every built-in
integration package is also copied into the service stage and its driver is
statically imported by `apps/cli`.

That keeps projects portable and the app offline-safe, but it blocks two
things people expect:

- using ordinary npm libraries in worker and artifact code;
- updating or adding integrations without shipping a new Ballast build.

## Decisions

### 1. Project-owned configs are portable; generated configs hold machine paths

A scaffolded project contains `tsconfig.json` (and, when it has artifacts,
`artifacts/tsconfig.json`) with only relative values:

```json
{
  "extends": "./.ballast/tsconfig.generated.json",
  "include": ["**/*.ts"],
  "exclude": ["node_modules", "dist", ".ballast", "artifacts"]
}
```

All absolute paths (the type root, `@ballast/*`, `effect`, Solid, Node types)
live in `.ballast/tsconfig.generated.json`. The artifact equivalent is
`.ballast/tsconfig.artifacts.generated.json`.

The planner migrates an older Ballast-generated root config into this shape
when it is unedited. A user-authored config is never rewritten. Generated
configs are excluded from shares by their absolute paths; portable project
configs are shared. A subscriber's first plan writes its own generated base.

This is the prerequisite for dependencies: the base can add resolution for
project packages without ever writing a machine path into a shared file.

### 2. Dependencies live in a generation store, linked into the project

Ballast owns installation. The project may have `package.json` and a
standard `package-lock.json`; it does not need its own `node_modules` in a
share.

```text
<project>/.ballast/deps/<generation>/node_modules/...
<project>/node_modules -> .ballast/deps/<generation>/node_modules
```

The link is a directory junction on Windows and a directory symlink
elsewhere. Standard Node and TypeScript resolution then works unchanged.
`.ballast` and `node_modules` are already excluded from shares.

If a project already has a real `node_modules`, Ballast leaves it alone and
uses it rather than replacing user-managed files.

### 3. Use npm's Arborist, not pnpm

This follows OpenCode's `packages/util/src/npm.ts`:

- `@npmcli/arborist` for tree resolution and `reify()`;
- `pacote` for manifests and tarballs;
- `npm-package-arg` for specs;
- `@npmcli/config` for npm configuration.

The first implementation runs Arborist inside the service, with:

- a file lock per project;
- staging into `.staging-<timestamp>-<random>`, then an atomic rename;
- at least the current and previous generations retained for rollback;
- `ignoreScripts: true` (no postinstall code);
- local `file:`, `link:` and `workspace:` specs rejected because they are not portable;
- `binLinks: true`;
- integrity verification through the lockfile;
- no audit network calls.

pnpm's embeddable engine is not used. pnpm remains only the package manager
for the Ballast repository itself.

### 4. Resolution

- `@ballast/core` and `effect` remain service-owned. Integration packages
  declare them as peer dependencies, and the installer/planner resolves one
  copy.
- Third-party packages resolve through the project `node_modules` link with
  the standard Node algorithm. The generated tsconfig does not map every
  dependency by hand.
- Worker bundles resolve the project's tree first, then the service fallback
  (the current behaviour).
- Artifact bundles need browser conditions. The custom resolver must stop
  treating every bare import as a Node require; use Rolldown's browser
  resolution (and keep the explicit Solid entries only as a fallback).
- Native addons are not supported in the first version. Pure JS/TS packages
  only.

### 5. Installation is a user decision

Adding a dependency executes third-party code. AI-authored edits never
install silently.

- `ballast dependencies add|remove|install|list` and matching MCP tools.
- `ballast_check` reports `dependencies-missing` or `dependencies-stale`
  with the exact install action.
- The first install of a package (or a lockfile change that adds packages)
  requires approval in the Ballast app, with the package list and any
  lifecycle scripts shown.
- `ballast_apply` never installs.

### 6. Integrations are a plugin API, not ordinary dependencies

An integration is two halves: script-facing declarations and a service-side
driver. Both ship in one versioned package:

```text
@ballast/module-obs
  .            script declarations: Connection, topics, requests
  ./manifest   ConnectionIntegration metadata: fields, modes, scopes
  ./driver     service-side Effect driver (Node-only)
```

A new `@ballast/integration-sdk` defines the driver contract and the host
capabilities (publish, request routing, secrets, cloud relay, permissions).
The service stops statically importing `@ballast/module-*`; an integration
registry loads installed manifests and imports drivers only for integrations
in use.

Constraints:

- Integration packages ship compiled JS + types. The current TS-source
  `main` is not safe for dynamic import in the packaged service.
- `@ballast/core` and `effect` are peers resolved to the service copies.
- A driver version states its Ballast API compatibility; the service refuses
  an incompatible package before importing it.
- Built-in integrations ship as tarballs inside the app and install into the
  store on first use, so they stay offline-safe without being statically
  bundled into the backend.
- Keyboard and MIDI stay built-in initially: native addons need code signing,
  per-platform prebuilds and a hardened-runtime policy. Third-party
  integrations are pure JS first.
- Driver code runs in the service trust boundary. Explicit approval and
  integrity pinning are the minimum; a separate integration host process is a
  later isolation step.

### 7. Dynamically loaded drivers share the service's Effect and core

A driver is not behind a serialized boundary like a script worker: it returns
`Stream`s, `Deferred`s and `Effect`s and provides `Context.Service` tags
the connection manager consumes directly. Two copies of Effect in one process
break tag identity and cross-runtime fiber semantics, so a dynamically
imported driver must resolve `effect` and `@ballast/core` to the *same
module instances* the service uses. Declaring them as peer dependencies is not
sufficient on its own: Node resolution from the project's `node_modules`
would still find the project's copy.

Decision (implemented):

- Only `effect` is external as a shared service/driver module. It is the one
  identity-critical library, and npm ships it as compiled JavaScript, so the
  stage has exactly one copy that both sides resolve through the ordinary
  `dist-service/node_modules` hierarchy. No loader hook is needed.
  Integration-owned npm libraries can also remain external, but they are not
  shared service modules: the build discovers and stages each package's full
  dependency closure instead of naming individual integrations or addons.
- `@ballast/*` is inlined on both sides. Those packages are TypeScript
  source, which Node refuses to import from node_modules, and nothing in them
  needs module identity across the boundary: host capabilities are plain
  objects, errors are matched by `_tag`, and the `Context.Service` tags a
  driver uses are created and consumed inside its own bundle. The driver's
  registry entry is compiled with rolldown for exactly this reason.
- An integration package therefore uses the service's Effect version, not its
  own. The compatibility declaration from section 6 covers this. Project
  installs must not hand a driver a second copy of `effect`; when
  integrations become project-installed, their `effect` peer stays resolved
  to the service copy.

A separate driver host process (section 6's isolation step) would make this
unnecessary, at the cost of RPC-only driver ergonomics. It stays a later
phase.

### 8. Driver identity when projects pin different versions

Open question, must be answered before drivers load per project. Drivers
resolve from each project's dependency generation, but connection instances
are shared and bound to project slots. If two projects pin
`@ballast/module-obs@1` and `@2`, one `obs/main` instance cannot serve
both. Candidates:

- key a driver by resolved module URL plus slot, and let one connection
  instance run several driver generations, reporting the conflict in the UI;
- refuse the binding with a clear error until the projects agree on a
  version;
- make integrations service-installed (one version per machine) rather than
  project-installed, which removes the problem and the main benefit of
  project pins.

The catalog half has no such problem: descriptors are pure data and are read
per project without holding state.

### 9. Per-connection controllers, and the two that do not fit

The driver contract is per connection: `descriptors(env)` plus a
`drivers` map keyed by integration kind, each with `configured`,
`probe`, `start` and `auth`. `start` receives the record's config,
the running scripts bound to it and their required scopes, and a
`DriverHost` (patch, publish, env, log, accountSlots, cloud, openUrl). It
returns a `DriverInstance` (`request`, `ready`, `optionValues`,
`reportPermission`). The connection manager owns the scope and merges
patches; patches from a stale instance are ignored, which replaces the old
`current.driver === state` compare-and-set inside every driver.

Implemented: every built-in integration has a per-connection controller in
its package, including option sources and shell-permission reconnects. The
connection manager and standalone run host are generic; their old
integration-specific wiring is deleted.

Two integrations need more than a per-connection start:

- `http` runs one webhook listener and relay for the whole service, with
  definitions contributed by every http record. Its controller needs a shared
  runtime with reference counting (last record closed stops the listener),
  not a per-record listener.
- `twitch` resolves conditions across accounts (`host.accountSlots`
  covers this) and reconciles subscriptions per *owner* script, which is
  per-record but has to be re-driven by the manager on every reconcile, not
  only at start.

## Phasing

1. Portable generated tsconfigs and the `.ballast` bases (implemented).
2. Dependency generation store, Arborist installer, lockfile, project
   `node_modules` link, check status, CLI and MCP tools (implemented).
   UI approval and a separately isolated installer process remain.
3. `@ballast/integration-sdk`, move OBS/Twitch drivers into packages, load
   manifests and drivers dynamically; ship built-ins as app resources.
   Implemented: OBS and Twitch drivers live in `@ballast/module-obs/driver` and
   `@ballast/module-twitch/driver`, every integration package exports its
   catalog as `./manifest` (pure data, type-only imports), and
   `@ballast/agent-protocol` no longer carries per-integration descriptors.
   `@ballast/integration-sdk` discovers packages by their
   `ballast.integration` package.json field and imports that entry at run
   time; the service builds its catalog from those discovered descriptors in
   `apps/cli/src/service/integrations.ts`, so no source file lists
   integrations. `@ballast/cloud-client` holds the neutral cloud API client,
   per-stream relay with client cursors and cloud session storage that both the service and
   cloud-capable integrations use. Every built-in integration implements the
   driver contract in its own `src/integration.ts`; the connection manager
   and `ballast run` are generic hosts, so `apps/cli/src` contains no
   integration names, and the integration-dependent tests live in
   `packages/e2e`. `apps/cli/scripts/build-service.mjs` discovers the same
   packages and compiles their entries into `dist-service/integrations/` for
   the packaged build. Only `effect` is external between the service and the
   drivers: it is the one identity-critical library, and npm ships it as
   compiled JS while our workspace packages are TS source, which Node will
   not import from node_modules. Planner and scaffold type paths are discovered
   from package metadata too, and packaged OBS/Twitch flows plus the complete
   e2e suite verify the dynamically compiled drivers.
4. Third-party integration distribution, browser dependency resolution,
   isolation and native-addon policy.

## Alternatives considered

- **User-managed `node_modules` only.** Cheapest, but the app cannot install,
  locks the user out of the Ballast check/start loop, and gives no place for
  consent or integrity.
- **Bundle pnpm.** pnpm is not an embeddable library in the way Arborist is,
  and its store/link model is not required for correctness here.
- **Keep integrations bundled but lazy.** Reduces static imports but does not
  let a project pin or add an integration; rejected as the end state.
