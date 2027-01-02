import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect, Logger, Schema } from "effect";
import {
  runScript,
  type ResourceDefinition,
  type ResourceStatus,
  type RunObserver,
} from "@ballast/core";

const fixture = resolve(import.meta.dirname, "./reconnect.fixture.ts");
const reconnectKind = "test.reconnect";

const makeResource = (
  connect: () => Effect.Effect<{ readonly value: string }, unknown>,
): ResourceDefinition<{}, { readonly value: string }> => ({
  kind: reconnectKind,
  config: Schema.Struct({}),
  connect,
});

test("startup connection failures retry in the background and report reconnecting", async () => {
  let attempts = 0;
  const resource = makeResource(() =>
    Effect.gen(function* () {
      attempts += 1;
      if (attempts < 3) return yield* Effect.fail(new Error("boom"));
      return { value: "ok" };
    }),
  );
  const statuses: Array<string> = [];
  const observer: RunObserver = {
    resourceChanged: (id, status: ResourceStatus, detail) => {
      if (id !== "flaky") return;
      statuses.push(detail === undefined ? status : `${status}:${detail}`);
    },
  };
  const logs: Array<string> = [];
  const logger = Logger.make((options) => {
    logs.push(JSON.stringify(options.message));
  });

  await Effect.runPromise(
    runScript(fixture, [resource], { resources: { flaky: {} } }, {
      observer,
      reconnectDelay: "5 millis",
    }).pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.provide(NodePath.layer),
      Effect.timeout("2 seconds"),
    ),
  );

  assert.equal(attempts, 3);
  assert.deepEqual(statuses, [
    "connecting",
    "reconnecting:connection failed: boom; retrying in 5ms",
    "reconnecting:connection failed: boom; retrying in 5ms",
    "connected",
    "disconnected",
  ]);
  const text = logs.join("\n");
  assert.match(text, /Connection failed \(attempt 1\): boom; retrying in 5ms/);
  assert.match(text, /Connection failed \(attempt 2\): boom; retrying in 5ms/);
  assert.match(text, /program started/);
  assert.match(text, /connected value ok/);
});

test("failFast aborts the run on the first startup connection failure", async () => {
  let attempts = 0;
  const resource = makeResource(() =>
    Effect.gen(function* () {
      attempts += 1;
      return yield* Effect.fail(new Error("boom"));
    }),
  );
  const statuses: Array<string> = [];
  const observer: RunObserver = {
    resourceChanged: (id, status, detail) => {
      if (id !== "flaky") return;
      statuses.push(detail === undefined ? status : `${status}:${detail}`);
    },
  };

  await assert.rejects(
    () =>
      Effect.runPromise(
        runScript(fixture, [resource], { resources: { flaky: {} } }, {
          observer,
          failFast: true,
          reconnectDelay: "5 millis",
        }).pipe(Effect.provide(NodePath.layer)),
      ),
    /boom/,
  );
  assert.equal(attempts, 1);
  assert.deepEqual(statuses, ["connecting", "failed:boom"]);
});
