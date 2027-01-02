import { Effect } from "effect";
import * as Ballast from "@ballast/core";

export const resourceDataKind = "test.data";

export default Ballast.script(function* () {
  const host = yield* Ballast.ScriptHost;
  yield* host.declare({ kind: resourceDataKind, id: "my.resource/id" });
  const key = Ballast.resourceRuntimeKey<{ readonly path: string }>("my.resource/id");
  return Effect.gen(function* () {
    const runtime = yield* Ballast.Runtime;
    yield* runtime.get(key);
  });
});
