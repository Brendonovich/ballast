import { Effect, Option } from "effect";

import type {
  AccountIdentityRow,
  AccountRow,
  AccountSessionRow,
  AuthCodeRow,
  AuthSignInRow,
  CloudStoreService,
  MachineRow,
  OAuthStateRow,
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
  const authCodes = new Map<string, AuthCodeRow>();
  const sessions = new Map<string, AccountSessionRow>();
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
    insertAuthCode: (row) => Effect.sync(() => void authCodes.set(row.codeHash, { ...row })),
    takeAuthCode: (codeHash, now) => Effect.sync(() => takeLive(authCodes, codeHash, now)),
    insertAccountSession: (row) => Effect.sync(() => void sessions.set(row.id, { ...row })),
    findAccountSessionByTokenHash: (tokenHash) =>
      Effect.sync(() =>
        Option.fromNullishOr([...sessions.values()].find((row) => row.tokenHash === tokenHash)),
      ),
    touchAccountSession: (id, now) =>
      Effect.sync(() => {
        const row = sessions.get(id);
        if (row !== undefined) sessions.set(id, { ...row, lastUsedAt: now });
      }),
    deleteAccountSession: (id) => Effect.sync(() => void sessions.delete(id)),
    pruneAuth: (now, staleBefore) =>
      Effect.sync(() => {
        for (const [key, row] of authSignIns) if (row.expiresAt <= now) authSignIns.delete(key);
        for (const [key, row] of authCodes) if (row.expiresAt <= now) authCodes.delete(key);
        for (const [key, row] of sessions) if (row.lastUsedAt < staleBefore) sessions.delete(key);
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
    updateAccountMachine: (id, machineId, updatedAt) =>
      Effect.sync(() => {
        const current = connections.get(id);
        if (current !== undefined) connections.set(id, { ...current, machineId, updatedAt });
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

    listHooks: (machineId) =>
      Effect.sync(() =>
        [...hooks.values()]
          .filter((hook) => hook.machineId === machineId)
          .map((hook) => structuredClone(hook)),
      ),
    findHook: (machineId, hookId) =>
      Effect.sync(() => {
        const hook = hooks.get(machineId + "\u0000" + hookId);
        return Option.fromNullishOr(hook === undefined ? undefined : structuredClone(hook));
      }),
    replaceHooks: (machineId, rows) =>
      Effect.sync(() => {
        for (const [key, hook] of hooks) {
          if (hook.machineId === machineId) hooks.delete(key);
        }
        for (const row of rows) hooks.set(machineId + "\u0000" + row.hookId, structuredClone(row));
      }),
    deleteHooks: (machineId, hookIds) =>
      Effect.sync(() => {
        for (const hookId of hookIds) hooks.delete(machineId + "\u0000" + hookId);
      }),
    pruneHooks: (before) =>
      Effect.sync(() => {
        for (const [key, hook] of hooks) {
          if (hook.updatedAt < before) hooks.delete(key);
        }
      }),

    insertMachine: (row) => Effect.sync(() => void machines.set(row.id, { ...row })),
    findMachine: (id) => Effect.sync(() => Option.fromNullishOr(machines.get(id))),
    findMachineByTokenHash: (tokenHash) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          [...machines.values()].find((machine) => machine.tokenHash === tokenHash),
        ),
      ),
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
