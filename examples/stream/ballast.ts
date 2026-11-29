import * as Ballast from "@ballast/core";
import * as Harness from "@ballast/harness";
import { Effect } from "effect";
import { startAlerts } from "./src/alerts.ts";

export const title = "Stream";

const script: Ballast.Project = Effect.gen(function* () {
  const harness = yield* Harness.Connection("main");
  yield* startAlerts(harness);
});

export default script;
