import { Duration, Effect, Option, Ref, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  parseForegroundApp,
  parseMediaSessions,
  selectMediaSession,
  type ForegroundApp,
  type MediaSession,
} from "./android.ts";
import {
  AdbCommandFailed,
  AdbTimeout,
  AdbUnavailable,
  AdbUnreachable,
  type AdbError,
} from "./errors.ts";

export type AdbDeviceState = "device" | "offline" | "unauthorized" | "unknown";

export interface AdbDeviceConfig {
  readonly serial: string;
  readonly adbPath?: string;
  readonly timeoutMs?: number;
  /**
   * For network serials (host:port), run `adb connect` before the first query
   * and retry once after an unreachable error. Defaults to true.
   */
  readonly autoConnect?: boolean;
}

export type AdbSpawner = ReturnType<typeof ChildProcessSpawner.make>;

export interface MakeAdbDeviceOptions {
  readonly spawner?: AdbSpawner;
}

export interface AdbDriver<R = never> {
  /** Run `adb connect <serial>` and verify the connection result. */
  readonly connect: () => Effect.Effect<void, AdbError, R>;
  /** Query `adb -s <serial> get-state`. */
  readonly getState: () => Effect.Effect<AdbDeviceState, AdbError, R>;
  /** Run a command through `adb -s <serial> shell <command>` and return its stdout. */
  readonly shell: (command: string) => Effect.Effect<string, AdbError, R>;
  /** Query the current foreground activity and parse its package/activity. */
  readonly foregroundApp: () => Effect.Effect<ForegroundApp | undefined, AdbError, R>;
  /** Parse all media sessions from `dumpsys media_session`. */
  readonly mediaSessions: () => Effect.Effect<ReadonlyArray<MediaSession>, AdbError, R>;
  /** Select the most relevant media session, optionally filtered by package. */
  readonly mediaSession: (
    options?: { readonly packageName?: string },
  ) => Effect.Effect<MediaSession | undefined, AdbError, R>;
}

interface RawResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const normalizeNewlines = (value: string): string => value.replace(/\r\n?/g, "\n");

const describeCause = (error: unknown): string => {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "object" && error !== null) {
    const record = error as { readonly message?: unknown; readonly reason?: unknown };
    if (typeof record.message === "string" && record.message.length > 0) return record.message;
    if (typeof record.reason === "object" && record.reason !== null) {
      const reason = record.reason as { readonly message?: unknown; readonly description?: unknown };
      if (typeof reason.message === "string" && reason.message.length > 0) return reason.message;
      if (typeof reason.description === "string" && reason.description.length > 0) {
        return reason.description;
      }
    }
  }
  return String(error);
};

const offlinePattern =
  /device offline|no devices\/emulators found|device '[^']*' not found|device [^\s'"]* not found|unauthorized|device not found|cannot connect|failed to connect|device still connecting/i;

const isReachabilityError = (error: AdbError): boolean =>
  error instanceof AdbUnreachable ||
  error instanceof AdbUnavailable ||
  error instanceof AdbTimeout;

const failureForResult = (
  result: RawResult,
  serial: string,
  operation: string,
): Effect.Effect<never, AdbError> => {
  const combined = [result.stderr.trim(), result.stdout.trim()]
    .filter((part) => part.length > 0)
    .join("\n");
  if (offlinePattern.test(combined) || /^error:\s*device/im.test(combined)) {
    return Effect.fail(
      new AdbUnreachable({
        serial,
        operation,
        reason: combined.length > 0 ? combined : `exit code ${result.exitCode}`,
      }),
    );
  }
  return Effect.fail(
    new AdbCommandFailed({
      serial,
      operation,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    }),
  );
};

/** Plain ADB driver over the Effect ChildProcessSpawner. */
export const makeAdbDevice = (
  config: AdbDeviceConfig,
  options: MakeAdbDeviceOptions = {},
): Effect.Effect<AdbDriver, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const serial = config.serial;
    const adbPath = config.adbPath ?? "adb";
    const timeoutMs = config.timeoutMs ?? 5000;
    const autoConnect = config.autoConnect ?? true;
    const spawner = options.spawner ?? (yield* ChildProcessSpawner.ChildProcessSpawner);
    const connected = yield* Ref.make(false);
    const semaphore = yield* Semaphore.make(1);

    const spawnRaw = (
      args: ReadonlyArray<string>,
      operation: string,
    ): Effect.Effect<RawResult, AdbError> =>
      Effect.gen(function* () {
        const outcome = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* ChildProcess.make(adbPath, args, {
              stdin: "ignore",
            }).pipe(
              Effect.mapError(
                (error) =>
                  new AdbUnavailable({
                    reason: `could not run "${adbPath}": ${describeCause(error)}`,
                  }),
              ),
            );
            const [stdout, stderr, exitCode] = yield* Effect.all(
              [
                Stream.decodeText(handle.stdout).pipe(
                  Stream.mkString,
                  Effect.mapError(
                    (error) =>
                      new AdbUnavailable({
                        reason: `could not read stdout during ${operation}: ${describeCause(error)}`,
                      }),
                  ),
                ),
                Stream.decodeText(handle.stderr).pipe(
                  Stream.mkString,
                  Effect.mapError(
                    (error) =>
                      new AdbUnavailable({
                        reason: `could not read stderr during ${operation}: ${describeCause(error)}`,
                      }),
                  ),
                ),
                handle.exitCode.pipe(
                  Effect.mapError(
                    (error) =>
                      new AdbUnavailable({
                        reason: `could not wait for adb during ${operation}: ${describeCause(error)}`,
                      }),
                  ),
                ),
              ],
              { concurrency: "unbounded" },
            );
            return {
              stdout: normalizeNewlines(stdout),
              stderr: normalizeNewlines(stderr),
              exitCode: Number(exitCode),
            } satisfies RawResult;
          }),
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.timeoutOption(Duration.millis(timeoutMs)),
        );
        if (Option.isNone(outcome)) {
          return yield* Effect.fail(new AdbTimeout({ serial, operation, timeoutMs }));
        }
        return outcome.value;
      });

    const connectInternal = (): Effect.Effect<void, AdbError> =>
      Effect.gen(function* () {
        const result = yield* spawnRaw(["connect", serial], "connect");
        const output = [result.stdout.trim(), result.stderr.trim()]
          .filter((part) => part.length > 0)
          .join("\n");
        if (result.exitCode !== 0 || !/connected to/i.test(output)) {
          return yield* Effect.fail(
            new AdbUnreachable({
              serial,
              operation: "connect",
              reason:
                output.length > 0
                  ? output
                  : `adb connect exited with code ${result.exitCode}`,
            }),
          );
        }
        yield* Ref.set(connected, true);
      });

    const shellOnce = (command: string): Effect.Effect<string, AdbError> =>
      Effect.gen(function* () {
        const operation = `shell ${command}`;
        const result = yield* spawnRaw(["-s", serial, "shell", command], operation);
        if (result.exitCode !== 0 || /^error:\s*device/im.test(result.stderr)) {
          return yield* failureForResult(result, serial, operation);
        }
        return result.stdout;
      });

    const shellInternal = (command: string): Effect.Effect<string, AdbError> =>
      Effect.gen(function* () {
        if (!autoConnect) {
          const stdout = yield* shellOnce(command);
          yield* Ref.set(connected, true);
          return stdout;
        }
        const isConnected = yield* Ref.get(connected);
        if (!isConnected) {
          yield* Ref.set(connected, false);
          yield* connectInternal();
        }
        const first = yield* shellOnce(command).pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error }),
            onSuccess: (stdout) => ({ ok: true as const, stdout }),
          }),
        );
        if (first.ok) {
          yield* Ref.set(connected, true);
          return first.stdout;
        }
        if (!(first.error instanceof AdbUnreachable)) {
          if (isReachabilityError(first.error)) yield* Ref.set(connected, false);
          return yield* Effect.fail(first.error);
        }
        yield* Ref.set(connected, false);
        yield* connectInternal();
        const second = yield* shellOnce(command);
        yield* Ref.set(connected, true);
        return second;
      }).pipe(
        Effect.tapError((error) =>
          isReachabilityError(error) ? Ref.set(connected, false) : Effect.void,
        ),
      );

    const getStateInternal = (): Effect.Effect<AdbDeviceState, AdbError> =>
      Effect.gen(function* () {
        const result = yield* spawnRaw(["-s", serial, "get-state"], "get-state");
        if (result.exitCode !== 0) {
          return yield* failureForResult(result, serial, "get-state");
        }
        const value = result.stdout.trim().toLowerCase();
        if (value === "device") {
          yield* Ref.set(connected, true);
          return "device";
        }
        yield* Ref.set(connected, false);
        if (value === "offline") return "offline";
        if (value === "unauthorized") return "unauthorized";
        return "unknown";
      });

    const mediaSessionsInternal = (): Effect.Effect<ReadonlyArray<MediaSession>, AdbError> =>
      shellInternal("dumpsys media_session").pipe(
        Effect.map((output) => parseMediaSessions(output)),
      );

    const withPermit = <A>(
      effect: Effect.Effect<A, AdbError>,
    ): Effect.Effect<A, AdbError> => semaphore.withPermits(1)(effect);

    return {
      connect: () => withPermit(connectInternal()),
      getState: () => withPermit(getStateInternal()),
      shell: (command: string) => withPermit(shellInternal(command)),
      foregroundApp: () =>
        withPermit(
          shellInternal("dumpsys activity activities").pipe(
            Effect.map((output) => parseForegroundApp(output)),
          ),
        ),
      mediaSessions: () => withPermit(mediaSessionsInternal()),
      mediaSession: (selectionOptions?: { readonly packageName?: string }) =>
        withPermit(
          mediaSessionsInternal().pipe(
            Effect.map((sessions) =>
              selectMediaSession(
                sessions,
                selectionOptions === undefined
                  ? {}
                  : selectionOptions.packageName === undefined
                    ? {}
                    : { packageName: selectionOptions.packageName },
              ),
            ),
          ),
        ),
    } satisfies AdbDriver;
  });
