import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { HttpClient } from "effect/http";
import type * as Stdio from "effect/Stdio";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import type { Socket } from "effect/socket";

/**
 * Platform services the service provides to every driver: a scope for the
 * connection's lifetime, plus the IO capabilities the transports need. An
 * integration never builds its own platform context.
 */
export type DriverServices =
  | Scope.Scope
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | Socket.WebSocketConstructor
  | Stdio.Stdio
  | ChildProcessSpawner;
import type { Manifest } from "@ballast/core";
import type { ConnectionRequestError } from "@ballast/core";
import type {
  AgentError,
  ConnectionApproval,
  ConnectionAuth,
  ConnectionMode,
  ConnectionStatus,
  IntegrationEnvironment,
  PermissionStatus,
} from "@ballast/agent-protocol";
import type { CloudApi, CloudClientError, CloudRelay } from "@ballast/cloud-client";
import type { CloudStatus } from "@ballast/agent-protocol";

/** Account a driver is authenticated as, shown on the connection row. */
export interface DriverAccount {
  readonly id: string;
  readonly login: string;
  readonly displayName?: string;
  readonly avatarUrl?: string;
}

/**
 * A partial update to the service-owned connection row. Drivers never edit
 * service state directly; they report through `DriverHost.patch` and the
 * connection manager merges. `null` clears an optional field.
 */
export interface DriverPatch {
  readonly status?: ConnectionStatus;
  readonly detail?: string | null;
  readonly lastError?: string | null;
  readonly nextRetryAt?: number | null;
  readonly lastConnectedAt?: number;
  readonly account?: DriverAccount | null;
  readonly grantedScopes?: ReadonlyArray<string>;
  readonly needsReauth?: boolean;
  readonly approval?: ConnectionApproval | null;
}

/** One running script bound to this connection, with its declared slots. */
export interface DriverScript {
  readonly projectId: string;
  readonly scriptId: string;
  readonly manifest: Manifest;
  readonly slots: ReadonlyArray<string>;
}

/** One running script, for service-level drivers that serve every project. */
export interface DriverRunningScript {
  readonly projectId: string;
  readonly scriptId: string;
  readonly manifest: Manifest;
}

/** Everything a driver needs to know about the record it is starting. */
export interface DriverStartInput {
  readonly integration: string;
  readonly slot: string;
  readonly connectionId: string;
  readonly mode: ConnectionMode;
  readonly values: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, string>>;
  /** Running scripts bound to this record, for topic and request unions. */
  readonly scripts: ReadonlyArray<DriverScript>;
  readonly requiredScopes: ReadonlyArray<string>;
}

/** Cloud primitives the service owns; integrations build on them. */
export interface DriverCloudHost {
  readonly status: Effect.Effect<CloudStatus>;
  readonly baseUrl: Effect.Effect<string | undefined>;
  readonly accessToken: Effect.Effect<string | undefined>;
  readonly api: Effect.Effect<CloudApi | undefined>;
  readonly relay: Effect.Effect<CloudRelay | undefined>;
  readonly noteEvent: (at: number) => Effect.Effect<void>;
}

/** Capabilities the service lends to a driver for one connection. */
export interface DriverHost {
  readonly dataDir: string;
  readonly env: (keys: ReadonlyArray<string>) => Effect.Effect<IntegrationEnvironment>;
  /** Merge a partial update into the connection row. */
  readonly patch: (patch: DriverPatch) => Effect.Effect<void>;
  /**
   * Publish an event on the bus; the service adds integration, slot and id.
   * `key` is the driver-supplied dedupe/history key when it differs from the
   * topic (for example one key per hotkey combo). `slot` overrides the
   * project slot when one connection serves several (a shared listener).
   */
  readonly publish: (
    topic: string,
    payload: unknown,
    options?: { readonly key?: string; readonly slot?: string },
  ) => void;
  readonly log: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
  ) => Effect.Effect<void>;
  /** Account id by slot across every connected account, for cross-slot conditions. */
  readonly accountSlots: Effect.Effect<ReadonlyMap<string, string>>;
  /** Permissions the desktop shell reports (macOS Accessibility, etc). */
  readonly permissions: Effect.Effect<Readonly<Record<string, PermissionStatus>>>;
  readonly cloud: DriverCloudHost;
  /** Open a browser for an OAuth-style flow; a no-op without a terminal. */
  readonly openUrl: (url: string) => Effect.Effect<void>;
  /**
   * The service's own scope, for work that outlives a connection instance
   * (an interactive authorization must survive driver restarts).
   */
  readonly serviceScope: Effect.Effect<Scope.Scope>;
  /** Ask the service to re-run its reconcile loop. */
  readonly reconcile: Effect.Effect<void>;
}

/** A started connection. Closed by finalizing the scope it was started in. */
export interface DriverInstance {
  /**
   * Execute one request by its protocol name. `slot` is the project slot the
   * request arrived for, which can differ from the connection's own slot when
   * several requirements share one instance (a WebSocket server listens once
   * per slot).
   */
  readonly request: (
    request: string,
    input: unknown,
    slot?: string,
  ) => Effect.Effect<unknown, ConnectionRequestError>;
  /** Completes on the first successful connection. */
  readonly ready: Effect.Effect<void>;
  /**
   * Called before the connection scope closes when the record is deactivated
   * (unbound, disabled or removed). Use it to release remote state, for
   * example clearing cloud subscriptions the driver owns.
   */
  readonly stop?: Effect.Effect<void, never, DriverServices>;
  /**
   * Re-apply the desired topics without restarting the driver, when the
   * config is otherwise unchanged. Drivers that cannot hot-swap topics are
   * restarted instead.
   */
  readonly setTopics?: (
    topics: ReadonlyArray<Manifest["topics"][number]>,
  ) => Effect.Effect<void, AgentError, DriverServices>;
  /** Dynamic string options for a declared param option source. */
  readonly optionValues?: (
    source: string,
  ) => Effect.Effect<ReadonlyArray<string>, AgentError>;
  readonly permissions?: Effect.Effect<Readonly<Record<string, PermissionStatus>>>;
  readonly reportPermission?: (
    permission: string,
    status: PermissionStatus,
  ) => Effect.Effect<void, AgentError, DriverServices>;
}

/**
 * A host bound to one connection: patches and events carry the record's id
 * and slot implicitly. The service derives it from the unbound host.
 */
export interface ServiceDriverHost {
  readonly dataDir: string;
  readonly env: (keys: ReadonlyArray<string>) => Effect.Effect<IntegrationEnvironment>;
  readonly patch: (connectionId: string, patch: DriverPatch) => Effect.Effect<void>;
  readonly publish: (input: {
    readonly integration: string;
    /** Omitted for a service-level driver that has no connection record. */
    readonly connectionId?: string;
    readonly slot: string;
    readonly topic: string;
    readonly payload: unknown;
    readonly key?: string;
  }) => void;
  /** Every running script, for service-level drivers with no connection record. */
  readonly runningScripts: Effect.Effect<ReadonlyArray<DriverRunningScript>>;
  readonly log: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
  ) => Effect.Effect<void>;
  readonly accountSlots: Effect.Effect<ReadonlyMap<string, string>>;
  /** Permissions the desktop shell reports (macOS Accessibility, etc). */
  readonly permissions: Effect.Effect<Readonly<Record<string, PermissionStatus>>>;
  readonly cloud: DriverCloudHost;
  readonly openUrl: (url: string) => Effect.Effect<void>;
  readonly serviceScope: Effect.Effect<Scope.Scope>;
  readonly reconcile: Effect.Effect<void>;
}

/** One record's view for a service-level reconcile. */
export interface ReconcileRecord extends DriverStartInput {
  /** True when an instance is currently started for this record. */
  readonly running: boolean;
}

/** The integration's contribution to one connection lifecycle. */
export interface IntegrationDriver {
  /**
   * Whether a stored record is configured enough to connect, beyond the
   * descriptor's required fields (for example cloud mode needing no app
   * credentials). Defaults to the required-field check.
   */
  readonly configured?: (input: {
    readonly mode: ConnectionMode;
    readonly values: Readonly<Record<string, string>>;
    readonly secrets: Readonly<Record<string, string>>;
  }) => boolean;
  /**
   * Metadata for a record that may not be running: account, granted scopes,
   * reauth. Called on reconcile, before and without a driver instance.
   */
  readonly probe?: (
    input: DriverStartInput,
    host: DriverHost,
  ) => Effect.Effect<DriverPatch, AgentError, DriverServices>;
  /**
   * Start one connection record. Absent for a service-level integration that
   * has no connection records and runs from `reconcile` instead.
   */
  readonly start?: (
    input: DriverStartInput,
    host: DriverHost,
  ) => Effect.Effect<DriverInstance, AgentError, DriverServices>;
  /**
   * Service-level reconcile for drivers that are not tied to one record,
   * called once per kind after the per-record pass. Integrations that keep one
   * runtime for every record of their kind (a shared listener) or that serve
   * the whole service with no records use this instead of `start`. Return a
   * `DriverInstance` to serve requests and option sources while no connection
   * record exists; return nothing otherwise.
   */
  readonly reconcile?: (
    records: ReadonlyArray<ReconcileRecord>,
    host: ServiceDriverHost,
  ) => Effect.Effect<DriverInstance | void, never, DriverServices>;
  /** Interactive authorization, for descriptors with `requiresAuth`. */
  readonly auth?: (
    input: DriverStartInput & {
      readonly scopes?: ReadonlyArray<string>;
      /** Force a device-code flow even with a client secret configured. */
      readonly device?: boolean;
    },
    host: DriverHost,
  ) => Effect.Effect<ConnectionAuth, AgentError, DriverServices>;
  /**
   * Whether the service retries a failed start with backoff. Shared runtimes
   * own their own reconnects and set this to false.
   */
  readonly retry?: boolean;
  /** Release service-level state when the service shuts down. */
  readonly close?: (host: ServiceDriverHost) => Effect.Effect<void, never, DriverServices>;
}

export type { CloudClientError };
