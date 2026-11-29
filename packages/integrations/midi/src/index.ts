import * as Ballast from "@ballast/core";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import { INPUT_INTEGRATION, OUTPUT_INTEGRATION, TOPIC_PREFIX } from "./constants.ts";
import type { InputIntegration, OutputIntegration } from "./constants.ts";
import {
  ControlChangeInputSchema,
  ControlChangePayloadSchema,
  NoteOffInputSchema,
  NoteOffPayloadSchema,
  NoteOnInputSchema,
  NoteOnPayloadSchema,
  PitchBendInputSchema,
  PitchBendPayloadSchema,
  ProgramChangeInputSchema,
  ProgramChangePayloadSchema,
  RawInputSchema,
  RawMessagePayloadSchema,
  RequestOutputSchema,
} from "./schema.ts";
import type {
  ControlChangeInput,
  ControlChangePayload,
  NoteOffInput,
  NoteOffPayload,
  NoteOnInput,
  NoteOnPayload,
  PitchBendInput,
  PitchBendPayload,
  ProgramChangeInput,
  ProgramChangePayload,
  RawInput,
  RawMessagePayload,
  RequestOutput,
} from "./schema.ts";

export { INPUT_INTEGRATION, OUTPUT_INTEGRATION, TOPIC_PREFIX } from "./constants.ts";
export type { InputIntegration, OutputIntegration } from "./constants.ts";
export { MAX_MESSAGE_BYTES, MidiDecoder, MidiEncodingError, encodeMessage, encodeRaw, parseMessage } from "./messages.ts";
export type { DecodedMidiMessage, MidiMessage, MidiMessageType } from "./messages.ts";
export {
  ControlChangeInputSchema,
  ControlChangePayloadSchema,
  NoteOffInputSchema,
  NoteOffPayloadSchema,
  NoteOnInputSchema,
  NoteOnPayloadSchema,
  PitchBendInputSchema,
  PitchBendPayloadSchema,
  ProgramChangeInputSchema,
  ProgramChangePayloadSchema,
  RawInputSchema,
  RawMessagePayloadSchema,
  RequestOutputSchema,
} from "./schema.ts";
export type {
  ControlChangeInput,
  ControlChangePayload,
  NoteOffInput,
  NoteOffPayload,
  NoteOnInput,
  NoteOnPayload,
  PitchBendInput,
  PitchBendPayload,
  ProgramChangeInput,
  ProgramChangePayload,
  RawInput,
  RawMessagePayload,
  RequestOutput,
} from "./schema.ts";

/** An input port slot: subscribe to topics on it, it cannot send requests. */
export interface MidiInput extends Ballast.ConnectionRef<InputIntegration> {}

/** An output port slot: send messages through its request methods. */
export interface MidiOutput extends Ballast.ConnectionRef<OutputIntegration> {
  readonly noteOn: (
    input: NoteOnInput,
  ) => Effect.Effect<RequestOutput, Ballast.ConnectionRequestError, Ballast.Runtime>;
  readonly noteOff: (
    input: NoteOffInput,
  ) => Effect.Effect<RequestOutput, Ballast.ConnectionRequestError, Ballast.Runtime>;
  readonly controlChange: (
    input: ControlChangeInput,
  ) => Effect.Effect<RequestOutput, Ballast.ConnectionRequestError, Ballast.Runtime>;
  readonly programChange: (
    input: ProgramChangeInput,
  ) => Effect.Effect<RequestOutput, Ballast.ConnectionRequestError, Ballast.Runtime>;
  readonly pitchBend: (
    input: PitchBendInput,
  ) => Effect.Effect<RequestOutput, Ballast.ConnectionRequestError, Ballast.Runtime>;
  /** Send a complete raw message. The first byte must be a status byte. */
  readonly raw: (
    input: RawInput,
  ) => Effect.Effect<RequestOutput, Ballast.ConnectionRequestError, Ballast.Runtime>;
}

const call = <A, B>(
  host: Ballast.RequestHostService,
  connection: Ballast.ConnectionRef<OutputIntegration>,
  request: string,
  inputSchema: Schema.Codec<A, unknown, never, never>,
  outputSchema: Schema.Codec<B, unknown, never, never>,
  input: A,
): Effect.Effect<B, Ballast.ConnectionRequestError, Ballast.Runtime> =>
  host.granted<A, B>({
    integration: OUTPUT_INTEGRATION,
    slot: connection.slot,
    request,
    scopes: [],
    key: OUTPUT_INTEGRATION + "/" + connection.slot + "/" + request,
    inputSchema,
    outputSchema,
  })(input);

/**
 * Declare a logical MIDI input slot. The connection's `input` setting chooses
 * the physical port; inbound messages are published as topics.
 */
export const Input = (slot: string): Effect.Effect<MidiInput> =>
  Ballast.Connection<InputIntegration>({
    integration: INPUT_INTEGRATION,
    slot,
    location: "local",
  });

/**
 * Declare a logical MIDI output slot. The connection's `output` setting is the
 * default port; sending is granted for the whole `midi/*` request namespace.
 */
export const Output = (
  slot: string,
): Effect.Effect<MidiOutput, never, Ballast.RequestHost> =>
  Effect.gen(function* () {
    const connection = yield* Ballast.Connection<OutputIntegration>({
      integration: OUTPUT_INTEGRATION,
      slot,
      location: "local",
      requests: ["midi/*"],
    });
    const host = yield* Ballast.RequestHost;
    return {
      ...connection,
      noteOn: (input) =>
        call(host, connection, "midi/noteOn", NoteOnInputSchema, RequestOutputSchema, input),
      noteOff: (input) =>
        call(host, connection, "midi/noteOff", NoteOffInputSchema, RequestOutputSchema, input),
      controlChange: (input) =>
        call(
          host,
          connection,
          "midi/controlChange",
          ControlChangeInputSchema,
          RequestOutputSchema,
          input,
        ),
      programChange: (input) =>
        call(
          host,
          connection,
          "midi/programChange",
          ProgramChangeInputSchema,
          RequestOutputSchema,
          input,
        ),
      pitchBend: (input) =>
        call(host, connection, "midi/pitchBend", PitchBendInputSchema, RequestOutputSchema, input),
      raw: (input) =>
        call(host, connection, "midi/raw", RawInputSchema, RequestOutputSchema, input),
    };
  });

export const NoteOn = Ballast.Topic<NoteOnPayload, InputIntegration>({
  integration: INPUT_INTEGRATION,
  topic: `${TOPIC_PREFIX}/NoteOn`,
  schema: NoteOnPayloadSchema,
});

/** Also fires for Note On messages with velocity 0. */
export const NoteOff = Ballast.Topic<NoteOffPayload, InputIntegration>({
  integration: INPUT_INTEGRATION,
  topic: `${TOPIC_PREFIX}/NoteOff`,
  schema: NoteOffPayloadSchema,
});

export const ControlChange = Ballast.Topic<ControlChangePayload, InputIntegration>({
  integration: INPUT_INTEGRATION,
  topic: `${TOPIC_PREFIX}/ControlChange`,
  schema: ControlChangePayloadSchema,
  history: false,
});

export const ProgramChange = Ballast.Topic<ProgramChangePayload, InputIntegration>({
  integration: INPUT_INTEGRATION,
  topic: `${TOPIC_PREFIX}/ProgramChange`,
  schema: ProgramChangePayloadSchema,
});

/** Signed bend, -8192 to 8191 with 0 at center. */
export const PitchBend = Ballast.Topic<PitchBendPayload, InputIntegration>({
  integration: INPUT_INTEGRATION,
  topic: `${TOPIC_PREFIX}/PitchBend`,
  schema: PitchBendPayloadSchema,
  history: false,
});

/** Every message from the input, including ones without a typed topic. */
export const RawMessage = Ballast.Topic<RawMessagePayload, InputIntegration>({
  integration: INPUT_INTEGRATION,
  topic: `${TOPIC_PREFIX}/RawMessage`,
  schema: RawMessagePayloadSchema,
  history: false,
});

/** Dynamic string options backed by the machine's MIDI input ports. */
export const inputs = (
  connection: Ballast.ConnectionRef<InputIntegration>,
): Ballast.ParamOptionSource => ({
  integration: INPUT_INTEGRATION,
  slot: connection.slot,
  source: "inputs",
});

/** Dynamic string options backed by the machine's MIDI output ports. */
export const outputs = (
  connection: Ballast.ConnectionRef<OutputIntegration>,
): Ballast.ParamOptionSource => ({
  integration: OUTPUT_INTEGRATION,
  slot: connection.slot,
  source: "outputs",
});
