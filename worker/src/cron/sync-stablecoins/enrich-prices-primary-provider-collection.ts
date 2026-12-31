import { readProviderAvailability, recordProviderEnvironmentAvailable, recordProviderEnvironmentBlocked } from "../../lib/pricing-provider-runtime-state";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { WORKER_ACTIVE_META_BY_ID, WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import {
  CURVE_ORACLE_MAX_FUTURE_SKEW_SEC,
  CURVE_ORACLE_MAX_STALENESS_SEC,
  fetchCurveOnchainPrices,
  fetchCurveOracleEma,
  type CurveAnchorMark,
  type CurveAnchorMarks,
  type CurveWrapperMarketMark,
} from "../../lib/curve-onchain";
import { fetchUsdsUniswapV4Price, type UsdsUniswapV4Quote } from "../../lib/usds-uniswap-v4-price";
import { fetchCoingeckoSimplePrices, type CoingeckoSimplePriceEntry } from "../../lib/coingecko-simple-price";
import { fetchHiveNativeHbdPrice, type HiveVetoSignal } from "../../lib/hive-market-price";
import type { HiveNativePriceQuote } from "@shared/types/hive-market-price";
import {
  createPricingAssetAttempt,
  recordCurveRejection,
  MAX_ASSET_ATTEMPTS_PER_DIAGNOSTIC,
  endpointLabel,
  type PricingProviderAttemptDiagnostic,
  type PricingProviderRejectionReason,
} from "../../lib/pricing-provider-diagnostics";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { shouldAttemptFetch, recordOutcomeSafe, recoverBreakerOnNoCandidateSafe } from "../../lib/circuit-breaker";
import { mapWithConcurrency } from "../../lib/concurrency";
import { decodeCurrentReserveNavPrice, isReserveNavPriceSource, RESERVE_NAV_PRICE_SOURCES, type ReserveNavSnapshotRow } from "../../lib/reserve-nav-price";
import { throwIfAborted } from "../../lib/abort";
import {
  fetchBinancePricesForRun,
  fetchBitstampPrices,
  fetchCoinbasePrices,
  fetchKrakenPrices,
  type BinanceFetchSession,
  type CexBidAsk,
} from "../../lib/cex-tickers";
import { isSuccessfulOutcome } from "../../lib/fetcher-result";
import { validatePricingSourceFreshness } from "../../lib/pricing-source-freshness";
import {
  createDexPriceSourceLoadTelemetry,
  loadDexPrices,
  type DexPriceSourceLoadTelemetry,
  type LoadedDexPrices,
} from "../../lib/depeg-helpers";
import {
  CURVE_POLYGON_CHAINLINK_USDC_ORACLE_KEY,
  USDS_UNISWAP_V4_POOL_KEY,
  USDS_UNISWAP_V4_STABLECOIN_ID,
} from "../../lib/dex-liquidity-price-lineage";
import { fetchEvmCallHexAtBlock } from "../../lib/evm-rpc";
import { LATEST_ROUND_DATA_SELECTOR } from "../../lib/evm-selectors";
import { requireCompletedChainlinkRound } from "../../lib/chainlink-round-data";
import { decodeAbiWordAt } from "../../lib/evm-abi-codec";
import { CURVE_POOL_CONFIGS } from "@shared/lib/curve-pool-configs";
import { CHAINLINK_MARKET_FEEDS, CHAINLINK_MARKET_FEED_BY_ID, CHAINLINK_MARKET_HEARTBEAT_GRACE_SEC } from "@shared/lib/chainlink-market-feeds";
import {
  CEX_PROVIDER_AUDIT_CONFIG,
  COINBASE_PRODUCTS,
  GLOBAL_CEX_MARKETS,
  GLOBAL_CEX_VENUES,
  matchesCuratedBitstampAsset,
  matchesCuratedCoinbaseAsset,
  matchesCuratedKrakenAsset,
  type GlobalCexVenueKey,
} from "@shared/lib/pricing-provider-config";
import { fetchChainlinkMarketPrices, type ChainlinkMarketQuote } from "../../lib/chainlink-market-feeds";
import { fetchGlobalCexTickers, type GlobalCexQuote } from "../../lib/global-cex-tickers";
import type { NativePegQuote } from "../../lib/native-peg-quotes";
import { CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC } from "@shared/lib/pricing-source-policy";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { PriceValidationReferences } from "../../lib/price-validation";
import { pegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import { midDivergenceBps } from "../../lib/price-divergence";
import { runPreConsensusAmmProbes, waveAnchorMarks } from "./single-source-price-checks";
import { USD_ANCHOR_CROSS_VENUE_MAX_DIVERGENCE_BPS, type QuoteAssetId } from "./quote-anchor";
import type { DlListQuote, NavTelemetryQuote, PreConsensusAmmQuote } from "../../lib/primary-price-collector";
import { isFrozenAsset, isUsableGeckoId, type PeggedAsset } from "./enrich-prices-shared";
import { toErrorMessage } from "@shared/lib/error-utils";

// crvUSD PriceAggregator contract. Consulted as a regular primary-consensus
// source by the Curve oracle fetch path; kept local because the caller is
// the only remaining consumer of these hex constants.
const CRVUSD_PRICE_AGGREGATOR = "0xe5Afcf332a5457E8FafCD668BcE3dF953762Dfe7";
const CRVUSD_PRICE_SELECTOR = "0xa035b1fe"; // price() — returns crvUSD price in USD scaled by 1e18

// Verified Polygon Chainlink 27s heartbeat USDC/USD feed (8 decimals), consulted
// strictly as tertiary failover when both Bitstamp and Kraken USDC/USD are absent.
const POLYGON_USDC_FEED = CHAINLINK_MARKET_FEED_BY_ID.get("usdc-circle")!;
const ABI_ROUND_DATA_WORDS_RE = /^0x[0-9a-fA-F]{320}$/;

export type PrimaryDexRows = LoadedDexPrices["dexPriceRows"];
export type PrimaryDexPriceSources = LoadedDexPrices["dexPriceSources"];


interface ReserveNavRow extends ReserveNavSnapshotRow {
  stablecoin_id: string;
}


export interface PrimaryPricePlan {
  candidates: PeggedAsset[];
  nowSec: number;
  dexRows: PrimaryDexRows;
  dexPriceSources: PrimaryDexPriceSources;
  dexPriceSourceTelemetry: DexPriceSourceLoadTelemetry;
  geckoIds: string[];
  coinbaseSymbols: string[];
  krakenSymbols: string[];
  shouldFetchBitstamp: boolean;
  needsUsdcAnchor: boolean;
  usdsPreviewUnavailable?: boolean;
  navPriceIds: string[];
  sourceAllowed: {
    cg: boolean;
    binance: boolean;
    kraken: boolean;
    bitstamp: boolean;
    coinbase: boolean;
    curve: boolean;
    curveOracle: boolean;
    hiveMarket: boolean;
    okx?: boolean;
    bitget?: boolean;
    bitvavo?: boolean;
    gate?: boolean;
    kucoin?: boolean;
    chainlinkMarket?: boolean;
    /** Requested and possibly admissible. The breaker itself admits the read only once its USDT/USD book is ready. */
    usdsUniswapV4?: boolean;
  };
}

export interface PrimaryConsensusQuoteMaps {
  vetoedQuoteAssetIds?: ReadonlySet<QuoteAssetId>;
  preConsensusAmmQuotesByCoinId?: Map<string, PreConsensusAmmQuote[]>;
  additionalCexQuotesByCoinId?: Map<string, GlobalCexQuote[]>;
  chainlinkMarketQuotesByCoinId?: Map<string, ChainlinkMarketQuote>;
  tradedPairNativeQuotes?: Map<string, NativePegQuote>;
  cgQuotes: Map<string, CoingeckoSimplePriceEntry>;
  binancePrices: Map<string, number>;
  binanceObservedAt: number | null;
  krakenPrices: Map<string, number>;
  krakenObservedAt: number | null;
  krakenObservedAtBySymbol: Map<string, number>;
  krakenQuoteBasisBySymbol: Map<string, NonNullable<PeggedAsset["priceQuoteBasis"]>>;
  bitstampPrices: Map<string, number>;
  bitstampObservedAtBySymbol: Map<string, number>;
  coinbasePrices: Map<string, number>;
  coinbaseObservedAtBySymbol: Map<string, number>;
  coinbaseMaxAgeSecBySymbol?: Map<string, number>;
  curvePrices: Map<string, number>;
  curveObservedAtByCoinId: Map<string, number>;
  curvePricePoolKeysByCoinId: Map<string, readonly string[]>;
  curveAnchorVenueKeysByCoinId?: Map<string, readonly string[]>;
  usdcAnchorVenueKey?: string | null;
  curveOraclePrice: number | null;
  curveOracleObservedAt: number | null;
  /** Primary Uniswap v4 pool reads, distinct from the fallback and pre-consensus AMM lanes. */
  uniswapV4QuotesByCoinId?: Map<string, UsdsUniswapV4Quote>;
  navPrices: Map<string, NavTelemetryQuote>;
  hiveNativeQuote: HiveNativePriceQuote | null;
  hiveVetoMid: HiveVetoSignal | null;
  hiveVetoUnavailableReason: string | null;
}

export function createEmptyPrimaryConsensusQuoteMaps(): PrimaryConsensusQuoteMaps {
  return {
    cgQuotes: new Map(),
    binancePrices: new Map(),
    binanceObservedAt: null,
    krakenPrices: new Map(),
    krakenObservedAt: null,
    krakenObservedAtBySymbol: new Map(),
    krakenQuoteBasisBySymbol: new Map(),
    bitstampPrices: new Map(),
    bitstampObservedAtBySymbol: new Map(),
    coinbasePrices: new Map(),
    coinbaseObservedAtBySymbol: new Map(),
    curvePrices: new Map(),
    curveObservedAtByCoinId: new Map(),
    curvePricePoolKeysByCoinId: new Map(),
    curveAnchorVenueKeysByCoinId: new Map(),
    usdcAnchorVenueKey: null,
    curveOraclePrice: null,
    curveOracleObservedAt: null,
    navPrices: new Map(),
    hiveNativeQuote: null,
    hiveVetoMid: null,
    hiveVetoUnavailableReason: null,
  };
}


function isNavTelemetryPriceEligible(
  assetId: string,
  metaById: Map<string, (typeof WORKER_ACTIVE_STABLECOINS)[number]>,
): boolean {
  const adapter = metaById.get(assetId)?.liveReservesConfig?.adapter;
  return isReserveNavPriceSource(adapter);
}


function resolveNavUsdRate(params: {
  asset: PeggedAsset;
  references?: PriceValidationReferences;
  metaById: Map<string, (typeof WORKER_ACTIVE_STABLECOINS)[number]>;
}): number | null {
  const meta = params.metaById.get(params.asset.id);
  const pegType = pegTypeFromCurrency(meta?.flags?.pegCurrency) ?? params.asset.pegType;
  if (!pegType || pegType.includes("USD")) return 1;

  const referenceType = params.references?.typeByPeg?.[pegType] ?? params.references?.type;
  if (referenceType !== "fresh" && referenceType !== "static") return null;

  const rate = params.references?.rates[pegType];
  return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : null;
}

async function loadReserveNavPriceQuotes(params: {
  db: D1Database;
  candidates: PeggedAsset[];
  navPriceIds: string[];
  references?: PriceValidationReferences;
  metaById?: Map<string, (typeof WORKER_ACTIVE_STABLECOINS)[number]>;
}): Promise<Map<string, NavTelemetryQuote>> {
  const metaById = params.metaById ?? new Map(WORKER_ACTIVE_STABLECOINS.map((meta) => [meta.id, meta]));
  // NAV-eligible IDs were collected during the plan's candidate pass; every
  // eligible asset is a candidate by construction, so no re-filtering here.
  const eligibleIds = new Set(params.navPriceIds);
  if (eligibleIds.size === 0) return new Map();

  try {
    const rows = await runWithOverloadRetry(() => params.db
      .prepare(
        `SELECT c.stablecoin_id, c.fetched_at, c.source, c.metadata, c.config_fingerprint, c.attempt_id,
                s.last_success_at, s.last_success_attempt_id,
                s.config_fingerprint AS state_config_fingerprint, s.last_attempt_id, s.pending_attempt_id
           FROM reserve_composition c
           JOIN reserve_sync_state s
             ON s.stablecoin_id = c.stablecoin_id
          WHERE c.source IN (${RESERVE_NAV_PRICE_SOURCES.map(() => "?").join(", ")})
            AND s.last_success_at = c.fetched_at`,
      )
      .bind(...RESERVE_NAV_PRICE_SOURCES)
      .all<ReserveNavRow>());

    const assetById = new Map(params.candidates.map((asset) => [asset.id, asset]));
    const quotes = new Map<string, NavTelemetryQuote>();
    for (const row of rows.results ?? []) {
      if (!eligibleIds.has(row.stablecoin_id)) continue;
      const meta = metaById.get(row.stablecoin_id);
      if (!meta) continue;

      const asset = assetById.get(row.stablecoin_id);
      if (!asset) continue;

      const navQuote = decodeCurrentReserveNavPrice(row, meta);
      if (!navQuote) continue;

      const usdRate = resolveNavUsdRate({
        asset,
        references: params.references,
        metaById,
      });
      if (usdRate == null) continue;

      const price = navQuote.price * usdRate;
      if (!Number.isFinite(price) || price <= 0) continue;

      quotes.set(row.stablecoin_id, {
        ...navQuote,
        price,
        metadata: {
          reserveFetchedAt: row.fetched_at,
          navPerToken: navQuote.price,
          navUsdRate: usdRate,
        },
      });
    }
    return quotes;
  } catch (err) {
    const msg = toErrorMessage(err);
    logWorkerEventArgs("handler", "warn", `[primary-prices] Failed to load reserve NAV telemetry: ${msg}`);
    return new Map();
  }
}

async function fetchPolygonChainlinkUsdcUsdAnchor(
  nowSec: number,
  curveMaxAgeSec: number,
  chainRpcs: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
): Promise<CurveAnchorMark | null> {
  try {
    const roundHex = await fetchEvmCallHexAtBlock(
      POLYGON_USDC_FEED.chainId,
      POLYGON_USDC_FEED.proxyAddress,
      LATEST_ROUND_DATA_SELECTOR,
      "latest",
      { chainRpcs, signal },
    );
    if (!roundHex || !ABI_ROUND_DATA_WORDS_RE.test(roundHex)) return null;
    const round = requireCompletedChainlinkRound(roundHex, "chainlink-polygon-usdc");
    const startedAt = decodeAbiWordAt(roundHex, 2);
    if (!startedAt || BigInt(startedAt) <= 0n) return null;
    const maxAgeSec = Math.min(curveMaxAgeSec, POLYGON_USDC_FEED.heartbeatSec + CHAINLINK_MARKET_HEARTBEAT_GRACE_SEC);
    if (round.updatedAt > nowSec + CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC || nowSec - round.updatedAt > maxAgeSec) {
      return null;
    }
    const price = Number(round.answer) / 10 ** POLYGON_USDC_FEED.decimals;
    if (!Number.isFinite(price) || price <= 0) return null;
    return { price, observedAt: round.updatedAt, maxAgeSec, venueKey: CURVE_POLYGON_CHAINLINK_USDC_ORACLE_KEY };
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("handler", "warn", "[primary-prices] Polygon Chainlink USDC/USD anchor read failed:", err);
    return null;
  }
}

/** Spread into a provider diagnostic to record how long its read took. */
const elapsedSince = (startedAtMs: number) => ({ elapsedMs: Math.max(0, Date.now() - startedAtMs) });

async function runPrimaryProviderFetch(
  db: D1Database,
  signal: AbortSignal | undefined,
  source: string,
  label: string,
  fetcher: () => Promise<boolean>,
): Promise<void> {
  let success: boolean;
  try {
    success = await fetcher();
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("handler", "warn", `[primary-prices] ${label} failed:`, err);
    success = false;
  }
  await recordOutcomeSafe(db, source, success);
}

export async function buildPrimaryPricePlan(
  assets: PeggedAsset[],
  db: D1Database,
  dlListPrices?: Map<string, DlListQuote>,
): Promise<PrimaryPricePlan> {
  const metaById = new Map(WORKER_ACTIVE_STABLECOINS.map((meta) => [meta.id, meta]));
  const nowSec = Math.floor(Date.now() / 1000);
  const dexPriceSourceTelemetry = createDexPriceSourceLoadTelemetry();
  const { dexPriceRows: dexRows, dexPriceSources } = await loadDexPrices(db, nowSec, undefined, dexPriceSourceTelemetry);
  const curveEligibleIds = new Set(CURVE_POOL_CONFIGS.map((config) => config.stablecoinId));
  curveEligibleIds.add("crvusd-curve");

  const candidates: PeggedAsset[] = [];
  const navPriceIds: string[] = [];
  for (const asset of assets) {
    if (isFrozenAsset(asset)) continue;
    const symbolUpper = asset.symbol.toUpperCase();
    const hasValidGeckoId = isUsableGeckoId(asset.geckoId);
    // NAV telemetry eligibility implies candidacy (a disjunct below), so the
    // eligible ID list is collected in this same pass instead of re-filtering.
    const navEligible = isNavTelemetryPriceEligible(asset.id, metaById);
    if (navEligible) navPriceIds.push(asset.id);
    if (
      (metaById.has(asset.id) && !metaById.get(asset.id)?.flags.navToken) ||
      hasValidGeckoId ||
      (dlListPrices?.has(asset.id) ?? false) ||
      matchesCuratedCoinbaseAsset(symbolUpper, asset.id) ||
      matchesCuratedKrakenAsset(symbolUpper, asset.id) ||
      matchesCuratedBitstampAsset(symbolUpper, asset.id) ||
      curveEligibleIds.has(asset.id) ||
      asset.id === USDS_UNISWAP_V4_STABLECOIN_ID ||
      navEligible ||
      dexRows.has(asset.id) ||
      dexPriceSources.has(asset.id)
    ) {
      candidates.push(asset);
    }
  }

  if (candidates.length === 0) {
    return {
      candidates,
      nowSec,
      dexRows,
      dexPriceSources,
      dexPriceSourceTelemetry,
      geckoIds: [],
      coinbaseSymbols: [],
      krakenSymbols: [],
      shouldFetchBitstamp: false,
      needsUsdcAnchor: false,
      navPriceIds,
      sourceAllowed: {
        cg: false,
        binance: false,
        kraken: false,
        bitstamp: false,
        coinbase: false,
        curve: false,
        curveOracle: false,
        hiveMarket: false,
        okx: false,
        bitget: false,
        bitvavo: false,
        gate: false,
        kucoin: false,
        chainlinkMarket: false,
        usdsUniswapV4: false,
      },
    };
  }

  const candidateIdSet = new Set(candidates.map((asset) => asset.id));
  let usdsPreviewUnavailable = false;
  const [
    cgAllowed,
    binanceAllowed,
    krakenAllowed,
    bitstampAllowed,
    coinbaseAllowed,
    curveAllowed,
    curveOracleAllowed,
    hiveMarketAllowed,
    okxAllowed,
    bitgetAllowed,
    bitvavoAllowed,
    gateAllowed,
    kucoinAllowed,
    chainlinkMarketAllowed,
    usdsUniswapV4Eligible,
  ] = await mapWithConcurrency([
    CIRCUIT_SOURCE.CG_PRICES, CIRCUIT_SOURCE.BINANCE_PRICES, CIRCUIT_SOURCE.KRAKEN_PRICES,
    CIRCUIT_SOURCE.BITSTAMP_PRICES, CIRCUIT_SOURCE.COINBASE_PRICES, CIRCUIT_SOURCE.CURVE_ONCHAIN,
    CIRCUIT_SOURCE.CURVE_ORACLE, CIRCUIT_SOURCE.HIVE_MARKET,
    CIRCUIT_SOURCE.OKX_PRICES, CIRCUIT_SOURCE.BITGET_PRICES, CIRCUIT_SOURCE.BITVAVO_PRICES,
    CIRCUIT_SOURCE.GATE_PRICES, CIRCUIT_SOURCE.KUCOIN_PRICES, CIRCUIT_SOURCE.CHAINLINK_MARKET_FEEDS,
    CIRCUIT_SOURCE.USDS_UNISWAP_V4,
  ], 4, async source => {
    if (source !== CIRCUIT_SOURCE.USDS_UNISWAP_V4) return shouldAttemptFetch(db, source);
    if (!candidateIdSet.has(USDS_UNISWAP_V4_STABLECOIN_ID)) return false;
    try {
      return await shouldAttemptFetch(db, source, { allowHalfOpenProbe: "preview" });
    } catch (err) {
      // This preview is specific to one pool. Keep shared provider failures fatal.
      logWorkerEventArgs("handler", "warn", "[primary-prices] USDS Uniswap v4 on-chain preview failed:", err);
      usdsPreviewUnavailable = true;
      return false;
    }
  });

  if (
    !cgAllowed &&
    !binanceAllowed &&
    !krakenAllowed &&
    !bitstampAllowed &&
    !coinbaseAllowed &&
    !curveAllowed &&
    !curveOracleAllowed && !hiveMarketAllowed && !chainlinkMarketAllowed &&
    !okxAllowed && !bitgetAllowed && !bitvavoAllowed && !gateAllowed && !kucoinAllowed && !usdsUniswapV4Eligible
  ) {
    logWorkerEventArgs("handler", "warn", "[primary-prices] No live primary fetches admitted");
  }

  const geckoIds = [...new Set(candidates.map((asset) => asset.geckoId).filter(isUsableGeckoId))];
  if (candidates.some((asset) => asset.id === "hbd-hive") && !geckoIds.includes("hive")) geckoIds.push("hive");

  const coinbaseSymbolSet = new Set(
    candidates
      .filter((asset) => matchesCuratedCoinbaseAsset(asset.symbol, asset.id))
      .map((asset) => asset.symbol.toUpperCase()),
  );
  const krakenSymbolSet = new Set(
    candidates
      .filter((asset) => matchesCuratedKrakenAsset(asset.symbol, asset.id))
      .map((asset) => asset.symbol.toUpperCase()),
  );
  const curveRequested = candidates.some((asset) => curveEligibleIds.has(asset.id));
  // The wrapper market quote gates the Curve route, so request it even when the wrapper is not a candidate.
  for (const { stablecoinId, hop } of CURVE_POOL_CONFIGS) {
    const wrapperId = hop?.wrapper?.wrapperStablecoinId;
    const geckoId = wrapperId && candidateIdSet.has(stablecoinId) ? metaById.get(wrapperId)?.geckoId : null;
    if (isUsableGeckoId(geckoId) && !geckoIds.includes(geckoId)) geckoIds.push(geckoId);
  }
  const globalCexRequested: Record<GlobalCexVenueKey, boolean> = {
    okx: GLOBAL_CEX_MARKETS.okx.some((m) => candidateIdSet.has(m.stablecoinId)),
    bitget: GLOBAL_CEX_MARKETS.bitget.some((m) => candidateIdSet.has(m.stablecoinId)),
    bitvavo: GLOBAL_CEX_MARKETS.bitvavo.some((m) => candidateIdSet.has(m.stablecoinId)),
    gate: GLOBAL_CEX_MARKETS.gate.some((m) => candidateIdSet.has(m.stablecoinId)),
    kucoin: GLOBAL_CEX_MARKETS.kucoin.some((m) => candidateIdSet.has(m.stablecoinId)),
  };
  const chainlinkMarketRequested = CHAINLINK_MARKET_FEEDS.some((f) => candidateIdSet.has(f.stablecoinId));
  let needsUsdtAnchor = (gateAllowed && globalCexRequested.gate) || (kucoinAllowed && globalCexRequested.kucoin) ||
    (bitgetAllowed && globalCexRequested.bitget) || (okxAllowed && globalCexRequested.okx) || usdsUniswapV4Eligible;
  if (curveAllowed && curveRequested) {
    for (const config of CURVE_POOL_CONFIGS) {
      if (!candidateIdSet.has(config.stablecoinId)) continue;
      if (config.terminalQuoteAsset === "EURC") {
        if (krakenAllowed) krakenSymbolSet.add("EURC");
        if (coinbaseAllowed) coinbaseSymbolSet.add("EURC");
      }
      if (config.terminalQuoteAsset === "PAXG") {
        if (krakenAllowed) krakenSymbolSet.add("PAXG");
        if (coinbaseAllowed) coinbaseSymbolSet.add("PAXG");
      }
      if (config.terminalQuoteAsset === "USDT") needsUsdtAnchor = true;
    }
  }
  if (needsUsdtAnchor) {
    if (coinbaseAllowed) coinbaseSymbolSet.add("USDT");
    if (krakenAllowed) krakenSymbolSet.add("USDT");
  }
  const coinbaseSymbols = [...coinbaseSymbolSet];
  const coinbaseNeedsUsdcAnchor = coinbaseAllowed && coinbaseSymbols.some((symbol) => COINBASE_PRODUCTS.some((product) =>
    product.symbol === symbol && product.quoteAsset === "USDC"));
  const needsUsdcAnchor = (curveAllowed && curveRequested) || coinbaseNeedsUsdcAnchor ||
    (bitvavoAllowed && globalCexRequested.bitvavo) ||
    (okxAllowed && GLOBAL_CEX_MARKETS.okx.some(m => m.quoteAsset === "USDC" && candidateIdSet.has(m.stablecoinId)));
  if (krakenAllowed && needsUsdcAnchor) krakenSymbolSet.add("USDC");
  const krakenSymbols = [...krakenSymbolSet];
  const shouldFetchBitstamp = needsUsdcAnchor || needsUsdtAnchor ||
    candidates.some((asset) => matchesCuratedBitstampAsset(asset.symbol, asset.id));

  return {
    candidates,
    nowSec,
    dexRows,
    dexPriceSources,
    dexPriceSourceTelemetry,
    geckoIds,
    coinbaseSymbols,
    krakenSymbols,
    shouldFetchBitstamp,
    needsUsdcAnchor,
    usdsPreviewUnavailable,
    navPriceIds,
    sourceAllowed: {
      cg: cgAllowed,
      binance: binanceAllowed,
      kraken: krakenAllowed,
      bitstamp: bitstampAllowed,
      coinbase: coinbaseAllowed,
      curve: curveAllowed && curveRequested,
      curveOracle: curveOracleAllowed,
      hiveMarket: hiveMarketAllowed,
      okx: okxAllowed && globalCexRequested.okx,
      bitget: bitgetAllowed && globalCexRequested.bitget,
      bitvavo: bitvavoAllowed && globalCexRequested.bitvavo,
      gate: gateAllowed && globalCexRequested.gate,
      kucoin: kucoinAllowed && globalCexRequested.kucoin,
      chainlinkMarket: chainlinkMarketAllowed && chainlinkMarketRequested,
      usdsUniswapV4: usdsUniswapV4Eligible,
    },
  };
}

function ammRejectionReason(reason: string): PricingProviderRejectionReason {
  switch (reason) {
    case "measured-active-read-error":
    case "measured-shadow-read-error":
    case "measured-active-inventory-limit":
    case "measured-shadow-inventory-limit":
    case "pricing-catalog-read-error":
    case "pricing-catalog-inventory-limit": return reason;
    case "quote-asset": return "unsupported-quote";
    case "unsupported-route":
    case "ineligible-target": return "unsupported-derivation";
    case "duplicate-route":
    case "request-budget-exhausted": return "blocked";
    case "aero-invalid-slot0":
    case "pricing-catalog-invalid-descriptor":
    case "factory-pool-mismatch":
    case "identity":
    case "unknown-route":
    case "invalid-quote": return "invalid-shape";
    case "liquidity": return "missing-liquidity";
    case "pricing-catalog-missing-generation":
    case "usd-conversion": return "missing-provider";
    case "pricing-catalog-stale-generation":
    case "quote-age":
    case "pricing-catalog-expired":
    case "target-age":
    case "stale-pinned-block":
    case "future-pinned-block": return "stale";
    case "runtime-deadline-exceeded": return "timeout";
    case "aero-execution-above-spot":
    case "aero-small-sell-gap":
    case "aero-wrong-direction":
    case "sell-depth":
    case "invalid-price-quote": return "price-rejected";
    default: return reason.endsWith("-venue-disagreement") ? "price-rejected" : "upstream-error";
  }
}

export async function collectPrimaryProviderQuotes(params: {
  plan: PrimaryPricePlan;
  syncStartSec?: number;
  runDeadlineMs?: number;
  db: D1Database;
  signal?: AbortSignal;
  coingeckoApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
  references?: PriceValidationReferences;
  binanceSession?: BinanceFetchSession;
}): Promise<{
  quoteMaps: PrimaryConsensusQuoteMaps;
  providerDiagnostics: PricingProviderAttemptDiagnostic[];
}> {
  const { plan, db, signal, coingeckoApiKey, chainRpcs, references, binanceSession } = params;
  const {
    coinbaseSymbols,
    geckoIds,
    krakenSymbols,
    nowSec,
    navPriceIds,
    shouldFetchBitstamp,
    sourceAllowed,
  } = plan;

  const quoteMaps = createEmptyPrimaryConsensusQuoteMaps();

  const providerDiagnostics: PricingProviderAttemptDiagnostic[] = [];
  // Wave A: each HTTP provider is internally serial (including Coinbase books).
  // Convert raw USDC books only after all venue clocks are known.
  const waveA: Array<() => Promise<void>> = [];
  /** Original USDC/USD decimals by venue key, for Curve's exact wrapper guard only. */
  const usdcBidAskByVenue = new Map<string | undefined, CexBidAsk | undefined>();
  let coinbase: Awaited<ReturnType<typeof fetchCoinbasePrices>>["value"] | undefined;
  if (sourceAllowed.coinbase && coinbaseSymbols.length > 0) {
    waveA.push(() => runPrimaryProviderFetch(db, signal, CIRCUIT_SOURCE.COINBASE_PRICES, "Coinbase ticker", async () => {
      const outcome = await fetchCoinbasePrices(coinbaseSymbols, signal);
      coinbase = outcome.value;
      providerDiagnostics.push(...coinbase.diagnostics);
      return isSuccessfulOutcome(outcome);
    }));
  }

  if (sourceAllowed.binance) {
    waveA.push(() => runPrimaryProviderFetch(db, signal, CIRCUIT_SOURCE.BINANCE_PRICES, "Binance ticker", async () => {
      const outcome = await fetchBinancePricesForRun(db, binanceSession ?? {}, signal, nowSec);
      const { prices, diagnostics } = outcome.value;
      providerDiagnostics.push(...diagnostics);
      for (const [symbol, price] of prices) {
        quoteMaps.binancePrices.set(symbol, price);
      }
      if (prices.size > 0) {
        quoteMaps.binanceObservedAt = Math.floor(Date.now() / 1000);
      }
      return isSuccessfulOutcome(outcome);
    }));
  }

  if (sourceAllowed.kraken && krakenSymbols.length > 0) {
    waveA.push(() => runPrimaryProviderFetch(db, signal, CIRCUIT_SOURCE.KRAKEN_PRICES, "Kraken ticker", async () => {
      const outcome = await fetchKrakenPrices(krakenSymbols, signal);
      providerDiagnostics.push(...outcome.value.diagnostics);
      for (const [symbol, price] of outcome.value.prices) {
        quoteMaps.krakenPrices.set(symbol, price);
      }
      for (const [symbol, observedAt] of outcome.value.observedAtBySymbol) {
        quoteMaps.krakenObservedAtBySymbol.set(symbol, observedAt);
      }
      usdcBidAskByVenue.set("venue:kraken", outcome.value.bidAskBySymbol?.get("USDC"));
      if (outcome.value.quoteBasisBySymbol) quoteMaps.krakenQuoteBasisBySymbol = outcome.value.quoteBasisBySymbol;
      if (outcome.value.prices.size > outcome.value.observedAtBySymbol.size) {
        quoteMaps.krakenObservedAt = Math.floor(Date.now() / 1000);
      }
      return isSuccessfulOutcome(outcome);
    }));
  }

  if (sourceAllowed.bitstamp && shouldFetchBitstamp) {
    waveA.push(() => runPrimaryProviderFetch(db, signal, CIRCUIT_SOURCE.BITSTAMP_PRICES, "Bitstamp ticker", async () => {
      const outcome = await fetchBitstampPrices(signal);
      providerDiagnostics.push(...outcome.value.diagnostics);
      for (const [symbol, price] of outcome.value.prices) {
        quoteMaps.bitstampPrices.set(symbol, price);
      }
      for (const [symbol, observedAt] of outcome.value.observedAtBySymbol) {
        quoteMaps.bitstampObservedAtBySymbol.set(symbol, observedAt);
      }
      usdcBidAskByVenue.set("venue:bitstamp", outcome.value.bidAskBySymbol?.get("USDC"));
      return isSuccessfulOutcome(outcome);
    }));
  }

  if (navPriceIds.length > 0) {
    waveA.push(async () => {
      const quotes = await loadReserveNavPriceQuotes({
        db,
        candidates: plan.candidates,
        navPriceIds,
        references,
      });
      for (const [coinId, quote] of quotes) {
        quoteMaps.navPrices.set(coinId, quote);
      }
    });
  }

  if (sourceAllowed.cg) {
    waveA.push(() =>
      runPrimaryProviderFetch(db, signal, CIRCUIT_SOURCE.CG_PRICES, "CG price API", async () => {
        const outcome = await fetchCoingeckoSimplePrices(geckoIds, coingeckoApiKey ?? null, signal, nowSec);
        for (const [geckoId, entry] of outcome.value) {
          quoteMaps.cgQuotes.set(geckoId, entry);
        }
        return isSuccessfulOutcome(outcome);
      }),
    );
  }

  // Breaker-recovery path: when a provider has zero tracked candidates
  // there is nothing to probe, so mirror the Jupiter pass and coax an
  // open/half-open breaker toward closed instead of leaving it stuck.
  if (krakenSymbols.length === 0) {
    waveA.push(() => recoverBreakerOnNoCandidateSafe(db, CIRCUIT_SOURCE.KRAKEN_PRICES));
  }
  if (!shouldFetchBitstamp) {
    waveA.push(() => recoverBreakerOnNoCandidateSafe(db, CIRCUIT_SOURCE.BITSTAMP_PRICES));
  }
  if (coinbaseSymbols.length === 0) {
    waveA.push(() => recoverBreakerOnNoCandidateSafe(db, CIRCUIT_SOURCE.COINBASE_PRICES));
  }

  if (CURVE_POOL_CONFIGS.length === 0) {
    waveA.push(() => recoverBreakerOnNoCandidateSafe(db, CIRCUIT_SOURCE.CURVE_ONCHAIN));
  }

  await mapWithConcurrency(waveA, 4, run => run(), { signal });
  throwIfAborted(signal);

  const isFreshUpstreamAnchor = (
    source: "bitstamp" | "kraken" | "coinbase",
    price: number | undefined,
    observedAt: number | undefined,
    checkNowSec: number,
    maxAgeSec?: number,
  ): boolean =>
    price != null &&
    Number.isFinite(price) &&
    price > 0 &&
    observedAt != null &&
    validatePricingSourceFreshness({
      source,
      observedAt,
      observedAtMode: "upstream",
      nowSec: checkNowSec,
      requireObservedAt: true,
      maxAgeSec,
      maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
    }).accepted;

  const anchorCheckNowSec = Math.floor(Date.now() / 1000);
  const bitstampUsdcPrice = quoteMaps.bitstampPrices.get("USDC");
  const bitstampUsdcObservedAt = quoteMaps.bitstampObservedAtBySymbol.get("USDC");
  const bitstampUsdc: CurveAnchorMark | null = isFreshUpstreamAnchor("bitstamp", bitstampUsdcPrice, bitstampUsdcObservedAt, anchorCheckNowSec)
    ? { price: bitstampUsdcPrice!, observedAt: bitstampUsdcObservedAt!, venueKey: "venue:bitstamp" }
    : null;

  // Kraken USDC uses clockedDepth: observedAtBySymbol carries the exact upstream book clock.
  const krakenUsdcPrice = quoteMaps.krakenPrices.get("USDC");
  const krakenUsdcObservedAt = quoteMaps.krakenObservedAtBySymbol.get("USDC");
  const krakenUsdc: CurveAnchorMark | null = isFreshUpstreamAnchor("kraken", krakenUsdcPrice, krakenUsdcObservedAt, anchorCheckNowSec)
    ? { price: krakenUsdcPrice!, observedAt: krakenUsdcObservedAt!, venueKey: "venue:kraken" }
    : null;

  let usdcAnchorVetoReason: string | null = null;
  if (bitstampUsdc && krakenUsdc) {
    const divergenceBps = midDivergenceBps(bitstampUsdc.price, krakenUsdc.price);
    if (divergenceBps > USD_ANCHOR_CROSS_VENUE_MAX_DIVERGENCE_BPS) {
      usdcAnchorVetoReason = `usdc_anchor_venue_disagreement:${Math.round(divergenceBps)}bps`;
      logWorkerEventArgs(
        "handler",
        "warn",
        `[primary-prices] Withholding USDC/USD anchor: Bitstamp ($${bitstampUsdc.price.toFixed(6)}) vs Kraken ($${krakenUsdc.price.toFixed(6)}) diverge by ${Math.round(divergenceBps)}bps (> ${USD_ANCHOR_CROSS_VENUE_MAX_DIVERGENCE_BPS}bps)`,
      );
      providerDiagnostics.push({
        source: "curve-onchain",
        stage: "primary",
        endpoint: "usdc-usd-anchor",
        status: null,
        ok: false,
        success: false,
        errorClass: "anchor_venue_disagreement",
        errorMessage: usdcAnchorVetoReason,
        rejectionReasonCounts: { "price-rejected": 1 },
      });
    }
  }

  // Compare the direct books before converting USDC pairs. Unregistered
  // books may veto but never become conversion candidates or primary votes.
  if (coinbase) {
    for (const symbol of ["USDC", "USDT"]) {
      const price = coinbase.prices.get(symbol), at = coinbase.observedAtBySymbol.get(symbol);
      if (price != null && at != null && coinbase.quoteAssetBySymbol.get(symbol) === "USD" && coinbase.clockBySymbol.has(symbol)) {
        quoteMaps.coinbasePrices.set(symbol, price);
        quoteMaps.coinbaseObservedAtBySymbol.set(symbol, at);
      }
    }
  }
  const waveAnchors = waveAnchorMarks(quoteMaps, !!usdcAnchorVetoReason);
  quoteMaps.vetoedQuoteAssetIds = waveAnchors.vetoedQuoteAssetIds;
  if (waveAnchors.vetoedQuoteAssetIds.has("usdc-circle")) usdcAnchorVetoReason ??= "usdc_anchor_venue_disagreement";

  // Ordered single-winner USDC/USD failover: Bitstamp primary -> Kraken clockedDepth secondary ->
  // Polygon Chainlink 27s USDC/USD tertiary (never a median that smears venue:kraken onto Curve).
  let usdcUsd: CurveAnchorMark | null = null;
  if (!usdcAnchorVetoReason) {
    usdcUsd = bitstampUsdc ?? krakenUsdc;
    if (!usdcUsd && plan.needsUsdcAnchor && chainRpcs?.has("polygon")) {
      usdcUsd = await fetchPolygonChainlinkUsdcUsdAnchor(
        anchorCheckNowSec,
        getPricingSourceRegistryEntry("curve-onchain")!.maxTrustedAgeSec!,
        chainRpcs,
        signal,
      );
    }
  }
  quoteMaps.usdcAnchorVenueKey = usdcUsd?.venueKey ?? null;
  const coinbaseAnchorVenueKeysBySymbol = new Map<string, readonly string[]>();

  if (coinbase) {
    for (const { symbol, productId } of COINBASE_PRODUCTS) {
      const price = coinbase.prices.get(symbol);
      const quoteAsset = coinbase.quoteAssetBySymbol.get(symbol);
      const observedAt = coinbase.observedAtBySymbol.get(symbol);
      const clock = coinbase.clockBySymbol.get(symbol);
      if (price == null || !quoteAsset || observedAt == null || !clock) continue;
      const parent = quoteAsset === "USDC" ? usdcUsd : null;
      const resolved = quoteAsset === "USD" || parent != null;
      const diagnostic = {
        source: "coinbase",
        stage: "primary",
        endpoint: endpointLabel(`${CEX_PROVIDER_AUDIT_CONFIG.coinbase.metadataUrl}/${productId}/${clock === "book" ? "book" : "ticker"}`),
        status: null,
        ok: true,
        success: true,
        candidateCount: 1,
        resolvedCount: resolved ? 1 : 0,
        quoteClock: clock,
        quoteObservedAt: observedAt,
      } satisfies PricingProviderAttemptDiagnostic & { quoteClock: typeof clock; quoteObservedAt: number };
      providerDiagnostics.push(diagnostic);
      if (!resolved) {
        logWorkerEventArgs("handler", "warn", `[primary-prices] Coinbase ${symbol}: USDC/USD dependency unavailable`);
        continue;
      }
      quoteMaps.coinbasePrices.set(symbol, parent ? price * parent.price : price);
      quoteMaps.coinbaseObservedAtBySymbol.set(symbol, parent ? Math.min(observedAt, parent.observedAt) : observedAt);
      if (parent?.maxAgeSec != null) {
        (quoteMaps.coinbaseMaxAgeSecBySymbol ??= new Map()).set(symbol, parent.maxAgeSec);
      }
      const coinbaseKeys = parent?.venueKey ? ["venue:coinbase", parent.venueKey] : ["venue:coinbase"];
      coinbaseAnchorVenueKeysBySymbol.set(symbol, coinbaseKeys);
    }
  }

  // Wave B: two serial lanes with up to two in-flight reads each. Curve
  // spot drains before EMA (its call and timestamp can overlap).
  const collectCurve = async () => {
    if (sourceAllowed.curve && CURVE_POOL_CONFIGS.length > 0) {
      const curveMaxAgeSec = getPricingSourceRegistryEntry("curve-onchain")!.maxTrustedAgeSec!;
      const curveCheckNowSec = Math.floor(Date.now() / 1000);
      const fitsCurveBudget = (mark: CurveAnchorMark | null | undefined): mark is CurveAnchorMark =>
        mark != null &&
        Number.isFinite(mark.price) &&
        mark.price > 0 &&
        mark.observedAt <= curveCheckNowSec + CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC &&
        curveCheckNowSec - mark.observedAt <= curveMaxAgeSec;

      const pickCurveAnchor = (
        candidatesList: Array<{
          source: "bitstamp" | "kraken" | "coinbase";
          price: number | undefined;
          observedAt: number | undefined;
          venueKey?: string;
          venueKeys?: readonly string[];
        }>,
      ): CurveAnchorMark | undefined => {
        for (const candidate of candidatesList) {
          if (isFreshUpstreamAnchor(candidate.source, candidate.price, candidate.observedAt, curveCheckNowSec, curveMaxAgeSec)) {
            return {
              price: candidate.price!,
              observedAt: candidate.observedAt!,
              ...(candidate.venueKey ? { venueKey: candidate.venueKey } : {}),
              ...(candidate.venueKeys ? { venueKeys: candidate.venueKeys } : {}),
            };
          }
        }
        return undefined;
      };

      const anchorUsdMarks: CurveAnchorMarks = {};
      const curveUsdcAnchor = usdcAnchorVetoReason
        ? null
        : fitsCurveBudget(bitstampUsdc)
          ? bitstampUsdc
          : fitsCurveBudget(krakenUsdc)
            ? krakenUsdc
            : fitsCurveBudget(usdcUsd)
              ? usdcUsd
              : chainRpcs?.has("polygon")
                ? await fetchPolygonChainlinkUsdcUsdAnchor(curveCheckNowSec, curveMaxAgeSec, chainRpcs, signal)
                : null;
      if (curveUsdcAnchor) {
        const bidAsk = usdcBidAskByVenue.get(curveUsdcAnchor.venueKey);
        anchorUsdMarks.USDC = bidAsk ? { ...curveUsdcAnchor, bidAsk } : curveUsdcAnchor;
      }
      const usdtAnchor = pickCurveAnchor([
        { source: "bitstamp", price: quoteMaps.bitstampPrices.get("USDT"), observedAt: quoteMaps.bitstampObservedAtBySymbol.get("USDT"), venueKey: "venue:bitstamp" },
        { source: "coinbase", price: quoteMaps.coinbasePrices.get("USDT"), observedAt: quoteMaps.coinbaseObservedAtBySymbol.get("USDT"), venueKey: "venue:coinbase" },
        { source: "kraken", price: quoteMaps.krakenPrices.get("USDT"), observedAt: quoteMaps.krakenObservedAtBySymbol.get("USDT"), venueKey: "venue:kraken" },
      ]);
      if (usdtAnchor && !waveAnchors.vetoedQuoteAssetIds.has("usdt-tether")) anchorUsdMarks.USDT = usdtAnchor;

      const coinbaseEurcVenueKeys = coinbaseAnchorVenueKeysBySymbol.get("EURC");
      const eurcAnchor = pickCurveAnchor([
        { source: "kraken", price: quoteMaps.krakenPrices.get("EURC"), observedAt: quoteMaps.krakenObservedAtBySymbol.get("EURC"), venueKey: "venue:kraken" },
        {
          source: "coinbase",
          price: quoteMaps.coinbasePrices.get("EURC"),
          observedAt: quoteMaps.coinbaseObservedAtBySymbol.get("EURC"),
          ...(coinbaseEurcVenueKeys && coinbaseEurcVenueKeys.length > 1
            ? { venueKeys: coinbaseEurcVenueKeys }
            : { venueKey: "venue:coinbase" }),
        },
      ]);
      if (eurcAnchor) anchorUsdMarks.EURC = eurcAnchor;

      const paxgAnchor = pickCurveAnchor([
        { source: "kraken", price: quoteMaps.krakenPrices.get("PAXG"), observedAt: quoteMaps.krakenObservedAtBySymbol.get("PAXG"), venueKey: "venue:kraken" },
        { source: "bitstamp", price: quoteMaps.bitstampPrices.get("PAXG"), observedAt: quoteMaps.bitstampObservedAtBySymbol.get("PAXG"), venueKey: "venue:bitstamp" },
        { source: "coinbase", price: quoteMaps.coinbasePrices.get("PAXG"), observedAt: quoteMaps.coinbaseObservedAtBySymbol.get("PAXG"), venueKey: "venue:coinbase" },
      ]);
      if (paxgAnchor) anchorUsdMarks.PAXG = paxgAnchor;

      const neededCurveAnchors = new Set(
        CURVE_POOL_CONFIGS.filter((config) => !config.hop).map((config) => config.terminalQuoteAsset),
      );
      const hasAnyCurveAnchor = [...neededCurveAnchors].some((asset) => anchorUsdMarks[asset] != null);
      if (!anchorUsdMarks.USDC) {
        const reason = usdcAnchorVetoReason ?? "fresh independent USDC/USD mark unavailable within 300s Curve budget";
        logWorkerEventArgs("handler", "warn", `[primary-prices] Curve on-chain: ${reason}`);
        providerDiagnostics.push({
          source: "curve-onchain",
          stage: "primary",
          endpoint: "curve-onchain",
          status: null,
          ok: true,
          success: false,
          candidateCount: new Set(CURVE_POOL_CONFIGS.map((config) => config.stablecoinId)).size,
          resolvedCount: 0,
          errorClass: "dependency-unavailable",
          errorMessage: reason,
          rejectionReasonCounts: { "missing-provider": 1 },
        });
      }
      const wrapperMarketMarks = new Map<string, CurveWrapperMarketMark>();
      for (const { hop } of CURVE_POOL_CONFIGS) {
        const wrapperId = hop?.wrapper?.wrapperStablecoinId;
        const mark = quoteMaps.cgQuotes.get(wrapperId ? WORKER_ACTIVE_META_BY_ID.get(wrapperId)?.geckoId ?? "" : "");
        // A locally clocked quote cannot show that the wrapper market is current.
        if (wrapperId && mark?.observedAt != null && mark.observedAtMode === "upstream") {
          wrapperMarketMarks.set(wrapperId, { price: mark.price, observedAt: mark.observedAt });
        }
      }
      if (hasAnyCurveAnchor) {
        await runPrimaryProviderFetch(db, signal, CIRCUIT_SOURCE.CURVE_ONCHAIN, "Curve on-chain", async () => {
          const startedAtMs = Date.now();
          const outcome = await fetchCurveOnchainPrices(
            CURVE_POOL_CONFIGS,
            anchorUsdMarks.USDC ?? null,
            signal,
            chainRpcs,
            anchorUsdMarks,
            wrapperMarketMarks,
          );
          const elapsed = elapsedSince(startedAtMs);
          for (const [id, price] of outcome.value.prices) {
            quoteMaps.curvePrices.set(id, price);
          }
          for (const [id, observedAt] of outcome.value.observedAtByCoinId) {
            quoteMaps.curveObservedAtByCoinId.set(id, observedAt);
          }
          quoteMaps.curvePricePoolKeysByCoinId = outcome.value.pricePoolKeysByCoinId;
          if (outcome.value.anchorVenueKeysByCoinId) {
            quoteMaps.curveAnchorVenueKeysByCoinId = outcome.value.anchorVenueKeysByCoinId;
          }
          const chainFailures = Object.values(outcome.value.unavailableChains ?? {});
          const upstreamErrors = chainFailures.length || (outcome.kind === "upstream-error" ? 1 : 0);
          const errorMessage = chainFailures.length > 0 ? chainFailures.join("; ")
            : outcome.kind === "upstream-error" ? outcome.reason : undefined;
          const success = isSuccessfulOutcome(outcome);
          const diagnostic: PricingProviderAttemptDiagnostic = {
            source: "curve-onchain",
            stage: "primary",
            endpoint: "curve-onchain",
            status: null,
            ok: outcome.kind !== "upstream-error",
            success,
            candidateCount: new Set(CURVE_POOL_CONFIGS.map((config) => config.stablecoinId)).size,
            resolvedCount: outcome.value.prices.size,
            ...elapsed,
            ...(upstreamErrors > 0 ? { rejectionReasonCounts: { "upstream-error": upstreamErrors } } : {}),
            ...(errorMessage ? { errorMessage } : {}),
          };
          for (const rejection of outcome.value.sellGuardRejections ?? []) recordCurveRejection(diagnostic, rejection, nowSec);
          providerDiagnostics.push(diagnostic);
          return success;
        });
      }
    }
    if (sourceAllowed.curveOracle) {
      await runPrimaryProviderFetch(db, signal, CIRCUIT_SOURCE.CURVE_ORACLE, "crvUSD oracle", async () => {
        const quote = await fetchCurveOracleEma(
          "ethereum",
          CRVUSD_PRICE_AGGREGATOR,
          CRVUSD_PRICE_SELECTOR,
          chainRpcs ?? new Map<string, ChainRpcConfig>(),
          signal,
        );
        if (!quote) return false;
        const now = Math.floor(Date.now() / 1000);
        if (
          quote.blockTimestamp > now + CURVE_ORACLE_MAX_FUTURE_SKEW_SEC ||
          now - quote.blockTimestamp > CURVE_ORACLE_MAX_STALENESS_SEC
        ) {
          return false;
        }
        quoteMaps.curveOraclePrice = quote.price;
        quoteMaps.curveOracleObservedAt = quote.blockTimestamp;
        return true;
      });
    }
  };
  // A veto is permanent for the run, even once the book that raised it expires.
  const isUsdtVetoed = () => {
    quoteMaps.vetoedQuoteAssetIds = waveAnchorMarks(quoteMaps, false).vetoedQuoteAssetIds;
    return quoteMaps.vetoedQuoteAssetIds.has("usdt-tether");
  };
  const diagnoseUsdsUniswapV4 = (attempt: {
    quote?: UsdsUniswapV4Quote; ok: boolean; reason?: string; category?: PricingProviderRejectionReason;
    dependencyUnavailable?: boolean; skipReason?: "circuit-open";
    /** Present only when the pool was read. */
    elapsed?: { elapsedMs: number };
  }) => providerDiagnostics.push({
    source: "uniswap-v4-onchain", stage: "primary", endpoint: USDS_UNISWAP_V4_POOL_KEY,
    status: null, ok: attempt.ok, success: attempt.quote != null,
    candidateCount: 1, resolvedCount: attempt.quote ? 1 : 0, ...attempt.elapsed,
    ...(attempt.category ? { rejectionReasonCounts: { [attempt.category]: 1 } } : {}),
    ...(attempt.reason ? { errorMessage: attempt.reason } : {}),
    ...(attempt.dependencyUnavailable ? { errorClass: "dependency-unavailable" } : {}),
    assetAttempts: [createPricingAssetAttempt({
      assetId: USDS_UNISWAP_V4_STABLECOIN_ID, adapter: "uniswap-v4-onchain", source: "uniswap-v4-onchain",
      chain: "ethereum", target: USDS_UNISWAP_V4_POOL_KEY,
      ...(!attempt.elapsed ? { state: "skipped", skipReason: attempt.skipReason ?? "missing-provider" }
        : { state: "attempted", result: attempt.quote ? "resolved" : attempt.ok ? "rejected" : "failed" }),
      ...(attempt.reason ? { rejectionClass: attempt.reason } : {}),
      candidateAt: nowSec, observedAt: attempt.quote?.observedAt ?? null,
    })],
  });
  // A successful read stays provisional until every later await finishes, because its USDT/USD anchor can still be vetoed.
  let provisionalUsdsV4: { quote: UsdsUniswapV4Quote; blockTimestamp: number; elapsed: { elapsedMs: number } } | undefined;
  const recheckUsdsUniswapV4 = () => {
    if (!provisionalUsdsV4) return;
    const { quote, blockTimestamp, elapsed } = provisionalUsdsV4;
    const veto = isUsdtVetoed(), checkNowSec = Math.floor(Date.now() / 1000);
    const isFresh = (observedAt: number) => validatePricingSourceFreshness({
      source: "uniswap-v4-onchain", observedAt, nowSec: checkNowSec, requireObservedAt: true, maxFutureSkewSec: 0,
    }).accepted;
    if (!veto && isFresh(quote.observedAt)) return;
    const blockExpired = !veto && !isFresh(blockTimestamp);
    const reason = veto ? "usdt_anchor_venue_disagreement" : blockExpired ? "block-age" : "dependency-age";
    logWorkerEventArgs("handler", "warn", `[primary-prices] USDS Uniswap v4 on-chain: withheld after read, ${reason}`);
    diagnoseUsdsUniswapV4({ ok: true, reason, category: veto ? "price-rejected" : "stale", dependencyUnavailable: !blockExpired, elapsed });
    quoteMaps.uniswapV4QuotesByCoinId = undefined;
    provisionalUsdsV4 = undefined;
  };
  // Both dependency gates at the current second. A missing or vetoed USD anchor is a skipped read,
  // not a pool or RPC outage, so the circuit stays untouched.
  const readyUsdtUsd = () => {
    const checkNowSec = Math.floor(Date.now() / 1000);
    const price = quoteMaps.bitstampPrices.get("USDT");
    const observedAt = quoteMaps.bitstampObservedAtBySymbol.get("USDT");
    const usdtUsd = observedAt != null && observedAt <= checkNowSec && isFreshUpstreamAnchor(
      "bitstamp", price, observedAt, checkNowSec, getPricingSourceRegistryEntry("uniswap-v4-onchain")!.maxTrustedAgeSec!,
    ) ? { price: price!, observedAt } : null;
    // Books dated slightly ahead sat out the first comparison and may be current by now.
    const venueVeto = isUsdtVetoed();
    if (usdtUsd && !venueVeto) return { usdtUsd, checkNowSec };
    const reason = venueVeto ? "usdt_anchor_venue_disagreement" : "bitstamp_usdt_usd_unavailable";
    logWorkerEventArgs("handler", "warn", `[primary-prices] USDS Uniswap v4 on-chain: ${reason}`);
    diagnoseUsdsUniswapV4({ ok: true, reason, category: venueVeto ? "price-rejected" : "missing-provider", dependencyUnavailable: true });
    return null;
  };
  // Serial, one request in flight. Runs after every USDT/USD book has been compared
  // and before the AMM probes, so a venue veto also withholds this quote.
  const collectUsdsUniswapV4 = async () => {
    // Admission can reserve a recovering breaker, so it waits until the dependency is ready.
    const unavailable = () => diagnoseUsdsUniswapV4({
      ok: false, reason: "circuit_admission_unavailable", dependencyUnavailable: true,
    });
    if (plan.usdsPreviewUnavailable) {
      unavailable();
      return;
    }
    if (!sourceAllowed.usdsUniswapV4 || !readyUsdtUsd()) return;
    let admitted: boolean;
    try {
      admitted = await shouldAttemptFetch(db, CIRCUIT_SOURCE.USDS_UNISWAP_V4);
    } catch (err) {
      throwIfAborted(signal);
      logWorkerEventArgs("handler", "warn", "[primary-prices] USDS Uniswap v4 on-chain admission failed:", err);
      unavailable();
      return;
    }
    throwIfAborted(signal);
    if (!admitted) {
      diagnoseUsdsUniswapV4({ ok: false, reason: "circuit_open", skipReason: "circuit-open" });
      return;
    }
    // Admission awaited D1, so check both gates again. A skip here records no outcome: a reserved
    // probe stays half-open and the next run may still use it.
    const ready = readyUsdtUsd();
    if (!ready) return;
    // The circuit records only what the pool read itself measured. A later veto neither fails nor heals it.
    await runPrimaryProviderFetch(db, signal, CIRCUIT_SOURCE.USDS_UNISWAP_V4, "USDS Uniswap v4 on-chain", async () => {
      const startedAtMs = Date.now();
      const outcome = await fetchUsdsUniswapV4Price(ready.usdtUsd, signal, chainRpcs, ready.checkNowSec);
      const elapsed = elapsedSince(startedAtMs);
      const { quote, blockTimestamp, rejectionReason: reason } = outcome.value;
      if (quote) {
        quoteMaps.uniswapV4QuotesByCoinId = new Map([[USDS_UNISWAP_V4_STABLECOIN_ID, quote]]);
        provisionalUsdsV4 = { quote, blockTimestamp, elapsed };
        // Check before the circuit write, which can outlast the disagreement.
        recheckUsdsUniswapV4();
      } else {
        const ok = outcome.kind !== "upstream-error";
        const anchorExpired = ok && reason === "dependency-age";
        diagnoseUsdsUniswapV4({
          ok, reason, elapsed, dependencyUnavailable: anchorExpired,
          category: !ok ? "upstream-error" : anchorExpired ? "stale"
            : reason === "insufficient-depth" || reason === "tvl-floor" ? "missing-liquidity" : "price-rejected",
        });
      }
      return isSuccessfulOutcome(outcome);
    });
    // Recheck before the AMM probes, which steer away from the pool and venue behind an admitted quote.
    recheckUsdsUniswapV4();
  };
  const collectAmm = async () => {
    if (!chainRpcs?.size) return;
    const startedAtMs = Date.now();
    // Only standalone callers lack a run clock. The plan clock starts after intake.
    const { quotes, summary, rejects, vetoedQuoteAssetIds } = await runPreConsensusAmmProbes(
      { db, signal, chainRpcs, syncStartSec: params.syncStartSec ?? nowSec, runDeadlineMs: params.runDeadlineMs },
      plan.candidates, quoteMaps,
    );
    quoteMaps.vetoedQuoteAssetIds = vetoedQuoteAssetIds;
    quoteMaps.preConsensusAmmQuotesByCoinId = quotes;
    const resolved = [...quotes.values()].flat();
    const ok = summary.status === "ok" || summary.status === "partial" || summary.status === "not-needed";
    const rejectionReasonCounts: Partial<Record<PricingProviderRejectionReason, number>> = {};
    for (const [reason, count] of [...Object.entries(rejects), ...Object.entries(summary.rejections ?? {})]) {
      const category = ammRejectionReason(reason);
      rejectionReasonCounts[category] = (rejectionReasonCounts[category] ?? 0) + count;
    }
    providerDiagnostics.push({
      source: "protocol-dex", stage: "primary", endpoint: "multicall3-price-probes",
      status: null, ok, success: resolved.length > 0,
      ...((summary.inventoryMs != null || summary.status !== "not-needed") && elapsedSince(startedAtMs)),
      inventoryMs: summary.inventoryMs, rpcCount: summary.requests, responseRowCount: summary.quoted,
      candidateCount: summary.selected, resolvedCount: resolved.length,
      ...(!ok && { errorClass: summary.status }),
      rejectionReasonCounts,
      assetAttempts: [...quotes].flatMap(([assetId, rows]) => rows.map(row => createPricingAssetAttempt({
        assetId, adapter: "multicall3", source: row.source, target: row.poolKey, state: "attempted",
        result: "resolved", candidateAt: nowSec, observedAt: row.observedAt,
      }))).slice(0, MAX_ASSET_ATTEMPTS_PER_DIAGNOSTIC),
    });
  };
  const collectChainlinkMarket = async () => {
    if (!sourceAllowed.chainlinkMarket) return;
    const candidateIdSet = new Set(plan.candidates.map((asset) => asset.id));
    const feeds = CHAINLINK_MARKET_FEEDS.filter((f) => candidateIdSet.has(f.stablecoinId));
    if (feeds.length === 0) return;
    const { quotes, summary } = await fetchChainlinkMarketPrices(chainRpcs, signal, undefined, feeds);
    quoteMaps.chainlinkMarketQuotesByCoinId = quotes;
    const resolvedCount = summary.freshCount + summary.quietCount;
    const ok = summary.chainsSucceeded > 0 || summary.chainsQueried === 0;
    const rejectionReasonCounts: Partial<Record<PricingProviderRejectionReason, number>> = {};
    for (const [reason, count] of Object.entries(summary.rejectedCounts)) {
      const mapped: PricingProviderRejectionReason = reason === "stale" || reason === "missing-rpc" ? reason
        : reason.includes("rpc") || reason.includes("multicall") ? "upstream-error"
        : "price-rejected";
      rejectionReasonCounts[mapped] = (rejectionReasonCounts[mapped] ?? 0) + count;
    }
    providerDiagnostics.push({
      source: "chainlink-market",
      stage: "primary",
      endpoint: "chainlink-market-multicall3",
      status: null,
      ok,
      success: resolvedCount > 0,
      candidateCount: summary.configuredFeeds,
      resolvedCount,
      ...(Object.keys(rejectionReasonCounts).length > 0 ? { rejectionReasonCounts } : {}),
      ...(summary.unavailableChains.length > 0 ? { errorMessage: `unavailable chains: ${summary.unavailableChains.join(",")}` } : {}),
    });
    if (summary.chainsQueried > 0) {
      await recordOutcomeSafe(db, CIRCUIT_SOURCE.CHAINLINK_MARKET_FEEDS, summary.chainsSucceeded > 0);
    }
  };
  const collectGlobalCex = async () => {
    const allowedVenues = new Set<GlobalCexVenueKey>(
      GLOBAL_CEX_VENUES.filter((venue) => sourceAllowed[venue] === true),
    );
    const probes = new Set<GlobalCexVenueKey>();
    for (const venue of allowedVenues) {
      const state = await readProviderAvailability(db, venue, Math.floor(Date.now() / 1000));
      if (state.probeOnly) probes.add(venue);
      if (state.shouldFetch) continue;
      allowedVenues.delete(venue);
      providerDiagnostics.push({
        source: venue, stage: "health-probe", endpoint: `${venue}:environment-ttl`,
        status: state.blockedStatus, ok: false, success: false, candidateCount: 0,
        errorClass: "environment-blocked", rejectionReasonCounts: { blocked: 1 },
      });
    }
    if (allowedVenues.size === 0) return;
    const checkNowSec = Math.floor(Date.now() / 1000);
    const usdtUsd: CurveAnchorMark[] = [];
    const addUsdt = (source: "coinbase" | "kraken" | "bitstamp") => {
      const price = source === "coinbase" ? quoteMaps.coinbasePrices.get("USDT")
        : source === "kraken" ? quoteMaps.krakenPrices.get("USDT")
        : quoteMaps.bitstampPrices.get("USDT");
      const at = source === "coinbase" ? quoteMaps.coinbaseObservedAtBySymbol.get("USDT")
        : source === "kraken" ? quoteMaps.krakenObservedAtBySymbol.get("USDT")
        : quoteMaps.bitstampObservedAtBySymbol.get("USDT");
      if (isFreshUpstreamAnchor(source, price, at, checkNowSec)) {
        usdtUsd.push({ price: price!, observedAt: at!, venueKey: `venue:${source}` });
      }
    };
    addUsdt("coinbase");
    addUsdt("kraken");
    addUsdt("bitstamp");
    const batch = await fetchGlobalCexTickers({
      signal,
      allowedVenues,
      fxRates: references?.rates,
      externalAnchors: { usdcUsd, usdtUsd },
      vetoedQuoteAssetIds: quoteMaps.vetoedQuoteAssetIds,
    });
    const vetoed = new Set(quoteMaps.vetoedQuoteAssetIds);
    for (const id of batch.vetoedQuoteAssetIds) {
      if (id === "usdt-tether" || id === "usdc-circle") vetoed.add(id);
    }
    quoteMaps.vetoedQuoteAssetIds = vetoed;
    quoteMaps.additionalCexQuotesByCoinId = batch.quotesByCoinId;
    if (batch.nativePegQuotes.size > 0) quoteMaps.tradedPairNativeQuotes = batch.nativePegQuotes;
    providerDiagnostics.push(...batch.diagnostics);
    const venueCircuit: Record<GlobalCexVenueKey, string> = {
      okx: CIRCUIT_SOURCE.OKX_PRICES,
      bitget: CIRCUIT_SOURCE.BITGET_PRICES,
      bitvavo: CIRCUIT_SOURCE.BITVAVO_PRICES,
      gate: CIRCUIT_SOURCE.GATE_PRICES,
      kucoin: CIRCUIT_SOURCE.KUCOIN_PRICES,
    };
    for (const venue of allowedVenues) {
      const outcome = batch.venueOutcomes[venue];
      if (!outcome || outcome.kind === "skipped") continue;
      const observedAt = Math.floor(Date.now() / 1000);
      if (outcome.kind === "blocked" && outcome.status != null) {
        await recordProviderEnvironmentBlocked(db, venue, outcome.status, observedAt);
      } else if (probes.has(venue) && (outcome.kind === "ok" || outcome.kind === "no-data")) {
        await recordProviderEnvironmentAvailable(db, venue, observedAt);
      }
      // HTTP 403/451 environment blocks and shared-egress 429 rate limits keep the transport
      // breaker healthy, including on probes. Only upstream errors (5xx, transport, parse) fail it.
      await recordOutcomeSafe(db, venueCircuit[venue], outcome.kind !== "upstream-error");
    }
  };
  const collectCurveAndChainlink = async () => {
    await collectCurve();
    await collectChainlinkMarket();
  };
  await mapWithConcurrency([collectCurveAndChainlink, collectGlobalCex], 2, run => run(), { signal });
  throwIfAborted(signal);
  await collectUsdsUniswapV4();
  throwIfAborted(signal);
  await collectAmm();
  throwIfAborted(signal);
  recheckUsdsUniswapV4();

  // The native observer starts only after every earlier provider/body drains.
  // Its CG parent is dependency-only and never becomes a stablecoin candidate.
  if (plan.candidates.some((asset) => asset.id === "hbd-hive")) {
    if (sourceAllowed.hiveMarket) {
      const parent = sourceAllowed.cg ? quoteMaps.cgQuotes.get("hive") : undefined;
      const result = await fetchHiveNativeHbdPrice(parent ? { id: "hive", ...parent } : undefined, { signal, generation: nowSec });
      recheckUsdsUniswapV4();
      quoteMaps.hiveNativeQuote = result.quote;
      quoteMaps.hiveVetoMid = result.vetoMid;
      quoteMaps.hiveVetoUnavailableReason = result.vetoMid
        ? null
        : (result.diagnostic.rejectionReason ?? "hive_market_unavailable");
      const reason = result.diagnostic.rejectionReason;
      providerDiagnostics.push({
        source: "hive-native-cg", stage: "primary", endpoint: result.diagnostic.node ?? "hive-market",
        status: null, ok: result.transportHealthy, success: result.quote != null,
        candidateCount: 1, resolvedCount: result.quote ? 1 : 0,
        ...(reason ? { rejectionReasonCounts: { [result.transportHealthy ? "price-rejected" : "upstream-error"]: 1 } } : {}),
        nativeMarket: result.diagnostic,
        assetAttempts: [createPricingAssetAttempt({
          assetId: "hbd-hive", adapter: "hive-native-cg", state: "attempted",
          result: result.quote ? "resolved" : result.transportHealthy ? "rejected" : "failed",
          ...(reason ? { rejectionClass: reason } : {}),
          candidateAt: nowSec, observedAt: result.quote?.observedAt ?? null,
        })],
      });
      // Parent absence is not a Hive outage, and each native sample has one
      // aggregate circuit outcome, never one D1 write per physical RPC.
      if (result.diagnostic.rpcCount > 0 && reason !== "aborted" && reason !== "deadline_exceeded") {
        await recordOutcomeSafe(db, CIRCUIT_SOURCE.HIVE_MARKET, result.transportHealthy);
      }
      throwIfAborted(signal);
    } else {
      quoteMaps.hiveVetoMid = null;
      quoteMaps.hiveVetoUnavailableReason = "circuit_open";
      providerDiagnostics.push({
        source: "hive-native-cg", stage: "primary", endpoint: "hive-market",
        status: null, ok: false, success: false,
        candidateCount: 1, resolvedCount: 0,
        assetAttempts: [createPricingAssetAttempt({
          assetId: "hbd-hive", adapter: "hive-native-cg", state: "skipped",
          skipReason: "circuit-open", candidateAt: nowSec,
        })],
      });
    }
  }

  // No await may follow, so the veto and the diagnostic match what consensus receives.
  recheckUsdsUniswapV4();
  if (provisionalUsdsV4) diagnoseUsdsUniswapV4({ ok: true, ...provisionalUsdsV4 });
  return { quoteMaps, providerDiagnostics };
}
