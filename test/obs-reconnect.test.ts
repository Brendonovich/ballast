import assert from "node:assert/strict";
import test from "node:test";
import { MockOBSSocket, OBSSocket } from "@sceneify/core";
import { Deferred, Effect, Fiber, Queue, Stream, type Cause } from "effect";
import { WebSocketServer, type WebSocket } from "ws";
import { connectReconnectingOBS } from "../packages/obs/src/socket.ts";

interface FakeOBS {
  readonly service: OBSSocket.OBSSocket;
  readonly calls: Array<{ readonly requestType: string; readonly requestData?: unknown }>;
  close(): void;
  subscriberCount(event: keyof OBSSocket.OBSEventTypes): number;
  emit<Type extends keyof OBSSocket.OBSEventTypes>(
    event: Type,
    data: OBSSocket.OBSEventTypes[Type],
  ): void;
  disposed: number;
}

const makeFakeOBS = (response: string): FakeOBS => {
  const calls: Array<{ readonly requestType: string; readonly requestData?: unknown }> = [];
  const eventQueues = new Map<
    keyof OBSSocket.OBSEventTypes,
    Set<Queue.Queue<unknown, Cause.Done>>
  >();
  const events: OBSSocket.OBSSocket["events"] = (event) =>
    Stream.callback<OBSSocket.OBSEventTypes[typeof event]>((queue) =>
      Effect.gen(function* () {
        const subscriber = queue as unknown as Queue.Queue<unknown, Cause.Done>;
        let queues = eventQueues.get(event);
        if (queues === undefined) {
          queues = new Set();
          eventQueues.set(event, queues);
        }
        queues.add(subscriber);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            const current = eventQueues.get(event);
            if (current === undefined) return;
            current.delete(subscriber);
            if (current.size === 0) eventQueues.delete(event);
          }),
        );
      }),
    );
  const service = OBSSocket.make(
    (requestType, requestData) =>
      Effect.sync(() => {
        calls.push(
          requestData === undefined ? { requestType } : { requestType, requestData },
        );
        return response as never;
      }),
    events,
  );
  const fake: FakeOBS = {
    service,
    calls,
    disposed: 0,
    subscriberCount: (event) => eventQueues.get(event)?.size ?? 0,
    close: () => {
      for (const queues of eventQueues.values()) {
        for (const queue of queues) Queue.endUnsafe(queue);
      }
    },
    emit: (event, data) => {
      for (const queue of eventQueues.get(event) ?? []) {
        Queue.offerUnsafe(queue, data);
      }
    },
  };
  return fake;
};

const context = (statuses: string[]) => ({
  id: "main",
  reportStatus: (status: string, detail?: string) => {
    statuses.push(detail === undefined ? status : status + ":" + detail);
  },
});

const waitFor = (ready: () => boolean) =>
  Effect.gen(function* () {
    while (!ready()) yield* Effect.sleep("1 millis");
  }).pipe(Effect.timeout("2 seconds"));

test("reconnecting OBS socket survives a drop, queues calls and keeps event streams alive", async () => {
  const statuses: string[] = [];
  const created: FakeOBS[] = [];
  const allowReconnect = Effect.runSync(Deferred.make<void>());
  const createSocket = () =>
    Effect.gen(function* () {
      if (created.length > 0) yield* Deferred.await(allowReconnect);
      const socket = makeFakeOBS(`response-${created.length}`);
      created.push(socket);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          socket.disposed += 1;
        }),
      );
      return socket.service;
    });

  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* connectReconnectingOBS(
          { url: "ws://obs.test" },
          context(statuses),
          { reconnectDelay: "20 millis", createSocket },
        );
        const eventQueue = yield* Queue.unbounded<string>();
        const eventsFiber = yield* Effect.forkChild(
          socket.events("CurrentProgramSceneChanged").pipe(
            Stream.runForEach((event) =>
              Queue.offer(eventQueue, event.sceneName).pipe(Effect.asVoid),
            ),
          ),
        );
        // One close watcher plus the forwarded event stream must be attached.
        yield* waitFor(() => created[0]!.subscriberCount("CurrentProgramSceneChanged") === 2);

        const firstCall = yield* socket.call("GetSceneList", undefined);
        created[0]!.emit("CurrentProgramSceneChanged", {
          sceneName: "Before",
          sceneUuid: "before",
        });
        const before = yield* Queue.take(eventQueue);

        created[0]!.close();
        yield* waitFor(() => statuses.some((status) => status.startsWith("reconnecting")));
        const pendingCall = yield* Effect.forkChild(socket.call("GetSceneList", undefined));
        const createdDuringDelay = created.length;
        yield* Deferred.succeed(allowReconnect, undefined);

        const secondCall = yield* Fiber.join(pendingCall);
        yield* waitFor(() => created[1]?.subscriberCount("CurrentProgramSceneChanged") === 2);
        created[1]!.emit("CurrentProgramSceneChanged", {
          sceneName: "After",
          sceneUuid: "after",
        });
        const after = yield* Queue.take(eventQueue);
        yield* Fiber.interrupt(eventsFiber);
        return { firstCall, secondCall, before, after, createdDuringDelay };
      }),
    ).pipe(Effect.timeout("5 seconds")),
  );

  assert.equal(result.firstCall, "response-0");
  assert.equal(result.createdDuringDelay, 1);
  assert.equal(result.secondCall, "response-1");
  assert.equal(result.before, "Before");
  assert.equal(result.after, "After");
  assert.equal(created.length, 2);
  assert.equal(created[0]!.calls[0]?.requestType, "GetSceneList");
  assert.equal(created[1]!.calls[0]?.requestType, "GetSceneList");
  assert.deepEqual(statuses, ["reconnecting:connection closed", "connected"]);
  assert.equal(created[0]!.disposed, 1);
  assert.equal(created[1]!.disposed, 1);
});

test("reconnecting OBS socket retries failed reconnect attempts", async () => {
  const statuses: string[] = [];
  const created: FakeOBS[] = [];
  let attempts = 0;
  const createSocket = () =>
    Effect.gen(function* () {
      attempts += 1;
      if (attempts === 2) return yield* Effect.fail(new Error("refused"));
      const socket = makeFakeOBS(`response-${created.length}`);
      created.push(socket);
      return socket.service;
    });

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* connectReconnectingOBS(
          { url: "ws://obs.test" },
          context(statuses),
          { reconnectDelay: "5 millis", createSocket },
        );
        yield* waitFor(() => created[0]!.subscriberCount("CurrentProgramSceneChanged") === 1);
        created[0]!.close();
        yield* waitFor(() => statuses.includes("connected"));
        assert.equal(yield* socket.call("GetSceneList", undefined), "response-1");
      }),
    ).pipe(Effect.timeout("5 seconds")),
  );

  assert.equal(attempts, 3);
  assert.equal(created.length, 2);
  assert.equal(statuses[0], "reconnecting:connection closed");
  assert.equal(statuses[1], "reconnecting:refused");
  assert.equal(statuses[2], "connected");
});

test("reconnecting OBS socket forwards request batches to the current socket", async () => {
  const statuses: string[] = [];
  const mock = MockOBSSocket.make({ scenes: [{ name: "Live" }] });
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* connectReconnectingOBS(
          { url: "mock://main" },
          context(statuses),
          { createSocket: () => Effect.succeed(mock.service) },
        );
        yield* socket.batch([
          socket.call("SetCurrentProgramScene", { sceneName: "Live" }),
        ]);
        return {
          program: mock.snapshot().currentProgramSceneName,
          batches: mock.batches.length,
        };
      }),
    ),
  );

  assert.equal(result.program, "Live");
  assert.equal(result.batches, 1);
});

const openFakeOBS = (): Promise<{
  url: string;
  server: WebSocketServer;
  sockets: Array<WebSocket>;
}> =>
  new Promise((resolve, reject) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const sockets: Array<WebSocket> = [];
    server.on("error", reject);
    server.on("listening", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("No WebSocket port"));
        return;
      }
      server.on("connection", (socket) => {
        sockets.push(socket);
        const connection = sockets.length;
        socket.send(
          JSON.stringify({
            op: 0,
            d: { obsWebSocketVersion: "5.0.0", rpcVersion: 1 },
          }),
        );
        socket.on("message", (data) => {
          const message = JSON.parse(String(data)) as {
            op: number;
            d: { requestId: string; requestType: string };
          };
          if (message.op === 1) {
            socket.send(
              JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }),
            );
          } else if (message.op === 6) {
            socket.send(
              JSON.stringify({
                op: 7,
                d: {
                  requestType: message.d.requestType,
                  requestId: message.d.requestId,
                  requestStatus: { result: true, code: 100 },
                  responseData: { connection },
                },
              }),
            );
          }
        });
      });
      resolve({
        url: "ws://127.0.0.1:" + address.port,
        server,
        sockets,
      });
    });
  });

test("default OBS socket connects through Sceneify's Effect Socket client and reconnects", async () => {
  const fake = await openFakeOBS();
  const statuses: string[] = [];
  try {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const socket = yield* connectReconnectingOBS(
            { url: fake.url },
            context(statuses),
            { reconnectDelay: "20 millis" },
          );
          const first = (yield* socket.call(
            "GetVersion",
            undefined,
          )) as unknown as { connection: number };
          fake.sockets[0]!.close(1000);
          while (!statuses.some((status) => status.startsWith("reconnecting"))) {
            yield* Effect.sleep("5 millis");
          }
          const pending = yield* Effect.forkChild(socket.call("GetVersion", undefined));
          yield* Effect.sleep("80 millis");
          const second = (yield* Fiber.join(pending)) as unknown as {
            connection: number;
          };
          return { first, second };
        }),
      ).pipe(Effect.timeout("2 seconds")),
    );

    assert.equal(result.first.connection, 1);
    assert.equal(result.second.connection, 2);
    assert.deepEqual(statuses, ["reconnecting:connection closed", "connected"]);
  } finally {
    for (const client of fake.server.clients) client.terminate();
    await new Promise<void>((resolve) => {
      fake.server.close(() => resolve());
    });
  }
});
