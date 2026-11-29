import { describe, expect, it } from "@effect/vitest";
import { parseAssignment } from "../src/connection-config.ts";

describe("connection CLI arguments", () => {
  it("parses key=value assignments", () => {
    expect(parseAssignment("example/main=ws://127.0.0.1:4455", "--connection")).toEqual({
      key: "example/main",
      value: "ws://127.0.0.1:4455",
    });
    expect(() => parseAssignment("missing-equals", "--connection")).toThrow(
      "expected key=value",
    );
  });
});
