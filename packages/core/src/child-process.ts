import { ChildProcess, ChildProcessSpawner } from "effect/process";

const forceWindowsHideCommand = (
  command: ChildProcess.Command,
): ChildProcess.Command => {
  if (ChildProcess.isStandardCommand(command)) {
    return ChildProcess.make(command.command, command.args, {
      ...command.options,
      windowsHide: true,
    });
  }
  if (ChildProcess.isPipedCommand(command)) {
    return ChildProcess.pipeTo(
      forceWindowsHideCommand(command.left),
      forceWindowsHideCommand(command.right),
      command.options,
    );
  }
  return command;
};

/**
 * Wrap a child process spawner so commands never open a console window on
 * Windows, including commands that opt into `detached` or pass
 * `windowsHide: false`. `windowsHide` has no effect on other platforms.
 */
export const withWindowsConsoleHidden = (
  spawner: ReturnType<typeof ChildProcessSpawner.make>,
): ReturnType<typeof ChildProcessSpawner.make> =>
  ChildProcessSpawner.make((command) =>
    spawner.spawn(forceWindowsHideCommand(command)),
  );

export { forceWindowsHideCommand };
