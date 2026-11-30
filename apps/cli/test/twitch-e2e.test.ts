import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { startMockCloudServer } from "./support/mock-cloud.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/twitch-relay.ts", import.meta.url));

/** The mock cloud accepts this machine token; writing the pairing skips the browser handoff. */
const seedCloudPairing = (dataDir: string, cloudUrl: string) =>
  Effect.promise(() =>
    writeFile(
      join(dataDir, "cloud.json"),
      JSON.stringify({
        version: 2,
        url: cloudUrl,
        machineId: "m_1",
        machineName: "Test machine",
        machineKey: "key-1",
        account: { id: "usr_mock", login: "streamer", displayName: "Streamer" },
        accessToken: "blst_m_mock",
        refreshToken: "blst_r_mock",
        accessExpiresAt: Date.now() + 3600_000,
        refreshExpiresAt: Date.now() + 86400_000,
        scopes: ["machine", "offline_access"],
        signedInAt: Date.now(),
        bindings: {},
      }),
      { mode: 0o600 },
    ),
  );

interface CliHandle {
  readonly output: () => string;
  readonly exitCode: () => number | undefined;
  readonly waitFor: (marker: string) => Effect.Effect<void, Error>;
  readonly stop: Effect.Effect<void>;
}

const startCli = (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): Effect.Effect<CliHandle, Error> =>
  Effect.sync(() => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", bin, ...args],
      {
        cwd: repoRoot,
        env: { ...process.env, CI: "1", ...env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let output = "";
    let code: number | undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on("exit", (value) => {
      code = value ?? -1;
    });

    const waitFor = (marker: string): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        const deadline = Date.now() + 20_000;
        while (!output.includes(marker)) {
          if (code !== undefined) {
            return yield* Effect.fail(
              new Error(
                "CLI exited with code " +
                  code +
                  " before matching " +
                  JSON.stringify(marker) +
                  "\n" +
                  output,
              ),
            );
          }
          if (Date.now() > deadline) {
            return yield* Effect.fail(
              new Error("Timed out waiting for " + JSON.stringify(marker) + "\n" + output),
            );
          }
          yield* Effect.sleep("50 millis");
        }
      });

    return {
      output: () => output,
      exitCode: () => code,
      waitFor,
      stop: Effect.gen(function* () {
        if (code !== undefined) return;
        child.kill("SIGTERM");
        const deadline = Date.now() + 5_000;
        while (code === undefined && Date.now() < deadline) {
          yield* Effect.sleep("20 millis");
        }
        if (code === undefined) child.kill("SIGKILL");
      }),
    };
  });

const waitUntil = (
  check: () => boolean,
  description: string,
  timeoutMs = 15_000,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) {
        return yield* Effect.fail(new Error("Timed out waiting for " + description));
      }
      yield* Effect.sleep("50 millis");
    }
  });

const withDataDir = <A, E, R>(
  use: (dataDir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | Error, R> =>
  Effect.gen(function* () {
    const dataDir = yield* Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "ballast-twitch-relay-")),
      catch: (cause) => new Error(String(cause)),
    });
    return yield* use(dataDir).pipe(
      Effect.ensuring(
        Effect.promise(() => rm(dataDir, { recursive: true, force: true })).pipe(Effect.ignore),
      ),
    );
  });

const readCursorFile = (dataDir: string): Effect.Effect<Record<string, number>, Error> =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise({
      try: () => readFile(join(dataDir, "relay-cursors.json"), "utf8"),
      catch: (cause) => new Error(String(cause)),
    });
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "cursors" in parsed &&
      typeof parsed.cursors === "object" &&
      parsed.cursors !== null
    ) {
      return parsed.cursors as Record<string, number>;
    }
    return {};
  });

const waitForCursor = (
  dataDir: string,
  expected: number,
): Effect.Effect<Record<string, number>, Error> =>
  Effect.gen(function* () {
    const deadline = Date.now() + 5_000;
    while (true) {
      const cursors = yield* readCursorFile(dataDir).pipe(
        Effect.catch(() => Effect.succeed<Record<string, number>>({})),
      );
      if (cursors["twitch:conn-1"] === expected) return cursors;
      if (Date.now() > deadline) {
        return yield* Effect.fail(
          new Error(
            "Timed out waiting for cursor " +
              expected +
              " (last " +
              (cursors["twitch:conn-1"] ?? "none") +
              ")",
          ),
        );
      }
      yield* Effect.sleep("50 millis");
    }
  });

const runArgs: ReadonlyArray<string> = [
  "run",
  fixture,
  "--connection-mode",
  "cloud",
];

describe("Twitch cloud relay end to end", () => {
  it.live(
    "reconnects and restarts from the persisted per-stream cursor",
    () =>
      Effect.scoped(
        withDataDir((dataDir) =>
          Effect.gen(function* () {
            const cloud = yield* Effect.acquireRelease(
              Effect.tryPromise({
                try: () => startMockCloudServer(),
                catch: (cause) => new Error(String(cause)),
              }),
              (server) => Effect.promise(() => server.close()),
            );
            yield* seedCloudPairing(dataDir, cloud.url);

            const cli = yield* startCli(runArgs, { BALLAST_DATA_DIR: dataDir });
            yield* Effect.addFinalizer(() => cli.stop);

            yield* cli.waitFor("[cloud:relay] twitch:conn-1 connected");
            yield* cli.waitFor(
              "[twitch:broadcaster] subscribed channel.channel_points_custom_reward_redemption.add",
            );
            yield* waitUntil(() => cloud.reconciled().length > 0, "the cloud reconcile call");
            yield* cli.waitFor("[runtime] generation 0 ready");

            expect(cloud.emitRedemption("First")).toBe(true);
            yield* cli.waitFor("[fixture] redemption First");
            yield* waitUntil(
              () => cloud.relayConnections().length === 1,
              "the first relay connection",
            );

            // Drop the socket, publish while disconnected, and let the
            // reconnect replay only the missed entry from the cursor.
            cloud.dropRelay();
            expect(cloud.emitRedemption("Second")).toBe(true);
            yield* cli.waitFor("[fixture] redemption Second");
            yield* waitUntil(
              () => cloud.relayConnections().length >= 2,
              "the relay to reconnect",
            );

            expect(cloud.relayConnections()[1]?.after).toBe(1);
            expect(cli.output().match(/\[fixture\] redemption First/g)?.length).toBe(1);

            const firstRunCursors = yield* waitForCursor(dataDir, 2);
            expect(firstRunCursors["twitch:conn-1"]).toBe(2);
            const cursorMode = yield* Effect.promise(async () => {
              const value = await stat(join(dataDir, "relay-cursors.json"));
              return value.mode & 0o777;
            });
            expect(cursorMode).toBe(0o600);

            yield* cli.stop;

            // A fresh agent process must resume each stream at its persisted
            // cursor instead of replaying everything from the beginning.
            const restarted = yield* startCli(runArgs, { BALLAST_DATA_DIR: dataDir });
            yield* Effect.addFinalizer(() => restarted.stop);
            yield* restarted.waitFor("[cloud:relay] twitch:conn-1 connected");
            yield* restarted.waitFor("[runtime] generation 0 ready");
            yield* waitUntil(
              () => cloud.relayConnections().length >= 3,
              "the restarted relay connection",
            );
            const last = cloud.relayConnections().at(-1);
            expect(last?.after).toBe(2);

            yield* Effect.sleep("250 millis");
            expect(restarted.output()).not.toContain("[fixture] redemption First");
            expect(restarted.output()).not.toContain("[fixture] redemption Second");

            expect(cloud.emitRedemption("Third")).toBe(true);
            yield* restarted.waitFor("[fixture] redemption Third");
          }),
        ),
      ),
    60_000,
  );
});
