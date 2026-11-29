import {
  CLI_CLIENT_ID,
  OFFLINE_SCOPE,
  REFRESH_TOKEN_TTL_SECONDS,
  SHARES_SCOPE,
} from "@ballast/cloud-protocol";
import {
  ShareServerUser,
  agentError,
  type AgentError,
  type ShareServerSummary,
  type ShareServersStatus,
  type ShareSignIn,
} from "@ballast/agent-protocol";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import {
  beginDeviceAuthorization,
  fetchCloudAccount,
  pollDeviceToken,
  refreshCloudTokens,
  revokeCloudToken,
} from "@ballast/cloud-client";
import { CloudLink } from "./cloud-link.ts";
import { defaultCloudUrl, machineName } from "./config.ts";
import { readJson, writeJsonAtomic } from "./fs.ts";
import { ProjectManager } from "./projects.ts";
import { Logs, ServiceHub } from "./telemetry.ts";

const ACCESS_MARGIN_MS = 60_000;

/**
 * Share servers (decisions 0014, 0017): which server new shares use, and
 * this machine device sign-in with each. A session is an OAuth access and
 * refresh token pair from that server; the service never sees the person
 * Anomaly credentials.
 */
export interface ShareServersService {
  readonly status: Effect.Effect<ShareServersStatus>;
  /** A normalized server URL: the one given, or the default. */
  readonly resolve: (server?: string) => Effect.Effect<string, AgentError>;
  readonly beginSignIn: (server?: string) => Effect.Effect<ShareSignIn, AgentError>;
  readonly signOut: (server: string) => Effect.Effect<ShareServersStatus, AgentError>;
  readonly setDefault: (server?: string) => Effect.Effect<ShareServersStatus, AgentError>;
  readonly isSignedIn: (server: string) => Effect.Effect<boolean>;
  /** An unauthenticated share-server call (share-code reads). */
  readonly fetchPublic: <A>(server: string, schema: Schema.Codec<A, unknown>, route: string) => Effect.Effect<A, AgentError>;
  /** A share-server API call with this machine session; a 401 refreshes or signs out. */
  readonly call: <A>(
    server: string,
    schema: Schema.Codec<A, unknown>,
    method: "GET" | "POST",
    route: string,
    body?: unknown,
  ) => Effect.Effect<A, AgentError>;
}

export class ShareServers extends Context.Service<ShareServers, ShareServersService>()(
  "ballast/service/ShareServers",
) {}

const Session = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  accessExpiresAt: Schema.Number,
  refreshExpiresAt: Schema.Number,
  scopes: Schema.Array(Schema.String),
  user: ShareServerUser,
  signedInAt: Schema.Number,
});
type Session = typeof Session.Type;

const StoredServers = Schema.Struct({
  version: Schema.Literal(2),
  defaultServer: Schema.optionalKey(Schema.String),
  sessions: Schema.Record(Schema.String, Session),
});
type StoredServers = typeof StoredServers.Type;

const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * A share server base URL without a trailing slash. Tokens never travel
 * over plain http except to this machine (local development).
 */
export const normalizeShareServer = (value: string): string | undefined => {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopbackHosts.has(url.hostname))) return undefined;
    if (url.username !== "" || url.password !== "") return undefined;
    return (url.origin + url.pathname).replace(/\/+$/, "");
  } catch {
    return undefined;
  }
};

const errorText = (cause: unknown): string =>
  typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string"
    ? cause.message
    : String(cause);

const tagOf = (status: number, tag: string | undefined): AgentError["tag"] =>
  tag === "not_found"
    ? "not-found"
    : tag === "conflict"
      ? "conflict"
      : tag === "invalid_request"
        ? "invalid"
        : tag === "unauthorized" || tag === "forbidden" || status === 401
          ? "unauthorized"
          : "upstream";

/** One HTTP call to a share server, decoding `{ error }` bodies into AgentError. */
const request = <A>(
  server: string,
  schema: Schema.Codec<A, unknown>,
  method: "GET" | "POST",
  route: string,
  body: unknown,
  token: string | undefined,
): Effect.Effect<{ readonly status: number; readonly value: A }, AgentError & { readonly status?: number }> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(server + route, {
          method,
          headers: {
            accept: "application/json",
            ...(token === undefined ? {} : { authorization: "Bearer " + token }),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(60_000),
        }),
      catch: (cause) => agentError("upstream", "Could not reach the share server " + server + ": " + errorText(cause)),
    });
    const json = yield* Effect.tryPromise({
      try: async (): Promise<unknown> => {
        const text = await response.text();
        return text.trim() === "" ? undefined : JSON.parse(text);
      },
      catch: () => agentError("upstream", "The share server returned invalid JSON (" + response.status + ")"),
    });
    if (!response.ok) {
      const parsed = Schema.decodeUnknownOption(
        Schema.Struct({ error: Schema.Struct({ tag: Schema.String, message: Schema.String }) }),
      )(json);
      const message = Option.isSome(parsed) ? parsed.value.error.message : "Share server request failed (" + response.status + ")";
      const tag = Option.isSome(parsed) ? parsed.value.error.tag : undefined;
      return yield* Effect.fail({ ...agentError(tagOf(response.status, tag), message), status: response.status });
    }
    const value = yield* Schema.decodeUnknownEffect(schema)(json).pipe(
      Effect.mapError((cause) => agentError("upstream", "Unexpected share server response: " + cause.message)),
    );
    return { status: response.status, value };
  });

const withoutStatus = (error: AgentError & { readonly status?: number }): AgentError => {
  const { status: _status, ...rest } = error;
  return rest;
};

export const ShareServersLive = (options: {
  readonly dataDir: string;
  /** `BALLAST_SHARE_SERVER` / `--share-server`. */
  readonly shareServer: string | undefined;
  /** `BALLAST_CLOUD_URL` / `--cloud`, the fallback default. */
  readonly cloudUrl: string | undefined;
}) =>
  Layer.effect(
    ShareServers,
    Effect.gen(function* () {
      const cloud = yield* CloudLink;
      const projects = yield* ProjectManager;
      const hub = yield* ServiceHub;
      const logs = yield* Logs;
      const path = yield* Path.Path;
      const scope = yield* Scope.Scope;
      const platform = yield* Effect.context<
        FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
      >();
      const file = path.join(options.dataDir, "share-servers.json");

      const loaded = yield* readJson(file).pipe(
        Effect.flatMap((value) =>
          value === undefined ? Effect.succeed(undefined) : Schema.decodeUnknownEffect(StoredServers)(value),
        ),
        Effect.provideContext(platform),
        Effect.catch((error) =>
          logs
            .write({ level: "warn", source: "agent", message: "ignoring unreadable share-servers.json: " + errorText(error) })
            .pipe(Effect.as(undefined)),
        ),
      );
      const stored = yield* Ref.make<StoredServers>(loaded ?? { version: 2, sessions: {} });
      const signInFibers = yield* Ref.make(new Map<string, Fiber.Fiber<void, never>>());

      const save = (next: StoredServers) =>
        Effect.gen(function* () {
          yield* Ref.set(stored, next);
          yield* writeJsonAtomic(file, next).pipe(
            Effect.provideContext(platform),
            Effect.mapError((cause) => agentError("internal", "Could not save share servers: " + errorText(cause))),
          );
        });

      /**
       * The cloud this machine signs in to. A share server with this URL uses
       * the cloud session (decision 0018) instead of its own share sign-in.
       */
      const cloudServer: Effect.Effect<string | undefined> = Effect.gen(function* () {
        for (const candidate of [options.cloudUrl, (yield* cloud.status).cloudUrl, defaultCloudUrl]) {
          const normalized = candidate === undefined ? undefined : normalizeShareServer(candidate);
          if (normalized !== undefined) return normalized;
        }
        return undefined;
      });

      const isCloudServer = (server: string): Effect.Effect<boolean> =>
        Effect.map(cloudServer, (url) => url === server);

      /**
       * The cloud account a cloud-backed share server speaks for. Undefined
       * when signed out, or when the stored token predates decision 0018 and
       * does not grant shares:write yet.
       */
      const cloudShareSession = (
        server: string,
      ): Effect.Effect<{ readonly user: ShareServerUser; readonly signedInAt: number } | undefined> =>
        Effect.gen(function* () {
          if (!(yield* isCloudServer(server))) return undefined;
          const status = yield* cloud.status;
          if (status.state !== "signed-in" || status.account === undefined) return undefined;
          if (!(status.token?.scopes.includes(SHARES_SCOPE) ?? false)) return undefined;
          return {
            user: {
              id: status.account.id,
              issuer: server,
              name: status.account.displayName,
              username: status.account.login,
            },
            signedInAt: status.signedInAt ?? Date.now(),
          };
        });

      const builtInDefault = Effect.gen(function* () {
        for (const candidate of [options.shareServer, yield* cloudServer]) {
          const normalized = candidate === undefined ? undefined : normalizeShareServer(candidate);
          if (normalized !== undefined) return normalized;
        }
        return undefined;
      });

      const defaultServer = Effect.gen(function* () {
        return (yield* Ref.get(stored)).defaultServer ?? (yield* builtInDefault);
      });

      const status: Effect.Effect<ShareServersStatus> = Effect.gen(function* () {
        const current = yield* Ref.get(stored);
        const fallback = yield* defaultServer;
        const counts = new Map<string, number>();
        for (const project of yield* projects.projects) {
          const server = project.share?.server;
          if (server !== undefined) counts.set(server, (counts.get(server) ?? 0) + 1);
        }
        const urls = new Set<string>([
          ...(fallback === undefined ? [] : [fallback]),
          ...Object.keys(current.sessions),
          ...counts.keys(),
        ]);
        const servers: Array<ShareServerSummary> = [];
        for (const url of [...urls].sort()) {
          const viaCloud = yield* isCloudServer(url);
          const session = viaCloud
            ? yield* cloudShareSession(url)
            : (() => {
                const value = current.sessions[url];
                return value === undefined ? undefined : { user: value.user, signedInAt: value.signedInAt };
              })();
          servers.push({
            url,
            default: url === fallback,
            ...(viaCloud ? { viaCloud: true } : {}),
            projects: counts.get(url) ?? 0,
            ...(session === undefined ? {} : { user: session.user, signedInAt: session.signedInAt }),
          });
        }
        return { ...(fallback === undefined ? {} : { defaultServer: fallback }), servers };
      });

      const publish = (signIn?: { readonly server: string; readonly ok: boolean; readonly error?: string }) =>
        Effect.flatMap(status, (next) =>
          hub.publish({ _tag: "share-servers", status: next, ...(signIn === undefined ? {} : { signIn }) }),
        );

      const resolve = (server?: string): Effect.Effect<string, AgentError> =>
        Effect.gen(function* () {
          if (server !== undefined) {
            const normalized = normalizeShareServer(server);
            if (normalized === undefined)
              return yield* Effect.fail(
                agentError("invalid", `"${server}" is not a share server URL (https://, or http:// on this machine)`),
              );
            return normalized;
          }
          const fallback = yield* defaultServer;
          if (fallback === undefined)
            return yield* Effect.fail(
              agentError(
                "invalid",
                "No share server is configured. Set one in Settings, pass --server, or set BALLAST_SHARE_SERVER.",
              ),
            );
          return fallback;
        });

      const forget = (server: string) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(stored);
          if (current.sessions[server] === undefined) return;
          const { [server]: _removed, ...sessions } = current.sessions;
          yield* save({ ...current, sessions }).pipe(Effect.ignore);
          yield* publish();
        });

      const storeSession = (server: string, session: Session) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(stored);
          yield* save({ ...current, sessions: { ...current.sessions, [server]: session } });
        });

      const refresh = (server: string, session: Session): Effect.Effect<Session | undefined, AgentError> =>
        Effect.gen(function* () {
          const tokens = yield* refreshCloudTokens({
            baseUrl: server,
            clientId: CLI_CLIENT_ID,
            refreshToken: session.refreshToken,
          }).pipe(Effect.mapError((error) => agentError("upstream", error.reason)));
          if (tokens === undefined) {
            yield* forget(server);
            return undefined;
          }
          const now = Date.now();
          const next: Session = {
            ...session,
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token,
            accessExpiresAt: now + tokens.expires_in * 1000,
            refreshExpiresAt: now + REFRESH_TOKEN_TTL_SECONDS * 1000,
            scopes: tokens.scope.split(/\s+/).filter((entry) => entry !== ""),
          };
          yield* storeSession(server, next);
          return next;
        });

      const pollSignIn = (input: {
        readonly server: string;
        readonly deviceCode: string;
        readonly intervalMs: number;
        readonly expiresAt: number;
      }): Effect.Effect<void> =>
        Effect.gen(function* () {
          const failed = (message: string) =>
            Effect.gen(function* () {
              yield* logs.write({ level: "warn", source: "agent", message: `sign-in to ${input.server} failed: ${message}` });
              yield* publish({ server: input.server, ok: false, error: message });
            });
          let intervalMs = input.intervalMs;
          while (Date.now() < input.expiresAt) {
            yield* Effect.sleep(intervalMs);
            const polled = yield* Effect.result(
              pollDeviceToken({ baseUrl: input.server, clientId: CLI_CLIENT_ID, deviceCode: input.deviceCode }),
            );
            if (polled._tag === "Failure") return yield* failed(polled.failure.reason);
            const result = polled.success;
            if (result._tag === "pending") continue;
            if (result._tag === "slow_down") {
              intervalMs += 5_000;
              continue;
            }
            if (result._tag === "failed") return yield* failed(result.message);
            const account = yield* Effect.result(
              fetchCloudAccount({ baseUrl: input.server, accessToken: result.tokens.access_token }),
            );
            if (account._tag === "Failure") return yield* failed(account.failure.reason);
            const now = Date.now();
            const stored = yield* Effect.result(storeSession(input.server, {
              accessToken: result.tokens.access_token,
              refreshToken: result.tokens.refresh_token,
              accessExpiresAt: now + result.tokens.expires_in * 1000,
              refreshExpiresAt: now + REFRESH_TOKEN_TTL_SECONDS * 1000,
              scopes: result.tokens.scope.split(/\s+/).filter((entry) => entry !== ""),
              user: {
                id: account.success.id,
                issuer: input.server,
                name: account.success.displayName,
                username: account.success.login,
              },
              signedInAt: now,
            }));
            if (stored._tag === "Failure") return yield* failed(stored.failure.message);
            const who = account.success.login || account.success.displayName || account.success.id;
            yield* logs.write({ level: "info", source: "agent", message: `signed in to ${input.server} as ${who}` });
            yield* publish({ server: input.server, ok: true });
            return;
          }
          yield* failed("The sign-in code expired; start again");
        });

      /** Follow a delegated cloud sign-in and report it as this server's result. */
      const watchCloudSignIn = (server: string, expiresAt: number): Effect.Effect<void> =>
        Effect.gen(function* () {
          while (Date.now() < expiresAt) {
            yield* Effect.sleep("1 second");
            const next = yield* cloud.status;
            if (next.state === "signed-in") {
              if ((yield* cloudShareSession(server)) !== undefined) {
                yield* publish({ server, ok: true });
                return;
              }
              continue;
            }
            if (next.state === "error") {
              yield* publish({ server, ok: false, error: next.error ?? "The cloud sign-in failed" });
              return;
            }
            if (next.state === "signed-out") {
              yield* publish({ server, ok: false, error: "The cloud sign-in was cancelled" });
              return;
            }
          }
          yield* publish({ server, ok: false, error: "The sign-in code expired; start again" });
        });

      const beginSignIn = (server?: string) =>
        Effect.gen(function* () {
          const target = yield* resolve(server);
          const previous = (yield* Ref.get(signInFibers)).get(target);
          if (previous !== undefined) yield* Fiber.interrupt(previous);
          // The cloud is this machine's one sign-in: sharing it reuses the
          // agent device grant rather than asking for a second code (0018).
          if (yield* isCloudServer(target)) {
            const started = yield* cloud.beginLogin(machineName());
            const fiber = yield* watchCloudSignIn(target, started.expiresAt).pipe(Effect.forkIn(scope));
            yield* Ref.update(signInFibers, (current) => new Map(current).set(target, fiber));
            return {
              server: target,
              userCode: started.userCode,
              verificationUri: started.verificationUri,
              ...(started.verificationUriComplete === undefined
                ? {}
                : { verificationUriComplete: started.verificationUriComplete }),
              expiresAt: started.expiresAt,
              interval: started.interval,
            };
          }
          const started = yield* beginDeviceAuthorization({
            baseUrl: target,
            clientId: CLI_CLIENT_ID,
            scope: SHARES_SCOPE + " " + OFFLINE_SCOPE,
            machineName: machineName(),
            platform: process.platform,
          }).pipe(Effect.mapError((error) => agentError("upstream", error.reason)));
          const expiresAt = Date.now() + started.expires_in * 1000;
          const fiber = yield* pollSignIn({
            server: target,
            deviceCode: started.device_code,
            intervalMs: started.interval * 1000,
            expiresAt,
          }).pipe(Effect.forkIn(scope));
          yield* Ref.update(signInFibers, (current) => new Map(current).set(target, fiber));
          return {
            server: target,
            userCode: started.user_code,
            verificationUri: started.verification_uri,
            verificationUriComplete: started.verification_uri_complete,
            expiresAt,
            interval: started.interval,
          };
        });

      const signOut = (server: string) =>
        Effect.gen(function* () {
          const target = yield* resolve(server);
          if (yield* isCloudServer(target)) {
            // One credential: signing out of the cloud also ends sharing.
            yield* cloud.signOut();
            yield* forget(target);
            yield* publish();
            return yield* status;
          }
          const session = (yield* Ref.get(stored)).sessions[target];
          if (session !== undefined)
            yield* revokeCloudToken({ baseUrl: target, token: session.refreshToken }).pipe(Effect.ignore);
          yield* forget(target);
          return yield* status;
        });

      const setDefault = (server?: string) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(stored);
          if (server === undefined) {
            const { defaultServer: _previous, ...rest } = current;
            yield* save(rest);
          } else {
            yield* save({ ...current, defaultServer: yield* resolve(server) });
          }
          yield* publish();
          return yield* status;
        });

      const call = <A>(
        server: string,
        schema: Schema.Codec<A, unknown>,
        method: "GET" | "POST",
        route: string,
        body?: unknown,
      ): Effect.Effect<A, AgentError> =>
        Effect.gen(function* () {
          if (yield* isCloudServer(server)) {
            let token = yield* cloud.accessToken;
            if (token === undefined || (yield* cloudShareSession(server)) === undefined)
              return yield* Effect.fail(
                agentError(
                  "unauthorized",
                  "Sign in to the cloud to publish projects (ballast cloud login)",
                ),
              );
            const first = yield* Effect.result(request(server, schema, method, route, body, token));
            if (first._tag === "Success") return first.success.value;
            if (first.failure.status !== 401) return yield* Effect.fail(withoutStatus(first.failure));
            if (!(yield* cloud.refreshAccessToken))
              return yield* Effect.fail(agentError("unauthorized", "Your cloud sign-in ended; sign in again"));
            token = yield* cloud.accessToken;
            if (token === undefined)
              return yield* Effect.fail(agentError("unauthorized", "Your cloud sign-in ended; sign in again"));
            return yield* request(server, schema, method, route, body, token).pipe(
              Effect.map((response) => response.value),
              Effect.mapError(withoutStatus),
            );
          }
          let session = (yield* Ref.get(stored)).sessions[server];
          if (session === undefined)
            return yield* Effect.fail(
              agentError("unauthorized", `Sign in to ${server} to publish projects (ballast shares login --server ${server})`),
            );
          if (session.accessExpiresAt - Date.now() <= ACCESS_MARGIN_MS) {
            const refreshed = yield* refresh(server, session);
            if (refreshed === undefined)
              return yield* Effect.fail(agentError("unauthorized", `Your session with ${server} ended; sign in again`));
            session = refreshed;
          }
          const first = yield* Effect.result(request(server, schema, method, route, body, session.accessToken));
          if (first._tag === "Success") return first.success.value;
          if (first.failure.status !== 401) return yield* Effect.fail(withoutStatus(first.failure));
          const refreshed = yield* refresh(server, session);
          if (refreshed === undefined)
            return yield* Effect.fail(agentError("unauthorized", `Your session with ${server} ended; sign in again`));
          return yield* request(server, schema, method, route, body, refreshed.accessToken).pipe(
            Effect.map((response) => response.value),
            Effect.mapError(withoutStatus),
          );
        });

      return ShareServers.of({
        status,
        resolve,
        beginSignIn,
        signOut,
        setDefault,
        fetchPublic: (server, schema, route) =>
          request(server, schema, "GET", route, undefined, undefined).pipe(
            Effect.map((response) => response.value),
            Effect.mapError(withoutStatus),
          ),
        isSignedIn: (server) =>
          Effect.gen(function* () {
            if (yield* isCloudServer(server)) return (yield* cloudShareSession(server)) !== undefined;
            return (yield* Ref.get(stored)).sessions[server] !== undefined;
          }),
        call,
      });
    }),
  );
