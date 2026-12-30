import type { Stream } from "effect/rpc/RpcSchema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

export const ParamValue: Schema.Union<readonly [Schema.String, Schema.Number, Schema.Boolean, Schema.$Array<Schema.String>]> = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Array(Schema.String),
]);
export type ParamValue = Schema.Schema.Type<typeof ParamValue>;

export const ProjectInfo: Schema.Struct<{ readonly id: Schema.String; readonly name: Schema.String; readonly entry: Schema.String; readonly status: Schema.Literals<readonly ["stopped", "running", "needs-consent", "error"]>; readonly generation: Schema.Number; readonly startedAt: Schema.optional<Schema.Number>; readonly lastError: Schema.optional<Schema.Struct<{ readonly message: Schema.String; readonly file: Schema.optional<Schema.String>; readonly line: Schema.optional<Schema.Number>; readonly column: Schema.optional<Schema.Number>; }>>; }> = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  entry: Schema.String,
  status: Schema.Literals(["stopped", "running", "needs-consent", "error"]),
  generation: Schema.Number,
  startedAt: Schema.optional(Schema.Number),
  lastError: Schema.optional(
    Schema.Struct({
      message: Schema.String,
      file: Schema.optional(Schema.String),
      line: Schema.optional(Schema.Number),
      column: Schema.optional(Schema.Number),
    }),
  ),
});
export type ProjectInfo = Schema.Schema.Type<typeof ProjectInfo>;

export const Unit: Schema.Struct<{ readonly kind: Schema.String; readonly name: Schema.String; readonly status: Schema.optional<Schema.String>; readonly source: Schema.optional<Schema.Struct<{ readonly file: Schema.String; readonly line: Schema.Number; readonly column: Schema.Number; }>>; }> = Schema.Struct({
  kind: Schema.String,
  name: Schema.String,
  status: Schema.optional(Schema.String),
  source: Schema.optional(
    Schema.Struct({
      file: Schema.String,
      line: Schema.Number,
      column: Schema.Number,
    }),
  ),
});
export type Unit = Schema.Schema.Type<typeof Unit>;

export const Param: Schema.Struct<{ readonly key: Schema.String; readonly type: Schema.Literals<readonly ["string", "number", "boolean", "enum", "strings"]>; readonly title: Schema.optional<Schema.String>; readonly description: Schema.optional<Schema.String>; readonly value: Schema.Unknown; readonly default: Schema.optional<Schema.Unknown>; readonly options: Schema.optional<Schema.$Array<Schema.String>>; readonly optionsSource: Schema.optional<Schema.Struct<{ readonly integration: Schema.String; readonly slot: Schema.String; readonly source: Schema.String; }>>; readonly writable: Schema.Boolean; }> = Schema.Struct({
  key: Schema.String,
  type: Schema.Literals(["string", "number", "boolean", "enum", "strings"]),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  value: Schema.Unknown,
  default: Schema.optional(Schema.Unknown),
  options: Schema.optional(Schema.Array(Schema.String)),
  optionsSource: Schema.optional(
    Schema.Struct({
      integration: Schema.String,
      slot: Schema.String,
      source: Schema.String,
    }),
  ),
  writable: Schema.Boolean,
});
export type Param = Schema.Schema.Type<typeof Param>;

export const LogLine: Schema.Struct<{ readonly at: Schema.Number; readonly level: Schema.Literals<readonly ["debug", "info", "warning", "error"]>; readonly message: Schema.String; readonly unitName: Schema.optional<Schema.String>; readonly unitKind: Schema.optional<Schema.String>; }> = Schema.Struct({
  at: Schema.Number,
  level: Schema.Literals(["debug", "info", "warning", "error"]),
  message: Schema.String,
  unitName: Schema.optional(Schema.String),
  unitKind: Schema.optional(Schema.String),
});
export type LogLine = Schema.Schema.Type<typeof LogLine>;

export const ProjectEvent: Schema.Struct<{ readonly at: Schema.Number; readonly event: Schema.String; readonly unitName: Schema.optional<Schema.String>; readonly payload: Schema.optional<Schema.Unknown>; }> = Schema.Struct({
  at: Schema.Number,
  event: Schema.String,
  unitName: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown),
});
export type ProjectEvent = Schema.Schema.Type<typeof ProjectEvent>;

export const TimerSummary: Schema.Struct<{ readonly name: Schema.String; readonly title: Schema.optional<Schema.String>; readonly onStale: Schema.Literals<readonly ["drop", "deliver"]>; readonly maxAgeMs: Schema.Number; readonly pending: Schema.Number; readonly fired: Schema.Number; }> = Schema.Struct({
  name: Schema.String,
  title: Schema.optional(Schema.String),
  onStale: Schema.Literals(["drop", "deliver"]),
  maxAgeMs: Schema.Number,
  pending: Schema.Number,
  fired: Schema.Number,
});
export type TimerSummary = Schema.Schema.Type<typeof TimerSummary>;

export const WorkflowRunSummary: Schema.Struct<{ readonly id: Schema.String; readonly name: Schema.String; readonly status: Schema.String; readonly startedAt: Schema.optional<Schema.Number>; readonly finishedAt: Schema.optional<Schema.Number>; }> = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.String,
  startedAt: Schema.optional(Schema.Number),
  finishedAt: Schema.optional(Schema.Number),
});
export type WorkflowRunSummary = Schema.Schema.Type<typeof WorkflowRunSummary>;

/**
 * Service-handled metadata API. It is merged with the project API by the
 * artifact client but served on a separate gateway path so the service can
 * answer it without a worker round trip.
 */
export const ArtifactMetadata: RpcGroup.RpcGroup<Rpc.Rpc<"Project", Schema.Void, Schema.Struct<{ readonly id: Schema.String; readonly name: Schema.String; readonly entry: Schema.String; readonly status: Schema.Literals<readonly ["stopped", "running", "needs-consent", "error"]>; readonly generation: Schema.Number; readonly startedAt: Schema.optional<Schema.Number>; readonly lastError: Schema.optional<Schema.Struct<{ readonly message: Schema.String; readonly file: Schema.optional<Schema.String>; readonly line: Schema.optional<Schema.Number>; readonly column: Schema.optional<Schema.Number>; }>>; }>, Schema.Never, never, never> | Rpc.Rpc<"Units", Schema.Void, Schema.$Array<Schema.Struct<{ readonly kind: Schema.String; readonly name: Schema.String; readonly status: Schema.optional<Schema.String>; readonly source: Schema.optional<Schema.Struct<{ readonly file: Schema.String; readonly line: Schema.Number; readonly column: Schema.Number; }>>; }>>, Schema.Never, never, never> | Rpc.Rpc<"Params", Schema.Void, Schema.$Array<Schema.Struct<{ readonly key: Schema.String; readonly type: Schema.Literals<readonly ["string", "number", "boolean", "enum", "strings"]>; readonly title: Schema.optional<Schema.String>; readonly description: Schema.optional<Schema.String>; readonly value: Schema.Unknown; readonly default: Schema.optional<Schema.Unknown>; readonly options: Schema.optional<Schema.$Array<Schema.String>>; readonly optionsSource: Schema.optional<Schema.Struct<{ readonly integration: Schema.String; readonly slot: Schema.String; readonly source: Schema.String; }>>; readonly writable: Schema.Boolean; }>>, Schema.Never, never, never> | Rpc.Rpc<"Logs", Schema.Struct<{ unit: Schema.optional<Schema.String>; kind: Schema.optional<Schema.String>; limit: Schema.optional<Schema.Number>; }>, Stream<Schema.Struct<{ readonly at: Schema.Number; readonly level: Schema.Literals<readonly ["debug", "info", "warning", "error"]>; readonly message: Schema.String; readonly unitName: Schema.optional<Schema.String>; readonly unitKind: Schema.optional<Schema.String>; }>, Schema.Never>, Schema.Never, never, never> | Rpc.Rpc<"Events", Schema.Struct<{ unit: Schema.optional<Schema.String>; kind: Schema.optional<Schema.String>; }>, Stream<Schema.Struct<{ readonly at: Schema.Number; readonly event: Schema.String; readonly unitName: Schema.optional<Schema.String>; readonly payload: Schema.optional<Schema.Unknown>; }>, Schema.Never>, Schema.Never, never, never> | Rpc.Rpc<"EventHistory", Schema.Struct<{ subscription: Schema.String; limit: Schema.optional<Schema.Number>; before: Schema.optional<Schema.String>; }>, Schema.Struct<{ readonly subscription: Schema.String; readonly entries: Schema.$Array<Schema.Struct<{ readonly cursor: Schema.String; readonly receivedAt: Schema.Number; readonly fingerprint: Schema.String; readonly event: Schema.Unknown; }>>; }>, Schema.Never, never, never> | Rpc.Rpc<"Timers", Schema.Void, Schema.$Array<Schema.Struct<{ readonly name: Schema.String; readonly title: Schema.optional<Schema.String>; readonly onStale: Schema.Literals<readonly ["drop", "deliver"]>; readonly maxAgeMs: Schema.Number; readonly pending: Schema.Number; readonly fired: Schema.Number; }>>, Schema.Never, never, never> | Rpc.Rpc<"Workflows", Schema.Void, Schema.$Array<Schema.Struct<{ readonly id: Schema.String; readonly name: Schema.String; readonly status: Schema.String; readonly startedAt: Schema.optional<Schema.Number>; readonly finishedAt: Schema.optional<Schema.Number>; }>>, Schema.Never, never, never> | Rpc.Rpc<"SetParam", Schema.Struct<{ key: Schema.String; value: Schema.Union<readonly [Schema.String, Schema.Number, Schema.Boolean, Schema.$Array<Schema.String>]>; }>, Schema.Void, Schema.Never, never, never> | Rpc.Rpc<"CancelTimer", Schema.Struct<{ name: Schema.String; key: Schema.String; }>, Schema.Boolean, Schema.Never, never, never>> = RpcGroup.make(
  Rpc.make("Project", { success: ProjectInfo }),
  Rpc.make("Units", { success: Schema.Array(Unit) }),
  Rpc.make("Params", { success: Schema.Array(Param) }),
  Rpc.make("Logs", {
    payload: {
      unit: Schema.optional(Schema.String),
      kind: Schema.optional(Schema.String),
      limit: Schema.optional(Schema.Number),
    },
    stream: true,
    success: LogLine,
  }),
  Rpc.make("Events", {
    payload: {
      unit: Schema.optional(Schema.String),
      kind: Schema.optional(Schema.String),
    },
    stream: true,
    success: ProjectEvent,
  }),
  /** Read-only durable history for one subscription, newest first. */
  Rpc.make("EventHistory", {
    payload: {
      subscription: Schema.String,
      limit: Schema.optional(Schema.Number),
      before: Schema.optional(Schema.String),
    },
    success: Schema.Struct({
      subscription: Schema.String,
      entries: Schema.Array(
        Schema.Struct({
          cursor: Schema.String,
          receivedAt: Schema.Number,
          fingerprint: Schema.String,
          event: Schema.Unknown,
        }),
      ),
    }),
  }),
  Rpc.make("Timers", { success: Schema.Array(TimerSummary) }),
  Rpc.make("Workflows", { success: Schema.Array(WorkflowRunSummary) }),
  Rpc.make("SetParam", {
    payload: { key: Schema.String, value: ParamValue },
    success: Schema.Void,
  }),
  Rpc.make("CancelTimer", {
    payload: { name: Schema.String, key: Schema.String },
    success: Schema.Boolean,
  }),
);

export type ArtifactMetadataRpcs = RpcGroup.Rpcs<typeof ArtifactMetadata>;
