import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Data from "effect/Data";
import { WebSocket } from "ws";
import {
  AccountResponse,
  ApiErrorBody,
  DEVICE_GRANT_TYPE,
  DeviceAuthorizationResponse,
  HelixResponse,
  ListConnectionsResponse,
  OAUTH_DEVICE_AUTHORIZATION_PATH,
  OAUTH_REVOKE_PATH,
  OAUTH_TOKEN_PATH,
  OAuthErrorResponse,
  OAuthTokenResponse,
  REFRESH_GRANT_TYPE,
  ReconcileSubscriptionsResponse,
  RelayServerMessage,
  TwitchAuthorizeResponse,
  TwitchTokenResponse,
  encodeRelayClientMessage,
} from "@ballast/cloud-protocol";
import type {
  HelixRequest as CloudHelixRequest,
  HelixResponse as CloudHelixResponse,
  RelayServerMessage as RelayMessage,
  TwitchConnection,
} from "@ballast/cloud-protocol";

export * from "./session.ts";
export * from "./fs.ts";

/** Any failure talking to the Ballast cloud API or relay. */
export class CloudClientError extends Data.TaggedError("CloudClientError")<{
  readonly reason: string;
  readonly tag?: string;
  readonly status?: number;
  readonly missingScopes?: ReadonlyArray<string>;
}> {
  override get message() {
    return this.reason;
  }
}

/**
 * One EventSub-style subscription the cloud should keep alive. Structurally
 * compatible with an integration's own spec type; the cloud protocol owns the
 * wire shape, not the integration.
 */
export interface CloudSubscriptionSpec {
  readonly type: string;
  readonly version: number;
  readonly condition: Readonly<Record<string, string>>;
  readonly onStale: "drop" | "deliver";
  readonly maxAgeMs: number;
}

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const missingScopesFrom = (details: unknown): ReadonlyArray<string> | undefined => {
  const parsed = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.Struct({ missing: Schema.Array(Schema.String) }))(details),
  );
  return parsed?.missing;
};

const apiError = (status: number, body: unknown): CloudClientError => {
  const parsed = Option.getOrUndefined(Schema.decodeUnknownOption(ApiErrorBody)(body));
  if (parsed === undefined) {
    return new CloudClientError({
      reason: "Ballast cloud request failed (" + status + ")",
      status,
    });
  }
  const missing = parsed.error.tag === "missing_scopes"
    ? missingScopesFrom(parsed.error.details)
    : undefined;
  return new CloudClientError({
    reason: parsed.error.message,
    tag: parsed.error.tag,
    status,
    ...(missing === undefined ? {} : { missingScopes: missing }),
  });
};

/** Where the current cloud access token comes from; refreshed on demand. */
export interface CloudTokenSource {
  readonly accessToken: Effect.Effect<string | undefined>;
  /** Force a refresh; true when a new access token is available. */
  readonly refresh: Effect.Effect<boolean>;
}

export interface CloudApiOptions {
  readonly baseUrl: string;
  readonly tokens: CloudTokenSource;
}

export interface CloudApi {
  readonly baseUrl: string;
  readonly listConnections: Effect.Effect<ReadonlyArray<TwitchConnection>, CloudClientError>;
  /** A Twitch OAuth URL bound to this machine's account. */
  readonly authorizeTwitch: (
    scopes: ReadonlyArray<string>,
  ) => Effect.Effect<Schema.Schema.Type<typeof TwitchAuthorizeResponse>, CloudClientError>;
  readonly getToken: (connectionId: string) => Effect.Effect<
    Schema.Schema.Type<typeof TwitchTokenResponse>,
    CloudClientError
  >;
  readonly reconcile: (
    connectionId: string,
    specs: ReadonlyArray<CloudSubscriptionSpec>,
    owner?: string,
  ) => Effect.Effect<void, CloudClientError>;
  readonly helix: (
    request: CloudHelixRequest,
  ) => Effect.Effect<CloudHelixResponse, CloudClientError>;
}

const readJson = (response: Response): Effect.Effect<unknown, CloudClientError> =>
  Effect.tryPromise({
    try: async () => {
      const text = await response.text();
      return text.trim().length === 0 ? undefined : JSON.parse(text);
    },
    catch: (cause) =>
      new CloudClientError({
        reason: "Ballast cloud returned invalid JSON: " + errorMessage(cause),
        status: response.status,
      }),
  });

const transportError = (reason: string, status?: number) =>
  new CloudClientError({ reason, ...(status === undefined ? {} : { status }) });

/** Start a device sign-in (RFC 8628) with the cloud's authorization server. */
export const beginDeviceAuthorization = (options: {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly scope: string;
  readonly machineName?: string;
  readonly platform?: string;
  readonly machineKey?: string;
}): Effect.Effect<DeviceAuthorizationResponse, CloudClientError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(options.baseUrl.replace(/\/$/, "") + OAUTH_DEVICE_AUTHORIZATION_PATH, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            client_id: options.clientId,
            scope: options.scope,
            ...(options.machineName === undefined ? {} : { machine_name: options.machineName }),
            ...(options.platform === undefined ? {} : { platform: options.platform }),
            ...(options.machineKey === undefined ? {} : { machine_key: options.machineKey }),
          }),
          signal: AbortSignal.timeout(20_000),
        }),
      catch: (cause) => transportError("Could not reach the Ballast cloud: " + errorMessage(cause)),
    });
    const json = yield* readJson(response);
    if (!response.ok) {
      const parsed = Option.getOrUndefined(Schema.decodeUnknownOption(ApiErrorBody)(json));
      return yield* Effect.fail(
        transportError(parsed?.error.message ?? "The cloud refused the sign-in (" + response.status + ")", response.status),
      );
    }
    return yield* Schema.decodeUnknownEffect(DeviceAuthorizationResponse)(json).pipe(
      Effect.mapError(() => transportError("The cloud returned an invalid device authorization")),
    );
  });

export type DeviceTokenPoll =
  | { readonly _tag: "tokens"; readonly tokens: OAuthTokenResponse }
  | { readonly _tag: "pending" }
  | { readonly _tag: "slow_down" }
  | { readonly _tag: "failed"; readonly message: string };

/** Poll the token endpoint while a person approves the code. */
export const pollDeviceToken = (options: {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly deviceCode: string;
}): Effect.Effect<DeviceTokenPoll, CloudClientError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(options.baseUrl.replace(/\/$/, "") + OAUTH_TOKEN_PATH, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({
            grant_type: DEVICE_GRANT_TYPE,
            device_code: options.deviceCode,
            client_id: options.clientId,
          }).toString(),
          signal: AbortSignal.timeout(20_000),
        }),
      catch: (cause) => transportError("Could not reach the Ballast cloud: " + errorMessage(cause)),
    });
    const json = yield* readJson(response);
    if (response.ok) {
      const tokens = yield* Schema.decodeUnknownEffect(OAuthTokenResponse)(json).pipe(
        Effect.mapError(() => transportError("The cloud returned an invalid token response")),
      );
      return { _tag: "tokens", tokens } as const;
    }
    const error = Option.getOrUndefined(Schema.decodeUnknownOption(OAuthErrorResponse)(json));
    if (error?.error === "authorization_pending") return { _tag: "pending" } as const;
    if (error?.error === "slow_down") return { _tag: "slow_down" } as const;
    return {
      _tag: "failed",
      message: error?.error_description ?? error?.error ?? "The sign-in failed (" + response.status + ")",
    } as const;
  });

/** Rotate a refresh token. Undefined means it is no longer valid. */
export const refreshCloudTokens = (options: {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly refreshToken: string;
}): Effect.Effect<OAuthTokenResponse | undefined, CloudClientError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(options.baseUrl.replace(/\/$/, "") + OAUTH_TOKEN_PATH, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({
            grant_type: REFRESH_GRANT_TYPE,
            refresh_token: options.refreshToken,
            client_id: options.clientId,
          }).toString(),
          signal: AbortSignal.timeout(20_000),
        }),
      catch: (cause) => transportError("Could not reach the Ballast cloud: " + errorMessage(cause)),
    });
    if (!response.ok) return undefined;
    const json = yield* readJson(response);
    return yield* Schema.decodeUnknownEffect(OAuthTokenResponse)(json).pipe(
      Effect.mapError(() => transportError("The cloud returned an invalid token response")),
    );
  });

export const revokeCloudToken = (options: {
  readonly baseUrl: string;
  readonly token: string;
}): Effect.Effect<void> =>
  Effect.tryPromise({
    try: () =>
      fetch(options.baseUrl.replace(/\/$/, "") + OAUTH_REVOKE_PATH, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: options.token }).toString(),
        signal: AbortSignal.timeout(10_000),
      }),
    catch: () => undefined,
  }).pipe(Effect.ignore);

export const fetchCloudAccount = (options: {
  readonly baseUrl: string;
  readonly accessToken: string;
}): Effect.Effect<AccountResponse, CloudClientError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(options.baseUrl.replace(/\/$/, "") + "/api/account", {
          headers: { authorization: "Bearer " + options.accessToken, accept: "application/json" },
          signal: AbortSignal.timeout(20_000),
        }),
      catch: (cause) => transportError("Could not reach the Ballast cloud: " + errorMessage(cause)),
    });
    const json = yield* readJson(response);
    if (!response.ok) return yield* Effect.fail(transportError("The cloud rejected the access token", response.status));
    return yield* Schema.decodeUnknownEffect(AccountResponse)(json).pipe(
      Effect.mapError(() => transportError("The cloud returned an invalid account")),
    );
  });

/**
 * Typed JSON client for the cloud gateway. The MVP routes are plain HTTP
 * (decision 0002); the relay is a separate WebSocket.
 */
export const makeCloudApi = (options: CloudApiOptions): CloudApi => {
  const baseUrl = options.baseUrl.replace(/\/$/, "");

  const attempt = (
    method: "GET" | "POST",
    path: string,
    body: unknown,
  ): Effect.Effect<unknown, CloudClientError> =>
    Effect.gen(function* () {
      const token = yield* options.tokens.accessToken;
      if (token === undefined)
        return yield* Effect.fail(
          new CloudClientError({ reason: "This machine is not signed in to the Ballast cloud" }),
        );
      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(baseUrl + path, {
            method,
            headers: {
              authorization: "Bearer " + token,
              accept: "application/json",
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        catch: (cause) =>
          new CloudClientError({
            reason: "Could not reach the Ballast cloud: " + errorMessage(cause),
          }),
      });
      const json = yield* readJson(response);
      if (!response.ok) return yield* apiError(response.status, json);
      return json;
    });

  const call = (
    method: "GET" | "POST",
    path: string,
    body: unknown,
  ): Effect.Effect<unknown, CloudClientError> =>
    Effect.gen(function* () {
      const first = yield* Effect.result(attempt(method, path, body));
      if (first._tag === "Success") return first.success;
      // A token can expire between refresh ticks; refresh once and retry.
      if (first.failure.status !== 401) return yield* Effect.fail(first.failure);
      const refreshed = yield* options.tokens.refresh;
      if (!refreshed) return yield* Effect.fail(first.failure);
      return yield* attempt(method, path, body);
    });

  const decode = <A>(schema: Schema.Codec<A, unknown, never, never>, value: unknown): A =>
    Schema.decodeUnknownSync(schema)(value);

  return {
    baseUrl,
    listConnections: call("GET", "/api/connections", undefined).pipe(
      Effect.map((value) => decode(ListConnectionsResponse, value).connections),
    ),
    authorizeTwitch: (scopes) =>
      call("POST", "/api/twitch/authorize", { scopes }).pipe(
        Effect.map((value) => decode(TwitchAuthorizeResponse, value)),
      ),
    getToken: (connectionId) =>
      call("POST", "/api/tokens/twitch", { connectionId }).pipe(
        Effect.map((value) => decode(TwitchTokenResponse, value)),
      ),
    reconcile: (connectionId, specs, owner) =>
      call("POST", "/api/twitch/subscriptions/reconcile", {
        connectionId,
        subscriptions: specs,
        ...(owner === undefined ? {} : { owner }),
      }).pipe(
        Effect.map((value) => {
          decode(ReconcileSubscriptionsResponse, value);
        }),
      ),
    helix: (request) =>
      call("POST", "/api/twitch/helix", request).pipe(
        Effect.map((value) => decode(HelixResponse, value)),
      ),
  };
};

const backoffMs = (attempt: number): number =>
  Math.min(1000 * 2 ** Math.min(attempt, 5), 30_000);

const relayUrl = (baseUrl: string, machineId: string): string => {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/relay/" + encodeURIComponent(machineId);
  return url.toString();
};

export interface CloudRelay {
  readonly ready: Effect.Effect<void>;
  /**
   * Register a listener for relay messages. The relay buffers events until at
   * least one listener exists, so a hello/replay on connect cannot be acked
   * before a transport has seen it.
   */
  readonly listen: (
    listener: (message: RelayMessage) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export interface CloudRelayOptions {
  readonly baseUrl: string;
  readonly machineId: string;
  readonly tokens: CloudTokenSource;
}

/**
 * One WebSocket per machine (not per Twitch account). Both the cloud gateway
 * and the relay Durable Object replace existing sockets for the same machine,
 * so opening one per connection would make accounts fight.
 */
export const startCloudRelay = (
  options: CloudRelayOptions,
): Effect.Effect<CloudRelay, never, Scope.Scope> =>
  Effect.gen(function* () {
    const relayScope = yield* Scope.Scope;
    const url = relayUrl(options.baseUrl, options.machineId);
    const ready = yield* Deferred.make<void>();
    const lines = yield* Queue.unbounded<string>();
    const current = yield* Ref.make<WebSocket | undefined>(undefined);
    const listeners = new Set<(message: RelayMessage) => Effect.Effect<void>>();
    const pending = yield* Ref.make<ReadonlyArray<RelayMessage>>([]);
    const seen = yield* Ref.make<{
      readonly ids: HashSet.HashSet<string>;
      readonly order: ReadonlyArray<string>;
    }>({ ids: HashSet.empty(), order: [] });

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const socket = yield* Ref.get(current);
        socket?.close();
      }),
    );

    const send = (value: { readonly _tag: "ack"; readonly seqs: ReadonlyArray<number> }) =>
      Effect.gen(function* () {
        const socket = yield* Ref.get(current);
        if (socket !== undefined && socket.readyState === WebSocket.OPEN) {
          socket.send(encodeRelayClientMessage(value));
        }
      });

    const deliver = (message: RelayMessage): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (message._tag === "event") {
          // At-least-once relay: a reconnect can replay an event that was
          // published but not acked yet. Drop it and ack the replay.
          const eventId = message.envelope.id;
          const first = yield* Ref.modify(seen, (state) => {
            if (HashSet.has(state.ids, eventId)) return [false, state] as const;
            const order = [...state.order, eventId];
            if (order.length <= 2048) {
              return [true, { ids: HashSet.add(state.ids, eventId), order }] as const;
            }
            const oldest = order[0];
            const rest = order.slice(1);
            return [
              true,
              {
                ids: HashSet.add(
                  oldest === undefined ? state.ids : HashSet.remove(state.ids, oldest),
                  eventId,
                ),
                order: rest,
              },
            ] as const;
          });
          if (!first) {
            yield* send({ _tag: "ack", seqs: [message.seq] });
            return;
          }
        }
        if (listeners.size === 0) {
          yield* Ref.update(pending, (items) => [...items, message]);
          return;
        }
        for (const listener of [...listeners]) yield* listener(message);
        if (message._tag === "event" || message._tag === "webhook_delivery") {
          yield* send({ _tag: "ack", seqs: [message.seq] });
        }
      });

    const handle = (line: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const message = yield* Effect.try({
          try: () => Schema.decodeUnknownSync(Schema.fromJsonString(RelayServerMessage))(line),
          catch: (cause) => errorMessage(cause),
        }).pipe(
          Effect.catch((reason) =>
            Effect.logWarning("[twitch:cloud] ignoring invalid relay message", reason).pipe(
              Effect.as(undefined),
            ),
          ),
        );
        if (message === undefined) return;

        if (message._tag === "hello") {
          console.log(
            "[twitch:cloud] relay connected (machine " +
              message.machineId +
              ", pending " +
              message.pending +
              ")",
          );
          yield* Deferred.done(ready, Exit.void);
          return;
        }
        if (message._tag === "ping") {
          const socket = yield* Ref.get(current);
          if (socket !== undefined && socket.readyState === WebSocket.OPEN) {
            socket.send(encodeRelayClientMessage({ _tag: "pong", at: message.at }));
          }
          return;
        }
        if (message._tag === "subscription_revoked") {
          console.log(
            "[twitch:cloud] subscription revoked (" +
              message.subscriptionType +
              " for " +
              message.connectionId +
              ")",
          );
        } else if (message._tag === "event") {
          console.log("[twitch:cloud] event " + message.envelope.topic);
        } else if (message._tag === "webhook_delivery") {
          console.log(
            "[twitch:cloud] webhook delivery " + message.delivery.hookId,
          );
        }
        yield* deliver(message);
      });

    yield* Stream.fromQueue(lines).pipe(
      Stream.runForEach(handle),
      Effect.forkScoped,
    );

    yield* Effect.gen(function* () {
      let attempt = 0;
      while (true) {
        const token = yield* options.tokens.accessToken;
        if (token === undefined) {
          const delay = backoffMs(attempt);
          attempt += 1;
          yield* Effect.sleep(delay);
          continue;
        }
        const socket = new WebSocket(url, {
          headers: { authorization: "Bearer " + token },
        });
        yield* Ref.set(current, socket);
        const closed = yield* Deferred.make<void>();

        socket.on("open", () => {
          attempt = 0;
        });
        socket.on("message", (data) => {
          Queue.offerUnsafe(lines, String(data));
        });
        socket.on("error", (cause) => {
          console.log("[twitch:cloud] relay error: " + cause.message);
        });
        socket.on("close", (code, reason) => {
          console.log(
            "[twitch:cloud] relay closed (" +
              code +
              (reason.length === 0 ? "" : " " + reason.toString()) +
              ")",
          );
          Deferred.doneUnsafe(closed, Exit.void);
        });

        yield* Deferred.await(closed);
        yield* Ref.set(current, undefined);
        const delay = backoffMs(attempt);
        attempt += 1;
        console.log("[twitch:cloud] relay reconnecting in " + delay + "ms");
        yield* Effect.sleep(delay);
      }
    }).pipe(Effect.provideService(Scope.Scope, relayScope), Effect.forkScoped);

    const listen = (
      listener: (message: RelayMessage) => Effect.Effect<void>,
    ): Effect.Effect<void, never, Scope.Scope> =>
      Effect.gen(function* () {
        listeners.add(listener);
        const queued = yield* Ref.get(pending);
        yield* Ref.set(pending, []);
        for (const message of queued) {
          yield* listener(message);
          if (message._tag === "event") yield* send({ _tag: "ack", seqs: [message.seq] });
        }
        return yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            listeners.delete(listener);
          }),
        );
      });

    return { ready: Deferred.await(ready), listen };
  });

