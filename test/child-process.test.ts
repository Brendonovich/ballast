import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect, Exit, Fiber } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { runScript } from "@ballast/core";
import {
  forceWindowsHideCommand,
  withWindowsConsoleHidden,
} from "../packages/core/src/child-process.ts";
import { childProcessState } from "./child-process.fixture.ts";

const fixture = resolve(import.meta.dirname, "./child-process.fixture.ts");

test("the runtime provides ChildProcessSpawner to the program and subscription producers", async () => {
  childProcessState.program = false;
  childProcessState.producer = false;
  const fiber = Effect.runFork(
    runScript(fixture, [], {}).pipe(Effect.provide(NodePath.layer)),
  );
  for (
    let i = 0;
    i < 100 && !(childProcessState.program && childProcessState.producer);
    i++
  ) {
    await Effect.runPromise(Effect.sleep("10 millis"));
  }
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(childProcessState.program, true);
  assert.equal(childProcessState.producer, true);
});

test("runtime commands force windowsHide while preserving other options and pipelines", () => {
  const command = ChildProcess.make("powershell.exe", ["-NoProfile"], {
    detached: true,
    windowsHide: false,
    cwd: "C:\\temp",
  });
  const hidden = forceWindowsHideCommand(command);
  assert.equal(ChildProcess.isStandardCommand(hidden), true);
  if (ChildProcess.isStandardCommand(hidden)) {
    assert.equal(hidden.options.windowsHide, true);
    assert.equal(hidden.options.detached, true);
    assert.equal(hidden.options.cwd, "C:\\temp");
  }

  const pipeline = ChildProcess.pipeTo(
    ChildProcess.make("ping.exe", ["192.168.0.10"], { detached: true }),
    ChildProcess.make("findstr.exe", ["Reply"], { windowsHide: false }),
  );
  const hiddenPipeline = forceWindowsHideCommand(pipeline);
  assert.equal(ChildProcess.isPipedCommand(hiddenPipeline), true);
  if (ChildProcess.isPipedCommand(hiddenPipeline)) {
    assert.equal(ChildProcess.isStandardCommand(hiddenPipeline.left), true);
    assert.equal(ChildProcess.isStandardCommand(hiddenPipeline.right), true);
    if (
      ChildProcess.isStandardCommand(hiddenPipeline.left) &&
      ChildProcess.isStandardCommand(hiddenPipeline.right)
    ) {
      assert.equal(hiddenPipeline.left.options.windowsHide, true);
      assert.equal(hiddenPipeline.right.options.windowsHide, true);
    }
  }
});

test("the runtime spawner forwards transformed commands to the underlying spawner", async () => {
  const seen: Array<ChildProcess.Command> = [];
  const base = ChildProcessSpawner.make((command) => {
    seen.push(command);
    return Effect.die(new Error("stop before spawning"));
  });
  const wrapped = withWindowsConsoleHidden(base);
  const command = ChildProcess.make("ping.exe", ["192.168.0.10"], {
    detached: true,
    windowsHide: false,
  });
  const exit = await Effect.runPromise(Effect.exit(Effect.scoped(wrapped.spawn(command))));
  assert.equal(Exit.isFailure(exit), true);
  const forwarded = seen[0];
  assert.ok(forwarded !== undefined);
  assert.equal(ChildProcess.isStandardCommand(forwarded), true);
  if (ChildProcess.isStandardCommand(forwarded)) {
    assert.equal(forwarded.options.windowsHide, true);
    assert.equal(forwarded.options.detached, true);
  }
});
