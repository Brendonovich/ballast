import { Effect, PubSub, Stream } from "effect";
import * as Ballast from "@ballast/core";
import * as Twitch from "@ballast/twitch";
import { ChatApi, type ChatLine } from "./src/api.ts";

const toChatLine = (event: {
  readonly message_id: string;
  readonly chatter_user_login: string;
  readonly chatter_user_name: string;
  readonly color: string;
  readonly message: { readonly text: string };
}): ChatLine => ({
  id: event.message_id,
  userName: event.chatter_user_name,
  userLogin: event.chatter_user_login,
  color: event.color,
  text: event.message.text,
});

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
  const chatLive = yield* PubSub.unbounded<ChatLine>();

  yield* Ballast.Artifact("chat", {
    title: "Twitch chat",
    description: "Live chat messages from the broadcaster's channel.",
    entry: "./artifacts/chat/main.tsx",
  });

  yield* Ballast.Api.serve(ChatApi, {
    History: () =>
      Effect.gen(function* () {
        const events = yield* chatMessages.list();
        return events.map(toChatLine);
      }),
    Messages: () => Stream.fromPubSub(chatLive),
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
            Effect.gen(function* () {
              const line = toChatLine(event);
              yield* PubSub.publish(chatLive, line);
              yield* Effect.log(`${event.chatter_user_name}: ${event.message.text}`);
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
    }),
  );
});
