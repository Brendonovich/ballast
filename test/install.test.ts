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
import {
  projectVersionMismatch,
  projectVersionWarning,
} from "../packages/cli/src/project-setup.ts";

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

const withRepoProject = (run: (directory: string) => void) => {
  const directory = mkdtempSync(join(root, ".tmp-install-test-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const minimalScript = [
  'import { Effect } from "effect";',
  'import * as Ballast from "@ballast/core";',
  "",
  "export default Ballast.script(function* () {",
  "  yield* Effect.void;",
  "  return Effect.void;",
  "});",
  "",
].join("\n");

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
        `${realpathSync(directory)}|install`,
      );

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
      const projectMetadata = JSON.parse(
        readFileSync(join(directory, ".ballast", "project.json"), "utf8"),
      ) as { ballastVersion: string };
      assert.equal(
        projectMetadata.ballastVersion,
        readFileSync(resolve(root, "VERSION"), "utf8").trim(),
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

test("projectVersionMismatch detects stale and legacy project files", () => {
  withTempProject((directory) => {
    assert.equal(projectVersionMismatch(directory, "0.3.0"), undefined);
    mkdirSync(join(directory, ".ballast"), { recursive: true });
    writeFileSync(join(directory, ".ballast", "tsconfig.generated.json"), "{}\n");
    assert.deepEqual(projectVersionMismatch(directory, "0.3.0"), {
      kind: "legacy",
      current: "0.3.0",
    });
    const legacyWarning = projectVersionWarning(directory, "0.3.0");
    assert.match(legacyWarning ?? "", /older Ballast version/);
    assert.match(legacyWarning ?? "", /ballast install/);
    assert.match(legacyWarning ?? "", /ballast migrate/);

    writeFileSync(
      join(directory, ".ballast", "project.json"),
      JSON.stringify({ ballastVersion: "0.2.0" }),
    );
    assert.deepEqual(projectVersionMismatch(directory, "0.3.0"), {
      kind: "mismatch",
      recorded: "0.2.0",
      current: "0.3.0",
    });
    const mismatchWarning = projectVersionWarning(directory, "0.3.0");
    assert.match(mismatchWarning ?? "", /0\.2\.0/);
    assert.match(mismatchWarning ?? "", /0\.3\.0/);
    assert.match(mismatchWarning ?? "", /ballast install/);
    assert.match(mismatchWarning ?? "", /ballast migrate/);

    writeFileSync(
      join(directory, ".ballast", "project.json"),
      JSON.stringify({ ballastVersion: "v0.3.0" }),
    );
    assert.equal(projectVersionMismatch(directory, "0.3.0"), undefined);
  });
});

test(
  "plan and check warn on stderr about stale project versions without corrupting stdout JSON",
  { skip: process.platform === "win32" },
  () => {
    withRepoProject((directory) => {
      const current = readFileSync(resolve(root, "VERSION"), "utf8").trim();
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({ name: "fixture", private: true }),
      );
      mkdirSync(join(directory, ".ballast"), { recursive: true });
      writeFileSync(
        join(directory, ".ballast", "project.json"),
        JSON.stringify({ ballastVersion: "0.0.0-stale" }),
      );
      const script = join(directory, "index.ts");
      writeFileSync(script, minimalScript);

      const plan = runCli(["plan", script], { cwd: root });
      const planOutput = `${plan.stdout}${plan.stderr}`;
      assert.equal(plan.status, 0, planOutput);
      assert.match(plan.stderr, /generated by Ballast 0\.0\.0-stale/);
      assert.ok(plan.stderr.includes(`this CLI is ${current}`), planOutput);
      assert.match(plan.stderr, /ballast install/);
      assert.match(plan.stderr, /ballast migrate/);
      assert.doesNotMatch(plan.stdout, /ballast install/);
      const manifest = JSON.parse(plan.stdout) as Record<string, unknown>;
      assert.ok(Array.isArray(manifest["declarations"]), plan.stdout);

      const check = runCli(["check", script], { cwd: root });
      const checkOutput = `${check.stdout}${check.stderr}`;
      assert.equal(check.status, 0, checkOutput);
      assert.match(check.stderr, /generated by Ballast 0\.0\.0-stale/);
      assert.match(check.stdout, /check passed/);
    });
  },
);

test("ballast-owned package imports do not require project install", () => {
  withTempProject((directory) => {
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ name: "fixture", private: true, dependencies: { "@ballast/core": "0.2.0" } }),
    );
    writeFileSync(join(directory, "index.ts"), "export default null;\n");
    const result = runCli(["plan", join(directory, "index.ts")]);
    const output = `${result.stdout}${result.stderr}`;
    assert.doesNotMatch(output, /Missing project dependencies/);
  });
});
