import { join } from "node:path";
import type { ResourceDefinition } from "@ballast/core";
import { makeSqliteClient, type SqliteClient } from "@ballast/effect-sqlite";
import { Effect, Schema } from "effect";

export const sqliteDatabaseKind = "sqlite.database";

export const SqliteDatabaseConfigSchema: Schema.Struct<{}> = Schema.Struct({});
export type SqliteDatabaseConfig = Schema.Schema.Type<typeof SqliteDatabaseConfigSchema>;

export class DatabaseDeclarationError extends Error {
  readonly database: string;

  constructor(database: string, message: string) {
    super(`Database "${database}": ${message}`);
    this.name = "DatabaseDeclarationError";
    this.database = database;
  }
}

const DATABASE_NAME = /^[a-zA-Z0-9_-]+$/;

export const validateDatabaseName = (name: string): void => {
  if (name.length === 0) {
    throw new DatabaseDeclarationError(name, "name must be non-empty");
  }
  if (!DATABASE_NAME.test(name)) {
    throw new DatabaseDeclarationError(
      name,
      `name may only contain letters, digits, "_" and "-"`,
    );
  }
};

export const databaseResourceId = (name: string): string => `sqlite:${name}`;

const databaseNameFromId = (id: string): string =>
  id.startsWith("sqlite:") ? id.slice("sqlite:".length) : id;

export const sqliteDatabaseResource: ResourceDefinition<
  SqliteDatabaseConfig,
  SqliteClient
> = {
  kind: sqliteDatabaseKind,
  config: SqliteDatabaseConfigSchema,
  configOptional: true,
  connect: (_config, context) =>
    Effect.gen(function* () {
      const name = databaseNameFromId(context.id);
      return yield* makeSqliteClient({
        filename: join(context.dataDirectory, `${name}.sqlite`),
      });
    }),
};
