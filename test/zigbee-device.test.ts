import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect, Exit, Fiber } from "effect";
import { planScript, runScript } from "@ballast/core";
import {
  makeZigbeeNetworkResource,
  zigbeeDeviceResource,
} from "../packages/zigbee/src/index.ts";
import {
  FakeZigbeeController,
  ikeaRemoteDevice,
  makeZigbeeMessage,
} from "./zigbee-fake.ts";
import { zigbeeDeviceFixtureState } from "./zigbee-device.fixture.ts";

const fixture = resolve(import.meta.dirname, "./zigbee-device.fixture.ts");

const waitFor = (predicate: () => boolean) =>
  Effect.gen(function* () {
    while (!predicate()) {
      yield* Effect.sleep("5 millis");
    }
  }).pipe(Effect.timeout("2 seconds"));

const reset = () => {
  zigbeeDeviceFixtureState.ready = false;
  zigbeeDeviceFixtureState.info = undefined;
  zigbeeDeviceFixtureState.handleInfo = undefined;
  zigbeeDeviceFixtureState.events = [];
};

test("plans zigbee.network and zigbee.device resources with config schemas", async () => {
  const manifest = await Effect.runPromise(
    planScript(fixture, [makeZigbeeNetworkResource(), zigbeeDeviceResource]).pipe(
      Effect.provide(NodePath.layer),
    ),
  );
  assert.deepEqual(
    manifest.declarations.map((item) => item.id + ":" + item.kind).sort(),
    ["remote:zigbee.device", "zigbee:zigbee.network"],
  );
  const schema = manifest.configSchema as {
    required?: Array<string>;
    properties: { resources: { required?: Array<string> } };
  };
  assert.deepEqual(schema.required, ["resources"]);
  assert.deepEqual(schema.properties.resources.required, ["zigbee", "remote"]);
});

test("device handles filter network events and resolve info through the network", async () => {
  reset();
  const dataRoot = mkdtempSync(join(tmpdir(), "ballast-zigbee-device-"));
  const otherDevice = {
    ieeeAddr: "0x00158d000a1b2c3d",
    modelID: "TRADFRI remote control",
    manufacturerName: "IKEA of Sweden",
    type: "EndDevice",
    meta: {},
  } as const;
  const fake = new FakeZigbeeController();
  fake.devices = [ikeaRemoteDevice, otherDevice];
  const fiber = Effect.runFork(
    runScript(
      fixture,
      [makeZigbeeNetworkResource({ createController: () => fake }), zigbeeDeviceResource],
      {
        resources: {
          zigbee: { reconnectDelayMs: 10 },
          remote: { ieee: "0XBC33ACFFFE1EDB9B" },
        },
      },
      { dataRoot },
    ).pipe(Effect.provide(NodePath.layer)),
  );
  try {
    await Effect.runPromise(waitFor(() => zigbeeDeviceFixtureState.ready));
    assert.equal(zigbeeDeviceFixtureState.info?.ieee, "0xbc33acfffe1edb9b");
    assert.equal(zigbeeDeviceFixtureState.info?.modelId, "TRADFRI remote control");
    assert.equal(zigbeeDeviceFixtureState.handleInfo?.ieee, "0xbc33acfffe1edb9b");
    assert.equal(existsSync(join(dataRoot, "zigbee")), true);

    fake.emit(
      "message",
      makeZigbeeMessage({
        type: "commandToggle",
        cluster: "genOnOff",
        data: {},
        device: otherDevice,
      }),
    );
    fake.emit(
      "message",
      makeZigbeeMessage({ type: "commandToggle", cluster: "genOnOff" }),
    );
    await Effect.runPromise(
      waitFor(() => zigbeeDeviceFixtureState.events.length >= 1),
    );
    await Effect.runPromise(Effect.sleep("20 millis"));
    assert.equal(zigbeeDeviceFixtureState.events.length, 1);
    assert.equal(zigbeeDeviceFixtureState.events[0]?.ieee, "0xbc33acfffe1edb9b");
    assert.equal(zigbeeDeviceFixtureState.events[0]?.action, "toggle");
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber));
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("rejects an invalid device ieee before connecting any resource", async () => {
  reset();
  let created = 0;
  const result = await Effect.runPromise(
    Effect.exit(
      runScript(
        fixture,
        [
          makeZigbeeNetworkResource({
            createController: () => {
              created += 1;
              return new FakeZigbeeController();
            },
          }),
          zigbeeDeviceResource,
        ],
        {
          resources: {
            zigbee: { reconnectDelayMs: 10 },
            remote: { ieee: "bc33acfffe1edb9b" },
          },
        },
      ).pipe(Effect.provide(NodePath.layer)),
    ),
  );
  assert.equal(Exit.isFailure(result), true);
  assert.equal(created, 0);
});
