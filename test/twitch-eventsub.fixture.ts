import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as Twitch from "@ballast/twitch";

export default Ballast.script(function* () {
  const broadcaster = yield* Twitch.Account("broadcaster");

  const streamOnline = yield* Twitch.StreamOnline.subscribe(broadcaster, {
    id: "stream-online",
  });
  const cheer = yield* Twitch.Cheer.subscribe(broadcaster, {
    id: "cheer",
  });

  yield* Ballast.run(
    Effect.gen(function* () {
      yield* Effect.log("started");
      yield* Effect.all(
        [
          streamOnline.forEach((event) =>
            Effect.log(`online:${event.broadcaster_user_login}:${event.type}`),
          ),
          cheer.forEach((event) =>
            Effect.log(`cheer:${event.user_name}:${event.bits}`),
          ),
        ],
        { concurrency: "unbounded" },
      );
    }),
  );
});