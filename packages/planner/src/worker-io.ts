import { realpath } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { isAbsolute, relative, sep } from "node:path";
import { rolldown } from "rolldown";
import { parseSync, Visitor } from "rolldown/utils";
import type { ESTree } from "rolldown/utils";
import type { Plugin } from "rolldown";
import type { TypecheckDiagnostic } from "./typecheck.ts";

/**
 * Worker code runs in Node, so `fetch`, `WebSocket`, the timer globals,
 * `JSON.parse` and `node:*` all exist and typecheck (the worker tsconfig has
 * `@types/node`). They sit outside the Effect fiber: nothing interrupts them
 * when a unit's scope closes on reload or stop, their failures bypass unit
 * containment, and AI authors reach for them instead of Effect's equivalents.
 * These rules check project worker code; artifacts, dependencies and files
 * outside the project are not scanned.
 */
export const EFFECT_GLOBAL_IO_FETCH_MESSAGE =
  "EFFECT_GLOBAL_IO: do not call the global `fetch` in worker code (casting globalThis does not make it safe). " +
  "Use effect/http: `const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))`, " +
  "then `http.get(url)` and decode with `HttpClientResponse.schemaBodyJson(Schema)`. " +
  'Import `FetchHttpClient`, `HttpClient` and `HttpClientResponse` from "effect/http".';

export const EFFECT_GLOBAL_IO_WEBSOCKET_MESSAGE =
  "EFFECT_GLOBAL_IO: do not use the global `WebSocket` in worker code (casting globalThis does not make it safe). " +
  'Use effect/socket: `Socket.makeWebSocket(url)` (or `Socket.layerWebSocket(url)`) from "effect/socket", provided with ' +
  "`Socket.layerWebSocketConstructorGlobal`; write with `socket.writer` and read with `Socket.toStream(socket)`. " +
  "If the endpoint is a connection the user binds, use the websocket integration (`@ballast/module-websocket`) instead.";

export const EFFECT_GLOBAL_TIMER_MESSAGE =
  "EFFECT_GLOBAL_TIMER: do not use the global `setTimeout`/`setInterval` in worker code. Their callbacks run " +
  "outside the fiber, so a reload or stop does not interrupt them and their failures bypass unit containment. " +
  'Use `Effect.sleep`, `Effect.repeat(effect, Schedule.spaced("5 seconds"))`, `Effect.retry` or `Stream.tick`; ' +
  "use `Ballast.Timer` for delays that must survive a restart.";

export const EFFECT_DURABLE_SLEEP_MESSAGE =
  "EFFECT_DURABLE_SLEEP: `Effect.sleep`/`Effect.delay` for a minute or more does not survive a restart, a closed " +
  "laptop or the service stopping: the delay lives only while the worker generation does. Declare " +
  "`const timer = yield* Ballast.Timer.subscribe(name, PayloadSchema, handler)` in init, schedule it from the " +
  "handler with `yield* timer.after(key, duration, payload)`, and put the work after the delay in the timer " +
  "handler (decision 0006). Shorter in-handler waits are fine.";

export const EFFECT_NODE_BUILTIN_MESSAGE =
  "EFFECT_NODE_BUILTIN: worker code imported the Node built-in `%s`. Node APIs work on the user's machine, but " +
  "they bypass Effect: a reload or stop does not interrupt them and their failures are untyped. Prefer the " +
  "Effect module that does the same job: `effect/FileSystem` (files), `effect/Path` (paths), `effect/process` " +
  "(spawning commands), `effect/http` (`HttpServer`) or `effect/socket`. Keep `node:*` only when Effect has " +
  "no equivalent.";

export const EFFECT_UNTYPED_JSON_MESSAGE =
  "EFFECT_UNTYPED_JSON: `JSON.parse(...)` was cast to a type without validating it. `JSON.parse` returns " +
  "`any`, so `as`/`<T>`/`!` claims a shape nothing checked. Decode it instead: " +
  "`const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(MySchema))(text)` " +
  "(`Schema.decodeUnknownSync` outside an Effect), or for an HTTP response " +
  "`yield* HttpClientResponse.schemaBodyJson(MySchema)(response)`. Import `Schema` from \"effect\".";

const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(["globalThis", "window", "self", "global"]);

const GLOBAL_MESSAGES: ReadonlyMap<string, string> = new Map([
  ["fetch", EFFECT_GLOBAL_IO_FETCH_MESSAGE],
  ["WebSocket", EFFECT_GLOBAL_IO_WEBSOCKET_MESSAGE],
  ["setTimeout", EFFECT_GLOBAL_TIMER_MESSAGE],
  ["setInterval", EFFECT_GLOBAL_TIMER_MESSAGE],
]);

/** One minute: matches the guide's durable-work boundary and decision 0006. */
const DURABLE_SLEEP_MILLIS = 60_000;

const UNIT_MILLIS: ReadonlyMap<string, number> = new Map([
  ["nanos", 1 / 1_000_000],
  ["micros", 1 / 1_000],
  ["millis", 1],
  ["seconds", 1_000],
  ["minutes", 60_000],
  ["hours", 3_600_000],
  ["days", 86_400_000],
  ["weeks", 604_800_000],
]);

/** `Duration` string input, e.g. `"5 minutes"` (see Duration.fromInputUnsafe). */
const DURATION_STRING = /^(-?\d+(?:\.\d+)?)\s+(nanos?|micros?|millis?|seconds?|minutes?|hours?|days?|weeks?)$/;

const UNIT_OF: Readonly<Record<string, string>> = {
  nano: "nanos",
  micro: "micros",
  milli: "millis",
  second: "seconds",
  minute: "minutes",
  hour: "hours",
  day: "days",
  week: "weeks",
};

const durationStringMillis = (value: string): number | undefined => {
  const match = DURATION_STRING.exec(value);
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = match[2];
  if (unit === undefined || !Number.isFinite(amount)) return undefined;
  const plural = UNIT_OF[unit.replace(/s$/, "")];
  const factor = plural === undefined ? undefined : UNIT_MILLIS.get(plural);
  return factor === undefined ? undefined : amount * factor;
};

interface Bindings {
  /** Names bound anywhere in the file; a shadowed name is not a global. */
  readonly declared: ReadonlySet<string>;
  /** Locals that refer to the `effect` module (or its `Effect` export). */
  readonly effect: ReadonlySet<string>;
  /** Locals that refer to the `effect` module (or its `Duration` export). */
  readonly duration: ReadonlySet<string>;
}

const bindingsOf = (program: ESTree.Program): Bindings => {
  const declared = new Set<string>();
  const effect = new Set<string>();
  const duration = new Set<string>();
  const addPattern = (
    pattern: ESTree.BindingPattern | ESTree.BindingRestElement | ESTree.ParamPattern | null,
  ): void => {
    if (pattern === null) return;
    switch (pattern.type) {
      case "Identifier":
        declared.add(pattern.name);
        return;
      case "AssignmentPattern":
        addPattern(pattern.left);
        return;
      case "RestElement":
        addPattern(pattern.argument);
        return;
      case "ArrayPattern":
        for (const element of pattern.elements) addPattern(element);
        return;
      case "ObjectPattern":
        for (const property of pattern.properties) {
          addPattern(property.type === "RestElement" ? property : property.value);
        }
        return;
      case "TSParameterProperty":
        addPattern(pattern.parameter);
        return;
    }
  };
  const addFunction = (node: ESTree.Function | ESTree.ArrowFunctionExpression): void => {
    if (node.id !== null) declared.add(node.id.name);
    for (const param of node.params) addPattern(param);
  };
  new Visitor({
    ImportDeclaration: (node) => {
      const source = node.source.value;
      const module =
        source === "effect" || source === "effect/Effect" || source === "effect/Duration"
          ? source
          : undefined;
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") {
          if (module === undefined) continue;
          effect.add(specifier.local.name);
          duration.add(specifier.local.name);
          continue;
        }
        if (specifier.type !== "ImportSpecifier" || module === undefined) continue;
        const imported = specifier.imported.type === "Identifier" ? specifier.imported.name : undefined;
        if (imported === "Effect") effect.add(specifier.local.name);
        if (imported === "Duration") duration.add(specifier.local.name);
      }
    },
    ImportSpecifier: (node) => declared.add(node.local.name),
    ImportDefaultSpecifier: (node) => declared.add(node.local.name),
    ImportNamespaceSpecifier: (node) => declared.add(node.local.name),
    VariableDeclarator: (node) => addPattern(node.id),
    FunctionDeclaration: addFunction,
    FunctionExpression: addFunction,
    ArrowFunctionExpression: addFunction,
    ClassDeclaration: (node) => {
      if (node.id !== null) declared.add(node.id.name);
    },
    CatchClause: (node) => addPattern(node.param),
  }).visit(program);
  return { declared, effect, duration };
};

/** Strip parentheses and TypeScript-only wrappers such as `as`, `!` and `satisfies`. */
const unwrap = (node: ESTree.Expression): ESTree.Expression => {
  switch (node.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "TSTypeAssertion":
      return unwrap(node.expression);
    default:
      return node;
  }
};

const memberName = (node: ESTree.MemberExpression): string | undefined => {
  if (!node.computed) {
    return node.property.type === "Identifier" ? node.property.name : undefined;
  }
  const property = unwrap(node.property);
  return property.type === "Literal" && typeof property.value === "string"
    ? property.value
    : undefined;
};

const lineColumn = (source: string, offset: number): { line: number; column: number } => {
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < offset && index < source.length; index++) {
    if (source.charCodeAt(index) === 10) {
      line++;
      lineStart = index + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
};

/** A module specifier that resolves to a Node built-in, or undefined. */
const nodeBuiltinOf = (specifier: string): string | undefined =>
  specifier.startsWith("node:") || isBuiltin(specifier) ? specifier : undefined;

/** Check one worker source file. Pure; used by tests. */
export const globalIoDiagnostics = (
  file: string,
  source: string,
): ReadonlyArray<TypecheckDiagnostic> => {
  const parsed = parseSync(file, source);
  // A syntax error is the typecheck's to report; do not duplicate it.
  if (parsed.errors.length > 0) return [];
  const bindings = bindingsOf(parsed.program);
  const diagnostics: Array<TypecheckDiagnostic> = [];
  const reported = new Set<number>();
  const report = (
    offset: number,
    message: string,
    severity?: "warning",
  ): void => {
    if (reported.has(offset)) return;
    reported.add(offset);
    diagnostics.push({
      file,
      ...lineColumn(source, offset),
      message,
      kind: "worker",
      ...(severity === undefined ? {} : { severity }),
    });
  };
  const bareGlobal = (callee: ESTree.Expression): string | undefined => {
    const target = unwrap(callee);
    return target.type === "Identifier" &&
      GLOBAL_MESSAGES.has(target.name) &&
      !bindings.declared.has(target.name)
      ? target.name
      : undefined;
  };
  const isModuleMember = (
    object: ESTree.Expression,
    locals: ReadonlySet<string>,
  ): boolean => {
    const target = unwrap(object);
    return target.type === "Identifier" && locals.has(target.name);
  };
  /** A literal duration in milliseconds; undefined when not statically known. */
  const durationMillis = (argument: ESTree.Argument | undefined): number | undefined => {
    if (argument === undefined || argument.type === "SpreadElement") return undefined;
    const value = unwrap(argument);
    if (value.type === "Literal") {
      if (typeof value.value === "number") return value.value;
      if (typeof value.value === "string") return durationStringMillis(value.value);
      return undefined;
    }
    if (value.type !== "CallExpression") return undefined;
    const callee = value.callee;
    if (callee.type !== "MemberExpression" || !isModuleMember(callee.object, bindings.duration)) {
      return undefined;
    }
    const unit = memberName(callee);
    const factor = unit === undefined ? undefined : UNIT_MILLIS.get(unit);
    if (factor === undefined) return undefined;
    const amount = value.arguments[0];
    if (amount === undefined || amount.type === "SpreadElement") return undefined;
    const literal = unwrap(amount);
    return literal.type === "Literal" && typeof literal.value === "number"
      ? literal.value * factor
      : undefined;
  };
  const isJsonParse = (node: ESTree.Expression): boolean => {
    if (node.type !== "CallExpression") return false;
    const callee = node.callee;
    if (callee.type !== "MemberExpression" || memberName(callee) !== "parse") return false;
    const object = unwrap(callee.object);
    return object.type === "Identifier" && object.name === "JSON" && !bindings.declared.has("JSON");
  };
  const checkCall = (node: ESTree.CallExpression | ESTree.NewExpression): void => {
    const name = bareGlobal(node.callee);
    // `new WebSocket(...)` and calls to fetch/setTimeout/setInterval.
    if (name !== undefined && (name === "WebSocket") === (node.type === "NewExpression")) {
      const message = GLOBAL_MESSAGES.get(name);
      if (message !== undefined) report(node.start, message);
    }
    if (node.type !== "CallExpression") return;
    const callee = node.callee;
    const target = unwrap(callee);
    if (target.type === "Identifier" && target.name === "require" && !bindings.declared.has("require")) {
      const specifier = node.arguments[0];
      const value = specifier === undefined || specifier.type === "SpreadElement" ? undefined : unwrap(specifier);
      if (value?.type === "Literal" && typeof value.value === "string") {
        const builtin = nodeBuiltinOf(value.value);
        if (builtin !== undefined) report(node.start, EFFECT_NODE_BUILTIN_MESSAGE.replace("%s", builtin), "warning");
      }
      return;
    }
    if (callee.type !== "MemberExpression") return;
    const method = memberName(callee);
    if ((method === "sleep" || method === "delay") && isModuleMember(callee.object, bindings.effect)) {
      // `Effect.delay(self, duration)` and the curried `Effect.delay(duration)`.
      const millis = durationMillis(node.arguments[0]) ?? durationMillis(node.arguments[1]);
      if (millis !== undefined && millis >= DURABLE_SLEEP_MILLIS) {
        report(node.start, EFFECT_DURABLE_SLEEP_MESSAGE);
      }
      return;
    }
  };
  const checkModuleSource = (sourceNode: ESTree.StringLiteral): void => {
    const builtin = nodeBuiltinOf(sourceNode.value);
    if (builtin !== undefined) {
      report(sourceNode.start, EFFECT_NODE_BUILTIN_MESSAGE.replace("%s", builtin), "warning");
    }
  };
  const checkCast = (node: ESTree.TSAsExpression | ESTree.TSTypeAssertion | ESTree.TSNonNullExpression): void => {
    const target = unwrap(node.expression);
    if (isJsonParse(target)) report(node.start, EFFECT_UNTYPED_JSON_MESSAGE);
  };
  new Visitor({
    ImportDeclaration: (node) => checkModuleSource(node.source),
    ExportAllDeclaration: (node) => checkModuleSource(node.source),
    ExportNamedDeclaration: (node) => {
      if (node.source !== null) checkModuleSource(node.source);
    },
    ImportExpression: (node) => {
      const sourceNode = unwrap(node.source);
      if (sourceNode.type === "Literal" && typeof sourceNode.value === "string") {
        const builtin = nodeBuiltinOf(sourceNode.value);
        if (builtin !== undefined) {
          report(sourceNode.start, EFFECT_NODE_BUILTIN_MESSAGE.replace("%s", builtin), "warning");
        }
      }
    },
    CallExpression: checkCall,
    NewExpression: checkCall,
    MemberExpression: (node) => {
      const object = unwrap(node.object);
      if (object.type !== "Identifier" || !GLOBAL_OBJECTS.has(object.name)) return;
      if (bindings.declared.has(object.name)) return;
      const name = memberName(node);
      const message = name === undefined ? undefined : GLOBAL_MESSAGES.get(name);
      if (message !== undefined) report(node.start, message);
    },
    TSAsExpression: checkCast,
    TSTypeAssertion: checkCast,
    TSNonNullExpression: checkCast,
  }).visit(parsed.program);
  return diagnostics;
};

const toPosix = (value: string): string => value.split(sep).join("/");

/**
 * Check every project worker module reachable from the entry. Rolldown walks
 * the module graph; dependencies, files outside the project and artifacts are
 * left external, so only the project's own worker code is parsed.
 */
export const workerGlobalIoDiagnostics = async (
  projectRoot: string,
  entry: string,
): Promise<ReadonlyArray<TypecheckDiagnostic>> => {
  const diagnostics: Array<TypecheckDiagnostic> = [];
  // Rolldown reports resolved real paths (macOS tmpdir is a symlink).
  const root = await realpath(projectRoot).catch(() => projectRoot);
  const isWorkerFile = (id: string): boolean => {
    if (!isAbsolute(id)) return false;
    const path = toPosix(relative(root, id));
    if (path === "" || path.startsWith("../") || isAbsolute(path)) return false;
    const segments = path.split("/");
    return (
      !segments.includes("node_modules") &&
      segments[0] !== "artifacts" &&
      segments[0] !== ".ballast"
    );
  };
  const plugin: Plugin = {
    name: "ballast-effect-worker-check",
    async resolveId(source, importer, options) {
      if (!source.startsWith(".") && !isAbsolute(source)) return { id: source, external: true };
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved === null) return null;
      return isWorkerFile(resolved.id) ? resolved : { id: resolved.id, external: true };
    },
    transform(code, id) {
      if (!isWorkerFile(id) || !/\.[cm]?[jt]sx?$/.test(id)) return null;
      diagnostics.push(...globalIoDiagnostics(toPosix(relative(root, id)), code));
      return null;
    },
  };
  try {
    const bundle = await rolldown({ input: entry, platform: "node", plugins: [plugin], logLevel: "silent" });
    try {
      await bundle.generate({ format: "esm" });
    } finally {
      await bundle.close();
    }
  } catch {
    // Unparseable or unresolvable sources are the typecheck's to report.
    return [];
  }
  return diagnostics.sort((a, b) =>
    a.file === b.file ? a.line - b.line || a.column - b.column : a.file < b.file ? -1 : 1,
  );
};
