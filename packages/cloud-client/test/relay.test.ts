import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import type { RelayServerMessage, RelayStreamRef } from "@ballast/cloud-protocol";
import { makeMemoryRelayCursorStore } from "../src/cursors.ts";
import type { RelayCursorStoreService } from "../src/cursors.ts";
import { startCloudRelay } from "../src/relay.ts";

const stream: RelayStreamRef = { _tag: "twitch", connectionId: "conn-1" };

const send = (socket: WebSocket, message: RelayServerMessage): void => {
  socket.send(JSON.stringify(message));
};

const hello = (head: number, oldest: number | null, gap = false): RelayServerMessage => ({
  _tag: "hello",
  stream,
  serverTime: Date.now(),
  head,
  oldest,
  gap,
});

const event = (seq: number, id: string): RelayServerMessage => ({
  _tag: "event",
  seq,
  stale: false,
  envelope: {
    id,
    integration: "twitch",
    topic: "twitch/channel.channel_points_custom_reward_redemption.add",
    connectionId: "conn-1",
    occurredAt: Date.now(),
    receivedAt: Date.now(),
    payload: {},
    onStale: "drop",
    maxAgeMs: 60_000,
  },
});

interface TestServer {
  readonly url: string;
  readonly urls: ReadonlyArray<string>;
  readonly close: () => void;
}

const startServer = (
  onConnection: (socket: WebSocket, url: string) => void,
): Effect.Effect<TestServer, Error, import("effect/Scope").Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<TestServer>((resolve, reject) => {
          const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
          const urls: Array<string> = [];
          server.on("error", reject);
          server.on("listening", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              reject(new Error("No WebSocket port"));
              return;
            }
            server.on("connection", (socket, request) => {
              const url = request.url ?? "";
              urls.push(url);
              onConnection(socket, url);
            });
            resolve({
              url: "http://127.0.0.1:" + address.port,
              urls,
              close: () => {
                for (const socket of server.clients) socket.terminate();
                server.close();
              },
            });
          });
        }),
      catch: (cause) => new Error(String(cause)),
    }),
    (server) => Effect.sync(() => server.close()),
  );

const waitForCursor = (
  cursors: RelayCursorStoreService,
  expected: number,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const deadline = Date.now() + 5_000;
    while (true) {
      const current = yield* cursors.get(stream);
      if (current === expected) return;
      if (Date.now() > deadline)
        return yield* Effect.fail(
          new Error(
            "Timed out waiting for cursor " +
              expected +
              " (last " +
              (current === undefined ? "none" : current) +
              ")",
          ),
        );
      yield* Effect.sleep("10 millis");
    }
  });

const tokens = {
  accessToken: Effect.succeed("test-token"),
  refresh: Effect.succeed(false),
};

describe("relay stream cursors", () => {
  it.live("advances the cursor only after the listener finishes the entry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer((socket) => {
          send(socket, hello(7, 7));
          send(socket, event(7, "event-7"));
        });
        const cursors = yield* makeMemoryRelayCursorStore();
        yield* cursors.set(stream, 6);
        const relay = yield* startCloudRelay({
          baseUrl: server.url,
          tokens,
          cursors,
        });
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();

        yield* relay.listen(stream, (message) =>
          message._tag === "event"
            ? Effect.gen(function* () {
                yield* Deferred.done(started, Exit.void);
                yield* Deferred.await(release);
              })
            : Effect.void,
        );

        yield* Deferred.await(started);
        expect(yield* cursors.get(stream)).toBe(6);

        yield* Deferred.done(release, Exit.void);
        yield* waitForCursor(cursors, 7);
      }),
    ),
  );

  it.live("uses the hello head as the cursor for a stream that started live", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sockets: Array<WebSocket> = [];
        const server = yield* startServer((socket) => {
          sockets.push(socket);
          send(socket, hello(3, 3));
        });
        const cursors = yield* makeMemoryRelayCursorStore();
        const relay = yield* startCloudRelay({
          baseUrl: server.url,
          tokens,
          cursors,
        });

        yield* relay.open(stream);
        yield* waitForCursor(cursors, 3);
        yield* Effect.sync(() => sockets[0]?.close());

        const deadline = Date.now() + 5_000;
        while (server.urls.length < 2) {
          if (Date.now() > deadline)
            return yield* Effect.fail(new Error("Timed out waiting for the reconnect"));
          yield* Effect.sleep("50 millis");
        }
        expect(server.urls[1]).toContain("after=3");
      }),
    ),
  );

  it.live("reconnects with the last handled cursor and delivers only missed entries", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sockets: Array<WebSocket> = [];
        const server = yield* startServer((socket, url) => {
          sockets.push(socket);
          const after = new URL(url, "http://127.0.0.1").searchParams.get("after");
          if (after === null) {
            send(socket, hello(1, 1));
            send(socket, event(1, "event-1"));
            return;
          }
          send(socket, hello(2, 1));
          send(socket, event(2, "event-2"));
        });
        const cursors = yield* makeMemoryRelayCursorStore();
        const relay = yield* startCloudRelay({
          baseUrl: server.url,
          tokens,
          cursors,
        });
        const received = yield* Ref.make<ReadonlyArray<number>>([]);
        const firstSeen = yield* Deferred.make<void>();

        yield* relay.listen(stream, (message) =>
          message._tag === "event"
            ? Effect.gen(function* () {
                yield* Ref.update(received, (seqs) => [...seqs, message.seq]);
                if (message.seq === 1) yield* Deferred.done(firstSeen, Exit.void);
              })
            : Effect.void,
        );

        yield* Deferred.await(firstSeen);
        yield* waitForCursor(cursors, 1);
        yield* Effect.sync(() => sockets[0]?.close());

        yield* waitForCursor(cursors, 2);
        expect(yield* Ref.get(received)).toEqual([1, 2]);
        expect(server.urls[1]).toContain("after=1");
      }),
    ),
  );
});
