import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as OBS from "@ballast/obs";
import { targetScene } from "./helper.ts";

export default Ballast.script(function* () {
  const obs = yield* OBS.connection("main");

  return Effect.gen(function* () {
    const client = yield* obs.client;
    yield* client.call("SetCurrentProgramScene", { sceneName: targetScene });
  });
});
