import * as Keyboard from "@ballast/module-keyboard";
import { Effect } from "effect";

// Deliberately invalid: init calls a request. The planner must report it.
export default Effect.gen(function* () {
  const keyboard = yield* Keyboard.output;
  yield* keyboard.tap({ key: "F1" }).pipe(Effect.orDie);
});
