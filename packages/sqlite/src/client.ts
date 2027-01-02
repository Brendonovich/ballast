import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Deferred, Effect, Exit, Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import type * as Client from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

export interface SqliteClientOptions {
  readonly filename: string;
}

/** A lazily opened, shared SQLite client tied to the surrounding scope. */
export type SqliteClient = Effect.Effect<Client.SqlClient, SqlError>;

/**
 * Create a lazy SQLite client. The file and its parent directory are created
 * only when the returned client effect is first executed. Closing the
 * surrounding scope closes the connection.
 */
export const makeSqliteClient = (
  options: SqliteClientOptions,
): Effect.Effect<SqliteClient, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    let pending: Deferred.Deferred<Client.SqlClient, SqlError> | undefined;

    const open = (): Effect.Effect<Client.SqlClient, SqlError> =>
      Effect.suspend(() => {
        if (pending !== undefined) return Deferred.await(pending);

        const deferred = Deferred.makeUnsafe<Client.SqlClient, SqlError>();
        pending = deferred;
        return Effect.sync(() => {
          const directory = dirname(options.filename);
          if (directory.length > 0 && directory !== ".") {
            mkdirSync(directory, { recursive: true, mode: 0o700 });
          }
        }).pipe(
          Effect.andThen(SqliteClient.make({ filename: options.filename })),
          Effect.provideService(Scope.Scope, scope),
          Effect.provide(Reactivity.layer),
          Effect.onExit((exit) => {
            if (Exit.isFailure(exit)) pending = undefined;
            return Deferred.done(deferred, exit);
          }),
        );
      });

    return open();
  });
