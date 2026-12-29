import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import type { StoreHostService } from "@ballast/core";

interface CounterFile {
  readonly version: 1;
  readonly kind: "counter";
  readonly value: number;
}

const storePath = (projectRoot: string, name: string): string =>
  join(projectRoot, ".ballast", "stores", encodeURIComponent(name) + ".json");

const readCounter = (file: string): number | undefined => {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const value = parsed as { readonly kind?: unknown; readonly value?: unknown };
    if (value.kind !== "counter") return undefined;
    return typeof value.value === "number" && Number.isFinite(value.value)
      ? value.value
      : undefined;
  } catch {
    return undefined;
  }
};

const writeCounter = (file: string, value: number): void => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + ".tmp";
  const payload: CounterFile = { version: 1, kind: "counter", value };
  writeFileSync(temp, JSON.stringify(payload) + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(temp, file);
};

/** Counter persistence under <projectRoot>/.ballast/stores/<name>.json. */
export const makeFileStoreHost = (projectRoot: string): StoreHostService => ({
  load: (spec) =>
    Effect.sync(() => readCounter(storePath(projectRoot, spec.name)) ?? spec.initial ?? 0),
  setCounter: (name, value) =>
    Effect.sync(() => {
      writeCounter(storePath(projectRoot, name), value);
      return value;
    }),
  increment: (name, by, initial) =>
    Effect.sync(() => {
      const file = storePath(projectRoot, name);
      const next = (readCounter(file) ?? initial) + by;
      writeCounter(file, next);
      return next;
    }),
});
