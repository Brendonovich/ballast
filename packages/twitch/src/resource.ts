import { Context, Effect, Layer, Schema } from "effect";
import * as Scope from "effect/Scope";
import { FetchHttpClient, HttpClient } from "effect/http";
import { Socket } from "effect/socket";

import { ballastResourceAnnotation } from "@ballast/core";
import {
  resourceRuntimeKey,
  type ResourceConnectContext,
  type ResourceDefinition,
} from "@ballast/core";
import type { Runtime } from "@ballast/core";
import type { EventSubNotification, SubscriptionRequest } from "./eventsub/index.ts";
import {
  EventSubRegistrar,
  EventSubSubscriptionError,
  makeSocket,
} from "./eventsub/index.ts";
import { validateTwitchAccount } from "./authorization.ts";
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
 * app's client secret to obtain an app access token; accessToken uses a
 * pre-obtained user token with the scopes the script uses (required for
 * user-scoped Helix calls and EventSub WebSocket subscriptions).
 */
export const TwitchAuthSchema = Schema.Union([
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

export const TwitchConfigSchema = Schema.Struct({
  /** Twitch application client id. */
  clientId: Schema.String,
  /** Twitch user id this account represents; used to check granted scopes. */
  userId: Schema.String,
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

const connect = (
  config: TwitchConfig,
  context: ResourceConnectContext,
): Effect.Effect<TwitchAccountCapability, never, Scope.Scope> =>
  Effect.gen(function* () {
    const resourceScope = yield* Scope.Scope;

    const httpContext = yield* Layer.build(FetchHttpClient.layer);
    const httpClient = Context.get(httpContext, HttpClient.HttpClient);
    const auth = config.auth;
    const tokenProvider: TokenProviderService =
      auth.type === "clientCredentials"
        ? yield* makeClientCredentialsTokenProvider({
            clientId: config.clientId,
            clientSecret: auth.clientSecret,
            ...(auth.tokenUrl === undefined ? {} : { tokenUrl: auth.tokenUrl }),
          }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))
        : {
            getToken: Effect.succeed({
              accessToken: auth.accessToken,
              clientId: config.clientId,
            }),
            refresh: undefined,
          };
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

    const getUserId = Effect.succeed(config.userId);

    return {
      clientId: config.clientId,
      helix,
      getUserId,
      subscribe: (request, handler) =>
        Effect.gen(function* () {
          const socket = yield* getSocket;
          yield* socket.run(request, handler);
        }),
    };
  });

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

export const twitchAccountResource = makeTwitchAccountResource();

export const twitchAccountResourceKey = (id: string) =>
  resourceRuntimeKey<TwitchAccountCapability>(id);
