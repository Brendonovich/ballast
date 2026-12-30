import { Context, Effect, Layer, Schema } from "effect";
import * as Scope from "effect/Scope";
import { FetchHttpClient, HttpClient } from "effect/http";
import { Socket } from "effect/socket";

import { ballastResourceAnnotation } from "@ballast/core";
import {
  resourceRuntimeKey,
  type ResourceConnectContext,
  type ResourceDefinition,
  type RuntimeKey,
} from "@ballast/core";
import type { Runtime } from "@ballast/core";
import type { EventSubNotification, SubscriptionRequest } from "./eventsub/index.ts";
import {
  EventSubRegistrar,
  EventSubSubscriptionError,
  makeSocket,
} from "./eventsub/index.ts";
import { validateTwitchAccount, validateUserAccessToken } from "./authorization.ts";
import { make as makeHelix, type HelixClientService } from "./helix/client.ts";
import {
  makeClientCredentialsTokenProvider,
  TokenProvider,
  type TokenProviderService,
} from "./protocol/token.ts";

export const twitchAccountKind = "twitch.account";

export const DEFAULT_HELIX_URL = "https://api.twitch.tv/helix";

/**
 * Authentication mode, discriminated by `type`. Client credentials use the
 * app's client secret to obtain an app access token; accessToken uses whatever
 * user access token config supplies (directly or resolved from a credential
 * field reference such as `{credential:my-twitch.accessToken}`).
 */
export const TwitchAuthSchema: Schema.Union<readonly [Schema.Struct<{ readonly type: Schema.Literal<"clientCredentials">; readonly clientSecret: Schema.String; readonly tokenUrl: Schema.optional<Schema.String>; }>, Schema.Struct<{ readonly type: Schema.Literal<"accessToken">; readonly accessToken: Schema.String; }>]> = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("clientCredentials"),
    clientSecret: Schema.String,
    /** Overridable for a mock server; defaults to https://id.twitch.tv/oauth2/token. */
    tokenUrl: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("accessToken"),
    accessToken: Schema.String,
  }),
]);

export type TwitchAuthConfig = Schema.Schema.Type<typeof TwitchAuthSchema>;

export const TwitchConfigSchema: Schema.Struct<{ readonly clientId: Schema.optional<Schema.String>; readonly userId: Schema.optional<Schema.String>; readonly auth: Schema.Union<readonly [Schema.Struct<{ readonly type: Schema.Literal<"clientCredentials">; readonly clientSecret: Schema.String; readonly tokenUrl: Schema.optional<Schema.String>; }>, Schema.Struct<{ readonly type: Schema.Literal<"accessToken">; readonly accessToken: Schema.String; }>]>; readonly helixUrl: Schema.optional<Schema.String>; readonly eventSubUrl: Schema.optional<Schema.String>; readonly validateUrl: Schema.optional<Schema.String>; }> = Schema.Struct({
  /** Twitch application client id; required for clientCredentials, optional with accessToken (resolved from the token if omitted). */
  clientId: Schema.optional(Schema.String),
  /** Twitch user id this account represents; required for clientCredentials, optional with accessToken (resolved from the token if omitted). */
  userId: Schema.optional(Schema.String),
  auth: TwitchAuthSchema,
  /** Overridable for a mock server; defaults to https://api.twitch.tv/helix. */
  helixUrl: Schema.optional(Schema.String),
  /** Overridable for a mock server; defaults to wss://eventsub.wss.twitch.tv/ws. */
  eventSubUrl: Schema.optional(Schema.String),
  /** Overridable for a mock server; defaults to https://id.twitch.tv/oauth2/validate. */
  validateUrl: Schema.optional(Schema.String),
});

export type TwitchConfig = Schema.Schema.Type<typeof TwitchConfigSchema>;

export interface TwitchAccountCapability {
  readonly clientId: string;
  readonly helix: HelixClientService;
  /** This account's configured Twitch user id. */
  readonly getUserId: Effect.Effect<string>;
  /**
   * Register an EventSub subscription and run the handler for matching
   * notifications. The returned effect runs until interrupted.
   */
  readonly subscribe: (
    request: SubscriptionRequest,
    handler: (notification: EventSubNotification) => Effect.Effect<void, any, Runtime>,
  ) => Effect.Effect<void, any, Runtime>;
}

const requireConfigString = (
  value: string | undefined,
  field: string,
  mode: string,
): Effect.Effect<string, Error> =>
  value === undefined
    ? Effect.fail(new Error(`Twitch ${mode} auth requires ${field} in config`))
    : Effect.succeed(value);

export const connectTwitchAccount = (
  config: TwitchConfig,
  context: ResourceConnectContext,
): Effect.Effect<TwitchAccountCapability, unknown, Scope.Scope> =>
  Effect.gen(function* () {
    const resourceScope = yield* Scope.Scope;

    const httpContext = yield* Layer.build(FetchHttpClient.layer);
    const httpClient = Context.get(httpContext, HttpClient.HttpClient);
    const auth = config.auth;
    let clientId: string;
    let userId: string;
    let tokenProvider: TokenProviderService;

    if (auth.type === "clientCredentials") {
      clientId = yield* requireConfigString(config.clientId, "clientId", auth.type);
      userId = yield* requireConfigString(config.userId, "userId", auth.type);
      tokenProvider = yield* makeClientCredentialsTokenProvider({
        clientId,
        clientSecret: auth.clientSecret,
        ...(auth.tokenUrl === undefined ? {} : { tokenUrl: auth.tokenUrl }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
    } else {
      // The Twitch package only consumes the access token config supplies; any
      // OAuth flow or credential refresh happens above/outside this package.
      let resolvedClientId = config.clientId;
      let resolvedUserId = config.userId;
      if (resolvedClientId === undefined || resolvedUserId === undefined) {
        const validated = yield* validateUserAccessToken(
          config,
          httpClient,
          auth.accessToken,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new Error(`Twitch authorization failed for "${context.id}": ${cause.message}`),
          ),
        );
        resolvedClientId ??= validated.clientId;
        resolvedUserId ??= validated.userId;
      }
      clientId = resolvedClientId;
      userId = resolvedUserId;
      tokenProvider = {
        getToken: Effect.succeed({
          accessToken: auth.accessToken,
          clientId,
        }),
        refresh: undefined,
      };
    }
    const helix = yield* makeHelix({
      baseUrl: config.helixUrl ?? DEFAULT_HELIX_URL,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(TokenProvider, tokenProvider),
    );

    const socketContext = yield* Layer.build(Socket.layerWebSocketConstructorGlobal);
    const webSocketConstructor = Context.get(socketContext, Socket.WebSocketConstructor);

    const registrar = EventSubRegistrar.of({
      create: (sessionId, request) =>
        helix
          .createEventSubSubscription({
            type: request.type,
            version: String(request.version),
            condition: request.condition,
            transport: { method: "websocket", session_id: sessionId },
          })
          .pipe(
            Effect.mapError(
              (cause) => new EventSubSubscriptionError({ reason: cause.message }),
            ),
            Effect.asVoid,
          ),
    });

    const getSocket = yield* Effect.cached(
      makeSocket({
        ...(config.eventSubUrl === undefined ? {} : { url: config.eventSubUrl }),
        subscriptions: [],
        onStatus: (status, detail) => context.reportStatus(status, detail),
      }).pipe(
        // EventSub socket lifecycle logs belong to the Twitch account resource,
        // even though the socket is started from a subscription producer.
        Effect.annotateLogs({ [ballastResourceAnnotation]: context.id }),
        Effect.provideService(Scope.Scope, resourceScope),
        Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
        Effect.provideService(EventSubRegistrar, registrar),
      ),
    );

    const getUserId = Effect.succeed(userId);

    return {
      clientId,
      helix,
      getUserId,
      subscribe: (request, handler) =>
        Effect.gen(function* () {
          const socket = yield* getSocket;
          yield* socket.run(request, handler);
        }),
    };
  });

const connect = (
  config: TwitchConfig,
  context: ResourceConnectContext,
): Effect.Effect<TwitchAccountCapability, unknown, Scope.Scope> =>
  connectTwitchAccount(config, context);

export const makeTwitchAccountResource = (
  connectAccount: (
    config: TwitchConfig,
    context: ResourceConnectContext,
  ) => Effect.Effect<TwitchAccountCapability, unknown, Scope.Scope> = connect,
  validateAccount: (
    config: TwitchConfig,
    requirements: ReadonlyArray<unknown>,
  ) => Effect.Effect<void, unknown> = validateTwitchAccount,
): ResourceDefinition<TwitchConfig, TwitchAccountCapability> => ({
  kind: twitchAccountKind,
  config: TwitchConfigSchema,
  validate: validateAccount,
  connect: connectAccount,
});

export const twitchAccountResource: ResourceDefinition<TwitchConfig, TwitchAccountCapability> = makeTwitchAccountResource();

export const twitchAccountResourceKey = (id: string): RuntimeKey<TwitchAccountCapability> =>
  resourceRuntimeKey<TwitchAccountCapability>(id);
