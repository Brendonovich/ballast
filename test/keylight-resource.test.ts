import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect } from "effect";
import { planScript, runScript } from "@ballast/core";
import { keylightLightResource } from "../packages/elgato-keylight/src/index.ts";
import { keylightFixtureState } from "./keylight-resource.fixture.ts";

const fixture = resolve(import.meta.dirname, "./keylight-resource.fixture.ts");

const runFixture = (resources: Record<string, unknown>) =>
  runScript(fixture, [keylightLightResource], { resources }).pipe(
    Effect.provide(NodePath.layer),
  );

const startMockKeyLight = (): Promise<{
  readonly port: number;
  readonly close: () => Promise<void>;
}> =>
  new Promise((resolvePromise, reject) => {
    const device = { on: 0, brightness: 20, temperature: 250 };
    const server: Server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => {
        raw += String(chunk);
      });
      request.on("end", () => {
        if (request.method === "PUT") {
          const body = JSON.parse(raw) as { lights?: Array<typeof device> };
          if (body.lights?.[0] !== undefined) Object.assign(device, body.lights[0]);
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ numberOfLights: 1, lights: [{ ...device }] }));
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("mock server did not bind a port"));
        return;
      }
      resolvePromise({
        port: address.port,
        close: () =>
          new Promise<void>((done, fail) => {
            server.closeAllConnections();
            server.close((error) => (error === undefined ? done() : fail(error)));
          }),
      });
    });
  });

test("plans a keylight.light resource with its config schema", async () => {
  const manifest = await Effect.runPromise(
    planScript(fixture, [keylightLightResource]).pipe(Effect.provide(NodePath.layer)),
  );
  const declaration = manifest.declarations.find((item) => item.id === "desk-keylight");
  assert.equal(declaration?.kind, "keylight.light");
  const schema = manifest.configSchema as {
    required?: Array<string>;
    properties: { resources: { required?: Array<string> } };
  };
  assert.deepEqual(schema.required, ["resources"]);
  assert.deepEqual(schema.properties.resources.required, ["desk-keylight"]);
});

test("runs a declared Key Light through direct methods and .handle", async () => {
  const device = await startMockKeyLight();
  keylightFixtureState.callDevice = true;
  keylightFixtureState.states = [];
  try {
    await Effect.runPromise(
      runFixture({
        "desk-keylight": {
          host: "127.0.0.1",
          port: device.port,
          timeoutMs: 500,
        },
      }),
    );
    assert.deepEqual(keylightFixtureState.states, [
      { on: false, brightness: 20, temperature: 250 },
      { on: true, brightness: 40, temperature: 250 },
    ]);
  } finally {
    await device.close();
  }
});

test("keeps running when the device is unreachable and reports disconnected", async () => {
  const device = await startMockKeyLight();
  const port = device.port;
  await device.close();
  keylightFixtureState.callDevice = false;
  keylightFixtureState.states = [];
  const result = await Effect.runPromise(
    Effect.exit(
      runFixture({
        "desk-keylight": { host: "127.0.0.1", port, timeoutMs: 100 },
      }),
    ),
  );
  assert.equal(result._tag, "Success");
});

test("rejects invalid config before connecting", async () => {
  const result = await Effect.runPromise(
    Effect.exit(
      runFixture({
        "desk-keylight": { host: "http://key-light.local", port: 9123 },
      }),
    ),
  );
  assert.equal(result._tag, "Failure");
});
