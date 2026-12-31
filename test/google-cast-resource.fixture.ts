import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as GoogleCast from "../packages/google-cast/src/index.ts";

export const googleCastFixtureState: {
  callDevice: boolean;
  status: GoogleCast.CastReceiverStatus | undefined;
} = {
  callDevice: true,
  status: undefined,
};

export default Ballast.script(function* () {
  const tv = yield* GoogleCast.Device("tv");
  return Effect.gen(function* () {
    const driver = yield* tv.handle;
    if (!googleCastFixtureState.callDevice) return;
    googleCastFixtureState.status = yield* tv.getStatus();
    void driver;
  });
});
