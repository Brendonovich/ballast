import * as Ballast from "@ballast/core";
import * as Keyboard from "@ballast/module-keyboard";
import { Effect } from "effect";

export default Effect.gen(function* () {
  const keyboard = yield* Keyboard.output;

  yield* Keyboard.Hotkey.subscribe(
    "hotkey",
    (event) =>
      Effect.gen(function* () {
        yield* Effect.log(`hotkey ${event.combo}`);
        yield* keyboard.tap({ key: "F2" });
      }),
    { keys: ["Ctrl", "Shift", "F1"] },
  );

  yield* Keyboard.KeyDown.subscribe("key-down", (event) =>
    Effect.log(`key ${event.key} down`),
  );
}) satisfies Ballast.Project;
