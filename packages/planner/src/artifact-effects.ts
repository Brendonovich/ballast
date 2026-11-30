import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { parseSync } from "@babel/core";
import type { TypecheckDiagnostic } from "./typecheck.ts";

/**
 * Solid 2 reports an effect's return value as its cleanup. A concise arrow in
 * an effect's apply position hands a call's result to Solid; when that is not
 * a function (a DOM call returning a Promise, for example), Solid throws
 * "… is not a function" while running the effect, the error escapes every
 * boundary and REACTIVITY_HALTED stops the whole artifact.
 *
 * TypeScript cannot catch the shape: `lib.dom` under-declares such returns,
 * and anything is assignable to a `void`-returning function type.
 */
export const SOLID_EFFECT_RETURN_MESSAGE =
  "SOLID_EFFECT_RETURN: an effect's apply function must not implicitly return a value. " +
  "Solid uses the return value as its cleanup, and a non-function (such as a Promise " +
  'from a DOM call) throws "… is not a function" and halts all reactivity. ' +
  "Wrap the body in braces; return nothing or a cleanup function.";

/** Effect helpers, keyed by the name imported from solid-js. */
const EFFECT_HELPERS: ReadonlyMap<string, number> = new Map([
  ["createEffect", 1],
  ["createRenderEffect", 1],
  ["createTrackedEffect", 0],
  ["onSettled", 0],
]);

const HELPER_MODULES: ReadonlySet<string> = new Set(["solid-js", "@ballast/artifact/solid"]);

export interface ArtifactEffectSource {
  /** Project-relative posix path, used in the diagnostic. */
  readonly file: string;
  readonly source: string;
}

interface AstNode {
  readonly type?: string;
  readonly [key: string]: unknown;
}

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

const nodeList = (value: unknown): ReadonlyArray<AstNode> =>
  Array.isArray(value) ? value.filter(isNode) : [];

/** Walk every AST node; `loc`/`start`/`end` carry no `type`, so they are skipped. */
const walk = (node: AstNode, visit: (node: AstNode) => void): void => {
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end" || key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) walk(item, visit);
    } else if (isNode(value)) {
      walk(value, visit);
    }
  }
};

const propertyName = (node: AstNode | undefined): string | undefined => {
  if (node === undefined) return undefined;
  if (typeof node.name === "string") return node.name;
  if (typeof node.value === "string") return node.value;
  return undefined;
};

const startPosition = (node: AstNode): { readonly line: number; readonly column: number } | undefined => {
  const loc = node["loc"];
  if (typeof loc !== "object" || loc === null) return undefined;
  const start = (loc as { start?: unknown }).start;
  if (typeof start !== "object" || start === null) return undefined;
  const { line, column } = start as { line?: unknown; column?: unknown };
  if (typeof line !== "number" || typeof column !== "number") return undefined;
  // Babel columns are 0-based; diagnostics are 1-based.
  return { line, column: column + 1 };
};

interface ImportedHelpers {
  /** local name -> imported name */
  readonly names: ReadonlyMap<string, string>;
  /** local namespace names (`import * as solid from "solid-js"`). */
  readonly namespaces: ReadonlySet<string>;
}

const importedHelpers = (program: AstNode): ImportedHelpers => {
  const names = new Map<string, string>();
  const namespaces = new Set<string>();
  for (const statement of nodeList(program["body"])) {
    if (statement.type !== "ImportDeclaration") continue;
    const source = statement["source"];
    if (!isNode(source) || typeof source.value !== "string") continue;
    if (!HELPER_MODULES.has(source.value)) continue;
    for (const specifier of nodeList(statement["specifiers"])) {
      if (specifier.type === "ImportNamespaceSpecifier") {
        const local = specifier["local"];
        if (isNode(local) && typeof local.name === "string" && local.name !== "") {
          namespaces.add(local.name);
        }
        continue;
      }
      if (specifier.type !== "ImportSpecifier") continue;
      const imported = propertyName(isNode(specifier["imported"]) ? specifier["imported"] : undefined);
      const local = specifier["local"];
      if (imported === undefined || !EFFECT_HELPERS.has(imported)) continue;
      if (isNode(local) && typeof local.name === "string" && local.name !== "") {
        names.set(local.name, imported);
      }
    }
  }
  return { names, namespaces };
};

/** The helper an expression calls, or undefined. */
const helperOf = (callee: unknown, helpers: ImportedHelpers): string | undefined => {
  if (!isNode(callee)) return undefined;
  if (callee.type === "Identifier" && typeof callee.name === "string") {
    return helpers.names.get(callee.name);
  }
  if (callee.type !== "MemberExpression" || callee.computed === true) return undefined;
  const object = callee["object"];
  const property = propertyName(isNode(callee["property"]) ? callee["property"] : undefined);
  if (property === undefined || !EFFECT_HELPERS.has(property)) return undefined;
  if (isNode(object) && object.type === "Identifier" && typeof object.name === "string") {
    return helpers.namespaces.has(object.name) ? property : undefined;
  }
  return undefined;
};

/**
 * A concise apply body is only safe when it is itself a function expression:
 * that function is the cleanup. Any other expression becomes the cleanup.
 */
const returnsValue = (apply: AstNode): boolean => {
  if (apply.type !== "ArrowFunctionExpression" && apply.type !== "FunctionExpression") return false;
  const body = apply["body"];
  if (!isNode(body)) return false;
  if (body.type === "BlockStatement") return false;
  return body.type !== "ArrowFunctionExpression" && body.type !== "FunctionExpression";
};

const diagnosticsInFile = (
  file: string,
  source: string,
): ReadonlyArray<TypecheckDiagnostic> => {
  let program: AstNode | undefined;
  try {
    const parsed = parseSync(source, {
      filename: file,
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ["jsx", "typescript"] },
    });
    const candidate = parsed?.program;
    program = isNode(candidate) ? candidate : undefined;
  } catch {
    // A syntax error is the typecheck's to report; do not duplicate it.
    return [];
  }
  if (program === undefined || !Object.hasOwn(program, "body")) return [];

  const helpers = importedHelpers(program);
  if (helpers.names.size === 0 && helpers.namespaces.size === 0) return [];

  const diagnostics: Array<TypecheckDiagnostic> = [];
  const report = (apply: AstNode): void => {
    const position = startPosition(apply);
    if (position === undefined) return;
    diagnostics.push({
      file,
      line: position.line,
      column: position.column,
      message: SOLID_EFFECT_RETURN_MESSAGE,
      kind: "artifact",
    });
  };

  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const helper = helperOf(node["callee"], helpers);
    if (helper === undefined) return;
    const index = EFFECT_HELPERS.get(helper);
    if (index === undefined) return;
    const apply = nodeList(node["arguments"])[index];
    if (apply === undefined) return;
    if (apply.type === "ObjectExpression") {
      for (const property of nodeList(apply["properties"])) {
        if (property.type !== "ObjectProperty" || property.computed === true) continue;
        const key = propertyName(isNode(property["key"]) ? property["key"] : undefined);
        if (key !== "effect") continue;
        const value = property["value"];
        if (isNode(value) && returnsValue(value)) report(value);
      }
      return;
    }
    if (returnsValue(apply)) report(apply);
  });

  return diagnostics;
};

/** Check parsed artifact sources. Pure; used by tests. */
export const effectReturnDiagnostics = (
  files: ReadonlyArray<ArtifactEffectSource>,
): ReadonlyArray<TypecheckDiagnostic> =>
  files.flatMap((file) => diagnosticsInFile(file.file, file.source));

const artifactSourceFiles = async (directory: string, files: Array<string>): Promise<void> => {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      await artifactSourceFiles(full, files);
    } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      files.push(full);
    }
  }
};

/**
 * Check every artifact source under `<projectRoot>/artifacts`, the same set the
 * generated artifact tsconfig covers.
 */
export const artifactEffectDiagnostics = async (
  projectRoot: string,
): Promise<ReadonlyArray<TypecheckDiagnostic>> => {
  const files: Array<string> = [];
  await artifactSourceFiles(join(projectRoot, "artifacts"), files);
  files.sort();
  const sources: Array<ArtifactEffectSource> = [];
  for (const file of files) {
    sources.push({
      file: relative(projectRoot, file).split(sep).join("/"),
      source: await readFile(file, "utf8"),
    });
  }
  return effectReturnDiagnostics(sources);
};
