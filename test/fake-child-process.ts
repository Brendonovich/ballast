import { Effect, Sink, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export interface FakeCommandResult {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

export interface FakeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export interface FakeSpawnerOptions {
  readonly respond: (args: ReadonlyArray<string>, command: string) => FakeCommandResult | "hang";
}

export interface FakeSpawner {
  readonly spawner: ReturnType<typeof ChildProcessSpawner.make>;
  readonly calls: Array<FakeCommand>;
}

const encoder = new TextEncoder();

export const makeFakeSpawner = (options: FakeSpawnerOptions): FakeSpawner => {
  const calls: Array<FakeCommand> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) {
      return Effect.die(new Error("fake spawner only supports standard commands"));
    }
    const args = command.args.map((arg) => String(arg));
    calls.push({ command: command.command, args });
    const response = options.respond(args, command.command);
    if (response === "hang") return Effect.never;
    const stdoutBytes = response.stdout === undefined ? [] : [encoder.encode(response.stdout)];
    const stderrBytes = response.stderr === undefined ? [] : [encoder.encode(response.stderr)];
    const exitCode = ChildProcessSpawner.ExitCode(response.exitCode ?? 0);
    const stdout = Stream.make(...stdoutBytes);
    const stderr = Stream.make(...stderrBytes);
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.succeed(exitCode),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain as Sink.Sink<void, Uint8Array, never, never>,
      stdout,
      stderr,
      all: Stream.make(...stdoutBytes, ...stderrBytes),
      getInputFd: () => Sink.drain as Sink.Sink<void, Uint8Array, never, never>,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
    return Effect.succeed(handle);
  });
  return { spawner, calls };
};
