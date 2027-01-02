import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer, type TLSSocket } from "node:tls";
import test from "node:test";
import { Effect } from "effect";
import {
  decodeCastFrames,
  encodeCastFrame,
  makeCastDriver,
  receiverNamespace,
} from "../packages/effect-google-cast/src/index.ts";

const cert = readFileSync(resolve(import.meta.dirname, "fixtures/google-cast-cert.pem"), "utf8");
const key = readFileSync(resolve(import.meta.dirname, "fixtures/google-cast-key.pem"), "utf8");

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
  volume: { level: 0.75, muted: false },
};

const concat = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.length === 0) return right;
  const joined = new Uint8Array(left.length + right.length);
  joined.set(left, 0);
  joined.set(right, left.length);
  return joined;
};

const startCastServer = (): Promise<{ readonly port: number; readonly close: () => Promise<void> }> =>
  new Promise((resolvePromise, reject) => {
    const sockets = new Set<TLSSocket>();
    const server = createServer({ key, cert }, (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      let buffer: Uint8Array = new Uint8Array(0);
      socket.on("data", (chunk: Buffer) => {
        buffer = concat(buffer, new Uint8Array(chunk));
        const decoded = decodeCastFrames(buffer);
        if (!decoded.ok) {
          socket.destroy();
          return;
        }
        buffer = decoded.value.rest;
        for (const message of decoded.value.messages) {
          if (
            message.namespace !== receiverNamespace ||
            message.payloadType !== "string" ||
            message.payloadUtf8 === undefined
          ) {
            continue;
          }
          const payload = JSON.parse(message.payloadUtf8) as {
            readonly type?: string;
            readonly requestId?: number;
          };
          if (payload.type === "GET_STATUS" && typeof payload.requestId === "number") {
            socket.write(
              encodeCastFrame({
                sourceId: "receiver-0",
                destinationId: message.sourceId,
                namespace: receiverNamespace,
                payloadType: "string",
                payloadUtf8: JSON.stringify({
                  type: "RECEIVER_STATUS",
                  requestId: payload.requestId,
                  status: rawStatus,
                }),
              }),
            );
          }
        }
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("mock Cast server did not bind a port"));
        return;
      }
      resolvePromise({
        port: address.port,
        close: () =>
          new Promise<void>((done, fail) => {
            for (const socket of sockets) socket.destroy();
            server.close((error) => (error === undefined ? done() : fail(error)));
          }),
      });
    });
  });

test("loopback TLS Cast server: connects, sends GET_STATUS and reuses the connection", async () => {
  const server = await startCastServer();
  try {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* makeCastDriver({
            host: "127.0.0.1",
            port: server.port,
            timeoutMs: 1000,
          });
          const first = yield* driver.getStatus();
          const second = yield* driver.getStatus();
          return { first, second };
        }),
      ),
    );
    assert.equal(result.first.applications[0]?.displayName, "Plex");
    assert.deepEqual(result.first.volume, { level: 0.75, muted: false });
    assert.equal(result.second.applications[0]?.appId, "233637DE");
  } finally {
    await server.close();
  }
});
