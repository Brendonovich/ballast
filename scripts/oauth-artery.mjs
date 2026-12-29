#!/usr/bin/env node
// Run the Artery CLI for services/oauth with the Blood 0.0.19 toolchain.
// Native tests use the host clang; wasm builds use a wasm-capable clang (wasi-sdk).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dir = path.join(root, "services/oauth");
const blood = process.env.BLOOD ?? path.join(root, ".toolchain/blood-0.0.19/blood");
if (!fs.existsSync(blood)) {
  console.error("Missing Blood 0.0.19 at " + blood + "; run bash scripts/bootstrap-artery.sh");
  process.exit(1);
}
const cli = path.join(dir, "node_modules/artery-workers/bin/artery.mjs");
if (!fs.existsSync(cli)) {
  console.error("Missing Artery dependencies; run npm install in services/oauth");
  process.exit(1);
}
const command = process.argv[2] ?? "test";
const env = { ...process.env, BLOOD: blood };
if (command === "build" || command === "dev" || command === "deploy") {
  let cc = process.env.BLOOD_CC;
  if (!cc) {
    const local = path.join(os.homedir(), ".local");
    const candidates = fs.existsSync(local)
      ? fs.readdirSync(local)
          .filter((name) => name.startsWith("wasi-sdk-"))
          .sort()
          .reverse()
          .map((name) => path.join(local, name, "bin", "clang"))
      : [];
    candidates.push("/opt/homebrew/opt/llvm/bin/clang", "/usr/local/opt/llvm/bin/clang");
    cc = candidates.find((candidate) => fs.existsSync(candidate));
  }
  if (!cc || !fs.existsSync(cc)) {
    console.error(
      "No wasm-capable clang found. Install wasi-sdk or llvm (with wasm-ld) and set BLOOD_CC.",
    );
    process.exit(1);
  }
  env.BLOOD_CC = cc;
  env.PATH = path.dirname(cc) + path.delimiter + (env.PATH ?? "");
}
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], {
  cwd: dir,
  env,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
