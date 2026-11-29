import { describe, expect, it } from "vitest";
import { EventSub } from "@ballast/module-twitch";
import { Effect, Option } from "effect";

import { PAIRING_CLAIM_LIMIT } from "../src/shares/auth.ts";
import { makeOidcIdentityProvider } from "../src/shares/oidc.ts";
import { startFakeIssuer } from "./support/fake-issuer.ts";
import { makeTestApp } from "./support/test-app.ts";

const json = (body: string | undefined) =>
  body === undefined ? undefined : JSON.parse(body) as unknown;

const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
const challenge = async (value: string) =>
  b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));

/** Drive the same browser handoff the agent performs, against the fake issuer. */
const pairMachine = async (
  test: Awaited<ReturnType<typeof makeTestApp>>,
  machineName = "Studio PC",
) => {
  const query = new URLSearchParams({
    redirect_uri: "http://127.0.0.1:47000/pair-auth/callback",
    state: "agent-state-123",
    code_challenge: await challenge(verifier),
    code_challenge_method: "S256",
    machine_name: machineName,
    platform: "darwin",
  });
  const login = await test.request({ method: "GET", path: "/api/pairing/login?" + query });
  expect(login.status).toBe(302);
  const authorize = new URL(login.headers?.location ?? "");
  const issued = await fetch(authorize, { redirect: "manual" });
  const callback = new URL(issued.headers.get("location") ?? "");
  const back = await test.request({ method: "GET", path: callback.pathname + callback.search });
  expect(back.status).toBe(302);
  const agent = new URL(back.headers?.location ?? "");
  expect(agent.origin + agent.pathname).toBe("http://127.0.0.1:47000/pair-auth/callback");
  const claim = await test.request({
    method: "POST",
    path: "/api/pairing/claim",
    body: {
      code: agent.searchParams.get("code"),
      codeVerifier: verifier,
      machineName,
    },
  });
  expect(claim.status).toBe(200);
  return JSON.parse(claim.body ?? "{}") as {
    machineId: string;
    machineToken: string;
    account: { id: string; login: string; displayName: string };
  };
};

/** The share half of the same browser handoff, for the shared-account invariant. */
const shareSignIn = async (test: Awaited<ReturnType<typeof makeTestApp>>) => {
  const query = new URLSearchParams({
    redirect_uri: "http://127.0.0.1:47000/share-auth/callback",
    state: "share-state-123",
    code_challenge: await challenge(verifier),
    code_challenge_method: "S256",
  });
  const login = await test.request({ method: "GET", path: "/api/shares/auth/login?" + query });
  expect(login.status).toBe(302);
  const authorize = new URL(login.headers?.location ?? "");
  const issued = await fetch(authorize, { redirect: "manual" });
  const callback = new URL(issued.headers.get("location") ?? "");
  const back = await test.request({ method: "GET", path: callback.pathname + callback.search });
  expect(back.status).toBe(302);
  const agent = new URL(back.headers?.location ?? "");
  const redeemed = await test.request({
    method: "POST",
    path: "/api/shares/auth/token",
    body: { code: agent.searchParams.get("code"), codeVerifier: verifier },
  });
  expect(redeemed.status).toBe(200);
  return (JSON.parse(redeemed.body ?? "{}") as { user: { id: string } }).user;
};

const postRevocation = async (
  test: Awaited<ReturnType<typeof makeTestApp>>,
  account: { readonly id: string; readonly twitchUserId: string },
  webhookSecret: string,
  options: {
    readonly messageId: string;
    readonly status: string;
  },
) => {
  const timestamp = new Date().toISOString();
  const payload = JSON.stringify({
    subscription: {
      id: "sub-1",
      status: options.status,
      type: "channel.channel_points_custom_reward_redemption.add",
      version: "1",
      condition: { broadcaster_user_id: account.twitchUserId },
    },
  });
  const signature = await Effect.runPromise(
    EventSub.computeSignature({
      secret: webhookSecret,
      messageId: options.messageId,
      timestamp,
      body: payload,
    }),
  );
  return test.request({
    method: "POST",
    path: `/webhooks/twitch/eventsub/${account.id}`,
    headers: {
      "twitch-eventsub-message-id": options.messageId,
      "twitch-eventsub-message-timestamp": timestamp,
      "twitch-eventsub-message-signature": signature,
      "twitch-eventsub-message-type": "revocation",
      "content-type": "application/json",
    },
    rawBody: payload,
  });
};

const postSignedNotification = async (
  test: Awaited<ReturnType<typeof makeTestApp>>,
  accountId: string,
  webhookSecret: string,
  messageId: string,
  payload: unknown,
) => {
  const timestamp = new Date().toISOString();
  const body = JSON.stringify(payload);
  const signature = await Effect.runPromise(
    EventSub.computeSignature({ secret: webhookSecret, messageId, timestamp, body }),
  );
  return test.request({
    method: "POST",
    path: `/webhooks/twitch/eventsub/${accountId}`,
    headers: {
      "twitch-eventsub-message-id": messageId,
      "twitch-eventsub-message-timestamp": timestamp,
      "twitch-eventsub-message-signature": signature,
      "twitch-eventsub-message-type": "notification",
      "content-type": "application/json",
    },
    rawBody: body,
  });
};

describe("OAuth and machine API", () => {
  it("pairs with Sign in with Anomaly, connects Twitch, and serves tokens and Helix", async () => {
    const issuer = await startFakeIssuer();
    const test = await makeTestApp({
      identity: makeOidcIdentityProvider({
        issuer: issuer.issuer,
        clientId: issuer.clientId,
        signingKey: JSON.parse(issuer.clientKey),
        insecure: true,
      }),
    });
    try {
      const machine = await pairMachine(test);
      expect(machine.machineId).toMatch(/^m_/);
      expect(machine.machineToken).toMatch(/^blst_m_/);
      expect(machine.account).toMatchObject({ login: "ada", displayName: "Ada Lovelace" });

      const authorize = await test.request({
        method: "POST",
        path: "/api/twitch/authorize",
        headers: { authorization: `Bearer ${machine.machineToken}` },
        body: { scopes: ["user:read:email", "channel:read:redemptions"] },
      });
      expect(authorize.status).toBe(200);
      const authorizeUrl = new URL((json(authorize.body) as { url: string }).url);
      expect(authorizeUrl.origin + authorizeUrl.pathname).toBe("http://twitch.test/oauth2/authorize");
      expect(authorizeUrl.searchParams.get("client_id")).toBe("test-client-id");
      const state = authorizeUrl.searchParams.get("state");
      expect(state).not.toBeNull();

      const callback = await test.request({
        method: "GET",
        path: `/oauth/twitch/callback?code=code-1&state=${state ?? ""}&format=json`,
      });
      expect(callback.status).toBe(200);
      const connected = json(callback.body) as {
        accountId: string;
        connectionId: string;
        login: string;
      };
      expect(connected.login).toBe("streamer");
      expect(connected.accountId).toBe(machine.account.id);

      const stored = await Effect.runPromise(test.store.findTwitchAccount(connected.connectionId));
      expect(Option.isSome(stored)).toBe(true);
      expect(JSON.stringify(stored)).not.toContain("refresh-token-1");
      expect(JSON.stringify(stored)).not.toContain("access-token-1");

      const unauthorized = await test.request({
        method: "GET",
        path: "/api/connections",
      });
      expect(unauthorized.status).toBe(401);

      const connections = await test.request({
        method: "GET",
        path: "/api/connections",
        headers: { authorization: `Bearer ${machine.machineToken}` },
      });
      expect(connections.status).toBe(200);
      expect(json(connections.body)).toMatchObject({
        connections: [expect.objectContaining({ id: connected.connectionId, login: "streamer" })],
      });

      const token = await test.request({
        method: "POST",
        path: "/api/tokens/twitch",
        headers: { authorization: `Bearer ${machine.machineToken}` },
        body: { connectionId: connected.connectionId },
      });
      expect(token.status).toBe(200);
      expect(json(token.body)).toMatchObject({
        accessToken: "access-token-1",
        twitchUserId: "12345",
        login: "streamer",
      });

      const missingScope = await test.request({
        method: "POST",
        path: "/api/twitch/helix",
        headers: { authorization: `Bearer ${machine.machineToken}` },
        body: {
          connectionId: connected.connectionId,
          method: "GET",
          path: "/helix/channels",
          scopes: ["channel:manage:broadcast"],
        },
      });
      expect(missingScope.status).toBe(403);
      expect(json(missingScope.body)).toMatchObject({
        error: { tag: "missing_scopes" },
      });

      const helix = await test.request({
        method: "POST",
        path: "/api/twitch/helix",
        headers: { authorization: `Bearer ${machine.machineToken}` },
        body: {
          connectionId: connected.connectionId,
          method: "GET",
          path: "/helix/users",
          query: { login: "streamer" },
          scopes: ["user:read:email"],
        },
      });
      expect(helix.status).toBe(200);
      expect(test.twitch.helixCalls).toHaveLength(1);
      expect(test.twitch.helixCalls[0]?.accessToken).toBe("access-token-1");
      expect(json(helix.body)).toMatchObject({ status: 200, refreshed: false });
    } finally {
      await issuer.close();
    }
  });

  it("gives a paired machine and a share sign-in the same account", async () => {
    const issuer = await startFakeIssuer();
    const test = await makeTestApp({
      identity: makeOidcIdentityProvider({
        issuer: issuer.issuer,
        clientId: issuer.clientId,
        signingKey: JSON.parse(issuer.clientKey),
        insecure: true,
      }),
    });
    try {
      const machine = await pairMachine(test);
      const user = await shareSignIn(test);
      expect(user.id).toBe(machine.account.id);

      // A second pairing for the same identity reuses the account too.
      const second = await pairMachine(test, "Second PC");
      expect(second.account.id).toBe(machine.account.id);
      expect(second.machineId).not.toBe(machine.machineId);
    } finally {
      await issuer.close();
    }
  });

  it("keeps OAuth state in the cloud store, not a cookie, so start and callback hosts can differ", async () => {
    const test = await makeTestApp();
    const person = await test.seedPerson();
    const machine = await test.seedMachine(person.id);
    const auth = { authorization: `Bearer ${machine.token}` };

    const sameHostStart = await test.request({
      method: "POST",
      path: "/api/twitch/authorize",
      origin: "http://localhost:1338",
      headers: auth,
      body: { scopes: ["user:read:email"] },
    });
    expect(sameHostStart.status).toBe(200);
    const sameHostAuthorize = new URL((json(sameHostStart.body) as { url: string }).url);
    expect(sameHostAuthorize.searchParams.get("redirect_uri")).toBe(
      "http://localhost:1338/oauth/twitch/callback",
    );
    const sameHostState = sameHostAuthorize.searchParams.get("state");
    expect(sameHostState).not.toBeNull();

    const sameHostCallback = await test.request({
      method: "GET",
      path: `/oauth/twitch/callback?code=code-same&state=${sameHostState ?? ""}&format=json`,
      origin: "http://localhost:1338",
    });
    expect(sameHostCallback.status).toBe(200);
    expect(test.twitch.exchangeCalls).toEqual([
      { code: "code-same", redirectUri: "http://localhost:1338/oauth/twitch/callback" },
    ]);

    // Starting on 127.0.0.1 still stores state in D1 and still redirects to the
    // configured localhost callback; the callback can complete on localhost.
    const crossHostStart = await test.request({
      method: "POST",
      path: "/api/twitch/authorize",
      origin: "http://127.0.0.1:1338",
      headers: auth,
      body: { scopes: ["user:read:email"] },
    });
    expect(crossHostStart.status).toBe(200);
    const crossHostAuthorize = new URL((json(crossHostStart.body) as { url: string }).url);
    expect(crossHostAuthorize.searchParams.get("redirect_uri")).toBe(
      "http://localhost:1338/oauth/twitch/callback",
    );
    const crossHostState = crossHostAuthorize.searchParams.get("state");
    expect(crossHostState).not.toBeNull();

    const crossHostCallback = await test.request({
      method: "GET",
      path: `/oauth/twitch/callback?code=code-cross&state=${crossHostState ?? ""}&format=json`,
      origin: "http://localhost:1338",
    });
    expect(crossHostCallback.status).toBe(200);
    expect(test.twitch.exchangeCalls.at(-1)).toEqual({
      code: "code-cross",
      redirectUri: "http://localhost:1338/oauth/twitch/callback",
    });

    const invalid = await test.request({
      method: "GET",
      path: "/oauth/twitch/callback?code=code-bogus&state=bogus&format=json",
      origin: "http://localhost:1338",
    });
    expect(invalid.status).toBe(400);
    expect(json(invalid.body)).toMatchObject({ error: { tag: "invalid_request" } });
  });

  it("refreshes an expired access token before using it", async () => {
    const test = await makeTestApp();
    const { account } = await test.seedAccount({});
    // Expire the sealed access token, keeping the refresh token valid.
    const updated = await Effect.runPromise(test.store.findTwitchAccount(account.id));
    expect(Option.isSome(updated)).toBe(true);
    if (Option.isNone(updated)) return;
    const machine = await test.seedMachine(account.accountId);
    await Effect.runPromise(
      test.store.updateAccountSecrets(
        account.id,
        { ...updated.value.secrets, accessTokenExpiresAt: 0 },
        Date.now(),
      ),
    );
    const token = await test.request({
      method: "POST",
      path: "/api/tokens/twitch",
      headers: { authorization: `Bearer ${machine.token}` },
      body: { connectionId: account.id },
    });
    expect(token.status).toBe(200);
    expect(json(token.body)).toMatchObject({ accessToken: "refreshed-1" });
    expect(test.twitch.refreshCalls).toEqual(["refresh-token-1"]);
  });
});

describe("EventSub webhook ingress", () => {
  const delivery = (
    accountId: string,
    subscriptionId: string,
    event: unknown = { id: "redemption-1", reward: { title: "Hydrate", cost: 100 } },
  ) => ({
    subscription: {
      id: subscriptionId,
      status: "enabled",
      type: "channel.channel_points_custom_reward_redemption.add",
      version: "1",
      condition: { broadcaster_user_id: accountId },
    },
    event,
  });

  const post = async (
    test: Awaited<ReturnType<typeof makeTestApp>>,
    accountId: string,
    webhookSecret: string,
    options: {
      readonly messageId: string;
      readonly messageType: string;
      readonly payload: unknown;
      readonly timestamp?: string;
      readonly secret?: string;
    },
  ) => {
    const timestamp = options.timestamp ?? new Date().toISOString();
    const body = JSON.stringify(options.payload);
    const signature = await Effect.runPromise(
      EventSub.computeSignature({
        secret: options.secret ?? webhookSecret,
        messageId: options.messageId,
        timestamp,
        body,
      }),
    );
    return test.request({
      method: "POST",
      path: `/webhooks/twitch/eventsub/${accountId}`,
      headers: {
        "twitch-eventsub-message-id": options.messageId,
        "twitch-eventsub-message-timestamp": timestamp,
        "twitch-eventsub-message-signature": signature,
        "twitch-eventsub-message-type": options.messageType,
        "content-type": "application/json",
      },
      rawBody: body,
    });
  };



  it("answers the challenge, verifies, dedupes and relays notifications", async () => {
    const test = await makeTestApp();
    const { account, webhookSecret } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);
    await test.seedSubscription(account, machine.machineId, { providerSubscriptionId: "sub-1" });

    const challenge = await post(test, account.id, webhookSecret, {
      messageId: "challenge-1",
      messageType: "webhook_callback_verification",
      payload: { ...delivery(account.twitchUserId, "sub-1"), challenge: "challenge-token" },
    });
    expect(challenge.status).toBe(200);
    expect(challenge.body).toBe("challenge-token");

    const notification = await post(test, account.id, webhookSecret, {
      messageId: "msg-1",
      messageType: "notification",
      payload: delivery(account.twitchUserId, "sub-1"),
    });
    expect(notification.status).toBe(204);
    expect(test.relay.events).toHaveLength(1);
    expect(test.relay.events[0]?.machineId).toBe(machine.machineId);
    expect(test.relay.events[0]?.envelope).toMatchObject({
      id: "twitch:msg-1",
      integration: "twitch",
      topic: "twitch/channel.channel_points_custom_reward_redemption.add",
      connectionId: account.id,
      onStale: "drop",
      maxAgeMs: 60_000,
    });

    const duplicate = await post(test, account.id, webhookSecret, {
      messageId: "msg-1",
      messageType: "notification",
      payload: delivery(account.twitchUserId, "sub-1"),
    });
    expect(duplicate.status).toBe(204);
    expect(test.relay.events).toHaveLength(1);

    const badSignature = await post(test, account.id, webhookSecret, {
      messageId: "msg-2",
      messageType: "notification",
      payload: delivery(account.twitchUserId, "sub-1"),
      secret: "wrong-secret",
    });
    expect(badSignature.status).toBe(403);

    const stale = await post(test, account.id, webhookSecret, {
      messageId: "msg-3",
      messageType: "notification",
      payload: delivery(account.twitchUserId, "sub-1"),
      timestamp: new Date(Date.now() - 11 * 60_000).toISOString(),
    });
    expect(stale.status).toBe(403);
  });

  it("marks a revoked subscription and notifies the machine", async () => {
    const test = await makeTestApp();
    const { account, webhookSecret } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);
    await test.seedSubscription(account, machine.machineId, { providerSubscriptionId: "sub-1" });

    const revocation = await post(test, account.id, webhookSecret, {
      messageId: "revoke-1",
      messageType: "revocation",
      payload: {
        subscription: {
          id: "sub-1",
          status: "revoked",
          type: "channel.channel_points_custom_reward_redemption.add",
          version: "1",
          condition: { broadcaster_user_id: account.twitchUserId },
        },
      },
    });
    expect(revocation.status).toBe(204);
    expect(test.relay.notifications).toEqual([
      expect.objectContaining({
        machineId: machine.machineId,
        message: expect.objectContaining({
          _tag: "subscription_revoked",
          providerSubscriptionId: "sub-1",
        }),
      }),
    ]);
    const stored = await Effect.runPromise(test.store.findSubscriptionByProviderId("sub-1"));
    expect(Option.getOrNull(stored)?.status).toBe("revoked");
  });
});


describe("deployment hardening", () => {
  it("rate-limits pairing claims per client IP", async () => {
    const test = await makeTestApp();
    for (let attempt = 0; attempt < PAIRING_CLAIM_LIMIT; attempt++) {
      const response = await test.request({
        method: "POST",
        path: "/api/pairing/claim",
        headers: { "cf-connecting-ip": "203.0.113.7" },
        body: { code: "NOPE2345", codeVerifier: verifier },
      });
      expect(response.status).toBe(400);
    }
    const limited = await test.request({
      method: "POST",
      path: "/api/pairing/claim",
      headers: { "cf-connecting-ip": "203.0.113.7" },
      body: { code: "NOPE2345", codeVerifier: verifier },
    });
    expect(limited.status).toBe(429);
    expect(json(limited.body)).toMatchObject({
      error: { tag: "rate_limited", details: { limit: PAIRING_CLAIM_LIMIT } },
    });
  });

  it("rate-limits pairing sign-ins per client IP", async () => {
    const test = await makeTestApp();
    const query = new URLSearchParams({
      redirect_uri: "http://127.0.0.1:47000/pair-auth/callback",
      state: "agent-state-123",
      code_challenge: await challenge(verifier),
      code_challenge_method: "S256",
    });
    for (let attempt = 0; attempt < 30; attempt++) {
      const response = await test.request({
        method: "GET",
        path: "/api/pairing/login?" + query,
        headers: { "cf-connecting-ip": "203.0.113.8" },
      });
      // No client key is configured in this app, so each attempt is refused
      // after it passes the rate limit.
      expect(response.status).toBe(503);
    }
    const limited = await test.request({
      method: "GET",
      path: "/api/pairing/login?" + query,
      headers: { "cf-connecting-ip": "203.0.113.8" },
    });
    expect(limited.status).toBe(429);
  });

  it("resubscribes after a recoverable revocation", async () => {
    const test = await makeTestApp();
    const { account, webhookSecret } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);
    await test.seedSubscription(account, machine.machineId, { providerSubscriptionId: "sub-1" });

    const revocation = await postRevocation(test, account, webhookSecret, {
      messageId: "revoke-recoverable",
      status: "notification_failures_exceeded",
    });
    expect(revocation.status).toBe(204);
    expect(test.twitch.deletedSubscriptions).toEqual(["sub-1"]);
    expect(test.twitch.createdSubscriptions).toHaveLength(1);
    expect(test.relay.notifications).toHaveLength(0);

    const stored = await Effect.runPromise(test.store.findSubscriptionByProviderId("sub_1"));
    expect(Option.getOrNull(stored)).toMatchObject({
      status: "enabled",
      providerSubscriptionId: "sub_1",
      lastError: null,
    });
  });

  it("marks the connection as needing re-auth on an authorization revocation", async () => {
    const test = await makeTestApp();
    const { account, webhookSecret } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);
    await test.seedSubscription(account, machine.machineId, { providerSubscriptionId: "sub-1" });

    const revocation = await postRevocation(test, account, webhookSecret, {
      messageId: "revoke-auth",
      status: "authorization_revoked",
    });
    expect(revocation.status).toBe(204);
    expect(test.twitch.createdSubscriptions).toHaveLength(0);
    expect(test.relay.notifications).toEqual([
      expect.objectContaining({
        machineId: machine.machineId,
        message: expect.objectContaining({
          _tag: "subscription_revoked",
          providerSubscriptionId: "sub-1",
        }),
      }),
    ]);

    const storedAccount = await Effect.runPromise(test.store.findTwitchAccount(account.id));
    expect(Option.getOrNull(storedAccount)?.needsReauth).toBe(true);
    const connections = await test.request({
      method: "GET",
      path: "/api/connections",
      headers: { authorization: `Bearer ${machine.token}` },
    });
    expect(json(connections.body)).toMatchObject({
      connections: [expect.objectContaining({ id: account.id, needsReauth: true })],
    });
  });

  it("refreshes once when two requests race for an expired token", async () => {
    const test = await makeTestApp({ twitch: { refreshDelayMs: 50 } });
    const { account } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);
    const stored = await Effect.runPromise(test.store.findTwitchAccount(account.id));
    if (Option.isNone(stored)) throw new Error("account missing");
    await Effect.runPromise(
      test.store.updateAccountSecrets(
        account.id,
        { ...stored.value.secrets, accessTokenExpiresAt: 0 },
        Date.now(),
      ),
    );

    const requestToken = () =>
      test.request({
        method: "POST",
        path: "/api/tokens/twitch",
        headers: { authorization: `Bearer ${machine.token}` },
        body: { connectionId: account.id },
      });
    const [first, second] = await Promise.all([requestToken(), requestToken()]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(test.twitch.refreshCalls).toEqual(["refresh-token-1"]);
  });

  it("reports a retryable error while another request holds the refresh lease", async () => {
    const test = await makeTestApp();
    const { account } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);
    const now = Date.now();
    await Effect.runPromise(
      test.store.updateAccountSecrets(
        account.id,
        { ...account.secrets, accessTokenExpiresAt: 0 },
        now,
      ),
    );
    await Effect.runPromise(
      test.store.tryAcquireRefreshLock(account.id, "held-by-test", now, now + 100),
    );
    const response = await test.request({
      method: "POST",
      path: "/api/tokens/twitch",
      headers: { authorization: `Bearer ${machine.token}` },
      body: { connectionId: account.id },
    });
    expect(response.status).toBe(502);
    expect(json(response.body)).toMatchObject({
      error: { tag: "upstream_error", details: { retryable: true } },
    });

    await Effect.runPromise(test.store.releaseRefreshLock(account.id, "held-by-test"));
    const retry = await test.request({
      method: "POST",
      path: "/api/tokens/twitch",
      headers: { authorization: `Bearer ${machine.token}` },
      body: { connectionId: account.id },
    });
    expect(retry.status).toBe(200);
    expect(test.twitch.refreshCalls).toEqual(["refresh-token-1"]);
  });

  it("rejects a known subscription when the connection lacks its scopes", async () => {
    const test = await makeTestApp();
    const { account } = await test.seedAccount({ scopes: ["user:read:email"] });
    const machine = await test.seedMachine(account.accountId);
    const response = await test.request({
      method: "POST",
      path: "/api/twitch/subscriptions/reconcile",
      headers: { authorization: `Bearer ${machine.token}` },
      body: {
        connectionId: account.id,
        subscriptions: [
          {
            type: "channel.channel_points_custom_reward_redemption.add",
            version: 1,
            condition: { broadcaster_user_id: account.twitchUserId },
            onStale: "drop",
            maxAgeMs: 60_000,
          },
        ],
      },
    });
    expect(response.status).toBe(403);
    expect(json(response.body)).toMatchObject({
      error: { tag: "missing_scopes", details: { missing: ["channel:read:redemptions"] } },
    });
  });
});

describe("cross-slot Twitch conditions", () => {
  const reconcile = (
    test: Awaited<ReturnType<typeof makeTestApp>>,
    token: string,
    connectionId: string,
    subscriptions: ReadonlyArray<{
      readonly type: string;
      readonly version: number;
      readonly condition: Readonly<Record<string, string>>;
    }>,
  ) =>
    test.request({
      method: "POST",
      path: "/api/twitch/subscriptions/reconcile",
      headers: { authorization: `Bearer ${token}` },
      body: {
        connectionId,
        subscriptions: subscriptions.map((spec) => ({
          ...spec,
          onStale: "drop",
          maxAgeMs: 60_000,
        })),
      },
    });

  it("accepts a bot reading a linked broadcaster's chat", async () => {
    const test = await makeTestApp();
    await test.seedAccount({
      accountId: "user-1",
      twitchUserId: "broadcaster",
      login: "streamer",
      scopes: ["user:read:chat"],
    });
    const { account: bot } = await test.seedAccount({
      accountId: "user-1",
      twitchUserId: "bot",
      login: "bot",
      scopes: ["user:read:chat"],
    });
    const machine = await test.seedMachine("user-1");
    const response = await reconcile(test, machine.token, bot.id, [
      {
        type: "channel.chat.message",
        version: 1,
        condition: { broadcaster_user_id: "broadcaster", user_id: "bot" },
      },
    ]);
    expect(response.status).toBe(200);
    expect(test.twitch.createdSubscriptions).toHaveLength(1);
    expect(test.twitch.createdSubscriptions[0]?.condition).toEqual({
      broadcaster_user_id: "broadcaster",
      user_id: "bot",
    });
  });

  it("accepts a moderator following another linked channel", async () => {
    const test = await makeTestApp();
    await test.seedAccount({
      accountId: "user-1",
      twitchUserId: "streamer",
      login: "streamer",
      scopes: ["moderator:read:followers"],
    });
    const { account: moderator } = await test.seedAccount({
      accountId: "user-1",
      twitchUserId: "moderator",
      login: "moderator",
      scopes: ["moderator:read:followers"],
    });
    const machine = await test.seedMachine("user-1");
    const response = await reconcile(test, machine.token, moderator.id, [
      {
        type: "channel.follow",
        version: 2,
        condition: {
          broadcaster_user_id: "streamer",
          moderator_user_id: "moderator",
        },
      },
    ]);
    expect(response.status).toBe(200);
    expect(test.twitch.createdSubscriptions).toHaveLength(1);
  });

  it("accepts an arbitrary channel as a chat target but rejects a self mismatch", async () => {
    const test = await makeTestApp();
    const { account: bot } = await test.seedAccount({
      accountId: "user-1",
      twitchUserId: "bot",
      login: "bot",
      scopes: ["user:read:chat"],
    });
    const machine = await test.seedMachine("user-1");
    const target = await reconcile(test, machine.token, bot.id, [
      {
        type: "channel.chat.message",
        version: 1,
        condition: { broadcaster_user_id: "999", user_id: "bot" },
      },
    ]);
    expect(target.status).toBe(200);

    const mismatch = await reconcile(test, machine.token, bot.id, [
      {
        type: "channel.chat.message",
        version: 1,
        condition: { broadcaster_user_id: "bot", user_id: "someone-else" },
      },
    ]);
    expect(mismatch.status).toBe(400);
    expect(json(mismatch.body)).toMatchObject({
      error: { tag: "invalid_request", message: expect.stringContaining("user_id") },
    });
  });

  it("relays a cross-slot chat notification", async () => {
    const test = await makeTestApp();
    await test.seedAccount({
      accountId: "user-1",
      twitchUserId: "broadcaster",
      login: "streamer",
      scopes: ["user:read:chat"],
    });
    const { account: bot, webhookSecret } = await test.seedAccount({
      accountId: "user-1",
      twitchUserId: "bot",
      login: "bot",
      scopes: ["user:read:chat"],
    });
    const machine = await test.seedMachine("user-1");
    await test.seedSubscription(bot, machine.machineId, {
      providerSubscriptionId: "sub-chat",
      type: "channel.chat.message",
      condition: { broadcaster_user_id: "broadcaster", user_id: "bot" },
    });

    const response = await postSignedNotification(test, bot.id, webhookSecret, "chat-msg-1", {
      subscription: {
        id: "sub-chat",
        status: "enabled",
        type: "channel.chat.message",
        version: "1",
        condition: { broadcaster_user_id: "broadcaster", user_id: "bot" },
      },
      event: { message: { text: "hello" } },
    });
    expect(response.status).toBe(204);
    expect(test.relay.events).toHaveLength(1);
    expect(test.relay.events[0]?.envelope).toMatchObject({
      id: "twitch:chat-msg-1",
      topic: "twitch/channel.chat.message",
      connectionId: bot.id,
    });
  });
});

describe("multi-owner EventSub reconciliation", () => {
  const reconcile = (
    test: Awaited<ReturnType<typeof makeTestApp>>,
    token: string,
    connectionId: string,
    owner: string | undefined,
    subscriptions: ReadonlyArray<{
      readonly type: string;
      readonly version: number;
      readonly condition: Readonly<Record<string, string>>;
      readonly onStale?: "drop" | "deliver";
      readonly maxAgeMs?: number;
    }>,
  ) =>
    test.request({
      method: "POST",
      path: "/api/twitch/subscriptions/reconcile",
      headers: { authorization: `Bearer ${token}` },
      body: {
        connectionId,
        ...(owner === undefined ? {} : { owner }),
        subscriptions: subscriptions.map((spec) => ({
          ...spec,
          onStale: spec.onStale ?? "drop",
          maxAgeMs: spec.maxAgeMs ?? 60_000,
        })),
      },
    });

  const redemption = (broadcasterUserId: string) => ({
    type: "channel.channel_points_custom_reward_redemption.add",
    version: 1,
    condition: { broadcaster_user_id: broadcasterUserId },
  });
  const online = (broadcasterUserId: string) => ({
    type: "stream.online",
    version: 1,
    condition: { broadcaster_user_id: broadcasterUserId },
  });

  it("keeps the union and only deletes provider subscriptions nobody owns", async () => {
    const test = await makeTestApp();
    const { account } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);

    const all = await reconcile(test, machine.token, account.id, "script-a", [
      redemption(account.twitchUserId),
      online(account.twitchUserId),
    ]);
    expect(all.status).toBe(200);
    expect(test.twitch.createdSubscriptions).toHaveLength(2);
    expect(json(all.body)).toMatchObject({ totalCost: 2 });

    const second = await reconcile(test, machine.token, account.id, "script-b", [
      online(account.twitchUserId),
    ]);
    expect(second.status).toBe(200);
    expect(test.twitch.createdSubscriptions).toHaveLength(2);
    const secondBody = json(second.body) as {
      subscriptions: Array<{ type: string; owners: ReadonlyArray<string> }>;
    };
    expect(secondBody.subscriptions).toHaveLength(2);
    expect(secondBody.subscriptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "stream.online", owners: ["script-a", "script-b"] }),
      ]),
    );

    const removed = await reconcile(test, machine.token, account.id, "script-a", []);
    expect(removed.status).toBe(200);
    expect(test.twitch.deletedSubscriptions).toEqual(["sub_1"]);
    expect(json(removed.body)).toMatchObject({
      subscriptions: [expect.objectContaining({ type: "stream.online", owners: ["script-b"] })],
      totalCost: 1,
    });

    const empty = await reconcile(test, machine.token, account.id, "script-b", []);
    expect(empty.status).toBe(200);
    expect(test.twitch.deletedSubscriptions).toEqual(["sub_1", "sub_2"]);
    expect(json(empty.body)).toMatchObject({ subscriptions: [], totalCost: 0 });
    expect(await Effect.runPromise(test.store.listSubscriptions(account.id))).toHaveLength(0);
    expect(await Effect.runPromise(test.store.listSubscriptionOwners(account.id))).toHaveLength(0);
  });

  it("merges freshness policies and keeps the provider subscription alive", async () => {
    const test = await makeTestApp();
    const { account } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);
    const spec = redemption(account.twitchUserId);

    const first = await reconcile(test, machine.token, account.id, "script-a", [
      { ...spec, onStale: "drop", maxAgeMs: 60_000 },
    ]);
    expect(first.status).toBe(200);
    const second = await reconcile(test, machine.token, account.id, "script-b", [
      { ...spec, onStale: "deliver", maxAgeMs: 120_000 },
    ]);
    expect(second.status).toBe(200);
    expect(test.twitch.createdSubscriptions).toHaveLength(1);
    const mergedRows = await Effect.runPromise(test.store.listSubscriptions(account.id));
    expect(mergedRows).toHaveLength(1);
    expect(mergedRows[0]).toMatchObject({ onStale: "drop", maxAgeMs: 60_000 });
    expect(json(second.body)).toMatchObject({
      subscriptions: [expect.objectContaining({ owners: ["script-a", "script-b"] })],
    });

    const removed = await reconcile(test, machine.token, account.id, "script-a", []);
    expect(removed.status).toBe(200);
    expect(test.twitch.deletedSubscriptions).toEqual([]);
    const remainingRows = await Effect.runPromise(test.store.listSubscriptions(account.id));
    expect(remainingRows).toHaveLength(1);
    expect(remainingRows[0]).toMatchObject({ onStale: "deliver", maxAgeMs: 120_000 });
    expect(json(removed.body)).toMatchObject({
      subscriptions: [expect.objectContaining({ owners: ["script-b"] })],
    });
  });
});

describe("EventSub subscription reconciliation", () => {
  it("uses the configured public origin for EventSub callbacks", async () => {
    const publicOrigin = "https://ballast-cloud-dev-brendonovich.brendonovich.workers.dev";
    const test = await makeTestApp({ publicOrigin });
    const { account } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);
    const spec = {
      type: "channel.channel_points_custom_reward_redemption.add",
      version: 1,
      condition: { broadcaster_user_id: account.twitchUserId },
      onStale: "drop",
      maxAgeMs: 60_000,
    };

    const result = await test.request({
      method: "POST",
      path: "/api/twitch/subscriptions/reconcile",
      headers: { authorization: `Bearer ${machine.token}` },
      body: { connectionId: account.id, subscriptions: [spec] },
    });
    expect(result.status).toBe(200);
    expect(test.twitch.createdSubscriptions).toHaveLength(1);
    expect(test.twitch.createdSubscriptions[0]?.callback).toBe(
      `${publicOrigin}/webhooks/twitch/eventsub/${account.id}`,
    );
  });

  it("creates, keeps and deletes provider subscriptions and enforces cost limits", async () => {
    const test = await makeTestApp();
    const { account } = await test.seedAccount({});
    const machine = await test.seedMachine(account.accountId);
    const headers = { authorization: `Bearer ${machine.token}` };
    const spec = {
      type: "channel.channel_points_custom_reward_redemption.add",
      version: 1,
      condition: { broadcaster_user_id: account.twitchUserId },
      onStale: "drop",
      maxAgeMs: 60_000,
    };

    const first = await test.request({
      method: "POST",
      path: "/api/twitch/subscriptions/reconcile",
      headers,
      body: { connectionId: account.id, subscriptions: [spec] },
    });
    expect(first.status).toBe(200);
    expect(json(first.body)).toMatchObject({ totalCost: 1, maxCost: 10 });
    expect(test.twitch.createdSubscriptions).toHaveLength(1);
    expect(test.twitch.createdSubscriptions[0]?.secret).toBe("event-sub-secret");

    const second = await test.request({
      method: "POST",
      path: "/api/twitch/subscriptions/reconcile",
      headers,
      body: { connectionId: account.id, subscriptions: [spec] },
    });
    expect(second.status).toBe(200);
    expect(test.twitch.createdSubscriptions).toHaveLength(1);

    const tooExpensive = await test.request({
      method: "POST",
      path: "/api/twitch/subscriptions/reconcile",
      headers,
      body: {
        connectionId: account.id,
        subscriptions: Array.from({ length: 11 }, (_, index) => ({
          ...spec,
          type: `channel.topic_${index}`,
        })),
      },
    });
    expect(tooExpensive.status).toBe(409);
    expect(json(tooExpensive.body)).toMatchObject({
      error: { tag: "cost_limit_exceeded", details: { totalCost: 11, maxCost: 10 } },
    });

    const empty = await test.request({
      method: "POST",
      path: "/api/twitch/subscriptions/reconcile",
      headers,
      body: { connectionId: account.id, subscriptions: [] },
    });
    expect(empty.status).toBe(200);
    expect(test.twitch.deletedSubscriptions).toEqual(["sub_1"]);
    expect(await Effect.runPromise(test.store.listSubscriptions(account.id))).toHaveLength(0);
  });
});
