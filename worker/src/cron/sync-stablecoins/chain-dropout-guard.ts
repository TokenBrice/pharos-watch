import { readRecord } from "@shared/lib/type-guards";
import { SUPPLY_PERIMETER_CHANGES } from "@shared/lib/supply-perimeter-changes";
import { z } from "zod";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { canonicalizeChainCirculating, normalizeChainSupplyValue } from "@shared/lib/chains/circulating";
import { CHAIN_META, resolveChainId } from "@shared/types/chain-identity";
import { pegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import { getCirculatingRawOrNull, SUPPLEMENTAL_RESTORE_MAX_AGE_SEC, SUPPLEMENTAL_RESTORE_MAX_FUTURE_SKEW_SEC, type SupplyChangeBaselines } from "@shared/lib/supply";
import { REVIEWED_ONCHAIN_SUPPLY_PLANS, reviewedMissingLeg, selectCuratedAggregateOnchainSupplyProbeContracts } from "@shared/lib/onchain-supply-probe";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { FIXED_PEG_SEVERE_DOWNSIDE_RATIO } from "@shared/lib/pricing-source-policy";
import type { SupplyChainGuardProvenance } from "@shared/types/supply";
import { buildChainRpcs, registryRpcEndpoints, type ChainRpcConfig } from "../../lib/chain-registry";
import { getCache } from "../../lib/db-cache";
import { fetchTextWithRetry } from "../../lib/fetch-retry";
import { DEFILLAMA_BASE, USER_AGENT } from "../../lib/constants";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { logWorkerEvent } from "../../lib/structured-log";
import { fetchErc20TotalSupply } from "../reserve-adapters/onchain";
import { fetchSolanaTokenSupply } from "../../lib/chain-observation";
import { getPegReferencePriceUsd } from "./supply-gap-reconciliation";
import { supplyObservationClock } from "./supply-restore";
import { pendingCarriedSupplyBaselines, type PeggedAsset } from "../../lib/pegged-asset";
import { REVIEWED_CHAIN_SUPPLY_COLLAPSES } from "./chain-dropout-seed";
import { fetchCuratedAggregateOnChainMcap, fetchListedChainSupplyUsd, toPublicChainCirculating } from "./supplemental-assets/onchain-supply";

export const CHAIN_DROPOUT_STATE_KEY = "sync-stablecoins:chain-dropout-state";
export const CHAIN_DROPOUT_POLICY = {
  minBaselineUsd: 1_000_000,
  collapseRatio: 0.5,
  quarantineDeficitRatio: 0.02,
  // Past the carry ceiling, a deficit at most this share of the vetted whole-asset total publishes
  // the observed remainder as explicit partial coverage; a larger share keeps supply unavailable.
  partialCoverageMaxDeficitRatio: 0.05,
  chartMaxAgeSec: 48 * 3600,
  chartRefetchSec: 3600,
  maxHistoryFetches: 8,
  solanaReadTimeoutMs: 20_000,
  // A chain read confirms the provider's lower value when the two agree within this share of it.
  confirmToleranceRatio: 0.05,
  maxConfirmPairs: 4,
  confirmTimeoutMs: 15_000,
} as const;

export const CHAIN_DROPOUT_ONCHAIN_ROSTER = Object.entries(REVIEWED_ONCHAIN_SUPPLY_PLANS)
  .flatMap(([assetId, plan]) => (plan.aggregateContracts ?? plan.repairContracts ?? [])
    .filter((deployment) => deployment.dropoutRepair)
    .map((deployment) => ({ assetId, chainId: deployment.chain })));
const TimestampSchema = z.number().int().nonnegative();
const PairStateSchema = z.object({
  assetId: z.string(),
  chainLabel: z.string(),
  chainId: z.string().optional(),
  baselineUsd: z.number().finite().nonnegative(),
  baselineObservedAt: TimestampSchema,
  // `seed` stays readable: pairs written before the 2026-11-09 seed lapse may still carry it.
  baselineSource: z.enum(["state", "seed", "list-prev-day"]),
  quarantinedSince: TimestampSchema.nullable(),
  chartPoint: z.object({ valueUsd: z.number().finite().nonnegative(), pointDate: TimestampSchema, fetchedAt: TimestampSchema }).optional(),
  // Failed/invalid chart reads also consume the hourly attempt budget, without claiming an observation.
  chartAttemptedAt: TimestampSchema.optional(),
  // Set when a flagged pair is released at a confirmed level (corroboration, reviewed release or
  // immaterial chart release). Such a pair is never pruned, so a confirmed low baseline is never
  // replaced by an aged previous-day value.
  releasedAt: TimestampSchema.optional(),
  // Attribution became ambiguous (a concurrent healthy-chain gain could explain the drop). While the
  // pair stays flagged, repairs stay withheld and a material drop holds this pre-ambiguity vetted
  // whole-asset total: once the inflated healthy chain becomes its own baseline, the gain is invisible.
  ambiguousSince: TimestampSchema.optional(),
  // `null`: no complete coherent total was available when attribution became ambiguous (R1), so a
  // material drop publishes unavailable supply rather than a partial sum.
  heldTotalUsd: z.number().finite().nonnegative().nullable().optional(),
  // An incomplete fill-default perimeter stays blocked until a clean observation or complete native replacement.
  fillDefaultCarryBlocked: z.literal(true).optional(),
  // Since Pricing v7.61 an upward move is held here, never in `baselineUsd`, until a second distinct run confirms it
  // (`acceptHealthyObservation`). Rollback: older Workers reject these keys (strict schema), so strip them first.
  pendingIncreaseUsd: z.number().finite().nonnegative().optional(),
  pendingIncreaseAt: TimestampSchema.optional(),
}).strict();
export const ChainDropoutStateSchema = z.object({ version: z.literal(1), pairs: z.record(z.string(), PairStateSchema) }).strict();
export type ChainDropoutState = z.infer<typeof ChainDropoutStateSchema>;
type PairState = z.infer<typeof PairStateSchema>;
type ChainEvidence = SupplyChainGuardProvenance["chains"][number];
export interface SupplyChainGuardResult {
  flagged: number;
  repaired: number;
  quarantinedAssetIds: string[];
  unavailableAssetIds: string[];
  historyFetches: number;
  stateReadFailed: boolean;
  state: ChainDropoutState;
}

function resolveCanonicalChainId(
  label: string,
  row: NonNullable<PeggedAsset["chainCirculating"]>[string],
): string | undefined {
  return canonicalizeChainCirculating({ [label]: row }).keys().next().value;
}

function resetPairIncident(
  pair: PairState,
  release?: {
    baselineUsd: number;
    observedAt: number;
    baselineSource?: PairState["baselineSource"];
    releasedAt?: number;
    clearPendingIncrease?: boolean;
  },
): void {
  if (release) {
    pair.baselineUsd = release.baselineUsd;
    pair.baselineObservedAt = release.observedAt;
    if (release.baselineSource) pair.baselineSource = release.baselineSource;
    if (release.releasedAt != null) pair.releasedAt = release.releasedAt;
    if (release.clearPendingIncrease) {
      delete pair.pendingIncreaseUsd;
      delete pair.pendingIncreaseAt;
    }
  }
  pair.quarantinedSince = null;
  delete pair.ambiguousSince;
  delete pair.heldTotalUsd;
}

interface AssetConservation {
  gains: number;
  vettedTotal: number;
  vettedComplete: boolean;
}

function pairKey(assetId: string, identity: string): string {
  return JSON.stringify([assetId, identity]);
}

const PairKeySchema = z.tuple([z.string(), z.string()]);

export function hasChainDropoutBaseline(state: ChainDropoutState, assetId: string, chainId: string): boolean {
  return (state.pairs[pairKey(assetId, chainId)]?.baselineUsd ?? 0) > 0;
}

/** A reviewed missing leg (ADR-8(e)) is guarded at any size: its failed read must not publish as a fall. */
function baselineFloorUsd({ assetId, chainId }: Pick<PairState, "assetId" | "chainId">): number {
  return reviewedMissingLeg(assetId, chainId) ? 1 : CHAIN_DROPOUT_POLICY.minBaselineUsd;
}

function pairIdentity(key: string): string {
  return PairKeySchema.parse(JSON.parse(key) as unknown)[1];
}
function warn(event: string, message: string, metadata: Record<string, unknown>, error?: unknown): void {
  logWorkerEvent({ scope: "lib", job: "sync-stablecoins", level: "warn", event, message, metadata, ...(error ? { error } : {}) });
}

export async function loadChainDropoutState(db: D1Database, signal?: AbortSignal): Promise<{ state: ChainDropoutState; stateReadFailed: boolean }> {
  try {
    const cached = await getCache(db, CHAIN_DROPOUT_STATE_KEY, signal);
    return { state: cached ? ChainDropoutStateSchema.parse(JSON.parse(cached.value)) : { version: 1, pairs: {} }, stateReadFailed: false };
  } catch (error) {
    rethrowIfAborted(error, signal);
    warn("supply-chain-guard-state-read-failed", "Chain dropout state unavailable; bootstrap only and retain persisted state", { reason: "state-read-failed" }, error);
    return { state: { version: 1, pairs: {} }, stateReadFailed: true };
  }
}

/** Half of D1's 2 MB row limit: a value D1 would reject must never roll the supply publication back. */
const CHAIN_DROPOUT_STATE_MAX_BYTES = 1_000_000;

export type ChainDropoutStateMissingReason = "state-read-failed" | "state-invalid" | "state-oversized";
export type SerializedChainDropoutState = { value: string } | { missingReason: ChainDropoutStateMissingReason };

/**
 * Validated before the supply batch it joins. A state that cannot be published leaves the older row in place
 * and names why: the next run reconciles that row with the publication (`recoverStateFromPublication`).
 */
export function serializeChainDropoutState(result: Pick<SupplyChainGuardResult, "state" | "stateReadFailed">): SerializedChainDropoutState {
  if (result.stateReadFailed) return { missingReason: "state-read-failed" };
  const parsed = ChainDropoutStateSchema.safeParse(result.state);
  const value = parsed.success ? JSON.stringify(parsed.data) : null;
  const bytes = value == null ? null : new TextEncoder().encode(value).byteLength;
  if (value != null && bytes! <= CHAIN_DROPOUT_STATE_MAX_BYTES) return { value };
  const missingReason = value == null ? "state-invalid" : "state-oversized";
  warn("supply-chain-guard-state-unpublishable", "Publishing supply without a chain dropout state for this generation", { reason: missingReason, bytes });
  return { missingReason };
}

interface Candidate {
  asset: PeggedAsset;
  labels: string[];
  pegKey: string;
  state: PairState;
  evidence: ChainEvidence;
  resolved: boolean;
  /** First-detection clock of the pair's current flag; survives a release that is later withheld. */
  firstFlaggedAt: number;
}

/**
 * A healthy observation moves the baseline down at once, but up only on confirmation: a one-run provider spike
 * admitted as the baseline would make the next honest observation read as a collapse (#2519). The first higher
 * observation is held as pending; a later run within two sync intervals that again observes the chain above the
 * baseline raises it to the lower of the two observations (with that observation's clock) and holds any remaining
 * rise as the next pending step. No provider history (`prevDay`) or aggregate conservation confirms a rise.
 */
function acceptHealthyObservation(pair: PairState, current: number, pending: { valueUsd: number; at: number } | null, now: number): void {
  if (current > pair.baselineUsd) {
    if (!pending || pending.at >= now || now - pending.at > 2 * CRON_INTERVALS["sync-stablecoins"]) {
      pair.pendingIncreaseUsd = current;
      pair.pendingIncreaseAt = now;
      return;
    }
    const confirmed = Math.min(pending.valueUsd, current);
    Object.assign(pair, { baselineUsd: confirmed, baselineObservedAt: confirmed === current ? now : pending.at, baselineSource: "state" });
    if (current > confirmed) Object.assign(pair, { pendingIncreaseUsd: current, pendingIncreaseAt: now });
    return;
  }
  Object.assign(pair, { baselineUsd: current, baselineObservedAt: now, baselineSource: "state" });
}

function setChainCurrent(candidate: Candidate, value: number | null): void {
  const rows = candidate.asset.chainCirculating!;
  // Alias rows represent one canonical pair. Allocate the single admitted repair once, never per alias.
  const weights = candidate.labels.map((label) => normalizeChainSupplyValue(rows[label].circulatingPrevDay) ?? 0);
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
  candidate.labels.forEach((label, index) => {
    rows[label].current = value == null ? null : weightTotal > 0 ? value * (weights[index] / weightTotal) : index === 0 ? value : 0;
  });
}
type ChainHistoryBucket = "circulatingPrevDay" | "circulatingPrevWeek" | "circulatingPrevMonth";
/**
 * The provider aggregate's history buckets sum only the chains present in this packet, while a carried
 * chain enters the headline at its frozen baseline. A bucket therefore keeps the provider's meaning only
 * when that chain's own packet row still observed exactly the carried baseline (the carried chain's
 * window change is then zero). An absent row (BUIDL/TRYB) or a bucket that has aged away from the
 * baseline would pair the carried total against a different composition and must stay unavailable (R1).
 */
function carriedHistoryBucketObserved(
  asset: PeggedAsset,
  unrepaired: readonly Candidate[],
  key: ChainHistoryBucket,
): boolean {
  const canonical = canonicalizeChainCirculating(asset.chainCirculating);
  return unrepaired.every((candidate) => {
    const bucket = candidate.state.chainId
      ? canonical.get(candidate.state.chainId)?.[key]
      : normalizeChainSupplyValue(asset.chainCirculating?.[candidate.state.chainLabel]?.[key]);
    return bucket != null && bucket === candidate.state.baselineUsd;
  });
}
function repair(candidate: Candidate, valueUsd: number, observedAt: number, resolution: "onchain-total-supply" | "defillama-chain-history"): void {
  setChainCurrent(candidate, valueUsd);
  candidate.asset.circulating![candidate.pegKey] = (candidate.asset.circulating![candidate.pegKey] ?? 0) + valueUsd - (candidate.evidence.listCurrentUsd ?? 0);
  candidate.evidence.resolution = resolution;
  candidate.evidence.repairedCurrentUsd = valueUsd;
  candidate.evidence.observedAt = observedAt;
  candidate.evidence.observedAtKind = resolution === "onchain-total-supply" ? "local-read" : "upstream";
  candidate.resolved = true;
}

async function readOnchain(candidate: Candidate, chainRpcs: Map<string, ChainRpcConfig>, fxFallbackRates?: Record<string, number>, signal?: AbortSignal): Promise<number | null> {
  const { assetId, chainId } = candidate.state;
  if (!CHAIN_DROPOUT_ONCHAIN_ROSTER.some((entry) => entry.assetId === assetId && entry.chainId === chainId)) return null;
  if (!chainId || !CHAIN_META[chainId]) return null;
  const meta = WORKER_ACTIVE_META_BY_ID.get(assetId);
  const contracts = meta?.contracts?.filter((contract) => contract.chain === chainId) ?? [];
  const config = chainRpcs.get(chainId);
  const endpoints = registryRpcEndpoints(config);
  const urls = endpoints.filter((endpoint) => endpoint.operator !== "dwellir").map((endpoint) => endpoint.url);
  const supplyFallback = meta && selectCuratedAggregateOnchainSupplyProbeContracts(meta)
    ?.find(({ config: profile }) => profile.chain === chainId)?.config.fallbackRpcUrl;
  const fallbackUrl = urls[1] ?? (supplyFallback !== urls[0] ? supplyFallback : undefined);
  const priceUsd = getPegReferencePriceUsd(assetId, candidate.pegKey, fxFallbackRates);
  if (contracts.length !== 1 || urls.length === 0 || priceUsd == null) return null;
  const contract = contracts[0];
  if (contract.kind === "native-denom" || contract.decimals == null) return null;
  try {
    const parentSignal = signal ?? new AbortController().signal;
    const readSignal = chainId === "solana"
      ? AbortSignal.any([parentSignal, AbortSignal.timeout(CHAIN_DROPOUT_POLICY.solanaReadTimeoutMs)])
      : parentSignal;
    const raw = chainId === "solana"
      ? await fetchSolanaTokenSupply(contract.address, readSignal, undefined, urls[0], fallbackUrl)
      : await fetchErc20TotalSupply({ kind: "onchain-evm", chain: chainId, rpcMode: "public-rpc" }, contract.address, readSignal, undefined, urls[0], fallbackUrl);
    throwIfAborted(readSignal);
    if (raw == null) return null;
    const usd = Number(raw) / 10 ** contract.decimals * priceUsd;
    return Number.isFinite(usd) && usd >= 0 ? usd : null;
  } catch (error) {
    rethrowIfAborted(error, signal);
    warn("supply-chain-guard-onchain-failed", "Reviewed chain supply read failed; trying chain history", { assetId, chainId }, error);
    return null;
  }
}

async function readChart(candidate: Candidate, now: number, signal?: AbortSignal): Promise<void> {
  const llamaId = WORKER_ACTIVE_META_BY_ID.get(candidate.state.assetId)?.llamaId;
  if (!llamaId) return;
  candidate.state.chartAttemptedAt = now;
  const { providerChain } = reviewedMissingLeg(candidate.state.assetId, candidate.state.chainId) ?? {};
  const chartLabel = providerChain ? CHAIN_META[providerChain]!.name : candidate.state.chainLabel;
  try {
    const result = await fetchTextWithRetry(`${DEFILLAMA_BASE}/stablecoincharts/${encodeURIComponent(chartLabel)}?stablecoin=${encodeURIComponent(llamaId)}`, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal }, 0);
    if (!result?.response.ok) return;
    const payload: unknown = JSON.parse(result.body);
    if (!Array.isArray(payload)) return;
    // The latest dated point must itself be valid: never walk back past a bad latest observation.
    let latest: { date: number; buckets: unknown } | undefined;
    for (const entry of payload as unknown[]) {
      const point = readRecord(entry);
      if (!point) continue;
      const date = Number(point.date);
      const seconds = date > 1e12 ? date / 1000 : date;
      if (!Number.isInteger(seconds) || seconds < 0) continue;
      if (!latest || seconds > latest.date) latest = { date: seconds, buckets: point.totalCirculatingUSD };
    }
    if (!latest || !latest.buckets || typeof latest.buckets !== "object" || Array.isArray(latest.buckets)) return;
    const value = (latest.buckets as Record<string, unknown>)[candidate.pegKey];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return;
    candidate.state.chartPoint = { valueUsd: value, pointDate: latest.date, fetchedAt: now };
  } catch (error) {
    rethrowIfAborted(error, signal);
    warn("supply-chain-guard-history-failed", "Chain chart unavailable; retaining dropout quarantine", { assetId: candidate.state.assetId, chainLabel: candidate.state.chainLabel }, error);
  }
}

/**
 * R2: an unreadable state row must neither release quarantines nor resurrect disproven baselines.
 * Rebuild pairs from the last accepted publication: guarded chains from `supplyChainGuard` provenance
 * (frozen baseline, first detection, held ambiguous total, or a confirmed native-low level). Reconcile
 * retained pairs too: a failed state write may leave them behind the publication. Then recover every
 * other published chain current except the CoinGecko gap-fill remainder as its accepted level,
 * including a confirmed low/zero whose guard sidecar disappeared once the chain stopped being flagged.
 * One exception: a reviewed `retire-baseline` entry is
 * code, not state, so it removes a recovered pair holding exactly its reviewed baseline on this run too.
 * A `stale` pair counts as missing (the state write after that publication may have failed), but only a
 * guarded chain or a fresh DefiLlama list row replaces it; a replaced pair leaves `stale` and is compared.
 */
function recoverStateFromPublication(state: ChainDropoutState, previousAssetsById: ReadonlyMap<string, PeggedAsset>, now: number, stale: Set<string>): void {
  for (const previous of previousAssetsById.values()) {
    const assetId = String(previous.id);
    const guard = previous.supplyChainGuard;
    const guardedKeys = new Set<string>();
    const listRows = !previous.supplyRestored && ["defillama", "defillama-chain-repair", "coingecko-gap-fill"].includes(previous.supplySource ?? "defillama");
    const fillDefaultCarryBlocked = previous.supplyUnavailableReason === "supply-chain-dropout"
      && getCirculatingRawOrNull(previous) == null
      && (!guard || guard.status === "unavailable");
    if (fillDefaultCarryBlocked) {
      for (const [key, pair] of Object.entries(state.pairs)) {
        if (pair.assetId === assetId && !stale.has(key)) pair.fillDefaultCarryBlocked = true;
      }
    }
    if (guard) {
      const heldTotal = guard.concurrentGainUsd != null && guard.status === "quarantined" ? getCirculatingRawOrNull(previous) : null;
      for (const chain of guard.chains) {
        const key = pairKey(assetId, chain.chainId ?? `label:${chain.chainLabel}`);
        guardedKeys.add(key);
        const existing = state.pairs[key];
        const staleRemoved = existing != null && stale.delete(key);
        const identity = {
          assetId, chainLabel: chain.chainLabel,
          ...(chain.chainId ? { chainId: chain.chainId } : {}),
          ...(fillDefaultCarryBlocked ? { fillDefaultCarryBlocked: true as const } : {}),
        };
        // A published native-low corroboration released the pair at the native amount: recover that
        // confirmed level, never the old positive baseline it disproved.
        const { repairedCurrentUsd, observedAt } = chain;
        const confirmedLow = chain.resolution === "onchain-total-supply" && repairedCurrentUsd != null && observedAt != null
          && repairedCurrentUsd <= CHAIN_DROPOUT_POLICY.collapseRatio * chain.baselineUsd;
        const publishedQuarantinedSince = chain.reviewedExclusion?.quarantinedSince ?? guard.quarantinedSince;
        const samePublishedBaseline = existing != null
          && existing.baselineObservedAt === chain.baselineObservedAt
          && existing.baselineUsd === chain.baselineUsd;
        const matchesPublishedIncident = publishedQuarantinedSince != null && (samePublishedBaseline
          || (existing != null && existing.baselineObservedAt <= publishedQuarantinedSince
            && (existing.releasedAt == null || existing.releasedAt < publishedQuarantinedSince)));
        const retained = existing != null && !staleRemoved;
        if (confirmedLow && (!retained || (observedAt >= existing.baselineObservedAt
          && (existing.releasedAt == null || observedAt > existing.releasedAt)))) {
          state.pairs[key] = { ...identity, baselineUsd: repairedCurrentUsd, baselineObservedAt: observedAt, baselineSource: "state", quarantinedSince: null, releasedAt: observedAt };
          continue;
        }
        if (retained) {
          if (!confirmedLow && matchesPublishedIncident) {
            const pairQuarantinedSince = Math.max(existing.baselineObservedAt, publishedQuarantinedSince);
            if (existing.quarantinedSince == null
              || (publishedQuarantinedSince >= existing.baselineObservedAt && publishedQuarantinedSince < existing.quarantinedSince)) {
              existing.quarantinedSince = pairQuarantinedSince;
            }
            if (guard.concurrentGainUsd != null) {
              if (existing.ambiguousSince == null) {
                existing.ambiguousSince = pairQuarantinedSince;
                existing.heldTotalUsd = heldTotal;
              } else {
                if (publishedQuarantinedSince >= existing.baselineObservedAt && publishedQuarantinedSince < existing.ambiguousSince) {
                  existing.ambiguousSince = publishedQuarantinedSince;
                }
                if (heldTotal == null || existing.heldTotalUsd === null) existing.heldTotalUsd = null;
                else if (existing.heldTotalUsd == null || heldTotal < existing.heldTotalUsd) existing.heldTotalUsd = heldTotal;
              }
            }
          }
          continue;
        }
        state.pairs[key] = {
          ...identity,
          baselineUsd: chain.baselineUsd,
          baselineObservedAt: chain.baselineObservedAt,
          baselineSource: "state",
          quarantinedSince: Math.max(chain.baselineObservedAt, publishedQuarantinedSince ?? now),
          ...(guard.concurrentGainUsd != null ? { ambiguousSince: Math.max(chain.baselineObservedAt, guard.quarantinedSince ?? now) } : {}),
          ...(guard.concurrentGainUsd != null ? { heldTotalUsd: heldTotal } : {}),
        };
      }
    }
    const rows = previous.chainCirculating ?? {};
    const canonical = canonicalizeChainCirculating(rows);
    for (const [label, row] of Object.entries(rows)) {
      const chainId = resolveCanonicalChainId(label, row);
      const leg = previous.supplyMissingLegs?.legs.find((entry) => entry.chainId === chainId);
      const observedAt = leg?.observedAt ?? previous.supplyObservedAt ?? now;
      // An aggregate remainder is not a provider chain observation or a dropout baseline.
      if (chainId && chainId === previous.supplyGapFill?.missingChainId) continue;
      const key = pairKey(assetId, chainId ?? `label:${label}`);
      const existing = state.pairs[key];
      const current = chainId ? canonical.get(chainId)?.current : normalizeChainSupplyValue(row.current);
      if (current == null) continue;
      const publishedRelease = existing != null && listRows && !fillDefaultCarryBlocked && !guardedKeys.has(key)
        && (previous.supplyObservedAt == null
          || (previous.supplyObservedAt >= existing.baselineObservedAt
            && (existing.quarantinedSince == null || previous.supplyObservedAt >= existing.quarantinedSince)
            && (existing.releasedAt == null || previous.supplyObservedAt >= existing.releasedAt)))
        && (existing.quarantinedSince != null
          || (current <= CHAIN_DROPOUT_POLICY.collapseRatio * existing.baselineUsd
            && existing.baselineUsd >= baselineFloorUsd(existing)));
      // A published leg outranks a zero baseline that a failed state write left behind.
      const unseededLeg = leg != null && existing != null && !(existing.baselineUsd > 0);
      if (existing && !unseededLeg && !(listRows && stale.has(key)) && !publishedRelease) continue;
      stale.delete(key);
      const confirmedDrop = publishedRelease && current <= CHAIN_DROPOUT_POLICY.collapseRatio * existing.baselineUsd;
      state.pairs[key] = {
        assetId, chainLabel: label, ...(chainId ? { chainId } : {}),
        baselineUsd: current, baselineObservedAt: observedAt, baselineSource: "state",
        quarantinedSince: null, ...(confirmedDrop ? { releasedAt: observedAt } : {}),
      };
    }
  }
}

function prepareDropoutState(
  state: ChainDropoutState,
  previousAssetsById: ReadonlyMap<string, PeggedAsset> | undefined,
  now: number,
): Set<string> {
  // A stale pair is older than the carry allowance relative to the previous run (the loaded state's newest
  // valid clock, never wall time, so a sync outage ages nothing), unquarantined and unreleased: it was last
  // written by a run that skipped its asset (out of scope, gap-filled or restored) and is no baseline. A change
  // during an absence longer than the carry allowance is therefore absorbed, not flagged. Judged on the loaded
  // state only; the previous publication replaces a stale pair first, and only the rest relearn from the row.
  // Only coins without a DefiLlama detail provider qualify: the guard skipped them before v6.81, so their pairs
  // were never refreshed; pairs of coins it always evaluated keep their recovery, baseline and comparison logic.
  const stateClock = Math.max(...Object.values(state.pairs).map((pair) => pair.baselineObservedAt)
    .filter((clock) => clock <= now + SUPPLEMENTAL_RESTORE_MAX_FUTURE_SKEW_SEC));
  const newlyGuarded = (assetId: string) => {
    const meta = WORKER_ACTIVE_META_BY_ID.get(assetId);
    return meta != null && meta.detailProvider !== "defillama";
  };
  const staleKeys = new Set(Object.keys(state.pairs).filter((key) => state.pairs[key].quarantinedSince == null
    && state.pairs[key].releasedAt == null && stateClock - state.pairs[key].baselineObservedAt > SUPPLEMENTAL_RESTORE_MAX_AGE_SEC
    && newlyGuarded(state.pairs[key].assetId)));
  if (previousAssetsById) recoverStateFromPublication(state, previousAssetsById, now, staleKeys);
  // A label pair whose chain has since been registered is that chain's pair. Left as `label:`, it reads as an
  // omitted identity, nulls the registered row and stays flagged forever. The chain's own pair wins.
  for (const [key, pair] of Object.entries(state.pairs)) {
    const chainId = pair.chainId == null ? resolveChainId(pair.chainLabel) : null;
    if (!chainId) continue;
    delete state.pairs[key];
    const chainKey = pairKey(pair.assetId, chainId);
    if (!state.pairs[chainKey]) {
      state.pairs[chainKey] = { ...pair, chainId };
      if (staleKeys.has(key)) staleKeys.add(chainKey);
    }
    staleKeys.delete(key);
  }
  // A reviewed retirement removes the pair, persisted or recovered, only while it holds exactly the reviewed
  // baseline (same observation clock and stored value); a different clock or value keeps its guard. It runs
  // outside the per-asset loop, which skips gap-filled assets.
  for (const entry of REVIEWED_CHAIN_SUPPLY_COLLAPSES) {
    const key = pairKey(entry.assetId, entry.chainId), pair = state.pairs[key];
    if (entry.policy === "retire-baseline" && entry.reviewedAt <= now && pair
      && pair.baselineObservedAt === entry.baselineObservedAt && pair.baselineUsd === entry.baselineUsd) delete state.pairs[key];
  }
  return staleKeys;
}

function collectDropoutCandidates(
  assets: PeggedAsset[],
  state: ChainDropoutState,
  staleKeys: Set<string>,
  now: number,
  skipAssetIds: ReadonlySet<string> | undefined,
  result: SupplyChainGuardResult,
): {
  candidates: Candidate[];
  fillDefaultAssets: Map<PeggedAsset, number>;
  conservation: Map<PeggedAsset, AssetConservation>;
} {
  const candidates: Candidate[] = [];
  const fillDefaultAssets = new Map<PeggedAsset, number>();
  // Per asset: same-run gains on healthy chains, and the pre-run vetted whole-asset total
  // (each chain at its persisted/prev-day reference, before this run moves any baseline).
  const conservation = new Map<PeggedAsset, AssetConservation>();
  const knownPairsByAssetId = new Map<string, PairState[]>();
  for (const [key, pair] of Object.entries(state.pairs)) {
    if ((pair.baselineUsd < baselineFloorUsd(pair) && pair.quarantinedSince == null) || staleKeys.has(key)) continue;
    const pairs = knownPairsByAssetId.get(pair.assetId) ?? [];
    pairs.push(pair);
    knownPairsByAssetId.set(pair.assetId, pairs);
  }
  for (const asset of assets) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(String(asset.id));
    // Scope is list-supplied supply, whatever the detail provider: a `llamaId` plus a DefiLlama (or not yet
    // defaulted) source. The llamaId excludes supplemental rows that carry `defillama` from another endpoint.
    if (!meta || !meta.llamaId || asset.frozen || asset.supplyRestored || skipAssetIds?.has(meta.id) || (asset.supplySource && asset.supplySource !== "defillama")) continue;
    const pegKey = asset.pegType ?? pegTypeFromCurrency(meta.flags.pegCurrency);
    if (!pegKey) continue;
    if (getCirculatingRawOrNull(asset) == null) continue;
    if (meta.flags.pegCurrency === "USD" && asset.priceListFillDefault
      && asset.priceListFillDefault.value < FIXED_PEG_SEVERE_DOWNSIDE_RATIO) fillDefaultAssets.set(asset, getCirculatingRawOrNull(asset)!);
    if (!fillDefaultAssets.has(asset)) {
      for (const pair of Object.values(state.pairs)) if (pair.assetId === meta.id) delete pair.fillDefaultCarryBlocked;
    }
    conservation.set(asset, { gains: 0, vettedTotal: 0, vettedComplete: true });
    const rows = asset.chainCirculating ?? (asset.chainCirculating = {});
    const groups = new Map<string, { chainId?: string; labels: string[] }>();
    for (const [label, row] of Object.entries(rows)) {
      const chainId = resolveCanonicalChainId(label, row);
      const identity = chainId ?? `label:${label}`;
      const group = groups.get(identity);
      if (group) group.labels.push(label);
      else groups.set(identity, { chainId, labels: [label] });
    }
    // Omission is unavailable, not a release. Feed known material/quarantined
    // identities through exactly the same repair, ambiguity and carry policies.
    for (const pair of knownPairsByAssetId.get(meta.id) ?? []) {
      const identity = pair.chainId ?? `label:${pair.chainLabel}`;
      if (groups.has(identity)) continue;
      rows[pair.chainLabel] = { current: null };
      groups.set(identity, { chainId: pair.chainId, labels: [pair.chainLabel] });
      if (!asset.chains?.includes(pair.chainLabel)) asset.chains = [...(asset.chains ?? []), pair.chainLabel];
    }
    // A stale pair (see `staleKeys`) is no baseline: relearn it from this row before any comparison,
    // or drop it when the row is absent or unobserved.
    for (const key of staleKeys) if (state.pairs[key]?.assetId === meta.id && !groups.has(pairIdentity(key))) {
      delete state.pairs[key];
      if (fillDefaultAssets.has(asset)) conservation.get(asset)!.vettedComplete = false;
    }
    const canonical = canonicalizeChainCirculating(rows);
    for (const [identity, group] of groups) {
      const label = group.labels[0];
      const observation = group.chainId ? canonical.get(group.chainId)! : { current: normalizeChainSupplyValue(rows[label].current), circulatingPrevDay: normalizeChainSupplyValue(rows[label].circulatingPrevDay) ?? undefined };
      const key = pairKey(meta.id, identity);
      let previous: PairState | undefined = state.pairs[key];
      if (previous && staleKeys.has(key)) {
        if (observation.current == null || fillDefaultAssets.has(asset)) {
          delete state.pairs[key];
          previous = undefined;
          if (fillDefaultAssets.has(asset)) {
            conservation.get(asset)!.vettedComplete = false;
            continue;
          }
        } else Object.assign(previous, { baselineUsd: observation.current, baselineObservedAt: now });
      }
      // Our own reviewed read is a vetted level from its first publication, dated by its block.
      const leg = asset.supplyMissingLegs?.legs.find((entry) => entry.chainId === group.chainId);
      if (leg && previous && !(previous.baselineUsd > 0)) previous.baselineUsd = leg.currentUsd;
      const baseline = previous?.baselineUsd ?? (fillDefaultAssets.has(asset) ? undefined : leg?.currentUsd ?? observation.circulatingPrevDay);
      const baselineSource = previous ? "state" : "list-prev-day";
      const pair: PairState = previous ?? { assetId: meta.id, chainLabel: label, ...(group.chainId ? { chainId: group.chainId } : {}), baselineUsd: baseline ?? 0, baselineObservedAt: Math.max(0, now - 86400), baselineSource, quarantinedSince: null };
      // Every path below either re-arms or discards an unconfirmed rise; only a healthy observation can confirm it.
      const pendingIncrease = pair.pendingIncreaseUsd != null && pair.pendingIncreaseAt != null
        ? { valueUsd: pair.pendingIncreaseUsd, at: pair.pendingIncreaseAt } : null;
      delete pair.pendingIncreaseUsd;
      delete pair.pendingIncreaseAt;
      const reviewed = REVIEWED_CHAIN_SUPPLY_COLLAPSES.find((entry) => entry.assetId === meta.id && entry.chainId === group.chainId
        && entry.policy !== "retire-baseline" && entry.reviewedAt >= (pair.quarantinedSince ?? now) && entry.reviewedAt <= now);
      if (observation.current == null && reviewed?.policy === "exclude-omitted" && now < reviewed.excludeOmittedUntil) {
        // Retain the original incident and baseline for expiry/recovery; neither enters this generation's totals.
        pair.quarantinedSince ??= now;
        state.pairs[key] = pair;
        candidates.push({ asset, labels: group.labels, pegKey, state: pair, resolved: true, firstFlaggedAt: pair.quarantinedSince,
          evidence: { chainId: group.chainId, chainLabel: label, listCurrentUsd: null, baselineUsd: pair.baselineUsd,
            baselineObservedAt: pair.baselineObservedAt, baselineSource, resolution: "unavailable",
            reviewedExclusion: { reason: "reviewed-excluded", reviewedAt: reviewed.reviewedAt, expiresAt: reviewed.excludeOmittedUntil,
              quarantinedSince: pair.quarantinedSince, evidenceUrl: reviewed.evidenceUrl } } });
        continue;
      }
      const flagged = baseline != null && baseline >= baselineFloorUsd(pair) && (observation.current == null || observation.current <= CHAIN_DROPOUT_POLICY.collapseRatio * baseline);
      const totals = conservation.get(asset)!;
      // Missing observations and unflagged fill-rescaled legs cannot support a vetted total.
      if ((baseline == null && observation.current == null)
        || (fillDefaultAssets.has(asset) && !flagged)) totals.vettedComplete = false;
      else totals.vettedTotal += baseline ?? observation.current!;
      if (!flagged && !fillDefaultAssets.has(asset) && observation.current != null && baseline != null && observation.current > baseline) {
        totals.gains += observation.current - baseline;
      }
      conservation.set(asset, totals);
      if (!flagged) {
        if (observation.current != null && !fillDefaultAssets.has(asset)) {
          acceptHealthyObservation(pair, observation.current, pendingIncrease, leg?.observedAt ?? now);
          resetPairIncident(pair);
          delete pair.chartPoint;
          delete pair.chartAttemptedAt;
          state.pairs[key] = pair;
        }
        continue;
      }
      result.flagged++;
      pair.quarantinedSince ??= now;
      state.pairs[key] = pair;
      if (reviewed?.policy === "accept-observed-collapse" && !fillDefaultAssets.has(asset) && observation.current != null
        && (!reviewed.reviewedChainUsdRange || (observation.current >= reviewed.reviewedChainUsdRange[0]
          && observation.current <= reviewed.reviewedChainUsdRange[1]))) {
        resetPairIncident(pair, { baselineUsd: observation.current, observedAt: now, releasedAt: now });
        continue;
      }
      candidates.push({ asset, labels: group.labels, pegKey, state: pair, resolved: false, firstFlaggedAt: pair.quarantinedSince!, evidence: { ...(group.chainId ? { chainId: group.chainId } : {}), chainLabel: pair.chainLabel, listCurrentUsd: observation.current, baselineUsd: pair.baselineUsd, baselineObservedAt: pair.baselineObservedAt, baselineSource, resolution: "unavailable" } });
    }
  }
  return { candidates, fillDefaultAssets, conservation };
}

/**
 * Accepts the provider's lower value when the chain itself shows it (#2791). The read is evidence only: it can end
 * a hold but never sets a number. A coin is accepted only when each of its flagged chains confirms: a baseline still
 * carried for one chain could count supply that moved to a chain accepted here. Everything else stays held as before.
 */
async function acceptChainConfirmedCollapses(
  candidates: Candidate[],
  nativeRecovered: ReadonlySet<PeggedAsset>,
  chainRpcs: Map<string, ChainRpcConfig>,
  fxFallbackRates: Record<string, number> | undefined,
  now: number,
  signal?: AbortSignal,
): Promise<void> {
  const { maxConfirmPairs, confirmTimeoutMs, confirmToleranceRatio, collapseRatio } = CHAIN_DROPOUT_POLICY;
  const pairsByAsset = new Map<PeggedAsset, Candidate[]>();
  for (const candidate of candidates) {
    if (candidate.evidence.reviewedExclusion || candidate.asset.priceListFillDefault || nativeRecovered.has(candidate.asset)) continue;
    pairsByAsset.set(candidate.asset, [...(pairsByAsset.get(candidate.asset) ?? []), candidate]);
  }
  const eligible = [...pairsByAsset.values()].filter((pairs) => pairs.length <= maxConfirmPairs
    && pairs.every((pair) => !pair.resolved && pair.state.chainId && pair.evidence.listCurrentUsd));
  if (eligible.length === 0) return;
  const deadline = AbortSignal.timeout(confirmTimeoutMs);
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // Each run starts at the next coin, so one that never confirms cannot keep the others from being read.
  const start = Math.floor(now / CRON_INTERVALS["sync-stablecoins"]) % eligible.length;
  let reads = 0;
  for (const pairs of [...eligible.slice(start), ...eligible.slice(0, start)]) {
    if (reads + pairs.length > maxConfirmPairs) continue;
    const { assetId } = pairs[0].state;
    const meta = WORKER_ACTIVE_META_BY_ID.get(assetId)!;
    const priceUsd = getPegReferencePriceUsd(assetId, pairs[0].pegKey, fxFallbackRates);
    if (priceUsd == null) continue;
    let confirmed = true;
    for (const { state, evidence } of pairs) {
      reads++;
      let chainUsd: number | null = null;
      try {
        chainUsd = await fetchListedChainSupplyUsd(meta, state.chainId!, priceUsd, chainRpcs, readSignal);
      } catch (error) {
        throwIfAborted(signal);
        warn("supply-chain-guard-confirm-failed", "Chain supply read failed; keeping the hold", { assetId, chainId: state.chainId }, error);
      }
      const listUsd = evidence.listCurrentUsd!;
      confirmed = chainUsd != null && Math.abs(chainUsd - listUsd) <= confirmToleranceRatio * listUsd && chainUsd <= collapseRatio * state.baselineUsd;
      if (!confirmed) break;
    }
    if (deadline.aborted) return;
    if (!confirmed) continue;
    for (const pair of pairs) {
      warn("supply-chain-guard-collapse-confirmed", "The chain confirms the provider's lower supply; accepting the provider value", {
        assetId, chainId: pair.state.chainId, listCurrentUsd: pair.evidence.listCurrentUsd, baselineUsd: pair.state.baselineUsd,
      });
      resetPairIncident(pair.state, { baselineUsd: pair.evidence.listCurrentUsd!, observedAt: now, baselineSource: "state", releasedAt: now });
      pair.resolved = true;
    }
  }
}

async function applyNativeAndHistoryRepairs(
  candidates: Candidate[],
  state: ChainDropoutState,
  chainRpcs: Map<string, ChainRpcConfig>,
  fxFallbackRates: Record<string, number> | undefined,
  now: number,
  result: SupplyChainGuardResult,
  signal?: AbortSignal,
): Promise<Set<PeggedAsset>> {
  // A complete reviewed native/canonical aggregate can replace the whole
  // affected generation. Unlike an additive one-chain repair, this measures
  // every healthy leg too, so a persisted attribution hold cannot double count.
  const nativeRecovered = new Set<PeggedAsset>();
  const nativeAttempted = new Set<PeggedAsset>();
  for (const candidate of candidates) {
    if (candidate.resolved || nativeAttempted.has(candidate.asset)) continue;
    const meta = WORKER_ACTIVE_META_BY_ID.get(candidate.state.assetId);
    const selected = meta ? selectCuratedAggregateOnchainSupplyProbeContracts(meta) : null;
    const priceUsd = getPegReferencePriceUsd(candidate.state.assetId, candidate.pegKey, fxFallbackRates);
    if (!meta || !selected || priceUsd == null) continue;
    nativeAttempted.add(candidate.asset);
    const observed = await fetchCuratedAggregateOnChainMcap(meta, priceUsd, chainRpcs, signal);
    // Intake's `now` is sync-start, potentially minutes before these real reads.
    // Validate against the read phase without rewriting the observation clock.
    const nativeReadNow = Math.floor(Date.now() / 1000);
    if (!observed?.chainCirculating || observed.observedAt == null || !Number.isFinite(observed.mcap) || observed.mcap <= 0
      || observed.observedAt > nativeReadNow + SUPPLEMENTAL_RESTORE_MAX_FUTURE_SKEW_SEC
      || nativeReadNow - observed.observedAt > 2 * CRON_INTERVALS["sync-stablecoins"]) continue;
    const rows = Object.values(observed.chainCirculating);
    const rowsSum = rows.reduce((sum, row) => sum + row.current, 0);
    if (rows.some((row) => !Number.isFinite(row.current) || row.current < 0)
      || selected.some(({ config }) => !rows.some((row) => row.chainId === config.chain))
      || Math.abs(rowsSum - observed.mcap) > Math.max(0.01, observed.mcap * 1e-12)) continue;
    const affected = candidates.filter((entry) => entry.asset === candidate.asset);
    if (affected.some((entry) => !rows.some((row) => row.chainId === entry.state.chainId))) continue;
    for (const entry of affected) {
      const row = rows.find((value) => value.chainId === entry.state.chainId)!;
      repair(entry, row.current, observed.observedAt, "onchain-total-supply");
    }
    const asset = candidate.asset;
    asset.circulating = { [candidate.pegKey]: observed.mcap };
    asset.circulatingPrevDay = null;
    asset.circulatingPrevWeek = null;
    asset.circulatingPrevMonth = null;
    asset.chainCirculating = toPublicChainCirculating(observed.chainCirculating);
    delete asset.chainPartition;
    asset.nativeChainPartition = observed.nativeChainPartition;
    asset.chains = Object.keys(asset.chainCirculating);
    asset.supplySource = observed.supplySource;
    asset.supplyObservedAt = observed.observedAt;
    delete asset.supplyRestored;
    delete asset.supplyGapFill;
    asset.supplyChainGuard = { reason: "supply-chain-dropout", status: "repaired", chains: affected.map((entry) => entry.evidence) };
    for (const pair of Object.values(state.pairs)) {
      if (pair.assetId !== candidate.state.assetId) continue;
      delete pair.fillDefaultCarryBlocked;
      const row = rows.find((value) => value.chainId === pair.chainId);
      if (!row) continue;
      resetPairIncident(pair, {
        baselineUsd: row.current,
        observedAt: observed.observedAt,
        baselineSource: "state",
        releasedAt: observed.observedAt,
        clearPendingIncrease: true,
      });
    }
    result.repaired += affected.length;
    nativeRecovered.add(asset);
  }
  // All network reads are strictly serial and consume bodies at the existing reader boundary.
  for (const candidate of candidates) {
    throwIfAborted(signal);
    if (candidate.resolved || nativeRecovered.has(candidate.asset)) continue;
    const onchain = await readOnchain(candidate, chainRpcs, fxFallbackRates, signal);
    if (onchain == null) continue;
    repair(candidate, onchain, now, "onchain-total-supply");
    result.repaired++;
    if (onchain <= CHAIN_DROPOUT_POLICY.collapseRatio * candidate.state.baselineUsd) {
      // The native read is the vetted amount: publish it (not the disproven list value) and release.
      candidate.state.baselineUsd = onchain;
      candidate.state.baselineObservedAt = now;
      candidate.state.baselineSource = "state";
      candidate.state.quarantinedSince = null;
      candidate.state.releasedAt = now;
    }
  }
  await acceptChainConfirmedCollapses(candidates, nativeRecovered, chainRpcs, fxFallbackRates, now, signal);
  candidates.sort((a, b) => (b.evidence.baselineUsd - (b.evidence.listCurrentUsd ?? 0)) - (a.evidence.baselineUsd - (a.evidence.listCurrentUsd ?? 0)));
  for (const candidate of candidates) {
    if (candidate.resolved) continue;
    const lastFetch = candidate.state.chartAttemptedAt ?? candidate.state.chartPoint?.fetchedAt;
    if ((lastFetch == null || now - lastFetch >= CHAIN_DROPOUT_POLICY.chartRefetchSec) && result.historyFetches < CHAIN_DROPOUT_POLICY.maxHistoryFetches) {
      result.historyFetches++;
      await readChart(candidate, now, signal);
    }
    const point = candidate.state.chartPoint;
    if (point && point.pointDate <= now && now - point.pointDate <= CHAIN_DROPOUT_POLICY.chartMaxAgeSec && point.valueUsd > CHAIN_DROPOUT_POLICY.collapseRatio * candidate.state.baselineUsd) {
      repair(candidate, point.valueUsd, point.pointDate, "defillama-chain-history");
      result.repaired++;
    }
  }
  return nativeRecovered;
}

function finalizeDropoutAssetStates(
  assets: PeggedAsset[],
  candidates: Candidate[],
  fillDefaultAssets: Map<PeggedAsset, number>,
  conservation: Map<PeggedAsset, AssetConservation>,
  nativeRecovered: Set<PeggedAsset>,
  unreconciledAssets: ReadonlySet<PeggedAsset>,
  now: number,
  result: SupplyChainGuardResult,
): void {
  for (const asset of assets) {
    if (nativeRecovered.has(asset)) continue;
    let affected = candidates.filter((candidate) => candidate.asset === asset && (!candidate.resolved || candidate.evidence.repairedCurrentUsd != null || candidate.evidence.reviewedExclusion != null));
    if (affected.length === 0) continue;
    let unrepaired = affected.filter((candidate) => !candidate.resolved);
    const exclusions = affected.filter((candidate) => candidate.evidence.reviewedExclusion != null);
    const pegKey = affected[0].pegKey;
    // Attribution ambiguity: any same-run gain on this asset's healthy chains may be the dropped supply
    // reattributed by the provider (e.g. a bridge representation moved back to its source chain), and a
    // concurrent mint cannot be told apart from that move. A gain of any size bounds how much of a repair
    // or carry could double count, so without reviewed bridge-aware accounting every unconfirmed additive
    // repair and carry is withheld (observed amounts stay in logs, never scaled or clamped), the dropped chains
    // publish unavailable, and a material drop holds the vetted whole-asset total from before the gain.
    const { gains, vettedTotal, vettedComplete } = conservation.get(asset)!;
    // Native confirmations at/below an observed list value are non-additive. For an omitted chain,
    // a native-confirmed collapse also stands: its issuer-native stock replaces the disproven baseline.
    const confirmations = affected.filter((candidate) =>
      candidate.evidence.resolution === "onchain-total-supply" && candidate.evidence.repairedCurrentUsd != null
      && candidate.evidence.repairedCurrentUsd <= (candidate.evidence.listCurrentUsd
        ?? CHAIN_DROPOUT_POLICY.collapseRatio * candidate.evidence.baselineUsd));
    for (const candidate of confirmations) {
      delete candidate.state.ambiguousSince;
      delete candidate.state.heldTotalUsd;
    }
    const unresolved = affected.filter((candidate) => !confirmations.includes(candidate) && !exclusions.includes(candidate));
    const dropped = unresolved.reduce((sum, candidate) => sum + candidate.evidence.baselineUsd - (candidate.evidence.listCurrentUsd ?? 0), 0);
    // A provider total that its own rows do not explain may already hold the omitted leg, so nothing is added to it.
    const ambiguousNow = dropped > 0 && (gains > 0 || unreconciledAssets.has(asset));
    const persisted = unresolved.filter((candidate) => candidate.state.ambiguousSince != null);
    const ambiguous = ambiguousNow || persisted.length > 0;
    // The held total must not resurrect a chain whose redemption was natively confirmed: replace that
    // chain's contribution with its confirmed native amount. That contribution is exact only for a
    // total summed this run (its reference is the same pre-run baseline); a persisted packet froze an
    // earlier, unrecorded contribution that later baselines may have moved, so it becomes unknown (R1).
    // A negative remainder is inconsistent evidence, never clamped to a published zero (R7).
    const confirmedAdjustment = confirmations
      .reduce((sum, candidate) => sum + candidate.evidence.baselineUsd - candidate.evidence.repairedCurrentUsd!, 0);
    // Use the most conservative persisted hold: healthy baselines may already include reattributed supply.
    const heldBase = persisted.length > 0
      ? (persisted.some((candidate) => candidate.state.heldTotalUsd == null)
        ? null
        : Math.min(...persisted.map((candidate) => candidate.state.heldTotalUsd!)))
      : vettedComplete ? vettedTotal : null;
    const adjustedHeld = heldBase == null || (persisted.length > 0 && (confirmations.length > 0 || exclusions.length > 0))
      ? null : heldBase - confirmedAdjustment;
    const heldTotal = adjustedHeld != null && adjustedHeld >= 0 ? adjustedHeld : null;
    if (ambiguous) {
      for (const candidate of unresolved) {
        candidate.state.ambiguousSince ??= now;
        candidate.state.heldTotalUsd = heldTotal;
        if (candidate.evidence.repairedCurrentUsd == null) continue;
        result.repaired--;
        asset.circulating![pegKey] = (asset.circulating![pegKey] ?? 0) - (candidate.evidence.repairedCurrentUsd - (candidate.evidence.listCurrentUsd ?? 0));
        warn("supply-chain-guard-repair-withheld", "Concurrent healthy-chain gain makes chain attribution ambiguous; repair withheld", {
          assetId: candidate.state.assetId, chainLabel: candidate.state.chainLabel, repairedCurrentUsd: candidate.evidence.repairedCurrentUsd, concurrentGainUsd: gains,
        });
        delete candidate.evidence.repairedCurrentUsd;
        delete candidate.evidence.observedAt;
        delete candidate.evidence.observedAtKind;
        candidate.evidence.resolution = "unavailable";
        candidate.resolved = false;
        if (candidate.state.quarantinedSince == null) {
          // A native-low release this run is withheld with its publication: the pair stays flagged
          // against its vetted baseline and keeps its original first-detection clock.
          candidate.state.quarantinedSince = candidate.firstFlaggedAt;
          candidate.state.baselineUsd = candidate.evidence.baselineUsd;
          candidate.state.baselineObservedAt = candidate.evidence.baselineObservedAt;
          candidate.state.baselineSource = candidate.evidence.baselineSource;
          delete candidate.state.releasedAt;
        }
      }
      unrepaired = unresolved;
    }
    const repairs = affected.filter((candidate) => candidate.evidence.repairedCurrentUsd != null);
    for (const candidate of repairs) {
      if (candidate.evidence.resolution !== "onchain-total-supply" || candidate.state.releasedAt !== now || candidate.state.quarantinedSince != null) continue;
      warn("supply-chain-guard-collapse-corroborated", "Independent native supply corroborates real collapse; publishing native amount and releasing quarantine", { assetId: candidate.state.assetId, chainId: candidate.state.chainId, onchainUsd: candidate.evidence.repairedCurrentUsd, listCurrentUsd: candidate.evidence.listCurrentUsd });
    }
    // A leg we read ourselves is no provider amount: a rejected read leaves the total before the gap is judged.
    for (const { state, evidence } of unrepaired) {
      const leg = asset.supplyMissingLegs?.legs.find((entry) => entry.chainId === state.chainId);
      if (!leg || evidence.listCurrentUsd == null) continue;
      asset.circulating![pegKey] = (asset.circulating![pegKey] ?? 0) - leg.currentUsd;
      evidence.listCurrentUsd = null;
    }
    const deficit = unrepaired.reduce((sum, candidate) => sum + candidate.evidence.baselineUsd - (candidate.evidence.listCurrentUsd ?? 0), 0);
    const aggregate = getCirculatingRawOrNull(asset)!;
    const material = deficit > 0 && deficit >= CHAIN_DROPOUT_POLICY.quarantineDeficitRatio * (aggregate + deficit);
    // Only immaterial chain-only holds can accept a later low daily observation. Assess materiality
    // before any release so same-provider history can never release a quarantined aggregate.
    if (!material && !fillDefaultAssets.has(asset)) {
      for (const candidate of unrepaired) {
        const point = candidate.state.chartPoint;
        const firstFlaggedAt = candidate.state.quarantinedSince!;
        const listCurrent = candidate.evidence.listCurrentUsd;
        if (listCurrent == null || !point || point.pointDate <= firstFlaggedAt || point.pointDate > now
          || now - point.pointDate > CHAIN_DROPOUT_POLICY.chartMaxAgeSec
          || point.valueUsd > CHAIN_DROPOUT_POLICY.collapseRatio * candidate.state.baselineUsd) continue;
        resetPairIncident(candidate.state, {
          baselineUsd: listCurrent,
          observedAt: now,
          baselineSource: "state",
          releasedAt: now,
        });
        candidate.resolved = true;
        warn("supply-chain-guard-immaterial-chart-release", "Later daily series confirms lower immaterial chain level; accepting list observation", {
          assetId: candidate.state.assetId, chainLabel: candidate.state.chainLabel, firstFlaggedAt,
          chartPointDate: point.pointDate, listCurrentUsd: listCurrent,
        });
      }
      affected = affected.filter((candidate) => !candidate.resolved || candidate.evidence.repairedCurrentUsd != null || candidate.evidence.reviewedExclusion != null);
      unrepaired = unrepaired.filter((candidate) => !candidate.resolved);
      if (affected.length === 0) continue;
    }
    for (const candidate of unrepaired) setChainCurrent(candidate, null);
    let status: SupplyChainGuardProvenance["status"] = unrepaired.length > 0 || exclusions.length > 0 ? "chains-unavailable" : "repaired";
    let quarantinedSince: number | undefined;
    if (material) {
      quarantinedSince = Math.min(...unrepaired.map((candidate) => candidate.state.quarantinedSince!));
      result.quarantinedAssetIds.push(String(asset.id));
    }
    const carryExpired = quarantinedSince != null && now - quarantinedSince > SUPPLEMENTAL_RESTORE_MAX_AGE_SEC;
    // ADR-8(c) exception: an unrepaired deficit of at most 5% of the vetted whole-asset total never holds
    // the whole asset, not even inside the carry ceiling. The observed provider remainder publishes with
    // the row's own (provider) clock — never a synthesized restored clock — the dropped chains stay null,
    // the quarantine is retained and nothing is added, so reattributed supply cannot double count.
    const partialCoverage = material && deficit > 0 && deficit <= CHAIN_DROPOUT_POLICY.partialCoverageMaxDeficitRatio * (aggregate + deficit);
    if (material && !partialCoverage) {
      asset.supplyRestored = true;
      let pending: SupplyChangeBaselines | undefined;
      for (const [window, bucket] of [["day", "circulatingPrevDay"], ["week", "circulatingPrevWeek"], ["month", "circulatingPrevMonth"]] as const) {
        const comparable = !ambiguous && carriedHistoryBucketObserved(asset, unrepaired, bucket);
        const point = asset.supplyChangeBaselines?.[window];
        if (pegKey !== "peggedUSD" && comparable && point) (pending ??= {})[window] = point;
        if (pegKey !== "peggedUSD" || !comparable) asset[bucket] = null;
      }
      if (pegKey !== "peggedUSD") {
        asset.circulatingNative = null;
        // Keep dated candidates private until publication revalidates them against D1.
        if (pending) Object.defineProperty(asset, pendingCarriedSupplyBaselines, { value: pending });
        delete asset.supplyChangeBaselines;
      }
      const carriedClocks = unrepaired
        .map((candidate) => candidate.evidence.baselineObservedAt)
        .filter((clock): clock is number => typeof clock === "number" && Number.isSafeInteger(clock) && clock > 0);
      // R2: a carried baseline must name its own observation clock. When any carried baseline has none,
      // the aggregate clock stays missing — never 0/NaN and never another baseline's clock — and the
      // unclocked carry is withheld instead of being published under a synthesized observation time.
      if (carriedClocks.length !== unrepaired.length) {
        delete asset.supplyObservedAt;
        asset.circulating = {};
        status = "unavailable";
        result.unavailableAssetIds.push(String(asset.id));
      } else {
        const carriedClockSec = Math.min(...carriedClocks);
        asset.supplyObservedAt = carriedClockSec;
        const listCarryTotal = (asset.circulating![pegKey] ?? 0) + deficit;
        const carriedTotal = ambiguous ? heldTotal : listCarryTotal;
        const expectedVettedTotal = repairs.reduce((sum, candidate) => sum + candidate.evidence.repairedCurrentUsd!, 0)
          + unrepaired.reduce((sum, candidate) => sum + candidate.evidence.baselineUsd, 0);
        const fillDefaultCarryInvalid = fillDefaultAssets.has(asset)
          && (!vettedComplete
            || affected.some((candidate) => candidate.state.fillDefaultCarryBlocked)
            || repairs.some((candidate) => candidate.evidence.resolution !== "onchain-total-supply")
            || (!ambiguous && Math.abs(listCarryTotal - expectedVettedTotal) > 0.01));
        if (carryExpired || carriedTotal == null || fillDefaultCarryInvalid) {
          asset.circulating = {};
          status = "unavailable";
          result.unavailableAssetIds.push(String(asset.id));
        } else {
          asset.circulating![pegKey] = carriedTotal;
          status = "quarantined";
          for (const candidate of unrepaired) {
            candidate.evidence.resolution = "carried-baseline";
            candidate.evidence.observedAt = candidate.evidence.baselineObservedAt;
          }
        }
      }
    } else if (repairs.length > 0) {
      asset.supplySource = "defillama-chain-repair";
      // The aggregate clock is the oldest component observation: every admitted repair clock
      // (native local reads included — the repair names when its own read observed the value)
      // and, when the provider row names one, the incoming list clock. A repair without a usable
      // clock leaves the aggregate clock missing; it never borrows another component's clock and
      // is never synthesized as 0/NaN. A native-only repair therefore stamps the aggregate from
      // its own read instead of publishing an unclocked partially current total.
      const repairClocks = repairs
        .map((candidate) => candidate.evidence.observedAt)
        .filter((clock): clock is number => typeof clock === "number" && Number.isSafeInteger(clock) && clock > 0);
      if (repairClocks.length === repairs.length) {
        const incomingClock = supplyObservationClock(asset);
        asset.supplyObservedAt = Math.min(
          ...repairClocks,
          ...(incomingClock == null ? [] : [incomingClock]),
        );
      } else {
        delete asset.supplyObservedAt;
      }
    }
    // An exclusion-only row still names its incident; each exclusion also retains its own recovery clock.
    quarantinedSince ??= exclusions.length > 0 ? Math.min(...exclusions.map((candidate) => candidate.firstFlaggedAt)) : undefined;
    asset.supplyChainGuard = {
      reason: "supply-chain-dropout", status,
      ...(quarantinedSince != null ? { quarantinedSince } : {}),
      ...(partialCoverage || exclusions.length > 0 ? { partialCoverage: true as const } : {}),
      ...(ambiguous ? { concurrentGainUsd: gains } : {}),
      chains: affected.map((candidate) => candidate.evidence),
    };
  }
}

function enforceFillDefaultAndPerimeterRules(
  assets: PeggedAsset[],
  candidates: Candidate[],
  fillDefaultAssets: Map<PeggedAsset, number>,
  conservation: Map<PeggedAsset, AssetConservation>,
  nativeRecovered: Set<PeggedAsset>,
  state: ChainDropoutState,
  now: number,
  result: SupplyChainGuardResult,
): void {
  // The same fill price rescales every list bucket, including history. A sub-$1M chain or an
  // already-rescaled baseline cannot detect that collapse; admit only native evidence or bounded guard carry.
  for (const [asset, listTotal] of fillDefaultAssets) {
    asset.circulatingPrevDay = null;
    asset.circulatingPrevWeek = null;
    asset.circulatingPrevMonth = null;
    const rows = Object.entries(asset.chainCirculating ?? {});
    for (const [, row] of rows) {
      row.circulatingPrevDay = null;
      row.circulatingPrevWeek = null;
      row.circulatingPrevMonth = null;
    }
    if (asset.supplyChainGuard?.status === "quarantined" && asset.supplyRestored && getCirculatingRawOrNull(asset) != null) continue;
    const affected = candidates.filter((candidate) => candidate.asset === asset);
    const nativeComplete = nativeRecovered.has(asset) || (rows.length > 0
      && !affected.some((candidate) => candidate.state.fillDefaultCarryBlocked) && rows.every(([label, row]) =>
      asset.supplyChainGuard?.chains.some((chain) => chain.chainLabel === label && chain.resolution === "onchain-total-supply"
        && chain.repairedCurrentUsd != null && chain.repairedCurrentUsd === normalizeChainSupplyValue(row.current)))
      && Math.abs(rows.reduce((sum, [, row]) => sum + normalizeChainSupplyValue(row.current)!, 0) - getCirculatingRawOrNull(asset)!) <= 0.01);
    if (nativeComplete) continue;
    // A reviewed census may lose a small leg; publish only its native remainder, never the rescaled list residue.
    const native = affected.filter((candidate) => candidate.evidence.resolution === "onchain-total-supply");
    const missing = affected.filter((candidate) => !candidate.resolved);
    const meta = WORKER_ACTIVE_META_BY_ID.get(String(asset.id));
    const selected = meta && selectCuratedAggregateOnchainSupplyProbeContracts(meta);
    const nativeTotal = native.reduce((sum, candidate) => sum + candidate.evidence.repairedCurrentUsd!, 0);
    const missingBaseline = missing.reduce((sum, candidate) => sum + candidate.evidence.baselineUsd, 0);
    const missingListShare = listTotal > 0 && missing.every((candidate) => candidate.evidence.listCurrentUsd != null)
      ? missing.reduce((sum, candidate) => sum + candidate.evidence.listCurrentUsd!, 0) / listTotal
      : null;
    if (asset.supplyChainGuard?.status === "chains-unavailable" && asset.supplyChainGuard.concurrentGainUsd == null
      && selected?.length === affected.length && rows.length === affected.length
      && selected.every(({ config }) => affected.some((candidate) => candidate.state.chainId === config.chain))
      && missing.length > 0 && native.length + missing.length === affected.length && nativeTotal > 0
      && missingListShare != null && missingListShare <= CHAIN_DROPOUT_POLICY.partialCoverageMaxDeficitRatio
      && missingBaseline <= CHAIN_DROPOUT_POLICY.partialCoverageMaxDeficitRatio * (nativeTotal + missingBaseline)) {
      asset.circulating = { [affected[0].pegKey]: nativeTotal };
      asset.supplyObservedAt = Math.min(...native.map((candidate) => candidate.evidence.observedAt!));
      asset.supplyChainGuard.partialCoverage = true;
      asset.supplyChainGuard.quarantinedSince = Math.min(...missing.map((candidate) => candidate.firstFlaggedAt));
      warn("supply-list-fill-default-partial-native", "Publishing only the observed native remainder of a fill-default asset", {
        assetId: asset.id, missingChainIds: missing.map((candidate) => candidate.state.chainId), missingListShare,
      });
      continue;
    }
    asset.circulating = {};
    for (const [, row] of rows) row.current = null;
    if (!conservation.get(asset)!.vettedComplete) {
      for (const pair of Object.values(state.pairs)) if (pair.assetId === String(asset.id)) pair.fillDefaultCarryBlocked = true;
    }
    delete asset.supplyRestored;
    delete asset.supplyObservedAt;
    asset.supplyUnavailableReason = "supply-chain-dropout";
    if (asset.supplyChainGuard) {
      asset.supplyChainGuard.status = "unavailable";
      delete asset.supplyChainGuard.partialCoverage;
    }
    if (!result.unavailableAssetIds.includes(String(asset.id))) result.unavailableAssetIds.push(String(asset.id));
    warn("supply-list-fill-default-withheld", "Rescaled list supply lacks complete native corroboration; publishing unavailable supply", { assetId: asset.id, reason: "supply-chain-dropout" });
  }
  // A reviewed provider perimeter change is not a supply move: the provider's day/week/month values
  // from before the review count another quantity. Withhold each until it can no longer predate it (R1).
  for (const entry of SUPPLY_PERIMETER_CHANGES) {
    if (entry.stablecoinId == null || entry.changedAt > now) continue;
    const asset = assets.find((candidate) => String(candidate.id) === entry.stablecoinId);
    if (!asset) continue;
    const ageDays = (now - entry.changedAt) / 86_400;
    const rows = Object.entries(asset.chainCirculating ?? {}).filter(([label, row]) => {
      const chainId = resolveCanonicalChainId(label, row);
      return chainId != null && entry.chainIds.some((id) => id === chainId);
    }).map(([, row]) => row);
    for (const row of [asset, ...rows]) {
      if (ageDays < 2) row.circulatingPrevDay = null;
      if (ageDays < 8) row.circulatingPrevWeek = null;
      if (ageDays < 31) row.circulatingPrevMonth = null;
    }
  }
  // A sub-$1M pair holding a material pending rise stays persisted, or that rise could never be confirmed.
  for (const [key, pair] of Object.entries(state.pairs)) {
    const floorUsd = baselineFloorUsd(pair);
    if (pair.baselineUsd < floorUsd && pair.quarantinedSince == null && pair.releasedAt == null
      && !((pair.pendingIncreaseUsd ?? 0) >= floorUsd)) delete state.pairs[key];
  }
}

export async function guardChainDropouts(input: {
  assets: PeggedAsset[];
  now: number;
  state: ChainDropoutState;
  stateReadFailed?: boolean;
  /** Last accepted publication; recovers sticky quarantines when the persisted state is unreadable. */
  previousAssetsById?: ReadonlyMap<string, PeggedAsset>;
  skipAssetIds?: ReadonlySet<string>;
  /** Coins with a reviewed missing leg whose provider rows do not add up to the provider total. */
  unreconciledAssets?: ReadonlySet<PeggedAsset>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  fxFallbackRates?: Record<string, number>;
  signal?: AbortSignal;
}): Promise<SupplyChainGuardResult> {
  const { now, signal, state } = input;
  const staleKeys = prepareDropoutState(state, input.previousAssetsById, now);
  const result: SupplyChainGuardResult = {
    flagged: 0,
    repaired: 0,
    quarantinedAssetIds: [],
    unavailableAssetIds: [],
    historyFetches: 0,
    stateReadFailed: input.stateReadFailed ?? false,
    state,
  };
  const { candidates, fillDefaultAssets, conservation } = collectDropoutCandidates(
    input.assets, state, staleKeys, now, input.skipAssetIds, result,
  );
  const chainRpcs = input.chainRpcs ?? buildChainRpcs();
  const nativeRecovered = await applyNativeAndHistoryRepairs(
    candidates, state, chainRpcs, input.fxFallbackRates, now, result, signal,
  );
  finalizeDropoutAssetStates(
    input.assets, candidates, fillDefaultAssets, conservation, nativeRecovered, input.unreconciledAssets ?? new Set(), now, result,
  );
  enforceFillDefaultAndPerimeterRules(
    input.assets, candidates, fillDefaultAssets, conservation, nativeRecovered, state, now, result,
  );
  if (result.flagged > 0) warn("supply-chain-dropout", "Guarded anomalous DefiLlama chain supply observations", { reason: "supply-chain-dropout", flagged: result.flagged, repaired: result.repaired, quarantinedAssetIds: result.quarantinedAssetIds, unavailableAssetIds: result.unavailableAssetIds, historyFetches: result.historyFetches, stateReadFailed: result.stateReadFailed });
  return result;
}
