# Zigbee example

Connects to a Zigbee coordinator network and logs decoded device events (for example IKEA remote button actions).

`index.ts` declares a `zigbee.network` resource and subscribes to its decoded events. The Ballast-free coordinator/decoder logic lives in `@ballast/effect-zigbee`; the resource binding and event subscription live in `@ballast/zigbee`.

```sh
ballast plan index.ts
ballast run index.ts
```

`port` accepts a serial path (`COM8`, `/dev/serial/by-id/...`), `tcp://host:port`, or `mdns://<service>`; `adapter` selects the coordinator protocol (`ember` for the Sonoff ZBDongle-E). Omit `port` and/or `adapter` to let zigbee-herdsman auto-detect USB coordinators (explicit config is recommended on Windows). `tcp://` ports require an explicit `adapter`.

`databaseDirectory` is persistent storage for the coordinator backup and device database. It defaults to the persistent resource directory provided by Ballast core: `.ballast/resources/<resource-id>` relative to the script directory (for this example, `.ballast/resources/zigbee`); set it explicitly to override. To keep already-paired devices, either copy `database.db` and `coordinator_backup.json` into that default directory or point `databaseDirectory` at the existing data directory.

Only one process can own the coordinator serial port at a time. Button mapping, double-tap synthesis and lighting rules belong in the project script; the package exposes decoded device events, `devices()` and `permitJoin(seconds)`.
