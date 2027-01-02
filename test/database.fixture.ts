import * as Ballast from "@ballast/core";
import * as Sqlite from "@ballast/sqlite";
import { Effect } from "effect";

export default Ballast.script(function* () {
  const db = yield* Sqlite.Database("main");

  return Effect.gen(function* () {
    const sql = yield* db.handle;
    yield* sql`CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)`;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO entries (value) VALUES (${"from-script"})`;
      }),
    );
    const rows = yield* sql`SELECT value FROM entries ORDER BY id`;
    yield* Effect.log(`database entries: ${rows.length}`);
  });
});
