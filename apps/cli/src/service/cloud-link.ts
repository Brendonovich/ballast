import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Ref from "effect/Ref";
import { PAIRING_LOGIN_PATH } from "@ballast/cloud-protocol";
import { agentError } from "@ballast/agent-protocol";
import type { AgentError, CloudStatus } from "@ballast/agent-protocol";
import {
  claimPairing,
  makeCloudApi,
  startCloudRelay,
} from "../twitch/cloud.ts";
import type { CloudApi, CloudRelay } from "../twitch/cloud.ts";
import {
  cloudPairingPath,
  readCloudPairing,
  writeCloudPairing,
} from "../twitch/config.ts";
import type { CloudPairing } from "../twitch/config.ts";
import { defaultCloudUrl, machineName as hostMachineName } from "./config.ts";
import { removeFile } from "./fs.ts";
import { EventRouter, Logs, ServiceHub } from "./telemetry.ts";

/** Where the cloud sends the browser back to this service. */
export const PAIRING_CALLBACK_ROUTE = "/pair-auth/callback";

export interface CloudLinkService {
  readonly status: Effect.Effect<CloudStatus>;
  readonly api: Effect.Effect<CloudApi | undefined>;
  readonly relay: Effect.Effect<CloudRelay | undefined>;
  /** Start signing in to the cloud in the browser (decision 0015). */
  readonly beginPairing: (
    machineName: string,
  ) => Effect.Effect<{ url: string; expiresAt: number; instructions: string }, AgentError>;
  /** The loopback callback: redeems the code and stores the machine. */
  readonly completePairing: (
    query: URLSearchParams,
  ) => Effect.Effect<{ readonly ok: boolean; readonly message: string }>;
  /** Set once the HTTP server is listening, e.g. `http://127.0.0.1:47830`. */
  readonly setCallbackBase: (base: string) => Effect.Effect<void>;
  readonly unpair: () => Effect.Effect<CloudStatus>;
  readonly credentials: Effect.Effect<{
    readonly baseUrl: string;
    readonly machineToken: string;
    readonly machineId: string;
  } | undefined>;
  readonly noteEvent: (at: number) => Effect.Effect<void>;
  readonly fail: (message: string) => Effect.Effect<void>;
  readonly close: () => Effect.Effect<void>;
}

export class CloudLink extends Context.Service<CloudLink, CloudLinkService>()(
  "ballast/service/CloudLink",
) {}

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const SIGN_IN_TTL_MS = 15 * 60_000;

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

const randomUrlToken = (): string => base64Url(crypto.getRandomValues(new Uint8Array(32)));

const s256 = async (verifier: string): Promise<string> =>
  base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

interface PendingPairing {
  readonly url: string;
  readonly verifier: string;
  readonly machineName: string;
  readonly expiresAt: number;
}

interface CloudRuntime {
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
      const crypto = yield* SecureRandom.SecureRandom;
      const loadPairing = (dataDir: string) =>
        readCloudPairing(dataDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      const savePairing = (value: CloudPairing, dataDir: string) =>
        writeCloudPairing(value, dataDir).pipe(
          Effect.provideService(SecureRandom.SecureRandom, crypto),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      const deletePairing = (dataDir: string) =>
        removeFile(cloudPairingPath(path, dataDir)).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
      yield* events.beginWarmup;
      const status = yield* Ref.make<CloudStatus>({ state: "unlinked" });
      const current = yield* Ref.make<CloudRuntime | undefined>(undefined);
      const pairing = yield* Ref.make<CloudPairing | undefined>(undefined);
      const pending = yield* Ref.make(new Map<string, PendingPairing>());
      const callbackBase = yield* Ref.make<string | undefined>(undefined);
      const machine = hostMachineName();

      const setStatus = (next: CloudStatus): Effect.Effect<void> =>
        Ref.set(status, next).pipe(
          Effect.andThen(hub.publish({ _tag: "cloud", cloud: next })),
        );

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const runtime = yield* Ref.get(current);
          if (runtime !== undefined) yield* Scope.close(runtime.scope, Exit.void);
        }),
      );

      const closeRuntime = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          const runtime = yield* Ref.get(current);
          if (runtime === undefined) return;
          yield* Ref.set(current, undefined);
          yield* Scope.close(runtime.scope, Exit.void);
        });

      const linkedStatus = (
        value: CloudPairing,
        relayConnected: boolean,
        lastEventAt: number | undefined,
      ): CloudStatus => ({
        state: "linked",
        cloudUrl: value.url,
        account: {
          id: value.account.id,
          login: value.account.login,
          displayName: value.account.displayName,
        },
        machine: {
          id: value.machineId,
          name: machine,
        },
        relay: {
          connected: relayConnected,
          ...(lastEventAt === undefined ? {} : { lastEventAt }),
          pending: 0,
        },
        pairedAt: value.pairedAt,
      });

      const startRuntime = (value: CloudPairing): Effect.Effect<void, AgentError> =>
        Effect.gen(function* () {
          yield* closeRuntime();
          const scope = yield* Scope.make();
          const api = makeCloudApi({ baseUrl: value.url, machineToken: value.machineToken });
          const relay = yield* startCloudRelay({
            baseUrl: value.url,
            machineId: value.machineId,
            machineToken: value.machineToken,
          }).pipe(
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void)),
          );
          yield* Ref.set(current, { api, relay, scope });
          yield* setStatus(linkedStatus(value, false, undefined));
          yield* Effect.gen(function* () {
            yield* relay.ready;
            const runtime = yield* Ref.get(current);
            if (runtime === undefined) return;
            const existing = yield* Ref.get(status);
            if (existing.state !== "linked") return;
            yield* setStatus({
              ...existing,
              relay: { ...(existing.relay ?? { connected: false }), connected: true },
            });
          }).pipe(Effect.forkIn(scope));
          yield* logs.write({
            level: "info",
            source: "cloud",
            message: `cloud relay connected to ${value.url}`,
          });
        });

      yield* Effect.gen(function* () {
        const stored = yield* loadPairing(options.dataDir).pipe(
          Effect.mapError((cause) => errorMessage(cause)),
        ).pipe(
          Effect.catch((reason) => {
            return Effect.gen(function* () {
              yield* setStatus({ state: "error", error: reason });
              yield* logs.write({
                level: "error",
                source: "cloud",
                message: `could not read cloud pairing: ${reason}`,
              });
              return undefined;
            });
          }),
        );
        if (stored === undefined) return;
        yield* Ref.set(pairing, stored);
        yield* startRuntime(stored).pipe(
          Effect.catch((error) => {
            return Effect.gen(function* () {
              yield* setStatus({ state: "error", error: error.message });
              yield* logs.write({
                level: "error",
                source: "cloud",
                message: `cloud link failed: ${error.message}`,
              });
            });
          }),
        );
      });

      const beginPairing = (name: string) =>
        Effect.gen(function* () {
          const stored = yield* Ref.get(pairing);
          const url = (options.cloudUrl ?? stored?.url ?? defaultCloudUrl).replace(/\/$/, "");
          const base = yield* Ref.get(callbackBase);
          if (base === undefined)
            return yield* Effect.fail(agentError("internal", "The service is not listening for pairing callbacks yet"));
          const state = randomUrlToken();
          const verifier = randomUrlToken();
          const now = Date.now();
          const expiresAt = now + SIGN_IN_TTL_MS;
          yield* Ref.update(pending, (current) => {
            const next = new Map([...current].filter(([, entry]) => entry.expiresAt > now));
            next.set(state, { url, verifier, machineName: name, expiresAt });
            return next;
          });
          const query = new URLSearchParams({
            redirect_uri: base + PAIRING_CALLBACK_ROUTE,
            state,
            code_challenge: yield* Effect.promise(() => s256(verifier)),
            code_challenge_method: "S256",
            machine_name: name,
            platform: process.platform,
          });
          yield* setStatus({
            state: "linking",
            cloudUrl: url,
            machine: { id: "", name },
            relay: { connected: false },
          });
          return {
            url: url + PAIRING_LOGIN_PATH + "?" + query.toString(),
            expiresAt,
            instructions: "Sign in with Anomaly in the browser to pair this machine.",
          };
        });

      const completePairing = (query: URLSearchParams) =>
        Effect.gen(function* () {
          const state = query.get("state") ?? "";
          const entry = (yield* Ref.get(pending)).get(state);
          if (entry === undefined || entry.expiresAt <= Date.now())
            return { ok: false, message: "This pairing has expired or was already used. Start again from Ballast." };
          yield* Ref.update(pending, (current) => {
            const next = new Map(current);
            next.delete(state);
            return next;
          });
          const failed = (message: string) =>
            Effect.gen(function* () {
              yield* setStatus({ state: "error", cloudUrl: entry.url, error: message });
              yield* logs.write({ level: "warn", source: "cloud", message: "cloud pairing failed: " + message });
              return { ok: false, message };
            });
          const error = query.get("error");
          if (error !== null)
            return yield* failed(
              error === "access_denied" ? "Sign-in was cancelled" : query.get("error_description") ?? error,
            );
          const code = query.get("code");
          if (code === null) return yield* failed("The cloud sent no pairing code");
          const claimed = yield* Effect.result(
            claimPairing({
              url: entry.url,
              code,
              codeVerifier: entry.verifier,
              machineName: entry.machineName,
              platform: process.platform,
            }),
          );
          if (claimed._tag === "Failure") return yield* failed(claimed.failure.message);
          const value: CloudPairing = {
            version: 1,
            url: entry.url,
            machineId: claimed.success.machineId,
            machineToken: claimed.success.machineToken,
            account: claimed.success.account,
            pairedAt: Date.now(),
            bindings: {},
          };
          const saved = yield* Effect.result(
            savePairing(value, options.dataDir).pipe(
              Effect.mapError((cause) =>
                agentError("internal", "Could not store the cloud pairing: " + errorMessage(cause)),
              ),
            ),
          );
          if (saved._tag === "Failure") return yield* failed(saved.failure.message);
          yield* Ref.set(pairing, value);
          const started = yield* Effect.result(startRuntime(value));
          if (started._tag === "Failure") return yield* failed(started.failure.message);
          yield* logs.write({
            level: "info",
            source: "cloud",
            message: `paired as ${value.account.login} (machine ${value.machineId})`,
          });
          return { ok: true, message: `Paired this machine as ${value.account.displayName}. You can close this tab.` };
        });

      const unpair = (): Effect.Effect<CloudStatus> =>
        Effect.gen(function* () {
          yield* closeRuntime();
          yield* Ref.set(pairing, undefined);
          yield* deletePairing(options.dataDir).pipe(Effect.ignore);
          yield* setStatus({ state: "unlinked" });
          yield* logs.write({
            level: "info",
            source: "cloud",
            message: "cloud pairing removed",
          });
          return { state: "unlinked" };
        });

      const noteEvent = (at: number): Effect.Effect<void> =>
        Effect.gen(function* () {
          const existing = yield* Ref.get(status);
          if (existing.state !== "linked") return;
          const relay = {
            ...(existing.relay ?? { connected: false }),
            lastEventAt: at,
          };
          yield* setStatus({ ...existing, relay });
        });

      return {
        status: Ref.get(status),
        credentials: Effect.map(Ref.get(pairing), (value) =>
          value === undefined
            ? undefined
            : {
                baseUrl: value.url,
                machineToken: value.machineToken,
                machineId: value.machineId,
              },
        ),
        close: closeRuntime,
        api: Effect.map(Ref.get(current), (runtime) => runtime?.api),
        relay: Effect.map(Ref.get(current), (runtime) => runtime?.relay),
        beginPairing,
        completePairing,
        setCallbackBase: (base) => Ref.set(callbackBase, base),
        unpair,
        noteEvent,
        fail: (message) =>
          Effect.gen(function* () {
            const existing = yield* Ref.get(status);
            yield* setStatus({ ...existing, state: "error", error: message });
          }),
      };
    }),
  );
