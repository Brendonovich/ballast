import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { MidiBackend, layerWith } from "./index.ts";
import type { MidiBackendService } from "./index.ts";

const midiBackend: MidiBackendService = {
  platform: process.platform,
  ports: Effect.succeed({ inputs: ["Fake Controller"], outputs: ["Fake Synth"] }),
  openInput: (_name, onMessage) =>
    Effect.gen(function* () {
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* Effect.sleep("1000 millis");
            onMessage([0x90, 60, 100]);
          }),
        ),
      );
    }),
  openOutput: () =>
    Effect.succeed({
      send: () => Effect.void,
    }),
};

/** Deterministic fake input for BALLAST_DEV_FAKE_INPUT=1; no native addon. */
export const devMidiLayer = layerWith(Layer.succeed(MidiBackend, midiBackend));
