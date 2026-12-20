// ADR-2 import-boundary rules (docs/architecture.md#adr-2,
// docs/process/boundary-waivers.md), registered by eslint.config.mjs under the
// `pharos/` plugin and covered by scripts/__tests__/eslint-config-ratchet.test.ts.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
      schema: [],
      messages: {
        workerFrontend: "ADR-2: worker code must not import frontend src/** modules; promote runtime-neutral logic into shared/**.",
        apiCron: "Worker API and cron modules must not import each other; move shared logic into worker/src/lib or shared/**.",
        libCron: "ADR-2: worker/src/lib must not value-import worker/src/cron; move the helper into worker/src/lib or shared/** (type-only imports are allowed).",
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
        if (inLib && isWithinPath(cronRoot, target) && !isTypeOnly(node)) context.report({ node, messageId: "libCron" });
      }

      return {
        ImportDeclaration: check,
        ExportNamedDeclaration: check,
        ExportAllDeclaration: check,
        ImportExpression: check,
        CallExpression: check,
        TSImportType: check,
        TSExternalModuleReference: check,
      };
    },
  },
};

export const repoRoot = resolve(import.meta.dirname, "../../..");
const contractsRoot = realpathSync(resolve(repoRoot, "shared/contracts"));
const contractsManifest = JSON.parse(readFileSync(resolve(contractsRoot, "package.json"), "utf8"));
const contractsPublicImports = new Set(
  Object.keys(contractsManifest.exports).map((subpath) => `${contractsManifest.name}/${subpath.slice(2)}`),
);

function canonicalImportTarget(target) {
  try {
    return realpathSync(target);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    // Extensionless and not-yet-created modules still inherit their directory's symlinks.
    const parent = dirname(target);
    return parent === target ? target : resolve(canonicalImportTarget(parent), relative(parent, target));
  }
}

function physicalImportTarget(filename, specifier) {
  let target;
  if (specifier.startsWith(".")) target = resolve(dirname(filename), specifier);
  else if (isAbsolute(specifier)) target = resolve(specifier);
  else if (specifier.startsWith("@shared/")) target = resolve(repoRoot, "shared", specifier.slice("@shared/".length));
  else if (specifier.startsWith("@/")) target = resolve(repoRoot, "src", specifier.slice(2));
  else if (specifier.startsWith("shared/")) target = resolve(repoRoot, specifier);
  else if (specifier.startsWith("file:")) target = fileURLToPath(specifier);
  else return null;
  return canonicalImportTarget(target);
}

export const moduleRules = {
  "no-dynamic-shared-alias": {
    meta: { type: "problem", schema: [], fixable: "code" },
    create(context) {
      function check(node) {
        const specifier = staticImportSpecifier(node);
        if (!specifier?.startsWith("@shared/")) return;
        const target = physicalImportTarget(context.filename, specifier);
        const literal = node.type === "ImportExpression" && node.source.type === "Literal";
        const safe = literal && target && isWithinPath(resolve(repoRoot, "shared/lib"), target);
        context.report({
          node, message: "Use relative paths within shared/lib.",
          fix: safe ? (fixer) => {
            const path = relative(dirname(context.filename), target).replaceAll("\\", "/");
            return fixer.replaceText(node.source, JSON.stringify(path.startsWith(".") ? path : "./" + path));
          } : undefined,
        });
      }
      return { ImportExpression: check, CallExpression: check, TSImportType: check, TSExternalModuleReference: check };
    },
  },
  "shared-types-imports": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        broad: "Import from @shared/types/<module>; the @shared/types barrel was removed and must not come back.",
        dependency: "shared/types and shared/contracts modules must not import shared/lib modules.",
      },
    },
    create(context) {
      const filename = context.filename;
      const inSharedTypes = (isWithinPath(resolve(process.cwd(), "shared/types"), filename)
        || isWithinPath(contractsRoot, filename))
        && !filename.replaceAll("\\", "/").includes("/__tests__/")
        && !/\.test\.tsx?$/.test(filename);
      function check(node) {
        const specifier = staticImportSpecifier(node);
        if (!specifier) return;
        if (specifier === "@shared/types") context.report({ node, messageId: "broad" });
        if (inSharedTypes && (
          specifier === "@shared/lib" || specifier.startsWith("@shared/lib/")
          || (specifier.startsWith(".") && isWithinPath(resolve(process.cwd(), "shared/lib"), resolve(dirname(filename), specifier)))
        )) {
          context.report({ node, messageId: "dependency" });
        }
      }
      return { ImportDeclaration: check, ExportNamedDeclaration: check, ExportAllDeclaration: check,
        ImportExpression: check, CallExpression: check, TSImportType: check, TSExternalModuleReference: check };
    },
  },
  "contracts-imports": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        public: "Import contracts only through exact @pharos/contracts exported subpaths; package-root, private, alias and physical imports bypass the public API.",
        dependency: "Contract sources may import only zod and relative modules within shared/contracts.",
        dynamic: "Contract sources require literal module specifiers so their dependency boundary can be checked.",
      },
    },
    create(context) {
      const filename = context.filename;
      // Package tests are consumers of the public exports, not package implementation.
      const inContracts = isWithinPath(contractsRoot, canonicalImportTarget(filename))
        && !filename.replaceAll("\\", "/").includes("/__tests__/")
        && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filename);
      function check(node) {
        if (node.type === "CallExpression" && (node.callee.type !== "Identifier" || node.callee.name !== "require")) return;
        const specifier = staticImportSpecifier(node);
        if (!specifier) {
          if (inContracts && (node.type === "ImportExpression" || node.type === "CallExpression")) {
            context.report({ node, messageId: "dynamic" });
          }
          return;
        }
        const target = physicalImportTarget(filename, specifier);
        const throughWorkspaceLink = /(?:^|[/\\])node_modules[/\\]@pharos[/\\]contracts(?:[/\\]|$)/.test(specifier);
        if (inContracts) {
          if (specifier !== "zod" && !(specifier.startsWith(".") && !throughWorkspaceLink
            && target && isWithinPath(contractsRoot, target))) {
            context.report({ node, messageId: "dependency" });
          }
        } else if (
          ((specifier === contractsManifest.name || specifier.startsWith(`${contractsManifest.name}/`))
            && !contractsPublicImports.has(specifier))
          || specifier === "@shared/contracts" || specifier.startsWith("@shared/contracts/")
          || throughWorkspaceLink
          || (target && isWithinPath(contractsRoot, target))
        ) {
          context.report({ node, messageId: "public" });
        }
      }
      return {
        ImportDeclaration: check,
        ExportNamedDeclaration: check,
        ExportAllDeclaration: check,
        ImportExpression: check,
        CallExpression: check,
        TSImportType: check,
        TSExternalModuleReference: check,
      };
    },
  },
};
