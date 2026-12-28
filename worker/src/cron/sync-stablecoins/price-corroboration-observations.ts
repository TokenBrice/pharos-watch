import { readRecord } from "@shared/lib/type-guards";
import { z } from "zod";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { getCronSlotStartedAtForSchedule } from "@shared/lib/cron-jobs";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { getOnchainSupplyHoldReason, shareRateQuoteChain } from "@shared/lib/onchain-supply-probe";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { PriceObservedAtModeSchema } from "@shared/types/price";
import { getCache, setCacheIfNewer } from "../../lib/db-cache";
import { rethrowIfAborted } from "../../lib/abort";
import { logWorkerEventArgs } from "../../lib/structured-log";

export const PRICE_CORROBORATION_OBSERVATIONS_KEY = "price:corroboration-observations:v1";
export const DEX_REFRESH_CACHE_KEY = "price:dex-refresh:v1";
// Bound the handoff across hourly replacement; source TTLs remain independent.
const STAGING_MAX_AGE_SEC = (60 + 15) * 60;
/** Lead time from the :09/:24/:39/:54 staging slot to the next :15/:30/:45/:00 publication. */
export const STAGING_TO_NEXT_PUBLICATION_SEC =
  CRON_SCHEDULE_CADENCES.quarterHourly.intervalSec -
  (CRON_SCHEDULE_CADENCES.statusSelfCheckOffset.offsetSec % CRON_SCHEDULE_CADENCES.quarterHourly.intervalSec);
const ObservationSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  chain: z.string().optional(),
  target: z.string().optional(),
  upstreamKeys: z.array(z.string().min(1)).optional(),
  pricePoolKeys: z.array(z.string().min(1)).optional(),
  price: z.number().finite().positive(),
  recentActivity: z.object({
    evidence: z.literal("positive-volume-m5"),
    collectedAt: z.number().int().positive(),
  }).optional(),
  observedAt: z.number().int().positive().nullable(),
  observedAtMode: PriceObservedAtModeSchema.nullable(),
});
export type PriceCorroborationObservation = z.infer<typeof ObservationSchema>;

const DexScreenerSummarySchema = z.object({
  cohortSize: z.number().int().nonnegative(),
  attemptedBatches: z.number().int().nonnegative(),
  resolved: z.number().int().nonnegative(),
  failed: z.boolean(),
  /** Unresolved cohort assets whose missing price an active gap review covers. */
  acknowledgedCohort: z.number().int().nonnegative().optional(),
  /** Attempted batches that held only acknowledged assets. */
  acknowledgedBatches: z.number().int().nonnegative().optional(),
  errorClasses: z.array(z.string().min(1)).optional(),
}).refine(row => row.resolved + (row.acknowledgedCohort ?? 0) <= row.cohortSize &&
  (row.acknowledgedBatches ?? 0) <= row.attemptedBatches &&
  (row.resolved === 0 || row.attemptedBatches > 0));
export type DexScreenerSummary = z.infer<typeof DexScreenerSummarySchema>;

const DISABLED_STAGING_SOURCES = new Set([
  "alchemy-address",
  "moralis-prices",
  "birdeye-prices",
  "dexpaprika-address",
  "dexscreener-address",
]);

// Comparison evidence has no fallback source or local-fetch representation.
export const JUPITER_MIN_LIQUIDITY_USD = 50_000;
export const JUPITER_MAX_IDS_PER_REQUEST = 50;
export { overlapsJupiter } from "../../lib/price-publish-policy";

const JupiterCheckSchema = z.strictObject({
  id: z.string().min(1),
  mint: z.string().min(1),
  price: z.number().positive(),
  observedAt: z.number().int().positive(),
  blockId: z.number().int().positive(),
  liquidityUsd: z.number().min(JUPITER_MIN_LIQUIDITY_USD),
});
export type JupiterPriceCheck = z.infer<typeof JupiterCheckSchema>;

// Count secondary deployments too: an asset with multiple mints can make
// another asset's otherwise unique first deployment ambiguous.
const ambiguousMints = new Set<string>();
{
  const seen = new Set<string>();
  for (const meta of WORKER_ACTIVE_META_BY_ID.values()) {
    for (const row of [...meta.contracts ?? [], ...meta.tradedContracts ?? []]) {
      if (row.chain !== "solana") continue;
      if (seen.has(row.address)) ambiguousMints.add(row.address);
      seen.add(row.address);
    }
  }
}

export function jupiterCheckDeployment(id: string) {
  const meta = WORKER_ACTIVE_META_BY_ID.get(id);
  if (!meta || meta.flags.navToken || getOnchainSupplyHoldReason(id)) return null;
  const deployments = [...meta.contracts ?? [], ...meta.tradedContracts ?? []].filter(row => row.chain === "solana");
  if (deployments.length !== 1) return null;
  const { address: mint, decimals } = deployments[0];
  if (!mint || ambiguousMints.has(mint)) return null;
  return decimals != null && Number.isSafeInteger(decimals) && decimals >= 0 ? { mint, decimals } : null;
}

function readJupiterChecks(raw: unknown, slot: number, nowSec: number, summary: PriceObservationEffectiveness) {
  // Permit an early publication handoff without moving the block-time clock.
  const publication = getCronSlotStartedAtForSchedule("quarterHourly", (nowSec + 60) * 1_000);
  const leadSec = publication - slot;
  if (leadSec <= 0 || leadSec > 2 * STAGING_TO_NEXT_PUBLICATION_SEC) {
    summary.jupiterChecksStatus = "outside-handoff";
    return;
  }
  if (!Array.isArray(raw) || raw.length > 2 * JUPITER_MAX_IDS_PER_REQUEST) {
    summary.jupiterChecksStatus = "invalid";
    return;
  }
  if (!raw.length) {
    summary.jupiterChecksStatus = "empty";
    return;
  }
  const maxAge = getPricingSourceRegistryEntry("jupiter")?.maxTrustedAgeSec;
  const checks = new Map<string, JupiterPriceCheck>();
  const seen = new Set<string>();
  for (const value of raw) {
    const parsed = JupiterCheckSchema.safeParse(value);
    if (!parsed.success) continue;
    const row = parsed.data;
    if (seen.has(row.id)) {
      checks.delete(row.id);
      continue;
    }
    seen.add(row.id);
    if (jupiterCheckDeployment(row.id)?.mint !== row.mint || !maxAge ||
        row.observedAt > nowSec || nowSec - row.observedAt > maxAge) continue;
    checks.set(row.id, row);
  }
  summary.jupiterChecksStatus = checks.size === raw.length ? "ok" : "invalid";
  return checks;
}

// Producer-specific schema check: reject receiptless dexscreener-exact rows and
// recentActivity attached to non-dexscreener producers.
function hasValidProducerObservationShape(row: PriceCorroborationObservation): boolean {
  if (DISABLED_STAGING_SOURCES.has(row.source)) return false;
  if (row.source === "dexscreener-exact") {
    return Boolean(
      row.recentActivity &&
      row.recentActivity.evidence === "positive-volume-m5",
    );
  }
  return row.recentActivity == null;
}

// For exact-address display fallback the registry TTL bounds collection age.
function stagingClock(row: PriceCorroborationObservation): number | null {
  if (row.source === "dexscreener-exact") {
    if (!row.recentActivity || !row.chain || !row.target) return null;
    const { collectedAt } = row.recentActivity;
    if (row.observedAt === null && row.observedAtMode === "unknown") return collectedAt;
    return row.observedAt === collectedAt && row.observedAtMode === "local_fetch" ? collectedAt : null;
  }
  if (row.recentActivity) return null;
  return row.observedAtMode == null || row.observedAtMode === "unknown" ? null : row.observedAt;
}

/** Both v1 readers on rollback require a dated local fetch for qualified DEX activity. */
export function toV1PriceObservation(row: PriceCorroborationObservation): PriceCorroborationObservation {
  if (row.recentActivity && stagingClock(row) != null) {
    return { ...row, observedAt: row.recentActivity.collectedAt, observedAtMode: "local_fetch" };
  }
  return row;
}

function resolveEligibleStagingSourceMaxAgeSec(observation: PriceCorroborationObservation): number | null {
  if (!hasValidProducerObservationShape(observation)) return null;
  const source = getPricingSourceRegistryEntry(observation.source);
  const maxAge = source?.maxTrustedAgeSec;
  if (
    !isObservedPrice({ priceSource: observation.source, priceObservedAtMode: observation.observedAtMode }) ||
    !source ||
    source.isRetired ||
    source.trustTier === "cached_replay" ||
    (source.freshnessKind === "upstream" && source.requiresObservedAt && observation.observedAtMode !== "upstream") ||
    typeof maxAge !== "number" ||
    !Number.isFinite(maxAge) ||
    maxAge <= 0
  ) {
    return null;
  }
  return maxAge;
}

/**
 * Whether an observation fetched in a :09/:24/:39/:54 staging slot can still be
 * fresh when the next quarter-hour publication runs. Excludes sources whose
 * whole lifetime is at or below the staging-to-publication lead time (e.g.
 * 5-minute exact-pool/Mento routes) and quotes whose original clock will
 * already have expired by the next publication slot.
 */
function canObservationReachNextPublication(
  observation: PriceCorroborationObservation,
  slotStartedAt: number,
): boolean {
  const maxAge = resolveEligibleStagingSourceMaxAgeSec(observation);
  if (maxAge == null || maxAge <= STAGING_TO_NEXT_PUBLICATION_SEC) return false;
  const clock = stagingClock(observation);
  if (clock == null) return false;
  return clock + maxAge > slotStartedAt + STAGING_TO_NEXT_PUBLICATION_SEC;
}

export function filterStageablePriceObservations(
  observations: readonly PriceCorroborationObservation[],
  slotStartedAt: number,
): PriceCorroborationObservation[] {
  // Every pass now quotes a per-chain share price on one chain. The mark lets replay tell its rows from older ones.
  return observations.filter((observation) => canObservationReachNextPublication(observation, slotStartedAt))
    .map((observation) => {
      const chain = observation.chain ?? shareRateQuoteChain(observation.id);
      return chain ? { ...observation, chain } : observation;
    });
}

export interface PriceObservationEffectiveness {
  stagingStatus: "missing" | "future" | "expired" | "invalid" | "read-error" | "ok";
  stagingSlotStartedAt: number | null;
  hourlyStagingStatus?: PriceObservationEffectiveness["stagingStatus"];
  dexStagingStatus?: PriceObservationEffectiveness["stagingStatus"];
  dexScreenerSummary?: DexScreenerSummary;
  jupiterChecksStatus?: "ok" | "empty" | "invalid" | "outside-handoff";
  stagingAgeSec: number | null;
  loadedObservationCount: number | null;
  eligibleObservationCount: number;
  discarded: { sourceIneligible: number; unknownTime: number; futureTime: number; sourceExpired: number; superseded: number };
  publication: {
    alreadyPriced: number; assetAbsent: number; policyRejected: number;
    selected: number; notNeededAfterSelection: number;
  };
  minimumFreshnessHeadroomSec: number | null;
}

export async function writePriceCorroborationObservations(
  db: D1Database,
  observations: PriceCorroborationObservation[],
  slotStartedAt: number,
  signal?: AbortSignal,
): Promise<void> {
  await setCacheIfNewer(db, PRICE_CORROBORATION_OBSERVATIONS_KEY,
    JSON.stringify(observations.map(toV1PriceObservation)), slotStartedAt, signal);
}

interface LoadedPriceObservations {
  byId: Map<string, PriceCorroborationObservation[]>;
  summary: PriceObservationEffectiveness;
  jupiterChecks?: ReadonlyMap<string, JupiterPriceCheck>;
}

async function loadObservationCache(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
  key = PRICE_CORROBORATION_OBSERVATIONS_KEY,
): Promise<LoadedPriceObservations> {
  const byId = new Map<string, PriceCorroborationObservation[]>();
  const summary: PriceObservationEffectiveness = {
    stagingStatus: "missing", stagingSlotStartedAt: null, stagingAgeSec: null,
    loadedObservationCount: null, eligibleObservationCount: 0,
    discarded: { sourceIneligible: 0, unknownTime: 0, futureTime: 0, sourceExpired: 0, superseded: 0 },
    publication: { alreadyPriced: 0, assetAbsent: 0, policyRejected: 0, selected: 0, notNeededAfterSelection: 0 },
    minimumFreshnessHeadroomSec: null,
  };
  const result: LoadedPriceObservations = { byId, summary };
  try {
    const cached = await getCache(db, key, signal);
    if (!cached) return result;
    summary.stagingSlotStartedAt = cached.updatedAt;
    summary.stagingAgeSec = nowSec - cached.updatedAt;
    if (cached.updatedAt > nowSec) {
      summary.stagingStatus = "future";
      return result;
    }
    if (nowSec - cached.updatedAt >= STAGING_MAX_AGE_SEC) {
      summary.stagingStatus = "expired";
      return result;
    }
    summary.stagingStatus = "invalid";
    const payload: unknown = JSON.parse(cached.value);
    const dex = key === DEX_REFRESH_CACHE_KEY ? readRecord(payload) : null;
    const rawObservations = key === DEX_REFRESH_CACHE_KEY ? dex?.observations : payload;
    const checks = dex?.jupiterChecks;
    if (checks !== undefined) result.jupiterChecks = readJupiterChecks(checks, cached.updatedAt, nowSec, summary);
    if (!Array.isArray(rawObservations)) return result;
    // Batch outcomes belong to one refresh interval, even when older quotes remain eligible.
    if (
      dex?.dexScreenerSummary != null && Number.isSafeInteger(cached.updatedAt) &&
      summary.stagingAgeSec < CRON_SCHEDULE_CADENCES.statusSelfCheckOffset.intervalSec
    ) {
      const parsed = DexScreenerSummarySchema.safeParse(dex.dexScreenerSummary);
      if (parsed.success) summary.dexScreenerSummary = parsed.data;
    }
    summary.stagingStatus = "ok";
    summary.loadedObservationCount = rawObservations.length;
    for (const rawItem of rawObservations) {
      const parsedItem = ObservationSchema.safeParse(rawItem);
      if (!parsedItem.success) {
        summary.discarded.sourceIneligible++;
        continue;
      }
      const observation = parsedItem.data;
      const maxAge = resolveEligibleStagingSourceMaxAgeSec(observation);
      if (maxAge == null) {
        summary.discarded.sourceIneligible++;
        continue;
      }
      const clock = stagingClock(observation);
      if (clock == null) {
        summary.discarded.unknownTime++;
        continue;
      }
      if (clock > nowSec) {
        summary.discarded.futureTime++;
        continue;
      }
      const headroom = maxAge - (nowSec - clock);
      if (headroom <= 0) {
        summary.discarded.sourceExpired++;
        continue;
      }
      summary.eligibleObservationCount++;
      summary.minimumFreshnessHeadroomSec = Math.min(summary.minimumFreshnessHeadroomSec ?? headroom, headroom);
      const rows = byId.get(observation.id) ?? [];
      rows.push(observation.recentActivity ? { ...observation, observedAt: null, observedAtMode: "unknown" } : observation);
      byId.set(observation.id, rows);
    }
  } catch (error) {
    rethrowIfAborted(error, signal);
    if (summary.stagingStatus !== "invalid") summary.stagingStatus = "read-error";
    logWorkerEventArgs("handler", "warn", "[sync-stablecoins] Hourly price observations unavailable:", error);
  }
  return result;
}

export async function loadPriceCorroborationObservations(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
): Promise<LoadedPriceObservations> {
  const hourly = await loadObservationCache(db, nowSec, signal);
  const dex = await loadObservationCache(db, nowSec, signal, DEX_REFRESH_CACHE_KEY);
  for (const [id, observations] of dex.byId) {
    hourly.byId.set(id, [...(hourly.byId.get(id) ?? []), ...observations]);
  }
  let superseded = 0;
  for (const [id, observations] of hourly.byId) {
    const newestBySource = new Map<string, PriceCorroborationObservation>();
    for (const row of [...observations].sort((a, b) => stagingClock(b)! - stagingClock(a)!)) {
      if (newestBySource.has(row.source)) superseded++;
      else newestBySource.set(row.source, row);
    }
    // Older conflicting prices from the same source must never corroborate
    // another candidate or become fallback evidence after its newest row fails.
    hourly.byId.set(id, [...newestBySource.values()]);
  }
  const summary = hourly.summary;
  summary.hourlyStagingStatus = summary.stagingStatus;
  summary.dexStagingStatus = dex.summary.stagingStatus;
  if (dex.summary.jupiterChecksStatus) summary.jupiterChecksStatus = dex.summary.jupiterChecksStatus;
  if (dex.jupiterChecks) hourly.jupiterChecks = dex.jupiterChecks;
  if (dex.summary.stagingStatus === "ok") {
    if (dex.summary.dexScreenerSummary) summary.dexScreenerSummary = dex.summary.dexScreenerSummary;
    summary.stagingStatus = "ok";
    summary.stagingSlotStartedAt = Math.max(summary.hourlyStagingStatus === "ok" ? summary.stagingSlotStartedAt ?? 0 : 0, dex.summary.stagingSlotStartedAt ?? 0);
    summary.stagingAgeSec = nowSec - summary.stagingSlotStartedAt;
    summary.loadedObservationCount = (summary.loadedObservationCount ?? 0) + (dex.summary.loadedObservationCount ?? 0);
  }
  for (const reason of ["sourceIneligible", "unknownTime", "futureTime", "sourceExpired"] as const) {
    summary.discarded[reason] += dex.summary.discarded[reason];
  }
  summary.discarded.superseded = superseded;
  summary.eligibleObservationCount = [...hourly.byId.values()].reduce((count, rows) => count + rows.length, 0);
  summary.minimumFreshnessHeadroomSec = null;
  for (const rows of hourly.byId.values()) {
    for (const row of rows) {
      const headroom = getPricingSourceRegistryEntry(row.source)!.maxTrustedAgeSec! - (nowSec - stagingClock(row)!);
      summary.minimumFreshnessHeadroomSec = Math.min(summary.minimumFreshnessHeadroomSec ?? Infinity, headroom);
    }
  }
  return hourly;
}
