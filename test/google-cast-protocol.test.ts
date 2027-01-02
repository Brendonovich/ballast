import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeCastFrame,
  decodeCastFrames,
  encodeCastFrame,
  encodeCastMessage,
  parseReceiverStatusPayload,
  receiverNamespace,
  type CastMessage,
} from "../packages/effect-google-cast/src/index.ts";

const stringMessage: CastMessage = {
  sourceId: "receiver-0",
  destinationId: "sender-ballast",
  namespace: receiverNamespace,
  payloadType: "string",
  payloadUtf8: JSON.stringify({ type: "RECEIVER_STATUS", requestId: 7 }),
};

test("encodes and decodes a CastMessage frame with the 4-byte length prefix", () => {
  const frame = encodeCastFrame(stringMessage);
  const body = encodeCastMessage(stringMessage);
  assert.equal(new DataView(frame.buffer).getUint32(0, false), body.length);
  assert.equal(frame[4], 0x08);
  assert.equal(frame[5], 0x00);
  const decoded = decodeCastFrame(frame);
  assert.equal(decoded.ok, true);
  if (decoded.ok) assert.deepEqual(decoded.value, stringMessage);
});

test("round-trips binary payloads", () => {
  const message: CastMessage = {
    sourceId: "sender-ballast",
    destinationId: "receiver-0",
    namespace: receiverNamespace,
    payloadType: "binary",
    payloadBinary: Uint8Array.from([0, 1, 2, 255]),
  };
  const decoded = decodeCastFrame(encodeCastFrame(message));
  assert.equal(decoded.ok, true);
  if (decoded.ok) assert.deepEqual(decoded.value, message);
});

test("decodes multiple frames and preserves a partial tail", () => {
  const first = encodeCastFrame(stringMessage);
  const secondFrame = encodeCastFrame({
    ...stringMessage,
    payloadUtf8: JSON.stringify({ type: "PING" }),
  });
  const stream = new Uint8Array(first.length + secondFrame.length + 10);
  stream.set(first, 0);
  stream.set(secondFrame, first.length);
  stream.set(secondFrame.slice(0, 10), first.length + secondFrame.length);
  const decoded = decodeCastFrames(stream);
  assert.equal(decoded.ok, true);
  if (!decoded.ok) return;
  assert.equal(decoded.value.messages.length, 2);
  assert.equal(decoded.value.rest.length, 10);
  const joined = new Uint8Array(decoded.value.rest.length + secondFrame.slice(10).length);
  joined.set(decoded.value.rest, 0);
  joined.set(secondFrame.slice(10), decoded.value.rest.length);
  const rest = decodeCastFrames(joined);
  assert.equal(rest.ok, true);
  if (rest.ok) {
    assert.equal(rest.value.messages.length, 1);
    assert.equal(rest.value.rest.length, 0);
  }
});

test("rejects invalid frames and truncated messages", () => {
  assert.equal(decodeCastFrame(new Uint8Array([0, 0, 0, 0])).ok, false);
  const truncated = encodeCastFrame(stringMessage).slice(0, 12);
  const decoded = decodeCastFrames(truncated);
  assert.equal(decoded.ok, true);
  if (decoded.ok) assert.equal(decoded.value.messages.length, 0);
  const badProtobuf = new Uint8Array([0, 0, 0, 2, 0x08, 0x80]);
  const bad = decodeCastFrame(badProtobuf);
  assert.equal(bad.ok, false);
});

test("parses RECEIVER_STATUS payloads and normalizes fields", () => {
  const parsed = parseReceiverStatusPayload(
    JSON.stringify({
      type: "RECEIVER_STATUS",
      requestId: 9,
      status: {
        applications: [
          {
            appId: "233637DE",
            displayName: "YouTube",
            sessionId: "session-1",
            statusText: "Playing",
            transportId: "web-1",
            namespaces: [{ name: "urn:x-cast:com.google.cast.media" }],
          },
        ],
        volume: { level: 0.5, muted: false, controlType: "attenuation" },
        isActiveInput: true,
        isStandby: true,
      },
    }),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.requestId, 9);
  assert.deepEqual(parsed.value.status, {
    applications: [
      {
        appId: "233637DE",
        displayName: "YouTube",
        sessionId: "session-1",
        statusText: "Playing",
        transportId: "web-1",
        namespaces: ["urn:x-cast:com.google.cast.media"],
      },
    ],
    volume: { level: 0.5, muted: false },
    isActiveInput: true,
    isStandBy: true,
  });
  assert.equal(parseReceiverStatusPayload("not json").ok, false);
  assert.equal(
    parseReceiverStatusPayload(JSON.stringify({ type: "INVALID_REQUEST", requestId: 1 })).ok,
    false,
  );
  assert.equal(
    parseReceiverStatusPayload(JSON.stringify({ type: "RECEIVER_STATUS" })).ok,
    false,
  );
});
