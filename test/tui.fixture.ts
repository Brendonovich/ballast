import { Effect, Stream } from "effect";
import * as Ballast from "@ballast/core";

export const probeKind = "test.probe";

interface Tick {
  readonly kind: string;
  readonly value: number;
}

export default Ballast.script(function* () {
  const host = yield* Ballast.ScriptHost;
  yield* host.declare({ kind: probeKind, id: "probe" });

  const ticker = yield* Ballast.makeSubscription<Tick>(
    { id: "ticker", display: "Ticker" },
    (publish) =>
      Effect.gen(function* () {
        yield* Effect.log("producer started");
        yield* Effect.sleep("20 millis");
        yield* publish({ kind: "tick", value: 42 });
        yield* Effect.sleep("20 millis");
      }),
    { "ballast.event.type": "tick", "ballast.integration": "test" },
  );

  yield* Ballast.run(
    Effect.gen(function* () {
      yield* Effect.log("script started");
      yield* ticker.forEach(
        (stream) => stream.pipe(Stream.take(1)),
        (event) => Effect.log(`handled ${event.kind} ${event.value}`),
      );
    }),
  );
});
