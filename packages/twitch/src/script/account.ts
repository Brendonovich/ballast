import { Effect, Schema } from "effect";

import { resourceRuntimeKey } from "@ballast/core";
import { Runtime } from "@ballast/core";
import { ScriptHost } from "@ballast/core";
import { helixRequirement } from "../authorization.ts";
import type { HelixError } from "../helix/errors.ts";
import { helixRequests } from "../helix/executor.ts";
import { requests, isRequestName, type RequestName } from "../helix/requests.ts";
import type { TokenProviderError } from "../protocol/token.ts";
import { INTEGRATION } from "../protocol/topic.ts";
import {
  twitchAccountKind,
  twitchAccountResource,
  type TwitchAccountCapability,
} from "../resource.ts";

export type HelixInput<Name extends RequestName> = Schema.Schema.Type<
  (typeof requests)[Name]["input"]
>;

export type HelixOutput<Name extends RequestName> = Schema.Schema.Type<
  (typeof requests)[Name]["output"]
>;

export type TwitchHelixClient<Name extends RequestName> = (
  input: HelixInput<Name>,
) => Effect.Effect<HelixOutput<Name>, HelixError | TokenProviderError, Runtime>;

export const HELIX_REQUEST_PREFIX = "helix/";

/** Manifest request name: `helix/sendChatMessage`. */
export const helixRequestName = (name: RequestName): `helix/${RequestName}` =>
  `${HELIX_REQUEST_PREFIX}${name}`;

export const isHelixRequestName = (
  value: string,
): value is `helix/${RequestName}` =>
  value.startsWith(HELIX_REQUEST_PREFIX) &&
  isRequestName(value.slice(HELIX_REQUEST_PREFIX.length));

/** Parse a manifest request name back to its Helix request. */
export const parseHelixRequestName = (value: string): RequestName | undefined => {
  if (!value.startsWith(HELIX_REQUEST_PREFIX)) return undefined;
  const name = value.slice(HELIX_REQUEST_PREFIX.length);
  return isRequestName(name) ? name : undefined;
};

/**
 * A Twitch account slot. Declares a `twitch.account` resource and returns a
 * typed Helix client factory. Event subscriptions use module event objects:
 * `const streamOnline = yield* Twitch.StreamOnline.subscribe(broadcaster, { id })`.
 */
export interface TwitchAccount {
  readonly integration: typeof INTEGRATION;
  readonly slot: string;
  readonly helix: <Name extends RequestName>(
    request: Name,
  ) => Effect.Effect<TwitchHelixClient<Name>, never, ScriptHost>;
  /** Runtime-only effect that obtains this account's live capability. */
  readonly client: Effect.Effect<TwitchAccountCapability, never, Runtime>;
  /** Runtime-only effect that returns this account's configured Twitch user id. */
  readonly userId: Effect.Effect<string, never, Runtime>;
}

export type TwitchConnection = TwitchAccount;

/**
 * Declare a Twitch account slot. Config supplies the app client id, the Twitch
 * user id the account represents, and its auth mode; planning opens no connection.
 */
export const Account = (slot: string): Effect.Effect<TwitchAccount, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: twitchAccountKind, id: slot }, twitchAccountResource);

    const key = resourceRuntimeKey<TwitchAccountCapability>(slot);
    const client = Runtime.pipe(
      Effect.flatMap((runtime) => runtime.get(key)),
    );
    const userId = client.pipe(Effect.flatMap((capability) => capability.getUserId));

    const helix = <Name extends RequestName>(
      request: Name,
    ): Effect.Effect<TwitchHelixClient<Name>, never, ScriptHost> =>
      Effect.gen(function* () {
        const host = yield* ScriptHost;
        yield* host.addRequirement(slot, helixRequirement(request));
        const execute = (
          input: HelixInput<Name>,
        ): Effect.Effect<HelixOutput<Name>, HelixError | TokenProviderError, Runtime> =>
          Runtime.pipe(
            Effect.flatMap((runtime) => runtime.get(key)),
            Effect.flatMap((capability) =>
              helixRequests[request].execute(capability.helix, input),
            ),
          ) as Effect.Effect<HelixOutput<Name>, HelixError | TokenProviderError, Runtime>;
        return execute as TwitchHelixClient<Name>;
      });

    return {
      integration: INTEGRATION,
      slot,
      helix,
      client,
      userId,
    };
  });
