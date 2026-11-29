import * as Ballast from "@ballast/core";
import * as Midi from "@ballast/module-midi";
import { Effect } from "effect";

export default Effect.gen(function* () {
  const input = yield* Midi.Input("controller");
  const midi = yield* Midi.Output("synth");
  const output = yield* Ballast.Param.string("output", {
    title: "MIDI output",
    options: Midi.outputs(midi),
  });
  yield* Midi.ControlChange.subscribe("control-change", input, (event) =>
    Effect.gen(function* () {
      if (event.control !== 7) return;
      yield* midi.noteOn({
        device: yield* output,
        channel: event.channel,
        note: 60,
        velocity: 100,
      });
    }),
  );

  yield* Midi.RawMessage.subscribe("raw-message", input, (event) =>
    Effect.log(`raw ${event.data.join(" ")}`),
  );
}) satisfies Ballast.Project;
