import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "packages/cli/src/cli.ts");

const runCli = (args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    encoding: "utf8",
  });

const withTempProject = (run: (directory: string) => void) => {
  const directory = mkdtempSync(join(tmpdir(), "ballast-install-test-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test(
  "install runs pnpm in the nearest package.json directory",
  { skip: process.platform === "win32" },
  () => {
    withTempProject((directory) => {
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({ name: "fixture", private: true, dependencies: { foo: "1.0.0" } }),
      );
      const nested = join(directory, "src", "nested");
      mkdirSync(nested, { recursive: true });
      const marker = join(directory, "marker.txt");
      const fakePnpm = join(directory, "fake-pnpm.sh");
      writeFileSync(
        fakePnpm,
        "#!/bin/sh\nprintf '%s|%s\\n' \"$PWD\" \"$*\" > \"$INSTALL_MARKER\"\n",
      );
      chmodSync(fakePnpm, 0o755);
      const result = runCli(["install"], {
        cwd: nested,
        env: {
          ...process.env,
          BALLAST_PNPM: fakePnpm,
          INSTALL_MARKER: marker,
        },
      });
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 0, output);
      assert.match(output, /installed dependencies/);
      assert.equal(
        spawnSync("cat", [marker], { encoding: "utf8" }).stdout.trim(),
        `${realpathSync(directory)}|add jsr:@ballast/core@${readFileSync(join(root, "VERSION"), "utf8").trim()} effect@4.1.7`,
      );
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      assert.equal(manifest.type, "module");

      const rootTsconfig = JSON.parse(readFileSync(join(directory, "tsconfig.json"), "utf8"));
      assert.equal(rootTsconfig.extends, "./.ballast/tsconfig.generated.json");
      const generated = JSON.parse(
        readFileSync(join(directory, ".ballast", "tsconfig.generated.json"), "utf8"),
      );
      assert.equal(generated.compilerOptions.strict, true);
      assert.ok(existsSync(join(directory, ".ballast", "AGENTS.md")));
      assert.match(
        readFileSync(join(directory, ".ballast", "AGENTS.md"), "utf8"),
        /Ballast\.script/,
      );
      assert.match(
        readFileSync(join(directory, "AGENTS.md"), "utf8"),
        /\.ballast\/AGENTS\.md/,
      );
    });
  },
);

test(
  "install only runs pnpm install when base packages are already declared",
  { skip: process.platform === "win32" },
  () => {
    withTempProject((directory) => {
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({
          name: "fixture",
          private: true,
          type: "module",
          dependencies: { "@ballast/core": "jsr:^0.4.0", effect: "4.1.7" },
        }),
      );
      const marker = join(directory, "marker.txt");
      const fakePnpm = join(directory, "fake-pnpm.sh");
      writeFileSync(
        fakePnpm,
        "#!/bin/sh\nprintf '%s|%s\\n' \"$PWD\" \"$*\" > \"$INSTALL_MARKER\"\n",
      );
      chmodSync(fakePnpm, 0o755);
      const result = runCli(["install"], {
        cwd: directory,
        env: { ...process.env, BALLAST_PNPM: fakePnpm, INSTALL_MARKER: marker },
      });
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 0, output);
      assert.equal(
        spawnSync("cat", [marker], { encoding: "utf8" }).stdout.trim(),
        `${realpathSync(directory)}|install`,
      );
    });
  },
);

test(
  "install preserves existing root AGENTS.md and merges root tsconfig extends",
  { skip: process.platform === "win32" },
  () => {
    withTempProject((directory) => {
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({ name: "existing", private: true }),
      );
      writeFileSync(join(directory, "AGENTS.md"), "# Existing project rules\n");
      writeFileSync(
        join(directory, "tsconfig.json"),
        JSON.stringify({ extends: "./base.json", compilerOptions: { noEmit: true } }),
      );
      const fakePnpm = join(directory, "fake-pnpm.sh");
      writeFileSync(fakePnpm, "#!/bin/sh\nexit 0\n");
      chmodSync(fakePnpm, 0o755);
      const result = runCli(["install"], {
        cwd: directory,
        env: { ...process.env, BALLAST_PNPM: fakePnpm },
      });
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 0, output);
      const rootAgents = readFileSync(join(directory, "AGENTS.md"), "utf8");
      assert.match(rootAgents, /^# Existing project rules/);
      assert.match(rootAgents, /\.ballast\/AGENTS\.md/);
      const rootTsconfig = JSON.parse(readFileSync(join(directory, "tsconfig.json"), "utf8"));
      assert.deepEqual(rootTsconfig.extends, [
        "./.ballast/tsconfig.generated.json",
        "./base.json",
      ]);
      assert.equal(rootTsconfig.compilerOptions.noEmit, true);
    });
  },
);

test(
  "install errors when the directory has no package.json",
  { skip: process.platform === "win32" },
  () => {
    withTempProject((directory) => {
      const result = runCli(["install", directory]);
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 1, output);
      assert.match(output, /No package\.json found/);
    });
  },
);

test("plan reports missing package.json dependencies and suggests ballast install", () => {
  withTempProject((directory) => {
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ name: "fixture", private: true, dependencies: { foo: "1.0.0" } }),
    );
    writeFileSync(join(directory, "index.ts"), "export default null;\n");
    const result = runCli(["plan", join(directory, "index.ts")]);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(output, /Missing project dependencies: foo/);
    assert.match(output, /ballast install/);
  });
});

test("ballast packages are ordinary project dependencies", () => {
  withTempProject((directory) => {
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ name: "fixture", private: true, dependencies: { "@ballast/core": "0.2.0" } }),
    );
    writeFileSync(join(directory, "index.ts"), "export default null;\n");
    const result = runCli(["plan", join(directory, "index.ts")]);
    const output = `${result.stdout}${result.stderr}`;
    assert.match(output, /Missing project dependencies: @ballast\/core/);
  });
});
