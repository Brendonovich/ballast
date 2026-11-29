import {
  CLIENT_SCOPES,
  DEVICE_GRANT_TYPE,
  MACHINE_SCOPE,
  OAUTH_AS_METADATA_PATH,
  OAUTH_CLIENT_METADATA_PATH,
  OAUTH_DEVICE_AUTHORIZATION_PATH,
  OAUTH_DEVICE_CALLBACK_PATH,
  OAUTH_DEVICE_LOGIN_PATH,
  OAUTH_DEVICE_PAGE_PATH,
  OAUTH_REVOKE_PATH,
  OAUTH_TOKEN_PATH,
  OFFLINE_SCOPE,
  REFRESH_GRANT_TYPE,
  SHARES_SCOPE,
  DeviceAuthorizationRequest,
} from "@ballast/cloud-protocol";
import { Clock, Effect, Option, Schema } from "effect";

import type { CloudConfigService } from "../config.ts";
import { HttpError, badRequest, internalError } from "../errors.ts";
import { clientIp, escapeHtml, html, json, redirect } from "../http.ts";
import type { HttpRequest, HttpResponse } from "../http.ts";
import { hashMachineToken, randomToken, type TokenVaultService } from "../secrets.ts";
import type { CloudStoreService } from "../store.ts";
import { SignInTransaction, publicJwk, type ClientSigningKey, type IdentityProviderService } from "../shares/oidc.ts";
import type { DeviceAuthService } from "./device.ts";
import type { OAuthTokensService } from "./tokens.ts";

const DEVICE_LIMIT = 20;
const DEVICE_WINDOW_MS = 15 * 60_000;
const TOKEN_LIMIT = 900;
const TOKEN_WINDOW_MS = 15 * 60_000;
const LOGIN_LIMIT = 60;
const LOGIN_WINDOW_MS = 15 * 60_000;
const machineNameLimit = 100;

export interface OAuthRoutesDeps {
  readonly config: CloudConfigService;
  readonly store: CloudStoreService;
  readonly vault: TokenVaultService;
  readonly provider: IdentityProviderService;
  readonly tokens: OAuthTokensService;
  readonly devices: DeviceAuthService;
  readonly enforceRateLimit: (
    bucket: string,
    limit: number,
    windowMs: number,
    now: number,
  ) => Effect.Effect<void, HttpError>;
}

const oauthError = (status: number, error: string, description?: string): HttpResponse =>
  json(status, {
    error,
    ...(description === undefined ? {} : { error_description: description }),
  });

const pageStyle =
  "body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1.5rem;line-height:1.6;color:#222}" +
  "input{font:inherit;font-size:1.4rem;letter-spacing:.12em;padding:.6rem .8rem;width:11rem;text-transform:uppercase}" +
  "button{font:inherit;padding:.6rem 1.1rem;margin-left:.5rem;cursor:pointer}" +
  "code{background:#f2f2f2;padding:.15rem .35rem;border-radius:.25rem}";

const page = (title: string, body: string): HttpResponse =>
  html(
    200,
    "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
      "<title>Ballast</title><style>" +
      pageStyle +
      "</style></head><body><h1>" +
      escapeHtml(title) +
      "</h1>" +
      body +
      "</body></html>",
  );

const deviceForm = (action: string, userCode: string | null, error: string | null): HttpResponse =>
  page(
    "Sign in to Ballast",
    (error === null ? "" : "<p style=\"color:#b00\">" + escapeHtml(error) + "</p>") +
      "<p>Enter the code shown by Ballast on the machine you are signing in.</p>" +
      "<form method=\"get\" action=\"" + escapeHtml(action) + "\">" +
      "<input name=\"user_code\" autocomplete=\"one-time-code\" autocapitalize=\"characters\" spellcheck=\"false\" value=\"" +
      escapeHtml(userCode ?? "") +
      "\" autofocus><button type=\"submit\">Continue</button></form>",
  );

const parseForm = (request: HttpRequest): URLSearchParams =>
  new URLSearchParams(new TextDecoder().decode(request.body));

const readJsonOrForm = <A, I>(
  request: HttpRequest,
  schema: Schema.Codec<A, I>,
): Effect.Effect<A, HttpError> =>
  Effect.gen(function* () {
    const text = new TextDecoder().decode(request.body).trim();
    if (text.startsWith("{")) {
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
        Effect.mapError((cause) => badRequest("Invalid JSON request body", String(cause))),
      );
    }
    const value = Object.fromEntries(new URLSearchParams(text).entries());
    return yield* Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.mapError((cause) => badRequest("Invalid request body", String(cause))),
    );
  });

const scopesFor = (clientId: string, requested: string | undefined): ReadonlyArray<string> | undefined => {
  const allowed = CLIENT_SCOPES[clientId];
  if (allowed === undefined) return undefined;
  const requestedList =
    requested === undefined || requested.trim() === ""
      ? allowed.filter((scope) => scope !== OFFLINE_SCOPE)
      : requested.split(/\s+/).filter((scope) => scope !== "");
  if (requestedList.length === 0) return undefined;
  const unique = [...new Set(requestedList)];
  if (!unique.every((scope) => allowed.includes(scope))) return undefined;
  return unique.includes(OFFLINE_SCOPE) ? unique : [...unique, OFFLINE_SCOPE];
};

/** Client ID metadata document for Anomaly, used as this server's client id. */
export const oauthClientMetadata = (origin: string, signingKey: ClientSigningKey) => ({
  client_id: origin + OAUTH_CLIENT_METADATA_PATH,
  client_name: "Ballast",
  application_type: "web",
  redirect_uris: [origin + OAUTH_DEVICE_CALLBACK_PATH],
  grant_types: ["authorization_code"],
  response_types: ["code"],
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_signing_alg: "ES256",
  id_token_signed_response_alg: "ES256",
  jwks: { keys: [publicJwk(signingKey)] },
});

const DeviceSignIn = Schema.Struct({
  transaction: SignInTransaction,
  userCode: Schema.String,
});
const DeviceSignInJson = Schema.fromJsonString(DeviceSignIn);

const SealedJson = Schema.Struct({ ciphertext: Schema.String, iv: Schema.String });

export interface OAuthRoutes {
  readonly route: (
    request: HttpRequest,
    url: URL,
  ) => Effect.Effect<HttpResponse, HttpError> | undefined;
}

export const makeOAuthRoutes = (deps: OAuthRoutesDeps): OAuthRoutes => {
  const { config, store, vault, provider, tokens, devices } = deps;
  const origin = config.publicOrigin;
  const hash = (value: string) => Effect.promise(() => hashMachineToken(config.tokenPepper, value));

  const beginDevice = (request: HttpRequest) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* deps.enforceRateLimit("oauth-device:" + clientIp(request), DEVICE_LIMIT, DEVICE_WINDOW_MS, now);
      yield* devices.prune;
      const input = yield* readJsonOrForm(request, DeviceAuthorizationRequest);
      const scopes = scopesFor(input.client_id, input.scope);
      if (scopes === undefined) return oauthError(400, "invalid_client", "Unknown client or scope");
      const machineName = (input.machine_name ?? "Machine").trim().slice(0, machineNameLimit) || "Machine";
      const started = yield* devices.begin({
        clientId: input.client_id,
        scopes,
        machineName,
        platform: input.platform ?? null,
        machineKey: input.machine_key ?? randomToken(16),
      });
      return json(200, {
        device_code: started.deviceCode,
        user_code: started.userCode,
        verification_uri: origin + OAUTH_DEVICE_PAGE_PATH,
        verification_uri_complete: origin + OAUTH_DEVICE_PAGE_PATH + "?user_code=" + encodeURIComponent(started.userCode),
        expires_in: started.expiresIn,
        interval: started.interval,
      });
    });

  const token = (request: HttpRequest) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* deps.enforceRateLimit("oauth-token:" + clientIp(request), TOKEN_LIMIT, TOKEN_WINDOW_MS, now);
      const form = parseForm(request);
      const grant = form.get("grant_type");

      if (grant === DEVICE_GRANT_TYPE) {
        const deviceCode = form.get("device_code") ?? "";
        if (deviceCode === "") return oauthError(400, "invalid_request", "device_code is required");
        const result = yield* devices.poll({ clientId: form.get("client_id") ?? "", deviceCode });
        switch (result._tag) {
          case "tokens":
            return json(200, result.response);
          case "pending":
            return oauthError(400, "authorization_pending", "The user has not approved this code yet");
          case "slow_down":
            return oauthError(400, "slow_down", "Poll less often");
          case "access_denied":
            return oauthError(400, "access_denied", "The sign-in was denied");
          case "expired_token":
            return oauthError(400, "expired_token", "This code expired; start again from Ballast");
          default:
            return oauthError(400, "invalid_grant", "Unknown device code");
        }
      }

      if (grant === REFRESH_GRANT_TYPE) {
        const refreshToken = form.get("refresh_token") ?? "";
        if (refreshToken === "") return oauthError(400, "invalid_request", "refresh_token is required");
        const refreshed = yield* tokens.refresh(refreshToken);
        if (refreshed === undefined)
          return oauthError(400, "invalid_grant", "The refresh token is invalid or was already used");
        return json(200, refreshed);
      }

      return oauthError(400, "unsupported_grant_type", "Supported grants are device_code and refresh_token");
    });

  const revoke = (request: HttpRequest) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* deps.enforceRateLimit("oauth-revoke:" + clientIp(request), LOGIN_LIMIT, LOGIN_WINDOW_MS, now);
      const value = parseForm(request).get("token") ?? "";
      if (value === "") return oauthError(400, "invalid_request", "token is required");
      yield* tokens.revoke(value);
      return html(200, "");
    });

  const devicePage = (url: URL): HttpResponse => {
    const userCode = url.searchParams.get("user_code");
    if (userCode === null || userCode.trim() === "") return deviceForm(OAUTH_DEVICE_LOGIN_PATH, null, null);
    return redirect(OAUTH_DEVICE_LOGIN_PATH + "?user_code=" + encodeURIComponent(userCode));
  };

  const deviceLogin = (request: HttpRequest, url: URL) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* deps.enforceRateLimit("oauth-login:" + clientIp(request), LOGIN_LIMIT, LOGIN_WINDOW_MS, now);
      const userCode = url.searchParams.get("user_code") ?? "";
      const normalized = userCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
      const row = yield* store.findDeviceAuthorizationByUserCodeHash(yield* hash(normalized));
      if (Option.isNone(row) || row.value.status !== "pending" || row.value.expiresAt <= now)
        return deviceForm(OAUTH_DEVICE_LOGIN_PATH, userCode, "That code is unknown or has expired. Start again from Ballast.");
      const started = yield* provider.start({ redirectUri: origin + OAUTH_DEVICE_CALLBACK_PATH });
      yield* store.insertAuthSignIn({
        state: started.transaction.state,
        purpose: "device",
        payload: yield* vault
          .seal(Schema.encodeSync(DeviceSignInJson)({ transaction: started.transaction, userCode: normalized }))
          .pipe(
            Effect.map((sealed) => JSON.stringify(Schema.encodeSync(SealedJson)(sealed))),
            Effect.mapError(() => internalError("The sign-in could not be stored")),
          ),
        createdAt: now,
        expiresAt: now + 15 * 60_000,
      });
      return redirect(started.url);
    });

  const deviceCallback = (url: URL) =>
    Effect.gen(function* () {
      const state = url.searchParams.get("state");
      const now = yield* Clock.currentTimeMillis;
      if (state === null) return page("Sign-in expired", "<p>This sign-in link is invalid. Start again from Ballast.</p>");
      const stored = yield* store.takeAuthSignIn(state, now);
      if (Option.isNone(stored))
        return page("Sign-in expired", "<p>This link expired or was already used. Start again from Ballast.</p>");
      const pending = yield* vault
        .open(Schema.decodeUnknownSync(SealedJson)(JSON.parse(stored.value.payload)))
        .pipe(
          Effect.flatMap((plaintext) => Schema.decodeUnknownEffect(DeviceSignInJson)(plaintext)),
          Effect.mapError(() => internalError("The stored sign-in could not be read")),
        );
      const error = url.searchParams.get("error");
      if (error !== null)
        return page("Sign-in cancelled", "<p>You can close this tab and start again from Ballast.</p>");
      const finished = yield* Effect.result(
        provider.finish({
          callbackUrl: url,
          redirectUri: origin + OAUTH_DEVICE_CALLBACK_PATH,
          transaction: pending.transaction,
        }),
      );
      if (finished._tag === "Failure")
        return page("Sign-in failed", "<p>The identity provider could not complete the sign-in. Start again from Ballast.</p>");
      const identity = finished.success;
      const accountId = "usr_" + randomToken(12);
      const account = yield* store.upsertIdentityAccount({
        account: {
          id: accountId,
          username: identity.username ?? identity.subject,
          name: identity.name ?? identity.username ?? identity.subject,
          createdAt: now,
          updatedAt: now,
        },
        identity: {
          accountId,
          issuer: identity.issuer,
          subject: identity.subject,
          createdAt: now,
          updatedAt: now,
        },
      });
      const approved = yield* devices.approve({ userCode: pending.userCode, accountId: account.id });
      if (!approved.ok)
        return page("Code expired", "<p>That code expired before it was approved. Start again from Ballast.</p>");
      return page(
        approved.machine === null ? "Signed in" : "Machine signed in",
        (approved.machine === null
          ? "<p>Signed in as <strong>@"
          : "<p><strong>" + escapeHtml(approved.machine.name) + "</strong> is now signed in as <strong>@") +
          escapeHtml(account.username) +
          "</strong>.</p><p>You can close this tab and return to Ballast.</p>",
      );
    });

  const metadata = () =>
    json(200, {
      issuer: origin,
      device_authorization_endpoint: origin + OAUTH_DEVICE_AUTHORIZATION_PATH,
      token_endpoint: origin + OAUTH_TOKEN_PATH,
      revocation_endpoint: origin + OAUTH_REVOKE_PATH,
      grant_types_supported: [DEVICE_GRANT_TYPE, REFRESH_GRANT_TYPE],
      response_types_supported: [],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [MACHINE_SCOPE, SHARES_SCOPE, OFFLINE_SCOPE],
    });

  const clientMetadata = () => {
    const key = config.signIn.signingKey;
    if (key === undefined) return undefined;
    return json(200, oauthClientMetadata(origin, key), { "cache-control": "public, max-age=300" });
  };

  const route: OAuthRoutes["route"] = (request, url) => {
    const path = url.pathname;
    if (request.method === "GET" && path === OAUTH_AS_METADATA_PATH) return Effect.succeed(metadata());
    if (request.method === "GET" && path === OAUTH_CLIENT_METADATA_PATH)
      return Effect.succeed(clientMetadata() ?? html(404, "Not found"));
    if (request.method === "POST" && path === OAUTH_DEVICE_AUTHORIZATION_PATH) return beginDevice(request);
    if (request.method === "POST" && path === OAUTH_TOKEN_PATH) return token(request);
    if (request.method === "POST" && path === OAUTH_REVOKE_PATH) return revoke(request);
    if (request.method === "GET" && path === OAUTH_DEVICE_PAGE_PATH) return Effect.succeed(devicePage(url));
    if (request.method === "GET" && path === OAUTH_DEVICE_LOGIN_PATH) return deviceLogin(request, url);
    if (request.method === "GET" && path === OAUTH_DEVICE_CALLBACK_PATH) return deviceCallback(url);
    return undefined;
  };

  return { route };
};
