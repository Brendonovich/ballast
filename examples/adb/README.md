# ADB example

Reads the foreground activity and media session from an Android TV over wireless ADB.

`index.ts` declares an `adb.device` resource and uses the direct convenience methods. The Ballast-free driver lives in `@ballast/effect-adb` and runs `adb` through the Effect `ChildProcessSpawner` provided by the runtime.

```sh
ballast plan index.ts
ballast run index.ts
```

Pair and authorize the TV once before running (`adb pair <host>:<port>` and `adb connect <host>:<port>`). `serial` is the full adb serial, usually `host:5555` for wireless ADB. Network serials run `adb connect` before the first query and retry once after an unreachable result; set `"connect": false` to disable that. When the TV is off the resource reports disconnected while the script keeps running.

Polling, brightness mapping and Plex/TV policy belong in the project script.
