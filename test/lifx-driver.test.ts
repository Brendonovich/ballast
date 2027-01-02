import assert from "node:assert/strict";
import test from "node:test";
import { Deferred, Effect, Fiber } from "effect";
import { makeBulbDriver } from "../packages/effect-lifx/src/driver.ts";
import {
  encodeLightStatePayload,
  encodePacket,
  encodeStateServicePayload,
  packetType,
  type DecodedPacket,
  type PacketHeader,
} from "../packages/effect-lifx/src/protocol.ts";
import type { LifxRequestSpec, LifxSocketClient } from "../packages/effect-lifx/src/socket.ts";

const header = (_spec: LifxRequestSpec, type: number, target: Uint8Array): PacketHeader => ({
  type,
  source: 42,
  target,
  tagged: false,
  ackRequired: false,
  resRequired: false,
  sequence: 0,
});

const decodeEncoded = (headerValue: PacketHeader, payload: Uint8Array): DecodedPacket => {
  const bytes = encodePacket(headerValue, payload);
  // Use the real decoder via the packet's public shape.
  const view = new DataView(bytes.buffer);
  return {
    header: {
      type: view.getUint16(32, true),
      source: view.getUint32(4, true),
      target: bytes.slice(8, 16),
      tagged: headerValue.tagged,
      resRequired: headerValue.resRequired,
      ackRequired: headerValue.ackRequired,
      sequence: headerValue.sequence,
    },
    payload: bytes.slice(36),
  };
};

const ack = (spec: LifxRequestSpec): DecodedPacket => {
  const target = new Uint8Array(8);
  if (spec.targetMac !== null) {
    const parts = spec.targetMac.split(":").map((part) => Number.parseInt(part, 16));
    target.set(parts, 0);
  }
  return decodeEncoded(header(spec, packetType.acknowledgement, target), new Uint8Array());
};

const serviceReply = (spec: LifxRequestSpec, mac: string, port: number): DecodedPacket => {
  const parts = mac.split(":").map((part) => Number.parseInt(part, 16));
  const target = new Uint8Array(8);
  target.set(parts, 0);
  return decodeEncoded(
    header(spec, packetType.stateService, target),
    encodeStateServicePayload({ service: 1, port }),
  );
};

const fakeSocket = (
  handler?: (
    spec: LifxRequestSpec,
    fallback: Effect.Effect<DecodedPacket>,
  ) => Effect.Effect<DecodedPacket>,
) => {
  const requests: LifxRequestSpec[] = [];
  const client: LifxSocketClient = {
    request: (spec) =>
      Effect.gen(function* () {
        requests.push(spec);
        const fallback =
          spec.requestType === packetType.getService
            ? Effect.succeed(serviceReply(spec, "d0:73:d5:00:13:37", 56700))
            : Effect.succeed(ack(spec));
        return yield* handler === undefined ? fallback : handler(spec, fallback);
      }),
  };
  return { client, requests };
};

const config = {
  name: "bedroom",
  host: "127.0.0.1",
  port: 56700,
  timeoutMs: 100,
  attempts: 2,
  retryDelayMs: 10,
  quiesceMs: 0,
} as const;

test("delivers color then power and resolves after acknowledgement", async () => {
  const { client, requests } = fakeSocket();
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const bulb = yield* makeBulbDriver(config, client);
        const outcome = yield* bulb.set({
          color: { kind: "hsbk", hue: 120, saturation: 100, brightness: 100, kelvin: 3500 },
          power: true,
        });
        return { outcome, types: requests.map((item) => item.requestType) };
      }),
    ),
  );
  assert.deepEqual(result.outcome, { status: "applied", waitedFor: "ack" });
  assert.deepEqual(result.types, [packetType.getService, packetType.lightSetColor, packetType.lightSetPower]);
});

test("newer target supersedes a fade without waiting for its timer", async () => {
  const { client } = fakeSocket();
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const bulb = yield* makeBulbDriver(config, client);
        const first = yield* Effect.forkScoped(
          bulb.set(
            { color: { kind: "temperature", kelvin: 2400, brightness: 35 } },
            { transition: "10 seconds", wait: "transition" },
          ),
        );
        yield* Effect.sleep("20 millis");
        const second = yield* bulb.set({ power: false });
        const firstOutcome = yield* Fiber.join(first);
        return { first: firstOutcome, second };
      }),
    ),
  );
  assert.deepEqual(result.first, { status: "superseded" });
  assert.deepEqual(result.second, { status: "applied", waitedFor: "ack" });
});

test("newer command waits for an older unacknowledged delivery before sending", async () => {
  const started = await Effect.runPromise(Deferred.make<void>());
  const release = await Effect.runPromise(Deferred.make<void>());
  let colorCalls = 0;
  const { client, requests } = fakeSocket((spec, fallback) =>
    Effect.gen(function* () {
      if (spec.requestType === packetType.lightSetColor) {
        colorCalls++;
        if (colorCalls === 1) {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }
      }
      return yield* fallback;
    }),
  );
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const bulb = yield* makeBulbDriver(config, client);
        const first = yield* Effect.forkScoped(
          bulb.set({ color: { kind: "rgb", red: 255, green: 0, blue: 0 } }),
        );
        yield* Deferred.await(started);
        const second = yield* Effect.forkScoped(bulb.set({ power: true }));
        yield* Effect.sleep("20 millis");
        const beforeRelease = requests.filter((item) => item.requestType === packetType.lightSetPower).length;
        yield* Deferred.succeed(release, undefined);
        const secondOutcome = yield* Fiber.join(second);
        const firstOutcome = yield* Fiber.join(first);
        return { beforeRelease, firstOutcome, secondOutcome };
      }),
    ),
  );
  assert.equal(result.beforeRelease, 0);
  assert.deepEqual(result.firstOutcome, { status: "superseded" });
  assert.deepEqual(result.secondOutcome, { status: "applied", waitedFor: "ack" });
  assert.deepEqual(
    requests
      .filter((item) => item.requestType === packetType.lightSetColor || item.requestType === packetType.lightSetPower)
      .map((item) => item.requestType),
    [packetType.lightSetColor, packetType.lightSetPower],
  );
});

test("get requests state and decodes HSBK and power", async () => {
  const { client, requests } = fakeSocket((spec, fallback) =>
    spec.requestType === packetType.lightGet
      ? Effect.succeed(
          decodeEncoded(
            header(spec, packetType.lightState, new Uint8Array(8)),
            encodeLightStatePayload({
              hsbk: { hue: 0x8000, saturation: 0, brightness: 0x8000, kelvin: 2700 },
              on: true,
              label: "Bedroom",
            }),
          ),
        )
      : fallback,
  );
  const state = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const bulb = yield* makeBulbDriver(config, client);
        return yield* bulb.get();
      }),
    ),
  );
  assert.equal(state.power, true);
  assert.equal(state.label, "Bedroom");
  assert.equal(state.color.kelvin, 2700);
  assert.ok(Math.abs(state.color.brightness - 50.00076) < 0.01);
  assert.ok(requests.some((item) => item.requestType === packetType.lightGet));
});

test("invalid target fails without installing a command", async () => {
  const { client, requests } = fakeSocket();
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const bulb = yield* makeBulbDriver(config, client);
        return yield* Effect.exit(
          bulb.set({ color: { kind: "hsbk", hue: 999, saturation: 0, brightness: 0, kelvin: 3500 } }),
        );
      }),
    ),
  );
  assert.equal(outcome._tag, "Failure");
  assert.equal(requests.length, 0);
});
