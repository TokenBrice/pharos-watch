import type { PriceCacheEntry } from "../../../lib/price-cache";
import { logWorkerEvent, logWorkerEventArgs } from "../../../lib/structured-log";
import {
  WORKER_ACTIVE_META_BY_ID,
  WORKER_ACTIVE_STABLECOINS,
  type WorkerStablecoinMetaView,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import { detectDefiLlamaContractFillDefaultPrices } from "@shared/lib/pricing-source-policy";
import { REVIEWED_ONCHAIN_SUPPLY_PLANS, getOnchainSupplyHoldReason, isOnchainSupplyPartitionExcluded, prefersReviewedNativeFiatSupply, selectCuratedAggregateOnchainSupplyProbeContracts, selectSupplementalOnchainSupplyProbeContract } from "@shared/lib/onchain-supply-probe";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { ONCHAIN_PARTITION_DIVERGENCE_DETAIL_LIMIT, type OnchainPartitionSummary } from "@shared/types/status/cron";
import { CHAIN_META } from "@shared/types/chain-identity";
import { throwIfAborted } from "../../../lib/abort";
import type { ChainRpcConfig } from "../../../lib/chain-registry";
import type { DwellirNativeCapability } from "../../../lib/dwellir-native";
import { mapWithConcurrency } from "../../../lib/concurrency";
import type { PeggedAsset } from "../enrich-prices";
import { buildZephyrProtocolPeggedAsset, fetchZephyrProtocolStats } from "../zephyr-zsd";
import { fetchHiveHbdProtocolSupply } from "../../reserve-adapters/hive-hbd-protocol";
import { getFreshSingleSourceNavParentId, resolveVaultNavSupplyPrice } from "../../../lib/authoritative-price-sources";
import { SUSD1PLUS_LORENZO_ID } from "../../../lib/authoritative-price-sources/route-capabilities";
import { fetchSusdSolayerNavPrice } from "../../../lib/authoritative-price-sources/susd-solayer";
import { buildPriceReasonablenessOptions, buildPriceValidationContext, isReasonablePrice, type PriceValidationReferences } from "../../../lib/price-validation";
import { resolveContractFillLineageGroup, validatePublishedAssetPrice } from "../../../lib/price-publish-policy";
import { buildPreviousTrustedPriceLookup } from "../pricing";
import { validatePricingSourceFreshness } from "../../../lib/pricing-source-freshness";
import { loadReserveNavSupplyPrice, reserveNavSupplyScopeReason } from "../../../lib/reserve-nav-price";
import { latestHbdQuote, loadReplayPriceCacheForTrustedContinuity, restoreCuratedAggregateChainPartition, restorePreferredNativeSupply, reviewedOnchainSupplyHoldFields } from "../supply-restore";
import { assetPriceObservationClock, validateAssetPricingSourceFreshness } from "../price-metadata";
import { MOVEMENT_USDCX_ID, fetchCuratedAggregateOnChainMcap, fetchOnChainMcap, fetchOnChainSupplyPartition, fetchPinnedNativeShares, prefersOnChainSupplyMcap, toPublicChainCirculating } from "./onchain-supply";
import type { CuratedSupplyReader } from "../fallback-intake";
import {
  fetchSupplementalPriceData,
  buildSupplementalAsset,
  admitsSupplementalValuation,
  getCoinGeckoCapQuantity,
  getSupplementalDefiLlamaContractPriceKey,
  pegTypeKey,
  resolveLowVolumeCoinGeckoPrice,
  resolveSupplementalContractPrice,
  resolveSupplementalCoinGeckoMcap,
  resolveSupplementalPrice,
  toPositiveFiniteNumber,
  valuesSupplyAtContractRate,
  type CoinGeckoMcapData,
  type SupplementalPriceResolution,
} from "./shared";

// BUIDL and reviewed non-commodity preferred-native assets retain DefiLlama detail/history
// identity where configured, while reviewed native stock owns live supply.
export const FIAT_CG_METAS: WorkerStablecoinMetaView[] = WORKER_ACTIVE_STABLECOINS.filter(
  (stablecoin) => stablecoin.detailProvider === "coingecko" || prefersReviewedNativeFiatSupply(stablecoin),
);
const FIAT_CG_TOKEN_CONCURRENCY = 2;
// Measured full-roster reads need more than 20s; retain rotation under the 30s ceiling.
export const ONCHAIN_PARTITION_STAGE_BUDGET_MS = 30_000;
// DefiLlama-owned NAV parents absent from this batch; intake values vault supply
// before this run's parent prices exist, so their direct CG quote rides the batch.
export const FIAT_CG_NAV_PARENT_METAS = [...new Map(FIAT_CG_METAS.flatMap((meta) => {
  const parentId = getFreshSingleSourceNavParentId(meta.id);
  const parent = parentId ? WORKER_ACTIVE_META_BY_ID.get(parentId) : undefined;
  return parent?.geckoId ? [[parent.id, parent] as const] : [];
})).values()];
const YUZU_NAV_PARENT = FIAT_CG_NAV_PARENT_METAS.find(({ id }) => id === "yzusd-yuzu");
const YUZU_NAV_PARENT_CHAIN = "plasma";
const YUZU_NAV_PARENT_CONTRACT_KEY = YUZU_NAV_PARENT
  ? getSupplementalDefiLlamaContractPriceKey(YUZU_NAV_PARENT, YUZU_NAV_PARENT_CHAIN)
  : null;

/**
 * Run-local NAV parent rows: previous published rows plus independently admitted
 * parent quotes (fresh upstream clock, positive reasonable price).
 * These supply-only stubs are never published; the trust gate still judges each.
 */
function buildNavParentAssetsById(
  cgData: CoinGeckoMcapData,
  previousAssetsById: ReadonlyMap<string, PeggedAsset> | undefined,
  fxFallbackRates: Record<string, number> | undefined,
  nowSec: number,
  yuzuContractQuote: SupplementalPriceResolution | null,
): ReadonlyMap<string, PeggedAsset> {
  const current = FIAT_CG_NAV_PARENT_METAS.flatMap((parent) => {
    const entry = cgData[parent.geckoId!];
    const price = toPositiveFiniteNumber(entry?.usd);
    const freshness = validatePricingSourceFreshness({
      source: "coingecko", observedAt: entry?.last_updated_at, observedAtMode: "upstream", nowSec, requireObservedAt: true,
    });
    const directQuote = price != null && freshness.accepted && freshness.observedAt != null &&
      isReasonablePrice(price, pegTypeKey(parent), fxFallbackRates, buildPriceReasonablenessOptions({
        navToken: parent.flags.navToken, commodityOunces: parent.commodityOunces,
      }))
      ? { price, source: "coingecko", observedAt: freshness.observedAt }
      : null;
    const quote = directQuote ?? (parent.id === YUZU_NAV_PARENT?.id ? yuzuContractQuote : null);
    if (!quote) return [];
    const asset: PeggedAsset = {
      id: parent.id, name: parent.name, symbol: parent.symbol, price: quote.price,
      priceSource: quote.source, priceConfidence: "single-source",
      priceObservedAt: quote.observedAt, priceObservedAtMode: "upstream", priceSyncedAt: nowSec,
    };
    return [[parent.id, asset] as const];
  });
  if (current.length === 0) return previousAssetsById ?? new Map();
  return new Map([...(previousAssetsById ?? []), ...current]);
}

export async function fetchFiatCoinGeckoTokens(
  cgData: CoinGeckoMcapData,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  fxFallbackRates?: Record<string, number>,
  db?: D1Database,
  previousAssetsById?: ReadonlyMap<string, PeggedAsset>,
  dwellirNative?: DwellirNativeCapability,
  reportPartitionSummary?: (summary: OnchainPartitionSummary) => void,
  syncStartSec?: number,
  replayPriceCache?: Map<string, PriceCacheEntry> | null,
  partitionStageGate?: Promise<void>,
  validationReferences?: PriceValidationReferences,
  readCuratedSupply: CuratedSupplyReader = fetchCuratedAggregateOnChainMcap,
): Promise<PeggedAsset[]> {
  throwIfAborted(signal);
  const summary: OnchainPartitionSummary = {
    candidates: 0, entered: 0, retained: 0, carried: 0, divergent: 0, unreadable: 0,
    deadlineSkipped: 0, carryExpired: 0, divergences: [], divergencesTruncated: 0,
  };
  if (FIAT_CG_METAS.length === 0) {
    reportPartitionSummary?.(summary);
    return [];
  }
  const runNowSec = Math.floor(Date.now() / 1000);
  const replaySnapshot = replayPriceCache === undefined && db &&
    (YUZU_NAV_PARENT != null || FIAT_CG_METAS.some(meta => meta.id === "buidl-blackrock"))
    ? await loadReplayPriceCacheForTrustedContinuity(db, true).catch(() => null) : replayPriceCache;
  const previousTrustedPrices = buildPreviousTrustedPriceLookup(new Map(previousAssetsById), syncStartSec ?? runNowSec,
    replaySnapshot ?? undefined);
  throwIfAborted(signal);
  let partitionStage: { timeout: ReturnType<typeof createTimeoutSignal>; deadlineAtMs: number } | undefined;
  let partitionCandidateCount = 0;
  let partitionStartOffset = 0;
  let deadlineSkippedCount = 0;

  try {
    let hiveSupply: Awaited<ReturnType<typeof fetchHiveHbdProtocolSupply>> | null = null;
    const hbd = FIAT_CG_METAS.find((meta) => REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.nativeWorkflow === "hive-debt");
    if (hbd) {
      try {
        if (hbd.liveReservesConfig?.adapter !== "hive-hbd-protocol") {
          throw new Error("HBD native supply requires the reviewed Hive protocol configuration");
        }
        // Drain the two-node proof before other supplemental fetches; peak remains unchanged.
        hiveSupply = await fetchHiveHbdProtocolSupply(hbd.liveReservesConfig, signal ?? new AbortController().signal);
      } catch (error) {
        throwIfAborted(signal);
        logWorkerEvent({
          scope: "handler", job: "sync-stablecoins", level: "warn", event: "supplemental-supply-withheld",
          message: "[fiat-cg] HBD native supply unavailable",
          metadata: { stablecoinId: hbd.id, reason: "hive-native-supply-unavailable", detail: String(error), rule: "R4" },
        });
      }
    }
    const hasZephyrScannerAsset = FIAT_CG_METAS.some((meta) => REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.nativeWorkflow === "zephyr-scanner");
    const [priceData, zephyrProtocolStats] = await Promise.all([
      fetchSupplementalPriceData(FIAT_CG_METAS, "fiat-cg", signal, db,
        YUZU_NAV_PARENT_CONTRACT_KEY ? [YUZU_NAV_PARENT_CONTRACT_KEY] : []),
      hasZephyrScannerAsset ? fetchZephyrProtocolStats(signal) : Promise.resolve(null),
    ]);
    const supplementalContractQuotes = [...FIAT_CG_METAS, ...(YUZU_NAV_PARENT ? [YUZU_NAV_PARENT] : [])].flatMap((meta) => {
      const priceKey = meta === YUZU_NAV_PARENT ? YUZU_NAV_PARENT_CONTRACT_KEY : getSupplementalDefiLlamaContractPriceKey(meta);
      const dlPrice = priceKey ? toPositiveFiniteNumber(priceData.coins[priceKey]?.price) : null;
      return priceKey && dlPrice != null
        ? [{ id: meta.id, price: dlPrice, lineageGroup: resolveContractFillLineageGroup(meta.id), tokenKey: priceKey }]
        : [];
    });
    const supplementalContractFillDefaults = detectDefiLlamaContractFillDefaultPrices(supplementalContractQuotes);
    const yuzuContractQuote = YUZU_NAV_PARENT
      ? resolveSupplementalContractPrice(priceData, YUZU_NAV_PARENT, fxFallbackRates, supplementalContractFillDefaults, YUZU_NAV_PARENT_CHAIN)
      : null;
    // Preserve the exact-contract publication bounds before valuing vault stock.
    const admittedYuzuQuote = replaySnapshot !== null && yuzuContractQuote && YUZU_NAV_PARENT && validatePublishedAssetPrice({
      asset: { price: yuzuContractQuote.price, priceSource: yuzuContractQuote.source, priceConfidence: "single-source" },
      validationContext: buildPriceValidationContext({ stablecoinId: YUZU_NAV_PARENT.id }),
      previousTrustedPrice: previousTrustedPrices.get(YUZU_NAV_PARENT.id),
    }).accepted ? yuzuContractQuote : null;
    const navParentAssetsById = buildNavParentAssetsById(cgData, previousAssetsById, fxFallbackRates, runNowSec, admittedYuzuQuote);

    const mcapMap: Record<string, number> = {};
    for (const token of FIAT_CG_METAS) {
      if (REVIEWED_ONCHAIN_SUPPLY_PLANS[token.id]?.nativeWorkflow === "hive-debt") continue;
      const mcap = resolveSupplementalCoinGeckoMcap(cgData, token.geckoId);
      if (mcap != null) mcapMap[token.id] = mcap;
    }

    const partitionCandidates = FIAT_CG_METAS.filter((meta) => mcapMap[meta.id] != null
      && !isOnchainSupplyPartitionExcluded(meta.id)
      && !prefersOnChainSupplyMcap(meta) && REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.nativeWorkflow !== "pinned-native-shares"
      && (selectCuratedAggregateOnchainSupplyProbeContracts(meta) || selectSupplementalOnchainSupplyProbeContract(meta)));
    partitionCandidateCount = partitionCandidates.length;
    summary.candidates = partitionCandidateCount;
    // Only the first worker pair is guaranteed a read before the deadline.
    const partitionStride = Math.min(partitionCandidateCount, FIAT_CG_TOKEN_CONCURRENCY);
    partitionStartOffset = partitionCandidateCount === 0 ? 0
      : (Math.floor(runNowSec / CRON_SCHEDULE_CADENCES.quarterHourly.intervalSec) * partitionStride) % partitionCandidateCount;
    const carriableIds = new Set(partitionCandidates.filter((meta) => {
      const previous = previousAssetsById?.get(meta.id);
      if (!previous) return false;
      const restored = restoreCuratedAggregateChainPartition({
        ...previous, circulating: { [pegTypeKey(meta)]: mcapMap[meta.id] }, chainCirculating: {},
      }, previous, runNowSec, true);
      return restored != null && !restored.expired;
    }).map((meta) => meta.id));
    const rotatedCandidates = partitionCandidates.slice(partitionStartOffset).concat(partitionCandidates.slice(0, partitionStartOffset));
    // Keep the leading window intact: global uncarried-first sorting could starve carried candidates.
    const orderedCandidates = [rotatedCandidates.slice(0, partitionStride), rotatedCandidates.slice(partitionStride)]
      .flatMap((window) => window.sort((a, b) => Number(carriableIds.has(a.id)) - Number(carriableIds.has(b.id))));
    const partitionCandidateIds = new Set(partitionCandidates.map((meta) => meta.id));
    let nextPartitionIndex = 0;
    // Rotate only candidate slots; other supply paths keep their order and published rows retain catalog order.
    const processingMetas = FIAT_CG_METAS.map((meta) => partitionCandidateIds.has(meta.id)
      ? orderedCandidates[nextPartitionIndex++] : meta);
    const partitionReads = new Map<string, () => Promise<PeggedAsset>>();

    const results = await mapWithConcurrency(
      processingMetas,
      FIAT_CG_TOKEN_CONCURRENCY,
      async (meta) => {
        const nativeWorkflow = REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.nativeWorkflow;
        const nowSec = Math.floor(Date.now() / 1000);
        const pKey = pegTypeKey(meta);
        // Strict path first (15-min freshness gate). If that rejects but CG returned
        // a valid price, fall back to the relaxed `coingecko-low-volume` lane so
        // CG-only stablecoins with slow upstream tickers don't surface as
        // `priceSource: missing`. Diagnosis pattern: detailProvider="coingecko"
        // with llamaId=null + low volume → upstream last_updated_at exceeds 15min.
        // USD3 asks DefiLlama's contract quote first. The CoinGecko-keyed copy of that quote expires after 15 minutes, and
        // CoinGecko's own spot was 0.6% lower on 2026-12-25, so a late quote would move the market cap without a token moving.
        const quote = resolveSupplementalPrice(priceData, cgData, meta.geckoId);
        const datedQuote = quote?.observedAt == null ? null : quote;
        let priceResolution = meta.id === "usd3-3jane" ? null : datedQuote;
        if (!priceResolution) {
          const contractQuote = resolveSupplementalContractPrice(
            priceData,
            meta,
            fxFallbackRates,
            supplementalContractFillDefaults,
          );
          if (contractQuote && (!meta.geckoId || (replaySnapshot !== null && validatePublishedAssetPrice({
            asset: { price: contractQuote.price, priceSource: contractQuote.source, priceConfidence: "single-source" },
            validationContext: buildPriceValidationContext({ stablecoinId: meta.id }),
            previousTrustedPrice: previousTrustedPrices.get(meta.id),
          }).accepted))) priceResolution = contractQuote;
        }
        const isBuidl = meta.id === "buidl-blackrock";
        const needsDatedQuote = isBuidl || ["msusd-metronome", "ausd-agora", "mai-qidao", "m-m0"].includes(meta.id);
        // Keep only strictly fresh (<= 15m) quotes on asset.price so primary/fallback passes still run.
        // Restrict the 7-day low-volume CoinGecko quote to supply valuation only.
        priceResolution ??= datedQuote ?? (needsDatedQuote ? null : quote);
        const lowVolumeSupplyQuote = priceResolution ? null : resolveLowVolumeCoinGeckoPrice(cgData, meta.geckoId);
        const supplyPriceResolution = priceResolution ?? lowVolumeSupplyQuote;
        const pegReferencePrice = toPositiveFiniteNumber(fxFallbackRates?.[pKey]);
        if (nativeWorkflow === "hive-debt") {
          if (!hiveSupply) return null;
          const hbdPriceResolution = priceResolution && isReasonablePrice(priceResolution.price, pKey, fxFallbackRates)
            ? priceResolution : null;
          // HBD savings pay interest in HBD units; the token is not an accumulating NAV share. The Hive market is read later
          // in the run and half the reads find no recent trade, so the last price we published values the units for up to a
          // day. Never par, HBD trades well below it (DEC-20261225-2): without such a price restoreMissingTrackedAssets()
          // carries the last supply figure, or the row stays without one so that its price can return.
          const previous = previousAssetsById?.get(meta.id);
          const quote = latestHbdQuote(previous, nowSec);
          if (!quote && previous && getCirculatingRawOrNull(previous) != null) return null;
          const valuationPrice = quote?.price ?? null;
          const mcap = valuationPrice == null ? null : hiveSupply.supply * valuationPrice;
          if (mcap != null && (!Number.isFinite(mcap) || mcap < 0)) return null;
          return buildSupplementalAsset({
            meta, priceResolution: hbdPriceResolution, nowSec, mcap,
            supplySource: mcap == null ? "onchain-supply-withheld" : "onchain-circulating-supply",
            supplyObservedAt: hiveSupply.observedAt,
            chainLabels: ["Hive"],
            circulatingNative: hiveSupply.supply,
            valuationPriceUsd: valuationPrice,
            valuationObservedAtSec: quote?.observedAt,
          });
        }
        // USD is the base currency; fxFallbackRates omits peggedUSD. Default to 1.0 for
        // plain USD-pegged coins with no CG/DL price source so the on-chain fallback can compute mcap.
        // NAV/yield-bearing assets need an observed market price; do not par-value them or use an FX reference.
        const navLikeAsset = meta.flags.navToken || meta.flags.yieldBearing;
        const priceConfidence: PeggedAsset["priceConfidence"] = priceResolution
          ? priceResolution.source === "coingecko-low-volume"
            ? "fallback"
            : "single-source"
          : null;
        const priceQuote = { priceResolution, priceConfidence };
        // A quote that publication would reject never values native stock. Without the price cache that is unknown, since
        // pricing reads it again and may then refuse, so nothing is valued, not even at par. Solayer sUSD and Lorenzo sUSD1+ use a contract value.
        // BUIDL, msUSD, AUSD, MAI and M need a dated quote: without one the last chain-read supply stands. M has none of
        // its own, so mUSD's quote values its supply through the 1:1 route that also prices M.
        const mQuote = meta.id === "m-m0" && !supplyPriceResolution
          ? await resolveVaultNavSupplyPrice(meta.id, previousAssetsById ?? new Map(), db, signal, chainRpcs, previousAssetsById) : null;
        if ((needsDatedQuote && !mQuote) || ((supplyPriceResolution || replaySnapshot === null) && prefersReviewedNativeFiatSupply(meta) && !valuesSupplyAtContractRate(meta.id))) {
          const validationAsset = buildSupplementalAsset({
            meta,
            priceResolution: supplyPriceResolution,
            priceConfidence: supplyPriceResolution
              ? (supplyPriceResolution.source === "coingecko-low-volume" ? "fallback" : "single-source")
              : null,
            nowSec,
            mcap: null,
            supplySource: "onchain-supply-withheld",
          });
          const publishedCandidate = buildSupplementalAsset({
            meta, ...priceQuote, nowSec, mcap: null, supplySource: "onchain-supply-withheld",
          });
          if (replaySnapshot === null || !supplyPriceResolution || (isBuidl && !validateAssetPricingSourceFreshness(meta.id, {
            source: validationAsset.priceSource || "defillama", observedAt: assetPriceObservationClock(validationAsset),
            observedAtMode: validationAsset.priceObservedAtMode, nowSec: syncStartSec ?? runNowSec,
          }).accepted) || !validatePublishedAssetPrice({
            asset: validationAsset, validationContext: buildPriceValidationContext({ stablecoinId: meta.id }),
            previousTrustedPrice: previousTrustedPrices.get(meta.id), validationReferences,
          }).accepted) return restorePreferredNativeSupply(publishedCandidate, previousAssetsById?.get(meta.id), nowSec);
        }
        const usdPegDefault = !navLikeAsset && meta.flags.pegCurrency === "USD" ? 1.0 : undefined;
        // NAV assets that lost every market price source (e.g. a CoinGecko
        // delisting) fall back to the authoritative protocol-redeem NAV route
        // for supply valuation only; the published price stays with the live
        // override stage. Fail-closed: no trusted NAV -> the coin stays out.
        let navSupplyPrice = mQuote?.price;
        let navSupplyObservedAt = mQuote?.observedAt;
        const requiresClassScope = nativeWorkflow === "pinned-native-shares";
        const reserveNav = navLikeAsset && (!supplyPriceResolution || requiresClassScope)
          ? await loadReserveNavSupplyPrice(meta, db, nowSec) : null;
        if (navLikeAsset && !supplyPriceResolution) {
          const navUsdRate = meta.flags.pegCurrency === "USD" ? 1 : pegReferencePrice;
          if (reserveNav && navUsdRate != null) {
            navSupplyPrice = reserveNav.price * navUsdRate;
            if (meta.flags.pegCurrency === "USD") navSupplyObservedAt = reserveNav.observedAt;
          }
        }
        if (navLikeAsset && !supplyPriceResolution && navSupplyPrice == null && !valuesSupplyAtContractRate(meta.id)) {
          // A same-run single-source quote must not displace a trusted composite for stricter vaults.
          const navParents = getFreshSingleSourceNavParentId(meta.id) ? navParentAssetsById : previousAssetsById ?? new Map();
          const navOverride = await resolveVaultNavSupplyPrice(meta.id, navParents, db, signal, chainRpcs, previousAssetsById);
          if (navOverride) {
            navSupplyPrice = navOverride.price;
            navSupplyObservedAt = navOverride.observedAt;
            logWorkerEventArgs(
              "handler",
              "info",
              `[fiat-cg] ${meta.symbol} supply valued from ${navOverride.source} NAV fallback (no market price source)`,
            );
          }
        }
        // Solayer pays a fixed USDC amount per raw token; market quotes are per displayed token and count the
        // accrual again. Lorenzo sUSD1+ is worth its contract NAV in USD1; CoinGecko's quote for it follows a pool
        // without volume. Without the contract value the row is restored or withheld, never valued at a quote.
        const contractValue = meta.id === "susd-solayer"
          ? await fetchSusdSolayerNavPrice({ assetsById: new Map(), chainRpcs }, signal)
          : meta.id === SUSD1PLUS_LORENZO_ID
            ? await resolveVaultNavSupplyPrice(meta.id, previousAssetsById ?? new Map(), db, signal, chainRpcs, previousAssetsById)
            : undefined;
        const rejectedFx = !navLikeAsset && meta.flags.pegCurrency !== "USD" && supplyPriceResolution &&
          !admitsSupplementalValuation(meta, {
            price: supplyPriceResolution.price, priceSource: supplyPriceResolution.source,
            priceConfidence: lowVolumeSupplyQuote ? "fallback" : "single-source",
          }, validationReferences, previousTrustedPrices.get(meta.id));
        const priceForSupply = rejectedFx ? null : contractValue !== undefined ? contractValue?.price : navLikeAsset
          ? supplyPriceResolution?.price ?? navSupplyPrice
          : supplyPriceResolution?.price ?? navSupplyPrice ?? pegReferencePrice ?? usdPegDefault;

        if (nativeWorkflow === "zephyr-scanner") {
          if (!zephyrProtocolStats) {
            logWorkerEventArgs("handler", "info", `[fiat-cg] No Zephyr scanner supply for ${meta.symbol}, skipping`);
            return null;
          }
          return buildZephyrProtocolPeggedAsset(meta, zephyrProtocolStats, priceResolution, nowSec);
        }

        const preferOnChainMcap = prefersOnChainSupplyMcap(meta);
        let mcap = preferOnChainMcap ? undefined : mcapMap[meta.id];
        const needsClassScope = requiresClassScope;
        const attachPartition = !needsClassScope && !preferOnChainMcap && !!mcap;
        let supplySource: string = "coingecko-fallback";
        let supplyObservedAt = mcap && meta.geckoId ? cgData[meta.geckoId]?.last_updated_at ?? null : null;
        let supplyObservedAtKind: PeggedAsset["supplyObservedAtKind"];
        let chainCirculating: PeggedAsset["chainCirculating"] = {};
        let nativeChainPartition: PeggedAsset["nativeChainPartition"];
        let supplyPerimeter: PeggedAsset["supplyPerimeter"];
        let circulatingNative: number | undefined;
        let supplyValuationPrice = priceForSupply;

        // Fallback: on-chain totalSupply × market/peg-reference price when CG has no market cap.
        // This keeps preview-only plain-par fiat assets in supply coverage without inventing a live market quote.
        if (!needsClassScope && (preferOnChainMcap || !mcap) && priceForSupply != null) {
          const aggregateOnChainMcap = await readCuratedSupply(meta, priceForSupply, chainRpcs, signal, dwellirNative);
          if (aggregateOnChainMcap) {
            mcap = aggregateOnChainMcap.mcap;
            circulatingNative = aggregateOnChainMcap.nativeSupply;
            supplyValuationPrice = aggregateOnChainMcap.valuationPriceUsd ?? priceForSupply;
            supplySource = aggregateOnChainMcap.supplySource;
            supplyObservedAt = aggregateOnChainMcap.observedAt ?? null;
            supplyObservedAtKind = aggregateOnChainMcap.observedAtKind;
            chainCirculating = toPublicChainCirculating(aggregateOnChainMcap.chainCirculating);
            supplyPerimeter = aggregateOnChainMcap.supplyPerimeter;
            nativeChainPartition = aggregateOnChainMcap.nativeChainPartition;
          }
        }

        // Movement's one register is already part of the budgeted two-reserve check.
        if (!needsClassScope && !mcap && priceForSupply != null && meta.id !== MOVEMENT_USDCX_ID) {
          const onChainMcap = await fetchOnChainMcap(meta, priceForSupply, chainRpcs, signal, dwellirNative);
          if (onChainMcap) {
            mcap = onChainMcap.mcap;
            circulatingNative = onChainMcap.nativeSupply;
            supplySource = onChainMcap.supplySource;
            supplyObservedAt = onChainMcap.observedAt ?? null;
            supplyObservedAtKind = onChainMcap.observedAtKind;
            chainCirculating = toPublicChainCirculating(onChainMcap.chainCirculating);
          }
        }
        if (getOnchainSupplyHoldReason(meta.id) && !supplyPerimeter) {
          const hold = reviewedOnchainSupplyHoldFields({ id: meta.id }, nowSec)!;
          logWorkerEvent({
            scope: "handler", job: "sync-stablecoins", level: "warn", event: "supplemental-supply-withheld",
            message: `[fiat-cg] ${meta.symbol} current token-stock perimeter unavailable`,
            metadata: { stablecoinId: meta.id, reason: hold.supplyUnavailableReason, rule: "R4" },
          });
          return {
            ...buildSupplementalAsset({ meta, priceResolution, nowSec, mcap: null, supplySource: "onchain-supply-withheld" }),
            ...hold,
          };
        }

        if (needsClassScope) {
          const nativeShares = await fetchPinnedNativeShares(meta, chainRpcs, signal);
          const scopeNowSec = Math.max(nowSec, Math.floor(Date.now() / 1000));
          const reason = reserveNavSupplyScopeReason(reserveNav, nativeShares, scopeNowSec);
          if (reason) {
            logWorkerEvent({
              scope: "handler", level: "warn", event: "reserve-nav-supply-withheld",
              message: `[fiat-cg] ${meta.symbol} on-chain supply scope unproven`,
              metadata: {
                stablecoinId: meta.id, reason, rule: "R4", nativeShares,
                classAssetsUsd: reserveNav?.metadata?.classAssetsUsd ?? null,
                sourceObservedAt: reserveNav?.observedAt ?? null,
                reserveFetchedAt: reserveNav?.metadata?.reserveFetchedAt ?? null,
              },
            });
            return null;
          }
          // Admission uses the getter quantity at issuer NAV; display valuation
          // may then use the observed market quote. A positive CG cap is ignored.
          if (!nativeShares || priceForSupply == null) return null;
          const nativeSupply = Number(BigInt(nativeShares.rawShares)) / 10 ** nativeShares.decimals;
          mcap = nativeSupply * priceForSupply;
          if (!Number.isFinite(mcap) || mcap <= 0) return null;
          const legEntries: Array<[string, { chainId: string; current: number }]> = [];
          for (const leg of nativeShares.legs) {
            const legMcap = (Number(BigInt(leg.rawShares)) / 10 ** leg.decimals) * priceForSupply;
            if (!Number.isFinite(legMcap) || legMcap <= 0) return null;
            const chainLabel = CHAIN_META[leg.chain]?.name ?? leg.chain;
            legEntries.push([chainLabel, { chainId: leg.chain, current: legMcap }]);
          }
          circulatingNative = nativeSupply;
          supplySource = "onchain-total-supply";
          supplyObservedAt = nativeShares.observedAt;
          chainCirculating = Object.fromEntries(legEntries);
        }

        if (preferOnChainMcap && !mcap) {
          return restorePreferredNativeSupply(buildSupplementalAsset({
            meta, ...priceQuote, nowSec, mcap: null, supplySource: "onchain-supply-withheld",
          }), previousAssetsById?.get(meta.id), nowSec);
        }

        if (priceForSupply == null && !mcap) {
          logWorkerEvent({
            scope: "handler", level: "warn", job: "sync-stablecoins",
            event: "supplemental-supply-withheld",
            message: `[fiat-cg] ${meta.symbol} has no admitted supply valuation`,
            metadata: { stablecoinId: meta.id, reason: navLikeAsset ? "nav-price-unavailable" : "supply-price-unavailable", rule: "R4" },
          });
          return null;
        }

        if (!mcap) {
          logWorkerEventArgs("handler", "info", `[fiat-cg] No mcap for ${meta.symbol}, skipping`);
          return null;
        }

        const asset = buildSupplementalAsset({
          meta,
          ...priceQuote,
          nowSec,
          mcap,
          supplySource,
          supplyObservedAt,
          supplyObservedAtKind,
          supplyPerimeter,
          circulatingNative,
          valuationPriceUsd: circulatingNative == null ? null : supplyValuationPrice,
          valuationObservedAtSec: circulatingNative == null ? null
            : contractValue ? contractValue.observedAt : supplyPriceResolution ? supplyPriceResolution.observedAt : navSupplyObservedAt,
          ...(supplySource === "coingecko-fallback" ? getCoinGeckoCapQuantity(meta, cgData[meta.geckoId!], mcap,
            supplyObservedAt, validationReferences, previousTrustedPrices.get(meta.id)) : {}),
          circulatingPrevDay: null,
          circulatingPrevWeek: null,
          circulatingPrevMonth: null,
          chainCirculating, nativeChainPartition,
        });
        if (!attachPartition || !partitionCandidateIds.has(meta.id)) return asset;
        partitionReads.set(meta.id, async () => {
          const diagnose = (reason: string, ratio: number | null = null) => {
            if (reason === "ratio-out-of-band") {
              summary.divergent++;
              if (ratio != null && summary.divergences.length < ONCHAIN_PARTITION_DIVERGENCE_DETAIL_LIMIT) {
                summary.divergences.push({ id: meta.id, ratio });
              }
            } else if (reason === "deadline-exhausted") summary.deadlineSkipped++;
            else summary.unreadable++;
            logWorkerEvent({
              scope: "handler", level: "warn", job: "sync-stablecoins", event: "onchain-partition-divergence",
              message: `[fiat-cg] ${meta.symbol} on-chain partition unavailable`,
              metadata: { stablecoinId: meta.id, reason, ratio },
            });
          };
          const carryPartition = () => {
            const previous = previousAssetsById?.get(meta.id);
            const restored = restoreCuratedAggregateChainPartition(
              asset, previous, Math.floor(Date.now() / 1000), true,
            );
            if (restored?.expired) summary.carryExpired++;
            else if (restored?.asset.chainPartition?.admission === "carried") summary.carried++;
            return restored?.asset ?? asset;
          };
          if (priceForSupply == null) {
            diagnose(navLikeAsset ? "nav-price-unavailable" : "supply-price-unavailable");
            return asset;
          }
          if (!partitionStage) {
            partitionStage = {
              timeout: createTimeoutSignal({ timeoutMs: ONCHAIN_PARTITION_STAGE_BUDGET_MS,
                timeoutReason: new DOMException("On-chain partition stage deadline", "TimeoutError"), parentSignal: signal }),
              deadlineAtMs: Date.now() + ONCHAIN_PARTITION_STAGE_BUDGET_MS,
            };
          }
          if (Date.now() >= partitionStage.deadlineAtMs || partitionStage.timeout.signal.aborted) {
            throwIfAborted(signal);
            deadlineSkippedCount++;
            diagnose("deadline-exhausted");
            return carryPartition();
          }
          try {
            const partition = await fetchOnChainSupplyPartition(meta, mcap, priceForSupply, previousAssetsById?.get(meta.id), chainRpcs, partitionStage.timeout.signal, dwellirNative);
            throwIfAborted(signal);
            if ("reason" in partition && partition.reason !== "legs-unreadable") {
              diagnose(partition.reason, partition.ratio);
              return asset;
            }
            if (Date.now() >= partitionStage.deadlineAtMs || partitionStage.timeout.signal.aborted) {
              diagnose("deadline-exhausted");
              return carryPartition();
            }
            if (!("reason" in partition)) {
              if (partition.chainPartition?.admission === "entered") summary.entered++;
              else if (partition.chainPartition?.admission === "retained") summary.retained++;
              return { ...asset, ...partition };
            }
            diagnose(partition.reason, partition.ratio);
            return carryPartition();
          } catch (error) {
            throwIfAborted(signal);
            diagnose(partitionStage.timeout.signal.aborted ? "deadline-exhausted" : "partition-invalid");
            if (!partitionStage.timeout.signal.aborted) logWorkerEventArgs("handler", "warn", "[fiat-cg] Partition read failed:", error);
            return partitionStage.timeout.signal.aborted ? carryPartition() : asset;
          }
        });
        return asset;
      },
      { signal },
    );

    const assetsById = new Map(results.filter((token): token is PeggedAsset => token !== null)
      .map((token) => [String(token.id), token]));
    // Other supplemental reads must settle before the partition clock starts.
    // The stage peaks at four reads, so it also waits for the caller's
    // overlapping intake read (sync-stablecoins' DL list) to settle.
    if (partitionReads.size > 0 && partitionStageGate) {
      await partitionStageGate;
      throwIfAborted(signal);
    }
    await mapWithConcurrency(orderedCandidates, FIAT_CG_TOKEN_CONCURRENCY, async (meta) => {
      const read = partitionReads.get(meta.id);
      if (read) assetsById.set(meta.id, await read());
    }, { signal });
    summary.divergencesTruncated = summary.divergent - summary.divergences.length;
    reportPartitionSummary?.(summary);
    return FIAT_CG_METAS.flatMap((meta) => {
      const asset = assetsById.get(meta.id);
      return asset ? [asset] : [];
    });
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("handler", "error", "[fiat-cg] fetchFiatCoinGeckoTokens failed:", err);
    return [];
  } finally {
    if (deadlineSkippedCount > 0 || partitionStage?.timeout.isTimedOut()) logWorkerEvent({
      scope: "handler", level: "warn", job: "sync-stablecoins", event: "onchain-partition-divergence",
      message: "[fiat-cg] On-chain partition stage deadline exhausted",
      metadata: { reason: "deadline-exhausted", deadlineSkippedCount, partitionCandidateCount, partitionStartOffset },
    });
    partitionStage?.timeout.dispose();
  }
}
