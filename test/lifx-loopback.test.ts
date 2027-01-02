import assert from "node:assert/strict";
import { createSocket, type Socket as DgramSocket } from "node:dgram";
import test from "node:test";
import { Effect } from "effect";
import { connectLifxSocket } from "../packages/effect-lifx/src/connection.ts";
import { makeBulbDriver } from "../packages/effect-lifx/src/driver.ts";
import {
  decodePacket,
  encodeLightStatePayload,
  encodePacket,
  encodeStateServicePayload,
  macTarget,
  packetType,
  type DecodedPacket,
  type PacketHeader,
} from "../packages/effect-lifx/src/protocol.ts";

interface MockBulb {
  readonly port: number;
  readonly commands: Array<number>;
  readonly received: () => number;
  readonly close: () => void;
}

const mac = "d0:73:d5:00:13:37";
const target = macTarget(mac);

const reply = (
  request: DecodedPacket,
  type: number,
  payload: Uint8Array,
): Buffer => {
  const header: PacketHeader = {
    type,
    source: request.header.source,
    target,
    tagged: false,
    ackRequired: false,
    resRequired: false,
    sequence: request.header.sequence,
  };
  return Buffer.from(encodePacket(header, payload));
};

const startMockBulb = (options: { readonly dropFirstColor?: boolean } = {}) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<MockBulb>((resolve, reject) => {
          const socket: DgramSocket = createSocket("udp4");
          const commands: Array<number> = [];
          let received = 0;
          let dropped = false;
          let port = 0;
          socket.on("error", reject);
          socket.on("message", (message, sender) => {
            const decoded = decodePacket(new Uint8Array(message));
            if (!decoded.ok) return;
            const packet = decoded.packet;
            received++;
            const send = (type: number, payload: Uint8Array) => {
              socket.send(reply(packet, type, payload), sender.port, sender.address);
            };
            if (packet.header.type === packetType.getService) {
              send(
                packetType.stateService,
                encodeStateServicePayload({ service: 1, port }),
              );
              return;
            }
            if (packet.header.type === packetType.lightGet) {
              send(
                packetType.lightState,
                encodeLightStatePayload({
                  hsbk: { hue: 0, saturation: 0, brightness: 0x8000, kelvin: 2700 },
                  on: true,
                  label: "Mock",
                }),
              );
              return;
            }
            if (
              packet.header.type === packetType.lightSetColor ||
              packet.header.type === packetType.lightSetPower
            ) {
              if (
                options.dropFirstColor === true &&
                !dropped &&
                packet.header.type === packetType.lightSetColor
              ) {
                dropped = true;
                return;
              }
              commands.push(packet.header.type);
              send(packetType.acknowledgement, new Uint8Array());
            }
          });
          socket.bind(0, "127.0.0.1", () => {
            port = socket.address().port;
            resolve({
              port,
              commands,
              received: () => received,
              close: () => socket.close(),
            });
          });
        }),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    }),
    (bulb) => Effect.sync(() => bulb.close()),
  );

test("loopback bulb: identity probe, retry after loss, ACK and state query", async () => {
  const reportStatuses: string[] = [];
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const bulb = yield* startMockBulb({ dropFirstColor: true });
        const socket = yield* connectLifxSocket({
          id: "lights",
          bind: { address: "127.0.0.1", port: 0 },
          onStatus: (status, detail) => {
            reportStatuses.push(detail === undefined ? status : `${status}:${detail}`);
          },
        });
        const driver = yield* makeBulbDriver(
          {
            name: "bedroom",
            host: "127.0.0.1",
            port: bulb.port,
            timeoutMs: 150,
            attempts: 3,
            retryDelayMs: 10,
            quiesceMs: 0,
          },
          socket,
        );
        const outcome = yield* driver.set({
          color: { kind: "hsbk", hue: 120, saturation: 100, brightness: 100, kelvin: 3500 },
          power: true,
        });
        const state = yield* driver.get();
        return { outcome, state, commands: bulb.commands, received: bulb.received() };
      }),
    ),
  );
  assert.deepEqual(result.outcome, { status: "applied", waitedFor: "ack" });
  assert.equal(result.state.power, true);
  assert.equal(result.state.label, "Mock");
  // First SetColor was dropped; retry succeeded, then SetPower was acknowledged.
  assert.deepEqual(result.commands, [packetType.lightSetColor, packetType.lightSetPower]);
  assert.ok(result.received >= 4);
  assert.deepEqual(reportStatuses, []);
});

test("loopback bulb: missing replies surface as unreachable", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* connectLifxSocket({
          id: "lights",
          bind: { address: "127.0.0.1", port: 0 },
          onStatus: () => {},
        });
        const driver = yield* makeBulbDriver(
          {
            name: "missing",
            host: "127.0.0.1",
            port: 9,
            timeoutMs: 50,
            attempts: 2,
            retryDelayMs: 5,
            quiesceMs: 0,
          },
          socket,
        );
        return yield* Effect.exit(driver.get());
      }),
    ),
  );
  assert.equal(result._tag, "Failure");
});
