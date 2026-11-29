# @ballast/module-midi

MIDI input and output for devices attached to the streamer's machine. The
package exports two connection kinds: **MIDI input** (`midi-input`) listens to
one input port and publishes events; **MIDI output** (`midi-output`) owns one
output port and executes send requests.

## Script API

```ts
import * as Ballast from "@ballast/core";
import * as Midi from "@ballast/module-midi";

const input = yield* Midi.Input("controller");
const output = yield* Midi.Output("synth");
const device = yield* Ballast.Param.string("device", { options: Midi.outputs(output) });

yield* Midi.NoteOn.subscribe("note-on", input, (event) =>
  Effect.log(`note ${event.note} on channel ${event.channel}`),
);
yield* Midi.RawMessage.subscribe("raw", input, (event) => Effect.log(event.data));

yield* output.noteOn({ device: yield* device, channel: 1, note: 60, velocity: 100 });
```

Topics: `NoteOn`, `NoteOff`, `ControlChange`, `ProgramChange`, `PitchBend`,
`RawMessage`. Channels are 1-16. `ControlChange`, `PitchBend` and
`RawMessage` have subscription history off by default (high-rate floods);
pass a `history` option to opt in. Note On with velocity 0 becomes NoteOff (the
standard running-status form). Pitch bend is signed (-8192..8191, 0 center).
Raw messages always include their status byte; running-status input is
normalized by `MidiDecoder`.

`Midi.Input(slot)` declares an input connection; subscribe topics to it.
`Midi.Output(slot)` declares an output connection and grants the whole
`midi/*` request namespace; output methods on the handle are `noteOn`,
`noteOff`, `controlChange`, `programChange`, `pitchBend` and `raw`. Each
accepts an optional `device` output-port name; without it the driver uses the
connection's configured output. `raw` requires a status byte and validates
every byte.

`Midi.inputs(input)` and `Midi.outputs(output)` take the matching connection
handle and return `ParamOptionSource`s backed by the live port list, for a
device picker. Duplicate port names get ` #2`, ` #3`, ... so they stay
addressable.

## Driver (`@ballast/module-midi/driver`)

Standalone Effect service with native access behind `MidiBackend`:
`connect({ slot, input?, output?, topics })`, `disconnect`, `events`,
`status`, `request`, `options("inputs" | "outputs")`. Tests use
`layerWith(fakeBackend)`. No dependency on `apps/cli`.

The service's ConnectionManager passes the selected port name from connection
settings and the manifest's topics. Bus keys are
`midi-input/<slot>/<topic>`. `events` already carries the key and payload.

## Native addon

`@julusian/midi` 3.8.1 (RtMidi) is imported through its `/lazy` entry inside
each operation and `verifyLibraryLoaded()` turns a missing binding into a
clear `DriverError`.

- Prebuilds use `node-napi-v7` for macOS arm64/x64, Windows x64/ia32/arm64,
  Linux x64/arm64/arm and x64-musl. N-API is ABI-stable, so no Electron
  rebuild is needed; verified under Electron 44.9.1 `ELECTRON_RUN_AS_NODE=1`
  (loading, zero ports listed on this machine).
- In a packaged Electron app, ship `@julusian/midi` under `node_modules` (or
  at least its `prebuilds` directory) outside asar.
- No OS permission is required. On Windows only one application can open an
  input port at a time. macOS CoreMIDI may not report devices plugged in after
  startup; reconnect the connection (or restart the service) to rescan.
