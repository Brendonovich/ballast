import * as Ballast from "@ballast/core";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import { INTEGRATION, LOCAL_SLOT } from "./constants.ts";
import {
  hotkeyCondition,
  hotkeyTopicKey,
  parseHotkeyKeys,
  type HotkeyFilter,
} from "./hotkey.ts";
import type { KeyName } from "./keys.ts";
import {
  HotkeyPayloadSchema,
  KeyEventPayloadSchema,
  RequestOutputSchema,
  TapInputSchema,
  ToggleInputSchema,
} from "./schema.ts";
import type {
  HotkeyPayload,
  KeyEventPayload,
  RequestOutput,
  TapInput,
  ToggleInput,
} from "./schema.ts";

export { INTEGRATION, LOCAL_SLOT } from "./constants.ts";
export {
  HotkeyPayloadSchema,
  KeyEventPayloadSchema,
  KeyNameSchema,
  ModifierFlagsSchema,
  RequestOutputSchema,
  TapInputSchema,
  ToggleInputSchema,
} from "./schema.ts";
export type {
  HotkeyPayload,
  KeyEventPayload,
  KeyName,
  RequestOutput,
  TapInput,
  ToggleInput,
} from "./schema.ts";
export {
  NO_MODIFIERS,
  flagsForKeys,
  isModifier,
  keyFromUiohookCode,
  keyNames,
  modifiers,
  parseKey,
  sameModifiers,
  uiohookKeyCode,
} from "./keys.ts";
export type { Modifier, ModifierFlags } from "./keys.ts";
export {
  hotkeyCondition,
  hotkeyTopicKey,
  keyOptions,
  parseHotkeyCondition,
  parseHotkeyKeys,
} from "./hotkey.ts";
export type { HotkeyFilter, HotkeyParse, HotkeyState } from "./hotkey.ts";

export type Integration = typeof INTEGRATION;

/**
 * A keyboard topic with a connection-less `subscribe`: keyboard is one
 * machine-wide hook, so there is no slot or connection handle to pass.
 */
export interface KeyboardTopic<A, Options = {}> {
  readonly integration: Integration;
  readonly topic: string;
  readonly scopes: ReadonlyArray<string>;
  readonly onStale: Ballast.OnStale;
  readonly maxAgeMs: number;
  readonly schema?: Schema.Codec<A, unknown, never, never>;
  readonly history: Ballast.HistoryPolicy | false;
  readonly subscribe: (
    name: string,
    handler: (event: A) => Effect.Effect<void, unknown, Ballast.Runtime>,
    options?: Ballast.SubscribeOptions<Options>,
  ) => Effect.Effect<Ballast.TopicSubscription<A>, never, Ballast.EventHost>;
}

/** Synthetic key output. Only needed for `tap` and `toggle`; events do not need it. */
export interface KeyboardOutput {
  /** Tap a key once, optionally holding modifiers, on the streamer's machine. */
  readonly tap: (
    input: TapInput,
  ) => Effect.Effect<RequestOutput, Ballast.ConnectionRequestError, Ballast.Runtime>;
  /** Press or release a key without a matching tap, for push-to-talk style keys. */
  readonly toggle: (
    input: ToggleInput,
  ) => Effect.Effect<RequestOutput, Ballast.ConnectionRequestError, Ballast.Runtime>;
}

const localConnection: Ballast.ConnectionRef<Integration> = {
  integration: INTEGRATION,
  slot: LOCAL_SLOT,
  location: "local",
};

const request = <A, B>(
  name: string,
  inputSchema: Schema.Codec<A, unknown, never, never>,
  outputSchema: Schema.Codec<B, unknown, never, never>,
): Effect.Effect<Ballast.RequestClient<A, B>, never, Ballast.RequestHost> =>
  Ballast.Request<A, B>({
    integration: INTEGRATION,
    slot: LOCAL_SLOT,
    request: name,
    inputSchema,
    outputSchema,
  });

/**
 * Declare the two synthetic key requests and return their typed client. Event
 * subscriptions never need this; scripts that only listen for keys can skip
 * it entirely. Because there is no connection, the requests are declared on
 * the fixed local keyboard bus slot.
 */
export const output: Effect.Effect<KeyboardOutput, never, Ballast.RequestHost> =
  Effect.gen(function* () {
    const tap = yield* request("keyboard/tap", TapInputSchema, RequestOutputSchema);
    const toggle = yield* request("keyboard/toggle", ToggleInputSchema, RequestOutputSchema);
    return {
      tap: (input) => tap(input),
      toggle: (input) => toggle(input),
    };
  });

const subscribeLocal = <A, Options>(
  topic: Ballast.Topic<A, Integration, Options>,
  name: string,
  handler: (event: A) => Effect.Effect<void, unknown, Ballast.Runtime>,
  options: Ballast.SubscribeOptions<Options> | undefined,
  bound: Ballast.TopicMetadata<A, Integration> = topic,
): Effect.Effect<Ballast.TopicSubscription<A>, never, Ballast.EventHost> =>
  Ballast.subscribeTopic({
    topic: bound,
    connection: localConnection,
    handler,
    name,
    source: Ballast.captureSource(2),
    history:
      options?.history === undefined
        ? topic.history
        : Ballast.resolveHistoryPolicy(options.history),
    fingerprint: Ballast.topicSchemaFingerprint(topic.schema),
    schema: topic.schema,
  });

const keyboardTopic = <A, Options>(
  base: Ballast.Topic<A, Integration, Options>,
  subscribe: KeyboardTopic<A, Options>["subscribe"],
): KeyboardTopic<A, Options> => ({
  integration: base.integration,
  topic: base.topic,
  scopes: base.scopes,
  onStale: base.onStale,
  maxAgeMs: base.maxAgeMs,
  history: base.history,
  ...(base.schema === undefined ? {} : { schema: base.schema }),
  subscribe,
});

/**
 * Fires when any key is pressed. Holding a key does not repeat, and the
 * modifiers are the other modifier keys held at the moment of the press.
 */
const keyDownTopic = Ballast.Topic<KeyEventPayload, Integration>({
  integration: INTEGRATION,
  topic: `${INTEGRATION}/KeyDown`,
  schema: KeyEventPayloadSchema,
  // Key history would amount to a keylogger.
  history: false,
});

export const KeyDown: KeyboardTopic<KeyEventPayload> = keyboardTopic(
  keyDownTopic,
  (name, handler, options) => subscribeLocal(keyDownTopic, name, handler, options),
);

/**
 * Fires when a key is released. Modifiers are the ones held when the key was
 * pressed, so releasing Ctrl before K still reports Ctrl+K.
 */
const keyUpTopic = Ballast.Topic<KeyEventPayload, Integration>({
  integration: INTEGRATION,
  topic: `${INTEGRATION}/KeyUp`,
  schema: KeyEventPayloadSchema,
  // Key history would amount to a keylogger.
  history: false,
});

export const KeyUp: KeyboardTopic<KeyEventPayload> = keyboardTopic(
  keyUpTopic,
  (name, handler, options) => subscribeLocal(keyUpTopic, name, handler, options),
);

export interface HotkeyOptions extends Ballast.HistoryOptions {
  /** Key names such as `["Ctrl", "Shift", "F1"]`. Exactly one non-modifier key. */
  readonly keys: ReadonlyArray<KeyName | string>;
  /** Which edge fires the handler. Defaults to `"down"`. */
  readonly state?: "down" | "up";
}

const hotkeyBase = Ballast.Topic<HotkeyPayload, Integration, HotkeyOptions>({
  integration: INTEGRATION,
  topic: `${INTEGRATION}/Hotkey`,
  schema: HotkeyPayloadSchema,
  // Hotkey history would amount to a keylogger.
  history: false,
});

/**
 * Subscribe to a hotkey combo. The combo is recorded in the manifest as a
 * topic condition (`{ keys: "Ctrl+Shift+F1", state: "down" }`), so the driver
 * filters before delivery and two hotkeys do not see each other's events.
 *
 * Modifiers must match exactly: a Ctrl+F1 hotkey does not fire when Shift is
 * also held.
 */
export const Hotkey: KeyboardTopic<HotkeyPayload, HotkeyOptions> = keyboardTopic(
  hotkeyBase,
  (name, handler, options) => {
    if (options === undefined) {
      return Effect.die(
        new Error('Keyboard.Hotkey.subscribe requires options: { keys: ["Ctrl", "F1"] }'),
      );
    }
    const parsed = parseHotkeyKeys(options.keys, options.state ?? "down");
    if (!parsed.ok) return Effect.die(new Error(parsed.message));

    const filter: HotkeyFilter = parsed.filter;
    const bound: Ballast.TopicMetadata<HotkeyPayload, Integration> = {
      ...hotkeyBase,
      condition: hotkeyCondition(filter),
      key: (connection) => hotkeyTopicKey(connection.slot, filter),
    };

    return subscribeLocal(hotkeyBase, name, handler, options, bound);
  },
);

/**
 * Dynamic string options for a key picker. Keyboard has no connection, so the
 * source is resolved from the service-level driver.
 */
export const keys = (): Ballast.ParamOptionSource => ({
  integration: INTEGRATION,
  slot: LOCAL_SLOT,
  source: "keys",
});
