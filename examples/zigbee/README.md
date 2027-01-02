# Zigbee example

Connects to a Zigbee coordinator network and logs decoded events from one IKEA TRADFRI remote.

`index.ts` declares a `zigbee.network` resource and a `zigbee.device` view for the remote, then subscribes to the remote's filtered events. The Ballast-free coordinator/decoder logic lives in `@ballast/effect-zigbee`; resources and subscriptions live in `@ballast/zigbee`.

```sh
ballast plan index.ts
ballast run index.ts
```

`zigbee.network` config:

- `port` accepts a serial path (`COM8`, `/dev/serial/by-id/...`), `tcp://host:port`, or `mdns://<service>`; omit it to auto-detect USB.
- `adapter` selects the coordinator protocol (`ember` for the Sonoff ZBDongle-E); omit it to auto-detect USB adapters. `tcp://` ports require an explicit adapter.
- `databaseDirectory` is persistent storage for the coordinator backup and device database. It defaults to Ballast core's resource data directory (for this example `.ballast/resources/zigbee`). To keep already-paired devices, copy `database.db` and `coordinator_backup.json` there, or point `databaseDirectory` at the existing data directory.

`zigbee.device` config only needs `ieee` (16 hex digits prefixed with `0x`). The device resource is a non-owning view over the network: it exposes filtered events and `info()`; the network owns the serial connection, pairing database and coordinator backup.

Only one process can own the coordinator serial port at a time. Button mapping, double-tap synthesis and lighting rules belong in the project script.
