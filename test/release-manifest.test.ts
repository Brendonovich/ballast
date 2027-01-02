import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  TARGET_ORDER,
  buildReleaseManifest,
  resolveMigrationGuide,
} from "../scripts/release-manifest.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(repoRoot, "scripts", "release-manifest.mjs");

const withTempDir = (fn: (dir: string) => void) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ballast-release-manifest-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const digest = (char: string) => char.repeat(64);

const writeArchive = (dir: string, name: string, hex: string) => {
  writeFileSync(path.join(dir, name), "archive-bytes");
  writeFileSync(path.join(dir, name + ".sha256"), `${hex}  ${name}\n`);
};

test("resolveMigrationGuide prefers the exact version guide", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "MIGRATION-0.3.0.md"), "# exact");
    writeFileSync(path.join(dir, "MIGRATION-0.3.md"), "# minor");
    assert.equal(resolveMigrationGuide(dir, "0.3.0"), "MIGRATION-0.3.0.md");
    assert.equal(resolveMigrationGuide(dir, "0.3.0-dev.1"), "MIGRATION-0.3.md");
  });
});

test("resolveMigrationGuide falls back to major.minor for releases and prereleases", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "MIGRATION-0.3.md"), "# minor");
    writeFileSync(path.join(dir, "MIGRATION-0.4.md"), "# next");
    assert.equal(resolveMigrationGuide(dir, "0.3.0"), "MIGRATION-0.3.md");
    assert.equal(resolveMigrationGuide(dir, "0.4.0-dev.1"), "MIGRATION-0.4.md");
    assert.equal(resolveMigrationGuide(repoRoot, "0.3.0"), "MIGRATION-0.3.md");
  });
});

test("resolveMigrationGuide errors clearly when no guide exists", () => {
  withTempDir((dir) => {
    assert.throws(
      () => resolveMigrationGuide(dir, "9.9.0"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /MIGRATION-9\.9\.0\.md/);
        assert.match(error.message, /MIGRATION-9\.9\.md/);
        return true;
      },
    );
  });
});

test("buildReleaseManifest lists present targets in fixed order with checksums and URLs", () => {
  withTempDir((dir) => {
    const dist = path.join(dir, "dist");
    mkdirSync(dist);
    const version = "0.3.0";
    writeArchive(dist, `ballast-cli-${version}-windows-x64.zip`, digest("c"));
    writeArchive(dist, `ballast-cli-${version}-linux-x64.tar.gz`, digest("b"));
    writeArchive(dist, `ballast-cli-${version}-macos-arm64.tar.gz`, digest("a"));
    writeFileSync(path.join(dist, "unrelated.txt"), "ignore me");

    const manifest = buildReleaseManifest({
      version,
      tag: "v0.3.0",
      channel: "stable",
      repo: "Brendonovich/ballast",
      distDir: dist,
      publishedAt: "2026-12-30T00:00:00.000Z",
      migrationGuide: "MIGRATION-0.3.md",
    });

    assert.equal(manifest.schema, 1);
    assert.equal(manifest.version, version);
    assert.equal(manifest.tag, "v0.3.0");
    assert.equal(manifest.channel, "stable");
    assert.equal(manifest.publishedAt, "2026-12-30T00:00:00.000Z");
    assert.equal(manifest.migrationGuide, "MIGRATION-0.3.md");
    assert.equal(
      manifest.releaseUrl,
      "https://github.com/Brendonovich/ballast/releases/tag/v0.3.0",
    );
    assert.deepEqual(Object.keys(manifest.targets), [
      "macos-arm64",
      "linux-x64",
      "windows-x64",
    ]);
    assert.ok(TARGET_ORDER.indexOf("macos-arm64") < TARGET_ORDER.indexOf("linux-arm64"));
    assert.deepEqual(manifest.targets["macos-arm64"], {
      archive: "ballast-cli-0.3.0-macos-arm64.tar.gz",
      sha256: digest("a"),
      url: "https://github.com/Brendonovich/ballast/releases/download/v0.3.0/ballast-cli-0.3.0-macos-arm64.tar.gz",
    });
    assert.deepEqual(manifest.targets["linux-x64"], {
      archive: "ballast-cli-0.3.0-linux-x64.tar.gz",
      sha256: digest("b"),
      url: "https://github.com/Brendonovich/ballast/releases/download/v0.3.0/ballast-cli-0.3.0-linux-x64.tar.gz",
    });
    assert.deepEqual(manifest.targets["windows-x64"], {
      archive: "ballast-cli-0.3.0-windows-x64.zip",
      sha256: digest("c"),
      url: "https://github.com/Brendonovich/ballast/releases/download/v0.3.0/ballast-cli-0.3.0-windows-x64.zip",
    });
  });
});

test("buildReleaseManifest defaults publishedAt to an ISO timestamp", () => {
  withTempDir((dir) => {
    const dist = path.join(dir, "dist");
    mkdirSync(dist);
    writeArchive(dist, "ballast-cli-0.4.0-dev.1-linux-x64.tar.gz", digest("d"));
    const manifest = buildReleaseManifest({
      version: "0.4.0-dev.1",
      tag: "v0.4.0-dev.1",
      channel: "dev",
      repo: "Brendonovich/ballast",
      distDir: dist,
      migrationGuide: "MIGRATION-0.4.md",
    });
    assert.equal(manifest.channel, "dev");
    assert.ok(!Number.isNaN(Date.parse(manifest.publishedAt)));
    assert.equal(manifest.publishedAt.endsWith("Z"), true);
  });
});

test("buildReleaseManifest rejects missing checksums, mismatched names and empty dists", () => {
  withTempDir((dir) => {
    const empty = path.join(dir, "empty");
    mkdirSync(empty);
    assert.throws(
      () =>
        buildReleaseManifest({
          version: "0.3.0",
          tag: "v0.3.0",
          channel: "stable",
          repo: "Brendonovich/ballast",
          distDir: empty,
          migrationGuide: "MIGRATION-0.3.md",
        }),
      /No ballast-cli-0\.3\.0-<target> archives found/,
    );

    const missing = path.join(dir, "missing");
    mkdirSync(missing);
    writeFileSync(
      path.join(missing, "ballast-cli-0.3.0-linux-x64.tar.gz"),
      "archive-bytes",
    );
    assert.throws(
      () =>
        buildReleaseManifest({
          version: "0.3.0",
          tag: "v0.3.0",
          channel: "stable",
          repo: "Brendonovich/ballast",
          distDir: missing,
          migrationGuide: "MIGRATION-0.3.md",
        }),
      /Missing checksum file/,
    );

    const mismatch = path.join(dir, "mismatch");
    mkdirSync(mismatch);
    writeFileSync(
      path.join(mismatch, "ballast-cli-0.3.0-linux-x64.tar.gz"),
      "archive-bytes",
    );
    writeFileSync(
      path.join(mismatch, "ballast-cli-0.3.0-linux-x64.tar.gz.sha256"),
      `${digest("e")}  other-file.tar.gz\n`,
    );
    assert.throws(
      () =>
        buildReleaseManifest({
          version: "0.3.0",
          tag: "v0.3.0",
          channel: "stable",
          repo: "Brendonovich/ballast",
          distDir: mismatch,
          migrationGuide: "MIGRATION-0.3.md",
        }),
      /names other-file\.tar\.gz/,
    );
  });
});

test("CLI writes manifest.json and resolves migration guides", () => {
  withTempDir((dir) => {
    const dist = path.join(dir, "dist");
    mkdirSync(dist);
    writeFileSync(path.join(dir, "MIGRATION-0.3.md"), "# migration");
    writeArchive(dist, "ballast-cli-0.3.0-macos-arm64.tar.gz", digest("f"));
    const out = path.join(dist, "manifest.json");

    const guide = spawnSync(
      process.execPath,
      [scriptPath, "--version", "0.3.0", "--print-guide", "--root", dir],
      { encoding: "utf8" },
    );
    assert.equal(guide.status, 0, guide.stderr);
    assert.equal(guide.stdout.trim(), "MIGRATION-0.3.md");

    const result = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--version",
        "0.3.0",
        "--tag",
        "v0.3.0",
        "--channel",
        "stable",
        "--repo",
        "Brendonovich/ballast",
        "--dist",
        dist,
        "--out",
        out,
        "--published-at",
        "2026-12-30T00:00:00.000Z",
        "--root",
        dir,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(parsed, {
      schema: 1,
      version: "0.3.0",
      tag: "v0.3.0",
      channel: "stable",
      publishedAt: "2026-12-30T00:00:00.000Z",
      migrationGuide: "MIGRATION-0.3.md",
      releaseUrl: "https://github.com/Brendonovich/ballast/releases/tag/v0.3.0",
      targets: {
        "macos-arm64": {
          archive: "ballast-cli-0.3.0-macos-arm64.tar.gz",
          sha256: digest("f"),
          url: "https://github.com/Brendonovich/ballast/releases/download/v0.3.0/ballast-cli-0.3.0-macos-arm64.tar.gz",
        },
      },
    });
  });
});

test("CLI exits non-zero with a clear message when the guide is missing", () => {
  withTempDir((dir) => {
    const dist = path.join(dir, "dist");
    mkdirSync(dist);
    writeArchive(dist, "ballast-cli-9.9.0-linux-x64.tar.gz", digest("1"));
    const result = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--version",
        "9.9.0",
        "--tag",
        "v9.9.0",
        "--channel",
        "stable",
        "--repo",
        "Brendonovich/ballast",
        "--dist",
        dist,
        "--out",
        path.join(dist, "manifest.json"),
        "--root",
        dir,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /MIGRATION-9\.9\.0\.md/);
    assert.match(result.stderr, /MIGRATION-9\.9\.md/);
  });
});
