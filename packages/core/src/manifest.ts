import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const SourceLocationSchema: Schema.Struct<{ readonly file: Schema.String; readonly line: Schema.Number; readonly column: Schema.Number; }> = Schema.Struct({
  file: Schema.String,
  line: Schema.Number,
  column: Schema.Number,
});
export type SourceLocation = Schema.Schema.Type<typeof SourceLocationSchema>;

/** A browser artifact declared in init. The entry is project-relative. */
export const ArtifactManifestSchema: Schema.Struct<{ readonly name: Schema.String; readonly entry: Schema.String; readonly source: Schema.optional<Schema.Struct<{ readonly file: Schema.String; readonly line: Schema.Number; readonly column: Schema.Number; }>>; readonly title: Schema.optional<Schema.String>; readonly description: Schema.optional<Schema.String>; readonly transparent: Schema.optional<Schema.Boolean>; }> = Schema.Struct({
  name: Schema.String,
  entry: Schema.String,
  source: Schema.optional(SourceLocationSchema),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  transparent: Schema.optional(Schema.Boolean),
});
export type ArtifactManifest = Schema.Schema.Type<typeof ArtifactManifestSchema>;

export const ApiProcedureManifestSchema: Schema.Struct<{ readonly name: Schema.String; readonly stream: Schema.Boolean; readonly payloadSchema: Schema.Unknown; readonly successSchema: Schema.Unknown; readonly errorSchema: Schema.Unknown; }> = Schema.Struct({
  name: Schema.String,
  /** True for an Effect RPC streaming success schema. */
  stream: Schema.Boolean,
  payloadSchema: Schema.Unknown,
  successSchema: Schema.Unknown,
  errorSchema: Schema.Unknown,
});
export type ApiProcedureManifest = Schema.Schema.Type<typeof ApiProcedureManifestSchema>;

/** One project API group. v1 allows one group per project. */
export const ApiManifestSchema: Schema.Struct<{ readonly source: Schema.optional<Schema.Struct<{ readonly file: Schema.String; readonly line: Schema.Number; readonly column: Schema.Number; }>>; readonly procedures: Schema.$Array<Schema.Struct<{ readonly name: Schema.String; readonly stream: Schema.Boolean; readonly payloadSchema: Schema.Unknown; readonly successSchema: Schema.Unknown; readonly errorSchema: Schema.Unknown; }>>; }> = Schema.Struct({
  source: Schema.optional(SourceLocationSchema),
  procedures: Schema.Array(ApiProcedureManifestSchema),
});
export type ApiManifest = Schema.Schema.Type<typeof ApiManifestSchema>;

export const StoreKindSchema: Schema.Literals<readonly ["counter"]> = Schema.Literals(["counter"]);
export type StoreKind = Schema.Schema.Type<typeof StoreKindSchema>;

export const StoreManifestSchema: Schema.Struct<{ readonly name: Schema.String; readonly kind: Schema.Literals<readonly ["counter"]>; readonly source: Schema.optional<Schema.Struct<{ readonly file: Schema.String; readonly line: Schema.Number; readonly column: Schema.Number; }>>; readonly initial: Schema.optional<Schema.Number>; }> = Schema.Struct({
  name: Schema.String,
  kind: StoreKindSchema,
  source: Schema.optional(SourceLocationSchema),
  /** Counter initial value. */
  initial: Schema.optional(Schema.Number),
});
export type StoreManifest = Schema.Schema.Type<typeof StoreManifestSchema>;

export const UnresolvedManifestSchema: Schema.Struct<{ readonly path: Schema.String; readonly reason: Schema.String; }> = Schema.Struct({
  path: Schema.String,
  reason: Schema.String,
});
export type UnresolvedManifest = Schema.Schema.Type<typeof UnresolvedManifestSchema>;

export const ManifestSchema: Schema.Struct<{ readonly declarations: Schema.$Array<Schema.Struct<{ readonly id: Schema.String; readonly kind: Schema.String; readonly configSchema: Schema.Unknown; readonly requirements: Schema.$Array<Schema.Unknown>; readonly configOptional: Schema.optional<Schema.Boolean>; }>>; readonly configSchema: Schema.Unknown; readonly artifacts: Schema.withDecodingDefault<Schema.$Array<Schema.Struct<{ readonly name: Schema.String; readonly entry: Schema.String; readonly source: Schema.optional<Schema.Struct<{ readonly file: Schema.String; readonly line: Schema.Number; readonly column: Schema.Number; }>>; readonly title: Schema.optional<Schema.String>; readonly description: Schema.optional<Schema.String>; readonly transparent: Schema.optional<Schema.Boolean>; }>>, never>; readonly api: Schema.optional<Schema.Struct<{ readonly source: Schema.optional<Schema.Struct<{ readonly file: Schema.String; readonly line: Schema.Number; readonly column: Schema.Number; }>>; readonly procedures: Schema.$Array<Schema.Struct<{ readonly name: Schema.String; readonly stream: Schema.Boolean; readonly payloadSchema: Schema.Unknown; readonly successSchema: Schema.Unknown; readonly errorSchema: Schema.Unknown; }>>; }>>; readonly stores: Schema.withDecodingDefault<Schema.$Array<Schema.Struct<{ readonly name: Schema.String; readonly kind: Schema.Literals<readonly ["counter"]>; readonly source: Schema.optional<Schema.Struct<{ readonly file: Schema.String; readonly line: Schema.Number; readonly column: Schema.Number; }>>; readonly initial: Schema.optional<Schema.Number>; }>>, never>; readonly unresolved: Schema.withDecodingDefault<Schema.$Array<Schema.Struct<{ readonly path: Schema.String; readonly reason: Schema.String; }>>, never>; }> = Schema.Struct({
  declarations: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      configSchema: Schema.Unknown,
      requirements: Schema.Array(Schema.Unknown),
      configOptional: Schema.optional(Schema.Boolean),
    }),
  ),
  configSchema: Schema.Unknown,
  artifacts: Schema.Array(ArtifactManifestSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  api: Schema.optional(ApiManifestSchema),
  stores: Schema.Array(StoreManifestSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  unresolved: Schema.Array(UnresolvedManifestSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type Manifest = Schema.Schema.Type<typeof ManifestSchema>;

export const artifactManifestKey = (artifact: ArtifactManifest): string => artifact.name;
export const storeManifestKey = (store: StoreManifest): string => store.name;
