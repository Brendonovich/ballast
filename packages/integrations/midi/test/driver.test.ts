import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Driver, MidiBackend, layerWith } from "../src/driver/index.ts";
import type { MidiBackendService, MidiOutputPort } from "../src/driver/index.ts";

const makeFake = () => {
  const inputs = new Map<string, (data: ReadonlyArray<number>) => void>();
  const sent: Array<ReadonlyArray<number>> = [];
  const service: MidiBackendService = {
    platform: "test",
    ports: Effect.succeed({ inputs: ["Controller"], outputs: ["Synth"] }),
    openInput: (name, onMessage) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          inputs.set(name, onMessage);
        }),
        () =>
          Effect.sync(() => {
            inputs.delete(name);
          }),
      ),
    openOutput: () =>
      Effect.acquireRelease(
        Effect.sync(
          (): MidiOutputPort => ({
            send: (data) =>
              Effect.sync(() => {
                sent.push([...data]);
              }),
          }),
        ),
        () => Effect.void,
      ),
  };
  return { layer: Layer.succeed(MidiBackend, service), inputs, sent };
};

describe("MIDI driver resources", () => {
  it.live("an output connection starts without an input port", () => {
    const fake = makeFake();
    return Effect.gen(function* () {
      const driver = yield* Driver;
      yield* driver.connect({ slot: "synth", topics: [], output: "Synth" });

      expect((yield* driver.status).state).toBe("connected");
      yield* driver.request("midi/noteOn", { channel: 1, note: 60, velocity: 100 });
      expect(fake.sent).toEqual([[0x90, 60, 100]]);
    }).pipe(Effect.provide(layerWith(fake.layer)));
  });

  it.live("input events carry the midi-input kind and bus key", () => {
    const fake = makeFake();
    return Effect.gen(function* () {
      const driver = yield* Driver;
      const events = yield* driver.events.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.sleep("10 millis");

      yield* driver.connect({
        slot: "controller",
        input: "Controller",
        topics: [{ topic: "midi/NoteOn" }],
      });
      for (const listener of fake.inputs.values()) listener([0x90, 60, 100]);

      const [event] = Array.from(yield* Fiber.join(events));
      expect(event?.integration).toBe("midi-input");
      expect(event?.key).toBe("midi-input/controller/midi/NoteOn");
      expect(event?.payload).toEqual({ channel: 1, note: 60, velocity: 100 });
    }).pipe(Effect.provide(layerWith(fake.layer)));
  });
});
