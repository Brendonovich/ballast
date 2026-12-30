import { Effect } from "effect";
import * as Ballast from "@ballast/core";

// @ts-expect-error Intentionally invalid untyped-script behavior
export default Ballast.script(function* () { yield* Effect.void; return 42; });
