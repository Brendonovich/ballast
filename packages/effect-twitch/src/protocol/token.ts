import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

/** The credential pair every Twitch Helix request needs. */
export interface HelixToken {
  readonly accessToken: string;
  readonly clientId: string;
}

export class TokenProviderError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "TokenProviderError";
    this.reason = reason;
  }
}

export interface TokenProviderService {
  readonly getToken: Effect.Effect<HelixToken, TokenProviderError>;
  /**
   * Obtain a new access token after Twitch rejects the current one with 401.
   * Local own-app mode points this at the OAuth refresh flow; a proxy-backed
   * cloud client can leave it undefined and let the proxy refresh.
   */
  readonly refresh: Effect.Effect<HelixToken, TokenProviderError> | undefined;
}

/**
 * Access-token source for the Helix executor. Keeping this a service lets the
 * same request definitions run against a local token store, the cloud vault,
 * or a test double.
 */
const TokenProviderBase: Context.ServiceClass<TokenProvider, "Twitch/TokenProvider", TokenProviderService> = Context.Service<TokenProvider, TokenProviderService>()(
  "Twitch/TokenProvider",
);
export class TokenProvider extends TokenProviderBase {}

export const staticTokenProvider = (token: HelixToken): Layer.Layer<TokenProvider> =>
  Layer.succeed(TokenProvider, {
    getToken: Effect.succeed(token),
    refresh: undefined,
  });

export const makeTokenProvider = (options: {
  readonly getToken: Effect.Effect<HelixToken, TokenProviderError>;
  readonly refresh?: Effect.Effect<HelixToken, TokenProviderError>;
}): Layer.Layer<TokenProvider> =>
  Layer.succeed(TokenProvider, {
    getToken: options.getToken,
    refresh: options.refresh,
  });

export const DEFAULT_TOKEN_URL = "https://id.twitch.tv/oauth2/token";

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  expires_in: Schema.Number,
});

const TokenErrorResponse = Schema.Struct({
  message: Schema.optional(Schema.String),
  error_description: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});

const tokenErrorReason = (body: unknown, status: number): string => {
  const parsed = Schema.decodeUnknownOption(TokenErrorResponse)(body);
  if (parsed._tag === "Some") {
    const reason =
      parsed.value.error_description ?? parsed.value.message ?? parsed.value.error;
    if (reason !== undefined && reason.length > 0) return reason;
  }
  return `Twitch token endpoint returned ${status}`;
};

/**
 * App access token via the OAuth client-credentials grant. Requires only the
 * app's client id and secret; no browser or user authorization.
 */
export const makeClientCredentialsTokenProvider = (options: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly tokenUrl?: string;
}): Effect.Effect<TokenProviderService, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const tokenUrl = options.tokenUrl ?? DEFAULT_TOKEN_URL;
    const current = yield* Ref.make<
      { readonly token: HelixToken; readonly expiresAt: number } | undefined
    >(undefined);

    const fetchToken: Effect.Effect<
      { readonly token: HelixToken; readonly expiresAt: number },
      TokenProviderError
    > = Effect.gen(function* () {
      const request = HttpClientRequest.post(tokenUrl).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
        HttpClientRequest.bodyUrlParams({
          client_id: options.clientId,
          client_secret: options.clientSecret,
          grant_type: "client_credentials",
        }),
      );
      const response = yield* http.execute(request).pipe(
        Effect.mapError(
          (cause) =>
            new TokenProviderError("Could not reach the Twitch token endpoint: " + cause.message),
        ),
      );
      const body = yield* response.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.fail(
          new TokenProviderError(tokenErrorReason(body, response.status)),
        );
      }
      const decoded = yield* Schema.decodeUnknownEffect(TokenResponse)(body).pipe(
        Effect.mapError(
          (cause) =>
            new TokenProviderError(
              "Twitch returned an invalid token response: " + cause.message,
            ),
        ),
      );
      return {
        token: { accessToken: decoded.access_token, clientId: options.clientId },
        expiresAt: Date.now() + decoded.expires_in * 1000,
      };
    });

    const refresh: Effect.Effect<HelixToken, TokenProviderError> = Effect.gen(function* () {
      const next = yield* fetchToken;
      yield* Ref.set(current, next);
      return next.token;
    });

    const getToken: Effect.Effect<HelixToken, TokenProviderError> = Effect.gen(function* () {
      const cached = yield* Ref.get(current);
      if (cached !== undefined && cached.expiresAt - 60_000 > Date.now()) {
        return cached.token;
      }
      return yield* refresh;
    });

    return { getToken, refresh };
  });
