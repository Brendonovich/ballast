import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";

export default Ballast.script(function* () {
  const obs = yield* OBS.connection("main");
  yield* Ballast.run(
    Effect.gen(function* () {
      const client = yield* obs.client;
      const { scenes } = yield* client.call("GetSceneList", undefined);
      for (const scene of scenes) {
        yield* client.call("SetCurrentProgramScene", { sceneName: scene.sceneName });
      }
      yield* Effect.log(`cycled ${scenes.length} scenes`);
    }),
  );
});