import { Effect, Schema } from "effect";

import { resourceRuntimeKey } from "@ballast/core";
import { Runtime } from "@ballast/core";
import { ScriptHost } from "@ballast/core";
import {
  Authorization,
  Helix,
  Protocol,
  type TwitchAccountCapability,
} from "@ballast/effect-twitch";
import { twitchAccountKind, twitchAccountResource } from "../resource.ts";

export type HelixInput<Name extends Helix.RequestName> = Schema.Schema.Type<
  (typeof Helix.requests)[Name]["input"]
>;

export type HelixOutput<Name extends Helix.RequestName> = Schema.Schema.Type<
  (typeof Helix.requests)[Name]["output"]
>;

/** A plain typed Helix call with no Ballast requirement. */
export type TwitchHelixExecute<Name extends Helix.RequestName> = (
  input: HelixInput<Name>,
) => Effect.Effect<
  HelixOutput<Name>,
  Helix.HelixError | Protocol.TokenProviderError
>;

/**
 * A declared Helix request: callable directly with Runtime, or resolve its
 * Runtime-free callable via `.handle`. The declaration call in init records
 * the required scopes/grants.
 */
export interface TwitchHelixClient<Name extends Helix.RequestName> {
  (
    input: HelixInput<Name>,
  ): Effect.Effect<
    HelixOutput<Name>,
    Helix.HelixError | Protocol.TokenProviderError,
    Runtime
  >;
  readonly handle: Effect.Effect<TwitchHelixExecute<Name>, never, Runtime>;
}

export const HELIX_REQUEST_PREFIX = "helix/";

/** Manifest request name: `helix/sendChatMessage`. */
export const helixRequestName = (
  name: Helix.RequestName,
): `helix/${Helix.RequestName}` =>
  `${HELIX_REQUEST_PREFIX}${name}`;

export const isHelixRequestName = (
  value: string,
): value is `helix/${Helix.RequestName}` =>
  value.startsWith(HELIX_REQUEST_PREFIX) &&
  Helix.isRequestName(value.slice(HELIX_REQUEST_PREFIX.length));

/** Parse a manifest request name back to its Helix request. */
export const parseHelixRequestName = (
  value: string,
): Helix.RequestName | undefined => {
  if (!value.startsWith(HELIX_REQUEST_PREFIX)) return undefined;
  const name = value.slice(HELIX_REQUEST_PREFIX.length);
  return Helix.isRequestName(name) ? name : undefined;
};

/** Plain account information with no Ballast requirement. */
export interface TwitchAccountApi {
  readonly clientId: string;
  readonly userId: string;
}

/**
 * A Twitch account slot. Declares a `twitch.account` resource and returns a
 * typed Helix client factory. Event subscriptions use module event objects:
 * `const streamOnline = yield* Twitch.StreamOnline.subscribe(broadcaster, { id })`.
 */
export interface TwitchAccount {
  readonly integration: typeof Protocol.INTEGRATION;
  readonly slot: string;
  readonly helix: <Name extends Helix.RequestName>(
    request: Name,
  ) => Effect.Effect<TwitchHelixClient<Name>, never, ScriptHost>;
  /** Runtime-only effect that resolves the plain account information. */
  readonly handle: Effect.Effect<TwitchAccountApi, never, Runtime>;
  /** Alias of `handle` for consistency with OBS-style client handles. */
  readonly client: Effect.Effect<TwitchAccountApi, never, Runtime>;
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
    const capability = Runtime.pipe(
      Effect.flatMap((runtime) => runtime.get(key)),
    );
    const handle = capability.pipe(
      Effect.map(
        (account): TwitchAccountApi => ({
          clientId: account.clientId,
          userId: account.userId,
        }),
      ),
    );
    const userId = handle.pipe(Effect.map((account) => account.userId));

    const helix = <Name extends Helix.RequestName>(
      request: Name,
    ): Effect.Effect<TwitchHelixClient<Name>, never, ScriptHost> =>
      Effect.gen(function* () {
        const host = yield* ScriptHost;
        yield* host.addRequirement(slot, Authorization.helixRequirement(request));
        const execute = (
          input: HelixInput<Name>,
        ): Effect.Effect<
          HelixOutput<Name>,
          Helix.HelixError | Protocol.TokenProviderError,
          Runtime
        > =>
          capability.pipe(
            Effect.flatMap((account) =>
              Helix.helixRequests[request].execute(account.helix, input),
            ),
          ) as Effect.Effect<
            HelixOutput<Name>,
            Helix.HelixError | Protocol.TokenProviderError,
            Runtime
          >;
        const resolved = capability.pipe(
          Effect.map(
            (account): TwitchHelixExecute<Name> =>
              ((input) =>
                Helix.helixRequests[request].execute(account.helix, input)) as TwitchHelixExecute<Name>,
          ),
        );
        return Object.assign(execute, { handle: resolved });
      });

    return {
      integration: Protocol.INTEGRATION,
      slot,
      helix,
      handle,
      client: handle,
      userId,
    };
  });
