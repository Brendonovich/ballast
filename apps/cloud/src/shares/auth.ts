import {
  PAIRING_CLAIM_PATH,
  PAIRING_LOGIN_PATH,
  SHARE_AUTH_CALLBACK_PATH,
  SHARE_AUTH_LOGIN_PATH,
  SHARE_AUTH_LOGOUT_PATH,
  SHARE_AUTH_ME_PATH,
  SHARE_AUTH_TOKEN_PATH,
  PairingClaimRequest,
  ShareAuthTokenRequest,
  type PairingClaimResponse,
  type ShareAuthMeResponse,
  type ShareAuthTokenResponse,
  type ShareUser,
} from "@ballast/cloud-protocol";
import { Clock, Effect, Option, Result, Schema } from "effect";

import type { CloudConfigService } from "../config.ts";
import { HttpError, badRequest, internalError, unauthorized } from "../errors.ts";
import { bearerToken, clientIp, decodeJson, escapeHtml, html, json, redirect } from "../http.ts";
import type { HttpRequest, HttpResponse } from "../http.ts";
import { SealedSecret, hashMachineToken, randomToken, type TokenVaultService } from "../secrets.ts";
import type {
  AccountRow,
  AccountSessionRow,
  AuthPurpose,
  CloudStoreService,
} from "../store.ts";
import { SignInTransaction, publicJwk, type ClientSigningKey, type IdentityProviderService } from "./oidc.ts";

/** Path of the client ID metadata document this server can sign in with. */
export const SHARE_AUTH_CLIENT_METADATA_PATH = "/api/shares/auth/client.json";

const SIGN_IN_TTL_MS = 15 * 60_000;
const CODE_TTL_MS = 2 * 60_000;
/** Sessions not used for this long stop working and are pruned. */
export const SHARE_SESSION_IDLE_MS = 90 * 24 * 60 * 60_000;
const TOUCH_INTERVAL_MS = 60_000;
const SIGN_INS_PER_WINDOW = 30;
const SIGN_IN_WINDOW_MS = 15 * 60_000;
/** Pairing claims allowed per client IP in one window. */
export const PAIRING_CLAIM_LIMIT = 10;
const deviceNameLimit = 80;
const machineNameLimit = 100;

/** Who a server bearer token belongs to. */
export interface AuthPrincipal {
  readonly session: AccountSessionRow;
  readonly account: AccountRow;
}

export interface BrowserAuthDeps {
  readonly config: CloudConfigService;
  readonly store: CloudStoreService;
  readonly vault: TokenVaultService;
  readonly provider: IdentityProviderService;
  readonly enforceRateLimit: (
    bucket: string,
    limit: number,
    windowMs: number,
    now: number,
  ) => Effect.Effect<void, HttpError>;
}

/** The sealed state between a login URL and the issuer's callback. */
const PendingSignIn = Schema.Struct({
  transaction: SignInTransaction,
  /** The agent's loopback redirect, its state and its S256 challenge. */
  redirectUri: Schema.String,
  agentState: Schema.String,
  codeChallenge: Schema.String,
  purpose: Schema.Literals(["share", "pairing"]),
  machineName: Schema.NullOr(Schema.String),
  platform: Schema.NullOr(Schema.String),
});
type PendingSignIn = typeof PendingSignIn.Type;
const PendingJson = Schema.fromJsonString(PendingSignIn);
const SealedJson = Schema.fromJsonString(SealedSecret);

const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Codes go back to the agent on this machine only: plain-http loopback
 * (any port, RFC 8252 §7.3). Anything else would be an open redirect.
 */
const loopbackRedirect = (value: string | null): URL | undefined => {
  if (value === null) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && loopbackHosts.has(url.hostname) && url.username === "" &&
      url.password === "" && url.hash === ""
      ? url
      : undefined;
  } catch {
    return undefined;
  }
};

const base64UrlPattern = (min: number, max: number) => new RegExp("^[A-Za-z0-9._~-]{" + min + "," + max + "}$");
const statePattern = base64UrlPattern(8, 256);
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
const verifierPattern = base64UrlPattern(43, 128);

const s256 = async (verifier: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

const page = (title: string, body: string): HttpResponse =>
  html(
    200,
    `<!doctype html><html><head><meta charset="utf-8"><title>Ballast</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 34rem; margin: 4rem auto; line-height: 1.5">
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(body)}</p>
</body></html>`,
  );

const displayLogin = (row: AccountRow): string => row.username || row.id;
const displayName = (row: AccountRow): string => row.name || row.username || row.id;

export const shareUserOf = (row: AccountRow, issuer: string): ShareUser => ({
  id: row.id,
  issuer,
  name: row.name,
  username: row.username,
});

/**
 * Browser sign-in for shares and machine pairing (decisions 0014, 0015).
 * Both purposes run the same OIDC code flow and loopback handoff; the
 * redeemed code becomes either a person session or a machine credential.
 */
export const makeBrowserAuth = (deps: BrowserAuthDeps) => {
  const { config, store, vault, provider } = deps;
  const callbackUri = config.publicOrigin + SHARE_AUTH_CALLBACK_PATH;

  const seal = (pending: PendingSignIn) =>
    vault.seal(Schema.encodeSync(PendingJson)(pending)).pipe(
      Effect.map((sealed) => Schema.encodeSync(SealedJson)(sealed)),
      Effect.mapError(() => internalError("The sign-in could not be stored")),
    );

  const open = (payload: string) =>
    Effect.gen(function* () {
      const sealed = yield* Schema.decodeUnknownEffect(SealedJson)(payload);
      const plaintext = yield* vault.open(sealed);
      return yield* Schema.decodeUnknownEffect(PendingJson)(plaintext);
    }).pipe(Effect.mapError(() => internalError("The stored sign-in could not be read")));

  const backToAgent = (pending: PendingSignIn, params: Record<string, string>): HttpResponse => {
    const target = new URL(pending.redirectUri);
    for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
    target.searchParams.set("state", pending.agentState);
    return redirect(target.href);
  };

  const login = (
    request: HttpRequest,
    url: URL,
    purpose: AuthPurpose,
  ) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* deps.enforceRateLimit(
        "auth-sign-in:" + purpose + ":" + clientIp(request),
        SIGN_INS_PER_WINDOW,
        SIGN_IN_WINDOW_MS,
        now,
      );
      const redirectUri = loopbackRedirect(url.searchParams.get("redirect_uri"));
      if (redirectUri === undefined)
        return yield* badRequest("redirect_uri must be an http://127.0.0.1, localhost or [::1] URL");
      const agentState = url.searchParams.get("state") ?? "";
      if (!statePattern.test(agentState)) return yield* badRequest("state is missing or malformed");
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      if (url.searchParams.get("code_challenge_method") !== "S256" || !challengePattern.test(codeChallenge))
        return yield* badRequest("An S256 code_challenge is required");
      const machineName = purpose === "pairing" ? url.searchParams.get("machine_name") : null;
      if (machineName !== null && machineName.length > machineNameLimit)
        return yield* badRequest("machine_name is too long");
      const started = yield* provider.start({ redirectUri: callbackUri });
      yield* store.pruneAuth(now, now - SHARE_SESSION_IDLE_MS);
      yield* store.insertAuthSignIn({
        state: started.transaction.state,
        purpose,
        payload: yield* seal({
          transaction: started.transaction,
          redirectUri: redirectUri.href,
          agentState,
          codeChallenge,
          purpose,
          machineName: machineName === null || machineName.trim() === "" ? null : machineName.trim(),
          platform: purpose === "pairing" ? url.searchParams.get("platform") : null,
        }),
        createdAt: now,
        expiresAt: now + SIGN_IN_TTL_MS,
      });
      return redirect(started.url);
    });

  const callback = (url: URL) =>
    Effect.gen(function* () {
      const state = url.searchParams.get("state");
      const now = yield* Clock.currentTimeMillis;
      const stored = state === null ? Option.none() : yield* store.takeAuthSignIn(state, now);
      if (Option.isNone(stored))
        return page("Sign-in expired", "This sign-in link has expired or was already used. Start again from Ballast.");
      const pending = yield* open(stored.value.payload);
      if (pending.purpose !== stored.value.purpose)
        return page("Sign-in expired", "This sign-in link is invalid. Start again from Ballast.");
      const error = url.searchParams.get("error");
      if (error !== null) return backToAgent(pending, { error });
      const finished = yield* Effect.result(
        provider.finish({ callbackUrl: url, redirectUri: callbackUri, transaction: pending.transaction }),
      );
      // The agent is waiting on its loopback redirect; tell it rather than strand the browser.
      if (Result.isFailure(finished))
        return backToAgent(pending, { error: "server_error", error_description: finished.failure.message });
      const identity = finished.success;
      const accountId = "usr_" + randomToken(12);
      const account = yield* store.upsertIdentityAccount({
        account: {
          id: accountId,
          // The subject is stable; display copies may change on every sign-in.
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
      const code = randomToken(32);
      yield* store.insertAuthCode({
        codeHash: yield* Effect.promise(() => hashMachineToken(config.tokenPepper, code)),
        purpose: pending.purpose,
        accountId: account.id,
        issuer: identity.issuer,
        codeChallenge: pending.codeChallenge,
        redirectUri: pending.redirectUri,
        machineName: pending.machineName,
        platform: pending.platform,
        createdAt: now,
        expiresAt: now + CODE_TTL_MS,
      });
      return backToAgent(pending, { code });
    });

  const redeem = (code: { readonly codeHash: string; readonly purpose: AuthPurpose }, verifier: string) =>
    Effect.gen(function* () {
      const invalid = new HttpError({
        status: 400,
        tag: "invalid_request",
        message: "The sign-in code is invalid or has expired; sign in again",
      });
      if (!verifierPattern.test(verifier)) return yield* invalid;
      const now = yield* Clock.currentTimeMillis;
      const stored = yield* store.takeAuthCode(code.codeHash, now);
      if (Option.isNone(stored) || stored.value.purpose !== code.purpose) return yield* invalid;
      if ((yield* Effect.promise(() => s256(verifier))) !== stored.value.codeChallenge)
        return yield* invalid;
      return stored.value;
    });

  const token = (request: HttpRequest) =>
    Effect.gen(function* () {
      const body = yield* decodeJson(ShareAuthTokenRequest, request.body);
      const hash = yield* Effect.promise(() => hashMachineToken(config.tokenPepper, body.code));
      const code = yield* redeem({ codeHash: hash, purpose: "share" }, body.codeVerifier);
      const user = yield* store.findAccount(code.accountId);
      if (Option.isNone(user))
        return yield* badRequest("The sign-in code belongs to an account that no longer exists");
      const now = yield* Clock.currentTimeMillis;
      const sessionToken = "blst_s_" + randomToken(32);
      yield* store.insertAccountSession({
        id: "ses_" + randomToken(12),
        accountId: user.value.id,
        issuer: code.issuer,
        tokenHash: yield* Effect.promise(() => hashMachineToken(config.tokenPepper, sessionToken)),
        deviceName: body.deviceName?.trim().slice(0, deviceNameLimit) || "Ballast",
        createdAt: now,
        lastUsedAt: now,
      });
      return json(200, {
        token: sessionToken,
        user: shareUserOf(user.value, code.issuer),
      } satisfies ShareAuthTokenResponse);
    });

  const claimPairing = (request: HttpRequest) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* deps.enforceRateLimit(
        "pairing-claim:" + clientIp(request),
        PAIRING_CLAIM_LIMIT,
        SIGN_IN_WINDOW_MS,
        now,
      );
      const body = yield* decodeJson(PairingClaimRequest, request.body);
      const hash = yield* Effect.promise(() => hashMachineToken(config.tokenPepper, body.code));
      const code = yield* redeem({ codeHash: hash, purpose: "pairing" }, body.codeVerifier);
      const account = yield* store.findAccount(code.accountId);
      if (Option.isNone(account)) return yield* badRequest("The pairing code's account no longer exists");
      const machineId = "m_" + randomToken(18);
      const machineToken = "blst_m_" + randomToken(32);
      const name = (body.machineName ?? code.machineName ?? "")
        .trim()
        .slice(0, machineNameLimit) || "Ballast machine";
      yield* store.insertMachine({
        id: machineId,
        accountId: account.value.id,
        name,
        tokenHash: yield* Effect.promise(() => hashMachineToken(config.tokenPepper, machineToken)),
        createdAt: now,
        lastSeenAt: now,
      });
      return json(200, {
        machineId,
        machineToken,
        account: {
          id: account.value.id,
          login: displayLogin(account.value),
          displayName: displayName(account.value),
        },
      } satisfies PairingClaimResponse);
    });

  const authenticate = (request: HttpRequest): Effect.Effect<AuthPrincipal, HttpError> =>
    Effect.gen(function* () {
      const signIn = unauthorized("Sign in to this share server first");
      const value = bearerToken(request);
      if (value === undefined || !value.startsWith("blst_s_")) return yield* signIn;
      const hash = yield* Effect.promise(() => hashMachineToken(config.tokenPepper, value));
      const session = yield* store.findAccountSessionByTokenHash(hash);
      const now = yield* Clock.currentTimeMillis;
      if (Option.isNone(session) || session.value.lastUsedAt < now - SHARE_SESSION_IDLE_MS) return yield* signIn;
      const account = yield* store.findAccount(session.value.accountId);
      if (Option.isNone(account)) return yield* signIn;
      if (now - session.value.lastUsedAt > TOUCH_INTERVAL_MS)
        yield* store.touchAccountSession(session.value.id, now);
      return { session: session.value, account: account.value };
    });

  /** Undefined when the path is not a sign-in route. */
  const route = (request: HttpRequest, url: URL): Effect.Effect<HttpResponse, HttpError> | undefined => {
    const path = url.pathname;
    const method = request.method;
    if (method === "GET" && path === SHARE_AUTH_LOGIN_PATH) return login(request, url, "share");
    if (method === "GET" && path === PAIRING_LOGIN_PATH) return login(request, url, "pairing");
    if (method === "GET" && path === SHARE_AUTH_CALLBACK_PATH) return callback(url);
    if (method === "POST" && path === SHARE_AUTH_TOKEN_PATH) return token(request);
    if (method === "POST" && path === PAIRING_CLAIM_PATH) return claimPairing(request);
    if (method === "GET" && path === SHARE_AUTH_ME_PATH)
      return Effect.map(authenticate(request), (principal) =>
        json(200, {
          user: shareUserOf(principal.account, principal.session.issuer),
        } satisfies ShareAuthMeResponse),
      );
    if (method === "POST" && path === SHARE_AUTH_LOGOUT_PATH)
      return Effect.gen(function* () {
        const principal = yield* authenticate(request);
        yield* store.deleteAccountSession(principal.session.id);
        return json(200, { ok: true });
      });
    if (method === "GET" && path === SHARE_AUTH_CLIENT_METADATA_PATH) {
      const key = config.shareSignIn.signingKey;
      return key === undefined
        ? undefined
        : Effect.succeed(
            json(200, shareClientMetadata(config.publicOrigin, key), { "cache-control": "public, max-age=300" }),
          );
    }
    return undefined;
  };

  return { route, authenticate };
};

/** A client ID metadata document for this server, for issuers that accept one as `client_id`. */
export const shareClientMetadata = (origin: string, signingKey: ClientSigningKey) => ({
  client_id: origin + SHARE_AUTH_CLIENT_METADATA_PATH,
  client_name: "Ballast",
  application_type: "web",
  redirect_uris: [origin + SHARE_AUTH_CALLBACK_PATH],
  grant_types: ["authorization_code"],
  response_types: ["code"],
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_signing_alg: "ES256",
  id_token_signed_response_alg: "ES256",
  jwks: { keys: [publicJwk(signingKey)] },
});
