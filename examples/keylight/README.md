# Key Light example

Controls one Elgato Key Light through its local HTTP API on port 9123.

`index.ts` declares a `keylight.light` resource and reads/writes its native state: `on`, brightness `0..100`, and temperature in mireds `143..344`. The Ballast-free driver lives in `@ballast/effect-elgato-keylight`.

```sh
ballast plan index.ts
ballast run index.ts
```

`plan` opens no connection. `run` probes `host`, retrying `fallbackHost` when configured and the hostname cannot be resolved (useful for Windows `.local` flakiness). When the probe fails it logs a warning and reports the resource disconnected while the script keeps running. The driver only sends immediate PUTs; fades and automation policy belong in the script.
