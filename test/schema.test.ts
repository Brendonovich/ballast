import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "packages/cli/src/cli.ts");

test("schema writes the generated config schema under .ballast", () => {
  const directory = mkdtempSync(join(tmpdir(), "ballast-schema-test-"));
  try {
    const configPath = join(directory, "ballast.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ $schema: "./old.json", main: { url: "ws://localhost:4455" } }),
    );
    const result = spawnSync(
      process.execPath,
      [cli, "schema", "examples/obs/index.ts", configPath],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const schemaPath = join(directory, ".ballast", "ballast.config.schema.json");
    assert.ok(existsSync(schemaPath));
    assert.match(result.stdout, new RegExp("schema: " + schemaPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    assert.ok(schema.properties.resources.properties.main);
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    assert.deepEqual(config, {
      $schema: "./.ballast/ballast.config.schema.json",
      resources: { main: { url: "ws://localhost:4455" } },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("schema keeps a custom config filename under .ballast", () => {
  const directory = mkdtempSync(join(tmpdir(), "ballast-schema-test-"));
  try {
    const configPath = join(directory, "obs.config.json");
    writeFileSync(configPath, JSON.stringify({ resources: { main: { url: "ws://localhost:4455" } } }));
    const result = spawnSync(
      process.execPath,
      [cli, "schema", "examples/obs/index.ts", configPath],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.ok(existsSync(join(directory, ".ballast", "obs.config.schema.json")));
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    assert.deepEqual(config, {
      $schema: "./.ballast/obs.config.schema.json",
      resources: { main: { url: "ws://localhost:4455" } },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
