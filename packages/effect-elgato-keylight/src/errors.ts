import type { YieldableError } from "effect/Cause";
import * as Schema from "effect/Schema";

interface KeyLightInvalidRequestFields {
  readonly field: string;
  readonly reason: string;
}
const KeyLightInvalidRequestBase: Schema.Class<
  KeyLightInvalidRequestFields,
  Schema.TaggedStruct<
    "KeyLightInvalidRequest",
    { readonly field: Schema.String; readonly reason: Schema.String }
  >,
  YieldableError
> = Schema.TaggedError<KeyLightInvalidRequestFields>()("KeyLightInvalidRequest", {
  field: Schema.String,
  reason: Schema.String,
});
export class KeyLightInvalidRequest extends KeyLightInvalidRequestBase {
  override get message(): string {
    return `Invalid Key Light request (${this.field}): ${this.reason}`;
  }
}

interface KeyLightUnreachableFields {
  readonly host: string;
  readonly port: number;
  readonly operation: string;
  readonly timeoutMs: number;
  readonly reason: string;
}
const KeyLightUnreachableBase: Schema.Class<
  KeyLightUnreachableFields,
  Schema.TaggedStruct<
    "KeyLightUnreachable",
    {
      readonly host: Schema.String;
      readonly port: Schema.Number;
      readonly operation: Schema.String;
      readonly timeoutMs: Schema.Number;
      readonly reason: Schema.String;
    }
  >,
  YieldableError
> = Schema.TaggedError<KeyLightUnreachableFields>()("KeyLightUnreachable", {
  host: Schema.String,
  port: Schema.Number,
  operation: Schema.String,
  timeoutMs: Schema.Number,
  reason: Schema.String,
});
export class KeyLightUnreachable extends KeyLightUnreachableBase {
  override get message(): string {
    return `Key Light at ${this.host}:${this.port} did not answer ${this.operation}: ${this.reason}`;
  }
}

interface KeyLightHttpErrorFields {
  readonly host: string;
  readonly port: number;
  readonly operation: string;
  readonly status: number;
  readonly body: string;
}
const KeyLightHttpErrorBase: Schema.Class<
  KeyLightHttpErrorFields,
  Schema.TaggedStruct<
    "KeyLightHttpError",
    {
      readonly host: Schema.String;
      readonly port: Schema.Number;
      readonly operation: Schema.String;
      readonly status: Schema.Number;
      readonly body: Schema.String;
    }
  >,
  YieldableError
> = Schema.TaggedError<KeyLightHttpErrorFields>()("KeyLightHttpError", {
  host: Schema.String,
  port: Schema.Number,
  operation: Schema.String,
  status: Schema.Number,
  body: Schema.String,
});
export class KeyLightHttpError extends KeyLightHttpErrorBase {
  override get message(): string {
    const detail = this.body.trim().length > 0 ? `: ${this.body.trim()}` : "";
    return `Key Light at ${this.host}:${this.port} returned HTTP ${this.status} for ${this.operation}${detail}`;
  }
}

interface KeyLightInvalidResponseFields {
  readonly host: string;
  readonly port: number;
  readonly operation: string;
  readonly reason: string;
}
const KeyLightInvalidResponseBase: Schema.Class<
  KeyLightInvalidResponseFields,
  Schema.TaggedStruct<
    "KeyLightInvalidResponse",
    {
      readonly host: Schema.String;
      readonly port: Schema.Number;
      readonly operation: Schema.String;
      readonly reason: Schema.String;
    }
  >,
  YieldableError
> = Schema.TaggedError<KeyLightInvalidResponseFields>()("KeyLightInvalidResponse", {
  host: Schema.String,
  port: Schema.Number,
  operation: Schema.String,
  reason: Schema.String,
});
export class KeyLightInvalidResponse extends KeyLightInvalidResponseBase {
  override get message(): string {
    return `Invalid Key Light response from ${this.host}:${this.port} for ${this.operation}: ${this.reason}`;
  }
}

export type KeyLightError =
  | KeyLightInvalidRequest
  | KeyLightUnreachable
  | KeyLightHttpError
  | KeyLightInvalidResponse;
