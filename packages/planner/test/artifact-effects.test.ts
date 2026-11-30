import { describe, expect, it } from "vitest";
import {
  effectReturnDiagnostics,
  SOLID_EFFECT_RETURN_MESSAGE,
} from "../src/artifact-effects.ts";

const check = (source: string) =>
  effectReturnDiagnostics([{ file: "artifacts/dashboard/main.tsx", source }]);

describe("artifact effect return check", () => {
  it("reports a concise apply that returns a call's value", () => {
    const diagnostics = check(
      [
        'import { createEffect } from "solid-js";',
        "declare const el: HTMLElement;",
        "createEffect(() => 1, () => el.scrollIntoView({ block: \"end\" }));",
      ].join("\n"),
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toEqual({
      file: "artifacts/dashboard/main.tsx",
      line: 3,
      column: 23,
      message: SOLID_EFFECT_RETURN_MESSAGE,
      kind: "artifact",
    });
  });

  it("reports the effect arm of an EffectBundle", () => {
    const diagnostics = check(
      [
        'import { createEffect } from "solid-js";',
        "declare const setValue: (value: number) => void;",
        "createEffect(() => 1, { effect: (value) => setValue(value) });",
      ].join("\n"),
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.line).toBe(3);
  });

  it("follows aliased imports", () => {
    const diagnostics = check(
      [
        'import { createEffect as effect } from "solid-js";',
        "declare const read: () => number;",
        "declare const el: HTMLElement;",
        "effect(() => read(), () => el.scrollIntoView());",
      ].join("\n"),
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.line).toBe(4);
  });

  it("follows a namespace import", () => {
    const diagnostics = check(
      [
        'import * as solid from "solid-js";',
        "declare const el: HTMLElement;",
        "solid.createEffect(() => 1, () => el.scrollIntoView());",
        "solid.onSettled(() => el.scrollIntoView());",
      ].join("\n"),
    );

    expect(diagnostics.map((diagnostic) => diagnostic.line)).toEqual([3, 4]);
  });

  it("accepts block bodies", () => {
    const diagnostics = check(
      [
        'import { createEffect } from "solid-js";',
        "declare const el: HTMLElement;",
        "createEffect(() => 1, () => {",
        "  el.scrollIntoView();",
        "});",
      ].join("\n"),
    );

    expect(diagnostics).toEqual([]);
  });

  it("accepts a concise apply that returns a cleanup function", () => {
    const diagnostics = check(
      [
        'import { createEffect } from "solid-js";',
        "declare const el: HTMLElement;",
        "createEffect(() => 1, () => () => {",
        '  el.title = "x";',
        "});",
      ].join("\n"),
    );

    expect(diagnostics).toEqual([]);
  });

  it("ignores memos, non-Solid helpers and unparsable files", () => {
    const memo = check(
      [
        'import { createMemo } from "solid-js";',
        "declare const count: () => number;",
        "createMemo(() => count() * 2);",
      ].join("\n"),
    );
    const local = check(
      ["declare function createEffect(compute: () => number, apply: () => void): void;", "createEffect(() => 1, () => 2);"].join(
        "\n",
      ),
    );
    const broken = check('import { createEffect } from "solid-js";\ncreateEffect(() => 1, () =>');

    expect(memo).toEqual([]);
    expect(local).toEqual([]);
    expect(broken).toEqual([]);
  });

  it("reports every effect helper shape in a file", () => {
    const diagnostics = check(
      [
        'import { createEffect, createRenderEffect, createTrackedEffect, onSettled } from "solid-js";',
        "declare const el: HTMLElement;",
        "createEffect(() => 1, () => el.scrollIntoView());",
        "createRenderEffect(() => 1, () => el.scrollIntoView());",
        "createTrackedEffect(() => el.scrollIntoView());",
        "onSettled(() => el.scrollIntoView());",
      ].join("\n"),
    );

    expect(diagnostics.map((diagnostic) => diagnostic.line)).toEqual([3, 4, 5, 6]);
  });
});
