import assert from "node:assert/strict";
import test, { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
// @ts-expect-error Oxlint JS plugins are plain JavaScript without declarations.
import plugin from "../packages/core/oxlint.plugin.js";

RuleTester.describe = describe;
RuleTester.it = it;
const ruleTester = new RuleTester({ eslintCompat: true });

const rule = (name: string): Parameters<RuleTester["run"]>[1] => plugin.rules[name];

ruleTester.run("no-module-scope-let", rule("no-module-scope-let"), {
  valid: [
    "const value = 1;",
    "export const value = 1;",
    "function helper() { let local = 0; return local; }",
    "for (let index = 0; index < 3; index += 1) {}",
  ],
  invalid: [
    {
      code: "let counter = 0;",
      errors: [{ messageId: "noModuleScopeLet", data: { kind: "let" } }],
    },
    {
      code: "var counter = 0;",
      errors: [{ messageId: "noModuleScopeLet", data: { kind: "var" } }],
    },
    {
      code: "export let counter = 0;",
      errors: [{ messageId: "noModuleScopeLet", data: { kind: "let" } }],
    },
  ],
});

ruleTester.run("no-state-ref-params", rule("no-state-ref-params"), {
  valid: [
    "export function readState(value: number): Ref.Ref<boolean> { return value > 0; }",
    "export function readEffect(effect: Effect.Effect<void>): Effect.Effect<void> { return effect; }",
    "const make = (state: { count: number }) => state.count;",
  ].map((code) => ({ code, filename: "test.ts" })),
  invalid: [
    {
      code: "export function readRef(ref: Ref.Ref<boolean>) { return ref; }",
      filename: "test.ts",
      errors: [{ messageId: "noStateRefParam" }],
    },
    {
      code: "const readRef = (ref: Ref<number>) => ref;",
      filename: "test.ts",
      errors: [{ messageId: "noStateRefParam" }],
    },
    {
      code: "export function readState(state: SubscriptionRef.SubscriptionRef<string>) { return state; }",
      filename: "test.ts",
      errors: [{ messageId: "noStateRefParam" }],
    },
    {
      code: "export function readMany(refs: Array<Ref<number>>) { return refs; }",
      filename: "test.ts",
      errors: [{ messageId: "noStateRefParam" }],
    },
    {
      code: "class Store { set(state: SubscriptionRef<string>) { return state; } }",
      filename: "test.ts",
      errors: [{ messageId: "noStateRefParam" }],
    },
    {
      code: "export function destructured({ state }: { state: Ref<number> }) { return state; }",
      filename: "test.ts",
      errors: [{ messageId: "noStateRefParam" }],
    },
  ],
});

ruleTester.run("no-effect-run", rule("no-effect-run"), {
  valid: [
    {
      code: "import { Effect } from 'effect'; Effect.fork(program); Effect.forkDetach(program);",
      filename: "test.ts",
    },
    {
      code: "import * as Effect from 'effect/Effect'; Effect.forkScoped(program);",
      filename: "test.ts",
    },
  ],
  invalid: [
    {
      code: "import { Effect } from 'effect'; Effect.runPromise(program);",
      filename: "test.ts",
      errors: [{ messageId: "noEffectRun", data: { name: "runPromise" } }],
    },
    {
      code: "import * as E from 'effect/Effect'; E.runFork(program);",
      filename: "test.ts",
      errors: [{ messageId: "noEffectRun", data: { name: "runFork" } }],
    },
    {
      code: "import { Effect as E } from 'effect'; E.runSync(program);",
      filename: "test.ts",
      errors: [{ messageId: "noEffectRun", data: { name: "runSync" } }],
    },
    {
      code: "import { runPromise as run } from 'effect/Effect'; run(program);",
      filename: "test.ts",
      errors: [{ messageId: "noEffectRun", data: { name: "runPromise" } }],
    },
    {
      code: "import { Effect } from 'effect'; Effect['runCallback'](program);",
      filename: "test.ts",
      errors: [{ messageId: "noEffectRun", data: { name: "runCallback" } }],
    },
  ],
});

ruleTester.run("no-module-effect-gen", rule("no-module-effect-gen"), {
  valid: [
    {
      code: "import { Effect } from 'effect'; export const program = Effect.fn(function* () { return 1; });",
      filename: "test.ts",
    },
    {
      code: "import { Effect } from 'effect'; export const program = () => Effect.succeed(1);",
      filename: "test.ts",
    },
    {
      code: "import { Effect } from 'effect'; export const program = () => { const nested = () => Effect.gen(function* () { return 1; }); return nested; };",
      filename: "test.ts",
    },
    {
      code: "import { Effect } from 'effect'; export const program = Effect.fn(function* () { const inner = () => Effect.gen(function* () { return 1; }); return yield* inner(); });",
      filename: "test.ts",
    },
  ],
  invalid: [
    {
      code: "import { Effect } from 'effect'; export function program() { return Effect.gen(function* () { return 1; }); }",
      filename: "test.ts",
      errors: [{ messageId: "noModuleEffectGen", data: { name: "program" } }],
    },
    {
      code: "import { Effect } from 'effect'; export const program = () => Effect.gen(function* () { return 1; });",
      filename: "test.ts",
      errors: [{ messageId: "noModuleEffectGen", data: { name: "program" } }],
    },
    {
      code: "import * as E from 'effect/Effect'; const program = function () { return E.gen(function* () { return 1; }); };",
      filename: "test.ts",
      errors: [{ messageId: "noModuleEffectGen", data: { name: "program" } }],
    },
    {
      code: "import { Effect as Fx } from 'effect'; export default function program() { return Fx.gen(function* () { return 1; }); }",
      filename: "test.ts",
      errors: [{ messageId: "noModuleEffectGen", data: { name: "program" } }],
    },
    {
      code: "import { gen } from 'effect/Effect'; export function program() { return gen(function* () { return 1; }); }",
      filename: "test.ts",
      errors: [{ messageId: "noModuleEffectGen", data: { name: "program" } }],
    },
  ],
});

ruleTester.run("no-impure-jsx", rule("no-impure-jsx"), {
  valid: [
    {
      code: "const view = () => <div>{current()}</div>;",
      filename: "artifacts/dashboard/main.tsx",
    },
    {
      code: "const view = () => <button onClick={() => Date.now()}>Reset</button>;",
      filename: "artifacts/dashboard/main.tsx",
    },
    {
      code: "const view = () => <div>{format(Date.parse('2026-01-01'))}</div>;",
      filename: "artifacts/dashboard/main.tsx",
    },
  ],
  invalid: [
    {
      code: "const view = () => <div>{Date.now()}</div>;",
      filename: "artifacts/dashboard/main.tsx",
      errors: [{ messageId: "noImpureJsx", data: { name: "Date.now" } }],
    },
    {
      code: "const view = () => <span title={Math.random()} />;",
      filename: "artifacts/dashboard/main.tsx",
      errors: [{ messageId: "noImpureJsx", data: { name: "Math.random" } }],
    },
    {
      code: "const view = () => <time>{new Date().toISOString()}</time>;",
      filename: "artifacts/dashboard/main.tsx",
      errors: [{ messageId: "noImpureJsx", data: { name: "new Date" } }],
    },
    {
      code: "const view = () => <div>{performance.now()}</div>;",
      filename: "artifacts/dashboard/main.tsx",
      errors: [{ messageId: "noImpureJsx", data: { name: "performance.now" } }],
    },
    {
      code: "const view = () => <div>{globalThis.Date.now()}</div>;",
      filename: "artifacts/dashboard/main.tsx",
      errors: [{ messageId: "noImpureJsx", data: { name: "Date.now" } }],
    },
  ],
});

test("plugin metadata includes all Ballast rules", () => {
  assert.equal(plugin.meta.name, "ballast");
  assert.deepEqual(
    Object.keys(plugin.rules).sort(),
    [
      "no-effect-run",
      "no-impure-jsx",
      "no-module-effect-gen",
      "no-module-scope-let",
      "no-state-ref-params",
    ],
  );
});
