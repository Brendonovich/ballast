import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { planScript, preflightScript, runScript, type ResourceDefinition } from "@ballast/core";
import { lifetimeState } from "./runtime-lifetime.fixture.ts";

const fixture = resolve(import.meta.dirname, "./runtime-lifetime.fixture.ts");
const resource: ResourceDefinition<{}, {}> = {
  kind: "test.lifetime",
  config: Schema.Struct({}),
  connect: () => Effect.acquireRelease(
    Effect.sync(() => { lifetimeState.events.push("resource:connected"); return {}; }),
    () => Effect.sync(() => { lifetimeState.events.push("resource:finalized"); }),
  ),
};
const config = { resources: { lifetime: {} } };
const run = () => Effect.runPromise(
  runScript(fixture, [resource], config).pipe(
    Effect.provide(NodePath.layer),
    Effect.timeout("3 seconds"),
  ),
);

test("plan, preflight and validateOnly collect subscription requirements without running the program", async () => {
  lifetimeState.events = [];
  const manifest = await Effect.runPromise(planScript(fixture, [resource]).pipe(Effect.provide(NodePath.layer)));
  assert.deepEqual(manifest.declarations[0]?.requirements, [{ subscription: "lifetime" }]);
  await Effect.runPromise(preflightScript(fixture, [resource], config).pipe(Effect.provide(NodePath.layer)));
  await Effect.runPromise(runScript(fixture, [resource], config, { validateOnly: true }).pipe(Effect.provide(NodePath.layer)));
  assert.deepEqual(lifetimeState.events, []);
});

for (const mode of ["complete", "program-fails", "producer-fails", "producer-completes"] as const) {
  test(`runtime lifetime: ${mode}`, async () => {
    lifetimeState.mode = mode;
    lifetimeState.events = [];
    if (mode === "program-fails") await assert.rejects(run, /program boom/);
    else if (mode === "producer-fails") await assert.rejects(run, /producer boom/);
    else await run();
    const events = lifetimeState.events;
    assert.ok(events.includes("producer:started"));
    assert.ok(events.includes("program:started"));
    assert.ok(events.includes(mode === "producer-fails" ? "program:interrupted" : "program:finalized"));
    assert.ok(events.includes(mode === "complete" || mode === "program-fails" ? "producer:interrupted" : "producer:finalized"));
    if (mode === "producer-completes") assert.ok(events.includes("program:after-producer"));
    assert.equal(events.at(-1), "resource:finalized");
    assert.equal(events.filter((event) => event === "resource:finalized").length, 1);
  });
}

for (const name of ["missing-program", "incorrect-program"]) {
  test(`rejects ${name} in every phase`, async () => {
    const path = resolve(import.meta.dirname, `./${name}.fixture.ts`);
    for (const effect of [
      planScript(path, []),
      preflightScript(path, [], {}),
      runScript(path, [], {}),
      runScript(path, [], {}, { validateOnly: true }),
    ]) {
      await assert.rejects(
        () => Effect.runPromise(effect.pipe(Effect.provide(NodePath.layer))),
        /initializer must return a runtime Effect; return Effect\.void/,
      );
    }
  });
}
