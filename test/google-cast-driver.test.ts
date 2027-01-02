import assert from "node:assert/strict";
import test from "node:test";
import { Effect, Queue } from "effect";
import {
  CastInvalidResponse,
  CastUnreachable,
  decodeCastFrame,
  encodeCastFrame,
  makeCastDriver,
  receiverNamespace,
  type CastMessage,
  type CastReceiverStatus,
  type CastTransport,
  type CastTransportFactory,
} from "../packages/effect-google-cast/src/index.ts";

interface Peer {
  readonly transport: CastTransport;
  readonly sent: Array<CastMessage>;
  readonly offer: (message: CastMessage) => Effect.Effect<void>;
  readonly failRead: (error: CastUnreachable) => Effect.Effect<void>;
}

const makePeer = (
  onWrite?: (
    message: CastMessage,
    offer: (message: CastMessage) => Effect.Effect<void>,
  ) => Effect.Effect<void>,
): Effect.Effect<Peer> =>
  Effect.gen(function* () {
    const incoming = yield* Queue.bounded<Uint8Array | CastUnreachable>(64);
    const sent: Array<CastMessage> = [];
    const offer = (message: CastMessage): Effect.Effect<void> =>
      Queue.offer(incoming, encodeCastFrame(message)).pipe(Effect.asVoid);
    const failRead = (error: CastUnreachable): Effect.Effect<void> =>
      Queue.offer(incoming, error).pipe(Effect.asVoid);
    const transport: CastTransport = {
      write: (bytes) =>
        Effect.gen(function* () {
          const decoded = decodeCastFrame(bytes);
          if (!decoded.ok) return yield* Effect.die(new Error(decoded.reason));
          sent.push(decoded.value);
          if (onWrite !== undefined) yield* onWrite(decoded.value, offer);
        }),
      read: () =>
        Queue.take(incoming).pipe(
          Effect.flatMap((item) =>
            item instanceof CastUnreachable ? Effect.fail(item) : Effect.succeed(item),
          ),
        ),
    };
    return { transport, sent, offer, failRead };
  });

const rawStatus = {
  applications: [
    {
      appId: "233637DE",
      displayName: "Plex",
      sessionId: "session-1",
      statusText: "Playing",
      transportId: "web-1",
    },
  ],
  volume: { level: 1, muted: false },
  isActiveInput: true,
  isStandBy: false,
} as const;

const statusResponse = (message: CastMessage, requestId: number, status: unknown = rawStatus): CastMessage => ({
  sourceId: "receiver-0",
  destinationId: message.sourceId,
  namespace: receiverNamespace,
  payloadType: "string",
  payloadUtf8: JSON.stringify({ type: "RECEIVER_STATUS", requestId, status }),
});

const respondToStatus = (
  status: unknown = rawStatus,
): ((
  message: CastMessage,
  offer: (message: CastMessage) => Effect.Effect<void>,
) => Effect.Effect<void>) =>
  (message, offer) =>
    Effect.gen(function* () {
      if (message.namespace !== receiverNamespace || message.payloadUtf8 === undefined) return;
      const payload = JSON.parse(message.payloadUtf8) as {
        readonly type?: string;
        readonly requestId?: number;
      };
      if (payload.type === "GET_STATUS" && typeof payload.requestId === "number") {
        yield* offer(statusResponse(message, payload.requestId, status));
      }
    });

const fromPeer = (peer: Peer): CastTransportFactory => () => Effect.succeed(peer.transport);

test("getStatus reuses one connection and parses receiver status", async () => {
  const peer = await Effect.runPromise(makePeer(respondToStatus()));
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* makeCastDriver(
          { host: "127.0.0.1", port: 8009, timeoutMs: 100 },
          { createTransport: fromPeer(peer) },
        );
        const first = yield* driver.getStatus();
        const second = yield* driver.getStatus();
        return { first, second, sent: peer.sent };
      }),
    ),
  );
  const expected: CastReceiverStatus = {
    applications: [
      {
        appId: "233637DE",
        displayName: "Plex",
        sessionId: "session-1",
        statusText: "Playing",
        transportId: "web-1",
      },
    ],
    volume: { level: 1, muted: false },
    isActiveInput: true,
    isStandBy: false,
  };
  assert.deepEqual(result.first, expected);
  assert.deepEqual(result.second, expected);
  assert.equal(result.sent.filter((message) => message.payloadUtf8?.includes("CONNECT") === true).length, 1);
  assert.equal(result.sent.filter((message) => message.payloadUtf8?.includes("GET_STATUS") === true).length, 2);
});

test("timeout closes the connection and the next query reconnects", async () => {
  const silent = await Effect.runPromise(makePeer());
  const healthy = await Effect.runPromise(makePeer(respondToStatus()));
  let connections = 0;
  const createTransport: CastTransportFactory = () => {
    connections++;
    return Effect.succeed(connections === 1 ? silent.transport : healthy.transport);
  };
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* makeCastDriver(
          { host: "127.0.0.1", port: 8009, timeoutMs: 40 },
          { createTransport },
        );
        const firstError = yield* driver.getStatus().pipe(Effect.flip);
        const second = yield* driver.getStatus();
        return { firstError, second, connections };
      }),
    ),
  );
  assert.ok(result.firstError instanceof CastUnreachable);
  assert.match(result.firstError.message, /timed out/);
  assert.equal(result.connections, 2);
  assert.equal(result.second.applications[0]?.displayName, "Plex");
});

test("reader failure marks the connection dead and the next query reconnects", async () => {
  const peerError = new CastUnreachable({
    host: "127.0.0.1",
    port: 8009,
    operation: "read",
    reason: "socket closed",
  });
  const firstPeer = await Effect.runPromise(
    makePeer((message, offer) =>
      Effect.gen(function* () {
        if (message.namespace !== receiverNamespace || message.payloadUtf8 === undefined) return;
        const payload = JSON.parse(message.payloadUtf8) as { type?: string; requestId?: number };
        if (payload.type === "GET_STATUS" && typeof payload.requestId === "number") {
          yield* offer(statusResponse(message, payload.requestId));
        }
      }),
    ),
  );
  const secondPeer = await Effect.runPromise(makePeer(respondToStatus()));
  let connections = 0;
  const createTransport: CastTransportFactory = () => {
    connections++;
    return Effect.succeed(connections === 1 ? firstPeer.transport : secondPeer.transport);
  };
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* makeCastDriver(
          { host: "127.0.0.1", port: 8009, timeoutMs: 100 },
          { createTransport },
        );
        const first = yield* driver.getStatus();
        yield* firstPeer.failRead(peerError);
        yield* Effect.sleep("20 millis");
        const second = yield* driver.getStatus();
        return { first, second, connections };
      }),
    ),
  );
  assert.equal(result.first.applications[0]?.displayName, "Plex");
  assert.equal(result.connections, 2);
  assert.equal(result.second.applications[0]?.displayName, "Plex");
});

test("invalid receiver payload fails with CastInvalidResponse", async () => {
  const peer = await Effect.runPromise(
    makePeer((message, offer) =>
      Effect.gen(function* () {
        if (message.namespace !== receiverNamespace || message.payloadUtf8 === undefined) return;
        const payload = JSON.parse(message.payloadUtf8) as { type?: string; requestId?: number };
        if (payload.type === "GET_STATUS" && typeof payload.requestId === "number") {
          yield* offer({
            sourceId: "receiver-0",
            destinationId: message.sourceId,
            namespace: receiverNamespace,
            payloadType: "string",
            payloadUtf8: JSON.stringify({ type: "INVALID_REQUEST", requestId: payload.requestId }),
          });
        }
      }),
    ),
  );
  const error = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* makeCastDriver(
          { host: "127.0.0.1", port: 8009, timeoutMs: 100 },
          { createTransport: fromPeer(peer) },
        );
        return yield* driver.getStatus().pipe(Effect.flip);
      }),
    ),
  );
  assert.ok(error instanceof CastInvalidResponse);
});

test("responds to heartbeat PING with PONG", async () => {
  const peer = await Effect.runPromise(makePeer(respondToStatus()));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* makeCastDriver(
          { host: "127.0.0.1", port: 8009, timeoutMs: 100 },
          { createTransport: fromPeer(peer) },
        );
        yield* driver.getStatus();
        yield* peer.offer({
          sourceId: "receiver-0",
          destinationId: "sender-ballast",
          namespace: "urn:x-cast:com.google.cast.tp.heartbeat",
          payloadType: "string",
          payloadUtf8: JSON.stringify({ type: "PING" }),
        });
        yield* Effect.sleep("20 millis");
      }),
    ),
  );
  const pong = peer.sent.find((message) => message.payloadUtf8?.includes("PONG") === true);
  assert.ok(pong !== undefined);
});
