import { EventSub, Protocol } from "@ballast/module-twitch";
import { EventSub as TwitchEventSub } from "@brendonovich/alchemy-twitch";
import {
  HelixRequest,
  MACHINE_SCOPE,
  OAUTH_ACCOUNT_PATH,
  OAUTH_CLIENT_METADATA_PATH,
  SHARES_SCOPE,
  ReconcileSubscriptionsRequest,
  RegisterHooksRequest,
  TwitchAuthorizeRequest,
  UnregisterHooksRequest,
  conditionKey,
  subscriptionKey,
  twitchSubscriptionCost,
  type EventEnvelope,
  type RelayStreamRef,
  type TwitchAuthorizeResponse,
  type TwitchConnection,
  type TwitchSubscription,
  type WebhookRelayDelivery,
} from "@ballast/cloud-protocol";
import { Cause, Clock, Duration, Effect, Option, Schema } from "effect";
import type { SharesApiRpc } from "@ballast/shares-api";

import type { CloudConfigService } from "./config.ts";
import {
  clientIp,
  decodeJson,
  escapeHtml,
  header,
  html,
  isJsonRequest,
  json,
  text,
} from "./http.ts";
import type { HttpRequest, HttpResponse } from "./http.ts";
import {
  badRequest,
  conflict,
  costLimitExceeded,
  forbidden,
  internalError,
  missingScopes,
  notFound,
  rateLimited,
  unavailable,
  unauthorized,
  upstreamError,
  HttpError,
} from "./errors.ts";
import {
  HOOK_DEFAULT_MAX_AGE_MS,
  HOOK_ID_PATTERN,
  HOOK_MAX_BODY_BYTES,
  HOOK_MAX_MAX_AGE_MS,
  HOOK_MAX_PER_ACCOUNT,
  HOOK_RATE_WINDOW_MS,
  HOOK_REQUESTS_PER_HOOK,
  HOOK_REQUESTS_PER_IP,
  HOOK_REQUESTS_PER_ACCOUNT,
  HOOK_REGISTRATIONS_PER_ACCOUNT,
  HOOK_RETENTION_MS,
  encodeBase64,
  hookResponse,
  hookUrl,
  relayHeaders,
  responseValidationError,
  verificationConfig,
  verificationValidationError,
  verifyHook,
} from "./hooks.ts";
import type { RelayGatewayService } from "./relay/gateway.ts";
import { invalidAfter, parseRelayStreamPath } from "./relay/stream.ts";
import { makeDeviceAuth } from "./oauth/device.ts";
import { makeOAuthRoutes } from "./oauth/routes.ts";
import { makeOAuthTokens, type TokenPrincipal } from "./oauth/tokens.ts";
import {
  makeOidcIdentityProvider,
  unconfiguredIdentityProvider,
  type IdentityProviderService,
} from "./shares/oidc.ts";
import { makeShareRoutes } from "./shares/routes.ts";
import type { AuthPrincipal } from "./shares/principal.ts";
import { shareLinkPage } from "./shares/link-page.ts";
import {
  randomToken,
  type TokenVaultService,
} from "./secrets.ts";
import {
  type AccountRow,
  type CloudStoreService,
  type SubscriptionOwnerRow,
  type SubscriptionRow,
  type TwitchAccountRow,
  type WebhookHookRow,
} from "./store.ts";
import type { TwitchApiService, TwitchUser } from "./twitch-api.ts";

/** The account an access token speaks for. A machine is only an auth principal. */
export interface AccountPrincipal {
  readonly accountId: string;
}

/** The relay stream a socket may read, and the DO that holds it. */
export interface RelayStreamAccess {
  readonly stream: RelayStreamRef;
  readonly relayStreamId: string;
}

/** A decoded conduit delivery handed to the cloud app for fan-out. */
export interface EventSubNotification {
  readonly messageId: string;
  readonly messageTimestamp: Date;
  readonly receivedAt: Date;
  readonly subscription: {
    readonly id: string;
    readonly status: string;
    readonly type: string;
    readonly version: string;
    readonly condition: Readonly<Record<string, string>>;
  };
  /** The notification type, same as subscription.type. */
  readonly type: string;
  /** The event payload. */
  readonly payload: unknown;
}

export interface CloudAppService {
  readonly fetch: (request: HttpRequest) => Effect.Effect<HttpResponse>;
  /**
   * Used by the /relay route before handing the socket to the Durable Object.
   * Requires a token with the machine scope; a stream of another account is a
   * generic 404 so its existence does not leak.
   */
  readonly authenticateRelay: (
    request: HttpRequest,
  ) => Effect.Effect<RelayStreamAccess, HttpError>;
  /**
   * Fan out one conduit delivery: resolve the connection that owns the
   * provider subscription, dedupe Twitch's retries and enqueue the event on
   * that connection's relay stream.
   */
  readonly handleEventSubNotification: (
    notification: EventSubNotification,
  ) => Effect.Effect<void, HttpError>;
}

const oauthStateTtlMs = 10 * 60_000;
const accessTokenMarginMs = 60_000;

/** How long a Worker holds the per-account token-refresh lease. */
export const REFRESH_LOCK_MS = 30_000;
/** How long a second request waits for another Worker's refresh to finish. */
export const REFRESH_WAIT_MS = 2_000;

const asJson = (value: unknown): Schema.Json => Schema.decodeUnknownSync(Schema.Json)(value);

/** Relay payloads are JSON; decoded EventSub schemas may contain Dates. */
const toRelayPayload = (value: unknown): Schema.Json => {
  const encoded = JSON.stringify(value ?? null);
  return asJson(JSON.parse(encoded ?? "null"));
};

const toConnection = (account: TwitchAccountRow): TwitchConnection => ({
  id: account.id,
  twitchUserId: account.twitchUserId,
  login: account.login,
  displayName: account.displayName,
  scopes: [...account.scopes],
  createdAt: account.createdAt,
  needsReauth: account.needsReauth,
});

const toSubscription = (
  row: SubscriptionRow,
  owners?: ReadonlyArray<string>,
): TwitchSubscription => ({
  id: row.id,
  providerSubscriptionId: row.providerSubscriptionId,
  type: row.type,
  version: row.version,
  condition: row.condition,
  status: row.status,
  cost: row.cost,
  ...(owners === undefined ? {} : { owners: [...owners] }),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const sameKey = (
  row: SubscriptionRow,
  spec: {
    readonly type: string;
    readonly version: number;
    readonly condition: Readonly<Record<string, string>>;
  },
) =>
  row.type === spec.type &&
  row.version === spec.version &&
  conditionKey(row.condition) === conditionKey(spec.condition);

/**
 * Validate a condition against Twitch's authorization rules for a known
 * subscription type. `self` fields must be the token's own user; `target`
 * fields may be another linked account, or any channel where Twitch allows
 * the token to read/moderate. Unknown types keep the old strict rule.
 *
 * Returns an error message, or undefined when the condition is valid.
 */
const conditionError = (
  type: string,
  condition: Readonly<Record<string, string>>,
  connectionTwitchUserId: string,
  linkedTwitchUserIds: ReadonlySet<string>,
): string | undefined => {
  if (!EventSub.isSubscriptionType(type)) {
    if (Object.keys(condition).length === 0)
      return "Every EventSub condition value must be the connection's Twitch user id";
    const mismatch = Object.values(condition).find(
      (value) => value !== connectionTwitchUserId,
    );
    return mismatch === undefined
      ? undefined
      : "Every EventSub condition value must be the connection's Twitch user id";
  }
  const definition = EventSub.subscriptions[type];
  for (const [field, value] of Object.entries(condition)) {
    const role = definition.conditionRoles[field];
    if (role === undefined)
      return `Condition field ${field} is not used by ${type}`;
    if (role === "self" && value !== connectionTwitchUserId)
      return `${field} must be the connection's own Twitch user id`;
    if (
      role === "target" &&
      !linkedTwitchUserIds.has(value) &&
      definition.targetPolicy !== "linked-or-any"
    )
      return `${field} must be a linked Twitch account`;
  }
  return undefined;
};

const effectivePolicy = (
  owners: ReadonlyArray<Pick<SubscriptionOwnerRow, "onStale" | "maxAgeMs">>,
): { readonly onStale: "drop" | "deliver"; readonly maxAgeMs: number } => {
  if (owners.length === 0) return { onStale: "drop", maxAgeMs: 60_000 };
  return {
    // Dropping is the conservative choice: one client asking for fresh-only
    // events must not make stale events appear for everyone sharing the row.
    onStale: owners.some((owner) => owner.onStale === "drop") ? "drop" : "deliver",
    maxAgeMs: Math.min(...owners.map((owner) => owner.maxAgeMs)),
  };
};

const subscriptionCost = (type: string): number =>
  EventSub.isSubscriptionType(type)
    ? EventSub.subscriptions[type].cost
    : twitchSubscriptionCost(type);

const errorBody = (error: HttpError): unknown => ({
  error: {
    tag: error.tag,
    message: error.message,
    ...(error.details === undefined ? {} : { details: error.details }),
  },
});

const errorResponse = (error: HttpError): HttpResponse =>
  json(error.status, errorBody(error), error.headers);

/**
 * EventSub revocations we can recover from without the user reconnecting.
 * Every other reason (authorization/user removal, version removal, limits)
 * needs a person or a manifest change.
 */
const recoverableRevocation = (reason: string): boolean =>
  reason === "notification_failures_exceeded";

const identityProviderFor = (config: CloudConfigService): IdentityProviderService => {
  const signIn = config.signIn;
  return signIn.signingKey === undefined
    ? unconfiguredIdentityProvider(signIn.issuer)
    : makeOidcIdentityProvider({
        issuer: signIn.issuer,
        clientId: signIn.clientId ?? config.publicOrigin + OAUTH_CLIENT_METADATA_PATH,
        signingKey: signIn.signingKey,
        // A local issuer (the account repo's dev server, or a test issuer) may be plain http.
        insecure: /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(signIn.issuer),
      });
};

export interface CloudAppDeps {
  readonly config: CloudConfigService;
  readonly store: CloudStoreService;
  readonly vault: TokenVaultService;
  readonly twitch: TwitchApiService;
  readonly eventSub: TwitchEventSub.EventSubConsumer<TwitchEventSub.SubscriptionType>;
  readonly relay: RelayGatewayService;
  /**
   * The shares API Worker (`@ballast/shares-api`) for project sharing
   * (decision 0013); omitted, the share routes 404.
   */
  readonly shares?: SharesApiRpc;
  /**
   * The OpenID Connect issuer people sign in with (decisions 0014, 0017).
   * Defaults to one built from `config.signIn`.
   */
  readonly identity?: IdentityProviderService;
}

export const makeCloudApp = (
  deps: CloudAppDeps,
): Effect.Effect<CloudAppService> =>
  Effect.gen(function* () {
    const { config, store, vault, twitch, eventSub, relay } = deps;

    let appToken: { readonly token: string; readonly expiresAt: number } | undefined;

    const openSecret = (sealed: Parameters<typeof vault.open>[0]) =>
      vault
        .open(sealed)
        .pipe(Effect.mapError(() => internalError("A stored secret could not be decrypted")));

    const sealSecret = (value: string) =>
      vault
        .seal(value)
        .pipe(Effect.mapError(() => internalError("A secret could not be encrypted")));

    const twitchAccountFor = (principal: AccountPrincipal, connectionId: string) =>
      Effect.gen(function* () {
        const account = yield* store.findTwitchAccount(connectionId);
        if (Option.isNone(account)) return yield* notFound("Unknown Twitch connection");
        if (account.value.accountId !== principal.accountId)
          return yield* forbidden("That Twitch connection belongs to another account");
        return account.value;
      });

    const enforceRateLimit = (
      bucket: string,
      limit: number,
      windowMs: number,
      now: number,
    ): Effect.Effect<void, HttpError> =>
      Effect.gen(function* () {
        const windowStart = Math.floor(now / windowMs) * windowMs;
        const count = yield* store.incrementRateLimit({
          key: bucket,
          windowStart,
          expiresAt: windowStart + windowMs,
        });
        yield* store.pruneRateLimits(now);
        if (count > limit)
          return yield* rateLimited(
            "Too many attempts; try again later",
            { limit, windowMs },
            Math.ceil(windowMs / 1_000),
          );
      });

    const shares =
      deps.shares === undefined
        ? undefined
        : makeShareRoutes({ api: deps.shares, enforceRateLimit });

    // The cloud is an OAuth authorization server for its own APIs (decision 0017).
    const tokens = makeOAuthTokens({ config, store });
    const devices = makeDeviceAuth({ config, store, tokens });
    const oauth = makeOAuthRoutes({
      config,
      store,
      vault,
      provider: deps.identity ?? identityProviderFor(config),
      tokens,
      devices,
      enforceRateLimit,
    });

    const authenticateAccount = (request: HttpRequest): Effect.Effect<AccountPrincipal, HttpError> =>
      Effect.gen(function* () {
        const principal = yield* tokens.authenticateRequest(request, MACHINE_SCOPE);
        return { accountId: principal.accountId };
      });

    const authenticateRelay = (
      request: HttpRequest,
    ): Effect.Effect<RelayStreamAccess, HttpError> =>
      Effect.gen(function* () {
        const principal = yield* authenticateAccount(request);
        const url = new URL(request.url);
        if (invalidAfter(url))
          return yield* badRequest("after must be a non-negative integer");
        const stream = parseRelayStreamPath(url.pathname);
        if (stream === undefined) return yield* notFound("Unknown relay stream");
        if (stream._tag === "twitch") {
          const connection = yield* store.findTwitchAccount(stream.connectionId);
          if (Option.isNone(connection) || connection.value.accountId !== principal.accountId)
            return yield* notFound("Unknown relay stream");
          return { stream, relayStreamId: connection.value.relayStreamId };
        }
        const hook = yield* store.findHook(stream.hookId);
        if (Option.isNone(hook) || hook.value.accountId !== principal.accountId)
          return yield* notFound("Unknown relay stream");
        return { stream, relayStreamId: hook.value.relayStreamId };
      });

    /** A person token for /api/shares/*; the account row carries display fields. */
    const authenticatePerson = (request: HttpRequest): Effect.Effect<AuthPrincipal, HttpError> =>
      Effect.gen(function* () {
        const principal: TokenPrincipal = yield* tokens.authenticateRequest(request, SHARES_SCOPE);
        const account: Option.Option<AccountRow> = yield* store.findAccount(principal.accountId);
        if (Option.isNone(account)) return yield* unauthorized();
        return { account: account.value };
      });

    const needsFreshToken = (account: TwitchAccountRow, force: boolean): boolean =>
      force ||
      account.secrets.accessToken === null ||
      account.secrets.accessTokenExpiresAt - accessTokenMarginMs <= Date.now();

    const refreshedAccount = (
      account: TwitchAccountRow,
      accessToken: string,
      tokens: { readonly accessToken: string; readonly refreshToken: string | null; readonly expiresAt: number; readonly scopes: ReadonlyArray<string> },
      secrets: TwitchAccountRow["secrets"],
      refreshed: boolean,
    ) => ({
      accessToken,
      account: {
        ...account,
        secrets,
        scopes: tokens.scopes.length > 0 ? tokens.scopes : account.scopes,
        needsReauth: false,
        refreshLock: null,
        refreshLockUntil: 0,
      },
      refreshed,
    });

    /**
     * Get a usable access token, refreshing under a D1 lease so two Workers
     * cannot race Twitch's rotating refresh token. A second request waits
     * briefly for the holder, then reports a retryable upstream error.
     */
    const accessTokenFor = (account: TwitchAccountRow, force: boolean) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (!needsFreshToken(account, force) && account.secrets.accessToken !== null) {
          return {
            accessToken: yield* openSecret(account.secrets.accessToken),
            account,
            refreshed: false,
          };
        }

        const lockToken = crypto.randomUUID();
        const acquired = yield* store.tryAcquireRefreshLock(
          account.id,
          lockToken,
          now,
          now + REFRESH_LOCK_MS,
        );

        if (!acquired) {
          const deadline = now + REFRESH_WAIT_MS;
          let current = yield* store.findTwitchAccount(account.id);
          while (Option.isSome(current) && Date.now() < deadline) {
            const candidate = current.value;
            const stillLocked =
              candidate.refreshLock !== null && candidate.refreshLockUntil > Date.now();
            const fresh =
              candidate.secrets.accessToken !== null &&
              candidate.secrets.accessTokenExpiresAt - accessTokenMarginMs > Date.now();
            const changed =
              candidate.secrets.accessToken !== null &&
              candidate.secrets.accessToken.ciphertext !==
                account.secrets.accessToken?.ciphertext;
            if (
              !stillLocked &&
              fresh &&
              (!force || changed) &&
              candidate.secrets.accessToken !== null
            ) {
              return {
                accessToken: yield* openSecret(candidate.secrets.accessToken),
                account: candidate,
                refreshed: false,
              };
            }
            if (!stillLocked) break;
            yield* Effect.sleep(Duration.millis(50));
            current = yield* store.findTwitchAccount(account.id);
          }
          return yield* upstreamError(
            "Another request is refreshing this connection's token; retry shortly",
            { retryable: true },
          );
        }

        return yield* Effect.gen(function* () {
          const current = yield* store.findTwitchAccount(account.id);
          if (Option.isNone(current)) return yield* notFound("Unknown Twitch connection");
          if (
            !needsFreshToken(current.value, force) &&
            current.value.secrets.accessToken !== null
          ) {
            const accessToken = yield* openSecret(current.value.secrets.accessToken);
            return { accessToken, account: current.value, refreshed: false };
          }

          const refreshToken = yield* openSecret(current.value.secrets.refreshToken);
          const tokens = yield* twitch.refresh(refreshToken).pipe(
            Effect.mapError((error) =>
              upstreamError("Twitch rejected the stored refresh token", {
                status: error.status,
                body: error.body,
              }),
            ),
          );
          const access = yield* sealSecret(tokens.accessToken);
          const refresh =
            tokens.refreshToken === null
              ? current.value.secrets.refreshToken
              : yield* sealSecret(tokens.refreshToken);
          const secrets = {
            ...current.value.secrets,
            refreshToken: refresh,
            accessToken: access,
            accessTokenExpiresAt: tokens.expiresAt,
          };
          const updatedAt = yield* Clock.currentTimeMillis;
          const committed = yield* store.updateAccountSecrets(
            current.value.id,
            secrets,
            updatedAt,
            lockToken,
          );
          if (!committed) {
            const winner = yield* store.findTwitchAccount(current.value.id);
            if (Option.isSome(winner) && winner.value.secrets.accessToken !== null) {
              return {
                accessToken: yield* openSecret(winner.value.secrets.accessToken),
                account: winner.value,
                refreshed: true,
              };
            }
            return yield* upstreamError("The token refresh lease was lost; retry", {
              retryable: true,
            });
          }
          yield* store.setAccountNeedsReauth(current.value.id, false, updatedAt);
          return refreshedAccount(
            current.value,
            tokens.accessToken,
            tokens,
            secrets,
            true,
          );
        }).pipe(
          Effect.ensuring(
            store.releaseRefreshLock(account.id, lockToken).pipe(Effect.orDie),
          ),
        );
      });

    const appAccessToken = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (appToken !== undefined && appToken.expiresAt - accessTokenMarginMs > now)
        return appToken.token;
      const tokens = yield* twitch
        .clientCredentials.pipe(
          Effect.mapError((error) =>
            upstreamError("Could not obtain a Twitch app access token", { status: error.status }),
          ),
        );
      appToken = { token: tokens.accessToken, expiresAt: tokens.expiresAt };
      return tokens.accessToken;
    });

    const eventSubConduitId = eventSub.conduitId.pipe(
      Effect.mapError(() =>
        upstreamError("The Twitch EventSub conduit is unavailable"),
      ),
    );

    const subscribeOnConduit = <T extends TwitchEventSub.SubscriptionType>(
      type: T,
      condition: TwitchEventSub.ConditionOf<T>,
    ) => eventSub.subscribe(type, condition);

    const createProviderSubscription = (
      spec: {
        readonly type: string;
        readonly version: number;
        readonly condition: Readonly<Record<string, string>>;
      },
      conduitId: string,
    ): Effect.Effect<{ id: string; status: string; created: boolean }, HttpError> =>
      Effect.gen(function* () {
        if (!TwitchEventSub.isSubscriptionType(spec.type)) {
          const token = yield* appAccessToken;
          const created = yield* twitch.createEventSubSubscription(token, {
            type: spec.type,
            version: spec.version,
            condition: spec.condition,
            transport: { method: "conduit", conduitId },
          });
          return { id: created.id, status: "enabled", created: true };
        }
        const definition = TwitchEventSub.subscriptions[spec.type];
        if (Number(definition.version) !== spec.version)
          return yield* Effect.fail(
            upstreamError(
              `Twitch supports ${spec.type} version ${definition.version}, not ${spec.version}`,
            ),
          );
        const condition = yield* Schema.decodeUnknownEffect(definition.condition)(
          spec.condition,
        ).pipe(
          Effect.mapError(() =>
            upstreamError(`Invalid condition for ${spec.type}`, {
              type: spec.type,
              condition: spec.condition,
            }),
          ),
        );
        const created = yield* subscribeOnConduit(spec.type, condition);
        if (created.id === undefined)
          return yield* Effect.fail(
            upstreamError(
              "Twitch reported a duplicate EventSub subscription but it could not be found",
              { type: spec.type },
            ),
          );
        return { id: created.id, status: created.status, created: created.created };
      }).pipe(
        Effect.mapError((error) =>
          error instanceof HttpError
            ? error
            : upstreamError("Twitch rejected an EventSub subscription", {
                type: spec.type,
                status: "status" in error && typeof error.status === "number" ? error.status : 0,
              }),
        ),
      );

    const deleteProviderSubscription = (id: string): Effect.Effect<void, HttpError> =>
      eventSub.unsubscribe(id).pipe(
        Effect.catchTag("TwitchAppError", (error) =>
          error.status === 404
            ? Effect.void
            : Effect.fail(
                upstreamError("Could not delete a Twitch EventSub subscription", {
                  status: error.status,
                }),
              ),
        ),
      );

    const reconcileSubscriptions = (
      principal: AccountPrincipal,
      request: ReconcileSubscriptionsRequest,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const account = yield* twitchAccountFor(principal, request.connectionId);
        const now = yield* Clock.currentTimeMillis;
        const owner = (request.owner ?? "default").trim().slice(0, 200) || "default";
        const linkedAccounts = yield* store.listTwitchAccounts(principal.accountId);
        const linkedIds = new Set(linkedAccounts.map((linked) => linked.twitchUserId));
        const desired = new Map<string, ReconcileSubscriptionsRequest["subscriptions"][number]>();
        for (const spec of request.subscriptions) {
          if (spec.type.length === 0 || spec.version < 1 || spec.maxAgeMs < 0)
            return yield* badRequest("Invalid EventSub subscription spec", { spec });
          const invalid = conditionError(
            spec.type,
            spec.condition,
            account.twitchUserId,
            linkedIds,
          );
          if (invalid !== undefined)
            return yield* badRequest(invalid, {
              type: spec.type,
              condition: spec.condition,
              connectionUserId: account.twitchUserId,
            });
          if (EventSub.isSubscriptionType(spec.type)) {
            const definition = EventSub.subscriptions[spec.type];
            const condition = yield* Schema.decodeUnknownEffect(definition.condition)(
              spec.condition,
            ).pipe(
              Effect.mapError(() =>
                badRequest(`Invalid condition for ${spec.type}`, {
                  condition: spec.condition,
                }),
              ),
            );
            const missing = definition.scopes.filter(
              (scope) => !account.scopes.includes(scope),
            );
            if (missing.length > 0)
              return yield* missingScopes(
                `The connection has not granted the scopes ${spec.type} needs`,
                { missing, type: spec.type, condition },
              );
          }
          const key = subscriptionKey(spec);
          if (desired.has(key))
            return yield* badRequest("Duplicate EventSub subscription", { key });
          desired.set(key, spec);
        }

        const previousRows = yield* store.listSubscriptions(account.id);
        const previousOwners = yield* store.listSubscriptionOwners(account.id);
        const previousOwnersBySubscription = new Map<string, Array<SubscriptionOwnerRow>>();
        for (const link of previousOwners) {
          const list = previousOwnersBySubscription.get(link.subscriptionId) ?? [];
          list.push(link);
          previousOwnersBySubscription.set(link.subscriptionId, list);
        }

        // The union this reconcile will leave behind: every spec another owner
        // still wants, plus this owner's desired specs.
        const prospective = new Map<
          string,
          {
            readonly type: string;
            readonly version: number;
            readonly condition: Readonly<Record<string, string>>;
            readonly onStale: "drop" | "deliver";
            readonly maxAgeMs: number;
          }
        >();
        for (const row of previousRows) {
          const owners = previousOwnersBySubscription.get(row.id) ?? [];
          if (owners.some((link) => link.owner !== owner))
            prospective.set(subscriptionKey(row), row);
        }
        for (const [key, spec] of desired) prospective.set(key, spec);

        const totalCost = [...prospective.values()].reduce(
          (total, spec) => total + subscriptionCost(spec.type),
          0,
        );
        if (totalCost > config.maxSubscriptionCost)
          return yield* costLimitExceeded(
            `This connection would use ${totalCost} of Twitch's ${config.maxSubscriptionCost} EventSub cost budget`,
            { totalCost, maxCost: config.maxSubscriptionCost },
          );

        const conduitId = yield* eventSubConduitId;
        const appTokenValue = yield* appAccessToken;
        const legacyCallbackUrl = `${config.publicOrigin}/webhooks/twitch/eventsub/${account.id}`;
        const providerSubscriptions = yield* twitch
          .listEventSubSubscriptions(appTokenValue)
          .pipe(
            Effect.mapError((error) =>
              upstreamError("Could not list Twitch EventSub subscriptions", {
                status: error.status,
                body: error.body,
              }),
            ),
          );

        const ours = providerSubscriptions.filter(
          (subscription) =>
            subscription.transport.method === "conduit" &&
            subscription.transport.conduitId === conduitId,
        );
        // Subscriptions created before the conduit transport pointed at this
        // connection's own callback. Recreate them on the conduit so Twitch
        // does not deliver each event twice.
        const legacy = providerSubscriptions.filter(
          (subscription) =>
            subscription.transport.method === "webhook" &&
            subscription.transport.callback === legacyCallbackUrl,
        );
        for (const subscription of legacy) {
          yield* deleteProviderSubscription(subscription.id);
        }

        // Remove conduit subscriptions no owner wants any more.
        for (const subscription of ours) {
          const key = subscriptionKey({
            type: subscription.type,
            version: Number(subscription.version),
            condition: subscription.condition,
          });
          if (prospective.has(key)) continue;
          yield* deleteProviderSubscription(subscription.id);
        }

        const rowsByKey = new Map<string, SubscriptionRow>();

        for (const [key, spec] of prospective) {
          const previous = previousRows.find((row) => sameKey(row, spec));
          const provider = ours.find(
            (candidate) =>
              subscriptionKey({
                type: candidate.type,
                version: Number(candidate.version),
                condition: candidate.condition,
              }) === key,
          );
          const otherPolicies = (
            previous === undefined
              ? []
              : previousOwnersBySubscription.get(previous.id) ?? []
          ).filter((link) => link.owner !== owner);
          const effective = effectivePolicy([
            ...otherPolicies,
            { onStale: spec.onStale, maxAgeMs: spec.maxAgeMs },
          ]);
          const base: SubscriptionRow = {
            id: previous?.id ?? crypto.randomUUID(),
            accountId: account.id,
            type: spec.type,
            version: spec.version,
            condition: spec.condition,
            cost: subscriptionCost(spec.type),
            providerSubscriptionId: provider?.id ?? previous?.providerSubscriptionId ?? null,
            status: provider === undefined ? "pending" : "enabled",
            onStale: effective.onStale,
            maxAgeMs: effective.maxAgeMs,
            lastError: null,
            createdAt: previous?.createdAt ?? now,
            updatedAt: now,
          };

          if (provider !== undefined) {
            yield* store.upsertSubscription(base);
            rowsByKey.set(key, base);
            continue;
          }

          const created = yield* createProviderSubscription(spec, conduitId);
          const row: SubscriptionRow = {
            ...base,
            providerSubscriptionId: created.id,
            status: "enabled",
            updatedAt: now,
          };
          yield* store.upsertSubscription(row);
          rowsByKey.set(key, row);
        }

        // Record this owner's links, then drop links for specs it no longer wants.
        for (const [key, spec] of desired) {
          const row = rowsByKey.get(key);
          if (row === undefined)
            return yield* internalError("The reconciled subscription row is missing");
          const existing = previousOwners.find(
            (link) => link.subscriptionId === row.id && link.owner === owner,
          );
          yield* store.upsertSubscriptionOwner({
            subscriptionId: row.id,
            owner,
            onStale: spec.onStale,
            maxAgeMs: spec.maxAgeMs,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          });
        }
        for (const link of previousOwners) {
          if (link.owner !== owner) continue;
          const row = previousRows.find((candidate) => candidate.id === link.subscriptionId);
          if (row !== undefined && desired.has(subscriptionKey(row))) continue;
          yield* store.deleteSubscriptionOwner(link.subscriptionId, owner);
        }

        // Recompute shared freshness from the final owner set and delete rows
        // that nobody owns any more.
        const finalOwners = yield* store.listSubscriptionOwners(account.id);
        const finalOwnersBySubscription = new Map<string, Array<SubscriptionOwnerRow>>();
        for (const link of finalOwners) {
          const list = finalOwnersBySubscription.get(link.subscriptionId) ?? [];
          list.push(link);
          finalOwnersBySubscription.set(link.subscriptionId, list);
        }
        const responseRows: Array<SubscriptionRow> = [];
        for (const row of yield* store.listSubscriptions(account.id)) {
          const owners = finalOwnersBySubscription.get(row.id) ?? [];
          if (owners.length === 0) {
            yield* store.deleteSubscription(row.id);
            continue;
          }
          const effective = effectivePolicy(owners);
          const updated: SubscriptionRow = {
            ...row,
            onStale: effective.onStale,
            maxAgeMs: effective.maxAgeMs,
            updatedAt: now,
          };
          if (row.onStale !== updated.onStale || row.maxAgeMs !== updated.maxAgeMs)
            yield* store.upsertSubscription(updated);
          responseRows.push(updated);
        }

        return json(200, {
          subscriptions: responseRows.map((row) =>
            toSubscription(
              row,
              (finalOwnersBySubscription.get(row.id) ?? []).map((link) => link.owner),
            ),
          ),
          totalCost,
          maxCost: config.maxSubscriptionCost,
        });
      });

    const handleTwitchAuthorize = (
      principal: AccountPrincipal,
      request: HttpRequest,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const body = yield* decodeJson(TwitchAuthorizeRequest, request.body);
        const requested = body.scopes
          .map((scope) => scope.trim())
          .filter((scope) => scope.length > 0);
        const scopes = [...new Set(requested.length > 0 ? requested : config.defaultScopes)];
        if (scopes.length > 32 || scopes.some((scope) => !/^[a-z][a-z0-9:_-]*$/i.test(scope)))
          return yield* badRequest("Invalid Twitch scopes");
        const state = randomToken(24);
        const now = yield* Clock.currentTimeMillis;
        const redirectUri = `${config.publicOrigin}/oauth/twitch/callback`;
        yield* store.insertOAuthState({
          state,
          scopes,
          redirectUri,
          accountId: principal.accountId,
          createdAt: now,
          expiresAt: now + oauthStateTtlMs,
        });
        return json(200, {
          url: twitch.authorizeUrl({
            redirectUri,
            scopes,
            state,
            forceVerify: true,
          }),
          expiresAt: now + oauthStateTtlMs,
        } satisfies TwitchAuthorizeResponse);
      });

    const handleOAuthCallback = (
      request: HttpRequest,
      url: URL,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const error = url.searchParams.get("error");
        if (error !== null)
          return yield* badRequest(
            url.searchParams.get("error_description") ?? `Twitch authorization failed: ${error}`,
          );
        const state = url.searchParams.get("state");
        const code = url.searchParams.get("code");
        if (state === null || code === null) return yield* badRequest("Missing OAuth state or code");
        const now = yield* Clock.currentTimeMillis;
        const stored = yield* store.takeOAuthState(state, now);
        if (Option.isNone(stored) || stored.value.accountId === null)
          return yield* badRequest("OAuth state is invalid or expired; start again");
        const accountId = stored.value.accountId;
        const account = yield* store.findAccount(accountId);
        if (Option.isNone(account))
          return yield* badRequest("The account for this OAuth state no longer exists");

        const tokens = yield* twitch
          .exchangeAuthorizationCode(code, stored.value.redirectUri)
          .pipe(
            Effect.mapError((failure) =>
              upstreamError("Twitch rejected the authorization code", {
                status: failure.status,
                body: failure.body,
              }),
            ),
          );
        if (tokens.refreshToken === null)
          return yield* upstreamError("Twitch did not return a refresh token");

        const twitchUser: TwitchUser = yield* twitch.getUser(tokens.accessToken).pipe(
          Effect.mapError((failure) =>
            upstreamError("Could not read the Twitch user", { status: failure.status }),
          ),
        );

        const existing = yield* store.findTwitchAccountByTwitchUser(twitchUser.id);
        if (Option.isSome(existing) && existing.value.accountId !== accountId)
          return html(
            409,
            `<!doctype html><html><body style="font-family: system-ui, sans-serif; max-width: 34rem; margin: 4rem auto">
<h1>Twitch already connected</h1><p>${escapeHtml(twitchUser.displayName)} is connected to another Ballast account. Disconnect it there first.</p>
</body></html>`,
          );

        const linkedAccount = yield* store.upsertIdentityAccount({
          account: account.value,
          identity: {
            accountId,
            issuer: "https://twitch.tv",
            subject: twitchUser.id,
            createdAt: now,
            updatedAt: now,
          },
        });
        if (linkedAccount.id !== accountId)
          return html(
            409,
            `<!doctype html><html><body style="font-family: system-ui, sans-serif; max-width: 34rem; margin: 4rem auto">
<h1>Twitch already connected</h1><p>${escapeHtml(twitchUser.displayName)} is connected to another Ballast account.</p>
</body></html>`,
          );

        const webhookSecret = Option.isSome(existing)
          ? existing.value.secrets.webhookSecret
          : yield* sealSecret(randomToken(32));
        const secrets = {
          refreshToken: yield* sealSecret(tokens.refreshToken),
          accessToken: yield* sealSecret(tokens.accessToken),
          accessTokenExpiresAt: tokens.expiresAt,
          webhookSecret,
        };
        const connection: TwitchAccountRow = {
          id: Option.isSome(existing) ? existing.value.id : crypto.randomUUID(),
          accountId,
          twitchUserId: twitchUser.id,
          login: twitchUser.login,
          displayName: twitchUser.displayName,
          scopes: tokens.scopes.length > 0 ? tokens.scopes : stored.value.scopes,
          secrets,
          relayStreamId: Option.isSome(existing)
            ? existing.value.relayStreamId
            : crypto.randomUUID(),
          needsReauth: false,
          refreshLock: null,
          refreshLockUntil: 0,
          createdAt: Option.isSome(existing) ? existing.value.createdAt : now,
          updatedAt: now,
        };
        yield* store.upsertTwitchAccount(connection);

        if (isJsonRequest(request, url))
          return json(200, {
            accountId,
            connectionId: connection.id,
            login: twitchUser.login,
            displayName: twitchUser.displayName,
          });

        return html(
          200,
          `<!doctype html><html><head><meta charset="utf-8"><title>Ballast</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 34rem; margin: 4rem auto; line-height: 1.5">
<h1>Twitch connected</h1>
<p>Connected <strong>${escapeHtml(twitchUser.displayName)}</strong> (${escapeHtml(twitchUser.login)}) to Ballast.</p>
<p>You can close this tab and return to Ballast.</p>
</body></html>`,
        );
      });

    const handleListConnections = (
      principal: AccountPrincipal,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const accounts = yield* store.listTwitchAccounts(principal.accountId);
        return json(200, { connections: accounts.map(toConnection) });
      });

    const handleRegisterHooks = (
      principal: AccountPrincipal,
      request: HttpRequest,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* enforceRateLimit(
          `hooks-register:${principal.accountId}`,
          HOOK_REGISTRATIONS_PER_ACCOUNT,
          HOOK_RATE_WINDOW_MS,
          now,
        );
        const body = yield* decodeJson(RegisterHooksRequest, request.body);
        const existing = yield* store.listHooks(principal.accountId);
        const existingByHookId = new Map(existing.map((hook) => [hook.hookId, hook]));
        const prospective = new Set([
          ...existing.map((hook) => hook.hookId),
          ...body.hooks.map((hook) => hook.hookId),
        ]);
        if (prospective.size > HOOK_MAX_PER_ACCOUNT)
          return yield* badRequest(
            `An account may register at most ${HOOK_MAX_PER_ACCOUNT} hooks`,
          );
        const seen = new Set<string>();
        const rows: Array<WebhookHookRow> = [];
        for (const registration of body.hooks) {
          if (!HOOK_ID_PATTERN.test(registration.hookId))
            return yield* badRequest(
              "hookId must be 22-64 base64url characters",
              { hookId: registration.hookId },
            );
          if (seen.has(registration.hookId))
            return yield* badRequest("Duplicate hookId", { hookId: registration.hookId });
          seen.add(registration.hookId);

          const maxAgeMs = registration.maxAgeMs ?? HOOK_DEFAULT_MAX_AGE_MS;
          if (
            !Number.isInteger(maxAgeMs) ||
            maxAgeMs < 0 ||
            maxAgeMs > HOOK_MAX_MAX_AGE_MS
          )
            return yield* badRequest("maxAgeMs must be an integer from 0 to 86400000");
          const onStale = registration.onStale ?? "drop";
          const verificationError = verificationValidationError(registration.verification);
          if (verificationError !== undefined)
            return yield* badRequest(verificationError, {
              hookId: registration.hookId,
            });
          const responseError = responseValidationError(registration.response);
          if (responseError !== undefined)
            return yield* badRequest(responseError, { hookId: registration.hookId });

          const verification =
            registration.verification === undefined
              ? null
              : verificationConfig(registration.verification);
          const secret =
            registration.verification === undefined
              ? null
              : yield* sealSecret(registration.verification.secret);
          const previous = existingByHookId.get(registration.hookId);
          if (previous === undefined) {
            const owner = yield* store.findHook(registration.hookId);
            if (Option.isSome(owner) && owner.value.accountId !== principal.accountId)
              return yield* conflict("That hookId belongs to another account", {
                hookId: registration.hookId,
              });
          }
          rows.push({
            id: previous?.id ?? crypto.randomUUID(),
            accountId: principal.accountId,
            relayStreamId: previous?.relayStreamId ?? crypto.randomUUID(),
            hookId: registration.hookId,
            label: registration.label ?? null,
            verification,
            secret,
            response: registration.response ?? null,
            maxAgeMs,
            onStale,
            createdAt: previous?.createdAt ?? now,
            updatedAt: now,
          });
        }
        for (const row of rows) {
          const stored = yield* store.upsertHook(row);
          if (!stored)
            return yield* conflict("That hookId belongs to another account", {
              hookId: row.hookId,
            });
        }
        yield* store.pruneHooks(now - HOOK_RETENTION_MS);
        return json(200, {
          hooks: rows.map((row) => ({
            hookId: row.hookId,
            url: hookUrl(config.publicOrigin, row.hookId),
          })),
        });
      });

    const handleUnregisterHooks = (
      principal: AccountPrincipal,
      request: HttpRequest,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* enforceRateLimit(
          `hooks-register:${principal.accountId}`,
          HOOK_REGISTRATIONS_PER_ACCOUNT,
          HOOK_RATE_WINDOW_MS,
          now,
        );
        const body = yield* decodeJson(UnregisterHooksRequest, request.body);
        yield* store.deleteHooks(principal.accountId, body.hookIds);
        return { status: 204 };
      });

    const handleListHooks = (
      principal: AccountPrincipal,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const hooks = yield* store.listHooks(principal.accountId);
        return json(200, {
          hooks: hooks.map((hook) => ({
            hookId: hook.hookId,
            url: hookUrl(config.publicOrigin, hook.hookId),
            label: hook.label,
            maxAgeMs: hook.maxAgeMs,
            onStale: hook.onStale,
          })),
        });
      });

    const handlePublicHook = (
      request: HttpRequest,
      hookId: string,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        if (!HOOK_ID_PATTERN.test(hookId)) return yield* notFound("Not found");
        const found = yield* store.findHook(hookId);
        if (Option.isNone(found)) return yield* notFound("Not found");
        const hook = found.value;
        const now = yield* Clock.currentTimeMillis;
        const ip = clientIp(request);
        yield* enforceRateLimit(
          `hook:${hookId}`,
          HOOK_REQUESTS_PER_HOOK,
          HOOK_RATE_WINDOW_MS,
          now,
        );
        yield* enforceRateLimit(
          `account-hooks:${hook.accountId}`,
          HOOK_REQUESTS_PER_ACCOUNT,
          HOOK_RATE_WINDOW_MS,
          now,
        );
        yield* enforceRateLimit(
          `hook-ip:${ip}`,
          HOOK_REQUESTS_PER_IP,
          HOOK_RATE_WINDOW_MS,
          now,
        );

        const declaredLength = Number(header(request, "content-length"));
        if (
          request.body.byteLength > HOOK_MAX_BODY_BYTES ||
          (Number.isFinite(declaredLength) && declaredLength > HOOK_MAX_BODY_BYTES)
        )
          return text(413, "Payload Too Large");

        if (hook.verification !== null) {
          if (hook.secret === null) return { status: 401 };
          const secret = yield* openSecret(hook.secret);
          const verified = yield* verifyHook({
            verification: hook.verification,
            secret,
            headers: request.headers,
            body: request.body,
            now,
          });
          if (!verified) return { status: 401 };
        }

        const url = new URL(request.url);
        const delivery: WebhookRelayDelivery = {
          hookId: hook.hookId,
          deliveryId: crypto.randomUUID(),
          method: request.method,
          path: url.pathname,
          query: Object.fromEntries(url.searchParams.entries()),
          headers: relayHeaders(request.headers),
          bodyBase64: encodeBase64(request.body),
          receivedAt: now,
        };
        yield* relay
          .enqueueWebhook(hook.relayStreamId, delivery, {
            maxAgeMs: hook.maxAgeMs,
            onStale: hook.onStale,
          })
          .pipe(
            Effect.mapError(() =>
              unavailable("The webhook relay is unavailable; retry shortly"),
            ),
            Effect.catchCause(() =>
              Effect.fail(unavailable("The webhook relay is unavailable; retry shortly")),
            ),
          );
        return hookResponse(hook.response, request.method);
      });

    const handleGetToken = (
      principal: AccountPrincipal,
      request: HttpRequest,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const body = yield* decodeJson(
          Schema.Struct({ connectionId: Schema.String }),
          request.body,
        );
        const account = yield* twitchAccountFor(principal, body.connectionId);
        const token = yield* accessTokenFor(account, false);
        return json(200, {
          accessToken: token.accessToken,
          expiresAt: token.account.secrets.accessTokenExpiresAt,
          scopes: token.account.scopes,
          twitchUserId: token.account.twitchUserId,
          login: token.account.login,
        });
      });

    const handleHelix = (
      principal: AccountPrincipal,
      request: HttpRequest,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const body = yield* decodeJson(HelixRequest, request.body);
        const account = yield* twitchAccountFor(principal, body.connectionId);
        if (!body.path.startsWith("/helix/") || body.path.startsWith("/helix//"))
          return yield* badRequest("Helix paths must start with /helix/");
        const missing = body.scopes.filter((scope) => !account.scopes.includes(scope));
        if (missing.length > 0)
          return yield* missingScopes("The connection has not granted every requested scope", {
            missing,
          });

        const call = (accessToken: string) =>
          twitch.helix({
            accessToken,
            method: body.method,
            path: body.path,
            ...(body.query === undefined ? {} : { query: body.query }),
            ...(body.body === undefined ? {} : { body: body.body }),
          });

        const first = yield* accessTokenFor(account, false);
        let response = yield* call(first.accessToken).pipe(
          Effect.mapError((failure) =>
            upstreamError("Twitch Helix request failed", {
              status: failure.status,
              body: failure.body,
            }),
          ),
        );
        let refreshed = first.refreshed;
        if (response.status === 401) {
          const retry = yield* accessTokenFor(first.account, true);
          refreshed = true;
          response = yield* call(retry.accessToken).pipe(
            Effect.mapError((failure) =>
              upstreamError("Twitch Helix request failed", {
                status: failure.status,
                body: failure.body,
              }),
            ),
          );
        }
        return json(200, {
          status: response.status,
          body: asJson(response.body),
          refreshed,
        });
      });

    const notifyRevoked = (
      streamId: string,
      connectionId: string,
      type: string,
      providerSubscriptionId: string,
      revokedAt: number,
    ): Effect.Effect<void, HttpError> =>
      relay
        .notify(streamId, {
          _tag: "subscription_revoked",
          connectionId,
          subscriptionType: type,
          providerSubscriptionId,
          revokedAt,
        })
        .pipe(Effect.mapError(() => internalError("The relay could not be notified")));

    const handleRevocation = (
      account: TwitchAccountRow,
      subscription: EventSub.EventSubSubscription,
      now: number,
    ): Effect.Effect<void, HttpError> =>
      Effect.gen(function* () {
        const row = yield* store.findSubscriptionByProviderId(subscription.id);
        if (Option.isNone(row)) {
          yield* store.markSubscriptionRevoked(subscription.id, now, subscription.status);
          return;
        }
        const stored = row.value;
        const reason = subscription.status;

        if (recoverableRevocation(reason)) {
          const recovered = yield* Effect.gen(function* () {
            const conduitId = yield* eventSubConduitId;
            yield* deleteProviderSubscription(subscription.id);
            return yield* createProviderSubscription(
              { type: stored.type, version: stored.version, condition: stored.condition },
              conduitId,
            );
          }).pipe(Effect.result);

          if (recovered._tag === "Success") {
            yield* store.upsertSubscription({
              ...stored,
              providerSubscriptionId: recovered.success.id,
              status: "enabled",
              lastError: null,
              updatedAt: now,
            });
            return;
          }
          yield* store.markSubscriptionRevoked(
            subscription.id,
            now,
            `${reason}: ${recovered.failure.message}`,
          );
        } else {
          yield* store.markSubscriptionRevoked(subscription.id, now, reason);
          if (reason === "authorization_revoked" || reason === "user_removed")
            yield* store.setAccountNeedsReauth(account.id, true, now);
        }

        yield* notifyRevoked(
          account.relayStreamId,
          account.id,
          stored.type,
          subscription.id,
          now,
        );
      });

    /**
     * Reject a condition that would subscribe on behalf of a user who hasn't
     * granted it. Shared by the legacy per-account webhook and the conduit.
     */
    const validateSubscriptionCondition = (
      account: TwitchAccountRow,
      subscription: {
        readonly type: string;
        readonly condition: Readonly<Record<string, string>>;
      },
    ): Effect.Effect<void, HttpError> =>
      Effect.gen(function* () {
        const definition = EventSub.isSubscriptionType(subscription.type)
          ? EventSub.subscriptions[subscription.type]
          : undefined;
        const needsLinkedAccounts =
          definition !== undefined &&
          Object.values(definition.conditionRoles).some((role) => role === "target") &&
          definition.targetPolicy !== "linked-or-any";
        const linkedIds = needsLinkedAccounts
          ? new Set(
              (yield* store.listTwitchAccounts(account.accountId)).map(
                (linked) => linked.twitchUserId,
              ),
            )
          : new Set<string>();
        const invalid = conditionError(
          subscription.type,
          subscription.condition,
          account.twitchUserId,
          linkedIds,
        );
        if (invalid !== undefined) return yield* badRequest(invalid);
      });

    /** Deduplicate and relay one notification that already passed validation. */
    const processNotification = (input: {
      readonly account: TwitchAccountRow;
      readonly subscription: {
        readonly id: string;
        readonly type: string;
        readonly version: string;
        readonly condition: Readonly<Record<string, string>>;
      };
      readonly messageId: string;
      readonly occurredAt: number;
      readonly receivedAt: number;
      readonly payload: unknown;
    }): Effect.Effect<void, HttpError> =>
      Effect.gen(function* () {
        if (!Number.isFinite(input.occurredAt))
          return yield* badRequest("Invalid EventSub timestamp");
        if (yield* store.hasWebhookDelivery(input.messageId)) return;

        const byProvider = yield* store.findSubscriptionByProviderId(input.subscription.id);
        const subscription = Option.isSome(byProvider)
          ? byProvider
          : Option.fromNullishOr(
              (yield* store.listSubscriptions(input.account.id)).find((row) =>
                sameKey(row, {
                  type: input.subscription.type,
                  version: Number(input.subscription.version),
                  condition: input.subscription.condition,
                }),
              ),
            );
        if (Option.isNone(subscription)) {
          yield* store.recordWebhookDelivery(input.messageId, input.account.id, input.receivedAt);
          return;
        }

        const envelope: EventEnvelope = {
          id: `${Protocol.INTEGRATION}:${input.messageId}`,
          integration: Protocol.INTEGRATION,
          topic: Protocol.topicKey(input.subscription.type),
          connectionId: input.account.id,
          occurredAt: input.occurredAt,
          receivedAt: input.receivedAt,
          payload: toRelayPayload(input.payload),
          onStale: subscription.value.onStale,
          maxAgeMs: subscription.value.maxAgeMs,
        };
        yield* relay
          .enqueueEvent(input.account.relayStreamId, envelope)
          .pipe(Effect.mapError(() => internalError("The event could not be queued")));
        yield* store.recordWebhookDelivery(input.messageId, input.account.id, input.receivedAt);
        yield* store.pruneWebhookDeliveries(input.receivedAt - config.retentionMs);
      });

    const handleEventSubNotification = (
      notification: EventSubNotification,
    ): Effect.Effect<void, HttpError> =>
      Effect.gen(function* () {
        const byProvider = yield* store.findSubscriptionByProviderId(
          notification.subscription.id,
        );
        if (Option.isNone(byProvider)) return;
        const account = yield* store.findTwitchAccount(byProvider.value.accountId);
        if (Option.isNone(account)) return;
        yield* validateSubscriptionCondition(account.value, notification.subscription);
        yield* processNotification({
          account: account.value,
          subscription: notification.subscription,
          messageId: notification.messageId,
          occurredAt: notification.messageTimestamp.getTime(),
          receivedAt: notification.receivedAt.getTime(),
          payload: notification.payload,
        });
      });

    const handleWebhook = (
      request: HttpRequest,
      accountId: string,
    ): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const account = yield* store.findTwitchAccount(accountId);
        if (Option.isNone(account)) return yield* notFound("Unknown EventSub endpoint");
        const messageType = header(request, EventSub.MESSAGE_TYPE_HEADER);
        if (messageType === undefined)
          return yield* badRequest("Missing Twitch EventSub headers");
        const now = yield* Clock.currentTimeMillis;
        const webhookSecret = yield* openSecret(account.value.secrets.webhookSecret);

        const delivery = yield* EventSub.decodeWebhook({
          headers: request.headers,
          body: request.body,
          secret: webhookSecret,
          now,
          toleranceMs: config.webhookTimestampToleranceMs,
        }).pipe(
          Effect.mapError((failure) =>
            failure._tag === "WebhookVerificationError"
              ? failure.code === "missing-header" ||
                failure.code === "invalid-timestamp" ||
                failure.code === "crypto-unavailable"
                ? badRequest(failure.message)
                : forbidden(failure.message)
              : badRequest("Invalid EventSub delivery"),
          ),
        );

        yield* validateSubscriptionCondition(account.value, delivery.subscription);

        if (delivery._tag === "verification") {
          if (messageType !== "webhook_callback_verification")
            return yield* badRequest("EventSub message type does not match its body");
          return text(200, delivery.challenge);
        }

        if (delivery._tag === "revocation") {
          if (messageType !== "revocation")
            return yield* badRequest("EventSub message type does not match its body");
          yield* handleRevocation(account.value, delivery.subscription, now);
          return { status: 204 };
        }

        if (messageType !== "notification")
          return yield* badRequest("EventSub message type does not match its body");
        yield* processNotification({
          account: account.value,
          subscription: delivery.subscription,
          messageId: delivery.messageId,
          occurredAt: delivery.messageTimestamp.getTime(),
          receivedAt: now,
          payload: delivery.event,
        });
        return { status: 204 };
      });

    const route = (request: HttpRequest): Effect.Effect<HttpResponse, HttpError> =>
      Effect.gen(function* () {
        const url = new URL(request.url);
        const path = url.pathname;
        const hookRoute = /^\/hooks\/([^/]+)$/.exec(path);
        if (hookRoute !== null) {
          const hookId = hookRoute[1];
          if (hookId === undefined) return yield* notFound("Not found");
          return yield* handlePublicHook(request, decodeURIComponent(hookId));
        }
        if (request.method === "GET" && path === "/health")
          return json(200, { ok: true, service: "ballast-cloud" });
        if (request.method === "GET" && path === "/")
          return json(200, { name: "Ballast cloud", version: 1 });
        if (request.method === "GET") {
          const linkPage = shareLinkPage(url.origin, path);
          if (linkPage !== undefined) return linkPage;
        }

        // The cloud's own authorization server (decision 0017). These routes are
        // unauthenticated by design; the grants authenticate themselves.
        const oauthRoute = oauth.route(request, url);
        if (oauthRoute !== undefined) return yield* oauthRoute;

        if (request.method === "GET" && path === "/oauth/twitch/callback")
          return yield* handleOAuthCallback(request, url);

        const webhook = /^\/webhooks\/twitch\/eventsub\/([^/]+)$/.exec(path);
        if (request.method === "POST" && webhook !== null) {
          const accountId = webhook[1];
          if (accountId === undefined) return yield* badRequest("Missing connection id");
          return yield* handleWebhook(request, decodeURIComponent(accountId));
        }

        // Publishing a share needs a signed-in person; reading one needs only its code (decision 0014).
        const codeRoute = shares?.publicRoute(request, url);
        if (codeRoute !== undefined) return yield* codeRoute;
        if (shares !== undefined && (path === "/api/shares" || path.startsWith("/api/shares/"))) {
          const principal = yield* authenticatePerson(request);
          const shareRoute = shares.route(principal, request, url);
          if (shareRoute !== undefined) return yield* shareRoute;
          return yield* notFound("Not found");
        }

        if (request.method === "GET" && path === OAUTH_ACCOUNT_PATH) {
          const principal = yield* tokens.authenticateRequest(request);
          const account = yield* store.findAccount(principal.accountId);
          if (Option.isNone(account)) return yield* unauthorized();
          return json(200, {
            id: account.value.id,
            login: account.value.username,
            displayName: account.value.name,
          });
        }

        const principal = yield* authenticateAccount(request);
        if (request.method === "GET" && path === "/api/connections")
          return yield* handleListConnections(principal);
        if (request.method === "POST" && path === "/api/twitch/authorize")
          return yield* handleTwitchAuthorize(principal, request);
        if (request.method === "POST" && path === "/api/hooks/register")
          return yield* handleRegisterHooks(principal, request);
        if (request.method === "POST" && path === "/api/hooks/unregister")
          return yield* handleUnregisterHooks(principal, request);
        if (request.method === "GET" && path === "/api/hooks")
          return yield* handleListHooks(principal);
        if (request.method === "POST" && path === "/api/tokens/twitch")
          return yield* handleGetToken(principal, request);
        if (request.method === "POST" && path === "/api/twitch/helix")
          return yield* handleHelix(principal, request);
        if (request.method === "POST" && path === "/api/twitch/subscriptions/reconcile") {
          const body = yield* decodeJson(ReconcileSubscriptionsRequest, request.body);
          return yield* reconcileSubscriptions(principal, body);
        }
        return yield* notFound("Not found");
      });

    const fetch = (request: HttpRequest): Effect.Effect<HttpResponse> =>
      route(request).pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          if (error instanceof HttpError) return Effect.succeed(errorResponse(error));
          return Effect.logError("Unhandled Ballast cloud error", cause).pipe(
            Effect.as(errorResponse(internalError())),
          );
        }),
      );

    return { fetch, authenticateRelay, handleEventSubNotification };
  });
