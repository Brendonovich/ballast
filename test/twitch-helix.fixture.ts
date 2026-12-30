import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as Twitch from "@ballast/twitch";

export default Ballast.script(function* () {
  const broadcaster = yield* Twitch.Account("broadcaster");
  const sendChat = yield* broadcaster.helix("sendChatMessage");
  const getUsers = yield* broadcaster.helix("getUsers");

  return Effect.gen(function* () {
    const account = yield* broadcaster.handle;
    const plainSendChat = yield* sendChat.handle;
    const users = yield* getUsers({ login: "twitchdev" });
    const sent = yield* plainSendChat({
      broadcaster_id: account.userId,
      sender_id: account.userId,
      message: "hello from ballast-2",
    });
    yield* Effect.log(`sent:${sent.data[0]?.message_id}:${users.data[0]?.login}`);
  });
});
