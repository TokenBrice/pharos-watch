import { readRecord } from "@shared/lib/type-guards";
import { z } from "zod";

import {
  DexExitEvidenceKindSchema,
  DexExitRouteObservationsSchema,
  ExitRouteObservationCoverageSchema,
  MAX_DEX_EXIT_ROUTE_OBSERVATIONS,
  type DexExitEvidenceKind,
  type DexExitRouteObservation,
} from "@shared/types/exit-route";
import { throwIfAborted } from "../lib/abort";
import { getCache, prepareCacheUpsert, type CacheEntryWrite } from "../lib/db-cache";
import { executeAtomicBatch } from "../lib/db";
import type { CronResult } from "../lib/cron-logger";
import { createCronResult } from "../lib/cron-result";
import { recordOperatorAlertReceipt } from "../lib/status/operator-alert-health";
import { parseJson } from "../lib/json-parse";
import type { TelegramCreds } from "../telegram/delivery/telegram";
import { incrementReason, physicalOutputKey } from "./dex-liquidity/route-telemetry";
import {
  dispatchOperatorAlertPlan,
  formatCompactUsd,
  formatOperatorAlertCard,
  OPERATOR_ADMIN_URLS,
} from "./operator-alert-policy";

export const DEX_EXIT_ROUTE_TURNOVER_SNAPSHOT_CACHE_KEY = "dex-exit-route-turnover-watchdog:snapshot:v3";
const LEGACY_SNAPSHOT_V2_CACHE_KEY = "dex-exit-route-turnover-watchdog:snapshot:v2";
/**
 * Per-coin cooldown and episode state. Versioned separately from legacy v1 so a
 * Worker rollback never fails strict schema validation on newer fields.
 */
export const DEX_EXIT_ROUTE_TURNOVER_ALERT_STATE_CACHE_KEY = "dex-exit-route-turnover-watchdog:alert:v2";
const LEGACY_ALERT_STATE_V1_CACHE_KEY = "dex-exit-route-turnover-watchdog:alert:v1";

/**
 * Alert at 0.5 Jaccard distance: for two equally sized route sets this means
 * at least one third of the published slots were replaced. A coin alerts only
 * when it clears the liquidity materiality floor, removes enough routes (see
 * `DEX_EXIT_ROUTE_TURNOVER_MIN_CHANGED_ROUTES`), and sustains the divergence
 * across two consecutive published generations against its held baseline.
 */
export const DEX_EXIT_ROUTE_TURNOVER_ALERT_THRESHOLD = 0.5;

/**
 * Minimum REMOVED routes for partial turnover alongside the Jaccard threshold.
 * Wholesale loss of every route (`currentRouteCount === 0`) still alerts for
 * material coins regardless of baseline route count.
 */
const DEX_EXIT_ROUTE_TURNOVER_MIN_CHANGED_ROUTES = 2;

/**
 * Minimum baseline routes for partial turnover (prevents thin 2-route coins
 * from oscillating on a single pool flap).
 */
const DEX_EXIT_ROUTE_TURNOVER_MIN_BASELINE_ROUTES = 3;

/**
 * Materiality floor for operator turnover alerts (prevents micro-cap / thin-TVL
 * coins like CADm $0 TVL or tGBP $232K effective TVL from paging operators).
 * Coins below this floor still appear in cron metadata diagnostics.
 */
const DEX_EXIT_ROUTE_TURNOVER_MIN_EFFECTIVE_TVL_USD = 250_000;
const DEX_EXIT_ROUTE_TURNOVER_MIN_TOTAL_TVL_USD = 500_000;

/** Per-coin operator alert cooldown so oscillating pools cannot re-page every 2h. */
const DEX_EXIT_ROUTE_TURNOVER_COIN_COOLDOWN_SEC = 24 * 3600;

const MAX_WORST_OFFENDERS = 10;
const MAX_ROUTE_ID_SAMPLES = 8;

const RouteEvidenceSchema = z.object({
  routeId: z.string().min(1),
  evidenceKind: DexExitEvidenceKindSchema,
}).strict();

const TurnoverCandidateSchema = z.object({
  stablecoinId: z.string().min(1),
  generationId: z.string().min(1),
  jaccardDistance: z.number(),
  addedRouteCount: z.number().int().min(0),
  removedRouteCount: z.number().int().min(0),
}).strict();

const PendingOffenderSchema = z.object({
  stablecoinId: z.string().min(1),
  symbol: z.string().min(1).optional(),
  jaccardDistance: z.number(),
  previousRouteCount: z.number().int().min(0).optional(),
  currentRouteCount: z.number().int().min(0).optional(),
  removedRouteCount: z.number().int().min(0).optional(),
  effectiveTvlUsd: z.number().nonnegative().optional(),
}).strict();

const PendingTurnoverAlertSchema = z.object({
  generationId: z.string().min(1),
  threshold: z.number(),
  worstOffenders: z.array(PendingOffenderSchema).max(MAX_WORST_OFFENDERS),
  allCoinIds: z.array(z.string().min(1)).max(1_024).optional(),
}).strict();

const TurnoverAlertStateSchema = z.object({
  active: z.boolean(),
  generationId: z.string().min(1).nullable(),
  sentAtSec: z.number().int().nonnegative().nullable(),
  coinSentAtSec: z.record(z.string(), z.number().int().nonnegative()).optional(),
}).strict();

const RouteSnapshotSchema = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  generationId: z.string().min(1),
  coins: z.array(z.object({
    stablecoinId: z.string().min(1),
    routes: z.array(RouteEvidenceSchema).max(MAX_DEX_EXIT_ROUTE_OBSERVATIONS),
  }).strict()).max(1_024),
  candidates: z.array(TurnoverCandidateSchema).max(1_024).optional(),
  pendingAlert: PendingTurnoverAlertSchema.optional(),
  pendingWipeoutAlert: PendingTurnoverAlertSchema.optional(),
  pendingPartialAlert: PendingTurnoverAlertSchema.optional(),
}).strict();

type RouteEvidence = z.infer<typeof RouteEvidenceSchema>;
type RouteSnapshot = z.infer<typeof RouteSnapshotSchema>;
type PendingTurnoverAlert = z.infer<typeof PendingTurnoverAlertSchema>;
type TurnoverCandidate = z.infer<typeof TurnoverCandidateSchema>;
type TurnoverAlertState = z.infer<typeof TurnoverAlertStateSchema>;

export interface DexExitRouteTurnoverWatchdogOptions {
  /** Operator chat; absent credentials leave the alert pending for the next run. */
  operatorTelegramCreds?: TelegramCreds | null;
}

interface PublishedGenerationRow {
  generation_id: string;
  published_at: number | null;
}

interface PublishedRouteRow {
  stablecoin_id: string;
  symbol?: string | null;
  total_tvl_usd?: number | null;
  effective_tvl_usd?: number | null;
  score_components_json: string | null;
}

interface CoinLiquidityMeta {
  symbol: string | null;
  totalTvlUsd: number | null;
  effectiveTvlUsd: number | null;
}

interface EvidenceKindChange {
  routeId: string;
  previousEvidenceKind: DexExitEvidenceKind;
  currentEvidenceKind: DexExitEvidenceKind;
}

interface TurnoverEvaluation {
  stablecoinId: string;
  symbol: string | null;
  totalTvlUsd: number | null;
  effectiveTvlUsd: number | null;
  previousRouteCount: number;
  currentRouteCount: number;
  addedRouteCount: number;
  removedRouteCount: number;
  jaccardDistance: number;
  evidenceKindChangedCount: number;
  addedRouteIds: string[];
  removedRouteIds: string[];
  evidenceKindChanges: EvidenceKindChange[];
}

function canonicalRouteKey(observation: DexExitRouteObservation): string | null {
  if (observation.scope.kind === "chain-contract") return physicalOutputKey(observation);
  if (observation.scope.kind !== "venue" || observation.output.kind !== "fiat") return null;
  const market = observation.commonModeKeys.find((key) => key.startsWith("pool:"));
  return market ? JSON.stringify([market, observation.output.currency?.toUpperCase()]) : null;
}

function parsePublishedRouteEvidence(row: PublishedRouteRow): RouteEvidence[] | string {
  if (row.score_components_json === null) return "missing-score-details";
  const parsed = parseJson(row.score_components_json);
  if (!parsed.ok || parsed.value === null || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return "invalid-score-details";
  }
  const details = parsed.value as {
    exitRouteObservations?: unknown;
    exitRouteObservationCoverage?: unknown;
  };
  const coverage = ExitRouteObservationCoverageSchema.safeParse(details.exitRouteObservationCoverage);
  if (!coverage.success) return "missing-or-invalid-route-coverage";
  if (coverage.data.status !== "populated") return `coverage-${coverage.data.status}`;
  if (coverage.data.unsupportedReasons.routeObservationPayloadOverflow > 0) return "route-payload-overflow";
  const observations = DexExitRouteObservationsSchema.safeParse(details.exitRouteObservations);
  if (!observations.success || observations.data.length !== coverage.data.observationCount) {
    return "invalid-route-observations";
  }
  if (observations.data.length === 0) {
    return coverage.data.retainedPoolCount === 0 ? [] : "uncertified-empty-route-set";
  }
  const operationalGap = Object.entries(coverage.data.unsupportedReasons).find(([reason, count]) =>
    count > 0 &&
    (reason === "reference-market-closed-valuation-unavailable" ||
      /^executionCapabilityGate:[^:]+:(?:transport-unavailable|target-unresolved|quote-failed|quote-missing|budget-deferred|generation-mismatch|stale-observation)$/.test(reason))
  );
  if (operationalGap) return operationalGap[0];

  const seen = new Set<string>();
  const routes = new Map<string, DexExitEvidenceKind>();
  for (const observation of observations.data) {
    if (seen.has(observation.routeId)) return "duplicate-route-id";
    seen.add(observation.routeId);
    const evidenceKind = DexExitEvidenceKindSchema.safeParse(observation.evidenceKind);
    const key = canonicalRouteKey(observation);
    if (!evidenceKind.success || key === null) return "unavailable-route-identity";
    const previousKind = routes.get(key);
    if (previousKind === undefined ||
      DexExitEvidenceKindSchema.options.indexOf(evidenceKind.data) < DexExitEvidenceKindSchema.options.indexOf(previousKind)) {
      routes.set(key, evidenceKind.data);
    }
  }
  return [...routes].map(([routeId, evidenceKind]) => ({ routeId, evidenceKind }))
    .sort((left, right) => left.routeId.localeCompare(right.routeId));
}

function buildRouteSnapshot(
  generationId: string,
  rows: readonly PublishedRouteRow[],
  coverageGapReasons: Record<string, number>,
): { snapshot: RouteSnapshot; metaByCoin: Map<string, CoinLiquidityMeta> } {
  const stablecoinIds = new Set<string>();
  const metaByCoin = new Map<string, CoinLiquidityMeta>();
  const coins = rows.flatMap((row) => {
    if (stablecoinIds.has(row.stablecoin_id)) {
      throw new Error(`Duplicate DEX stablecoin row for turnover watchdog (${row.stablecoin_id})`);
    }
    stablecoinIds.add(row.stablecoin_id);
    metaByCoin.set(row.stablecoin_id, {
      symbol: typeof row.symbol === "string" && row.symbol.trim().length > 0 ? row.symbol.trim() : null,
      totalTvlUsd: typeof row.total_tvl_usd === "number" && Number.isFinite(row.total_tvl_usd) ? row.total_tvl_usd : null,
      effectiveTvlUsd: typeof row.effective_tvl_usd === "number" && Number.isFinite(row.effective_tvl_usd) ? row.effective_tvl_usd : null,
    });
    const routes = parsePublishedRouteEvidence(row);
    if (typeof routes === "string") {
      incrementReason(coverageGapReasons, routes);
      return [];
    }
    return [{ stablecoinId: row.stablecoin_id, routes }];
  });
  coins.sort((left, right) => left.stablecoinId.localeCompare(right.stablecoinId));
  return {
    snapshot: {
      schemaVersion: 2,
      generationId,
      coins,
    },
    metaByCoin,
  };
}

function parsePreviousRouteSnapshot(value: string): RouteSnapshot | { invalidReason: string } {
  const parsed = parseJson(value);
  if (!parsed.ok) return { invalidReason: "invalid-json" };
  const snapshot = RouteSnapshotSchema.safeParse(parsed.value);
  if (!snapshot.success) return { invalidReason: "invalid-schema" };
  return snapshot.data;
}

function readRouteSnapshot(value: string | undefined): RouteSnapshot | null {
  if (value === undefined) return null;
  const snapshot = parsePreviousRouteSnapshot(value);
  if ("invalidReason" in snapshot) {
    throw new Error(`Invalid DEX exit-route turnover snapshot: ${snapshot.invalidReason}`);
  }
  return snapshot;
}

function routeMap(routes: readonly RouteEvidence[], stablecoinId: string): Map<string, DexExitEvidenceKind> {
  const map = new Map<string, DexExitEvidenceKind>();
  for (const route of routes) {
    if (map.has(route.routeId)) {
      throw new Error(`Duplicate persisted DEX exit-route id for turnover watchdog (${stablecoinId})`);
    }
    map.set(route.routeId, route.evidenceKind);
  }
  return map;
}

function evaluateCoinTurnover(
  stablecoinId: string,
  previousRoutes: readonly RouteEvidence[],
  currentRoutes: readonly RouteEvidence[],
  meta: CoinLiquidityMeta | undefined,
): TurnoverEvaluation {
  const previous = routeMap(previousRoutes, stablecoinId);
  const current = routeMap(currentRoutes, stablecoinId);
  const addedRouteIds = [...current.keys()].filter((routeId) => !previous.has(routeId)).sort();
  const removedRouteIds = [...previous.keys()].filter((routeId) => !current.has(routeId)).sort();
  const sharedRouteIds = [...previous.keys()].filter((routeId) => current.has(routeId)).sort();
  const unionSize = previous.size + addedRouteIds.length;
  const jaccardDistance = unionSize === 0 ? 0 : 1 - sharedRouteIds.length / unionSize;
  const evidenceKindChanges = sharedRouteIds.flatMap((routeId): EvidenceKindChange[] => {
    const previousEvidenceKind = previous.get(routeId)!;
    const currentEvidenceKind = current.get(routeId)!;
    return previousEvidenceKind === currentEvidenceKind
      ? []
      : [{ routeId, previousEvidenceKind, currentEvidenceKind }];
  });
  return {
    stablecoinId,
    symbol: meta?.symbol ?? null,
    totalTvlUsd: meta?.totalTvlUsd ?? null,
    effectiveTvlUsd: meta?.effectiveTvlUsd ?? null,
    previousRouteCount: previous.size,
    currentRouteCount: current.size,
    addedRouteCount: addedRouteIds.length,
    removedRouteCount: removedRouteIds.length,
    jaccardDistance: Number(jaccardDistance.toFixed(6)),
    evidenceKindChangedCount: evidenceKindChanges.length,
    addedRouteIds: addedRouteIds.slice(0, MAX_ROUTE_ID_SAMPLES),
    removedRouteIds: removedRouteIds.slice(0, MAX_ROUTE_ID_SAMPLES),
    evidenceKindChanges: evidenceKindChanges.slice(0, MAX_ROUTE_ID_SAMPLES),
  };
}

function compareRouteSnapshots(
  previous: RouteSnapshot,
  current: RouteSnapshot,
  metaByCoin: ReadonlyMap<string, CoinLiquidityMeta>,
): TurnoverEvaluation[] {
  const currentById = new Map(current.coins.map((coin) => [coin.stablecoinId, coin.routes]));
  return previous.coins
    .flatMap((coin) => {
      const currentRoutes = currentById.get(coin.stablecoinId);
      if (currentRoutes === undefined) return [];
      return [evaluateCoinTurnover(coin.stablecoinId, coin.routes, currentRoutes, metaByCoin.get(coin.stablecoinId))];
    })
    .sort((left, right) =>
      right.jaccardDistance - left.jaccardDistance
      || right.evidenceKindChangedCount - left.evidenceKindChangedCount
      || left.stablecoinId.localeCompare(right.stablecoinId),
    );
}

function isMaterialForOperatorAlert(evaluation: TurnoverEvaluation): boolean {
  // When liquidity columns are absent (legacy synthetic rows), keep alerting fail-safe.
  if (evaluation.effectiveTvlUsd == null && evaluation.totalTvlUsd == null) return true;
  return (evaluation.effectiveTvlUsd ?? 0) >= DEX_EXIT_ROUTE_TURNOVER_MIN_EFFECTIVE_TVL_USD
    || (evaluation.totalTvlUsd ?? 0) >= DEX_EXIT_ROUTE_TURNOVER_MIN_TOTAL_TVL_USD;
}

function meetsAlertCriteria(evaluation: TurnoverEvaluation): boolean {
  if (!isMaterialForOperatorAlert(evaluation)) return false;
  if (evaluation.previousRouteCount > 0 && evaluation.currentRouteCount === 0) return true;
  return evaluation.previousRouteCount >= DEX_EXIT_ROUTE_TURNOVER_MIN_BASELINE_ROUTES
    && evaluation.jaccardDistance >= DEX_EXIT_ROUTE_TURNOVER_ALERT_THRESHOLD
    && evaluation.removedRouteCount >= DEX_EXIT_ROUTE_TURNOVER_MIN_CHANGED_ROUTES;
}

function parseAlertState(value: string | null | undefined): TurnoverAlertState {
  if (value == null) return { active: false, generationId: null, sentAtSec: null };
  const parsed = parseJson(value);
  const state = parsed.ok ? TurnoverAlertStateSchema.safeParse(parsed.value) : null;
  if (!state?.success) throw new Error("Invalid DEX exit-route turnover alert state");
  return state.data;
}

function pruneCoinCooldowns(
  coinSentAtSec: Record<string, number> | undefined,
  nowSec: number,
): Record<string, number> {
  if (!coinSentAtSec) return {};
  const cutoff = nowSec - DEX_EXIT_ROUTE_TURNOVER_COIN_COOLDOWN_SEC;
  const kept: Record<string, number> = {};
  for (const [coinId, ts] of Object.entries(coinSentAtSec)) {
    if (ts > cutoff && ts <= nowSec) kept[coinId] = ts;
  }
  return kept;
}

function isWipeoutOffender(offender: { previousRouteCount?: number; currentRouteCount?: number }): boolean {
  return offender.currentRouteCount === 0 && (offender.previousRouteCount ?? 1) > 0;
}

function toPendingOffender(evaluation: TurnoverEvaluation): PendingTurnoverAlert["worstOffenders"][number] {
  return {
    stablecoinId: evaluation.stablecoinId,
    ...(evaluation.symbol ? { symbol: evaluation.symbol } : {}),
    jaccardDistance: evaluation.jaccardDistance,
    previousRouteCount: evaluation.previousRouteCount,
    currentRouteCount: evaluation.currentRouteCount,
    removedRouteCount: evaluation.removedRouteCount,
    ...(evaluation.effectiveTvlUsd != null ? { effectiveTvlUsd: evaluation.effectiveTvlUsd } : {}),
  };
}

function mergePendingAlert(
  existing: PendingTurnoverAlert | undefined,
  incoming: readonly TurnoverEvaluation[],
  generationId: string,
): PendingTurnoverAlert | undefined {
  if (incoming.length === 0) return existing;
  const byId = new Map<string, PendingTurnoverAlert["worstOffenders"][number]>();
  const allIds = new Set<string>(existing?.allCoinIds ?? existing?.worstOffenders.map((o) => o.stablecoinId) ?? []);
  for (const offender of existing?.worstOffenders ?? []) byId.set(offender.stablecoinId, offender);
  for (const evaluation of incoming) {
    allIds.add(evaluation.stablecoinId);
    byId.set(evaluation.stablecoinId, toPendingOffender(evaluation));
  }
  const worstOffenders = [...byId.values()]
    .sort((left, right) => right.jaccardDistance - left.jaccardDistance || left.stablecoinId.localeCompare(right.stablecoinId))
    .slice(0, MAX_WORST_OFFENDERS);
  return {
    generationId: existing?.generationId ?? generationId,
    threshold: DEX_EXIT_ROUTE_TURNOVER_ALERT_THRESHOLD,
    worstOffenders,
    allCoinIds: [...allIds].sort(),
  };
}

function alertCoinIds(alert: PendingTurnoverAlert): string[] {
  return alert.allCoinIds ?? alert.worstOffenders.map((offender) => offender.stablecoinId);
}

function formatOffenderLine(offender: PendingTurnoverAlert["worstOffenders"][number]): string {
  const name = offender.symbol ? `${offender.symbol} (${offender.stablecoinId})` : offender.stablecoinId;
  const routesPart = offender.previousRouteCount != null && offender.currentRouteCount != null
    ? `${offender.previousRouteCount} → ${offender.currentRouteCount} routes`
      + `${offender.removedRouteCount != null ? ` (${offender.removedRouteCount} removed)` : ""}`
    : `Jaccard ${offender.jaccardDistance.toFixed(2)}`;
  const tvlPart = offender.effectiveTvlUsd != null ? `, eff. TVL ${formatCompactUsd(offender.effectiveTvlUsd)}` : "";
  return `${name}: ${routesPart}${tvlPart}`;
}

function buildTurnoverAlertDetails(alert: PendingTurnoverAlert, currentGenerationId: string | null): string[] {
  const isHistorical = currentGenerationId != null && alert.generationId !== currentGenerationId;
  const totalCount = alertCoinIds(alert).length;
  const hiddenCount = Math.max(0, totalCount - alert.worstOffenders.length);
  return [
    ...alert.worstOffenders.map(formatOffenderLine),
    ...(hiddenCount > 0 ? [`+${hiddenCount} more affected token(s)`] : []),
    ...(isHistorical
      ? [`Historical published generation (${alert.generationId}); current routes may have recovered.`]
      : []),
  ];
}

function buildTurnoverAlertMessage(alert: PendingTurnoverAlert, currentGenerationId: string | null, wipeout: boolean): string {
  const totalCount = alertCoinIds(alert).length;
  const headline = wipeout
    ? totalCount === 1
      ? `${alert.worstOffenders[0]!.symbol ?? alert.worstOffenders[0]!.stablecoinId} lost all DEX exit routes`
      : `${totalCount} tokens lost DEX exit routes`
    : totalCount === 1
      ? `${alert.worstOffenders[0]!.symbol ?? alert.worstOffenders[0]!.stablecoinId} DEX exit-route turnover`
      : `${totalCount} tokens had sustained DEX exit-route turnover`;
  return formatOperatorAlertCard({
    tier: "P2",
    area: "DEX Liquidity",
    headline,
    details: buildTurnoverAlertDetails(alert, currentGenerationId),
    publicImpact: wipeout
      ? "Affected token(s) currently have zero executable DEX exit routes across two published runs."
      : "Executable DEX exit routes shrank across two published runs; remaining pools still score.",
    owner: "Engineering / coding agent (check pool indexing or venue liquidity drop).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
  });
}

export async function runDexExitRouteTurnoverWatchdog(
  db: D1Database,
  signal?: AbortSignal,
  options: DexExitRouteTurnoverWatchdogOptions = {},
): Promise<CronResult> {
  throwIfAborted(signal);
  const nowSec = Math.floor(Date.now() / 1000);
  const generation = await db
    .prepare(
      `SELECT generation_id, published_at
         FROM dex_liquidity_publication_generations
        WHERE state = 'published'
        ORDER BY published_at DESC, started_at DESC, generation_id DESC
        LIMIT 1`,
    )
    .first<PublishedGenerationRow>();
  throwIfAborted(signal);
  const [previousV3, alertStateV2] = await Promise.all([
    getCache(db, DEX_EXIT_ROUTE_TURNOVER_SNAPSHOT_CACHE_KEY, signal),
    getCache(db, DEX_EXIT_ROUTE_TURNOVER_ALERT_STATE_CACHE_KEY, signal),
  ]);
  throwIfAborted(signal);
  // Read legacy v2/v1 keys only on first rollout when v3/v2 is absent (rollback-safe).
  const [previousV2, alertStateV1] = await Promise.all([
    previousV3 == null ? getCache(db, LEGACY_SNAPSHOT_V2_CACHE_KEY, signal) : Promise.resolve(null),
    alertStateV2 == null ? getCache(db, LEGACY_ALERT_STATE_V1_CACHE_KEY, signal) : Promise.resolve(null),
  ]);
  throwIfAborted(signal);

  const comparable = readRouteSnapshot(previousV3?.value ?? previousV2?.value);
  const migratedFromLegacySnapshot = previousV3?.value == null && previousV2?.value != null;
  let alertState = parseAlertState(alertStateV2?.value ?? alertStateV1?.value);
  let activeCooldowns = pruneCoinCooldowns(alertState.coinSentAtSec, nowSec);
  let alertSent = false;
  let alertQueuedDigest = false;
  let alertDeferredQuietHours = false;
  let alertDeliveryFailed = false;
  let alertQueueFull = false;
  let alertQueueInvalid = false;
  let alertDeliveryErrorClass: string | null = null;

  // Preserve any carried unsent alerts partitioned by severity (migrating legacy pendingAlert cleanly).
  let pendingWipeoutAlert = comparable?.pendingWipeoutAlert;
  let pendingPartialAlert = comparable?.pendingPartialAlert;
  if (!pendingWipeoutAlert && !pendingPartialAlert && comparable?.pendingAlert) {
    const legacy = comparable.pendingAlert;
    const legacyWipeouts = legacy.worstOffenders.filter(isWipeoutOffender);
    const legacyPartials = legacy.worstOffenders.filter((offender) => !isWipeoutOffender(offender));
    if (legacyWipeouts.length > 0) {
      pendingWipeoutAlert = { ...legacy, worstOffenders: legacyWipeouts, allCoinIds: legacyWipeouts.map((o) => o.stablecoinId) };
    }
    if (legacyPartials.length > 0) {
      pendingPartialAlert = { ...legacy, worstOffenders: legacyPartials, allCoinIds: legacyPartials.map((o) => o.stablecoinId) };
    }
  }
  const previousPending = pendingWipeoutAlert ?? pendingPartialAlert ?? comparable?.pendingAlert;

  const stampCoinCooldowns = (alert: PendingTurnoverAlert): Record<string, number> => {
    const next = { ...activeCooldowns };
    for (const coinId of alertCoinIds(alert)) {
      next[coinId] = nowSec;
    }
    activeCooldowns = next;
    return next;
  };

  const finish = async (
    result: CronResult,
    snapshot: RouteSnapshot | null = comparable,
    alertingComparison: boolean | null = null,
    currentGenerationId: string | null = generation?.generation_id ?? null,
  ): Promise<CronResult> => {
    let writeBaseline = snapshot !== comparable || migratedFromLegacySnapshot;
    let savedPendingSignature = JSON.stringify([comparable?.pendingWipeoutAlert, comparable?.pendingPartialAlert, comparable?.pendingAlert]);
    const persistDeliveryState = async (episode?: TurnoverAlertState) => {
      const entries: CacheEntryWrite[] = [];
      const currentPendingSignature = JSON.stringify([pendingWipeoutAlert, pendingPartialAlert, undefined]);
      if (snapshot && (writeBaseline || savedPendingSignature !== currentPendingSignature)) {
        const { pendingAlert: _legacy, pendingWipeoutAlert: _pw, pendingPartialAlert: _pp, ...baseSnapshot } = snapshot;
        entries.push({
          key: DEX_EXIT_ROUTE_TURNOVER_SNAPSHOT_CACHE_KEY,
          value: JSON.stringify({
            ...baseSnapshot,
            schemaVersion: 2,
            ...(pendingWipeoutAlert ? { pendingWipeoutAlert } : {}),
            ...(pendingPartialAlert ? { pendingPartialAlert } : {}),
          }),
        });
      }
      if (episode) {
        entries.push({ key: DEX_EXIT_ROUTE_TURNOVER_ALERT_STATE_CACHE_KEY, value: JSON.stringify(episode) });
      }
      await executeAtomicBatch(db, entries.map((entry) => prepareCacheUpsert(db, { ...entry, updatedAt: nowSec })), { signal });
      writeBaseline = false;
      savedPendingSignature = currentPendingSignature;
    };
    await persistDeliveryState();
    const recordReceipt = () => recordOperatorAlertReceipt(db, "turnover", {
      nowSec,
      operatorConfigured: options.operatorTelegramCreds != null,
      pending: pendingWipeoutAlert != null || pendingPartialAlert != null,
      delivered: alertSent,
      reason: options.operatorTelegramCreds == null ? "operator-alert-credentials-missing"
        : alertQueueInvalid ? "operator-alert-queue-invalid"
          : alertDeliveryFailed ? "operator-alert-delivery-failed"
            : alertQueueFull ? "operator-alert-queue-full" : null,
    }, signal);
    await recordReceipt();

    if (options.operatorTelegramCreds != null) {
      if (pendingPartialAlert) {
        const outcome = await dispatchOperatorAlertPlan({
          db,
          nowSec,
          creds: options.operatorTelegramCreds,
          signal,
          item: {
            tier: "P3",
            queueItem: {
              key: `turnover:${alertCoinIds(pendingPartialAlert).join(",")}`,
              source: "turnover",
              area: "DEX Liquidity",
              headline: `${pendingPartialAlert.worstOffenders.map((o) => o.symbol ?? o.stablecoinId).slice(0, 3).join(", ")} exit-route turnover`,
              details: buildTurnoverAlertDetails(pendingPartialAlert, currentGenerationId),
              adminUrl: OPERATOR_ADMIN_URLS.pipeline,
              queuedAtSec: nowSec,
            },
          },
        });
        if (outcome.status === "queued-digest") {
          alertState = {
            active: true,
            generationId: pendingPartialAlert.generationId,
            sentAtSec: nowSec,
            coinSentAtSec: stampCoinCooldowns(pendingPartialAlert),
          };
          pendingPartialAlert = undefined;
          await persistDeliveryState(alertState);
          alertQueuedDigest = true;
        } else {
          alertQueueInvalid = true;
        }
      }

      if (pendingWipeoutAlert) {
        const totalCount = alertCoinIds(pendingWipeoutAlert).length;
        const wipeoutAlert = pendingWipeoutAlert;
        const outcome = await dispatchOperatorAlertPlan({
          db,
          nowSec,
          creds: options.operatorTelegramCreds,
          signal,
          item: {
            tier: "P2",
            renderCard: () => buildTurnoverAlertMessage(wipeoutAlert, currentGenerationId, true),
            queueItem: {
              key: `turnover-wipeout:${wipeoutAlert.generationId}:${alertCoinIds(wipeoutAlert).slice(0, 4).join(",")}`,
              source: "turnover",
              area: "DEX Liquidity",
              headline: totalCount === 1
                ? `${wipeoutAlert.worstOffenders[0]!.symbol ?? wipeoutAlert.worstOffenders[0]!.stablecoinId} lost all DEX exit routes`
                : `${totalCount} tokens lost DEX exit routes`,
              details: buildTurnoverAlertDetails(wipeoutAlert, currentGenerationId),
              publicImpact: "Affected token(s) currently have zero executable DEX exit routes across two published runs.",
              owner: "Engineering / coding agent (check pool indexing or venue liquidity drop).",
              adminUrl: OPERATOR_ADMIN_URLS.pipeline,
              queuedAtSec: nowSec,
            },
          },
        });
        if (outcome.status === "deferred-quiet-hours") {
          alertState = {
            active: true,
            generationId: wipeoutAlert.generationId,
            sentAtSec: nowSec,
            coinSentAtSec: stampCoinCooldowns(wipeoutAlert),
          };
          pendingWipeoutAlert = undefined;
          await persistDeliveryState(alertState);
          alertDeferredQuietHours = true;
        } else if (outcome.status === "sent") {
          alertState = {
            active: true,
            generationId: wipeoutAlert.generationId,
            sentAtSec: nowSec,
            coinSentAtSec: stampCoinCooldowns(wipeoutAlert),
          };
          pendingWipeoutAlert = undefined;
          await persistDeliveryState(alertState);
          alertSent = true;
        } else if (outcome.status === "queue-invalid") {
          alertQueueInvalid = true;
        } else if (outcome.status === "queue-full") {
          alertQueueFull = true;
        } else if (outcome.status === "delivery-failed") {
          alertDeliveryFailed = true;
          alertDeliveryErrorClass = outcome.errorClass ?? "unknown";
        }
      }

      await recordReceipt();
    }
    if (alertingComparison === false && alertState.active) {
      alertState = {
        active: false,
        generationId: null,
        sentAtSec: alertState.sentAtSec,
        coinSentAtSec: pruneCoinCooldowns(activeCooldowns, nowSec),
      };
      await persistDeliveryState(alertState);
    }
    const metadata = readRecord(JSON.parse(String(result.metadata)));
    if (!metadata) throw new Error("dex-exit-route turnover watchdog result metadata is not a JSON object");
    const hasPending = pendingWipeoutAlert != null || pendingPartialAlert != null;
    metadata.operatorAlert = {
      episodeActive: hasPending || alertState.active,
      sent: alertSent,
      queuedDigest: alertQueuedDigest,
      deferredQuietHours: alertDeferredQuietHours,
      deliveryFailed: alertDeliveryFailed,
      ...(alertQueueFull ? { queueFull: true } : {}),
      ...(alertQueueInvalid ? { queueInvalid: true } : {}),
      ...(alertDeliveryFailed ? { deliveryErrorClass: alertDeliveryErrorClass } : {}),
    };
    metadata.pendingAlertCleared = previousPending != null && !hasPending;
    if (alertQueueInvalid) metadata.reason = "operator-alert-queue-invalid";
    else if (alertDeliveryFailed) metadata.reason = "operator-alert-delivery-failed";
    return {
      ...result,
      status: alertDeliveryFailed || alertQueueInvalid ? "degraded" : result.status,
      metadata: JSON.stringify(metadata),
    };
  };
  if (generation === null) {
    return finish(createCronResult({
      status: "skipped_neutral",
      itemCount: 0,
      metadata: { reason: "no-published-dex-generation" },
    }), comparable, null, null);
  }
  const publishedRows = await db
    .prepare(
      `SELECT stablecoin_id, symbol, total_tvl_usd, effective_tvl_usd, score_components_json
         FROM dex_liquidity_run_rows
        WHERE generation_id = ?
          AND stablecoin_id != '__global__'
        ORDER BY stablecoin_id`,
    )
    .bind(generation.generation_id)
    .all<PublishedRouteRow>();
  throwIfAborted(signal);
  const published = publishedRows.results ?? [];
  const coverageGapReasons: Record<string, number> = {};
  const { snapshot: current, metaByCoin } = buildRouteSnapshot(generation.generation_id, published, coverageGapReasons);
  const coverageDiagnostics = { coverageGapCoinCount: published.length - current.coins.length, coverageGapReasons };

  if (comparable !== null && comparable.generationId === current.generationId) {
    return finish(createCronResult({
      status: "skipped_neutral",
      itemCount: 0,
      metadata: {
        reason: "no-new-published-dex-generation",
        currentGenerationId: current.generationId,
      },
    }), comparable, null, current.generationId);
  }

  let result: CronResult;
  let nextSnapshot: RouteSnapshot = current;
  let alertingComparison: boolean | null = null;
  if (comparable === null) {
    result = createCronResult({
      status: "ok",
      itemCount: 0,
      metadata: {
        currentGenerationId: current.generationId,
        previousGenerationId: null,
        baselineCreated: true,
        recoveredFromInvalidBaseline: false,
        ...coverageDiagnostics,
        comparedCoinCount: 0,
        evidenceKindChangedRouteCount: 0,
        alertingCoinCount: 0,
        candidateCoinCount: 0,
        turnoverAlertThreshold: DEX_EXIT_ROUTE_TURNOVER_ALERT_THRESHOLD,
        worstOffenders: [],
      },
    });
  } else {
    const evaluations = compareRouteSnapshots(comparable, current, metaByCoin);
    const changedCoinCount = evaluations.filter(
      (evaluation) => evaluation.jaccardDistance > 0 || evaluation.evidenceKindChangedCount > 0,
    ).length;
    const evidenceKindChangedRouteCount = evaluations.reduce(
      (sum, evaluation) => sum + evaluation.evidenceKindChangedCount,
      0,
    );
    const candidateByCoin = new Map(
      (comparable.candidates ?? []).map((candidate) => [candidate.stablecoinId, candidate]),
    );
    const alerting: TurnoverEvaluation[] = [];
    const cooldownSuppressedCoins: string[] = [];
    const heldCandidates: TurnoverCandidate[] = [];
    const clearedCandidates: TurnoverCandidate[] = [];
    for (const evaluation of evaluations) {
      const candidate = candidateByCoin.get(evaluation.stablecoinId) ?? null;
      if (!meetsAlertCriteria(evaluation)) {
        if (candidate !== null) clearedCandidates.push(candidate);
        continue;
      }
      if (candidate === null) {
        heldCandidates.push({
          stablecoinId: evaluation.stablecoinId,
          generationId: current.generationId,
          jaccardDistance: evaluation.jaccardDistance,
          addedRouteCount: evaluation.addedRouteCount,
          removedRouteCount: evaluation.removedRouteCount,
        });
      } else {
        const lastCoinSent = activeCooldowns[evaluation.stablecoinId];
        if (lastCoinSent != null && nowSec - lastCoinSent < DEX_EXIT_ROUTE_TURNOVER_COIN_COOLDOWN_SEC) {
          cooldownSuppressedCoins.push(evaluation.stablecoinId);
        } else {
          alerting.push(evaluation);
        }
      }
    }
    const heldCoinIds = new Set(heldCandidates.map((candidate) => candidate.stablecoinId));
    const baselineByCoin = new Map<string, RouteEvidence[]>(
      comparable.coins.map((coin) => [coin.stablecoinId, coin.routes]),
    );
    for (const coin of current.coins) {
      if (!heldCoinIds.has(coin.stablecoinId)) baselineByCoin.set(coin.stablecoinId, coin.routes);
    }
    const baselineCoins = [...baselineByCoin.entries()]
      .map(([stablecoinId, routes]) => ({ stablecoinId, routes }))
      .sort((left, right) => left.stablecoinId.localeCompare(right.stablecoinId));
    nextSnapshot = {
      schemaVersion: 2,
      generationId: current.generationId,
      coins: baselineCoins,
      ...(heldCandidates.length > 0 ? { candidates: heldCandidates } : {}),
    };
    const carriedAlert = previousPending ?? null;
    alertingComparison = evaluations.length > 0 ? alerting.length > 0 : null;
    if (alerting.length > 0) {
      // Partition wipeouts and partials BEFORE display limits so a large partial cohort
      // can never mask a total route wipeout, and track per-coin so one coin's sent
      // alert never suppresses a distinct coin's wipeout in the next generation.
      const wipeoutAlerting = alerting.filter(isWipeoutOffender);
      const partialAlerting = alerting.filter((evaluation) => !isWipeoutOffender(evaluation));
      pendingWipeoutAlert = mergePendingAlert(pendingWipeoutAlert, wipeoutAlerting, current.generationId);
      pendingPartialAlert = mergePendingAlert(pendingPartialAlert, partialAlerting, current.generationId);
    }
    const metadata = JSON.stringify({
      currentGenerationId: current.generationId,
      previousGenerationId: comparable.generationId,
      baselineCreated: false,
      comparedCoinCount: evaluations.length,
      ...coverageDiagnostics,
      changedCoinCount,
      evidenceKindChangedRouteCount,
      alertingCoinCount: alerting.length,
      cooldownSuppressedCoinCount: cooldownSuppressedCoins.length,
      candidateCoinCount: heldCandidates.length,
      candidates: heldCandidates.slice(0, MAX_WORST_OFFENDERS),
      clearedCandidateCount: clearedCandidates.length,
      clearedCandidates: clearedCandidates.slice(0, MAX_WORST_OFFENDERS),
      turnoverAlertThreshold: DEX_EXIT_ROUTE_TURNOVER_ALERT_THRESHOLD,
      minChangedRouteCount: DEX_EXIT_ROUTE_TURNOVER_MIN_CHANGED_ROUTES,
      minEffectiveTvlUsd: DEX_EXIT_ROUTE_TURNOVER_MIN_EFFECTIVE_TVL_USD,
      highestObservedTurnover: evaluations[0]?.jaccardDistance ?? null,
      worstOffenders: alerting.slice(0, MAX_WORST_OFFENDERS),
      carriedPendingAlert: carriedAlert,
      ...(alertingComparison ? { quality: { reason: "dex-route-turnover-threshold" } } : {}),
      firedRuleIds: alertingComparison ? ["dex-route-turnover"] : [],
    });
    result = { status: "ok", itemCount: evaluations.length, metadata };
  }

  return finish(result, nextSnapshot, alertingComparison, current.generationId);
}
