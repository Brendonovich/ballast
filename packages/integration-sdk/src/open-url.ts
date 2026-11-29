import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stdio from "effect/Stdio";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

/**
 * Open a URL in the user's browser, but only on an interactive terminal
 * outside CI. Any failure is a warning, never an authorization failure.
 */
export const defaultOpenUrl = (
  url: string,
): Effect.Effect<void, never, ChildProcessSpawner | Stdio.Stdio> =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    const spawner = yield* ChildProcessSpawner;
    const isTerminal = yield* stdio.stdoutIsTerminal;
    const ci = yield* Config.String("CI").pipe(
      Config.option,
      Effect.map((value) => Option.contains(value, "1")),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!isTerminal || ci) return;
    const command =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    yield* spawner.exitCode(ChildProcess.make(command, args)).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          console.warn("Could not open the browser: " + cause.message);
        }),
      ),
    );
  });
