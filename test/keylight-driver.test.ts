import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { Effect } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { makeKeyLightDriver } from "../packages/effect-elgato-keylight/src/index.ts";

interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly body: unknown;
}

interface MockKeyLight {
  readonly port: number;
  readonly requests: Array<RecordedRequest>;
  readonly device: {
    on: number;
    brightness: number;
    temperature: number;
  };
  readonly behaviour: {
    delayMs: number;
    status: number | undefined;
    rawBody: string | undefined;
  };
  readonly close: () => Promise<void>;
}

const startMockKeyLight = (options: {
  readonly host?: string;
  readonly on?: number;
  readonly brightness?: number;
  readonly temperature?: number;
} = {}): Promise<MockKeyLight> =>
  new Promise((resolve, reject) => {
    const requests: Array<RecordedRequest> = [];
    const device = {
      on: options.on ?? 0,
      brightness: options.brightness ?? 30,
      temperature: options.temperature ?? 300,
    };
    const behaviour = {
      delayMs: 0,
      status: undefined as number | undefined,
      rawBody: undefined as string | undefined,
    };
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      let raw = "";
      request.on("data", (chunk) => {
        raw += String(chunk);
      });
      request.on("end", () => {
        const body: unknown = raw.length === 0 ? undefined : JSON.parse(raw);
        requests.push({ method: request.method, url: request.url, body });
        const respond = () => {
          if (behaviour.status !== undefined) {
            response.writeHead(behaviour.status, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "mock failure" }));
            return;
          }
          if (behaviour.rawBody !== undefined) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(behaviour.rawBody);
            return;
          }
          if (request.method === "PUT") {
            const put = body as { lights?: Array<typeof device> };
            const next = put.lights?.[0];
            if (next !== undefined) Object.assign(device, next);
          }
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              numberOfLights: 1,
              lights: [{ ...device }],
            }),
          );
        };
        if (behaviour.delayMs > 0) setTimeout(respond, behaviour.delayMs);
        else respond();
      });
    });
    server.once("error", reject);
    server.listen(0, options.host ?? "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("mock server did not bind a port"));
        return;
      }
      resolve({
        port: address.port,
        requests,
        device,
        behaviour,
        close: () =>
          new Promise<void>((done, fail) => {
            server.closeAllConnections();
            server.close((error) => (error === undefined ? done() : fail(error)));
          }),
      });
    });
  });

const run = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
): Promise<A> => Effect.runPromise(Effect.provide(effect, FetchHttpClient.layer));

const failureOf = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
): Promise<E> =>
  run(
    effect.pipe(
      Effect.match({
        onFailure: (error) => error,
        onSuccess: () => {
          throw new Error("expected failure");
        },
      }),
    ),
  );

test("get reads native state and set merges cached state and clamps values", async () => {
  const device = await startMockKeyLight({ on: 0, brightness: 30, temperature: 300 });
  try {
    const result = await run(
      Effect.gen(function* () {
        const driver = yield* makeKeyLightDriver({
          host: "127.0.0.1",
          port: device.port,
          timeoutMs: 500,
        });
        const initial = yield* driver.get();
        const updated = yield* driver.set({
          on: true,
          brightness: 33.7,
          temperature: 500,
        });
        return { initial, updated };
      }),
    );
    assert.deepEqual(result.initial, { on: false, brightness: 30, temperature: 300 });
    assert.deepEqual(result.updated, { on: true, brightness: 34, temperature: 344 });
    assert.deepEqual(
      device.requests.map((request) => [request.method, request.url]),
      [
        ["GET", "/elgato/lights"],
        ["PUT", "/elgato/lights"],
      ],
    );
    assert.deepEqual(device.requests[1]?.body, {
      numberOfLights: 1,
      lights: [{ on: 1, brightness: 34, temperature: 344 }],
    });
  } finally {
    await device.close();
  }
});

test("set without cached state reads first, then patches only supplied fields", async () => {
  const device = await startMockKeyLight({ on: 1, brightness: 75, temperature: 200 });
  try {
    const updated = await run(
      Effect.gen(function* () {
        const driver = yield* makeKeyLightDriver({
          host: "127.0.0.1",
          port: device.port,
          timeoutMs: 500,
        });
        return yield* driver.set({ brightness: -10 });
      }),
    );
    assert.deepEqual(updated, { on: true, brightness: 0, temperature: 200 });
    assert.deepEqual(
      device.requests.map((request) => request.method),
      ["GET", "PUT"],
    );
    assert.deepEqual(device.requests[1]?.body, {
      numberOfLights: 1,
      lights: [{ on: 1, brightness: 0, temperature: 200 }],
    });
  } finally {
    await device.close();
  }
});

test("falls back to fallbackHost when the primary host cannot be reached", async () => {
  const device = await startMockKeyLight({ host: "::1" });
  try {
    const state = await run(
      Effect.gen(function* () {
        const driver = yield* makeKeyLightDriver({
          host: "127.0.0.1",
          fallbackHost: "::1",
          port: device.port,
          timeoutMs: 500,
        });
        return yield* driver.get();
      }),
    );
    assert.deepEqual(state, { on: false, brightness: 30, temperature: 300 });
  } finally {
    await device.close();
  }
});

test("times out as unreachable", async () => {
  const device = await startMockKeyLight();
  device.behaviour.delayMs = 250;
  try {
    const error = await failureOf(
      Effect.gen(function* () {
        const driver = yield* makeKeyLightDriver({
          host: "127.0.0.1",
          port: device.port,
          timeoutMs: 50,
        });
        return yield* driver.get();
      }),
    );
    assert.equal(error._tag, "KeyLightUnreachable");
    if (error._tag === "KeyLightUnreachable") {
      assert.match(error.reason, /timed out/);
    }
  } finally {
    await device.close();
  }
});

test("non-2xx responses surface as KeyLightHttpError", async () => {
  const device = await startMockKeyLight();
  device.behaviour.status = 500;
  try {
    const error = await failureOf(
      Effect.gen(function* () {
        const driver = yield* makeKeyLightDriver({
          host: "127.0.0.1",
          port: device.port,
          timeoutMs: 500,
        });
        return yield* driver.get();
      }),
    );
    assert.equal(error._tag, "KeyLightHttpError");
  } finally {
    await device.close();
  }
});

test("malformed responses surface as KeyLightInvalidResponse", async () => {
  const device = await startMockKeyLight();
  device.behaviour.rawBody = "not json";
  try {
    const error = await failureOf(
      Effect.gen(function* () {
        const driver = yield* makeKeyLightDriver({
          host: "127.0.0.1",
          port: device.port,
          timeoutMs: 500,
        });
        return yield* driver.get();
      }),
    );
    assert.equal(error._tag, "KeyLightInvalidResponse");
  } finally {
    await device.close();
  }
});

test("invalid target fails before sending a request", async () => {
  const device = await startMockKeyLight();
  try {
    const error = await failureOf(
      Effect.gen(function* () {
        const driver = yield* makeKeyLightDriver({
          host: "127.0.0.1",
          port: device.port,
          timeoutMs: 500,
        });
        return yield* driver.set({ brightness: Number.NaN });
      }),
    );
    assert.equal(error._tag, "KeyLightInvalidRequest");
    assert.equal(device.requests.length, 0);
  } finally {
    await device.close();
  }
});
