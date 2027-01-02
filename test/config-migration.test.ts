import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { describeConfigMigration, migrateConfig } from "@ballast/core";

const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "packages/cli/src/cli.ts");

const runCli = (args: readonly string[]) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
  });

const withTempConfig = (initial: unknown, run: (configPath: string) => void) => {
  const directory = mkdtempSync(join(tmpdir(), "ballast-config-migration-"));
  const configPath = join(directory, "ballast.config.json");
  writeFileSync(configPath, JSON.stringify(initial, null, 2) + "\n");
  try {
    run(configPath);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("migrateConfig moves top-level resources under resources and rewrites oauth references", () => {
  const legacy = {
    $schema: "./ballast.config.schema.json",
    credentials: {
      twitchBot: { oauth: "twitch.tv/bot", userId: "{env:TWITCH_BOT_USER_ID}" },
    },
    main: { url: "ws://192.168.0.60:4455" },
    twitchBot: {
      auth: {
        type: "accessToken",
        accessToken: "{oauth:twitchBot.accessToken}",
      },
      labels: ["{oauth:twitchBot.userId}", "{credential:twitchBot.login}"],
    },
  };
  const result = migrateConfig(legacy);
  assert.equal(result.changed, true);
  assert.deepEqual(result.movedResources, ["main", "twitchBot"]);
  assert.equal(result.migratedCredentialReferences, 2);
  assert.deepEqual(result.config, {
    $schema: "./ballast.config.schema.json",
    credentials: {
      twitchBot: { oauth: "twitch.tv/bot", userId: "{env:TWITCH_BOT_USER_ID}" },
    },
    resources: {
      main: { url: "ws://192.168.0.60:4455" },
      twitchBot: {
        auth: {
          type: "accessToken",
          accessToken: "{credential:twitchBot.accessToken}",
        },
        labels: ["{credential:twitchBot.userId}", "{credential:twitchBot.login}"],
      },
    },
  });
  assert.deepEqual(Object.keys(result.config as object), [
    "$schema",
    "credentials",
    "resources",
  ]);
  assert.equal(
    describeConfigMigration(result),
    'moved 2 resource configs under "resources" and updated 2 credential references',
  );
});

test("migrateConfig leaves current configs unchanged and merges stray top-level entries", () => {
  const current = {
    $schema: "./ballast.config.schema.json",
    credentials: { main: { oauth: "example.com" } },
    resources: { main: { accessToken: "{credential:main.accessToken}" } },
  };
  const unchanged = migrateConfig(current);
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.config, current);

  const mixed = {
    $schema: "./ballast.config.schema.json",
    resources: { main: { accessToken: "{oauth:main.accessToken}" } },
    extra: { url: "mock://extra" },
  };
  const merged = migrateConfig(mixed);
  assert.equal(merged.changed, true);
  assert.deepEqual(merged.movedResources, ["extra"]);
  assert.equal(merged.migratedCredentialReferences, 1);
  assert.deepEqual(merged.config, {
    $schema: "./ballast.config.schema.json",
    resources: {
      main: { accessToken: "{credential:main.accessToken}" },
      extra: { url: "mock://extra" },
    },
  });
});

test("CLI preflight migrates a legacy config file in place", () => {
  const legacy = {
    $schema: "./ballast.config.schema.json",
    main: { url: "mock://main" },
  };
  withTempConfig(legacy, (configPath) => {
    const result = runCli(["preflight", "examples/obs/index.ts", configPath]);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.match(result.stderr, /Migrated .*moved 1 resource config under "resources"/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      $schema: "./ballast.config.schema.json",
      resources: { main: { url: "mock://main" } },
    });
  });
});

test("CLI schema migrates a legacy config before writing the new schema reference", () => {
  const legacy = {
    $schema: "./old.json",
    credentials: { twitch: { oauth: "twitch.tv" } },
    broadcaster: {
      auth: {
        type: "accessToken",
        accessToken: "{oauth:twitch.accessToken}",
      },
    },
  };
  withTempConfig(legacy, (configPath) => {
    const result = runCli(["schema", "examples/twitch/index.ts", configPath]);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.match(result.stderr, /moved 1 resource config under "resources"/);
    assert.match(result.stderr, /updated 1 credential reference/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      $schema: "./.ballast/ballast.config.schema.json",
      credentials: { twitch: { oauth: "twitch.tv" } },
      resources: {
        broadcaster: {
          auth: {
            type: "accessToken",
            accessToken: "{credential:twitch.accessToken}",
          },
        },
      },
    });
  });
});
