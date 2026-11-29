import {
  AGENT_CLIENT_ID,
  DEVICE_CODE_TTL_SECONDS,
  DEVICE_POLL_INTERVAL_SECONDS,
  type OAuthTokenResponse,
} from "@ballast/cloud-protocol";
import { Clock, Effect, Option } from "effect";

import type { CloudConfigService } from "../config.ts";
import { hashMachineToken, randomToken } from "../secrets.ts";
import type { CloudStoreService, MachineRow } from "../store.ts";
import type { OAuthTokensService } from "./tokens.ts";

/** RFC 8628 user codes: unambiguous, 8 characters from a 32-symbol alphabet. */
const userCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const generateUserCode = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const characters = Array.from(bytes, (byte) => userCodeAlphabet[byte % userCodeAlphabet.length] ?? "A");
  return characters.slice(0, 4).join("") + "-" + characters.slice(4).join("");
};

/** Accept `abcd-efgh`, `ABCD EFGH` and `abcdefgh` as the same code. */
export const normalizeUserCode = (value: string): string =>
  value.toUpperCase().replace(/[^A-Z0-9]/g, "");

export interface DeviceAuthorization {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export type DevicePoll =
  | { readonly _tag: "pending" }
  | { readonly _tag: "slow_down" }
  | { readonly _tag: "access_denied" }
  | { readonly _tag: "expired_token" }
  | { readonly _tag: "invalid_grant" }
  | { readonly _tag: "tokens"; readonly response: OAuthTokenResponse };

export interface DeviceAuthService {
  readonly begin: (input: {
    readonly clientId: string;
    readonly scopes: ReadonlyArray<string>;
    readonly machineName: string;
    readonly platform: string | null;
    readonly machineKey: string;
  }) => Effect.Effect<DeviceAuthorization>;
  readonly poll: (input: {
    readonly clientId: string;
    readonly deviceCode: string;
  }) => Effect.Effect<DevicePoll>;
  /** Approve a user code for an account, creating/reusing the machine row. */
  readonly approve: (input: {
    readonly userCode: string;
    readonly accountId: string;
  }) => Effect.Effect<
    { readonly ok: false } | { readonly ok: true; readonly machine: MachineRow | null }
  >;
  readonly prune: Effect.Effect<void>;
}

export const makeDeviceAuth = (deps: {
  readonly config: CloudConfigService;
  readonly store: CloudStoreService;
  readonly tokens: OAuthTokensService;
}): DeviceAuthService => {
  const { config, store, tokens } = deps;

  const hash = (value: string) => Effect.promise(() => hashMachineToken(config.tokenPepper, value));

  const begin: DeviceAuthService["begin"] = (input) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const deviceCode = randomToken(32);
      const userCode = generateUserCode();
      yield* store.insertDeviceAuthorization({
        deviceCodeHash: yield* hash(deviceCode),
        userCodeHash: yield* hash(normalizeUserCode(userCode)),
        clientId: input.clientId,
        machineName: input.machineName,
        platform: input.platform,
        machineKey: input.machineKey,
        scopes: input.scopes,
        status: "pending",
        accountId: null,
        machineId: null,
        intervalSeconds: DEVICE_POLL_INTERVAL_SECONDS,
        lastPolledAt: null,
        createdAt: now,
        expiresAt: now + DEVICE_CODE_TTL_SECONDS * 1000,
        approvedAt: null,
      });
      return {
        deviceCode,
        userCode,
        expiresIn: DEVICE_CODE_TTL_SECONDS,
        interval: DEVICE_POLL_INTERVAL_SECONDS,
      };
    });

  const poll: DeviceAuthService["poll"] = (input) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const row = yield* store.findDeviceAuthorizationByDeviceCodeHash(yield* hash(input.deviceCode));
      if (Option.isNone(row) || row.value.clientId !== input.clientId)
        return { _tag: "invalid_grant" } as const;
      const value = row.value;
      if (value.status === "consumed" || value.status === "denied")
        return { _tag: value.status === "denied" ? "access_denied" : "invalid_grant" } as const;
      if (value.expiresAt <= now) return { _tag: "expired_token" } as const;
      if (value.status === "pending") {
        const tooFast =
          value.lastPolledAt !== null &&
          now - value.lastPolledAt < value.intervalSeconds * 1000;
        yield* store.markDeviceAuthorizationPolled(value.deviceCodeHash, now);
        return { _tag: tooFast ? "slow_down" : "pending" } as const;
      }
      if (value.accountId === null) return { _tag: "invalid_grant" } as const;
      // Only one poll may consume the approval; a concurrent poll gets invalid_grant.
      if (!(yield* store.consumeDeviceAuthorization(value.deviceCodeHash)))
        return { _tag: "invalid_grant" } as const;
      const response = yield* tokens.issue({
        clientId: value.clientId,
        accountId: value.accountId,
        machineId: value.machineId,
        scopes: value.scopes,
      });
      return { _tag: "tokens", response } as const;
    });

  const approve: DeviceAuthService["approve"] = (input) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const row = yield* store.findDeviceAuthorizationByUserCodeHash(
        yield* hash(normalizeUserCode(input.userCode)),
      );
      if (Option.isNone(row)) return { ok: false } as const;
      const value = row.value;
      if (value.status !== "pending" || value.expiresAt <= now) return { ok: false } as const;
      // Machines belong to the agent; a person-only client signs in without one.
      const machine =
        value.clientId === AGENT_CLIENT_ID
          ? yield* store.upsertMachine({
              id: "m_" + crypto.randomUUID(),
              accountId: input.accountId,
              name: value.machineName,
              machineKey: value.machineKey,
              now,
            })
          : null;
      yield* store.approveDeviceAuthorization(
        value.deviceCodeHash,
        input.accountId,
        machine?.id ?? null,
        now,
      );
      return { ok: true, machine } as const;
    });

  return {
    begin,
    poll,
    approve,
    prune: Effect.flatMap(Clock.currentTimeMillis, (now) =>
      store.pruneDeviceAuthorizations(now),
    ),
  };
};
