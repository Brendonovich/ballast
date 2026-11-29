import * as Ballast from "@ballast/core";
import * as Harness from "@ballast/harness";
import { Effect } from "effect";

export default Effect.gen(function* () {
  const prefix = yield* Ballast.Param.string("prefix", { title: "Prefix", default: ">" });
  const harness = yield* Harness.Connection("main");
  yield* Harness.Tick.subscribe("tick", harness, (tick) =>
    Effect.gen(function* () {
      const { text } = yield* harness.echo({ text: `${yield* prefix} tick ${tick.n}` });
      yield* Effect.log(text);
    }),
  );
}) satisfies Ballast.Project;
