// ADR-2 import-boundary rules (docs/architecture.md#adr-2,
// docs/process/boundary-waivers.md), registered by eslint.config.mjs under the
// `pharos/` plugin and covered by scripts/__tests__/eslint-config-ratchet.test.ts.
import { dirname, isAbsolute, relative, resolve } from "node:path";

export function isWithinPath(parentDir, candidatePath) {
  const relativePath = relative(parentDir, candidatePath);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function staticStringExpression(expr) {
  if (!expr) return null;
  if (expr.type === "Literal") return typeof expr.value === "string" ? expr.value : null;
  if (expr.type === "TemplateLiteral") {
    let result = "";
    for (let index = 0; index < expr.quasis.length; index++) {
      const cooked = expr.quasis[index].value.cooked;
      if (typeof cooked !== "string") return null;
      result += cooked;
      if (index < expr.expressions.length) {
        const part = staticStringExpression(expr.expressions[index]);
        if (part === null) return null;
        result += part;
      }
    }
    return result;
  }
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    const left = staticStringExpression(expr.left);
    const right = staticStringExpression(expr.right);
    return left !== null && right !== null ? left + right : null;
  }
  if (
    expr.type === "ParenthesizedExpression"
    || expr.type === "TSAsExpression"
    || expr.type === "TSTypeAssertion"
    || expr.type === "TSSatisfiesExpression"
    || expr.type === "TSNonNullExpression"
  ) {
    return staticStringExpression(expr.expression);
  }
  return null;
}

export function staticImportSpecifier(node) {
  if (node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
    return typeof node.source?.value === "string" ? node.source.value : null;
  }
  if (node.type === "TSImportType") {
    return typeof node.source?.value === "string" ? node.source.value : null;
  }
  if (node.type === "TSExternalModuleReference") {
    return typeof node.expression?.value === "string" ? node.expression.value : null;
  }
  if (node.type === "ImportExpression") {
    return staticStringExpression(node.source);
  }
  if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require") {
    return staticStringExpression(node.arguments[0]);
  }
  return null;
}

export const architectureBoundaryRules = {
  "require-shared-alias": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        alias: "ADR-2: imports into root shared/ from src/, worker/ or functions/ must use @shared/*, not relative paths.",
      },
    },
    create(context) {
      const sharedRoot = resolve(process.cwd(), "shared");

      function check(node) {
        const specifier = staticImportSpecifier(node);
        if (!specifier || (!specifier.startsWith("./") && !specifier.startsWith("../"))) return;
        const target = resolve(dirname(context.filename), specifier);
        if (isWithinPath(sharedRoot, target)) context.report({ node, messageId: "alias" });
      }

      return {
        ImportDeclaration: check,
        ExportNamedDeclaration: check,
        ExportAllDeclaration: check,
        ImportExpression: check,
        // staticImportSpecifier() returns null for every call except require().
        CallExpression: check,
        TSImportType: check,
        TSExternalModuleReference: check,
      };
    },
  },
  "frontend-dynamic-import-boundaries": {
    meta: { type: "problem", schema: [], messages: { worker: "ADR-2: non-Worker code must not import worker/src/**." } },
    create(context) {
      // Static declarations are covered by no-restricted-imports; this rule owns
      // the forms that rule cannot see: import(), require(), import("...").T and
      // `import x = require(...)`.
      function check(node) {
        const specifier = staticImportSpecifier(node);
        if (!specifier) return;
        const target = specifier.startsWith(".")
          ? resolve(dirname(context.filename), specifier)
          : resolve(process.cwd(), specifier);
        if (isWithinPath(resolve(process.cwd(), "worker/src"), target)) {
          context.report({ node, messageId: "worker" });
        }
      }

      return {
        ImportExpression: check,
        CallExpression: check,
        TSImportType: check,
        TSExternalModuleReference: check,
      };
    },
  },
  "worker-import-boundaries": {
    meta: {
      type: "problem",
      schema: [
        {
          type: "object",
          properties: {
            libCronValueImportBaseline: { type: "object", additionalProperties: { type: "integer", minimum: 1 } },
          },
          additionalProperties: false,
        },
      ],
      messages: {
        workerFrontend: "ADR-2: worker code must not import frontend src/** modules; promote runtime-neutral logic into shared/**.",
        apiCron: "Worker API and cron modules must not import each other; move shared logic into worker/src/lib or shared/**.",
        libCron: "ADR-2: worker/src/lib must not value-import worker/src/cron; move the helper into worker/src/lib or shared/** (type-only imports are allowed).",
        staleLibCron: "Shrink-only lib -> cron baseline allows {{allowed}} value import(s) here, but only {{actual}} remain; lower or remove the entry in eslint.config.mjs.",
      },
    },
    create(context) {
      const filename = context.filename;
      const normalizedFilename = filename.replaceAll("\\", "/");
      const workerRoot = resolve(process.cwd(), "worker/src");
      const apiRoot = resolve(workerRoot, "api");
      const cronRoot = resolve(workerRoot, "cron");
      const inTests = normalizedFilename.includes("/__tests__/");
      const inLib = !inTests && isWithinPath(resolve(workerRoot, "lib"), filename);
      const relPath = relative(process.cwd(), filename).replaceAll("\\", "/");
      const allowedLibCron = context.options[0]?.libCronValueImportBaseline?.[relPath] ?? 0;
      const libCronNodes = [];

      function isTypeOnly(node) {
        if (node.type === "TSImportType") return true;
        if (node.type === "TSExternalModuleReference") {
          return node.parent?.type === "TSImportEqualsDeclaration" && node.parent.importKind === "type";
        }
        if (node.importKind === "type" || node.exportKind === "type") return true;
        const specifiers = node.specifiers ?? [];
        return specifiers.length > 0
          && specifiers.every((specifier) => specifier.importKind === "type" || specifier.exportKind === "type");
      }

      function check(node) {
        const specifier = staticImportSpecifier(node);
        if (!specifier) return;
        if (specifier.includes("@/") || specifier.includes("src/")) {
          context.report({ node, messageId: "workerFrontend" });
        }
        if (inTests || !specifier.startsWith(".")) return;
        const target = resolve(dirname(filename), specifier);
        const apiToCron = isWithinPath(apiRoot, filename) && isWithinPath(cronRoot, target);
        const cronToApi = isWithinPath(cronRoot, filename) && isWithinPath(apiRoot, target);
        if (apiToCron || cronToApi) context.report({ node, messageId: "apiCron" });
        if (inLib && isWithinPath(cronRoot, target) && !isTypeOnly(node)) libCronNodes.push(node);
      }

      return {
        ImportDeclaration: check,
        ExportNamedDeclaration: check,
        ExportAllDeclaration: check,
        ImportExpression: check,
        CallExpression: check,
        TSImportType: check,
        TSExternalModuleReference: check,
        "Program:exit"(programNode) {
          for (const node of libCronNodes.slice(allowedLibCron)) context.report({ node, messageId: "libCron" });
          if (libCronNodes.length < allowedLibCron) {
            context.report({
              node: programNode,
              loc: { line: 1, column: 0 },
              messageId: "staleLibCron",
              data: { allowed: String(allowedLibCron), actual: String(libCronNodes.length) },
            });
          }
        },
      };
    },
  },
};
