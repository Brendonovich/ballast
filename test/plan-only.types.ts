import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as OBS from "@ballast/obs";

// Compile-time guard: plan/script init cannot obtain the runtime-only OBS client.
// @ts-expect-error obs.client requires Runtime, which script init does not provide
export const invalidPlan = Ballast.script(function* () {
  const obs = yield* OBS.connection("main");
  const client = yield* obs.client;
  yield* client.call("SetCurrentProgramScene", { sceneName: "Live" });
  return Effect.void;
});
