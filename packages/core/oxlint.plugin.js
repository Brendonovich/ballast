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

const isFunctionNode = (node) =>
  Boolean(
    node &&
      (node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"),
  );

const unwrapExpression = (node) => {
  let current = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "ChainExpression")
  ) {
    current = current.expression;
  }
  return current;
};

const memberPathName = (node) => {
  const current = unwrapExpression(node);
  if (!current) return undefined;
  if (current.type === "Identifier") return current.name;
  if (current.type === "MemberExpression") {
    const object = memberPathName(current.object);
    const property = memberPropertyName(current);
    if (object === undefined || property === undefined) return undefined;
    return `${object}.${property}`;
  }
  return undefined;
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
    "no-module-effect-gen": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require Effect.fn for module-level functions that return Effect.gen.",
        },
        messages: {
          noModuleEffectGen:
            "Module-level function `{{name}}` returns `Effect.gen(...)`. Use `Effect.fn` instead so its name, arguments, errors, and tracing are preserved.",
        },
      },
      create(context) {
        const namespaces = new Set();
        const directGen = new Set();

        const isGenCall = (node) => {
          const expression = unwrapExpression(node);
          if (!expression || expression.type !== "CallExpression") return false;
          const callee = expression.callee;
          if (callee?.type === "Identifier") return directGen.has(callee.name);
          if (
            callee?.type === "MemberExpression" &&
            memberPropertyName(callee) === "gen"
          ) {
            const root = rootIdentifierName(callee.object);
            return root === "Effect" || (root !== undefined && namespaces.has(root));
          }
          return false;
        };

        const returnsGen = (node) => {
          const body = node.body;
          if (!body) return false;
          if (node.type === "ArrowFunctionExpression" && body.type !== "BlockStatement") {
            return isGenCall(body);
          }
          const search = (current, isRoot = false) => {
            if (!current || typeof current !== "object") return false;
            if (Array.isArray(current)) {
              return current.some((item) => search(item, false));
            }
            if (!isRoot && isFunctionNode(current)) return false;
            if (current.type === "ReturnStatement") {
              const argument = unwrapExpression(current.argument);
              if (isGenCall(argument)) return true;
              if (
                argument?.type === "ConditionalExpression" &&
                (isGenCall(argument.consequent) || isGenCall(argument.alternate))
              ) {
                return true;
              }
            }
            for (const key of Object.keys(current)) {
              if (SKIP_KEYS.has(key)) continue;
              if (search(current[key])) return true;
            }
            return false;
          };
          return search(body, true);
        };

        const reportFunction = (node, name) => {
          if (!isFunctionNode(node) || !returnsGen(node)) return;
          context.report({
            node,
            messageId: "noModuleEffectGen",
            data: { name: name ?? "anonymous" },
          });
        };

        const inspectVariable = (declaration) => {
          if (!declaration || declaration.type !== "VariableDeclaration") return;
          for (const declarator of declaration.declarations ?? []) {
            const init = unwrapExpression(declarator.init);
            if (!isFunctionNode(init)) continue;
            const name =
              declarator.id?.type === "Identifier" ? declarator.id.name : undefined;
            reportFunction(init, name);
          }
        };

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
              if (imported === "Effect") {
                namespaces.add(local);
              } else if (imported === "gen") {
                directGen.add(local);
              }
            }
          },
          "Program:exit"(node) {
            for (const statement of node.body ?? []) {
              if (statement.type === "FunctionDeclaration") {
                reportFunction(statement, statement.id?.name);
              } else if (statement.type === "VariableDeclaration") {
                inspectVariable(statement);
              } else if (
                statement.type === "ExportNamedDeclaration" ||
                statement.type === "ExportDefaultDeclaration"
              ) {
                const declaration = statement.declaration;
                if (declaration?.type === "FunctionDeclaration") {
                  reportFunction(
                    declaration,
                    declaration.id?.name ??
                      (statement.type === "ExportDefaultDeclaration"
                        ? "default"
                        : undefined),
                  );
                } else if (declaration?.type === "VariableDeclaration") {
                  inspectVariable(declaration);
                } else if (isFunctionNode(declaration)) {
                  reportFunction(
                    declaration,
                    statement.type === "ExportDefaultDeclaration"
                      ? "default"
                      : undefined,
                  );
                }
              }
            }
          },
        };
      },
    },
    "no-impure-jsx": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow impure calls such as Date.now() directly inside JSX expressions.",
        },
        messages: {
          noImpureJsx:
            "`{{name}}` is impure and is called directly in JSX, so it re-runs on every evaluation. Compute it in a signal, memo, action, or server snapshot and pass the value into JSX.",
        },
      },
      create(context) {
        const impureNames = new Set([
          "Date",
          "Date.now",
          "Math.random",
          "performance.now",
          "crypto.randomUUID",
          "crypto.getRandomValues",
        ]);

        const normalizeName = (name) =>
          name.replace(/^(?:globalThis|global|self|window)\./, "");

        const isImpureCall = (node) => {
          const callee = memberPathName(node.callee);
          if (callee === undefined) return undefined;
          const name = normalizeName(callee);
          if (node.type === "NewExpression") {
            return name === "Date" ? `new ${name}` : undefined;
          }
          if (node.type !== "CallExpression") return undefined;
          return impureNames.has(name) ? name : undefined;
        };

        const checkExpression = (expression) => {
          if (!expression) return;
          const walk = (node) => {
            if (!node || typeof node !== "object") return;
            if (Array.isArray(node)) {
              for (const item of node) walk(item);
              return;
            }
            if (
              node.type === "FunctionDeclaration" ||
              node.type === "FunctionExpression" ||
              node.type === "ArrowFunctionExpression" ||
              node.type === "ClassDeclaration" ||
              node.type === "ClassExpression" ||
              node.type === "JSXElement" ||
              node.type === "JSXFragment"
            ) {
              return;
            }
            if (node.type === "CallExpression" || node.type === "NewExpression") {
              const name = isImpureCall(node);
              if (name !== undefined) {
                context.report({
                  node,
                  messageId: "noImpureJsx",
                  data: { name },
                });
                return;
              }
            }
            for (const key of Object.keys(node)) {
              if (SKIP_KEYS.has(key)) continue;
              walk(node[key]);
            }
          };
          walk(expression);
        };

        return {
          JSXExpressionContainer(node) {
            if (node.expression?.type === "JSXEmptyExpression") return;
            checkExpression(node.expression);
          },
          JSXSpreadAttribute(node) {
            checkExpression(node.argument);
          },
        };
      },
    },
  },
};
