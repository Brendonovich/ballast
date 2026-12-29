import * as Ballast from "@ballast/core";
import { Effect, Schema, Stream } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

export const DashboardApi = RpcGroup.make(
  Rpc.make("Get", { success: Schema.Number }),
  Rpc.make("Increment", { success: Schema.Number }),
  Rpc.make("Ticks", { stream: true, success: Schema.Number }),
);

export default Ballast.script(function* () {
  const count = yield* Ballast.Store.counter("count", { initial: 2 });

  yield* Ballast.Api.serve(DashboardApi, {
    Get: () => count.get,
    Increment: () => count.increment(1),
    Ticks: () => Stream.make(1, 2, 3),
  });

  yield* Ballast.run(Effect.never);
});
