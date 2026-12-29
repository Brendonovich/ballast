#!/usr/bin/env node
// Installs a Blood compiler toolchain and matching std/ sources for CI or a
// fresh checkout. Prefers an existing .toolchain/blood; otherwise downloads a
// Blood GitHub release for the current host and extracts std from the matching
// source tag. Override with BLOOD_VERSION, BLOOD_RELEASE_REPO or BLOOD_SOURCE_URL.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const windows = process.platform === "win32";
const bloodExeCandidates = windows
  ? [
      path.join(repoRoot, ".toolchain", "bin", "blood.exe"),
      path.join(repoRoot, ".toolchain", "blood.exe"),
    ]
  : [path.join(repoRoot, ".toolchain", "blood")];
const existingBloodExe = () => bloodExeCandidates.find((candidate) => existsSync(candidate));
const stdDir = path.join(repoRoot, "std");

const arg = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};
const hasFlag = (name) => process.argv.includes(name);

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
  }
};

const hostTarget = () => {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === "darwin" && arch === "arm64") return "macos-arm64";
  if (platform === "linux" && arch === "x64") return "linux-x86_64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  if (platform === "win32" && arch === "x64") return "windows-x86_64";
  throw new Error(
    `no prebuilt Blood toolchain for ${platform}-${arch}; build or copy one into .toolchain/blood`,
  );
};

const download = async (url, dest) => {
  const response = await fetch(url, {
    headers: { "user-agent": "ballast-blood-bootstrap" },
  });
  if (!response.ok || response.body === null) {
    throw new Error(`GET ${url} failed with ${response.status}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(dest));
};

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

const findFile = (dir, fileName, depth = 0) => {
  if (depth > 3) return undefined;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === fileName) return full;
    if (entry.isDirectory()) {
      const found = findFile(full, fileName, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

const findArchiveRoot = (unpacked, binary) => {
  let dir = path.dirname(binary);
  for (;;) {
    if (
      existsSync(path.join(dir, "std-store")) ||
      existsSync(path.join(dir, "share", "blood", "std-store"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir || !parent.startsWith(unpacked)) break;
    dir = parent;
  }
  return path.dirname(binary);
};

const ensureToolchain = async () => {
  const existing = existingBloodExe();
  if (existing !== undefined) {
    console.log(`[bootstrap-blood] using existing ${path.relative(repoRoot, existing)}`);
    return;
  }
  const repo = process.env.BLOOD_RELEASE_REPO ?? "anomalyco/blood";
  const requested = (arg("--version") ?? process.env.BLOOD_VERSION ?? "latest").replace(/^v/, "");
  let version = requested;
  let tag = `v${requested}`;
  if (requested === "latest" || requested === "dev") {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { "user-agent": "ballast-blood-bootstrap" },
    });
    if (!response.ok) throw new Error(`could not resolve latest Blood release (${response.status})`);
    const release = await response.json();
    tag = release.tag_name;
    version = tag.replace(/^v/, "");
  }
  const target = hostTarget();
  const asset = `blood-${version}-${target}${windows ? ".zip" : ".tar.gz"}`;
  const base = `https://github.com/${repo}/releases/download/${tag}`;
  const temp = mkdtempSync(path.join(tmpdir(), "ballast-blood-"));
  try {
    console.log(`[bootstrap-blood] downloading Blood ${version} (${target})`);
    const archive = path.join(temp, asset);
    await download(`${base}/${asset}`, archive);
    const checksumsPath = path.join(temp, "SHA256SUMS.txt");
    await download(`${base}/SHA256SUMS.txt`, checksumsPath);
    const checksums = readFileSync(checksumsPath, "utf8");
    const expected = checksums
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .find((parts) => parts.length >= 2 && parts[1] === asset)?.[0];
    if (expected === undefined) throw new Error(`no SHA256SUMS entry for ${asset}`);
    if (sha256(archive) !== expected.toLowerCase()) {
      throw new Error(`checksum mismatch for ${asset}`);
    }

    const unpacked = path.join(temp, "toolchain");
    mkdirSync(unpacked, { recursive: true });
    run("tar", windows ? ["-xf", archive, "-C", unpacked] : ["-xzf", archive, "-C", unpacked]);
    const binary = findFile(unpacked, windows ? "blood.exe" : "blood");
    if (binary === undefined) throw new Error(`${asset} did not contain a Blood compiler`);
    const source = findArchiveRoot(unpacked, binary);
    const dest = path.join(repoRoot, ".toolchain");
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(source)) {
      cpSync(path.join(source, entry), path.join(dest, entry), { recursive: true, force: true });
    }
    if (!windows) {
      chmodSync(path.join(dest, "blood"), 0o755);
      if (existsSync(path.join(dest, "blood-dev"))) chmodSync(path.join(dest, "blood-dev"), 0o755);
    }
    const installed = existingBloodExe();
    if (installed === undefined) throw new Error("Blood toolchain did not unpack to the expected path");
    console.log(`[bootstrap-blood] installed ${path.relative(repoRoot, installed)} (${version})`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

const ensureStd = async () => {
  if (existsSync(stdDir) && readdirSync(stdDir).length > 0) return;
  const repo = process.env.BLOOD_RELEASE_REPO ?? "anomalyco/blood";
  const requested = (arg("--version") ?? process.env.BLOOD_VERSION ?? "latest").replace(/^v/, "");
  let sourceUrl = process.env.BLOOD_SOURCE_URL;
  if (sourceUrl === undefined) {
    let tag = `v${requested}`;
    if (requested === "latest" || requested === "dev") {
      const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { "user-agent": "ballast-blood-bootstrap" },
      });
      if (!response.ok) throw new Error(`could not resolve latest Blood release (${response.status})`);
      tag = (await response.json()).tag_name;
    } else if (requested.includes("/")) {
      sourceUrl = `https://github.com/${repo}/archive/refs/heads/${requested}.tar.gz`;
    }
    sourceUrl ??= `https://github.com/${repo}/archive/refs/tags/${tag}.tar.gz`;
  }
  const temp = mkdtempSync(path.join(tmpdir(), "ballast-blood-std-"));
  try {
    console.log(`[bootstrap-blood] downloading Blood std sources from ${sourceUrl}`);
    const archive = path.join(temp, "source.tar.gz");
    await download(sourceUrl, archive);
    const unpacked = path.join(temp, "source");
    mkdirSync(unpacked, { recursive: true });
    run("tar", ["-xzf", archive, "-C", unpacked]);
    const top = readdirSync(unpacked, { withFileTypes: true }).find((entry) => entry.isDirectory());
    if (top === undefined) throw new Error("Blood source archive was empty");
    const sourceStd = path.join(unpacked, top.name, "std");
    if (!existsSync(sourceStd)) throw new Error("Blood source archive has no std/ directory");
    cpSync(sourceStd, stdDir, { recursive: true, force: true });
    console.log(`[bootstrap-blood] installed std/ from Blood ${top.name}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

await ensureToolchain();
await ensureStd();
if (!hasFlag("--no-load")) {
  const bloodExe = existingBloodExe();
  if (bloodExe === undefined) throw new Error("Blood toolchain is missing after bootstrap");
  run(bloodExe, ["load", "."], { cwd: repoRoot });
}
