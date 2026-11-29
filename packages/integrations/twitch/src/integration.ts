import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Exit from "effect/Exit";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import { agentError } from "@ballast/agent-protocol";
import type { AgentError } from "@ballast/agent-protocol";
import { connectionRequestError } from "@ballast/core";
import type {
  DriverHost,
  DriverInstance,
  DriverServices,
  DriverPatch,
  DriverStartInput,
  IntegrationDriver,
  ReconcileRecord,
  ServiceDriverHost,
} from "@ballast/integration-sdk";
import type { CloudApi, CloudClientError } from "@ballast/cloud-client";
import * as Twitch from "./index.ts";
import {
  readStoredTwitchAccount,
  resolveTwitchAppConfig,
  twitchEnvKeys,
  writeStoredTwitchAccount,
} from "./driver/config.ts";
import { startLocalTwitchTransport } from "./driver/local.ts";
import { startCloudTwitchTransport } from "./driver/cloud.ts";
import { startTwitchAuth } from "./driver/auth.ts";
import { subscriptionSpecs } from "./driver/conditions.ts";
import { subscriptionKey } from "./driver/transport.ts";
import type { TwitchIdentity, TwitchSubscriptionSpec, TwitchTransport } from "./driver/transport.ts";
import { TwitchTransportError } from "./driver/errors.ts";

export { connectionIntegrations as descriptors } from "./manifest.ts";

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

interface Started {
  readonly transport: TwitchTransport;
  readonly identity: TwitchIdentity;
  readonly api: CloudApi | undefined;
  readonly cloudConnectionId: string | undefined;
  readonly ownerSpecs: Map<string, string>;
  readonly owners: Set<string>;
}

/** Controller-owned per-connection state; the service stores none of it. */
const started = new Map<string, Started>();

const valueOf = (input: DriverStartInput, key: string): string | undefined => {
  const value = input.values[key] ?? input.secrets[key];
  return value === undefined || value === "" ? undefined : value;
};

const connectionOptions = (input: DriverStartInput) => {
  const key = "twitch/" + input.slot;
  const clientId = input.values["clientId"];
  const clientSecret = input.secrets["clientSecret"];
  return {
    connections: new Map<string, string>(
      clientId === undefined || clientId === "" ? [] : [[key, clientId]],
    ),
    secrets: new Map<string, string>(
      clientSecret === undefined || clientSecret === "" ? [] : [[key, clientSecret]],
    ),
  };
};

interface CloudConnectionChoice {
  readonly id: string;
  readonly twitchUserId: string;
  readonly login: string;
  readonly displayName: string;
  readonly scopes: ReadonlyArray<string>;
  readonly needsReauth?: boolean;
}

const chooseCloudConnection = (
  configured: string | undefined,
  connections: ReadonlyArray<CloudConnectionChoice>,
): CloudConnectionChoice | undefined => {
  const matches =
    configured === undefined
      ? connections
      : connections.filter(
          (connection) => connection.id === configured || connection.login === configured,
        );
  return matches.length === 1
    ? matches[0]
    : configured === undefined && connections.length === 1
      ? connections[0]
      : undefined;
};

const unionSpecs = (
  input: DriverStartInput,
  accountSlots: ReadonlyMap<string, string>,
): Effect.Effect<ReadonlyArray<TwitchSubscriptionSpec>, AgentError> =>
  Effect.gen(function* () {
    const specs: Array<TwitchSubscriptionSpec> = [];
    const seen = new Set<string>();
    for (const script of input.scripts) {
      for (const slot of script.slots) {
        const next = yield* subscriptionSpecs(script.manifest, slot, accountSlots).pipe(
          Effect.mapError((error) => agentError("upstream", error.message)),
        );
        for (const spec of next) {
          const key = subscriptionKey(spec);
          if (seen.has(key)) continue;
          seen.add(key);
          specs.push(spec);
        }
      }
    }
    return specs;
  });

const accountPatch = (identity: TwitchIdentity): DriverPatch => ({
  grantedScopes: identity.scopes,
  account: {
    id: identity.userId,
    login: identity.login,
    ...(identity.displayName === undefined ? {} : { displayName: identity.displayName }),
  },
});

const probe = (
  input: DriverStartInput,
  host: DriverHost,
): Effect.Effect<DriverPatch, never, DriverServices> =>
  Effect.gen(function* () {
    if (input.mode === "cloud") {
      const status = yield* host.cloud.status;
      const api = yield* host.cloud.api;
      if (status.state !== "signed-in" || api === undefined) {
        return {
          account: null,
          grantedScopes: [],
          needsReauth: false,
          lastError: "Cloud is not signed in",
        } satisfies DriverPatch;
      }
      const listed = yield* api.listConnections.pipe(
        Effect.map((value) => ({ connections: value as ReadonlyArray<CloudConnectionChoice> })),
        Effect.catch((error: CloudClientError) => Effect.succeed({ error: error.message as string })),
      );
      if ("error" in listed) {
        return {
          account: null,
          grantedScopes: [],
          needsReauth: false,
          lastError: listed.error,
        } satisfies DriverPatch;
      }
      const configured = valueOf(input, "connection");
      const connection = chooseCloudConnection(configured, listed.connections);
      if (connection === undefined) {
        return {
          account: null,
          grantedScopes: [],
          lastError:
            configured === undefined
              ? "Choose a cloud Twitch connection for this slot"
              : 'Cloud connection "' + configured + '" was not found',
        } satisfies DriverPatch;
      }
      return {
        account: {
          id: connection.twitchUserId,
          login: connection.login,
          displayName: connection.displayName,
        },
        grantedScopes: connection.scopes,
        needsReauth: connection.needsReauth === true,
        lastError:
          connection.needsReauth === true
            ? "Twitch requires this account to be reconnected in the Ballast cloud"
            : null,
      } satisfies DriverPatch;
    }
    const stored = yield* readStoredTwitchAccount(input.slot, host.dataDir).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    return {
      grantedScopes: stored?.scopes ?? [],
      account:
        stored === undefined
          ? null
          : {
              id: stored.userId,
              login: stored.login,
              ...(stored.displayName === undefined ? {} : { displayName: stored.displayName }),
            },
      needsReauth: false,
    } satisfies DriverPatch;
  });

const publishFor = (input: DriverStartInput, host: DriverHost) => {
  const prefix = "twitch/" + input.slot + "/";
  return (key: string, payload: unknown): void => {
    host.publish(key.startsWith(prefix) ? key.slice(prefix.length) : key, payload);
    Effect.runFork(host.cloud.noteEvent(Date.now()));
  };
};

const startLocal = (
  input: DriverStartInput,
  host: DriverHost,
): Effect.Effect<Started, AgentError, DriverServices> =>
  Effect.gen(function* () {
    const stored = yield* readStoredTwitchAccount(input.slot, host.dataDir).pipe(
      Effect.mapError((cause) =>
        agentError("internal", "Could not read the Twitch token: " + errorMessage(cause)),
      ),
    );
    if (stored === undefined) {
      return yield* Effect.fail(
        agentError(
          "unauthorized",
          "Twitch connection " + input.connectionId + " has no local account. Run StartConnectionAuth first.",
        ),
      );
    }
    const env = yield* host.env(twitchEnvKeys(input.slot));
    const resolved = yield* Effect.try({
      try: () => resolveTwitchAppConfig(input.slot, connectionOptions(input), stored, env),
      catch: (cause) => agentError("invalid", errorMessage(cause)),
    });
    const storage = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
    >();
    const transport = yield* startLocalTwitchTransport({
      slot: input.slot,
      config: resolved,
      account: stored,
      store: {
        save: (account) =>
          writeStoredTwitchAccount(account, host.dataDir).pipe(
            Effect.provideContext(storage),
            Effect.mapError(
              (cause) =>
                new TwitchTransportError({
                  reason: "Could not store the Twitch token: " + errorMessage(cause),
                }),
            ),
          ),
      },
      publish: publishFor(input, host),
    }).pipe(Effect.mapError((error) => agentError("upstream", error.message)));
    const identity = yield* transport.getToken.pipe(
      Effect.mapError((error) => agentError("upstream", error.message)),
    );
    const accountSlots = yield* host.accountSlots;
    const specs = yield* unionSpecs(input, accountSlots);
    if (specs.length > 0) {
      yield* transport.subscribe(specs).pipe(
        Effect.mapError((error) => agentError("upstream", error.message)),
      );
    }
    return {
      transport,
      identity,
      api: undefined,
      cloudConnectionId: undefined,
      ownerSpecs: new Map<string, string>(),
      owners: new Set(),
    };
  });

const startCloud = (
  input: DriverStartInput,
  host: DriverHost,
): Effect.Effect<Started, AgentError, DriverServices> =>
  Effect.gen(function* () {
    const api = yield* host.cloud.api;
    const relay = yield* host.cloud.relay;
    if (api === undefined || relay === undefined) {
      return yield* Effect.fail(
        agentError("invalid", "Twitch cloud mode requires a signed-in machine"),
      );
    }
    const connections = yield* api.listConnections.pipe(
      Effect.mapError((error) => agentError("upstream", error.message)),
    );
    const configured = valueOf(input, "connection");
    const connection = chooseCloudConnection(configured, connections);
    if (connection === undefined) {
      return yield* Effect.fail(
        agentError(
          "invalid",
          configured === undefined
            ? "Choose a cloud Twitch connection for this slot"
            : 'Cloud connection "' + configured + '" was not found',
        ),
      );
    }
    const transport = yield* startCloudTwitchTransport({
      slot: input.slot,
      connectionId: connection.id,
      api,
      relay,
      publish: publishFor(input, host),
    }).pipe(Effect.mapError((error) => agentError("upstream", error.message)));
    const identity = yield* transport.getToken.pipe(
      Effect.mapError((error) => agentError("upstream", error.message)),
    );
    // A standalone run owns one base subscription set (the old run-mode
    // runtime did); the service instead reconciles per owning script below.
    if (input.scripts.every((script) => script.projectId === "run")) {
      const accountSlots = yield* host.accountSlots;
      const specs = yield* unionSpecs(input, accountSlots);
      if (specs.length > 0) {
        yield* transport.subscribe(specs).pipe(
          Effect.mapError((error) => agentError("upstream", error.message)),
        );
      }
    }
    return {
      transport,
      identity,
      api,
      cloudConnectionId: connection.id,
      ownerSpecs: new Map<string, string>(),
      owners: new Set(),
    };
  });

const start = (
  input: DriverStartInput,
  host: DriverHost,
): Effect.Effect<DriverInstance, AgentError, DriverServices> =>
  Effect.gen(function* () {
    const entry = yield* (input.mode === "cloud" ? startCloud(input, host) : startLocal(input, host));
    started.set(input.connectionId, entry);
    yield* host.log("info", input.connectionId + " connected (" + input.mode + ")");
    yield* host.patch({
      status: "connected",
      lastConnectedAt: Date.now(),
      lastError: null,
      detail: input.mode + " · " + entry.identity.login,
      ...accountPatch(entry.identity),
    });
    const instance: DriverInstance = {
      ready: Effect.void,
      request: (request, requestInput) =>
        Effect.gen(function* () {
          const name = Twitch.parseHelixRequestName(request);
          if (name === undefined) {
            return yield* Effect.fail(
              connectionRequestError({
                integration: input.integration,
                slot: input.slot,
                connectionId: input.connectionId,
                message: 'Unknown Twitch request "' + request + '"',
              }),
            );
          }
          return yield* entry.transport.request(name, requestInput).pipe(
            Effect.mapError((error) =>
              connectionRequestError({
                integration: input.integration,
                slot: input.slot,
                connectionId: input.connectionId,
                message: error.message,
              }),
            ),
          );
        }),
      stop: Effect.gen(function* () {
        started.delete(input.connectionId);
        if (entry.api === undefined || entry.cloudConnectionId === undefined) return;
        for (const owner of entry.owners) {
          yield* entry.api.reconcile(entry.cloudConnectionId, [], owner).pipe(
            Effect.catch((error) =>
              host.log(
                "warn",
                input.connectionId + ": could not clear subscriptions for " + owner + ": " + error.message,
              ),
            ),
          );
        }
      }),
    };
    return instance;
  });

const reconcile = (
  records: ReadonlyArray<ReconcileRecord>,
  host: ServiceDriverHost,
) =>
  Effect.gen(function* () {
    const accountSlots = yield* host.accountSlots;
    for (const record of records) {
      const entry = started.get(record.connectionId);
      if (entry === undefined || entry.api === undefined || entry.cloudConnectionId === undefined) {
        continue;
      }
      // Standalone runs already subscribed their base set in startCloud; do
      // not create a second, owner-keyed copy of the same subscriptions.
      if (record.scripts.length > 0 && record.scripts.every((script) => script.projectId === "run")) {
        continue;
      }
      const owners = new Map<string, string>();
      for (const script of record.scripts) {
        for (const slot of script.slots) {
          const owner = script.projectId + "/" + slot;
          const specs = yield* subscriptionSpecs(script.manifest, slot, accountSlots).pipe(
            Effect.catch((error) =>
              Effect.as(
                host.log("warn", record.connectionId + ": " + error.message),
                [] as ReadonlyArray<TwitchSubscriptionSpec>,
              ),
            ),
          );
          const key = specs.map(subscriptionKey).sort().join("|");
          owners.set(owner, key);
          if (entry.ownerSpecs.get(owner) === key) continue;
          yield* entry.api.reconcile(entry.cloudConnectionId, specs, owner).pipe(
            Effect.retry({
              while: (error: CloudClientError) => error.tag === "rate_limited",
              times: 3,
              schedule: Schedule.exponential("500 millis"),
            }),
            Effect.catch((error) =>
              Effect.gen(function* () {
                const rateLimited = error.tag === "rate_limited";
                yield* host.log(
                  rateLimited ? "warn" : "error",
                  record.connectionId + ": subscription reconcile for " + owner + " failed" +
                    (rateLimited ? " (rate limited; retried with backoff)" : "") + ": " + error.message,
                );
                yield* host.patch(record.connectionId, {
                  ...(rateLimited ? {} : { status: "error" as const }),
                  lastError: error.message,
                });
              }),
            ),
          );
          entry.ownerSpecs.set(owner, key);
          entry.owners.add(owner);
        }
      }
      for (const owner of entry.owners) {
        if (owners.has(owner)) continue;
        yield* entry.api.reconcile(entry.cloudConnectionId, [], owner).pipe(
          Effect.catch((error) =>
            host.log(
              "warn",
              record.connectionId + ": could not remove subscriptions for " + owner + ": " + error.message,
            ),
          ),
        );
        entry.ownerSpecs.delete(owner);
        entry.owners.delete(owner);
      }
    }
    return undefined;
  });

const auth: NonNullable<IntegrationDriver["auth"]> = (input, host) =>
  Effect.gen(function* () {
    if (input.mode === "cloud") {
      const status = yield* host.cloud.status;
      const api = yield* host.cloud.api;
      if (status.state !== "signed-in" || api === undefined) {
        return {
          _tag: "none" as const,
          message: "Pair this machine with the Ballast cloud before linking a Twitch account.",
        };
      }
      const required = [...new Set([...input.requiredScopes, ...(input.scopes ?? [])])];
      const scopes = required.length === 0 ? ["user:read:email"] : required;
      const authorized = yield* api.authorizeTwitch(scopes).pipe(
        Effect.mapError((error) =>
          agentError(error.tag === "unauthorized" ? "unauthorized" : "upstream", error.message),
        ),
      );
      return { _tag: "browser" as const, url: authorized.url, expiresAt: authorized.expiresAt };
    }
    const stored = yield* readStoredTwitchAccount(input.slot, host.dataDir).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    const env = yield* host.env(twitchEnvKeys(input.slot));
    const config = yield* Effect.try({
      try: () => resolveTwitchAppConfig(input.slot, connectionOptions(input), stored, env),
      catch: (cause) => agentError("invalid", errorMessage(cause)),
    });
    const required = [...new Set([...input.requiredScopes, ...(input.scopes ?? [])])];
    const scopes = required.length === 0 ? ["user:read:email"] : required;
    const serviceScope = yield* host.serviceScope;
    const scope = yield* Scope.fork(serviceScope, "parallel");
    const startedAuth = yield* startTwitchAuth({
      slot: input.slot,
      config,
      dataDir: host.dataDir,
      scopes,
      openUrl: () => Effect.void,
      ...(input.device === true || config.clientSecret === undefined ? { device: true } : {}),
    }).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.mapError((cause) => agentError("upstream", errorMessage(cause))),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    yield* Effect.gen(function* () {
      const account = yield* startedAuth.wait;
      yield* host.log("info", "Twitch " + input.connectionId + " authorized as " + account.login);
      yield* host.reconcile;
    }).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.catch((cause) =>
        host.log("error", "Twitch " + input.connectionId + " authorization failed: " + errorMessage(cause)),
      ),
      Effect.ensuring(Scope.close(scope, Exit.void)),
      Effect.forkDetach,
    );
    return startedAuth.auth;
  });

export const drivers: Readonly<Record<string, IntegrationDriver>> = {
  twitch: {
    probe,
    start,
    reconcile,
    auth,
  },
};
