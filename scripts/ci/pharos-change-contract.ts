#!/usr/bin/env node
import type * as FocusedChecks from "../maintenance/run-focused-checks.ts";
import type * as PrImportGraphMod from "../lib/pr-import-graph.mts";
import type * as RoutingRegistry from "../lib/doc-ownership-registry.mts";
import type * as CriticalTestFilesMod from "../lib/critical-test-files.mts";
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import {
  type ChangeContract,
  type ChangeSource,
  type RouteWhyEntry,
  type SymbolDeclarationMatch,
  buildWhyProvenance,
  classifyChangedFilesWithSource,
  ExplicitPathError,
  findSymbolDeclarations,
  normalizeExplicitFiles,
  readChangedFiles,
} from "../lib/change-contract-routing.ts";
import {
  readHookInput,
  type HookViolation,
  withHookRule,
  appendHookDiagnostic,
  type HookMode,
  buildPermissionRequestDenyOutput,
  buildToolDenyOutput,
  findPreToolUseViolation,
  findPermissionRequestViolation,
} from "../lib/change-contract-hooks.ts";
import { buildSessionStartHookOutput } from "../lib/change-contract-render.ts";
import { formatRunbookReference, require } from "../lib/change-contract-common.ts";
export {
  type ChangeContract,
  type MatchedMethodologyLane,
  type RouteWhyEntry,
  type SymbolDeclarationMatch,
  type V9DigestImpact,
  buildWhyProvenance,
  classifyChangedFiles,
  findSymbolDeclarations,
  normalizeChangedFiles,
  normalizeExplicitFiles,
  readChangedFiles,
} from "../lib/change-contract-routing.ts";
export {
  findShellCommandViolation,
  findPreToolUseViolation,
  findPermissionRequestViolation,
  type HookInputResult,
  type HookInputDeps,
  getHookHarness,
  readHookInput,
  buildPreToolUseHookOutput,
  buildPermissionRequestHookOutput,
} from "../lib/change-contract-hooks.ts";
export { formatContract, buildSessionStartContext, buildSessionStartHookOutput } from "../lib/change-contract-render.ts";

const COMPACT_ROUTE_MAX_BYTES = 2048;

interface CliOptions {
  allowMissing: boolean;
  baseRef?: string;
  blastRadius: boolean;
  diagnostics: boolean;
  format: "json" | "text";
  headRef?: string;
  help: boolean;
  hook: string | null;
  noChecks: boolean;
  staged: boolean;
  symbol?: string;
  testSuite?: string;
  verbose: boolean;
  why: boolean;
  withChecks: boolean;
}

export interface BlastRadiusSummary {
  fallback?: string;
  sampleSuites: string[];
  suiteCount: number;
}

export interface TestSuiteProvenance {
  criticalContract: boolean;
  declaredSources: string[];
  directDependencies: string[];
  directDependencyCount: number;
  familyChecks: string[];
  suite: string;
}

function parseArgs(argv: readonly string[]): { explicitFiles: string[]; options: CliOptions } {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["base", "base-ref"], ["head", "head-ref"]],
    options: {
      json: { type: "boolean" },
      "no-checks": { type: "boolean" },
      "with-checks": { type: "boolean" },
      verbose: { type: "boolean" },
      "blast-radius": { type: "boolean" },
      why: { type: "boolean" },
      symbol: { type: "string" },
      test: { type: "string" },
      diagnostics: { type: "boolean" },
      "new-file": { type: "boolean", multiple: true },
      staged: { type: "boolean" },
      hook: { type: "string" },
      base: { type: "string" },
      head: { type: "string" },
      "base-ref": { type: "string" },
      "head-ref": { type: "string" },
      file: { type: "string", multiple: true },
    },
  });
  const hook = normalizeHookMode(typeof values.hook === "string" ? values.hook : null);
  if (hook && !["session-start", "pre-tool-use", "permission-request"].includes(hook)) {
    throw new CliUsageError(`Unknown hook mode: ${hook}`);
  }
  return {
    explicitFiles: (values.file ?? []) as string[],
    options: {
      allowMissing: Array.isArray(values["new-file"]) && values["new-file"].some(Boolean),
      baseRef: ((values.base ?? values["base-ref"]) as string | undefined) ?? process.env.PHAROS_CHANGE_CONTRACT_BASE_REF,
      blastRadius: values["blast-radius"] === true,
      diagnostics: values.diagnostics === true,
      format: values.json === true ? "json" : "text",
      headRef: ((values.head ?? values["head-ref"]) as string | undefined) ?? process.env.PHAROS_CHANGE_CONTRACT_HEAD_REF,
      help: values.help === true,
      hook,
      noChecks: values["no-checks"] === true,
      staged: values.staged === true,
      symbol: typeof values.symbol === "string" ? values.symbol : undefined,
      testSuite: typeof values.test === "string" ? values.test : undefined,
      verbose: values.verbose === true,
      why: values.why === true,
      withChecks: values["with-checks"] === true,
    },
  };
}

function normalizeHookMode(hook: string | null): string | null {
  if (!hook) return null;
  return String(hook)
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .toLowerCase();
}

function printHelp(): void {
  console.log(`Usage: npm run agent:route -- [options]

Compact ownership, V9 digest, methodology, skill, and focused-check routing lookup.

Options:
  --file <path>           Classify an explicit file path; repeatable
  --symbol <Name>         Locate exported declarations in shared/ via AST and route them
  --test <suite>          Explain which sources, globs, and imports select a test suite
  --staged                Classify staged files only
  --base, --base-ref <ref> Classify git diff base...head
  --head, --head-ref <ref> Classify git diff base...head
  --new-file              Suppress missing explicit-file warnings (repeatable)
  --blast-radius          Compute transitive Vitest suite closure size
  --why                   Explain why each family, test, skill, lane, and V9 status matched
  --with-checks           Expand full focused check command list
  --verbose               Emit full uncompacted output
  --no-checks             Skip check planning and command output
  --json                  Emit structured JSON output
  --diagnostics           Append safe per-hook diagnostics when a hook is selected
  --hook=session-start    Emit compact SessionStart hook JSON
  --hook=pre-tool-use     Emit hard-block hook JSON for unsafe tool calls
  --hook=permission-request
                          Emit production permission-policy hook JSON
`);
}

function quoteShellArg(arg: string): string {
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

function buildFocusedCommandHint(changedFiles: readonly string[], options: CliOptions): string {
  if (options.staged) return "npm run check:focused -- --staged";
  if (options.baseRef || options.headRef) {
    const parts = ["npm run check:focused --"];
    if (options.baseRef) parts.push(`--base ${quoteShellArg(options.baseRef)}`);
    if (options.headRef) parts.push(`--head ${quoteShellArg(options.headRef)}`);
    return parts.join(" ");
  }
  if (changedFiles.length > 0 && changedFiles.length <= 4) {
    return `npm run check:focused -- ${changedFiles.map((f) => `--file ${quoteShellArg(f)}`).join(" ")}`;
  }
  return "npm run check:focused";
}

function clampCompactRoute(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= COMPACT_ROUTE_MAX_BYTES) return text;
  const footer = "\n... (compact ≤2 KB cap; pass --verbose or --with-checks for full output)";
  const budget = Math.max(0, COMPACT_ROUTE_MAX_BYTES - Buffer.byteLength(footer, "utf8"));
  const buf = Buffer.from(text, "utf8");
  let end = budget;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  const slice = buf.subarray(0, end).toString("utf8");
  const nl = slice.lastIndexOf("\n");
  return `${nl > budget * 0.5 ? slice.slice(0, nl) : slice}${footer}`;
}

export function formatCompactRoute(
  contract: ChangeContract,
  extras: {
    blastRadius?: BlastRadiusSummary;
    focusedCommand?: string;
    symbolMatches?: SymbolDeclarationMatch[];
    verbose?: boolean;
    why?: RouteWhyEntry[];
    withChecks?: boolean;
  } = {},
): string {
  const verbose = extras.verbose === true;
  const withChecks = extras.withChecks === true;
  const lines: string[] = [];

  lines.push(`Pharos route (${contract.source}, ${contract.changedFiles.length} file${contract.changedFiles.length === 1 ? "" : "s"}):`);

  if (extras.symbolMatches && extras.symbolMatches.length > 0) {
    const preview = verbose ? extras.symbolMatches : extras.symbolMatches.slice(0, 6);
    lines.push(
      `Symbol: ${preview.map((m) => `${m.kind} ${m.name} @ ${m.file}:${m.line}`).join("; ")}`
      + (!verbose && extras.symbolMatches.length > preview.length ? ` (+${extras.symbolMatches.length - preview.length})` : ""),
    );
  }

  if (contract.changedFiles.length === 0) {
    lines.push("Files: none");
  } else {
    const maxFiles = verbose ? contract.changedFiles.length : 5;
    const shown = contract.changedFiles.slice(0, maxFiles);
    lines.push(`Files: ${shown.join(", ")}${contract.changedFiles.length > shown.length ? ` (+${contract.changedFiles.length - shown.length} more)` : ""}`);
  }

  if (contract.mappings.length === 0) {
    lines.push("Families: none (baseline checks + import-graph tests apply)");
  } else {
    const maxFamilies = verbose ? contract.mappings.length : 5;
    const shown = contract.mappings.slice(0, maxFamilies);
    lines.push("Families:");
    for (const m of shown) {
      const docPart = m.doc ? ` [doc: ${m.doc}]` : "";
      lines.push(`- ${m.label} (${m.id}, ${m.risk}/${m.tier})${docPart}`);
    }
    if (contract.mappings.length > shown.length) {
      lines.push(`- ... +${contract.mappings.length - shown.length} more families`);
    }
  }

  if (contract.methodologyLanes.length > 0) {
    lines.push("Methodology:");
    for (const lane of contract.methodologyLanes) {
      lines.push(`- ${lane.key} (#${lane.methodologyAnchor}) -> ${lane.docs.join(", ")} · sync: ${lane.syncCommand}`);
    }
  }

  if (contract.scopedContext.length > 0) {
    lines.push(`Guides: ${contract.scopedContext.join(", ")}`);
  }

  if (contract.suggestedSkills.length > 0) {
    lines.push(`Skills: ${contract.suggestedSkills.join(", ")}`);
  }

  lines.push(
    contract.v9Digest.status === "rotates"
      ? `V9 digest: rotates (${contract.v9Digest.matchedPaths.slice(0, 3).join(", ")}${contract.v9Digest.matchedPaths.length > 3 ? ` +${contract.v9Digest.matchedPaths.length - 3}` : ""})`
      : "V9 digest: neutral",
  );

  lines.push(`Deploy: pages=${contract.deploy.pagesImpact ? "yes" : "no"}, worker=${contract.deploy.workerImpact ? "yes" : "no"}`);

  if (contract.runbooks.length > 0) {
    const maxRunbooks = verbose ? contract.runbooks.length : 4;
    const shown = contract.runbooks.slice(0, maxRunbooks);
    lines.push(
      `Runbooks (${contract.runbooks.length}): ${shown.map((entry) => formatRunbookReference(entry)).join(", ")}`
      + (contract.runbooks.length > shown.length ? ` (+${contract.runbooks.length - shown.length} more)` : ""),
    );
  }

  if (contract.warnings.length > 0) {
    lines.push(`Warnings: ${contract.warnings.join(" | ")}`);
  }

  if (contract.declaredTests.length > 0) {
    const maxTests = verbose ? contract.declaredTests.length : 3;
    const shown = contract.declaredTests.slice(0, maxTests);
    lines.push(
      `Declared tests (${contract.declaredTests.length}): ${shown.join(", ")}`
      + (contract.declaredTests.length > shown.length ? ` (+${contract.declaredTests.length - shown.length} more)` : ""),
    );
  }

  if (extras.blastRadius) {
    const br = extras.blastRadius;
    lines.push(
      `Blast radius: ${br.suiteCount} test suite(s)${br.fallback ? ` [fallback: ${br.fallback}]` : ""}`
      + (br.sampleSuites.length > 0 ? ` — ${br.sampleSuites.slice(0, verbose ? br.sampleSuites.length : 4).join(", ")}` : ""),
    );
  }

  if (extras.focusedCommand) {
    lines.push(`Run: ${extras.focusedCommand}`);
  }

  if ((withChecks || verbose) && contract.checks.length > 0) {
    lines.push("Checks:");
    for (const check of contract.checks) {
      lines.push(`- ${check}`);
    }
  }

  if (extras.why && extras.why.length > 0) {
    lines.push("Why:");
    for (const item of extras.why) {
      lines.push(`- [${item.kind}] ${item.target}: ${item.reason}`);
    }
  }

  const output = lines.join("\n");
  return verbose || withChecks || Boolean(extras.why) ? output : clampCompactRoute(output);
}

function computeBlastRadius(changedFiles: readonly string[]): BlastRadiusSummary {
  const { loadPrImportGraph } = require("../maintenance/run-focused-checks.ts") as typeof FocusedChecks;
  const { planPrTestSelection } = require("../lib/pr-import-graph.mts") as typeof PrImportGraphMod;
  const graph = loadPrImportGraph();
  const selection = planPrTestSelection(changedFiles, { graph });
  const suites = selection.fallback ? graph.testFiles : selection.files;
  return {
    suiteCount: suites.length,
    sampleSuites: suites.slice(0, 8),
    ...(selection.fallback ? { fallback: selection.fallback } : {}),
  };
}

export function inspectTestSuiteProvenance(suiteInput: string): TestSuiteProvenance {
  const [suite] = normalizeExplicitFiles([suiteInput], { allowMissing: true });
  const { DECLARED_TEST_OWNERSHIP, PATH_FAMILIES } = require("../lib/doc-ownership-registry.mts") as typeof RoutingRegistry;
  const { CRITICAL_TEST_FILES } = require("../lib/critical-test-files.mts") as typeof CriticalTestFilesMod;
  const { loadPrImportGraph } = require("../maintenance/run-focused-checks.ts") as typeof FocusedChecks;

  const declaredSources = DECLARED_TEST_OWNERSHIP
    .filter((entry) => entry.tests.includes(suite))
    .flatMap((entry) => entry.sources);
  const familyChecks = PATH_FAMILIES
    .filter((family) => family.checks.some((cmd) => cmd.includes(suite)))
    .map((family) => family.id);
  const graph = loadPrImportGraph();
  const directDeps = [...(graph.dependencies.get(suite) ?? [])].sort();

  return {
    suite,
    criticalContract: CRITICAL_TEST_FILES.includes(suite),
    declaredSources: [...new Set(declaredSources)].sort(),
    familyChecks: [...new Set(familyChecks)].sort(),
    directDependencyCount: directDeps.length,
    directDependencies: directDeps,
  };
}

export interface RunCliDeps {
  readStdin?: () => string;
}

export function runCli(argv: readonly string[] = process.argv.slice(2), deps: RunCliDeps = {}): void {
  const { explicitFiles, options } = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }

  const hookRead = options.hook ? readHookInput(deps) : { input: {}, malformed: false };
  const hookMode = normalizeHookMode(options.hook);

  if (options.hook && hookRead.malformed) {
    const malformedViolation: HookViolation = {
      reason: withHookRule(
        "malformed-hook-input",
        "Hook payload was empty or malformed, so no policy could be applied. Enforcement modes deny by default; retry with a well-formed payload.",
      ),
      rule: "malformed-hook-input",
    };
    if (options.diagnostics || process.env.PHAROS_HOOK_DIAGNOSTICS === "1") {
      appendHookDiagnostic(hookMode as HookMode, {}, malformedViolation, true);
    }
    if (hookMode === "session-start") {
      console.error("pharos-change-contract: empty or malformed hook payload; no policy applied");
      console.log(JSON.stringify({}));
      return;
    }
    console.error(`pharos-change-contract: ${malformedViolation.reason}`);
    console.log(JSON.stringify(
      hookMode === "permission-request"
        ? buildPermissionRequestDenyOutput(malformedViolation.reason)
        : buildToolDenyOutput(malformedViolation.reason, "PreToolUse"),
    ));
    process.exitCode = 2;
    return;
  }

  const hookInput = hookRead.input;

  if (hookMode === "pre-tool-use") {
    const violation = findPreToolUseViolation(hookInput);
    if (options.diagnostics || process.env.PHAROS_HOOK_DIAGNOSTICS === "1") {
      appendHookDiagnostic(hookMode, hookInput, violation, false);
    }
    console.log(JSON.stringify(violation ? buildToolDenyOutput(violation.reason, "PreToolUse") : {}));
    return;
  }

  if (hookMode === "permission-request") {
    const violation = findPermissionRequestViolation(hookInput);
    if (options.diagnostics || process.env.PHAROS_HOOK_DIAGNOSTICS === "1") {
      appendHookDiagnostic(hookMode, hookInput, violation, false);
    }
    console.log(JSON.stringify(violation ? buildPermissionRequestDenyOutput(violation.reason) : {}));
    return;
  }

  if (options.testSuite) {
    const provenance = inspectTestSuiteProvenance(options.testSuite);
    if (options.format === "json") {
      console.log(JSON.stringify(provenance, null, 2));
      return;
    }
    const lines = [
      `Test suite provenance: ${provenance.suite}`,
      `- Critical contract: ${provenance.criticalContract ? "yes" : "no"}`,
      `- Declared testOwnership sources (${provenance.declaredSources.length}): ${provenance.declaredSources.join(", ") || "none"}`,
      `- Family check references (${provenance.familyChecks.length}): ${provenance.familyChecks.join(", ") || "none"}`,
      `- Direct import dependencies (${provenance.directDependencyCount}): ${provenance.directDependencies.slice(0, options.verbose ? provenance.directDependencies.length : 10).join(", ") || "none"}`
      + (!options.verbose && provenance.directDependencyCount > 10 ? ` (+${provenance.directDependencyCount - 10} more)` : ""),
    ];
    console.log(lines.join("\n"));
    return;
  }

  let symbolMatches: SymbolDeclarationMatch[] | undefined;
  let resolvedExplicit = explicitFiles;
  if (options.symbol) {
    symbolMatches = findSymbolDeclarations(options.symbol);
    if (symbolMatches.length === 0) {
      if (options.format === "json") {
        console.log(JSON.stringify({ symbol: options.symbol, matches: [], changedFiles: [] }, null, 2));
      } else {
        console.log(`Symbol "${options.symbol}": no declarations found under shared/.`);
      }
      return;
    }
    resolvedExplicit = [...new Set([...resolvedExplicit, ...symbolMatches.map((m) => m.file)])];
  }

  let changedFiles: string[];
  let source: ChangeSource;
  try {
    if (resolvedExplicit.length > 0) {
      source = "explicit files";
      changedFiles = normalizeExplicitFiles(resolvedExplicit, { allowMissing: options.allowMissing });
    } else if (options.staged) {
      source = "staged index";
      changedFiles = readChangedFiles({
        baseRef: options.baseRef,
        headRef: options.headRef,
        staged: true,
      });
    } else if (options.baseRef || options.headRef) {
      source = "base/head range";
      changedFiles = readChangedFiles({
        baseRef: options.baseRef,
        headRef: options.headRef,
        staged: false,
      });
    } else {
      source = "working tree";
      changedFiles = readChangedFiles({ staged: false });
    }
  } catch (error) {
    if (hookMode === "session-start" && !(error instanceof ExplicitPathError)) {
      const message = "Pharos change selection unavailable; pass explicit files (--file) if needed.";
      console.error(message);
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: message } }));
      return;
    }
    if (error instanceof ExplicitPathError) {
      console.error(`error: ${error.message}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  const contract = classifyChangedFilesWithSource(changedFiles, source);
  if (options.noChecks) contract.checks = [];

  if (hookMode === "session-start") {
    if (options.diagnostics || process.env.PHAROS_HOOK_DIAGNOSTICS === "1") {
      appendHookDiagnostic(hookMode, hookInput, null, false);
    }
    console.log(JSON.stringify(buildSessionStartHookOutput(contract)));
    return;
  }

  let blastRadius: BlastRadiusSummary | undefined;
  let focusedCommand: string | undefined;

  if (!options.noChecks && changedFiles.length > 0) {
    focusedCommand = buildFocusedCommandHint(changedFiles, options);
    if (options.withChecks || options.verbose) {
      const { buildFocusedCheckPlan } = require("../maintenance/run-focused-checks.ts") as typeof FocusedChecks;
      const plan = buildFocusedCheckPlan(changedFiles);
      contract.checks = plan.checks.map((check) => check.command);
      if (options.blastRadius) {
        blastRadius = {
          suiteCount: plan.testSuiteCount,
          sampleSuites: [],
          ...(plan.testSelectionFallback ? { fallback: plan.testSelectionFallback } : {}),
        };
      }
    } else {
      contract.checks = [focusedCommand];
    }
  }

  if (options.blastRadius && !blastRadius && changedFiles.length > 0) {
    blastRadius = computeBlastRadius(changedFiles);
  }

  const why = options.why ? buildWhyProvenance(contract) : undefined;

  if (options.format === "json") {
    const payload = {
      ...contract,
      ...(symbolMatches ? { symbolMatches } : {}),
      ...(blastRadius ? { blastRadius } : {}),
      ...(why ? { why } : {}),
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(
    formatCompactRoute(contract, {
      blastRadius,
      focusedCommand,
      symbolMatches,
      verbose: options.verbose,
      why,
      withChecks: options.withChecks,
    }),
  );
}

runDirectCli(import.meta.url, () => runCli(), { label: "pharos-change-contract" });
