import { Effect, Option } from "effect";

import type {
  AccountIdentityRow,
  AccountRow,
  AuthSignInRow,
  CloudStoreService,
  DeviceAuthorizationRow,
  MachineRow,
  OAuthStateRow,
  OAuthTokenRow,
  SubscriptionOwnerRow,
  SubscriptionRow,
  TwitchAccountRow,
  WebhookHookRow,
} from "../../src/store.ts";

/**
 * In-memory CloudStore for unit tests and the local Node harness. It implements
 * the same contract as the D1 store without SQL.
 */
export const makeMemoryStore = (): CloudStoreService => {
  const oauthStates = new Map<string, OAuthStateRow>();
  const people = new Map<string, AccountRow>();
  const identities = new Map<string, AccountIdentityRow>();
  const connections = new Map<string, TwitchAccountRow>();
  const machines = new Map<string, MachineRow>();
  const authSignIns = new Map<string, AuthSignInRow>();
  const devices = new Map<string, DeviceAuthorizationRow>();
  const tokens = new Map<string, OAuthTokenRow>();
  const takeLive = <A extends { readonly expiresAt: number }>(map: Map<string, A>, key: string, now: number) => {
    const row = map.get(key);
    map.delete(key);
    return row === undefined || row.expiresAt <= now ? Option.none<A>() : Option.some(row);
  };
  const subscriptions = new Map<string, SubscriptionRow>();
  const owners = new Map<string, SubscriptionOwnerRow>();
  const deliveries = new Map<string, { accountId: string; receivedAt: number }>();
  const rateLimits = new Map<
    string,
    { count: number; windowStart: number; expiresAt: number }
  >();
  const hooks = new Map<string, WebhookHookRow>();

  const copyAccount = (row: TwitchAccountRow): TwitchAccountRow => structuredClone(row);
  const copySubscription = (row: SubscriptionRow): SubscriptionRow => structuredClone(row);
  const identityKey = (issuer: string, subject: string) => issuer + "\u0000" + subject;

  return {
    insertAuthSignIn: (row) => Effect.sync(() => void authSignIns.set(row.state, { ...row })),
    takeAuthSignIn: (state, now) => Effect.sync(() => takeLive(authSignIns, state, now)),

    insertDeviceAuthorization: (row) =>
      Effect.sync(() => void devices.set(row.deviceCodeHash, structuredClone(row))),
    findDeviceAuthorizationByUserCodeHash: (userCodeHash) =>
      Effect.sync(() => {
        const row = [...devices.values()].find((entry) => entry.userCodeHash === userCodeHash);
        return row === undefined ? Option.none<DeviceAuthorizationRow>() : Option.some(structuredClone(row));
      }),
    findDeviceAuthorizationByDeviceCodeHash: (deviceCodeHash) =>
      Effect.sync(() => {
        const row = devices.get(deviceCodeHash);
        return row === undefined ? Option.none<DeviceAuthorizationRow>() : Option.some(structuredClone(row));
      }),
    markDeviceAuthorizationPolled: (deviceCodeHash, now) =>
      Effect.sync(() => {
        const row = devices.get(deviceCodeHash);
        if (row !== undefined) devices.set(deviceCodeHash, { ...row, lastPolledAt: now });
      }),
    approveDeviceAuthorization: (deviceCodeHash, accountId, machineId, now) =>
      Effect.sync(() => {
        const row = devices.get(deviceCodeHash);
        if (row !== undefined && row.status === "pending")
          devices.set(deviceCodeHash, {
            ...row,
            status: "approved",
            accountId,
            machineId,
            approvedAt: now,
          });
      }),
    consumeDeviceAuthorization: (deviceCodeHash) =>
      Effect.sync(() => {
        const row = devices.get(deviceCodeHash);
        if (row === undefined || row.status !== "approved") return false;
        devices.set(deviceCodeHash, { ...row, status: "consumed" });
        return true;
      }),
    pruneDeviceAuthorizations: (now) =>
      Effect.sync(() => {
        for (const [key, row] of devices) if (row.expiresAt < now) devices.delete(key);
      }),

    insertOAuthToken: (row) => Effect.sync(() => void tokens.set(row.tokenHash, structuredClone(row))),
    findOAuthTokenByHash: (tokenHash) =>
      Effect.sync(() => {
        const row = tokens.get(tokenHash);
        return row === undefined ? Option.none<OAuthTokenRow>() : Option.some(structuredClone(row));
      }),
    touchOAuthToken: (id, now) =>
      Effect.sync(() => {
        for (const [hash, row] of tokens)
          if (row.id === id) tokens.set(hash, { ...row, lastUsedAt: now });
      }),
    revokeOAuthToken: (id, now) =>
      Effect.sync(() => {
        for (const [hash, row] of tokens)
          if (row.id === id && row.revokedAt === null) tokens.set(hash, { ...row, revokedAt: now });
      }),
    revokeOAuthTokenFamily: (familyId, now) =>
      Effect.sync(() => {
        for (const [hash, row] of tokens)
          if (row.familyId === familyId && row.revokedAt === null)
            tokens.set(hash, { ...row, revokedAt: now });
      }),
    pruneOAuthTokens: (now) =>
      Effect.sync(() => {
        for (const [hash, row] of tokens) if (row.expiresAt < now) tokens.delete(hash);
      }),
    insertOAuthState: (row) => Effect.sync(() => void oauthStates.set(row.state, { ...row })),
    takeOAuthState: (state, now) =>
      Effect.sync(() => {
        const row = oauthStates.get(state);
        oauthStates.delete(state);
        return row === undefined || row.expiresAt <= now
          ? Option.none<OAuthStateRow>()
          : Option.some(row);
      }),

    upsertAccount: (row) => Effect.sync(() => void people.set(row.id, { ...row })),
    findAccount: (id) => Effect.sync(() => Option.fromNullishOr(people.get(id))),
    findAccountByIdentity: (issuer, subject) =>
      Effect.sync(() => {
        const identity = identities.get(identityKey(issuer, subject));
        return Option.fromNullishOr(identity === undefined ? undefined : people.get(identity.accountId));
      }),
    upsertIdentityAccount: ({ account, identity }) =>
      Effect.sync(() => {
        const key = identityKey(identity.issuer, identity.subject);
        const existing = identities.get(key);
        if (existing !== undefined) {
          const current = people.get(existing.accountId);
          if (current === undefined) return account;
          const updated = {
            ...current,
            username: account.username,
            name: account.name,
            updatedAt: account.updatedAt,
          };
          people.set(updated.id, updated);
          return updated;
        }
        people.set(account.id, { ...account });
        identities.set(key, { ...identity });
        return account;
      }),
    upsertTwitchAccount: (row) =>
      Effect.sync(() => void connections.set(row.id, copyAccount(row))),
    findTwitchAccount: (id) =>
      Effect.sync(() => Option.map(Option.fromNullishOr(connections.get(id)), copyAccount)),
    findTwitchAccountByTwitchUser: (twitchUserId) =>
      Effect.sync(() =>
        Option.map(
          Option.fromNullishOr(
            [...connections.values()].find(
              (connection) => connection.twitchUserId === twitchUserId,
            ),
          ),
          copyAccount,
        ),
      ),
    listTwitchAccounts: (accountId) =>
      Effect.sync(() =>
        [...connections.values()]
          .filter((connection) => connection.accountId === accountId)
          .map(copyAccount),
      ),
    updateAccountSecrets: (id, secrets, updatedAt, lockToken) =>
      Effect.sync(() => {
        const current = connections.get(id);
        if (current === undefined) return false;
        if (lockToken !== undefined && current.refreshLock !== lockToken) return false;
        connections.set(id, {
          ...current,
          secrets,
          updatedAt,
          ...(lockToken === undefined ? {} : { refreshLock: null, refreshLockUntil: 0 }),
        });
        return true;
      }),
    setAccountNeedsReauth: (id, needsReauth, updatedAt) =>
      Effect.sync(() => {
        const current = connections.get(id);
        if (current !== undefined) connections.set(id, { ...current, needsReauth, updatedAt });
      }),
    tryAcquireRefreshLock: (id, lockToken, now, lockUntil) =>
      Effect.sync(() => {
        const current = connections.get(id);
        if (current === undefined) return false;
        if (current.refreshLock !== null && current.refreshLockUntil > now) return false;
        connections.set(id, {
          ...current,
          refreshLock: lockToken,
          refreshLockUntil: lockUntil,
        });
        return true;
      }),
    releaseRefreshLock: (id, lockToken) =>
      Effect.sync(() => {
        const current = connections.get(id);
        if (current !== undefined && current.refreshLock === lockToken)
          connections.set(id, { ...current, refreshLock: null, refreshLockUntil: 0 });
      }),
    incrementRateLimit: ({ key, windowStart, expiresAt }) =>
      Effect.sync(() => {
        const current = rateLimits.get(key);
        const count =
          current !== undefined && current.windowStart === windowStart ? current.count + 1 : 1;
        rateLimits.set(key, { count, windowStart, expiresAt });
        return count;
      }),
    pruneRateLimits: (before) =>
      Effect.sync(() => {
        for (const [key, limit] of rateLimits) {
          if (limit.expiresAt < before) rateLimits.delete(key);
        }
      }),

    listHooks: (accountId) =>
      Effect.sync(() =>
        [...hooks.values()]
          .filter((hook) => hook.accountId === accountId)
          .map((hook) => structuredClone(hook)),
      ),
    findHook: (hookId) =>
      Effect.sync(() => {
        const hook = hooks.get(hookId);
        return Option.fromNullishOr(hook === undefined ? undefined : structuredClone(hook));
      }),
    upsertHook: (row) =>
      Effect.sync(() => {
        const existing = hooks.get(row.hookId);
        if (existing !== undefined && existing.accountId !== row.accountId) return false;
        // Like D1's ON CONFLICT(hook_id) DO UPDATE: identity, relay stream and
        // creation time stay, the registration's content is replaced.
        hooks.set(
          row.hookId,
          existing === undefined
            ? structuredClone(row)
            : {
                ...existing,
                label: row.label,
                verification: row.verification,
                secret: row.secret,
                response: row.response,
                maxAgeMs: row.maxAgeMs,
                onStale: row.onStale,
                updatedAt: row.updatedAt,
              },
        );
        return true;
      }),
    deleteHooks: (accountId, hookIds) =>
      Effect.sync(() => {
        for (const hookId of hookIds) {
          const hook = hooks.get(hookId);
          if (hook !== undefined && hook.accountId === accountId) hooks.delete(hookId);
        }
      }),
    pruneHooks: (before) =>
      Effect.sync(() => {
        for (const [hookId, hook] of hooks) {
          if (hook.updatedAt < before) hooks.delete(hookId);
        }
      }),

    upsertMachine: ({ id, accountId, name, machineKey, now }) =>
      Effect.sync(() => {
        const existing = [...machines.values()].find(
          (machine) => machine.accountId === accountId && machine.machineKey === machineKey,
        );
        if (existing !== undefined) {
          const updated = { ...existing, name, lastSeenAt: now };
          machines.set(existing.id, updated);
          return updated;
        }
        const row: MachineRow = {
          id,
          accountId,
          name,
          machineKey,
          createdAt: now,
          lastSeenAt: now,
        };
        machines.set(id, row);
        return row;
      }),
    findMachine: (id) => Effect.sync(() => Option.fromNullishOr(machines.get(id))),
    touchMachine: (id, now) =>
      Effect.sync(() => {
        const current = machines.get(id);
        if (current !== undefined) machines.set(id, { ...current, lastSeenAt: now });
      }),

    listSubscriptions: (accountId) =>
      Effect.sync(() =>
        [...subscriptions.values()]
          .filter((subscription) => subscription.accountId === accountId)
          .map(copySubscription),
      ),
    findSubscriptionByProviderId: (providerId) =>
      Effect.sync(() =>
        Option.map(
          Option.fromNullishOr(
            [...subscriptions.values()].find(
              (subscription) => subscription.providerSubscriptionId === providerId,
            ),
          ),
          copySubscription,
        ),
      ),
    upsertSubscription: (row) =>
      Effect.sync(() => void subscriptions.set(row.id, copySubscription(row))),
    deleteSubscription: (id) =>
      Effect.sync(() => {
        subscriptions.delete(id);
        for (const [key, owner] of owners) {
          if (owner.subscriptionId === id) owners.delete(key);
        }
      }),
    listSubscriptionOwners: (accountId) =>
      Effect.sync(() =>
        [...owners.values()]
          .filter((owner) => subscriptions.get(owner.subscriptionId)?.accountId === accountId)
          .map((owner) => ({ ...owner })),
      ),
    upsertSubscriptionOwner: (row) =>
      Effect.sync(() => {
        owners.set(row.subscriptionId + "\u0000" + row.owner, { ...row });
      }),
    deleteSubscriptionOwner: (subscriptionId, owner) =>
      Effect.sync(() => {
        owners.delete(subscriptionId + "\u0000" + owner);
      }),
    markSubscriptionRevoked: (providerId, now, reason) =>
      Effect.sync(() => {
        for (const [id, subscription] of subscriptions) {
          if (subscription.providerSubscriptionId === providerId)
            subscriptions.set(id, {
              ...subscription,
              status: "revoked",
              lastError: reason ?? subscription.lastError,
              updatedAt: now,
            });
        }
      }),

    hasWebhookDelivery: (messageId) => Effect.sync(() => deliveries.has(messageId)),
    recordWebhookDelivery: (messageId, accountId, receivedAt) =>
      Effect.sync(() => {
        if (deliveries.has(messageId)) return false;
        deliveries.set(messageId, { accountId, receivedAt });
        return true;
      }),
    pruneWebhookDeliveries: (before) =>
      Effect.sync(() => {
        for (const [id, delivery] of deliveries) {
          if (delivery.receivedAt < before) deliveries.delete(id);
        }
      }),
  };
};
