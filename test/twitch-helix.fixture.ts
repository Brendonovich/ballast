import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as Twitch from "@ballast/twitch";

export default Ballast.script(function* () {
  const broadcaster = yield* Twitch.Account("broadcaster");
  const sendChat = yield* broadcaster.helix("sendChatMessage");
  const getUsers = yield* broadcaster.helix("getUsers");

  yield* Ballast.run(
    Effect.gen(function* () {
      const users = yield* getUsers({ login: "twitchdev" });
      const sent = yield* sendChat({
        broadcaster_id: users.data[0]!.id,
        sender_id: users.data[0]!.id,
        message: "hello from ballast-2",
      });
      yield* Effect.log(`sent:${sent.data[0]?.message_id}:${users.data[0]?.login}`);
    }),
  );
});
