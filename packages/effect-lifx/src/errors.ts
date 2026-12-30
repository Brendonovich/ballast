import type { YieldableError } from "effect/Cause";
import * as Schema from "effect/Schema";

interface LifxUnknownBulbFields {
  readonly bulb: string;
  readonly available: ReadonlyArray<string>;
}
const LifxUnknownBulbBase: Schema.Class<LifxUnknownBulbFields, Schema.TaggedStruct<"LifxUnknownBulb", { readonly bulb: Schema.String; readonly available: Schema.$Array<Schema.String>; }>, YieldableError> = Schema.TaggedError<LifxUnknownBulbFields>()(
  "LifxUnknownBulb",
  {
    bulb: Schema.String,
    available: Schema.Array(Schema.String),
  },
);
export class LifxUnknownBulb extends LifxUnknownBulbBase {
  override get message(): string {
    return `Unknown LIFX bulb "${this.bulb}". Configured bulbs: ${this.available.join(", ") || "(none)"}`;
  }
}

interface LifxInvalidRequestFields {
  readonly bulb?: string | undefined;
  readonly field: string;
  readonly reason: string;
}
const LifxInvalidRequestBase: Schema.Class<LifxInvalidRequestFields, Schema.TaggedStruct<"LifxInvalidRequest", { readonly bulb: Schema.optional<Schema.String>; readonly field: Schema.String; readonly reason: Schema.String; }>, YieldableError> = Schema.TaggedError<LifxInvalidRequestFields>()(
  "LifxInvalidRequest",
  {
    bulb: Schema.optional(Schema.String),
    field: Schema.String,
    reason: Schema.String,
  },
);
export class LifxInvalidRequest extends LifxInvalidRequestBase {
  override get message(): string {
    return `Invalid LIFX request${this.bulb === undefined ? "" : ` for "${this.bulb}"`} (${this.field}): ${this.reason}`;
  }
}

interface LifxUnreachableFields {
  readonly bulb: string;
  readonly host: string;
  readonly port: number;
  readonly attempts: number;
  readonly timeoutMs: number;
  readonly operation: string;
}
const LifxUnreachableBase: Schema.Class<LifxUnreachableFields, Schema.TaggedStruct<"LifxUnreachable", { readonly bulb: Schema.String; readonly host: Schema.String; readonly port: Schema.Number; readonly attempts: Schema.Number; readonly timeoutMs: Schema.Number; readonly operation: Schema.String; }>, YieldableError> = Schema.TaggedError<LifxUnreachableFields>()(
  "LifxUnreachable",
  {
    bulb: Schema.String,
    host: Schema.String,
    port: Schema.Number,
    attempts: Schema.Number,
    timeoutMs: Schema.Number,
    operation: Schema.String,
  },
);
export class LifxUnreachable extends LifxUnreachableBase {
  override get message(): string {
    return `LIFX bulb "${this.bulb}" at ${this.host}:${this.port} did not answer ${this.operation} after ${this.attempts} attempt(s) (${this.timeoutMs}ms each)`;
  }
}

interface LifxProtocolErrorFields {
  readonly bulb?: string | undefined;
  readonly host?: string | undefined;
  readonly reason: string;
}
const LifxProtocolErrorBase: Schema.Class<LifxProtocolErrorFields, Schema.TaggedStruct<"LifxProtocolError", { readonly bulb: Schema.optional<Schema.String>; readonly host: Schema.optional<Schema.String>; readonly reason: Schema.String; }>, YieldableError> = Schema.TaggedError<LifxProtocolErrorFields>()(
  "LifxProtocolError",
  {
    bulb: Schema.optional(Schema.String),
    host: Schema.optional(Schema.String),
    reason: Schema.String,
  },
);
export class LifxProtocolError extends LifxProtocolErrorBase {
  override get message(): string {
    const target = this.host === undefined ? "" : ` from ${this.host}`;
    return `Invalid LIFX protocol response${target}: ${this.reason}`;
  }
}

interface LifxUnavailableFields {
  readonly reason: string;
}
const LifxUnavailableBase: Schema.Class<LifxUnavailableFields, Schema.TaggedStruct<"LifxUnavailable", { readonly reason: Schema.String; }>, YieldableError> = Schema.TaggedError<LifxUnavailableFields>()(
  "LifxUnavailable",
  {
    reason: Schema.String,
  },
);
export class LifxUnavailable extends LifxUnavailableBase {
  override get message(): string {
    return `LIFX transport unavailable: ${this.reason}`;
  }
}

interface LifxTransportErrorFields {
  readonly reason: string;
}
const LifxTransportErrorBase: Schema.Class<LifxTransportErrorFields, Schema.TaggedStruct<"LifxTransportError", { readonly reason: Schema.String; }>, YieldableError> = Schema.TaggedError<LifxTransportErrorFields>()(
  "LifxTransportError",
  {
    reason: Schema.String,
  },
);
export class LifxTransportError extends LifxTransportErrorBase {
  override get message(): string {
    return this.reason;
  }
}

export type LifxError =
  | LifxUnknownBulb
  | LifxInvalidRequest
  | LifxUnreachable
  | LifxProtocolError
  | LifxUnavailable;

export type SetOutcome =
  | { readonly status: "applied"; readonly waitedFor: "ack" | "transition" }
  | { readonly status: "superseded" };
