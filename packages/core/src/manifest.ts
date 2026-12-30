import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const SourceLocationSchema = Schema.Struct({
  file: Schema.String,
  line: Schema.Number,
  column: Schema.Number,
});
export type SourceLocation = Schema.Schema.Type<typeof SourceLocationSchema>;

/** A browser artifact declared in init. The entry is project-relative. */
export const ArtifactManifestSchema = Schema.Struct({
  name: Schema.String,
  entry: Schema.String,
  source: Schema.optional(SourceLocationSchema),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  transparent: Schema.optional(Schema.Boolean),
});
export type ArtifactManifest = Schema.Schema.Type<typeof ArtifactManifestSchema>;

export const ApiProcedureManifestSchema = Schema.Struct({
  name: Schema.String,
  /** True for an Effect RPC streaming success schema. */
  stream: Schema.Boolean,
  payloadSchema: Schema.Unknown,
  successSchema: Schema.Unknown,
  errorSchema: Schema.Unknown,
});
export type ApiProcedureManifest = Schema.Schema.Type<typeof ApiProcedureManifestSchema>;

/** One project API group. v1 allows one group per project. */
export const ApiManifestSchema = Schema.Struct({
  source: Schema.optional(SourceLocationSchema),
  procedures: Schema.Array(ApiProcedureManifestSchema),
});
export type ApiManifest = Schema.Schema.Type<typeof ApiManifestSchema>;

export const StoreKindSchema = Schema.Literals(["counter"]);
export type StoreKind = Schema.Schema.Type<typeof StoreKindSchema>;

export const StoreManifestSchema = Schema.Struct({
  name: Schema.String,
  kind: StoreKindSchema,
  source: Schema.optional(SourceLocationSchema),
  /** Counter initial value. */
  initial: Schema.optional(Schema.Number),
});
export type StoreManifest = Schema.Schema.Type<typeof StoreManifestSchema>;

export const UnresolvedManifestSchema = Schema.Struct({
  path: Schema.String,
  reason: Schema.String,
});
export type UnresolvedManifest = Schema.Schema.Type<typeof UnresolvedManifestSchema>;

export const ManifestSchema = Schema.Struct({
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
