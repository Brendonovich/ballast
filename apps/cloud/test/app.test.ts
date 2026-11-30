import { describe, expect, it } from "vitest";
import { EventSub } from "@ballast/module-twitch";
import type { ShareRow, SharesApiRpc } from "@ballast/shares-api";
import { Effect, Option } from "effect";

import { hashMachineToken } from "../src/secrets.ts";

import { makeOidcIdentityProvider } from "../src/shares/oidc.ts";
import { startTestIssuer } from "./support/test-issuer.ts";
import { makeTestApp } from "./support/test-app.ts";

const json = (body: string | undefined) =>
  body === undefined ? undefined : JSON.parse(body) as unknown;

/** Drive the device grant the agent performs, against the test issuer. */
const signIn = async (
  test: Awaited<ReturnType<typeof makeTestApp>>,
  options: {
    readonly clientId: string;
    readonly scope: string;
    readonly machineName?: string;
    readonly machineKey?: string;
  },
) => {
  const started = await test.request({
    method: "POST",
    path: "/oauth2/device_authorization",
    body: {
      client_id: options.clientId,
      scope: options.scope,
      machine_name: options.machineName ?? "Studio PC",
      platform: "darwin",
      machine_key: options.machineKey ?? "key-1",
    },
  });
  expect(started.status).toBe(200);
  const authorization = JSON.parse(started.body ?? "{}") as {
    device_code: string;
    user_code: string;
    verification_uri: string;
  };
  expect(authorization.verification_uri).toContain("/oauth2/device");

  const login = await test.request({
    method: "GET",
    path: "/oauth2/device/login?user_code=" + encodeURIComponent(authorization.user_code),
  });
  expect(login.status).toBe(302);
  const authorize = new URL(login.headers?.location ?? "");
  const issued = await fetch(authorize, { redirect: "manual" });
  const callback = new URL(issued.headers.get("location") ?? "");
  const back = await test.request({ method: "GET", path: callback.pathname + callback.search });
  expect(back.status).toBe(200);

  const tokenResponse = await test.request({
    method: "POST",
    path: "/oauth2/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    rawBody: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: authorization.device_code,
      client_id: options.clientId,
    }).toString(),
  });
  expect(tokenResponse.status).toBe(200);
  return JSON.parse(tokenResponse.body ?? "{}") as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    scope: string;
  };
};

const signInMachine = (test: Awaited<ReturnType<typeof makeTestApp>>, machineKey = "key-1") =>
  signIn(test, {
    clientId: "ballast-agent",
    scope: "machine offline_access",
    machineName: "Studio PC",
    machineKey,
  });

/** Only the share call this test makes; everything else is unused. */
const fakeShares = (): SharesApiRpc => {
  const row: ShareRow = {
    id: "shr_test",
    ownerAccountId: "",
    name: "Demo",
    repo: "ballast-test",
    shareCode: "ABCDEFGHJKLM",
    currentSha: null,
    manifestHash: null,
    message: null,
    deployedAt: null,
    createdAt: 0,
    updatedAt: 0,
  };
  return {
    createShare: (input) => Effect.succeed({ ...row, ownerAccountId: input.ownerAccountId, name: input.name }),
    getShare: () => Effect.succeed(null),
    findShareByCode: () => Effect.succeed(null),
    deployToken: () => Effect.die("unused"),
    recordDeploy: () => Effect.die("unused"),
    diff: () => Effect.die("unused"),
  };
};

const tokenRow = async (
  test: Awaited<ReturnType<typeof makeTestApp>>,
  token: string,
) => {
  const row = await Effect.runPromise(
    test.store.findOAuthTokenByHash(await hashMachineToken(test.config.tokenPepper, token)),
  );
  if (Option.isNone(row)) throw new Error("token not stored");
  return row.value;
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
    const issuer = await startTestIssuer();
    const test = await makeTestApp({
      identity: makeOidcIdentityProvider({
        issuer: issuer.issuer,
        clientId: issuer.clientId,
        signingKey: JSON.parse(issuer.clientKey),
        insecure: true,
      }),
    });
    try {
      const tokens = await signInMachine(test);
      expect(tokens.access_token).toMatch(/^blst_a_/);
      expect(tokens.scope).toContain("machine");
      const row = await tokenRow(test, tokens.access_token);
      expect(row.machineId).toMatch(/^m_/);

      const authorize = await test.request({
        method: "POST",
        path: "/api/twitch/authorize",
        headers: { authorization: `Bearer ${tokens.access_token}` },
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
      expect(connected.accountId).toBe(row.accountId);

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
        headers: { authorization: `Bearer ${tokens.access_token}` },
      });
      expect(connections.status).toBe(200);
      expect(json(connections.body)).toMatchObject({
        connections: [expect.objectContaining({ id: connected.connectionId, login: "streamer" })],
      });

      const token = await test.request({
        method: "POST",
        path: "/api/tokens/twitch",
        headers: { authorization: `Bearer ${tokens.access_token}` },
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
        headers: { authorization: `Bearer ${tokens.access_token}` },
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
        headers: { authorization: `Bearer ${tokens.access_token}` },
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

  it("gives a signed-in machine and a share sign-in the same account", async () => {
    const issuer = await startTestIssuer();
    const test = await makeTestApp({
      identity: makeOidcIdentityProvider({
        issuer: issuer.issuer,
        clientId: issuer.clientId,
        signingKey: JSON.parse(issuer.clientKey),
        insecure: true,
      }),
    });
    try {
      const machineTokens = await signInMachine(test);
      const shareTokens = await signIn(test, {
        clientId: "ballast-cli",
        scope: "shares:write offline_access",
      });
      const machine = await tokenRow(test, machineTokens.access_token);
      const share = await tokenRow(test, shareTokens.access_token);
      expect(share.accountId).toBe(machine.accountId);
      expect(share.scopes).toContain("shares:write");

      // A second sign-in for the same identity reuses the account, not the machine.
      const secondTokens = await signInMachine(test, "key-2");
      const second = await tokenRow(test, secondTokens.access_token);
      expect(second.accountId).toBe(machine.accountId);
      expect(second.machineId).not.toBe(machine.machineId);
    } finally {
      await issuer.close();
    }
  });

  it("lets the machine's one cloud sign-in publish shares", async () => {
    const issuer = await startTestIssuer();
    const test = await makeTestApp({
      shares: fakeShares(),
      identity: makeOidcIdentityProvider({
        issuer: issuer.issuer,
        clientId: issuer.clientId,
        signingKey: JSON.parse(issuer.clientKey),
        insecure: true,
      }),
    });
    try {
      const tokens = await signIn(test, {
        clientId: "ballast-agent",
        scope: "machine shares:write offline_access",
      });
      const row = await tokenRow(test, tokens.access_token);
      expect(row.scopes).toEqual(expect.arrayContaining(["machine", "shares:write", "offline_access"]));

      const created = await test.request({
        method: "POST",
        path: "/api/shares",
        headers: { authorization: "Bearer " + tokens.access_token },
        body: { name: "Demo" },
      });
      expect(created.status).toBe(201);
      expect(json(created.body)).toMatchObject({
        share: { owner: true, name: "Demo" },
        shareCode: "ABCD-EFGH-JKLM",
      });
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

  it("rotates refresh tokens, rejects reuse and revokes the family", async () => {
    const issuer = await startTestIssuer();
    const test = await makeTestApp({
      identity: makeOidcIdentityProvider({
        issuer: issuer.issuer,
        clientId: issuer.clientId,
        signingKey: JSON.parse(issuer.clientKey),
        insecure: true,
      }),
    });
    try {
    const tokens = await signInMachine(test);
    const refresh = (refreshToken: string) =>
      test.request({
        method: "POST",
        path: "/oauth2/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        rawBody: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: "ballast-agent",
        }).toString(),
      });

    const first = await refresh(tokens.refresh_token);
    expect(first.status).toBe(200);
    const rotated = JSON.parse(first.body ?? "{}") as {
      access_token: string;
      refresh_token: string;
    };
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

    // Reusing the rotated token is treated as a leak: the whole family dies.
    const reuse = await refresh(tokens.refresh_token);
    expect(reuse.status).toBe(400);
    expect(json(reuse.body)).toMatchObject({ error: "invalid_grant" });

    const account = await test.request({
      method: "GET",
      path: "/api/account",
      headers: { authorization: "Bearer " + rotated.access_token },
    });
    expect(account.status).toBe(401);
    } finally {
      await issuer.close();
    }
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
    await test.seedMachine(account.accountId);
    await test.seedSubscription(account, { providerSubscriptionId: "sub-1" });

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
    expect(test.relay.events[0]?.streamId).toBe(account.relayStreamId);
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
    await test.seedMachine(account.accountId);
    await test.seedSubscription(account, { providerSubscriptionId: "sub-1" });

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
        streamId: account.relayStreamId,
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


describe("EventSub conduit ingress", () => {
  it("fans a conduit notification out to the connection that owns the subscription", async () => {
    const test = await makeTestApp();
    const { account } = await test.seedAccount({});
    await test.seedSubscription(account, { providerSubscriptionId: "sub-conduit" });
    const receivedAt = new Date();

    await Effect.runPromise(
      test.app.handleEventSubNotification({
        messageId: "conduit-msg-1",
        messageTimestamp: receivedAt,
        receivedAt,
        subscription: {
          id: "sub-conduit",
          status: "enabled",
          type: "channel.channel_points_custom_reward_redemption.add",
          version: "1",
          condition: { broadcaster_user_id: account.twitchUserId },
        },
        type: "channel.channel_points_custom_reward_redemption.add",
        payload: {
          id: "redemption-2",
          redeemed_at: new Date("2026-01-01T00:00:00.000Z"),
        },
      }),
    );

    expect(test.relay.events).toHaveLength(1);
    expect(test.relay.events[0]?.streamId).toBe(account.relayStreamId);
    expect(test.relay.events[0]?.envelope).toMatchObject({
      id: "twitch:conduit-msg-1",
      connectionId: account.id,
      topic: "twitch/channel.channel_points_custom_reward_redemption.add",
      payload: {
        id: "redemption-2",
        redeemed_at: "2026-01-01T00:00:00.000Z",
      },
    });
  });
});

describe("deployment hardening", () => {
  it("rate-limits device authorizations per client IP", async () => {
    const test = await makeTestApp();
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await test.request({
        method: "POST",
        path: "/oauth2/device_authorization",
        headers: { "cf-connecting-ip": "203.0.113.7" },
        body: { client_id: "ballast-agent", scope: "machine offline_access" },
      });
      expect(response.status).toBe(200);
    }
    const limited = await test.request({
      method: "POST",
      path: "/oauth2/device_authorization",
      headers: { "cf-connecting-ip": "203.0.113.7" },
      body: { client_id: "ballast-agent", scope: "machine offline_access" },
    });
    expect(limited.status).toBe(429);
    expect(json(limited.body)).toMatchObject({
      error: { tag: "rate_limited", details: { limit: 20 } },
    });
  });

  it("rate-limits device sign-ins per client IP", async () => {
    const test = await makeTestApp();
    for (let attempt = 0; attempt < 60; attempt++) {
      const response = await test.request({
        method: "GET",
        path: "/oauth2/device/login?user_code=ABCD-EFGH",
        headers: { "cf-connecting-ip": "203.0.113.8" },
      });
      expect(response.status).toBe(200);
    }
    const limited = await test.request({
      method: "GET",
      path: "/oauth2/device/login?user_code=ABCD-EFGH",
      headers: { "cf-connecting-ip": "203.0.113.8" },
    });
    expect(limited.status).toBe(429);
    expect(json(limited.body)).toMatchObject({
      error: { tag: "rate_limited", details: { limit: 60 } },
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
    await test.seedMachine("user-1");
    await test.seedSubscription(bot, {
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
  it("creates EventSub subscriptions on the app conduit", async () => {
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
    expect(test.twitch.createdSubscriptions[0]?.transport).toEqual({
      method: "conduit",
      conduitId: test.twitch.conduitId,
    });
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
    expect(test.twitch.createdSubscriptions[0]?.transport).toEqual({
      method: "conduit",
      conduitId: test.twitch.conduitId,
    });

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
