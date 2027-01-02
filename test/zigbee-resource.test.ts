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
  type ZigbeeNetworkConfigType,
} from "../packages/zigbee/src/index.ts";
import {
  FakeZigbeeController,
  ikeaRemoteDevice,
  makeZigbeeMessage,
} from "./zigbee-fake.ts";
import { zigbeeFixtureState } from "./zigbee-resource.fixture.ts";

const fixture = resolve(import.meta.dirname, "./zigbee-resource.fixture.ts");

const installConfig = (overrides: Partial<ZigbeeNetworkConfigType> = {}) =>
  ({
    resources: {
      zigbee: {
        databaseDirectory: "/tmp/ballast-zigbee-resource-test",
        reconnectDelayMs: 10,
        ...overrides,
      },
    },
  }) satisfies { resources: Record<string, ZigbeeNetworkConfigType> };

const waitFor = (predicate: () => boolean) =>
  Effect.gen(function* () {
    while (!predicate()) {
      yield* Effect.sleep("5 millis");
    }
  });

const resetFixtureState = () => {
  zigbeeFixtureState.exercise = true;
  zigbeeFixtureState.ready = false;
  zigbeeFixtureState.events = [];
  zigbeeFixtureState.devices = [];
  zigbeeFixtureState.permitJoinCalls = [];
  zigbeeFixtureState.handleDevices = 0;
};

test("plans a zigbee.network resource with its config schema", async () => {
  const manifest = await Effect.runPromise(
    planScript(fixture, [makeZigbeeNetworkResource()]).pipe(
      Effect.provide(NodePath.layer),
    ),
  );
  const declaration = manifest.declarations.find((item) => item.id === "zigbee");
  assert.equal(declaration?.kind, "zigbee.network");
  const schema = manifest.configSchema as {
    required?: Array<string>;
    properties: { resources: { required?: Array<string> } };
  };
  assert.deepEqual(schema.required, ["resources"]);
  assert.deepEqual(schema.properties.resources.required, ["zigbee"]);
});

test("runs a network resource through direct methods, .handle and event subscription", async () => {
  resetFixtureState();
  const fake = new FakeZigbeeController();
  fake.devices = [ikeaRemoteDevice];
  const fiber = Effect.runFork(
    runScript(
      fixture,
      [makeZigbeeNetworkResource({ createController: () => fake })],
      installConfig(),
    ).pipe(Effect.provide(NodePath.layer)),
  );

  await Effect.runPromise(waitFor(() => zigbeeFixtureState.ready).pipe(Effect.timeout("2 seconds")));
  fake.emit(
    "message",
    makeZigbeeMessage({ type: "commandToggle", cluster: "genOnOff" }),
  );
  await Effect.runPromise(
    waitFor(() => zigbeeFixtureState.events.length >= 1).pipe(Effect.timeout("2 seconds")),
  );
  await Effect.runPromise(Fiber.interrupt(fiber));

  assert.deepEqual(
    zigbeeFixtureState.devices.map((device) => ({
      ieee: device.ieee,
      modelId: device.modelId,
      manufacturerName: device.manufacturerName,
    })),
    [
      {
        ieee: "0xbc33acfffe1edb9b",
        modelId: "TRADFRI remote control",
        manufacturerName: "IKEA of Sweden",
      },
    ],
  );
  assert.equal(zigbeeFixtureState.handleDevices, 1);
  assert.deepEqual(fake.permitJoinCalls, [30, 15]);
  assert.deepEqual(zigbeeFixtureState.permitJoinCalls, [30, 15]);
  assert.equal(zigbeeFixtureState.events[0]?.action, "toggle");
  assert.equal(zigbeeFixtureState.events[0]?.ieee, "0xbc33acfffe1edb9b");
});

test("keeps running when coordinator startup fails and rejects invalid config", async () => {
  resetFixtureState();
  zigbeeFixtureState.exercise = false;
  const fake = new FakeZigbeeController({
    start: async () => {
      throw new Error("COM8 not available");
    },
  });
  const fiber = Effect.runFork(
    runScript(
      fixture,
      [makeZigbeeNetworkResource({ createController: () => fake })],
      installConfig(),
    ).pipe(Effect.provide(NodePath.layer)),
  );
  await Effect.runPromise(waitFor(() => zigbeeFixtureState.ready).pipe(Effect.timeout("2 seconds")));
  await Effect.runPromise(waitFor(() => fake.startCalls >= 2).pipe(Effect.timeout("2 seconds")));
  await Effect.runPromise(Fiber.interrupt(fiber));

  let created = 0;
  const invalid = await Effect.runPromise(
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
        ],
        installConfig({ port: "tcp://127.0.0.1:6638" }),
      ).pipe(Effect.provide(NodePath.layer)),
    ),
  );
  assert.equal(Exit.isFailure(invalid), true);
  assert.equal(created, 0);
});

test("defaults databaseDirectory to the core resource data directory and allows override", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "ballast-zigbee-data-"));
  const capture = async (
    config: Record<string, unknown>,
  ): Promise<string | undefined> => {
    resetFixtureState();
    zigbeeFixtureState.exercise = false;
    let seen: string | undefined;
    const fake = new FakeZigbeeController();
    const fiber = Effect.runFork(
      runScript(
        fixture,
        [
          makeZigbeeNetworkResource({
            createController: (received) => {
              seen = received.databaseDirectory;
              return fake;
            },
          }),
        ],
        config,
        { dataRoot },
      ).pipe(Effect.provide(NodePath.layer)),
    );
    await Effect.runPromise(waitFor(() => zigbeeFixtureState.ready).pipe(Effect.timeout("2 seconds")));
    await Effect.runPromise(Fiber.interrupt(fiber));
    return seen;
  };

  try {
    const defaultPath = join(dataRoot, "zigbee");
    assert.equal(await capture({ resources: { zigbee: { reconnectDelayMs: 10 } } }), defaultPath);
    assert.equal(existsSync(defaultPath), true);
    assert.equal(
      await capture({
        resources: { zigbee: { databaseDirectory: "custom/zigbee", reconnectDelayMs: 10 } },
      }),
      "custom/zigbee",
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
