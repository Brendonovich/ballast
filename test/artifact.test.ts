import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";
import test from "node:test";
import { MessageChannel } from "node:worker_threads";
import { NodePath } from "@effect/platform-node";
import { Effect, Fiber, Stream } from "effect";
import { connect } from "@ballast/artifact";
import {
  artifactPageUrl,
  artifactProjectId,
  artifactStableToken,
} from "../packages/cli/src/artifacts/url.ts";
import {
  makeArtifactRpcClient,
  planScript,
  runScript,
  type ArtifactHost,
} from "@ballast/core";
import { DashboardApi } from "./artifact-api.fixture.ts";
import { DashboardApi as ExampleDashboardApi } from "../examples/artifact/src/api.ts";

const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "packages/cli/src/cli.ts");
const apiFixture = resolve(root, "test/artifact-api.fixture.ts");
const urlFixture = resolve(root, "test/artifact-url.fixture.ts");
const artifactExample = resolve(root, "examples/artifact");
const artifactExampleEntry = resolve(artifactExample, "index.ts");

const freePort = (): Promise<number> =>
  new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });

const waitFor = async <A>(
  label: string,
  check: () => Promise<A | undefined>,
  timeoutMs = 15_000,
): Promise<A> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch {
      // retry
    }
    await new Promise((resolveTimeout) => setTimeout(resolveTimeout, 100));
  }
  throw new Error("Timed out waiting for " + label);
};

const stopChild = (child: ChildProcess): Promise<void> =>
  new Promise((resolveStop) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveStop();
      return;
    }
    child.once("exit", () => resolveStop());
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 2000).unref();
  });

test("plan records artifacts, API procedures and stores; placeholder URLs record unresolved", async () => {
  const manifest = await Effect.runPromise(
    planScript(artifactExampleEntry, []).pipe(Effect.provide(NodePath.layer)),
  );
  assert.equal(manifest.artifacts?.[0]?.name, "dashboard");
  assert.equal(manifest.artifacts?.[0]?.entry, "./artifacts/dashboard/main.tsx");
  assert.deepEqual(
    manifest.api?.procedures.map((procedure) => procedure.name),
    ["Snapshot", "ResetCounters", "Events"],
  );
  assert.equal(manifest.api?.procedures.find((procedure) => procedure.name === "Events")?.stream, true);
  assert.deepEqual(
    manifest.stores?.map((store) => store.name + ":" + store.kind),
    ["sceneSwitches:counter"],
  );

  const noHost = await Effect.runPromise(
    planScript(urlFixture, []).pipe(Effect.provide(NodePath.layer)),
  );
  assert.equal(noHost.unresolved?.length, 1);
  assert.equal(noHost.unresolved?.[0]?.path, "artifact:overlay");
  assert.match(noHost.artifacts?.[1]?.entry ?? "", /unresolved\/artifacts\/overlay/);

  const host: ArtifactHost = {
    origin: "http://127.0.0.1:47831",
    stableToken: "a1.demo.test",
  };
  const withHost = await Effect.runPromise(
    planScript(urlFixture, [], { artifactHost: host }).pipe(Effect.provide(NodePath.layer)),
  );
  assert.equal(withHost.unresolved, undefined);
  assert.equal(
    withHost.artifacts?.[1]?.entry,
    "http://127.0.0.1:47831/a/a1.demo.test/overlay/index.html?background=transparent",
  );

  await assert.rejects(
    () =>
      Effect.runPromise(
        runScript(urlFixture, [], {}).pipe(Effect.provide(NodePath.layer)),
      ),
    /Artifact "overlay" has no URL/,
  );
  await Effect.runPromise(
    runScript(urlFixture, [], {}, { artifactHost: host }).pipe(Effect.provide(NodePath.layer)),
  );
});

test("runScript serves API calls, streams and counters over the artifact port", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const channel = new MessageChannel();
        const fiber = yield* Effect.forkChild(
          runScript(apiFixture, [], {}, { artifactPort: channel.port2 }).pipe(
            Effect.provide(NodePath.layer),
          ),
        );
        const client = yield* makeArtifactRpcClient(channel.port1, DashboardApi);
        const before = yield* client.Get();
        assert.equal(before, 2);
        assert.equal(yield* client.Increment(), 3);
        const ticks = yield* client.Ticks().pipe(Stream.runCollect);
        assert.deepEqual([...ticks], [1, 2, 3]);
        yield* Fiber.interrupt(fiber);
      }),
    ),
  );
});

test(
  "built artifact page, stable URLs, API streams and metadata work through the runner",
  async () => {
    const projectParent = mkdtempSync(resolve(root, ".artifact-test-"));
    const project = resolve(projectParent, "project");
    cpSync(artifactExample, project, { recursive: true });
    rmSync(resolve(project, ".ballast"), { recursive: true, force: true });
    const port = await freePort();
    const env: Record<string, string | undefined> = {
      ...process.env,
      BALLAST_ARTIFACT_PORT: String(port),
    };
    delete env["NODE_TEST_CONTEXT"];
    delete env["NODE_CHANNEL_FD"];
    let child: ChildProcess | undefined;
    try {
      const start = async () => {
        child = spawn(process.execPath, [cli, "run", resolve(project, "index.ts")], {
          cwd: root,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.stdout?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        await waitFor("artifact page", async () => {
          if (child?.exitCode !== null && child?.exitCode !== undefined) {
            throw new Error("runner exited: " + output);
          }
          const secretPath = resolve(project, ".ballast/artifact-secret");
          if (!existsSync(secretPath)) return undefined;
          const secret = readFileSync(secretPath, "utf8").trim();
          if (secret.length !== 64) return undefined;
          const token = artifactStableToken(secret, artifactProjectId(project));
          const pageUrl = artifactPageUrl("http://127.0.0.1:" + String(port), token, "dashboard");
          const response = await fetch(pageUrl);
          if (!response.ok) return undefined;
          return { token, pageUrl, html: await response.text() };
        });
      };

      await (async () => {
        await start();
        const secret = readFileSync(resolve(project, ".ballast/artifact-secret"), "utf8").trim();
        const token = artifactStableToken(secret, artifactProjectId(project));
        const pageUrl = artifactPageUrl("http://127.0.0.1:" + String(port), token, "dashboard");
        const page = await fetch(pageUrl);
        assert.equal(page.status, 200);
        const html = await page.text();
        assert.match(html, /id="root"/);
        assert.match(html, /bootstrap\.js/);
        const script = await fetch(new URL("main.js", pageUrl));
        assert.equal(script.status, 200);
        const scriptText = await script.text();
        assert.match(scriptText, /Stream dashboard/);

        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* connect(ExampleDashboardApi, {
                token,
                rpcUrl: "ws://127.0.0.1:" + String(port) + "/rpc?token=" + encodeURIComponent(token),
                metadataUrl:
                  "ws://127.0.0.1:" + String(port) + "/metadata?token=" + encodeURIComponent(token),
              });
              const snapshot = yield* client.api.Snapshot();
              const reset = yield* client.api.ResetCounters();
              const one = yield* client.api.Events().pipe(Stream.take(1), Stream.runCollect);
              const projectInfo = yield* client.metadata.Project();
              const units = yield* client.metadata.Units();
              return { snapshot, reset, one: [...one], projectInfo, units };
            }).pipe(Effect.orDie),
          ),
        );
        assert.ok(result.snapshot.sceneSwitches > 0);
        assert.equal(result.reset, 0);
        assert.equal(result.one.length, 1);
        assert.equal(result.projectInfo.status, "running");
        assert.ok(result.units.some((unit) => unit.kind === "artifact" && unit.name === "dashboard"));
        assert.ok(result.units.some((unit) => unit.kind === "api"));
        assert.ok(result.units.some((unit) => unit.kind === "store" && unit.name === "sceneSwitches"));

        const requestLog = readFileSync(
          resolve(project, ".ballast/logs/artifact-requests.jsonl"),
          "utf8",
        )
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as {
            artifact?: string;
            channel: string;
            procedure: string;
            payload: unknown;
          });
        assert.ok(
          requestLog.some(
            (entry) =>
              entry.artifact === "dashboard" &&
              entry.channel === "api" &&
              entry.procedure === "Snapshot" &&
              entry.payload === null,
          ),
        );
        assert.ok(
          requestLog.some(
            (entry) => entry.channel === "api" && entry.procedure === "ResetCounters",
          ),
        );
        assert.ok(
          requestLog.some(
            (entry) => entry.channel === "api" && entry.procedure === "Events",
          ),
        );
        assert.ok(
          requestLog.some(
            (entry) => entry.channel === "metadata" && entry.procedure === "Project",
          ),
        );

        // Restart on the same port: the stable URL and counter state survive.
        await stopChild(child!);
        child = undefined;
        await start();
        const restartedPage = await fetch(pageUrl);
        assert.equal(restartedPage.status, 200);
        const restarted = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* connect(ExampleDashboardApi, {
                token,
                rpcUrl: "ws://127.0.0.1:" + String(port) + "/rpc?token=" + encodeURIComponent(token),
                metadataUrl:
                  "ws://127.0.0.1:" + String(port) + "/metadata?token=" + encodeURIComponent(token),
              });
              return yield* client.api.Snapshot();
            }).pipe(Effect.orDie),
          ),
        );
        assert.equal(typeof restarted.sceneSwitches, "number");
      })();
    } finally {
      if (child !== undefined) await stopChild(child);
      rmSync(projectParent, { recursive: true, force: true });
    }
  },
);
