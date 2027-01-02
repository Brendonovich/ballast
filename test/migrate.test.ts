import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  findMigrationsDirectory,
  guideForVersion,
  listMigrationGuides,
  loadMigrationCatalog,
  migrationGuideVersion,
  minorVersion,
  resolveMigrationGuideName,
} from "../packages/cli/src/migrations.ts";

const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "packages/cli/src/cli.ts");
const sourceDir = resolve(root, "packages/cli/src");

const runCli = (args: readonly string[]) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
  });

const withTempDir = (run: (directory: string) => void) => {
  const directory = mkdtempSync(join(tmpdir(), "ballast-migrate-test-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("minorVersion extracts major.minor from release and prerelease versions", () => {
  assert.equal(minorVersion("0.3.0"), "0.3");
  assert.equal(minorVersion("0.4.0-dev.1"), "0.4");
  assert.equal(minorVersion("v0.3.0"), "0.3");
  assert.equal(minorVersion("1.2"), "1.2");
  assert.equal(minorVersion("not-a-version"), undefined);
  assert.equal(minorVersion(""), undefined);
});

test("migrationGuideVersion parses versioned guide filenames", () => {
  assert.equal(migrationGuideVersion("MIGRATION-0.3.md"), "0.3");
  assert.equal(migrationGuideVersion("MIGRATION-0.3.0.md"), "0.3.0");
  assert.equal(migrationGuideVersion("MIGRATION.md"), undefined);
});

test("resolveMigrationGuideName prefers exact guide then minor fallback", () => {
  const guides = ["MIGRATION-0.2.md", "MIGRATION-0.3.0.md", "MIGRATION-0.3.md", "MIGRATION-0.4.md"];
  assert.equal(resolveMigrationGuideName("0.3.0", guides), "MIGRATION-0.3.0.md");
  assert.equal(resolveMigrationGuideName("0.2.1", guides), "MIGRATION-0.2.md");
  assert.equal(resolveMigrationGuideName("0.4.0-dev.1", guides), "MIGRATION-0.4.md");
  assert.equal(resolveMigrationGuideName("v0.3.0", guides), "MIGRATION-0.3.0.md");
  assert.equal(resolveMigrationGuideName("0.9.0", guides), undefined);
  assert.equal(resolveMigrationGuideName("invalid", guides), undefined);
  assert.equal(resolveMigrationGuideName("", guides), undefined);
});

test("listMigrationGuides returns sorted migration files only", () => {
  withTempDir((directory) => {
    writeFileSync(join(directory, "MIGRATION.md"), "# general\n");
    writeFileSync(join(directory, "MIGRATION-0.3.md"), "# 0.3\n");
    writeFileSync(join(directory, "MIGRATION-0.2.md"), "# 0.2\n");
    writeFileSync(join(directory, "README.md"), "# readme\n");
    writeFileSync(join(directory, "MIGRATION-0.3.txt"), "nope\n");
    assert.deepEqual(listMigrationGuides(directory), [
      "MIGRATION-0.2.md",
      "MIGRATION-0.3.md",
      "MIGRATION.md",
    ]);
    assert.deepEqual(listMigrationGuides(join(directory, "missing")), []);
  });
});

test("loadMigrationCatalog finds bundled migrations directory", () => {
  withTempDir((directory) => {
    const bundleDir = join(directory, "bundle");
    const migrations = join(bundleDir, "migrations");
    mkdirSync(migrations, { recursive: true });
    writeFileSync(join(migrations, "MIGRATION.md"), "# general\n");
    writeFileSync(join(migrations, "MIGRATION-0.3.md"), "# migrate 0.3\n");
    const catalog = loadMigrationCatalog(bundleDir);
    assert.equal(catalog.directory, migrations);
    assert.deepEqual(catalog.guides, ["MIGRATION-0.3.md", "MIGRATION.md"]);
    const guide = guideForVersion(catalog, "0.3.0");
    assert.equal(guide?.file, "MIGRATION-0.3.md");
    assert.equal(guide?.content, "# migrate 0.3\n");
  });
});

test("loadMigrationCatalog finds repository root guides from the source tree", () => {
  withTempDir((directory) => {
    const moduleDir = join(directory, "packages", "cli", "src");
    mkdirSync(moduleDir, { recursive: true });
    writeFileSync(join(directory, "MIGRATION-0.5.md"), "# migrate 0.5\n");
    const catalog = loadMigrationCatalog(moduleDir);
    assert.equal(catalog.directory, directory);
    assert.deepEqual(catalog.guides, ["MIGRATION-0.5.md"]);
    assert.equal(guideForVersion(catalog, "0.5.2")?.content, "# migrate 0.5\n");
  });
});

test("findMigrationsDirectory returns undefined when no guides exist", () => {
  withTempDir((directory) => {
    const moduleDir = join(directory, "packages", "cli", "src");
    mkdirSync(moduleDir, { recursive: true });
    assert.equal(findMigrationsDirectory(moduleDir), undefined);
    const catalog = loadMigrationCatalog(moduleDir);
    assert.equal(catalog.directory, undefined);
    assert.deepEqual(catalog.guides, []);
    assert.equal(guideForVersion(catalog, "0.3.0"), undefined);
  });
});

test("loadMigrationCatalog finds the repository guides at runtime source path", () => {
  const catalog = loadMigrationCatalog(sourceDir);
  assert.equal(catalog.directory, root);
  assert.ok(catalog.guides.includes("MIGRATION.md"));
  assert.ok(catalog.guides.includes("MIGRATION-0.3.md"));
});

test("CLI migrate --list prints bundled guide filenames", () => {
  const result = runCli(["migrate", "--list"]);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 0, output);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.ok(lines.includes("MIGRATION.md"), output);
  assert.ok(lines.includes("MIGRATION-0.3.md"), output);
});

test("CLI migrate prints the guide for the current CLI version", () => {
  const result = runCli(["migrate"]);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 0, output);
  const version = readFileSync(resolve(root, "VERSION"), "utf8").trim();
  const guide = readFileSync(resolve(root, `MIGRATION-${minorVersion(version)}.md`), "utf8");
  assert.ok(result.stdout.includes(guide.split("\n")[0] ?? ""), output);
});

test("CLI migrate --version prints the matching guide", () => {
  const result = runCli(["migrate", "--version", "0.3.0"]);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.match(output, /Migrating from Ballast 2 0\.2\.0 to 0\.3\.0/);
  assert.match(output, /Upgrade checklist/);
});

test("CLI migrate reports missing guides with available options", () => {
  const result = runCli(["migrate", "--version", "9.9.9"]);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.match(output, /No migration guide for Ballast 9\.9\.9/);
  assert.match(output, /Available guides: .*MIGRATION-0\.3\.md/);
  assert.match(output, /ballast migrate --list/);
});

test("CLI --version prints the injected repository version", () => {
  const result = runCli(["--version"]);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 0, output);
  const version = readFileSync(resolve(root, "VERSION"), "utf8").trim();
  assert.ok(output.includes(version), output);
});
