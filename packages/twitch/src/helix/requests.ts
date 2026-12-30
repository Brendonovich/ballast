import * as Schema from "effect/Schema";

/** Twitch Helix request definitions as data: method, path, schemas, scopes. */
export type HelixMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface HelixRequest<Input, Output> {
  readonly name: string;
  readonly method: HelixMethod;
  readonly path: string;
  /** Scopes the user token needs. Empty means authorized but unscoped. */
  readonly scopes: ReadonlyArray<string>;
  readonly input: Schema.Codec<Input, unknown, never, never>;
  readonly output: Schema.Codec<Output, unknown, never, never>;
  readonly toQuery: (input: Input) => Readonly<Record<string, string>>;
  readonly toBody: (input: Input) => unknown;
  readonly docsUrl: string;
}

const queryRecord = (
  input: Readonly<Record<string, string | number | boolean | undefined>>,
): Readonly<Record<string, string>> => {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) entries.push([key, String(value)]);
  }
  return Object.fromEntries(entries);
};

const jsonBody = (
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
};

export const defineRequest = <Input, Output>(config: {
  readonly name: string;
  readonly method: HelixMethod;
  readonly path: string;
  readonly scopes?: ReadonlyArray<string>;
  readonly input: Schema.Codec<Input, unknown, never, never>;
  readonly output: Schema.Codec<Output, unknown, never, never>;
  readonly query?: (input: Input) => Readonly<Record<string, string | number | boolean | undefined>>;
  readonly body?: (input: Input) => Readonly<Record<string, unknown>>;
  readonly docsUrl: string;
}): HelixRequest<Input, Output> => ({
  name: config.name,
  method: config.method,
  path: config.path,
  scopes: config.scopes ?? [],
  input: config.input,
  output: config.output,
  toQuery: (input) => queryRecord(config.query?.(input) ?? {}),
  toBody: (input) => (config.body === undefined ? undefined : jsonBody(config.body(input))),
  docsUrl: config.docsUrl,
});

const apiDocs = (page: string, anchor: string): string =>
  `https://dev.twitch.tv/docs/api/reference/${page}/#${anchor}`;

export const TwitchList: <A>(
  item: Schema.Codec<A, unknown, never, never>,
) => Schema.Codec<{ readonly data: ReadonlyArray<A> }, unknown, never, never> = (item) =>
  Schema.Struct({ data: Schema.Array(item) });

export const Pagination: Schema.Struct<{ readonly cursor: Schema.optional<Schema.String>; }> = Schema.Struct({ cursor: Schema.optional(Schema.String) });
export type Pagination = Schema.Schema.Type<typeof Pagination>;

/** A paginated Helix response. Only some endpoints include `total`/`points`. */
export const TwitchPage: <A>(
  item: Schema.Codec<A, unknown, never, never>,
) => Schema.Codec<{
  readonly data: ReadonlyArray<A>;
  readonly pagination?: Pagination | undefined;
  readonly total?: number | undefined;
  readonly points?: number | undefined;
}, unknown, never, never> = (item) =>
  Schema.Struct({
    data: Schema.Array(item),
    pagination: Schema.optional(Pagination),
    total: Schema.optional(Schema.Int),
    points: Schema.optional(Schema.Int),
  });

const Advertisement: Schema.Struct<{ readonly length: Schema.Int; readonly message: Schema.String; readonly retry_after: Schema.Int; }> = Schema.Struct({
  length: Schema.Int,
  message: Schema.String,
  retry_after: Schema.Int,
});
export type Advertisement = Schema.Schema.Type<typeof Advertisement>;

export const User: Schema.Struct<{ readonly id: Schema.String; readonly login: Schema.String; readonly display_name: Schema.String; readonly type: Schema.String; readonly broadcaster_type: Schema.String; readonly description: Schema.String; readonly profile_image_url: Schema.String; readonly offline_image_url: Schema.String; readonly view_count: Schema.Int; readonly email: Schema.optional<Schema.NullOr<Schema.String>>; readonly created_at: Schema.DateFromString; }> = Schema.Struct({
  id: Schema.String,
  login: Schema.String,
  display_name: Schema.String,
  type: Schema.String,
  broadcaster_type: Schema.String,
  description: Schema.String,
  profile_image_url: Schema.String,
  offline_image_url: Schema.String,
  view_count: Schema.Int,
  /** Present only when the token has `user:read:email`. */
  email: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.DateFromString,
});
export type User = Schema.Schema.Type<typeof User>;

export const ChannelInformation: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly broadcaster_login: Schema.String; readonly broadcaster_name: Schema.String; readonly broadcaster_language: Schema.String; readonly game_id: Schema.String; readonly game_name: Schema.String; readonly title: Schema.String; readonly delay: Schema.optional<Schema.Int>; readonly tags: Schema.optional<Schema.$Array<Schema.String>>; readonly content_classification_labels: Schema.optional<Schema.$Array<Schema.Struct<{ readonly id: Schema.String; readonly is_enabled: Schema.Boolean; }>>>; readonly is_branded_content: Schema.optional<Schema.Boolean>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  broadcaster_login: Schema.String,
  broadcaster_name: Schema.String,
  broadcaster_language: Schema.String,
  game_id: Schema.String,
  game_name: Schema.String,
  title: Schema.String,
  delay: Schema.optional(Schema.Int),
  tags: Schema.optional(Schema.Array(Schema.String)),
  content_classification_labels: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, is_enabled: Schema.Boolean })),
  ),
  is_branded_content: Schema.optional(Schema.Boolean),
});
export type ChannelInformation = Schema.Schema.Type<typeof ChannelInformation>;

export const CustomReward: Schema.Struct<{ readonly id: Schema.String; readonly title: Schema.String; readonly prompt: Schema.String; readonly cost: Schema.Int; readonly is_enabled: Schema.Boolean; readonly is_user_input_required: Schema.Boolean; readonly is_paused: Schema.Boolean; readonly is_in_stock: Schema.Boolean; readonly should_redemptions_skip_request_queue: Schema.Boolean; readonly background_color: Schema.String; readonly image: Schema.optional<Schema.NullOr<Schema.String>>; readonly default_image: Schema.optional<Schema.Struct<{ readonly url_1x: Schema.String; readonly url_2x: Schema.String; readonly url_4x: Schema.String; }>>; readonly broadcaster_id: Schema.optional<Schema.String>; readonly broadcaster_login: Schema.optional<Schema.String>; readonly broadcaster_name: Schema.optional<Schema.String>; readonly max_per_stream_setting: Schema.optional<Schema.Struct<{ readonly is_enabled: Schema.Boolean; readonly max_per_stream: Schema.Int; }>>; readonly max_per_user_per_stream_setting: Schema.optional<Schema.Struct<{ readonly is_enabled: Schema.Boolean; readonly max_per_user_per_stream: Schema.Int; }>>; readonly global_cooldown_setting: Schema.optional<Schema.Struct<{ readonly is_enabled: Schema.Boolean; readonly global_cooldown_seconds: Schema.Int; }>>; readonly redemptions_redeemed_current_stream: Schema.optional<Schema.NullOr<Schema.Int>>; readonly cooldown_expires_at: Schema.optional<Schema.NullOr<Schema.String>>; }> = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  cost: Schema.Int,
  is_enabled: Schema.Boolean,
  is_user_input_required: Schema.Boolean,
  is_paused: Schema.Boolean,
  is_in_stock: Schema.Boolean,
  should_redemptions_skip_request_queue: Schema.Boolean,
  background_color: Schema.String,
  image: Schema.optional(Schema.NullOr(Schema.String)),
  default_image: Schema.optional(
    Schema.Struct({
      url_1x: Schema.String,
      url_2x: Schema.String,
      url_4x: Schema.String,
    }),
  ),
  broadcaster_id: Schema.optional(Schema.String),
  broadcaster_login: Schema.optional(Schema.String),
  broadcaster_name: Schema.optional(Schema.String),
  max_per_stream_setting: Schema.optional(
    Schema.Struct({ is_enabled: Schema.Boolean, max_per_stream: Schema.Int }),
  ),
  max_per_user_per_stream_setting: Schema.optional(
    Schema.Struct({ is_enabled: Schema.Boolean, max_per_user_per_stream: Schema.Int }),
  ),
  global_cooldown_setting: Schema.optional(
    Schema.Struct({ is_enabled: Schema.Boolean, global_cooldown_seconds: Schema.Int }),
  ),
  redemptions_redeemed_current_stream: Schema.optional(Schema.NullOr(Schema.Int)),
  cooldown_expires_at: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CustomReward = Schema.Schema.Type<typeof CustomReward>;

export const RedemptionStatus: Schema.Literals<readonly ["UNFULFILLED", "FULFILLED", "CANCELED"]> = Schema.Literals(["UNFULFILLED", "FULFILLED", "CANCELED"]);
export type RedemptionStatus = Schema.Schema.Type<typeof RedemptionStatus>;

export const CustomRewardRedemption: Schema.Struct<{ readonly id: Schema.String; readonly user_id: Schema.String; readonly user_login: Schema.String; readonly user_name: Schema.String; readonly user_input: Schema.String; readonly status: Schema.Literals<readonly ["UNFULFILLED", "FULFILLED", "CANCELED"]>; readonly reward: Schema.Struct<{ readonly id: Schema.String; readonly title: Schema.String; readonly prompt: Schema.String; readonly cost: Schema.Int; }>; readonly redeemed_at: Schema.DateFromString; readonly broadcaster_id: Schema.optional<Schema.String>; readonly broadcaster_login: Schema.optional<Schema.String>; readonly broadcaster_name: Schema.optional<Schema.String>; }> = Schema.Struct({
  id: Schema.String,
  user_id: Schema.String,
  user_login: Schema.String,
  user_name: Schema.String,
  user_input: Schema.String,
  status: RedemptionStatus,
  reward: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    prompt: Schema.String,
    cost: Schema.Int,
  }),
  redeemed_at: Schema.DateFromString,
  broadcaster_id: Schema.optional(Schema.String),
  broadcaster_login: Schema.optional(Schema.String),
  broadcaster_name: Schema.optional(Schema.String),
});
export type CustomRewardRedemption = Schema.Schema.Type<typeof CustomRewardRedemption>;

export const EventSubCondition: Schema.$Record<Schema.String, Schema.String> = Schema.Record(Schema.String, Schema.String);

export const EventSubTransportRequest: Schema.Union<readonly [Schema.Struct<{ readonly method: Schema.Literal<"webhook">; readonly callback: Schema.String; readonly secret: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"websocket">; readonly session_id: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"conduit">; readonly conduit_id: Schema.String; }>]> = Schema.Union([
  Schema.Struct({
    method: Schema.Literal("webhook"),
    callback: Schema.String,
    secret: Schema.String,
  }),
  Schema.Struct({
    method: Schema.Literal("websocket"),
    session_id: Schema.String,
  }),
  Schema.Struct({
    method: Schema.Literal("conduit"),
    conduit_id: Schema.String,
  }),
]);
export type EventSubTransportRequest = Schema.Schema.Type<typeof EventSubTransportRequest>;

export const EventSubTransport: Schema.Union<readonly [Schema.Struct<{ readonly method: Schema.Literal<"webhook">; readonly callback: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"websocket">; readonly session_id: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"conduit">; readonly conduit_id: Schema.String; }>]> = Schema.Union([
  Schema.Struct({ method: Schema.Literal("webhook"), callback: Schema.String }),
  Schema.Struct({ method: Schema.Literal("websocket"), session_id: Schema.String }),
  Schema.Struct({ method: Schema.Literal("conduit"), conduit_id: Schema.String }),
]);

export const EventSubSubscription: Schema.Struct<{ readonly id: Schema.String; readonly status: Schema.String; readonly type: Schema.String; readonly version: Schema.String; readonly condition: Schema.$Record<Schema.String, Schema.String>; readonly created_at: Schema.DateFromString; readonly transport: Schema.optional<Schema.Union<readonly [Schema.Struct<{ readonly method: Schema.Literal<"webhook">; readonly callback: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"websocket">; readonly session_id: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"conduit">; readonly conduit_id: Schema.String; }>]>>; readonly cost: Schema.optional<Schema.Int>; }> = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  type: Schema.String,
  version: Schema.String,
  condition: EventSubCondition,
  created_at: Schema.DateFromString,
  transport: Schema.optional(EventSubTransport),
  cost: Schema.optional(Schema.Int),
});
export type EventSubSubscription = Schema.Schema.Type<typeof EventSubSubscription>;

export const EventSubSubscriptionList: Schema.Struct<{ readonly data: Schema.$Array<Schema.Struct<{ readonly id: Schema.String; readonly status: Schema.String; readonly type: Schema.String; readonly version: Schema.String; readonly condition: Schema.$Record<Schema.String, Schema.String>; readonly created_at: Schema.DateFromString; readonly transport: Schema.optional<Schema.Union<readonly [Schema.Struct<{ readonly method: Schema.Literal<"webhook">; readonly callback: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"websocket">; readonly session_id: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"conduit">; readonly conduit_id: Schema.String; }>]>>; readonly cost: Schema.optional<Schema.Int>; }>>; readonly total: Schema.optional<Schema.Int>; readonly total_cost: Schema.optional<Schema.Int>; readonly max_total_cost: Schema.optional<Schema.Int>; readonly pagination: Schema.optional<Schema.Struct<{ readonly cursor: Schema.optional<Schema.String>; }>>; }> = Schema.Struct({
  data: Schema.Array(EventSubSubscription),
  total: Schema.optional(Schema.Int),
  total_cost: Schema.optional(Schema.Int),
  max_total_cost: Schema.optional(Schema.Int),
  pagination: Schema.optional(Schema.Struct({ cursor: Schema.optional(Schema.String) })),
});
export type EventSubSubscriptionList = Schema.Schema.Type<typeof EventSubSubscriptionList>;

export const GetUsersInput: Schema.Struct<{ readonly id: Schema.optional<Schema.String>; readonly login: Schema.optional<Schema.String>; }> = Schema.Struct({
  id: Schema.optional(Schema.String),
  login: Schema.optional(Schema.String),
});
export type GetUsersInput = Schema.Schema.Type<typeof GetUsersInput>;

export const GetChannelInformationInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; }> = Schema.Struct({
  broadcaster_id: Schema.String,
});

export const ModifyChannelInformationInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly game_id: Schema.optional<Schema.String>; readonly broadcaster_language: Schema.optional<Schema.String>; readonly title: Schema.optional<Schema.String>; readonly tags: Schema.optional<Schema.$Array<Schema.String>>; readonly content_classification_labels: Schema.optional<Schema.$Array<Schema.Struct<{ readonly id: Schema.String; readonly is_enabled: Schema.Boolean; }>>>; readonly is_branded_content: Schema.optional<Schema.Boolean>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  game_id: Schema.optional(Schema.String),
  broadcaster_language: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  content_classification_labels: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, is_enabled: Schema.Boolean })),
  ),
  is_branded_content: Schema.optional(Schema.Boolean),
});

const CustomRewardOptions: { readonly prompt: Schema.optional<Schema.String>; readonly is_enabled: Schema.optional<Schema.Boolean>; readonly background_color: Schema.optional<Schema.String>; readonly is_user_input_required: Schema.optional<Schema.Boolean>; readonly is_max_per_stream_enabled: Schema.optional<Schema.Boolean>; readonly max_per_stream: Schema.optional<Schema.Int>; readonly is_max_per_user_per_stream_enabled: Schema.optional<Schema.Boolean>; readonly max_per_user_per_stream: Schema.optional<Schema.Int>; readonly is_global_cooldown_enabled: Schema.optional<Schema.Boolean>; readonly global_cooldown_seconds: Schema.optional<Schema.Int>; readonly should_redemptions_skip_request_queue: Schema.optional<Schema.Boolean>; } = {
  prompt: Schema.optional(Schema.String),
  is_enabled: Schema.optional(Schema.Boolean),
  background_color: Schema.optional(Schema.String),
  is_user_input_required: Schema.optional(Schema.Boolean),
  is_max_per_stream_enabled: Schema.optional(Schema.Boolean),
  max_per_stream: Schema.optional(Schema.Int),
  is_max_per_user_per_stream_enabled: Schema.optional(Schema.Boolean),
  max_per_user_per_stream: Schema.optional(Schema.Int),
  is_global_cooldown_enabled: Schema.optional(Schema.Boolean),
  global_cooldown_seconds: Schema.optional(Schema.Int),
  should_redemptions_skip_request_queue: Schema.optional(Schema.Boolean),
} as const;

export const CreateCustomRewardInput: Schema.Struct<{ readonly prompt: Schema.optional<Schema.String>; readonly is_enabled: Schema.optional<Schema.Boolean>; readonly background_color: Schema.optional<Schema.String>; readonly is_user_input_required: Schema.optional<Schema.Boolean>; readonly is_max_per_stream_enabled: Schema.optional<Schema.Boolean>; readonly max_per_stream: Schema.optional<Schema.Int>; readonly is_max_per_user_per_stream_enabled: Schema.optional<Schema.Boolean>; readonly max_per_user_per_stream: Schema.optional<Schema.Int>; readonly is_global_cooldown_enabled: Schema.optional<Schema.Boolean>; readonly global_cooldown_seconds: Schema.optional<Schema.Int>; readonly should_redemptions_skip_request_queue: Schema.optional<Schema.Boolean>; readonly broadcaster_id: Schema.String; readonly title: Schema.String; readonly cost: Schema.Int; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  title: Schema.String,
  cost: Schema.Int,
  ...CustomRewardOptions,
});
export type CreateCustomRewardInput = Schema.Schema.Type<typeof CreateCustomRewardInput>;

export const UpdateCustomRewardInput: Schema.Struct<{ readonly title: Schema.optional<Schema.String>; readonly cost: Schema.optional<Schema.Int>; readonly prompt: Schema.optional<Schema.String>; readonly is_enabled: Schema.optional<Schema.Boolean>; readonly background_color: Schema.optional<Schema.String>; readonly is_user_input_required: Schema.optional<Schema.Boolean>; readonly is_max_per_stream_enabled: Schema.optional<Schema.Boolean>; readonly max_per_stream: Schema.optional<Schema.Int>; readonly is_max_per_user_per_stream_enabled: Schema.optional<Schema.Boolean>; readonly max_per_user_per_stream: Schema.optional<Schema.Int>; readonly is_global_cooldown_enabled: Schema.optional<Schema.Boolean>; readonly global_cooldown_seconds: Schema.optional<Schema.Int>; readonly should_redemptions_skip_request_queue: Schema.optional<Schema.Boolean>; readonly broadcaster_id: Schema.String; readonly id: Schema.String; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  id: Schema.String,
  ...CustomRewardOptions,
  title: Schema.optional(Schema.String),
  cost: Schema.optional(Schema.Int),
});

export const DeleteCustomRewardInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly id: Schema.String; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  id: Schema.String,
});

export const GetCustomRewardsInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly id: Schema.optional<Schema.String>; readonly only_manageable_rewards: Schema.optional<Schema.Boolean>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  id: Schema.optional(Schema.String),
  only_manageable_rewards: Schema.optional(Schema.Boolean),
});

export const UpdateRedemptionStatusInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly reward_id: Schema.String; readonly id: Schema.String; readonly status: Schema.Literals<readonly ["FULFILLED", "CANCELED"]>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  reward_id: Schema.String,
  id: Schema.String,
  status: Schema.Literals(["FULFILLED", "CANCELED"]),
});
export type UpdateRedemptionStatusInput = Schema.Schema.Type<typeof UpdateRedemptionStatusInput>;

export const SendChatMessageInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly sender_id: Schema.String; readonly message: Schema.String; readonly reply_parent_message_id: Schema.optional<Schema.String>; readonly for_source_only: Schema.optional<Schema.Boolean>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  sender_id: Schema.String,
  message: Schema.String,
  reply_parent_message_id: Schema.optional(Schema.String),
  for_source_only: Schema.optional(Schema.Boolean),
});
export type SendChatMessageInput = Schema.Schema.Type<typeof SendChatMessageInput>;

export const SendChatMessageOutput: Schema.Struct<{ readonly data: Schema.$Array<Schema.Struct<{ readonly message_id: Schema.String; readonly is_sent: Schema.Boolean; readonly drop_reason: Schema.optional<Schema.NullOr<Schema.Struct<{ readonly code: Schema.String; readonly message: Schema.String; }>>>; }>>; }> = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      message_id: Schema.String,
      is_sent: Schema.Boolean,
      drop_reason: Schema.optional(
        Schema.NullOr(Schema.Struct({ code: Schema.String, message: Schema.String })),
      ),
    }),
  ),
});
export type SendChatMessageOutput = Schema.Schema.Type<typeof SendChatMessageOutput>;

export const CreateClipInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly has_delay: Schema.optional<Schema.Boolean>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  has_delay: Schema.optional(Schema.Boolean),
});
export type CreateClipInput = Schema.Schema.Type<typeof CreateClipInput>;

export const CreateClipOutput: Schema.Codec<{ readonly data: readonly { readonly id: string; readonly edit_url: string; }[]; }, unknown, never, never> = TwitchList(
  Schema.Struct({ id: Schema.String, edit_url: Schema.String }),
);
export type CreateClipOutput = Schema.Schema.Type<typeof CreateClipOutput>;

export const StartCommercialInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly length: Schema.Int; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  length: Schema.Int,
});
export type StartCommercialInput = Schema.Schema.Type<typeof StartCommercialInput>;

export const StartCommercialOutput: Schema.Codec<{ readonly data: readonly { readonly length: number; readonly message: string; readonly retry_after: number; }[]; }, unknown, never, never> = TwitchList(Advertisement);
export type StartCommercialOutput = Schema.Schema.Type<typeof StartCommercialOutput>;

export const CreateEventSubSubscriptionInput: Schema.Struct<{ readonly type: Schema.String; readonly version: Schema.String; readonly condition: Schema.$Record<Schema.String, Schema.String>; readonly transport: Schema.Union<readonly [Schema.Struct<{ readonly method: Schema.Literal<"webhook">; readonly callback: Schema.String; readonly secret: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"websocket">; readonly session_id: Schema.String; }>, Schema.Struct<{ readonly method: Schema.Literal<"conduit">; readonly conduit_id: Schema.String; }>]>; }> = Schema.Struct({
  type: Schema.String,
  version: Schema.String,
  condition: EventSubCondition,
  transport: EventSubTransportRequest,
});
export type CreateEventSubSubscriptionInput = Schema.Schema.Type<
  typeof CreateEventSubSubscriptionInput
>;

export const GetEventSubSubscriptionsInput: Schema.Struct<{ readonly status: Schema.optional<Schema.String>; readonly type: Schema.optional<Schema.String>; readonly user_id: Schema.optional<Schema.String>; readonly subscription_id: Schema.optional<Schema.String>; readonly after: Schema.optional<Schema.String>; readonly first: Schema.optional<Schema.Int>; }> = Schema.Struct({
  status: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  user_id: Schema.optional(Schema.String),
  subscription_id: Schema.optional(Schema.String),
  after: Schema.optional(Schema.String),
  first: Schema.optional(Schema.Int),
});
export type GetEventSubSubscriptionsInput = Schema.Schema.Type<
  typeof GetEventSubSubscriptionsInput
>;

export const DeleteEventSubSubscriptionInput: Schema.Struct<{ readonly id: Schema.String; }> = Schema.Struct({ id: Schema.String });

export const PollChoice: Schema.Struct<{ readonly id: Schema.String; readonly title: Schema.String; readonly votes: Schema.Int; readonly channel_points_votes: Schema.Int; }> = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  votes: Schema.Int,
  channel_points_votes: Schema.Int,
});
export type PollChoice = Schema.Schema.Type<typeof PollChoice>;

export const PollStatus: Schema.Literals<readonly ["ACTIVE", "COMPLETED", "TERMINATED", "ARCHIVED", "MODERATED", "INVALID"]> = Schema.Literals([
  "ACTIVE",
  "COMPLETED",
  "TERMINATED",
  "ARCHIVED",
  "MODERATED",
  "INVALID",
]);
export type PollStatus = Schema.Schema.Type<typeof PollStatus>;

export const Poll: Schema.Struct<{ readonly id: Schema.String; readonly broadcaster_id: Schema.String; readonly broadcaster_name: Schema.String; readonly broadcaster_login: Schema.String; readonly title: Schema.String; readonly choices: Schema.$Array<Schema.Struct<{ readonly id: Schema.String; readonly title: Schema.String; readonly votes: Schema.Int; readonly channel_points_votes: Schema.Int; }>>; readonly channel_points_voting_enabled: Schema.Boolean; readonly channel_points_per_vote: Schema.Int; readonly status: Schema.Literals<readonly ["ACTIVE", "COMPLETED", "TERMINATED", "ARCHIVED", "MODERATED", "INVALID"]>; readonly duration: Schema.Int; readonly started_at: Schema.DateFromString; readonly ended_at: Schema.optional<Schema.NullOr<Schema.DateFromString>>; }> = Schema.Struct({
  id: Schema.String,
  broadcaster_id: Schema.String,
  broadcaster_name: Schema.String,
  broadcaster_login: Schema.String,
  title: Schema.String,
  choices: Schema.Array(PollChoice),
  channel_points_voting_enabled: Schema.Boolean,
  channel_points_per_vote: Schema.Int,
  status: PollStatus,
  duration: Schema.Int,
  started_at: Schema.DateFromString,
  ended_at: Schema.optional(Schema.NullOr(Schema.DateFromString)),
});
export type Poll = Schema.Schema.Type<typeof Poll>;

export const PollChoiceInput: Schema.Struct<{ readonly title: Schema.String; }> = Schema.Struct({ title: Schema.String });
export type PollChoiceInput = Schema.Schema.Type<typeof PollChoiceInput>;

export const CreatePollInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly title: Schema.String; readonly choices: Schema.$Array<Schema.Struct<{ readonly title: Schema.String; }>>; readonly duration: Schema.Int; readonly channel_points_voting_enabled: Schema.optional<Schema.Boolean>; readonly channel_points_per_vote: Schema.optional<Schema.Int>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  title: Schema.String,
  choices: Schema.Array(PollChoiceInput),
  duration: Schema.Int,
  channel_points_voting_enabled: Schema.optional(Schema.Boolean),
  channel_points_per_vote: Schema.optional(Schema.Int),
});
export type CreatePollInput = Schema.Schema.Type<typeof CreatePollInput>;

export const GetPollsInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly id: Schema.optional<Schema.String>; readonly first: Schema.optional<Schema.Int>; readonly after: Schema.optional<Schema.String>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  id: Schema.optional(Schema.String),
  first: Schema.optional(Schema.Int),
  after: Schema.optional(Schema.String),
});
export type GetPollsInput = Schema.Schema.Type<typeof GetPollsInput>;

export const EndPollStatus: Schema.Literals<readonly ["TERMINATED", "ARCHIVED"]> = Schema.Literals(["TERMINATED", "ARCHIVED"]);
export type EndPollStatus = Schema.Schema.Type<typeof EndPollStatus>;

export const EndPollInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly id: Schema.String; readonly status: Schema.Literals<readonly ["TERMINATED", "ARCHIVED"]>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  id: Schema.String,
  status: EndPollStatus,
});
export type EndPollInput = Schema.Schema.Type<typeof EndPollInput>;

export const PredictionOutcomeColor: Schema.Literals<readonly ["BLUE", "PINK"]> = Schema.Literals(["BLUE", "PINK"]);
export type PredictionOutcomeColor = Schema.Schema.Type<typeof PredictionOutcomeColor>;

export const PredictionTopPredictor: Schema.Struct<{ readonly user_id: Schema.String; readonly user_name: Schema.String; readonly user_login: Schema.String; readonly channel_points_used: Schema.Int; readonly channel_points_won: Schema.Int; }> = Schema.Struct({
  user_id: Schema.String,
  user_name: Schema.String,
  user_login: Schema.String,
  channel_points_used: Schema.Int,
  channel_points_won: Schema.Int,
});
export type PredictionTopPredictor = Schema.Schema.Type<typeof PredictionTopPredictor>;

export const PredictionOutcome: Schema.Struct<{ readonly id: Schema.String; readonly title: Schema.String; readonly users: Schema.Int; readonly channel_points: Schema.Int; readonly top_predictors: Schema.optional<Schema.NullOr<Schema.$Array<Schema.Struct<{ readonly user_id: Schema.String; readonly user_name: Schema.String; readonly user_login: Schema.String; readonly channel_points_used: Schema.Int; readonly channel_points_won: Schema.Int; }>>>>; readonly color: Schema.Literals<readonly ["BLUE", "PINK"]>; }> = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  users: Schema.Int,
  channel_points: Schema.Int,
  /** Null when nobody has predicted on this outcome yet. */
  top_predictors: Schema.optional(Schema.NullOr(Schema.Array(PredictionTopPredictor))),
  color: PredictionOutcomeColor,
});
export type PredictionOutcome = Schema.Schema.Type<typeof PredictionOutcome>;

export const PredictionStatus: Schema.Literals<readonly ["ACTIVE", "CANCELED", "LOCKED", "RESOLVED"]> = Schema.Literals(["ACTIVE", "CANCELED", "LOCKED", "RESOLVED"]);
export type PredictionStatus = Schema.Schema.Type<typeof PredictionStatus>;

export const Prediction: Schema.Struct<{ readonly id: Schema.String; readonly broadcaster_id: Schema.String; readonly broadcaster_name: Schema.String; readonly broadcaster_login: Schema.String; readonly title: Schema.String; readonly winning_outcome_id: Schema.optional<Schema.NullOr<Schema.String>>; readonly outcomes: Schema.$Array<Schema.Struct<{ readonly id: Schema.String; readonly title: Schema.String; readonly users: Schema.Int; readonly channel_points: Schema.Int; readonly top_predictors: Schema.optional<Schema.NullOr<Schema.$Array<Schema.Struct<{ readonly user_id: Schema.String; readonly user_name: Schema.String; readonly user_login: Schema.String; readonly channel_points_used: Schema.Int; readonly channel_points_won: Schema.Int; }>>>>; readonly color: Schema.Literals<readonly ["BLUE", "PINK"]>; }>>; readonly prediction_window: Schema.Int; readonly status: Schema.Literals<readonly ["ACTIVE", "CANCELED", "LOCKED", "RESOLVED"]>; readonly created_at: Schema.DateFromString; readonly ended_at: Schema.optional<Schema.NullOr<Schema.DateFromString>>; readonly locked_at: Schema.optional<Schema.NullOr<Schema.DateFromString>>; }> = Schema.Struct({
  id: Schema.String,
  broadcaster_id: Schema.String,
  broadcaster_name: Schema.String,
  broadcaster_login: Schema.String,
  title: Schema.String,
  winning_outcome_id: Schema.optional(Schema.NullOr(Schema.String)),
  outcomes: Schema.Array(PredictionOutcome),
  prediction_window: Schema.Int,
  status: PredictionStatus,
  created_at: Schema.DateFromString,
  ended_at: Schema.optional(Schema.NullOr(Schema.DateFromString)),
  locked_at: Schema.optional(Schema.NullOr(Schema.DateFromString)),
});
export type Prediction = Schema.Schema.Type<typeof Prediction>;

export const PredictionOutcomeInput: Schema.Struct<{ readonly title: Schema.String; }> = Schema.Struct({ title: Schema.String });
export type PredictionOutcomeInput = Schema.Schema.Type<typeof PredictionOutcomeInput>;

export const CreatePredictionInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly title: Schema.String; readonly outcomes: Schema.$Array<Schema.Struct<{ readonly title: Schema.String; }>>; readonly prediction_window: Schema.Int; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  title: Schema.String,
  outcomes: Schema.Array(PredictionOutcomeInput),
  prediction_window: Schema.Int,
});
export type CreatePredictionInput = Schema.Schema.Type<typeof CreatePredictionInput>;

export const GetPredictionsInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly id: Schema.optional<Schema.String>; readonly first: Schema.optional<Schema.Int>; readonly after: Schema.optional<Schema.String>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  id: Schema.optional(Schema.String),
  first: Schema.optional(Schema.Int),
  after: Schema.optional(Schema.String),
});
export type GetPredictionsInput = Schema.Schema.Type<typeof GetPredictionsInput>;

export const EndPredictionStatus: Schema.Literals<readonly ["RESOLVED", "CANCELED"]> = Schema.Literals(["RESOLVED", "CANCELED"]);
export type EndPredictionStatus = Schema.Schema.Type<typeof EndPredictionStatus>;

export const EndPredictionInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly id: Schema.String; readonly status: Schema.Literals<readonly ["RESOLVED", "CANCELED"]>; readonly winning_outcome_id: Schema.optional<Schema.String>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  id: Schema.String,
  status: EndPredictionStatus,
  winning_outcome_id: Schema.optional(Schema.String),
});
export type EndPredictionInput = Schema.Schema.Type<typeof EndPredictionInput>;

export const Subscription: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly broadcaster_login: Schema.String; readonly broadcaster_name: Schema.String; readonly gifter_id: Schema.optional<Schema.String>; readonly gifter_login: Schema.optional<Schema.String>; readonly gifter_name: Schema.optional<Schema.String>; readonly is_gift: Schema.Boolean; readonly plan_name: Schema.String; readonly tier: Schema.Literals<readonly ["1000", "2000", "3000"]>; readonly user_id: Schema.String; readonly user_name: Schema.String; readonly user_login: Schema.String; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  broadcaster_login: Schema.String,
  broadcaster_name: Schema.String,
  gifter_id: Schema.optional(Schema.String),
  gifter_login: Schema.optional(Schema.String),
  gifter_name: Schema.optional(Schema.String),
  is_gift: Schema.Boolean,
  plan_name: Schema.String,
  tier: Schema.Literals(["1000", "2000", "3000"]),
  user_id: Schema.String,
  user_name: Schema.String,
  user_login: Schema.String,
});
export type Subscription = Schema.Schema.Type<typeof Subscription>;

export const GetBroadcasterSubscriptionsInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly user_id: Schema.optional<Schema.String>; readonly first: Schema.optional<Schema.Int>; readonly after: Schema.optional<Schema.String>; readonly before: Schema.optional<Schema.String>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  user_id: Schema.optional(Schema.String),
  first: Schema.optional(Schema.Int),
  after: Schema.optional(Schema.String),
  before: Schema.optional(Schema.String),
});
export type GetBroadcasterSubscriptionsInput = Schema.Schema.Type<
  typeof GetBroadcasterSubscriptionsInput
>;

export const CheckUserSubscriptionInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly user_id: Schema.String; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  user_id: Schema.String,
});
export type CheckUserSubscriptionInput = Schema.Schema.Type<typeof CheckUserSubscriptionInput>;

export const Stream: Schema.Struct<{ readonly id: Schema.String; readonly user_id: Schema.String; readonly user_login: Schema.String; readonly user_name: Schema.String; readonly game_id: Schema.String; readonly game_name: Schema.String; readonly type: Schema.Literal<"live">; readonly title: Schema.String; readonly tags: Schema.optional<Schema.NullOr<Schema.$Array<Schema.String>>>; readonly viewer_count: Schema.Int; readonly started_at: Schema.DateFromString; readonly language: Schema.String; readonly thumbnail_url: Schema.String; readonly tag_ids: Schema.optional<Schema.$Array<Schema.String>>; readonly is_mature: Schema.Boolean; }> = Schema.Struct({
  id: Schema.String,
  user_id: Schema.String,
  user_login: Schema.String,
  user_name: Schema.String,
  game_id: Schema.String,
  game_name: Schema.String,
  type: Schema.Literal("live"),
  title: Schema.String,
  tags: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  viewer_count: Schema.Int,
  started_at: Schema.DateFromString,
  language: Schema.String,
  thumbnail_url: Schema.String,
  tag_ids: Schema.optional(Schema.Array(Schema.String)),
  is_mature: Schema.Boolean,
});
export type Stream = Schema.Schema.Type<typeof Stream>;

export const GetStreamsInput: Schema.Struct<{ readonly user_id: Schema.optional<Schema.String>; readonly user_login: Schema.optional<Schema.String>; readonly game_id: Schema.optional<Schema.String>; readonly type: Schema.optional<Schema.Literal<"live">>; readonly first: Schema.optional<Schema.Int>; readonly before: Schema.optional<Schema.String>; readonly after: Schema.optional<Schema.String>; }> = Schema.Struct({
  user_id: Schema.optional(Schema.String),
  user_login: Schema.optional(Schema.String),
  game_id: Schema.optional(Schema.String),
  type: Schema.optional(Schema.Literal("live")),
  first: Schema.optional(Schema.Int),
  before: Schema.optional(Schema.String),
  after: Schema.optional(Schema.String),
});
export type GetStreamsInput = Schema.Schema.Type<typeof GetStreamsInput>;

export const Chatter: Schema.Struct<{ readonly user_id: Schema.String; readonly user_login: Schema.String; readonly user_name: Schema.String; }> = Schema.Struct({
  user_id: Schema.String,
  user_login: Schema.String,
  user_name: Schema.String,
});
export type Chatter = Schema.Schema.Type<typeof Chatter>;

export const GetChattersInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly moderator_id: Schema.String; readonly first: Schema.optional<Schema.Int>; readonly after: Schema.optional<Schema.String>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  moderator_id: Schema.String,
  first: Schema.optional(Schema.Int),
  after: Schema.optional(Schema.String),
});
export type GetChattersInput = Schema.Schema.Type<typeof GetChattersInput>;

export const ChatSettings: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly emote_mode: Schema.Boolean; readonly follower_mode: Schema.Boolean; readonly follower_mode_duration: Schema.optional<Schema.NullOr<Schema.Int>>; readonly moderator_id: Schema.optional<Schema.String>; readonly non_moderator_chat_delay: Schema.optional<Schema.Boolean>; readonly non_moderator_chat_delay_duration: Schema.optional<Schema.NullOr<Schema.Int>>; readonly slow_mode: Schema.Boolean; readonly slow_mode_wait_time: Schema.optional<Schema.NullOr<Schema.Int>>; readonly subscriber_mode: Schema.Boolean; readonly unique_chat_mode: Schema.Boolean; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  emote_mode: Schema.Boolean,
  follower_mode: Schema.Boolean,
  follower_mode_duration: Schema.optional(Schema.NullOr(Schema.Int)),
  moderator_id: Schema.optional(Schema.String),
  non_moderator_chat_delay: Schema.optional(Schema.Boolean),
  non_moderator_chat_delay_duration: Schema.optional(Schema.NullOr(Schema.Int)),
  slow_mode: Schema.Boolean,
  slow_mode_wait_time: Schema.optional(Schema.NullOr(Schema.Int)),
  subscriber_mode: Schema.Boolean,
  unique_chat_mode: Schema.Boolean,
});
export type ChatSettings = Schema.Schema.Type<typeof ChatSettings>;

export const GetChatSettingsInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly moderator_id: Schema.optional<Schema.String>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  moderator_id: Schema.optional(Schema.String),
});
export type GetChatSettingsInput = Schema.Schema.Type<typeof GetChatSettingsInput>;

export const UpdateChatSettingsInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly moderator_id: Schema.String; readonly emote_mode: Schema.optional<Schema.Boolean>; readonly follower_mode: Schema.optional<Schema.Boolean>; readonly follower_mode_duration: Schema.optional<Schema.Int>; readonly non_moderator_chat_delay: Schema.optional<Schema.Boolean>; readonly non_moderator_chat_delay_duration: Schema.optional<Schema.Int>; readonly slow_mode: Schema.optional<Schema.Boolean>; readonly slow_mode_wait_time: Schema.optional<Schema.Int>; readonly subscriber_mode: Schema.optional<Schema.Boolean>; readonly unique_chat_mode: Schema.optional<Schema.Boolean>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  moderator_id: Schema.String,
  emote_mode: Schema.optional(Schema.Boolean),
  follower_mode: Schema.optional(Schema.Boolean),
  follower_mode_duration: Schema.optional(Schema.Int),
  non_moderator_chat_delay: Schema.optional(Schema.Boolean),
  non_moderator_chat_delay_duration: Schema.optional(Schema.Int),
  slow_mode: Schema.optional(Schema.Boolean),
  slow_mode_wait_time: Schema.optional(Schema.Int),
  subscriber_mode: Schema.optional(Schema.Boolean),
  unique_chat_mode: Schema.optional(Schema.Boolean),
});
export type UpdateChatSettingsInput = Schema.Schema.Type<typeof UpdateChatSettingsInput>;

export const AnnouncementColor: Schema.Literals<readonly ["blue", "green", "orange", "purple", "primary"]> = Schema.Literals(["blue", "green", "orange", "purple", "primary"]);
export type AnnouncementColor = Schema.Schema.Type<typeof AnnouncementColor>;

export const SendAnnouncementInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly moderator_id: Schema.String; readonly message: Schema.String; readonly color: Schema.optional<Schema.Literals<readonly ["blue", "green", "orange", "purple", "primary"]>>; readonly for_source_only: Schema.optional<Schema.Boolean>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  moderator_id: Schema.String,
  message: Schema.String,
  color: Schema.optional(AnnouncementColor),
  for_source_only: Schema.optional(Schema.Boolean),
});
export type SendAnnouncementInput = Schema.Schema.Type<typeof SendAnnouncementInput>;

export const BanUserInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly moderator_id: Schema.String; readonly user_id: Schema.String; readonly duration: Schema.optional<Schema.Int>; readonly reason: Schema.optional<Schema.String>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  moderator_id: Schema.String,
  user_id: Schema.String,
  duration: Schema.optional(Schema.Int),
  reason: Schema.optional(Schema.String),
});
export type BanUserInput = Schema.Schema.Type<typeof BanUserInput>;

export const UnbanUserInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly moderator_id: Schema.String; readonly user_id: Schema.String; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  moderator_id: Schema.String,
  user_id: Schema.String,
});
export type UnbanUserInput = Schema.Schema.Type<typeof UnbanUserInput>;

export const Ban: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly moderator_id: Schema.String; readonly user_id: Schema.String; readonly created_at: Schema.DateFromString; readonly end_time: Schema.optional<Schema.NullOr<Schema.DateFromString>>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  moderator_id: Schema.String,
  user_id: Schema.String,
  created_at: Schema.DateFromString,
  end_time: Schema.optional(Schema.NullOr(Schema.DateFromString)),
});
export type Ban = Schema.Schema.Type<typeof Ban>;

export const ChannelVip: Schema.Struct<{ readonly user_id: Schema.String; readonly user_name: Schema.String; readonly user_login: Schema.String; }> = Schema.Struct({
  user_id: Schema.String,
  user_name: Schema.String,
  user_login: Schema.String,
});
export type ChannelVip = Schema.Schema.Type<typeof ChannelVip>;

export const GetChannelVipsInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly user_id: Schema.optional<Schema.String>; readonly first: Schema.optional<Schema.Int>; readonly after: Schema.optional<Schema.String>; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  user_id: Schema.optional(Schema.String),
  first: Schema.optional(Schema.Int),
  after: Schema.optional(Schema.String),
});
export type GetChannelVipsInput = Schema.Schema.Type<typeof GetChannelVipsInput>;

export const AddChannelVipInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly user_id: Schema.String; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  user_id: Schema.String,
});
export type AddChannelVipInput = Schema.Schema.Type<typeof AddChannelVipInput>;

export const RemoveChannelVipInput: Schema.Struct<{ readonly broadcaster_id: Schema.String; readonly user_id: Schema.String; }> = Schema.Struct({
  broadcaster_id: Schema.String,
  user_id: Schema.String,
});
export type RemoveChannelVipInput = Schema.Schema.Type<typeof RemoveChannelVipInput>;

export const requests: { readonly getUsers: HelixRequest<{ readonly id?: string | undefined; readonly login?: string | undefined; }, { readonly data: readonly { readonly created_at: Date; readonly id: string; readonly type: string; readonly login: string; readonly display_name: string; readonly broadcaster_type: string; readonly description: string; readonly profile_image_url: string; readonly offline_image_url: string; readonly view_count: number; readonly email?: string | null | undefined; }[]; }>; readonly getChannelInformation: HelixRequest<{ readonly broadcaster_id: string; }, { readonly data: readonly { readonly title: string; readonly broadcaster_id: string; readonly broadcaster_login: string; readonly broadcaster_name: string; readonly broadcaster_language: string; readonly game_id: string; readonly game_name: string; readonly content_classification_labels?: readonly { readonly id: string; readonly is_enabled: boolean; }[] | undefined; readonly delay?: number | undefined; readonly tags?: readonly string[] | undefined; readonly is_branded_content?: boolean | undefined; }[]; }>; readonly modifyChannelInformation: HelixRequest<{ readonly broadcaster_id: string; readonly title?: string | undefined; readonly content_classification_labels?: readonly { readonly id: string; readonly is_enabled: boolean; }[] | undefined; readonly tags?: readonly string[] | undefined; readonly is_branded_content?: boolean | undefined; readonly broadcaster_language?: string | undefined; readonly game_id?: string | undefined; }, void>; readonly createCustomReward: HelixRequest<{ readonly cost: number; readonly title: string; readonly broadcaster_id: string; readonly prompt?: string | undefined; readonly is_enabled?: boolean | undefined; readonly is_user_input_required?: boolean | undefined; readonly should_redemptions_skip_request_queue?: boolean | undefined; readonly max_per_stream?: number | undefined; readonly max_per_user_per_stream?: number | undefined; readonly background_color?: string | undefined; readonly global_cooldown_seconds?: number | undefined; readonly is_max_per_stream_enabled?: boolean | undefined; readonly is_max_per_user_per_stream_enabled?: boolean | undefined; readonly is_global_cooldown_enabled?: boolean | undefined; }, { readonly data: readonly { readonly cost: number; readonly id: string; readonly title: string; readonly prompt: string; readonly is_enabled: boolean; readonly is_paused: boolean; readonly is_in_stock: boolean; readonly is_user_input_required: boolean; readonly should_redemptions_skip_request_queue: boolean; readonly background_color: string; readonly image?: string | null | undefined; readonly default_image?: { readonly url_1x: string; readonly url_2x: string; readonly url_4x: string; } | undefined; readonly cooldown_expires_at?: string | null | undefined; readonly redemptions_redeemed_current_stream?: number | null | undefined; readonly broadcaster_id?: string | undefined; readonly broadcaster_login?: string | undefined; readonly broadcaster_name?: string | undefined; readonly max_per_stream_setting?: { readonly is_enabled: boolean; readonly max_per_stream: number; } | undefined; readonly max_per_user_per_stream_setting?: { readonly is_enabled: boolean; readonly max_per_user_per_stream: number; } | undefined; readonly global_cooldown_setting?: { readonly is_enabled: boolean; readonly global_cooldown_seconds: number; } | undefined; }[]; }>; readonly updateCustomReward: HelixRequest<{ readonly id: string; readonly broadcaster_id: string; readonly cost?: number | undefined; readonly title?: string | undefined; readonly prompt?: string | undefined; readonly is_enabled?: boolean | undefined; readonly is_user_input_required?: boolean | undefined; readonly should_redemptions_skip_request_queue?: boolean | undefined; readonly max_per_stream?: number | undefined; readonly max_per_user_per_stream?: number | undefined; readonly background_color?: string | undefined; readonly global_cooldown_seconds?: number | undefined; readonly is_max_per_stream_enabled?: boolean | undefined; readonly is_max_per_user_per_stream_enabled?: boolean | undefined; readonly is_global_cooldown_enabled?: boolean | undefined; }, { readonly data: readonly { readonly cost: number; readonly id: string; readonly title: string; readonly prompt: string; readonly is_enabled: boolean; readonly is_paused: boolean; readonly is_in_stock: boolean; readonly is_user_input_required: boolean; readonly should_redemptions_skip_request_queue: boolean; readonly background_color: string; readonly image?: string | null | undefined; readonly default_image?: { readonly url_1x: string; readonly url_2x: string; readonly url_4x: string; } | undefined; readonly cooldown_expires_at?: string | null | undefined; readonly redemptions_redeemed_current_stream?: number | null | undefined; readonly broadcaster_id?: string | undefined; readonly broadcaster_login?: string | undefined; readonly broadcaster_name?: string | undefined; readonly max_per_stream_setting?: { readonly is_enabled: boolean; readonly max_per_stream: number; } | undefined; readonly max_per_user_per_stream_setting?: { readonly is_enabled: boolean; readonly max_per_user_per_stream: number; } | undefined; readonly global_cooldown_setting?: { readonly is_enabled: boolean; readonly global_cooldown_seconds: number; } | undefined; }[]; }>; readonly deleteCustomReward: HelixRequest<{ readonly broadcaster_id: string; readonly id: string; }, void>; readonly getCustomRewards: HelixRequest<{ readonly broadcaster_id: string; readonly id?: string | undefined; readonly only_manageable_rewards?: boolean | undefined; }, { readonly data: readonly { readonly cost: number; readonly id: string; readonly title: string; readonly prompt: string; readonly is_enabled: boolean; readonly is_paused: boolean; readonly is_in_stock: boolean; readonly is_user_input_required: boolean; readonly should_redemptions_skip_request_queue: boolean; readonly background_color: string; readonly image?: string | null | undefined; readonly default_image?: { readonly url_1x: string; readonly url_2x: string; readonly url_4x: string; } | undefined; readonly cooldown_expires_at?: string | null | undefined; readonly redemptions_redeemed_current_stream?: number | null | undefined; readonly broadcaster_id?: string | undefined; readonly broadcaster_login?: string | undefined; readonly broadcaster_name?: string | undefined; readonly max_per_stream_setting?: { readonly is_enabled: boolean; readonly max_per_stream: number; } | undefined; readonly max_per_user_per_stream_setting?: { readonly is_enabled: boolean; readonly max_per_user_per_stream: number; } | undefined; readonly global_cooldown_setting?: { readonly is_enabled: boolean; readonly global_cooldown_seconds: number; } | undefined; }[]; }>; readonly updateRedemptionStatus: HelixRequest<{ readonly broadcaster_id: string; readonly reward_id: string; readonly id: string; readonly status: "FULFILLED" | "CANCELED"; }, { readonly data: readonly { readonly id: string; readonly status: "UNFULFILLED" | "FULFILLED" | "CANCELED"; readonly user_input: string; readonly reward: { readonly id: string; readonly title: string; readonly prompt: string; readonly cost: number; }; readonly redeemed_at: Date; readonly user_id: string; readonly user_login: string; readonly user_name: string; readonly broadcaster_id?: string | undefined; readonly broadcaster_login?: string | undefined; readonly broadcaster_name?: string | undefined; }[]; }>; readonly sendChatMessage: HelixRequest<{ readonly message: string; readonly broadcaster_id: string; readonly sender_id: string; readonly reply_parent_message_id?: string | undefined; readonly for_source_only?: boolean | undefined; }, { readonly data: readonly { readonly message_id: string; readonly is_sent: boolean; readonly drop_reason?: { readonly code: string; readonly message: string; } | null | undefined; }[]; }>; readonly createClip: HelixRequest<{ readonly broadcaster_id: string; readonly has_delay?: boolean | undefined; }, { readonly data: readonly { readonly id: string; readonly edit_url: string; }[]; }>; readonly startCommercial: HelixRequest<{ readonly broadcaster_id: string; readonly length: number; }, { readonly data: readonly { readonly length: number; readonly message: string; readonly retry_after: number; }[]; }>; readonly createEventSubSubscription: HelixRequest<{ readonly type: string; readonly version: string; readonly condition: { readonly [x: string]: string; }; readonly transport: { readonly method: "webhook"; readonly callback: string; readonly secret: string; } | { readonly method: "websocket"; readonly session_id: string; } | { readonly method: "conduit"; readonly conduit_id: string; }; }, { readonly data: readonly { readonly condition: { readonly [x: string]: string; }; readonly created_at: Date; readonly id: string; readonly status: string; readonly type: string; readonly version: string; readonly transport?: { readonly method: "webhook"; readonly callback: string; } | { readonly method: "websocket"; readonly session_id: string; } | { readonly method: "conduit"; readonly conduit_id: string; } | undefined; readonly cost?: number | undefined; }[]; readonly total?: number | undefined; readonly total_cost?: number | undefined; readonly max_total_cost?: number | undefined; readonly pagination?: { readonly cursor?: string | undefined; } | undefined; }>; readonly getEventSubSubscriptions: HelixRequest<{ readonly status?: string | undefined; readonly type?: string | undefined; readonly user_id?: string | undefined; readonly subscription_id?: string | undefined; readonly after?: string | undefined; readonly first?: number | undefined; }, { readonly data: readonly { readonly condition: { readonly [x: string]: string; }; readonly created_at: Date; readonly id: string; readonly status: string; readonly type: string; readonly version: string; readonly transport?: { readonly method: "webhook"; readonly callback: string; } | { readonly method: "websocket"; readonly session_id: string; } | { readonly method: "conduit"; readonly conduit_id: string; } | undefined; readonly cost?: number | undefined; }[]; readonly total?: number | undefined; readonly total_cost?: number | undefined; readonly max_total_cost?: number | undefined; readonly pagination?: { readonly cursor?: string | undefined; } | undefined; }>; readonly deleteEventSubSubscription: HelixRequest<{ readonly id: string; }, void>; readonly createPoll: HelixRequest<{ readonly title: string; readonly choices: readonly { readonly title: string; }[]; readonly broadcaster_id: string; readonly duration: number; readonly channel_points_voting_enabled?: boolean | undefined; readonly channel_points_per_vote?: number | undefined; }, { readonly data: readonly { readonly id: string; readonly status: "ACTIVE" | "COMPLETED" | "TERMINATED" | "ARCHIVED" | "MODERATED" | "INVALID"; readonly title: string; readonly started_at: Date; readonly choices: readonly { readonly id: string; readonly title: string; readonly votes: number; readonly channel_points_votes: number; }[]; readonly broadcaster_id: string; readonly broadcaster_login: string; readonly broadcaster_name: string; readonly channel_points_voting_enabled: boolean; readonly channel_points_per_vote: number; readonly duration: number; readonly ended_at?: Date | null | undefined; }[]; }>; readonly getPolls: HelixRequest<{ readonly broadcaster_id: string; readonly id?: string | undefined; readonly after?: string | undefined; readonly first?: number | undefined; }, { readonly data: readonly { readonly id: string; readonly status: "ACTIVE" | "COMPLETED" | "TERMINATED" | "ARCHIVED" | "MODERATED" | "INVALID"; readonly title: string; readonly started_at: Date; readonly choices: readonly { readonly id: string; readonly title: string; readonly votes: number; readonly channel_points_votes: number; }[]; readonly broadcaster_id: string; readonly broadcaster_login: string; readonly broadcaster_name: string; readonly channel_points_voting_enabled: boolean; readonly channel_points_per_vote: number; readonly duration: number; readonly ended_at?: Date | null | undefined; }[]; readonly pagination?: Pagination | undefined; readonly total?: number | undefined; readonly points?: number | undefined; }>; readonly endPoll: HelixRequest<{ readonly broadcaster_id: string; readonly id: string; readonly status: "TERMINATED" | "ARCHIVED"; }, { readonly data: readonly { readonly id: string; readonly status: "ACTIVE" | "COMPLETED" | "TERMINATED" | "ARCHIVED" | "MODERATED" | "INVALID"; readonly title: string; readonly started_at: Date; readonly choices: readonly { readonly id: string; readonly title: string; readonly votes: number; readonly channel_points_votes: number; }[]; readonly broadcaster_id: string; readonly broadcaster_login: string; readonly broadcaster_name: string; readonly channel_points_voting_enabled: boolean; readonly channel_points_per_vote: number; readonly duration: number; readonly ended_at?: Date | null | undefined; }[]; }>; readonly createPrediction: HelixRequest<{ readonly broadcaster_id: string; readonly title: string; readonly outcomes: readonly { readonly title: string; }[]; readonly prediction_window: number; }, { readonly data: readonly { readonly created_at: Date; readonly id: string; readonly status: "CANCELED" | "ACTIVE" | "LOCKED" | "RESOLVED"; readonly title: string; readonly outcomes: readonly { readonly id: string; readonly title: string; readonly color: "BLUE" | "PINK"; readonly users: number; readonly channel_points: number; readonly top_predictors?: readonly { readonly user_id: string; readonly user_name: string; readonly user_login: string; readonly channel_points_used: number; readonly channel_points_won: number; }[] | null | undefined; }[]; readonly broadcaster_id: string; readonly broadcaster_login: string; readonly broadcaster_name: string; readonly prediction_window: number; readonly ended_at?: Date | null | undefined; readonly winning_outcome_id?: string | null | undefined; readonly locked_at?: Date | null | undefined; }[]; }>; readonly getPredictions: HelixRequest<{ readonly broadcaster_id: string; readonly id?: string | undefined; readonly after?: string | undefined; readonly first?: number | undefined; }, { readonly data: readonly { readonly created_at: Date; readonly id: string; readonly status: "CANCELED" | "ACTIVE" | "LOCKED" | "RESOLVED"; readonly title: string; readonly outcomes: readonly { readonly id: string; readonly title: string; readonly color: "BLUE" | "PINK"; readonly users: number; readonly channel_points: number; readonly top_predictors?: readonly { readonly user_id: string; readonly user_name: string; readonly user_login: string; readonly channel_points_used: number; readonly channel_points_won: number; }[] | null | undefined; }[]; readonly broadcaster_id: string; readonly broadcaster_login: string; readonly broadcaster_name: string; readonly prediction_window: number; readonly ended_at?: Date | null | undefined; readonly winning_outcome_id?: string | null | undefined; readonly locked_at?: Date | null | undefined; }[]; readonly pagination?: Pagination | undefined; readonly total?: number | undefined; readonly points?: number | undefined; }>; readonly endPrediction: HelixRequest<{ readonly id: string; readonly status: "CANCELED" | "RESOLVED"; readonly broadcaster_id: string; readonly winning_outcome_id?: string | undefined; }, { readonly data: readonly { readonly created_at: Date; readonly id: string; readonly status: "CANCELED" | "ACTIVE" | "LOCKED" | "RESOLVED"; readonly title: string; readonly outcomes: readonly { readonly id: string; readonly title: string; readonly color: "BLUE" | "PINK"; readonly users: number; readonly channel_points: number; readonly top_predictors?: readonly { readonly user_id: string; readonly user_name: string; readonly user_login: string; readonly channel_points_used: number; readonly channel_points_won: number; }[] | null | undefined; }[]; readonly broadcaster_id: string; readonly broadcaster_login: string; readonly broadcaster_name: string; readonly prediction_window: number; readonly ended_at?: Date | null | undefined; readonly winning_outcome_id?: string | null | undefined; readonly locked_at?: Date | null | undefined; }[]; }>; readonly getBroadcasterSubscriptions: HelixRequest<{ readonly broadcaster_id: string; readonly user_id?: string | undefined; readonly after?: string | undefined; readonly first?: number | undefined; readonly before?: string | undefined; }, { readonly data: readonly { readonly user_id: string; readonly user_login: string; readonly user_name: string; readonly tier: "1000" | "2000" | "3000"; readonly is_gift: boolean; readonly broadcaster_id: string; readonly broadcaster_login: string; readonly broadcaster_name: string; readonly plan_name: string; readonly gifter_id?: string | undefined; readonly gifter_login?: string | undefined; readonly gifter_name?: string | undefined; }[]; readonly pagination?: Pagination | undefined; readonly total?: number | undefined; readonly points?: number | undefined; }>; readonly checkUserSubscription: HelixRequest<{ readonly broadcaster_id: string; readonly user_id: string; }, { readonly data: readonly { readonly user_id: string; readonly user_login: string; readonly user_name: string; readonly tier: "1000" | "2000" | "3000"; readonly is_gift: boolean; readonly broadcaster_id: string; readonly broadcaster_login: string; readonly broadcaster_name: string; readonly plan_name: string; readonly gifter_id?: string | undefined; readonly gifter_login?: string | undefined; readonly gifter_name?: string | undefined; }[]; }>; readonly getStreams: HelixRequest<{ readonly type?: "live" | undefined; readonly user_id?: string | undefined; readonly user_login?: string | undefined; readonly game_id?: string | undefined; readonly after?: string | undefined; readonly first?: number | undefined; readonly before?: string | undefined; }, { readonly data: readonly { readonly id: string; readonly type: "live"; readonly title: string; readonly user_id: string; readonly user_login: string; readonly user_name: string; readonly started_at: Date; readonly language: string; readonly game_id: string; readonly game_name: string; readonly viewer_count: number; readonly thumbnail_url: string; readonly is_mature: boolean; readonly tags?: readonly string[] | null | undefined; readonly tag_ids?: readonly string[] | undefined; }[]; readonly pagination?: Pagination | undefined; readonly total?: number | undefined; readonly points?: number | undefined; }>; readonly getChatters: HelixRequest<{ readonly broadcaster_id: string; readonly moderator_id: string; readonly after?: string | undefined; readonly first?: number | undefined; }, { readonly data: readonly { readonly user_id: string; readonly user_login: string; readonly user_name: string; }[]; readonly pagination?: Pagination | undefined; readonly total?: number | undefined; readonly points?: number | undefined; }>; readonly getChatSettings: HelixRequest<{ readonly broadcaster_id: string; readonly moderator_id?: string | undefined; }, { readonly data: readonly { readonly broadcaster_id: string; readonly emote_mode: boolean; readonly follower_mode: boolean; readonly slow_mode: boolean; readonly subscriber_mode: boolean; readonly unique_chat_mode: boolean; readonly moderator_id?: string | undefined; readonly follower_mode_duration?: number | null | undefined; readonly non_moderator_chat_delay?: boolean | undefined; readonly non_moderator_chat_delay_duration?: number | null | undefined; readonly slow_mode_wait_time?: number | null | undefined; }[]; }>; readonly updateChatSettings: HelixRequest<{ readonly broadcaster_id: string; readonly moderator_id: string; readonly follower_mode_duration?: number | undefined; readonly non_moderator_chat_delay?: boolean | undefined; readonly non_moderator_chat_delay_duration?: number | undefined; readonly slow_mode_wait_time?: number | undefined; readonly emote_mode?: boolean | undefined; readonly follower_mode?: boolean | undefined; readonly slow_mode?: boolean | undefined; readonly subscriber_mode?: boolean | undefined; readonly unique_chat_mode?: boolean | undefined; }, { readonly data: readonly { readonly broadcaster_id: string; readonly emote_mode: boolean; readonly follower_mode: boolean; readonly slow_mode: boolean; readonly subscriber_mode: boolean; readonly unique_chat_mode: boolean; readonly moderator_id?: string | undefined; readonly follower_mode_duration?: number | null | undefined; readonly non_moderator_chat_delay?: boolean | undefined; readonly non_moderator_chat_delay_duration?: number | null | undefined; readonly slow_mode_wait_time?: number | null | undefined; }[]; }>; readonly sendAnnouncement: HelixRequest<{ readonly message: string; readonly broadcaster_id: string; readonly moderator_id: string; readonly color?: "blue" | "green" | "orange" | "purple" | "primary" | undefined; readonly for_source_only?: boolean | undefined; }, void>; readonly banUser: HelixRequest<{ readonly user_id: string; readonly broadcaster_id: string; readonly moderator_id: string; readonly reason?: string | undefined; readonly duration?: number | undefined; }, { readonly data: readonly { readonly created_at: Date; readonly user_id: string; readonly broadcaster_id: string; readonly moderator_id: string; readonly end_time?: Date | null | undefined; }[]; }>; readonly unbanUser: HelixRequest<{ readonly broadcaster_id: string; readonly moderator_id: string; readonly user_id: string; }, void>; readonly getChannelVips: HelixRequest<{ readonly broadcaster_id: string; readonly user_id?: string | undefined; readonly after?: string | undefined; readonly first?: number | undefined; }, { readonly data: readonly { readonly user_id: string; readonly user_name: string; readonly user_login: string; }[]; readonly pagination?: Pagination | undefined; readonly total?: number | undefined; readonly points?: number | undefined; }>; readonly addChannelVip: HelixRequest<{ readonly broadcaster_id: string; readonly user_id: string; }, void>; readonly removeChannelVip: HelixRequest<{ readonly broadcaster_id: string; readonly user_id: string; }, void>; } = {
  getUsers: defineRequest({
    name: "getUsers",
    method: "GET",
    path: "/users",
    input: GetUsersInput,
    output: TwitchList(User),
    query: (input) => ({ id: input.id, login: input.login }),
    docsUrl: apiDocs("users", "get-users"),
  }),
  getChannelInformation: defineRequest({
    name: "getChannelInformation",
    method: "GET",
    path: "/channels",
    input: GetChannelInformationInput,
    output: TwitchList(ChannelInformation),
    query: (input) => ({ broadcaster_id: input.broadcaster_id }),
    docsUrl: apiDocs("channels", "get-channel-information"),
  }),
  modifyChannelInformation: defineRequest({
    name: "modifyChannelInformation",
    method: "PATCH",
    path: "/channels",
    scopes: ["channel:manage:broadcast"],
    input: ModifyChannelInformationInput,
    output: Schema.Void,
    query: (input) => ({ broadcaster_id: input.broadcaster_id }),
    body: (input) =>
      jsonBody({
        game_id: input.game_id,
        broadcaster_language: input.broadcaster_language,
        title: input.title,
        tags: input.tags,
        content_classification_labels: input.content_classification_labels,
        is_branded_content: input.is_branded_content,
      }),
    docsUrl: apiDocs("channels", "modify-channel-information"),
  }),
  createCustomReward: defineRequest({
    name: "createCustomReward",
    method: "POST",
    path: "/channel_points/custom_rewards",
    scopes: ["channel:manage:redemptions"],
    input: CreateCustomRewardInput,
    output: TwitchList(CustomReward),
    query: (input) => ({ broadcaster_id: input.broadcaster_id }),
    body: (input) =>
      jsonBody({
        title: input.title,
        cost: input.cost,
        prompt: input.prompt,
        is_enabled: input.is_enabled,
        background_color: input.background_color,
        is_user_input_required: input.is_user_input_required,
        is_max_per_stream_enabled: input.is_max_per_stream_enabled,
        max_per_stream: input.max_per_stream,
        is_max_per_user_per_stream_enabled: input.is_max_per_user_per_stream_enabled,
        max_per_user_per_stream: input.max_per_user_per_stream,
        is_global_cooldown_enabled: input.is_global_cooldown_enabled,
        global_cooldown_seconds: input.global_cooldown_seconds,
        should_redemptions_skip_request_queue: input.should_redemptions_skip_request_queue,
      }),
    docsUrl: apiDocs("channel-points", "create-custom-rewards"),
  }),
  updateCustomReward: defineRequest({
    name: "updateCustomReward",
    method: "PATCH",
    path: "/channel_points/custom_rewards",
    scopes: ["channel:manage:redemptions"],
    input: UpdateCustomRewardInput,
    output: TwitchList(CustomReward),
    query: (input) => ({ broadcaster_id: input.broadcaster_id, id: input.id }),
    body: (input) =>
      jsonBody({
        title: input.title,
        cost: input.cost,
        prompt: input.prompt,
        is_enabled: input.is_enabled,
        background_color: input.background_color,
        is_user_input_required: input.is_user_input_required,
        is_max_per_stream_enabled: input.is_max_per_stream_enabled,
        max_per_stream: input.max_per_stream,
        is_max_per_user_per_stream_enabled: input.is_max_per_user_per_stream_enabled,
        max_per_user_per_stream: input.max_per_user_per_stream,
        is_global_cooldown_enabled: input.is_global_cooldown_enabled,
        global_cooldown_seconds: input.global_cooldown_seconds,
        should_redemptions_skip_request_queue: input.should_redemptions_skip_request_queue,
      }),
    docsUrl: apiDocs("channel-points", "update-custom-reward"),
  }),
  deleteCustomReward: defineRequest({
    name: "deleteCustomReward",
    method: "DELETE",
    path: "/channel_points/custom_rewards",
    scopes: ["channel:manage:redemptions"],
    input: DeleteCustomRewardInput,
    output: Schema.Void,
    query: (input) => ({ broadcaster_id: input.broadcaster_id, id: input.id }),
    docsUrl: apiDocs("channel-points", "delete-custom-reward"),
  }),
  getCustomRewards: defineRequest({
    name: "getCustomRewards",
    method: "GET",
    path: "/channel_points/custom_rewards",
    scopes: ["channel:read:redemptions"],
    input: GetCustomRewardsInput,
    output: TwitchList(CustomReward),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      id: input.id,
      only_manageable_rewards: input.only_manageable_rewards,
    }),
    docsUrl: apiDocs("channel-points", "get-custom-reward"),
  }),
  updateRedemptionStatus: defineRequest({
    name: "updateRedemptionStatus",
    method: "PATCH",
    path: "/channel_points/custom_rewards/redemptions",
    scopes: ["channel:manage:redemptions"],
    input: UpdateRedemptionStatusInput,
    output: TwitchList(CustomRewardRedemption),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      reward_id: input.reward_id,
      id: input.id,
    }),
    body: (input) => jsonBody({ status: input.status }),
    docsUrl: apiDocs("channel-points", "update-redemption-status"),
  }),
  sendChatMessage: defineRequest({
    name: "sendChatMessage",
    method: "POST",
    path: "/chat/messages",
    scopes: ["user:write:chat"],
    input: SendChatMessageInput,
    output: SendChatMessageOutput,
    body: (input) =>
      jsonBody({
        broadcaster_id: input.broadcaster_id,
        sender_id: input.sender_id,
        message: input.message,
        reply_parent_message_id: input.reply_parent_message_id,
        for_source_only: input.for_source_only,
      }),
    docsUrl: apiDocs("chat", "send-chat-message"),
  }),
  createClip: defineRequest({
    name: "createClip",
    method: "POST",
    path: "/clips",
    scopes: ["clips:edit"],
    input: CreateClipInput,
    output: CreateClipOutput,
    query: (input) => ({ broadcaster_id: input.broadcaster_id, has_delay: input.has_delay }),
    docsUrl: apiDocs("clips", "create-clip"),
  }),
  startCommercial: defineRequest({
    name: "startCommercial",
    method: "POST",
    path: "/channels/commercial",
    scopes: ["channel:edit:commercial"],
    input: StartCommercialInput,
    output: StartCommercialOutput,
    body: (input) => jsonBody({ broadcaster_id: input.broadcaster_id, length: input.length }),
    docsUrl: apiDocs("ads", "start-commercial"),
  }),
  createEventSubSubscription: defineRequest({
    name: "createEventSubSubscription",
    method: "POST",
    path: "/eventsub/subscriptions",
    input: CreateEventSubSubscriptionInput,
    output: EventSubSubscriptionList,
    body: (input) =>
      jsonBody({
        type: input.type,
        version: input.version,
        condition: input.condition,
        transport: input.transport,
      }),
    docsUrl: apiDocs("eventsub", "create-eventsub-subscription"),
  }),
  getEventSubSubscriptions: defineRequest({
    name: "getEventSubSubscriptions",
    method: "GET",
    path: "/eventsub/subscriptions",
    input: GetEventSubSubscriptionsInput,
    output: EventSubSubscriptionList,
    query: (input) => ({
      status: input.status,
      type: input.type,
      user_id: input.user_id,
      subscription_id: input.subscription_id,
      after: input.after,
      first: input.first,
    }),
    docsUrl: apiDocs("eventsub", "get-eventsub-subscriptions"),
  }),
  deleteEventSubSubscription: defineRequest({
    name: "deleteEventSubSubscription",
    method: "DELETE",
    path: "/eventsub/subscriptions",
    input: DeleteEventSubSubscriptionInput,
    output: Schema.Void,
    query: (input) => ({ id: input.id }),
    docsUrl: apiDocs("eventsub", "delete-eventsub-subscription"),
  }),
  createPoll: defineRequest({
    name: "createPoll",
    method: "POST",
    path: "/polls",
    scopes: ["channel:manage:polls"],
    input: CreatePollInput,
    output: TwitchList(Poll),
    body: (input) =>
      jsonBody({
        broadcaster_id: input.broadcaster_id,
        title: input.title,
        choices: input.choices,
        duration: input.duration,
        channel_points_voting_enabled: input.channel_points_voting_enabled,
        channel_points_per_vote: input.channel_points_per_vote,
      }),
    docsUrl: apiDocs("polls", "create-poll"),
  }),
  getPolls: defineRequest({
    name: "getPolls",
    method: "GET",
    path: "/polls",
    scopes: ["channel:read:polls"],
    input: GetPollsInput,
    output: TwitchPage(Poll),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      id: input.id,
      first: input.first,
      after: input.after,
    }),
    docsUrl: apiDocs("polls", "get-polls"),
  }),
  endPoll: defineRequest({
    name: "endPoll",
    method: "PATCH",
    path: "/polls",
    scopes: ["channel:manage:polls"],
    input: EndPollInput,
    output: TwitchList(Poll),
    body: (input) =>
      jsonBody({
        broadcaster_id: input.broadcaster_id,
        id: input.id,
        status: input.status,
      }),
    docsUrl: apiDocs("polls", "end-poll"),
  }),
  createPrediction: defineRequest({
    name: "createPrediction",
    method: "POST",
    path: "/predictions",
    scopes: ["channel:manage:predictions"],
    input: CreatePredictionInput,
    output: TwitchList(Prediction),
    body: (input) =>
      jsonBody({
        broadcaster_id: input.broadcaster_id,
        title: input.title,
        outcomes: input.outcomes,
        prediction_window: input.prediction_window,
      }),
    docsUrl: apiDocs("predictions", "create-prediction"),
  }),
  getPredictions: defineRequest({
    name: "getPredictions",
    method: "GET",
    path: "/predictions",
    scopes: ["channel:read:predictions"],
    input: GetPredictionsInput,
    output: TwitchPage(Prediction),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      id: input.id,
      first: input.first,
      after: input.after,
    }),
    docsUrl: apiDocs("predictions", "get-predictions"),
  }),
  endPrediction: defineRequest({
    name: "endPrediction",
    method: "PATCH",
    path: "/predictions",
    scopes: ["channel:manage:predictions"],
    input: EndPredictionInput,
    output: TwitchList(Prediction),
    body: (input) =>
      jsonBody({
        broadcaster_id: input.broadcaster_id,
        id: input.id,
        status: input.status,
        winning_outcome_id: input.winning_outcome_id,
      }),
    docsUrl: apiDocs("predictions", "end-prediction"),
  }),
  getBroadcasterSubscriptions: defineRequest({
    name: "getBroadcasterSubscriptions",
    method: "GET",
    path: "/subscriptions",
    scopes: ["channel:read:subscriptions"],
    input: GetBroadcasterSubscriptionsInput,
    output: TwitchPage(Subscription),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      user_id: input.user_id,
      first: input.first,
      after: input.after,
      before: input.before,
    }),
    docsUrl: apiDocs("subscriptions", "get-broadcaster-subscriptions"),
  }),
  checkUserSubscription: defineRequest({
    name: "checkUserSubscription",
    method: "GET",
    path: "/subscriptions/user",
    scopes: ["user:read:subscriptions"],
    input: CheckUserSubscriptionInput,
    output: TwitchList(Subscription),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      user_id: input.user_id,
    }),
    docsUrl: apiDocs("subscriptions", "check-user-subscription"),
  }),
  getStreams: defineRequest({
    name: "getStreams",
    method: "GET",
    path: "/streams",
    input: GetStreamsInput,
    output: TwitchPage(Stream),
    query: (input) => ({
      user_id: input.user_id,
      user_login: input.user_login,
      game_id: input.game_id,
      type: input.type,
      first: input.first,
      before: input.before,
      after: input.after,
    }),
    docsUrl: apiDocs("streams", "get-streams"),
  }),
  getChatters: defineRequest({
    name: "getChatters",
    method: "GET",
    path: "/chat/chatters",
    scopes: ["moderator:read:chatters"],
    input: GetChattersInput,
    output: TwitchPage(Chatter),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      moderator_id: input.moderator_id,
      first: input.first,
      after: input.after,
    }),
    docsUrl: apiDocs("chat", "get-chatters"),
  }),
  getChatSettings: defineRequest({
    name: "getChatSettings",
    method: "GET",
    path: "/chat/settings",
    input: GetChatSettingsInput,
    output: TwitchList(ChatSettings),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      moderator_id: input.moderator_id,
    }),
    docsUrl: apiDocs("chat", "get-chat-settings"),
  }),
  updateChatSettings: defineRequest({
    name: "updateChatSettings",
    method: "PATCH",
    path: "/chat/settings",
    scopes: ["moderator:manage:chat_settings"],
    input: UpdateChatSettingsInput,
    output: TwitchList(ChatSettings),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      moderator_id: input.moderator_id,
    }),
    body: (input) =>
      jsonBody({
        emote_mode: input.emote_mode,
        follower_mode: input.follower_mode,
        follower_mode_duration: input.follower_mode_duration,
        non_moderator_chat_delay: input.non_moderator_chat_delay,
        non_moderator_chat_delay_duration: input.non_moderator_chat_delay_duration,
        slow_mode: input.slow_mode,
        slow_mode_wait_time: input.slow_mode_wait_time,
        subscriber_mode: input.subscriber_mode,
        unique_chat_mode: input.unique_chat_mode,
      }),
    docsUrl: apiDocs("chat", "update-chat-settings"),
  }),
  sendAnnouncement: defineRequest({
    name: "sendAnnouncement",
    method: "POST",
    path: "/chat/announcements",
    scopes: ["moderator:manage:announcements"],
    input: SendAnnouncementInput,
    output: Schema.Void,
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      moderator_id: input.moderator_id,
    }),
    body: (input) =>
      jsonBody({
        message: input.message,
        color: input.color,
        for_source_only: input.for_source_only,
      }),
    docsUrl: apiDocs("chat", "send-chat-announcement"),
  }),
  banUser: defineRequest({
    name: "banUser",
    method: "POST",
    path: "/moderation/bans",
    scopes: ["moderator:manage:banned_users"],
    input: BanUserInput,
    output: TwitchList(Ban),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      moderator_id: input.moderator_id,
    }),
    body: (input) =>
      jsonBody({
        data: jsonBody({
          user_id: input.user_id,
          duration: input.duration,
          reason: input.reason,
        }),
      }),
    docsUrl: apiDocs("moderation", "ban-user"),
  }),
  unbanUser: defineRequest({
    name: "unbanUser",
    method: "DELETE",
    path: "/moderation/bans",
    scopes: ["moderator:manage:banned_users"],
    input: UnbanUserInput,
    output: Schema.Void,
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      moderator_id: input.moderator_id,
      user_id: input.user_id,
    }),
    docsUrl: apiDocs("moderation", "unban-user"),
  }),
  getChannelVips: defineRequest({
    name: "getChannelVips",
    method: "GET",
    path: "/channels/vips",
    scopes: ["channel:read:vips"],
    input: GetChannelVipsInput,
    output: TwitchPage(ChannelVip),
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      user_id: input.user_id,
      first: input.first,
      after: input.after,
    }),
    docsUrl: apiDocs("moderation", "get-vips"),
  }),
  addChannelVip: defineRequest({
    name: "addChannelVip",
    method: "POST",
    path: "/channels/vips",
    scopes: ["channel:manage:vips"],
    input: AddChannelVipInput,
    output: Schema.Void,
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      user_id: input.user_id,
    }),
    docsUrl: apiDocs("moderation", "add-channel-vip"),
  }),
  removeChannelVip: defineRequest({
    name: "removeChannelVip",
    method: "DELETE",
    path: "/channels/vips",
    scopes: ["channel:manage:vips"],
    input: RemoveChannelVipInput,
    output: Schema.Void,
    query: (input) => ({
      broadcaster_id: input.broadcaster_id,
      user_id: input.user_id,
    }),
    docsUrl: apiDocs("moderation", "remove-channel-vip"),
  }),
} as const;

export type Requests = typeof requests;
export type RequestName = keyof Requests;

export const isRequestName = (value: string): value is RequestName =>
  Object.hasOwn(requests, value);
