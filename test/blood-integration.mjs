import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startMockObs } from "./blood-mock-obs.mjs";

const root = resolve(import.meta.dirname, "..");
const binary = join(root, ".build/ballast");

function spawnCapture(args, options = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(binary, args, {
      cwd: root,
      env: { ...process.env, NO_COLOR: "1", ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 15000);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}

function tempConfig(value) {
  const dir = mkdtempSync(join(tmpdir(), "ballast-blood-"));
  const path = join(dir, "ballast.config.json");
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return { dir, path };
}

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    console.error(error);
    process.exitCode = 1;
    throw error;
  }
}

await check("inspect lists packages, resources, subscriptions, and requests", async () => {
  const text = await spawnCapture(["inspect"]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /@ballast\/core/);
  assert.match(text.stdout, /@ballast\/obs/);
  assert.match(text.stdout, /@ballast\/twitch/);
  assert.match(text.stdout, /obs\.connection/);
  assert.match(text.stdout, /twitch\.account/);
  assert.match(text.stdout, /password\?: string/);
  assert.match(text.stdout, /auth: one of/);
  assert.match(text.stdout, /clientCredentials:/);
  assert.match(text.stdout, /type: "clientCredentials"/);
  assert.match(text.stdout, /CurrentProgramSceneChanged/);
  assert.match(text.stdout, /ChatMessage \(channel\.chat\.message\)/);
  assert.match(text.stdout, /sendChatMessage/);

  const twitch = await spawnCapture(["inspect", "twitch"]);
  assert.equal(twitch.code, 0, twitch.stderr);
  assert.match(twitch.stdout, /@ballast\/twitch/);
  assert.doesNotMatch(twitch.stdout, /@ballast\/obs/);

  const json = await spawnCapture(["inspect", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  const obs = parsed.packages.find((pkg) => pkg.name === "@ballast/obs");
  assert.ok(obs);
  assert.equal(obs.resources[0].kind, "obs.connection");
  assert.ok(obs.subscriptions.some((s) => s.name === "CurrentProgramSceneChanged"));
  assert.ok(obs.requests.some((r) => r.name === "GetSceneList"));
  const twitchPkg = parsed.packages.find((pkg) => pkg.name === "@ballast/twitch");
  assert.ok(twitchPkg);
  const chat = twitchPkg.subscriptions.find((s) => s.name === "ChatMessage");
  assert.equal(chat.type, "channel.chat.message");
  assert.deepEqual(chat.scopes, ["user:read:chat"]);
  const send = twitchPkg.requests.find((r) => r.name === "sendChatMessage");
  assert.equal(send.method, "POST");
  assert.equal(send.path, "/chat/messages");

  const missing = await spawnCapture(["inspect", "missing"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Unknown package "missing"/);
});
await check("plan matches the expected OBS manifest and opens no socket", async () => {
  const result = await spawnCapture(["plan", "examples/obs/index.ts"]);
  assert.equal(result.code, 0, result.stderr);
  const manifest = JSON.parse(result.stdout.trim());
  assert.deepEqual(manifest, {
    declarations: [
      {
        id: "main",
        kind: "obs.connection",
        configSchema: {
          dialect: "draft-2020-12",
          schema: {
            type: "object",
            properties: {
              url: { type: "string" },
              password: { anyOf: [{ type: "string" }, { type: "null" }] },
            },
            required: ["url"],
            additionalProperties: true,
          },
          definitions: {},
        },
        requirements: [],
      },
    ],
    configSchema: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        $schema: { type: "string" },
        credentials: {
          type: "object",
          description: "OAuth credentials keyed by user-defined id",
          additionalProperties: {
            oneOf: [
              {
                type: "object",
                properties: {
                  oauth: {
                    type: "string",
                    description:
                      'OAuth site domain or domain/subpath for this credential, e.g. "twitch.tv" or "twitch.tv/bot"',
                    pattern: "^(https?://)?(www\\.)?twitch\\.tv(/.*)?$",
                  },
                  serviceUrl: { anyOf: [{ type: "string" }, { type: "null" }] },
                  clientId: { anyOf: [{ type: "string" }, { type: "null" }] },
                  userId: { anyOf: [{ type: "string" }, { type: "null" }] },
                  validateUrl: { anyOf: [{ type: "string" }, { type: "null" }] },
                  scopes: {
                    anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
                  },
                },
                required: ["oauth"],
                additionalProperties: true,
              },
            ],
          },
        },
        resources: {
          type: "object",
          description: "Resource configs keyed by resource id",
          properties: {
            main: {
              type: "object",
              properties: {
                url: { type: "string" },
                password: { anyOf: [{ type: "string" }, { type: "null" }] },
              },
              required: ["url"],
              additionalProperties: true,
            },
          },
          required: ["main"],
          additionalProperties: false,
        },
      },
      required: ["resources"],
      additionalProperties: false,
    },
  });
});

await check("plan reports bridge startup diagnostics when Node cannot be started", async () => {
  const result = await spawnCapture(["plan", "examples/obs/index.ts"], {
    env: { BALLAST_NODE: "/nonexistent/ballast-node-override" },
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Could not start Node script bridge/);
  assert.match(result.stderr, /No such file or directory/);
  assert.match(result.stderr, /node: \/nonexistent\/ballast-node-override \(BALLAST_NODE\) \(not found\)/);
  assert.match(result.stderr, /entry: /);
  assert.match(result.stderr, /hook: /);
  assert.match(result.stderr, /NODE_DEBUG=child_process/);
});

await check("plan retries a transient bridge failure and surfaces node stderr when retries fail", async () => {
  if (process.platform === "win32") return;
  const { dir } = tempConfig({});
  const marker = join(dir, "attempted");
  const shellQuote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
  const flaky = join(dir, "flaky-node.sh");
  writeFileSync(
    flaky,
    `#!/bin/sh
if [ ! -f ${shellQuote(marker)} ]; then
  : > ${shellQuote(marker)}
  echo transient-bridge-failure >&2
  exit 42
fi
exec ${shellQuote(process.execPath)} "$@"
`,
    { mode: 0o755 },
  );
  const ok = await spawnCapture(["plan", "examples/obs/index.ts"], {
    env: { BALLAST_NODE: flaky },
  });
  assert.equal(ok.code, 0, ok.stderr);
  assert.ok(existsSync(marker));
  assert.ok(JSON.parse(ok.stdout.trim()).declarations.length > 0);

  const alwaysFail = join(dir, "fail-node.sh");
  writeFileSync(
    alwaysFail,
    `#!/bin/sh
echo boom-from-node-loader >&2
exit 42
`,
    { mode: 0o755 },
  );
  const failed = await spawnCapture(["plan", "examples/obs/index.ts"], {
    env: { BALLAST_NODE: alwaysFail },
  });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /Script bridge exited before connecting/);
  assert.match(failed.stderr, /after 2 attempts/);
  assert.match(failed.stderr, /boom-from-node-loader/);
});

await check("plan rejects a duplicate resource id across kinds", async () => {
  const result = await spawnCapture(["plan", "test/duplicate-id.fixture.ts"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Resource id "shared" is already used by a "obs\.connection" resource/);
});

await check("preflight validates config, env refs, and never connects", async () => {
  const valid = tempConfig({ resources: { main: { url: "ws://localhost:4455" } } });
  const ok = await spawnCapture(["preflight", "examples/obs/index.ts", valid.path]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /Resources/);
  assert.match(ok.stdout, /✓ main \(obs\.connection\)/);
  assert.match(ok.stdout, /preflight passed/);

  const envConfig = tempConfig({ resources: { main: { url: "{env:BALLAST_BLOOD_TEST_URL}" } } });
  const envOk = await spawnCapture(["preflight", "examples/obs/index.ts", envConfig.path], {
    env: { BALLAST_BLOOD_TEST_URL: "ws://localhost:4455" },
  });
  assert.equal(envOk.code, 0, envOk.stderr);
  assert.match(envOk.stdout, /preflight passed/);

  const missingConfig = tempConfig({ resources: { main: { url: "{env:BALLAST_BLOOD_TEST_UNSET}" } } });
  const missing = await spawnCapture(["preflight", "examples/obs/index.ts", missingConfig.path]);
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /Environment variable "BALLAST_BLOOD_TEST_UNSET" is not set/);
  assert.match(missing.stdout, /main\.url/);

  const invalidConfig = tempConfig({ resources: { main: { url: 123 } } });
  const invalid = await spawnCapture(["preflight", "examples/obs/index.ts", invalidConfig.path]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stdout, /Invalid config/);
});

await check("preflight auto-migrates a legacy config file", async () => {
  const legacy = tempConfig({
    $schema: "./ballast.config.schema.json",
    main: { url: "ws://localhost:4455" },
  });
  const result = await spawnCapture(["preflight", "examples/obs/index.ts", legacy.path]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(legacy.path, "utf8")), {
    $schema: "./ballast.config.schema.json",
    resources: { main: { url: "ws://localhost:4455" } },
  });
});

await check("schema writes the draft-07 config schema and sets $schema", async () => {
  const { dir, path } = tempConfig({
    $schema: "./old.json",
    resources: { main: { url: "ws://localhost:4455" } },
  });
  const result = await spawnCapture(["schema", "examples/obs/index.ts", path]);
  assert.equal(result.code, 0, result.stderr);
  const schemaPath = join(dir, "ballast.config.schema.json");
  assert.ok(existsSync(schemaPath));
  assert.match(result.stdout, new RegExp(`schema: ${schemaPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  const printedSchema = JSON.parse(readFileSync(schemaPath, "utf8"));
  const manifest = JSON.parse((await spawnCapture(["plan", "examples/obs/index.ts"])).stdout);
  assert.deepEqual(printedSchema, manifest.configSchema);
  const configText = readFileSync(path, "utf8");
  assert.ok(configText.includes('"$schema": "./ballast.config.schema.json"'));
  assert.ok(configText.indexOf('"$schema"') < configText.indexOf('"resources"'));
  const config = JSON.parse(configText);
  assert.deepEqual(config, {
    $schema: "./ballast.config.schema.json",
    resources: { main: { url: "ws://localhost:4455" } },
  });
});

await check("run executes OBS calls and script logs in plain mode", async () => {
  const server = await startMockObs();
  try {
    const { path } = tempConfig({ resources: { main: { url: `ws://127.0.0.1:${server.port}` } } });
    const result = await spawnCapture(["run", "blood/fixtures/run-calls.ts", path]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /cycled 2 scenes/);
    assert.match(result.stdout, /done/);
    const identify = server.requests.find((r) => r.kind === "identify");
    assert.ok(identify);
    assert.equal(identify.data.rpcVersion, 1);
    const requests = server.requests.filter((r) => r.kind === "request");
    assert.deepEqual(
      requests.map((r) => ({ type: r.requestType, data: r.requestData })),
      [
        { type: "GetSceneList", data: null },
        { type: "SetCurrentProgramScene", data: { sceneName: "Live" } },
        { type: "SetCurrentProgramScene", data: { sceneName: "Backup" } },
      ],
    );
  } finally {
    await server.close();
  }
});

await check("run delivers OBS events to top-level subscriptions", async () => {
  const server = await startMockObs();
  try {
    const { path } = tempConfig({ resources: { main: { url: `ws://127.0.0.1:${server.port}` } } });
    const child = spawn(binary, ["run", "blood/fixtures/run-sub.ts", path], {
      cwd: root,
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !stdout.includes("Program scene: Live")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.match(stdout, /Program scene: Live/, `stdout=${stdout} stderr=${stderr}`);
    child.kill("SIGINT");
    await new Promise((resolve) => child.on("exit", resolve));
  } finally {
    await server.close();
  }
});

await check("run reconnects OBS and waiting calls continue", async () => {
  const server = await startMockObs({ dropAfterScene: "First", dropDelayMs: 40 });
  try {
    const { path } = tempConfig({ resources: { main: { url: `ws://127.0.0.1:${server.port}` } } });
    const result = await spawnCapture(["run", "blood/fixtures/run-wait-reconnect.ts", path], { timeoutMs: 12000 });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /second call ok/);
    assert.match(result.stdout, /done/);
    assert.ok(server.connections.length >= 2, `connections=${server.connections.length}`);
    const requests = server.requests.filter((r) => r.kind === "request");
    assert.ok(requests.some((r) => r.requestData && r.requestData.sceneName === "First"));
    assert.ok(requests.some((r) => r.requestData && r.requestData.sceneName === "Second"));
    assert.ok(requests.find((r) => r.requestData && r.requestData.sceneName === "Second").connection >= 2);
  } finally {
    await server.close();
  }
});

await check("run rejects invalid config before connecting", async () => {
  const server = await startMockObs();
  try {
    const { path } = tempConfig({ resources: { main: { url: 42 } } });
    const result = await spawnCapture(["run", "blood/fixtures/run-calls.ts", path]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Invalid config for resource "main"/);
    assert.equal(server.connections.length, 0);
  } finally {
    await server.close();
  }
});

console.log(`# ${passed} integration checks passed`);