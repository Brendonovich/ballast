#!/usr/bin/env -S node --experimental-strip-types --no-warnings=ExperimentalWarning
// The CLI talks to `@ballast/planner`; TypeScript files are run directly via
// Node's built-in type stripping (Node >= 22.18), so no build step is needed.
import { rmSync } from "node:fs";
import * as Effect from "effect/Effect";
import { CliError, Command } from "effect/cli";
import { NodeRuntime } from "@effect/platform-node";
import { Commands } from "./cli.ts";
import { NodePlatformLayer } from "./platform.ts";
import { AGENT_VERSION } from "./service/config.ts";
import { applyTestOnboarding } from "./test-onboarding.ts";

const testOnboarding = applyTestOnboarding();
if (testOnboarding?.created === true) {
  process.stderr.write(
    `ballast: BALLAST_TEST_ONBOARDING: fresh install in ${testOnboarding.root}\n` +
      `  reuse it from another shell with BALLAST_TEST_ONBOARDING=1 BALLAST_TEST_ONBOARDING_ROOT=${testOnboarding.root}\n`,
  );
}

const formatError = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
};

const main = Command.run(Commands, { version: AGENT_VERSION }).pipe(
  Effect.catch((error) =>
    Effect.sync(() => {
      // Help is presented by the CLI; only a failed invocation exits non-zero.
      if (CliError.isCliError(error) && error._tag === "ShowHelp") {
        if (error.errors.length > 0) process.exitCode = 1;
        return;
      }
      process.stderr.write(`ballast: ${formatError(error)}\n`);
      process.exitCode = 1;
    }),
  ),
  Effect.catchDefect((defect) =>
    Effect.sync(() => {
      process.stderr.write(`ballast: ${formatError(defect)}\n`);
      process.exitCode = 1;
    }),
  ),
  Effect.provide(NodePlatformLayer),
);

NodeRuntime.runMain(main, {
  disableErrorReporting: true,
  teardown: (exit, _onExit) => {
    // A foreground `serve` that made the test root removes it; a CLI that
    // started a background service leaves it to that service's run.
    if (testOnboarding?.created === true && process.argv[2] === "serve") {
      rmSync(testOnboarding.root, { recursive: true, force: true });
    }
    const code = typeof process.exitCode === "number" ? process.exitCode : 0;
    if (exit._tag === "Success") {
      process.exit(code);
    } else {
      process.exit(code === 0 ? 1 : code);
    }
  },
});
