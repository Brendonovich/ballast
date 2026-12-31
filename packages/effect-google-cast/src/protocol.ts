import { Option } from "effect";
import * as Schema from "effect/Schema";

export const receiverNamespace = "urn:x-cast:com.google.cast.receiver";
export const heartbeatNamespace = "urn:x-cast:com.google.cast.tp.heartbeat";
export const connectionNamespace = "urn:x-cast:com.google.cast.tp.connection";

export interface CastMessage {
  readonly sourceId: string;
  readonly destinationId: string;
  readonly namespace: string;
  readonly payloadType: "string" | "binary";
  readonly payloadUtf8?: string;
  readonly payloadBinary?: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const maxFrameLength = 1024 * 1024;

const writeVarint = (value: number, out: Array<number>): void => {
  let remaining = value >>> 0;
  while (remaining > 0x7f) {
    out.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  out.push(remaining);
};

const writeKey = (field: number, wireType: number, out: Array<number>): void => {
  writeVarint((field << 3) | wireType, out);
};

const writeStringField = (field: number, value: string, out: Array<number>): void => {
  const bytes = encoder.encode(value);
  writeKey(field, 2, out);
  writeVarint(bytes.length, out);
  for (const byte of bytes) out.push(byte);
};

const writeBytesField = (field: number, value: Uint8Array, out: Array<number>): void => {
  writeKey(field, 2, out);
  writeVarint(value.length, out);
  for (const byte of value) out.push(byte);
};

export const encodeCastMessage = (message: CastMessage): Uint8Array => {
  const out: Array<number> = [];
  writeKey(1, 0, out);
  writeVarint(0, out);
  writeStringField(2, message.sourceId, out);
  writeStringField(3, message.destinationId, out);
  writeStringField(4, message.namespace, out);
  writeKey(5, 0, out);
  writeVarint(message.payloadType === "binary" ? 1 : 0, out);
  if (message.payloadType === "string") {
    writeStringField(6, message.payloadUtf8 ?? "", out);
  } else {
    writeBytesField(7, message.payloadBinary ?? new Uint8Array(), out);
  }
  return Uint8Array.from(out);
};

export const encodeCastFrame = (message: CastMessage): Uint8Array => {
  const body = encodeCastMessage(message);
  const frame = new Uint8Array(4 + body.length);
  new DataView(frame.buffer).setUint32(0, body.length, false);
  frame.set(body, 4);
  return frame;
};

export type CastDecodeResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly reason: string };

const decodeCastMessage = (bytes: Uint8Array): CastDecodeResult<CastMessage> => {
  let offset = 0;
  let protocolVersion: number | undefined;
  let sourceId: string | undefined;
  let destinationId: string | undefined;
  let namespace: string | undefined;
  let payloadType: number | undefined;
  let payloadUtf8: string | undefined;
  let payloadBinary: Uint8Array | undefined;

  const readVarint = (): number | undefined => {
    let result = 0;
    let shift = 0;
    while (offset < bytes.length && shift < 35) {
      const byte = bytes[offset];
      offset++;
      if (byte === undefined) return undefined;
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    return undefined;
  };

  const readLengthDelimited = (): Uint8Array | undefined => {
    const length = readVarint();
    if (length === undefined || offset + length > bytes.length) return undefined;
    const value = bytes.slice(offset, offset + length);
    offset += length;
    return value;
  };

  while (offset < bytes.length) {
    const key = readVarint();
    if (key === undefined) return { ok: false, reason: "truncated protobuf field key" };
    const field = key >>> 3;
    const wireType = key & 0x7;
    if (wireType === 0) {
      const value = readVarint();
      if (value === undefined) return { ok: false, reason: "truncated protobuf varint" };
      if (field === 1) protocolVersion = value;
      else if (field === 5) payloadType = value;
    } else if (wireType === 1) {
      if (offset + 8 > bytes.length) return { ok: false, reason: "truncated fixed64 field" };
      offset += 8;
    } else if (wireType === 2) {
      const value = readLengthDelimited();
      if (value === undefined) return { ok: false, reason: "truncated length-delimited field" };
      if (field === 2) sourceId = decoder.decode(value);
      else if (field === 3) destinationId = decoder.decode(value);
      else if (field === 4) namespace = decoder.decode(value);
      else if (field === 6) payloadUtf8 = decoder.decode(value);
      else if (field === 7) payloadBinary = value;
    } else if (wireType === 5) {
      if (offset + 4 > bytes.length) return { ok: false, reason: "truncated fixed32 field" };
      offset += 4;
    } else {
      return { ok: false, reason: `unsupported protobuf wire type ${wireType}` };
    }
  }

  if (protocolVersion !== undefined && protocolVersion !== 0) {
    return { ok: false, reason: `unsupported Cast protocol version ${protocolVersion}` };
  }
  if (sourceId === undefined) return { ok: false, reason: "message is missing source_id" };
  if (destinationId === undefined) return { ok: false, reason: "message is missing destination_id" };
  if (namespace === undefined) return { ok: false, reason: "message is missing namespace" };
  if (payloadType === undefined || (payloadType !== 0 && payloadType !== 1)) {
    return { ok: false, reason: "message has an invalid payload_type" };
  }
  if (payloadType === 0) {
    return {
      ok: true,
      value: {
        sourceId,
        destinationId,
        namespace,
        payloadType: "string",
        payloadUtf8: payloadUtf8 ?? "",
      },
    };
  }
  return {
    ok: true,
    value: {
      sourceId,
      destinationId,
      namespace,
      payloadType: "binary",
      payloadBinary: payloadBinary ?? new Uint8Array(),
    },
  };
};

export const decodeCastFrame = (frame: Uint8Array): CastDecodeResult<CastMessage> => {
  if (frame.length < 4) return { ok: false, reason: "frame is shorter than its length prefix" };
  const length = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, false);
  if (length === 0 || length > maxFrameLength) {
    return { ok: false, reason: `invalid Cast frame length ${length}` };
  }
  if (frame.length !== 4 + length) {
    return {
      ok: false,
      reason: `frame length ${frame.length} does not match declared body length ${length}`,
    };
  }
  return decodeCastMessage(frame.slice(4));
};

export interface DecodedFrames {
  readonly messages: ReadonlyArray<CastMessage>;
  readonly rest: Uint8Array;
}

export const decodeCastFrames = (buffer: Uint8Array): CastDecodeResult<DecodedFrames> => {
  const messages: Array<CastMessage> = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const length = new DataView(buffer.buffer, buffer.byteOffset + offset, 4).getUint32(0, false);
    if (length === 0 || length > maxFrameLength) {
      return { ok: false, reason: `invalid Cast frame length ${length}` };
    }
    if (buffer.length - offset - 4 < length) break;
    const body = buffer.slice(offset + 4, offset + 4 + length);
    const decoded = decodeCastMessage(body);
    if (!decoded.ok) return decoded;
    messages.push(decoded.value);
    offset += 4 + length;
  }
  return { ok: true, value: { messages, rest: buffer.slice(offset) } };
};

export interface CastApplication {
  readonly appId: string;
  readonly displayName?: string;
  readonly sessionId?: string;
  readonly statusText?: string;
  readonly transportId?: string;
  readonly namespaces?: ReadonlyArray<string>;
}

export interface CastVolume {
  readonly level: number;
  readonly muted: boolean;
}

export interface CastReceiverStatus {
  readonly applications: ReadonlyArray<CastApplication>;
  readonly volume?: CastVolume;
  readonly isActiveInput?: boolean;
  readonly isStandBy?: boolean;
}

const ApplicationSchema = Schema.Struct({
  appId: Schema.String,
  displayName: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  statusText: Schema.optional(Schema.String),
  transportId: Schema.optional(Schema.String),
  namespaces: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
      }),
    ),
  ),
});

const VolumeSchema = Schema.Struct({
  level: Schema.optional(Schema.Number),
  muted: Schema.optional(Schema.Boolean),
});

const ReceiverStatusSchema = Schema.Struct({
  applications: Schema.optional(Schema.Array(ApplicationSchema)),
  volume: Schema.optional(VolumeSchema),
  isActiveInput: Schema.optional(Schema.Boolean),
  isStandBy: Schema.optional(Schema.Boolean),
  isStandby: Schema.optional(Schema.Boolean),
});

const ReceiverStatusMessageSchema = Schema.Struct({
  type: Schema.String,
  requestId: Schema.optional(Schema.Number),
  status: Schema.optional(ReceiverStatusSchema),
});

export interface ReceiverStatusPayload {
  readonly requestId?: number;
  readonly status: CastReceiverStatus;
}

export const parseReceiverStatusPayload = (
  payload: string,
): CastDecodeResult<ReceiverStatusPayload> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch (error) {
    return {
      ok: false,
      reason: `payload was not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const decoded = Option.getOrUndefined(
    Schema.decodeUnknownOption(ReceiverStatusMessageSchema)(parsed),
  );
  if (decoded === undefined) {
    return { ok: false, reason: "payload is not a Cast receiver status message" };
  }
  if (decoded.type !== "RECEIVER_STATUS") {
    return { ok: false, reason: `unexpected Cast message type "${decoded.type}"` };
  }
  const status = decoded.status;
  if (status === undefined) {
    return { ok: false, reason: "RECEIVER_STATUS message has no status" };
  }
  const applications: Array<CastApplication> = (status.applications ?? []).map((app) => {
    const normalized: {
      appId: string;
      displayName?: string;
      sessionId?: string;
      statusText?: string;
      transportId?: string;
      namespaces?: ReadonlyArray<string>;
    } = { appId: app.appId };
    if (app.displayName !== undefined) normalized.displayName = app.displayName;
    if (app.sessionId !== undefined) normalized.sessionId = app.sessionId;
    if (app.statusText !== undefined) normalized.statusText = app.statusText;
    if (app.transportId !== undefined) normalized.transportId = app.transportId;
    if (app.namespaces !== undefined) {
      normalized.namespaces = app.namespaces.map((entry) => entry.name);
    }
    return normalized;
  });
  const normalizedStatus: {
    applications: ReadonlyArray<CastApplication>;
    volume?: CastVolume;
    isActiveInput?: boolean;
    isStandBy?: boolean;
  } = { applications };
  if (
    status.volume !== undefined &&
    status.volume.level !== undefined &&
    status.volume.muted !== undefined
  ) {
    normalizedStatus.volume = {
      level: status.volume.level,
      muted: status.volume.muted,
    };
  }
  if (status.isActiveInput !== undefined) normalizedStatus.isActiveInput = status.isActiveInput;
  const isStandBy = status.isStandBy ?? status.isStandby;
  if (isStandBy !== undefined) normalizedStatus.isStandBy = isStandBy;
  return {
    ok: true,
    value: {
      ...(decoded.requestId === undefined ? {} : { requestId: decoded.requestId }),
      status: normalizedStatus,
    },
  };
};
