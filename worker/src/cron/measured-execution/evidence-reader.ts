import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import {
  DEX_MEASURED_FRESHNESS_MAX_SEC,
  DexMeasuredExecutionProfileSchema,
  DexMeasuredExecutionTargetSchema,
  getDexMeasuredExecutionFreshnessMaxSec,
  type DexMeasuredExecutionObservationHistory,
  type DexMeasuredExecutionProfile,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { parseJson } from "../../lib/json-parse";
import { logWorkerEvent } from "../../lib/structured-log";
import { DEX_MEASURED_QUOTE_SURFACE, DEX_MEASURED_TARGET_SURFACE, hashMeasuredTargetIds, latestPublishedGeneration,
  latestPublishedGenerationAtOrBefore,
  loadSupersededQuoteGenerationIds, parsePersistedJson, type MeasuredQuoteGenerationDependency, type SurfaceGenerationRow } from "./generation-store";
import { summarizeDexMeasuredExecutionHistory, type DexMeasuredExecutionHistoryCycle } from "./history";
import {
  DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE, getCurveFiatMarketAssetId, hasQuotedCurveFiatMarketValuation,
} from "./valuation-admission";
// This generation-level query must cover the longest adapter-specific freshness
// window; row admission below still applies the exact per-adapter bound.
const DEX_MEASURED_HISTORY_LOOKBACK_MAX_SEC = DEX_MEASURED_FRESHNESS_MAX_SEC;
/** Preserve the full window while keeping proof-heavy history rows below the scoring graph's heap peak. */
const DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE = 16;
/** Bound raw target/profile JSON beside the assembled DEX pool graph. */
export const DEX_MEASURED_CURRENT_EVIDENCE_PAGE_SIZE = 32;
export function getDexMeasuredHistoryFreshnessSec(): number {
  return getDexMeasuredExecutionFreshnessMaxSec();
}

interface QuoteRow {
  generation_id: string;
  target_generation_id: string;
  target_id: string;
  status: "measured" | "failed";
  failure_reason: string | null;
  quote_profile_json: string | null;
}

interface HistoricalQuoteRow extends QuoteRow {
  quote_published_at: number;
  target_json: string;
}

interface SparseCurrentQuoteWithTargetRow {
  target_id: string;
  target_json: string;
  /** Compatibility alias retained by test/read adapters built for dense generations. */
  generation_id?: string | null;
  quote_generation_id: string | null;
  target_generation_id: string | null;
  status: "measured" | "failed" | null;
  failure_reason: string | null;
  quote_profile_json: string | null;
}

interface QuoteGenerationSummaryRow {
  row_count: number;
  min_target_generation_id: string | null;
  max_target_generation_id: string | null;
}

interface DexMeasuredQuoteEvidenceEntry {
  quotedTarget: DexMeasuredExecutionTarget;
  status: "measured" | "failed";
  failureReason: string | null;
  profile: DexMeasuredExecutionProfile | null;
  /** Scoring-only lazy form; validated once on read and materialized per consumer target. */
  deferredProfileJson?: string;
  quoteGenerationId: string;
  targetGenerationId: string;
  resolution: "latest" | "last-known-good";
  latestFailureReason: string | null;
  observationHistory?: DexMeasuredExecutionObservationHistory;
}

export interface LoadedDexMeasuredQuoteEvidence {
  quoteGenerationId: string;
  targetGenerationId: string;
  publishedAt: number;
  byTargetId: Map<string, DexMeasuredQuoteEvidenceEntry>;
  /**
   * Per-coin (`stablecoinId -> (canonicalPoolKey -> failureReason)`) deterministic
   * failures from in-window superseded quote generations whose pool had no strictly
   * newer measured quote (e.g. target omitted or operationally failed in the latest cohort).
   */
  historicalDeterministicFailuresByStablecoin?: Map<string, Map<string, string>>;
}

const OPERATIONAL_DEX_MEASURED_FAILURE_REASONS = new Set([
  "admission-coin-group-oversized",
  "block-number-unavailable",
  "budget-deferred",
  "chain-circuit-open",
  DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE,
  "dependency-code-unavailable",
  "block-header-unavailable",
  "block-timestamp-unavailable",
  "factory-code-unavailable",
  "ng-kill-probe-unavailable",
  "pool-manager-code-unavailable",
  "pool-state-rpc-unavailable",
  "quote-call-budget-exhausted",
  "quoter-rpc-unavailable",
  "quoter-code-unavailable",
  "registry-code-unavailable",
  "request-budget-exhausted",
  "rpc-failure",
  "runtime-code-unavailable",
  "runtime-binding-unavailable",
  "runtime-deadline-exceeded",
  "state-view-code-unavailable",
]);

export function isOperationalDexMeasuredFailure(reason: string | null | undefined): boolean {
  return reason != null && OPERATIONAL_DEX_MEASURED_FAILURE_REASONS.has(reason);
}

export function materializeDexMeasuredQuoteProfile(
  entry: DexMeasuredQuoteEvidenceEntry,
): DexMeasuredExecutionProfile | null {
  if (entry.profile) return entry.profile;
  if (!entry.deferredProfileJson) return null;
  return DexMeasuredExecutionProfileSchema.parse(
    parsePersistedJson(entry.deferredProfileJson, "DEX measured deferred profile JSON"),
  );
}

/**
 * A historical quote row is reusable only when its target parses back to the same
 * identity and its terminal state is internally consistent: measured rows carry a
 * profile bound to the same target and quote generation, failed rows carry a reason.
 */
function isCoherentHistoricalQuoteRow(
  row: QuoteRow,
  target: DexMeasuredExecutionTarget,
  profile: DexMeasuredExecutionProfile | null,
): boolean {
  if (target.targetId !== row.target_id) return false;
  if (row.status === "measured") {
    return (
      profile != null &&
      row.failure_reason == null &&
      profile.targetId === row.target_id &&
      profile.targetGenerationId === row.target_generation_id &&
      profile.quoteGenerationId === row.generation_id
    );
  }
  return profile == null && Boolean(row.failure_reason?.trim());
}

function validateEvmMeasuredQuoteRow(
  row: SparseCurrentQuoteWithTargetRow,
  input: {
    label: string;
    quoteGenerationId: string;
    targetGenerationId: string;
    deferProfiles?: boolean;
  },
): {
  entry: Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">;
  omitted: boolean;
} {
  const quotedTarget = DexMeasuredExecutionTargetSchema.parse(
    parsePersistedJson(row.target_json, `${input.label} measured target JSON`),
  );
  if (quotedTarget.targetId !== row.target_id) {
    throw new Error(`${input.label} measured quote ${row.target_id} has a mismatched target row`);
  }
  const quoteGenerationId = row.quote_generation_id ?? row.generation_id ?? null;
  if (quoteGenerationId == null) {
    return {
      entry: {
        quotedTarget,
        status: "failed",
        failureReason: "budget-deferred",
        profile: null,
      },
      omitted: true,
    };
  }
  const profile = row.quote_profile_json
    ? DexMeasuredExecutionProfileSchema.parse(
        parsePersistedJson(row.quote_profile_json, `${input.label} measured profile JSON`),
      )
    : null;
  if (
    (row.status === "measured" &&
      (row.target_generation_id !== input.targetGenerationId ||
        profile == null ||
        row.failure_reason != null ||
        profile.targetId !== row.target_id ||
        profile.targetGenerationId !== input.targetGenerationId ||
        profile.quoteGenerationId !== input.quoteGenerationId)) ||
    (row.status === "failed" &&
      (row.target_generation_id !== input.targetGenerationId || profile != null || !row.failure_reason?.trim())) ||
    row.status == null
  ) {
    throw new Error(`${input.label} measured quote row ${row.target_id} has a torn terminal identity`);
  }
  return {
    entry: {
      quotedTarget,
      status: row.status,
      failureReason: row.failure_reason,
      profile: input.deferProfiles ? null : profile,
      ...(input.deferProfiles && row.quote_profile_json
        ? { deferredProfileJson: row.quote_profile_json }
        : {}),
    },
    omitted: false,
  };
}

async function loadCurrentEvmMeasuredQuoteEvidence(input: {
  db: D1Database;
  quoteSurface: string;
  targetSurface: string;
  label: string;
  deferProfiles?: boolean;
  targetIds?: readonly string[];
  publishedAtCeilingSec?: number;
  signal?: AbortSignal;
}): Promise<{
  quoteGenerationId: string;
  targetGenerationId: string;
  publishedAt: number;
  byTargetId: Map<string, Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">>;
} | null> {
  const generation = input.publishedAtCeilingSec === undefined
    ? await latestPublishedGeneration(input.db, input.quoteSurface, input.signal)
    : await latestPublishedGenerationAtOrBefore(
        input.db,
        input.quoteSurface,
        input.publishedAtCeilingSec,
        input.signal,
      );
  if (!generation) return null;
  const summary = await runWithOverloadRetry(
    () =>
      input.db
        .prepare(
          `SELECT COUNT(*) AS row_count,
                  MIN(target_generation_id) AS min_target_generation_id,
                  MAX(target_generation_id) AS max_target_generation_id
           FROM dex_measured_execution_quotes
           WHERE generation_id = ?`,
        )
        .bind(generation.generation_id)
        .first<QuoteGenerationSummaryRow>(),
    3,
    input.signal,
  );
  const rowCount = Number(summary?.row_count ?? -1);
  if (
    rowCount < 0 ||
    (generation.expected_rows != null && generation.expected_rows !== rowCount) ||
    (generation.published_rows != null && generation.published_rows !== rowCount)
  ) {
    throw new Error(`Published ${input.label} measured quote generation ${generation.generation_id} is incomplete`);
  }
  const dependency = generation.dependency_snapshot_json
    ? (parsePersistedJson(
        generation.dependency_snapshot_json,
        `${input.label} measured dependency JSON`,
      ) as MeasuredQuoteGenerationDependency)
    : {};
  const targetGenerationId = summary?.min_target_generation_id ?? dependency.targetGenerationId;
  if (
    !targetGenerationId ||
    (rowCount > 0 && summary?.min_target_generation_id !== summary?.max_target_generation_id) ||
    (rowCount > 0 && summary?.min_target_generation_id !== targetGenerationId) ||
    dependency.targetGenerationId !== targetGenerationId
  ) {
    throw new Error(
      `Published ${input.label} measured quote generation ${generation.generation_id} has a torn target dependency`,
    );
  }
  const targetGeneration = await input.db
    .prepare(
      `SELECT generation_id, state, started_at, published_at, expected_rows, published_rows, dependency_snapshot_json
       FROM surface_publication_generations
       WHERE surface = ? AND generation_id = ? AND state IN ('published', 'superseded')`,
    )
    .bind(input.targetSurface, targetGenerationId)
    .first<SurfaceGenerationRow>();
  if (!targetGeneration) {
    throw new Error(`${input.label} measured target generation ${targetGenerationId} was not published`);
  }
  const targetCount = dependency.targetCount ?? targetGeneration.expected_rows ?? rowCount;
  const persistedOutcomeCount = dependency.persistedOutcomeCount ?? rowCount;
  const omittedBudgetDeferredCount = dependency.omittedBudgetDeferredCount ?? 0;
  const sparseTargetDigest = dependency.targetIdsSha256?.trim().toLowerCase() ?? null;
  if (
    !Number.isInteger(targetCount) || targetCount <= 0 ||
    !Number.isInteger(persistedOutcomeCount) || persistedOutcomeCount < 0 ||
    !Number.isInteger(omittedBudgetDeferredCount) || omittedBudgetDeferredCount < 0 ||
    persistedOutcomeCount !== rowCount ||
    persistedOutcomeCount + omittedBudgetDeferredCount !== targetCount ||
    (omittedBudgetDeferredCount > 0 && !/^[0-9a-f]{64}$/.test(sparseTargetDigest ?? "")) ||
    (targetGeneration.expected_rows != null && targetGeneration.expected_rows !== targetCount) ||
    (targetGeneration.published_rows != null && targetGeneration.published_rows !== targetCount)
  ) {
    throw new Error(`${input.label} measured quote generation ${generation.generation_id} has incomplete targets`);
  }

  const byTargetId = new Map<string, Pick<DexMeasuredQuoteEvidenceEntry, "quotedTarget" | "status" | "failureReason" | "profile" | "deferredProfileJson">>();
  if (input.targetIds) {
    const allTargetResult = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            `SELECT target_id
             FROM dex_measured_execution_targets
             WHERE generation_id = ?
             ORDER BY target_id`,
          )
          .bind(targetGenerationId)
          .all<{ target_id: string }>(),
      3,
      input.signal,
    );
    const allTargetIds = (allTargetResult.results ?? []).map((row) => row.target_id);
    const allTargetIdsSha256 = await hashMeasuredTargetIds(allTargetIds);
    if (
      allTargetIds.length !== targetCount ||
      (sparseTargetDigest != null && sparseTargetDigest !== allTargetIdsSha256)
    ) {
      throw new Error(`Published ${input.label} measured quote generation ${generation.generation_id} is incomplete`);
    }

    const available = new Set(allTargetIds);
    const selectedTargetIds = [...new Set(input.targetIds)].filter((targetId) => available.has(targetId));
    for (let offset = 0; offset < selectedTargetIds.length; offset += DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE) {
      const targetIdBatch = selectedTargetIds.slice(offset, offset + DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE);
      const selectedResult: { results?: SparseCurrentQuoteWithTargetRow[] } = await runWithOverloadRetry(
        () =>
          input.db
            .prepare(
              `/* JOIN dex_measured_execution_targets: selected score-facing evidence scan */
               SELECT t.target_id, t.target_json,
                      q.generation_id AS quote_generation_id, q.target_generation_id,
                      q.status, q.failure_reason, q.quote_profile_json
               FROM dex_measured_execution_targets t
               LEFT JOIN dex_measured_execution_quotes q
                 ON q.generation_id = ?
                AND q.target_generation_id = t.generation_id
                AND q.target_id = t.target_id
               WHERE t.generation_id = ?
                 AND t.target_id IN (SELECT value FROM json_each(?))
               ORDER BY t.target_id`,
            )
            .bind(generation.generation_id, targetGenerationId, JSON.stringify(targetIdBatch))
            .all<SparseCurrentQuoteWithTargetRow>(),
        3,
        input.signal,
      );
      for (const row of selectedResult.results ?? []) {
        const validated = validateEvmMeasuredQuoteRow(row, {
          label: input.label,
          quoteGenerationId: generation.generation_id,
          targetGenerationId,
          deferProfiles: input.deferProfiles,
        });
        byTargetId.set(row.target_id, validated.entry);
      }
    }
    if (byTargetId.size !== selectedTargetIds.length) {
      throw new Error(`Published ${input.label} measured quote generation ${generation.generation_id} is incomplete`);
    }
    return {
      quoteGenerationId: generation.generation_id,
      targetGenerationId,
      publishedAt: generation.published_at ?? generation.started_at,
      byTargetId,
    };
  }
  const targetIds: string[] = [];
  let persistedRowsSeen = 0;
  let omittedRowsSeen = 0;
  let afterTargetId = "";
  while (byTargetId.size < targetCount) {
    const pageResult = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            `/* JOIN dex_measured_execution_targets: sparse target-first evidence scan */
             SELECT t.target_id, t.target_json,
                    q.generation_id AS quote_generation_id, q.target_generation_id,
                    q.status, q.failure_reason, q.quote_profile_json
             FROM dex_measured_execution_targets t
             LEFT JOIN dex_measured_execution_quotes q
               ON q.generation_id = ?
              AND q.target_generation_id = t.generation_id
              AND q.target_id = t.target_id
             WHERE t.generation_id = ? AND t.target_id > ?
             ORDER BY t.target_id
             LIMIT ?`,
          )
          .bind(
            generation.generation_id,
            targetGenerationId,
            afterTargetId,
            DEX_MEASURED_CURRENT_EVIDENCE_PAGE_SIZE,
          )
          .all<SparseCurrentQuoteWithTargetRow>(),
      3,
      input.signal,
    );
    const page: Array<SparseCurrentQuoteWithTargetRow | undefined> = pageResult.results ?? [];
    if (page.length === 0) break;
    for (let rowIndex = 0; rowIndex < page.length; rowIndex++) {
      const row = page[rowIndex];
      page[rowIndex] = undefined;
      if (!row) continue;
      if (row.target_id <= afterTargetId || byTargetId.has(row.target_id)) {
        throw new Error(`${input.label} measured quote evidence pagination did not advance`);
      }
      targetIds.push(row.target_id);
      const validated = validateEvmMeasuredQuoteRow(row, {
        label: input.label,
        quoteGenerationId: generation.generation_id,
        targetGenerationId,
        deferProfiles: input.deferProfiles,
      });
      if (validated.omitted) omittedRowsSeen++;
      else persistedRowsSeen++;
      byTargetId.set(row.target_id, validated.entry);
      afterTargetId = row.target_id;
    }
    page.length = 0;
  }
  const targetIdsSha256 = await hashMeasuredTargetIds(targetIds);
  if (
    byTargetId.size !== targetCount ||
    persistedRowsSeen !== persistedOutcomeCount ||
    omittedRowsSeen !== omittedBudgetDeferredCount ||
    (sparseTargetDigest != null && sparseTargetDigest !== targetIdsSha256)
  ) {
    throw new Error(`Published ${input.label} measured quote generation ${generation.generation_id} is incomplete`);
  }
  return {
    quoteGenerationId: generation.generation_id,
    targetGenerationId,
    publishedAt: generation.published_at ?? generation.started_at,
    byTargetId,
  };
}

/**
 * Newest measured quote evidence a consumer may read.
 *
 * `assessmentAtSec` ages original source clocks and producer-cycle history.
 * `publishedAtCeilingSec` independently limits which published cohort is read;
 * neither the selected cohort's publication nor a later read renews source age.
 */
export async function loadLatestPublishedDexMeasuredQuoteEvidence(
  db: D1Database,
  assessmentAtSec: number,
  signal?: AbortSignal,
  options: {
    deferProfiles?: boolean;
    targetIds?: readonly string[];
    publishedAtCeilingSec?: number;
    getClosedSessionStartSec?: (target: DexMeasuredExecutionTarget) => number | null;
  } = {},
): Promise<LoadedDexMeasuredQuoteEvidence | null> {
  const currentEvidence = await loadCurrentEvmMeasuredQuoteEvidence({
    db,
    quoteSurface: DEX_MEASURED_QUOTE_SURFACE,
    targetSurface: DEX_MEASURED_TARGET_SURFACE,
    label: "DEX",
    deferProfiles: options.deferProfiles,
    targetIds: options.targetIds,
    ...(options.publishedAtCeilingSec === undefined
      ? {}
      : { publishedAtCeilingSec: options.publishedAtCeilingSec }),
    signal,
  });
  if (!currentEvidence) return null;
  const {
    quoteGenerationId,
    targetGenerationId,
    publishedAt: latestPublishedAt,
  } = currentEvidence;
  const byTargetId = new Map<string, DexMeasuredQuoteEvidenceEntry>();
  const historyCyclesByTargetId = new Map<string, DexMeasuredExecutionHistoryCycle[]>();
  const currentProfileJsonByTargetId = new Map<string, string>();
  const historyFinalizedTargetIds = new Set<string>();
  type PoolRecency = { publishedAt: number; current: boolean; generationId: string };
  const isStrictlyNewer = (left: PoolRecency, right: PoolRecency) =>
    left.publishedAt !== right.publishedAt
      ? left.publishedAt > right.publishedAt
      : left.current !== right.current
        ? left.current
        : left.generationId > right.generationId;
  const newestMeasuredByPool = new Map<string, PoolRecency>();
  const newestDeterministicFailureByPool = new Map<
    string,
    PoolRecency & { stablecoinId: string; poolKey: string; reason: string }
  >();
  const recordMeasuredRecency = (target: DexMeasuredExecutionTarget, recency: PoolRecency) => {
    const scopedKey = `${target.stablecoinId}:${canonicalExitRouteScopedKey(target.chain, target.poolId)}`;
    const prior = newestMeasuredByPool.get(scopedKey);
    if (!prior || isStrictlyNewer(recency, prior)) newestMeasuredByPool.set(scopedKey, recency);
  };
  for (const [targetId, current] of currentEvidence.byTargetId) {
    const entry = {
      ...current,
      quoteGenerationId,
      targetGenerationId,
      resolution: "latest",
      latestFailureReason: current.failureReason,
    } as const;
    byTargetId.set(targetId, entry);
    if (current.status === "measured") {
      recordMeasuredRecency(current.quotedTarget, {
        publishedAt: latestPublishedAt,
        current: true,
        generationId: quoteGenerationId,
      });
    }
    if (current.deferredProfileJson) {
      currentProfileJsonByTargetId.set(targetId, current.deferredProfileJson);
    }
    historyCyclesByTargetId.set(targetId, [
      {
        generationId: quoteGenerationId,
        publishedAt: latestPublishedAt,
        targetCapturedAt: current.quotedTarget.capturedAt,
        status: current.status,
        operationalFailure:
          current.status === "failed" && isOperationalDexMeasuredFailure(current.failureReason),
        profile: current.profile && hasQuotedCurveFiatMarketValuation(current.quotedTarget, current.profile)
          ? current.profile : null,
      },
    ]);
  }
  currentEvidence.byTargetId.clear();
  const populateCurrentHistoryProfile = (targetId: string) => {
    const profileJson = currentProfileJsonByTargetId.get(targetId);
    if (!profileJson) return;
    const cycles = historyCyclesByTargetId.get(targetId);
    const currentCycle = cycles?.find((cycle) => cycle.generationId === quoteGenerationId);
    const current = byTargetId.get(targetId);
    if (currentCycle?.status === "measured" && currentCycle.profile === null && current) {
      const profile = DexMeasuredExecutionProfileSchema.parse(
        parsePersistedJson(profileJson, "DEX measured deferred history profile JSON"),
      );
      if (hasQuotedCurveFiatMarketValuation(current.quotedTarget, profile)) currentCycle.profile = profile;
    }
    currentProfileJsonByTargetId.delete(targetId);
  };

  // Operational misses leave older eligible quotes at their original source clocks.
  // Reuse the newest still-fresh measured row for that exact target identity;
  // consumer validation below retains the original quote clock and snapshot.
  try {
    const historyGenerationIds = await loadSupersededQuoteGenerationIds({
      db,
      quoteSurface: DEX_MEASURED_QUOTE_SURFACE,
      publishedAtFloor: assessmentAtSec - DEX_MEASURED_HISTORY_LOOKBACK_MAX_SEC,
      ...(options.publishedAtCeilingSec === undefined
        ? {}
        : { publishedAtCeiling: options.publishedAtCeilingSec }),
      signal,
    });
    if (historyGenerationIds.length > 0) {
      const historyGenerationIdsJson = JSON.stringify(historyGenerationIds);
      const historicalTargetResult = await runWithOverloadRetry(
        () =>
          db
            .prepare(
              `SELECT DISTINCT target_id
         FROM dex_measured_execution_quotes
         WHERE generation_id IN (SELECT value FROM json_each(?))
         ORDER BY target_id`,
            )
            .bind(historyGenerationIdsJson)
            .all<{ target_id: string }>(),
        3,
        signal,
      );
      const historicalTargetIds = (historicalTargetResult.results ?? [])
        .map((row) => row.target_id)
        .filter((targetId) => options.targetIds == null || byTargetId.has(targetId));
      for (let offset = 0; offset < historicalTargetIds.length; offset += DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE) {
        const targetIdBatch = historicalTargetIds.slice(offset, offset + DEX_MEASURED_HISTORY_TARGET_BATCH_SIZE);
        const lkgBlockedTargetIds = new Set<string>();
        const historicalResult = await runWithOverloadRetry(
          () =>
            db
              .prepare(
                `SELECT q.generation_id, q.target_generation_id, q.target_id, q.status, q.failure_reason,
                  q.quote_profile_json, g.published_at AS quote_published_at, t.target_json
           FROM dex_measured_execution_quotes q
           JOIN surface_publication_generations g ON g.surface = ? AND g.generation_id = q.generation_id
           JOIN dex_measured_execution_targets t
             ON t.generation_id = q.target_generation_id AND t.target_id = q.target_id
           WHERE q.generation_id IN (SELECT value FROM json_each(?))
             AND q.target_id IN (SELECT value FROM json_each(?))
           ORDER BY q.target_id, g.published_at DESC, q.generation_id DESC`,
              )
              .bind(
                DEX_MEASURED_QUOTE_SURFACE,
                historyGenerationIdsJson,
                JSON.stringify(targetIdBatch),
              )
              .all<HistoricalQuoteRow>(),
          3,
          signal,
        );
        const historicalRows: Array<HistoricalQuoteRow | undefined> = historicalResult.results ?? [];
        for (let rowIndex = 0; rowIndex < historicalRows.length; rowIndex++) {
          const row = historicalRows[rowIndex];
          historicalRows[rowIndex] = undefined;
          if (!row) continue;
          const currentTarget = byTargetId.get(row.target_id)?.quotedTarget;
          if (
            currentTarget &&
            assessmentAtSec - row.quote_published_at >
              getDexMeasuredHistoryFreshnessSec()
          ) {
            continue;
          }
          const recordCycle = (cycle: DexMeasuredExecutionHistoryCycle) => {
            const cycles = historyCyclesByTargetId.get(row.target_id) ?? [];
            cycles.push(cycle);
            historyCyclesByTargetId.set(row.target_id, cycles);
          };
          const recordIntegrityBarrier = () => {
            recordCycle({
              generationId: row.generation_id,
              publishedAt: row.quote_published_at,
              status: "failed",
              operationalFailure: false,
              profile: null,
            });
            lkgBlockedTargetIds.add(row.target_id);
          };
          const targetJson = parseJson(row.target_json, { onFailure: () => undefined });
          const profileJson = row.quote_profile_json
            ? parseJson(row.quote_profile_json, { onFailure: () => undefined })
            : null;
          if (!targetJson.ok || (row.quote_profile_json != null && !profileJson?.ok)) {
            recordIntegrityBarrier();
            continue;
          }
          const targetResult = DexMeasuredExecutionTargetSchema.safeParse(targetJson.value);
          const profileResult = profileJson?.ok
            ? DexMeasuredExecutionProfileSchema.safeParse(profileJson.value)
            : null;
          const profile = profileResult?.success ? profileResult.data : null;
          const quotedTarget = targetResult.success ? targetResult.data : null;
          if (quotedTarget === null || !isCoherentHistoricalQuoteRow(row, quotedTarget, profile)) {
            recordIntegrityBarrier();
            continue;
          }
          const admittedProfile = profile && hasQuotedCurveFiatMarketValuation(quotedTarget, profile) ? profile : null;
          recordCycle({
            generationId: row.generation_id,
            publishedAt: row.quote_published_at,
            targetCapturedAt: quotedTarget.capturedAt,
            status: row.status,
            operationalFailure: row.status === "failed" && isOperationalDexMeasuredFailure(row.failure_reason),
            profile: admittedProfile,
          });
          if (row.status === "measured" && admittedProfile !== null) {
            recordMeasuredRecency(quotedTarget, {
              publishedAt: row.quote_published_at,
              current: false,
              generationId: row.generation_id,
            });
          }
          if (row.status === "failed" && !isOperationalDexMeasuredFailure(row.failure_reason)) {
            lkgBlockedTargetIds.add(row.target_id);
            if (
              row.quote_published_at <= assessmentAtSec &&
              assessmentAtSec - row.quote_published_at <= getDexMeasuredHistoryFreshnessSec()
            ) {
              const poolKey = canonicalExitRouteScopedKey(quotedTarget.chain, quotedTarget.poolId);
              const scopedKey = `${quotedTarget.stablecoinId}:${poolKey}`;
              const recency: PoolRecency = {
                publishedAt: row.quote_published_at,
                current: false,
                generationId: row.generation_id,
              };
              const prior = newestDeterministicFailureByPool.get(scopedKey);
              if (!prior || isStrictlyNewer(recency, prior)) {
                newestDeterministicFailureByPool.set(scopedKey, {
                  ...recency,
                  stablecoinId: quotedTarget.stablecoinId,
                  poolKey,
                  reason: row.failure_reason?.trim() || "quote-failed",
                });
              }
            }
          }

          const latest = byTargetId.get(row.target_id);
          if (
            row.status !== "measured" ||
            admittedProfile === null ||
            (getCurveFiatMarketAssetId(quotedTarget) != null &&
              (assessmentAtSec - admittedProfile.quotedAt > getDexMeasuredHistoryFreshnessSec() ||
                admittedProfile.quotedAt > assessmentAtSec + 60)) ||
            lkgBlockedTargetIds.has(row.target_id) ||
            latest?.resolution === "last-known-good" ||
            (latest != null && (latest.status === "measured" || !isOperationalDexMeasuredFailure(latest.failureReason)))
          ) {
            continue;
          }
          byTargetId.set(row.target_id, {
            quotedTarget,
            status: "measured",
            failureReason: null,
            profile: options.deferProfiles ? null : admittedProfile,
            ...(options.deferProfiles && row.quote_profile_json
              ? { deferredProfileJson: row.quote_profile_json }
              : {}),
            quoteGenerationId: row.generation_id,
            targetGenerationId: row.target_generation_id,
            resolution: "last-known-good",
            latestFailureReason: latest?.failureReason ?? "quote-missing",
          });
        }
        historicalRows.length = 0;
        for (const targetId of targetIdBatch) {
          populateCurrentHistoryProfile(targetId);
          const entry = byTargetId.get(targetId);
          const profile = entry ? materializeDexMeasuredQuoteProfile(entry) : null;
          if (entry?.status === "measured" && profile !== null) {
            const closedSessionStartSec = options.getClosedSessionStartSec?.(entry.quotedTarget) ?? null;
            const observationHistory = summarizeDexMeasuredExecutionHistory({
              cycles: historyCyclesByTargetId.get(targetId) ?? [],
              nowSec: assessmentAtSec,
              freshnessMaxSec: getDexMeasuredHistoryFreshnessSec(),
              ...(closedSessionStartSec != null ? { minTargetCapturedAtSec: closedSessionStartSec } : {}),
            });
            if (observationHistory) {
              byTargetId.set(targetId, { ...entry, observationHistory });
            }
          }
          historyCyclesByTargetId.delete(targetId);
          historyFinalizedTargetIds.add(targetId);
        }
      }
    }
  } catch (error) {
    // Current-generation evidence remains usable if the optional LKG read fails.
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "measured_execution.lkg_enrichment_failed",
      job: "sync-dex-liquidity",
      message: "Could not enrich current DEX measured evidence with last-known-good history",
      error,
    });
  }

  for (const [targetId, entry] of byTargetId) {
    if (historyFinalizedTargetIds.has(targetId)) continue;
    populateCurrentHistoryProfile(targetId);
    const profile = materializeDexMeasuredQuoteProfile(entry);
    if (entry.status !== "measured" || profile === null) {
      historyCyclesByTargetId.delete(targetId);
      continue;
    }
    const closedSessionStartSec = options.getClosedSessionStartSec?.(entry.quotedTarget) ?? null;
    const observationHistory = summarizeDexMeasuredExecutionHistory({
      cycles: historyCyclesByTargetId.get(targetId) ?? [],
      nowSec: assessmentAtSec,
      freshnessMaxSec: getDexMeasuredHistoryFreshnessSec(),
      ...(closedSessionStartSec != null ? { minTargetCapturedAtSec: closedSessionStartSec } : {}),
    });
    if (observationHistory) {
      byTargetId.set(targetId, { ...entry, observationHistory });
    }
    historyCyclesByTargetId.delete(targetId);
  }

  const historicalDeterministicFailuresByStablecoin = new Map<string, Map<string, string>>();
  for (const [scopedKey, failure] of newestDeterministicFailureByPool) {
    const measured = newestMeasuredByPool.get(scopedKey);
    if (measured && isStrictlyNewer(measured, failure)) continue;
    const byPool = historicalDeterministicFailuresByStablecoin.get(failure.stablecoinId) ?? new Map<string, string>();
    byPool.set(failure.poolKey, failure.reason);
    historicalDeterministicFailuresByStablecoin.set(failure.stablecoinId, byPool);
  }

  return {
    quoteGenerationId,
    targetGenerationId,
    publishedAt: latestPublishedAt,
    byTargetId,
    ...(historicalDeterministicFailuresByStablecoin.size > 0
      ? { historicalDeterministicFailuresByStablecoin }
      : {}),
  };
}
