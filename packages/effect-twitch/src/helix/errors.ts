import type { YieldableError } from "effect/Cause";
import * as Schema from "effect/Schema";

/**
 * Twitch Helix failure. `status` and `code` are present when Twitch answered;
 * `transient` marks transport errors and retryable statuses.
 */
interface HelixErrorFields {
  readonly reason: string;
  readonly status?: number | undefined;
  readonly code?: string | undefined;
  readonly transient?: boolean | undefined;
  readonly rateLimit?: number | undefined;
  readonly rateLimitRemaining?: number | undefined;
  readonly rateLimitReset?: number | undefined;
}
const HelixErrorBase: Schema.Class<HelixErrorFields, Schema.TaggedStruct<"HelixError", { readonly reason: Schema.String; readonly status: Schema.optional<Schema.Number>; readonly code: Schema.optional<Schema.String>; readonly transient: Schema.optional<Schema.Boolean>; readonly rateLimit: Schema.optional<Schema.Number>; readonly rateLimitRemaining: Schema.optional<Schema.Number>; readonly rateLimitReset: Schema.optional<Schema.Number>; }>, YieldableError> = Schema.TaggedError<HelixErrorFields>()("HelixError", {
  reason: Schema.String,
  status: Schema.optional(Schema.Number),
  code: Schema.optional(Schema.String),
  transient: Schema.optional(Schema.Boolean),
  rateLimit: Schema.optional(Schema.Number),
  rateLimitRemaining: Schema.optional(Schema.Number),
  rateLimitReset: Schema.optional(Schema.Number),
});
export class HelixError extends HelixErrorBase {
  override get message(): string {
    return this.reason;
  }
}

export const isTransientStatus = (status: number): boolean =>
  status === 408 || status === 429 || (status >= 500 && status < 600);
