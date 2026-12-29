/** A declaration's source location. */
export interface DeclarationSource {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

const parseFrame = (line: string): DeclarationSource | undefined => {
  const match = line.match(/\(?((?:file:\/\/)?[^()\s]+):(\d+):(\d+)\)?$/);
  if (match === null) return undefined;
  const file = match[1];
  if (file === undefined || file.startsWith("node:")) return undefined;
  return {
    file: file.startsWith("file://") ? file.slice("file://".length) : file,
    line: Number(match[2]),
    column: Number(match[3]),
  };
};

/** Capture the first stack frame outside this helper. */
export const captureSource = (skip = 1): DeclarationSource | undefined => {
  const stack = new Error().stack;
  if (stack === undefined) return undefined;
  const frames = stack
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const frame = parseFrame(line);
      return frame === undefined ? [] : [frame];
    });
  return frames[skip];
};
