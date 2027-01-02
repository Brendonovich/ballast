# Migrating from Ballast 2 0.3.0 to 0.4.0

0.4.0 adds direct LAN LIFX lighting control and the core resource plumbing it needs. There are no breaking script API changes.

## Upgrade

Update the CLI and JSR packages to 0.4.0. Existing projects do not need script changes.

```sh
ballast upgrade --version 0.4.0
```

## LIFX

`@ballast/lifx` controls LIFX bulbs directly over UDP on port 56700. No cloud account or hub is involved.

Declare one shared socket resource, then any number of bulb resources that use it:

```ts
const socket = yield* LIFX.Socket("lights");
const bedroom = yield* LIFX.Bulb("bedroom", { socket });

return Effect.gen(function* () {
  yield* bedroom.set(
    { power: true, color: Color.temperature(2400, 35) },
    { transition: "20 seconds" },
  );
});
```

`LIFX.Socket` has no config file entry. Only bulbs are configured:

```json
{
  "bedroom": { "host": "192.168.0.59" }
}
```

A socket resource owns one UDP endpoint and is injected into its bulb resources. It is closed before its bulbs when the runtime stops.

## Resource dependencies and config-optional resources

Core resource declarations can now record typed dependencies through the resource handles passed to them. The runner checks that dependencies exist and have the expected kind, rejects cycles, connects dependencies first, and exposes their capabilities to dependent resources. Dependents close first.

`ResourceDefinition.configOptional` marks resources that do not need a config entry. They are omitted from the generated config schema's required keys and receive an empty object during validation. This is used by `lifx.socket`; ordinary resources such as bulbs still require config.

## Package discovery

Resource declarations now carry their `ResourceDefinition`, so plan, preflight, schema generation and run only collect definitions for declared resources. `ballast inspect` discovers installed packages from the `"ballast"` entry point in their `package.json`. Built-in packages already provide this entry; third-party packages must export `ballastPackage` from that entry to appear in `inspect`.
