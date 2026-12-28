import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as Twitch from "@ballast/twitch";

export default Ballast.script(function* () {
  // Plan phase: records the twitch.account declaration; no socket or HTTP call.
  const broadcaster = yield* Twitch.Account("broadcaster");
  const sendChat = yield* broadcaster.helix("sendChatMessage");

  const streamOnline = yield* Twitch.StreamOnline.subscribe(broadcaster, {
    id: "stream-online",
  });
  const chatMessages = yield* Twitch.ChatMessage.subscribe(broadcaster, {
    id: "chat",
  });

  // Runtime phase: typed Helix call.
  yield* Ballast.run(
    Effect.gen(function* () {
      const userId = yield* broadcaster.userId;
      const result = yield* sendChat({
        broadcaster_id: userId,
        sender_id: userId,
        message: "Ballast 2 is live",
      });
      yield* Effect.log(result);

      yield* Effect.all(
        [
          streamOnline.forEach((event) =>
            Effect.log(`${event.broadcaster_user_name} went live`),
          ),
          chatMessages.forEach((event) =>
            Effect.log(`${event.chatter_user_name}: ${event.message.text}`),
          ),
        ],
        { concurrency: "unbounded" },
      );
    }),
  );
});