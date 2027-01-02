import assert from "node:assert/strict";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect } from "effect";
import { planScript, runScript } from "@ballast/core";
import { lifxResources } from "../packages/lifx/src/resource.ts";

const fixture = new URL("./lifx-resource.fixture.ts", import.meta.url).pathname;
const config = {
  resources: {
    bedroom: { host: "192.168.0.59" },
    enderman: { host: "192.168.0.141" },
  },
};

test("LIFX socket resources are config-free and bulbs depend on them", async () => {
  const manifest = await Effect.runPromise(
    planScript(fixture, lifxResources).pipe(Effect.provide(NodePath.layer)),
  );
  const socket = manifest.declarations.find((item) => item.id === "lights");
  assert.equal(socket?.kind, "lifx.socket");
  assert.equal(socket?.configOptional, true);
  const schema = manifest.configSchema as {
    required: Array<string>;
    properties: { resources: { required: Array<string> } };
  };
  assert.deepEqual(schema.required, ["resources"]);
  assert.deepEqual(schema.properties.resources.required, ["bedroom", "enderman"]);
  const bulb = manifest.declarations.find((item) => item.id === "bedroom");
  assert.ok(
    bulb?.requirements.some(
      (requirement) =>
        typeof requirement === "object" &&
        requirement !== null &&
        (requirement as { type?: unknown }).type === "ballast.resource-dependency" &&
        (requirement as { id?: unknown }).id === "lights",
    ),
  );
});

test("runtime connects a config-free socket and injects it into bulbs", async () => {
  await Effect.runPromise(
    runScript(fixture, lifxResources, config).pipe(Effect.provide(NodePath.layer)),
  );
});

test("bulb without config still fails validation", async () => {
  const result = await Effect.runPromise(
    Effect.exit(
      runScript(fixture, lifxResources, {
        resources: { bedroom: { host: "192.168.0.59" } },
      }).pipe(
        Effect.provide(NodePath.layer),
      ),
    ),
  );
  assert.equal(result._tag, "Failure");
});
