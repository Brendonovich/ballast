import { Context, Effect, Layer, Schema } from "effect";
import * as Scope from "effect/Scope";
import { FetchHttpClient, HttpClient } from "effect/http";
import { Socket } from "effect/socket";

import type {
  EventSubConnectionStatus,
  EventSubNotification,
  EventSubSocketError,
  SubscriptionRequest,
} from "./eventsub/index.ts";
import {
  EventSubRegistrar,
  EventSubSubscriptionError,
  makeSocket,
} from "./eventsub/index.ts";
import { validateUserAccessToken } from "./authorization.ts";
import { make as makeHelix, type HelixClientService } from "./helix/client.ts";
import {
  makeClientCredentialsTokenProvider,
  TokenProvider,
  type TokenProviderService,
} from "./protocol/token.ts";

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
  /** This account's configured Twitch user id. */
  readonly userId: string;
  readonly helix: HelixClientService;
  /**
   * Register an EventSub subscription and run the handler for matching
   * notifications. The returned effect runs until interrupted.
   */
  readonly subscribe: <E, R>(
    request: SubscriptionRequest,
    handler: (notification: EventSubNotification) => Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, E | EventSubSocketError, R>;
}

export interface TwitchConnectionOptions {
  /** Resource id used for error messages and log annotations. */
  readonly id: string;
  readonly onStatus?: (status: EventSubConnectionStatus, detail?: string) => void;
  /** Extra log annotations applied to the EventSub socket lifecycle. */
  readonly logAnnotations?: Readonly<Record<string, string>>;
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
  options: TwitchConnectionOptions,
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
              new Error(`Twitch authorization failed for "${options.id}": ${cause.message}`),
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
        onStatus: (status, detail) => {
          options.onStatus?.(status, detail);
        },
      }).pipe(
        // EventSub socket lifecycle logs belong to the Twitch account resource,
        // even though the socket is started from a subscription producer.
        Effect.annotateLogs(options.logAnnotations ?? {}),
        Effect.provideService(Scope.Scope, resourceScope),
        Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
        Effect.provideService(EventSubRegistrar, registrar),
      ),
    );

    return {
      clientId,
      userId,
      helix,
      subscribe: (request, handler) =>
        Effect.gen(function* () {
          const socket = yield* getSocket;
          yield* socket.run(request, handler);
        }),
    };
  });
