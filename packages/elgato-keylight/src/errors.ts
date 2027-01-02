import * as Schema from "effect/Schema";

export class KeyLightInvalidRequest extends Schema.TaggedError<KeyLightInvalidRequest>()(
  "KeyLightInvalidRequest",
  {
    field: Schema.String,
    reason: Schema.String,
  },
) {
  override get message() {
    return `Invalid Key Light request (${this.field}): ${this.reason}`;
  }
}

export class KeyLightUnreachable extends Schema.TaggedError<KeyLightUnreachable>()(
  "KeyLightUnreachable",
  {
    host: Schema.String,
    port: Schema.Number,
    operation: Schema.String,
    timeoutMs: Schema.Number,
    reason: Schema.String,
  },
) {
  override get message() {
    return `Key Light at ${this.host}:${this.port} did not answer ${this.operation}: ${this.reason}`;
  }
}

export class KeyLightHttpError extends Schema.TaggedError<KeyLightHttpError>()(
  "KeyLightHttpError",
  {
    host: Schema.String,
    port: Schema.Number,
    operation: Schema.String,
    status: Schema.Number,
    body: Schema.String,
  },
) {
  override get message() {
    const detail = this.body.trim().length > 0 ? `: ${this.body.trim()}` : "";
    return `Key Light at ${this.host}:${this.port} returned HTTP ${this.status} for ${this.operation}${detail}`;
  }
}

export class KeyLightInvalidResponse extends Schema.TaggedError<KeyLightInvalidResponse>()(
  "KeyLightInvalidResponse",
  {
    host: Schema.String,
    port: Schema.Number,
    operation: Schema.String,
    reason: Schema.String,
  },
) {
  override get message() {
    return `Invalid Key Light response from ${this.host}:${this.port} for ${this.operation}: ${this.reason}`;
  }
}

export type KeyLightError =
  | KeyLightInvalidRequest
  | KeyLightUnreachable
  | KeyLightHttpError
  | KeyLightInvalidResponse;
