import { Context, Effect, Option, Schema } from "effect";

import { WebhookStaticResponse } from "@ballast/cloud-protocol";

import { SealedSecret } from "./secrets.ts";

/** A person: the owner of machines, connections, hooks and shares (decision 0015). */
export const AccountRow = Schema.Struct({
  id: Schema.String,
  /** Display handle. Always present; falls back to the id. */
  username: Schema.String,
  name: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type AccountRow = typeof AccountRow.Type;

/** A sign-in identity linked to an account, keyed by the issuer's subject. */
export const AccountIdentityRow = Schema.Struct({
  accountId: Schema.String,
  issuer: Schema.String,
  subject: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type AccountIdentityRow = typeof AccountIdentityRow.Type;

export const AccountSecrets = Schema.Struct({
  refreshToken: SealedSecret,
  accessToken: Schema.NullOr(SealedSecret),
  accessTokenExpiresAt: Schema.Number,
  webhookSecret: SealedSecret,
});
export type AccountSecrets = typeof AccountSecrets.Type;

export const TwitchAccountRow = Schema.Struct({
  id: Schema.String,
  accountId: Schema.String,
  twitchUserId: Schema.String,
  login: Schema.String,
  displayName: Schema.String,
  scopes: Schema.Array(Schema.String),
  secrets: AccountSecrets,
  /** The Durable Object that holds this connection's relay stream. */
  relayStreamId: Schema.String,
  /** Set when Twitch revoked the authorization and the user must reconnect. */
  needsReauth: Schema.Boolean,
  /** Token-refresh lease holder. Only this value may commit refreshed secrets. */
  refreshLock: Schema.NullOr(Schema.String),
  refreshLockUntil: Schema.Number,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type TwitchAccountRow = typeof TwitchAccountRow.Type;

export const MachineRow = Schema.Struct({
  id: Schema.String,
  accountId: Schema.String,
  name: Schema.String,
  /** Stable per-install key; re-signing in reuses the row (decision 0017). */
  machineKey: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  lastSeenAt: Schema.Number,
});
export type MachineRow = typeof MachineRow.Type;

export const AuthPurpose = Schema.Literals(["device"]);
export type AuthPurpose = typeof AuthPurpose.Type;

/** An Anomaly sign-in in flight for a device authorization. */
export const AuthSignInRow = Schema.Struct({
  state: Schema.String,
  purpose: AuthPurpose,
  /** Sealed JSON; see `oauth/device.ts`. */
  payload: Schema.String,
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
});
export type AuthSignInRow = typeof AuthSignInRow.Type;

/** A device authorization wait (RFC 8628). */
export const DeviceAuthorizationRow = Schema.Struct({
  deviceCodeHash: Schema.String,
  userCodeHash: Schema.String,
  clientId: Schema.String,
  machineName: Schema.String,
  platform: Schema.NullOr(Schema.String),
  machineKey: Schema.String,
  scopes: Schema.Array(Schema.String),
  status: Schema.Literals(["pending", "approved", "consumed", "denied"]),
  accountId: Schema.NullOr(Schema.String),
  machineId: Schema.NullOr(Schema.String),
  intervalSeconds: Schema.Number,
  lastPolledAt: Schema.NullOr(Schema.Number),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  approvedAt: Schema.NullOr(Schema.Number),
});
export type DeviceAuthorizationRow = typeof DeviceAuthorizationRow.Type;

/** One access or refresh token, stored as a peppered hash (decision 0017). */
export const OAuthTokenRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["access", "refresh"]),
  tokenHash: Schema.String,
  familyId: Schema.String,
  clientId: Schema.String,
  accountId: Schema.String,
  machineId: Schema.NullOr(Schema.String),
  scopes: Schema.Array(Schema.String),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  lastUsedAt: Schema.NullOr(Schema.Number),
  revokedAt: Schema.NullOr(Schema.Number),
});
export type OAuthTokenRow = typeof OAuthTokenRow.Type;

export const OAuthStateRow = Schema.Struct({
  state: Schema.String,
  scopes: Schema.Array(Schema.String),
  redirectUri: Schema.String,
  /** The account connecting Twitch (decision 0015). */
  accountId: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
});
export type OAuthStateRow = typeof OAuthStateRow.Type;

export const SubscriptionRow = Schema.Struct({
  id: Schema.String,
  accountId: Schema.String,
  type: Schema.String,
  version: Schema.Number,
  condition: Schema.Record(Schema.String, Schema.String),
  cost: Schema.Number,
  providerSubscriptionId: Schema.NullOr(Schema.String),
  status: Schema.Literals(["pending", "enabled", "revoked", "error"]),
  onStale: Schema.Literals(["drop", "deliver"]),
  maxAgeMs: Schema.Number,
  lastError: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type SubscriptionRow = typeof SubscriptionRow.Type;

/**
 * One client (project/script) that wants a provider subscription to exist.
 * Provider subscriptions are shared; an owner link carries that client's
 * freshness policy. The row is deleted when the last owner goes away.
 */
export const SubscriptionOwnerRow = Schema.Struct({
  subscriptionId: Schema.String,
  owner: Schema.String,
  onStale: Schema.Literals(["drop", "deliver"]),
  maxAgeMs: Schema.Number,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type SubscriptionOwnerRow = typeof SubscriptionOwnerRow.Type;

/** Verification config stored in D1; the secret lives in a sealed column. */
export const HookVerificationConfig = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("shared-secret"),
    header: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("hmac-sha256"),
    header: Schema.String,
    encoding: Schema.Literals(["hex", "base64"]),
    prefix: Schema.optionalKey(Schema.String),
    timestampHeader: Schema.optionalKey(Schema.String),
    toleranceSeconds: Schema.optionalKey(Schema.Number),
  }),
]);
export type HookVerificationConfig = typeof HookVerificationConfig.Type;

export const WebhookHookRow = Schema.Struct({
  id: Schema.String,
  /** The account that owns the hook and may read its stream. */
  accountId: Schema.String,
  /** The Durable Object that holds this hook's relay stream. */
  relayStreamId: Schema.String,
  hookId: Schema.String,
  label: Schema.NullOr(Schema.String),
  verification: Schema.NullOr(HookVerificationConfig),
  secret: Schema.NullOr(SealedSecret),
  response: Schema.NullOr(WebhookStaticResponse),
  maxAgeMs: Schema.Number,
  onStale: Schema.Literals(["drop", "deliver"]),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type WebhookHookRow = typeof WebhookHookRow.Type;

/**
 * Durable storage for everything except relay logs. Each relay log lives in
 * its own stream Durable Object so hot event traffic never touches D1.
 */
export interface CloudStoreService {
  // OAuth states
  readonly insertOAuthState: (row: OAuthStateRow) => Effect.Effect<void>;
  readonly takeOAuthState: (
    state: string,
    now: number,
  ) => Effect.Effect<Option.Option<OAuthStateRow>>;

  // Accounts and Twitch connections
  readonly upsertAccount: (row: AccountRow) => Effect.Effect<void>;
  readonly findAccount: (id: string) => Effect.Effect<Option.Option<AccountRow>>;
  readonly findAccountByIdentity: (
    issuer: string,
    subject: string,
  ) => Effect.Effect<Option.Option<AccountRow>>;
  /**
   * Find the account for an identity, creating both when it is new. Display
   * fields refresh only when the sign-in provided them.
   */
  readonly upsertIdentityAccount: (input: {
    readonly account: AccountRow;
    readonly identity: AccountIdentityRow;
  }) => Effect.Effect<AccountRow>;
  readonly upsertTwitchAccount: (row: TwitchAccountRow) => Effect.Effect<void>;
  readonly findTwitchAccount: (
    id: string,
  ) => Effect.Effect<Option.Option<TwitchAccountRow>>;
  /** Twitch user ids are globally unique so a connection cannot be copied. */
  readonly findTwitchAccountByTwitchUser: (
    twitchUserId: string,
  ) => Effect.Effect<Option.Option<TwitchAccountRow>>;
  readonly listTwitchAccounts: (
    accountId: string,
  ) => Effect.Effect<ReadonlyArray<TwitchAccountRow>>;
  /**
   * Commit refreshed token material. When `lockToken` is provided the update
   * only applies while that token still holds the account's refresh lease,
   * returning false if another request took over. Returns true otherwise.
   */
  readonly updateAccountSecrets: (
    id: string,
    secrets: AccountSecrets,
    updatedAt: number,
    lockToken?: string,
  ) => Effect.Effect<boolean>;
  readonly setAccountNeedsReauth: (
    id: string,
    needsReauth: boolean,
    updatedAt: number,
  ) => Effect.Effect<void>;

  /**
   * Acquire the per-account refresh lease if it is free or expired. The lease
   * stops two Workers refreshing the same rotating refresh token at once.
   */
  readonly tryAcquireRefreshLock: (
    id: string,
    lockToken: string,
    now: number,
    lockUntil: number,
  ) => Effect.Effect<boolean>;
  readonly releaseRefreshLock: (
    id: string,
    lockToken: string,
  ) => Effect.Effect<void>;

  // Generic webhooks (account-owned; hook ids are globally unique)
  readonly listHooks: (accountId: string) => Effect.Effect<ReadonlyArray<WebhookHookRow>>;
  readonly findHook: (hookId: string) => Effect.Effect<Option.Option<WebhookHookRow>>;
  /**
   * Insert or update one hook, keyed by its globally unique hook_id. Returns
   * false when that id is already owned by another account. An update keeps
   * the row id, relay stream and creation time, so buffered deliveries survive.
   */
  readonly upsertHook: (row: WebhookHookRow) => Effect.Effect<boolean>;
  /** Delete the given hook ids of one account; unknown ids are ignored. */
  readonly deleteHooks: (accountId: string, hookIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly pruneHooks: (before: number) => Effect.Effect<void>;

  // Machines (decision 0017)
  readonly upsertMachine: (row: {
    readonly id: string;
    readonly accountId: string;
    readonly name: string;
    readonly machineKey: string;
    readonly now: number;
  }) => Effect.Effect<MachineRow>;
  readonly findMachine: (id: string) => Effect.Effect<Option.Option<MachineRow>>;
  readonly touchMachine: (id: string, now: number) => Effect.Effect<void>;

  // Anomaly sign-in for device approval (decision 0017)
  readonly insertAuthSignIn: (row: AuthSignInRow) => Effect.Effect<void>;
  /** Single use: the row is deleted; expired rows are not returned. */
  readonly takeAuthSignIn: (state: string, now: number) => Effect.Effect<Option.Option<AuthSignInRow>>;

  // Device authorization and tokens (decision 0017)
  readonly insertDeviceAuthorization: (row: DeviceAuthorizationRow) => Effect.Effect<void>;
  readonly findDeviceAuthorizationByUserCodeHash: (
    userCodeHash: string,
  ) => Effect.Effect<Option.Option<DeviceAuthorizationRow>>;
  readonly findDeviceAuthorizationByDeviceCodeHash: (
    deviceCodeHash: string,
  ) => Effect.Effect<Option.Option<DeviceAuthorizationRow>>;
  readonly markDeviceAuthorizationPolled: (deviceCodeHash: string, now: number) => Effect.Effect<void>;
  readonly approveDeviceAuthorization: (
    deviceCodeHash: string,
    accountId: string,
    machineId: string | null,
    now: number,
  ) => Effect.Effect<void>;
  /** True when this call marked the code consumed; only then may tokens be issued. */
  readonly consumeDeviceAuthorization: (deviceCodeHash: string) => Effect.Effect<boolean>;
  readonly pruneDeviceAuthorizations: (now: number) => Effect.Effect<void>;

  readonly insertOAuthToken: (row: OAuthTokenRow) => Effect.Effect<void>;
  readonly findOAuthTokenByHash: (
    tokenHash: string,
  ) => Effect.Effect<Option.Option<OAuthTokenRow>>;
  readonly touchOAuthToken: (id: string, now: number) => Effect.Effect<void>;
  readonly revokeOAuthToken: (id: string, now: number) => Effect.Effect<void>;
  readonly revokeOAuthTokenFamily: (familyId: string, now: number) => Effect.Effect<void>;
  readonly pruneOAuthTokens: (now: number) => Effect.Effect<void>;

  // Rate limits
  /**
   * Increment a fixed-window counter and return the new count. Starting a new
   * window resets the count to one.
   */
  readonly incrementRateLimit: (input: {
    readonly key: string;
    readonly windowStart: number;
    readonly expiresAt: number;
  }) => Effect.Effect<number>;
  readonly pruneRateLimits: (before: number) => Effect.Effect<void>;

  // EventSub subscriptions
  readonly listSubscriptions: (accountId: string) => Effect.Effect<ReadonlyArray<SubscriptionRow>>;
  readonly findSubscriptionByProviderId: (
    providerId: string,
  ) => Effect.Effect<Option.Option<SubscriptionRow>>;
  readonly upsertSubscription: (row: SubscriptionRow) => Effect.Effect<void>;
  readonly deleteSubscription: (id: string) => Effect.Effect<void>;
  readonly listSubscriptionOwners: (
    accountId: string,
  ) => Effect.Effect<ReadonlyArray<SubscriptionOwnerRow>>;
  readonly upsertSubscriptionOwner: (row: SubscriptionOwnerRow) => Effect.Effect<void>;
  readonly deleteSubscriptionOwner: (
    subscriptionId: string,
    owner: string,
  ) => Effect.Effect<void>;
  readonly markSubscriptionRevoked: (
    providerId: string,
    now: number,
    reason?: string,
  ) => Effect.Effect<void>;

  // Webhook dedupe
  readonly hasWebhookDelivery: (messageId: string) => Effect.Effect<boolean>;
  readonly recordWebhookDelivery: (
    messageId: string,
    accountId: string,
    receivedAt: number,
  ) => Effect.Effect<boolean>;
  readonly pruneWebhookDeliveries: (before: number) => Effect.Effect<void>;
}

export class CloudStore extends Context.Service<CloudStore, CloudStoreService>()(
  "Ballast/CloudStore",
) {}
