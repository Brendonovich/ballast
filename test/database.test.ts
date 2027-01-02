import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect } from "effect";
import { planScript, runScript } from "@ballast/core";

const root = resolve(import.meta.dirname, "..");
const fixture = resolve(import.meta.dirname, "database.fixture.ts");

// Mirrors core's resource data-directory encoding for the declared database resource.
const databaseFile = (projectRoot: string): string =>
  join(projectRoot, ".ballast", "resources", "sqlite%3Amain", "main.sqlite");

const withProject = async (body: (projectRoot: string) => Promise<void>): Promise<void> => {
  const parent = mkdtempSync(resolve(root, ".database-test-"));
  const project = resolve(parent, "project");
  mkdirSync(project, { recursive: true });
  copyFileSync(fixture, join(project, "index.ts"));
  try {
    await body(project);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
};

const runFixture = (scriptPath: string): Promise<void> =>
  Effect.runPromise(
    runScript(scriptPath, [], {}).pipe(Effect.provide(NodePath.layer)),
  );

const readValues = (file: string): ReadonlyArray<string> => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT value FROM entries ORDER BY id")
      .all()
      .map((row) => String((row as { readonly value: unknown }).value));
  } finally {
    db.close();
  }
};

test("plan records the declared database resource without creating files", async () => {
  await withProject(async (project) => {
    const scriptPath = join(project, "index.ts");
    const manifest = await Effect.runPromise(
      planScript(scriptPath, []).pipe(Effect.provide(NodePath.layer)),
    );
    const database = manifest.declarations.find((item) => item.kind === "sqlite.database");
    assert.equal(database?.id, "sqlite:main");
    assert.equal(database?.configOptional, true);
    assert.equal(existsSync(join(project, ".ballast")), false);
  });
});

test("runScript persists SQLite rows across runs", async () => {
  await withProject(async (project) => {
    const scriptPath = join(project, "index.ts");
    await runFixture(scriptPath);
    const file = databaseFile(project);
    assert.deepEqual(readValues(file), ["from-script"]);

    await runFixture(scriptPath);
    assert.deepEqual(readValues(file), ["from-script", "from-script"]);
  });
});

test("invalid database names are rejected during planning", async () => {
  const parent = mkdtempSync(resolve(root, ".database-test-"));
  try {
    const scriptPath = join(parent, "index.ts");
    writeFileSync(
      scriptPath,
      [
        'import * as Ballast from "@ballast/core";',
        'import * as Sqlite from "@ballast/sqlite";',
        'import { Effect } from "effect";',
        "export default Ballast.script(function* () {",
        '  yield* Sqlite.Database("bad name");',
        "  return Effect.void;",
        "});",
      ].join("\n"),
    );
    await assert.rejects(
      () =>
        Effect.runPromise(
          planScript(scriptPath, []).pipe(Effect.provide(NodePath.layer)),
        ),
      /name may only contain letters, digits, "_" and "-"/,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
