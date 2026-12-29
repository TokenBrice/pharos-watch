import { isSolomonPriceIdentityAllowed } from "../../../lib/solomon-usdv-identity";
import { logWorkerEvent, logWorkerEventArgs } from "../../../lib/structured-log";
import { CHAIN_META } from "@shared/types/chain-identity";
import { selectSupplementalOnchainSupplyProbeContract } from "@shared/lib/onchain-supply-probe";
import { pegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import type { StablecoinData } from "@shared/types/supply";
import type { PriceObservedAtMode } from "@shared/types/price";
import type { WorkerStablecoinMetaView } from "@shared/lib/stablecoins/worker-runtime-registry";
import { fetchTextWithRetry } from "../../../lib/fetch-retry";
import type { ChainRpcConfig } from "../../../lib/chain-registry";
import type { DwellirNativeCapability } from "../../../lib/dwellir-native";
import { SUSD1PLUS_LORENZO_ID } from "../../../lib/authoritative-price-sources/route-capabilities";
import { CIRCUIT_SOURCE, DEFILLAMA_COINS } from "../../../lib/constants";
import { recordOutcomeSafe, shouldAttemptFetch } from "../../../lib/circuit-breaker";
import {
  buildPriceValidationContext,
  getFreshReferencePriceForContext,
  buildPriceReasonablenessOptions,
  isReasonablePrice,
  type PriceValidationReferences,
} from "../../../lib/price-validation";
import { validatePublishedAssetPrice, type TrustedPriceReference } from "../../../lib/price-publish-policy";
import { validatePricingSourceFreshness } from "../../../lib/pricing-source-freshness";
import type { z } from "zod";
import { DLPriceEntrySchema, DLPriceResponseSchema } from "../../../lib/schemas";
import type { PeggedAsset } from "../enrich-prices";
import { fetchCuratedAggregateOnChainMcap, toPublicChainCirculating } from "./onchain-supply";

type SupplyQuantityFields = Pick<StablecoinData, "circulatingNative" | "valuationPriceUsd" | "valuationObservedAtSec">;

export type CoinGeckoMcapData = Record<string, { usd?: number; usd_market_cap?: number; last_updated_at?: number }>;
const SupplementalDefiLlamaPriceEntrySchema = DLPriceEntrySchema.partial({ price: true });
type SupplementalDefiLlamaPriceData = { coins: Record<string, z.infer<typeof SupplementalDefiLlamaPriceEntrySchema>> };
const SUPPLEMENTAL_DL_CONTRACT_MIN_CONFIDENCE = 0.8;

export interface SupplementalPriceResolution {
  price: number;
  source: "defillama-contract" | "coingecko-mirror" | "coingecko" | "coingecko-low-volume";
  observedAt: number | null;
  observedAtMode: PriceObservedAtMode | null;
}

/** Coins whose native stock is worth a value read from the issuer's contract and never a market quote. */
export function valuesSupplyAtContractRate(stablecoinId: string): boolean {
  return stablecoinId === "susd-solayer" || stablecoinId === SUSD1PLUS_LORENZO_ID;
}

export interface CommodityValuationEvidence {
  validationReferences?: PriceValidationReferences;
  previousTrustedPrices?: ReadonlyMap<string, TrustedPriceReference>;
}

export function admitCommodityValuation(
  meta: WorkerStablecoinMetaView,
  quote: SupplementalPriceResolution | null,
  evidence?: CommodityValuationEvidence,
): SupplementalPriceResolution | null {
  if (!quote) return null;
  return validatePublishedAssetPrice({
    asset: { price: quote.price, priceSource: quote.source, priceConfidence: "single-source" },
    validationContext: buildPriceValidationContext({ stablecoinId: meta.id, pegType: pegTypeKey(meta), commodityOunces: meta.commodityOunces }),
    validationReferences: evidence?.validationReferences,
    previousTrustedPrice: evidence?.previousTrustedPrices?.get(meta.id),
  }).accepted ? quote : null;
}

export function pegTypeKey(meta: { flags: { pegCurrency: string } }): string {
  return pegTypeFromCurrency(meta.flags.pegCurrency) ?? `pegged${meta.flags.pegCurrency}`;
}

export function toPositiveFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/** Market-cap fallback must carry its own fresh upstream observation. */
export function resolveSupplementalCoinGeckoMcap(
  cgData: CoinGeckoMcapData,
  geckoId?: string,
): number | null {
  const entry = geckoId ? cgData[geckoId] : undefined;
  const freshness = validatePricingSourceFreshness({
    source: "coingecko",
    observedAt: entry?.last_updated_at,
    observedAtMode: "upstream",
    requireObservedAt: true,
  });
  return freshness.accepted ? toPositiveFiniteNumber(entry?.usd_market_cap) : null;
}

export function admitsSupplementalValuation(
  meta: SupplementalAssetMeta,
  asset: Pick<PeggedAsset, "price" | "priceSource" | "priceConfidence">,
  validationReferences?: PriceValidationReferences,
  previousTrustedPrice?: TrustedPriceReference,
): boolean {
  const validationContext = buildPriceValidationContext({ stablecoinId: meta.id, pegCurrency: meta.flags.pegCurrency });
  if (validationContext.pegClass === "fiat_fx" &&
    getFreshReferencePriceForContext(validationContext, validationReferences, Math.floor(Date.now() / 1000)) == null) return false;
  return validatePublishedAssetPrice({ asset, validationContext, validationReferences, previousTrustedPrice }).accepted;
}

/** The cap and its conversion price must come from the same admitted CoinGecko observation. */
export function getCoinGeckoCapQuantity(
  meta: SupplementalAssetMeta,
  entry: CoinGeckoMcapData[string] | undefined,
  mcap: number,
  observedAt: number | null,
  validationReferences?: PriceValidationReferences,
  previousTrustedPrice?: TrustedPriceReference,
): SupplyQuantityFields {
  const unavailable = { circulatingNative: null, valuationPriceUsd: null, valuationObservedAtSec: null };
  const price = toPositiveFiniteNumber(entry?.usd);
  if (price == null || observedAt == null || observedAt !== entry?.last_updated_at ||
    mcap !== entry.usd_market_cap || meta.flags.pegCurrency === "GOLD" || meta.flags.pegCurrency === "SILVER" ||
    !admitsSupplementalValuation(meta, { price, priceSource: "coingecko", priceConfidence: "single-source" },
      validationReferences, previousTrustedPrice)) return unavailable;
  const native = mcap / price;
  if (!Number.isFinite(native) || native <= 0) return unavailable;
  return { circulatingNative: native, valuationPriceUsd: price, valuationObservedAtSec: observedAt };
}

function normalizeFreshSupplementalPriceResolution(
  resolution: SupplementalPriceResolution,
  options: { requireObservedAt?: boolean } = {},
): SupplementalPriceResolution | null {
  const freshness = validatePricingSourceFreshness({
    source: resolution.source,
    observedAt: resolution.observedAt,
    observedAtMode: resolution.observedAtMode,
    requireObservedAt: options.requireObservedAt,
  });
  if (!freshness.accepted) return null;

  return {
    ...resolution,
    observedAt: freshness.observedAt,
    observedAtMode: freshness.observedAtMode,
  };
}

export function resolveLowVolumeCoinGeckoPrice(
  cgData: CoinGeckoMcapData,
  geckoId?: string,
): SupplementalPriceResolution | null {
  if (!geckoId) return null;

  const cgEntry = cgData[geckoId];
  const cgPrice = toPositiveFiniteNumber(cgEntry?.usd);
  if (cgPrice == null) return null;

  const observedAt = toPositiveFiniteNumber(cgEntry?.last_updated_at) ?? null;
  const freshness = validatePricingSourceFreshness({
    source: "coingecko-low-volume",
    observedAt,
    observedAtMode: observedAt != null ? "upstream" : "unknown",
    requireObservedAt: true,
  });
  if (!freshness.accepted) return null;

  return {
    price: cgPrice,
    source: "coingecko-low-volume",
    observedAt: freshness.observedAt,
    observedAtMode: freshness.observedAtMode,
  };
}

export function resolveSupplementalPrice(
  priceData: SupplementalDefiLlamaPriceData,
  cgData: CoinGeckoMcapData,
  geckoId?: string,
): SupplementalPriceResolution | null {
  if (!geckoId) return null;

  const dlEntry = priceData.coins[`coingecko:${geckoId}`];
  const dlPrice = toPositiveFiniteNumber(dlEntry?.price);
  const direct = resolveSupplementalCoinGeckoPrice(cgData, geckoId);
  if (dlPrice != null) {
    const observedAt = toPositiveFiniteNumber(dlEntry?.timestamp) ?? null;
    const resolution = {
      price: dlPrice,
      source: "coingecko-mirror" as const,
      observedAt,
      observedAtMode: observedAt != null ? "upstream" as const : null,
    };
    const freshResolution = normalizeFreshSupplementalPriceResolution(resolution);
    // A quote without an upstream time never beats a dated one.
    if (freshResolution && (freshResolution.observedAt != null || direct?.observedAt == null)) return freshResolution;
  }

  return direct;
}

export function resolveSupplementalCoinGeckoPrice(cgData: CoinGeckoMcapData, geckoId?: string): SupplementalPriceResolution | null {
  const cgEntry = geckoId ? cgData[geckoId] : undefined;
  const cgPrice = toPositiveFiniteNumber(cgEntry?.usd);
  if (cgPrice != null) {
    const observedAt = toPositiveFiniteNumber(cgEntry?.last_updated_at) ?? null;
    const resolution = {
      price: cgPrice,
      source: "coingecko" as const,
      observedAt,
      observedAtMode: observedAt != null ? "upstream" as const : null,
    };
    return normalizeFreshSupplementalPriceResolution(resolution);
  }

  return null;
}

export function getSupplementalDefiLlamaContractPriceKey(
  meta: WorkerStablecoinMetaView,
  reviewedChain = meta.id === "dusd-dialectic" || meta.id === "svzchf-frankencoin" || meta.id === "said-gaib" || meta.id === "usd3-3jane" ? "ethereum"
    : meta.id === "gldt-gold-dao" ? "icp" : undefined,
): string | null {
  if ((meta.geckoId && !reviewedChain) || !isSolomonPriceIdentityAllowed(meta.id, "defillama-contract")) return null;

  const contract = selectSupplementalOnchainSupplyProbeContract(reviewedChain
    ? { ...meta, contracts: meta.contracts?.filter(({ chain }) => chain === reviewedChain) }
    : meta);
  if (!contract) return null;

  const address = CHAIN_META[contract.chain]?.type === "evm" ? contract.address.toLowerCase() : contract.address;
  return `${contract.chain}:${address}`;
}

export function resolveSupplementalContractPrice(
  priceData: SupplementalDefiLlamaPriceData,
  meta: WorkerStablecoinMetaView,
  fxRates?: Record<string, number>,
  contractFillDefaultPrices?: ReadonlySet<number>,
  reviewedChain?: string,
): SupplementalPriceResolution | null {
  const priceKey = getSupplementalDefiLlamaContractPriceKey(meta, reviewedChain);
  if (!priceKey) return null;

  const dlEntry = priceData.coins[priceKey];
  const dlPrice = toPositiveFiniteNumber(dlEntry?.price);
  if (dlPrice == null) return null;
  if (contractFillDefaultPrices?.has(dlPrice)) return null;
  if (dlEntry?.symbol?.trim().toUpperCase() !== meta.symbol.trim().toUpperCase()) return null;
  if (
    typeof dlEntry.confidence !== "number" ||
    !Number.isFinite(dlEntry.confidence) ||
    dlEntry.confidence < SUPPLEMENTAL_DL_CONTRACT_MIN_CONFIDENCE
  ) {
    return null;
  }

  if (
    !isReasonablePrice(
      dlPrice,
      pegTypeKey(meta),
      fxRates,
      buildPriceReasonablenessOptions({
        navToken: meta.flags.navToken,
        commodityOunces: meta.commodityOunces,
      }),
    )
  ) {
    return null;
  }

  const observedAt = toPositiveFiniteNumber(dlEntry?.timestamp) ?? null;
  const resolution = {
    price: dlPrice,
    source: "defillama-contract" as const,
    observedAt,
    observedAtMode: observedAt != null ? "upstream" as const : null,
  };
  return normalizeFreshSupplementalPriceResolution(resolution, { requireObservedAt: true });
}

type SupplementalAssetMeta = {
  id: string;
  name: string;
  symbol: string;
  geckoId?: string;
  commodityOunces?: number;
  flags: { pegCurrency: string; backing: string };
  contracts?: WorkerStablecoinMetaView["contracts"];
};

export function getSupplementalChainLabels(meta: Pick<SupplementalAssetMeta, "contracts">): string[] {
  const labels = (meta.contracts ?? [])
    .map((contract) => CHAIN_META[contract.chain]?.name ?? contract.chain)
    .filter((label): label is string => typeof label === "string" && label.length > 0);

  return Array.from(new Set(labels));
}

export function buildSupplementalAsset(input: {
  meta: SupplementalAssetMeta;
  priceResolution: SupplementalPriceResolution | null;
  priceSource?: PeggedAsset["priceSource"];
  priceConfidence?: PeggedAsset["priceConfidence"];
  priceUpdatedAt?: number | null;
  priceObservedAt?: number | null;
  priceObservedAtMode?: PriceObservedAtMode | null;
  priceSyncedAt?: number | null;
  nowSec?: number;
  mcap: number | null;
  supplySource: string;
  supplyObservedAt?: number | null;
  supplyObservedAtKind?: PeggedAsset["supplyObservedAtKind"];
  supplyPerimeter?: PeggedAsset["supplyPerimeter"];
  nativeChainPartition?: PeggedAsset["nativeChainPartition"];
  chainCirculating?: PeggedAsset["chainCirculating"];
  circulatingPrevDay?: number | null;
  circulatingPrevWeek?: number | null;
  circulatingPrevMonth?: number | null;
  chainLabels?: PeggedAsset["chains"];
} & SupplyQuantityFields): PeggedAsset & SupplyQuantityFields {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const pKey = pegTypeKey(input.meta);
  const priceResolution = input.priceResolution;
  return {
    id: input.meta.id,
    name: input.meta.name,
    symbol: input.meta.symbol,
    geckoId: input.meta.geckoId,
    pegType: pKey,
    pegMechanism: input.meta.flags.backing,
    price: priceResolution?.price ?? null,
    priceSource: priceResolution?.source ?? input.priceSource,
    priceConfidence: input.priceConfidence ?? (priceResolution ? "single-source" : null),
    priceUpdatedAt: priceResolution ? (priceResolution.observedAt ?? null) : (input.priceUpdatedAt ?? null),
    priceObservedAt: priceResolution ? (priceResolution.observedAt ?? null) : (input.priceObservedAt ?? null),
    priceObservedAtMode: priceResolution
      ? (priceResolution.observedAt != null ? (priceResolution.observedAtMode ?? "unknown") : "unknown")
      : (input.priceObservedAtMode ?? null),
    priceSyncedAt: priceResolution ? nowSec : (input.priceSyncedAt ?? null),
    supplySource: input.supplySource,
    supplyObservedAt: input.supplyObservedAt ?? null,
    ...(input.supplyObservedAtKind && input.supplyObservedAt != null ? { supplyObservedAtKind: input.supplyObservedAtKind } : {}),
    circulatingNative: input.circulatingNative,
    valuationPriceUsd: input.valuationPriceUsd,
    valuationObservedAtSec: input.valuationObservedAtSec,
    ...(input.supplyPerimeter ? { supplyPerimeter: input.supplyPerimeter } : {}),
    circulating: input.mcap == null ? {} : { [pKey]: input.mcap },
    circulatingPrevDay: input.circulatingPrevDay != null ? { [pKey]: input.circulatingPrevDay } : null,
    circulatingPrevWeek: input.circulatingPrevWeek != null ? { [pKey]: input.circulatingPrevWeek } : null,
    circulatingPrevMonth: input.circulatingPrevMonth != null ? { [pKey]: input.circulatingPrevMonth } : null,
    chainCirculating: input.chainCirculating ?? {},
    ...(input.nativeChainPartition ? { nativeChainPartition: input.nativeChainPartition } : {}),
    chains: input.chainLabels ?? getSupplementalChainLabels(input.meta),
    commodityOunces: input.meta.commodityOunces,
  } as PeggedAsset;
}

/**
 * Curated aggregate on-chain supply for supplemental lanes whose upstream row
 * carries no per-chain breakdown. Returns null unless the asset has a curated
 * aggregate config, a usable price, and every configured leg reads, so an
 * unreadable chain can never silently undercount.
 */
export async function resolveCuratedAggregateSupplementalSupply(
  meta: WorkerStablecoinMetaView,
  priceData: SupplementalDefiLlamaPriceData,
  cgData: CoinGeckoMcapData,
  chainRpcs?: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
  dwellirNative?: DwellirNativeCapability,
  evidence?: CommodityValuationEvidence,
): Promise<{
  mcap: number;
  supplySource: string;
  supplyObservedAt: number | null;
  supplyObservedAtKind?: PeggedAsset["supplyObservedAtKind"];
  chainCirculating: PeggedAsset["chainCirculating"];
  nativeChainPartition?: PeggedAsset["nativeChainPartition"];
} & SupplyQuantityFields | null> {
  // GLDT's ICP ledger is the canonical stock. Use its own timestamped quote
  // only for valuation when neither CoinGecko lane can supply a usable price.
  const priceResolution = admitCommodityValuation(meta, resolveSupplementalPrice(priceData, cgData, meta.geckoId), evidence)
    ?? (meta.id === "gldt-gold-dao"
      ? admitCommodityValuation(meta, resolveSupplementalContractPrice(priceData, meta, evidence?.validationReferences?.rates), evidence)
      : null);
  if (!priceResolution) return null;

  const aggregate = await fetchCuratedAggregateOnChainMcap(meta, priceResolution.price, chainRpcs, signal, dwellirNative);
  if (!aggregate) return null;

  return {
    mcap: aggregate.mcap,
    circulatingNative: aggregate.nativeSupply,
    valuationPriceUsd: priceResolution.price,
    valuationObservedAtSec: priceResolution.observedAt,
    supplySource: aggregate.supplySource,
    supplyObservedAt: aggregate.observedAt ?? null,
    ...(aggregate.observedAtKind ? { supplyObservedAtKind: aggregate.observedAtKind } : {}),
    chainCirculating: toPublicChainCirculating(aggregate.chainCirculating),
    nativeChainPartition: aggregate.nativeChainPartition,
  };
}

/**
 * Build commodity rows serially. Commodity rows fail closed when neither a
 * curated aggregate nor a trusted upstream source provides supply.
 */
export async function fetchCommodityTokens(
  metas: readonly WorkerStablecoinMetaView[],
  options: {
    logPrefix: string;
    priceData: SupplementalDefiLlamaPriceData;
    cgData: CoinGeckoMcapData;
    resolveSupply: (meta: WorkerStablecoinMetaView) => Promise<{
      mcap: number | null;
      supplySource: string;
      supplyObservedAt?: number | null;
      supplyObservedAtKind?: PeggedAsset["supplyObservedAtKind"];
      chainCirculating?: PeggedAsset["chainCirculating"];
      nativeChainPartition?: PeggedAsset["nativeChainPartition"];
    } & SupplyQuantityFields>;
  },
): Promise<PeggedAsset[]> {
  const tokens: PeggedAsset[] = [];
  for (const meta of metas) {
    const supply = await options.resolveSupply(meta);
    if (supply.mcap == null ? supply.supplySource !== "onchain-supply-withheld" :
      !Number.isFinite(supply.mcap) || supply.mcap < 0) {
      logWorkerEventArgs("handler", "warn", `[${options.logPrefix}] No admitted mcap for ${meta.symbol}, skipping`);
      continue;
    }
    tokens.push(buildSupplementalAsset({
      meta,
      priceResolution: resolveSupplementalPrice(options.priceData, options.cgData, meta.geckoId),
      ...supply,
    }));
  }
  return tokens;
}

export async function fetchSupplementalPriceData(
  metas: WorkerStablecoinMetaView[],
  logPrefix: string,
  signal?: AbortSignal,
  db?: D1Database,
  additionalContractKeys: readonly string[] = [],
): Promise<SupplementalDefiLlamaPriceData> {
  const coinIds = metas
    .flatMap((token) => {
      const ids: string[] = [];
      if (token.geckoId) ids.push(`coingecko:${token.geckoId}`);
      const contractPriceKey = getSupplementalDefiLlamaContractPriceKey(token);
      if (contractPriceKey) ids.push(contractPriceKey);
      return ids;
    })
    .concat(additionalContractKeys)
    .join(",");
  if (!coinIds) return { coins: {} };

  const dlAllowed = db ? await shouldAttemptFetch(db, CIRCUIT_SOURCE.DL_COINS) : true;
  if (!dlAllowed) {
    logWorkerEventArgs("handler", "warn", `[${logPrefix}] DefiLlama coins circuit open; using CoinGecko simple price fallback when available`);
    return { coins: {} };
  }

  let priceResult: Awaited<ReturnType<typeof fetchTextWithRetry>> | null = null;
  try {
    priceResult = await fetchTextWithRetry(
      `${DEFILLAMA_COINS}/prices/current/${coinIds}`,
      signal ? { signal } : undefined,
      2,
      { returnFinalResponse: true },
    );
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("handler", "warn", `[${logPrefix}] Price fetch threw; using CoinGecko simple price fallback when available`, err);
    if (db) await recordOutcomeSafe(db, CIRCUIT_SOURCE.DL_COINS, false);
    return { coins: {} };
  }
  if (!priceResult?.response.ok) {
    logWorkerEventArgs("handler", "warn",
      `[${logPrefix}] Price fetch failed: ${priceResult?.response.status ?? "no response"}; using CoinGecko simple price fallback when available`,
    );
    if (db) await recordOutcomeSafe(db, CIRCUIT_SOURCE.DL_COINS, false);
    return { coins: {} };
  }

  let rawPriceData: unknown;
  try {
    rawPriceData = JSON.parse(priceResult.body);
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("handler", "warn", `[${logPrefix}] Price payload parse failed; using CoinGecko simple price fallback when available`, err);
    if (db) await recordOutcomeSafe(db, CIRCUIT_SOURCE.DL_COINS, false);
    return { coins: {} };
  }

  const parsed = DLPriceResponseSchema.safeParse(rawPriceData);
  if (!parsed.success) {
    if (db) await recordOutcomeSafe(db, CIRCUIT_SOURCE.DL_COINS, false);
    return { coins: {} };
  }

  const rawEntries = Object.entries(parsed.data.coins);
  const invalidKeys: string[] = [];
  const coins = Object.fromEntries(rawEntries.flatMap(([key, value]) => {
    const entry = SupplementalDefiLlamaPriceEntrySchema.safeParse(value);
    if (entry.success) return [[key, entry.data] as const];
    invalidKeys.push(key);
    return [];
  }));
  const allEntriesMalformed = rawEntries.length > 0 && invalidKeys.length === rawEntries.length;
  if (invalidKeys.length > 0) {
    logWorkerEvent({
      scope: "handler", job: "sync-stablecoins", level: "warn", event: "supplemental-price-entries-quarantined",
      message: `[${logPrefix}] Malformed DefiLlama price entries omitted`,
      metadata: { invalidCount: invalidKeys.length, invalidKeys, allEntriesMalformed },
    });
  }

  if (db) await recordOutcomeSafe(db, CIRCUIT_SOURCE.DL_COINS, !allEntriesMalformed);
  return { coins };
}
