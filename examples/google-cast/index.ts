import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as GoogleCast from "@ballast/google-cast";

export default Ballast.script(function* () {
  const tv = yield* GoogleCast.Device("tv");

  return Effect.gen(function* () {
    const status = yield* tv.getStatus();
    const app = status.applications[0];
    yield* Effect.log(
      `Cast is ${status.isStandBy === true ? "in standby" : "awake"}; ${app === undefined ? "no app running" : `running ${app.displayName ?? app.appId}`}`,
    );
  });
});
