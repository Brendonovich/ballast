import { Effect } from "effect";
import { HttpClient } from "effect/http";
import * as Ballast from "@ballast/core";

export const httpClientState = {
  program: false,
  producer: false,
};

export default Ballast.script(function* () {
  const events = yield* Ballast.makeSubscription<never>(
    { id: "http-client" },
    () =>
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        httpClientState.producer = typeof http.execute === "function";
        return yield* Effect.never;
      }),
  );

  return Effect.all(
    [
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        httpClientState.program = typeof http.execute === "function";
        yield* Effect.never;
      }),
      events.forEach(() => Effect.void),
    ],
    { concurrency: "unbounded", discard: true },
  );
});
