#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { collectSourceFilesUnderRoot } from "../lib/source-files.mts";
import { parseSourceFile, walkAst as visit } from "../lib/ts-ast.mts";
import { resolveLocalPackageImport } from "../lib/package-imports.mts";
import { parseAssignments, unquote } from "../lib/wrangler-toml.mjs";
import { collectScriptEntrypoints } from "./check-script-entrypoints";
import { parse as parseYaml } from "yaml";
import { isValidIsoDateOnly } from "../../shared/types/date-primitives";
import {
  DEBT_EXPORTS,
  DEBT_MODULES,
  SCANNER_BLIND_SPOT_EXPORTS,
  SCANNER_BLIND_SPOT_MODULES,
  type DebtModuleEntry,
  type ScannerBlindSpotModuleEntry,
} from "../lib/unused-code-allowlist.mts";

type DependencyKind = "default" | "named" | "namespace" | "side-effect" | "re-export-named" | "re-export-all";
type AllowlistSection = "SCANNER_BLIND_SPOTS" | "DEBT";

interface Dependency {
  resolved: string;
  kind: DependencyKind;
  names: string[];
  reExports?: Array<{ imported: string; exported: string }>;
  opaqueReason?: string;
}

interface ModuleInfo {
  exports: Set<string>;
  typeExports: Set<string>;
  localTypeUsage: Set<string>;
  declaredExports: Set<string>;
  declaredTypeExports: Set<string>;
  dependencies: Dependency[];
  hasWildcardExports: boolean;
  hasSideEffectsOnly: boolean;
}

interface AllowlistMeta {
  section: AllowlistSection;
  reason: string;
  consumer?: string;
  reviewBy?: string;
  permanentDecision?: string;
}

interface DeadModule {
  file: string;
  reason: string;
}

interface UnusedExport {
  file: string;
  name: string;
}

interface StaleAllowlistEntry {
  entry: string;
  reason: string;
}

// The scan is a single-shot pipeline: `scanForUnusedCode` rebuilds every piece
// of state below on each call, so the CLI runs once per process while tests
// drive repeated fixture-workspace scans in-process. The pipeline is
// synchronous top to bottom, so sequential invocations never observe partial
// state.
let ROOT = process.cwd();
let WRANGLER_PRIVATE_TARGETS = new Map<string, string[]>();
let VITEST_ALIASES = new Map<string, string>();
let files: string[] = [];
let fileSet = new Set<string>();
let relPathByFile = new Map<string, string>();
let sourceFileByPath = new Map<string, ts.SourceFile>();
let moduleInfo = new Map<string, ModuleInfo>();
let runtimeInbound = new Map<string, Set<string>>();
let namedExportUsage = new Map<string, Set<string>>();
let ambiguousUsage = new Set<string>();
// The same usage, credited only by production consumers (tests and test
// fixtures excluded), so test-only exports can be measured separately.
let productionExportUsage = new Map<string, Set<string>>();
let productionAmbiguousUsage = new Set<string>();
let stringReferencedEntrypoints = new Set<string>();
let productionReachable = new Set<string>();
let deadModules: DeadModule[] = [];
let unusedExports: UnusedExport[] = [];
let unusedModuleKeys = new Set<string>();
let unusedExportKeys = new Set<string>();

export interface UnusedCodeAllowlistOverride {
  scannerBlindSpotModules?: Record<string, ScannerBlindSpotModuleEntry>;
  debtModules?: Record<string, DebtModuleEntry>;
  scannerBlindSpotExports?: Record<string, string>;
  debtExports?: Record<string, string>;
}

export interface UnusedCodeScanOptions {
  /** Workspace root to scan; defaults to `process.cwd()`. */
  root?: string;
  /** CLI arguments; defaults to `process.argv.slice(2)`. */
  argv?: readonly string[];
  /** Output sinks; default to the process streams. */
  io?: {
    out: (text: string) => void;
    err: (text: string) => void;
  };
  /** Optional allowlist overrides for fixture tests; defaults to the committed allowlist. */
  allowlist?: UnusedCodeAllowlistOverride;
}

export interface UnusedCodeScanResult {
  /** Process exit code: 0 clean, 1 findings or stale allowlist entries. */
  status: number;
  /** Everything the CLI printed on either stream, in emission order. */
  output: string;
}
// Consumer surfaces that are walked for imports. `scripts/` and `worker/scripts/`
// are scanned but never reported on: they are legitimate consumers of shared and
// worker modules (build-data generators, maintenance CLIs, CI checks), and before
// they were walked every script-side consumer showed up as a false "unused export".
const CONFIG_ROOTS = ["eslint.config.mjs", "eslint.typed.config.mjs", "vitest.config.ts", "next.config.ts"];
const SOURCE_DIRS = ["src", "shared", "worker/src", "functions", "scripts", "worker/scripts"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs"]);
const REPORTABLE_DIR_PREFIXES = ["src/", "shared/", "worker/src/", "functions/"];
const VITEST_CONFIG = "vitest.config.ts";
const VENDORED_UI_PREFIX = "src/components/ui/";
const VENDORED_UI_EXEMPTION_REASON =
  "vendored shadcn primitives retain their upstream export surface and are not unused-code debt";

// Established test-support locations: the vitest setup/helper/fixture
// directories, plus the colocated filename conventions (`*.fixture.ts`,
// `*[-.]test-support.ts`, `*fixtures.ts`, `__fixtures__/`) that live next to
// the suites they serve. These files exist to serve tests, so they are never
// reported — and, like test files, they cannot keep a production module alive:
// a production module whose only consumers are test fixtures is dead, exactly
// like one whose only consumers are test files.
const TEST_SUPPORT_DIR_PREFIXES = [
  "src/test/",
  "src/test-utils/",
  "shared/test-utils/",
  "worker/src/__mocks__/",
  "worker/src/test-helpers/",
];
const TEST_SUPPORT_FILE_PATTERNS = [
  /(^|\/)__fixtures__\//,
  /\.fixture\.[cm]?[jt]sx?$/,
  /[-.]test-support\.[cm]?[jt]sx?$/,
  /fixtures\.[cm]?[jt]sx?$/,
];

// Explicit framework entrypoints. Next.js loads app-router files by filename
// convention, so only those basenames under src/app/ are roots; arbitrary
// helpers colocated under src/app are ordinary modules that must be reached by
// a production import chain. Cloudflare Pages routes every functions/** file
// by path, and wrangler loads the two worker entrypoints below.
const NEXT_APP_ROUTE_BASENAMES: Record<string, true> = {
  page: true,
  layout: true,
  template: true,
  loading: true,
  error: true,
  "global-error": true,
  "not-found": true,
  forbidden: true,
  unauthorized: true,
  default: true,
  route: true,
  sitemap: true,
  robots: true,
  manifest: true,
  icon: true,
  "apple-icon": true,
  favicon: true,
  "opengraph-image": true,
  "twitter-image": true,
};
const ROOT_ENTRYPOINT_PATTERNS = [
  /^functions\//,
  /^worker\/src\/index\.ts$/,
  /^worker\/src\/index\.heavy\.ts$/,
  /^worker\/src\/handlers\/scheduled\.ts$/,
];

// Reference surfaces that can invoke an entrypoint the import graph cannot
// see. Discovery reads ONLY executable command bodies — package.json script
// strings and the `run:` steps parsed out of workflow/composite-action YAML —
// never raw file text: metadata keys, comments, prose, and registry rows like
// sourcePaths/outputPaths are not consumers. Imports written inside repo
// scripts are not rediscovered from text either; script files are AST-scanned
// like every other module, and script-to-script spawning stays the reverse
// audit's concern in check-script-entrypoints. docs/ is excluded for the same
// reason it is there — a documentation row does not keep code reachable.
const COMMAND_BODY_REFERENCE_ROOTS = [".github/workflows", ".github/actions"];
const YAML_EXTENSIONS = new Set([".yml", ".yaml"]);

// Both allowlists keep their section so the audit can name it in failures.
const withSection = (
  entries: Record<string, string>,
  section: AllowlistSection,
): Array<[string, AllowlistMeta]> =>
  Object.entries(entries).map(([entry, reason]) => [entry, { section, reason }]);

const withBlindSpotModules = (
  entries: Record<string, ScannerBlindSpotModuleEntry>,
): Array<[string, AllowlistMeta]> =>
  Object.entries(entries).map(([entry, meta]) => [
    entry,
    { section: "SCANNER_BLIND_SPOTS", reason: meta.reason, consumer: meta.consumer },
  ]);

const withDebtModules = (
  entries: Record<string, DebtModuleEntry>,
): Array<[string, AllowlistMeta]> =>
  Object.entries(entries).map(([entry, meta]) => [
    entry,
    {
      section: "DEBT",
      reason: meta.reason,
      ...("reviewBy" in meta ? { reviewBy: meta.reviewBy } : {}),
      ...("permanentDecision" in meta ? { permanentDecision: meta.permanentDecision } : {}),
    },
  ]);

let MODULE_ALLOWLIST = new Map([
  ...withBlindSpotModules(SCANNER_BLIND_SPOT_MODULES),
  ...withDebtModules(DEBT_MODULES),
]);
let EXPORT_ALLOWLIST = new Map([
  ...withSection(SCANNER_BLIND_SPOT_EXPORTS, "SCANNER_BLIND_SPOTS"),
  ...withSection(DEBT_EXPORTS, "DEBT"),
]);

const USAGE = "Usage: npm run check:unused-code [-- [--json] [--verbose] [--list-test-only-exports] [--skip-allowlist-audit]]\n";

/**
 * Run the unused-code scan against one workspace root. This is the whole
 * pipeline that used to execute at module load: discovery, import analysis,
 * re-export usage propagation, production reachability, findings, and the
 * optional allowlist audit. Findings and the allowlist audit report exit
 * code 1; a clean scan reports 0.
 */
export function scanForUnusedCode(options: UnusedCodeScanOptions = {}): UnusedCodeScanResult {
  const io = options.io ?? {
    out: (text: string) => process.stdout.write(text),
    err: (text: string) => process.stderr.write(text),
  };
  ROOT = options.root ?? process.cwd();
  const argv = options.argv ?? process.argv.slice(2);
  const { values } = parseStrictCliArgs(argv, { options: {
    "skip-allowlist-audit": { type: "boolean" },
    "list-test-only-exports": { type: "boolean" },
    verbose: { type: "boolean" },
    json: { type: "boolean" },
  } });
  if (values.help) {
    io.out(USAGE);
    return { status: 0, output: USAGE };
  }
  const AUDIT_ALLOWLIST = !values["skip-allowlist-audit"];
  const LIST_TEST_ONLY_EXPORTS = values["list-test-only-exports"];
  let output = "";
  const out = (text: string) => {
    output += text;
    if (!values.json) io.out(text);
  };
  const err = (text: string) => {
    output += text;
    if (!values.json) io.err(text);
  };

  const activeBlindSpotModules = options.allowlist?.scannerBlindSpotModules ?? SCANNER_BLIND_SPOT_MODULES;
  const activeDebtModules = options.allowlist?.debtModules ?? DEBT_MODULES;
  const activeBlindSpotExports = options.allowlist?.scannerBlindSpotExports ?? SCANNER_BLIND_SPOT_EXPORTS;
  const activeDebtExports = options.allowlist?.debtExports ?? DEBT_EXPORTS;
  MODULE_ALLOWLIST = new Map([
    ...withBlindSpotModules(activeBlindSpotModules),
    ...withDebtModules(activeDebtModules),
  ]);
  EXPORT_ALLOWLIST = new Map([
    ...withSection(activeBlindSpotExports, "SCANNER_BLIND_SPOTS"),
    ...withSection(activeDebtExports, "DEBT"),
  ]);

  VITEST_ALIASES = loadVitestAliases();
  WRANGLER_PRIVATE_TARGETS = loadWranglerPrivateTargets();

  files = collectSourceFiles();
  fileSet = new Set(files);
  relPathByFile = new Map(files.map((file) => [file, relative(ROOT, file).replaceAll("\\", "/")]));
  sourceFileByPath = new Map<string, ts.SourceFile>();
  const pendingNamespaces: Array<{ file: string; resolved: string; binding: ts.Identifier }> = [];
  moduleInfo = new Map(files.map((file) => [file, analyzeModule(file, pendingNamespaces)]));
  if (pendingNamespaces.length > 0) {
    const checkerFor = createBatchedLocalTypeChecker(
      [...new Set(pendingNamespaces.map((item) => item.file))],
    );
    for (const { file, resolved, binding } of pendingNamespaces) {
      moduleInfo.get(file)!.dependencies.push(namespaceDependency(resolved, binding, checkerFor(file)));
    }
  }
  for (const info of moduleInfo.values()) {
    // Shared modules can run in both bundles: retain the canonical package
    // target and the configured Worker replacement as separate graph edges.
    info.dependencies = info.dependencies.flatMap((dependency) => [
      dependency,
      ...(WRANGLER_PRIVATE_TARGETS.get(dependency.resolved) ?? [])
        .filter((target) => fileSet.has(target))
        .map((resolved) => ({ ...dependency, resolved })),
    ]);
  }

  runtimeInbound = new Map<string, Set<string>>(files.map((file) => [file, new Set<string>()]));
  namedExportUsage = new Map<string, Set<string>>(files.map((file) => [file, new Set<string>()]));
  ambiguousUsage = new Set<string>();
  productionExportUsage = new Map<string, Set<string>>(files.map((file) => [file, new Set<string>()]));
  productionAmbiguousUsage = new Set<string>();
  const opaqueImportCounts = new Map<string, number>();
  const namespaceDetails: string[] = [];


for (const [file, info] of moduleInfo.entries()) {
  const fileRel = relPathByFile.get(file) ?? "";
  const fromProduction = !isTestFile(fileRel) && !isTestSupportFile(fileRel);
  for (const dependency of info.dependencies) {
    if (!runtimeInbound.has(dependency.resolved)) continue;
    runtimeInbound.get(dependency.resolved)?.add(file);
    if (dependency.kind === "re-export-named" || dependency.kind === "re-export-all") continue;
    if (dependency.kind === "namespace" && dependency.opaqueReason) {
      opaqueImportCounts.set(dependency.opaqueReason, (opaqueImportCounts.get(dependency.opaqueReason) ?? 0) + 1);
      if (values.verbose) {
        const detail = `${fileRel} -> ${relPathByFile.get(dependency.resolved)} (${dependency.opaqueReason})`;
        namespaceDetails.push(detail);
        out(`Conservative namespace audit: ${detail}\n`);
      }
      ambiguousUsage.add(dependency.resolved);
      if (fromProduction) productionAmbiguousUsage.add(dependency.resolved);
      continue;
    }
    for (const name of dependency.names) {
      namedExportUsage.get(dependency.resolved)?.add(name);
      if (fromProduction) productionExportUsage.get(dependency.resolved)?.add(name);
    }
  }
}
for (const [reason, count] of opaqueImportCounts) {
  out(`Conservative namespace audit: ${count} ${reason} edge(s) retain whole-module consumption.\n`);
}

// Re-exports are routing edges, not genuine uses. Propagate actual consumer use
// through barrels so the defining module gets credit only when something imports
// the re-exported name. This also keeps `export *` from masking unused exports.
propagateReExportUsage(namedExportUsage, ambiguousUsage);
propagateReExportUsage(productionExportUsage, productionAmbiguousUsage);

stringReferencedEntrypoints = collectStringReferencedEntrypoints();

// Production reachability. Roots are explicit entrypoints — Next.js app-router
// filename conventions, the Pages Functions route tree, the wrangler-loaded
// worker entrypoints, and files named as strings by workflows, package.json, or
// other scripts — plus every repo script, whose own reference audit lives in
// check-script-entrypoints. Any other module is live only when a live
// production file imports or re-exports it. Test files and test-support
// fixtures never vouch, so a production module whose only consumers are its
// tests is reported as dead instead of being kept alive by them.
productionReachable = new Set<string>();
const reachableQueue: string[] = [];
for (const file of files) {
  const rel = relPathByFile.get(file);
  if (!rel || isTestFile(rel) || isTestSupportFile(rel)) continue;
  if (isRootEntrypoint(rel) || isScriptConsumerDir(rel) || isStringReferencedEntrypoint(rel)) {
    productionReachable.add(file);
    reachableQueue.push(file);
  }
}
while (reachableQueue.length > 0) {
  const file = reachableQueue.pop();
  if (!file) break;
  for (const dependency of moduleInfo.get(file)?.dependencies ?? []) {
    if (!fileSet.has(dependency.resolved) || productionReachable.has(dependency.resolved)) continue;
    const rel = relPathByFile.get(dependency.resolved);
    if (!rel || isTestFile(rel) || isTestSupportFile(rel)) continue;
    productionReachable.add(dependency.resolved);
    reachableQueue.push(dependency.resolved);
  }
}

deadModules = [];
unusedExports = [];
const testOnlyExports: string[] = [];
const declaredTestOnlyCandidates: Array<{ file: string; name: string }> = [];
let zeroLocalUseTestOnlyCount = 0;
unusedModuleKeys = new Set<string>();
unusedExportKeys = new Set<string>();

for (const file of files) {
  const rel = relative(ROOT, file).replaceAll("\\", "/");
  const info = moduleInfo.get(file);
  if (!info) throw new Error(`Missing module analysis for ${file}`);
  if (
    (!isReportableModule(rel) && !rel.startsWith("scripts/lib/") && !rel.startsWith("worker/scripts/lib/")) ||
    isTestFile(rel) ||
    isTestSupportFile(rel) ||
    isRootEntrypoint(rel) ||
    isStringReferencedEntrypoint(rel)
  ) {
    continue;
  }

  // Whole-module reachability runs before the vendored UI exemption: upstream
  // primitives keep their export surface, but an unreachable one is still dead.
  if (!productionReachable.has(file)) {
    unusedModuleKeys.add(rel);
    if (!MODULE_ALLOWLIST.has(rel)) {
      deadModules.push({ file: rel, reason: deadModuleReason(file, info) });
    }
    // Either way the module verdict covers the whole file: reporting each of its
    // exports again would just duplicate the same finding.
    continue;
  }

  if (!isReportableModule(rel) || isVendoredUiPrimitive(rel) || info.hasWildcardExports) continue;

  const usedNames = namedExportUsage.get(file) ?? new Set();
  const productionNames = productionExportUsage.get(file) ?? new Set();
  for (const name of new Set([...info.exports, ...info.typeExports])) {
    const exportKey = `${rel}::${name}`;
    if (productionNames.has(name) || productionAmbiguousUsage.has(file) || info.localTypeUsage.has(name)) continue;
    const waived = EXPORT_ALLOWLIST.has(exportKey) || isCoveredByDefinitionSiteWaiver(file, name);
    if (usedNames.has(name) || ambiguousUsage.has(file)) {
      // Credited by tests or test fixtures, never by production.
      if (!waived) {
        testOnlyExports.push(exportKey);
        if (info.declaredExports.has(name)) {
          declaredTestOnlyCandidates.push({ file, name });
        }
      }
      continue;
    }
    unusedExportKeys.add(exportKey);
    if (!waived) unusedExports.push({ file: rel, name });
  }
}

if (declaredTestOnlyCandidates.length > 0) {
  const candidateFiles = [...new Set(declaredTestOnlyCandidates.map((item) => item.file))];
  const checkerFor = createBatchedLocalTypeChecker(candidateFiles);
  const localValueUsageCache = new Map<string, Set<string>>();
  for (const { file, name } of declaredTestOnlyCandidates) {
    let used = localValueUsageCache.get(file);
    if (!used) {
      used = collectLocalValueUsage(file, checkerFor(file));
      localValueUsageCache.set(file, used);
    }
    if (!used.has(name)) zeroLocalUseTestOnlyCount += 1;
  }
}

if (deadModules.length > 0) {
  err("Dead internal modules:\n");
  for (const moduleEntry of deadModules) {
    err(`  ${moduleEntry.file} (${moduleEntry.reason})\n`);
  }
}

if (unusedExports.length > 0) {
  err("Unused named exports:\n");
  for (const item of unusedExports) {
    err(`  ${item.file} :: ${item.name}\n`);
  }
}

out(
  `Test-only exports (informational): ${testOnlyExports.length} total, ` +
  `${zeroLocalUseTestOnlyCount} declared with 0 local uses.\n`,
);
if (LIST_TEST_ONLY_EXPORTS) {
  for (const key of testOnlyExports) out(`  ${key.replace("::", " :: ")}\n`);
}

const stale: StaleAllowlistEntry[] = [];
if (AUDIT_ALLOWLIST) {
  for (const [entry, meta] of EXPORT_ALLOWLIST) {
    const [file = "", symbol = ""] = entry.split("::");
    if (!meta.reason) {
      stale.push({ entry, reason: `missing one-line reason in ${meta.section}` });
      continue;
    }
    try {
      statSync(resolve(ROOT, file));
    } catch {
      stale.push({ entry, reason: "file does not exist" });
      continue;
    }
    const absoluteFile = resolve(ROOT, file);
    const info = moduleInfo.get(absoluteFile) ?? analyzeModule(absoluteFile);
    const definition = findExportDefinition(absoluteFile, symbol);
    if (!definition && !info.exports.has(symbol) && !info.typeExports.has(symbol)) {
      stale.push({ entry, reason: "symbol no longer exported from file" });
      continue;
    }
    if (definition && definition !== absoluteFile) {
      stale.push({
        entry,
        reason: `symbol is re-exported; declare the allowlist entry on ${relative(ROOT, definition).replaceAll("\\", "/")}`,
      });
      continue;
    }
    if (!unusedExportKeys.has(entry)) {
      stale.push({
        entry,
        reason: isVendoredUiPrimitive(file)
          ? `covered by structural exemption (${VENDORED_UI_EXEMPTION_REASON}); delete this allowlist entry`
          : "no longer reported as unused; delete this allowlist entry",
      });
    }
  }
  for (const [mod, meta] of MODULE_ALLOWLIST) {
    if (!meta.reason?.trim()) {
      stale.push({ entry: mod, reason: `missing one-line reason in ${meta.section}` });
      continue;
    }
    if (meta.consumer !== undefined) {
      if (!meta.consumer.trim() || !tryStat(resolve(ROOT, meta.consumer))?.isFile()) {
        stale.push({ entry: mod, reason: `declared consumer does not exist: ${meta.consumer}` });
        continue;
      }
    }
    if (meta.section === "DEBT") {
      if (meta.reviewBy !== undefined) {
        if (!isValidIsoDateOnly(meta.reviewBy)) {
          stale.push({ entry: mod, reason: `invalid reviewBy date in DEBT (expected YYYY-MM-DD): ${meta.reviewBy}` });
          continue;
        }
      } else if (!meta.permanentDecision?.trim()) {
        stale.push({ entry: mod, reason: "missing reviewBy or permanentDecision in DEBT" });
        continue;
      }
    }
    try {
      statSync(resolve(ROOT, mod));
    } catch {
      stale.push({ entry: mod, reason: "module does not exist" });
      continue;
    }
    if (!unusedModuleKeys.has(mod)) {
      stale.push({ entry: mod, reason: "no longer reported as unused; delete this allowlist entry" });
    }
  }
  if (stale.length > 0) {
    err("\nStale allowlist entries:\n");
    for (const s of stale) {
      err(`  ${s.entry} — ${s.reason}\n`);
    }
    err(`\n${stale.length} stale entry/entries.\n`);
  } else {
    const debtCount = Object.keys(activeDebtModules).length + Object.keys(activeDebtExports).length;
    const blindSpotCount = Object.keys(activeBlindSpotModules).length + Object.keys(activeBlindSpotExports).length;
    out(`Allowlist audit: all entries valid (${blindSpotCount} SCANNER_BLIND_SPOTS, ${debtCount} DEBT).\n`);
  }
}

const status = deadModules.length || unusedExports.length || stale.length ? 1 : 0;
if (status === 0) out("No dead internal modules or unused named exports found.\n");
if (values.json) {
  output = JSON.stringify({
    status, deadModules, unusedExports, testOnlyExportCount: testOnlyExports.length,
    zeroLocalUseTestOnlyCount,
    testOnlyExports: LIST_TEST_ONLY_EXPORTS ? testOnlyExports : undefined,
    staleAllowlist: AUDIT_ALLOWLIST ? stale : undefined,
    namespaceCounts: Object.fromEntries(opaqueImportCounts),
    namespaceDetails: values.verbose ? namespaceDetails : undefined,
  }) + "\n";
  io.out(output);
}
return { status, output };
}

runDirectCli(import.meta.url, () => {
  process.exitCode = scanForUnusedCode().status;
}, { usage: USAGE });

function collectSourceFiles(): string[] {
  const excludedDirs = new Set(["node_modules", ".next", "out"]);
  const results = SOURCE_DIRS.flatMap((dir) =>
    collectSourceFilesUnderRoot(dir, ROOT, { extensions: SOURCE_EXTENSIONS, excludedDirs }).filter(
      (f) => !/\.d\.[cm]?ts$|\.d\.[^./]+\.[cm]?ts$/.test(f),
    ),
  );
  return [...results, ...CONFIG_ROOTS.map((file) => resolve(ROOT, file)).filter(existsSync)].sort();
}

function getParsedSourceFile(file: string): ts.SourceFile {
  let cached = sourceFileByPath.get(file);
  if (!cached) {
    cached = (parseSourceFile(file) as { sourceFile: ts.SourceFile }).sourceFile;
    sourceFileByPath.set(file, cached);
  }
  return cached;
}

function analyzeModule(
  file: string,
  pendingNamespaces?: Array<{ file: string; resolved: string; binding: ts.Identifier }>,
): ModuleInfo {
  const sourceFile = getParsedSourceFile(file);

  const exports = new Set<string>();
  // Fully type-only export declarations (`export type { X }` / `export type { X } from`)
  // are intentionally excluded from `exports` (they are never runtime-dead), but the
  // allowlist audit still needs to know they exist so it doesn't false-flag a valid
  // type-only allowlist entry as a stale symbol.
  const typeExports = new Set<string>();
  const declaredExports = new Set<string>();
  const declaredTypeExports = new Set<string>();
  const localTypeUsage = new Set<string>();
  const dependencies: Dependency[] = [];
  let hasWildcardExports = false;
  let namespaceChecker: ts.TypeChecker | undefined;
  const getNamespaceChecker = () => {
    if (!namespaceChecker) {
      namespaceChecker = createSingleFileTypeChecker(file, sourceFile);
    }
    return namespaceChecker;
  };
  let hasSideEffectsOnly = true;

  for (const node of sourceFile.statements) {
    if (
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      hasExportModifier(node) ||
      ts.isExportAssignment(node)
    ) {
      hasSideEffectsOnly = false;
    }
  }

  visit(sourceFile, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const resolved = resolveModule(file, node.moduleSpecifier.text);
      if (resolved) {
        dependencies.push(...collectImportDependencies(node, file, resolved, getNamespaceChecker, pendingNamespaces));
      }
    }

    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      const resolved = resolveModule(file, node.argument.literal.text);
      if (resolved) {
        dependencies.push(
          node.qualifier
            ? { resolved, kind: "named", names: [getRightmostEntityName(node.qualifier)] }
            : { resolved, kind: "namespace", names: [], opaqueReason: "unqualified import type" },
        );
      }
    }

    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const resolved = resolveModule(file, node.moduleSpecifier.text);
        if (resolved) {
          dependencies.push(
            node.exportClause && ts.isNamedExports(node.exportClause)
              ? {
                  resolved,
                  kind: "re-export-named",
                  names: [],
                  reExports: node.exportClause.elements.map((element) => ({
                    imported: element.propertyName?.text ?? element.name.text,
                    exported: element.name.text,
                  })),
                }
              : { resolved, kind: "re-export-all", names: [] },
          );
        }
      }

      if (node.isTypeOnly) {
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const element of node.exportClause.elements) {
            typeExports.add(element.name.text);
            if (!node.moduleSpecifier) declaredTypeExports.add(element.name.text);
          }
        }
        return;
      }

      if (!node.exportClause) {
        hasWildcardExports = true;
      } else if (ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          // A mixed clause (`export { fn, type T }`) marks individual specifiers
          // type-only. Those are never runtime-dead either, so they belong in
          // `typeExports` exactly like a fully type-only declaration.
          if (element.isTypeOnly) {
            typeExports.add(element.name.text);
            if (!node.moduleSpecifier) declaredTypeExports.add(element.name.text);
            continue;
          }
          exports.add(element.name.text);
          if (!node.moduleSpecifier) declaredExports.add(element.name.text);
        }
      }
    }

    if (ts.isExportAssignment(node)) {
      exports.add("default");
      declaredExports.add("default");
    }

    if (hasExportModifier(node)) {
      if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
        exports.add("default");
        declaredExports.add("default");
      } else {
        collectExportedNames(node, exports);
        collectExportedTypeNames(node, typeExports);
        collectExportedNames(node, declaredExports);
        collectExportedTypeNames(node, declaredTypeExports);
      }
    }

    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    ) {
      // Operator scripts use a module-relative URL to load adapters typed in another tsconfig.
      const arg = node.arguments[0];
      const url = ts.isPropertyAccessExpression(arg) && arg.name.text === "href" ? arg.expression : undefined;
      const specifier = url && ts.isNewExpression(url) && ts.isIdentifier(url.expression)
        && url.expression.text === "URL" && url.arguments?.length === 2
        && url.arguments[1].getText(sourceFile) === "import.meta.url"
        ? url.arguments[0] : arg;
      if (!ts.isStringLiteral(specifier)) return;
      const resolved = resolveModule(file, specifier.text);
      if (resolved) {
        dependencies.push({ resolved, kind: "namespace", names: [], opaqueReason: "dynamic import result" });
      }
    }

    // Track `new Worker(new URL("./worker.mjs", import.meta.url))` runtime thread edges.
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Worker" &&
      node.arguments &&
      node.arguments.length >= 1
    ) {
      const firstArg = node.arguments[0]!;
      if (
        ts.isNewExpression(firstArg) &&
        ts.isIdentifier(firstArg.expression) &&
        firstArg.expression.text === "URL" &&
        firstArg.arguments &&
        firstArg.arguments.length >= 1 &&
        ts.isStringLiteral(firstArg.arguments[0]!)
      ) {
        const resolved = resolveModule(file, firstArg.arguments[0]!.text);
        if (resolved) {
          dependencies.push({ resolved, kind: "side-effect", names: [] });
        }
      }
    }
  });

  // Track JSDoc `@typedef {import("../lib/...").Type}` type-check edges in plain JS/MJS files.
  for (const match of sourceFile.text.matchAll(/@(?:typedef|type|param|returns)\s+\{[^}]*import\(\s*["']([^"']+)["']\s*\)/g)) {
    const resolved = resolveModule(file, match[1]!);
    if (resolved) {
      dependencies.push({ resolved, kind: "side-effect", names: [] });
    }
  }

  // A type export used inside its defining module is an implementation detail,
  // not a declaration-only public surface. Only unreferenced exported types
  // should reach the unused-export gate.
  visit(sourceFile, (node) => {
    if (!ts.isIdentifier(node)) return;
    if (typeExports.has(node.text) && !isTypeExportDeclarationName(node)) {
      localTypeUsage.add(node.text);
    }
  });

  exports.delete("default");
  declaredExports.delete("default");
  return {
    exports,
    typeExports,
    localTypeUsage,
    declaredExports,
    declaredTypeExports,
    dependencies,
    hasWildcardExports,
    hasSideEffectsOnly,
  };
}

function isSafeForBatchedLocalCheck(sourceFile: ts.SourceFile): boolean {
  if (!ts.isExternalModule(sourceFile)) return false;
  return !sourceFile.statements.some(
    (statement) => ts.isModuleDeclaration(statement) && Boolean(statement.flags & ts.NodeFlags.GlobalAugmentation),
  );
}

function createSingleFileTypeChecker(file: string, sourceFile: ts.SourceFile): ts.TypeChecker {
  // Bind only this file: local symbols distinguish shadowed identifiers without
  // loading dependencies or type-checking the workspace.
  const options: ts.CompilerOptions = { noResolve: true, noLib: true, allowJs: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => name === file ? sourceFile : undefined;
  return ts.createProgram([file], options, host).getTypeChecker();
}

/**
 * Batch isolated external-module files into one `noResolve`/`noLib` program so
 * local symbol binding avoids creating hundreds of separate TypeScript programs.
 * Non-module scripts and files with `declare global` fall back to single-file
 * checkers so top-level declarations can never merge across files.
 */
function createBatchedLocalTypeChecker(targetFiles: readonly string[]): (file: string) => ts.TypeChecker {
  const batched = new Map<string, ts.SourceFile>();
  for (const file of targetFiles) {
    const sourceFile = getParsedSourceFile(file);
    if (isSafeForBatchedLocalCheck(sourceFile)) batched.set(file, sourceFile);
  }
  let sharedChecker: ts.TypeChecker | undefined;
  if (batched.size > 0) {
    const options: ts.CompilerOptions = { noResolve: true, noLib: true, allowJs: true };
    const host = ts.createCompilerHost(options);
    host.getSourceFile = (name) => batched.get(name);
    sharedChecker = ts.createProgram([...batched.keys()], options, host).getTypeChecker();
  }
  const isolatedCheckers = new Map<string, ts.TypeChecker>();
  return (file: string) => {
    if (sharedChecker && batched.has(file)) return sharedChecker;
    let checker = isolatedCheckers.get(file);
    if (!checker) {
      checker = createSingleFileTypeChecker(file, getParsedSourceFile(file));
      isolatedCheckers.set(file, checker);
    }
    return checker;
  };
}

function isInsideTypeOnlyNode(node: ts.Node): boolean {
  let cur: ts.Node = node;
  while (cur.parent && !ts.isSourceFile(cur.parent)) {
    const parent = cur.parent;
    if (ts.isTypeQueryNode(parent) && parent.exprName === cur) {
      // `typeof Foo` references the runtime value binding `Foo` (e.g. `z.infer<typeof Schema>`).
      return false;
    }
    if (
      ts.isExpressionWithTypeArguments(parent)
      && parent.expression === cur
      && ts.isHeritageClause(parent.parent)
      && parent.parent.token === ts.SyntaxKind.ExtendsKeyword
      && (ts.isClassDeclaration(parent.parent.parent) || ts.isClassExpression(parent.parent.parent))
    ) {
      // `class Sub extends Base` evaluates `Base` at runtime; type arguments, implements, and interfaces stay type-only.
      return false;
    }
    if (ts.isTypeNode(parent) || ts.isTypeAliasDeclaration(parent) || ts.isInterfaceDeclaration(parent)) {
      return true;
    }
    cur = parent;
  }
  return false;
}

/**
 * Resolve local runtime value references to declared exports using TypeScript
 * symbol binding so aliases (`export { internal as seam }`) inherit local uses
 * of `internal` while shadowed parameters/locals are never misattributed.
 */
function collectLocalValueUsage(file: string, providedChecker?: ts.TypeChecker): Set<string> {
  const sourceFile = getParsedSourceFile(file);
  const checker = providedChecker ?? createSingleFileTypeChecker(file, sourceFile);
  const symbolToExportNames = new Map<ts.Symbol, Set<string>>();

  const recordExportSymbol = (symbol: ts.Symbol | undefined, exportedName: string): void => {
    if (!symbol || exportedName === "default") return;
    const names = symbolToExportNames.get(symbol) ?? new Set<string>();
    names.add(exportedName);
    symbolToExportNames.set(symbol, names);
  };
  const recordBindingIdentifiers = (binding: ts.BindingName): void => {
    if (ts.isIdentifier(binding)) {
      recordExportSymbol(checker.getSymbolAtLocation(binding), binding.text);
      return;
    }
    for (const element of binding.elements) {
      if (ts.isBindingElement(element)) recordBindingIdentifiers(element.name);
    }
  };

  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && !statement.isTypeOnly) {
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (element.isTypeOnly) continue;
          const localSymbol = checker.getExportSpecifierLocalTargetSymbol(element);
          recordExportSymbol(localSymbol, element.name.text);
        }
      }
      continue;
    }
    if (!hasExportModifier(statement)) continue;
    if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
      continue;
    }
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      if (statement.name) recordExportSymbol(checker.getSymbolAtLocation(statement.name), statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        recordBindingIdentifiers(decl.name);
      }
    }
  }

  const used = new Set<string>();
  if (symbolToExportNames.size === 0) return used;

  const credit = (symbol: ts.Symbol | undefined): void => {
    if (!symbol) return;
    const names = symbolToExportNames.get(symbol);
    if (!names) return;
    for (const name of names) used.add(name);
  };

  visit(sourceFile, (node) => {
    if (!ts.isIdentifier(node)) return;
    if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
      credit(checker.getShorthandAssignmentValueSymbol(node.parent));
      return;
    }
    if (isValueExportDeclarationOrMemberName(node)) return;
    if (isInsideTypeOnlyNode(node)) return;
    credit(checker.getSymbolAtLocation(node));
  });
  return used;
}

function propagateReExportUsage(usage: Map<string, Set<string>>, ambiguous: Set<string>): void {
  let usageChanged = true;
  while (usageChanged) {
    usageChanged = false;
    for (const [file, info] of moduleInfo.entries()) {
      const usedNames = usage.get(file) ?? new Set<string>();
      const opaque = ambiguous.has(file);
      for (const dependency of info.dependencies) {
        if (dependency.kind !== "re-export-named" && dependency.kind !== "re-export-all") continue;
        const targetUsage = usage.get(dependency.resolved);
        if (!targetUsage) continue;

        // An opaque consumer of a barrel reaches only what the barrel exposes:
        // `export *` exposes the whole target, a named re-export only its names.
        if (opaque && dependency.kind === "re-export-all" && !ambiguous.has(dependency.resolved)) {
          ambiguous.add(dependency.resolved);
          usageChanged = true;
        }

        const propagatedNames =
          dependency.kind === "re-export-all"
            ? usedNames
            : (dependency.reExports ?? [])
                .filter(({ exported }) => opaque || usedNames.has(exported))
                .map(({ imported }) => imported);
        for (const name of propagatedNames) {
          if (targetUsage.has(name)) continue;
          targetUsage.add(name);
          usageChanged = true;
        }
      }
    }
  }
}

function findExportDefinition(file: string, symbol: string, visited = new Set<string>()): string | null {
  if (visited.has(file)) return null;
  visited.add(file);
  const info = moduleInfo.get(file);
  if (!info) return null;
  if (info.declaredExports.has(symbol) || info.declaredTypeExports.has(symbol)) return file;

  for (const dependency of info.dependencies) {
    if (dependency.kind === "re-export-named") {
      const match = dependency.reExports?.find(({ exported }) => exported === symbol);
      if (!match) continue;
      const definition = findExportDefinition(dependency.resolved, match.imported, visited);
      if (definition) return definition;
    }
    if (dependency.kind === "re-export-all") {
      const definition = findExportDefinition(dependency.resolved, symbol, visited);
      if (definition) return definition;
    }
  }
  return null;
}

/**
 * A waiver declared on a symbol's defining module also covers that symbol's
 * re-export hops: the hop routes the same public surface (e.g. the Mini App
 * type barrel re-exporting the external telegram contract), so it inherits the
 * definition's consumer story. A hop whose resolved definition is not waived
 * is still reported, as is anything the barrel exports under its own name.
 */
function isCoveredByDefinitionSiteWaiver(file: string, name: string): boolean {
  const definition = findExportDefinition(file, name);
  if (!definition || definition === file) return false;
  const definitionRel = relative(ROOT, definition).replaceAll("\\", "/");
  return EXPORT_ALLOWLIST.has(`${definitionRel}::${name}`);
}

function collectImportDependencies(
  node: ts.ImportDeclaration,
  file: string,
  resolved: string,
  getChecker: () => ts.TypeChecker,
  pendingNamespaces?: Array<{ file: string; resolved: string; binding: ts.Identifier }>,
): Dependency[] {
  const deps: Dependency[] = [];
  const importClause = node.importClause;
  if (!importClause) {
    deps.push({ resolved, kind: "side-effect", names: [] });
    return deps;
  }

  if (importClause.name) {
    deps.push({ resolved, kind: "default", names: ["default"] });
  }

  const bindings = importClause.namedBindings;
  if (!bindings) return deps;

  if (ts.isNamespaceImport(bindings)) {
    if (pendingNamespaces) {
      pendingNamespaces.push({ file, resolved, binding: bindings.name });
    } else {
      deps.push(namespaceDependency(resolved, bindings.name, getChecker()));
    }
    return deps;
  }

  deps.push({
    resolved,
    kind: "named",
    names: bindings.elements.map((element) => element.propertyName?.text ?? element.name.text),
  });
  return deps;
}

function namespaceDependency(resolved: string, binding: ts.Identifier, checker: ts.TypeChecker): Dependency {
  const symbol = checker.getSymbolAtLocation(binding);
  if (!symbol) {
    return { resolved, kind: "namespace", names: [], opaqueReason: "unresolved namespace binding" };
  }
  const names = new Set<string>();
  let opaqueReason: string | undefined;
  visit(binding.getSourceFile(), (reference) => {
    if (!ts.isIdentifier(reference) || reference === binding) return;
    if (checker.getSymbolAtLocation(reference) !== symbol) return;
    const parent = reference.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === reference) {
      names.add(parent.name.text);
    } else if (ts.isQualifiedName(parent) && parent.left === reference) {
      names.add(parent.right.text);
    } else if (ts.isElementAccessExpression(parent) && parent.expression === reference &&
               (ts.isStringLiteral(parent.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(parent.argumentExpression))) {
      names.add(parent.argumentExpression.text);
    } else if (ts.isCallExpression(parent) && parent.arguments[0] === reference &&
               ts.isPropertyAccessExpression(parent.expression) &&
               ts.isIdentifier(parent.expression.expression) &&
               ["vi", "jest"].includes(parent.expression.expression.text) &&
               parent.expression.name.text === "spyOn" &&
               parent.arguments[1] && ts.isStringLiteral(parent.arguments[1])) {
      names.add(parent.arguments[1].text);
    } else {
      opaqueReason = "computed or escaping namespace";
    }
  });
  return { resolved, kind: "namespace", names: [...names], opaqueReason };
}

function collectExportedNames(node: ts.Node, exports: Set<string>): void {
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) {
    if (node.name) exports.add(node.name.text);
    return;
  }

  if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) {
      collectBindingNames(declaration.name, exports);
    }
  }
}

function collectExportedTypeNames(node: ts.Node, typeExports: Set<string>): void {
  if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
    if (node.name) typeExports.add(node.name.text);
  }
}

function isTypeExportDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isTypeAliasDeclaration(parent) || ts.isInterfaceDeclaration(parent)) return parent.name === node;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return true;
  return false;
}

function isValueExportDeclarationOrMemberName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isFunctionExpression(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isClassExpression(parent) ||
    ts.isEnumDeclaration(parent) ||
    ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isModuleDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isTypeParameterDeclaration(parent) ||
    ts.isPropertyAccessExpression(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isMethodSignature(parent) ||
    ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent) ||
    ts.isEnumMember(parent) ||
    ts.isJsxAttribute(parent)
  ) {
    return parent.name === node;
  }
  if (ts.isBindingElement(parent)) return parent.name === node || parent.propertyName === node;
  if (
    ts.isExportSpecifier(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isImportEqualsDeclaration(parent)
  ) {
    return true;
  }
  if (ts.isQualifiedName(parent)) return parent.right === node;
  if (ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) {
    return parent.label === node;
  }
  return false;
}

function getRightmostEntityName(name: ts.EntityName): string {
  return ts.isIdentifier(name) ? name.text : name.right.text;
}

function collectBindingNames(name: ts.BindingName, exports: Set<string>): void {
  if (ts.isIdentifier(name)) {
    exports.add(name.text);
    return;
  }

  for (const element of name.elements) {
    if (ts.isBindingElement(element)) {
      collectBindingNames(element.name, exports);
    }
  }
}

function hasExportModifier(node: ts.Node): boolean {
  return Boolean(
    ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
  );
}

function resolveModule(fromFile: string, specifier: string): string | null {
  // Resolve declared workspace exports before treating a bare import as an
  // external/alias leaf, so symbol usage reaches the actual source module.
  let candidate = resolveLocalPackageImport(specifier, ROOT);
  if (!candidate && specifier.startsWith(".")) {
    candidate = resolve(dirname(fromFile), specifier);
  } else if (!candidate && !specifier.startsWith("#")) {
    candidate = resolveAliasSpecifier(specifier);
  }

  if (!candidate) return null;

  const resolved = resolveWithExtensions(candidate);
  return resolved && fileSet.has(resolved) ? resolved : null;
}

function loadWranglerPrivateTargets(): Map<string, string[]> {
  const targets = new Map<string, string[]>();
  // Each Worker role carries its own aliases (the full catalog is heavy-only).
  for (const configPath of ["wrangler.toml", "wrangler.heavy.toml"].map((name) => resolve(ROOT, "worker", name))) {
    if (!existsSync(configPath)) continue;
    for (const assignment of parseAssignments(readFileSync(configPath, "utf8"))) {
      if (assignment.section !== "alias" || !assignment.key.startsWith("#")) continue;
      const canonical = resolveLocalPackageImport(assignment.key, ROOT);
      const target = unquote(assignment.value);
      if (!canonical || !target || !target.startsWith("./")) {
        throw new Error(`Unable to resolve local Wrangler alias ${assignment.key}`);
      }
      const absolute = resolve(dirname(configPath), target);
      const local = relative(ROOT, absolute);
      if (local === ".." || local.startsWith("../") || target.split("/").includes("node_modules")) {
        throw new Error(`Wrangler alias ${assignment.key} escapes the repository source tree`);
      }
      if (!existsSync(absolute) || !statSync(absolute).isFile()) {
        throw new Error(`Wrangler alias ${assignment.key} does not resolve to a local file`);
      }
      const existing = targets.get(canonical) ?? [];
      if (!existing.includes(absolute)) targets.set(canonical, [...existing, absolute]);
    }
  }
  return targets;
}

/**
 * Resolve a bare specifier through the vitest `resolve.alias` table.
 *
 * Covers both the path aliases (`@/…`, `@shared/…`) and the exact-match stub
 * aliases (`satori/standalone`, `@resvg/resvg-wasm`, …) that redirect packages
 * to `worker/src/__mocks__/*`. Without the exact-match half, the stub modules
 * and every export on them looked unreferenced because their only importers use
 * the aliased package specifier.
 */
function resolveAliasSpecifier(specifier: string): string | null {
  let best: { key: string; path: string } | null = null;
  for (const [key, target] of VITEST_ALIASES) {
    if (specifier === key) return target;
    if (!specifier.startsWith(`${key}/`)) continue;
    // Longest key wins so "@shared/x" never resolves through the "@" alias.
    if (!best || key.length > best.key.length) {
      best = { key, path: resolve(target, specifier.slice(key.length + 1)) };
    }
  }
  return best?.path ?? null;
}

/**
 * Read `resolve.alias` out of vitest.config.ts so the scanner's module
 * resolution stays in sync with the one the test runner actually uses.
 * Fails closed: an unreadable or unexpected config shape is a hard error
 * rather than a silent loss of resolution coverage.
 */
function loadVitestAliases(): Map<string, string> {
  const configPath = resolve(ROOT, VITEST_CONFIG);
  const { sourceFile } = parseSourceFile(configPath) as { sourceFile: ts.SourceFile };
  const aliases = new Map<string, string>();

  visit(sourceFile, (node) => {
    if (!ts.isPropertyAssignment(node)) return;
    const keyName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null;
    if (keyName !== "alias" || !ts.isObjectLiteralExpression(node.initializer)) return;

    for (const property of node.initializer.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const specifier =
        ts.isStringLiteral(property.name) || ts.isIdentifier(property.name) ? property.name.text : null;
      const target = resolveAliasTarget(property.initializer);
      if (specifier && target) aliases.set(specifier, target);
    }
  });

  for (const required of ["@", "@shared"]) {
    if (!aliases.has(required)) {
      console.error(
        `Unable to read the "${required}" alias from ${VITEST_CONFIG}; refusing to scan with partial resolution.`,
      );
      process.exit(1);
    }
  }
  return aliases;
}

/** `path.resolve(__dirname, "src")` / `path.resolve(__dirname, "worker/src/__mocks__/x.ts")` → absolute path. */
function resolveAliasTarget(initializer: ts.Expression): string | null {
  if (ts.isStringLiteral(initializer)) return resolve(ROOT, initializer.text);
  if (!ts.isCallExpression(initializer)) return null;
  const segments = initializer.arguments.filter(ts.isStringLiteral).map((argument) => argument.text);
  return segments.length > 0 ? resolve(ROOT, ...segments) : null;
}

function resolveWithExtensions(basePath: string): string | null {
  const directStat = tryStat(basePath);
  if (directStat?.isFile()) return basePath;

  for (const extension of SOURCE_EXTENSIONS) {
    const withExtension = `${basePath}${extension}`;
    if (tryStat(withExtension)?.isFile()) return withExtension;
  }

  for (const extension of SOURCE_EXTENSIONS) {
    const asIndex = join(basePath, `index${extension}`);
    if (tryStat(asIndex)?.isFile()) return asIndex;
  }

  return null;
}

function tryStat(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function isReportableModule(relPath: string): boolean {
  return REPORTABLE_DIR_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function isVendoredUiPrimitive(relPath: string): boolean {
  return relPath.startsWith(VENDORED_UI_PREFIX);
}

function isRootEntrypoint(relPath: string): boolean {
  return CONFIG_ROOTS.includes(relPath) || ROOT_ENTRYPOINT_PATTERNS.some((pattern) => pattern.test(relPath)) || isNextAppRouterEntrypoint(relPath);
}

function isNextAppRouterEntrypoint(relPath: string): boolean {
  if (!relPath.startsWith("src/app/")) return false;
  const fileName = relPath.slice(relPath.lastIndexOf("/") + 1);
  const dot = fileName.indexOf(".");
  if (dot <= 0) return false;
  return NEXT_APP_ROUTE_BASENAMES[fileName.slice(0, dot)] === true;
}

function isTestSupportFile(relPath: string): boolean {
  return (
    TEST_SUPPORT_DIR_PREFIXES.some((prefix) => relPath.startsWith(prefix)) ||
    TEST_SUPPORT_FILE_PATTERNS.some((pattern) => pattern.test(relPath))
  );
}

function isScriptConsumerDir(relPath: string): boolean {
  return (relPath.startsWith("scripts/") || relPath.startsWith("worker/scripts/"))
    && !relPath.includes("/lib/");
}

function isStringReferencedEntrypoint(relPath: string): boolean {
  return (
    stringReferencedEntrypoints.has(relPath) ||
    stringReferencedEntrypoints.has(relPath.replace(/\.[cm]?[jt]sx?$/, ""))
  );
}

/** Distinguish "nothing points here" from "only tests keep it alive". */
function deadModuleReason(file: string, info: ModuleInfo): string {
  const importers = runtimeInbound.get(file);
  if (!importers || importers.size === 0) {
    return info.exports.size === 0 && info.hasSideEffectsOnly
      ? "unreferenced module"
      : "unreferenced module or dead shim";
  }
  const hasProductionImporter = [...importers].some((importer) => {
    const rel = relPathByFile.get(importer);
    return rel !== undefined && !isTestFile(rel) && !isTestSupportFile(rel);
  });
  return hasProductionImporter
    ? "only referenced from modules that are not production-reachable"
    : "only referenced by tests or test fixtures";
}

/**
 * Entry points the import graph cannot see because they are invoked as text.
 * Discovery is restricted to actual executable command bodies — package.json
 * script strings and the `run:` steps of workflows and composite actions,
 * extracted by parsing the YAML/JSON rather than scanning raw file text, so
 * metadata keys, prose, and comments never root anything. Inside a body the
 * recognizer honors actual `node`/`tsx` command targets (the reused
 * check-script-entrypoints extractor) and actual import expressions — the
 * inline `node` form setup-workspace's composite action uses — after stripping
 * `#` and `//` comment lines. Repo script source is deliberately NOT text-scanned:
 * script imports are AST edges like every other module, and script-to-script
 * spawn references stay the reverse audit's concern in
 * check-script-entrypoints.
 */
function collectStringReferencedEntrypoints(): Set<string> {
  const scannedPaths = new Set<string>();
  for (const rel of relPathByFile.values()) {
    scannedPaths.add(rel);
    scannedPaths.add(rel.replace(/\.[cm]?[jt]sx?$/, ""));
  }

  const referenced = new Set<string>();
  const record = (specifier: string): void => {
    const normalized = specifier.replace(/^\.\//, "");
    if (scannedPaths.has(normalized)) referenced.add(normalized);
  };

  const packageJsonPath = resolve(ROOT, "package.json");
  if (tryStat(packageJsonPath)?.isFile()) {
    let pkg: unknown = null;
    try {
      pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    } catch {
      pkg = null;
    }
    if (pkg && typeof pkg === "object" && "scripts" in pkg) {
      const scripts = pkg.scripts;
      if (scripts && typeof scripts === "object") {
        for (const command of Object.values(scripts)) {
          if (typeof command === "string") recordCommandBody(command, record);
        }
      }
    }
  }

  for (const referenceRoot of COMMAND_BODY_REFERENCE_ROOTS) {
    const yamlFiles = collectSourceFilesUnderRoot(referenceRoot, ROOT, {
      extensions: YAML_EXTENSIONS,
      excludedDirs: new Set(["node_modules"]),
    });
    for (const yamlFile of yamlFiles) {
      const rel = relative(ROOT, yamlFile).replaceAll("\\", "/");
      if (isTestFile(rel)) continue;
      for (const body of collectRunStepBodies(readFileSync(yamlFile, "utf8"))) {
        recordCommandBody(body, record);
      }
    }
  }
  return referenced;
}

/** Recognize command targets and import expressions inside one executable body. */
function recordCommandBody(body: string, record: (specifier: string) => void): void {
  for (const entrypoint of collectScriptEntrypoints(body, { allowLineBreaks: true })) {
    // Same trailing-punctuation normalization as check-script-entrypoints.
    record(entrypoint.replace(/[\\.,;:]+$/, ""));
  }
  const executable = body
    .split("\n")
    .filter((line) => !/^\s*(#|\/\/)/.test(line))
    .join("\n");
  for (const match of executable.matchAll(/\bfrom\s*["']([^"']+)["']/g)) {
    record(match[1] ?? "");
  }
  for (const match of executable.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    record(match[1] ?? "");
  }
}

/** Pull every `run:` step body out of a workflow or composite-action YAML file. */
function collectRunStepBodies(yamlText: string): string[] {
  let document: unknown;
  try {
    document = parseYaml(yamlText);
  } catch {
    // A malformed reference file has no readable executable body; nothing roots.
    return [];
  }
  if (!document || typeof document !== "object") return [];

  const bodies: string[] = [];
  const visitSteps = (steps: unknown): void => {
    if (!Array.isArray(steps)) return;
    for (const step of steps) {
      if (!step || typeof step !== "object" || !("run" in step)) continue;
      if (typeof step.run === "string") bodies.push(step.run);
    }
  };
  const visitJobs = (jobs: unknown): void => {
    if (!jobs || typeof jobs !== "object") return;
    for (const job of Object.values(jobs)) {
      if (!job || typeof job !== "object" || !("steps" in job)) continue;
      visitSteps(job.steps);
    }
  };

  if ("jobs" in document) visitJobs(document.jobs);
  if ("runs" in document && document.runs && typeof document.runs === "object" && "steps" in document.runs) {
    visitSteps(document.runs.steps);
  }
  return bodies;
}

function isTestFile(relPath: string): boolean {
  return relPath.includes("/__tests__/") || /\.test\.[^/]+$/.test(relPath) || /\.spec\.[^/]+$/.test(relPath);
}
