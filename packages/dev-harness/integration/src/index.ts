import * as Ballast from "@ballast/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const INTEGRATION = "harness";
export type Integration = typeof INTEGRATION;

export interface TickPayload {
  readonly n: number;
}

export interface ChatPayload {
  readonly text: string;
}

export interface EchoInput {
  readonly text: string;
}

export interface EchoOutput {
  readonly text: string;
}

export const TickPayloadSchema = Schema.Struct({ n: Schema.Number });
export const ChatPayloadSchema = Schema.Struct({ text: Schema.String });
export const EchoInputSchema = Schema.Struct({ text: Schema.String });
export const EchoOutputSchema = Schema.Struct({ text: Schema.String });

export interface HarnessClient extends Ballast.ConnectionRef<Integration> {
  /** Echo text back. The plan client dies if it is called. */
  readonly echo: (
    input: EchoInput,
  ) => Effect.Effect<EchoOutput, Ballast.ConnectionRequestError, Ballast.Runtime>;
}

const call = <A, B>(
  host: Ballast.RequestHostService,
  connection: Ballast.ConnectionRef<Integration>,
  request: string,
  inputSchema: Schema.Codec<A, unknown, never, never>,
  outputSchema: Schema.Codec<B, unknown, never, never>,
  input: A,
): Effect.Effect<B, Ballast.ConnectionRequestError, Ballast.Runtime> =>
  host.granted<A, B>({
    integration: INTEGRATION,
    slot: connection.slot,
    request,
    scopes: [],
    key: INTEGRATION + "/" + connection.slot + "/" + request,
    inputSchema,
    outputSchema,
  })(input);

/**
 * A local harness connection slot. The connection grants the whole
 * `harness/*` request namespace; `echo` is a method on the handle.
 */
export const Connection = (
  slot: string,
): Effect.Effect<HarnessClient, never, Ballast.RequestHost> =>
  Effect.gen(function* () {
    const connection = yield* Ballast.Connection<Integration>({
      integration: INTEGRATION,
      slot,
      location: "local",
      requests: ["*"],
    });
    const host = yield* Ballast.RequestHost;
    return {
      ...connection,
      echo: (input) =>
        call(host, connection, "harness/echo", EchoInputSchema, EchoOutputSchema, input),
    };
  });

/**
 * The agent's local tick driver emits one event per second. Subscribe with
 * `Harness.Tick.subscribe("tick", harness, (tick) => ...)`.
 */
export const Tick = Ballast.Topic<TickPayload, Integration>({
  integration: INTEGRATION,
  topic: "harness/tick",
  scopes: ["harness:read"],
  schema: TickPayloadSchema,
  // One tick per second is noise unless a subscription opts in.
  history: false,
});

/** The driver emits one chat message roughly every 3s. */
export const Chat = Ballast.Topic<ChatPayload, Integration>({
  integration: INTEGRATION,
  topic: "harness/chat",
  scopes: ["harness:chat"],
  schema: ChatPayloadSchema,
});
