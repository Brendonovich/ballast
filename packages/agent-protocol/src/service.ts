import { Schema } from "effect";

import { PermissionStatus } from "./common.ts";
import type { Timestamp } from "./common.ts";

/** The API version the service and its clients must agree on. */
export const AGENT_API_VERSION = 1;

export const ServiceInfo = Schema.Struct({
  name: Schema.Literal("ballast-agent"),
  /** The agent build, for example `0.1.0-dev.20261122`. */
  version: Schema.String,
  apiVersion: Schema.Literal(AGENT_API_VERSION),
  pid: Schema.Number,
  startedAt: Schema.Number,
  /** The first project added, for clients that need a landing project. */
  defaultProjectId: Schema.optionalKey(Schema.String),
  stateDir: Schema.String,
  dataDir: Schema.String,
  platform: Schema.Literals(["darwin", "win32", "linux"]),
  arch: Schema.String,
  nodeVersion: Schema.String,
  /**
   * Feature flags a client can use to hide unsupported screens. Unknown values
   * must be ignored; treat the list as open-ended.
   */
  capabilities: Schema.Array(Schema.String),
});
export type ServiceInfo = typeof ServiceInfo.Type;

export const HealthStatus = Schema.Struct({
  ok: Schema.Boolean,
  /** The service build, matching `ServiceInfo.version` and `/health`. */
  version: Schema.optionalKey(Schema.String),
  /** The API version, matching `/health` and `ServiceInfo.apiVersion`. */
  apiVersion: Schema.optionalKey(Schema.Literal(AGENT_API_VERSION)),
  pid: Schema.optionalKey(Schema.Number),
  uptimeMs: Schema.Number,
  projects: Schema.Struct({
    total: Schema.Number,
    stopped: Schema.Number,
    starting: Schema.Number,
    running: Schema.Number,
    needsUser: Schema.Number,
    failed: Schema.Number,
    /** Projects with a pending consent, kept for older clients. */
    needsConsent: Schema.Number,
    /** Alias for failed, kept for older clients. */
    error: Schema.Number,
  }),
  connections: Schema.Struct({
    total: Schema.Number,
    connected: Schema.Number,
    error: Schema.Number,
  }),
  cloud: Schema.Literals(["signed-out", "signing-in", "signed-in", "error"]),
  /**
   * Shell-owned permissions. A service started by the desktop app learns these
   * through `ReportShellPermission`; a standalone `ballast serve` reports
   * `unknown` until a shell reports.
   */
  permissions: Schema.optionalKey(
    Schema.Struct({
      accessibility: PermissionStatus,
    }),
  ),
  lastLogSeq: Schema.Number,
  lastEventSeq: Schema.Number,
});
export type HealthStatus = typeof HealthStatus.Type;

/** A coarse, human-readable summary used by the titlebar and tray menu. */
export const ServiceSummary = Schema.Struct({
  health: HealthStatus,
  info: ServiceInfo,
});
export type ServiceSummary = typeof ServiceSummary.Type;

export interface UptimeInput {
  readonly startedAt: Timestamp;
  readonly now: Timestamp;
}

export const uptimeMs = (input: UptimeInput): number =>
  Math.max(0, input.now - input.startedAt);
