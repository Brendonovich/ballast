import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Ballast from "@ballast/core";
import * as Harness from "@ballast/harness";
import type * as Scope from "effect/Scope";

const SLOT = "main"; // Default slot for `ballast run`; the service passes its own.

export const startHarnessDriver = (
  publish: (topicKey: string, payload: unknown) => void,
  slot = SLOT,
): Effect.Effect<never, never, Scope.Scope> =>
  Effect.gen(function* () {
    const connection: Ballast.ConnectionRef<Harness.Integration> = {
      integration: Harness.INTEGRATION,
      slot,
      location: "local",
    };
    const tickKey = Harness.Tick.key(connection);
    const chatKey = Harness.Chat.key(connection);
    let tick = 0;
    let chat = 0;

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          yield* Effect.sleep("1 second");
          tick += 1;
          publish(tickKey, { n: tick });
        }),
      ),
    );

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          yield* Effect.sleep("3 seconds");
          chat += 1;
          publish(chatKey, { text: `hello chat ${chat}` });
        }),
      ),
    );

    return yield* Effect.never;
  });

/** Serve the harness integration's requests from the agent. */
export const handleHarnessRequest = (
  request: string,
  input: unknown,
): Effect.Effect<unknown, string> => {
  if (request !== "harness/echo") {
    return Effect.fail(`Unknown harness request "${request}"`);
  }

  return Effect.try({
    try: () => Schema.decodeUnknownSync(Harness.EchoInputSchema)(input),
    catch: (cause) =>
      `Invalid harness/echo input: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
  }).pipe(Effect.map((decoded) => ({ text: decoded.text })));
};
