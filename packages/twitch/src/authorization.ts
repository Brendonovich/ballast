import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { subscriptions, type SubscriptionType } from "./eventsub/subscriptions.ts";
import { isRequestName, requests, type RequestName } from "./helix/requests.ts";
import { makeClientCredentialsTokenProvider } from "./protocol/token.ts";
import type { TwitchConfig } from "./resource.ts";

export const DEFAULT_VALIDATE_URL = "https://id.twitch.tv/oauth2/validate";

export interface HelixRequirement {
  readonly type: "helix";
  readonly request: RequestName;
}

export interface EventSubRequirement {
  readonly type: "eventsub";
  readonly topic: SubscriptionType;
}

export type TwitchRequirement = HelixRequirement | EventSubRequirement;

export const helixRequirement = (request: RequestName): HelixRequirement => ({
  type: "helix",
  request,
});

export const eventSubRequirement = (topic: SubscriptionType): EventSubRequirement => ({
  type: "eventsub",
  topic,
});

/** Helix requests Twitch only allows with a user access token. */
const userOnlyRequests: ReadonlySet<RequestName> = new Set([
  "modifyChannelInformation",
  "createCustomReward",
  "updateCustomReward",
  "deleteCustomReward",
  "getCustomRewards",
  "updateRedemptionStatus",
  "createClip",
  "createPoll",
  "getPolls",
  "endPoll",
  "createPrediction",
  "getPredictions",
  "endPrediction",
  "getBroadcasterSubscriptions",
  "getChannelVips",
  "addChannelVip",
  "removeChannelVip",
]);

const requestScopeAlternatives: Partial<Record<RequestName, ReadonlyArray<string>>> = {
  modifyChannelInformation: ["user:edit:broadcast"],
  getCustomRewards: ["channel:manage:redemptions"],
  getPolls: ["channel:manage:polls"],
  getPredictions: ["channel:manage:predictions"],
  getChannelVips: ["channel:manage:vips"],
};

/** Extra scopes Twitch requires from the app-authorized originator user. */
const appOriginatorExtraScopes: Partial<Record<RequestName, ReadonlyArray<string>>> = {
  sendChatMessage: ["user:bot"],
  sendAnnouncement: ["user:bot"],
  banUser: ["user:bot"],
  unbanUser: ["user:bot"],
};

const topicScopeAlternatives: Partial<Record<SubscriptionType, ReadonlyArray<string>>> = {
  "channel.channel_points_custom_reward_redemption.add": ["channel:manage:redemptions"],
  "channel.channel_points_custom_reward_redemption.update": ["channel:manage:redemptions"],
  "channel.channel_points_custom_reward.add": ["channel:manage:redemptions"],
  "channel.channel_points_custom_reward.update": ["channel:manage:redemptions"],
  "channel.channel_points_custom_reward.remove": ["channel:manage:redemptions"],
  "channel.poll.begin": ["channel:manage:polls"],
  "channel.poll.progress": ["channel:manage:polls"],
  "channel.poll.end": ["channel:manage:polls"],
  "channel.prediction.begin": ["channel:manage:predictions"],
  "channel.prediction.progress": ["channel:manage:predictions"],
  "channel.prediction.lock": ["channel:manage:predictions"],
  "channel.prediction.end": ["channel:manage:predictions"],
};

type ScopeGroups = ReadonlyArray<ReadonlyArray<string>>;

const scopeGroupsFor = (scopes: ReadonlyArray<string>, alternatives?: ReadonlyArray<string>): ScopeGroups => {
  if (scopes.length === 0) return [];
  if (alternatives !== undefined && alternatives.length > 0) {
    return [[...scopes, ...alternatives]];
  }
  return scopes.map((scope) => [scope]);
};

const requestScopeGroups = (name: RequestName): ScopeGroups =>
  scopeGroupsFor(requests[name].scopes, requestScopeAlternatives[name]);

const topicScopeGroups = (type: SubscriptionType): ScopeGroups =>
  scopeGroupsFor(subscriptions[type].scopes, topicScopeAlternatives[type]);

const missingScopeGroups = (
  granted: ReadonlySet<string>,
  groups: ScopeGroups,
): ScopeGroups => groups.filter((group) => !group.some((scope) => granted.has(scope)));

const formatMissingScopes = (groups: ScopeGroups): string =>
  groups.map((group) => "\n  • " + group.join(" or ")).join("");

const isHelixRequirement = (value: unknown): value is HelixRequirement =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  value.type === "helix" &&
  "request" in value &&
  typeof value.request === "string" &&
  isRequestName(value.request);

const isEventSubRequirement = (value: unknown): value is EventSubRequirement =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  value.type === "eventsub" &&
  "topic" in value &&
  typeof value.topic === "string" &&
  value.topic in subscriptions;

const parseRequirements = (requirements: ReadonlyArray<unknown>) => {
  const helix = new Set<RequestName>();
  const eventsub = new Set<SubscriptionType>();
  for (const requirement of requirements) {
    if (isHelixRequirement(requirement)) helix.add(requirement.request);
    else if (isEventSubRequirement(requirement)) eventsub.add(requirement.topic);
  }
  return { helix: [...helix], eventsub: [...eventsub] };
};

const ValidateResponse = Schema.Struct({
  client_id: Schema.String,
  login: Schema.optional(Schema.NullOr(Schema.String)),
  user_id: Schema.optional(Schema.NullOr(Schema.String)),
  scopes: Schema.optional(Schema.Array(Schema.String)),
  expires_in: Schema.Number,
});

const AuthorizationResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      user_id: Schema.String,
      scopes: Schema.Array(Schema.String),
      has_authorized: Schema.Boolean,
    }),
  ),
});

const errorBodyMessage = (body: unknown): string | undefined => {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as Record<string, unknown>;
  for (const key of ["message", "error_description", "error"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
};

const readJson = (response: { readonly json: Effect.Effect<unknown, unknown> }) =>
  response.json.pipe(Effect.catch(() => Effect.succeed(undefined)));

const validateUserToken = (
  config: TwitchConfig,
  http: HttpClient.HttpClient,
) =>
  Effect.gen(function* () {
    if (config.auth.type !== "accessToken") {
      return yield* Effect.die(new Error("validateUserToken called for non-user auth"));
    }
    const url = config.validateUrl ?? DEFAULT_VALIDATE_URL;
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeaders({
        Authorization: "OAuth " + config.auth.accessToken,
        Accept: "application/json",
      }),
    );
    const response = yield* http.execute(request).pipe(
      Effect.mapError(
        (cause) =>
          new Error("Could not validate Twitch access token: " + cause.message),
      ),
    );
    const body = yield* readJson(response);
    if (response.status < 200 || response.status >= 300) {
      return yield* Effect.fail(
        new Error(
          "Twitch rejected the accessToken" +
            (errorBodyMessage(body) === undefined ? "" : ": " + errorBodyMessage(body)),
        ),
      );
    }
    const decoded = yield* Schema.decodeUnknownEffect(ValidateResponse)(body).pipe(
      Effect.mapError(
        (cause) => new Error("Twitch returned an invalid validate response: " + cause.message),
      ),
    );
    if (decoded.client_id !== config.clientId) {
      return yield* Effect.fail(
        new Error(
          `Twitch accessToken belongs to client "${decoded.client_id}", not "${config.clientId}"`,
        ),
      );
    }
    if (decoded.user_id !== config.userId) {
      return yield* Effect.fail(
        new Error(
          `Twitch accessToken belongs to user "${decoded.user_id ?? "(none)"}", not configured userId "${config.userId}"`,
        ),
      );
    }
    return { scopes: decoded.scopes ?? [] };
  });

const getUserAuthorization = (
  config: TwitchConfig,
  http: HttpClient.HttpClient,
  accessToken: string,
  userId: string,
) =>
  Effect.gen(function* () {
    const baseUrl = (config.helixUrl ?? "https://api.twitch.tv/helix").replace(/\/$/, "");
    const url = new URL(baseUrl + "/authorization/users");
    url.searchParams.append("user_id", userId);
    const request = HttpClientRequest.get(url.toString()).pipe(
      HttpClientRequest.setHeaders({
        Authorization: "Bearer " + accessToken,
        "Client-Id": config.clientId,
        Accept: "application/json",
      }),
    );
    const response = yield* http.execute(request).pipe(
      Effect.mapError(
        (cause) =>
          new Error("Could not check Twitch user authorization: " + cause.message),
      ),
    );
    const body = yield* readJson(response);
    if (response.status < 200 || response.status >= 300) {
      return yield* Effect.fail(
        new Error(
          "Could not check Twitch user authorization" +
            (errorBodyMessage(body) === undefined ? "" : ": " + errorBodyMessage(body)),
        ),
      );
    }
    const decoded = yield* Schema.decodeUnknownEffect(AuthorizationResponse)(body).pipe(
      Effect.mapError(
        (cause) =>
          new Error("Twitch returned an invalid authorization response: " + cause.message),
      ),
    );
    return decoded.data.find((entry) => entry.user_id === userId);
  });

const validateAccessTokenAccount = (
  config: TwitchConfig,
  http: HttpClient.HttpClient,
  requirements: ReturnType<typeof parseRequirements>,
) =>
  Effect.gen(function* () {
    const validated = yield* validateUserToken(config, http);
    const granted = new Set(validated.scopes);
    const missing: Array<{ readonly source: string; readonly groups: ScopeGroups }> = [];

    for (const request of requirements.helix) {
      const groups = missingScopeGroups(granted, requestScopeGroups(request));
      if (groups.length > 0) missing.push({ source: `helix/${request}`, groups });
    }
    for (const topic of requirements.eventsub) {
      const groups = missingScopeGroups(granted, topicScopeGroups(topic));
      if (groups.length > 0) missing.push({ source: `event/${topic}`, groups });
    }

    if (missing.length > 0) {
      return yield* Effect.fail(
        new Error(
          "Twitch accessToken for user " +
            config.userId +
            " is missing scopes:" +
            missing
              .map((item) =>
                item.groups
                  .map((group) => "\n  • " + item.source + ": " + group.join(" or "))
                  .join(""),
              )
              .join(""),
        ),
      );
    }
  });

const validateClientCredentialsAccount = (
  config: TwitchConfig,
  http: HttpClient.HttpClient,
  requirements: ReturnType<typeof parseRequirements>,
) =>
  Effect.gen(function* () {
    if (requirements.eventsub.length > 0) {
      return yield* Effect.fail(
        new Error("EventSub requires accessToken auth; clientCredentials cannot be used"),
      );
    }

    const userOnly = requirements.helix.filter((request) => userOnlyRequests.has(request));
    if (userOnly.length > 0) {
      return yield* Effect.fail(
        new Error(
          "These Helix requests require accessToken (user token) auth and cannot use clientCredentials: " +
            userOnly.join(", "),
        ),
      );
    }

    if (config.auth.type !== "clientCredentials") {
      return yield* Effect.die(new Error("validateClientCredentialsAccount called for non-app auth"));
    }
    const tokenProvider = yield* makeClientCredentialsTokenProvider({
      clientId: config.clientId,
      clientSecret: config.auth.clientSecret,
      ...(config.auth.tokenUrl === undefined ? {} : { tokenUrl: config.auth.tokenUrl }),
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
    const token = yield* tokenProvider.getToken.pipe(
      Effect.mapError((error) => new Error(error.message)),
    );

    const requiredGroups: Array<ReadonlyArray<string>> = [];
    for (const request of requirements.helix) {
      requiredGroups.push(...requestScopeGroups(request));
      for (const scope of appOriginatorExtraScopes[request] ?? []) {
        requiredGroups.push([scope]);
      }
    }
    if (requiredGroups.length === 0) return;

    const authorization = yield* getUserAuthorization(
      config,
      http,
      token.accessToken,
      config.userId,
    );
    if (authorization === undefined || !authorization.has_authorized) {
      return yield* Effect.fail(
        new Error(
          `Missing authorization scopes:${formatMissingScopes(requiredGroups)}`,
        ),
      );
    }
    const missing = missingScopeGroups(new Set(authorization.scopes), requiredGroups);
    if (missing.length > 0) {
      return yield* Effect.fail(
        new Error(
          `Missing authorization scopes:${formatMissingScopes(missing)}`,
        ),
      );
    }
  });

export const validateTwitchAccount = (
  config: TwitchConfig,
  requirements: ReadonlyArray<unknown>,
): Effect.Effect<void, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const parsed = parseRequirements(requirements);
      const httpContext = yield* Layer.build(FetchHttpClient.layer);
      const http = Context.get(httpContext, HttpClient.HttpClient);
      if (config.auth.type === "accessToken") {
        yield* validateAccessTokenAccount(config, http, parsed);
      } else {
        yield* validateClientCredentialsAccount(config, http, parsed);
      }
    }),
  );
