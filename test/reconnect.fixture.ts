import { Effect } from "effect";
import * as Ballast from "@ballast/core";

export const reconnectKind = "test.reconnect";

interface FlakyCapability {
  readonly value: string;
}

export default Ballast.script(function* () {
  const host = yield* Ballast.ScriptHost;
  yield* host.declare({ kind: reconnectKind, id: "flaky" });
  const key = Ballast.resourceRuntimeKey<FlakyCapability>("flaky");
  return Effect.gen(function* () {
    yield* Effect.log("program started");
    const runtime = yield* Ballast.Runtime;
    const capability = yield* runtime.get(key);
    yield* Effect.log(`connected value ${capability.value}`);
  });
});
