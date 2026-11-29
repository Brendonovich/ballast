import type * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect, Layer, Option, Schema } from "effect";

import { WebhookStaticResponse as WebhookStaticResponseSchema } from "@ballast/cloud-protocol";

import {
  AccountSecrets,
  CloudStore,
  HookVerificationConfig,
  MachineRow,
  AccountSessionRow,
  AuthCodeRow,
  AuthSignInRow,
  type AccountRow,
  type CloudStoreService,
  type OAuthStateRow,
  type SubscriptionOwnerRow,
  type SubscriptionRow,
  type TwitchAccountRow,
  type WebhookHookRow,
} from "./store.ts";

type QueryDatabase = Cloudflare.D1.QueryDatabaseClient;
type D1Raw = Effect.Success<QueryDatabase["raw"]>;

const encodeJson = (value: unknown): string => JSON.stringify(value) ?? "null";

const encodeCondition = (condition: Readonly<Record<string, string>>): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.keys(condition)
        .sort()
        .map((key) => [key, condition[key]]),
    ),
  );

const AccountDb = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  name: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});

const TwitchAccountDb = Schema.Struct({
  id: Schema.String,
  accountId: Schema.String,
  twitchUserId: Schema.String,
  login: Schema.String,
  displayName: Schema.String,
  scopesJson: Schema.String,
  secretsJson: Schema.String,
  machineId: Schema.NullOr(Schema.String),
  needsReauth: Schema.Number,
  refreshLock: Schema.NullOr(Schema.String),
  refreshLockUntil: Schema.Number,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});

const SubscriptionDb = Schema.Struct({
  id: Schema.String,
  accountId: Schema.String,
  machineId: Schema.String,
  type: Schema.String,
  version: Schema.Number,
  conditionJson: Schema.String,
  cost: Schema.Number,
  providerSubscriptionId: Schema.NullOr(Schema.String),
  status: Schema.Literals(["pending", "enabled", "revoked", "error"]),
  onStale: Schema.Literals(["drop", "deliver"]),
  maxAgeMs: Schema.Number,
  lastError: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});

const SubscriptionOwnerDb = Schema.Struct({
  subscriptionId: Schema.String,
  owner: Schema.String,
  onStale: Schema.Literals(["drop", "deliver"]),
  maxAgeMs: Schema.Number,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});

const WebhookHookDb = Schema.Struct({
  id: Schema.String,
  machineId: Schema.String,
  hookId: Schema.String,
  label: Schema.NullOr(Schema.String),
  verificationJson: Schema.NullOr(Schema.String),
  secretCiphertext: Schema.NullOr(Schema.String),
  secretIv: Schema.NullOr(Schema.String),
  responseJson: Schema.NullOr(Schema.String),
  maxAgeMs: Schema.Number,
  onStale: Schema.Literals(["drop", "deliver"]),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});

const hookFromDb = (row: unknown): WebhookHookRow => {
  const decoded = decode(WebhookHookDb, row);
  return {
    id: decoded.id,
    machineId: decoded.machineId,
    hookId: decoded.hookId,
    label: decoded.label,
    verification:
      decoded.verificationJson === null
        ? null
        : decodeJson(HookVerificationConfig, decoded.verificationJson),
    secret:
      decoded.secretCiphertext === null || decoded.secretIv === null
        ? null
        : { ciphertext: decoded.secretCiphertext, iv: decoded.secretIv },
    response:
      decoded.responseJson === null
        ? null
        : decodeJson(WebhookStaticResponseSchema, decoded.responseJson),
    maxAgeMs: decoded.maxAgeMs,
    onStale: decoded.onStale,
    createdAt: decoded.createdAt,
    updatedAt: decoded.updatedAt,
  };
};

const decode = <A, I>(schema: Schema.Codec<A, I>, value: unknown): A =>
  Schema.decodeUnknownSync(schema)(value);

const decodeJson = <A, I>(schema: Schema.Codec<A, I>, value: string): A =>
  Schema.decodeUnknownSync(Schema.fromJsonString(schema))(value);

const accountToValues = (row: TwitchAccountRow) => [
  row.id,
  row.accountId,
  row.twitchUserId,
  row.login,
  row.displayName,
  encodeJson(row.scopes),
  encodeJson(row.secrets),
  row.machineId,
  row.needsReauth ? 1 : 0,
  row.refreshLock,
  row.refreshLockUntil,
  row.createdAt,
  row.updatedAt,
];

const accountFromDb = (row: unknown): TwitchAccountRow => {
  const decoded = decode(TwitchAccountDb, row);
  return {
    id: decoded.id,
    accountId: decoded.accountId,
    twitchUserId: decoded.twitchUserId,
    login: decoded.login,
    displayName: decoded.displayName,
    scopes: decodeJson(Schema.Array(Schema.String), decoded.scopesJson),
    secrets: decodeJson(AccountSecrets, decoded.secretsJson),
    machineId: decoded.machineId,
    needsReauth: decoded.needsReauth === 1,
    refreshLock: decoded.refreshLock,
    refreshLockUntil: decoded.refreshLockUntil,
    createdAt: decoded.createdAt,
    updatedAt: decoded.updatedAt,
  };
};

const subscriptionFromDb = (row: unknown): SubscriptionRow => {
  const decoded = decode(SubscriptionDb, row);
  return {
    id: decoded.id,
    accountId: decoded.accountId,
    machineId: decoded.machineId,
    type: decoded.type,
    version: decoded.version,
    condition: decodeJson(Schema.Record(Schema.String, Schema.String), decoded.conditionJson),
    cost: decoded.cost,
    providerSubscriptionId: decoded.providerSubscriptionId,
    status: decoded.status,
    onStale: decoded.onStale,
    maxAgeMs: decoded.maxAgeMs,
    lastError: decoded.lastError,
    createdAt: decoded.createdAt,
    updatedAt: decoded.updatedAt,
  };
};

const ownerFromDb = (row: unknown): SubscriptionOwnerRow =>
  decode(SubscriptionOwnerDb, row);

const accountOfDb = (row: unknown): AccountRow => decode(AccountDb, row);

const authSignInOfDb = (row: unknown): AuthSignInRow => decode(AuthSignInRow, row);

const authCodeOfDb = (row: unknown): AuthCodeRow => decode(AuthCodeRow, row);

const accountSessionOfDb = (row: unknown): AccountSessionRow =>
  decode(AccountSessionRow, row);

const subscriptionToValues = (row: SubscriptionRow) => [
  row.id,
  row.accountId,
  row.machineId,
  row.type,
  row.version,
  encodeCondition(row.condition),
  row.cost,
  row.providerSubscriptionId,
  row.status,
  row.onStale,
  row.maxAgeMs,
  row.lastError,
  row.createdAt,
  row.updatedAt,
];

export const makeD1CloudStore = (raw: D1Raw): CloudStoreService => {
  const first = <A = unknown>(query: string, ...values: ReadonlyArray<unknown>) =>
    Effect.promise(() => raw.prepare(query).bind(...values).first<A>());
  const all = <A = unknown>(query: string, ...values: ReadonlyArray<unknown>) =>
    Effect.promise(() => raw.prepare(query).bind(...values).all<A>());
  const run = (query: string, ...values: ReadonlyArray<unknown>) =>
    Effect.promise(() => raw.prepare(query).bind(...values).run());

  const findOne = <A>(effect: Effect.Effect<unknown | null>, decodeRow: (row: unknown) => A) =>
    effect.pipe(
      Effect.map((row) => (row === null ? Option.none<A>() : Option.some(decodeRow(row)))),
    );

  return {
    insertOAuthState: (row) =>
      run(
        "INSERT INTO oauth_states (state, scopes_json, redirect_uri, account_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(state) DO UPDATE SET scopes_json = excluded.scopes_json, redirect_uri = excluded.redirect_uri, account_id = excluded.account_id, created_at = excluded.created_at, expires_at = excluded.expires_at",
        row.state,
        encodeJson(row.scopes),
        row.redirectUri,
        row.accountId,
        row.createdAt,
        row.expiresAt,
      ).pipe(Effect.asVoid),

    takeOAuthState: (state, now) =>
      Effect.gen(function* () {
        const row = yield* first(
          "SELECT state, scopes_json AS scopesJson, redirect_uri AS redirectUri, account_id AS accountId, created_at AS createdAt, expires_at AS expiresAt FROM oauth_states WHERE state = ?",
          state,
        );
        if (row === null) return Option.none<OAuthStateRow>();
        yield* run("DELETE FROM oauth_states WHERE state = ?", state);
        const decoded = decode(
          Schema.Struct({
            state: Schema.String,
            scopesJson: Schema.String,
            redirectUri: Schema.String,
            accountId: Schema.NullOr(Schema.String),
            createdAt: Schema.Number,
            expiresAt: Schema.Number,
          }),
          row,
        );
        if (decoded.expiresAt <= now) return Option.none<OAuthStateRow>();
        return Option.some({
          state: decoded.state,
          scopes: decodeJson(Schema.Array(Schema.String), decoded.scopesJson),
          redirectUri: decoded.redirectUri,
          accountId: decoded.accountId,
          createdAt: decoded.createdAt,
          expiresAt: decoded.expiresAt,
        });
      }),

    upsertAccount: (row) =>
      run(
        "INSERT INTO users (id, username, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET username = excluded.username, name = excluded.name, updated_at = excluded.updated_at",
        row.id,
        row.username,
        row.name,
        row.createdAt,
        row.updatedAt,
      ).pipe(Effect.asVoid),

    findAccount: (id) =>
      findOne(
        first(
          "SELECT id, username, name, created_at AS createdAt, updated_at AS updatedAt FROM users WHERE id = ?",
          id,
        ),
        accountOfDb,
      ),

    findAccountByIdentity: (issuer, subject) =>
      findOne(
        first(
          "SELECT a.id, a.username, a.name, a.created_at AS createdAt, a.updated_at AS updatedAt FROM account_identities i JOIN users a ON a.id = i.account_id WHERE i.issuer = ? AND i.subject = ?",
          issuer,
          subject,
        ),
        accountOfDb,
      ),

    upsertIdentityAccount: ({ account, identity }) =>
      Effect.gen(function* () {
        const existing = yield* findOne(
          first(
            "SELECT a.id, a.username, a.name, a.created_at AS createdAt, a.updated_at AS updatedAt FROM account_identities i JOIN users a ON a.id = i.account_id WHERE i.issuer = ? AND i.subject = ?",
            identity.issuer,
            identity.subject,
          ),
          accountOfDb,
        );
        if (Option.isSome(existing)) {
          yield* run(
            "UPDATE users SET username = ?, name = ?, updated_at = ? WHERE id = ?",
            account.username,
            account.name,
            account.updatedAt,
            existing.value.id,
          );
          return {
            ...existing.value,
            username: account.username,
            name: account.name,
            updatedAt: account.updatedAt,
          };
        }
        yield* run(
          "INSERT INTO users (id, username, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET username = excluded.username, name = excluded.name, updated_at = excluded.updated_at",
          account.id,
          account.username,
          account.name,
          account.createdAt,
          account.updatedAt,
        );
        const inserted = yield* run(
          "INSERT INTO account_identities (account_id, issuer, subject, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(issuer, subject) DO NOTHING",
          identity.accountId,
          identity.issuer,
          identity.subject,
          identity.createdAt,
          identity.updatedAt,
        );
        const stored = yield* findOne(
          first(
            "SELECT a.id, a.username, a.name, a.created_at AS createdAt, a.updated_at AS updatedAt FROM account_identities i JOIN users a ON a.id = i.account_id WHERE i.issuer = ? AND i.subject = ?",
            identity.issuer,
            identity.subject,
          ),
          accountOfDb,
        );
        if (Option.isNone(stored)) return yield* Effect.die(new Error("identity account disappeared"));
        // A concurrent sign-in won the identity; this request's account is unreferenced.
        if ((inserted.meta.changes ?? 0) === 0 && stored.value.id !== account.id)
          yield* run("DELETE FROM users WHERE id = ?", account.id);
        return stored.value;
      }),

    upsertTwitchAccount: (row) =>
      run(
        "INSERT INTO twitch_accounts (id, account_id, twitch_user_id, login, display_name, scopes_json, secrets_json, machine_id, needs_reauth, refresh_lock, refresh_lock_until, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id, twitch_user_id = excluded.twitch_user_id, login = excluded.login, display_name = excluded.display_name, scopes_json = excluded.scopes_json, secrets_json = excluded.secrets_json, machine_id = excluded.machine_id, needs_reauth = excluded.needs_reauth, refresh_lock = excluded.refresh_lock, refresh_lock_until = excluded.refresh_lock_until, updated_at = excluded.updated_at",
        ...accountToValues(row),
      ).pipe(Effect.asVoid),

    findTwitchAccount: (id) =>
      findOne(
        first(
          "SELECT id, account_id AS accountId, twitch_user_id AS twitchUserId, login, display_name AS displayName, scopes_json AS scopesJson, secrets_json AS secretsJson, machine_id AS machineId, needs_reauth AS needsReauth, refresh_lock AS refreshLock, refresh_lock_until AS refreshLockUntil, created_at AS createdAt, updated_at AS updatedAt FROM twitch_accounts WHERE id = ?",
          id,
        ),
        accountFromDb,
      ),

    findTwitchAccountByTwitchUser: (twitchUserId) =>
      findOne(
        first(
          "SELECT id, account_id AS accountId, twitch_user_id AS twitchUserId, login, display_name AS displayName, scopes_json AS scopesJson, secrets_json AS secretsJson, machine_id AS machineId, needs_reauth AS needsReauth, refresh_lock AS refreshLock, refresh_lock_until AS refreshLockUntil, created_at AS createdAt, updated_at AS updatedAt FROM twitch_accounts WHERE twitch_user_id = ?",
          twitchUserId,
        ),
        accountFromDb,
      ),

    listTwitchAccounts: (accountId) =>
      all(
        "SELECT id, account_id AS accountId, twitch_user_id AS twitchUserId, login, display_name AS displayName, scopes_json AS scopesJson, secrets_json AS secretsJson, machine_id AS machineId, needs_reauth AS needsReauth, refresh_lock AS refreshLock, refresh_lock_until AS refreshLockUntil, created_at AS createdAt, updated_at AS updatedAt FROM twitch_accounts WHERE account_id = ? ORDER BY created_at",
        accountId,
      ).pipe(Effect.map((result) => result.results.map(accountFromDb))),

    updateAccountSecrets: (id, secrets, updatedAt, lockToken) =>
      run(
        lockToken === undefined
          ? "UPDATE twitch_accounts SET secrets_json = ?, updated_at = ? WHERE id = ?"
          : "UPDATE twitch_accounts SET secrets_json = ?, updated_at = ?, refresh_lock = NULL, refresh_lock_until = 0 WHERE id = ? AND refresh_lock = ?",
        ...(lockToken === undefined
          ? [encodeJson(secrets), updatedAt, id]
          : [encodeJson(secrets), updatedAt, id, lockToken]),
      ).pipe(Effect.map((result) => (result.meta.changes ?? 0) > 0)),

    updateAccountMachine: (id, machineId, updatedAt) =>
      run(
        "UPDATE twitch_accounts SET machine_id = ?, updated_at = ? WHERE id = ?",
        machineId,
        updatedAt,
        id,
      ).pipe(Effect.asVoid),

    setAccountNeedsReauth: (id, needsReauth, updatedAt) =>
      run(
        "UPDATE twitch_accounts SET needs_reauth = ?, updated_at = ? WHERE id = ?",
        needsReauth ? 1 : 0,
        updatedAt,
        id,
      ).pipe(Effect.asVoid),

    tryAcquireRefreshLock: (id, lockToken, now, lockUntil) =>
      run(
        "UPDATE twitch_accounts SET refresh_lock = ?, refresh_lock_until = ? WHERE id = ? AND (refresh_lock IS NULL OR refresh_lock_until <= ?)",
        lockToken,
        lockUntil,
        id,
        now,
      ).pipe(Effect.map((result) => (result.meta.changes ?? 0) > 0)),

    releaseRefreshLock: (id, lockToken) =>
      run(
        "UPDATE twitch_accounts SET refresh_lock = NULL, refresh_lock_until = 0 WHERE id = ? AND refresh_lock = ?",
        id,
        lockToken,
      ).pipe(Effect.asVoid),

    incrementRateLimit: ({ key, windowStart, expiresAt }) =>
      first<{ count: number }>(
        "INSERT INTO rate_limits (key, count, window_start, expires_at) VALUES (?, 1, ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET " +
          "count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END, " +
          "window_start = excluded.window_start, expires_at = excluded.expires_at " +
          "RETURNING count",
        key,
        windowStart,
        expiresAt,
      ).pipe(
        Effect.map((row) => {
          if (row === null) throw new Error("rate_limits upsert returned no row");
          return row.count;
        }),
      ),

    pruneRateLimits: (before) =>
      run("DELETE FROM rate_limits WHERE expires_at < ?", before).pipe(Effect.asVoid),

    listHooks: (machineId) =>
      all(
        "SELECT id, machine_id AS machineId, hook_id AS hookId, label, verification_json AS verificationJson, secret_ciphertext AS secretCiphertext, secret_iv AS secretIv, response_json AS responseJson, max_age_ms AS maxAgeMs, on_stale AS onStale, created_at AS createdAt, updated_at AS updatedAt FROM webhook_hooks WHERE machine_id = ? ORDER BY created_at",
        machineId,
      ).pipe(Effect.map((result) => result.results.map(hookFromDb))),

    findHook: (machineId, hookId) =>
      findOne(
        first(
          "SELECT id, machine_id AS machineId, hook_id AS hookId, label, verification_json AS verificationJson, secret_ciphertext AS secretCiphertext, secret_iv AS secretIv, response_json AS responseJson, max_age_ms AS maxAgeMs, on_stale AS onStale, created_at AS createdAt, updated_at AS updatedAt FROM webhook_hooks WHERE machine_id = ? AND hook_id = ?",
          machineId,
          hookId,
        ),
        hookFromDb,
      ),

    replaceHooks: (machineId, rows) =>
      Effect.gen(function* () {
        yield* run("DELETE FROM webhook_hooks WHERE machine_id = ?", machineId);
        for (const row of rows) {
          yield* run(
            "INSERT INTO webhook_hooks (id, machine_id, hook_id, label, verification_json, secret_ciphertext, secret_iv, response_json, max_age_ms, on_stale, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            row.id,
            machineId,
            row.hookId,
            row.label,
            row.verification === null ? null : encodeJson(row.verification),
            row.secret?.ciphertext ?? null,
            row.secret?.iv ?? null,
            row.response === null ? null : encodeJson(row.response),
            row.maxAgeMs,
            row.onStale,
            row.createdAt,
            row.updatedAt,
          );
        }
      }),

    deleteHooks: (machineId, hookIds) =>
      Effect.gen(function* () {
        for (const hookId of hookIds)
          yield* run(
            "DELETE FROM webhook_hooks WHERE machine_id = ? AND hook_id = ?",
            machineId,
            hookId,
          );
      }),

    pruneHooks: (before) =>
      run("DELETE FROM webhook_hooks WHERE updated_at < ?", before).pipe(Effect.asVoid),

    insertMachine: (row) =>
      run(
        "INSERT INTO machines (id, account_id, name, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
        row.id,
        row.accountId,
        row.name,
        row.tokenHash,
        row.createdAt,
        row.lastSeenAt,
      ).pipe(Effect.asVoid),

    findMachine: (id) =>
      findOne(
        first(
          "SELECT id, account_id AS accountId, name, token_hash AS tokenHash, created_at AS createdAt, last_seen_at AS lastSeenAt FROM machines WHERE id = ?",
          id,
        ),
        (row) => decode(MachineRow, row),
      ),

    findMachineByTokenHash: (tokenHash) =>
      findOne(
        first(
          "SELECT id, account_id AS accountId, name, token_hash AS tokenHash, created_at AS createdAt, last_seen_at AS lastSeenAt FROM machines WHERE token_hash = ?",
          tokenHash,
        ),
        (row) => decode(MachineRow, row),
      ),

    touchMachine: (id, now) =>
      run("UPDATE machines SET last_seen_at = ? WHERE id = ?", now, id).pipe(Effect.asVoid),

    insertAuthSignIn: (row) =>
      run(
        "INSERT INTO auth_sign_ins (state, purpose, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        row.state,
        row.purpose,
        row.payload,
        row.createdAt,
        row.expiresAt,
      ).pipe(Effect.asVoid),

    takeAuthSignIn: (state, now) =>
      findOne(
        first(
          "DELETE FROM auth_sign_ins WHERE state = ? AND expires_at > ? RETURNING state, purpose, payload, created_at AS createdAt, expires_at AS expiresAt",
          state,
          now,
        ),
        authSignInOfDb,
      ),

    insertAuthCode: (row) =>
      run(
        "INSERT INTO auth_codes (code_hash, purpose, account_id, issuer, code_challenge, redirect_uri, machine_name, platform, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        row.codeHash,
        row.purpose,
        row.accountId,
        row.issuer,
        row.codeChallenge,
        row.redirectUri,
        row.machineName,
        row.platform,
        row.createdAt,
        row.expiresAt,
      ).pipe(Effect.asVoid),

    takeAuthCode: (codeHash, now) =>
      findOne(
        first(
          "DELETE FROM auth_codes WHERE code_hash = ? AND expires_at > ? RETURNING code_hash AS codeHash, purpose, account_id AS accountId, issuer, code_challenge AS codeChallenge, redirect_uri AS redirectUri, machine_name AS machineName, platform, created_at AS createdAt, expires_at AS expiresAt",
          codeHash,
          now,
        ),
        authCodeOfDb,
      ),

    insertAccountSession: (row) =>
      run(
        "INSERT INTO account_sessions (id, account_id, issuer, token_hash, device_name, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        row.id,
        row.accountId,
        row.issuer,
        row.tokenHash,
        row.deviceName,
        row.createdAt,
        row.lastUsedAt,
      ).pipe(Effect.asVoid),

    findAccountSessionByTokenHash: (tokenHash) =>
      findOne(
        first(
          "SELECT id, account_id AS accountId, issuer, token_hash AS tokenHash, device_name AS deviceName, created_at AS createdAt, last_used_at AS lastUsedAt FROM account_sessions WHERE token_hash = ?",
          tokenHash,
        ),
        accountSessionOfDb,
      ),

    touchAccountSession: (id, now) =>
      run("UPDATE account_sessions SET last_used_at = ? WHERE id = ?", now, id).pipe(Effect.asVoid),

    deleteAccountSession: (id) =>
      run("DELETE FROM account_sessions WHERE id = ?", id).pipe(Effect.asVoid),

    pruneAuth: (now, staleBefore) =>
      Effect.promise(() =>
        raw.batch([
          raw.prepare("DELETE FROM auth_sign_ins WHERE expires_at <= ?").bind(now),
          raw.prepare("DELETE FROM auth_codes WHERE expires_at <= ?").bind(now),
          raw.prepare("DELETE FROM account_sessions WHERE last_used_at < ?").bind(staleBefore),
        ]),
      ).pipe(Effect.asVoid),

    listSubscriptions: (accountId) =>
      all(
        "SELECT id, account_id AS accountId, machine_id AS machineId, type, version, condition_json AS conditionJson, cost, provider_subscription_id AS providerSubscriptionId, status, on_stale AS onStale, max_age_ms AS maxAgeMs, last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt FROM event_subscriptions WHERE account_id = ? ORDER BY created_at",
        accountId,
      ).pipe(Effect.map((result) => result.results.map(subscriptionFromDb))),

    findSubscriptionByProviderId: (providerId) =>
      findOne(
        first(
          "SELECT id, account_id AS accountId, machine_id AS machineId, type, version, condition_json AS conditionJson, cost, provider_subscription_id AS providerSubscriptionId, status, on_stale AS onStale, max_age_ms AS maxAgeMs, last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt FROM event_subscriptions WHERE provider_subscription_id = ?",
          providerId,
        ),
        subscriptionFromDb,
      ),

    upsertSubscription: (row) =>
      run(
        "INSERT INTO event_subscriptions (id, account_id, machine_id, type, version, condition_json, cost, provider_subscription_id, status, on_stale, max_age_ms, last_error, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET machine_id = excluded.machine_id, condition_json = excluded.condition_json, cost = excluded.cost, provider_subscription_id = excluded.provider_subscription_id, status = excluded.status, on_stale = excluded.on_stale, max_age_ms = excluded.max_age_ms, last_error = excluded.last_error, updated_at = excluded.updated_at",
        ...subscriptionToValues(row),
      ).pipe(Effect.asVoid),

    deleteSubscription: (id) =>
      run("DELETE FROM event_subscription_owners WHERE subscription_id = ?", id).pipe(
        Effect.andThen(run("DELETE FROM event_subscriptions WHERE id = ?", id)),
        Effect.asVoid,
      ),

    listSubscriptionOwners: (accountId) =>
      all(
        "SELECT o.subscription_id AS subscriptionId, o.owner, o.on_stale AS onStale, o.max_age_ms AS maxAgeMs, o.created_at AS createdAt, o.updated_at AS updatedAt " +
          "FROM event_subscription_owners o JOIN event_subscriptions s ON s.id = o.subscription_id " +
          "WHERE s.account_id = ? ORDER BY o.subscription_id, o.owner",
        accountId,
      ).pipe(Effect.map((result) => result.results.map(ownerFromDb))),

    upsertSubscriptionOwner: (row) =>
      run(
        "INSERT INTO event_subscription_owners (subscription_id, owner, on_stale, max_age_ms, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(subscription_id, owner) DO UPDATE SET on_stale = excluded.on_stale, max_age_ms = excluded.max_age_ms, updated_at = excluded.updated_at",
        row.subscriptionId,
        row.owner,
        row.onStale,
        row.maxAgeMs,
        row.createdAt,
        row.updatedAt,
      ).pipe(Effect.asVoid),

    deleteSubscriptionOwner: (subscriptionId, owner) =>
      run(
        "DELETE FROM event_subscription_owners WHERE subscription_id = ? AND owner = ?",
        subscriptionId,
        owner,
      ).pipe(Effect.asVoid),

    markSubscriptionRevoked: (providerId, now, reason) =>
      run(
        reason === undefined
          ? "UPDATE event_subscriptions SET status = 'revoked', updated_at = ? WHERE provider_subscription_id = ?"
          : "UPDATE event_subscriptions SET status = 'revoked', last_error = ?, updated_at = ? WHERE provider_subscription_id = ?",
        ...(reason === undefined ? [now, providerId] : [reason, now, providerId]),
      ).pipe(Effect.asVoid),

    hasWebhookDelivery: (messageId) =>
      first("SELECT 1 AS found FROM webhook_deliveries WHERE message_id = ?", messageId).pipe(
        Effect.map((row) => row !== null),
      ),

    recordWebhookDelivery: (messageId, accountId, receivedAt) =>
      run(
        "INSERT INTO webhook_deliveries (message_id, account_id, received_at) VALUES (?, ?, ?) ON CONFLICT(message_id) DO NOTHING",
        messageId,
        accountId,
        receivedAt,
      ).pipe(Effect.map((result) => (result.meta.changes ?? 0) > 0)),

    pruneWebhookDeliveries: (before) =>
      run("DELETE FROM webhook_deliveries WHERE received_at < ?", before).pipe(Effect.asVoid),
  };
};

export const layerD1CloudStore = (db: QueryDatabase) =>
  Layer.effect(
    CloudStore,
    Effect.gen(function* () {
      const raw = yield* db.raw;
      return CloudStore.of(makeD1CloudStore(raw));
    }),
  );
