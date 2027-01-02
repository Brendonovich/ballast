import type { YieldableError } from "effect/Cause";
import * as Schema from "effect/Schema";

interface CastUnreachableFields {
  readonly host: string;
  readonly port: number;
  readonly operation: string;
  readonly reason: string;
}
const CastUnreachableBase: Schema.Class<
  CastUnreachableFields,
  Schema.TaggedStruct<
    "CastUnreachable",
    {
      readonly host: Schema.String;
      readonly port: Schema.Number;
      readonly operation: Schema.String;
      readonly reason: Schema.String;
    }
  >,
  YieldableError
> = Schema.TaggedError<CastUnreachableFields>()("CastUnreachable", {
  host: Schema.String,
  port: Schema.Number,
  operation: Schema.String,
  reason: Schema.String,
});
export class CastUnreachable extends CastUnreachableBase {
  override get message(): string {
    return `Google Cast device at ${this.host}:${this.port} did not answer ${this.operation}: ${this.reason}`;
  }
}

interface CastProtocolErrorFields {
  readonly host: string;
  readonly port: number;
  readonly reason: string;
}
const CastProtocolErrorBase: Schema.Class<
  CastProtocolErrorFields,
  Schema.TaggedStruct<
    "CastProtocolError",
    {
      readonly host: Schema.String;
      readonly port: Schema.Number;
      readonly reason: Schema.String;
    }
  >,
  YieldableError
> = Schema.TaggedError<CastProtocolErrorFields>()("CastProtocolError", {
  host: Schema.String,
  port: Schema.Number,
  reason: Schema.String,
});
export class CastProtocolError extends CastProtocolErrorBase {
  override get message(): string {
    return `Invalid Google Cast protocol message from ${this.host}:${this.port}: ${this.reason}`;
  }
}

interface CastInvalidResponseFields {
  readonly host: string;
  readonly port: number;
  readonly operation: string;
  readonly reason: string;
}
const CastInvalidResponseBase: Schema.Class<
  CastInvalidResponseFields,
  Schema.TaggedStruct<
    "CastInvalidResponse",
    {
      readonly host: Schema.String;
      readonly port: Schema.Number;
      readonly operation: Schema.String;
      readonly reason: Schema.String;
    }
  >,
  YieldableError
> = Schema.TaggedError<CastInvalidResponseFields>()("CastInvalidResponse", {
  host: Schema.String,
  port: Schema.Number,
  operation: Schema.String,
  reason: Schema.String,
});
export class CastInvalidResponse extends CastInvalidResponseBase {
  override get message(): string {
    return `Invalid Google Cast response from ${this.host}:${this.port} for ${this.operation}: ${this.reason}`;
  }
}

export type CastError = CastUnreachable | CastProtocolError | CastInvalidResponse;
