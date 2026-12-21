/**
 * Producer-generation resolution for the exact Safety Score V9 input capture.
 *
 * The V8 report-card snapshot builder this module was named for was deleted
 * with the V8 engine. What survives is the set of guards the native V9 capture
 * (`safety-score-v9-capture.ts`) and the compute cron rely on to prove that the
 * DEX and redemption lanes each contribute exactly one published generation.
 */
import { WORKER_ACTIVE_STABLECOINS, WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { StablecoinData } from "@shared/types/supply";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import { isPricingSourceProtocolOverride } from "@shared/lib/pricing-source-registry";
import type { ExitOutputPriceObservation } from "@shared/types/exit-output-price";
import { classifyPrimaryDepegTrust, hasFreshMultiSourcePrimaryAgreement } from "./depeg-trust-policy";
import type { ReportCardsFixedInput } from "./report-cards-fixed-input";
import { dexLiquidityPublishedRowFilter } from "./dex-liquidity";

interface DexPublicationRow {
  stablecoin_id: string;
  publication_generation_id: string | null;
  updated_at: number | null;
}

function navPriceConfidence(
  confidence: StablecoinData["priceConfidence"],
): "high" | "medium" | "low" | "unknown" {
  if (confidence === "high") return "high";
  if (confidence === "low") return "low";
  if (confidence === "single-source" || confidence === "fallback") return "medium";
  return "unknown";
}

export function buildNavPriceById(
  peggedAssets: readonly StablecoinData[],
  clockSec: number,
): NonNullable<ReportCardsFixedInput["navPriceById"]> {
  const entries: Array<[string, NonNullable<ReportCardsFixedInput["navPriceById"]>[string]]> = [];
  for (const asset of peggedAssets) {
    if (!WORKER_ACTIVE_META_BY_ID.get(asset.id)?.flags.navToken) continue;
    if (!isObservedPrice(asset)) continue;
    if (typeof asset.price !== "number" || !Number.isFinite(asset.price) || asset.price <= 0) continue;
    if (!asset.priceSource || asset.priceSource === "missing") continue;
    // An explicit null observation clock means "unknown", never the sync/ingestion
    // clock; priceUpdatedAt stays only as the legacy alias for an absent field.
    const rawObservedAtSec = asset.priceObservedAt === undefined ? asset.priceUpdatedAt : asset.priceObservedAt;
    if (typeof rawObservedAtSec !== "number" || !Number.isFinite(rawObservedAtSec)) continue;
    // NavPriceObservationSchema requires integer Unix seconds; floor sub-second
    // provider precision rather than dropping the observation.
    const observedAtSec = Math.floor(rawObservedAtSec);
    if (observedAtSec < 0 || observedAtSec > clockSec) continue;
    entries.push([
      asset.id,
      {
        priceUsd: asset.price,
        sourceId: asset.priceSource,
        observedAtSec,
        confidence: navPriceConfidence(asset.priceConfidence),
      },
    ]);
  }
  return Object.fromEntries(entries);
}

/** Reuses the current quote-leg trust gates; never synthesize a price from peg history. */
export function buildExitOutputPriceById(
  peggedAssets: readonly StablecoinData[],
  clockSec: number,
): Record<string, ExitOutputPriceObservation> {
  const prices: Record<string, ExitOutputPriceObservation> = {};
  for (const asset of peggedAssets) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
    const observedAtSec = asset.priceObservedAt ?? asset.priceUpdatedAt;
    if (!meta || !isObservedPrice(asset) || !asset.priceSource ||
        typeof asset.price !== "number" || !Number.isFinite(asset.price) || asset.price <= 0 ||
        !Number.isSafeInteger(observedAtSec) || observedAtSec! <= 0 || observedAtSec! > clockSec ||
        clockSec - observedAtSec! > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) continue;
    const guardedNav = meta.flags.navToken === true && asset.priceConfidence === "high" &&
      isPricingSourceProtocolOverride(asset.priceSource);
    // A NAV product needs its exact protocol conversion observation, not a market print.
    if (meta.flags.navToken && !guardedNav) continue;
    const admission = guardedNav ? "guarded-nav" :
      classifyPrimaryDepegTrust(asset, clockSec) === "authoritative" ? "authoritative" :
      hasFreshMultiSourcePrimaryAgreement(asset, clockSec) ? "multi-source" : null;
    if (!admission) continue;
    prices[asset.id] = {
      priceUsd: asset.price,
      sourceId: asset.priceSource,
      observedAtSec: observedAtSec!,
      confidence: asset.priceConfidence === "high" ? "high" : "medium",
      admission,
    };
  }
  return prices;
}

/** A completed read proved the generation unusable. A failed read cannot establish this. */
export class InvalidDexPublicationError extends Error {}

export function resolveExactDexPublicationGeneration(
  rows: readonly DexPublicationRow[],
  activeIds: readonly string[] = WORKER_ACTIVE_STABLECOINS.map((coin) => coin.id),
): { generationId: string; updatedAt: number } {
  const byId = new Map(rows.map((row) => [row.stablecoin_id, row]));
  const missingIds = activeIds.filter((id) => !byId.has(id));
  if (missingIds.length > 0) {
    throw new InvalidDexPublicationError(`Exact fixed-input capture missing ${missingIds.length} active DEX rows: ${missingIds.join(",")}`);
  }
  const activeRows = activeIds.map((id) => byId.get(id)!);
  const generations = new Set(activeRows.map((row) => row.publication_generation_id));
  const timestamps = new Set(activeRows.map((row) => row.updated_at));
  if (generations.size !== 1 || generations.has(null)) {
    throw new InvalidDexPublicationError(`Exact fixed-input capture spans ${generations.size} active DEX generations`);
  }
  if (timestamps.size !== 1 || timestamps.has(null)) {
    throw new InvalidDexPublicationError(`Exact fixed-input capture spans ${timestamps.size} active DEX timestamps`);
  }
  const generationId = activeRows[0]!.publication_generation_id!;
  const updatedAt = activeRows[0]!.updated_at!;
  if (generationId !== `dex-liquidity-${updatedAt}`) {
    throw new InvalidDexPublicationError(`Active DEX generation ${generationId} does not match row timestamp ${updatedAt}`);
  }
  return { generationId, updatedAt };
}

export async function loadExactDexPublicationGeneration(db: D1Database): Promise<{
  generationId: string;
  updatedAt: number;
}> {
  const rows = await db
    .prepare(
      `SELECT stablecoin_id, publication_generation_id, updated_at
         FROM dex_liquidity
        WHERE stablecoin_id != '__global__'
          AND ${dexLiquidityPublishedRowFilter()}`,
    )
    .all<DexPublicationRow>();
  return resolveExactDexPublicationGeneration(rows.results ?? []);
}

export function resolveExactRedemptionPublicationGeneration(args: {
  entries: readonly { updatedAt: number; methodologyVersion: string }[];
  freshnessUpdatedAt: number | null;
  stale: boolean;
  runId: string | null;
  methodologyVersion: string | null;
}): string {
  if (args.entries.length === 0) {
    if (!args.stale) {
      throw new Error("Exact fixed-input capture has no redemption rows but marks redemption current");
    }
    return "redemption-backstops-unavailable";
  }
  if (args.stale || args.freshnessUpdatedAt == null) {
    throw new Error("Exact fixed-input redemption generation has inconsistent freshness and row coverage");
  }
  if (!args.runId?.startsWith("redemption:") || !args.methodologyVersion) {
    throw new Error("Exact fixed-input redemption rows are not bound to a completed producer run");
  }
  const timestamps = new Set(args.entries.map((entry) => entry.updatedAt));
  if (timestamps.size !== 1 || !timestamps.has(args.freshnessUpdatedAt)) {
    throw new Error("Exact fixed-input redemption rows do not match producer freshness");
  }
  const methodologyVersions = new Set(args.entries.map((entry) => entry.methodologyVersion));
  if (methodologyVersions.size !== 1 || !methodologyVersions.has(args.methodologyVersion)) {
    throw new Error("Exact fixed-input redemption rows do not match producer methodology");
  }
  return args.runId;
}
