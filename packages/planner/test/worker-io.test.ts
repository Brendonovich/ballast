import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { blockingDiagnostics } from "../src/typecheck.ts";
import {
  EFFECT_DURABLE_SLEEP_MESSAGE,
  EFFECT_GLOBAL_IO_FETCH_MESSAGE,
  EFFECT_GLOBAL_IO_WEBSOCKET_MESSAGE,
  EFFECT_GLOBAL_TIMER_MESSAGE,
  EFFECT_NODE_BUILTIN_MESSAGE,
  EFFECT_UNTYPED_JSON_MESSAGE,
  globalIoDiagnostics,
  workerGlobalIoDiagnostics,
} from "../src/worker-io.ts";

const messages = (source: string) =>
  globalIoDiagnostics("ballast.ts", source).map((diagnostic) => diagnostic.message);

const roots: Array<string> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("worker global I/O check", () => {
  it("rejects globalThis.fetch in worker code, even behind a cast", () => {
    expect(
      messages(
        [
          "type Fetch = (url: string) => Promise<{ ok: boolean }>;",
          "const fetchJson = globalThis.fetch as unknown as Fetch;",
          "(globalThis as unknown as { fetch: Fetch }).fetch('http://x');",
        ].join("\n"),
      ),
    ).toEqual([EFFECT_GLOBAL_IO_FETCH_MESSAGE, EFFECT_GLOBAL_IO_FETCH_MESSAGE]);
  });

  it("rejects new WebSocket and a bare fetch call", () => {
    expect(messages("new WebSocket('ws://x');\nfetch('http://x');")).toEqual([
      EFFECT_GLOBAL_IO_WEBSOCKET_MESSAGE,
      EFFECT_GLOBAL_IO_FETCH_MESSAGE,
    ]);
  });

  it("rejects global setTimeout and setInterval", () => {
    expect(messages("setInterval(() => {}, 1000);\nsetTimeout(() => {}, 1);")).toEqual([
      EFFECT_GLOBAL_TIMER_MESSAGE,
      EFFECT_GLOBAL_TIMER_MESSAGE,
    ]);
  });

  it("allows effect/http HttpClient, effect/socket and shadowing local names", () => {
    expect(
      messages(
        [
          'import { Effect } from "effect";',
          'import { FetchHttpClient, HttpClient } from "effect/http";',
          'import { Socket } from "effect/socket";',
          'import * as WebSocket from "@ballast/module-websocket";',
          "const program = Effect.gen(function* () {",
          "  const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));",
          "  yield* http.get('http://127.0.0.1:8787/state');",
          "  yield* Socket.makeWebSocket('ws://127.0.0.1:4410');",
          "});",
          "const client = WebSocket.Client('upstream');",
          "const run = (fetch: (url: string) => void) => fetch('x');",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});

describe("worker durable sleep check", () => {
  it("rejects Effect.sleep and Effect.delay of a minute or more", () => {
    expect(
      messages(
        [
          'import { Duration, Effect } from "effect";',
          "const one = Effect.sleep('5 minutes');",
          "const two = Effect.sleep(Duration.minutes(5));",
          "const three = Effect.delay(Effect.log('x'), Duration.hours(1));",
          "const four = Effect.sleep(120_000);",
        ].join("\n"),
      ),
    ).toEqual([
      EFFECT_DURABLE_SLEEP_MESSAGE,
      EFFECT_DURABLE_SLEEP_MESSAGE,
      EFFECT_DURABLE_SLEEP_MESSAGE,
      EFFECT_DURABLE_SLEEP_MESSAGE,
    ]);
  });

  it("allows short and non-literal sleeps", () => {
    expect(
      messages(
        [
          'import { Effect, Schedule } from "effect";',
          "declare const duration: number;",
          "Effect.sleep('59 seconds');",
          "Effect.sleep(59_999);",
          "Effect.sleep(duration);",
          "Effect.delay(Effect.log('x'), duration);",
          "Effect.repeat(Effect.log('x'), Schedule.spaced('5 minutes'));",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});

describe("worker untyped JSON check", () => {
  it("rejects JSON.parse cast to a type", () => {
    expect(
      messages(
        [
          "type State = { scene: string };",
          "const a = JSON.parse('{}') as State;",
          "const b = <State>JSON.parse('{}');",
          "const c = JSON.parse('{}') as unknown as State;",
          "const d = JSON.parse('{}')!;",
        ].join("\n"),
      ),
    ).toEqual([
      EFFECT_UNTYPED_JSON_MESSAGE,
      EFFECT_UNTYPED_JSON_MESSAGE,
      EFFECT_UNTYPED_JSON_MESSAGE,
      EFFECT_UNTYPED_JSON_MESSAGE,
    ]);
  });

  it("allows Schema decoding", () => {
    expect(
      messages(
        [
          'import { Effect, Schema } from "effect";',
          "const State = Schema.Struct({ scene: Schema.String });",
          "declare const text: string;",
          "const state = Effect.gen(function* () {",
          "  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(State))(text);",
          "});",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});

describe("worker Node built-in check", () => {
  it("warns about node:* and bare built-in imports without failing the check", () => {
    const diagnostics = globalIoDiagnostics(
      "ballast.ts",
      [
        'import { readFile } from "node:fs/promises";',
        'import { spawn } from "child_process";',
        'import * as path from "path";',
        'const dynamic = import("node:os");',
        'const required = require("fs");',
      ].join("\n"),
    );
    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      EFFECT_NODE_BUILTIN_MESSAGE.replace("%s", "node:fs/promises"),
      EFFECT_NODE_BUILTIN_MESSAGE.replace("%s", "child_process"),
      EFFECT_NODE_BUILTIN_MESSAGE.replace("%s", "path"),
      EFFECT_NODE_BUILTIN_MESSAGE.replace("%s", "node:os"),
      EFFECT_NODE_BUILTIN_MESSAGE.replace("%s", "fs"),
    ]);
    expect(diagnostics.every((diagnostic) => diagnostic.severity === "warning")).toBe(true);
    expect(blockingDiagnostics(diagnostics)).toEqual([]);
  });
});

describe("worker module graph", () => {
  it("checks project modules reachable from the entry and ignores artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "ballast-worker-io-"));
    roots.push(root);
    const files: Record<string, string> = {
      "ballast.ts": 'import { poll } from "./src/poll.ts";\nexport default poll;\n',
      "src/poll.ts": "export const poll = () => globalThis.fetch('http://x');\n",
      "artifacts/dashboard/main.tsx": "fetch('/api');\n",
    };
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), source, "utf8");
    }
    const diagnostics = await workerGlobalIoDiagnostics(root, join(root, "ballast.ts"));
    expect(diagnostics.map((diagnostic) => [diagnostic.file, diagnostic.line])).toEqual([
      ["src/poll.ts", 1],
    ]);
  });
});
