import type { ApiMetaEnvelope } from "@pharos/contracts/api-meta";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { RISK_CHECK_MAX_ASSETS } from "@shared/lib/api-endpoints/queries";
import { API_FRESHNESS_MAX_AGE_SEC, STRESS_SIGNALS_DEGRADED_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { parseContractTuple } from "@shared/lib/deployment-resolver";
import { applyDurationStaleness, validateDdrPublicCacheContract } from "@shared/lib/depeg-resolver/public-contract";
import {
  WORKER_TRACKED_META_BY_ID,
  type WorkerRuntimeStablecoinMeta,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import type { DdrResponse, DdrV2ResponseRow } from "@shared/types/depeg-resolver";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import type {
  RiskCheckAsset,
  RiskCheckResponse,
  RiskCheckUnresolvedInput,
} from "@shared/types/risk-check";
import { addFreshnessHeaders, getLatestSuccessfulCronTimestampResult } from "../lib/api-freshness";
import { assessFreshnessTimestamp } from "../lib/api-freshness-age";
import { jsonResponse } from "../lib/api-response";
import { buildInClause } from "../lib/db";
import {
  decodeActiveIncidentProjections,
  EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL,
  prepareActiveIncidentProjections,
} from "../lib/depeg-event-projection";
import type { DepegRow } from "../lib/depeg-helpers";
import { loadLatestPublicationManifest } from "../lib/depeg-resolver-publication-store";
import { parseDepegResolverSnapshotRow } from "../lib/depeg-resolver-snapshot-cache";
import { DEWS_PUBLICATION_POINTER_CACHE_KEY, parseDewsPublishedGeneration } from "../lib/dews-publication-pointer";
import { dexLiquidityPublishedRowFilter } from "../lib/dex-liquidity";
import { decodePegAnalyticsCacheRow, PEG_ANALYTICS_CACHE_KEY } from "../lib/peg-analytics-cache-decode";
import { projectMentoMarketPhase } from "../lib/redemption-backstop-capacity/mento-phase";
import {
  redemptionBackstopPhaseValidUntil,
  selectAdmittedRedemptionBackstopRun,
} from "../lib/redemption-backstops-store";
import { loadActiveSafetyScoreIndex } from "../lib/safety-score-index";
import { hasUsableStablecoinsPayload, loadStablecoinsCache } from "../lib/stablecoins-cache";
import {
  loadComplianceIndex,
  resolveComplianceUpdatedAtSec,
  resolveGeniusRegimeEffective,
} from "./compliance";
import { cacheMatchesLatestManifest, decorateDdrResponse, staleSnapshotResponse } from "./depeg-resolver";
import { resolveContractDeployment } from "./resolve";
import {
  buildDdrBlock,
  buildLiquidityBlock,
  buildPegBlock,
  buildRedemptionBlock,
  buildRegistryBlocks,
  buildSafetyBlock,
  resolveSafetyPublicationStatus,
  selectActiveDepegs,
  type SafetyPublicationStatus,
  type SlimDexLiquidityRow,
} from "./risk-check-assembly";
import {
  gradeRiskCheckDependencies,
  summarizeRiskCheckFreshness,
  type RiskCheckFreshnessSummary,
} from "./risk-check-dependencies";

const DDR_SNAPSHOT_CACHE_KEY = "depeg-resolver:snapshot";
const CACHE_KEYS_FOR_RISK_CHECK = [
  "stablecoins",
  PEG_ANALYTICS_CACHE_KEY,
  DDR_SNAPSHOT_CACHE_KEY,
  DEWS_PUBLICATION_POINTER_CACHE_KEY,
] as const;

/** `/api/depeg-events` dates active incidents by this producer's confirmed output. */
const DEPEG_EVENTS_PRODUCER_JOB = "sync-stablecoins";

interface RawCacheRow {
  key: string;
  value: string;
  updated_at: number;
}

interface DewsRow {
  stablecoin_id: string;
  score: number;
  band: string;
  computed_at: number;
}

/** Mirrors the edge-cache key for this route: trimmed, deduplicated, sorted. */
function canonicalCsvParam(raw: string | null): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((item) => item.trim()).filter((item) => item.length > 0))].sort();
}

function compareUnresolved(left: RiskCheckUnresolvedInput, right: RiskCheckUnresolvedInput): number {
  if (left.input !== right.input) return left.input < right.input ? -1 : 1;
  if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
  return 0;
}

function classifyDewsAge(
  computedAt: number,
  nowSec: number,
  publishedAtSec: number | null,
): "fresh" | "lagging" | "stale" | "retainedLastValid" {
  if (publishedAtSec != null && computedAt < publishedAtSec) {
    return "retainedLastValid";
  }
  const ageSec = assessFreshnessTimestamp(nowSec, computedAt).ageSeconds;
  if (ageSec == null) return "stale";
  if (ageSec <= API_FRESHNESS_MAX_AGE_SEC.stressSignals) return "fresh";
  if (ageSec <= STRESS_SIGNALS_DEGRADED_MAX_AGE_SEC) return "lagging";
  return "stale";
}

/** The binding dependency's clock and budget date the body; non-fresh responses are never edge-cached. */
function buildRiskCheckEnvelope(
  summary: RiskCheckFreshnessSummary,
  nowSec: number,
  safety: { status: SafetyPublicationStatus; generationId: string | null },
  /** Earliest non-dependency boundary (Mento phase, clocked NAV quote, backstop phase). */
  runwayValidUntilSec: number,
): { meta: ApiMetaEnvelope; headers: Record<string, string> } {
  const { binding, dependencies, nonFreshReasons, overallStatus } = summary;
  const bindingAgeSeconds = binding ? assessFreshnessTimestamp(nowSec, binding.updatedAt).ageSeconds : null;
  // A binding clock beyond the tolerated future skew cannot date the body (R3).
  const meta: ApiMetaEnvelope = binding && bindingAgeSeconds != null
    ? {
        updatedAt: binding.updatedAt,
        ageSeconds: binding.meta.ageSeconds ?? bindingAgeSeconds,
        assessedAt: nowSec,
        freshBudgetSec: binding.freshBudgetSec,
        degradedBudgetSec: binding.degradedBudgetSec ?? binding.freshBudgetSec,
        status: overallStatus,
        ...(nonFreshReasons.length > 0 ? { warning: `Degraded or stale dependencies: ${nonFreshReasons.join(", ")}` } : {}),
        dependencies,
      }
    : {
        updatedAt: null,
        ageSeconds: null,
        assessedAt: nowSec,
        status: binding ? "stale" : "unknown",
        reason: binding ? "binding-future-timestamp" : nonFreshReasons.join(",") || "all-dependencies-unavailable",
        warning: binding
          ? `Binding dependency clock is future-skewed: ${nonFreshReasons.join(", ")}`
          : `All dependencies unavailable: ${nonFreshReasons.join(", ")}`,
        dependencies,
      };

  let headers: Record<string, string> = {
    "X-Safety-Score-Status": safety.status,
    ...(safety.generationId != null ? { "X-Safety-Score-Generation": safety.generationId } : {}),
  };
  if (summary.allD1Fresh && binding && bindingAgeSeconds != null) {
    headers = addFreshnessHeaders(
      { ...headers, "Cache-Control": CACHE_PROFILES.producerBacked },
      binding.updatedAt,
      binding.freshBudgetSec,
      {
        assessedAt: nowSec,
        freshBudgetSec: binding.freshBudgetSec,
        cacheValidUntil: Math.min(binding.validUntilSec, runwayValidUntilSec),
      },
    );
  } else {
    const bindingClockRejected = binding != null && bindingAgeSeconds == null;
    headers["Cache-Control"] = CACHE_PROFILES.noStore;
    headers["X-Data-Freshness"] = bindingClockRejected ? "stale" : overallStatus;
    if (binding) {
      headers["X-Data-Updated-At"] = bindingClockRejected ? "unknown" : String(binding.updatedAt);
      headers["X-Data-Age"] = bindingClockRejected ? "unavailable" : String(bindingAgeSeconds);
      if (bindingClockRejected) {
        headers["X-Data-Freshness-Reason"] = "binding-future-timestamp";
      }
    }
    if (nonFreshReasons.length > 0) {
      headers.Warning = `199 - "Risk-check dependencies degraded: ${nonFreshReasons.join(", ")}"`;
    }
  }
  return { meta, headers };
}

export async function handleRiskCheck(db: D1Database, url: URL): Promise<Response> {
  // Canonicalized exactly like the edge-cache key, so every reordering or
  // duplication of one request yields the same body.
  const idInputs = canonicalCsvParam(url.searchParams.get("ids"));
  const contractInputs = canonicalCsvParam(url.searchParams.get("contracts"));
  const requestedCount = idInputs.length + contractInputs.length;

  if (requestedCount === 0) {
    return jsonResponse(
      { error: "Provide at least one asset via ids or contracts", reason: "missing-assets" },
      { status: 400 },
    );
  }
  if (requestedCount > RISK_CHECK_MAX_ASSETS) {
    return jsonResponse(
      {
        error: `Maximum ${RISK_CHECK_MAX_ASSETS} assets per risk-check request`,
        reason: "too-many-assets",
        max: RISK_CHECK_MAX_ASSETS,
      },
      { status: 400 },
    );
  }

  const resolvedIdSet = new Set<string>();
  const unresolved: RiskCheckUnresolvedInput[] = [];

  for (const rawId of idInputs) {
    const meta = WORKER_TRACKED_META_BY_ID.get(rawId);
    if (!meta) {
      unresolved.push({ input: rawId, kind: "id", reason: "unknown-stablecoin" });
      continue;
    }
    resolvedIdSet.add(meta.id);
  }

  for (const rawContract of contractInputs) {
    const tuple = parseContractTuple(rawContract);
    if (!tuple) {
      unresolved.push({ input: rawContract, kind: "contract", reason: "invalid-contract" });
      continue;
    }
    const resolved = resolveContractDeployment(tuple.rawChain, tuple.rawAddress);
    if (!resolved.ok) {
      unresolved.push({ input: rawContract, kind: "contract", reason: resolved.reason });
      continue;
    }
    resolvedIdSet.add(resolved.entry.coin.id);
  }
  unresolved.sort(compareUnresolved);
  const resolvedIds = [...resolvedIdSet].sort();

  if (resolvedIds.length === 0) {
    return jsonResponse(
      {
        error: "None of the requested assets matched tracked stablecoins",
        reason: "no-resolved-assets",
        unresolved,
      },
      { status: 404 },
    );
  }

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const idInClause = buildInClause(resolvedIds);
  const cacheInClause = buildInClause([...CACHE_KEYS_FOR_RISK_CHECK]);

  // Round 1: parallel D1 reads + lazy in-memory compliance index (0 D1 reads)
  const [
    cacheQueryResult,
    safetyIndex,
    activeDepegsRead,
    activeProjectionRaw,
    activeDepegsClock,
    dexRead,
    redemptionAdmission,
    complianceIndex,
  ] = await Promise.all([
    db.prepare(`SELECT key, value, updated_at FROM cache WHERE key IN (${cacheInClause.sql})`)
      .bind(...cacheInClause.binds)
      .all<RawCacheRow>()
      .then((res) => ({ ok: true as const, rows: res.results ?? [] }))
      .catch(() => ({ ok: false as const, rows: [] as RawCacheRow[] })),
    loadActiveSafetyScoreIndex(db, undefined, { includePillarsForIds: resolvedIds }),
    db.prepare(
      `SELECT * FROM depeg_events_with_provenance
        WHERE ended_at IS NULL
          AND stablecoin_id IN (${idInClause.sql})
          AND ${EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL}`,
    )
      .bind(...idInClause.binds)
      .all<DepegRow>()
      .then((res) => ({ ok: true as const, rows: res.results ?? [] }))
      .catch(() => ({ ok: false as const, rows: [] as DepegRow[] })),
    prepareActiveIncidentProjections(db, resolvedIds)
      .all()
      .then((res) => ({ ok: true as const, res }))
      .catch(() => ({ ok: false as const })),
    getLatestSuccessfulCronTimestampResult(db, DEPEG_EVENTS_PRODUCER_JOB),
    db.prepare(
      `SELECT d.stablecoin_id, d.total_tvl_usd, d.total_volume_24h_usd, d.volume_availability_json, d.pool_count,
              d.liquidity_score, d.updated_at, d.coverage_class, d.coverage_confidence,
              d.effective_tvl_usd, d.balance_measured_tvl_usd, d.organic_measured_tvl_usd,
              d.publication_generation_id, p.stablecoin_id AS dex_price_stablecoin_id, p.dex_price_usd,
              p.updated_at AS dex_price_updated_at, p.price_sources_json AS dex_price_sources_json
         FROM dex_liquidity d
         LEFT JOIN dex_prices p ON p.stablecoin_id = d.stablecoin_id
        WHERE ${dexLiquidityPublishedRowFilter("d")}
          AND (d.stablecoin_id IN (${idInClause.sql}) OR d.stablecoin_id = '__global__')`,
    )
      .bind(...idInClause.binds)
      .all<SlimDexLiquidityRow>()
      .then((res) => ({ ok: true as const, rows: res.results ?? [] }))
      .catch(() => ({ ok: false as const, rows: [] as SlimDexLiquidityRow[] })),
    // The store's admission authority: latest complete run whose row census
    // matches, else the previous run. Only requested entries are retained.
    selectAdmittedRedemptionBackstopRun(db, resolvedIdSet)
      .then((admitted) => ({ ok: true as const, ...admitted }))
      .catch(() => ({ ok: false as const })),
    loadComplianceIndex(),
  ]);

  const cacheByKey = new Map<string, { value: string; updatedAt: number }>();
  if (cacheQueryResult.ok) {
    for (const row of cacheQueryResult.rows) {
      cacheByKey.set(row.key, { value: row.value, updatedAt: row.updated_at });
    }
  }

  const stablecoinsCache = cacheQueryResult.ok
    ? await loadStablecoinsCache(db, {
        mode: "lenient",
        preloadedCache: cacheByKey.get("stablecoins") ?? null,
      })
    : { kind: "error" as const, reason: "cache-read-failed" as const, updatedAt: null };
  const stablecoinsUsable = hasUsableStablecoinsPayload(stablecoinsCache);

  const pegAnalytics = cacheQueryResult.ok
    ? decodePegAnalyticsCacheRow(cacheByKey.get(PEG_ANALYTICS_CACHE_KEY) ?? null, nowMs)
    : { kind: "miss" as const, reason: "cache-read-failed" as const };

  const ddrCacheLoad = cacheQueryResult.ok
    ? parseDepegResolverSnapshotRow(cacheByKey.get(DDR_SNAPSHOT_CACHE_KEY) ?? null)
    : { kind: "error" as const, reason: "cache-read-failed", updatedAt: null };

  const dewsPointer = cacheQueryResult.ok
    ? parseDewsPublishedGeneration(cacheByKey.get(DEWS_PUBLICATION_POINTER_CACHE_KEY) ?? null, nowSec)
    : { status: "read-failed" as const, error: "cache-read-failed" };

  // Decode only the projections of the requested coins' open events, so one
  // malformed projection for an unrelated coin cannot hide every peg section (R8).
  const requestedEventIds = new Set<unknown>(activeDepegsRead.rows.map((row) => row.id));
  const activeProjectionRead = activeProjectionRaw.ok
    ? decodeActiveIncidentProjections({
        ...activeProjectionRaw.res,
        results: (activeProjectionRaw.res.results ?? []).filter((row) =>
          requestedEventIds.has((row as { current_event_id?: unknown }).current_event_id)),
      })
    : { available: false as const, reason: "incident-projection-read-failed" as const };
  const activeDepegsAvailable = activeDepegsRead.ok && activeProjectionRead.available;
  const activeDepegsUnavailableReason = activeDepegsAvailable
    ? null
    : activeProjectionRead.available ? "active-depegs-read-failed" : activeProjectionRead.reason;
  const activeDepegs = selectActiveDepegs(
    activeDepegsRead.rows,
    activeDepegsAvailable ? activeProjectionRead.projections : null,
  );
  const coinsInIncident = new Set(activeDepegsRead.rows.map((row) => row.stablecoin_id));

  // DDR admission, as /api/depeg-resolver applies it: public cache contract,
  // then (only when a requested coin is in an incident) the manifest match,
  // expired-snapshot marking and the errata / lock-deferral overlays.
  const ddrContract = ddrCacheLoad.kind === "ok" ? validateDdrPublicCacheContract(ddrCacheLoad.payload) : null;
  const ddrSnapshot = ddrCacheLoad.kind === "ok" && ddrContract?.ok ? ddrCacheLoad.payload : null;
  const ddrContractReason = ddrContract && !ddrContract.ok ? ddrContract.reason : null;
  const ddrExpired = ddrSnapshot != null && nowSec > ddrSnapshot._meta.expiresAt;
  const requestedDdrSnapshot: DdrResponse | null = ddrSnapshot
    ? { ...ddrSnapshot, rows: ddrSnapshot.rows.filter((row) => resolvedIdSet.has(row.stablecoinId)) }
    : null;
  // Zero DDR overlay D1 reads in calm markets: no requested coin has a DDR row or an open incident.
  const ddrOverlayNeeded = requestedDdrSnapshot != null
    && (requestedDdrSnapshot.rows.length > 0 || coinsInIncident.size > 0);

  // Round 2: parallel conditioned reads (DEWS rows, conditional DDR overlay)
  const [dewsRowsRead, ddrOverlay] = await Promise.all([
    dewsPointer.status === "ok"
      ? (dewsPointer.expectedRowCount != null && dewsPointer.stablecoinIdsDigest != null
          ? db.prepare(
              `SELECT stablecoin_id, score, band, computed_at
                 FROM stress_signal_publication_rows
                WHERE computed_at = ? AND stablecoin_id IN (${idInClause.sql})`,
            )
              .bind(dewsPointer.computedAt, ...idInClause.binds)
              .all<DewsRow>()
          : db.prepare(
              `SELECT stablecoin_id, score, band, computed_at
                 FROM stress_signals s
                WHERE stablecoin_id IN (${idInClause.sql}) AND computed_at = (
                  SELECT MAX(computed_at) FROM stress_signals
                  WHERE stablecoin_id = s.stablecoin_id AND computed_at <= ?
                )`,
            )
              .bind(...idInClause.binds, dewsPointer.computedAt)
              .all<DewsRow>()
        )
          .then((res) => ({ ok: true as const, rows: res.results ?? [] }))
          .catch(() => ({ ok: false as const, rows: [] as DewsRow[] }))
      : Promise.resolve({ ok: true as const, rows: [] as DewsRow[] }),

    ddrOverlayNeeded && ddrSnapshot && requestedDdrSnapshot
      ? Promise.all([
          loadLatestPublicationManifest(db),
          (ddrExpired
            ? staleSnapshotResponse(db, requestedDdrSnapshot)
            : Promise.resolve(applyDurationStaleness(requestedDdrSnapshot, nowSec)))
            .then((base) => decorateDdrResponse(db, base)),
        ])
          .then(([manifest, decorated]) => {
            const manifestContract = cacheMatchesLatestManifest(ddrSnapshot, manifest);
            return manifestContract.ok
              ? { ok: true as const, payload: decorated }
              : { ok: false as const, reason: manifestContract.reason };
          })
          .catch(() => ({ ok: false as const, reason: "ddr-overlay-read-failed" }))
      : Promise.resolve(null),
  ]);

  // Index decoded Round 1 + Round 2 maps
  type CachedStablecoinAsset = NonNullable<Extract<
    typeof stablecoinsCache,
    { kind: "ok" | "degraded" }
  >["payload"]>["peggedAssets"][number];
  const stablecoinById = new Map<string, CachedStablecoinAsset>();
  if (stablecoinsUsable) {
    for (const asset of stablecoinsCache.payload.peggedAssets) {
      if (resolvedIdSet.has(asset.id)) {
        stablecoinById.set(asset.id, asset);
      }
    }
  }

  const safetyCardById = new Map<string, NonNullable<typeof safetyIndex.snapshot>["cards"][number]>();
  for (const card of safetyIndex.snapshot?.cards ?? []) {
    if (resolvedIdSet.has(card.id)) {
      safetyCardById.set(card.id, card);
    }
  }
  const safetyPublicationStatus = resolveSafetyPublicationStatus(safetyIndex, nowSec);

  const dexRowById = new Map<string, SlimDexLiquidityRow>();
  let dexCohortUpdatedAt: number | null = null;
  let dexGenerationId: string | null = null;
  if (dexRead.ok) {
    for (const row of dexRead.rows) {
      if (row.updated_at > (dexCohortUpdatedAt ?? 0)) {
        dexCohortUpdatedAt = row.updated_at;
      }
      if (row.stablecoin_id === "__global__") {
        dexGenerationId = row.publication_generation_id;
      } else {
        dexRowById.set(row.stablecoin_id, row);
      }
    }
  }

  const dewsRowById = new Map<string, DewsRow>();
  if (dewsRowsRead.ok) {
    for (const row of dewsRowsRead.rows) {
      dewsRowById.set(row.stablecoin_id, row);
    }
  }

  const redemptionEntryById: Record<string, RedemptionBackstopEntry> = {};
  if (redemptionAdmission.ok) {
    for (const [id, entry] of Object.entries(redemptionAdmission.map)) {
      redemptionEntryById[id] = projectMentoMarketPhase(entry, nowSec);
    }
  }

  const ddrView = ddrOverlay?.ok ? ddrOverlay.payload : requestedDdrSnapshot;
  const ddrDependencyReason = ddrCacheLoad.kind !== "ok"
    ? ddrCacheLoad.reason
    : ddrContractReason ?? (ddrOverlay && !ddrOverlay.ok ? ddrOverlay.reason : null);
  const ddrUnavailableReason = ddrCacheLoad.kind !== "ok"
    ? `ddr-${ddrCacheLoad.reason}`
    : ddrContractReason
      ? `ddr-${ddrContractReason}`
      : ddrOverlay && !ddrOverlay.ok ? ddrOverlay.reason : null;
  const ddrOverlayFailures = new Set(
    ddrView?._meta.degradedReason === "secondary-overlay-unavailable"
      ? (ddrView._meta.degradedReasonDetail ?? "").split(",")
      : [],
  );
  const ddrRowById = new Map<string, DdrV2ResponseRow>();
  for (const row of ddrView?.rows ?? []) {
    if (resolvedIdSet.has(row.stablecoinId) && !ddrRowById.has(row.stablecoinId)) {
      ddrRowById.set(row.stablecoinId, row);
    }
  }

  const complianceUpdatedAt = resolveComplianceUpdatedAtSec(resolvedIds.map((id) => complianceIndex.byId.get(id)), nowSec);
  const geniusEffective = resolveGeniusRegimeEffective();

  // Assemble per-asset blocks
  const assets: Record<string, RiskCheckAsset> = {};
  let runwayValidUntilSec = redemptionBackstopPhaseValidUntil(redemptionEntryById, nowSec);
  const stablecoinsUnavailableReason = stablecoinsUsable ? null : `stablecoins-${stablecoinsCache.reason}`;
  const pegAnalyticsUnavailableReason = pegAnalytics.kind === "ok" ? null : `peg-analytics-${pegAnalytics.reason}`;

  for (const id of resolvedIds) {
    const meta = WORKER_TRACKED_META_BY_ID.get(id) as WorkerRuntimeStablecoinMeta;
    const dewsRow = dewsRowById.get(id);
    let dewsUnavailableReason: string | null = null;
    if (dewsPointer.status === "no-pointer") {
      dewsUnavailableReason = "dews-pointer-missing";
    } else if (dewsPointer.status !== "ok") {
      dewsUnavailableReason = "dews-pointer-unavailable";
    } else if (!dewsRowsRead.ok) {
      dewsUnavailableReason = "dews-read-failed";
    } else if (!dewsRow) {
      dewsUnavailableReason = "no-dews-row";
    }
    const liquidity = buildLiquidityBlock(id, dexRead.ok, dexRowById.get(id), nowSec);
    const redemption = buildRedemptionBlock(id, redemptionAdmission.ok, redemptionEntryById[id], nowSec);
    runwayValidUntilSec = Math.min(runwayValidUntilSec, liquidity.validUntilSec, redemption.validUntilSec);
    const { identity, controls, compliance } = buildRegistryBlocks(meta, complianceIndex.byId.get(id), geniusEffective);

    assets[id] = {
      identity,
      safety: buildSafetyBlock(id, safetyCardById.get(id), safetyIndex, safetyPublicationStatus),
      dews: {
        score: dewsRow?.score ?? null,
        band: dewsRow?.band ?? null,
        computedAt: dewsRow?.computed_at ?? null,
        ageClassification: dewsRow
          ? classifyDewsAge(dewsRow.computed_at, nowSec, dewsPointer.status === "ok" ? dewsPointer.computedAt : null)
          : null,
        unavailableReason: dewsUnavailableReason,
      },
      peg: buildPegBlock({
        scAsset: stablecoinById.get(id),
        pegCoin: pegAnalytics.kind === "ok" ? pegAnalytics.pegDataById.get(id) : undefined,
        stablecoinsUnavailableReason,
        pegAnalyticsUnavailableReason,
        activeDepeg: activeDepegs.byId.get(id) ?? null,
        activeDepegsUnavailableReason,
        activeDepegRowUnreadable: activeDepegs.unreadableIds.has(id),
      }),
      ddr: buildDdrBlock(ddrRowById.get(id), ddrUnavailableReason, ddrOverlayFailures),
      liquidity: liquidity.block,
      redemption: redemption.block,
      controls,
      compliance,
    };
  }

  const freshness = summarizeRiskCheckFreshness(gradeRiskCheckDependencies({
    nowSec,
    safetyIndex,
    safetyPublicationStatus,
    dewsPointer,
    dewsRowsReadOk: dewsRowsRead.ok,
    stablecoinsCache,
    pegAnalytics,
    activeDepegsClock,
    activeDepegsUnavailableReason,
    ddr: { reason: ddrDependencyReason, snapshot: ddrSnapshot, view: ddrView, expired: ddrExpired },
    dex: { readOk: dexRead.ok, cohortUpdatedAt: dexCohortUpdatedAt, generationId: dexGenerationId },
    redemption: redemptionAdmission,
    complianceUpdatedAt,
  }), safetyPublicationStatus);
  const envelope = buildRiskCheckEnvelope(freshness, nowSec, {
    status: safetyPublicationStatus,
    generationId: safetyIndex.snapshot?.safetyScoreIdentity.publicationGenerationId ?? null,
  }, runwayValidUntilSec);

  const body: RiskCheckResponse = {
    schemaVersion: 1,
    assessedAt: nowSec,
    requestedCount,
    resolvedCount: resolvedIds.length,
    unresolved,
    assets,
    _meta: envelope.meta,
  };
  return jsonResponse(body, { headers: envelope.headers });
}
