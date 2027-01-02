import { resourceRuntimeKey, Runtime, ScriptHost } from "@ballast/core";
import type { SqliteClient } from "@ballast/effect-sqlite";
import { Effect } from "effect";
import type * as Client from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  databaseResourceId,
  sqliteDatabaseKind,
  sqliteDatabaseResource,
  validateDatabaseName,
} from "./resource.ts";

export * from "@ballast/effect-sqlite";
export { sqlitePackage } from "./catalog.ts";
export {
  DatabaseDeclarationError,
  databaseResourceId,
  sqliteDatabaseKind,
  sqliteDatabaseResource,
  SqliteDatabaseConfigSchema,
  validateDatabaseName,
  type SqliteDatabaseConfig,
} from "./resource.ts";

/** A declared local SQLite database. Every method is runtime-only; plan only records the resource. */
export interface DatabaseHandle {
  readonly id: string;
  readonly name: string;
  readonly kind: typeof sqliteDatabaseKind;
  /** Runtime-only effect that resolves the plain effect/sql SqlClient. */
  readonly handle: Effect.Effect<Client.SqlClient, SqlError, Runtime>;
}

/**
 * Declare a named local SQLite database. Declaration is init-safe; `handle`
 * is only available in the returned runtime program or handlers.
 */
export const Database = (
  name: string,
): Effect.Effect<DatabaseHandle, never, ScriptHost> =>
  Effect.gen(function* () {
    validateDatabaseName(name);
    const host = yield* ScriptHost;
    const id = databaseResourceId(name);
    yield* host.declare({ kind: sqliteDatabaseKind, id }, sqliteDatabaseResource);
    const handle = Runtime.pipe(
      Effect.flatMap((runtime) =>
        runtime.get(resourceRuntimeKey<SqliteClient>(id)),
      ),
      Effect.flatten,
    );
    return {
      id,
      name,
      kind: sqliteDatabaseKind,
      handle,
    };
  });
