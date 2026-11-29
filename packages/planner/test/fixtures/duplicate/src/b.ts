import * as Ballast from "@ballast/core";
import { Effect } from "effect";

const tick = Ballast.Topic<{ n: number }, "harness">({
  integration: "harness",
  topic: "harness/tick",
});

export const b = (connection: Ballast.ConnectionRef<"harness">) =>
  Effect.gen(function* () {
    yield* tick.subscribe("same-name", connection, () => Effect.void);
  });
