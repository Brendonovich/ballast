import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { OBS } from "@ballast/obs";
import * as Twitch from "@ballast/twitch";

export default Ballast.script(function* () {
  yield* OBS.connection("shared");
  yield* Twitch.Account("shared");
  yield* Ballast.run(Effect.void);
});
