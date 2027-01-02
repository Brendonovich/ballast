const STATE_REF_TYPES = new Set(["Ref", "SubscriptionRef"]);
const EFFECT_RUNNERS = new Set([
  "runCallback",
  "runCallbackWith",
  "runFork",
  "runForkWith",
  "runPromise",
  "runPromiseExit",
  "runPromiseExitWith",
  "runPromiseWith",
  "runSync",
  "runSyncExit",
  "runSyncWith",
  "runSyncExitWith",
]);
const SKIP_KEYS = new Set(["parent", "loc", "range", "start", "end", "type"]);

const typeName = (node) => {
  if (!node || typeof node !== "object") return undefined;
  if (node.type === "Identifier") return node.name;
  if (node.type === "TSQualifiedName") return typeName(node.right);
  return undefined;
};

const containsStateRef = (node, seen = new WeakSet()) => {
  if (!node || typeof node !== "object") return false;
  if (seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) {
    return node.some((item) => containsStateRef(item, seen));
  }
  if (node.type === "TSTypeReference" && STATE_REF_TYPES.has(typeName(node.typeName))) {
    return true;
  }
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    if (containsStateRef(node[key], seen)) return true;
  }
  return false;
};

const parameterNode = (parameter) => {
  let current = parameter;
  while (current) {
    if (current.type === "AssignmentPattern") current = current.left;
    else if (current.type === "RestElement") current = current.argument;
    else if (current.type === "TSParameterProperty") current = current.parameter;
    else break;
  }
  return current;
};

const parameterType = (parameter) => {
  const node = parameterNode(parameter);
  if (!node) return undefined;
  const annotation = node.typeAnnotation;
  if (!annotation) return undefined;
  return annotation.type === "TSTypeAnnotation" ? annotation.typeAnnotation : annotation;
};

const isMutableDeclaration = (statement) => {
  if (!statement) return false;
  if (statement.type === "VariableDeclaration") {
    return statement.kind === "let" || statement.kind === "var";
  }
  if (statement.type === "ExportNamedDeclaration") {
    return isMutableDeclaration(statement.declaration);
  }
  return false;
};

const rootIdentifierName = (node) => {
  let current = node;
  while (current) {
    if (current.type === "Identifier") return current.name;
    if (current.type === "MemberExpression") current = current.object;
    else return undefined;
  }
  return undefined;
};

const memberPropertyName = (node) => {
  if (!node.computed) {
    return node.property?.type === "Identifier" ? node.property.name : undefined;
  }
  const property = node.property;
  if (property?.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  if (
    property?.type === "TemplateLiteral" &&
    property.quasis?.length === 1
  ) {
    return property.quasis[0]?.value?.cooked ?? undefined;
  }
  return undefined;
};

export default {
  meta: { name: "ballast" },
  rules: {
    "no-module-scope-let": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow module-scope mutable variables in Ballast scripts.",
        },
        messages: {
          noModuleScopeLet:
            "Module-scope `{{kind}}` is shared across runtime generations and bypasses Effect lifecycle. Use Ref, SubscriptionRef, or an Effect service instead.",
        },
      },
      create(context) {
        return {
          Program(node) {
            for (const statement of node.body ?? []) {
              if (!isMutableDeclaration(statement)) continue;
              const declaration =
                statement.type === "ExportNamedDeclaration"
                  ? statement.declaration
                  : statement;
              if (!declaration) continue;
              context.report({
                node: declaration,
                messageId: "noModuleScopeLet",
                data: { kind: declaration.kind },
              });
            }
          },
        };
      },
    },
    "no-state-ref-params": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow Ref and SubscriptionRef function parameters.",
        },
        messages: {
          noStateRefParam:
            "Do not pass Ref or SubscriptionRef as a function parameter. Keep shared state in an Effect service and access it from context.",
        },
      },
      create(context) {
        const check = (node) => {
          for (const parameter of node.params ?? []) {
            if (containsStateRef(parameterType(parameter))) {
              context.report({ node: parameter, messageId: "noStateRefParam" });
            }
          }
        };
        return {
          FunctionDeclaration: check,
          FunctionExpression: check,
          ArrowFunctionExpression: check,
        };
      },
    },
    "no-effect-run": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow starting Effect runtimes directly from Ballast scripts.",
        },
        messages: {
          noEffectRun:
            "Do not call `{{name}}` directly from a Ballast script. Return the Effect, or use Effect.fork / Effect.forkScoped / Effect.forkDetach so it stays inside the Ballast runtime.",
        },
      },
      create(context) {
        const namespaces = new Set();
        const directRunners = new Map();

        return {
          ImportDeclaration(node) {
            const source =
              typeof node.source?.value === "string" ? node.source.value : "";
            if (!(source === "effect" || source.startsWith("effect/"))) return;
            for (const specifier of node.specifiers ?? []) {
              const local = specifier.local?.name;
              if (!local) continue;
              if (specifier.type === "ImportNamespaceSpecifier") {
                namespaces.add(local);
                continue;
              }
              if (specifier.type !== "ImportSpecifier") continue;
              const imported =
                specifier.imported?.name ?? specifier.imported?.value;
              if (EFFECT_RUNNERS.has(imported)) {
                directRunners.set(local, imported);
              } else if (imported === "Effect") {
                namespaces.add(local);
              }
            }
          },
          MemberExpression(node) {
            const property = memberPropertyName(node);
            if (!property || !EFFECT_RUNNERS.has(property)) return;
            const root = rootIdentifierName(node.object);
            if (root !== "Effect" && !(root && namespaces.has(root))) return;
            context.report({
              node,
              messageId: "noEffectRun",
              data: { name: property },
            });
          },
          CallExpression(node) {
            if (node.callee?.type !== "Identifier") return;
            const name = directRunners.get(node.callee.name);
            if (!name) return;
            context.report({
              node: node.callee,
              messageId: "noEffectRun",
              data: { name },
            });
          },
        };
      },
    },
  },
};
