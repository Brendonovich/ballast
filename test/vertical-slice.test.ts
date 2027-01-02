import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { MockOBSSocket } from "@sceneify/core";
import { NodePath } from "@effect/platform-node";
import { Effect, Fiber, Logger } from "effect";
import { makeOBSConnectionResource } from "../packages/obs/src/resource.ts";
import { makeTwitchAccountResource } from "../packages/twitch/src/resource.ts";
import { planScript, preflightScript, runScript } from "@ballast/core";
import { layerState } from "./shared-layer.fixture.ts";

const example = resolve(import.meta.dirname, "../examples/obs/index.ts");
const sceneifyExample = resolve(import.meta.dirname, "../examples/sceneify/index.ts");
const twoConnections = resolve(import.meta.dirname, "./two-connections.fixture.ts");
const sceneifyFixture = resolve(import.meta.dirname, "./sceneify.fixture.ts");
const sharedLayerFixture = resolve(import.meta.dirname, "./shared-layer.fixture.ts");
const duplicateIdFixture = resolve(import.meta.dirname, "./duplicate-id.fixture.ts");

test("plan exposes generic declarations with OBS config schema and opens no socket", async () => {
  let connectCalls = 0;
  const resources = [
    makeOBSConnectionResource({
      createSocket: () => {
        connectCalls++;
        return Effect.die(new Error("plan must not connect"));
      },
    }),
  ];
  const manifest = await Effect.runPromise(planScript(example, resources).pipe(Effect.provide(NodePath.layer)));
  assert.equal(connectCalls, 0);
  assert.equal(manifest.declarations.length, 1);
  const declaration = manifest.declarations[0]!;
  assert.equal(declaration.id, "main");
  assert.equal(declaration.kind, "obs.connection");
  assert.deepEqual(declaration.configSchema, {
    dialect: "draft-2020-12",
    schema: {
      type: "object",
      properties: {
        url: { type: "string" },
        password: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
      required: ["url"],
      additionalProperties: true,
    },
    definitions: {},
  });
  const configSchema = manifest.configSchema as {
    required: Array<string>;
    properties: {
      $schema: unknown;
      resources: {
        properties: Record<string, unknown>;
        required: Array<string>;
      };
    };
  };
  assert.deepEqual(configSchema.required, ["resources"]);
  assert.ok("$schema" in configSchema.properties);
  assert.deepEqual(configSchema.properties.resources.required, ["main"]);
  assert.deepEqual(
    configSchema.properties.resources.properties.main,
    declaration.configSchema.schema,
  );
});

test("plan rejects a resource id reused by a different resource kind", async () => {
  const resources = [
    makeOBSConnectionResource({
      createSocket: () => Effect.die(new Error("plan must not connect")),
    }),
    makeTwitchAccountResource(),
  ];
  await assert.rejects(
    () =>
      Effect.runPromise(
        planScript(duplicateIdFixture, resources).pipe(Effect.provide(NodePath.layer)),
      ),
    /Resource id "shared" is already used by a "obs\.connection" resource/,
  );
});

test("preflight validates config without connecting any resource", async () => {
  let connectCalls = 0;
  const resources = [
    makeOBSConnectionResource({
      createSocket: () => {
        connectCalls++;
        return Effect.die(new Error("preflight must not connect"));
      },
    }),
  ];
  const results = await Effect.runPromise(
    preflightScript(example, resources, { resources: { main: { url: "mock://main" } } }).pipe(
      Effect.provide(NodePath.layer),
    ),
  );
  assert.deepEqual(results.credentials, []);
  assert.deepEqual(results.resources, [{ id: "main", kind: "obs.connection", ok: true }]);
  const failed = await Effect.runPromise(
    preflightScript(example, resources, { resources: { main: { url: 123 } } }).pipe(
      Effect.provide(NodePath.layer),
    ),
  );
  assert.equal(failed.resources.length, 1);
  assert.equal(failed.resources[0]?.ok, false);
  assert.match(failed.resources[0]?.error ?? "", /Invalid config/);
  assert.equal(connectCalls, 0);
});

test("invalid config is rejected before any connection is opened", async () => {
  let connectCalls = 0;
  const resources = [
    makeOBSConnectionResource({
      createSocket: () => {
        connectCalls++;
        return Effect.die(new Error("must not connect with invalid config"));
      },
    }),
  ];
  await assert.rejects(
    () =>
      Effect.runPromise(
        runScript(example, resources, {
          resources: { main: { url: 123 } },
        }).pipe(Effect.provide(NodePath.layer)),
      ),
    /Invalid config for resource "main"/,
  );
  assert.equal(connectCalls, 0);
});

test("rejects resource config outside the resources section", async () => {
  const resources = [
    makeOBSConnectionResource({
      createSocket: () => Effect.die(new Error("must not connect")),
    }),
  ];
  await assert.rejects(
    () =>
      Effect.runPromise(
        preflightScript(example, resources, { main: { url: "mock://main" } }).pipe(
          Effect.provide(NodePath.layer),
        ),
      ),
    /Top-level config key "main" is not allowed; put resource configs under "resources"/,
  );
  await assert.rejects(
    () =>
      Effect.runPromise(
        runScript(example, resources, { main: { url: "mock://main" } }).pipe(
          Effect.provide(NodePath.layer),
        ),
      ),
    /Top-level config key "main" is not allowed; put resource configs under "resources"/,
  );
});

test("config fields resolve {env:NAME} environment variables", async () => {
  const urlName = "BALLAST_TEST_OBS_URL";
  const passwordName = "BALLAST_TEST_OBS_PASSWORD";
  const previousUrl = process.env[urlName];
  const previousPassword = process.env[passwordName];
  process.env[urlName] = "mock://env-main";
  process.env[passwordName] = "env-secret";
  const configs = new Map<string, { password?: string }>();
  const resources = [
    makeOBSConnectionResource({
      createSocket: (config) => {
        configs.set(config.url, config.password === undefined ? {} : { password: config.password });
        const mock = MockOBSSocket.make({ scenes: [{ name: "Live" }, { name: "Backup" }] });
        return Effect.succeed(mock.service);
      },
    }),
  ];
  try {
    const results = await Effect.runPromise(
      preflightScript(twoConnections, resources, {
        resources: {
          main: { url: `{env:${urlName}}`, password: `{env:${passwordName}}` },
          secondary: { url: "mock://secondary" },
        },
      }).pipe(Effect.provide(NodePath.layer)),
    );
    assert.deepEqual(results.resources, [
      { id: "main", kind: "obs.connection", ok: true },
      { id: "secondary", kind: "obs.connection", ok: true },
    ]);

    await Effect.runPromise(
      runScript(twoConnections, resources, {
        resources: {
          main: { url: `{env:${urlName}}`, password: `prefix-{env:${passwordName}}-suffix` },
          secondary: { url: "mock://secondary" },
        },
      }).pipe(Effect.provide(NodePath.layer)),
    );
    assert.deepEqual(configs.get("mock://env-main"), { password: "prefix-env-secret-suffix" });
    assert.deepEqual(configs.get("mock://secondary"), {});

    const missing = await Effect.runPromise(
      preflightScript(example, resources, {
        resources: { main: { url: "{env:BALLAST_TEST_UNSET_VAR}" } },
      }).pipe(
        Effect.provide(NodePath.layer),
      ),
    );
    assert.equal(missing.resources[0]?.ok, false);
    assert.match(
      missing.resources[0]?.error ?? "",
      /Environment variable "BALLAST_TEST_UNSET_VAR" is not set/,
    );
    assert.match(missing.resources[0]?.error ?? "", /main\.url/);

    await assert.rejects(
      () =>
        Effect.runPromise(
          runScript(example, resources, {
            resources: { main: { url: "{env:BALLAST_TEST_UNSET_VAR}" } },
          }).pipe(
            Effect.provide(NodePath.layer),
          ),
        ),
      /Environment variable "BALLAST_TEST_UNSET_VAR" is not set/,
    );
    assert.equal(configs.has("mock://env-main"), true);
  } finally {
    if (previousUrl === undefined) delete process.env[urlName];
    else process.env[urlName] = previousUrl;
    if (previousPassword === undefined) delete process.env[passwordName];
    else process.env[passwordName] = previousPassword;
  }
});

test("two named OBS connections resolve distinct configs via Sceneify MockOBSSocket", async () => {
  const mocks = new Map<string, ReturnType<typeof MockOBSSocket.make>>();
  const resources = [
    makeOBSConnectionResource({
      createSocket: (config) => {
        const mock = MockOBSSocket.make({
          scenes: [{ name: config.url.endsWith("/secondary") ? "Backup" : "Live" }],
        });
        mocks.set(config.url, mock);
        return Effect.succeed(mock.service);
      },
    }),
  ];
  await Effect.runPromise(
    runScript(twoConnections, resources, {
      resources: {
        main: { url: "mock://main" },
        secondary: { url: "mock://secondary", password: "secret" },
      },
    }).pipe(Effect.provide(NodePath.layer)),
  );

  const main = mocks.get("mock://main");
  const secondary = mocks.get("mock://secondary");
  assert.ok(main);
  assert.ok(secondary);
  assert.deepEqual(
    main.calls.map((call) => ({ requestType: call.requestType, requestData: call.requestData })),
    [{ requestType: "SetCurrentProgramScene", requestData: { sceneName: "Live" } }],
  );
  assert.deepEqual(
    secondary.calls.map((call) => ({ requestType: call.requestType, requestData: call.requestData })),
    [{ requestType: "SetCurrentProgramScene", requestData: { sceneName: "Backup" } }],
  );
  assert.equal(main.snapshot().currentProgramSceneName, "Live");
  assert.equal(secondary.snapshot().currentProgramSceneName, "Backup");
});

test("obs.layer composes with Sceneify.layer to sync and activate a scene", async () => {
  const mock = MockOBSSocket.make({ scenes: [] });
  const resources = [
    makeOBSConnectionResource({ createSocket: () => Effect.succeed(mock.service) }),
  ];
  await Effect.runPromise(
    runScript(sceneifyFixture, resources, {
      resources: { "main": { url: "mock://main" } },
    }).pipe(Effect.provide(NodePath.layer)),
  );
  assert.equal(mock.snapshot().currentProgramSceneName, "Main");
});

test("the Sceneify example runs through a Sceneify MockOBSSocket", async () => {
  const mock = MockOBSSocket.make({ scenes: [] });
  const twitchMock = makeTwitchAccountResource(
    (config) =>
      Effect.succeed({
        clientId: config.clientId ?? "",
        userId: config.userId ?? "",
        helix: {} as never,
        subscribe: () => Effect.never,
      }),
    () => Effect.void,
  );
  const resources = [
    makeOBSConnectionResource({ createSocket: () => Effect.succeed(mock.service) }),
    twitchMock,
  ];
  const fiber = Effect.runFork(
    runScript(sceneifyExample, resources, {
      resources: {
        main: { url: "mock://main" },
        broadcaster: {
          clientId: "client-id",
          userId: "1337",
          auth: { type: "accessToken", accessToken: "token" },
        },
      },
    }).pipe(Effect.provide(NodePath.layer)),
  );
  for (let i = 0; i < 50 && mock.snapshot().currentProgramSceneName !== "Main"; i++) {
    await Effect.runPromise(Effect.sleep("10 millis"));
  }
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(mock.snapshot().currentProgramSceneName, "Main");
});

test("a directly provided layer does not build during plan and is shared by the program and subscriptions", async () => {
  layerState.reset();
  const mock = MockOBSSocket.make({ scenes: [{ name: "Live" }, { name: "BRB" }] });
  const resources = [
    makeOBSConnectionResource({ createSocket: () => Effect.succeed(mock.service) }),
  ];

  await Effect.runPromise(
    planScript(sharedLayerFixture, resources).pipe(Effect.provide(NodePath.layer)),
  );
  assert.equal(layerState.builds, 0);

  const fiber = Effect.runFork(
    runScript(sharedLayerFixture, resources, {
      resources: { "main": { url: "mock://main" } },
    }).pipe(Effect.provide(NodePath.layer)),
  );

  for (let i = 0; i < 50 && layerState.counts.length < 3; i++) {
    await Effect.runPromise(Effect.sleep("10 millis"));
    if (layerState.counts.length >= 1 && layerState.counts.length < 3) {
      mock.emit("CurrentProgramSceneChanged", { sceneName: "BRB", sceneUuid: "brb" });
    }
  }
  await Effect.runPromise(Fiber.join(fiber).pipe(Effect.timeout("3 seconds")));

  assert.equal(layerState.builds, 1);
  assert.equal(layerState.finalizers, 1);
  assert.ok(layerState.counts.length >= 3);
  assert.deepEqual(layerState.counts.slice(0, 3), [1, 2, 3]);
  assert.ok(layerState.seenIds.every((id) => id === 1));
  assert.ok(layerState.derivedCounterIds.every((id) => id === 1));
  assert.ok(layerState.historyLengths.length >= 2);
  assert.ok(layerState.historyLengths[0]! >= 1);
  assert.ok(layerState.historyLengths[1]! > layerState.historyLengths[0]!);
  assert.ok(layerState.spanNames.every((name) => name === "subscription:shared-layer-sub"));
  assert.equal(new Set(layerState.spanIds).size, layerState.spanIds.length);
  assert.ok(layerState.filteredScenes.length >= 2);
  assert.ok(layerState.filteredScenes.every((label) => label === "scene:BRB"));
  assert.ok(
    layerState.filteredSpanNames.every((name) => name === "subscription:shared-layer-sub"),
  );
});

test("top-level OBS event subscriptions handle events", async () => {
  const mock = MockOBSSocket.make({ scenes: [{ name: "Live" }, { name: "BRB" }] });
  const resources = [
    makeOBSConnectionResource({ createSocket: () => Effect.succeed(mock.service) }),
  ];
  const logs: Array<string> = [];
  const logger = Logger.make((options) => {
    logs.push(JSON.stringify(options.message));
  });
  const fiber = Effect.runFork(
    runScript(example, resources, {
      resources: { "main": { url: "mock://main" } },
    }).pipe(
      Effect.provide(NodePath.layer),
      Effect.provide(Logger.layer([logger])),
    ),
  );

  let handled = false;
  for (let i = 0; i < 50 && !handled; i++) {
    await Effect.runPromise(Effect.sleep("10 millis"));
    mock.emit("CurrentProgramSceneChanged", { sceneName: "BRB", sceneUuid: "brb" });
    handled = logs.some((log) => log.includes("BRB"));
  }
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(handled, true);
});

test("the existing example still runs through a Sceneify MockOBSSocket", async () => {
  const mock = MockOBSSocket.make({ scenes: [{ name: "Live" }] });
  const resources = [
    makeOBSConnectionResource({ createSocket: () => Effect.succeed(mock.service) }),
  ];
  const fiber = Effect.runFork(
    runScript(example, resources, {
      resources: { "main": { url: "mock://main" } },
    }).pipe(Effect.provide(NodePath.layer)),
  );

  let handled = false;
  for (let i = 0; i < 50 && !handled; i++) {
    await Effect.runPromise(Effect.sleep("10 millis"));
    handled = mock.calls.some(
      (call) =>
        call.requestType === "SetCurrentProgramScene" &&
        call.requestData?.sceneName === "Live",
    );
  }
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(handled, true);
  assert.equal(mock.snapshot().currentProgramSceneName, "Live");
});
