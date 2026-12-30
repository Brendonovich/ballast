import type { WireHsbk } from "./color.ts";

export const protocolNumber = 1024;
export const headerSize = 36;
export const maxDatagramSize = 65535;

export const packetType = {
  getService: 2,
  stateService: 3,
  acknowledgement: 45,
  lightGet: 101,
  lightSetColor: 102,
  lightState: 107,
  lightGetPower: 116,
  lightSetPower: 117,
  lightStatePower: 118,
} as const;

export interface PacketHeader {
  readonly type: number;
  readonly source: number;
  readonly target: Uint8Array;
  readonly tagged: boolean;
  readonly resRequired: boolean;
  readonly ackRequired: boolean;
  readonly sequence: number;
}

export interface DecodedPacket {
  readonly header: PacketHeader;
  readonly payload: Uint8Array;
}

export type DecodeResult =
  | { readonly ok: true; readonly packet: DecodedPacket }
  | { readonly ok: false; readonly reason: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const writeU16 = (view: DataView, offset: number, value: number) =>
  view.setUint16(offset, value & 0xffff, true);
const writeU32 = (view: DataView, offset: number, value: number) =>
  view.setUint32(offset, value >>> 0, true);

export const zeroTarget = (): Uint8Array => new Uint8Array(8);

export const macTarget = (mac: string): Uint8Array => {
  const parts = mac.split(":").map((part) => Number.parseInt(part, 16));
  const target = new Uint8Array(8);
  if (parts.length !== 6 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    throw new Error(`Invalid LIFX MAC "${mac}"`);
  }
  target.set(parts, 0);
  return target;
};

export const targetMac = (target: Uint8Array): string => {
  if (target.length !== 8) throw new Error("LIFX target must be 8 bytes");
  return Array.from(target.slice(0, 6), (byte) => byte.toString(16).padStart(2, "0")).join(":");
};

export const isZeroTarget = (target: Uint8Array): boolean =>
  target.length === 8 && target.every((byte) => byte === 0);

export const encodePacket = (header: PacketHeader, payload: Uint8Array): Uint8Array => {
  if (header.target.length !== 8) throw new Error("LIFX target must be 8 bytes");
  const size = headerSize + payload.length;
  if (size > maxDatagramSize) throw new Error("LIFX packet is too large");
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  writeU16(view, 0, size);
  const flags =
    protocolNumber |
    (1 << 12) |
    ((header.tagged ? 1 : 0) << 13) |
    (0 << 14);
  writeU16(view, 2, flags);
  writeU32(view, 4, header.source);
  bytes.set(header.target, 8);
  bytes[22] = (header.resRequired ? 1 : 0) | (header.ackRequired ? 2 : 0);
  bytes[23] = header.sequence & 0xff;
  writeU16(view, 32, header.type);
  bytes.set(payload, headerSize);
  return bytes;
};

export const decodePacket = (bytes: Uint8Array): DecodeResult => {
  if (bytes.length < headerSize) return { ok: false, reason: "packet shorter than 36-byte header" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = view.getUint16(0, true);
  if (size !== bytes.length) {
    return { ok: false, reason: `declared size ${size} does not match datagram length ${bytes.length}` };
  }
  const flags = view.getUint16(2, true);
  if ((flags & 0x0fff) !== protocolNumber) {
    return { ok: false, reason: "invalid LIFX protocol number" };
  }
  if (((flags >> 12) & 1) !== 1) return { ok: false, reason: "packet is not addressable" };
  const byte22 = bytes[22] ?? 0;
  return {
    ok: true,
    packet: {
      header: {
        type: view.getUint16(32, true),
        source: view.getUint32(4, true),
        target: bytes.slice(8, 16),
        tagged: ((flags >> 13) & 1) === 1,
        resRequired: (byte22 & 1) === 1,
        ackRequired: (byte22 & 2) === 2,
        sequence: bytes[23] ?? 0,
      },
      payload: bytes.slice(headerSize),
    },
  };
};

const requireLength = (payload: Uint8Array, expected: number, name: string): string | undefined =>
  payload.length === expected ? undefined : `${name} payload must be ${expected} bytes, got ${payload.length}`;

export const encodeSetColorPayload = (hsbk: WireHsbk, durationMs: number): Uint8Array => {
  const payload = new Uint8Array(13);
  const view = new DataView(payload.buffer);
  view.setUint16(1, hsbk.hue, true);
  view.setUint16(3, hsbk.saturation, true);
  view.setUint16(5, hsbk.brightness, true);
  view.setUint16(7, hsbk.kelvin, true);
  view.setUint32(9, durationMs >>> 0, true);
  return payload;
};

export const encodeSetPowerPayload = (on: boolean, durationMs: number): Uint8Array => {
  const payload = new Uint8Array(6);
  const view = new DataView(payload.buffer);
  view.setUint16(0, on ? 0xffff : 0, true);
  view.setUint32(2, durationMs >>> 0, true);
  return payload;
};

export interface StateServicePayload {
  readonly service: number;
  readonly port: number;
}

export const encodeStateServicePayload = (value: StateServicePayload): Uint8Array => {
  const payload = new Uint8Array(5);
  payload[0] = value.service & 0xff;
  new DataView(payload.buffer).setUint32(1, value.port, true);
  return payload;
};

export const parseStateService = (
  payload: Uint8Array,
): { readonly ok: true; readonly value: StateServicePayload } | { readonly ok: false; readonly reason: string } => {
  const error = requireLength(payload, 5, "StateService");
  if (error !== undefined) return { ok: false, reason: error };
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return { ok: true, value: { service: payload[0] ?? 0, port: view.getUint32(1, true) } };
};

export interface LightStatePayload {
  readonly hsbk: WireHsbk;
  readonly on: boolean;
  readonly label: string;
}

export const encodeLightStatePayload = (value: LightStatePayload): Uint8Array => {
  const payload = new Uint8Array(52);
  const view = new DataView(payload.buffer);
  view.setUint16(0, value.hsbk.hue, true);
  view.setUint16(2, value.hsbk.saturation, true);
  view.setUint16(4, value.hsbk.brightness, true);
  view.setUint16(6, value.hsbk.kelvin, true);
  view.setUint16(10, value.on ? 0xffff : 0, true);
  const label = encoder.encode(value.label).slice(0, 32);
  payload.set(label, 12);
  return payload;
};

export const parseLightState = (
  payload: Uint8Array,
): { readonly ok: true; readonly value: LightStatePayload } | { readonly ok: false; readonly reason: string } => {
  if (payload.length < 52) {
    return { ok: false, reason: `LightState payload must be at least 52 bytes, got ${payload.length}` };
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const labelBytes = payload.slice(12, 44);
  const zero = labelBytes.indexOf(0);
  const label = decoder.decode(zero === -1 ? labelBytes : labelBytes.slice(0, zero));
  return {
    ok: true,
    value: {
      hsbk: {
        hue: view.getUint16(0, true),
        saturation: view.getUint16(2, true),
        brightness: view.getUint16(4, true),
        kelvin: view.getUint16(6, true),
      },
      on: view.getUint16(10, true) !== 0,
      label,
    },
  };
};

export const encodeLightStatePowerPayload = (on: boolean): Uint8Array => {
  const payload = new Uint8Array(2);
  new DataView(payload.buffer).setUint16(0, on ? 0xffff : 0, true);
  return payload;
};

export const parseLightStatePower = (
  payload: Uint8Array,
): { readonly ok: true; readonly value: { readonly on: boolean } } | { readonly ok: false; readonly reason: string } => {
  const error = requireLength(payload, 2, "LightStatePower");
  if (error !== undefined) return { ok: false, reason: error };
  return { ok: true, value: { on: new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0, true) !== 0 } };
};

export const isAckFor = (packet: DecodedPacket, source: number, sequence: number): boolean =>
  packet.header.type === packetType.acknowledgement &&
  packet.header.source === source &&
  packet.header.sequence === sequence;
