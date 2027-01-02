import type { YieldableError } from "effect/Cause";
import * as Schema from "effect/Schema";

interface ZigbeeConfigErrorFields {
  readonly field: string;
  readonly reason: string;
}
const ZigbeeConfigErrorBase: Schema.Class<
  ZigbeeConfigErrorFields,
  Schema.TaggedStruct<
    "ZigbeeConfigError",
    { readonly field: Schema.String; readonly reason: Schema.String }
  >,
  YieldableError
> = Schema.TaggedError<ZigbeeConfigErrorFields>()("ZigbeeConfigError", {
  field: Schema.String,
  reason: Schema.String,
});
export class ZigbeeConfigError extends ZigbeeConfigErrorBase {
  override get message(): string {
    return `Invalid Zigbee config "${this.field}": ${this.reason}`;
  }
}

interface ZigbeeUnavailableFields {
  readonly reason: string;
}
const ZigbeeUnavailableBase: Schema.Class<
  ZigbeeUnavailableFields,
  Schema.TaggedStruct<"ZigbeeUnavailable", { readonly reason: Schema.String }>,
  YieldableError
> = Schema.TaggedError<ZigbeeUnavailableFields>()("ZigbeeUnavailable", {
  reason: Schema.String,
});
export class ZigbeeUnavailable extends ZigbeeUnavailableBase {
  override get message(): string {
    return `Zigbee network unavailable: ${this.reason}`;
  }
}

interface ZigbeeCommandFailedFields {
  readonly operation: string;
  readonly reason: string;
}
const ZigbeeCommandFailedBase: Schema.Class<
  ZigbeeCommandFailedFields,
  Schema.TaggedStruct<
    "ZigbeeCommandFailed",
    { readonly operation: Schema.String; readonly reason: Schema.String }
  >,
  YieldableError
> = Schema.TaggedError<ZigbeeCommandFailedFields>()("ZigbeeCommandFailed", {
  operation: Schema.String,
  reason: Schema.String,
});
export class ZigbeeCommandFailed extends ZigbeeCommandFailedBase {
  override get message(): string {
    return `Zigbee ${this.operation} failed: ${this.reason}`;
  }
}

export type ZigbeeError = ZigbeeConfigError | ZigbeeUnavailable | ZigbeeCommandFailed;
