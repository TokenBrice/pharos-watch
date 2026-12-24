import { z } from "zod";
import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import type { ReserveSlice } from "@shared/types/reserves";
import { toErrorMessage } from "@shared/lib/error-utils";
import type { LiveReserveSnapshotMetadata, LiveReserveWarning } from "@shared/types/live-reserves";
import { CANONICAL_ETH_RESERVE_RISK, getCanonicalReserveAssetRisk } from "@shared/lib/reserve-asset-risk";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import type { Abi } from "abitype";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem/utils";
import { throwIfAborted } from "../../lib/abort";
import { mapWithConcurrency } from "../../lib/concurrency";
import { fetchEvmCallHexAtBlock } from "../../lib/evm-rpc";
import { getPublicRpcUrl, getSecondaryFallbackRpcUrl } from "../../lib/public-rpc-registry";
import type { AdapterFn, AdapterContext, AdapterResult } from "./types";
import { executeEvmObservationPlan, rawObservation } from "../../lib/reserve-observation/evm-observation-plan";
import { runAdapterIo } from "../../lib/reserve-observation/concurrency";
import {
  fetchDefiLlamaPrices,
  fetchJsonWithRetry,
  fetchOnchainMulticall3,
  normalizeSlices,
  notApplicableFreshnessMetadata,
  requireJsonInput,
  requireOnchainInput,
  reserveDegradedWarning,
  reserveFatalWarning,
  unverifiedFreshnessMetadata,
  valueUsdFromBigIntPrice,
} from "./helpers";
import type { OnchainMulticall3Call } from "./helpers";
import { safeInt256ToNumber, validateDecimals, worseRisk } from "./slice-math";

// The adapter's own completeness gate turns renamed, missing or stringified
// collateral amounts into a fatal `curve-markets-incomplete` warning, so the
// boundary schema must let those rows through instead of rejecting them.
const CurveMarketsPayloadSchema = z.object({
  chains: z.object({
    ethereum: z.object({
      data: z.array(z.object({
        collateral_amount_usd: z.union([z.number(), z.string()]).nullish(),
        collateral_token: z.object({ symbol: z.string().optional() }).optional(),
      })).optional(),
    }).optional(),
  }).optional(),
});
type CurveMarketsPayload = z.output<typeof CurveMarketsPayloadSchema>;

interface YieldBasisMarketExposure {
  marketId: number;
  symbol: string;
  usd: number;
}

type YieldBasisReadOutcome =
  | { complete: true; markets: YieldBasisMarketExposure[]; warnings: LiveReserveWarning[] }
  | { complete: false; warnings: LiveReserveWarning[] };

interface YieldBasisMarketPosition {
  marketId: number;
  symbol: string;
  assetAddress: string;
  assetDecimals: number;
  assetAmount: bigint;
}

interface YieldBasisMarketWithdrawCandidate {
  marketId: number;
  symbol: string;
  assetAddress: string;
  assetDecimals: number;
  ltAddress: string;
  supply: bigint;
}

interface LlammaMarketDescriptor {
  marketId: number;
  collateralAddress: string;
  controllerAddress: string;
  ammAddress: string;
  symbol: string;
  minBand: number;
  maxBand: number;
  activeBand: number;
}

interface LlammaMarketExposure {
  marketId: number;
  symbol: string;
  collateralAddress: string;
  ammAddress: string;
  collateralUsd: number;
  softLiquidatedCrvUsdUsd: number;
  minBand: number;
  maxBand: number;
  bandCount: number;
}

/** Curve DAO crvUSD minted into the sreUSD LlamaLend market, split by what the market did with it. */
interface LendOperatorExposure {
  mintedCrvUsd: number;
  lentCrvUsd: number;
  /** Unborrowed crvUSD in the market. It is the coin itself, so it never enters the collateral mix. */
  idleCrvUsd: number;
  collateralUsd: number;
  /** Factory mint that the reviewed market does not explain, such as a newly added market. */
  unattributedCrvUsd: number;
}

type CrvUsdCollateralSource = "direct" | "yieldBasis" | "lendOperator";

interface CrvUsdCollateralBucketInput {
  source: CrvUsdCollateralSource;
  symbol?: string;
  usd: number;
  unknownWarning: (symbol: string) => string;
}

interface CrvUsdCollateralBucketSummary {
  slices: ReserveSlice[];
  warnings: LiveReserveWarning[];
  bucketCount: number;
  directActiveMarkets: number;
  yieldBasisActiveMarkets: number;
  directCollateralUsd: number;
  yieldBasisCollateralUsd: number;
  yieldBasisCollateralPct: number;
  lendOperatorCollateralUsd: number;
  unknownExposurePct: number;
}

interface CrvUsdMarketCounts {
  directMarketCount: number;
  yieldBasisMarketCount: number;
}

const ETHEREUM_CHAIN = "ethereum";
const ETHEREUM_RPC_URLS = [getPublicRpcUrl(ETHEREUM_CHAIN), getSecondaryFallbackRpcUrl(ETHEREUM_CHAIN)].filter(
  (url): url is string => typeof url === "string" && url.length > 0,
);
const CURVE_CONTROLLER_FACTORY = "0xC9332fdCB1C491Dcc683bAe86Fe3cb70360738BC";
// Band reads from every market share one page queue; 500 calls keeps each
// aggregate3 request near 225 KB, inside public RPC request-body limits.
const DIRECT_LLAMMA_MULTICALL_BATCH_SIZE = 500;
const CRVUSD_MULTICALL_PAGE_CONCURRENCY = 2;
const CRVUSD_MAX_LLAMMA_MARKETS = 256;
const CRVUSD_MAX_LLAMMA_BANDS_PER_MARKET = 2_048;
const CRVUSD_MAX_YIELD_BASIS_MARKETS = 256;
const YIELD_BASIS_FACTORY = "0x370a449febb9411c95bf897021377fe0b7d100c0";
const YIELD_BASIS_TIMEOUT_MS = 6_000;
const CRVUSD_TOKEN = "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e";
const LEND_MINTER_FACTORY = "0xd99391df68cdb38a89828a6d51f3976e3e76afff";
// Resupply sreUSD market: the only market the minter factory has funded. Its
// controller, AMM and collateral token are immutable for the vault.
const SREUSD_LEND_VAULT = "0xc32b0cf36e06c790a568667a17de80cba95a5aad";
const SREUSD_LEND_CONTROLLER = "0x4f79fe450a2baf833e8f50340bd230f5a3ecafe9";
const SREUSD_LEND_AMM = "0x437722a015eefb96a6a2a882f3b27caf3c2bc41c";
const SREUSD_TOKEN = "0x557ab1e003951a73c12d16f0fea8490e39c33c35";
const LEND_OPERATOR_ABI = parseAbi([
  "function markets(address) view returns (address)",
  "function debt_ceiling_residual(address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function mintedAmount() view returns (uint256)",
  "function total_debt() view returns (uint256)",
]);
const CURVE_CONTROLLER_FACTORY_ABI = parseAbi([
  "function n_collaterals() view returns (uint256)",
  "function collaterals(uint256) view returns (address)",
  "function controllers(uint256) view returns (address)",
  "function amms(uint256) view returns (address)",
]);
const CURVE_AMM_ABI = parseAbi([
  "function min_band() view returns (int256)",
  "function max_band() view returns (int256)",
  "function active_band() view returns (int256)",
  "function bands_x(int256) view returns (uint256)",
  "function bands_y(int256) view returns (uint256)",
]);
const YIELD_BASIS_FACTORY_ABI = parseAbi([
  "function market_count() view returns (uint256)",
  "function markets(uint256) view returns (address asset_token, address cryptopool, address amm, address lt, address price_oracle, address virtual_pool, address staker)",
]);
const YIELD_BASIS_LT_ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function preview_emergency_withdraw(uint256 shares) view returns (uint256,int256)",
]);
const ERC20_METADATA_ABI = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

function classifySymbol(symbol: string): { name: string; risk: ReserveSlice["risk"] } | null {
  const upper = symbol.toUpperCase();
  if (["WBTC", "CBBTC", "LBTC", "ZKBTC"].includes(upper)) {
    return { name: "Custodied BTC (ex: wBTC/cbBTC)", risk: getCanonicalReserveAssetRisk("WBTC") ?? "medium" };
  }
  if (upper === "TBTC") {
    return { name: "tBTC", risk: getCanonicalReserveAssetRisk("TBTC") ?? "medium" };
  }
  if (["WSTETH", "SFRXETH", "WEETH"].includes(upper)) {
    return { name: "wstETH / sfrxETH / weETH", risk: getCanonicalReserveAssetRisk(upper) ?? "low" };
  }
  if (upper === "ETH" || upper === "WETH") {
    return { name: "ETH", risk: CANONICAL_ETH_RESERVE_RISK };
  }
  // reUSD is itself mostly backed by crvUSD lending markets, so this collateral
  // stays an unlinked high-risk position instead of a dependency edge.
  if (upper === "SREUSD") {
    return { name: "sreUSD (Resupply savings, Curve lending market)", risk: "high" };
  }
  return null;
}

function normalizeAddress(address: string): string {
  return address.toLowerCase();
}

function crvUsdBucketSourceKey(name: string): string {
  const key = {
    "Custodied BTC (ex: wBTC/cbBTC)": "btc",
    tBTC: "tbtc",
    ETH: "eth",
    "wstETH / sfrxETH / weETH": "eth-lst",
    "sreUSD (Resupply savings, Curve lending market)": "sreusd",
    "Other / unmapped collateral markets": "unknown",
  }[name];
  return key ? `crvusd:${key}` : "crvusd:unknown";
}

function summarizeCrvUsdCollateralBuckets(
  entries: readonly CrvUsdCollateralBucketInput[],
): CrvUsdCollateralBucketSummary | null {
  const buckets = new Map<string, { usd: number; risk: ReserveSlice["risk"] }>();
  const warnings: LiveReserveWarning[] = [];
  let unknownUsd = 0;
  let directActiveMarkets = 0;
  let yieldBasisActiveMarkets = 0;
  let directCollateralUsd = 0;
  let yieldBasisCollateralUsd = 0;
  let lendOperatorCollateralUsd = 0;

  for (const entry of entries) {
    const { symbol, usd } = entry;
    if (!Number.isFinite(usd) || usd < 0 || typeof symbol !== "string" || !symbol.trim()) {
      throw new Error("crvusd-collateral-incomplete: every market requires a finite nonnegative value and collateral identity");
    }
    if (usd === 0) continue;

    if (entry.source === "direct") {
      directActiveMarkets++;
      directCollateralUsd += usd;
    } else if (entry.source === "lendOperator") {
      lendOperatorCollateralUsd += usd;
    } else {
      yieldBasisActiveMarkets++;
      yieldBasisCollateralUsd += usd;
    }

    const bucket = classifySymbol(symbol);
    if (!bucket) {
      warnings.push(reserveDegradedWarning("unknown-market", entry.unknownWarning(symbol)));
      unknownUsd += usd;
      continue;
    }

    const existing = buckets.get(bucket.name);
    if (existing) {
      existing.usd += usd;
      existing.risk = worseRisk(existing.risk, bucket.risk);
    } else {
      buckets.set(bucket.name, { usd, risk: bucket.risk });
    }
  }

  const total = Array.from(buckets.values()).reduce((acc, bucket) => acc + bucket.usd, 0);
  const totalWithUnknown = total + unknownUsd;
  if (totalWithUnknown <= 0) return null;

  if (unknownUsd > 0) {
    buckets.set("Other / unmapped collateral markets", {
      usd: unknownUsd,
      risk: "high",
    });
  }

  const slices = normalizeSlices(
    Array.from(buckets.entries()).map(([name, bucket]) => ({
      sourceKey: crvUsdBucketSourceKey(name),
      name,
      pct: (bucket.usd / totalWithUnknown) * 100,
      risk: bucket.risk,
    })),
  );

  return {
    slices,
    warnings,
    bucketCount: buckets.size,
    directActiveMarkets,
    yieldBasisActiveMarkets,
    directCollateralUsd,
    yieldBasisCollateralUsd,
    yieldBasisCollateralPct: (yieldBasisCollateralUsd / totalWithUnknown) * 100,
    lendOperatorCollateralUsd,
    unknownExposurePct: (unknownUsd / totalWithUnknown) * 100,
  };
}

function lendOperatorEntries(lendOperator: LendOperatorExposure): CrvUsdCollateralBucketInput[] {
  return [
    {
      source: "lendOperator",
      symbol: "sreUSD",
      usd: lendOperator.collateralUsd,
      unknownWarning: (symbol) => `Unmapped crvUSD lend operator collateral: ${symbol}`,
    },
    {
      source: "lendOperator",
      symbol: "unreviewed lend operator market",
      usd: lendOperator.unattributedCrvUsd,
      unknownWarning: () => "crvUSD minted by the Curve lend operator factory outside the reviewed sreUSD market",
    },
  ];
}

function buildCrvUsdResult(
  summary: CrvUsdCollateralBucketSummary,
  lendOperator: LendOperatorExposure,
  counts: CrvUsdMarketCounts,
  extraWarnings: readonly LiveReserveWarning[],
  metadata: LiveReserveSnapshotMetadata,
): AdapterResult {
  return {
    slices: summary.slices,
    warnings: [...summary.warnings, ...extraWarnings],
    metadata: {
      marketCount: counts.directMarketCount + counts.yieldBasisMarketCount,
      directMarketCount: counts.directMarketCount,
      yieldBasisMarketCount: counts.yieldBasisMarketCount,
      activeMarketCount: summary.directActiveMarkets + summary.yieldBasisActiveMarkets,
      directActiveMarketCount: summary.directActiveMarkets,
      yieldBasisActiveMarketCount: summary.yieldBasisActiveMarkets,
      bucketCount: summary.bucketCount,
      directCollateralUsd: summary.directCollateralUsd,
      yieldBasisCollateralUsd: summary.yieldBasisCollateralUsd,
      yieldBasisCollateralPct: summary.yieldBasisCollateralPct,
      lendOperatorCollateralUsd: summary.lendOperatorCollateralUsd,
      lendOperatorMintedCrvUsd: lendOperator.mintedCrvUsd,
      lendOperatorLentCrvUsd: lendOperator.lentCrvUsd,
      lendOperatorIdleCrvUsd: lendOperator.idleCrvUsd,
      unknownExposurePct: summary.unknownExposurePct,
      ...metadata,
    },
  };
}

async function readEthereumContract(
  address: string,
  abi: Abi,
  functionName: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<unknown> {
  const data = encodeFunctionData({
    abi,
    functionName,
  });
  const raw = await runAdapterIo(ctx, `crvusd-evm-call:${address}:${functionName}`, () =>
    fetchEvmCallHexAtBlock(ETHEREUM_CHAIN, address, data, ctx?.observedBlock?.number ?? "latest", {
      signal,
      timeoutMs: 12_000,
      chainRpcs: ctx?.chainRpcs,
      extraRpcUrls: ETHEREUM_RPC_URLS,
    }),
  );
  if (!raw) {
    throw new Error(`crvUSD Yield Basis read failed for ${functionName} on ${address}`);
  }
  return decodeFunctionResult({
    abi,
    functionName,
    data: raw,
  });
}

async function fetchCrvUsdMulticallResults(
  calls: readonly OnchainMulticall3Call[],
  label: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<Map<string, `0x${string}`>> {
  if (calls.length === 0) return new Map();

  const snapshot = await executeEvmObservationPlan({
    adapterKey: `crvUSD ${label}`,
    fields: calls.map((entry) => rawObservation({
      label: entry.label,
      contract: entry.contract,
      data: entry.data,
      allowFailure: entry.allowFailure,
    })),
    read: (planCalls) => fetchOnchainMulticall3({
      calls: planCalls,
      chain: ETHEREUM_CHAIN,
      signal,
      ctx,
      rpcUrl: ETHEREUM_RPC_URLS[0],
      fallbackRpcUrl: ETHEREUM_RPC_URLS[1],
      timeoutMs: 12_000,
    }),
  });
  return new Map(snapshot.rawByLabel);
}

function requireCrvUsdMulticallResult(
  results: ReadonlyMap<string, `0x${string}`>,
  label: string,
  groupLabel: string,
): `0x${string}` {
  const data = results.get(label);
  if (!data) {
    throw new Error(`crvUSD ${groupLabel} multicall missing result: ${label}`);
  }
  return data;
}

function validateOnchainMarketCount(raw: bigint, label: string, maxCount: number): number {
  const marketCount = Number(raw);
  if (!Number.isSafeInteger(marketCount) || marketCount < 0 || marketCount > maxCount) {
    throw new Error(`crvUSD ${label} invalid: ${String(raw)} (max ${maxCount})`);
  }
  return marketCount;
}

function validateLlammaBandCount(minBand: number, maxBand: number, marketId: number): number {
  const bandCount = maxBand - minBand + 1;
  if (!Number.isSafeInteger(bandCount) || bandCount < 1) {
    throw new Error(`crvUSD LLAMMA band range invalid for market ${marketId}: ${minBand}..${maxBand}`);
  }
  if (bandCount > CRVUSD_MAX_LLAMMA_BANDS_PER_MARKET) {
    throw new Error(
      `crvUSD LLAMMA band span exceeds operational cap for market ${marketId}: ` +
        `${bandCount} > ${CRVUSD_MAX_LLAMMA_BANDS_PER_MARKET}`,
    );
  }
  return bandCount;
}

async function fetchLlammaMarketDescriptors(
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<LlammaMarketDescriptor[]> {
  const countRaw = (await readEthereumContract(
    CURVE_CONTROLLER_FACTORY,
    CURVE_CONTROLLER_FACTORY_ABI,
    "n_collaterals",
    signal,
    ctx,
  )) as bigint;
  const marketCount = validateOnchainMarketCount(
    countRaw,
    "ControllerFactory n_collaterals",
    CRVUSD_MAX_LLAMMA_MARKETS,
  );
  if (marketCount === 0) return [];

  const marketIds = Array.from({ length: marketCount }, (_, marketId) => marketId);
  const factoryResults = await fetchCrvUsdMulticallResults(
    marketIds.flatMap((marketId): OnchainMulticall3Call[] => [
      {
        label: `${marketId}:collateral`,
        contract: CURVE_CONTROLLER_FACTORY,
        data: encodeFunctionData({
          abi: CURVE_CONTROLLER_FACTORY_ABI,
          functionName: "collaterals",
          args: [BigInt(marketId)],
        }),
      },
      {
        label: `${marketId}:controller`,
        contract: CURVE_CONTROLLER_FACTORY,
        data: encodeFunctionData({
          abi: CURVE_CONTROLLER_FACTORY_ABI,
          functionName: "controllers",
          args: [BigInt(marketId)],
        }),
      },
      {
        label: `${marketId}:amm`,
        contract: CURVE_CONTROLLER_FACTORY,
        data: encodeFunctionData({
          abi: CURVE_CONTROLLER_FACTORY_ABI,
          functionName: "amms",
          args: [BigInt(marketId)],
        }),
      },
    ]),
    "LLAMMA factory",
    signal,
    ctx,
  );

  const factoryDescriptors = marketIds.map((marketId) => ({
    marketId,
    collateralAddress: decodeFunctionResult({
      abi: CURVE_CONTROLLER_FACTORY_ABI,
      functionName: "collaterals",
      data: requireCrvUsdMulticallResult(factoryResults, `${marketId}:collateral`, "LLAMMA factory"),
    }) as string,
    controllerAddress: decodeFunctionResult({
      abi: CURVE_CONTROLLER_FACTORY_ABI,
      functionName: "controllers",
      data: requireCrvUsdMulticallResult(factoryResults, `${marketId}:controller`, "LLAMMA factory"),
    }) as string,
    ammAddress: decodeFunctionResult({
      abi: CURVE_CONTROLLER_FACTORY_ABI,
      functionName: "amms",
      data: requireCrvUsdMulticallResult(factoryResults, `${marketId}:amm`, "LLAMMA factory"),
    }) as string,
  }));

  const metadataResults = await fetchCrvUsdMulticallResults(
    factoryDescriptors.flatMap((market): OnchainMulticall3Call[] => [
      {
        label: `${market.marketId}:symbol`,
        contract: market.collateralAddress,
        data: encodeFunctionData({ abi: ERC20_METADATA_ABI, functionName: "symbol" }),
      },
      {
        label: `${market.marketId}:min_band`,
        contract: market.ammAddress,
        data: encodeFunctionData({ abi: CURVE_AMM_ABI, functionName: "min_band" }),
      },
      {
        label: `${market.marketId}:max_band`,
        contract: market.ammAddress,
        data: encodeFunctionData({ abi: CURVE_AMM_ABI, functionName: "max_band" }),
      },
      {
        label: `${market.marketId}:active_band`,
        contract: market.ammAddress,
        data: encodeFunctionData({ abi: CURVE_AMM_ABI, functionName: "active_band" }),
      },
    ]),
    "LLAMMA metadata",
    signal,
    ctx,
  );

  const descriptors = factoryDescriptors.map((market): LlammaMarketDescriptor | null => {
    throwIfAborted(signal);
    const symbolRaw = decodeFunctionResult({
      abi: ERC20_METADATA_ABI,
      functionName: "symbol",
      data: requireCrvUsdMulticallResult(metadataResults, `${market.marketId}:symbol`, "LLAMMA metadata"),
    });
    if (typeof symbolRaw !== "string") {
      throw new Error(`crvUSD LLAMMA symbol unreadable for market ${market.marketId}`);
    }
    const minBand = safeInt256ToNumber(
      decodeFunctionResult({
        abi: CURVE_AMM_ABI,
        functionName: "min_band",
        data: requireCrvUsdMulticallResult(metadataResults, `${market.marketId}:min_band`, "LLAMMA metadata"),
      }) as bigint,
      `crvUSD market ${market.marketId} min_band`,
    );
    const maxBand = safeInt256ToNumber(
      decodeFunctionResult({
        abi: CURVE_AMM_ABI,
        functionName: "max_band",
        data: requireCrvUsdMulticallResult(metadataResults, `${market.marketId}:max_band`, "LLAMMA metadata"),
      }) as bigint,
      `crvUSD market ${market.marketId} max_band`,
    );
    const activeBand = safeInt256ToNumber(
      decodeFunctionResult({
        abi: CURVE_AMM_ABI,
        functionName: "active_band",
        data: requireCrvUsdMulticallResult(metadataResults, `${market.marketId}:active_band`, "LLAMMA metadata"),
      }) as bigint,
      `crvUSD market ${market.marketId} active_band`,
    );
    if (maxBand < minBand) return null;
    validateLlammaBandCount(minBand, maxBand, market.marketId);
    return {
      ...market,
      symbol: symbolRaw,
      minBand,
      maxBand,
      activeBand,
    };
  });

  return descriptors.filter((descriptor): descriptor is LlammaMarketDescriptor => descriptor != null);
}

/**
 * LLAMMA bands are single-sided away from the active band: `deposit_range`
 * only fills bands above `active_band` whose `bands_x` is zero, and every
 * exchange rewrites the crossed bands as pure crvUSD (x) below the new active
 * band or pure collateral (y) above it. Collateral therefore lives only in
 * [max(min_band, active_band), max_band] and crvUSD only in
 * [min_band, min(max_band, active_band)]; the opposite axis is exactly zero.
 */
function llammaBandCalls(market: LlammaMarketDescriptor, signal: AbortSignal): OnchainMulticall3Call[] {
  const calls: OnchainMulticall3Call[] = [];
  for (let band = Math.max(market.minBand, market.activeBand); band <= market.maxBand; band += 1) {
    throwIfAborted(signal);
    calls.push({
      label: `${market.marketId}:y:${band}`,
      contract: market.ammAddress,
      data: encodeFunctionData({ abi: CURVE_AMM_ABI, functionName: "bands_y", args: [BigInt(band)] }),
    });
  }
  for (let band = market.minBand; band <= Math.min(market.maxBand, market.activeBand); band += 1) {
    throwIfAborted(signal);
    calls.push({
      label: `${market.marketId}:x:${band}`,
      contract: market.ammAddress,
      data: encodeFunctionData({ abi: CURVE_AMM_ABI, functionName: "bands_x", args: [BigInt(band)] }),
    });
  }
  return calls;
}

async function fetchLlammaBandTotals(
  descriptors: readonly LlammaMarketDescriptor[],
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<Map<number, { y: bigint; x: bigint }>> {
  const calls = descriptors.flatMap((market) => llammaBandCalls(market, signal));
  const pages: OnchainMulticall3Call[][] = [];
  for (let start = 0; start < calls.length; start += DIRECT_LLAMMA_MULTICALL_BATCH_SIZE) {
    pages.push(calls.slice(start, start + DIRECT_LLAMMA_MULTICALL_BATCH_SIZE));
  }
  const pageResults = await mapWithConcurrency(pages, CRVUSD_MULTICALL_PAGE_CONCURRENCY, (page, index) =>
    fetchCrvUsdMulticallResults(page, `LLAMMA bands page ${index + 1}/${pages.length}`, signal, ctx),
  );

  const totals = new Map(descriptors.map((market) => [market.marketId, { y: 0n, x: 0n }]));
  for (const results of pageResults) {
    for (const [label, returnData] of results) {
      const [marketId, axis] = label.split(":");
      const marketTotals = totals.get(Number(marketId));
      if (!marketTotals) {
        throw new Error(`crvUSD LLAMMA band call returned unknown market: ${label}`);
      }
      if (axis === "y") {
        marketTotals.y += decodeFunctionResult({
          abi: CURVE_AMM_ABI,
          functionName: "bands_y",
          data: returnData,
        }) as bigint;
      } else if (axis === "x") {
        marketTotals.x += decodeFunctionResult({
          abi: CURVE_AMM_ABI,
          functionName: "bands_x",
          data: returnData,
        }) as bigint;
      } else {
        throw new Error(`crvUSD LLAMMA band call returned invalid axis: ${label}`);
      }
    }
  }
  return totals;
}

async function fetchLlammaMarketExposures(signal: AbortSignal, ctx: AdapterContext | undefined, warnings: LiveReserveWarning[]): Promise<LlammaMarketExposure[]> {
  const descriptors = await fetchLlammaMarketDescriptors(signal, ctx);
  if (descriptors.length === 0) return [];

  const [{ prices: priceMap, warnings: priceWarnings }, bandTotals] = await Promise.all([
    fetchDefiLlamaPrices(
      Array.from(
        new Map(
          descriptors.map((market) => [
            normalizeAddress(market.collateralAddress),
            {
              key: normalizeAddress(market.collateralAddress),
              chain: ETHEREUM_CHAIN,
              address: market.collateralAddress,
            },
          ]),
        ).values(),
      ),
      signal,
      ctx,
    ),
    fetchLlammaBandTotals(descriptors, signal, ctx),
  ]);
  warnings.push(...priceWarnings);

  return descriptors.map((market) => {
    const totals = bandTotals.get(market.marketId);
    if (!totals) {
      throw new Error(`crvUSD LLAMMA band totals missing for market ${market.marketId}`);
    }
    const price = priceMap.get(normalizeAddress(market.collateralAddress));
    if (price == null) {
      throw new Error(`crvUSD LLAMMA missing DefiLlama price for market ${market.marketId} (${market.symbol})`);
    }
    return {
      marketId: market.marketId,
      symbol: market.symbol,
      collateralAddress: market.collateralAddress,
      ammAddress: market.ammAddress,
      // Curve LLAMMA `bands_y` is normalized to 18 decimals by the AMM.
      collateralUsd: valueUsdFromBigIntPrice(totals.y, 18, price),
      softLiquidatedCrvUsdUsd: valueUsdFromBigIntPrice(totals.x, 18, 1),
      minBand: market.minBand,
      maxBand: market.maxBand,
      bandCount: market.maxBand - market.minBand + 1,
    };
  });
}

/**
 * The Curve DAO also mints crvUSD through CurveLendMinterFactory operators. The
 * operator deposits it into a LlamaLend vault, where part is lent against sreUSD
 * and the rest waits in the controller. Only the lent part has collateral.
 */
async function fetchLendOperatorExposure(
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  warnings: LiveReserveWarning[],
): Promise<LendOperatorExposure> {
  type LendRead = [label: string, contract: string, functionName: "markets" | "debt_ceiling_residual" | "balanceOf" | "totalSupply" | "mintedAmount" | "total_debt", arg?: string];
  const read = async (reads: readonly LendRead[]) => {
    const results = await fetchCrvUsdMulticallResults(
      reads.map(([label, contract, functionName, arg]) => ({
        label,
        contract,
        data: encodeFunctionData({ abi: LEND_OPERATOR_ABI as Abi, functionName, args: arg ? [arg] : [] }),
      })),
      "lend operator",
      signal,
      ctx,
    );
    return (label: string) => BigInt(requireCrvUsdMulticallResult(results, label, "lend operator"));
  };

  const factory = await read([
    ["operator", LEND_MINTER_FACTORY, "markets", SREUSD_LEND_VAULT],
    ["factoryMinted", CURVE_CONTROLLER_FACTORY, "debt_ceiling_residual", LEND_MINTER_FACTORY],
    ["factoryBalance", CRVUSD_TOKEN, "balanceOf", LEND_MINTER_FACTORY],
  ]);
  const operator = `0x${factory("operator").toString(16).padStart(40, "0")}`;
  if (factory("operator") === 0n) throw new Error("crvUSD lend operator is not registered for the sreUSD market");

  const [market, { prices, warnings: priceWarnings }] = await Promise.all([
    read([
      ["minted", operator, "mintedAmount"],
      ["shares", SREUSD_LEND_VAULT, "balanceOf", operator],
      ["vaultShares", SREUSD_LEND_VAULT, "totalSupply"],
      ["debt", SREUSD_LEND_CONTROLLER, "total_debt"],
      ["cash", CRVUSD_TOKEN, "balanceOf", SREUSD_LEND_CONTROLLER],
      ["collateral", SREUSD_TOKEN, "balanceOf", SREUSD_LEND_AMM],
    ]),
    fetchDefiLlamaPrices([{ key: SREUSD_TOKEN, chain: ETHEREUM_CHAIN, address: SREUSD_TOKEN }], signal, ctx),
  ]);
  warnings.push(...priceWarnings);
  const price = prices.get(SREUSD_TOKEN);
  if (price == null) throw new Error("crvUSD lend operator missing DefiLlama price for sreUSD");
  const unattributed = factory("factoryMinted") - factory("factoryBalance") - market("minted");
  if (unattributed < 0n || market("vaultShares") === 0n) {
    throw new Error("crvUSD lend operator accounting is inconsistent with the factory mint");
  }
  // Other lenders share the vault, so each leg counts only the operator's share.
  const operatorPart = (amount: bigint) => amount * market("shares") / market("vaultShares");
  return {
    mintedCrvUsd: valueUsdFromBigIntPrice(market("minted"), 18, 1),
    lentCrvUsd: valueUsdFromBigIntPrice(operatorPart(market("debt")), 18, 1),
    idleCrvUsd: valueUsdFromBigIntPrice(operatorPart(market("cash")), 18, 1),
    collateralUsd: valueUsdFromBigIntPrice(operatorPart(market("collateral")), 18, price),
    unattributedCrvUsd: valueUsdFromBigIntPrice(unattributed, 18, 1),
  };
}

async function fetchYieldBasisMarketPositions(
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<YieldBasisMarketPosition[]> {
  const marketCountRaw = (await readEthereumContract(
    YIELD_BASIS_FACTORY,
    YIELD_BASIS_FACTORY_ABI,
    "market_count",
    signal,
    ctx,
  )) as bigint;
  const marketCount = validateOnchainMarketCount(
    marketCountRaw,
    "Yield Basis market_count",
    CRVUSD_MAX_YIELD_BASIS_MARKETS,
  );
  if (marketCount === 0) return [];

  const marketIds = Array.from({ length: marketCount }, (_, marketId) => marketId);
  const marketResults = await fetchCrvUsdMulticallResults(
    marketIds.map((marketId) => ({
      label: `${marketId}:market`,
      contract: YIELD_BASIS_FACTORY,
      data: encodeFunctionData({ abi: YIELD_BASIS_FACTORY_ABI, functionName: "markets", args: [BigInt(marketId)] }),
    })),
    "Yield Basis markets",
    signal,
    ctx,
  );

  const marketContracts = marketIds.map((marketId) => {
    const market = decodeFunctionResult({
      abi: YIELD_BASIS_FACTORY_ABI,
      functionName: "markets",
      data: requireCrvUsdMulticallResult(marketResults, `${marketId}:market`, "Yield Basis markets"),
    }) as readonly [string, string, string, string, string, string, string];
    return {
      marketId,
      assetAddress: market[0],
      ltAddress: market[3],
    };
  });

  const metadataResults = await fetchCrvUsdMulticallResults(
    marketContracts.flatMap((market): OnchainMulticall3Call[] => [
      {
        label: `${market.marketId}:symbol`,
        contract: market.assetAddress,
        data: encodeFunctionData({ abi: ERC20_METADATA_ABI, functionName: "symbol" }),
      },
      {
        label: `${market.marketId}:decimals`,
        contract: market.assetAddress,
        data: encodeFunctionData({ abi: ERC20_METADATA_ABI, functionName: "decimals" }),
      },
      {
        label: `${market.marketId}:totalSupply`,
        contract: market.ltAddress,
        data: encodeFunctionData({ abi: YIELD_BASIS_LT_ABI, functionName: "totalSupply" }),
      },
    ]),
    "Yield Basis metadata",
    signal,
    ctx,
  );

  const withdrawCandidates = marketContracts
    .map((market): YieldBasisMarketWithdrawCandidate | null => {
      throwIfAborted(signal);
      const symbolRaw = decodeFunctionResult({
        abi: ERC20_METADATA_ABI,
        functionName: "symbol",
        data: requireCrvUsdMulticallResult(metadataResults, `${market.marketId}:symbol`, "Yield Basis metadata"),
      });
      if (typeof symbolRaw !== "string") {
        throw new Error(`crvUSD Yield Basis symbol unreadable for market ${market.marketId}`);
      }

      const assetDecimals = validateDecimals(
        decodeFunctionResult({
          abi: ERC20_METADATA_ABI,
          functionName: "decimals",
          data: requireCrvUsdMulticallResult(metadataResults, `${market.marketId}:decimals`, "Yield Basis metadata"),
        }),
        `crvUSD Yield Basis decimals for market ${market.marketId}`,
      );

      const supply = decodeFunctionResult({
        abi: YIELD_BASIS_LT_ABI,
        functionName: "totalSupply",
        data: requireCrvUsdMulticallResult(metadataResults, `${market.marketId}:totalSupply`, "Yield Basis metadata"),
      }) as bigint;
      if (supply <= 0n) return null;

      return {
        marketId: market.marketId,
        symbol: symbolRaw,
        assetAddress: market.assetAddress,
        assetDecimals,
        ltAddress: market.ltAddress,
        supply,
      };
    })
    .filter((market): market is YieldBasisMarketWithdrawCandidate => market != null);

  // Newer YB markets can revert on preview_withdraw(totalSupply); preview_emergency_withdraw
  // still exposes the full-market external asset balance without relying on that swap path.
  const withdrawResults = await fetchCrvUsdMulticallResults(
    withdrawCandidates.map((market) => ({
      label: `${market.marketId}:preview_emergency_withdraw`,
      contract: market.ltAddress,
      data: encodeFunctionData({
        abi: YIELD_BASIS_LT_ABI,
        functionName: "preview_emergency_withdraw",
        args: [market.supply],
      }),
    })),
    "Yield Basis withdraw previews",
    signal,
    ctx,
  );

  return withdrawCandidates.flatMap((market): YieldBasisMarketPosition[] => {
    const [assetAmount] = decodeFunctionResult({
      abi: YIELD_BASIS_LT_ABI,
      functionName: "preview_emergency_withdraw",
      data: requireCrvUsdMulticallResult(
        withdrawResults,
        `${market.marketId}:preview_emergency_withdraw`,
        "Yield Basis withdraw previews",
      ),
    }) as readonly [bigint, bigint];
    if (assetAmount <= 0n) return [];

    return [{
      marketId: market.marketId,
      symbol: market.symbol,
      assetAddress: market.assetAddress,
      assetDecimals: market.assetDecimals,
      assetAmount,
    }];
  });
}

async function fetchYieldBasisMarketExposures(
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  warnings: LiveReserveWarning[],
): Promise<YieldBasisMarketExposure[]> {
  const positions = await fetchYieldBasisMarketPositions(signal, ctx);
  if (positions.length === 0) return [];

  const { prices: priceMap, warnings: priceWarnings } = await fetchDefiLlamaPrices(
    Array.from(
      new Map(
        positions.map((position) => [
          normalizeAddress(position.assetAddress),
          {
            key: normalizeAddress(position.assetAddress),
            chain: ETHEREUM_CHAIN,
            address: position.assetAddress,
          },
        ]),
      ).values(),
    ),
    signal,
    ctx,
  );
  warnings.push(...priceWarnings);

  return positions.map((position) => {
    const price = priceMap.get(normalizeAddress(position.assetAddress));
    if (price == null) {
      throw new Error(
        `crvUSD Yield Basis missing DefiLlama price for market ${position.marketId} (${position.symbol})`,
      );
    }
    return {
      marketId: position.marketId,
      symbol: position.symbol,
      usd: valueUsdFromBigIntPrice(position.assetAmount, position.assetDecimals, price),
    };
  });
}

async function fetchYieldBasisOutcome(
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<YieldBasisReadOutcome> {
  const timeout = createTimeoutSignal({
    timeoutMs: YIELD_BASIS_TIMEOUT_MS,
    timeoutReason: new Error("crvUSD Yield Basis leg timed out"),
    parentSignal: signal,
  });

  try {
    const warnings: LiveReserveWarning[] = [];
    const markets = await fetchYieldBasisMarketExposures(timeout.signal, ctx, warnings);
    return { complete: true, markets, warnings };
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    const message = toErrorMessage(error);
    return {
      complete: false,
      warnings: [
        reserveFatalWarning(
          "yield-basis-incomplete",
          `crvUSD Yield Basis collateral leg unavailable; whole-book replacement withheld. ${message}`,
        ),
      ],
    };
  } finally {
    timeout.dispose();
  }
}

export function adaptCrvUsd(
  payload: CurveMarketsPayload,
  yieldBasis: YieldBasisReadOutcome,
  lendOperator: LendOperatorExposure,
  extraWarnings: LiveReserveWarning[] = [],
): AdapterResult {
  const markets = payload?.chains?.ethereum?.data;
  if (!yieldBasis.complete) return {
    slices: [], warnings: [...extraWarnings, ...yieldBasis.warnings],
    metadata: { details: Array.isArray(markets) ? { measuredDirectCollateralUsd: markets.reduce((total, market) =>
      typeof market?.collateral_amount_usd === "number" && Number.isFinite(market.collateral_amount_usd)
        && market.collateral_amount_usd >= 0 ? total + market.collateral_amount_usd : total, 0) } : {} },
  };
  const yieldBasisMarkets = yieldBasis.markets;
  extraWarnings = [...extraWarnings, ...yieldBasis.warnings];
  if (!Array.isArray(markets)) {
    return { slices: [], warnings: [reserveFatalWarning("curve-markets-incomplete", "Curve market census unavailable; whole-book replacement withheld")] };
  }
  const incompleteMarkets = markets.filter((market) =>
    typeof market?.collateral_token?.symbol !== "string" || !market.collateral_token.symbol.trim()
    || typeof market?.collateral_amount_usd !== "number"
    || !Number.isFinite(market.collateral_amount_usd) || market.collateral_amount_usd < 0
  );
  if (incompleteMarkets.length > 0) {
    return {
      slices: [],
      warnings: [reserveFatalWarning("curve-markets-incomplete", `${incompleteMarkets.length} Curve markets lack a nonnegative amount or collateral identity; whole-book replacement withheld`)],
      metadata: { details: { measuredDirectCollateralUsd: markets.reduce((total, market) =>
        typeof market?.collateral_amount_usd === "number" && Number.isFinite(market.collateral_amount_usd)
          && market.collateral_amount_usd >= 0 ? total + market.collateral_amount_usd : total, 0) } },
    };
  }
  const summary = summarizeCrvUsdCollateralBuckets([
    ...markets.map((market) => ({
      source: "direct" as const,
      symbol: market.collateral_token?.symbol,
      // The completeness gate above guarantees a number; NaN keeps the bucket
      // summarizer fail-closed if that invariant ever breaks.
      usd: typeof market.collateral_amount_usd === "number" ? market.collateral_amount_usd : NaN,
      unknownWarning: (symbol: string) => `Unmapped crvUSD collateral market: ${symbol}`,
    })),
    ...yieldBasisMarkets.map((market) => ({
      source: "yieldBasis" as const,
      symbol: market.symbol,
      usd: market.usd,
      unknownWarning: (symbol: string) => `Unmapped crvUSD Yield Basis collateral market: ${symbol}`,
    })),
    ...lendOperatorEntries(lendOperator),
  ]);
  if (!summary) return { slices: [], warnings: extraWarnings };

  return buildCrvUsdResult(
    summary,
    lendOperator,
    {
      directMarketCount: markets.length,
      yieldBasisMarketCount: yieldBasisMarkets.length,
    },
    extraWarnings,
    unverifiedFreshnessMetadata(
      "curve-market-api + yield-basis-onchain",
      "Curve market payload does not expose a trustworthy source timestamp even though the Yield Basis leg is current-state on-chain",
    ),
  );
}

export function adaptCrvUsdOnchain(
  llammaMarkets: readonly LlammaMarketExposure[],
  yieldBasis: YieldBasisReadOutcome,
  lendOperator: LendOperatorExposure,
  extraWarnings: LiveReserveWarning[] = [],
): AdapterResult {
  if (!yieldBasis.complete) return {
    slices: [], warnings: [...extraWarnings, ...yieldBasis.warnings],
    metadata: { details: { measuredDirectCollateralUsd: llammaMarkets.reduce((total, market) => total + market.collateralUsd, 0) } },
  };
  const yieldBasisMarkets = yieldBasis.markets;
  extraWarnings = [...extraWarnings, ...yieldBasis.warnings];
  let softLiquidatedCrvUsdUsd = 0;
  let bandReadCount = 0;

  for (const market of llammaMarkets) {
    softLiquidatedCrvUsdUsd += market.softLiquidatedCrvUsdUsd;
    bandReadCount += market.bandCount;
  }
  const summary = summarizeCrvUsdCollateralBuckets([
    ...llammaMarkets.map((market) => ({
      source: "direct" as const,
      symbol: market.symbol,
      usd: market.collateralUsd,
      unknownWarning: (symbol: string) => `Unmapped crvUSD LLAMMA collateral market: ${symbol}`,
    })),
    ...yieldBasisMarkets.map((market) => ({
      source: "yieldBasis" as const,
      symbol: market.symbol,
      usd: market.usd,
      unknownWarning: (symbol: string) => `Unmapped crvUSD Yield Basis collateral market: ${symbol}`,
    })),
    ...lendOperatorEntries(lendOperator),
  ]);
  if (!summary) return { slices: [], warnings: [] };

  return buildCrvUsdResult(
    summary,
    lendOperator,
    {
      directMarketCount: llammaMarkets.length,
      yieldBasisMarketCount: yieldBasisMarkets.length,
    },
    extraWarnings,
    {
      softLiquidatedCrvUsdUsd,
      bandReadCount,
      ...notApplicableFreshnessMetadata({
        proofKind: "curve-llamma-direct-onchain",
        directSource: "Curve ControllerFactory + LLAMMA band balances",
        yieldBasisSource: "Yield Basis factory + LT preview emergency withdrawal",
        lendOperatorSource: "CurveLendOperator mint, vault share, controller debt and AMM collateral",
      }),
    },
  );
}

export const fetchCrvUsdReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const plan = await pinnedBlockPlan({
    chain: ETHEREUM_CHAIN, signal, ctx,
    rpcUrl: ETHEREUM_RPC_URLS[0], fallbackRpcUrl: ETHEREUM_RPC_URLS[1],
  });
  ctx = plan.ctx;
  if (config.inputs.primary.kind === "onchain-evm") {
    requireOnchainInput(config.inputs.primary, "crvusd");
    const warnings: LiveReserveWarning[] = [];
    const [llammaMarkets, yieldBasis, lendOperator] = await Promise.all([
      fetchLlammaMarketExposures(signal, ctx, warnings),
      fetchYieldBasisOutcome(signal, ctx),
      fetchLendOperatorExposure(signal, ctx, warnings),
    ]);
    const result = adaptCrvUsdOnchain(llammaMarkets, yieldBasis, lendOperator, warnings);
    return { ...result, metadata: { ...result.metadata, observedBlock: plan.observedBlock } };
  }

  const input = requireJsonInput(config.inputs.primary, "crvusd");
  const warnings: LiveReserveWarning[] = [];
  const [rawPayload, yieldBasis, lendOperator] = await Promise.all([
    fetchJsonWithRetry<unknown>(input.url, signal, 12_000, ctx),
    fetchYieldBasisOutcome(signal, ctx),
    fetchLendOperatorExposure(signal, ctx, warnings),
  ]);
  const parsedPayload = CurveMarketsPayloadSchema.safeParse(rawPayload);
  if (!parsedPayload.success) {
    const issue = parsedPayload.error.issues[0];
    throw new Error(
      `crvusd Curve markets payload failed schema validation at ${issue?.path.join(".") || "root"}: ${issue?.message}`,
    );
  }
  const result = adaptCrvUsd(parsedPayload.data, yieldBasis, lendOperator, warnings);
  return { ...result, metadata: { ...result.metadata, observedBlock: plan.observedBlock } };
};
