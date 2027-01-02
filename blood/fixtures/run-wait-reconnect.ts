import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as OBS from "@ballast/obs";

export default Ballast.script(function* () {
  const obs = yield* OBS.connection("main");
  return Effect.gen(function* () {
    const client = yield* obs.client;
    yield* client.call("SetCurrentProgramScene", { sceneName: "First" });
    yield* Effect.sleep("120 millis");
    yield* client.call("SetCurrentProgramScene", { sceneName: "Second" });
    yield* Effect.log("second call ok");
  });
});