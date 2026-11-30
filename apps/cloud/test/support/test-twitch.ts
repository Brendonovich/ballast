import * as Twitch from "@brendonovich/alchemy-twitch";
import type { TwitchAppService } from "@brendonovich/alchemy-twitch";
import { Duration, Effect } from "effect";

import type {
  CreateEventSubSubscription,
  HelixCall,
  TwitchApiService,
  TwitchProviderSubscription,
  TwitchTokenSet,
  TwitchUser,
} from "../../src/twitch-api.ts";

export interface TestTwitchOptions {
  readonly user?: TwitchUser;
  readonly tokens?: Partial<TwitchTokenSet>;
  readonly helix?: (call: HelixCall) => { readonly status: number; readonly body: unknown };
  /** Adds latency to refresh so tests can exercise the refresh lease. */
  readonly refreshDelayMs?: number;
}

export interface TestTwitch {
  readonly service: TwitchApiService;
  readonly eventsub: Twitch.EventSub.EventSubConsumer<Twitch.EventSub.SubscriptionType>;
  readonly conduitId: string;
  readonly createdSubscriptions: Array<CreateEventSubSubscription & { id: string }>;
  readonly deletedSubscriptions: string[];
  readonly helixCalls: HelixCall[];
  readonly refreshCalls: string[];
  readonly exchangeCalls: Array<{ readonly code: string; readonly redirectUri: string }>;
  readonly providerSubscriptions: () => ReadonlyArray<TwitchProviderSubscription>;
}

export const makeTestTwitch = (options: TestTwitchOptions = {}): TestTwitch => {
  const user: TwitchUser = options.user ?? {
    id: "12345",
    login: "streamer",
    displayName: "Streamer",
    email: "streamer@example.com",
  };
  const tokens: TwitchTokenSet = {
    accessToken: options.tokens?.accessToken ?? "access-token-1",
    refreshToken: options.tokens?.refreshToken ?? "refresh-token-1",
    expiresAt: options.tokens?.expiresAt ?? Date.now() + 3_600_000,
    scopes: options.tokens?.scopes ?? ["user:read:email", "channel:read:redemptions"],
  };
  const conduitId = "conduit-test";
  const created: Array<CreateEventSubSubscription & { id: string }> = [];
  const deleted: string[] = [];
  const helixCalls: HelixCall[] = [];
  const refreshCalls: string[] = [];
  const exchangeCalls: Array<{ readonly code: string; readonly redirectUri: string }> = [];
  let providerSubscriptions: Array<TwitchProviderSubscription> = [];
  let nextSubscription = 1;

  const service: TwitchApiService = {
    authorizeUrl: (input) => {
      const url = new URL("http://twitch.test/oauth2/authorize");
      url.searchParams.set("client_id", "test-client-id");
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", input.scopes.join(" "));
      url.searchParams.set("state", input.state);
      if (input.forceVerify === true) url.searchParams.set("force_verify", "true");
      return url.toString();
    },
    exchangeAuthorizationCode: (code, redirectUri) =>
      Effect.sync(() => {
        exchangeCalls.push({ code, redirectUri });
        return tokens;
      }),
    refresh: (refreshToken) =>
      Effect.gen(function* () {
        if (options.refreshDelayMs !== undefined)
          yield* Effect.sleep(Duration.millis(options.refreshDelayMs));
        refreshCalls.push(refreshToken);
        return { ...tokens, accessToken: `refreshed-${refreshCalls.length}` };
      }),
    validateToken: () =>
      Effect.succeed({
        userId: user.id,
        login: user.login,
        scopes: tokens.scopes,
        expiresAt: Date.now() + 3_600_000,
      }),
    clientCredentials: Effect.succeed({
      accessToken: "app-access-token",
      refreshToken: null,
      expiresAt: Date.now() + 3_600_000,
      scopes: [],
    }),
    getUser: () => Effect.succeed(user),
    helix: (call) =>
      Effect.sync(() => {
        helixCalls.push(call);
        return options.helix?.(call) ?? { status: 200, body: { data: [] } };
      }),
    createEventSubSubscription: (_token, input) =>
      Effect.sync(() => {
        const id = `sub_${nextSubscription++}`;
        created.push({ ...input, id });
        providerSubscriptions = [
          ...providerSubscriptions,
          {
            id,
            type: input.type,
            version: String(input.version),
            condition: input.condition,
            status: "enabled",
            transport:
              input.transport.method === "conduit"
                ? {
                    method: "conduit",
                    callback: null,
                    conduitId: input.transport.conduitId,
                  }
                : {
                    method: "webhook",
                    callback: input.transport.callback,
                    conduitId: null,
                  },
          },
        ];
        return { id };
      }),
    deleteEventSubSubscription: (_token, id) =>
      Effect.sync(() => {
        deleted.push(id);
        providerSubscriptions = providerSubscriptions.filter((subscription) => subscription.id !== id);
      }),
    listEventSubSubscriptions: () => Effect.sync(() => providerSubscriptions),
  };

  const twitchApp: TwitchAppService = {
    helix: (call) =>
      Effect.sync(() => {
        if (call.method === "POST" && call.path === "/eventsub/subscriptions") {
          const payload = call.body as {
            readonly type: string;
            readonly version: string;
            readonly condition: Readonly<Record<string, string>>;
            readonly transport: {
              readonly method: "conduit";
              readonly conduit_id: string;
            };
          };
          const existing = providerSubscriptions.find(
            (subscription) =>
              subscription.type === payload.type &&
              subscription.transport.method === "conduit" &&
              JSON.stringify(subscription.condition) === JSON.stringify(payload.condition),
          );
          if (existing !== undefined)
            return { status: 409, body: { message: "subscription already exists" } };
          const id = `sub_${nextSubscription++}`;
          created.push({
            type: payload.type,
            version: Number(payload.version),
            condition: payload.condition,
            transport: {
              method: "conduit",
              conduitId: payload.transport.conduit_id,
            },
            id,
          });
          const subscription: TwitchProviderSubscription = {
            id,
            type: payload.type,
            version: payload.version,
            condition: payload.condition,
            status: "enabled",
            transport: {
              method: "conduit",
              callback: null,
              conduitId: payload.transport.conduit_id,
            },
          };
          providerSubscriptions = [...providerSubscriptions, subscription];
          return {
            status: 202,
            body: {
              data: [
                {
                  id,
                  status: "enabled",
                  type: subscription.type,
                  version: subscription.version,
                  condition: subscription.condition,
                  transport: {
                    method: "conduit",
                    conduit_id: payload.transport.conduit_id,
                  },
                },
              ],
            },
          };
        }
        if (call.method === "GET" && call.path === "/eventsub/subscriptions") {
          const type =
            typeof call.query?.type === "string" ? call.query.type : undefined;
          return {
            status: 200,
            body: {
              data: providerSubscriptions
                .filter((subscription) => type === undefined || subscription.type === type)
                .map((subscription) => ({
                  id: subscription.id,
                  status: subscription.status,
                  type: subscription.type,
                  version: subscription.version,
                  condition: subscription.condition,
                  transport:
                    subscription.transport.method === "conduit"
                      ? {
                          method: "conduit",
                          conduit_id: subscription.transport.conduitId ?? conduitId,
                        }
                      : {
                          method: "webhook",
                          callback: subscription.transport.callback ?? "",
                        },
                })),
            },
          };
        }
        if (call.method === "DELETE" && call.path === "/eventsub/subscriptions") {
          const id = typeof call.query?.id === "string" ? call.query.id : undefined;
          if (id !== undefined) {
            deleted.push(id);
            providerSubscriptions = providerSubscriptions.filter(
              (subscription) => subscription.id !== id,
            );
          }
          return { status: 204, body: null };
        }
        return {
          status: 404,
          body: { message: `no fake for ${call.method} ${call.path}` },
        };
      }),
  };

  const eventsub = Twitch.EventSub.makeConsumer<Twitch.EventSub.SubscriptionType>({
    app: twitchApp,
    conduit: "TestConduit",
    path: "/twitch/eventsub/TestConduit",
    conduitId: Effect.succeed(conduitId),
  });

  return {
    service,
    eventsub,
    conduitId,
    createdSubscriptions: created,
    deletedSubscriptions: deleted,
    helixCalls,
    refreshCalls,
    exchangeCalls,
    providerSubscriptions: () => providerSubscriptions,
  };
};
