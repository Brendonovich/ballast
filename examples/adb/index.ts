import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as ADB from "@ballast/adb";

export default Ballast.script(function* () {
  const tv = yield* ADB.Device("tv");

  return Effect.gen(function* () {
    const app = yield* tv.foregroundApp();
    const session = yield* tv.mediaSession();
    yield* Effect.log(`Foreground app: ${app?.component ?? "unknown"}`);
    yield* Effect.log(
      session === undefined
        ? "No media session"
        : `Media session: ${session.packageName ?? "unknown"} (${session.state})`,
    );
  });
});
