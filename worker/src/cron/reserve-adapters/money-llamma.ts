import { mapWithConcurrency } from "../../lib/concurrency";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem/utils";
import type { ReserveSlice } from "@shared/types/reserves";
import { getCanonicalReserveAssetRisk } from "@shared/lib/reserve-asset-risk";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import { getPublicRpcUrl, getSecondaryFallbackRpcUrl } from "../../lib/public-rpc-registry";
import { throwIfAborted } from "../../lib/abort";
import { createAdapterIoLimiter } from "../../lib/reserve-observation/concurrency";
import { executeEvmObservationPlan, pinnedBlockPlan, rawObservation } from "../../lib/reserve-observation/evm-observation-plan";
import type { AdapterFn, AdapterContext, AdapterResult } from "./types";
import {
  fetchDefiLlamaPrices,
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveDegradedWarning,
  reserveInfoWarning,
  slicesFromValues,
  valueUsdFromBigIntPrice,
} from "./helpers";
import type { OnchainMulticall3Call } from "./helpers";
import { safeInt256ToNumber, validateDecimals, worseRisk } from "./slice-math";

const ADAPTER_KEY = "money-llamma";

// defi.money is a Curve crvUSD fork: the main controller enumerates LLAMMA
// MarketOperator contracts, each holding collateral in Curve-style bands
// (bands_x = MONEY from soft liquidations, bands_y = collateral, both scaled
// to 18 decimals) against MONEY debt. Same address on all three chains.
// defidotmoney/dfm-contracts `contracts/cdp/AMM.vy` keeps crvUSD's band
// invariant: `deposit_range` only fills bands above `active_band` whose
// `bands_x` is zero, and `_exchange` rewrites every crossed band as pure MONEY
// (x) below the new active band or pure collateral (y) above it. Collateral
// therefore lives only in [max(min_band, active_band), max_band] and MONEY
// only in [min_band, min(max_band, active_band)]; the other axis is zero.
const MONEY_CONTROLLER = "0x1337F001E280420EcCe9E7B934Fa07D67fdb62CD";
const MONEY_TOKEN = "0x69420f9E38a4e60a62224C489be4BF7a94402496";
const CHAIN_LEGS = ["arbitrum", "base", "optimism"] as const;
const MONEY_MAX_BAND_PAGES_PER_CHAIN = 8;
const MONEY_MAX_MARKETS_PER_CHAIN = 256;
const MONEY_MAX_BANDS_PER_MARKET = 2_048;
// Per-page Multicall3 size for the band census. Measured 2026-09-11 against the
// configured RPCs: a 2 000-call aggregate3 page (≈640 KB response, the largest
// size every endpoint accepted) completes in 0.2–0.5 s, while 4 000-call pages
// are rejected by the publicnode fallbacks ("Request body size limit
// reached"). Band calls from every market on a chain share one page queue.
const LLAMMA_MULTICALL_BATCH_SIZE = 2_000;
// Leaves the fallback RPC room inside the 20 s adapter attempt.
const MONEY_MULTICALL_TIMEOUT_MS = 12_000;
const MONEY_PAR_DEVIATION_INFO_PCT = 1;

const MONEY_CONTROLLER_ABI = parseAbi([
  "function get_market_count() view returns (uint256)",
  "function get_all_markets() view returns (address[])",
]);
const MONEY_MARKET_OPERATOR_ABI = parseAbi([
  "function COLLATERAL_TOKEN() view returns (address)",
  "function AMM() view returns (address)",
  "function total_debt() view returns (uint256)",
]);
const MONEY_LLAMMA_ABI = parseAbi([
  "function min_band() view returns (int256)",
  "function max_band() view returns (int256)",
  "function active_band() view returns (int256)",
  "function bands_x(int256) view returns (uint256)",
  "function bands_y(int256) view returns (uint256)",
]);
const MONEY_PEG_KEEPER_ABI = parseAbi([
  "function peg_keeper_regulator() view returns (address)",
  "function get_peg_keepers_with_debt_ceilings() view returns (address[] pegKeepers, uint256[] debtCeilings)",
  "function POOL() view returns (address)",
  "function debt() view returns (uint256)",
]);
const MONEY_CURVE_POOL_ABI = parseAbi([
  "function coins(uint256) view returns (address)",
  "function get_balances() view returns (uint256[])",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);
const MONEY_ERC20_METADATA_ABI = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
]);

// Reviewed slice identities. WBTC/WETH/wstETH join the canonical reserve
// taxonomy; every other accepted collateral is measured and priced under a
// per-symbol "other" bucket. Only the symbols below match reviewed sidecar rows;
// any other symbol is a new, unreviewed collateral and counts as unknown exposure.
const REVIEWED_OTHER_COLLATERAL_SYMBOLS: ReadonlySet<string> = new Set([
  "AERO", "ARB", "CBBTC", "CBETH", "GMX", "OP", "PENDLE", "RDNT", "VELO",
]);

// Reviewed coins paired with MONEY in the PegKeepers' Curve pools.
const FRAX = { symbol: "FRAX", coinId: "frax-frax", decimals: 18 };
const DAI = { symbol: "DAI", coinId: "dai-makerdao", decimals: 18 };
const CRVUSD = { symbol: "crvUSD", coinId: "crvusd-curve", decimals: 18 };
const USDC = { symbol: "USDC", coinId: "usdc-circle", decimals: 6 };
const USDT = { symbol: "USDT", coinId: "usdt-tether", decimals: 6 };
const PEG_KEEPER_POOL_COINS: Readonly<Record<string, typeof FRAX>> = {
  "0x17fc002b466eec40dae837fc4be5c67993ddbd6f": FRAX,
  "0x2e3d870790dc77a83dd1d18184acc7439a53f475": FRAX,
  "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1": DAI,
  "0x50c5725949a6f0c72e6c4a641f24049a917db0cb": DAI,
  "0x498bf2b1e120fed3ad3d42ea2165e9b73f99c1e5": CRVUSD,
  "0xc52d7f23a2e460248db6ee192cb23dd12bddcbf6": CRVUSD,
  "0x417ac0e078398c154edfadd9ef675d30be60af93": CRVUSD,
  "0xaf88d065e77c8cc2239327c5edb3a432268e5831": USDC,
  "0x0b2c639c533813f4aa9d7837caf62653d097ff85": USDC,
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": USDC,
  "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca": USDC, // USDbC
  "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9": USDT,
  "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58": USDT,
};

function classifyCollateral(symbol: string): {
  name: string; sourceKey: string; risk: ReserveSlice["risk"]; unreviewed?: true;
} {
  const upper = symbol.toUpperCase();
  if (upper === "WBTC") {
    return { name: "Custodied BTC (WBTC)", sourceKey: `${ADAPTER_KEY}:wbtc`, risk: getCanonicalReserveAssetRisk("WBTC") ?? "medium" };
  }
  if (upper === "WETH" || upper === "ETH") {
    return { name: "ETH", sourceKey: `${ADAPTER_KEY}:weth`, risk: getCanonicalReserveAssetRisk("ETH") ?? "very-low" };
  }
  if (upper === "WSTETH") {
    return { name: "wstETH", sourceKey: `${ADAPTER_KEY}:wsteth`, risk: getCanonicalReserveAssetRisk("WSTETH") ?? "low" };
  }
  return {
    name: `Other LLAMMA collateral (${upper})`,
    sourceKey: `${ADAPTER_KEY}:other-${upper.toLowerCase()}`,
    risk: "high",
    ...(REVIEWED_OTHER_COLLATERAL_SYMBOLS.has(upper) ? {} : { unreviewed: true as const }),
  };
}

interface ChainLeg {
  chain: (typeof CHAIN_LEGS)[number];
  rpcUrl?: string;
  fallbackRpcUrl?: string;
}

const CHAIN_LEG_PLANS: readonly ChainLeg[] = CHAIN_LEGS.map((chain) => ({
  chain,
  rpcUrl: getPublicRpcUrl(chain),
  fallbackRpcUrl: getSecondaryFallbackRpcUrl(chain),
}));

interface MarketDescriptor {
  marketId: number;
  operator: string;
  collateralAddress: string;
  ammAddress: string;
  symbol: string;
  decimals: number;
  debtTokens: number;
  minBand: number;
  maxBand: number;
  activeBand: number;
}

interface MarketExposure extends MarketDescriptor {
  collateralUsd: number;
  softLiquidatedMoneyTokens: number;
  bandCount: number;
}

interface PegKeeperPosition {
  coinAddress: string;
  /** The PegKeeper's own share of the pool's other coin and of its MONEY. */
  coinRaw: bigint;
  moneyTokens: number;
  debtTokens: number;
}

interface ChainCensus {
  chain: (typeof CHAIN_LEGS)[number];
  pegKeepers: (PegKeeperPosition & { usd: number })[];
  block: { number: number; timestamp: number };
  markets: MarketExposure[];
  supplyTokens: number;
}

interface PricedMarketInput {
  descriptor: Omit<MarketDescriptor, "collateralUsd" | "softLiquidatedMoneyTokens" | "bandCount">;
  bandsY: bigint;
  bandsX: bigint;
}

function normalizeAddress(address: string): string {
  return address.toLowerCase();
}

async function fetchChainMulticall(
  chain: (typeof CHAIN_LEGS)[number],
  calls: readonly OnchainMulticall3Call[],
  label: string,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  leg: ChainLeg,
): Promise<Map<string, `0x${string}`>> {
  if (calls.length === 0) return new Map();
  const snapshot = await executeEvmObservationPlan({
    adapterKey: `${ADAPTER_KEY} ${label} on ${chain}`,
    fields: calls.map((entry) =>
      rawObservation({ label: entry.label, contract: entry.contract, data: entry.data, allowFailure: entry.allowFailure }),
    ),
    read: (planCalls) =>
      fetchOnchainMulticall3({
        calls: planCalls,
        chain,
        signal,
        ctx,
        rpcUrl: leg.rpcUrl,
        fallbackRpcUrl: leg.fallbackRpcUrl,
        timeoutMs: MONEY_MULTICALL_TIMEOUT_MS,
        multicallBatchSize: LLAMMA_MULTICALL_BATCH_SIZE,
      }),
  });
  return new Map(snapshot.rawByLabel);
}

function requireResult(results: ReadonlyMap<string, `0x${string}`>, label: string, context: string): `0x${string}` {
  const data = results.get(label);
  if (!data) {
    throw new Error(`${ADAPTER_KEY}: ${context} multicall missing result: ${label}`);
  }
  return data;
}

/**
 * PegKeepers mint MONEY into Curve pools paired with another stablecoin. Their
 * share of that coin backs the minted MONEY other people hold; the MONEY in the
 * same share still belongs to the protocol.
 */
async function fetchPegKeeperPositions(
  leg: ChainLeg,
  regulator: string,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<PegKeeperPosition[]> {
  const readAll = (calls: readonly OnchainMulticall3Call[]) =>
    fetchChainMulticall(leg.chain, calls, "peg-keepers", signal, ctx, leg);
  const roster = await readAll([{
    label: "roster", contract: regulator,
    data: encodeFunctionData({ abi: MONEY_PEG_KEEPER_ABI, functionName: "get_peg_keepers_with_debt_ceilings" }),
  }]);
  const [keepers] = decodeFunctionResult({
    abi: MONEY_PEG_KEEPER_ABI, functionName: "get_peg_keepers_with_debt_ceilings",
    data: requireResult(roster, "roster", "peg-keepers"),
  });

  const keeperReads = await readAll(keepers.flatMap((keeper) => (["POOL", "debt"] as const).map((functionName) => ({
    label: `${keeper}:${functionName}`, contract: keeper,
    data: encodeFunctionData({ abi: MONEY_PEG_KEEPER_ABI, functionName }),
  }))));
  const indebted = keepers.map((keeper) => ({
    keeper,
    pool: decodeFunctionResult({
      abi: MONEY_PEG_KEEPER_ABI, functionName: "POOL",
      data: requireResult(keeperReads, `${keeper}:POOL`, "peg-keepers"),
    }),
    debtRaw: decodeFunctionResult({
      abi: MONEY_PEG_KEEPER_ABI, functionName: "debt",
      data: requireResult(keeperReads, `${keeper}:debt`, "peg-keepers"),
    }),
  })).filter(({ debtRaw }) => debtRaw > 0n);

  const poolReads = await readAll(indebted.flatMap(({ keeper, pool }) => [
    { label: `${pool}:coin0`, contract: pool, data: encodeFunctionData({ abi: MONEY_CURVE_POOL_ABI, functionName: "coins", args: [0n] }) },
    { label: `${pool}:coin1`, contract: pool, data: encodeFunctionData({ abi: MONEY_CURVE_POOL_ABI, functionName: "coins", args: [1n] }) },
    { label: `${pool}:balances`, contract: pool, data: encodeFunctionData({ abi: MONEY_CURVE_POOL_ABI, functionName: "get_balances" }) },
    { label: `${pool}:supply`, contract: pool, data: encodeFunctionData({ abi: MONEY_CURVE_POOL_ABI, functionName: "totalSupply" }) },
    { label: `${pool}:owned`, contract: pool, data: encodeFunctionData({ abi: MONEY_CURVE_POOL_ABI, functionName: "balanceOf", args: [keeper] }) },
  ]));
  return indebted.map(({ pool, debtRaw }) => {
    const data = (field: string) => requireResult(poolReads, `${pool}:${field}`, "peg-keepers");
    const coins = ["coin0", "coin1"].map((field) => normalizeAddress(
      decodeFunctionResult({ abi: MONEY_CURVE_POOL_ABI, functionName: "coins", data: data(field) }),
    ));
    const balances = decodeFunctionResult({ abi: MONEY_CURVE_POOL_ABI, functionName: "get_balances", data: data("balances") });
    const supply = decodeFunctionResult({ abi: MONEY_CURVE_POOL_ABI, functionName: "totalSupply", data: data("supply") });
    const owned = decodeFunctionResult({ abi: MONEY_CURVE_POOL_ABI, functionName: "balanceOf", data: data("owned") });
    const moneyIndex = coins.indexOf(normalizeAddress(MONEY_TOKEN));
    const coinAddress = coins[1 - moneyIndex];
    if (moneyIndex < 0 || balances.length !== 2 || !PEG_KEEPER_POOL_COINS[coinAddress] || owned > supply || supply <= 0n) {
      throw new Error(`${ADAPTER_KEY}: ${leg.chain} PegKeeper pool ${pool} is not a reviewed MONEY pair`);
    }
    return {
      coinAddress,
      coinRaw: balances[1 - moneyIndex] * owned / supply,
      moneyTokens: Number(balances[moneyIndex] * owned / supply) / 1e18,
      debtTokens: Number(debtRaw) / 1e18,
    };
  });
}

async function fetchChainCensus(
  leg: ChainLeg,
  signal: AbortSignal,
  warnings: LiveReserveWarning[],
  ctx?: AdapterContext,
): Promise<ChainCensus> {
  const { chain } = leg;

  // Controller market enumeration + MONEY supply, one pinned batch.
  const head = await fetchChainMulticall(
    chain,
    [
      { label: "market_count", contract: MONEY_CONTROLLER, data: encodeFunctionData({ abi: MONEY_CONTROLLER_ABI, functionName: "get_market_count" }) },
      { label: "all_markets", contract: MONEY_CONTROLLER, data: encodeFunctionData({ abi: MONEY_CONTROLLER_ABI, functionName: "get_all_markets" }) },
      { label: "money_supply", contract: MONEY_TOKEN, data: encodeFunctionData({ abi: MONEY_ERC20_METADATA_ABI, functionName: "totalSupply" }) },
      { label: "regulator", contract: MONEY_CONTROLLER, data: encodeFunctionData({ abi: MONEY_PEG_KEEPER_ABI, functionName: "peg_keeper_regulator" }) },
    ],
    "head",
    signal,
    ctx,
    leg,
  );

  const marketCountRaw = decodeFunctionResult({
    abi: MONEY_CONTROLLER_ABI,
    functionName: "get_market_count",
    data: requireResult(head, "market_count", "head"),
  }) as bigint;
  const marketCount = safeInt256ToNumber(marketCountRaw, `${ADAPTER_KEY}: get_market_count`);
  if (marketCount < 0 || marketCount > MONEY_MAX_MARKETS_PER_CHAIN) {
    throw new Error(`${ADAPTER_KEY}: ${chain} market count invalid: ${marketCountRaw}`);
  }
  const operators = decodeFunctionResult({
    abi: MONEY_CONTROLLER_ABI,
    functionName: "get_all_markets",
    data: requireResult(head, "all_markets", "head"),
  }) as readonly string[];
  if (operators.length !== marketCount) {
    throw new Error(`${ADAPTER_KEY}: ${chain} get_all_markets returned ${operators.length} entries for count ${marketCount}`);
  }
  const supplyTokens = Number(decodeFunctionResult({
    abi: MONEY_ERC20_METADATA_ABI,
    functionName: "totalSupply",
    data: requireResult(head, "money_supply", "head"),
  }) as bigint) / 1e18;
  if (!Number.isFinite(supplyTokens)) {
    throw new Error(`${ADAPTER_KEY}: ${chain} MONEY supply overflows the number range`);
  }

  const pegKeeperPositions = await fetchPegKeeperPositions(
    leg,
    decodeFunctionResult({
      abi: MONEY_PEG_KEEPER_ABI, functionName: "peg_keeper_regulator",
      data: requireResult(head, "regulator", "head"),
    }),
    signal,
    ctx,
  );

  const operatorResults = await fetchChainMulticall(
    chain,
    operators.flatMap((operator, marketId): OnchainMulticall3Call[] => [
      { label: `${marketId}:collateral`, contract: operator, data: encodeFunctionData({ abi: MONEY_MARKET_OPERATOR_ABI, functionName: "COLLATERAL_TOKEN" }) },
      { label: `${marketId}:amm`, contract: operator, data: encodeFunctionData({ abi: MONEY_MARKET_OPERATOR_ABI, functionName: "AMM" }) },
      { label: `${marketId}:debt`, contract: operator, data: encodeFunctionData({ abi: MONEY_MARKET_OPERATOR_ABI, functionName: "total_debt" }) },
    ]),
    "operators",
    signal,
    ctx,
    leg,
  );

  const descriptors = operators.map((operator, marketId): MarketDescriptor => {
    throwIfAborted(signal);
    const collateralAddress = normalizeAddress(
      decodeFunctionResult({
        abi: MONEY_MARKET_OPERATOR_ABI,
        functionName: "COLLATERAL_TOKEN",
        data: requireResult(operatorResults, `${marketId}:collateral`, "operators"),
      }) as string,
    );
    const ammAddress = normalizeAddress(
      decodeFunctionResult({
        abi: MONEY_MARKET_OPERATOR_ABI,
        functionName: "AMM",
        data: requireResult(operatorResults, `${marketId}:amm`, "operators"),
      }) as string,
    );
    const debtRaw = decodeFunctionResult({
      abi: MONEY_MARKET_OPERATOR_ABI,
      functionName: "total_debt",
      data: requireResult(operatorResults, `${marketId}:debt`, "operators"),
    }) as bigint;
    const debtTokens = Number(debtRaw) / 1e18;
    if (!Number.isFinite(debtTokens)) {
      throw new Error(`${ADAPTER_KEY}: ${chain} market ${marketId} debt overflows the number range`);
    }
    return { marketId, operator: normalizeAddress(operator), collateralAddress, ammAddress, symbol: "", decimals: 18, debtTokens, minBand: 0, maxBand: 0, activeBand: 0 };
  });

  const metadataResults = await fetchChainMulticall(
    chain,
    descriptors.flatMap((market): OnchainMulticall3Call[] => [
      { label: `${market.marketId}:symbol`, contract: market.collateralAddress, data: encodeFunctionData({ abi: MONEY_ERC20_METADATA_ABI, functionName: "symbol" }) },
      { label: `${market.marketId}:decimals`, contract: market.collateralAddress, data: encodeFunctionData({ abi: MONEY_ERC20_METADATA_ABI, functionName: "decimals" }) },
      { label: `${market.marketId}:min_band`, contract: market.ammAddress, data: encodeFunctionData({ abi: MONEY_LLAMMA_ABI, functionName: "min_band" }) },
      { label: `${market.marketId}:max_band`, contract: market.ammAddress, data: encodeFunctionData({ abi: MONEY_LLAMMA_ABI, functionName: "max_band" }) },
      { label: `${market.marketId}:active_band`, contract: market.ammAddress, data: encodeFunctionData({ abi: MONEY_LLAMMA_ABI, functionName: "active_band" }) },
    ]),
    "metadata",
    signal,
    ctx,
    leg,
  );

  for (const market of descriptors) {
    throwIfAborted(signal);
    const symbolRaw = decodeFunctionResult({
      abi: MONEY_ERC20_METADATA_ABI,
      functionName: "symbol",
      data: requireResult(metadataResults, `${market.marketId}:symbol`, "metadata"),
    });
    if (typeof symbolRaw !== "string" || symbolRaw.length === 0) {
      throw new Error(`${ADAPTER_KEY}: ${chain} collateral symbol unreadable for market ${market.marketId}`);
    }
    market.symbol = symbolRaw;
    market.decimals = validateDecimals(
      decodeFunctionResult({
        abi: MONEY_ERC20_METADATA_ABI,
        functionName: "decimals",
        data: requireResult(metadataResults, `${market.marketId}:decimals`, "metadata"),
      }),
      `${ADAPTER_KEY} ${chain} decimals for market ${market.marketId}`,
    );
    market.minBand = safeInt256ToNumber(
      decodeFunctionResult({
        abi: MONEY_LLAMMA_ABI,
        functionName: "min_band",
        data: requireResult(metadataResults, `${market.marketId}:min_band`, "metadata"),
      }) as bigint,
      `${ADAPTER_KEY}: market ${market.marketId} min_band`,
    );
    market.maxBand = safeInt256ToNumber(
      decodeFunctionResult({
        abi: MONEY_LLAMMA_ABI,
        functionName: "max_band",
        data: requireResult(metadataResults, `${market.marketId}:max_band`, "metadata"),
      }) as bigint,
      `${ADAPTER_KEY}: market ${market.marketId} max_band`,
    );
    market.activeBand = safeInt256ToNumber(
      decodeFunctionResult({
        abi: MONEY_LLAMMA_ABI,
        functionName: "active_band",
        data: requireResult(metadataResults, `${market.marketId}:active_band`, "metadata"),
      }) as bigint,
      `${ADAPTER_KEY}: market ${market.marketId} active_band`,
    );
    const bandCount = market.maxBand - market.minBand + 1;
    if (bandCount < 1 || bandCount > MONEY_MAX_BANDS_PER_MARKET) {
      throw new Error(`${ADAPTER_KEY}: ${chain} band span invalid for market ${market.marketId}: ${market.minBand}..${market.maxBand}`);
    }
  }

  // Band balances: collateral (y) at or above the active band, soft-liquidated
  // MONEY (x) at or below it. The census is split into full Multicall3 pages
  // dispatched together: the shared adapter I/O limiter (2 concurrent
  // requests under the runner) is what paces the RPC, not a sequential loop.
  const callBound = descriptors.reduce((sum, market) => sum + market.maxBand - market.minBand + 2, 0);
  if (callBound > MONEY_MAX_BAND_PAGES_PER_CHAIN * LLAMMA_MULTICALL_BATCH_SIZE) {
    throw new Error(`money-llamma: ${chain} band census exceeds page budget`);
  }
  const bandCalls: OnchainMulticall3Call[] = [];
  for (const market of descriptors) {
    for (let band = Math.max(market.minBand, market.activeBand); band <= market.maxBand; band += 1) {
      bandCalls.push({
        label: `${market.marketId}:y:${band}`,
        contract: market.ammAddress,
        data: encodeFunctionData({ abi: MONEY_LLAMMA_ABI, functionName: "bands_y", args: [BigInt(band)] }),
      });
    }
    for (let band = market.minBand; band <= Math.min(market.maxBand, market.activeBand); band += 1) {
      bandCalls.push({
        label: `${market.marketId}:x:${band}`,
        contract: market.ammAddress,
        data: encodeFunctionData({ abi: MONEY_LLAMMA_ABI, functionName: "bands_x", args: [BigInt(band)] }),
      });
    }
  }
  const bandPages: OnchainMulticall3Call[][] = [];
  for (let start = 0; start < bandCalls.length; start += LLAMMA_MULTICALL_BATCH_SIZE) {
    bandPages.push(bandCalls.slice(start, start + LLAMMA_MULTICALL_BATCH_SIZE));
  }
  const pageResults = await mapWithConcurrency(
    bandPages,
    4,
    (page) => fetchChainMulticall(chain, page, "bands", signal, ctx, leg),
  );
  const bandResults = new Map<string, `0x${string}`>();
  for (const page of pageResults) {
    for (const [label, returnData] of page) bandResults.set(label, returnData);
  }

  const rawByMarket = new Map<number, PricedMarketInput>(
    descriptors.map((descriptor) => [descriptor.marketId, { descriptor, bandsY: 0n, bandsX: 0n }]),
  );
  for (const [label, returnData] of bandResults) {
    const [marketPart, axis] = label.split(":");
    const entry = rawByMarket.get(Number(marketPart));
    if (!entry) {
      throw new Error(`${ADAPTER_KEY}: ${chain} band call returned unknown market: ${label}`);
    }
    if (axis === "y") {
      entry.bandsY += decodeFunctionResult({
        abi: MONEY_LLAMMA_ABI,
        functionName: "bands_y",
        data: returnData,
      }) as bigint;
    } else if (axis === "x") {
      entry.bandsX += decodeFunctionResult({
        abi: MONEY_LLAMMA_ABI,
        functionName: "bands_x",
        data: returnData,
      }) as bigint;
    }
  }

  // Price every collateral token that holds bands (plus MONEY, fetched by the
  // caller after all chains are censused). Missing price fails closed below.
  const active = [...rawByMarket.values()].filter((entry) => entry.bandsY > 0n || entry.bandsX > 0n || entry.descriptor.debtTokens > 0);
  if (active.length === 0 && pegKeeperPositions.length === 0) {
    return { chain, block: { number: 0, timestamp: 0 }, markets: [], pegKeepers: [], supplyTokens };
  }
  const { prices: priceMap, warnings: priceWarnings } = await fetchDefiLlamaPrices(
    [
      ...active.map((entry) => entry.descriptor.collateralAddress),
      ...pegKeeperPositions.map((position) => position.coinAddress),
    ].map((address) => ({ key: address, chain, address })),
    signal,
    ctx,
  );
  warnings.push(...priceWarnings);

  const markets: MarketExposure[] = active.map((entry) => {
    const price = priceMap.get(entry.descriptor.collateralAddress);
    if (price == null) {
      throw new Error(`${ADAPTER_KEY}: missing DefiLlama price for ${chain} market ${entry.descriptor.marketId} (${entry.descriptor.symbol})`);
    }
    return {
      ...entry.descriptor,
      // LLAMMA bands_y/bands_x are normalized to 18 decimals by the AMM.
      collateralUsd: valueUsdFromBigIntPrice(entry.bandsY, 18, price),
      softLiquidatedMoneyTokens: Number(entry.bandsX) / 1e18,
      bandCount: entry.descriptor.maxBand - entry.descriptor.minBand + 1,
    };
  });

  const pegKeepers = pegKeeperPositions.map((position) => {
    const price = priceMap.get(position.coinAddress);
    const { symbol, decimals } = PEG_KEEPER_POOL_COINS[position.coinAddress];
    if (price == null) throw new Error(`${ADAPTER_KEY}: missing DefiLlama price for ${chain} PegKeeper coin ${symbol}`);
    return { ...position, usd: valueUsdFromBigIntPrice(position.coinRaw, decimals, price) };
  });

  return { chain, block: { number: 0, timestamp: 0 }, markets, pegKeepers, supplyTokens };
}

function adaptMoneyCensuses(
  censuses: readonly ChainCensus[],
  extraWarnings: readonly LiveReserveWarning[] = [],
  liabilityValuation: "market" | "par" = "market",
  liabilityPrice = 1,
): AdapterResult {
  const warnings: LiveReserveWarning[] = [...extraWarnings];

  const buckets = new Map<string, { name: string; usd: number; risk: ReserveSlice["risk"]; coinId?: string }>();
  let totalCollateralUsd = 0;
  let unreviewedCollateralUsd = 0;
  let totalDebtTokens = 0;
  let softLiquidatedMoneyTokens = 0;
  let bandReadCount = 0;
  let marketCount = 0;
  let pegKeeperDebtTokens = 0;
  let pegKeeperMoneyTokens = 0;

  for (const census of censuses) {
    for (const market of census.markets) {
      marketCount += 1;
      bandReadCount += market.bandCount;
      totalCollateralUsd += market.collateralUsd;
      totalDebtTokens += market.debtTokens;
      softLiquidatedMoneyTokens += market.softLiquidatedMoneyTokens;
      const classified = classifyCollateral(market.symbol);
      if (classified.unreviewed) unreviewedCollateralUsd += market.collateralUsd;
      const existing = buckets.get(classified.sourceKey);
      if (existing) {
        existing.usd += market.collateralUsd;
        existing.risk = worseRisk(existing.risk, classified.risk);
      } else {
        buckets.set(classified.sourceKey, { name: classified.name, usd: market.collateralUsd, risk: classified.risk });
      }
    }
  }

  for (const position of censuses.flatMap((census) => census.pegKeepers)) {
    pegKeeperDebtTokens += position.debtTokens;
    pegKeeperMoneyTokens += position.moneyTokens;
    totalCollateralUsd += position.usd;
    const { symbol, coinId } = PEG_KEEPER_POOL_COINS[position.coinAddress];
    const sourceKey = `${ADAPTER_KEY}:peg-keeper-${symbol.toLowerCase()}`;
    const existing = buckets.get(sourceKey);
    if (existing) existing.usd += position.usd;
    else buckets.set(sourceKey, { name: `${symbol} in PegKeeper Curve pools`, usd: position.usd, risk: "medium", coinId });
  }

  if (totalCollateralUsd <= 0) {
    throw new Error(`${ADAPTER_KEY}: no priced LLAMMA collateral could be measured across ${censuses.length} chains`);
  }

  const slices = slicesFromValues(
    [...buckets.entries()].map(([sourceKey, bucket]) => ({
      sourceKey,
      name: bucket.name,
      value: bucket.usd,
      risk: bucket.risk,
      ...(bucket.coinId ? { coinId: bucket.coinId, depType: "collateral" as const } : {}),
    })),
  );

  const supplyTokens = censuses.reduce((sum, census) => sum + census.supplyTokens, 0);
  // Idle PegKeeper MONEY was never issued, and the MONEY inside their pool share
  // is still the protocol's own, so neither needs backing.
  const totalLiabilitiesTokens = totalDebtTokens + pegKeeperDebtTokens - pegKeeperMoneyTokens;
  const totalLiabilitiesUsd = totalLiabilitiesTokens * liabilityPrice;
  // One pooled ratio would let surplus behind borrower loans cover PegKeeper-minted MONEY.
  const isComparable = softLiquidatedMoneyTokens === 0 && pegKeeperDebtTokens === 0;
  const collateralizationRatio = totalLiabilitiesTokens > 0 && isComparable
    ? totalCollateralUsd / totalLiabilitiesUsd
    : undefined;

  const details = {
    proofKind: "defi-money-llamma-onchain-census",
    liabilityValuation,
    chains: censuses.map((census) => ({
      chain: census.chain,
      blockNumber: census.block.number,
      blockTimestamp: census.block.timestamp,
      marketCount: census.markets.length,
    })),
    controller: MONEY_CONTROLLER,
    softLiquidatedMoneyTokens,
    ...(softLiquidatedMoneyTokens > 0 ? { coverageUnavailableReason: "soft-liquidation-debt-unmatched" } : {}),
    bandReadCount,
    borrowerDebtTokens: totalDebtTokens,
    pegKeeperDebtTokens,
    pegKeeperMoneyTokens,
  };

  return {
    slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata(details),
      totalReserveUsd: totalCollateralUsd,
      totalLiabilitiesUsd,
      totalLiabilitiesTokens,
      supplyTokens,
      marketCount,
      // Every market's collateral is priced or the attempt fails; symbols
      // outside the reviewed set are the only unknown exposure.
      unknownExposurePct: (unreviewedCollateralUsd / totalCollateralUsd) * 100,
      ...(collateralizationRatio !== undefined
        ? { collateralizationRatio }
        : { ratioUnavailableReason: isComparable ? "zero-liability-denominator" : "not-comparable" }),
    },
  };
}

export const fetchMoneyReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  requireOnchainInput(config.inputs.primary, ADAPTER_KEY);
  // Callers outside the cron runner (scripts, probes) get the same two-request
  // I/O budget as production instead of unthrottled fan-out.
  const attemptCtx: AdapterContext = ctx?.ioLimiter ? ctx : { ...ctx, ioLimiter: createAdapterIoLimiter() };

  // The three chain legs are independent pinned-block censuses; run them
  // together so the shared I/O limiter (2 concurrent requests under the
  // runner) paces every leg. Each leg pins its own block, so a caller-supplied
  // `observedBlock` cannot apply here and is cleared per leg.
  const legs = await mapWithConcurrency(CHAIN_LEG_PLANS, 4, async (leg) => {
    throwIfAborted(signal);
    const plan = await pinnedBlockPlan({
      chain: leg.chain,
      signal,
      ctx: { ...attemptCtx, observedBlock: undefined },
      rpcUrl: leg.rpcUrl,
      fallbackRpcUrl: leg.fallbackRpcUrl,
    });
    const legWarnings: LiveReserveWarning[] = [];
    const census = await fetchChainCensus(leg, signal, legWarnings, plan.ctx);
    census.block = { number: plan.observedBlock.number, timestamp: plan.observedBlock.timestamp };
    return { census, block: plan.observedBlock, warnings: legWarnings };
  });
  const censuses = legs.map((leg) => leg.census);
  const chainBlocks = legs.map((leg) => ({
    chain: leg.block.chain,
    number: leg.block.number,
    timestamp: leg.block.timestamp,
  }));
  const warnings: LiveReserveWarning[] = legs.flatMap((leg) => leg.warnings);

  // Collateral always prices via DefiLlama and fails closed. The MONEY debt
  // liability is market-valued when DefiLlama quotes MONEY; with no quote it
  // falls back to par (debt is denominated in MONEY, so par is the neutral
  // unit of account) instead of failing the whole census.
  const { prices: moneyPriceMap, warnings: moneyPriceWarnings } = await fetchDefiLlamaPrices(
    CHAIN_LEGS.map((chain) => ({ key: `money:${chain}`, chain, address: MONEY_TOKEN })),
    signal,
    ctx,
  );
  warnings.push(...moneyPriceWarnings);
  const moneyPrice = moneyPriceMap.get(MONEY_TOKEN) ?? moneyPriceMap.get(`money:${CHAIN_LEGS[0]}`);
  const marketPrice = moneyPrice != null && Number.isFinite(moneyPrice) && moneyPrice > 0 ? moneyPrice : null;
  const liabilityPrice = marketPrice ?? 1;
  const liabilityValuation: "market" | "par" = marketPrice == null ? "par" : "market";

  const result = adaptMoneyCensuses(censuses, warnings, liabilityValuation, liabilityPrice);
  const primaryBlock = chainBlocks.find((block) => block.chain === "arbitrum") ?? chainBlocks[0];

  const finalWarnings: LiveReserveWarning[] = [...(result.warnings ?? [])];
  if (marketPrice != null && Math.abs(marketPrice - 1) > MONEY_PAR_DEVIATION_INFO_PCT / 100) {
    finalWarnings.push(
      reserveInfoWarning(
        "money-off-par",
        `${ADAPTER_KEY}: MONEY market price ${marketPrice.toFixed(6)} deviates from par; liabilities are market-valued`,
      ),
    );
  }
  if (liabilityValuation === "par") {
    finalWarnings.push(
      reserveInfoWarning(
        "liability-valued-at-par",
        `${ADAPTER_KEY}: no DefiLlama market price for MONEY token ${MONEY_TOKEN}; liabilities valued at par`,
      ),
    );
  }
  const collateralizationRatio = result.metadata?.collateralizationRatio;
  if (collateralizationRatio != null && collateralizationRatio < 1) {
    finalWarnings.push(
      reserveDegradedWarning(
        "reserve-undercollateralized",
        `${ADAPTER_KEY}: LLAMMA collateral covers ${(collateralizationRatio * 100).toFixed(2)}% of ${
          liabilityValuation === "par" ? "par-valued" : "market-valued"
        } MONEY debt`,
      ),
    );
  }

  return {
    slices: result.slices,
    ...(finalWarnings.length > 0 ? { warnings: finalWarnings } : {}),
    metadata: {
      ...result.metadata,
      ...(marketPrice != null ? { moneyPriceUsd: marketPrice } : {}),
      supplyUsd: (result.metadata?.supplyTokens ?? 0) * liabilityPrice,
      ...(primaryBlock ? { observedBlock: { chain: primaryBlock.chain, number: primaryBlock.number, timestamp: primaryBlock.timestamp } } : {}),
      allChainBlocks: chainBlocks,
    },
  };
};
