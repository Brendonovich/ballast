import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as ADB from "../packages/adb/src/index.ts";

export const adbFixtureState: {
  callDevice: boolean;
  app: ADB.ForegroundApp | undefined;
  session: ADB.MediaSession | undefined;
} = {
  callDevice: true,
  app: undefined,
  session: undefined,
};

export default Ballast.script(function* () {
  const tv = yield* ADB.Device("tv");
  return Effect.gen(function* () {
    const driver = yield* tv.handle;
    if (!adbFixtureState.callDevice) return;
    adbFixtureState.app = yield* tv.foregroundApp();
    adbFixtureState.session = yield* driver.mediaSession({
      packageName: "com.plexapp.android",
    });
  });
});
