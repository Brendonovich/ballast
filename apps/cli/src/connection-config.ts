export type { ConnectionOptions } from "@ballast/core";

export interface Assignment {
  readonly key: string;
  readonly value: string;
}

/** Parse a `key=value` CLI argument, rejecting empty keys. */
export const parseAssignment = (assignment: string, option: string): Assignment => {
  const separator = assignment.indexOf("=");
  if (separator <= 0) {
    throw new Error(`Invalid ${option} "${assignment}"; expected key=value`);
  }
  return {
    key: assignment.slice(0, separator),
    value: assignment.slice(separator + 1),
  };
};
