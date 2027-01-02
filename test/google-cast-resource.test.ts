import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect, Queue } from "effect";
import { planScript, runScript } from "@ballast/core";
import {
  CastUnreachable,
  decodeCastFrame,
  encodeCastFrame,
  receiverNamespace,
  type CastMessage,
  type CastTransport,
  type CastTransportFactory,
} from "../packages/effect-google-cast/src/index.ts";
import { makeGoogleCastDeviceResource } from "../packages/google-cast/src/index.ts";
import { googleCastFixtureState } from "./google-cast-resource.fixture.ts";

const fixture = resolve(import.meta.dirname, "./google-cast-resource.fixture.ts");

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
};

const makeRespondingTransport = (): Effect.Effect<CastTransport> =>
  Effect.gen(function* () {
    const incoming = yield* Queue.bounded<Uint8Array>(64);
    return {
      write: (bytes) =>
        Effect.gen(function* () {
          const decoded = decodeCastFrame(bytes);
          if (!decoded.ok) return yield* Effect.die(new Error(decoded.reason));
          const message = decoded.value;
          if (
            message.namespace !== receiverNamespace ||
            message.payloadType !== "string" ||
            message.payloadUtf8 === undefined
          ) {
            return;
          }
          const payload = JSON.parse(message.payloadUtf8) as {
            readonly type?: string;
            readonly requestId?: number;
          };
          if (payload.type === "GET_STATUS" && typeof payload.requestId === "number") {
            const response: CastMessage = {
              sourceId: "receiver-0",
              destinationId: message.sourceId,
              namespace: receiverNamespace,
              payloadType: "string",
              payloadUtf8: JSON.stringify({
                type: "RECEIVER_STATUS",
                requestId: payload.requestId,
                status: rawStatus,
              }),
            };
            yield* Queue.offer(incoming, encodeCastFrame(response)).pipe(Effect.asVoid);
          }
        }),
      read: () => Queue.take(incoming),
    };
  });

const config = {
  resources: {
    tv: {
      host: "127.0.0.1",
      timeoutMs: 300,
    },
  },
};

test("plans a google-cast.device resource with its config schema", async () => {
  const manifest = await Effect.runPromise(
    planScript(fixture, [makeGoogleCastDeviceResource()]).pipe(Effect.provide(NodePath.layer)),
  );
  const declaration = manifest.declarations.find((item) => item.id === "tv");
  assert.equal(declaration?.kind, "google-cast.device");
  const schema = manifest.configSchema as {
    required?: Array<string>;
    properties: { resources: { required?: Array<string> } };
  };
  assert.deepEqual(schema.required, ["resources"]);
  assert.deepEqual(schema.properties.resources.required, ["tv"]);
});

test("runs a declared Google Cast device through direct methods and .handle", async () => {
  const peer = await Effect.runPromise(makeRespondingTransport());
  const createTransport: CastTransportFactory = () => Effect.succeed(peer);
  googleCastFixtureState.callDevice = true;
  Object.assign(googleCastFixtureState, { status: undefined });
  await Effect.runPromise(
    runScript(
      fixture,
      [makeGoogleCastDeviceResource({ createTransport })],
      config,
    ).pipe(Effect.provide(NodePath.layer)),
  );
  assert.equal(googleCastFixtureState.status?.applications[0]?.displayName, "Plex");
  assert.equal(googleCastFixtureState.status?.isStandBy, false);
});

test("keeps running when the Cast device is unreachable", async () => {
  const createTransport: CastTransportFactory = () =>
    Effect.fail(
      new CastUnreachable({
        host: "127.0.0.1",
        port: 8009,
        operation: "connect TLS",
        reason: "ECONNREFUSED",
      }),
    );
  googleCastFixtureState.callDevice = false;
  const result = await Effect.runPromise(
    Effect.exit(
      runScript(
        fixture,
        [makeGoogleCastDeviceResource({ createTransport })],
        config,
      ).pipe(Effect.provide(NodePath.layer)),
    ),
  );
  assert.equal(result._tag, "Success");
});

test("rejects invalid config before connecting", async () => {
  let connected = false;
  const createTransport: CastTransportFactory = () =>
    Effect.sync(() => {
      connected = true;
      return {
        write: () => Effect.void,
        read: () => Effect.never,
      };
    });
  const result = await Effect.runPromise(
    Effect.exit(
      runScript(
        fixture,
        [makeGoogleCastDeviceResource({ createTransport })],
        { resources: { tv: { host: "http://192.168.0.7" } } },
      ).pipe(Effect.provide(NodePath.layer)),
    ),
  );
  assert.equal(result._tag, "Failure");
  assert.equal(connected, false);
});
