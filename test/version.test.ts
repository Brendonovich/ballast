import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  DEV_VERSION,
  parseBundleVersion,
  readVersionFile,
  resolveCliVersion,
  resolveVersionFromDirectory,
  versionCandidates,
} from "../packages/cli/src/version.ts";

const root = resolve(import.meta.dirname, "..");
const sourceDir = resolve(root, "packages/cli/src");

const withTempDir = (run: (directory: string) => void) => {
  const directory = mkdtempSync(join(tmpdir(), "ballast-version-test-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("parseBundleVersion reads valid manifests and rejects malformed ones", () => {
  assert.equal(parseBundleVersion('{"version":"1.2.3","target":"macos-arm64"}'), "1.2.3");
  assert.equal(parseBundleVersion('{"version":" 0.4.0-dev.1 "}'), "0.4.0-dev.1");
  assert.equal(parseBundleVersion('{"version":""}'), undefined);
  assert.equal(parseBundleVersion('{"version":123}'), undefined);
  assert.equal(parseBundleVersion("{}"), undefined);
  assert.equal(parseBundleVersion("null"), undefined);
  assert.equal(parseBundleVersion("not json"), undefined);
});

test("resolveCliVersion reads version.json next to a bundled entry", () => {
  withTempDir((directory) => {
    writeFileSync(join(directory, "main.mjs"), "// fake bundled entry\n");
    writeFileSync(
      join(directory, "version.json"),
      JSON.stringify({ version: "0.0.0-vercheck", target: "macos-arm64" }) + "\n",
    );
    assert.equal(resolveCliVersion(directory), "0.0.0-vercheck");
    assert.equal(resolveVersionFromDirectory(directory), "0.0.0-vercheck");
  });
});

test("resolveCliVersion reads the repository VERSION from the source tree", () => {
  const expected = readFileSync(resolve(root, "VERSION"), "utf8").trim();
  assert.equal(resolveCliVersion(sourceDir), expected);
});

test("resolveCliVersion falls back to DEV_VERSION when no metadata exists", () => {
  withTempDir((directory) => {
    const moduleDir = join(directory, "packages", "cli", "src");
    mkdirSync(moduleDir, { recursive: true });
    assert.equal(resolveVersionFromDirectory(moduleDir), undefined);
    assert.equal(resolveCliVersion(moduleDir), DEV_VERSION);
    assert.equal(DEV_VERSION, "0.0.0-dev");
  });
});

test("invalid version.json falls back to DEV_VERSION rather than throwing", () => {
  withTempDir((directory) => {
    writeFileSync(join(directory, "version.json"), "{ broken");
    assert.equal(resolveCliVersion(directory), DEV_VERSION);
  });
});

test("versionCandidates prefers bundle version.json then repository VERSION", () => {
  const candidates = versionCandidates(sourceDir);
  assert.equal(candidates[0], join(sourceDir, "version.json"));
  assert.equal(candidates[1], resolve(root, "VERSION"));
});

test("readVersionFile trims and ignores missing or empty files", () => {
  withTempDir((directory) => {
    const versionPath = join(directory, "VERSION");
    writeFileSync(versionPath, " 1.2.3\n");
    assert.equal(readVersionFile(versionPath), "1.2.3");
    assert.equal(readVersionFile(join(directory, "missing")), undefined);
    writeFileSync(versionPath, " \n");
    assert.equal(readVersionFile(versionPath), undefined);
  });
});
