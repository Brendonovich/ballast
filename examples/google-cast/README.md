# Google Cast example

Queries a Cast v2 receiver on port 8009 over local TLS and reads its receiver status.

`index.ts` declares a `google-cast.device` resource and requests status with the direct method. The Ballast-free driver lives in `@ballast/effect-google-cast` and implements the Cast v2 framing, protobuf `CastMessage` codec, `GET_STATUS` request and receiver status parsing.

```sh
ballast plan index.ts
ballast run index.ts
```

Cast devices use self-signed TLS certificates, so the local transport does not verify certificates. Connections open lazily and are reused; a dropped or unresponsive connection is closed and reopened on the next query. When the device is off the initial probe logs a warning and reports the resource disconnected while the script keeps running.

Polling cadence and TV power/app policy belong in the project script.
