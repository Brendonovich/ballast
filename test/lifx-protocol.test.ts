import assert from "node:assert/strict";
import test from "node:test";
import { Effect } from "effect";
import * as Color from "../packages/lifx/src/color.ts";
import {
  decodePacket,
  encodePacket,
  encodeSetColorPayload,
  encodeSetPowerPayload,
  macTarget,
  parseLightState,
  parseStateService,
  packetType,
  targetMac,
  zeroTarget,
} from "../packages/lifx/src/protocol.ts";

test("LIFX SetColor header and payload match the protocol reference layout", () => {
  const payload = encodeSetColorPayload(
    { hue: 21845, saturation: 65535, brightness: 65535, kelvin: 3500 },
    0,
  );
  const packet = encodePacket(
    {
      type: packetType.lightSetColor,
      source: 2,
      target: macTarget("d0:73:d5:00:13:37"),
      tagged: false,
      ackRequired: true,
      resRequired: false,
      sequence: 1,
    },
    payload,
  );
  assert.equal(packet.length, 49);
  assert.equal(new DataView(packet.buffer).getUint16(0, true), 49);
  assert.equal(new DataView(packet.buffer).getUint16(2, true), 0x1400);
  assert.equal(new DataView(packet.buffer).getUint32(4, true), 2);
  assert.equal(targetMac(packet.slice(8, 16)), "d0:73:d5:00:13:37");
  assert.equal(packet[22], 2);
  assert.equal(packet[23], 1);
  assert.equal(new DataView(packet.buffer).getUint16(32, true), 102);
  assert.deepEqual(Array.from(packet.slice(36)), [
    0, 0x55, 0x55, 0xff, 0xff, 0xff, 0xff, 0xac, 0x0d,
    0, 0, 0, 0,
  ]);
  const decoded = decodePacket(packet);
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(decoded.packet.header.ackRequired, true);
    assert.equal(decoded.packet.header.resRequired, false);
    assert.equal(decoded.packet.header.sequence, 1);
    assert.equal(decoded.packet.payload.length, 13);
  }
});

test("packet decoder rejects malformed frames", () => {
  const valid = encodePacket(
    {
      type: packetType.lightGet,
      source: 2,
      target: zeroTarget(),
      tagged: false,
      ackRequired: false,
      resRequired: true,
      sequence: 0,
    },
    new Uint8Array(),
  );
  assert.equal(decodePacket(valid.slice(0, 35)).ok, false);
  const wrongSize = valid.slice();
  wrongSize[0] = 37;
  assert.equal(decodePacket(wrongSize).ok, false);
  const wrongProtocol = valid.slice();
  wrongProtocol[3] = 0;
  assert.equal(decodePacket(wrongProtocol).ok, false);
});

test("state payload parsing", () => {
  const state = parseLightState(
    new Uint8Array([
      0, 0, 0, 0, 0x80, 0x80, 0xac, 0x0d,
      0, 0, 0xff, 0xff,
      66, 101, 100, 0,
      ...Array.from({ length: 36 }, () => 0),
    ]),
  );
  assert.equal(state.ok, true);
  if (state.ok) {
    assert.equal(state.value.on, true);
    assert.equal(state.value.label, "Bed");
    assert.equal(state.value.hsbk.brightness, 0x8080);
    assert.equal(state.value.hsbk.kelvin, 3500);
  }
  const service = parseStateService(new Uint8Array([1, 0x7c, 0xdd, 0, 0]));
  assert.equal(service.ok, true);
  if (service.ok) assert.deepEqual(service.value, { service: 1, port: 56700 });
});

test("color conversions and validation", async () => {
  const hsbk = await Effect.runPromise(Color.resolveColor(Color.hsbk(120, 100, 100, 3500)));
  assert.deepEqual(hsbk, { hue: 21845, saturation: 65535, brightness: 65535, kelvin: 3500 });
  const wrapped = await Effect.runPromise(Color.resolveColor(Color.hsbk(360, 0, 50, 2700)));
  assert.equal(wrapped.hue, 0);
  assert.equal(wrapped.brightness, 32768);
  const rgb = await Effect.runPromise(Color.resolveColor(Color.rgb(255, 0, 0)));
  assert.equal(rgb.hue, 0);
  assert.equal(rgb.saturation, 65535);
  assert.equal(rgb.brightness, 65535);
  const gray = await Effect.runPromise(Color.resolveColor(Color.rgb(128, 128, 128)));
  assert.equal(gray.saturation, 0);
  const temp = await Effect.runPromise(Color.resolveColor(Color.temperature(2400, 35)));
  assert.equal(temp.saturation, 0);
  assert.equal(temp.kelvin, 2400);
  const invalid = await Effect.runPromise(Effect.exit(Color.resolveColor(Color.hsbk(400, 0, 0, 3500))));
  assert.equal(invalid._tag, "Failure");
});

test("power payload uses duration", () => {
  const payload = encodeSetPowerPayload(true, 1234);
  const view = new DataView(payload.buffer);
  assert.equal(view.getUint16(0, true), 0xffff);
  assert.equal(view.getUint32(2, true), 1234);
});
