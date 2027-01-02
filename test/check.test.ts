import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "packages/cli/src/cli.ts");

const runCheck = (script: string) =>
  spawnSync(process.execPath, [cli, "check", script], {
    cwd: root,
    encoding: "utf8",
  });

test("check passes a valid multi-file script with tsgo and oxlint", () => {
  const result = runCheck("fixtures/check/valid/entry.ts");
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 0, output);
  assert.match(output, /typecheck: passed/);
  assert.match(output, /lint: passed/);
  assert.match(output, /check passed/);
});

test("check reports imported-file type and lint failures from both tools", () => {
  const result = runCheck("fixtures/check/invalid/entry.ts");
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.match(output, /typecheck: failed/);
  assert.match(output, /lint: failed/);
  assert.match(output, /helper\.ts\(3,3\).*Type 'string' is not assignable to type 'number'/);
  assert.match(output, /helper\.ts:2:3: warning eslint\(no-debugger\)/);
  assert.match(output, /check failed/);
});

test("check reports actionable Effect guidance for platform capabilities", () => {
  const result = runCheck("fixtures/check/capabilities.ts");
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.match(output, /typecheck: passed/);
  assert.match(output, /lint: failed/);
  assert.match(output, /WebSocket.*effect\/socket.*Socket\.makeWebSocket/);
  assert.match(output, /globalThis\.WebSocket.*effect\/socket/);
  assert.match(output, /WebSocketStream.*effect\/socket.*SocketServer/);
  assert.match(output, /ws package\./);
  assert.match(output, /@effect\/platform-node.*SocketServer/);
  assert.match(output, /fetch.*HttpClient.*effect\/http/);
  assert.match(output, /FetchHttpClient.*Ballast runtime provides HttpClient/);
  assert.match(output, /layerWebSocketConstructorGlobal.*Ballast runtime provides Socket\.WebSocketConstructor/);
  assert.match(output, /globalThis\.fetch.*effect\/http/);
  assert.match(output, /setTimeout.*Effect\.sleep/);
  assert.match(output, /node:fs.*effect\/http.*Effect\.log/);
});

test("check rejects module-scope mutables, state ref params, and direct Effect runners", () => {
  const result = runCheck("fixtures/check/lint-abstraction.ts");
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.match(output, /typecheck: passed/);
  assert.match(output, /lint: failed/);
  assert.match(output, /ballast\(no-module-scope-let\).*Module-scope/);
  assert.match(output, /ballast\(no-state-ref-params\).*Ref or SubscriptionRef/);
  assert.match(output, /ballast\(no-effect-run\).*Effect\.fork/);
  assert.match(output, /ballast\(no-module-effect-gen\).*Effect\.fn/);
  assert.match(output, /check failed/);
});

test("check rejects impure calls directly inside artifact JSX", () => {
  const result = runCheck("fixtures/check/impure-jsx/entry.ts");
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.match(output, /typecheck: passed/);
  assert.match(output, /lint: failed/);
  assert.match(output, /main\.tsx.*ballast\(no-impure-jsx\).*Date\.now/);
  assert.match(output, /check failed/);
});

test("check guides direct logging and process stdout bypasses to Effect.log", () => {
  const result = runCheck("fixtures/check/logging.ts");
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.match(output, /typecheck: passed/);
  assert.match(output, /lint: failed/);
  assert.match(output, /console.*Use Effect\.log/);
  assert.match(output, /globalThis\.console.*Use Effect\.log/);
  assert.match(output, /process.*Effect\.log for logging/);
  assert.match(output, /check failed/);
});
