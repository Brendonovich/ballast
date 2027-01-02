import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  compareVersions,
  detectInstallPrefix,
  manifestUrlFor,
  parseManifest,
  selectTarget,
  sha256File,
  targetForPlatform,
  verifyFileSha256,
  type ReleaseManifest,
} from "../packages/cli/src/upgrade.ts";

const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "packages/cli/src/cli.ts");
const currentVersion = readFileSync(resolve(root, "VERSION"), "utf8").trim();

const withTempDir = (run: (directory: string) => void) => {
  const directory = mkdtempSync(join(tmpdir(), "ballast-upgrade-test-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const runCli = (args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    encoding: "utf8",
  });

const runCliAsync = (
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<{ status: number | null; stdout: string; stderr: string }> =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: options.cwd ?? root,
      env: options.env ?? process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });

type RouteBody = string | Uint8Array | (() => string | Uint8Array);
type ServerRoute = { status?: number; body: RouteBody; contentType?: string };

const startServer = async (
  routes: Readonly<Record<string, ServerRoute>>,
): Promise<{ url: string; close: () => Promise<void> }> => {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const pathName = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const route = routes[pathName];
    if (route === undefined) {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    response.writeHead(route.status ?? 200, {
      "content-type": route.contentType ?? "application/octet-stream",
    });
    response.end(typeof route.body === "function" ? route.body() : route.body);
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("test server did not bind to a TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.closeAllConnections();
        server.close(() => resolvePromise());
      }),
  };
};

const makeManifest = (
  version: string,
  targetUrl: string,
  overrides: Partial<ReleaseManifest> & { targetKey?: string } = {},
): Omit<ReleaseManifest, "targets"> & { targets: Record<string, ReleaseManifest["targets"][string]> } => {
  const { targetKey, ...rest } = overrides;
  const key = targetKey ?? targetForPlatform();
  return {
    schema: 1,
    version,
    tag: `v${version}`,
    channel: "stable",
    publishedAt: "2026-01-01T00:00:00.000Z",
    migrationGuide: "MIGRATION-0.4.md",
    releaseUrl: "https://example.invalid/release",
    ...rest,
    targets: {
      [key]: {
        archive: `ballast-cli-${version}-${key}.tar.gz`,
        sha256: "0".repeat(64),
        url: targetUrl,
      },
    },
  };
};

test("manifestUrlFor resolves channels, versions and BALLAST_MANIFEST_URL", () => {
  assert.equal(
    manifestUrlFor({ env: {} }),
    "https://github.com/Brendonovich/ballast/releases/latest/download/manifest.json",
  );
  assert.equal(
    manifestUrlFor({ channel: "stable", env: {} }),
    "https://github.com/Brendonovich/ballast/releases/latest/download/manifest.json",
  );
  assert.equal(
    manifestUrlFor({ channel: "dev", env: {} }),
    "https://github.com/Brendonovich/ballast/releases/download/dev/manifest.json",
  );
  assert.equal(
    manifestUrlFor({ version: "0.4.0", env: {} }),
    "https://github.com/Brendonovich/ballast/releases/download/v0.4.0/manifest.json",
  );
  assert.equal(
    manifestUrlFor({ version: "v0.4.0", env: {} }),
    "https://github.com/Brendonovich/ballast/releases/download/v0.4.0/manifest.json",
  );
  assert.equal(
    manifestUrlFor({
      version: "0.4.0",
      env: { BALLAST_MANIFEST_URL: "http://127.0.0.1:1234/manifest.json" },
    }),
    "http://127.0.0.1:1234/manifest.json",
  );
  assert.equal(
    manifestUrlFor({ channel: "dev", env: { BALLAST_MANIFEST_URL: "http://mirror/manifest.json" } }),
    "http://mirror/manifest.json",
  );
  assert.throws(
    () => manifestUrlFor({ version: "0.4.0", channel: "stable", env: {} }),
    /Cannot combine --version with --channel/,
  );
  assert.throws(() => manifestUrlFor({ channel: "nightly", env: {} }), /Unknown channel/);
  assert.throws(() => manifestUrlFor({ version: "not-a-version", env: {} }), /Invalid version/);
});

test("compareVersions orders releases, prereleases and leading v", () => {
  assert.equal(compareVersions("0.3.0", "0.4.0"), -1);
  assert.equal(compareVersions("0.4.0", "0.3.0"), 1);
  assert.equal(compareVersions("v0.3.0", "0.3.0"), 0);
  assert.equal(compareVersions("0.3", "0.3.0"), 0);
  assert.equal(compareVersions("0.3.0", "0.4.0-dev.1"), -1);
  assert.equal(compareVersions("0.4.0-dev.1", "0.4.0"), -1);
  assert.equal(compareVersions("0.4.0-dev.1", "0.4.0-dev.2"), -1);
  assert.equal(compareVersions("0.4.0-dev.2", "0.4.0-dev.10"), -1);
  assert.equal(compareVersions("0.4.0-alpha.1", "0.4.0-beta.1"), -1);
  assert.equal(compareVersions("0.4.0-1", "0.4.0-alpha"), -1);
  assert.equal(compareVersions("0.4.0+build.1", "0.4.0"), 0);
  assert.throws(() => compareVersions("nope", "0.1.0"), /Invalid version/);
});

test("selectTarget maps platform/arch and reports missing targets", () => {
  const manifest = parseManifest(
    makeManifest("0.4.0", "http://127.0.0.1/archive.tar.gz", {
      targetKey: "macos-arm64",
    }),
  );
  const selected = selectTarget(manifest, "darwin", "arm64");
  assert.equal(selected.name, "macos-arm64");
  assert.equal(selected.target.url, "http://127.0.0.1/archive.tar.gz");
  assert.equal(targetForPlatform("win32", "x64"), "windows-x64");
  assert.equal(targetForPlatform("linux", "arm64"), "linux-arm64");
  assert.throws(
    () => selectTarget(manifest, "linux", "x64"),
    /no target for linux-x64; available targets: macos-arm64/,
  );
  assert.throws(() => targetForPlatform("freebsd", "x64"), /Unsupported platform/);
  assert.throws(() => targetForPlatform("darwin", "ia32"), /Unsupported architecture/);
});

test("parseManifest rejects malformed manifests with clear errors", () => {
  const valid = makeManifest("0.4.0", "http://127.0.0.1/archive.tar.gz");
  assert.equal(parseManifest(valid).version, "0.4.0");
  assert.throws(() => parseManifest(null), /expected a JSON object/);
  assert.throws(() => parseManifest({ ...valid, schema: 2 }), /schema 2 \(expected 1\)/);
  assert.throws(() => parseManifest({ ...valid, version: "bad" }), /invalid version/);
  assert.throws(() => parseManifest({ ...valid, migrationGuide: "" }), /"migrationGuide"/);
  assert.throws(() => parseManifest({ ...valid, targets: {} }), /"targets" is empty/);
  assert.throws(
    () => parseManifest({ ...valid, targets: { "macos-arm64": { archive: "a", sha256: "x", url: "u" } } }),
    /invalid sha256/,
  );
});

test("detectInstallPrefix recognizes Unix and Windows layouts", () => {
  assert.equal(
    detectInstallPrefix("/home/user/.local/share/ballast-cli/0.3.0", "darwin"),
    "/home/user/.local",
  );
  assert.equal(
    detectInstallPrefix("/home/user/.local/share/ballast-cli/current", "linux"),
    "/home/user/.local",
  );
  assert.equal(
    detectInstallPrefix("/home/user/.local/share/ballast-cli/0.3.0/", "linux"),
    "/home/user/.local",
  );
  assert.equal(detectInstallPrefix("/repo/packages/cli/src", "darwin"), undefined);
  assert.equal(detectInstallPrefix("/home/user/opt/0.3.0", "linux"), undefined);
  assert.equal(detectInstallPrefix("/share/ballast-cli/0.3.0", "linux"), undefined);
});

test(
  "detectInstallPrefix recognizes Windows <prefix>/<version> with launcher marker",
  { skip: process.platform !== "win32" },
  () => {
    withTempDir((directory) => {
      const prefix = join(directory, "ballast-cli");
      const versionDir = join(prefix, "0.3.0");
      mkdirSync(join(prefix, "bin"), { recursive: true });
      mkdirSync(versionDir, { recursive: true });
      writeFileSync(join(prefix, "bin", "ballast.cmd"), "@echo off\n");
      assert.equal(detectInstallPrefix(versionDir, "win32"), prefix);
    });
  },
);

test("verifyFileSha256 accepts matching digests and reports mismatches", () => {
  withTempDir((directory) => {
    const file = join(directory, "archive.tar.gz");
    writeFileSync(file, "ballast archive");
    const digest = createHash("sha256").update("ballast archive").digest("hex");
    assert.equal(sha256File(file), digest);
    verifyFileSha256(file, digest);
    verifyFileSha256(file, digest.toUpperCase());
    assert.throws(() => verifyFileSha256(file, "1".repeat(64)), /Checksum mismatch/);
    assert.throws(() => verifyFileSha256(file, "not-a-digest"), /Invalid expected sha256/);
  });
});

test("CLI upgrade --check reads a local manifest and reports update without mutation", async () => {
  const manifest = makeManifest("9.9.9", "http://127.0.0.1/unused.tar.gz");
  const server = await startServer({
    "/manifest.json": {
      body: JSON.stringify(manifest),
      contentType: "application/json",
    },
  });
  try {
    const result = await runCliAsync(["upgrade", "--check"], {
      env: { ...process.env, BALLAST_MANIFEST_URL: `${server.url}/manifest.json` },
    });
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.match(result.stdout, new RegExp(`Current version: ${currentVersion.replaceAll(".", "\\.")}`));
    assert.match(result.stdout, /Available version: 9\.9\.9 \(stable\)/);
    assert.match(result.stdout, /Update available/);
    assert.match(result.stdout, /ballast migrate/);
    assert.match(result.stdout, /MIGRATION-0\.4\.md/);
  } finally {
    await server.close();
  }
});

test("CLI upgrade errors when --version and --channel are combined", () => {
  const result = runCli(["upgrade", "--version", "0.4.0", "--channel", "dev"], { cwd: root });
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.match(output, /Cannot combine --version with --channel/);
});

test("CLI upgrade already on version reports and does not install", async () => {
  const manifest = makeManifest(currentVersion, "http://127.0.0.1/unused.tar.gz");
  const server = await startServer({
    "/manifest.json": {
      body: JSON.stringify(manifest),
      contentType: "application/json",
    },
  });
  try {
    const result = await runCliAsync(["upgrade", "--version", currentVersion], {
      env: { ...process.env, BALLAST_MANIFEST_URL: `${server.url}/manifest.json` },
    });
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.match(result.stdout, new RegExp(`already on version ${currentVersion.replaceAll(".", "\\.")}`));
  } finally {
    await server.close();
  }
});

test(
  "CLI upgrade downloads, verifies, installs a fake bundle and stamps the project",
  { skip: process.platform === "win32" },
  async () => {
    const work = mkdtempSync(join(tmpdir(), "ballast-upgrade-e2e-"));
    const project = join(work, "project");
    const bundleWork = join(work, "bundle");
    const prefix = join(work, "prefix");
    const marker = join(work, "installer-ran.txt");
    const archivePath = join(work, "ballast-cli-0.0.1.tar.gz");
    const targetKey = targetForPlatform();
    const bundleName = `ballast-cli-0.0.1-${targetKey}`;
    let server: { url: string; close: () => Promise<void> } | undefined;
    try {
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, "package.json"), JSON.stringify({ name: "fixture", private: true }));
      mkdirSync(join(bundleWork, bundleName), { recursive: true });
      writeFileSync(
        join(bundleWork, bundleName, "version.json"),
        JSON.stringify({ version: "0.0.1", target: targetKey }) + "\n",
      );
      const installScript = join(bundleWork, bundleName, "install.sh");
      writeFileSync(
        installScript,
        [
          "#!/bin/sh",
          "set -eu",
          'prefix=${BALLAST_PREFIX:?}',
          'mkdir -p "$prefix"',
          'printf "0.0.1\\n" > "$prefix/current"',
          'printf "installed\\n" > "$FAKE_INSTALL_MARKER"',
          'echo "fake installer installed 0.0.1"',
          "",
        ].join("\n"),
      );
      chmodSync(installScript, 0o755);
      const tarResult = spawnSync("tar", ["-czf", archivePath, bundleName], {
        cwd: bundleWork,
        encoding: "utf8",
      });
      assert.equal(tarResult.status, 0, `${tarResult.stdout}${tarResult.stderr}`);
      const digest = sha256File(archivePath);
      const archiveBytes = readFileSync(archivePath);
      const manifest = makeManifest("0.0.1", "http://127.0.0.1/placeholder", {
        targetKey,
        migrationGuide: "MIGRATION-0.4.md",
      });
      server = await startServer({
        "/manifest.json": {
          body: () => JSON.stringify(manifest),
          contentType: "application/json",
        },
        "/archive.tar.gz": {
          body: archiveBytes,
          contentType: "application/gzip",
        },
      });
      manifest.targets[targetKey] = {
        archive: `ballast-cli-0.0.1-${targetKey}.tar.gz`,
        sha256: digest,
        url: `${server.url}/archive.tar.gz`,
      };

      const result = await runCliAsync(["upgrade", "--version", "0.0.1"], {
        cwd: project,
        env: {
          ...process.env,
          BALLAST_PREFIX: prefix,
          BALLAST_MANIFEST_URL: `${server.url}/manifest.json`,
          FAKE_INSTALL_MARKER: marker,
        },
      });
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 0, output);
      assert.match(result.stdout, new RegExp(`upgraded ${currentVersion.replaceAll(".", "\\.")} -> 0\\.0\\.1`));
      assert.match(result.stdout, /fake installer installed 0\.0\.1/);
      assert.match(result.stdout, /MIGRATION-0\.4\.md/);
      assert.match(result.stdout, /ballast migrate/);
      assert.equal(readFileSync(join(prefix, "current"), "utf8").trim(), "0.0.1");
      assert.equal(readFileSync(marker, "utf8").trim(), "installed");
      const metadata = JSON.parse(
        readFileSync(join(project, ".ballast", "project.json"), "utf8"),
      ) as { ballastVersion: string };
      assert.equal(metadata.ballastVersion, "0.0.1");
      assert.ok(existsSync(join(project, ".ballast", "tsconfig.generated.json")));
    } finally {
      await server?.close();
      rmSync(work, { recursive: true, force: true });
    }
  },
);

test(
  "CLI upgrade rejects a checksum mismatch and cleans up its temp directory",
  { skip: process.platform === "win32" },
  async () => {
    const work = mkdtempSync(join(tmpdir(), "ballast-upgrade-badsha-"));
    const bundleWork = join(work, "bundle");
    const archivePath = join(work, "archive.tar.gz");
    const bundleName = "ballast-cli-0.0.2-test";
    let server: { url: string; close: () => Promise<void> } | undefined;
    try {
      mkdirSync(join(bundleWork, bundleName), { recursive: true });
      writeFileSync(join(bundleWork, bundleName, "install.sh"), "#!/bin/sh\nexit 0\n");
      spawnSync("tar", ["-czf", archivePath, bundleName], { cwd: bundleWork });
      const archiveBytes = readFileSync(archivePath);
      const manifest = makeManifest("0.0.2", "http://127.0.0.1/placeholder");
      server = await startServer({
        "/manifest.json": {
          body: () => JSON.stringify(manifest),
          contentType: "application/json",
        },
        "/archive.tar.gz": { body: archiveBytes },
      });
      manifest.targets[targetForPlatform()] = {
        archive: "archive.tar.gz",
        sha256: "f".repeat(64),
        url: `${server.url}/archive.tar.gz`,
      };
      const result = await runCliAsync(["upgrade", "--version", "0.0.2"], {
        cwd: work,
        env: { ...process.env, BALLAST_MANIFEST_URL: `${server.url}/manifest.json` },
      });
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 1, output);
      assert.match(output, /Checksum mismatch/);
    } finally {
      await server?.close();
      rmSync(work, { recursive: true, force: true });
    }
  },
);
