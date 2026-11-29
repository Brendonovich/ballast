import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  type OAuthTokenResponse,
} from "@ballast/cloud-protocol";
import { Clock, Effect, Option } from "effect";

import type { CloudConfigService } from "../config.ts";
import { unauthorized } from "../errors.ts";
import { bearerToken } from "../http.ts";
import type { HttpRequest } from "../http.ts";
import { hashMachineToken, randomToken } from "../secrets.ts";
import type { CloudStoreService, OAuthTokenRow } from "../store.ts";

/** Who an access token speaks for. */
export interface TokenPrincipal {
  readonly clientId: string;
  readonly accountId: string;
  readonly machineId: string | null;
  readonly scopes: ReadonlyArray<string>;
}

const accessPrefix = "blst_a_";
const refreshPrefix = "blst_r_";

const hash = (config: CloudConfigService, token: string) =>
  Effect.promise(() => hashMachineToken(config.tokenPepper, token));

const expired = (row: OAuthTokenRow, now: number): boolean => row.expiresAt <= now;

export interface OAuthTokensService {
  /** Mint an access/refresh pair; `familyId` rotates an existing family. */
  readonly issue: (input: {
    readonly clientId: string;
    readonly accountId: string;
    readonly machineId: string | null;
    readonly scopes: ReadonlyArray<string>;
    readonly familyId?: string;
  }) => Effect.Effect<OAuthTokenResponse>;
  /** Resolve a bearer token to its principal; undefined when invalid. */
  readonly authenticate: (token: string) => Effect.Effect<TokenPrincipal | undefined>;
  /** Resolve an HTTP bearer; fails with 401 when invalid. */
  readonly authenticateRequest: (
    request: HttpRequest,
    scope?: string,
  ) => Effect.Effect<TokenPrincipal, ReturnType<typeof unauthorized>>;
  /** Rotate a refresh token; undefined means invalid and the family is revoked. */
  readonly refresh: (token: string) => Effect.Effect<OAuthTokenResponse | undefined>;
  /** Revoke the family a token belongs to (sign-out). */
  readonly revoke: (token: string) => Effect.Effect<void>;
}

export const makeOAuthTokens = (deps: {
  readonly config: CloudConfigService;
  readonly store: CloudStoreService;
}): OAuthTokensService => {
  const { config, store } = deps;

  const insert = (input: {
    readonly kind: "access" | "refresh";
    readonly token: string;
    readonly familyId: string;
    readonly clientId: string;
    readonly accountId: string;
    readonly machineId: string | null;
    readonly scopes: ReadonlyArray<string>;
    readonly now: number;
    readonly ttlSeconds: number;
  }) =>
    Effect.gen(function* () {
      yield* store.insertOAuthToken({
        id: crypto.randomUUID(),
        kind: input.kind,
        tokenHash: yield* hash(config, input.token),
        familyId: input.familyId,
        clientId: input.clientId,
        accountId: input.accountId,
        machineId: input.machineId,
        scopes: input.scopes,
        createdAt: input.now,
        expiresAt: input.now + input.ttlSeconds * 1000,
        lastUsedAt: null,
        revokedAt: null,
      });
    });

  const issue: OAuthTokensService["issue"] = (input) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const familyId = input.familyId ?? crypto.randomUUID();
      const accessToken = accessPrefix + randomToken(32);
      const refreshToken = refreshPrefix + randomToken(32);
      yield* insert({
        kind: "access",
        token: accessToken,
        familyId,
        clientId: input.clientId,
        accountId: input.accountId,
        machineId: input.machineId,
        scopes: input.scopes,
        now,
        ttlSeconds: ACCESS_TOKEN_TTL_SECONDS,
      });
      yield* insert({
        kind: "refresh",
        token: refreshToken,
        familyId,
        clientId: input.clientId,
        accountId: input.accountId,
        machineId: input.machineId,
        scopes: input.scopes,
        now,
        ttlSeconds: REFRESH_TOKEN_TTL_SECONDS,
      });
      return {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        scope: input.scopes.join(" "),
        ...(input.machineId === null ? {} : { machine_id: input.machineId }),
      };
    });

  const authenticate: OAuthTokensService["authenticate"] = (token) =>
    Effect.gen(function* () {
      const row = yield* store.findOAuthTokenByHash(yield* hash(config, token));
      if (Option.isNone(row)) return undefined;
      const value = row.value;
      const now = yield* Clock.currentTimeMillis;
      if (value.kind !== "access" || value.revokedAt !== null || expired(value, now)) return undefined;
      yield* store.touchOAuthToken(value.id, now);
      if (value.machineId !== null) yield* store.touchMachine(value.machineId, now);
      return {
        clientId: value.clientId,
        accountId: value.accountId,
        machineId: value.machineId,
        scopes: value.scopes,
      };
    });

  const authenticateRequest: OAuthTokensService["authenticateRequest"] = (request, scope) =>
    Effect.gen(function* () {
      const token = bearerToken(request);
      if (token === undefined) return yield* unauthorized();
      const principal = yield* authenticate(token);
      if (principal === undefined) return yield* unauthorized();
      if (scope !== undefined && !principal.scopes.includes(scope))
        return yield* unauthorized("This token does not grant " + scope);
      return principal;
    });

  const refresh: OAuthTokensService["refresh"] = (token) =>
    Effect.gen(function* () {
      const row = yield* store.findOAuthTokenByHash(yield* hash(config, token));
      if (Option.isNone(row)) return undefined;
      const value = row.value;
      const now = yield* Clock.currentTimeMillis;
      // Reuse of a rotated token is a leak signal: kill the whole family.
      if (value.revokedAt !== null) {
        yield* store.revokeOAuthTokenFamily(value.familyId, now);
        return undefined;
      }
      if (value.kind !== "refresh" || expired(value, now)) return undefined;
      yield* store.revokeOAuthToken(value.id, now);
      return yield* issue({
        clientId: value.clientId,
        accountId: value.accountId,
        machineId: value.machineId,
        scopes: value.scopes,
        familyId: value.familyId,
      });
    });

  const revoke: OAuthTokensService["revoke"] = (token) =>
    Effect.gen(function* () {
      const row = yield* store.findOAuthTokenByHash(yield* hash(config, token));
      if (Option.isNone(row)) return;
      yield* store.revokeOAuthTokenFamily(row.value.familyId, yield* Clock.currentTimeMillis);
    });

  return { issue, authenticate, authenticateRequest, refresh, revoke };
};
