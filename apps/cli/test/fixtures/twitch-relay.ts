import * as Ballast from "@ballast/core";
import * as Twitch from "@ballast/module-twitch";
import { Effect } from "effect";

export default Effect.gen(function* () {
  const broadcaster = yield* Twitch.Account("broadcaster");
  yield* Twitch.ChannelPointsRedemption.subscribe("redemption", broadcaster, (event) =>
    Effect.sync(() => {
      console.log("[fixture] redemption " + event.reward.title);
    }),
  );
}) satisfies Ballast.Project;
