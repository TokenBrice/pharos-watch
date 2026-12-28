import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, posix, resolve } from "node:path";
import ts from "typescript";
import { resolveLocalPackageImport } from "./package-imports.mts";
import { V9_CATALOG_DECODER_PATHS, V9_SCORE_INPUT_DATA_PATHS } from "./safety-score-v9-evaluation-data.mts";

const EVALUATOR_ENTRY = "shared/lib/safety-score-v9/evaluate-set.ts";
const POLICY_ENTRY = "shared/lib/safety-score-v9/policy.ts";
const CANDIDATE_ENTRY = "worker/src/lib/safety-score-v9/candidate.ts";
const CHUNKED_EVAL_PLAN_ENTRY = "worker/src/lib/safety-score-v9/chunked-eval-plan.ts";
const LANE_CATALOG_ENTRY = "worker/src/lib/safety-score-v9/lane-emitter-catalog.ts";
// The evaluator embeds this generated digest; hashing it would be recursive.
export const MANIFEST_PATH = "shared/data/safety-score-v9/evaluation-build-manifest-v1.ts";
const SCORE_INPUT_JSON_PATHS = new Set<string>(
  V9_SCORE_INPUT_DATA_PATHS.filter((path) => extname(path) === ".json"),
);

function resolveStaticImport(root: string, fromPath: string, specifier: string): string | null {
  const privateTarget = resolveLocalPackageImport(specifier, root);
  if (!privateTarget && !specifier.startsWith(".") && !specifier.startsWith("@shared/")) return null;
  const base = privateTarget
    ? posix.normalize(privateTarget.slice(root.length + 1))
    : specifier.startsWith("@shared/")
      ? `shared/${specifier.slice("@shared/".length)}`
      : posix.normalize(posix.join(posix.dirname(fromPath), specifier));
  // Fixed-input identity already binds the registry fingerprint separately.
  if (base === "shared/data/stablecoins/report-card-registry-fingerprint.generated") return null;
  const extension = extname(base);
  const candidates = [".js", ".ts", ".tsx", ".mts", ".json"].includes(extension)
    ? [base, ...(extension === ".js" ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`] : [])]
    : [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.mts`,
        `${base}.json`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
      ];
  if (candidates.includes(MANIFEST_PATH)) return null;
  // Generated score-input JSONs are pinned separately in V9_SCORE_INPUT_DATA_PATHS
  // and filtered out of the evaluator source list, so resolving them does not
  // require materialized JSON outputs on disk.
  const knownScoreInputJson = candidates.find((candidate) => SCORE_INPUT_JSON_PATHS.has(candidate));
  if (knownScoreInputJson) return knownScoreInputJson;
  const found = candidates.find((candidate) => {
    const absolute = resolve(root, candidate);
    return existsSync(absolute) && statSync(absolute).isFile();
  });
  if (!found) throw new Error(`Unresolved evaluation import ${specifier} from ${fromPath}`);
  return found;
}

function hasRuntimeBindings(importClause: ts.ImportClause | undefined): boolean {
  if (!importClause) return true;
  if (importClause.isTypeOnly) return false;
  if (importClause.name || importClause.namedBindings?.kind === ts.SyntaxKind.NamespaceImport) return true;
  if (importClause.namedBindings?.kind !== ts.SyntaxKind.NamedImports) return false;
  return importClause.namedBindings.elements.some((element) => !element.isTypeOnly);
}

export function evaluatorRuntimeImports(root: string, path: string): string[] {
  // JSON data has no imports; parsing the multi-MB packed catalog as TypeScript
  // only burns time and cannot contribute closure members.
  if (extname(path) === ".json") return [];
  const source = readFileSync(resolve(root, path), "utf8");
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && hasRuntimeBindings(node.importClause)) {
      const specifier = node.moduleSpecifier;
      if (ts.isStringLiteralLike(specifier)) imports.push(specifier.text);
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier &&
      (!node.exportClause || !ts.isNamedExports(node.exportClause) ||
        node.exportClause.elements.some((element) => !element.isTypeOnly))) {
      const specifier = node.moduleSpecifier;
      if (ts.isStringLiteralLike(specifier)) imports.push(specifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = node.arguments[0];
      if (specifier && ts.isStringLiteralLike(specifier)) imports.push(specifier.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return imports.map((specifier) => resolveStaticImport(root, path, specifier))
    .filter((target): target is string => target !== null);
}

export function collectV9EvaluatorSourcePaths(root: string): string[] {
  const closure = new Set<string>();
  const pending = [CANDIDATE_ENTRY, CHUNKED_EVAL_PLAN_ENTRY, EVALUATOR_ENTRY, POLICY_ENTRY, LANE_CATALOG_ENTRY];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || closure.has(current)) continue;
    closure.add(current);
    pending.push(...evaluatorRuntimeImports(root, current));
  }
  const fixed = new Set<string>([...V9_SCORE_INPUT_DATA_PATHS, ...V9_CATALOG_DECODER_PATHS]);
  return [...closure].filter((path) => !fixed.has(path)).sort();
}
