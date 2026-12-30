import { Effect } from "effect";

import { Runtime, type RuntimeService } from "@ballast/core";
import {
  makeSubscription,
  ScriptHost,
  type EventSubscription,
  type SubscriptionOptions,
} from "@ballast/core";
import {
  subscriptionRequest,
  subscriptions,
  type ConditionOf,
  type PayloadOf,
  type SubscriptionRequest,
  type SubscriptionType,
} from "../eventsub/subscriptions.ts";
import { eventSubRequirement } from "../authorization.ts";
import { topicKey } from "../protocol/topic.ts";
import { twitchAccountResourceKey } from "../resource.ts";
import type { TwitchAccount } from "./account.ts";

export type TopicCondition = Readonly<
  Record<string, string | { readonly slot: string }>
>;

/** Options for channel point redemption events. */
export interface ChannelPointsRedemptionOptions {
  /** Only receive redemptions of this reward, instead of the whole channel. */
  readonly rewardId?: string;
}

/** Options for `channel.chat.message`. */
export interface ChatMessageOptions {
  /** The channel whose chat to read. Defaults to the subscribing account. */
  readonly broadcaster?: TwitchAccount;
}

/** Options for `channel.follow`. */
export interface FollowOptions {
  /** The channel to watch follows for. Defaults to the subscribing account. */
  readonly broadcaster?: TwitchAccount;
}

/** Options for `channel.raid`. */
export interface RaidOptions {
  /** `incoming` receives raids into this channel; `outgoing` receives raids it starts. */
  readonly direction?: "incoming" | "outgoing";
}

/** Options for custom reward update/remove events. */
export interface CustomRewardOptions {
  /** Only receive changes for this reward, instead of every reward. */
  readonly rewardId?: string;
}

/** Per-EventSub-type options accepted by `Event.subscribe(connection, options)`. */
export interface TwitchTopicOptionsMap {
  "channel.channel_points_custom_reward_redemption.add": ChannelPointsRedemptionOptions;
  "channel.channel_points_custom_reward_redemption.update": ChannelPointsRedemptionOptions;
  "channel.channel_points_custom_reward.update": CustomRewardOptions;
  "channel.channel_points_custom_reward.remove": CustomRewardOptions;
  "channel.chat.message": ChatMessageOptions;
  "channel.follow": FollowOptions;
  "channel.raid": RaidOptions;
}

export type TwitchEventOptions<Type extends SubscriptionType> = SubscriptionOptions &
  (Type extends keyof TwitchTopicOptionsMap ? TwitchTopicOptionsMap[Type] : {});

export interface TwitchEvent<Type extends SubscriptionType> {
  readonly type: Type;
  /** Ballast topic key: `twitch/<subscription type>`. */
  readonly topic: `twitch/${SubscriptionType}`;
  readonly scopes: ReadonlyArray<string>;
  /**
   * Declare a top-level EventSub subscription. Runtime connects it through
   * Helix and exposes a handle with `.list()` and `.forEach(...)`.
   */
  readonly subscribe: (
    connection: TwitchAccount,
    options: TwitchEventOptions<Type>,
  ) => Effect.Effect<EventSubscription<PayloadOf<Type>>, never, ScriptHost>;
}

export const conditionFor = <Type extends SubscriptionType>(
  type: Type,
  connection: TwitchAccount,
  options: TwitchEventOptions<Type>,
): TopicCondition => {
  switch (type) {
    case "channel.chat.message": {
      const value = options as ChatMessageOptions | undefined;
      return {
        broadcaster_user_id: { slot: (value?.broadcaster ?? connection).slot },
        user_id: { slot: connection.slot },
      };
    }
    case "channel.follow": {
      const value = options as FollowOptions | undefined;
      return {
        broadcaster_user_id: { slot: (value?.broadcaster ?? connection).slot },
        moderator_user_id: { slot: connection.slot },
      };
    }
    case "channel.raid": {
      const value = options as RaidOptions | undefined;
      return value?.direction === "outgoing"
        ? { from_broadcaster_user_id: { slot: connection.slot } }
        : { to_broadcaster_user_id: { slot: connection.slot } };
    }
    case "channel.channel_points_custom_reward_redemption.add":
    case "channel.channel_points_custom_reward_redemption.update": {
      const value = options as ChannelPointsRedemptionOptions | undefined;
      return {
        broadcaster_user_id: { slot: connection.slot },
        ...(value?.rewardId === undefined ? {} : { reward_id: value.rewardId }),
      };
    }
    case "channel.channel_points_custom_reward.update":
    case "channel.channel_points_custom_reward.remove": {
      const value = options as CustomRewardOptions | undefined;
      return {
        broadcaster_user_id: { slot: connection.slot },
        ...(value?.rewardId === undefined ? {} : { reward_id: value.rewardId }),
      };
    }
    default:
      return { broadcaster_user_id: { slot: connection.slot } };
  }
};

const resolveCondition = (
  runtime: RuntimeService,
  template: TopicCondition,
): Effect.Effect<Record<string, string>, any> =>
  Effect.gen(function* () {
    const entries: Array<[string, string]> = [];
    for (const [key, value] of Object.entries(template)) {
      if (typeof value === "string") {
        entries.push([key, value]);
        continue;
      }
      const capability = yield* runtime.get(twitchAccountResourceKey(value.slot));
      entries.push([key, yield* capability.getUserId]);
    }
    return Object.fromEntries(entries);
  });

const subscribeToTopic = <Type extends SubscriptionType>(
  connection: TwitchAccount,
  type: Type,
  options: TwitchEventOptions<Type>,
): Effect.Effect<EventSubscription<PayloadOf<Type>>, never, ScriptHost> => {
  const conditionTemplate = conditionFor(type, connection, options);
  return Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.addRequirement(connection.slot, eventSubRequirement(type));
    return yield* makeSubscription<PayloadOf<Type>>(
      options,
      (publish) =>
        Effect.gen(function* () {
          const runtime = yield* Runtime;
          const resolved = yield* resolveCondition(runtime, conditionTemplate);
          const request: SubscriptionRequest = subscriptionRequest(
            type,
            resolved as ConditionOf<Type>,
          );
          const capability = yield* runtime.get(
            twitchAccountResourceKey(connection.slot),
          );
          yield* capability.subscribe(request, (notification) =>
            publish(notification.payload as PayloadOf<Type>),
          );
        }),
      { "ballast.event.type": type, "ballast.integration": "twitch" },
    );
  });
};

const defineEvent = <Type extends SubscriptionType>(
  type: Type,
): TwitchEvent<Type> => {
  const definition = subscriptions[type];
  return {
    type,
    topic: topicKey(type) as `twitch/${SubscriptionType}`,
    scopes: definition.scopes,
    subscribe: (connection, options) =>
      subscribeToTopic(connection, type, options),
  };
};

/** `channel.channel_points_custom_reward_redemption.add` (scope `channel:read:redemptions`). */
export const ChannelPointsRedemption: TwitchEvent<"channel.channel_points_custom_reward_redemption.add"> = defineEvent("channel.channel_points_custom_reward_redemption.add");
/** `channel.channel_points_custom_reward_redemption.update` (scope `channel:read:redemptions`). */
export const ChannelPointsRedemptionUpdate: TwitchEvent<"channel.channel_points_custom_reward_redemption.update"> = defineEvent("channel.channel_points_custom_reward_redemption.update");
/** `channel.channel_points_custom_reward.add` (scope `channel:read:redemptions`). */
export const CustomRewardAdd: TwitchEvent<"channel.channel_points_custom_reward.add"> = defineEvent("channel.channel_points_custom_reward.add");
/** `channel.channel_points_custom_reward.update` (scope `channel:read:redemptions`). */
export const CustomRewardUpdate: TwitchEvent<"channel.channel_points_custom_reward.update"> = defineEvent("channel.channel_points_custom_reward.update");
/** `channel.channel_points_custom_reward.remove` (scope `channel:read:redemptions`). */
export const CustomRewardRemove: TwitchEvent<"channel.channel_points_custom_reward.remove"> = defineEvent("channel.channel_points_custom_reward.remove");
/** `channel.chat.message` (scope `user:read:chat`). */
export const ChatMessage: TwitchEvent<"channel.chat.message"> = defineEvent("channel.chat.message");
/** `channel.follow` v2 (scope `moderator:read:followers`). */
export const Follow: TwitchEvent<"channel.follow"> = defineEvent("channel.follow");
/** `channel.subscribe` (scope `channel:read:subscriptions`). */
export const Subscribe: TwitchEvent<"channel.subscribe"> = defineEvent("channel.subscribe");
/** `channel.subscription.gift` (scope `channel:read:subscriptions`). */
export const SubscriptionGift: TwitchEvent<"channel.subscription.gift"> = defineEvent("channel.subscription.gift");
/** `channel.subscription.message` (scope `channel:read:subscriptions`). */
export const SubscriptionMessage: TwitchEvent<"channel.subscription.message"> = defineEvent("channel.subscription.message");
/** `channel.subscription.end` (scope `channel:read:subscriptions`). */
export const SubscriptionEnd: TwitchEvent<"channel.subscription.end"> = defineEvent("channel.subscription.end");
/** `channel.cheer` (scope `bits:read`). */
export const Cheer: TwitchEvent<"channel.cheer"> = defineEvent("channel.cheer");
/** `channel.raid` (no scope). */
export const Raid: TwitchEvent<"channel.raid"> = defineEvent("channel.raid");
/** `channel.hype_train.begin` v2 (scope `channel:read:hype_train`). */
export const HypeTrainBegin: TwitchEvent<"channel.hype_train.begin"> = defineEvent("channel.hype_train.begin");
/** `channel.hype_train.progress` v2 (scope `channel:read:hype_train`). */
export const HypeTrainProgress: TwitchEvent<"channel.hype_train.progress"> = defineEvent("channel.hype_train.progress");
/** `channel.hype_train.end` v2 (scope `channel:read:hype_train`). */
export const HypeTrainEnd: TwitchEvent<"channel.hype_train.end"> = defineEvent("channel.hype_train.end");
/** `channel.poll.begin` (scope `channel:read:polls`). */
export const PollBegin: TwitchEvent<"channel.poll.begin"> = defineEvent("channel.poll.begin");
/** `channel.poll.progress` (scope `channel:read:polls`). */
export const PollProgress: TwitchEvent<"channel.poll.progress"> = defineEvent("channel.poll.progress");
/** `channel.poll.end` (scope `channel:read:polls`). */
export const PollEnd: TwitchEvent<"channel.poll.end"> = defineEvent("channel.poll.end");
/** `channel.prediction.begin` (scope `channel:read:predictions`). */
export const PredictionBegin: TwitchEvent<"channel.prediction.begin"> = defineEvent("channel.prediction.begin");
/** `channel.prediction.progress` (scope `channel:read:predictions`). */
export const PredictionProgress: TwitchEvent<"channel.prediction.progress"> = defineEvent("channel.prediction.progress");
/** `channel.prediction.lock` (scope `channel:read:predictions`). */
export const PredictionLock: TwitchEvent<"channel.prediction.lock"> = defineEvent("channel.prediction.lock");
/** `channel.prediction.end` (scope `channel:read:predictions`). */
export const PredictionEnd: TwitchEvent<"channel.prediction.end"> = defineEvent("channel.prediction.end");
/** `channel.update` v2 (no scope). */
export const ChannelUpdate: TwitchEvent<"channel.update"> = defineEvent("channel.update");
/** `stream.online` (no scope). */
export const StreamOnline: TwitchEvent<"stream.online"> = defineEvent("stream.online");
/** `stream.offline` (no scope). */
export const StreamOffline: TwitchEvent<"stream.offline"> = defineEvent("stream.offline");

/** The same event objects as data, keyed by friendly names. */
export const namedTopics = {
  ChannelPointsRedemption,
  ChannelPointsRedemptionUpdate,
  CustomRewardAdd,
  CustomRewardUpdate,
  CustomRewardRemove,
  ChatMessage,
  Follow,
  Subscribe,
  SubscriptionGift,
  SubscriptionMessage,
  SubscriptionEnd,
  Cheer,
  Raid,
  HypeTrainBegin,
  HypeTrainProgress,
  HypeTrainEnd,
  PollBegin,
  PollProgress,
  PollEnd,
  PredictionBegin,
  PredictionProgress,
  PredictionLock,
  PredictionEnd,
  ChannelUpdate,
  StreamOnline,
  StreamOffline,
} as const;

export type NamedTopic = keyof typeof namedTopics;
