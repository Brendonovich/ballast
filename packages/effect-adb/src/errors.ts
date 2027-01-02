import type { YieldableError } from "effect/Cause";
import * as Schema from "effect/Schema";

interface AdbUnavailableFields {
  readonly reason: string;
}
const AdbUnavailableBase: Schema.Class<
  AdbUnavailableFields,
  Schema.TaggedStruct<"AdbUnavailable", { readonly reason: Schema.String }>,
  YieldableError
> = Schema.TaggedError<AdbUnavailableFields>()("AdbUnavailable", {
  reason: Schema.String,
});
export class AdbUnavailable extends AdbUnavailableBase {
  override get message(): string {
    return `ADB unavailable: ${this.reason}`;
  }
}

interface AdbUnreachableFields {
  readonly serial: string;
  readonly operation: string;
  readonly reason: string;
}
const AdbUnreachableBase: Schema.Class<
  AdbUnreachableFields,
  Schema.TaggedStruct<
    "AdbUnreachable",
    {
      readonly serial: Schema.String;
      readonly operation: Schema.String;
      readonly reason: Schema.String;
    }
  >,
  YieldableError
> = Schema.TaggedError<AdbUnreachableFields>()("AdbUnreachable", {
  serial: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
});
export class AdbUnreachable extends AdbUnreachableBase {
  override get message(): string {
    return `ADB device "${this.serial}" is unreachable during ${this.operation}: ${this.reason}`;
  }
}

interface AdbTimeoutFields {
  readonly serial: string;
  readonly operation: string;
  readonly timeoutMs: number;
}
const AdbTimeoutBase: Schema.Class<
  AdbTimeoutFields,
  Schema.TaggedStruct<
    "AdbTimeout",
    {
      readonly serial: Schema.String;
      readonly operation: Schema.String;
      readonly timeoutMs: Schema.Number;
    }
  >,
  YieldableError
> = Schema.TaggedError<AdbTimeoutFields>()("AdbTimeout", {
  serial: Schema.String,
  operation: Schema.String,
  timeoutMs: Schema.Number,
});
export class AdbTimeout extends AdbTimeoutBase {
  override get message(): string {
    return `ADB device "${this.serial}" timed out after ${this.timeoutMs}ms during ${this.operation}`;
  }
}

interface AdbCommandFailedFields {
  readonly serial: string;
  readonly operation: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}
const AdbCommandFailedBase: Schema.Class<
  AdbCommandFailedFields,
  Schema.TaggedStruct<
    "AdbCommandFailed",
    {
      readonly serial: Schema.String;
      readonly operation: Schema.String;
      readonly exitCode: Schema.Number;
      readonly stdout: Schema.String;
      readonly stderr: Schema.String;
    }
  >,
  YieldableError
> = Schema.TaggedError<AdbCommandFailedFields>()("AdbCommandFailed", {
  serial: Schema.String,
  operation: Schema.String,
  exitCode: Schema.Number,
  stdout: Schema.String,
  stderr: Schema.String,
});
export class AdbCommandFailed extends AdbCommandFailedBase {
  override get message(): string {
    const detail = (this.stderr.trim() || this.stdout.trim()).slice(0, 500);
    const suffix = detail.length > 0 ? `: ${detail}` : "";
    return `ADB command for "${this.serial}" failed during ${this.operation} (exit ${this.exitCode})${suffix}`;
  }
}

export type AdbError =
  | AdbUnavailable
  | AdbUnreachable
  | AdbTimeout
  | AdbCommandFailed;
