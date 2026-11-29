import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { plan } from "@ballast/planner";

const example = fileURLToPath(new URL("../../../../examples/midi-cc.ts", import.meta.url));
const callRequest = fileURLToPath(new URL("./fixtures/call-request.ts", import.meta.url));

describe("plan MIDI scripts", () => {
  it.effect("declares separate input and output connections", () =>
    Effect.gen(function* () {
      const manifest = yield* plan(example);

      expect(manifest.connections).toEqual([
        { integration: "midi-input", slot: "controller", location: "local" },
        { integration: "midi-output", slot: "synth", location: "local" },
      ]);
      expect(manifest.topics.map((topic) => [topic.integration, topic.slot, topic.topic])).toEqual([
        ["midi-input", "controller", "midi/ControlChange"],
        ["midi-input", "controller", "midi/RawMessage"],
      ]);
      expect(manifest.requests).toEqual([
        { integration: "midi-output", slot: "synth", request: "midi/*", scopes: [] },
      ]);
      expect(manifest.params[0]?.options).toEqual({
        integration: "midi-output",
        slot: "synth",
        source: "outputs",
      });
    }),
  );

  it.effect("kills the plan client when init sends a note", () =>
    Effect.gen(function* () {
      const error = yield* plan(callRequest).pipe(Effect.flip);
      expect(error.message).toContain("RequestCalledDuringPlanError");
    }),
  );
});
