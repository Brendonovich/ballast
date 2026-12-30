import { Effect } from "effect";
import * as Ballast from "@ballast/core";

export const credentialProbeKind = "test.credentialProbe";

export default Ballast.script(function* () {
  const host = yield* Ballast.ScriptHost;
  yield* host.declare({ kind: credentialProbeKind, id: "primary" });
  yield* host.declare({ kind: credentialProbeKind, id: "primarySub" });
  yield* host.declare({ kind: credentialProbeKind, id: "secondary" });
  yield* host.addRequirement("primary", { scope: "primary" });
  yield* host.addRequirement("primarySub", { scope: "primarySub" });
  yield* host.addRequirement("secondary", { scope: "secondary" });
  return Effect.void;
});