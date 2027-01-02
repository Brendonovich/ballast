# LIFX example

Controls two bulbs directly over the LIFX LAN UDP protocol. There is no cloud or hub.

`index.ts` declares one shared socket resource, `lights`, and two bulb resources that receive it by handle. The socket has no config entry; only bulbs appear under `resources` in `ballast.config.json`.

```sh
ballast plan index.ts
ballast run index.ts
```

`plan` opens no socket. `run` needs the two bulbs reachable on the configured LAN addresses. Each bulb is identified with a targeted `GetService` probe and then addressed by MAC.

`set()` resolves after each required packet is acknowledged by default. Use `wait: "transition"` to also wait for the requested fade duration; a newer `set()` returns `{ status: "superseded" }` for the older call and preempts its fade. Commands for one bulb are never sent while an older command is still awaiting acknowledgement, so retries cannot race a newer target. An acknowledgement does not confirm that the bulb reports the new state yet: a `get()` immediately after `set()` may still return the previous state, so allow a short settle delay or poll when confirmed readback is required.

Automation policy (presets, sunset, Plex, TV and priorities) belongs in the project script. The package only provides delivery, ordering, retries, queries and device-side fades.
