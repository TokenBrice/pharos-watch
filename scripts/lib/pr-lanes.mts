import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { selectChangedGeneratedArtifactIds } from "../ci/select-generated-artifacts.mts";
import { resolveScriptImportClosure, selectCheckableArtifactIds } from "./automation-registry.mjs";
import { hasOnlyInternalDocsImpact, isMalformedRepoPath, normalizeRepoPath } from "./deploy-impact.mts";

const require = createRequire(import.meta.url);

// The weekly renderer reads budgets on a production-only install.
function hostedTimeoutMinutes(job: string): number {
  const { parseDocument } = require("yaml") as typeof import("yaml");
  const workflow = parseDocument(readFileSync(new URL("../../.github/workflows/pull-request-checks.yml", import.meta.url), "utf8"));
  if (workflow.errors.length) throw workflow.errors[0];
  const value = workflow.getIn(["jobs", job, "timeout-minutes"]);
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Missing or invalid hosted timeout for ${job}`);
  }
  return value;
}

export type PrLaneSelector = "always" | "code" | "og-render-check" | "pages-artifact" | "v9-resource";

export type PrLaneId =
  | "preflight"
  | "static-compile"
  | "static-typed-lint"
  | "static-guards"
  | "og-render-check"
  | "tests"
  | "v9-resource-guard"
  | "v9-resource-queue"
  | "pages-artifact"
  | "gate";

/** Gitignored temporary directory used by the PR `og-render-check` lane. */
export const OG_RENDER_CHECK_OUT_DIR = ".tmp/og-render-check";

export interface PrLaneDefinition {
  /**
   * Reporting threshold in seconds for the weekly lane-budget report. Never a
   * timeout: the job keeps its `timeoutMinutes` ceiling, so an over-budget lane
   * still finishes and the weekly report names it instead of killing it.
   * Only moves down without an owner-approved record.
   */
  budgetSeconds?: number;
  commands: readonly PrLaneCommandDefinition[];
  id: PrLaneId;
  selector: PrLaneSelector;
  /** Maximum fan-out; the tests lane takes its count from the prepared test plan. */
  shards?: number;
  timeoutMinutes: number;
}

/**
 * `prepare` is the PR workflow's first job rather than a manifest lane, so its
 * report-only budget lives outside `PR_LANES` (the matrix generator iterates it).
 */
export const PR_PREPARE_BUDGET_SECONDS = 90;

export interface PrLaneCommandDefinition {
  args: readonly string[];
  id: string;
  program: "node" | "npm";
}

export interface PrLaneSelection {
  docsOnly: boolean;
  ogRenderCheckRequired?: boolean;
  pagesArtifactRequired?: boolean;
  testShards?: number;
  /** Missing classification selects the resource lane conservatively. */
  v9ResourceRequired?: boolean;
}

export interface PrLaneCommandContext {
  base?: string;
  forwardedTestArgs?: readonly string[];
  head?: string;
  shard?: number;
  shardCount?: number;
}

/** Local read-only prepare feedback; hosted prepare keeps its workflow wiring. */
export const PR_PREPARE_COMMANDS = [
  { id: "test-corpus-budget", program: "npm", args: ["run", "check:test-corpus-budget", "--"] },
  { id: "incident-review-keys", program: "npm", args: ["run", "check:incident-review-keys"] },
  { id: "new-asset-evidence-packet", program: "npm", args: ["run", "check:new-asset-evidence-packet", "--"] },
  { id: "safety-score-v9-evaluation-build", program: "npm", args: ["run", "check:generated-artifacts", "--", "--only=safety-score-v9-evaluation-build"] },
] as const satisfies readonly PrLaneCommandDefinition[];

const INCIDENT_REVIEW_KEYS_EXTRA_EXACT_PATHS = [
  ".github/workflows/pull-request-checks.yml",
  "scripts/build-data/build-safety-score-v9-sharded-registries.ts",
  "scripts/ci/check-incident-review-keys.ts",
  "scripts/lib/pr-lanes.mts",
  "shared/data/safety-score-v9/incident-reviews-v1.json",
] as const;

const INCIDENT_REVIEW_KEYS_DATA_PREFIXES = [
  "shared/data/entities/",
  "shared/data/safety-score-v9/",
  "shared/data/stablecoins/",
] as const;

let cachedIncidentReviewKeysClosure: { files: ReadonlySet<string>; unresolved: readonly string[] } | null = null;

function getIncidentReviewKeysClosure(
  options?: Parameters<typeof resolveScriptImportClosure>[1],
): { files: ReadonlySet<string>; unresolved: readonly string[] } {
  if (!options && cachedIncidentReviewKeysClosure) return cachedIncidentReviewKeysClosure;
  const closure = resolveScriptImportClosure([
    "scripts/ci/check-incident-review-keys.ts",
    "worker/scripts/lib/bridge-control-keys.mjs",
  ], options);
  const result = {
    files: new Set([...INCIDENT_REVIEW_KEYS_EXTRA_EXACT_PATHS, ...closure.files]),
    unresolved: closure.unresolved,
  };
  if (!options) cachedIncidentReviewKeysClosure = result;
  return result;
}

const NEW_ASSET_EVIDENCE_PACKET_EXACT_PATHS = new Set([
  ".github/workflows/pull-request-checks.yml",
  "scripts/ci/check-new-asset-evidence-packet.ts",
  "scripts/lib/pr-lanes.mts",
  "shared/lib/safety-score-v9-capacity-limits.ts",
  "worker/scripts/build-safety-score-v9-admission-receipt.ts",
]);

const NEW_ASSET_EVIDENCE_PACKET_PREFIXES = [
  ".github/artifacts/new-asset-evidence-packet/",
  "shared/data/stablecoins/coins/",
] as const;

/**
 * PR path gate for `check:incident-review-keys`. Nightly remains unconditional.
 * Derives runtime code dependencies from `resolveScriptImportClosure` (treating
 * registered `importLeaf: true` outputs as resolved leaves on unbootstrapped
 * checkouts) and pairs them with the checker's data prefixes. Pure internal
 * docs edits never trigger the gate; empty/malformed diffs or unresolved
 * non-docs edges fail closed.
 */
export function requiresIncidentReviewKeysCheck(
  changedFiles: readonly string[],
  options?: Parameters<typeof resolveScriptImportClosure>[1],
): boolean {
  if (changedFiles.length === 0) return true;
  const closure = getIncidentReviewKeysClosure(options);
  return changedFiles.some((rawFile) => {
    const file = normalizeRepoPath(rawFile);
    if (isMalformedRepoPath(file)) return true;
    if (hasOnlyInternalDocsImpact([file])) return false;
    return closure.unresolved.length > 0
      || closure.files.has(file)
      || INCIDENT_REVIEW_KEYS_DATA_PREFIXES.some((prefix) => file.startsWith(prefix));
  });
}

/**
 * PR path gate for `check:new-asset-evidence-packet`. Nightly remains
 * unconditional. Fails closed on empty or malformed diffs.
 */
export function requiresNewAssetEvidencePacketCheck(changedFiles: readonly string[]): boolean {
  if (changedFiles.length === 0) return true;
  return changedFiles.some((rawFile) => {
    const file = normalizeRepoPath(rawFile);
    if (isMalformedRepoPath(file)) return true;
    return NEW_ASSET_EVIDENCE_PACKET_EXACT_PATHS.has(file)
      || NEW_ASSET_EVIDENCE_PACKET_PREFIXES.some((prefix) => file.startsWith(prefix));
  });
}

/** Shared by docs-only inline validation and mixed-PR static guards. */
export const PR_DOC_COMMANDS: readonly PrLaneCommandDefinition[] = [
  { id: "verified-doc-links", program: "npm", args: ["run", "check:verified-doc-links"] },
  { id: "agent-guides", program: "npm", args: ["run", "check:agent-guides"] },
  { id: "doc-sync", program: "npm", args: ["run", "check:doc-sync"] },
  { id: "doc-ownership-invariants", program: "npm", args: ["exec", "--", "vitest", "run", "scripts/__tests__/doc-ownership-registry.test.ts", "scripts/__tests__/pharos-change-contract.test.ts"] },
];

const docSuite = (arg: string) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(arg);
export const PR_DOC_OWNER_TEST_FILES: ReadonlySet<string> = new Set(
  PR_DOC_COMMANDS.flatMap(({ args }) => args.filter(docSuite)),
);

/** A validated test shard owns any invariant it names. Never run a bare Vitest command. */
export function remainingDocCommands(plannedTests: ReadonlySet<string>): readonly PrLaneCommandDefinition[] {
  return PR_DOC_COMMANDS.flatMap((command) => {
    if (!command.args.some(docSuite)) return [command];
    const args = command.args.filter((arg) => !docSuite(arg) || !plannedTests.has(arg));
    return args.some(docSuite) ? [{ ...command, args }] : [];
  });
}

/** Mixed changes run this leaf in static guards. Docs-only changes have no guards job. */
export function prArtifactCheckArgs(changedFiles: readonly string[]): string[] {
  const ids = selectCheckableArtifactIds(selectChangedGeneratedArtifactIds(changedFiles));
  if (!ids.length) return [];
  return [`--only=${ids.join(",")}`, ...(ids.includes("public-datasets") ? ["--integrity-only"] : [])];
}

/** Reject tracked files matching `.gitignore` (`git ls-files -ci --exclude-standard`). */
export const GIT_IGNORED_TRACKED_COMMAND: PrLaneCommandDefinition = {
  id: "git-ignored-tracked",
  program: "node",
  args: [
    "-e",
    "const { execFileSync } = require('node:child_process'); const out = execFileSync('git', ['ls-files', '-ci', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim(); if (out) { process.stderr.write(`Tracked files match .gitignore:\\n${out}\\n`); process.exit(1); }",
  ],
};

export function selectInlineDocCommands(changedFiles: readonly string[]): readonly PrLaneCommandDefinition[] {
  const base: PrLaneCommandDefinition[] = [...PR_DOC_COMMANDS, GIT_IGNORED_TRACKED_COMMAND];
  const args = prArtifactCheckArgs(changedFiles);
  if (!args.length) return base;
  return [
    ...base,
    { id: "doc-artifacts", program: "npm", args: ["run", "check:generated-artifacts", "--", ...args] },
  ];
}

/** Local check:pr runs the single combined V9 resource leaf. */
export const PR_LOCAL_V9_RESOURCE_COMMAND: PrLaneCommandDefinition = {
  id: "v9-resource",
  program: "npm",
  args: ["run", "test:v9-resource"],
};

/**
 * Lane budgets are the owner's measured PR targets (test shard 200 s, Pages
 * 200 s, V9 guard 180 s, V9 queue 200 s, guards 120 s, typed lint 120 s,
 * OG render 120 s, compile 140 s), not timeouts. `preflight` and `gate` are
 * seconds-long bookkeeping jobs and carry none.
 */
export const PR_LANES: readonly PrLaneDefinition[] = [
  {
    id: "preflight",
    selector: "always",
    get timeoutMinutes() { return hostedTimeoutMinutes("secrets"); },
    commands: [
      { id: "classifier-smoke", program: "node", args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/ci/classify-deploy-changes.ts"] },
      { id: "gitleaks", program: "node", args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/ci/run-gitleaks.ts", "--range"] },
    ],
  },
  // buildPrWorkflowMatrix emits lanes in declaration order and the workflow
  // caps validation concurrency. Keep v9-resource-guard and v9-resource-queue
  // ahead of the test shards and static-compile last, so a queued job is the
  // shortest lane rather than either resource lane.
  {
    id: "v9-resource-guard",
    selector: "v9-resource",
    budgetSeconds: 180,
    // Faithful compute guard (1 PR warm cycle, 240s deadline: setup + live || natural 128 MiB
    // + parallel post-exit correctness) plus solo 256 MiB contagion (130s kill guard) when required.
    timeoutMinutes: 8,
    commands: [{ id: "v9-resource-guard", program: "npm", args: ["run", "test:v9-resource", "--", "--part=guard"] }],
  },
  {
    id: "v9-resource-queue",
    selector: "v9-resource",
    budgetSeconds: 200,
    // Two PR Queue+Parity cohorts (343/commit-expiry, 560/none; all 5 run nightly)
    // with decoupled queue || parity LPT scheduling (330s PR describe timeout inside 8m cap).
    timeoutMinutes: 8,
    commands: [{ id: "v9-resource-queue", program: "npm", args: ["run", "test:v9-resource", "--", "--part=queue"] }],
  },
  {
    id: "static-guards",
    selector: "code",
    budgetSeconds: 120,
    timeoutMinutes: 20,
    commands: [{ id: "pr-static-guards", program: "npm", args: ["run", "check:pr:static", "--", "--group=guards"] }],
  },
  {
    id: "static-typed-lint",
    selector: "code",
    budgetSeconds: 120,
    timeoutMinutes: 20,
    commands: [{ id: "pr-static-typed-lint", program: "npm", args: ["run", "check:pr:static", "--", "--group=typed-lint"] }],
  },
  {
    id: "og-render-check",
    selector: "og-render-check",
    budgetSeconds: 120,
    timeoutMinutes: 10,
    commands: [{
      id: "og-render-check",
      program: "node",
      args: ["--import", "tsx", "scripts/maintenance/build-og-evergreen.ts", "--out-dir", OG_RENDER_CHECK_OUT_DIR],
    }],
  },
  {
    id: "tests",
    selector: "code",
    budgetSeconds: 200,
    shards: 10,
    timeoutMinutes: 15,
    commands: [{ id: "pr-tests", program: "npm", args: ["run", "test:pr", "--"] }],
  },
  {
    id: "static-compile",
    selector: "code",
    budgetSeconds: 140,
    timeoutMinutes: 20,
    commands: [{ id: "pr-static-compile", program: "npm", args: ["run", "check:pr:static", "--", "--group=compile"] }],
  },
  {
    id: "pages-artifact",
    selector: "pages-artifact",
    budgetSeconds: 200,
    get timeoutMinutes() { return hostedTimeoutMinutes("pages-artifact"); },
    commands: [{ id: "pages-artifact", program: "npm", args: ["run", "check:pages-artifact"] }],
  },
  { id: "gate", selector: "always", get timeoutMinutes() { return hostedTimeoutMinutes("pr-gate"); }, commands: [] },
] as const;

export function getPrLane(id: PrLaneId): PrLaneDefinition {
  const lane = PR_LANES.find((candidate) => candidate.id === id);
  if (!lane) throw new Error(`Unknown PR lane: ${id}`);
  return lane;
}

export function isPrLaneSelected(lane: PrLaneDefinition, selection: PrLaneSelection): boolean {
  switch (lane.selector) {
    case "always": return true;
    case "code": return !selection.docsOnly;
    case "og-render-check": return selection.ogRenderCheckRequired === true;
    case "pages-artifact": return selection.pagesArtifactRequired === true;
    case "v9-resource": return selection.v9ResourceRequired !== false;
  }
}

export function buildPrLaneCommandArgs(
  command: PrLaneCommandDefinition,
  context: PrLaneCommandContext = {},
): string[] {
  const args = [...command.args];
  const sharded = command.id === "pr-tests" && (context.shard !== undefined || context.shardCount !== undefined);
  if (sharded && (
    !Number.isInteger(context.shard) || !Number.isInteger(context.shardCount)
    || context.shard! < 1 || context.shardCount! < 1 || context.shard! > context.shardCount!
  )) throw new Error("Invalid shard coordinates: require 1 <= shard <= shardCount");
  switch (command.id) {
    case "pr-tests":
      if (context.base) args.push(`--base=${context.base}`);
      if (sharded) args.push(`--shard=${context.shard}/${context.shardCount}`);
      args.push(...(context.forwardedTestArgs ?? []));
      break;
    case "pr-static":
    case "pr-static-compile":
    case "pr-static-typed-lint":
    case "pr-static-guards":
    case "test-corpus-budget":
    case "new-asset-evidence-packet":
      if (context.base) args.push(`--base=${context.base}`);
      if (context.head) args.push(`--head=${context.head}`);
      break;
  }
  return args;
}

/** Resolve the same manifest command and shard coordinates the hosted runner used. */
export function hostedLaneCommand(env: NodeJS.ProcessEnv) {
  if (env.PR_LANE_ID === "docs-inline") return { id: "docs-inline", cmd: "node scripts/maintenance/generate-pr-workflow-matrix.ts --run" };
  const command = getPrLane(env.PR_LANE_ID as PrLaneId).commands[0];
  const args = buildPrLaneCommandArgs(command, {
    base: env.PR_BASE_SHA, head: env.PR_HEAD_SHA,
    shard: env.PR_LANE_SHARD ? Number(env.PR_LANE_SHARD) : undefined,
    shardCount: env.PR_LANE_SHARD_COUNT ? Number(env.PR_LANE_SHARD_COUNT) : undefined,
  });
  return { id: command.id, cmd: [command.program, ...args].join(" ") };
}
