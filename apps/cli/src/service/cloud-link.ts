import {
  AGENT_CLIENT_ID,
  MACHINE_SCOPE,
  OFFLINE_SCOPE,
  REFRESH_TOKEN_TTL_SECONDS,
  SHARES_SCOPE,
} from "@ballast/cloud-protocol";
import { agentError } from "@ballast/agent-protocol";
import type { AgentError, CloudLoginSession, CloudStatus } from "@ballast/agent-protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import {
  beginDeviceAuthorization,
  cloudPairingPath,
  fetchCloudAccount,
  makeCloudApi,
  makeFileRelayCursorStore,
  pollDeviceToken,
  readCloudSession,
  refreshCloudTokens,
  revokeCloudToken,
  startCloudRelay,
  writeCloudSession,
} from "@ballast/cloud-client";
import type {
  CloudApi,
  CloudRelay,
  CloudSession,
  CloudTokenSource,
} from "@ballast/cloud-client";
import { defaultCloudUrl } from "./config.ts";
import { removeFile } from "./fs.ts";
import { EventRouter, Logs, ServiceHub } from "./telemetry.ts";

const ACCESS_MARGIN_MS = 60_000;
const REFRESH_TICK_MS = 30_000;

export interface CloudLinkService {
  readonly status: Effect.Effect<CloudStatus>;
  readonly api: Effect.Effect<CloudApi | undefined>;
  readonly relay: Effect.Effect<CloudRelay | undefined>;
  /** Start an OAuth device sign-in (decision 0017). */
  readonly beginLogin: (machineName: string) => Effect.Effect<CloudLoginSession, AgentError>;
  readonly signOut: () => Effect.Effect<CloudStatus>;
  readonly accessToken: Effect.Effect<string | undefined>;
  /** Force a token refresh; false when the sign-in cannot be refreshed. */
  readonly refreshAccessToken: Effect.Effect<boolean>;
  readonly baseUrl: Effect.Effect<string | undefined>;
  readonly noteEvent: (at: number) => Effect.Effect<void>;
  readonly fail: (message: string) => Effect.Effect<void>;
  readonly close: () => Effect.Effect<void>;
}

export class CloudLink extends Context.Service<CloudLink, CloudLinkService>()(
  "ballast/service/CloudLink",
) {}

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const randomKey = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

interface Runtime {
  readonly api: CloudApi;
  readonly relay: CloudRelay;
  readonly scope: Scope.Closeable;
}

export const CloudLinkLive = (options: {
  readonly dataDir: string;
  readonly cloudUrl: string | undefined;
}) =>
  Layer.effect(
    CloudLink,
    Effect.gen(function* () {
      const logs = yield* Logs;
      const events = yield* EventRouter;
      const hub = yield* ServiceHub;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scope = yield* Scope.Scope;
      const random = yield* SecureRandom.SecureRandom;
      const cursors = yield* makeFileRelayCursorStore(options.dataDir);
      const save = (value: CloudSession) =>
        writeCloudSession(value, options.dataDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.mapError((cause) =>
            agentError("internal", "Could not store the cloud session: " + errorMessage(cause)),
          ),
        );
      const load = () =>
        readCloudSession(options.dataDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError((cause) => errorMessage(cause)),
        );
      yield* events.beginWarmup;
      const status = yield* Ref.make<CloudStatus>({ state: "signed-out" });
      const current = yield* Ref.make<Runtime | undefined>(undefined);
      const session = yield* Ref.make<CloudSession | undefined>(undefined);
      const login = yield* Ref.make<Fiber.Fiber<void, never> | undefined>(undefined);
      const refreshLock = yield* Semaphore.make(1);

      const setStatus = (next: CloudStatus): Effect.Effect<void> =>
        Ref.set(status, next).pipe(Effect.andThen(hub.publish({ _tag: "cloud", cloud: next })));

      const closeRuntime = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          const runtime = yield* Ref.get(current);
          if (runtime === undefined) return;
          yield* Ref.set(current, undefined);
          yield* Scope.close(runtime.scope, Exit.void);
        });

      yield* Effect.addFinalizer(() => closeRuntime());

      const signedInStatus = (value: CloudSession, relayConnected: boolean): CloudStatus => ({
        state: "signed-in",
        cloudUrl: value.url,
        account: value.account,
        machine: { id: value.machineId, name: value.machineName },
        relay: { connected: relayConnected },
        token: { expiresAt: value.accessExpiresAt, scopes: value.scopes },
        signedInAt: value.signedInAt,
      });

      const refreshSession = (force: boolean): Effect.Effect<boolean, AgentError> =>
        refreshLock.withPermits(1)(
          Effect.gen(function* () {
            const value = yield* Ref.get(session);
            if (value === undefined) return false;
            if (!force && value.accessExpiresAt - Date.now() > ACCESS_MARGIN_MS) return true;
            const refreshed = yield* Effect.result(
              refreshCloudTokens({
                baseUrl: value.url,
                clientId: AGENT_CLIENT_ID,
                refreshToken: value.refreshToken,
              }),
            );
            if (refreshed._tag === "Failure" || refreshed.success === undefined) {
              yield* setStatus({
                state: "error",
                cloudUrl: value.url,
                error: "The cloud sign-in expired; sign in again",
              });
              yield* closeRuntime();
              yield* logs.write({
                level: "warn",
                source: "cloud",
                message: "cloud refresh failed: " +
                  (refreshed._tag === "Failure" ? refreshed.failure.reason : "invalid refresh token"),
              });
              return false;
            }
            const now = Date.now();
            const next: CloudSession = {
              ...value,
              accessToken: refreshed.success.access_token,
              refreshToken: refreshed.success.refresh_token,
              accessExpiresAt: now + refreshed.success.expires_in * 1000,
              refreshExpiresAt: now + REFRESH_TOKEN_TTL_SECONDS * 1000,
              scopes: refreshed.success.scope.split(/\s+/).filter((entry) => entry !== ""),
            };
            yield* save(next);
            yield* Ref.set(session, next);
            const existing = yield* Ref.get(status);
            if (existing.state === "signed-in") yield* setStatus(signedInStatus(next, existing.relay?.connected ?? false));
            return true;
          }),
        );

      const tokens: CloudTokenSource = {
        accessToken: Effect.map(Ref.get(session), (value) => value?.accessToken),
        refresh: refreshSession(true).pipe(Effect.catch(() => Effect.succeed(false))),
      };

      const startRuntime = (value: CloudSession): Effect.Effect<void, AgentError> =>
        Effect.gen(function* () {
          yield* closeRuntime();
          const runtimeScope = yield* Scope.make();
          const api = makeCloudApi({ baseUrl: value.url, tokens });
          const relay = yield* startCloudRelay({
            baseUrl: value.url,
            tokens,
            cursors,
          }).pipe(
            Scope.provide(runtimeScope),
            Effect.onError(() => Scope.close(runtimeScope, Exit.void)),
          );
          yield* Ref.set(current, { api, relay, scope: runtimeScope });
          yield* setStatus(signedInStatus(value, false));
          yield* Effect.gen(function* () {
            yield* relay.ready;
            const runtime = yield* Ref.get(current);
            if (runtime === undefined) return;
            const existing = yield* Ref.get(status);
            if (existing.state !== "signed-in") return;
            yield* setStatus({ ...existing, relay: { ...(existing.relay ?? { connected: false }), connected: true } });
          }).pipe(Effect.forkIn(runtimeScope));
          yield* Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(REFRESH_TICK_MS);
              const stored = yield* Ref.get(session);
              if (stored === undefined) return;
              if (stored.refreshExpiresAt <= Date.now()) {
                yield* setStatus({ state: "error", cloudUrl: stored.url, error: "The cloud sign-in expired; sign in again" });
                yield* closeRuntime();
                return;
              }
              if (stored.accessExpiresAt - Date.now() <= ACCESS_MARGIN_MS) {
                if (!(yield* refreshSession(true))) return;
              }
            }
          }).pipe(Effect.forkIn(runtimeScope));
          yield* logs.write({
            level: "info",
            source: "cloud",
            message: "signed in to " + value.url + " as " + value.account.login,
          });
        });

      const pollLogin = (input: {
        readonly url: string;
        readonly deviceCode: string;
        readonly intervalMs: number;
        readonly expiresAt: number;
        readonly machineName: string;
        readonly machineKey: string;
      }): Effect.Effect<void> =>
        Effect.gen(function* () {
          let intervalMs = input.intervalMs;
          while (Date.now() < input.expiresAt) {
            yield* Effect.sleep(intervalMs);
            const polled = yield* Effect.result(
              pollDeviceToken({
                baseUrl: input.url,
                clientId: AGENT_CLIENT_ID,
                deviceCode: input.deviceCode,
              }),
            );
            if (polled._tag === "Failure") {
              yield* setStatus({ state: "error", cloudUrl: input.url, error: polled.failure.reason });
              return;
            }
            const result = polled.success;
            if (result._tag === "pending") continue;
            if (result._tag === "slow_down") {
              intervalMs += 5_000;
              continue;
            }
            if (result._tag === "failed") {
              yield* setStatus({ state: "error", cloudUrl: input.url, error: result.message });
              return;
            }
            const account = yield* Effect.result(
              fetchCloudAccount({ baseUrl: input.url, accessToken: result.tokens.access_token }),
            );
            if (account._tag === "Failure") {
              yield* setStatus({ state: "error", cloudUrl: input.url, error: account.failure.reason });
              return;
            }
            const now = Date.now();
            const value: CloudSession = {
              version: 2,
              url: input.url,
              machineId: result.tokens.machine_id ?? "",
              machineName: input.machineName,
              machineKey: input.machineKey,
              account: account.success,
              accessToken: result.tokens.access_token,
              refreshToken: result.tokens.refresh_token,
              accessExpiresAt: now + result.tokens.expires_in * 1000,
              refreshExpiresAt: now + REFRESH_TOKEN_TTL_SECONDS * 1000,
              scopes: result.tokens.scope.split(/\s+/).filter((entry) => entry !== ""),
              signedInAt: now,
            };
            const saved = yield* Effect.result(save(value));
            if (saved._tag === "Failure") {
              yield* setStatus({ state: "error", cloudUrl: input.url, error: saved.failure.message });
              return;
            }
            yield* Ref.set(session, value);
            const started = yield* Effect.result(startRuntime(value));
            if (started._tag === "Failure") {
              yield* setStatus({ state: "error", cloudUrl: input.url, error: started.failure.message });
            }
            return;
          }
          yield* setStatus({
            state: "error",
            cloudUrl: input.url,
            error: "The sign-in code expired; start again",
          });
        });

      // Resume a stored session after a restart.
      const stored = yield* load().pipe(
        Effect.catch((reason) =>
          logs
            .write({ level: "warn", source: "cloud", message: "ignoring unreadable cloud session: " + reason })
            .pipe(Effect.as(undefined)),
        ),
      );
      if (stored !== undefined) {
        yield* Ref.set(session, stored);
        yield* startRuntime(stored).pipe(
          Effect.catch((error) =>
            setStatus({ state: "error", cloudUrl: stored.url, error: error.message }),
          ),
        );
      }

      return CloudLink.of({
        status: Ref.get(status),
        api: Effect.map(Ref.get(current), (runtime) => runtime?.api),
        relay: Effect.map(Ref.get(current), (runtime) => runtime?.relay),
        accessToken: tokens.accessToken,
        refreshAccessToken: refreshSession(true).pipe(Effect.catch(() => Effect.succeed(false))),
        baseUrl: Effect.map(Ref.get(session), (value) => value?.url),
        beginLogin: (machineName) =>
          Effect.gen(function* () {
            const url = (options.cloudUrl ?? (yield* Ref.get(session))?.url ?? defaultCloudUrl).replace(/\/$/, "");
            const previous = yield* Ref.get(login);
            if (previous !== undefined) yield* Fiber.interrupt(previous);
            const machineKey = (yield* Ref.get(session))?.machineKey ?? randomKey();
            const started = yield* beginDeviceAuthorization({
              baseUrl: url,
              clientId: AGENT_CLIENT_ID,
              scope: MACHINE_SCOPE + " " + SHARES_SCOPE + " " + OFFLINE_SCOPE,
              machineName,
              platform: process.platform,
              machineKey,
            }).pipe(Effect.mapError((error) => agentError("upstream", error.reason)));
            yield* setStatus({
              state: "signing-in",
              cloudUrl: url,
              machine: { id: "", name: machineName },
              relay: { connected: false },
            });
            const expiresAt = Date.now() + started.expires_in * 1000;
            const fiber = yield* pollLogin({
              url,
              deviceCode: started.device_code,
              intervalMs: started.interval * 1000,
              expiresAt,
              machineName,
              machineKey,
            }).pipe(Effect.forkIn(scope));
            yield* Ref.set(login, fiber);
            return {
              userCode: started.user_code,
              verificationUri: started.verification_uri,
              verificationUriComplete: started.verification_uri_complete,
              expiresAt,
              interval: started.interval,
            };
          }),
        signOut: () =>
          Effect.gen(function* () {
            const value = yield* Ref.get(session);
            if (value !== undefined)
              yield* revokeCloudToken({ baseUrl: value.url, token: value.refreshToken }).pipe(Effect.ignore);
            yield* closeRuntime();
            yield* removeFile(cloudPairingPath(path, options.dataDir)).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.ignore,
            );
            yield* Ref.set(session, undefined);
            yield* setStatus({ state: "signed-out" });
            return yield* Ref.get(status);
          }),
        noteEvent: (at) =>
          Effect.gen(function* () {
            const existing = yield* Ref.get(status);
            if (existing.state !== "signed-in" || existing.relay === undefined) return;
            yield* setStatus({ ...existing, relay: { ...existing.relay, lastEventAt: at } });
          }),
        fail: (message) =>
          Effect.gen(function* () {
            const value = yield* Ref.get(session);
            yield* setStatus({
              state: "error",
              ...(value === undefined ? {} : { cloudUrl: value.url }),
              error: message,
            });
          }),
        close: closeRuntime,
      });
    }),
  );
