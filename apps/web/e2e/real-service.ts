import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const webRoot = fileURLToPath(new URL("..", import.meta.url));
export const realServiceInfoPath = join(webRoot, "test-results", "real-service.json");

export interface RealServiceInfo {
  readonly url: string;
  readonly token: string;
  readonly pid: number;
  readonly projectsDir: string;
  readonly tempRoot: string;
  readonly approvals: {
    readonly accessibility: boolean;
  };
  readonly connections: {
    readonly keyboard: string | undefined;
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const readConnections = (
  value: unknown,
): { readonly keyboard: string | undefined } => {
  if (!isRecord(value)) return { keyboard: undefined };
  return { keyboard: optionalString(value["keyboard"]) };
};

export const readRealServiceInfo = (): RealServiceInfo | undefined => {
  try {
    const value: unknown = JSON.parse(readFileSync(realServiceInfoPath, "utf8"));
    if (!isRecord(value)) return undefined;
    if (
      typeof value["url"] !== "string" ||
      typeof value["token"] !== "string" ||
      typeof value["pid"] !== "number" ||
      typeof value["projectsDir"] !== "string" ||
      typeof value["tempRoot"] !== "string"
    ) {
      return undefined;
    }
    const approvals = value["approvals"];
    if (
      typeof approvals !== "object" ||
      approvals === null ||
      !("accessibility" in approvals) ||
      typeof approvals.accessibility !== "boolean"
    ) {
      return undefined;
    }
    return {
      url: value["url"],
      token: value["token"],
      pid: value["pid"],
      projectsDir: value["projectsDir"],
      tempRoot: value["tempRoot"],
      approvals: {
        accessibility: approvals.accessibility,
      },
      connections: readConnections(value["connections"]),
    };
  } catch {
    return undefined;
  }
};
