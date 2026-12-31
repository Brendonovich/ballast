import assert from "node:assert/strict";
import test from "node:test";
import { Effect, Queue, Stream } from "effect";
import {
  connectZigbeeNetwork,
  type ZigbeeEvent,
  type ZigbeeNetworkConfig,
} from "../packages/effect-zigbee/src/index.ts";
import {
  FakeZigbeeController,
  ikeaRemoteDevice,
  makeZigbeeMessage,
} from "./zigbee-fake.ts";

const config = (overrides: Partial<ZigbeeNetworkConfig> = {}): ZigbeeNetworkConfig => ({
  databaseDirectory: "/tmp/ballast-zigbee-test",
  reconnectDelayMs: 10,
  ...overrides,
});

const waitFor = (predicate: () => boolean) =>
  Effect.gen(function* () {
    while (!predicate()) {
      yield* Effect.sleep("5 millis");
    }
  });

test("decodes IKEA remote button events, caches battery and exposes devices/permitJoin", async () => {
  const fake = new FakeZigbeeController({ devices: [ikeaRemoteDevice] });
  const statuses: Array<string> = [];

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const network = yield* connectZigbeeNetwork(config(), {
          createController: () => fake,
          onStatus: (status) => {
            statuses.push(status);
          },
        });

        const events = yield* Queue.unbounded<ZigbeeEvent>();
        yield* Effect.forkScoped(
          Stream.runForEach(network.events, (event) =>
            Queue.offer(events, event).pipe(Effect.asVoid),
          ),
        );
        yield* Effect.sleep("5 millis");

        fake.emit(
          "message",
          makeZigbeeMessage({ type: "commandToggle", cluster: "genOnOff" }),
        );
        const toggle = yield* Queue.take(events).pipe(Effect.timeout("1 second"));
        assert.equal(toggle.type, "message");
        assert.equal(toggle.ieee, "0xbc33acfffe1edb9b");
        assert.equal(toggle.modelId, "TRADFRI remote control");
        assert.equal(toggle.manufacturerName, "IKEA of Sweden");
        assert.equal(toggle.endpoint, 1);
        assert.equal(toggle.action, "toggle");

        fake.emit(
          "message",
          makeZigbeeMessage({
            type: "attributeReport",
            cluster: "genPowerCfg",
            data: { batteryPercentageRemaining: 40 },
          }),
        );
        const batteryEvent = yield* Queue.take(events).pipe(Effect.timeout("1 second"));
        assert.equal(batteryEvent.action, undefined);
        assert.equal(batteryEvent.data?.battery, 20);

        const devices = yield* network.devices();
        assert.equal(devices.length, 1);
        assert.equal(devices[0]?.ieee, "0xbc33acfffe1edb9b");
        assert.equal(devices[0]?.modelId, "TRADFRI remote control");
        assert.equal(devices[0]?.battery, 20);

        yield* network.permitJoin(30);
        assert.deepEqual(fake.permitJoinCalls, [30]);
      }),
    ),
  );

  assert.deepEqual(statuses, ["connected"]);
  assert.equal(fake.stopCalls, 1);
});

test("emits device lifecycle and permit-join events", async () => {
  const fake = new FakeZigbeeController({ devices: [ikeaRemoteDevice] });

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const network = yield* connectZigbeeNetwork(config(), {
          createController: () => fake,
        });
        const events = yield* Queue.unbounded<ZigbeeEvent>();
        yield* Effect.forkScoped(
          Stream.runForEach(network.events, (event) =>
            Queue.offer(events, event).pipe(Effect.asVoid),
          ),
        );
        yield* Effect.sleep("5 millis");

        fake.emit("deviceJoined", { device: ikeaRemoteDevice });
        fake.emit("deviceInterview", {
          status: "successful",
          device: ikeaRemoteDevice,
        });
        fake.emit("permitJoinChanged", { permitted: true, time: 60 });

        const joined = yield* Queue.take(events).pipe(Effect.timeout("1 second"));
        const interview = yield* Queue.take(events).pipe(Effect.timeout("1 second"));
        const permit = yield* Queue.take(events).pipe(Effect.timeout("1 second"));
        assert.equal(joined.type, "deviceJoined");
        assert.equal(joined.ieee, "0xbc33acfffe1edb9b");
        assert.equal(interview.type, "deviceInterview");
        assert.equal(interview.status, "successful");
        assert.equal(permit.type, "permitJoinChanged");
        assert.equal(permit.permitted, true);
        assert.equal(permit.timeout, 60);
      }),
    ),
  );
});

test("retries coordinator startup and later reconnects after adapterDisconnected", async () => {
  const first = new FakeZigbeeController({
    devices: [ikeaRemoteDevice],
    start: async (attempt) => {
      if (attempt === 1) throw new Error("could not open COM8");
      return "resumed";
    },
  });
  const second = new FakeZigbeeController({ devices: [ikeaRemoteDevice] });
  const controllers = [first, second];
  let creations = 0;
  const statuses: Array<string> = [];

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const network = yield* connectZigbeeNetwork(config(), {
          createController: () => {
            const controller = controllers[creations] ?? second;
            creations += 1;
            return controller;
          },
          onStatus: (status) => {
            statuses.push(status);
          },
        });

        while (!statuses.includes("connected")) {
          yield* Effect.sleep("5 millis");
        }
        assert.equal(first.startCalls, 1);
        assert.equal(second.startCalls, 1);
        assert.equal(first.stopCalls, 1);

        const events = yield* Queue.unbounded<ZigbeeEvent>();
        yield* Effect.forkScoped(
          Stream.runForEach(network.events, (event) =>
            Queue.offer(events, event).pipe(Effect.asVoid),
          ),
        );
        yield* Effect.sleep("5 millis");

        second.emit(
          "message",
          makeZigbeeMessage({ type: "commandToggle", cluster: "genOnOff" }),
        );
        const toggle = yield* Queue.take(events).pipe(Effect.timeout("1 second"));
        assert.equal(toggle.action, "toggle");

        const connectedCount = statuses.filter((status) => status === "connected").length;
        second.emit("adapterDisconnected");
        while (statuses.filter((status) => status === "connected").length === connectedCount) {
          yield* Effect.sleep("5 millis");
        }
        assert.equal(second.stopCalls, 1);

        const devices = yield* network.devices();
        assert.equal(devices.length, 1);
      }),
    ).pipe(Effect.timeout("2 seconds")),
  );
});

test("keeps running when the coordinator cannot start and rejects bad config before creation", async () => {
  let creations = 0;
  const failing = new FakeZigbeeController({
    start: async () => {
      throw new Error("no adapter found");
    },
  });
  const statuses: Array<string> = [];

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* connectZigbeeNetwork(config(), {
          createController: () => {
            creations += 1;
            return failing;
          },
          onStatus: (status) => {
            statuses.push(status);
          },
        });
        yield* waitFor(() => failing.startCalls >= 2).pipe(Effect.timeout("1 second"));
        assert.equal(statuses[0], "reconnecting");
        assert.equal(creations, 2);
      }),
    ),
  );

  let createdOnInvalid = 0;
  const result = await Effect.runPromise(
    Effect.exit(
      Effect.scoped(
        connectZigbeeNetwork(config({ port: "tcp://127.0.0.1:6638" }), {
          createController: () => {
            createdOnInvalid += 1;
            return failing;
          },
        }),
      ),
    ),
  );
  assert.equal(result._tag, "Failure");
  assert.equal(createdOnInvalid, 0);
});

test("runs startup device setup and configures devices after successful interview", async () => {
  const fake = new FakeZigbeeController({ devices: [ikeaRemoteDevice] });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const network = yield* connectZigbeeNetwork(config(), {
          createController: () => fake,
        });
        assert.equal(fake.setupDevicesCalls, 1);

        const events = yield* Queue.unbounded<ZigbeeEvent>();
        yield* Effect.forkScoped(
          Stream.runForEach(network.events, (event) =>
            Queue.offer(events, event).pipe(Effect.asVoid),
          ),
        );
        yield* Effect.sleep("5 millis");

        fake.emit("deviceInterview", {
          status: "successful",
          device: ikeaRemoteDevice,
        });
        const event = yield* Queue.take(events).pipe(Effect.timeout("1 second"));
        assert.equal(event.type, "deviceInterview");
        assert.equal(fake.setupDeviceCalls.length, 1);
        assert.equal(fake.setupDeviceCalls[0]?.configure, true);

        yield* network.configure("0xbc33acfffe1edb9b");
        assert.deepEqual(fake.configureDeviceCalls, ["0xbc33acfffe1edb9b"]);
      }),
    ),
  );
});
