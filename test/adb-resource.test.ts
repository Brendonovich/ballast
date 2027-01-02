import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect } from "effect";
import { planScript, runScript } from "@ballast/core";
import { makeAdbDeviceResource, type AdbConfig } from "../packages/adb/src/index.ts";
import { makeFakeSpawner, type FakeCommandResult } from "./fake-child-process.ts";
import { adbFixtureState } from "./adb-resource.fixture.ts";

const fixture = resolve(import.meta.dirname, "./adb-resource.fixture.ts");

const foregroundOutput = `
  mResumedActivity: ActivityRecord{2a1b3c4 u0 com.plexapp.android/.MainActivity t42}
`;
const mediaOutput = `
Media session Service:
  com.plexapp.android (pid=1234)
    package=com.plexapp.android
    active=true
    state=PlaybackState {state=PLAYING(3), position=1000, speed=1.0}
`;

const adbRespond = (args: ReadonlyArray<string>): FakeCommandResult => {
  if (args[0] === "connect") return { stdout: "connected to 192.168.0.7:5555\n" };
  if (args[2] === "get-state") return { stdout: "device\n" };
  if (args[2] === "shell") {
    if (args[3] === "dumpsys activity activities") return { stdout: foregroundOutput };
    if (args[3] === "dumpsys media_session") return { stdout: mediaOutput };
  }
  return { stderr: "unexpected command", exitCode: 1 };
};

const config = {
  resources: {
    tv: {
      serial: "192.168.0.7:5555",
      timeoutMs: 200,
    },
  },
} satisfies { resources: Record<string, AdbConfig> };

test("plans an adb.device resource with its config schema", async () => {
  const manifest = await Effect.runPromise(
    planScript(fixture, [makeAdbDeviceResource()]).pipe(Effect.provide(NodePath.layer)),
  );
  const declaration = manifest.declarations.find((item) => item.id === "tv");
  assert.equal(declaration?.kind, "adb.device");
  const schema = manifest.configSchema as {
    required?: Array<string>;
    properties: { resources: { required?: Array<string> } };
  };
  assert.deepEqual(schema.required, ["resources"]);
  assert.deepEqual(schema.properties.resources.required, ["tv"]);
});

test("runs a declared ADB device through direct methods and .handle", async () => {
  const fake = makeFakeSpawner({ respond: adbRespond });
  adbFixtureState.callDevice = true;
  Object.assign(adbFixtureState, { app: undefined, session: undefined });
  await Effect.runPromise(
    runScript(fixture, [makeAdbDeviceResource({ spawner: fake.spawner })], config).pipe(
      Effect.provide(NodePath.layer),
    ),
  );
  assert.equal(adbFixtureState.app?.packageName, "com.plexapp.android");
  assert.equal(adbFixtureState.session?.state, "playing");
  assert.ok(fake.calls.some((call) => call.args[0] === "connect"));
});

test("keeps running when adb cannot reach the device", async () => {
  const fake = makeFakeSpawner({
    respond: (args) =>
      args[0] === "connect"
        ? { stderr: "failed to connect to 192.168.0.7:5555: Connection refused\n", exitCode: 1 }
        : { stdout: "offline\n" },
  });
  adbFixtureState.callDevice = false;
  const result = await Effect.runPromise(
    Effect.exit(
      runScript(fixture, [makeAdbDeviceResource({ spawner: fake.spawner })], config).pipe(
        Effect.provide(NodePath.layer),
      ),
    ),
  );
  assert.equal(result._tag, "Success");
});

test("rejects invalid config before connecting", async () => {
  const fake = makeFakeSpawner({ respond: adbRespond });
  const result = await Effect.runPromise(
    Effect.exit(
      runScript(
        fixture,
        [makeAdbDeviceResource({ spawner: fake.spawner })],
        { resources: { tv: { serial: "192.168.0.7 5555" } } },
      ).pipe(Effect.provide(NodePath.layer)),
    ),
  );
  assert.equal(result._tag, "Failure");
  assert.equal(fake.calls.length, 0);
});
