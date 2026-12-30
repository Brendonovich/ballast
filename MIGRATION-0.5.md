# Migrating from Ballast 2 0.4.0 to 0.5.0

0.5.0 stops bundling script packages with the Ballast CLI. Projects now install the packages they import like any other Node project. There are no script API changes.

## Upgrade

Upgrade the CLI and run install in each project:

```sh
ballast upgrade --version 0.5.3
ballast install
```

`ballast install` adds the base Ballast runtime dependencies automatically if they are missing, sets `"type": "module"` in `package.json`, installs dependencies with pnpm and refreshes the generated project files.

## Project dependencies

Ballast no longer includes a bundled SDK directory or resolves packages from the CLI. `effect`, `@ballast/core` and integrations such as `@ballast/obs`, `@ballast/twitch`, `@ballast/websocket` and `@ballast/lifx` must be declared in the project's `package.json` and present in `node_modules`.

Add integrations with pnpm using JSR:

```sh
pnpm add jsr:@ballast/lifx@^0.5.0
```

Scripts keep importing `effect`, `@ballast/core` and the integration packages by their normal names. Package discovery, resource loading and `ballast check` use the project's installed dependencies only.

Existing projects that relied on the bundled packages must run `ballast install` and add any integrations they import. Projects that do not declare a package they import now fail dependency checks with a hint to run `ballast install`.

## CLI archives and JSR packages

CLI archives no longer contain `sdk/node_modules`. New integrations can be published to JSR and installed into a project without a new Ballast release. JSR packages in this repository carry their own versions in `packages/*/deno.json`; the publish workflow skips versions already on JSR.

The 0.4.0 features remain available: the LIFX LAN integration (`@ballast/lifx`, `LIFX.Socket`, `LIFX.Bulb`) and core support for typed resource dependencies and config-optional resources. See [MIGRATION-0.4.md](./MIGRATION-0.4.md).
