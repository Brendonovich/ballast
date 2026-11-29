import { Effect } from "effect";
import * as Midi from "../../src/index.ts";

/** Plan must kill this: init may declare a request, never call it. */
export default Effect.gen(function* () {
    const midi = yield* Midi.Output("synth");
    yield* midi.noteOn({ channel: 1, note: 60, velocity: 100 });
});
