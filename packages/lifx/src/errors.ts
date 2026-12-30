import * as Schema from "effect/Schema";

export class LifxUnknownBulb extends Schema.TaggedError<LifxUnknownBulb>()(
  "LifxUnknownBulb",
  {
    bulb: Schema.String,
    available: Schema.Array(Schema.String),
  },
) {
  override get message() {
    return `Unknown LIFX bulb "${this.bulb}". Configured bulbs: ${this.available.join(", ") || "(none)"}`;
  }
}

export class LifxInvalidRequest extends Schema.TaggedError<LifxInvalidRequest>()(
  "LifxInvalidRequest",
  {
    bulb: Schema.optional(Schema.String),
    field: Schema.String,
    reason: Schema.String,
  },
) {
  override get message() {
    return `Invalid LIFX request${this.bulb === undefined ? "" : ` for "${this.bulb}"`} (${this.field}): ${this.reason}`;
  }
}

export class LifxUnreachable extends Schema.TaggedError<LifxUnreachable>()(
  "LifxUnreachable",
  {
    bulb: Schema.String,
    host: Schema.String,
    port: Schema.Number,
    attempts: Schema.Number,
    timeoutMs: Schema.Number,
    operation: Schema.String,
  },
) {
  override get message() {
    return `LIFX bulb "${this.bulb}" at ${this.host}:${this.port} did not answer ${this.operation} after ${this.attempts} attempt(s) (${this.timeoutMs}ms each)`;
  }
}

export class LifxProtocolError extends Schema.TaggedError<LifxProtocolError>()(
  "LifxProtocolError",
  {
    bulb: Schema.optional(Schema.String),
    host: Schema.optional(Schema.String),
    reason: Schema.String,
  },
) {
  override get message() {
    const target = this.host === undefined ? "" : ` from ${this.host}`;
    return `Invalid LIFX protocol response${target}: ${this.reason}`;
  }
}

export class LifxUnavailable extends Schema.TaggedError<LifxUnavailable>()(
  "LifxUnavailable",
  {
    reason: Schema.String,
  },
) {
  override get message() {
    return `LIFX transport unavailable: ${this.reason}`;
  }
}

export class LifxTransportError extends Schema.TaggedError<LifxTransportError>()(
  "LifxTransportError",
  {
    reason: Schema.String,
  },
) {
  override get message() {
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
