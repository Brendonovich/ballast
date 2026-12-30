import type { Effect } from "effect";
import * as Scope from "effect/Scope";

import { ballastResourceAnnotation } from "@ballast/core";
import {
  resourceRuntimeKey,
  type ResourceConnectContext,
  type ResourceDefinition,
} from "@ballast/core";
import {
  Authorization,
  connectTwitchAccount,
  TwitchConfigSchema,
  type TwitchAccountCapability,
  type TwitchConfig,
} from "@ballast/effect-twitch";

export * from "@ballast/effect-twitch";

export const twitchAccountKind = "twitch.account";

const connect = (
  config: TwitchConfig,
  context: ResourceConnectContext,
): Effect.Effect<TwitchAccountCapability, unknown, Scope.Scope> =>
  connectTwitchAccount(config, {
    id: context.id,
    onStatus: (status, detail) => context.reportStatus(status, detail),
    logAnnotations: { [ballastResourceAnnotation]: context.id },
  });

export const makeTwitchAccountResource = (
  connectAccount: (
    config: TwitchConfig,
    context: ResourceConnectContext,
  ) => Effect.Effect<TwitchAccountCapability, unknown, Scope.Scope> = connect,
  validateAccount: (
    config: TwitchConfig,
    requirements: ReadonlyArray<unknown>,
  ) => Effect.Effect<void, unknown> = Authorization.validateTwitchAccount,
): ResourceDefinition<TwitchConfig, TwitchAccountCapability> => ({
  kind: twitchAccountKind,
  config: TwitchConfigSchema,
  validate: validateAccount,
  connect: connectAccount,
});

export const twitchAccountResource = makeTwitchAccountResource();

export const twitchAccountResourceKey = (id: string) =>
  resourceRuntimeKey<TwitchAccountCapability>(id);
