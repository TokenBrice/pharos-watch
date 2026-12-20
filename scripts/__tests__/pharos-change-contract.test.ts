import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  buildPermissionRequestHookOutput,
  buildPreToolUseHookOutput,
  buildRouteContext,
  buildSessionStartHookOutput,
  classifyChangedFiles,
  findShellCommandViolation,
  formatContract,
  ROUTE_CONTEXT_CEILINGS,
  runCli,
} from "../ci/pharos-change-contract.ts";
import type { ChangeContract, RouteContextDocumentCache } from "../ci/pharos-change-contract.ts";
import { enumerateReadingSignatures } from "../lib/change-contract-routing.ts";
import { runCliEntrypoint } from "../lib/cli-args.mjs";
import { buildHookConfig } from "../lib/hook-manifest.mjs";
import { getCodexHookStates, runAgentHookSetup } from "../maintenance/setup-agent-hooks.ts";
import { analyzeShellCommand } from "../lib/shell-command-analysis.ts";
import type * as RoutingRegistry from "../lib/doc-ownership-registry.mts";
// Match the router's lazy module boundary when extending the routing fixture.
const { PATH_FAMILIES, DECLARED_TEST_OWNERSHIP } = createRequire(import.meta.url)("../lib/doc-ownership-registry.mts") as typeof RoutingRegistry;
const { buildFocusedCheckPlan } = createRequire(import.meta.url)("../maintenance/run-focused-checks.ts") as typeof import("../maintenance/run-focused-checks.ts");

// Enlarge only armed architecture reads; other reads and fixture writes pass through.
const routedReadPatch = vi.hoisted(() => ({ enlargeArchitectureBytes: 0, architectureReads: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], ...args: unknown[]) => {
      const value = (actual.readFileSync as (...readArgs: unknown[]) => unknown)(path, ...args);
      if (routedReadPatch.enlargeArchitectureBytes > 0 && String(path).endsWith("/docs/architecture.md") && typeof value === "string") {
        routedReadPatch.architectureReads++;
        return value.replace("#### ADR-28\n", `#### ADR-28\n${"x".repeat(routedReadPatch.enlargeArchitectureBytes)}\n`);
      }
      return value;
    }) as typeof actual.readFileSync,
  };
});

const SCORING_ENTRY = "shared/lib/safety-score-v9/evaluate-asset.ts";
const DIRECTORY_TABLE = "src/components/stablecoin-directory/stablecoin-table.tsx";
const USDT_RECORD = "shared/data/stablecoins/coins/usdt-tether.json";
const TELEGRAM_MIGRATION = "worker/migrations/0268_telegram_planning_lookup_indexes.sql";
const REPORT_APPENDIX = "docs/process/report-cards-appendix.md";
const OPAQUE_DENIAL = "opaque shell construct around a guarded command; run it directly";
const DEPLOY_DENIAL = "Raw production deploy commands", D1_DENIAL = "Remote D1 mutation commands";
const BLOCKED = { decision: "block", hookSpecificOutput: { permissionDecision: "deny" } }, PRE_DENY = { hookSpecificOutput: { permissionDecision: "deny" } };
const REQ_DENY = { hookSpecificOutput: { decision: { behavior: "deny" } } };
const DEX_ORCHESTRATOR = "worker/src/cron/dex-liquidity/orchestrator.ts", YIELD_HISTORY = "worker/src/api/yield-history.ts";
const SAFETY_MAP = "functions/safety-scores/map.json.ts", CLASSIFICATION = "shared/lib/classification.ts";
const REPORT_SCOPED = "docs/process/report-cards-appendix.md#scoped-evidence-and-exit-evaluation", DERIVED_DATA = "worker/src/lib/status/derived-data.ts";
const TELEGRAM_WEBHOOK = "worker/src/telegram/webhook/telegram-webhook.ts", INCIDENT_BUNDLE = "scripts/maintenance/worker-incident-bundle.mjs", FAILURE_SCENARIOS = "data/failure-scenarios.json";
const CI_PIPELINE_DOC = "docs/testing.md#ci-pipeline", FR = "docs/frontend-runtime-and-seo.md";
const INTEGRITY_DOCS = Array.from({ length: 8 }, (_, index) => `docs/architecture.md#adr-${index + 28}`);
const focusedCommands = (files: string[]) => buildFocusedCheckPlan(files).checks.map(({ command }) => command);
const mappingIds = (contract: ChangeContract) => contract.mappings.map(({ id }) => id);

function routeFile(file: string, mode?: Parameters<typeof classifyChangedFiles>[1]) {
  return classifyChangedFiles([file], mode);
}

function requireBlockingReason(output: unknown): string {
  if (typeof output !== "object" || output === null || !("reason" in output) || typeof output.reason !== "string") {
    throw new Error("Expected a blocking hook output with a reason");
  }

  return output.reason;
}

function preToolCommand(command: string) {
  return buildPreToolUseHookOutput({ tool_input: { command } });
}

function commandBlockingReason(command: string): string {
  return requireBlockingReason(preToolCommand(command));
}

type HookMode = "pre-tool-use" | "permission-request" | "session-start";

function runHookCliProcess(hook: HookMode, input = "", env: NodeJS.ProcessEnv = process.env, extraArgs: readonly string[] = []) {
  const result = spawnSync(
    process.execPath, ["--import", "tsx", resolve(process.cwd(), "scripts/ci/pharos-change-contract.ts"), `--hook=${hook}`, ...extraArgs],
    { cwd: process.cwd(), encoding: "utf8", env, input, timeout: 15_000 },
  );
  return { ...result, stderr: String(result.stderr ?? ""), stdout: String(result.stdout ?? "") };
}

// Immutable parsed snapshots are shared; selected ranges remain route-local.
const routeDocuments: RouteContextDocumentCache = new Map();
const measuredContext = (contract: Parameters<typeof buildRouteContext>[0]) =>
  buildRouteContext(contract, { documents: routeDocuments });

interface InProcessCliResult { status: number; stdout: string; stderr: string }

async function runContractCli(
  argv: readonly string[],
  { readStdin, env = {}, documents = routeDocuments }:
    { readStdin?: () => string; env?: Readonly<Record<string, string | undefined>>; documents?: RouteContextDocumentCache } = {},
): Promise<InProcessCliResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
  const previousExitCode = process.exitCode;
  const previousEnv = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  process.exitCode = undefined;
  Object.assign(process.env, env);
  try {
    await runCliEntrypoint(() => runCli(argv, { readStdin, documents }), {
      label: "pharos-change-contract",
      stderr: { write: (text: string) => { stderr.push(text); } },
    });
    return { status: process.exitCode ?? 0, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  } finally {
    process.exitCode = previousExitCode;
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    log.mockRestore();
    error.mockRestore();
  }
}

async function runHookInProcess(
  hook: HookMode, input = "", env: Readonly<Record<string, string | undefined>> = {}, extraArgs: readonly string[] = [],
): Promise<InProcessCliResult> {
  return runContractCli([`--hook=${hook}`, ...extraArgs], { readStdin: () => input, env });
}

function docKeys(contract: { docs: Array<{ anchor?: string; path: string }> }): string[] {
  return contract.docs.map((doc) => doc.anchor ? `${doc.path}#${doc.anchor}` : doc.path);
}

function expectDocs(contract: Pick<ChangeContract, "docs">, keys: readonly string[]) {
  expect(docKeys(contract)).toEqual(expect.arrayContaining([...keys]));
}

function expectIntegrityObligations(contract: Pick<ChangeContract, "docs">, methodology: boolean) {
  expectDocs(contract, methodology ? [...INTEGRITY_DOCS, "docs/architecture.md#adr-3"] : INTEGRITY_DOCS);
}

// Measured fixture ratchets are separate from advisory class ceilings.
const ROUTE_FIXTURES = [
  [DIRECTORY_TABLE, 19_271, 19_271], ["src/app/yield/page.tsx", 53_014, 53_014],
  [DEX_ORCHESTRATOR, 40_699, 40_699], [YIELD_HISTORY, 83_167, 83_167], [SCORING_ENTRY, 66_803, 66_803], [CLASSIFICATION, 46_638, 46_638],
  [SAFETY_MAP, 23_092, 30_482], [USDT_RECORD, 35_104, 35_104], [TELEGRAM_WEBHOOK, 44_769, 44_769], [TELEGRAM_MIGRATION, 27_011, 27_011],
] as const;

let readingSignatures: ReturnType<typeof enumerateReadingSignatures> | undefined;

function withSqlFixture<T>(sql: string, callback: (path: string) => T): T {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "pharos-change-contract-sql-"));
  const sqlPath = join(fixtureRoot, "query.sql");
  writeFileSync(sqlPath, sql);
  try {
    return callback(sqlPath);
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
}

describe("route context accounting", () => {
  type ContextInput = Parameters<typeof buildRouteContext>[0];
  function metrics(bytes: number, characters: number, lines: number, approximateTokens: number) {
    return { bytes, characters, lines, approximateTokens };
  }

  const guide = (anchor: string) => ({ path: "guide.md", anchor });
  const contextInput = (docs: ContextInput["docs"], overrides: Partial<ContextInput> = {}): ContextInput =>
    ({ docs, scopedContext: [], background: [], ...overrides });

  function withContextFixture(callback: (repoRoot: string) => void) {
    const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "pharos-route-context-")));
    writeFileSync(join(repoRoot, "AGENTS.md"), "# Root\né😀\n");
    writeFileSync(join(repoRoot, "CLAUDE.md"), "@AGENTS.md\n");
    writeFileSync(join(repoRoot, "scope.md"), "# Scope\n");
    writeFileSync(join(repoRoot, "guide.md"), "# Guide\n\n## One\né😀\n### Child\nnested\n## Two\nlast\n");
    try {
      callback(repoRoot);
    } finally {
      rmSync(repoRoot, { force: true, recursive: true });
    }
  }

  it("counts UTF-8 bytes, physical lines and character-based tokens over the range union", () => {
    withContextFixture((repoRoot) => {
      const input = contextInput([guide("one"), guide("child"), guide("two"), { path: "./guide.md", anchor: "one" }], {
        scopedContext: ["scope.md"],
        // Conditional references must not be opened or charged.
        background: [{ path: "not-preloaded.md", anchor: "conditional" }],
      });
      const context = buildRouteContext(input, { repoRoot });
      expect(context.total).toEqual(metrics(65, 59, 9, 15));
      expect(context.files.find((file) => file.path === "guide.md")).toEqual({
        path: "guide.md", ...metrics(43, 40, 6, 10),
        ranges: [{ startLine: 3, endLine: 8, ...metrics(43, 40, 6, 10) }],
      });
      expect(context.references.find((ref) => ref.anchor === "one")).toEqual({
        path: "guide.md", anchor: "one", kind: "primary", requiredReason: "Selected primary ownership reference",
        startLine: 3, endLine: 6, ...metrics(31, 28, 4, 7),
      });
      expect(context.references.filter((ref) => ref.anchor === "one")).toHaveLength(1);
      expect(context.background).toEqual([{ path: "not-preloaded.md", anchor: "conditional" }]);
    });
  });

  it("counts the authored root once through scoped, primary, canonical-path and Claude aliases", () => {
    withContextFixture((repoRoot) => {
      symlinkSync(join(repoRoot, "AGENTS.md"), join(repoRoot, "root-link.md"));
      const context = buildRouteContext({
        docs: [{ path: "AGENTS.md" }, { path: "./AGENTS.md" }, { path: "CLAUDE.md" }, { path: "root-link.md" }],
        scopedContext: ["AGENTS.md"],
        background: [],
      }, { repoRoot });
      expect(context.total).toEqual(metrics(14, 11, 2, 3));
      expect(context.references).toEqual([{
        path: "AGENTS.md", kind: "root", requiredReason: "Root repository instructions",
        startLine: 1, endLine: 2, ...metrics(14, 11, 2, 3),
      }]);
      expect(context.files).toHaveLength(1);
    });
  });

  it("keeps context paths repository-relative through a symlinked root", () => {
    withContextFixture((repoRoot) => {
      const alias = join(repoRoot, "repo-alias");
      symlinkSync(repoRoot, alias, "dir");
      const contract = contextInput([guide("one")], { scopedContext: ["scope.md"] });
      expect(buildRouteContext(contract, { repoRoot: alias })).toEqual(buildRouteContext(contract, { repoRoot }));
    });
  });

  it("lets whole-file reads subsume sections and merges adjacent selected ranges", () => {
    withContextFixture((repoRoot) => {
      const contract = contextInput([guide("child"), guide("two")]);
      const adjacent = buildRouteContext(contract, { repoRoot });
      expect(adjacent.files.find((file) => file.path === "guide.md")?.ranges).toHaveLength(1);
      // Child and Two are adjacent. One omitted preceding section is not charged.
      expect(adjacent.total).toEqual(metrics(43, 40, 6, 10));
      const whole = buildRouteContext({ ...contract, docs: [...contract.docs, { path: "guide.md" }] }, { repoRoot });
      expect(whole.total).toEqual(metrics(66, 60, 10, 15));
      expect(whole.files.find((file) => file.path === "guide.md")?.ranges).toEqual([
        { startLine: 1, endLine: 8, ...metrics(52, 49, 8, 13) },
      ]);
    });
  });

  it("does not charge gaps and counts the final physical line without a trailing newline", () => {
    withContextFixture((repoRoot) => {
      writeFileSync(join(repoRoot, "guide.md"), "# Guide\n## One\none\n## Gap\nskip\n## Two\ntwo");
      const context = buildRouteContext(contextInput([guide("one"), guide("two")]), { repoRoot });
      expect(context.total).toEqual(metrics(35, 32, 6, 8));
      expect(context.files.find((file) => file.path === "guide.md")?.ranges).toEqual([
        { startLine: 2, endLine: 3, ...metrics(11, 11, 2, 3) },
        { startLine: 6, endLine: 7, ...metrics(10, 10, 2, 3) },
      ]);
    });
  });

  it("shares parsed document snapshots without sharing selected ranges between routes", () => {
    withContextFixture((repoRoot) => {
      const documents: RouteContextDocumentCache = new Map();
      const first = contextInput([guide("one")]);
      const second = contextInput([guide("two")]);
      const firstContext = buildRouteContext(first, { repoRoot, documents });
      const parsed = documents.get(join(repoRoot, "guide.md"))?.document;
      expect(parsed).toBeDefined();
      const secondContext = buildRouteContext(second, { repoRoot, documents });
      expect(documents.get(join(repoRoot, "guide.md"))?.document).toBe(parsed);
      expect(documents.size).toBe(2);
      expect(firstContext).toEqual(buildRouteContext(first, { repoRoot }));
      expect(secondContext).toEqual(buildRouteContext(second, { repoRoot }));
      expect(secondContext.references.some((reference) => reference.anchor === "one")).toBe(false);
    });
  });

  it.each([
    ["missing required file", contextInput([{ path: "missing.md" }]), "Cannot account for missing.md"],
    ["missing anchor", contextInput([guide("missing")]), "Cannot account for guide.md#missing: Missing Markdown anchor: #missing"],
    ["missing scoped instructions", contextInput([], { scopedContext: ["missing/AGENTS.md"] }), "Cannot account for missing/AGENTS.md"],
  ] as const)("fails on a %s without changing classification", (_name, input, message) => {
    withContextFixture((repoRoot) => { expect(() => buildRouteContext(input, { repoRoot })).toThrow(message); });
  });

  it("prints the same measured payload in text and keeps accounting outside check selection", () => {
    const contract = routeFile(SCORING_ENTRY);
    const original = JSON.stringify(contract);
    const context = measuredContext(contract);
    expect(JSON.stringify(contract)).toBe(original);
    const text = formatContract(contract, { context });
    expect(text).toContain(`Total initial routed context: ${context.total.bytes} B, ${context.total.lines} lines, ~${context.total.approximateTokens} tokens (merged per file).`);
    for (const reference of context.references) {
      expect(text).toContain(`${reference.bytes} B, ${reference.lines} lines, ~${reference.approximateTokens} tokens`);
    }
    expect(text).toContain("Background references are not counted.");
    expect(text).not.toContain("Relevant skills:");
    const migration = routeFile("worker/migrations/0001_example.sql");
    expect(migration.skills).toEqual(["d1-migration-rollout"]);
    expect(routeFile("worker/src/handlers/scheduled/example.ts").skills).toEqual(["worker-cron-change"]);
    expect(routeFile("worker/src/lib/reserve-feed-reviews.ts").skills).toEqual(["review-registry-renewal"]);
    expect(formatContract(migration)).toContain("Relevant skills:\n- .agents/skills/d1-migration-rollout/SKILL.md");
    expect(text).toContain("Required ownership reference (not subject to the reading cap)");
  });
});

describe("reading selectors and context modes", () => {
  it.each([
    [CLASSIFICATION, false], [USDT_RECORD, false], [SCORING_ENTRY, true], [DEX_ORCHESTRATOR, true], [YIELD_HISTORY, true],
    [TELEGRAM_WEBHOOK, false], [TELEGRAM_MIGRATION, false], [SAFETY_MAP, true],
    ["shared/lib/supply.ts", false], ["worker/src/cron/sync-stablecoins.ts", true], [DERIVED_DATA, false],
    ["worker/src/lib/collateral-drift.ts", false],
  ] as const)("keeps integrity ADRs primary and undemoted for %s", (file, methodology) => {
    for (const mode of ["auto", "contract"] as const) {
      const contract = routeFile(file, mode);
      const keys = [...INTEGRITY_DOCS];
      if (methodology) keys.push("docs/architecture.md#adr-3");
      if (file.startsWith("shared/")) keys.push("docs/architecture.md#typescript-target-constraints");
      expectDocs(contract, keys);
      expectDocs({ docs: contract.requiredDocs }, keys);
      expect(docKeys({ docs: contract.background }).filter((key) => keys.includes(key))).toEqual([]);
    }
  });

  function withReadingFamily(callback: () => void) {
    const originalLength = PATH_FAMILIES.length;
    PATH_FAMILIES.push({
      id: "reading-fixture", label: "Reading fixture", risk: "high", tier: "specific",
      sourceGlobs: ["reading-fixture/**"], checks: ["fixture-check"], hardRules: [], scopedContext: [], background: [],
      docs: [{ path: "default.md" }],
      required: [{ path: "required.md" }],
      reading: [{ sources: ["reading-fixture/selected.ts"],
        local: [{ path: "local.md" }], contract: [{ path: "contract.md" }],
        required: [{ path: "selector-required.md" }] }],
    });
    try {
      callback();
    } finally {
      PATH_FAMILIES.splice(originalLength);
    }
  }

  it("falls back per input file in a mixed batch and contract augments local", () => {
    withReadingFamily(() => {
      const files = ["reading-fixture/selected.ts", "reading-fixture/unselected.ts"];
      const local = classifyChangedFiles(files);
      expect(docKeys(local)).toEqual(["local.md", "default.md", "required.md", "selector-required.md"]);
      expect(docKeys(classifyChangedFiles(files, "contract")))
        .toEqual(["local.md", "default.md", "contract.md", "required.md", "selector-required.md"]);
      expect(docKeys(routeFile("reading-fixture/selected.ts")))
        .toEqual(["local.md", "required.md", "selector-required.md"]);
      expect(docKeys(routeFile("reading-fixture/unselected.ts"))).toEqual(["default.md", "required.md"]);
    });
  });

  it("never demotes required refs, even when authored after six ordinary refs or repeated as background", () => {
    withReadingFamily(() => {
      const family = PATH_FAMILIES[PATH_FAMILIES.length - 1];
      family.docs = Array.from({ length: 7 }, (_, index) => ({ path: `ordinary-${index + 1}.md` }));
      family.background = [{ path: "required.md" }];
      const contract = routeFile("reading-fixture/unselected.ts");
      expect(docKeys(contract)).toEqual(["ordinary-1.md", "ordinary-2.md", "ordinary-3.md", "ordinary-4.md", "ordinary-5.md", "ordinary-6.md", "required.md"]);
      expect(contract.background).toEqual([{ path: "ordinary-7.md" }]);
    });
  });

  it("orders selector-owned reading separately without changing mappings or check order", () => {
    withReadingFamily(() => {
      PATH_FAMILIES.push({
        id: "generic-reading-fixture", label: "A generic fixture", risk: "high", tier: "specific",
        sourceGlobs: ["reading-fixture/**"], checks: ["generic-check"], docs: [{ path: "generic.md" }],
        hardRules: [], scopedContext: [], background: [],
      });
      const local = routeFile("reading-fixture/selected.ts");
      const contract = routeFile("reading-fixture/selected.ts", "contract");
      expect(mappingIds(local)).toEqual(["generic-reading-fixture", "reading-fixture"]);
      expect(docKeys(local).slice(0, 2)).toEqual(["local.md", "generic.md"]);
      expect(contract.checks).toEqual(local.checks);
      expect(contract.checks).toEqual(["generic-check", "fixture-check"]);
    });
  });

  it("uses contract reading for implementation inputs on two surfaces but not tests or doc companions", () => {
    const implementation = DIRECTORY_TABLE;
    expect(routeFile(implementation).contextMode.effective).toBe("local");
    const contract = classifyChangedFiles([implementation, "worker/src/lib/db.ts"]);
    expect(contract.contextMode.effective).toBe("contract");
    expect(contract.contextMode.reasons).toContain("Implementation inputs span surfaces: src, worker");
    expect(classifyChangedFiles([implementation, "worker/src/lib/__tests__/db.test.ts"]).contextMode.effective).toBe("local");
    expect(classifyChangedFiles([implementation, "shared/AGENTS.md"]).contextMode.effective).toBe("local");
  });

  it.each([
    "shared/types/api.ts", "shared/lib/api-endpoints/catalog.ts", "shared/lib/example-contract.ts",
    CLASSIFICATION, "shared/lib/methodology-versions/constants.ts",
    "shared/data/methodology-changelogs/example.json", USDT_RECORD, SCORING_ENTRY, "shared/data/safety-score-v9/inputs.json",
    TELEGRAM_MIGRATION, "shared/contracts/api-meta.ts",
  ])("upgrades contract-sensitive input %s using ownership glob semantics", (file) => {
    const contract = routeFile(file);
    expect(contract.contextMode.effective).toBe("contract");
    expect(contract.contextMode.reasons.some((reason) => reason.startsWith("Contract-sensitive input:"))).toBe(true);
  });

  it.each(["local", "invalid", "AUTO", ""])("rejects invalid --context=%s", async (context) => {
    const result = await runContractCli([`--context=${context}`, "--file", DIRECTORY_TABLE, "--json"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(context === "" ? "--context requires a non-empty value" : "Invalid --context");
    expect(result.stdout).toBe("");
  });

  it.each(["auto", "contract"] as const)("routes aggregate, archive and test budget inputs in %s", (mode) => {
    const route = (file: string) => routeFile(file, mode);
    expectDocs(route("worker/src/lib/mint-burn-pipeline/flow-aggregate.ts"), ["docs/api-reference.md#get-apimint-burn-flows"]);
    expectDocs(route(".github/workflows/validation-archive-roll.yml"), [
      "docs/process/pre-cliff-baseline.md", "docs/process/pre-cliff-baseline-log.md", "docs/scripts.md#pre-cliff-validation-archive",
    ]);
    const budget = ".ci/test-corpus-budget.json";
    expect(mappingIds(route(budget))).toContain("validation-ci-policy");
    expectDocs(route(budget), ["docs/testing.md#test-corpus-budget"]);
    expect(focusedCommands([budget])).toContain("npm run check:test-corpus-budget -- --metrics-only");
  });

  it.each(["auto", "contract"] as const)("fails unmapped CLI routing without a runnable plan in %s mode", async (context) => {
    const result = await runContractCli([`--context=${context}`, "--new-file", "--file", "unmapped.fixture", "--file", DIRECTORY_TABLE, "--json"]);
    expect(result.status).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output.unmappedPaths).toEqual(["unmapped.fixture"]);
    expect(output.checks).toEqual([]);
    expect(output.warnings).toEqual(expect.arrayContaining([expect.stringContaining("Missing documentation owner")]));
  });

  it.each([
    DIRECTORY_TABLE, "src/app/yield/page.tsx", DEX_ORCHESTRATOR, YIELD_HISTORY, SCORING_ENTRY, CLASSIFICATION, SAFETY_MAP, USDT_RECORD,
    TELEGRAM_WEBHOOK, TELEGRAM_MIGRATION, "scripts/maintenance/worker-evidence-report.mjs",
    "src/components/ui/button.tsx", "src/app/layout.tsx", FAILURE_SCENARIOS,
    "src/lib/status-dashboard-model.ts", "src/lib/status/probe-model.ts", DERIVED_DATA, "worker/src/lib/status/evaluation-context.ts",
    "worker/src/cron/sync-stablecoins.ts", "worker/src/cron/sync-stablecoins/stages.ts",
  ])("keeps the emitted check plan byte-identical across modes for %s", async (file) => {
    const outputs = [];
    for (const context of ["auto", "contract"] as const) {
      const result = await runContractCli([`--context=${context}`, "--file", file, "--json"]);
      expect(result.status).toBe(0);
      outputs.push(JSON.parse(result.stdout));
    }
    expect(JSON.stringify(outputs[0].checks)).toBe(JSON.stringify(outputs[1].checks));
    expect(outputs[0].checks).toEqual(focusedCommands([file]));
    expect(outputs[0].mappings).toEqual(outputs[1].mappings);
    expect(outputs[0].contextMode.requested).toBe("auto");
    expect(outputs[1].contextMode).toEqual({ requested: "contract", effective: "contract", reasons: ["Explicit contract context"] });
  });

  it.each(["auto", "contract"] as const)("bounds domain reading and preserves mixed defaults in %s", (mode) => {
    const route = (files: string[]) => classifyChangedFiles(files, mode);
    const catalog = USDT_RECORD;
    const frontend = "src/lib/status-dashboard-model.ts", loader = DERIVED_DATA;
    for (const [file, id, path, local, extra] of [
      ["src/components/ui/button.tsx", "frontend-routes", FR, [], []],
      ["src/app/error.tsx", "frontend-routes", FR, ["chrome-and-loading", "runtime-host-and-env-rules"], []],
      ["src/app/layout.tsx", "frontend-routes", FR, ["chrome-and-loading", "runtime-host-and-env-rules", "metadata-and-crawl-ownership"], []],
      ["src/components/breadcrumb-json-ld.tsx", "frontend-routes", FR, ["metadata-and-crawl-ownership"], []],
      ["src/lib/rss.ts", "frontend-routes", FR, ["static-feed-route-handlers", "metadata-and-crawl-ownership"], []],
      [frontend, "status-and-runbooks", "docs/status-dashboard.md", ["frontend-flow", "public-status-projection", "rendering-and-refresh-contract"], ["backend-contract-get-apistatus", "timestamp-admission", "overall-status"]],
      [loader, "status-and-runbooks", "docs/status-dashboard.md", ["backend-contract-get-apistatus", "timestamp-admission", "mintburn-reconciliation-card"], ["public-status-projection"]],
    ] as const) {
      const contract = route([file]);
      expect(mappingIds(contract)).toContain(id);
      expect(contract.docs.filter((doc) => doc.path === path).map((doc) => doc.anchor)).toEqual([...local, ...(mode === "contract" ? extra : [])]);
    }
    for (const [id, files] of [
      ["stablecoin-registry", [FAILURE_SCENARIOS]], ["stablecoin-registry", [catalog, FAILURE_SCENARIOS]],
      ["status-and-runbooks", [frontend, loader, INCIDENT_BUNDLE]],
      ["status-and-runbooks", ["worker/src/lib/status/evaluation-context.ts"]], ["status-and-runbooks", [INCIDENT_BUNDLE]],
    ] as const) {
      const family = PATH_FAMILIES.find((entry) => entry.id === id)!;
      const contract = route([...files]);
      expectDocs({ docs: [...contract.docs, ...contract.background] }, docKeys(family));
      if (files.length === 1) {
        const reading = family.reading;
        try { family.reading = undefined; expect(route([...files])).toEqual(contract); }
        finally { family.reading = reading; }
      }
    }
    const registry = PATH_FAMILIES.find((family) => family.id === "stablecoin-registry")!;
    const failure = "docs/process/failure-scenarios.md";
    expect(route([catalog]).mappings.map((mapping) => mapping.id)).toContain(registry.id);
    expectDocs(route([catalog]), docKeys(registry).filter((key) => key !== failure));
    expect(docKeys(route([catalog]))).not.toContain(failure);
    const file = "worker/src/cron/sync-stablecoins.ts", stage = "worker/src/cron/sync-stablecoins/stages.ts";
    const contract = route([file]), peer = route([stage]);
    expect(mappingIds(contract)).toEqual(["pricing-pipeline", "worker-cron", "worker-runtime"]);
    for (const field of ["docs", "requiredDocs", "background", "hardRules", "deploy"] as const) expect(contract[field]).toEqual(peer[field]);
    const plan = buildFocusedCheckPlan([file]);
    const nonVitest = (checks: typeof plan.checks, target: string) =>
      checks.filter((check) => check.source !== "pr-test-selection").map((check) => check.command.replaceAll(target, "<target>"));
    expect(nonVitest(plan.checks, file)).toEqual(nonVitest(buildFocusedCheckPlan([stage]).checks, stage));
    expect(plan.checks.some((check) => check.source === "pr-test-selection" && check.command.includes("sync-stablecoins.test.ts"))).toBe(true);
    expect(buildFocusedCheckPlan([stage]).checks.some((check) => check.source === "pr-test-selection" && check.command.includes("sync-stablecoins-stages.test.ts"))).toBe(true);
    expect(plan.checks.some((check) => check.command === "npm run audit:pricing-providers")).toBe(false);
    expect(buildFocusedCheckPlan([file], { includeLive: true }).checks.some((check) => check.command === "npm run audit:pricing-providers")).toBe(true);
    const pricing = PATH_FAMILIES.find((family) => family.id === "pricing-pipeline")!, sources = pricing.sourceGlobs;
    try {
      pricing.sourceGlobs = sources.filter((source) => source !== file);
      const before = buildFocusedCheckPlan([file]);
      expect(plan.classification.deploy).toEqual(before.classification.deploy);
    } finally { pricing.sourceGlobs = sources; }
    for (const file of ["public/og-cemetery.png", "scripts/maintenance/state/og-cemetery-signature.json"]) {
      const contract = route([file]);
      expect(contract.unmappedPaths).toEqual([]);
      expect(mappingIds(contract)).toEqual([file.startsWith("public/") ? "frontend-routes" : "scripts-tooling"]);
      expect(buildFocusedCheckPlan([file]).checks.length).toBeGreaterThan(0);
    }
  });

  it.each(["auto", "contract"] as const)("keeps evaluator %s reading at the scoring seam, not consumer implementations", (mode) => {
    const contract = routeFile(SCORING_ENTRY, mode);
    expect(contract.contextMode.effective).toBe("contract");
    expectDocs(contract, ["docs/report-cards.md#v10-model", REPORT_SCOPED, "docs/report-cards.md#api", "docs/report-cards.md#consumers"]);
    expect(docKeys({ docs: [...contract.docs, ...contract.background] }))
      .not.toContain("docs/digest-pipeline.md#generation");
    expect([...contract.docs, ...contract.background].some((doc) => doc.path === "docs/safety-score-map.md")).toBe(false);
    warnIfOverBudget(`evaluator seam (${mode})`, measuredContext(contract));
  });

  it.each([
    "worker/src/cron/compute-safety-score-v9.ts", "worker/src/cron/prepare-safety-score-v9-input.ts",
    "worker/src/lib/safety-score-v9/publication-journal.ts", "worker/src/lib/safety-score-v9/publication-replay-capture.ts",
    "worker/src/lib/safety-score-v9/publication-runner.ts",
  ])("routes a lone scoring publication path %s through the contract seam", (file) => {
    const contract = routeFile(file);
    expect(contract.contextMode.effective).toBe("contract");
    expectDocs(contract, ["docs/report-cards.md#api", "docs/report-cards.md#consumers"]);
  });

  const datasetDocs = ["docs/scripts.md#build-and-generated-artifacts", "docs/api-reference.md#surface-split"];
  it.each([
    ["data/ai-summaries.json", "stablecoin-registry", ["docs/process/adding-a-stablecoin.md#6b-editorial-summary", "docs/editorial-style.md#registers-by-surface"], false, []],
    ["src/lib/compliance-model.ts", "compliance", ["docs/compliance-page.md#data-projection", "docs/mica-tracker.md#status-criteria", "docs/genius-tracker.md#sourcing--source-kinds"], false, []],
    ["public/critical-css-loader.js", "", ["docs/scripts.md#build-and-generated-artifacts"], false, ["scripts/__tests__/inline-homepage-critical-css.test.ts"]],
    ["scripts/ci/legacy-og-redirects.json", "frontend-routes", ["docs/og-images.md#2-editorial-content-cards-publicog-editorial-png"], false, []],
    ["scripts/maintenance/generate-llms-txt.ts", "frontend-routes", [`${FR}#metadata-and-crawl-ownership`, "docs/stablecoin-detail-page.md#route-shape"], false, []],
    ...["top-stablecoins", "depeg-history", "scores-latest", "peg-mechanism-distribution"].map((name) =>
      [`public/datasets/${name}/2026-10-28.json`, "scripts-tooling", datasetDocs, true, []] as const),
    ...["scripts/maintenance/generate-public-datasets.ts", "scripts/lib/public-dataset-artifacts.ts", "src/lib/datasets/public-dataset-current.ts"].map((file) =>
      [file, "", datasetDocs, false, []] as const),
    ["worker/src/lib/dexscreener.ts", "methodology-scoring", ["docs/dex-liquidity.md#discovery-cron", "docs/process/dex-liquidity-appendix.md#methodology-versioning"], false,
      ["worker/src/lib/__tests__/dexscreener.test.ts", "worker/src/cron/dex-discovery/__tests__/dexscreener-census.test.ts"]],
  ] as const)("routes %s to its domain docs and declared tests", (file, owner, docs, exact, tests) => {
    const contract = routeFile(file);
    expect(contract.unmappedPaths).toEqual([]);
    if (owner) expect(mappingIds(contract)).toEqual(exact ? [owner] : expect.arrayContaining([owner]));
    expect(docKeys(contract)).toEqual(exact ? docs : expect.arrayContaining([...docs]));
    if (tests.length) expect(DECLARED_TEST_OWNERSHIP.find((entry) => entry.sources.includes(file))?.tests).toEqual(expect.arrayContaining([...tests]));
    if (file === "data/ai-summaries.json") {
      expectIntegrityObligations(contract, false);
      expect(focusedCommands([file]).join("\n")).toContain("shared/lib/__tests__/ai-summary-claims.test.ts");
    }
    if (file === "scripts/maintenance/generate-llms-txt.ts" || docs === datasetDocs) warnIfOverBudget(file, measuredContext(contract));
  });

  it.each([
    ["worker/src/lib/safety-score-v9/supply-attribution.ts", "supply-attribution-and-in-flight-accounting"],
    ["worker/src/cron/sync-v9-supply-attribution.ts", "supply-attribution-and-in-flight-accounting"],
    ["worker/src/lib/safety-score-v9/extension-bridge.ts", "bridge-in-flight-accounting"],
    ["shared/lib/safety-score-v9/control-bridge-join.ts", "bridge-in-flight-accounting"],
    ["shared/lib/__tests__/safety-score-v9-control-bridge-sections.test.ts", "bridge-in-flight-accounting"],
  ])("retains the accounting contract for %s", (file, anchor) => {
    const contract = routeFile(file);
    expectDocs(contract, [`docs/process/report-cards-appendix.md#${anchor}`]);
    expect(contract.requiredDocs).toContainEqual({ path: REPORT_APPENDIX, anchor });
  });

  it.each(["json", "png"])("starts Functions map.%s with runtime serving and retains its feature owner", (extension) => {
    const file = `functions/safety-scores/map.${extension}.ts`;
    const contract = routeFile(file);
    expect(docKeys(contract).slice(0, 3)).toEqual([
      `${FR}#pages-function-endpoints`, "docs/worker-infrastructure.md#http-request-handling-entry", "docs/safety-score-map.md#serving",
    ]);
    expect(mappingIds(contract)).toEqual(["validation-ci-policy", "safety-score-v9"]);
    expectDocs(contract, INTEGRITY_DOCS);
    expect(docKeys(contract)).not.toContain(CI_PIPELINE_DOC);
    expectDocs({ docs: contract.background }, ["docs/deployment-process.md#ci-deploy-sequence"]);
    warnIfOverBudget(`Functions map.${extension}`, measuredContext(contract));
  });

  it.each([
    ["scripts/maintenance/build-safety-score-map.ts", "generator"], ["scripts/maintenance/publish-safety-score-map.ts", "publication"],
    [".github/workflows/safety-map-refresh.yml", "publication"],
  ])("keeps the map implementation owner bounded for %s", (file, anchor) => {
    const contract = routeFile(file);
    expect(docKeys(contract)[0]).toBe(`docs/safety-score-map.md#${anchor}`);
    expect(docKeys(contract)).not.toContain("docs/safety-score-map.md");
    if (anchor === "publication") expectDocs(contract, [CI_PIPELINE_DOC]);
  });

  it.each([
    "scripts/maintenance/probe-page-performance.mjs", "scripts/maintenance/__tests__/probe-page-performance.test.ts",
    "scripts/maintenance/report-build-size.mjs", "scripts/maintenance/__tests__/report-build-size.test.ts",
    "scripts/maintenance/lighthouse-static-export.ts", "scripts/maintenance/analyze-web-vitals.mjs",
    "scripts/ci/check-live-api-cache-policy.mjs",
  ])("routes performance tooling %s to its guardrail contract and focused suites", (file) => {
    const contract = routeFile(file);
    expectDocs(contract, ["docs/testing.md#performance-guardrails"]);
    expect(contract.checks.join("\n")).toContain("scripts/maintenance/__tests__/probe-page-performance.test.ts");
    expect(contract.checks.join("\n")).toContain("scripts/maintenance/__tests__/report-build-size.test.ts");
  });

  it.each(["worker/src/cron/daily-digest.ts", "worker/src/cron/digest-publication-watchdog.ts"])(
    "retains generation for digest producer %s", (file) => { expectDocs(routeFile(file), ["docs/digest-pipeline.md#generation"]); },
  );

  it.each([
    ["docs/process/supply-snapshot-appendix.md", "docs/supply-snapshot.md#coverage-decisions"],
    ["docs/safety-score-map.md", "docs/safety-score-map.md#serving"], [REPORT_APPENDIX, REPORT_SCOPED],
    ["docs/report-cards.md", "docs/report-cards.md#v10-model"], ["docs/process/report-cards-evidence-log.md", REPORT_SCOPED],
  ])("selects documentation %s without the broad family fallback", (file, owner) => {
    const contract = routeFile(file);
    expectDocs(contract, [owner]);
    expect(docKeys(contract)).not.toContain("docs/pricing-pipeline.md#primary-consensus");
    expect(docKeys(contract)).not.toContain("docs/digest-pipeline.md#generation");
    expect(docKeys(contract)).not.toContain("docs/process/report-cards-appendix.md#supply-attribution-and-in-flight-accounting");
  });

  it.each([DEX_ORCHESTRATOR, YIELD_HISTORY])(
    "accounts for unconditional bounded Worker obligations on %s", (file) => {
      const contract = routeFile(file);
      expectDocs(contract, ["docs/worker-infrastructure.md#module-initialization", "docs/worker-and-api-limits.md#connection-budget-operating-assumption"]);
      if (file.includes("/cron/")) {
        expectDocs(contract, [
          "docs/process/cron-trigger-policy.md#source-of-truth", "docs/process/cron-trigger-policy.md#target",
          "docs/worker-infrastructure.md#event-entry-lifecycle-and-admission", "docs/dex-liquidity.md#discovery-cron",
        ]);
        expect(docKeys(contract)).not.toContain("docs/process/cron-trigger-policy.md");
      } else {
        expectDocs(contract, ["docs/worker-infrastructure.md#http-request-handling-entry"]);
        expectDocs(contract, ["docs/api-reference.md#get-apiyield-history"]);
        expect(docKeys(contract)).not.toContain("docs/api-reference.md#public-endpoints");
      }
    },
  );

  it("preserves check-planner inputs for every distinct matched-family and reading-selector signature", () => {
    const ids = new Set(["safety-score-v9", "validation-ci-policy", "methodology-scoring", "worker-cron", "worker-runtime",
      "worker-api-auth", "stablecoin-registry", "frontend-routes", "status-and-runbooks"]);
    const families = PATH_FAMILIES.filter((family) => ids.has(family.id));
    readingSignatures ??= enumerateReadingSignatures();
    const files = readingSignatures.filter((entry) => entry.mode === "auto" &&
      entry.signature.some((family) => ids.has(family.id) && family.selectors.length > 0)).map((entry) => entry.file);
    expect(files.length).toBeGreaterThan(0);
    // Compare each signature's ordered planner inputs. Exercise the full graph
    // for mixed batches. The graph only sees file paths, never reading selectors.
    function plannerInputs(files: string[]) {
      const { changedFiles, mappings, checks, unmappedPaths, deploy, hardRules } = classifyChangedFiles(files);
      return { changedFiles, mappings, checks, unmappedPaths, deploy, hardRules };
    }
    const batches = [
      [USDT_RECORD, FAILURE_SCENARIOS],
      ["src/components/ui/button.tsx", "src/app/layout.tsx"],
      ["src/lib/status-dashboard-model.ts", DERIVED_DATA, INCIDENT_BUNDLE],
    ];
    const selectedInputs = files.map((file) => plannerInputs([file]));
    const plans = batches.map((batch) => buildFocusedCheckPlan(batch).checks);
    const selectors = families.map((family) => family.reading);
    try {
      for (const family of families) family.reading = undefined;
      files.forEach((file, index) => expect(plannerInputs([file]), file).toEqual(selectedInputs[index]));
      batches.forEach((batch, index) => expect(buildFocusedCheckPlan(batch).checks).toEqual(plans[index]));
    } finally {
      families.forEach((family, index) => { family.reading = selectors[index]; });
    }
  }, 60_000);
});

function routeBudgetWarnings(label: string, bytes: number, ceiling: number): string[] {
  return bytes > ceiling ? [`${label}: ${bytes} bytes > ${ceiling} (excess ${bytes - ceiling})`] : [];
}

function reportBudgetWarnings(warnings: readonly string[]): void {
  for (const warning of warnings) console.warn(`[route-context-budget] ${warning}`);
}

function warnIfOverBudget(label: string, context: { ceiling: number; status: string; total: { bytes: number } }): void {
  if (context.status !== "within-budget") reportBudgetWarnings(routeBudgetWarnings(label, context.total.bytes, context.ceiling));
}

describe("route context budget warnings and fixture ratchets", () => {
  function checkFixture(file: string, autoCeiling: number, contractCeiling: number) {
    // Visit both modes before reporting so one breach cannot hide the other.
    const failures: string[] = [];
    const warnings: string[] = [];
    for (const [mode, ceiling] of [["auto", autoCeiling], ["contract", contractCeiling]] as const) {
      try {
        const context = measuredContext(routeFile(file, mode));
        warnings.push(...routeBudgetWarnings(`${file} (${mode})`, context.total.bytes, ceiling));
        warnings.push(...routeBudgetWarnings(`${file} (${mode}, ${context.class})`, context.total.bytes, context.ceiling));
        if (context.ceiling !== ROUTE_CONTEXT_CEILINGS[context.class]) failures.push(`${file} (${mode}): ceiling ${context.ceiling} is not the ${context.class} class ceiling`);
      } catch (error) {
        failures.push(`${file} (${mode}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    reportBudgetWarnings(warnings);
    expect(failures, failures.join("\n")).toEqual([]);
  }

  it.each(ROUTE_FIXTURES)("reports %s against its exact auto/contract fixture ceilings", checkFixture);

  it("warns when a representative route grows by one byte", () => {
    const file = YIELD_HISTORY;
    const bytes = measuredContext(routeFile(file)).total.bytes;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      checkFixture(file, bytes - 1, bytes - 1);
      expect(warn).toHaveBeenCalledWith(`[route-context-budget] ${file} (auto): ${bytes} bytes > ${bytes - 1} (excess 1)`);
    } finally {
      warn.mockRestore();
    }
  });

  it("reports every tracked mapped reading signature against its class ceiling", () => {
    readingSignatures ??= enumerateReadingSignatures();
    const failures: string[] = [];
    const warnings: string[] = [];
    expect(new Set(readingSignatures.map((entry) => entry.mode))).toEqual(new Set(["auto", "contract"]));
    for (const { file, mode, contract } of readingSignatures) {
      try {
        const context = measuredContext(contract);
        warnings.push(...routeBudgetWarnings(`${file} (${mode}, ${context.class})`, context.total.bytes, context.ceiling));
        // Blocking: the ADR charter caps what docs/architecture.md adds to one route.
        const architecture = context.files.find((entry) => entry.path === "docs/architecture.md")?.bytes ?? 0;
        if (architecture > 8_000) failures.push(`${file} (${mode}): docs/architecture.md ${architecture} B > 8000 B`);
      } catch (error) {
        failures.push(`${file} (${mode}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    reportBudgetWarnings(warnings);
    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("charges every multi-file route to the 160 KB union without double-counting common guides", () => {
    const files = [SCORING_ENTRY, SAFETY_MAP];
    const contract = classifyChangedFiles(files);
    const context = measuredContext(contract);
    expect(context.class).toBe("multi-domain-batch");
    expect(context.ceiling).toBe(160_000);
    warnIfOverBudget("multi-file union", context);
    expect(context.files.filter((file) => file.path === "AGENTS.md")).toHaveLength(1);
    expect(context.total.bytes).toBeLessThan(files.reduce((sum, file) =>
      sum + measuredContext(routeFile(file, "contract")).total.bytes, 0));
    // Even two paths in the same family use the batch guard, not a sum of caps.
    expect(measuredContext(classifyChangedFiles([DIRECTORY_TABLE, "src/app/yield/page.tsx"])).class).toBe("multi-domain-batch");
  });

  it.each(["text", "json"] as const)("warns on an oversized batch CLI %s with the complete plan and contributions", async (format) => {
    const files = ROUTE_FIXTURES.map(([file]) => file);
    const result = await runContractCli([...files.flatMap((file) => ["--file", file]), ...(format === "json" ? ["--json"] : [])]);
    expect(result.status).toBe(0);
    const contract = classifyChangedFiles(files);
    const context = measuredContext(contract);
    expect(context.status).toBe("over-budget");
    if (format === "json") {
      const output = JSON.parse(result.stdout);
      expect(output.context).toEqual(context);
      expect(output.requiredDocs).toEqual(contract.requiredDocs);
      expect(output.hardRules).toEqual(contract.hardRules);
      expect(output.checks).toEqual(focusedCommands(files));
      expect(output.context.remediation).toContain("smaller explicit path groups");
    } else {
      expect(result.stdout).toContain("multi-domain-batch — over-budget (ceiling 160000 B)");
      expect(result.stdout).toContain("Warning: over budget by");
      expect(result.stdout).toContain("smaller explicit path groups");
      for (const reference of context.references) {
        expect(result.stdout).toContain(reference.anchor ? `${reference.path}#${reference.anchor}` : reference.path);
      }
      for (const file of context.files) expect(result.stdout).toContain(`${file.path}: ${file.bytes} B`);
      for (const rule of contract.hardRules) expect(result.stdout).toContain(rule);
      for (const check of buildFocusedCheckPlan(files).checks) expect(result.stdout).toContain(check.command);
    }
  });

  it("warns on an enlarged required section without removing its reference or coupling hooks/checks to size", async () => {
    // The real CLI sees enlarged ADR-28; a private cache isolates other cases.
    const documents: RouteContextDocumentCache = new Map();
    const files = [SCORING_ENTRY];
    routedReadPatch.enlargeArchitectureBytes = 200_000;
    routedReadPatch.architectureReads = 0;
    let result: InProcessCliResult;
    try {
      const contract = classifyChangedFiles(files);
      buildFocusedCheckPlan(files);
      buildSessionStartHookOutput(contract);
      buildPreToolUseHookOutput({ tool_name: "Read", tool_input: { file_path: "AGENTS.md" } });
      buildPermissionRequestHookOutput({ tool_name: "Read", tool_input: { file_path: "AGENTS.md" } });
      expect(routedReadPatch.architectureReads, "hooks/check planner opened routed Markdown").toBe(0);
      result = await runContractCli(["--file", files[0], "--json"], { documents });
    } finally {
      routedReadPatch.enlargeArchitectureBytes = 0;
    }
    expect(routedReadPatch.architectureReads, "CLI did not account for the mutated required section").toBeGreaterThan(0);
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.context.status).toBe("over-budget");
    expect(output.context.total.bytes).toBeGreaterThan(output.context.ceiling);
    expectIntegrityObligations(output, true);
    expect(output.context.references).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "docs/architecture.md", anchor: "adr-28", requiredReason: expect.stringContaining("Required") }),
    ]));
    expect(output.checks).toEqual(focusedCommands(output.changedFiles));
  });

  it("catches a removed required obligation independently of its smaller byte total", () => {
    const file = CLASSIFICATION;
    const baseline = routeFile(file);
    const before = measuredContext(baseline);
    const families = PATH_FAMILIES.filter((family) => baseline.mappings.some((mapping) => mapping.id === family.id));
    const originals = families.map((family) => family.required);
    try {
      for (const family of families) {
        family.required = family.required?.filter((doc) => !(doc.path === "docs/architecture.md" && doc.anchor === "adr-28"));
      }
      const contract = routeFile(file);
      const context = measuredContext(contract);
      expect(context.total.bytes).toBeLessThan(before.total.bytes);
      warnIfOverBudget("classification.ts", context);
      expect(() => expectIntegrityObligations(contract, false)).toThrow();
    } finally {
      families.forEach((family, index) => { family.required = originals[index]; });
    }
  });

  it("rejects unknown options instead of silently accepting them", async () => {
    const result = await runContractCli(["--ignore-budget", "--file", SCORING_ENTRY]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--ignore-budget");
  });
});

describe("representative --file routing", () => {
  async function fileOutput(file: string) {
    const result = await runContractCli(["--file", file, "--json"]);
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  }

  it("reports evaluator JSON accounting without changing references or synthesized checks", async () => {
    const file = SCORING_ENTRY;
    const output = await fileOutput(file);
    const contract = routeFile(file);
    expect(output.docs).toEqual(contract.docs);
    expect(output.background).toEqual(contract.background);
    expect(output.scopedContext).toEqual(contract.scopedContext);
    expect(output.context).toEqual(measuredContext(contract));
    expect(output.checks).toEqual(focusedCommands([file]));
  });

  it("caps single-path guidance while preserving ranked overflow in background", () => {
    const originalLength = PATH_FAMILIES.length;
    const family = { background: [], checks: [], hardRules: [], scopedContext: [], sourceGlobs: ["audit-overflow.fixture"], tier: "specific" as const };
    PATH_FAMILIES.push(
      { ...family, id: "low", label: "A low", risk: "low", docs: [{ path: "low.md" }] },
      { ...family, id: "high", label: "Z high", risk: "high",
        docs: ["one.md", "two.md", "three.md", "four.md", "five.md", "six.md", "seven.md"].map((path) => ({ path })) },
    );
    try {
      const contract = routeFile("audit-overflow.fixture");
      expect(docKeys(contract)).toEqual(["one.md", "two.md", "three.md", "four.md", "five.md", "six.md"]);
      expect(contract.background.slice(0, 2)).toEqual([{ path: "seven.md" }, { path: "low.md" }]);
      expect(contract.background.some((doc) => docKeys(contract).includes(doc.path))).toBe(false);
      contract.background.push(...Array.from({ length: 8 }, (_, i) => ({ path: "extra-" + i })));
      const text = formatContract(contract);
      expect(text).toContain("Owned overflow: seven.md");
      expect(text).toContain("Family background: extra-3");
      expect(text).not.toContain("extra-4");
      expect(text).toContain("4 more in --json");
    } finally {
      PATH_FAMILIES.splice(originalLength);
    }
  });

  it("prints the same synthesized plan as focused checks", async () => {
    const file = "worker/src/cron/sync-yield-data.ts";
    const output = await fileOutput(file);
    expect(output.checks).toEqual(focusedCommands([file]));
    expect(output.checks).not.toContain("npm run check:structural");
    expect(output.context).toEqual(measuredContext(routeFile(file)));
  });

  it.each([
    [DEX_ORCHESTRATOR, "docs/dex-liquidity.md"],
    ["worker/src/cron/dex-liquidity/lifecycle/source-slot.ts", "docs/process/dex-liquidity-appendix.md"],
    ["worker/src/cron/mint-burn/run.ts", "docs/mint-burn-flows.md"], ["worker/src/cron/sync-mint-burn.ts", "docs/mint-burn-flows.md"],
  ])("routes %s to its domain contract", (file, ownerDoc) => {
    const contract = routeFile(file);

    expect(contract.unmappedPaths).toEqual([]);
    expect(mappingIds(contract)).toContain("methodology-scoring");
    expect([...contract.docs, ...contract.background].map((doc) => doc.path)).toContain(ownerDoc);
  });

  it("returns only routed docs and rules without unconditional onboarding or hints", () => {
    const contract = routeFile("functions/social-posts/example.ts");
    expect(docKeys(contract)).not.toContain("docs/process/agent-start-here.md");
    expect(contract.hardRules).toContain("Keep the dated manifest immutable.");
    expect(contract.hardRules).not.toContain("Keep Tailwind classes as static strings.");
    expect(contract).not.toHaveProperty("hints");
    expect(formatContract(contract)).not.toContain("Hints:");
  });

  it("loads one authored root through the Claude import without mirror warnings", () => {
    expect(readFileSync("CLAUDE.md", "utf8")).toBe("@AGENTS.md\n");
    const root = readFileSync("AGENTS.md", "utf8");
    expect(root).not.toContain("<!-- BEGIN:nextjs-agent-rules -->");
    expect(root).not.toContain("<!-- END:nextjs-agent-rules -->");
    const contract = routeFile("AGENTS.md");
    expect(contract.hardRules).toContain("Root AGENTS.md is the single authored instruction file; CLAUDE.md imports it.");
    expect(contract.warnings).toEqual([]);
  });

  it("routes guidance edits separately from the operations they describe", () => {
    for (const file of [
      "AGENTS.md", "CLAUDE.md", ".github/workflows/AGENTS.md", "worker/migrations/AGENTS.md", "shared/data/safety-score-v9/AGENTS.md",
      "scripts/lib/change-contract-routing.ts", ".agents/skills/pharos-docs-sync-audit/SKILL.md",
    ]) {
      const guide = routeFile(file);
      if (file.endsWith("AGENTS.md") || file === "CLAUDE.md") expect(mappingIds(guide), file).toEqual(["agent-guides"]);
      else expect(mappingIds(guide), file).toContain("agent-hooks-process");
      expect(guide.skills, file).toEqual(["pharos-docs-sync-audit"]);
    }
    expectDocs(routeFile("scripts/lib/change-contract-hooks.ts"), ["docs/process/agent-artifacts.md#local-hook-setup"]);
    expect(classifyChangedFiles(["docs/process/d1-migrations.md", TELEGRAM_MIGRATION]).skills)
      .toEqual(["d1-migration-rollout", "pharos-docs-sync-audit"]);
  });

  it("explains direct ADR imports and specific reads without invoking check planning", async () => {
    const file = "src/components/dews/dews-summary.tsx";
    const args = ["--file", file, "--explain", "--no-checks", "--context=auto"];
    const { stdout } = await runContractCli(args);
    expect(stdout).toMatch(/architecture.md#adr-8 \[L\d+-L\d+\].*auto-ADR enforcement shared\/lib\/supply.ts/);
    expect(stdout).not.toContain("Checks to consider");
    expect((await runContractCli(["--file", file])).stdout).toContain("npm run check:focused -- --file '" + file + "'");
    const json = JSON.parse((await runContractCli([...args, "--json"])).stdout);
    expect(json.checks).toEqual([]);
    expect(json.explanations["docs/architecture.md#adr-8"]).toHaveLength(1);
    const files = [YIELD_HISTORY, "missing.xyz", "worker/migrations/AGENTS.md"];
    const contract = classifyChangedFiles(files);
    expect(contract).toEqual(classifyChangedFiles(files.reverse()));
    const hint = buildSessionStartHookOutput(contract).hookSpecificOutput.additionalContext;
    expect(hint).toContain("docs/api-reference.md#get-apiyield-history");
    expect(hint).toContain("pharos-docs-sync-audit");
    expect(hint).toContain("Unmapped paths: missing.xyz");
  });

  it.each([
    ["SECURITY.md", "security-governance.md#rules"], ["DESIGN.md", "design-language.md#context"],
    ["data/depeg-events/index.json", "process/depeg-detection-appendix.md#build-time-event-archive"],
    ["src/components/stablecoin-detail/example.tsx", "stablecoin-detail-page.md#section-responsibilities"],
    ["src/styles/tokens/semantic.css", "design-tokens.md#architecture"],
    ["worker/src/api/api-keys.ts", "api-reference-admin.md#post-apiapi-keysidrotate"],
    ["worker/src/api/compliance.ts", "api-reference.md#get-apicomplianceid"],
  ])("selects owned reading for %s", (file, doc) => expectDocs(routeFile(file), ["docs/" + doc]));

  it("prioritizes documentation rules for doc checkers while retaining CI references", () => {
    expectDocs(routeFile("docs/process/architecture-appendix.md"), ["docs/process/agent-artifacts.md#architectural-decisions"]);
    for (const file of ["scripts/ci/check-doc-sync.ts", "scripts/ci/check-verified-doc-links.ts"]) {
      const check = routeFile(file);
      expectDocs(check, ["docs/README.md#documentation-rules", ...INTEGRITY_DOCS]);
      expect(docKeys(check)).not.toContain(CI_PIPELINE_DOC);
      expect(check.background).toContainEqual({ path: "docs/testing.md", anchor: "ci-pipeline" });
    }
  });

  it.each([
    ["--base", "--head"], ["--base", "--head-ref"],
    ["--base-ref", "--head"], ["--base-ref", "--head-ref"],
  ])("accepts range aliases %s and %s", async (baseFlag, headFlag) => {
    const result = await runContractCli([baseFlag, "HEAD", headFlag, "HEAD", "--json"]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ changedFiles: [], source: "base/head range" });
  });
});

describe("Codex hook outputs", () => {
  it("emits no decision for an allowed PermissionRequest", () => {
    expect(buildPermissionRequestHookOutput({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "git status" } })).toEqual({});
  });
});

describe("shell command analysis", () => {
  it("provides one immutable command view to ordered policies", () => {
    const analysis = analyzeShellCommand("git reset --hard HEAD && npx wrangler pages deploy out", process.cwd());

    expect(Object.isFrozen(analysis)).toBe(true);
    expect(Object.isFrozen(analysis.invocations)).toBe(true);
    expect(analysis.invocations.map((invocation) => invocation.name)).toEqual(["git", "wrangler"]);
    expect(findShellCommandViolation(analysis)?.rule).toBe("git-destructive");
  });

  it("preserves literal heredoc bytes, expansion mode and receiving command", () => {
    const body = "\tg\\\nit status";
    const analysis = analyzeShellCommand(`cat <<DATA; env CI=1 sh <<-'SCRIPT'\nexample\nDATA\n${body}\n\tSCRIPT`, process.cwd());
    expect(analysis.hereDocs.map(({ body, quoted, stripTabs, receiver, feedsStdin }) =>
      ({ body, quoted, stripTabs, receiver, feedsStdin }))).toEqual([
      { body: "example", quoted: false, stripTabs: false, receiver: ["cat", "<<", "DATA"], feedsStdin: true },
      { body, quoted: true, stripTabs: true, receiver: ["env", "CI=1", "sh", "<<-", "SCRIPT"], feedsStdin: true },
    ]);
    expect(Object.isFrozen(analysis.hereDocs[1].receiver)).toBe(true);
  });

  it("keeps single-quoted continuation bytes in arguments", () => {
    const literal = "g\\\nit reset --hard HEAD";
    const analysis = analyzeShellCommand(`printf '%s' '${literal}'`, process.cwd());
    expect(analysis.invocations[0].tokens).toEqual(["printf", "%s", literal]);
  });
});

const DELETE_CACHE_NO_INSTALL = "npx --no-install wrangler d1 execute stablecoin-db --remote --command 'delete from cache'";
const HARD_RESET = "git reset --hard HEAD";
const REMOTE_D1 = "npx wrangler d1 execute stablecoin-db --remote";
const expectAllowed = (command: string) => expect(preToolCommand(command)).toEqual({});
const expectOpaqueDenial = (command: string) => expect(commandBlockingReason(command)).toContain(OPAQUE_DENIAL);
const permissionRequest = (command: string) => buildPermissionRequestHookOutput({ tool_input: { command } });

describe("hard-block hook outputs", () => {
  it.each([
    { tool_name: "Bash", tool_input: { command: HARD_RESET } }, { tool_name: "exec_command", tool_input: { cmd: HARD_RESET } },
    { toolName: "exec_command", toolInput: { cmd: HARD_RESET } }, { tool: "exec_command", arguments: { cmd: HARD_RESET } },
    { cmd: HARD_RESET },
  ])("inspects shell command fields across supported hook payloads: %j", (input) => {
    expect(buildPreToolUseHookOutput(input)).toMatchObject(PRE_DENY);
    expect(buildPermissionRequestHookOutput(input)).toMatchObject(REQ_DENY);
  });

  it("allows a read-only exec_command cmd payload", () => {
    const input = { tool_name: "exec_command", tool_input: { cmd: "git status --short" } };
    expect(buildPreToolUseHookOutput(input)).toEqual({});
    expect(buildPermissionRequestHookOutput(input)).toEqual({});
  });

  it.each([
    ["continued executable", "g\\\nit reset --hard HEAD"], ["continued argument boundary", "git reset \\\n--hard HEAD"],
    ["continued subcommand", "git re\\\nset --hard HEAD"], ["continued flag", "git reset --ha\\\nrd HEAD"],
    ["double-quoted continuation", '"g\\\nit" "re\\\nset" "--ha\\\nrd" HEAD'], ["continued deploy", "wrang\\\nler pages de\\\nploy out"],
    ["continued D1", "wrangler d1 \\\nexecute stablecoin-db --re\\\nmote --command 'DELETE FROM cache'"],
    ["nested continuation", "echo $(g\\\nit reset --hard HEAD)"], ["quoted shell heredoc", "bash <<'EOF'\ngit reset --hard HEAD\nEOF"],
    ["unquoted shell heredoc", "sh <<EOF\nwrangler deploy\nEOF"],
    ["tab-stripped heredoc", "bash <<-'EOF'\n\twrangler pages deploy out\n\tEOF"],
    ["wrapped shell heredoc", "env CI=1 command sh <<'EOF'\nwrangler d1 execute stablecoin-db --remote --command 'DELETE FROM cache'\nEOF"],
    ["assignment-prefixed shell heredoc", "CI=1 sh <<'EOF'\ngit reset --hard HEAD\nEOF"],
    ["continued heredoc header", 'ba\\\nsh <<"EO\\\nF"\ngit reset --hard HEAD\nEOF'],
    ["continued heredoc script", "sh <<'EOF'\ng\\\nit reset --ha\\\nrd HEAD\nEOF"],
    ["explicit stdin script with args", "sh -s -- example <<'EOF'\ngit reset --hard HEAD\nEOF"],
    ["leading heredoc redirection", "<<'EOF' sh\ngit reset --hard HEAD\nEOF"],
    ["explicit stdin descriptor", "sh 0<<'EOF'\ngit reset --hard HEAD\nEOF"],
    ["heredoc with output redirection", "sh <<'EOF' > ./report.txt\ngit reset --hard HEAD\nEOF"],
    ["escaped heredoc delimiter", "sh <<\\EOF\ngit reset --hard HEAD\nEOF"],
    ["stdin script with unterminated delimiter", "sh <<'EOF'\ng\\\nit reset --hard HEAD"],
    ["last stdin heredoc wins", "sh <<SAFE <<'SCRIPT'\ngit status\nSAFE\ngit reset --hard HEAD\nSCRIPT"],
    ["separate command receivers", "cat <<DATA; sh <<'SCRIPT'\nexample\nDATA\nwrangler deploy\nSCRIPT"],
    ["nested shell heredoc", 'bash -c "sh <<\'EOF\'\ngit reset --hard HEAD\nEOF"'],
    ["continued unquoted delimiter", "cat <<EOF\nexample\nEO\\\nF\ngit reset --hard HEAD"],
    ["continued expansion in data heredoc", "cat <<EOF\n$(g\\\nit reset --hard HEAD)\nEOF"],
  ])("denies %s in both hook modes", (_label, command) => {
    const input = { tool_input: { command } };
    expect(buildPreToolUseHookOutput(input)).toMatchObject(PRE_DENY);
    expect(buildPermissionRequestHookOutput(input)).toMatchObject(REQ_DENY);
  });

  it.each([
    ["single-quoted literal", "echo 'g\\\nit reset --hard HEAD'"], ["read-only continuation", "g\\\nit sta\\\ntus --short"],
    ["read-only double-quoted continuation", '"g\\\nit" "sta\\\ntus" --short'],
    ["read-only D1 continuation", "wrangler d1 \\\nexecute stablecoin-db --local --command 'SELECT 1'"],
    ["read-only shell heredoc", "sh <<EOF\ng\\\nit status --short\nEOF"],
    ["quoted read-only shell heredoc", "env CI=1 bash <<'EOF'\ngit status --short\nEOF"],
    ["literal shell example", "sh <<'EOF'\necho 'git reset --hard HEAD'\nEOF"],
    ["quoted Node example", "node - <<'EOF'\nconsole.log('git reset --hard HEAD');\nEOF"],
    ["unquoted Node example without expansion", "node - <<EOF\nconsole.log('wrangler deploy');\nEOF"],
    ["script filename consumes data", "sh ./report.sh <<'EOF'\ngit reset --hard HEAD\nEOF"],
    ["wrapped script filename consumes data", "env CI=1 command bash --noprofile ./report.sh <<EOF\nwrangler deploy\nEOF"],
    ["command argument consumes data", "sh -c 'cat' <<'EOF'\ngit reset --hard HEAD\nEOF"],
    ["pipeline into a script filename", "printf '%s\\n' 'git reset --hard HEAD' | sh ./report.sh"],
    ["overridden stdin heredoc", "sh <<'DATA' <<'SCRIPT'\ngit reset --hard HEAD\nDATA\ngit status --short\nSCRIPT"],
    ["non-stdin heredoc", "sh 3<<'EOF'\ngit reset --hard HEAD\nEOF"],
    ["file replaces heredoc stdin", "sh <<'EOF' < ./input.sh\ngit reset --hard HEAD\nEOF"],
    ["quoted expansion stays inert", "cat <<'EOF'\n$(g\\\nit reset --hard HEAD)\nEOF"],
    ["quoted input operator argument", "printf '%s' '<' 'git reset --hard HEAD'"],
  ])("allows %s in both hook modes", (_label, command) => {
    const input = { tool_input: { command } };
    expect(buildPreToolUseHookOutput(input)).toEqual({});
    expect(buildPermissionRequestHookOutput(input)).toEqual({});
  });

  function patchHeredocThen(mention: string, command: string): string {
    return ["apply_patch <<'PATCH'", "*** Begin Patch", "*** Update File: docs/example.md", "@@", `+${mention}`, "*** End Patch", "PATCH", command].join("\n");
  }

  it.each([
    ["destructive git reset", HARD_RESET, "git reset --hard"],
    ["git global flags", "git --no-pager reset --hard HEAD", "git reset --hard"],
    ["production deploy", "cd worker && npx --no-install wrangler versions deploy 00000000-0000-0000-0000-000000000000@100", DEPLOY_DENIAL],
    ["heavy production deploy", "cd worker && npx --no-install wrangler deploy --config wrangler.heavy.toml", DEPLOY_DENIAL],
    ["shell eval wrapper", 'bash -lc "cd worker && npx --no-install wrangler pages deploy out"', "opaque shell construct"],
    ["remote D1 mutation", "cd worker && npx --no-install wrangler d1 migrations apply stablecoin-db --remote", D1_DENIAL],
    [
      "a deploy appended after an apply_patch heredoc",
      patchHeredocThen("Do not run `wrangler deploy`; use the release workflow.", "npx --no-install wrangler pages deploy out"),
      DEPLOY_DENIAL,
    ],
    [
      "a remote D1 mutation appended after an apply_patch heredoc",
      patchHeredocThen("Mention wrangler d1 execute stablecoin-db --remote without executing it.", DELETE_CACHE_NO_INSTALL), D1_DENIAL,
    ],
    [
      "a protected redirection appended after an apply_patch heredoc",
      patchHeredocThen("Document .env.local without writing it.", "echo TOKEN=value > .env.local"), "environment files",
    ],
    [
      "a patch payload that adds a protected path",
      ["*** Begin Patch", "*** Add File: .env.local", "+TOKEN=value", "*** End Patch"].join("\n"), "environment files",
    ],
    [
      "a guarded substitution hidden in a heredoc body",
      ["cat <<EOF", "$(npx wrangler d1 execute stablecoin-db --remote --command 'DELETE FROM cache')", "EOF"].join("\n"),
      "opaque shell construct",
    ],
    [
      "a guarded substitution in the first of two heredocs opened on one line",
      ["cat <<FIRST <<SECOND", "$(npx wrangler d1 execute stablecoin-db --remote --command 'DELETE FROM cache')", "FIRST", "benign", "SECOND"].join("\n"),
      "opaque shell construct",
    ],
    [
      "a remote D1 mutation hidden behind a comment fake heredoc marker",
      ["cat <<EOF # <<FAKE", "benign", "EOF", DELETE_CACHE_NO_INSTALL].join("\n"), D1_DENIAL,
    ],
    ["a remote D1 mutation hidden behind a quoted fake heredoc marker", ["cat <<EOF '<<FAKE'", "benign", "EOF", DELETE_CACHE_NO_INSTALL].join("\n"), D1_DENIAL],
    [
      "a deploy hidden behind a comment fake heredoc marker",
      ["cat <<EOF # <<FAKE", "benign", "EOF", "npx --no-install wrangler pages deploy out"].join("\n"), DEPLOY_DENIAL,
    ],
    ["a guarded command hidden in an unterminated heredoc", ["cat <<EOF", DELETE_CACHE_NO_INSTALL].join("\n"), "opaque shell construct"],
  ])("blocks %s with its denial category", (_name, command, reason) => {
    const output = preToolCommand(command);
    expect(output).toMatchObject(BLOCKED);
    expect(requireBlockingReason(output)).toContain(reason);
  });

  it("denies fake-heredoc-marker-hidden mutations in both hook modes", () => {
    const command = ["cat <<EOF # <<FAKE", "benign", "EOF", DELETE_CACHE_NO_INSTALL].join("\n");

    const preToolUse = preToolCommand(command);
    expect(preToolUse).toMatchObject(PRE_DENY);
    expect(requireBlockingReason(preToolUse)).toContain(D1_DENIAL);
    expect(permissionRequest(command)).toMatchObject(REQ_DENY);
  });

  it.each([
    ["bypassing only the advisory local gate", "git push --no-verify origin main"],
    ["bypassing the advisory local gate behind -C flags", "git -C /tmp -C /repo push --no-verify origin main"],
    [
      "a search that mentions deploy and remote D1 commands",
      'rg -n "wrangler deploy|wrangler pages deploy|wrangler d1 migrations apply stablecoin-db --remote" docs scripts',
    ],
    [
      "a patch payload that only mentions deploy commands",
      ["*** Begin Patch", "*** Update File: docs/example.md", "@@", "+Do not run `wrangler deploy`; use the release workflow.", "*** End Patch"].join("\n"),
    ],
    [
      "a heredoc script that only quotes blocked commands",
      [
        "node - <<'NODE'", "console.log('wrangler pages deploy');",
        "console.log('wrangler d1 execute stablecoin-db --remote --command \"delete from cache\"');", "NODE",
      ].join("\n"),
    ],
    ["help output for a deploy-shaped command", "npx --no-install wrangler pages deploy --help"],
  ])("allows %s", (_name, command) => { expectAllowed(command); });

  it.each([
    { name: "a direct env file write", tool_input: { content: "TOKEN=value", file_path: ".env.local" }, reason: "environment files" },
    {
      name: "destructive migration SQL",
      tool_input: {
        patch: [
          "*** Begin Patch", "*** Update File: worker/migrations/9999_example.sql", "@@",
          "+DROP TABLE stablecoin_snapshots;", "*** End Patch",
        ].join("\n"),
      },
      reason: "destructive migration SQL",
    },
  ])("blocks $name arriving without a command", ({ tool_input, reason }) => {
    const output = buildPreToolUseHookOutput({ tool_input });
    expect(output).toMatchObject(BLOCKED);
    expect(requireBlockingReason(output)).toContain(reason);
  });
});

describe("W2.7 opaque shell guards", () => {
  const blockedOpaqueCommands = [
    ["command substitution", "echo $(git reset --hard HEAD)"], ["backticks", "echo `git clean -fd`"],
    ["eval", "eval 'wrangler d1 execute stablecoin-db --remote --command \"delete from cache\"'"],
    ["sh -c", "sh -c 'git reset --hard HEAD'"], ["bash -c", "bash -c 'wrangler deploy'"],
    ["zsh -c", "zsh -c 'worker/migrations/0240_guard.sql'"], ["pipe to sh", "printf guarded | sh -c 'git clean -fd'"],
    ["stdin-fed reset", "printf '%s\\n' 'git reset --hard HEAD' | sh"],
    ["stdin-fed deploy", "printf '%s\\n' 'wrangler pages deploy out' | sh"],
    ["stdin-fed remote D1 mutation", "printf '%s\\n' 'wrangler d1 execute stablecoin-db --remote --command \"DELETE FROM cache\"' | sh"],
    ["wrapped stdin shell", "printf '%s\\n' 'git reset --hard HEAD' | env CI=1 command sh"],
    ["wrapped stdin producer", "env CI=1 printf '%s\\n' 'git reset --hard HEAD' | nice -n 2 bash"],
    ["dash stdin shell", "echo 'git reset --hard HEAD' | /bin/dash"],
    ["multi-stage stdin pipeline", "printf '%s\\n' 'git reset --hard HEAD' | cat | exec sh"],
    ["opaque guarded stdin producer", "cat 'git reset --hard HEAD' | sh"],
    ["split printf script", "printf '%s %s\\n' git 'reset --hard HEAD' | sh"],
    ["nested stdin pipeline", "sh -c \"printf '%s\\\\n' 'git reset --hard HEAD' | env sh\""],
    ["background separator", "echo ready & wrangler deploy"], ["xargs sh", "printf guarded | xargs sh -c 'git reset --hard HEAD'"],
  ] as const;

  it.each(blockedOpaqueCommands)("blocks a guarded %s construct", (_label, command) => { expectOpaqueDenial(command); });

  it.each([
    "printf '%s\\n' 'git reset --hard HEAD' | sh", "printf '%s\\n' 'wrangler pages deploy out' | sh",
    "printf '%s\\n' 'wrangler d1 execute stablecoin-db --remote --command \"DELETE FROM cache\"' | env sh",
  ])("denies guarded stdin scripts in permission requests: %s", (command) => {
    expect(permissionRequest(command)).toMatchObject({
      hookSpecificOutput: { decision: { behavior: "deny", message: expect.stringContaining("opaque shell construct around a guarded command") } },
    });
  });

  const allowedOpaqueCommands = [
    ["command substitution", "echo $(git rev-parse HEAD)"], ["backticks", "echo `git status --short`"],
    ["eval", "eval 'git status --short'"], ["sh -c", "sh -c 'git status --short'"], ["bash -c", "bash -c 'git status --short'"],
    ["zsh -c", "zsh -c 'git status --short'"], ["pipe to sh", "printf status | sh"],
    ["wrapped stdin shell", "printf status | env CI=1 command sh"], ["stdin-fed read-only git", "printf '%s\\n' 'git status --short' | sh"],
    ["stdin-fed deployment help", "printf '%s\\n' 'wrangler deploy --help' | sh"],
    ["stdin-fed literal example", "printf '%s\\n' \"echo 'git reset --hard HEAD'\" | sh"],
    ["unrelated pipeline keyword", "echo 'git reset --hard HEAD'; printf status | sh"],
    ["background separator", "git status --short & echo done"], ["xargs sh", "printf status | xargs sh"],
    ["background keyword argument", "echo ready & echo deploy"], ["URL keyword argument", "curl https://x/deploy &"],
    ["quoted keyword argument", "echo \"git reset --hard\" > notes.txt"], ["unrelated git subcommand", "git log --oneline & sleep 1"],
  ] as const;

  it.each(allowedOpaqueCommands)("allows an unguarded %s construct", (_label, command) => { expectAllowed(command); });
});

describe("W2.7 shell indirection guards", () => {
  const blockedIndirectionCommands = [
    "sh -c 'git \"$@\"' sh reset --hard", "g=git; $g reset --hard", "${GIT:-git} reset --hard",
    "command git reset --hard", "env git reset --hard", "exec git reset --hard", "nice git reset --hard",
    "nohup git reset --hard", "time git reset --hard",
  ] as const;

  it.each(blockedIndirectionCommands)("blocks %s", (command) => {
    expect(commandBlockingReason(command)).toMatch(/(?:git reset --hard|unresolved shell indirection|opaque shell construct)/);
  });

  const allowedIndirectionCommands = [
    "g=git; $g status --short", "${GIT:-git} status --short", "command git status --short",
    "env GIT=git git status --short", "exec git status --short", "nice git status --short", "nohup git status --short",
    "time git status --short", "sh -c 'git \"$@\"' sh status --short",
  ] as const;

  it.each(allowedIndirectionCommands)("allows an unguarded %s", expectAllowed);
});

describe("W2.7 deploy wrappers and previews", () => {
  const blockedDeployWrappers = [
    "pnpm run deploy", "pnpm deploy", "yarn deploy", "bun run deploy", "bunx wrangler deploy",
    "npm exec wrangler deploy", "npx wrangler versions deploy", "pnpm exec wrangler deploy", "pnpm dlx wrangler deploy",
    "npm --silent run deploy", "npm run --silent deploy", "npm -w worker run deploy", "yarn workspace worker deploy",
  ] as const;

  it.each(blockedDeployWrappers)("blocks %s", (command) => { expect(commandBlockingReason(command)).toContain(DEPLOY_DENIAL); });

  it.each([
    "pnpm run test", "yarn test", "bun run test", "npm exec eslint .", "pnpm -w worker run test",
    "npm -w worker run test", "yarn workspace worker test", "bun -C worker run test", "pnpm exec wrangler --help", "npm x wrangler --help",
  ] as const)("allows a non-deploy package wrapper: %s", expectAllowed);

  const allowedPreviewCommands = [
    "git clean -fd --dry-run", "git clean -fd -n", "git clean -fdx --dry-run", "wrangler deploy --dry-run",
    "wrangler pages deploy --dry-run", "wrangler pages deploy --branch preview --dry-run", "wrangler deploy --help",
    "wrangler pages deploy -h",
  ] as const;

  it.each(allowedPreviewCommands)("allows the safe preview %s", expectAllowed);

  it("keeps Pages branch deployment blocked without a dry-run", () => {
    const output = buildPreToolUseHookOutput({ tool_input: { command: "wrangler pages deploy --branch preview" } });

    expect(requireBlockingReason(output)).toContain(DEPLOY_DENIAL);
  });

  const blockedVersionQualifiedDeploys = [
    "npx wrangler@4 deploy", "npx --yes wrangler@latest pages deploy out",
    "npx wrangler@^4.0.0 versions deploy 00000000-0000-0000-0000-000000000000@100", "bunx wrangler@4.20.0 deploy",
    "pnpm dlx wrangler@4 deploy", "pnpm exec wrangler@4 deploy", "npm exec wrangler@4 deploy",
    "npm x wrangler@4 pages deploy out", "pnpm dlx cf-tools@npm:wrangler deploy",
  ] as const;

  it.each(blockedVersionQualifiedDeploys)("blocks the version-qualified deploy %s", (command) => {
    expect(commandBlockingReason(command)).toContain(DEPLOY_DENIAL);
  });

  const blockedVersionQualifiedRemoteD1 = [
    "npx wrangler@4 d1 execute stablecoin-db --remote --command 'delete from cache'",
    "bunx wrangler@4 d1 migrations apply stablecoin-db --remote",
    "pnpm dlx cf-tools@npm:wrangler d1 execute stablecoin-db --remote --command 'update prices set value = 1'",
  ] as const;

  it.each(blockedVersionQualifiedRemoteD1)("blocks the version-qualified remote D1 mutation %s", (command) => {
    expect(commandBlockingReason(command)).toContain(D1_DENIAL);
  });

  it.each([
    "npx wrangler@4 d1 execute stablecoin-db --remote --command 'select 1'", "npx wrangler@4 deploy --dry-run",
    "npx wrangler@4 deploy --help", "npx wrangler@4 --version",
  ] as const)("allows the safe version-qualified invocation %s", expectAllowed);
});

describe("W2.7 remote D1 SQL policy", () => {
  const allowedReadOnlyCommands = [
    "select 1",
    "select 'update delete drop' from prices",
    "-- update\nSELECT 1",
    "/* delete; drop */\nSELECT 1",
    "EXPLAIN UPDATE prices SET value = 1",
    "PRAGMA table_info('prices')",
    "WITH rows AS (SELECT 1) SELECT * FROM rows",
    "SELECT 1; EXPLAIN QUERY PLAN SELECT 1",
  ] as const;

  it.each(allowedReadOnlyCommands.map((sql) => `${REMOTE_D1} --command "${sql}"`))(
    "allows read-only remote D1 SQL: %s", expectAllowed,
  );

  const blockedMutationCommands = [
    "INSERT INTO prices (value) VALUES (1)", "UPDATE prices SET value = 1", "DELETE FROM prices", "DROP TABLE prices",
    "ALTER TABLE prices ADD COLUMN note TEXT", "CREATE TABLE prices_copy (value INTEGER)", "TRUNCATE prices",
    "REPLACE INTO prices (id, value) VALUES (1, 1)", "PRAGMA foreign_keys = ON", "SELECT 1; DELETE FROM prices",
    "WITH rows AS (SELECT 1) DELETE FROM prices WHERE id IN (SELECT * FROM rows)",
    "WITH d AS (DELETE FROM t RETURNING *) SELECT count(*) FROM d", "-- comment mentioning SELECT\nUPDATE prices SET value = 1",
  ] as const;

  it.each(blockedMutationCommands)("blocks mutating remote D1 SQL: %s", (sql) => {
    const command = `${REMOTE_D1} --command ${JSON.stringify(sql)}`;
    expect(commandBlockingReason(command)).toContain(D1_DENIAL);
  });

  it("parses an existing remote D1 SQL file statement by statement", () => {
    withSqlFixture("-- delete\nSELECT 'update';", (sqlPath) => {
      const command = `${REMOTE_D1} --file ${JSON.stringify(sqlPath)}`;
      expectAllowed(command);
    });

    withSqlFixture("SELECT 1; DROP TABLE prices;", (sqlPath) => {
      const command = `${REMOTE_D1} --file ${JSON.stringify(sqlPath)}`;
      expect(commandBlockingReason(command)).toContain(D1_DENIAL);
    });
  });

  it("blocks a remote D1 SQL file that cannot be inspected locally", () => {
    const missingRoot = mkdtempSync(join(tmpdir(), "pharos-change-contract-missing-sql-"));
    const missingPath = join(missingRoot, "missing.sql");
    rmSync(missingRoot, { force: true, recursive: true });
    const command = `${REMOTE_D1} --file ${JSON.stringify(missingPath)}`;

    expect(commandBlockingReason(command)).toContain(D1_DENIAL);
  });
});

describe("W2.7 protected command writes", () => {
  it.each([
    { cwd: "worker", tool_input: { command: "touch dist/missing.js" }, denied: true },
    { cwd: "worker", tool_input: { command: "touch dist/missing.js", workdir: "../agents" }, denied: false },
    { cwd: "agents", tool_input: { command: "touch dist/missing.js", workdir: "../worker" }, denied: true },
  ])("resolves write policy using session cwd and tool override: %j", ({ denied, ...input }) => {
    const output = buildPreToolUseHookOutput(input);
    if (denied) {
      expect(output).toMatchObject(BLOCKED);
      expect(requireBlockingReason(output)).toContain("build outputs");
    } else {
      expect(output).toEqual({});
    }
  });

  it("canonicalizes an innocuous symlink before checking a missing child write", () => {
    const root = mkdtempSync(join(process.cwd(), ".pharos-policy-"));
    try {
      // The alias reaches the repository root, whose missing build child is protected.
      symlinkSync(process.cwd(), join(root, "innocuous"), "dir");
      const input = { cwd: root, tool_input: { command: "touch innocuous/build/audit-missing/file.js" } };
      expect(buildPreToolUseHookOutput(input)).toMatchObject(BLOCKED);
      expect(buildPreToolUseHookOutput({ cwd: root, tool_input: { command: "touch innocuous/agents/audit-missing/file.js" } })).toEqual({});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const blockedWrites = [
    ["rm", "rm -rf out/index.html"], ["mv", "mv source .env.local"], ["cp destination", "cp source worker/dist/index.js"],
    ["touch", "touch worker/.dev.vars"], ["sed -i", "sed -i 's/x/y/' .git/config"], ["perl -i", "perl -i -pe 's/x/y/' .envrc"],
    ["truncate", "truncate -s 0 out/cache.bin"], [">|", "printf value >| .env.local"],
  ] as const;

  it.each(blockedWrites)("blocks protected %s writes", (_label, command) => {
    const output = preToolCommand(command);

    expect(output).toMatchObject(BLOCKED);
    expect(requireBlockingReason(output)).toMatch(/Direct writes to/);
  });

  const allowedWrites = [
    ["rm", "rm -rf agents/tmp"], ["mv", "mv source agents/tmp"], ["cp source", "cp .env.local agents/env-copy"],
    ["touch", "touch agents/marker"], ["sed -i", "sed -i 's/x/y/' agents/file.txt"], ["perl -i", "perl -i -pe 's/x/y/' agents/file.txt"],
    ["truncate", "truncate -s 0 agents/file.bin"], [">|", "printf value >| agents/file.txt"],
  ] as const;

  it.each(allowedWrites)("allows non-protected %s writes", (_label, command) => { expectAllowed(command); });
});

describe("W2.7 Python and Node one-line writes", () => {
  const blockedInlineWrites = [
    "python -c 'open(\".env.local\", \"w\").write(\"x\")'", "python3 -c 'open(\"worker/dist/index.js\", \"wb\").write(b\"x\")'",
    "node -e 'fs.writeFileSync(\"out/index.html\", data)'", "node --eval 'writeFile(\"worker/.dev.vars\", data)'",
  ] as const;

  it.each(blockedInlineWrites)("blocks an inline write to a protected path: %s", (command) => {
    expect(commandBlockingReason(command)).toMatch(/Direct writes to/);
  });

  const allowedInlineCommands = [
    "python -c 'open(\".env.local\", \"r\").read()'", "python -c 'print(\".env.local\")'",
    "node -e 'console.log(\"out/index.html\")'", "node -e 'fs.writeFileSync(\"agents/index.html\", data)'",
  ] as const;

  it.each(allowedInlineCommands)("allows a non-writing or non-protected inline command: %s", expectAllowed);
});

describe("W2.7 malformed hook payloads", () => {
  it.each(["pre-tool-use", "permission-request"])("keeps %s denials independent of malformed ownership JSON", (hook) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const originalRead = fs.readFileSync;
      fs.readFileSync = (path, ...args) => String(path).endsWith("/docs/doc-ownership.json") ? "{" : originalRead(path, ...args);
      syncBuiltinESMExports();
      // Exercise lazy loading after the malformed-registry read boundary is installed.
      const { runCli } = await import("./scripts/ci/pharos-change-contract.ts");
      runCli(["--hook=${hook}"]);
    `], { encoding: "utf8", input: JSON.stringify({ tool_name: "Bash", tool_input: { command: HARD_RESET } }) });
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    if (hook === "pre-tool-use") expect(output.hookSpecificOutput.permissionDecision).toBe("deny");
    else expect(output.hookSpecificOutput.decision.behavior).toBe("deny");
  });

  it.each([
    ["empty", ""], ["truncated", '{"tool_name": "Bash", "tool_inp'], ["non-object", '"text"'], ["array", "[]"],
  ])("denies a %s payload in both enforcement modes", async (_label, payload) => {
    const preToolUse = await runHookInProcess("pre-tool-use", payload);
    expect(preToolUse.status).toBe(2);
    expect(JSON.parse(preToolUse.stdout)).toMatchObject({ decision: "block", hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } });
    expect(preToolUse.stderr).toContain("[rule:malformed-hook-input]");

    const permissionRequest = await runHookInProcess("permission-request", payload);
    expect(permissionRequest.status).toBe(2);
    expect(JSON.parse(permissionRequest.stdout)).toMatchObject({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny" } } });
  });

  it("keeps malformed stdin denial at the permission-request process boundary", () => {
    const payload = '{"tool_name": "Bash", "tool_inp';
    const result = runHookCliProcess("permission-request", payload);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny" } } });
    expect(result.stderr).toContain("[rule:malformed-hook-input]");
  });
});

describe("hook diagnostics", () => {
  it.each(["symlink", "hardlink", "fifo"])("does not write or block on a diagnostic %s", async (kind) => {
    const directory = mkdtempSync(join(tmpdir(), "pharos-hook-diagnostics-link-"));
    const target = join(directory, "target");
    const diagnosticsPath = join(directory, "diagnostics");
    writeFileSync(target, "unchanged");
    try {
      if (kind === "symlink") symlinkSync(target, diagnosticsPath);
      else if (kind === "hardlink") linkSync(target, diagnosticsPath);
      else execFileSync("mkfifo", [diagnosticsPath]);
      const result = await runHookInProcess("pre-tool-use", "{}", { PHAROS_HOOK_DIAGNOSTICS: "1", PHAROS_HOOK_DIAGNOSTICS_FILE: diagnosticsPath });
      expect(result.status).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("unchanged");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("writes one secret-free record per hook invocation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pharos-hook-diagnostics-on-"));
    const diagnosticsPath = join(directory, "hook-diagnostics.jsonl");
    const env = { PHAROS_HOOK_DIAGNOSTICS: "1", PHAROS_HOOK_DIAGNOSTICS_FILE: diagnosticsPath };
    const secrets = ["SECRET_ARGUMENT_91", "SECRET_CONTENT_52", "SECRET_SESSION_73"];
    const command = `git reset --hard HEAD ${secrets[0]}`;

    try {
      const results = [
        await runHookInProcess(
          "pre-tool-use",
          JSON.stringify({ hook_event_name: "PreToolUse", session_id: secrets[2], tool_name: "Bash", tool_input: { command } }), env,
        ),
        await runHookInProcess(
          "permission-request",
          JSON.stringify({
            session_id: secrets[2],
            cwd: process.cwd(),
            model: "codex",
            hookEventName: "PermissionRequest",
            toolName: "Bash",
            toolInput: { command },
          }),
          env,
        ),
        await runHookInProcess("pre-tool-use", JSON.stringify({
          hook_event_name: "PreToolUse", tool_name: "Write",
          tool_input: { file_path: ".env.local", content: secrets[1] },
          session_id: secrets[2],
        }), env),
        // Exercise diagnostics independently of mutable/unmapped working-tree paths.
        await runHookInProcess("session-start", JSON.stringify({ hook_event_name: "SessionStart", session_id: secrets[2] }),
          env, ["--base", "HEAD", "--head", "HEAD"]),
      ];
      const contents = readFileSync(diagnosticsPath, "utf8");
      const records = contents
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));

      expect(results.every((result) => result.status === 0)).toBe(true);
      expect(records).toHaveLength(4);
      expect(records[0]).toMatchObject({ harness: "claude", event: "PreToolUse", tool: "Bash", decision: "deny", rule: "git-destructive", pathsProtected: 0 });
      expect(records[1]).toMatchObject({ harness: "codex", event: "PermissionRequest", tool: "Bash", decision: "deny", rule: "git-destructive" });
      expect(records[2]).toMatchObject({ event: "PreToolUse", tool: "Write", decision: "deny", rule: "protected-write" });
      expect(records[3]).toMatchObject({ harness: "unknown", event: "SessionStart", tool: null, decision: "none", rule: null });
      expect(records[0].ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(records[0].commandDigest).toMatch(/^[0-9a-f]{12}$/);
      expect(contents).not.toContain(command);
      for (const secret of secrets) expect(contents).not.toContain(secret);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("keeps the hook decision and exit status when diagnostics cannot be written", () => {
    const directory = mkdtempSync(join(tmpdir(), "pharos-hook-diagnostics-failure-"));

    try {
      const result = runHookCliProcess(
        "pre-tool-use", JSON.stringify({ tool_name: "Bash", tool_input: { command: HARD_RESET } }),
        { ...process.env, PHAROS_HOOK_DIAGNOSTICS: "1", PHAROS_HOOK_DIAGNOSTICS_FILE: directory },
      );

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject(BLOCKED);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

});

describe("W2.7 PermissionRequest parity", () => {
  it.each([
    ["production deploys", { command: "npx wrangler versions deploy" }, "Production deploy permission is denied"],
    ["remote D1 mutations", { command: `${REMOTE_D1} --command 'update prices set value = 1'` }, "Remote D1 mutation permission is denied"],
    ["git reset", { command: HARD_RESET }, ""], ["git clean", { command: "git clean -fd" }, ""],
    ["protected command write", { command: "rm .env.local" }, ""],
    ["unsafe migration SQL", { file_path: "worker/migrations/9999_permission.sql", content: "DROP TABLE stablecoin_snapshots;" }, ""],
    ["opaque guarded commands", { command: "echo $(git reset --hard HEAD)" }, OPAQUE_DENIAL],
  ] as const)("denies %s through the full PreToolUse policy", (_label, tool_input, message) => {
    expect(buildPermissionRequestHookOutput({ tool_input })).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: message ? expect.stringContaining(message) : expect.any(String) },
      },
    });
  });

  it.each(["git clean -fd --dry-run", `${REMOTE_D1} --command 'select 1'`])(
    "keeps safe previews and read-only D1 requests allowed: %s", (command) => { expect(permissionRequest(command)).toEqual({}); },
  );
});

describe("repo hook config", () => {
  it("upgrades managed hooks in place, preserving custom commands and their state indices", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-merge-"));
    const hooksPath = join(dir, "hooks.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const legacy = buildHookConfig("codex", true);
      const custom = { type: "command", command: "local-check", timeout: 7 };
      legacy.hooks.PreToolUse[0].hooks.unshift(custom);
      legacy.hooks.PreToolUse.unshift({ matcher: "custom", hooks: [custom] });
      writeFileSync(hooksPath, JSON.stringify({ local: true, ...legacy }));
      const options = { install: true, hooksPath, configPath: join(dir, "config.toml") };
      expect(runAgentHookSetup(options)).toBe(0);
      const updated = readFileSync(hooksPath, "utf8");
      expect(JSON.parse(updated)).toMatchObject({ local: true, hooks: { PreToolUse: [
        { matcher: "custom", hooks: [custom] },
        { hooks: [custom, { command: expect.stringContaining("pharos-hook-fast.mjs") }] },
      ] } });
      expect(getCodexHookStates(hooksPath)).toContainEqual(expect.objectContaining({
        event: "PreToolUse", eventIndex: 1, hookIndex: 1,
      }));
      expect(runAgentHookSetup(options)).toBe(0);
      expect(readFileSync(hooksPath, "utf8")).toBe(updated);
      writeFileSync(hooksPath, "{");
      expect(() => runAgentHookSetup(options)).toThrow();
      expect(readFileSync(hooksPath, "utf8")).toBe("{");
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires only SessionStart and the PreToolUse guards", () => {
    const config = JSON.parse(readFileSync(resolve(process.cwd(), ".claude/settings.json"), "utf8"));

    expect(config).toEqual(buildHookConfig("claude"));
    expect(config.hooks.SessionStart[0].hooks[0].timeout).toBe(10);
    expect(config.hooks.PreToolUse[0].hooks[0].timeout).toBe(5);
    expect(config.hooks.SessionStart[0].matcher).toBe("startup|resume|clear|compact|fork");
    expect(config.hooks.SessionStart[0].hooks[0].command).toContain("--hook=session-start");
    expect(config.hooks.PreToolUse[0].hooks[0].command).toContain("--hook=pre-tool-use");
    expect(config.hooks.PreToolUse[0].hooks).toHaveLength(1);
    expect(config.hooks.PreToolUse).toHaveLength(1);
    expect(config.hooks.PreToolUse[0].matcher).toBe("Bash|Edit|MultiEdit|Write");

    expect(config.hooks.UserPromptSubmit).toBeUndefined();
    expect(config.hooks.PostToolUse).toBeUndefined();
    expect(config.hooks.PostToolBatch).toBeUndefined();
  });
});

describe("plain Node enforcement", () => {
  const marker = "-- pharos:reviewed-dml #42";
  const patch = (sql: string, other: string, path = "docs/example.md") => ({
    patch: `*** Begin Patch\n*** Add File: worker/migrations/new.sql\n+${sql}\n*** Update File: ${path}\n+${other}\n*** End Patch`,
  });
  const commands = (values: string[]) => values.map((command) => ({ command }));
  const allowed = [
    ...commands(["rm -rf out", "rm -rf out/", "rm -rf .next", "git restore --staged .", "git push origin branch",
      "gh pr merge --merge", "echo 'git push --force'", "touch .env.example",
      'node -e \'writeFileSync("docs/out/data", "build out of tree")\'']),
    { file_path: ".env.example" }, patch("CREATE TABLE t(id);", "DROP TABLE t;"),
    patch(`${marker}\n+DELETE FROM t;`, "DROP TABLE t;"),
  ];
  const denied = [
    ...commands(["git restore .", "git restore --worktree .", "git push --force", "git push -f", "git push origin +branch",
      "git checkout -- .", "git checkout .", "git push --force-with-lease", "git push --force-if-includes",
      "git clean -q -q -q -q -q -fd", "git reset -q -q -q -q -q -q -q --hard",
      "gh pr -R o/r merge -ds", "gh pr --repo o/r merge -dr", "CMD=gh; $CMD pr merge 123 -s",
      "gh pr merge --squash=true", "gh pr merge --rebase=true",
      "gh pr merge --squash", "gh pr merge --rebase", "git -C worker restore -- .", "echo 'git push -f' | sh",
      "rm -rf .next/file", "rm -rf out .env.local", "touch .env.example.local", "echo x > out/file"]),
    patch("DELETE FROM t;", marker), patch(`${marker}\n+DROP TABLE t;`, ""),
    patch(marker, "DELETE FROM t;", "worker/migrations/other.sql"),
    patch(`/*\n+${marker}\n+*/\n+DELETE FROM t;`, ""),
  ];
  it.each([[allowed, false], [denied, true]] as const)("matches both event decisions for cohort %#", (inputs, block) => {
    for (const tool_input of inputs) {
      const input = { tool_input };
      const pre = buildPreToolUseHookOutput(input);
      const request = buildPermissionRequestHookOutput(input);
      if (block) {
        expect(pre, JSON.stringify(input)).toMatchObject(PRE_DENY);
        expect(request, JSON.stringify(input)).toMatchObject(REQ_DENY);
      } else expect([pre, request], JSON.stringify(input)).toEqual([{}, {}]);
    }
  });

  it.each(["pre-tool-use", "permission-request", "PreToolUse", "PermissionRequest"] as const)("matches %s JSON with TypeScript disabled", async (hook) => {
    for (const input of ["{", JSON.stringify({ command: "git push -f" }), JSON.stringify({ command: "rm -rf out" })]) {
      const args = [`--hook=${hook}`];
      const fast = spawnSync(process.execPath, ["--no-experimental-strip-types", "scripts/ci/pharos-hook-fast.mjs", ...args],
        { input, encoding: "utf8" });
      const contract = await runContractCli(args, { readStdin: () => input });
      expect(fast.status).toBe(contract.status);
      expect(JSON.parse(fast.stdout)).toEqual(JSON.parse(contract.stdout));
    }
  });
});
