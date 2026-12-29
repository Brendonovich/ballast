import * as Ballast from "@ballast/core";
import { Effect, Stream } from "effect";
import { DashboardApi } from "./src/api.ts";

export const title = "Stream dashboard";

export default Ballast.script(function* () {
  const sceneSwitches = yield* Ballast.Store.counter("sceneSwitches", { initial: 0 });

  const snapshot = () =>
    Effect.gen(function* () {
      return {
        sceneSwitches: yield* sceneSwitches.get,
        at: Date.now(),
      };
    });

  yield* Ballast.Artifact("dashboard", {
    title: "Stream dashboard",
    description: "A counter and a live snapshot stream.",
    entry: "./artifacts/dashboard/main.tsx",
  });

  yield* Ballast.Api.serve(DashboardApi, {
    Snapshot: snapshot,
    ResetCounters: () =>
      Effect.gen(function* () {
        yield* sceneSwitches.reset;
        return yield* sceneSwitches.get;
      }),
    Events: () => Stream.tick("1 second").pipe(Stream.mapEffect(snapshot)),
  });

  yield* Ballast.run(
    Effect.forever(
      Effect.gen(function* () {
        yield* sceneSwitches.increment(1);
        yield* Effect.sleep("1 second");
      }),
    ),
  );
});
