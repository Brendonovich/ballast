import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { KeyboardBackend, layerWith } from "./index.ts";
import type { KeyboardBackendService, NativeKeyEvent } from "./index.ts";

const keyEvent = (type: "keydown" | "keyup", keycode: number): NativeKeyEvent => ({
  type,
  keycode,
  time: Date.now(),
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
});

const keyboardBackend: KeyboardBackendService = {
  platform: process.platform,
  permission: Effect.succeed("granted"),
  listen: (onEvent) =>
    Effect.gen(function* () {
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* Effect.sleep("1000 millis");
            onEvent(keyEvent("keydown", 0x003b));
            yield* Effect.sleep("50 millis");
            onEvent(keyEvent("keyup", 0x003b));
          }),
        ),
      );
    }),
  keyTap: () => Effect.void,
  keyToggle: () => Effect.void,
};

/** Deterministic fake input for BALLAST_DEV_FAKE_INPUT=1; no native addon. */
export const devKeyboardLayer = layerWith(Layer.succeed(KeyboardBackend, keyboardBackend));
