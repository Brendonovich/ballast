import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import * as Twitch from "@ballast/twitch";

// Compile-time guard: plan/script init cannot call a Helix request client.
// @ts-expect-error sendChat requires Runtime, which script init does not provide
export const invalidPlan = Ballast.script(function* () {
  const broadcaster = yield* Twitch.Account("broadcaster");
  const sendChat = yield* broadcaster.helix("sendChatMessage");
  yield* sendChat({ broadcaster_id: "1", sender_id: "1", message: "nope" });
  return Effect.void;
});
