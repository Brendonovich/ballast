import assert from "node:assert/strict";
import test from "node:test";
import { Effect } from "effect";
import { ChildProcessSpawner } from "effect/process";
import {
  AdbCommandFailed,
  AdbTimeout,
  AdbUnreachable,
  type AdbError,
  makeAdbDevice,
  parseForegroundApp,
  parseMediaSessions,
  selectMediaSession,
  type AdbDeviceConfig,
  type AdbDriver,
} from "../packages/effect-adb/src/index.ts";
import { makeFakeSpawner, type FakeCommandResult } from "./fake-child-process.ts";

const serial = "192.168.0.7:5555";

const withDriver = <A, E = never>(
  respond: (args: ReadonlyArray<string>) => FakeCommandResult | "hang",
  use: (driver: AdbDriver, calls: Array<{ command: string; args: ReadonlyArray<string> }>) => Effect.Effect<A, E>,
  config: Partial<AdbDeviceConfig> = {},
): Effect.Effect<A, AdbError | E> => {
  const fake = makeFakeSpawner({ respond: (args) => respond(args) });
  return Effect.gen(function* () {
    const driver = yield* makeAdbDevice({
      serial,
      adbPath: "adb",
      timeoutMs: 100,
      autoConnect: false,
      ...config,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
    );
    return yield* use(driver, fake.calls);
  });
};

const foregroundOutput = `
ACTIVITY MANAGER ACTIVITIES
  mResumedActivity: ActivityRecord{2a1b3c4 u0 com.plexapp.android/.MainActivity t42}
`;

const mediaOutput = `
Media session Service:
  Sessions Stack - have 2 sessions:
  com.plexapp.android (pid=1234)
    package=com.plexapp.android
    active=true
    state=PlaybackState {state=PLAYING(3), position=1000, speed=1.0}
    metadata: description=My Show
  com.youtube.android
    package=com.youtube.android
    active=false
    state=PlaybackState {state=PAUSED(2)}
`;

test("parseForegroundApp handles activity and window dumpsys formats", () => {
  assert.deepEqual(parseForegroundApp(foregroundOutput), {
    packageName: "com.plexapp.android",
    component: "com.plexapp.android/.MainActivity",
    activity: ".MainActivity",
  });
  assert.deepEqual(
    parseForegroundApp("  mCurrentFocus=Window{abc u0 com.netflix.ninja/com.netflix.ninja.MainActivity}"),
    {
      packageName: "com.netflix.ninja",
      component: "com.netflix.ninja/com.netflix.ninja.MainActivity",
      activity: "com.netflix.ninja.MainActivity",
    },
  );
  assert.equal(parseForegroundApp("no focused window"), undefined);
});

test("parseMediaSessions and selectMediaSession pick the active Plex session", () => {
  const sessions = parseMediaSessions(mediaOutput);
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions[0], {
    packageName: "com.plexapp.android",
    state: "playing",
    active: true,
    description: "My Show",
  });
  assert.equal(sessions[1]?.state, "paused");
  assert.equal(
    selectMediaSession(sessions, { packageName: "com.plexapp.android" })?.state,
    "playing",
  );
  assert.equal(selectMediaSession(sessions)?.packageName, "com.plexapp.android");
  const legacy = parseMediaSessions(`
    MediaSessionRecord{ id=7, package=com.plexapp.android, userId=0 }
      active=true
      state=PlaybackState {state=PAUSED(2)}
  `);
  assert.deepEqual(legacy, [
    { packageName: "com.plexapp.android", state: "paused", active: true },
  ]);
});

test("autoConnect connects once then runs foreground and media queries", async () => {
  const result = await Effect.runPromise(
    withDriver(
      (args) => {
        if (args[0] === "connect") return { stdout: `connected to ${serial}\n` };
        if (args[2] === "get-state") return { stdout: "device\n" };
        const command = args[3];
        if (command === "dumpsys activity activities") return { stdout: foregroundOutput };
        if (command === "dumpsys media_session") return { stdout: mediaOutput };
        return { stderr: "unexpected command", exitCode: 1 };
      },
      (driver, calls) =>
        Effect.gen(function* () {
          const app = yield* driver.foregroundApp();
          const session = yield* driver.mediaSession({ packageName: "com.plexapp.android" });
          yield* driver.foregroundApp();
          return { app, session, calls: calls.map((call) => call.args) };
        }),
      { autoConnect: true },
    ),
  );
  assert.equal(result.app?.packageName, "com.plexapp.android");
  assert.equal(result.session?.state, "playing");
  const connectCalls = result.calls.filter((args) => args[0] === "connect");
  assert.equal(connectCalls.length, 1);
  assert.deepEqual(connectCalls[0], ["connect", serial]);
  const shells = result.calls.filter((args) => args[2] === "shell");
  assert.equal(shells.length, 3);
});

test("unreachable shell reconnects once and retries", async () => {
  let shellAttempts = 0;
  const result = await Effect.runPromise(
    withDriver(
      (args) => {
        if (args[0] === "connect") return { stdout: `connected to ${serial}\n` };
        if (args[2] === "shell") {
          shellAttempts++;
          if (shellAttempts === 1) {
            return { stderr: "error: device offline\n", exitCode: 1 };
          }
          return { stdout: foregroundOutput };
        }
        return { stdout: "device\n" };
      },
      (driver, calls) =>
        Effect.gen(function* () {
          const app = yield* driver.foregroundApp();
          return { app, calls: calls.map((call) => call.args) };
        }),
      { autoConnect: true },
    ),
  );
  assert.equal(result.app?.packageName, "com.plexapp.android");
  assert.equal(result.calls.filter((args) => args[0] === "connect").length, 2);
  assert.equal(shellAttempts, 2);
});

test("command failure is distinct from unreachable", async () => {
  const error = await Effect.runPromise(
    withDriver(
      () => ({ stderr: "sh: dumpsys: not found\n", exitCode: 127 }),
      (driver) => driver.shell("dumpsys media_session").pipe(Effect.flip),
      { autoConnect: false },
    ),
  );
  assert.ok(error instanceof AdbCommandFailed);
});

test("unreachable mapping without autoConnect", async () => {
  const error = await Effect.runPromise(
    withDriver(
      () => ({ stderr: "error: device '192.168.0.7:5555' not found\n", exitCode: 1 } as FakeCommandResult),
      (driver) => driver.shell("echo hi").pipe(Effect.flip),
      { autoConnect: false },
    ),
  );
  assert.ok(error instanceof AdbUnreachable);
});

test("hanging adb command times out", async () => {
  const started = Date.now();
  const error = await Effect.runPromise(
    withDriver(
      () => "hang",
      (driver) => driver.shell("echo hi").pipe(Effect.flip),
      { autoConnect: false, timeoutMs: 40 },
    ),
  );
  assert.ok(error instanceof AdbTimeout);
  assert.ok(Date.now() - started < 1000);
});

test("getState reports device, offline and unauthorized", async () => {
  const states = ["device", "offline", "unauthorized"];
  let index = 0;
  const result = await Effect.runPromise(
    withDriver(
      () => ({ stdout: `${states[index++] ?? "unknown"}\n` }),
      (driver) =>
        Effect.gen(function* () {
          const first = yield* driver.getState();
          const second = yield* driver.getState();
          const third = yield* driver.getState();
          return [first, second, third];
        }),
      { autoConnect: false },
    ),
  );
  assert.deepEqual(result, ["device", "offline", "unauthorized"]);
});
