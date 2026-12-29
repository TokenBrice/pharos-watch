/**
 * DEX Liquidity Cron Config — Specific to the dex-liquidity scoring cron
 *
 * DefiLlama URLs, Curve chain configs, Uniswap V3 subgraph IDs,
 * Aerodrome queries, governance lookup, rate limits, TVL factors.
 *
 * Reusable DEX utilities (symbol maps, quality multipliers):
 * see ../../lib/dex-constants.ts
 */
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CURVE_LITE_DEPLOYMENTS, CURVE_NATIVE_DISCOVERY_CHAINS } from "@shared/lib/dex-deployment-coverage";
import type { LiquidityPoolSourceFamily } from "@shared/types/dex-liquidity";
import { DEX_SUBGRAPH_FETCH_CONCURRENCY } from "@shared/lib/cron-jobs";
import { CG_ONCHAIN_MIN_RESERVE_USD } from "../../lib/coingecko-onchain";

export const DEFILLAMA_YIELDS_URL = "https://yields.llama.fi/pools";
export const DEFILLAMA_PROTOCOLS_URL = "https://api.llama.fi/protocols";
// Preserve census order for index-aligned payloads. Plasma is fetched as supplemental Curve evidence.
export const CURVE_CHAINS = [...CURVE_NATIVE_DISCOVERY_CHAINS] as const;
/**
 * Curve addresses Gnosis by its legacy `xdai` network name (verified
 * 2026-07-29: `/all/xdai` returns pool data, `/all/gnosis` returns an error).
 * Every other chain requests the endpoint with the Pharos chain id verbatim,
 * which is also the key the join writes into the Curve pool map.
 */
export const CURVE_API_CHAIN_PATHS: Record<string, string> = { gnosis: "xdai" };
export function curveApiOrigin(chain: string): string {
  // Taiko and Plasma are served by API Core alongside the reviewed Lite deployments.
  return chain === "taiko" || chain === "plasma" || CURVE_LITE_DEPLOYMENTS.has(chain)
    ? "https://api-core.curve.finance"
    : "https://api.curve.finance";
}

export function curvePoolsApiUrl(chain: string): string {
  return `${curveApiOrigin(chain)}/v1/getPools/all/${CURVE_API_CHAIN_PATHS[chain] ?? chain}`;
}
export const DEX_LIQUIDITY_POOL_MIN_TVL_USD = 10_000;
export type BelowFloorReserveMap = Map<string, number>;
export type ReadonlyBelowFloorReserveMap = ReadonlyMap<string, number>;

export function recordBelowFloorReserve(
  map: BelowFloorReserveMap | undefined,
  key: string,
  measuredLiveTvlUsd: number,
): void {
  if (
    !map ||
    !Number.isFinite(measuredLiveTvlUsd) ||
    measuredLiveTvlUsd < 0 ||
    measuredLiveTvlUsd >= DEX_LIQUIDITY_POOL_MIN_TVL_USD
  ) {
    return;
  }
  const existing = map.get(key);
  map.set(key, existing == null ? measuredLiveTvlUsd : Math.max(existing, measuredLiveTvlUsd));
}

/**
 * Conclusive live reserves below the $1K staged floor veto every staged claim.
 * Conclusive live reserves in [$1K, $10K) sit between the staged and direct
 * census floors, so they veto inflated >=$10K (or null) claims without deleting
 * honest <$10K fallback pools.
 */
export function isPoolBelowReserveFloor(
  poolTvlUsd: number | null | undefined,
  measuredLiveTvlUsd: number | undefined,
): boolean {
  if (
    measuredLiveTvlUsd == null ||
    !Number.isFinite(measuredLiveTvlUsd) ||
    measuredLiveTvlUsd < 0 ||
    measuredLiveTvlUsd >= DEX_LIQUIDITY_POOL_MIN_TVL_USD
  ) {
    return false;
  }
  if (measuredLiveTvlUsd < CG_ONCHAIN_MIN_RESERVE_USD) return true;
  return poolTvlUsd == null || !Number.isFinite(poolTvlUsd) || poolTvlUsd >= DEX_LIQUIDITY_POOL_MIN_TVL_USD;
}
/**
 * Layer-2 TVL coherence bound for single-row UUID Curve joins on fingerprints
 * that also have a below-floor physical sibling (`#2260`). Live drift across
 * 282 native tracked Curve pools peaked at 1.094x; 2.0x preserves >10x margin
 * while blocking orphaned stale twins (e.g., $13.4k vs $2.19M = 163x).
 */
export const CURVE_TWIN_FINGERPRINT_MAX_TVL_RATIO = 2.0;
/**
 * Bounded hold ceiling on `:16` publication when Curve exact identity resolution
 * (`poolsEnriched`) is completely unavailable (`#2260`, Option F2). Holds only while the newest
 * accepted same-epoch v11+ generation is strictly under two hours old, then
 * falls through to Layer-2 publication so a prolonged outage cannot stall DEX
 * liquidity indefinitely.
 */
export const CURVE_IDENTITY_OUTAGE_HOLD_MAX_AGE_SEC = 2 * 3600;
/**
 * Registry sources whose usable stored 24h zero is trade-verified (liquidity v6.92
 * dead-pool floor). The CoinGecko onchain intake (`cgPoolVolume24hReading`, used
 * by the token-pool crawl and the stale-pool refresh) stores 0 only when the
 * provider publishes an explicit zero volume and zero 24h buys and sells.
 * The resolver has already discarded unusable readings. The GeckoTerminal parser
 * stores explicit "0" without a trade-count check, and DeFiLlama and direct APIs publish 0 for venues they
 * under-index, so their zeros are measured but not trade-verified.
 */
export const DEX_VOLUME_TRADE_VERIFIED_ZERO_SOURCES: Readonly<Record<string, true>> = { cg_onchain: true };

// Uniswap V3 subgraph IDs per chain. Chain expansion is measured-execution
// coupled: adding a chain here only turns that chain's DeFiLlama `uniswap-v3`
// rows from `measured-execution:target-unresolved` into targets that still fail
// closed at `quote-missing` until a reviewed QuoterV2 deployment for the chain
// is pinned in ../measured-execution/registry.ts and ratified, so a chain added
// alone moves reason codes without adding exit-route coverage. Every added
// chain also joins this family's bounded per-chain fan-out, the cost that
// retired the Optimism lane (docs/dex-liquidity.md). BSC is intentionally the
// sixth and final source in this family; at most five requests run in parallel,
// and BSC publishes shadow-only targets until a later evidence-gated activation
// review.
export const UNIV3_SUBGRAPHS: Record<string, string> = {
  ethereum: "5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV",
  // 2026-09-27: replaced FUbEPQw1… (deployment QmawEzRNeDyaTgjPKb1eRrbyzxczgSHUYzvTMaMnN8jyuh),
  // which serves the Messari subgraph-standard schema (`liquidityPools`, no
  // `pools` field), so the native-schema page query below can never answer;
  // every run since 2026-09-22 16:10 UTC (when the failed-source flag made it
  // visible) recorded `univ3-subgraph:base`. The pinned replacement is the
  // "Uniswap V3 Base" network subgraph (deployment
  // Qmb4VUcAY9LsVgeCuCCMs7X1XrkbRcaiuAbSK8SqhmsAfP), which serves the native
  // schema and answered the exact production query with 1000 pools including
  // every tracked Base stablecoin pool above the $50K observation floor.
  base: "43Hwfi3dJSoGpyas9VwNoDAv55yjgGrPpNSmbQZArzMG",
  arbitrum: "FbCGRftH4a3yZugY7TnbYgPJVEv2LvMT6oF1fxPe9aJM",
  polygon: "3hCPRGf4z88VC5rsBKU5AA9FBBq5nF3jbKJG7VZCbhjm",
  // 2026-09-28: replaced ESdrTJ3t… ("Uniswap V3 Celo", deployment
  // QmXfJmxY7C4A4UoWEexvei8XzcSxMegr78rt3Rzz8szkZA), which reports
  // `hasIndexingErrors: true` and whose serving indexers time out, answer
  // HTTP 400, or refuse attestation (`indexing_error`) for any TVL-filtered or
  // TVL-ordered pool page, so every run since 2026-09-22 recorded
  // `univ3-subgraph:celo`. No native-schema Celo deployment serves this query,
  // so the pin moved to the healthy Messari-standard "Uniswap V3 Celo"
  // subgraph (deployment QmNi5byczejWFdvpK1ihgaQ1qo1owznhNMFQQLSu9aWUQQ, no
  // indexing errors, every pool with liquidity answered in one sub-second
  // page), read through `buildUniV3MessariPoolQuery` and normalized back to
  // the native pool shape (see `UNIV3_MESSARI_SCHEMA_CHAINS`).
  celo: "8cLf29KxAedWLVaEqjV8qKomdwwXQxjptBZFrqWNH5u2",
  bsc: "F85MNzUGYqgSHSHRGgeVMNsdnW1KtZSVgFULumXRZTw2",
};

// The Graph caps `first` at 1000 per page; paginate via `skip` to reach pools
// beyond the first page (queries are ordered by TVL desc, so deeper pages hold
// strictly lower-TVL pools).
export const UNIV3_POOL_PAGE_SIZE = 1000;
export const UNIV3_POOL_MAX_PAGES = 5;

/**
 * The Base Uni V3 lane reads exactly one page. The 2026-09-27 replacement
 * deployment answers a full 1000-pool page in a measured 7.8-8.8s, and the
 * family's per-chain timeout (`SUBGRAPH_PER_CHAIN_TIMEOUT_MS`) covers
 * every page of a chain with one shared signal, so a second page would abort
 * the whole chain mid-run and discard its observations. The TVL-desc page
 * already contains every tracked Base stablecoin pool above the $50K
 * observation floor (probed 2026-09-27: 124 tracked pools, of which the
 * second page added zero), so the unmeasured tail is below every admission
 * floor anyway.
 */
export const UNIV3_BASE_POOL_MAX_PAGES = 1;

/**
 * Hard per-response byte cap for one subgraph page, shared by the bounded
 * Uni V3 / Uniswap V4 family pages (`first: 1000`) and the PancakeSwap pages.
 *
 * Justification (measured 2026-09-23, see `docs/worker-and-api-limits.md#response-body-limits`):
 * the same 1,000-row page budget measured 2.0 MB (Raydium concentrated) and
 * 1.0 MB (Meteora, 500 rows) against real provider responses, i.e. the
 * legitimate page for these 14-field pool queries is around 0.5-1 MB. 8 MiB
 * leaves roughly an order of magnitude of headroom for schema growth while
 * keeping a mis-served response (HTML error page, doubled body) from being
 * buffered and parsed inside the 128 MB isolate.
 */
export const SUBGRAPH_PAGE_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** TVL floor for Uni V3 subgraph rows (native query filter; Messari rows client-side). */
export const UNIV3_POOL_MIN_TVL_USD = 10_000;

// `_meta.block.timestamp` is the indexed head block, the page's upstream state clock.
// Graph Node rejects column predicates alongside `or` at the same level.
// Distribute the admission floor into every branch so it applies to both sides.
export const buildUniV3PoolQuery = (skip: number, trackedCurrencies?: readonly string[]): string => `{
  pools(
    first: ${UNIV3_POOL_PAGE_SIZE},
    skip: ${skip},
    orderBy: totalValueLockedUSD,
    orderDirection: desc,
    where: { ${trackedCurrencies?.length
      ? `or: [{ totalValueLockedUSD_gt: "${UNIV3_POOL_MIN_TVL_USD}", token0_in: ${JSON.stringify(trackedCurrencies)} }, { totalValueLockedUSD_gt: "${UNIV3_POOL_MIN_TVL_USD}", token1_in: ${JSON.stringify(trackedCurrencies)} }]`
      : `totalValueLockedUSD_gt: "${UNIV3_POOL_MIN_TVL_USD}"`} }
  ) {
    id
    token0 { id symbol decimals }
    token1 { id symbol decimals }
    feeTier
    totalValueLockedUSD
    createdAtTimestamp
    liquidity
    token0Price
    token1Price
    totalValueLockedToken0
    totalValueLockedToken1
  }
  _meta { block { timestamp } }
}`;

/**
 * Uni V3 chains whose pinned subgraph serves the Messari subgraph-standard
 * schema (`liquidityPools`) instead of the native `Uniswap/v3-subgraph`
 * schema. These chains read `buildUniV3MessariPoolQuery` and normalize each
 * pool back to the native shape before the shared mapping runs.
 */
export const UNIV3_MESSARI_SCHEMA_CHAINS: Readonly<Record<string, true>> = { celo: true };

/**
 * Messari-schema pool page. The deployment's USD valuations are unreliable
 * (2026-09-28 on Celo: USD₮ at ~$4.84, USDC at $0), so the query neither
 * filters nor orders by `totalValueLockedUSD`: it pages every pool with
 * liquidity in stable `id` order, and the normalizer applies
 * `UNIV3_POOL_MIN_TVL_USD` to a balance-derived TVL instead. `inputTokens` is
 * `[token0, token1]`, the fee tier is the `FIXED_TRADING_FEE` percentage, and
 * the spot price is derived from `tick`.
 */
export const buildUniV3MessariPoolQuery = (skip: number, trackedCurrencies?: readonly string[]): string => `{
  liquidityPools(
    first: ${UNIV3_POOL_PAGE_SIZE},
    skip: ${skip},
    orderBy: id,
    orderDirection: asc,
    where: { ${trackedCurrencies?.length
      ? `or: [${trackedCurrencies.map((address) => `{ totalLiquidity_gt: "0", inputTokens_contains: [${JSON.stringify(address)}] }`).join(", ")}]`
      : 'totalLiquidity_gt: "0"'} }
  ) {
    id
    inputTokens { id symbol decimals }
    inputTokenBalances
    totalLiquidity
    createdTimestamp
    fees { feeType feePercentage }
    tick
    totalValueLockedUSD
  }
  _meta { block { timestamp } }
}`;

/**
 * Sources reviewed against immutable PoolKey/on-chain evidence.
 * Ethereum's fork exposes immutable `fee: Int`; Arbitrum's Uniswap-source deployment
 * retains the native `feeTier: BigInt` schema. Exact lookups remain identity-only.
 * Repository slugs survive structured-log URL redaction.
 */
export const UNISWAP_V4_SOURCE_PROVENANCE = {
  ethereum: {
    subgraphId: "8B2wKxnkciCTc5HSgsAojF6vhKn6wxQ1nVecYzMge1hA",
    deploymentId: "QmZFHYDCAMMaguzaCWk4nyaUSooL36RhiciW4HFLZDNGgX",
    repository: "doryoku/copypools-subgraph",
  },
  arbitrum: {
    subgraphId: "G5TsTKNi8yhPSV7kycaE23oWbqv9zzNqR49FoEQjzq1r",
    deploymentId: "QmbuTwBPUPbLpSyMezCC6VV2dpf2qWumPJnCP6pVxZegDi",
    repository: "Uniswap/v4-subgraph",
  },
} as const;

/** Non-Ethereum sources retain their existing shadow-only admission. */
export const UNISWAP_V4_SUBGRAPHS: Record<string, string> = {
  ethereum: UNISWAP_V4_SOURCE_PROVENANCE.ethereum.subgraphId,
  // 2026-09-27: replaced CHz2jQ8g… (deployment QmaoSfxT45Q3tKnQEcmCACRFKpv8SogxEcZ4kAvRDmgnrU),
  // whose only serving indexer (0xf92f430d…) answers non-JSON after ~15s, so
  // every run since 2026-09-22 recorded `uniswap-v4-subgraph:base`. The pinned
  // replacement is the actively curated "uniswap-v4-base-3" network subgraph
  // (deployment Qmbsc6XQWbiv4DfLVfaNciScqYLyDWUYjWzrFBbzzmRsMB, highest-signalled
  // Uniswap V4 deployment): identical pool set (same pool ids/hook/liquidity
  // rows probed side by side) at 1.5-2.7s per 1000-pool page instead of 15s.
  base: "Gqm2b5J85n1bhCyDMpGbtbVn4935EvvdyHdHrx3dibyj",
  arbitrum: UNISWAP_V4_SOURCE_PROVENANCE.arbitrum.subgraphId,
  polygon: "2CB2uQxcDKWDenagn2z17KQVCtfwSx5eXYuvqTciRTJu",
  bsc: "EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX",
};

export const UNISWAP_V4_POOL_PAGE_SIZE = 1000;
export const UNISWAP_V4_POOL_MAX_PAGES = 5;

/**
 * Extra exact-pool requests per run for bisecting batches that fail with a
 * GraphQL data error. Isolating one bad pool in a 100-id batch costs 14
 * sequential requests (two per halving, depth log2(100) rounded up), so the
 * cap covers about two bad pools; anything beyond still fails the chain.
 */
export const UNISWAP_V4_EXACT_BISECT_MAX_REQUESTS = 32;

/** Isolated bad pool ids named in `subgraphFailures` (the count is always complete). */
export const UNISWAP_V4_EXACT_ISOLATED_ID_SAMPLE = 5;

// The Ethereum fork can list pools with dangling token relations, nulling the whole page.
// Require both relation rows while including the zero address for native ETH.
const UNISWAP_V4_ETHEREUM_TOKEN_FILTER = `
      token0_: { id_gte: "0x0000000000000000000000000000000000000000" }
      token1_: { id_gte: "0x0000000000000000000000000000000000000000" }`;

export const buildUniswapV4PoolQuery = (skip: number, chain: string): string => `{
  pools(
    first: ${UNISWAP_V4_POOL_PAGE_SIZE},
    skip: ${skip},
    orderBy: totalValueLockedUSD,
    orderDirection: desc,
    where: {
      totalValueLockedUSD_gt: "10000"${chain === "ethereum" ? UNISWAP_V4_ETHEREUM_TOKEN_FILTER : ""}
    }
  ) {
    id
    token0 { id symbol decimals }
    token1 { id symbol decimals }
    ${chain === "ethereum" ? "feeTier: fee" : "feeTier"}
    tickSpacing
    hooks
    liquidity
    createdAtTimestamp
    totalValueLockedToken0
    totalValueLockedToken1
    totalValueLockedUSD
    token0Price
    token1Price
  }
  _meta { block { timestamp } }
}`;

/** Retained physical identities are independent of the indexer's USD accounting. */
export function buildUniswapV4ExactPoolQuery(poolIds: readonly string[], chain: string): string {
  if (
    poolIds.length === 0 || poolIds.length > 100 ||
    poolIds.some((id) => !/^0x[a-f0-9]{64}$/.test(id))
  ) {
    throw new Error("Invalid Uniswap V4 exact PoolId batch");
  }
  const fields = `
    id
    token0 { id symbol decimals }
    token1 { id symbol decimals }
    ${chain === "ethereum" ? "feeTier: fee" : "feeTier"}
    tickSpacing
    hooks
    liquidity
    totalValueLockedUSD
    token0Price
    token1Price`;
  // Polygon's indexer stalls on large id_in filters. Batched primary-key
  // lookups preserve the same identities and one-request/100-pool bound.
  if (chain === "polygon") {
    return `{
${poolIds.map((id, index) => `  pool${index}: pool(id: ${JSON.stringify(id)}) {${fields}
  }`).join("\n")}
  _meta { block { number hash } }
}`;
  }
  return `{
  pools(first: ${poolIds.length}, where: { id_in: ${JSON.stringify(poolIds)} }) {${fields}
  }
  _meta { block { number hash } }
}`;
}

/** Quality score for non-stablecoin pairing assets */
export const VOLATILE_PAIR_QUALITY: Record<string, number> = {
  WETH: 0.65,
  ETH: 0.65,
  STETH: 0.65,
  WSTETH: 0.65,
  RETH: 0.65,
  WBTC: 0.6,
  TBTC: 0.55,
  CBBTC: 0.6,
};

export function governancePairQuality(governance: string): number {
  if (governance === "centralized") return 1.0;
  if (governance === "decentralized") return 0.9;
  if (governance === "centralized-dependent") return 0.8;
  return 0.7;
}

/** Lowest pair quality among the active coins sharing a symbol: a bare symbol cannot say which one it is. */
export const SYMBOL_PAIR_QUALITY = new Map<string, number>();
for (const meta of WORKER_ACTIVE_STABLECOINS) {
  const symbol = meta.symbol.toUpperCase();
  const quality = governancePairQuality(meta.governance);
  SYMBOL_PAIR_QUALITY.set(symbol, Math.min(quality, SYMBOL_PAIR_QUALITY.get(symbol) ?? quality));
}

export const CG_TICKERS_RATE_MS = 2500; // conservative: ~24 req/min well under free-tier limit
/** CoinGecko coin IDs we accept as USD-equivalent quote assets */
export const USD_QUOTE_COIN_IDS = new Set([
  "tether",
  "usd-coin",
  "dai",
  "true-usd",
  "frax",
  "c1usd",
  "binance-usd",
  "paxos-standard",
]);

/**
 * Per-chain timeout for subgraph queries, shared by every page of one chain.
 *
 * Raised from 15 s on 2026-10-09: since 2026-10-05 ~05:00 UTC the Ethereum
 * Uni V3 page (tracked-currency `or` filter, TVL-desc) aborted with a
 * `TimeoutError` exactly 15.000 s after the family started in 87 of 115 hourly
 * source stages, before its first page returned, so no Ethereum Uni V3
 * execution candidate survived those runs. The source stage has a 13-minute
 * wrapper and runs ~4 minutes, so the two sequential families can absorb the
 * extra 15 s each. The candidate snapshot (`UNIV3_CANDIDATE_SNAPSHOT_MAX_AGE_SEC`)
 * keeps target identity across the failures this does not prevent.
 */
export const SUBGRAPH_PER_CHAIN_TIMEOUT_MS = 30_000;

/**
 * Default per-family chain fan-out. Six reviewed sources still fit the
 * four-connection source-stage budget because the next chain is only
 * scheduled once a prior response has released its header-wait slot.
 */
export const SUBGRAPH_FAMILY_MAX_CONCURRENCY = DEX_SUBGRAPH_FETCH_CONCURRENCY;

/**
 * Longest a chain's last successfully fetched Uni V3 execution-candidate set
 * may stand in for the subgraph when the subgraph does not answer this run.
 *
 * Candidates are static pool identity (address, token pair, fee, decimals), not
 * a measurement: executable depth is still quoted live every 15 minutes
 * against each target, so a carried identity whose liquidity has left is
 * measured as such immediately. The bound only limits how long the inventory
 * may miss pools that appeared after the last successful listing. Mirrors the
 * 14-day `dex_pool_registry` horizon at half the width.
 */
export const UNIV3_CANDIDATE_SNAPSHOT_MAX_AGE_SEC = 7 * 24 * 3600;

/**
 * Longest a chain's last successfully fetched Uniswap V4 execution-candidate
 * set may stand in for the subgraph when it does not answer this run. Same
 * reasoning and width as `UNIV3_CANDIDATE_SNAPSHOT_MAX_AGE_SEC`: pool identity
 * (pool id, currencies, fee, tick spacing, hook) is immutable, and depth is
 * quoted live against every target.
 */
export const UNISWAP_V4_CANDIDATE_SNAPSHOT_MAX_AGE_SEC = 7 * 24 * 3600;

/**
 * Confidence weight for DEX price observations by source family.
 * Scales TVL weight in the TVL-weighted median to down-weight less reliable
 * source families without trusting protocol labels supplied by fallback feeds.
 */
export function dexPriceConfidenceForSourceFamily(
  sourceFamily: LiquidityPoolSourceFamily | string | null | undefined,
): number {
  if (sourceFamily === "dl" || sourceFamily === "direct_api") return 1.0;
  if (sourceFamily === "cg_onchain" || sourceFamily === "gecko_terminal") return 0.85;
  if (sourceFamily === "dexscreener" || sourceFamily === "cg_tickers" || sourceFamily === "horizon") return 0.55;
  return 0.3;
}
