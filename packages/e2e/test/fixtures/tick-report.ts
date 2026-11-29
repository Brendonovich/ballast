import * as Ballast from "@ballast/core";
import * as Harness from "@ballast/harness";
import { Effect } from "effect";

/**
 * Reports every harness/tick through harness/echo so the host can count deliveries.
 * Used by the runtime worker lifecycle test.
 */
export default Effect.gen(function* () {
  const prefix = yield* Ballast.Param.string("prefix", { default: ">" });
  const harness = yield* Harness.Connection("main");
  yield* Harness.Tick.subscribe("tick", harness, (tick) =>
    Effect.gen(function* () {
      yield* harness.echo({ text: `${yield* prefix} tick ${tick.n}` });
    }),
  );
});
