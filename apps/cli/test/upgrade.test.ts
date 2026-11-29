import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const version = "0.0.0-dev-999";
const name = "ballast-cli-" + version + "-linux-x64";

const sha256 = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });

const startServer = async (root: string) => {
  const server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
      const body = await readFile(join(root, path));
      response.writeHead(200, {
        "content-type": path.endsWith(".json") ? "application/json" : "application/octet-stream",
        "content-length": body.length,
      });
      response.end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The test server did not bind a port");
  return {
    url: "http://127.0.0.1:" + address.port + "/release",
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
};

const isolatedEnv = (root: string, releaseUrl: string, currentVersion: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "1" };
  for (const key of [
    "BALLAST_SERVICE_URL",
    "BALLAST_SERVICE_TOKEN",
    "BALLAST_STATE_DIR",
    "BALLAST_DATA_DIR",
    "BALLAST_LOG_DIR",
  ]) {
    delete env[key];
  }
  return {
    ...env,
    HOME: join(root, "home"),
    BALLAST_STATE_DIR: join(root, "state"),
    BALLAST_DATA_DIR: join(root, "data"),
    BALLAST_LOG_DIR: join(root, "logs"),
    BALLAST_ARTIFACT_PORT: "0",
    BALLAST_PREFIX: join(root, "prefix"),
    BALLAST_RELEASE_URL: releaseUrl,
    BALLAST_CHANNEL: "dev",
    BALLAST_SERVICE_VERSION: currentVersion,
  };
};

const runUpgrade = async (root: string, releaseUrl: string, currentVersion: string) => {
  const result = await exec(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", bin, "upgrade"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: isolatedEnv(root, releaseUrl, currentVersion),
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  return result.stdout + result.stderr;
};

describe("ballast upgrade", () => {
  it.skipIf(process.platform === "win32")(
    "installs the release and does nothing when it is already current",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ballast-upgrade-"));
      try {
        const stage = join(root, "stage", name);
        await mkdir(stage, { recursive: true });
        await writeFile(
          join(stage, "install.sh"),
          [
            "#!/bin/sh",
            "set -eu",
            'prefix=${BALLAST_PREFIX:-"$HOME/.local"}',
            'mkdir -p "$prefix/share/ballast-cli/' + version + '"',
            'printf "installed\\n" >> "$prefix/upgrade-count"',
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const archive = join(root, "stage", name + ".tar.gz");
        await exec("tar", ["-czf", archive, name], { cwd: join(root, "stage") });
        const digest = await sha256(archive);
        const bytes = (await stat(archive)).size;
        const target = process.platform === "darwin" ? "macos-arm64" : "linux-x64";
        await mkdir(join(root, "release", "ballast", "files", digest), { recursive: true });
        await cp(archive, join(root, "release", "ballast", "files", digest, name + ".tar.gz"));
        await mkdir(join(root, "release", "ballast", "cli"), { recursive: true });
        await writeFile(
          join(root, "release", "ballast", "cli", "dev.json"),
          JSON.stringify({
            schema: 1,
            app: "ballast",
            artifact: "cli",
            channel: "dev",
            sequence: 1,
            published_at: "2026-01-01T00:00:00Z",
            release: {
              version,
              rollout_percent: 100,
              targets: {
                [target]: {
                  url: "/release/ballast/files/" + digest + "/" + name + ".tar.gz",
                  size: bytes,
                  sha256: digest,
                },
              },
              distributions: [{ kind: "direct" }],
            },
          }),
        );

        const server = await startServer(root);
        try {
          const first = await runUpgrade(root, server.url, "0.0.0-dev-1");
          expect(first).toContain("upgraded Ballast 0.0.0-dev-1 -> " + version + " (dev channel)");
          expect(await readFile(join(root, "prefix", "upgrade-count"), "utf8")).toBe("installed\n");

          const second = await runUpgrade(root, server.url, version);
          expect(second).toContain("Ballast " + version + " is already installed (dev channel)");
          expect(await readFile(join(root, "prefix", "upgrade-count"), "utf8")).toBe("installed\n");
        } finally {
          await server.close();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
