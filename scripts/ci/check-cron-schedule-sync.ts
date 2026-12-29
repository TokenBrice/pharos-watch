import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  API_FRESHNESS_MAX_AGE_SEC,
  CACHE_FRESHNESS_LANES,
  DEWS_GENERATION_CONSUMER_MAX_AGE_SEC,
  STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC,
} from "@shared/lib/api-freshness";
import {
  CRON_SCHEDULE_CADENCES,
  DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC,
} from "@shared/lib/cron-cadences";
import {
  CRON_CONNECTION_BUDGET_ENTRIES,
  CRON_GROWTH_HEADROOM_POLICY,
  CRON_INTERVALS,
  CRON_JOB_DEFINITIONS,
  CRON_SCHEDULE_DEFINITIONS,
  CRON_SCHEDULES,
  CRON_TRIGGER_SCHEDULES,
  SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC,
  type CronScheduleKey,
} from "@shared/lib/cron-jobs";
import { REFERENCE_CLOSURE_HOLD_BANDS_BPS } from "@shared/lib/depeg-config";
import { resolveExitExecutionPriceLegBudget } from "@shared/lib/safety-score-v9/exit-execution";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import {
  SCHEDULED_SLOT_PLANS,
  type ScheduledWorkerRole,
} from "@shared/lib/scheduled-runner-registry";
import { STATUS_YIELD_HEALTH_THRESHOLDS } from "@shared/lib/status-thresholds";
import { isDirectRun } from "../lib/smoke-runtime.mjs";
import { parseAssignments } from "../lib/wrangler-toml.mjs";
import { syncWranglerCronTriggers } from "../maintenance/generate-wrangler-cron-triggers";
import type {
  CronGrowthTopologyPolicyForCheck,
  CronJobDefinitionForCheck,
  ScheduledSlotPlanForCheck,
} from "../lib/cron-check-types.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const SOURCE_OWNER = {
  wrangler: "worker/wrangler.toml + worker/wrangler.heavy.toml [triggers.crons]",
  schedules: "shared/lib/cron-jobs.ts [CRON_SCHEDULES/CRON_TRIGGER_SCHEDULES]",
  jobDefinitions: "shared/lib/cron-jobs.ts [CRON_JOB_DEFINITIONS]",
  budgetDefinitions: "shared/lib/cron-jobs.ts [CRON_CONNECTION_BUDGET_ENTRIES]",
  slotPlans: "shared/lib/scheduled-runner-registry.ts [SCHEDULED_SLOT_PLANS]",
} as const;


export interface CronScheduleSyncReport {
  physicalTriggerLimitExceeded: boolean;
  growthPolicy: CronGrowthTopologyPolicyForCheck;
  duplicateSlotPlanSchedules: string[];
  duplicateWranglerSchedules: string[];
  extraWranglerSchedules: string[];
  misownedWranglerSchedules: string[];
  missingWranglerSchedules: string[];
  workerTriggerCounts: Record<ScheduledWorkerRole, number>;
  extraPlanKeys: string[];
  failed: boolean;
  missingBudgetJobs: string[];
  missingPlanKeys: string[];
  missingRuntimeJobs: string[];
  missingSlotPlanSchedules: string[];
  onlyInSlotPlanSchedules: string[];
  scheduleKeyByExpression: Map<string, string>;
  slotPlanKeyByExpression: Map<string, string>;
  slotPlanTriggerCount: number;
  unknownBudgetJobs: string[];
  unknownRuntimeJobs: string[];
  wranglerTriggerCount: number;
}

export function parseWranglerCronTriggers(wranglerToml: string): string[] {
  const cronAssignments = parseAssignments(wranglerToml).filter(
    ({ key, section }) => key === "crons" && section === "triggers",
  );
  if (cronAssignments.length !== 1) {
    throw new Error("Could not find exactly one [triggers].crons array in wrangler.toml");
  }

  return [...cronAssignments[0].value.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

function findDuplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates];
}

function keyByExpression(entries: Iterable<readonly [string, string]>): Map<string, string> {
  const result = new Map<string, string>();
  for (const [key, schedule] of entries) {
    if (!result.has(schedule)) {
      result.set(schedule, key);
    }
  }
  return result;
}

function formatSchedule(schedule: string, keyBySchedule: Map<string, string>): string {
  const key = keyBySchedule.get(schedule);
  return key ? `${key}: "${schedule}"` : `"${schedule}"`;
}

function printList(title: string, items: readonly string[], format?: (value: string) => string): void {
  if (items.length === 0) return;
  console.error(title);
  console.error(formatList(items, format).join("\n"));
}

function formatList(values: readonly string[], format: (value: string) => string = (value) => value): string[] {
  return values.map((value) => `  - ${format(value)}`);
}

function flattenScheduledJobs(plan: ScheduledSlotPlanForCheck): string[] {
  return plan.jobChains.flatMap((chain) => chain);
}

function getScheduledBudgetEntries(plan: ScheduledSlotPlanForCheck): string[] {
  return [...flattenScheduledJobs(plan), ...(plan.budgetOnlyJobs ?? [])];
}

function getCronScheduleByKey(cronSchedules: Readonly<Record<string, string>>, key: string): string | undefined {
  return cronSchedules[key];
}

export function evaluateCronScheduleSync(input: {
  cronConnectionBudgetEntries?: readonly CronJobDefinitionForCheck[];
  cronJobDefinitions?: readonly CronJobDefinitionForCheck[];
  cronSchedules?: Record<string, string>;
  cronTriggerSchedules?: Readonly<Record<string, readonly string[]>>;
  growthPolicy?: CronGrowthTopologyPolicyForCheck;
  scheduledSlotPlans?: Readonly<Record<string, ScheduledSlotPlanForCheck>>;
  wranglerCronTriggers: Record<ScheduledWorkerRole, Iterable<string>>;
}): CronScheduleSyncReport {
  const cronSchedules = input.cronSchedules ?? CRON_SCHEDULES;
  const cronTriggerSchedules: Readonly<Record<string, readonly string[]>> =
    input.cronTriggerSchedules
    ?? (
      input.cronSchedules
        ? Object.fromEntries(
            Object.entries(cronSchedules).map(([key, schedule]) => [key, [schedule]]),
          )
        : CRON_TRIGGER_SCHEDULES
    );
  const scheduledSlotPlans: Readonly<Record<string, ScheduledSlotPlanForCheck>> =
    input.scheduledSlotPlans ?? SCHEDULED_SLOT_PLANS;
  const cronJobDefinitions = input.cronJobDefinitions ?? CRON_JOB_DEFINITIONS;
  const cronConnectionBudgetEntries = input.cronConnectionBudgetEntries ?? CRON_CONNECTION_BUDGET_ENTRIES;
  const growthPolicy = input.growthPolicy ?? CRON_GROWTH_HEADROOM_POLICY;

  const workerTriggers = {
    public: [...input.wranglerCronTriggers.public],
    heavy: [...input.wranglerCronTriggers.heavy],
  };
  const wranglerCronTriggers = [...workerTriggers.public, ...workerTriggers.heavy];
  const duplicateWranglerSchedules = findDuplicates(wranglerCronTriggers);
  const wranglerCrons = new Set(wranglerCronTriggers);
  const sharedScheduleEntries = Object.entries(cronTriggerSchedules).flatMap(
    ([key, schedules]) => schedules.map((schedule) => [key, schedule] as const),
  );
  const sharedCrons = new Set<string>(sharedScheduleEntries.map(([, schedule]) => schedule));
  const scheduleKeyByExpression = keyByExpression(sharedScheduleEntries);
  const slotPlanScheduleEntries = Object.entries(scheduledSlotPlans)
    .flatMap(([key, plan]) => {
      const schedules =
        plan.triggerSchedules
        ?? cronTriggerSchedules[key]
        ?? [plan.schedule ?? getCronScheduleByKey(cronSchedules, key) ?? ""];
      return schedules.map((schedule) => [key, schedule] as const);
    })
    .filter(([, schedule]) => schedule.length > 0);
  const slotPlanKeyByExpression = keyByExpression(slotPlanScheduleEntries);
  const slotPlanCrons = new Set<string>(slotPlanScheduleEntries.map(([, schedule]) => schedule));
  const duplicateSlotPlanSchedules = findDuplicates(
    slotPlanScheduleEntries.map(([, schedule]) => schedule),
  );

  const misownedWranglerSchedules = (["public", "heavy"] as const).flatMap((role) =>
    workerTriggers[role].filter((expression) => {
      const key = slotPlanKeyByExpression.get(expression);
      return key != null && scheduledSlotPlans[key]?.worker !== role;
    }).map((expression) => `${role}:${expression}`),
  );
  // Deployed triggers must match the shared authority exactly: a removed or
  // substituted Wrangler expression would otherwise pass every slot-plan check.
  const missingWranglerSchedules = [...sharedCrons].filter((schedule) => !wranglerCrons.has(schedule));
  const extraWranglerSchedules = [...wranglerCrons].filter((schedule) => !sharedCrons.has(schedule));
  const onlyInSlotPlanSchedules = [...slotPlanCrons].filter((schedule) => !sharedCrons.has(schedule));
  const missingSlotPlanSchedules = [...sharedCrons].filter((schedule) => !slotPlanCrons.has(schedule));

  const planKeys = new Set(Object.keys(scheduledSlotPlans));
  const missingPlanKeys = Object.keys(cronSchedules).filter((key) => !planKeys.has(key));
  const extraPlanKeys = [...planKeys].filter((key) => !(key in cronSchedules));

  const runtimeJobs = new Set(Object.values(scheduledSlotPlans).flatMap(flattenScheduledJobs));
  const expectedCronJobs = new Set(cronJobDefinitions.map((definition) => definition.job));
  const missingRuntimeJobs = [...expectedCronJobs].filter(
    (job) => !runtimeJobs.has(job),
  );
  const unknownRuntimeJobs = [...runtimeJobs].filter((job) => !expectedCronJobs.has(job));

  const scheduledBudgetJobs = new Set(Object.values(scheduledSlotPlans).flatMap(getScheduledBudgetEntries));
  const expectedBudgetJobs = new Set(cronConnectionBudgetEntries.map((definition) => definition.job));
  const missingBudgetJobs = [...expectedBudgetJobs].filter(
    (job) => !scheduledBudgetJobs.has(job),
  );
  const unknownBudgetJobs = [...scheduledBudgetJobs].filter((job) => !expectedBudgetJobs.has(job));
  const physicalTriggerLimitExceeded = wranglerCrons.size > growthPolicy.maxPhysicalTriggersBeforeRebalance;

  const failed = Boolean(
    duplicateWranglerSchedules.length ||
    missingWranglerSchedules.length ||
    extraWranglerSchedules.length ||
    misownedWranglerSchedules.length ||
    duplicateSlotPlanSchedules.length ||
    onlyInSlotPlanSchedules.length ||
    missingSlotPlanSchedules.length ||
    missingPlanKeys.length ||
    extraPlanKeys.length ||
    missingRuntimeJobs.length ||
    unknownRuntimeJobs.length ||
    missingBudgetJobs.length ||
    unknownBudgetJobs.length ||
    physicalTriggerLimitExceeded,
  );

  return {
    physicalTriggerLimitExceeded,
    growthPolicy,
    extraPlanKeys,
    duplicateSlotPlanSchedules,
    duplicateWranglerSchedules,
    extraWranglerSchedules,
    misownedWranglerSchedules,
    missingWranglerSchedules,
    workerTriggerCounts: { public: workerTriggers.public.length, heavy: workerTriggers.heavy.length },
    failed,
    missingBudgetJobs,
    missingPlanKeys,
    missingRuntimeJobs,
    missingSlotPlanSchedules,
    onlyInSlotPlanSchedules,
    scheduleKeyByExpression,
    slotPlanKeyByExpression,
    slotPlanTriggerCount: slotPlanCrons.size,
    unknownBudgetJobs,
    unknownRuntimeJobs,
    wranglerTriggerCount: wranglerCrons.size,
  };
}

export function printCronScheduleSyncReport(report: CronScheduleSyncReport): void {
  if (!report.failed) {
    console.log(
      `Cron schedule check passed (${report.wranglerTriggerCount} union triggers: public ${report.workerTriggerCounts.public}, heavy ${report.workerTriggerCounts.heavy}; ${report.slotPlanTriggerCount} mapped).`,
    );
    return;
  }

  console.error("Cron schedule mismatch detected!");
  printList(`\nWrong Worker ownership in ${SOURCE_OWNER.wrangler}:`, report.misownedWranglerSchedules);

  if (report.physicalTriggerLimitExceeded) {
    console.error(
      `\nCron growth decision required: ${report.wranglerTriggerCount} physical triggers exceed the reviewed ${report.growthPolicy.maxPhysicalTriggersBeforeRebalance}-trigger topology. Consolidate or rebalance before adding fetch-heavy scheduled work.`,
    );
  }

  printList(`\nDuplicate raw schedules in ${SOURCE_OWNER.wrangler}:`, report.duplicateWranglerSchedules);

  if (report.missingWranglerSchedules.length || report.extraWranglerSchedules.length) {
    console.error(`\nWrangler trigger drift (${SOURCE_OWNER.wrangler} <-> ${SOURCE_OWNER.schedules}):`);
    printList(`Missing trigger in ${SOURCE_OWNER.wrangler}; owned by ${SOURCE_OWNER.schedules}:`, report.missingWranglerSchedules, (schedule) =>
      formatSchedule(schedule, report.scheduleKeyByExpression));
    printList(`Extra trigger in ${SOURCE_OWNER.wrangler}; no owner in ${SOURCE_OWNER.schedules}:`, report.extraWranglerSchedules, (schedule) => `"${schedule}"`);
  }

  printList(`\nDuplicate raw trigger schedules in ${SOURCE_OWNER.slotPlans}:`, report.duplicateSlotPlanSchedules, (schedule) =>
    formatSchedule(schedule, report.slotPlanKeyByExpression));

  if (
    report.onlyInSlotPlanSchedules.length ||
    report.missingSlotPlanSchedules.length ||
    report.missingPlanKeys.length ||
    report.extraPlanKeys.length
  ) {
    console.error(`\nSlot plan drift (${SOURCE_OWNER.slotPlans} <-> ${SOURCE_OWNER.schedules}):`);
    printList(`Extra schedule in ${SOURCE_OWNER.slotPlans}; no owner in ${SOURCE_OWNER.schedules}:`, report.onlyInSlotPlanSchedules, (schedule) =>
      formatSchedule(schedule, report.slotPlanKeyByExpression));
    printList(`Missing schedule in ${SOURCE_OWNER.slotPlans}; owned by ${SOURCE_OWNER.schedules}:`, report.missingSlotPlanSchedules, (schedule) =>
      formatSchedule(schedule, report.scheduleKeyByExpression));
    printList(`Missing key in ${SOURCE_OWNER.slotPlans}; owned by ${SOURCE_OWNER.schedules}:`, report.missingPlanKeys);
    printList(`Extra key in ${SOURCE_OWNER.slotPlans}; no owner in ${SOURCE_OWNER.schedules}:`, report.extraPlanKeys);
  }

  if (report.missingRuntimeJobs.length || report.unknownRuntimeJobs.length) {
    console.error(`\nRuntime job drift (${SOURCE_OWNER.slotPlans} jobChains <-> ${SOURCE_OWNER.jobDefinitions}):`);
    printList(`Missing from ${SOURCE_OWNER.slotPlans} jobChains; owned by ${SOURCE_OWNER.jobDefinitions}:`, report.missingRuntimeJobs);
    printList(`Unknown job in ${SOURCE_OWNER.slotPlans} jobChains; no owner in ${SOURCE_OWNER.jobDefinitions}:`, report.unknownRuntimeJobs);
  }

  if (report.missingBudgetJobs.length || report.unknownBudgetJobs.length) {
    console.error(
      `\nConnection-budget drift (${SOURCE_OWNER.slotPlans} jobChains/budgetOnlyJobs <-> ${SOURCE_OWNER.budgetDefinitions}):`,
    );
    if (report.missingBudgetJobs.length) {
      console.error(
        `Missing from ${SOURCE_OWNER.slotPlans} jobChains/budgetOnlyJobs; owned by ${SOURCE_OWNER.budgetDefinitions}:`,
      );
      console.error(formatList(report.missingBudgetJobs).join("\n"));
    }
    if (report.unknownBudgetJobs.length) {
      console.error(
        `Unknown budget entry in ${SOURCE_OWNER.slotPlans} jobChains/budgetOnlyJobs; no owner in ${SOURCE_OWNER.budgetDefinitions}:`,
      );
      console.error(formatList(report.unknownBudgetJobs).join("\n"));
    }
  }
}

function isMainModule(): boolean {
  return isDirectRun(import.meta.url, process.argv[1]);
}

// ---------------------------------------------------------------------------
// Guard G2 (#2305): Cadence & freshness-budget single-authority alignment
// ---------------------------------------------------------------------------

export interface ReviewedTighterAdvisoryBudget {
  apiFreshnessKey: keyof typeof API_FRESHNESS_MAX_AGE_SEC;
  producerJob: string;
  reason: string;
  consumerAlternative: string;
}

export const REVIEWED_TIGHTER_ADVISORY_BUDGETS: Readonly<Record<string, ReviewedTighterAdvisoryBudget>> = {
  stablecoins: {
    apiFreshnessKey: "stablecoins",
    producerJob: "sync-stablecoins",
    reason: "Stricter public endpoint advisory budget (600 s vs 900 s sync-stablecoins).",
    consumerAlternative: "STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC",
  },
  mintBurnEvents: {
    apiFreshnessKey: "mintBurnEvents",
    producerJob: "sync-mint-burn",
    reason: "Events feed warns after one missed critical scan (900 s vs 1,800 s sync-mint-burn).",
    consumerAlternative: "API_FRESHNESS_MAX_AGE_SEC.mintBurnFlows",
  },
};

const REVIEWED_CAPTURE_CLOCK_FEEDS: Readonly<Record<string, { maxAgeSec: number; reason: string }>> = {
  "frxusd-frax": {
    maxAgeSec: 3600,
    reason: "Chainlink ETH/USD feed is evaluated against capture clock in exit-execution unit tests, not the 4h sync-redemption-backstops cadence.",
  },
};

const WEEKEND_CLOSURE_MIN_SEC = 72 * 3600;

export interface CadenceAuthorityViolation {
  rule:
    | "consumer-admission-below-cadence"
    | "advisory-budget-unreviewed"
    | "closure-aware-invariant"
    | "sub-cadence-native-usd-feed";
  subject: string;
  message: string;
}

export interface CadenceFreshnessAuthorityReport {
  failed: boolean;
  checkedConsumers: number;
  checkedLanes: number;
  violations: CadenceAuthorityViolation[];
}

function readSourceWithOverride(
  cwd: string,
  relPath: string,
  overrides?: Readonly<Record<string, string>>,
): string | null {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (overrides && Object.hasOwn(overrides, normalized)) {
    return overrides[normalized]!;
  }
  const absPath = resolve(cwd, normalized);
  if (!existsSync(absPath)) return null;
  return readFileSync(absPath, "utf8");
}

function hasExportedSymbolInSource(source: string, file: string, symbolName: string): boolean {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    const isExported = ts.canHaveModifiers(node)
      && Boolean(ts.getModifiers(node)?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword));
    if (isExported && ts.isFunctionDeclaration(node) && node.name?.text === symbolName) {
      found = true;
      return;
    }
    if (isExported && ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === symbolName) {
          found = true;
          return;
        }
      }
    }
    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const elem of node.exportClause.elements) {
        if (elem.name.text === symbolName) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return found;
}

function evalNumericConstExpr(
  expr: ts.Expression,
  env: Readonly<Record<string, unknown>>,
): number | null {
  if (ts.isNumericLiteral(expr)) return Number(expr.text);
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return evalNumericConstExpr(expr.expression, env);
  }
  if (ts.isIdentifier(expr)) {
    const val = env[expr.text];
    return typeof val === "number" ? val : null;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const base = resolveObjectExpr(expr.expression, env);
    if (base && typeof base === "object" && expr.name.text in base) {
      const val = (base as Record<string, unknown>)[expr.name.text];
      return typeof val === "number" ? val : null;
    }
    return null;
  }
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression)) {
    const base = resolveObjectExpr(expr.expression, env);
    if (base && typeof base === "object" && expr.argumentExpression.text in base) {
      const val = (base as Record<string, unknown>)[expr.argumentExpression.text];
      return typeof val === "number" ? val : null;
    }
    return null;
  }
  if (ts.isBinaryExpression(expr)) {
    const left = evalNumericConstExpr(expr.left, env);
    const right = evalNumericConstExpr(expr.right, env);
    if (left === null || right === null) return null;
    switch (expr.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken: return left + right;
      case ts.SyntaxKind.MinusToken: return left - right;
      case ts.SyntaxKind.AsteriskToken: return left * right;
      case ts.SyntaxKind.SlashToken: return right !== 0 ? left / right : null;
      default: return null;
    }
  }
  return null;
}

function resolveObjectExpr(
  expr: ts.Expression,
  env: Readonly<Record<string, unknown>>,
): unknown {
  if (ts.isIdentifier(expr)) return env[expr.text];
  if (ts.isPropertyAccessExpression(expr)) {
    const base = resolveObjectExpr(expr.expression, env);
    return base && typeof base === "object" ? (base as Record<string, unknown>)[expr.name.text] : undefined;
  }
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression)) {
    const base = resolveObjectExpr(expr.expression, env);
    return base && typeof base === "object"
      ? (base as Record<string, unknown>)[expr.argumentExpression.text]
      : undefined;
  }
  return undefined;
}

function readExportedNumericConstFromSource(
  source: string,
  file: string,
  symbolName: string,
  env: Readonly<Record<string, unknown>>,
): number | null {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  let value: number | null = null;
  const visit = (node: ts.Node): void => {
    if (value !== null) return;
    if (ts.isVariableStatement(node)) {
      const isExported = ts.canHaveModifiers(node)
        && Boolean(ts.getModifiers(node)?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword));
      if (isExported) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === symbolName && decl.initializer) {
            value = evalNumericConstExpr(decl.initializer, env);
            return;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return value;
}

function computeSlotOffsetLagSec(
  producerScheduleKey: CronScheduleKey,
  consumerSchedule?: CronScheduleKey,
): number {
  if (!consumerSchedule || consumerSchedule === producerScheduleKey) return 0;
  const prod = CRON_SCHEDULE_DEFINITIONS[producerScheduleKey];
  const cons = CRON_SCHEDULE_DEFINITIONS[consumerSchedule];
  if (!prod || !cons || prod.intervalSec <= 0) return 0;
  const diff = (cons.offsetSec - prod.offsetSec) % prod.intervalSec;
  return diff < 0 ? diff + prod.intervalSec : diff;
}

export interface ConsumerAdmissionBudgetSpec {
  consumer: string;
  producerJob: string;
  consumerSchedule?: CronScheduleKey;
  maxAgeSec: number;
  deferralMechanism?: {
    file: string;
    exportedSymbol: string;
  };
}

export function evaluateCadenceFreshnessAuthority(options: {
  cwd?: string;
  sourceOverrides?: Readonly<Record<string, string>>;
  extraConsumerBudgets?: readonly ConsumerAdmissionBudgetSpec[];
} = {}): CadenceFreshnessAuthorityReport {
  const cwd = options.cwd ?? ROOT;
  const overrides = options.sourceOverrides;
  const violations: CadenceAuthorityViolation[] = [];

  const jobByName = new Map(CRON_JOB_DEFINITIONS.map((def) => [def.job, def]));
  const constEnv: Readonly<Record<string, unknown>> = {
    CRON_INTERVALS,
    CRON_SCHEDULE_CADENCES,
    SAFETY_SCORE_V9_PUBLICATION_REFRESH_INTERVAL_SEC,
  };

  // Read Worker-owned consumer freshness constants via AST (preserves ADR-2 script->worker boundary)
  const v9ConsumerFile = "worker/src/lib/safety-score-v9/consumer-freshness.ts";
  const v9ConsumerSource = readSourceWithOverride(cwd, v9ConsumerFile, overrides);
  const v9ConsumerMaxAgeSec = v9ConsumerSource
    ? readExportedNumericConstFromSource(v9ConsumerSource, v9ConsumerFile, "SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC", constEnv)
    : null;

  const v9CaptureFile = "worker/src/lib/safety-score-v9/input-admission.ts";
  const v9CaptureSource = readSourceWithOverride(cwd, v9CaptureFile, overrides);
  const v9StablecoinsCaptureMaxAgeSec = v9CaptureSource
    ? readExportedNumericConstFromSource(v9CaptureSource, v9CaptureFile, "SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC", constEnv)
    : null;

  if (v9ConsumerMaxAgeSec === null) {
    violations.push({
      rule: "consumer-admission-below-cadence",
      subject: "SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC",
      message: `Unable to resolve SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC from ${v9ConsumerFile}`,
    });
  }
  if (v9StablecoinsCaptureMaxAgeSec === null) {
    violations.push({
      rule: "consumer-admission-below-cadence",
      subject: "SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC",
      message: `Unable to resolve SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC from ${v9CaptureFile}`,
    });
  }

  const erc4626Model = V9_CANDIDATE_POLICY_V1.policy.semantic.exit.executionModels["erc4626-instant"];
  const supplyAttributionPolicy = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;

  const consumerBudgets: ConsumerAdmissionBudgetSpec[] = [
    {
      consumer: "STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC",
      producerJob: "sync-stablecoins",
      maxAgeSec: STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC,
    },
    {
      consumer: "DEWS_GENERATION_CONSUMER_MAX_AGE_SEC",
      producerJob: "compute-dews",
      maxAgeSec: DEWS_GENERATION_CONSUMER_MAX_AGE_SEC,
    },
    ...(v9ConsumerMaxAgeSec !== null
      ? [{
          consumer: "SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC",
          producerJob: "compute-safety-score-v9",
          maxAgeSec: v9ConsumerMaxAgeSec,
        }]
      : []),
    {
      consumer: "DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC",
      producerJob: "sync-dex-liquidity",
      maxAgeSec: DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC,
    },
    ...(v9StablecoinsCaptureMaxAgeSec !== null
      ? [{
          consumer: "SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC",
          producerJob: "prepare-safety-score-v9-input",
          consumerSchedule: "v9PublicationOffset" as CronScheduleKey,
          maxAgeSec: v9StablecoinsCaptureMaxAgeSec,
        }]
      : []),
    {
      consumer: "STATUS_YIELD_HEALTH_THRESHOLDS.supplementalMaxAgeSec",
      producerJob: "sync-yield-supplemental",
      maxAgeSec: STATUS_YIELD_HEALTH_THRESHOLDS.supplementalMaxAgeSec,
    },
    {
      consumer: "STATUS_YIELD_HEALTH_THRESHOLDS.benchmarkMaxAgeSec",
      producerJob: "fetch-tbill-rate",
      maxAgeSec: STATUS_YIELD_HEALTH_THRESHOLDS.benchmarkMaxAgeSec,
    },
    {
      consumer: "V9_CANDIDATE_POLICY_V1.exit.executionModels[erc4626-instant].sourceMaxAgeSec",
      producerJob: "sync-redemption-backstops",
      maxAgeSec: erc4626Model.sourceMaxAgeSec,
    },
    {
      consumer: "V9_CANDIDATE_POLICY_V1.exit.executionModels[erc4626-instant].priceMaxAgeSec",
      producerJob: "sync-redemption-backstops",
      maxAgeSec: erc4626Model.priceMaxAgeSec,
    },
    {
      consumer: "V9_CANDIDATE_POLICY_V1.supplyAttribution.referencePriceMaxAgeSec",
      producerJob: "prepare-safety-score-v9-input",
      consumerSchedule: "v9SupplyAttributionOffset",
      maxAgeSec: supplyAttributionPolicy.referencePriceMaxAgeSec,
      deferralMechanism: {
        file: "worker/src/lib/safety-score-v9/supply-attribution-capture.ts",
        exportedSymbol: "supplyAttributionCaptureAdmission",
      },
    },
    ...(options.extraConsumerBudgets ?? []),
  ];

  // 1. Producer-to-consumer admission invariant
  for (const spec of consumerBudgets) {
    const job = jobByName.get(spec.producerJob);
    if (!job) {
      violations.push({
        rule: "consumer-admission-below-cadence",
        subject: spec.consumer,
        message: `Unknown producer job "${spec.producerJob}"`,
      });
      continue;
    }
    const lagSec = computeSlotOffsetLagSec(job.scheduleKey, spec.consumerSchedule);
    const requiredMinSec = job.intervalSec + lagSec;
    if (spec.maxAgeSec < requiredMinSec) {
      if (spec.deferralMechanism) {
        const deferralSrc = readSourceWithOverride(cwd, spec.deferralMechanism.file, overrides);
        const verified = deferralSrc !== null
          && hasExportedSymbolInSource(deferralSrc, spec.deferralMechanism.file, spec.deferralMechanism.exportedSymbol);
        if (verified) continue;
        violations.push({
          rule: "consumer-admission-below-cadence",
          subject: spec.consumer,
          message: `${spec.consumer} (${spec.maxAgeSec}s) < producer "${spec.producerJob}" interval+lag (${requiredMinSec}s) and required deferral symbol "${spec.deferralMechanism.exportedSymbol}" is missing from ${spec.deferralMechanism.file}`,
        });
      } else {
        violations.push({
          rule: "consumer-admission-below-cadence",
          subject: spec.consumer,
          message: `${spec.consumer} (${spec.maxAgeSec}s) < producer "${spec.producerJob}" interval+lag (${requiredMinSec}s)`,
        });
      }
    }
  }

  // 2. Public endpoint & cache availability lanes vs producer cadence
  const observedTighterKeys = new Set<string>();
  const laneEntries = Object.entries(CACHE_FRESHNESS_LANES);
  for (const [laneKey, lane] of laneEntries) {
    const producerIntervalSec = CRON_INTERVALS[lane.producerJob];
    if (typeof producerIntervalSec !== "number") {
      violations.push({
        rule: "advisory-budget-unreviewed",
        subject: `CACHE_FRESHNESS_LANES.${laneKey}`,
        message: `Unknown producerJob "${lane.producerJob}"`,
      });
      continue;
    }
    const isTighter = lane.endpointMaxAgeSec < producerIntervalSec || lane.availabilityMaxAgeSec < producerIntervalSec;
    if (isTighter) {
      observedTighterKeys.add(laneKey);
      const reviewed = REVIEWED_TIGHTER_ADVISORY_BUDGETS[laneKey];
      if (!reviewed || !reviewed.reason.trim() || !reviewed.consumerAlternative.trim()) {
        violations.push({
          rule: "advisory-budget-unreviewed",
          subject: `CACHE_FRESHNESS_LANES.${laneKey}`,
          message: `Lane "${laneKey}" has tighter budget (endpoint=${lane.endpointMaxAgeSec}s, availability=${lane.availabilityMaxAgeSec}s) than producer "${lane.producerJob}" (${producerIntervalSec}s) without a reviewed REVIEWED_TIGHTER_ADVISORY_BUDGETS entry`,
        });
      }
    }
  }

  const endpointProducerMap: ReadonlyArray<[keyof typeof API_FRESHNESS_MAX_AGE_SEC, string, string]> = [
    ["stablecoins", "sync-stablecoins", "stablecoins"],
    ["stablecoinCharts", "sync-stablecoin-charts", "stablecoinCharts"],
    ["chains", "sync-stablecoins", "chains"],
    ["pegSummary", "sync-stablecoins", "pegSummary"],
    ["depegEvents", "sync-stablecoins", "depegEvents"],
    ["stressSignals", "compute-dews", "dews"],
    ["reportCards", "compute-safety-score-v9", "reportCards"],
    ["depegResolver", "compute-depeg-resolver", "depegResolver"],
    ["depegResolverReview", "compute-depeg-resolver", "depegResolverReview"],
    ["redemptionBackstops", "sync-redemption-backstops", "redemptionBackstops"],
    ["supplyHistory", "snapshot-supply", "supplyHistory"],
    ["mintBurnFlows", "sync-mint-burn", "mintBurnFlows"],
    ["mintBurnEvents", "sync-mint-burn", "mintBurnEvents"],
    ["blacklist", "sync-blacklist", "blacklist"],
    ["blacklistSummary", "sync-blacklist", "blacklistSummary"],
    ["dexLiquidity", "sync-dex-liquidity", "dexLiquidity"],
    ["yieldRankings", "sync-yield-data", "yieldData"],
    ["yieldHistory", "sync-yield-data", "yieldData"],
    ["stabilityIndex", "stability-index", "stabilityIndex"],
    ["dailyDigest", "daily-digest", "dailyDigest"],
    ["digestArchive", "daily-digest", "digestArchive"],
    ["usdsStatus", "sync-usds-status", "usdsStatus"],
    ["nonUsdShare", "snapshot-supply", "nonUsdShare"],
  ];

  for (const [apiKey, producerJob, reviewKey] of endpointProducerMap) {
    const budget = API_FRESHNESS_MAX_AGE_SEC[apiKey];
    const producerIntervalSec = CRON_INTERVALS[producerJob];
    if (typeof producerIntervalSec === "number" && budget < producerIntervalSec) {
      observedTighterKeys.add(reviewKey);
      const reviewed = REVIEWED_TIGHTER_ADVISORY_BUDGETS[reviewKey];
      if (!reviewed || !reviewed.reason.trim() || !reviewed.consumerAlternative.trim()) {
        violations.push({
          rule: "advisory-budget-unreviewed",
          subject: `API_FRESHNESS_MAX_AGE_SEC.${apiKey}`,
          message: `Endpoint "${apiKey}" budget (${budget}s) < producer "${producerJob}" interval (${producerIntervalSec}s) without a reviewed REVIEWED_TIGHTER_ADVISORY_BUDGETS entry`,
        });
      }
    }
  }

  for (const key of Object.keys(REVIEWED_TIGHTER_ADVISORY_BUDGETS)) {
    if (!observedTighterKeys.has(key)) {
      violations.push({
        rule: "advisory-budget-unreviewed",
        subject: `REVIEWED_TIGHTER_ADVISORY_BUDGETS.${key}`,
        message: `Stale reviewed tighter-budget entry "${key}" is no longer tighter than its producer cadence`,
      });
    }
  }

  // 3. Closure-aware FX / metal feed invariant
  const fxStateFile = "worker/src/lib/fx-rate-state.ts";
  const fxStateSource = readSourceWithOverride(cwd, fxStateFile, overrides);
  const hasBuildFxCacheStatus = fxStateSource !== null
    && hasExportedSymbolInSource(fxStateSource, fxStateFile, "buildFxCacheStatus");
  if (CACHE_FRESHNESS_LANES.fxRates.endpointMaxAgeSec < WEEKEND_CLOSURE_MIN_SEC && !hasBuildFxCacheStatus) {
    violations.push({
      rule: "closure-aware-invariant",
      subject: "CACHE_FRESHNESS_LANES.fxRates",
      message: `fxRates budget (${CACHE_FRESHNESS_LANES.fxRates.endpointMaxAgeSec}s) < 72h weekend closure and buildFxCacheStatus is missing from ${fxStateFile}`,
    });
  }
  const metalPriceMaxAgeSec = V9_CANDIDATE_POLICY_V1.policy.semantic.exit.physicalToUsd.metalPriceMaxAgeSec;
  if (metalPriceMaxAgeSec < WEEKEND_CLOSURE_MIN_SEC && Object.keys(REFERENCE_CLOSURE_HOLD_BANDS_BPS).length === 0) {
    violations.push({
      rule: "closure-aware-invariant",
      subject: "V9_CANDIDATE_POLICY_V1.exit.physicalToUsd.metalPriceMaxAgeSec",
      message: `metalPriceMaxAgeSec (${metalPriceMaxAgeSec}s) < 72h weekend closure without REFERENCE_CLOSURE_HOLD_BANDS_BPS`,
    });
  }
  if (erc4626Model.priceMaxAgeSec < WEEKEND_CLOSURE_MIN_SEC && typeof resolveExitExecutionPriceLegBudget !== "function") {
    violations.push({
      rule: "closure-aware-invariant",
      subject: "V9_CANDIDATE_POLICY_V1.exit.executionModels[erc4626-instant].priceMaxAgeSec",
      message: `erc4626-instant priceMaxAgeSec (${erc4626Model.priceMaxAgeSec}s) < 72h weekend closure without resolveExitExecutionPriceLegBudget`,
    });
  }

  // 4. Pure numeric sub-cadence nativeUsdFeed review check (no AST scanning of V9-pinned files)
  const exitReviewsFile = "shared/data/safety-score-v9/exit-execution-model-reviews-v1.json";
  const exitReviewsRaw = readSourceWithOverride(cwd, exitReviewsFile, overrides);
  const redemptionCadenceSec = CRON_INTERVALS["sync-redemption-backstops"] ?? 14_400;
  if (exitReviewsRaw) {
    const parsed = JSON.parse(exitReviewsRaw) as {
      reviews?: Array<{
        identity?: { assetId?: string };
        producer?: {
          externalShareToken?: {
            nativeUsdFeed?: { maxAgeSec?: number; clockScope?: string };
          };
        };
      }>;
    };
    for (const review of parsed.reviews ?? []) {
      const feed = review.producer?.externalShareToken?.nativeUsdFeed;
      if (!feed || typeof feed.maxAgeSec !== "number") continue;
      if (feed.maxAgeSec >= redemptionCadenceSec) continue;
      const assetId = review.identity?.assetId ?? "unknown";
      const reviewedCapture = REVIEWED_CAPTURE_CLOCK_FEEDS[assetId];
      if (feed.clockScope === "capture") continue;
      if (!reviewedCapture || reviewedCapture.maxAgeSec !== feed.maxAgeSec) {
        violations.push({
          rule: "sub-cadence-native-usd-feed",
          subject: `${exitReviewsFile}:${assetId}`,
          message: `nativeUsdFeed.maxAgeSec (${feed.maxAgeSec}s) < sync-redemption-backstops cadence (${redemptionCadenceSec}s) without clockScope:"capture" or REVIEWED_CAPTURE_CLOCK_FEEDS entry`,
        });
      }
    }
  }

  return {
    failed: violations.length > 0,
    checkedConsumers: consumerBudgets.length,
    checkedLanes: laneEntries.length,
    violations,
  };
}

export function printCadenceFreshnessReports(
  authority: CadenceFreshnessAuthorityReport,
): number {
  if (authority.failed) {
    console.error("Cadence & freshness-budget authority check failed:");
    for (const violation of authority.violations) {
      console.error(`  [${violation.rule}] ${violation.subject}: ${violation.message}`);
    }
    return 1;
  }
  console.log(
    `Cadence & freshness-budget authority: OK (${authority.checkedConsumers} consumer budgets, ${authority.checkedLanes} cache lanes verified).`,
  );
  return 0;
}

export function runCronTopologyPreflight(): boolean {
  syncWranglerCronTriggers(ROOT, true);
  const wranglerToml = readFileSync(join(ROOT, "worker/wrangler.toml"), "utf-8");
  const heavyToml = readFileSync(join(ROOT, "worker/wrangler.heavy.toml"), "utf-8");
  const report = evaluateCronScheduleSync({
    wranglerCronTriggers: {
      public: parseWranglerCronTriggers(wranglerToml),
      heavy: parseWranglerCronTriggers(heavyToml),
    },
  });
  printCronScheduleSyncReport(report);
  const authority = evaluateCadenceFreshnessAuthority({ cwd: ROOT });
  const freshnessExit = printCadenceFreshnessReports(authority);
  return !report.failed && freshnessExit === 0;
}

if (isMainModule()) {
  try {
    if (!runCronTopologyPreflight()) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
