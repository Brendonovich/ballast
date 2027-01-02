import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect, Logger, Schema } from "effect";
import {
  resourcePaneKey,
  runScript,
  stdoutPaneKey,
  subscriptionPaneKey,
  type ResourceDefinition,
} from "@ballast/core";
import {
  displayWidth,
  makeTuiLogger,
  makeTuiObserver,
  renderTui,
  TuiModel,
} from "../packages/cli/src/tui.ts";

const fixture = resolve(import.meta.dirname, "./tui.fixture.ts");

const probeResource: ResourceDefinition<string, { readonly value: string }> = {
  kind: "test.probe",
  config: Schema.String,
  connect: (config) =>
    Effect.gen(function* () {
      yield* Effect.log(`probe boot ${config}`);
      return { value: config };
    }),
};

test("run observer and TUI logger route resource logs, stdout, and subscription events", async () => {
  const model = new TuiModel("tui.fixture.ts");
  await Effect.runPromise(
    runScript(
      fixture,
      [probeResource],
      { resources: { probe: "hello" } },
      { observer: makeTuiObserver(model) },
    ).pipe(
      Effect.provide(Logger.layer([makeTuiLogger(model)])),
      Effect.provide(NodePath.layer),
    ),
  );

  const resource = model.state.resources.find((item) => item.id === "probe");
  assert.ok(resource);
  assert.equal(resource.kind, "test.probe");
  assert.equal(resource.status, "disconnected");
  const statusTexts = resource.entries
    .filter((entry) => entry.tag === "STATUS")
    .map((entry) => entry.text);
  assert.deepEqual(statusTexts, ["connecting", "connected", "disconnected"]);
  assert.ok(resource.entries.some((entry) => entry.text.includes("probe boot hello")));

  const subscription = model.state.subscriptions.find((item) => item.id === "ticker");
  assert.ok(subscription);
  assert.equal(subscription.display, "Ticker");
  assert.equal(subscription.type, "tick");
  assert.equal(subscription.status, "active");
  assert.ok(subscription.entries.some((entry) => entry.text === "producer started"));
  const eventEntry = subscription.entries.find((entry) => entry.tag === "EVENT");
  assert.ok(eventEntry);
  assert.match(eventEntry.text, /"kind": "tick"/);
  assert.match(eventEntry.text, /"value": 42/);

  const stdoutText = model.state.stdout.map((entry) => entry.text).join("\n");
  assert.match(stdoutText, /script started/);
  assert.match(stdoutText, /handled tick 42/);
});

test("run observer marks a failed resource and keeps its logs", async () => {
  const model = new TuiModel("tui.fixture.ts");
  const failingResource: ResourceDefinition<string, never> = {
    kind: "test.probe",
    config: Schema.String,
    connect: () =>
      Effect.gen(function* () {
        yield* Effect.log("about to fail");
        return yield* Effect.fail(new Error("boom"));
      }),
  };
  await assert.rejects(
    () =>
      Effect.runPromise(
        runScript(
          fixture,
          [failingResource],
          { resources: { probe: "hello" } },
          { observer: makeTuiObserver(model), failFast: true },
        ).pipe(
          Effect.provide(Logger.layer([makeTuiLogger(model)])),
          Effect.provide(NodePath.layer),
        ),
      ),
    /boom/,
  );
  const resource = model.state.resources.find((item) => item.id === "probe");
  assert.ok(resource);
  assert.equal(resource.status, "failed");
  assert.equal(resource.error, "boom");
  assert.ok(resource.entries.some((entry) => entry.text.includes("about to fail")));
  assert.ok(resource.entries.some((entry) => entry.text === "failed: boom"));
});

test("TUI logs reconnecting and reconnected resource lifecycle statuses", () => {
  const model = new TuiModel("reconnect");
  model.declareResources([{ id: "main", kind: "obs.connection" }]);
  model.setResourceStatus("main", "connecting");
  model.setResourceStatus("main", "connected");
  model.setResourceStatus("main", "reconnecting", "socket closed");
  model.setResourceStatus("main", "connected");
  const resource = model.state.resources.find((item) => item.id === "main");
  assert.ok(resource);
  assert.equal(resource.status, "connected");
  assert.deepEqual(
    resource.entries.filter((entry) => entry.tag === "STATUS").map((entry) => entry.text),
    ["connecting", "connected", "reconnecting: socket closed", "reconnected"],
  );
});

test("TUI renders sidebar sections and selected pane content", () => {
  const model = new TuiModel("demo");
  model.declareResources([{ id: "main", kind: "obs.connection" }]);
  model.declareSubscriptions([
    { id: "chat", display: "Chat", type: "channel.chat.message" },
  ]);
  model.setResourceStatus("main", "connected");
  model.addLog(resourcePaneKey("main"), {
    time: "12:00:00.000",
    tag: "INFO",
    tone: "info",
    text: "resource log",
  });
  model.setSubscriptionStatus("chat", "active");
  model.addSubscriptionEvent("chat", { type: "channel.chat.message", message: "hi" });
  model.addLog(stdoutPaneKey, {
    time: "12:00:00.000",
    tag: "INFO",
    tone: "info",
    text: "stdout log",
  });

  const size = { columns: 90, rows: 16 };
  let rendered = renderTui(model.state, size, { color: false });
  const stdoutScreen = rendered.lines.join("\n");
  assert.match(stdoutScreen, /OUTPUT/);
  assert.match(stdoutScreen, /stdout/);
  assert.match(stdoutScreen, /RESOURCES/);
  assert.match(stdoutScreen, /main/);
  assert.match(stdoutScreen, /SUBSCRIPTIONS/);
  assert.match(stdoutScreen, /Chat/);
  assert.match(stdoutScreen, /stdout log/);
  assert.doesNotMatch(stdoutScreen, /resource log/);
  assert.ok(rendered.lines.every((line) => displayWidth(line) <= size.columns));

  model.moveSelection(1);
  rendered = renderTui(model.state, size, { color: false });
  const resourceScreen = rendered.lines.join("\n");
  assert.match(resourceScreen, /main \(obs\.connection\)/);
  assert.match(resourceScreen, /resource log/);
  assert.doesNotMatch(resourceScreen, /stdout log/);

  model.moveSelection(1);
  rendered = renderTui(model.state, size, { color: false });
  const subscriptionScreen = rendered.lines.join("\n");
  assert.match(subscriptionScreen, /Chat \(chat\) · channel\.chat\.message/);
  assert.doesNotMatch(subscriptionScreen, /· active/);
  assert.doesNotMatch(subscriptionScreen, /1 event/);
  assert.match(subscriptionScreen, /EVENT/);
  assert.match(subscriptionScreen, /"message": "hi"/);

  assert.equal(subscriptionPaneKey("chat"), "subscription:chat");
});

test("TUI lists artifacts below stdout with a clickable URL", () => {
  const model = new TuiModel("demo");
  model.declareResources([{ id: "main", kind: "obs.connection" }]);
  model.declareArtifacts([
    {
      name: "chat",
      title: "Twitch chat",
      url: "http://127.0.0.1:47831/a/token/chat/index.html",
    },
  ]);
  model.addArtifactRequest({
    artifact: "chat",
    channel: "api",
    procedure: "History",
    payload: null,
  });

  const size = { columns: 140, rows: 16 };
  let screen = renderTui(model.state, size, { color: false }).lines.join("\n");
  assert.ok(screen.indexOf("OUTPUT") < screen.indexOf("ARTIFACTS"));
  assert.match(screen, /Twitch chat \(chat\)/);
  assert.match(screen, /stdout/);

  model.moveSelection(1);
  screen = renderTui(model.state, size, { color: false }).lines.join("\n");
  assert.match(screen, /Twitch chat \(chat\) · artifact/);
  assert.match(
    screen,
    /\x1b\]8;;http:\/\/127\.0\.0\.1:47831\/a\/token\/chat\/index\.html/, // oxlint-disable-line no-control-regex -- testing OSC 8 hyperlink output
  );
  assert.doesNotMatch(screen, /\d\d:\d\d:\d\d\.\d+ URL/);
  assert.match(screen, /API History/);

  for (let index = 0; index < 40; index++) {
    model.addArtifactRequest({
      artifact: "chat",
      channel: "api",
      procedure: `Request${index}`,
      payload: index,
    });
  }
  model.scrollSelected(5, 100);
  const scrolled = renderTui(model.state, size, { color: false });
  const scrolledScreen = scrolled.lines.join("\n");
  assert.match(
    scrolledScreen,
    /\x1b\]8;;http:\/\/127\.0\.0\.1:47831\/a\/token\/chat\/index\.html/, // oxlint-disable-line no-control-regex -- testing OSC 8 hyperlink output
  );
  assert.match(scrolledScreen, /Request3\d/);
});

test("TUI follows streaming output at the bottom and can scroll to the top", () => {
  const model = new TuiModel("scroll");
  for (let index = 0; index < 40; index++) {
    model.addLog(stdoutPaneKey, {
      time: "12:00:00.000",
      tag: "INFO",
      tone: "info",
      text: `line-${index}`,
    });
  }
  const size = { columns: 80, rows: 10 };
  let rendered = renderTui(model.state, size, { color: false });
  assert.ok(rendered.maxScroll > 0);
  const tail = rendered.lines.join("\n");
  assert.match(tail, /line-39$/m);
  assert.doesNotMatch(tail, /line-0$/m);

  model.scrollSelected(rendered.maxScroll, rendered.maxScroll);
  rendered = renderTui(model.state, size, { color: false });
  const top = rendered.lines.join("\n");
  assert.match(top, /line-0$/m);
  assert.doesNotMatch(top, /line-39$/m);
});
