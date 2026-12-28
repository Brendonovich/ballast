import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";

export default Ballast.script(function* () {
  const obs = yield* OBS.connection("main");
  const sub = yield* OBS.CurrentProgramSceneChanged.subscribe(obs, { id: "program-scene" });
  yield* Ballast.run(
    Effect.gen(function* () {
      const client = yield* obs.client;
      yield* Effect.all(
        [
          sub.forEach((event) => Effect.log(`Program scene: ${event.sceneName}`)),
          Effect.gen(function* () {
            yield* Effect.sleep("100 millis");
            yield* client.call("SetCurrentProgramScene", { sceneName: "Live" });
          }),
        ],
        { concurrency: "unbounded" },
      );
    }),
  );
});