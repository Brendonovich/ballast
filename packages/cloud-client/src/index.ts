import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Data from "effect/Data";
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
  TwitchAuthorizeResponse,
  TwitchTokenResponse,
} from "@ballast/cloud-protocol";
import type {
  HelixRequest as CloudHelixRequest,
  HelixResponse as CloudHelixResponse,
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

export * from "./cursors.ts";
export * from "./relay.ts";
