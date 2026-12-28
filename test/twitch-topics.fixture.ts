import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as Twitch from "@ballast/twitch";

export default Ballast.script(function* () {
  const broadcaster = yield* Twitch.Account("broadcaster");
  const bot = yield* Twitch.Account("bot");

  const chat = yield* Twitch.ChatMessage.subscribe(bot, { id: "chat", broadcaster });
  const raid = yield* Twitch.Raid.subscribe(broadcaster, { id: "raid", direction: "outgoing" });

  yield* Ballast.run(
    Effect.all(
      [
        chat.forEach((event) =>
          Effect.log(
            `chat:${event.broadcaster_user_login}:${event.chatter_user_login}:${event.message.text}`,
          ),
        ),
        raid.forEach((event) =>
          Effect.log(`raid:${event.from_broadcaster_user_login}:${event.viewers}`),
        ),
      ],
      { concurrency: "unbounded" },
    ),
  );
});