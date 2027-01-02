import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect, Fiber } from "effect";
import { runScript } from "@ballast/core";
import { httpClientState } from "./http-client.fixture.ts";

const fixture = resolve(import.meta.dirname, "./http-client.fixture.ts");

test("the runtime provides HttpClient to the program and subscription producers", async () => {
  httpClientState.program = false;
  httpClientState.producer = false;
  const fiber = Effect.runFork(
    runScript(fixture, [], {}).pipe(Effect.provide(NodePath.layer)),
  );
  for (let i = 0; i < 50 && !(httpClientState.program && httpClientState.producer); i++) {
    await Effect.runPromise(Effect.sleep("10 millis"));
  }
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(httpClientState.program, true);
  assert.equal(httpClientState.producer, true);
});
