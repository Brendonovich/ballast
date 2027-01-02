import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as OBS from "@ballast/obs";

export default Ballast.script(function* () {
  const main = yield* OBS.connection("main");
  const secondary = yield* OBS.connection("secondary");

  return Effect.gen(function* () {
    const mainClient = yield* main.client;
    const secondaryClient = yield* secondary.client;
    yield* mainClient.call("SetCurrentProgramScene", { sceneName: "Live" });
    yield* secondaryClient.call("SetCurrentProgramScene", { sceneName: "Backup" });
  });
});
