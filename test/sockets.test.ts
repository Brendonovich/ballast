import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect, Fiber } from "effect";
import { WebSocket, WebSocketServer } from "ws";
import { runScript } from "@ballast/core";
import { webSocketResources } from "../packages/websocket/src/resource.ts";
import { makeTuiObserver, renderTui, TuiModel } from "../packages/cli/src/tui.ts";

const clientFixture = resolve(import.meta.dirname, "./socket-client.fixture.ts");
const serverFixture = resolve(import.meta.dirname, "./socket-server.fixture.ts");

const waitFor = async (predicate: () => boolean, message: string, timeout = 3000): Promise<void> => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
};

test("observes client WebSocket connections and message metadata", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolveListening) => wss.once("listening", resolveListening));
  const address = wss.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected an inet WebSocket server address");
  }
  wss.on("connection", (socket) => {
    socket.on("message", () => {
      socket.send("pong");
    });
  });

  const previousUrl = process.env.BALLAST_TEST_WS_URL;
  process.env.BALLAST_TEST_WS_URL = `ws://127.0.0.1:${address.port}`;
  const model = new TuiModel("client");
  try {
    await Effect.runPromise(
      runScript(clientFixture, [], {}, { observer: makeTuiObserver(model) }).pipe(
        Effect.provide(NodePath.layer),
      ),
    );
    await waitFor(
      () => model.state.webSockets.some((socket) => socket.status === "disconnected"),
      "client websocket to disconnect",
    );
    const pane = model.state.webSockets[0];
    assert.ok(pane);
    assert.equal(pane.url, `ws://127.0.0.1:${address.port}`);
    const texts = pane.entries.map((entry) => entry.text);
    assert.ok(texts.includes("connecting"));
    assert.ok(texts.includes("connected"));
    assert.ok(texts.includes('#1 → text 4B "ping"'));
    assert.ok(texts.includes('#1 ← text 4B "pong"'));
    assert.ok(texts.some((text) => text.startsWith("disconnected")));

    const rendered = renderTui(
      { ...model.state, selectedKey: `websocket:${pane.id}` },
      { columns: 120, rows: 16 },
      { color: false },
    ).lines.join("\n");
    assert.match(rendered, /WEBSOCKETS/);
    assert.match(rendered, /2 msgs/);
    assert.match(rendered, /← text 4B "pong"/);
  } finally {
    if (previousUrl === undefined) delete process.env.BALLAST_TEST_WS_URL;
    else process.env.BALLAST_TEST_WS_URL = previousUrl;
    await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
  }
});

test("observes SocketServer clients and message metadata", async () => {
  const model = new TuiModel("server");
  const fiber = Effect.runFork(
    runScript(
      serverFixture,
      webSocketResources,
      { resources: { echo: { host: "127.0.0.1", port: 0 } } },
      { observer: makeTuiObserver(model) },
    ).pipe(Effect.provide(NodePath.layer)),
  );
  let client: WebSocket | undefined;
  try {
    await waitFor(
      () =>
        model.state.resources.some(
          (resource) => resource.id === "echo" && resource.serverAddress !== undefined,
        ),
      "server to listen",
    );
    const pane = model.state.resources.find((resource) => resource.id === "echo");
    assert.ok(pane);
    assert.ok(pane.serverAddress);
    const port = Number(pane.serverAddress.slice(pane.serverAddress.lastIndexOf(":") + 1));
    assert.ok(port > 0);
    client = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      client?.once("open", () => resolveOpen());
      client?.once("error", rejectOpen);
    });
    const reply = new Promise<string>((resolveMessage) => {
      client?.once("message", (data) => resolveMessage(String(data)));
    });
    client.send("hello");
    assert.equal(await reply, "echo:hello");
    await waitFor(() => pane.serverMessages === 2, "server messages");
    assert.equal(pane.serverClients, 1);
    const texts = pane.entries.map((entry) => entry.text);
    assert.ok(texts.some((text) => text.startsWith("+ client-1")));
    assert.ok(texts.includes('[client-1] ← text 5B "hello"'));
    assert.ok(texts.includes('[client-1] → text 10B "echo:hello"'));

    const rendered = renderTui(
      { ...model.state, selectedKey: `resource:${pane.id}` },
      { columns: 140, rows: 18 },
      { color: false },
    ).lines.join("\n");
    assert.doesNotMatch(rendered, /SERVERS/);
    assert.match(rendered, /echo \(websocket\.server\)/);
    assert.match(rendered, /1 client/);
    assert.match(rendered, /2 msgs/);
    assert.match(rendered, /\[client-1\] ← text 5B "hello"/);
  } finally {
    client?.terminate();
    await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
  }
  await waitFor(
    () =>
      model.state.resources.find((resource) => resource.id === "echo")?.status === "disconnected",
    "server resource to disconnect",
  );
});
