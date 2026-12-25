import { decodeAbiParameters, encodeAbiParameters, keccak256, parseAbiParameters, toFunctionSelector } from "viem/utils";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import type { ChainRpcConfig } from "./chain-registry";
import type { FetcherOutcome } from "./fetcher-result";
import { throwIfAborted } from "./abort";
import { fetchEvmBlockHeader, fetchEvmBlockNumber, fetchEvmRpcBatch } from "./evm-rpc";
import { getPublicFallbackRpcUrls } from "./public-rpc-registry";
import { DECIMALS_SELECTOR } from "./evm-selectors";

const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const USDS = "0xdc035d45d973e3ec169d2276ddab16f1e407384f";
const MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const QUOTER = "0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203";
const LENS = "0x0000001b173c3bbf3984d417d8614e3eed34865b";
const ZERO_HOOKS = "0x0000000000000000000000000000000000000000";
const POOL_ID = "0x3b1b1f2e775a6db1664f8e7d59ad568605ea2406312c11aef03146c0cf89d5b9";
const KEY = [USDT, USDS, 5, 1, ZERO_HOOKS] as const;

// Canonical Uniswap v4 Ethereum deployments, verified on-chain at block 26709355 (2026-12-25).
const REVIEWED_RUNTIME = [
  [MANAGER, "0x785f1014552b7ce7d5fb7d0c970ca60edee94fd00425d7ca21609acac7ce1293"],
  [QUOTER, "0x06de58fa119c5deaa7a667fb92d3894e25d9160e62fb82c8d86d43b47eefe441"],
  [LENS, "0x157a3174cbad65b8ff57b8fbf94253b58be07398593d7d677e4fd6051e16ca91"],
] as const;

const USDS_UNIT = 10n ** 18n;
const USDT_UNIT = 10n ** 6n;
const SELL_IMPACT_USDS_UNITS = 100_000n;
const MIN_TVL_USD = 1_000_000;
const MIN_SIDE_RESERVE_USDT_RAW = 1_000_000n * USDT_UNIT;
const MIN_SIDE_RESERVE_USDS_RAW = 1_000_000n * USDS_UNIT;
/** Maximum allowed bid/ask spread or 100k sell impact ratio (100 bps = 1%). */
const MAX_QUOTE_SPREAD_OR_IMPACT_RATIO = 0.01;
/** Overall wall-clock RPC budget threaded across all five serial Ethereum RPC reads. */
const OVERALL_RPC_BUDGET_MS = 12_000;

const HEX_BYTES_RE = /^0x[0-9a-fA-F]+$/;
const TVL_SELECTOR = toFunctionSelector("getPoolTVL(address,(address,address,uint24,int24,address))");
const QUOTE_SELECTOR = toFunctionSelector("quoteExactInput((address,(address,uint24,int24,address,bytes)[],uint128))");
const TVL_TYPES = parseAbiParameters(
  "uint256,uint256,uint256,uint256,uint256,uint256,uint160,int24,uint128,uint256,address,uint16,bool,uint8",
);
const QUOTE_TYPES = parseAbiParameters("uint256,uint256");

export const USDS_UNISWAP_V4_STABLECOIN_ID = "usds-sky";
export const USDS_UNISWAP_V4_POOL_KEY = `ethereum:${POOL_ID}`;
export const USDS_UNISWAP_V4_USDT_VENUE_KEY = "venue:bitstamp";
export const USDS_UNISWAP_V4_UPSTREAM_KEYS = [
  USDS_UNISWAP_V4_POOL_KEY,
  USDS_UNISWAP_V4_USDT_VENUE_KEY,
] as const;

export interface UsdtUsdMark {
  price: number;
  observedAt: number;
}

export interface UsdsUniswapV4Quote {
  price: number;
  observedAt: number;
  blockNumber: number;
  tvlUsd: number;
  poolKey: string;
  upstreamKeys: readonly string[];
}

export interface UsdsUniswapV4Result {
  quote: UsdsUniswapV4Quote | null;
  rejectionReason?: string;
}

function encodeExactInputSingle(currencyIn: `0x${string}`, currencyOut: `0x${string}`, amountIn: bigint): string {
  return (
    QUOTE_SELECTOR +
    encodeAbiParameters(
      parseAbiParameters("(address,(address,uint24,int24,address,bytes)[],uint128)"),
      [[currencyIn, [[currencyOut, KEY[2], KEY[3], KEY[4], "0x"]], amountIn]],
    ).slice(2)
  );
}

/**
 * Primary-consensus Uniswap v4 Ethereum USDT/USDS reader (pool 0x3b1b...d5b9,
 * fee=5 pips, tickSpacing=1, hook-free, ~$50M TVL).
 *
 * Converts USDT/USDS to USD using an independent direct-USD Bitstamp USDT/USD
 * mark (disjoint from CoinGecko) and verifies pinned runtime bytecode,
 * ReservesLens tick-integrated principal reserves, USDT pause/blacklist state,
 * 100k USDS sell impact, and a closing canonical block header.
 */
export async function fetchUsdsUniswapV4Price(
  usdtUsd: UsdtUsdMark | null,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
): Promise<FetcherOutcome<UsdsUniswapV4Result>> {
  const empty: UsdsUniswapV4Result = { quote: null };
  const rejectNoData = (rejectionReason: string): FetcherOutcome<UsdsUniswapV4Result> => ({
    kind: "no-data",
    value: { quote: null, rejectionReason },
  });
  const rejectUpstream = (reason: string): FetcherOutcome<UsdsUniswapV4Result> => ({
    kind: "upstream-error",
    value: { quote: null, rejectionReason: reason },
    reason,
  });
  const maxAgeSec = getPricingSourceRegistryEntry("uniswap-v4-onchain")!.maxTrustedAgeSec!;
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !usdtUsd ||
    !Number.isFinite(usdtUsd.price) ||
    usdtUsd.price <= 0 ||
    !Number.isInteger(usdtUsd.observedAt) ||
    usdtUsd.observedAt <= 0 ||
    usdtUsd.observedAt > nowSec ||
    nowSec - usdtUsd.observedAt > maxAgeSec
  ) {
    return rejectUpstream("fresh independent USDT/USD mark unavailable");
  }

  if (keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), KEY)) !== POOL_ID) {
    return rejectUpstream("pool-identity");
  }

  const deadlineMs = Date.now() + OVERALL_RPC_BUDGET_MS;
  const options = {
    signal,
    chainRpcs,
    extraRpcUrls: getPublicFallbackRpcUrls("ethereum"),
    maxRetries: 0,
    deadlineMs,
  };
  const isDeadlineExceeded = () => Date.now() >= deadlineMs;
  const block = await fetchEvmBlockNumber("ethereum", options);
  throwIfAborted(signal);
  if (block == null) return rejectUpstream(isDeadlineExceeded() ? "deadline-exceeded" : "block-unavailable");

  if (isDeadlineExceeded()) return rejectUpstream("deadline-exceeded");
  const head = await fetchEvmBlockHeader("ethereum", block, options);
  throwIfAborted(signal);
  const headAgeSec = Math.floor(Date.now() / 1000) - (head?.timestamp ?? 0);
  if (!head) return rejectUpstream(isDeadlineExceeded() ? "deadline-exceeded" : "block-age");
  if (headAgeSec < 0 || headAgeSec > maxAgeSec) {
    return rejectUpstream("block-age");
  }
  const tag = `0x${block.toString(16)}`;

  if (isDeadlineExceeded()) return rejectUpstream("deadline-exceeded");
  const codes = await fetchEvmRpcBatch(
    "ethereum",
    REVIEWED_RUNTIME.map(([address]) => ({ method: "eth_getCode", params: [address, tag] })),
    options,
  );
  throwIfAborted(signal);
  if (!codes && isDeadlineExceeded()) return rejectUpstream("deadline-exceeded");
  if (
    !codes ||
    codes.length !== REVIEWED_RUNTIME.length ||
    codes.some(
      (code, i) =>
        typeof code !== "string" ||
        code.length % 2 !== 0 ||
        !HEX_BYTES_RE.test(code) ||
        keccak256(code as `0x${string}`) !== REVIEWED_RUNTIME[i]![1],
    )
  ) {
    return rejectUpstream("runtime-code");
  }

  if (isDeadlineExceeded()) return rejectUpstream("deadline-exceeded");
  const tvlCalldata =
    TVL_SELECTOR +
    encodeAbiParameters(parseAbiParameters("address,(address,address,uint24,int24,address)"), [MANAGER, KEY]).slice(2);
  const rows = await fetchEvmRpcBatch(
    "ethereum",
    [
      [LENS, tvlCalldata],
      [QUOTER, encodeExactInputSingle(USDS, USDT, USDS_UNIT)],
      [QUOTER, encodeExactInputSingle(USDS, USDT, SELL_IMPACT_USDS_UNITS * USDS_UNIT)],
      [QUOTER, encodeExactInputSingle(USDT, USDS, USDT_UNIT)],
      [USDT, DECIMALS_SELECTOR],
      [USDS, DECIMALS_SELECTOR],
      [USDT, toFunctionSelector("paused()")],
      [USDT, toFunctionSelector("isBlackListed(address)") + MANAGER.slice(2).padStart(64, "0")],
    ].map(([to, data]) => ({ method: "eth_call", params: [{ to, data }, tag] })),
    options,
  );
  throwIfAborted(signal);
  if (!rows && isDeadlineExceeded()) return rejectUpstream("deadline-exceeded");
  if (
    !rows ||
    rows.length !== 8 ||
    rows.some(
      (r) => typeof r !== "string" || !HEX_BYTES_RE.test(r) || (r.length - 2) % 64 !== 0 || r.length === 2,
    )
  ) {
    return rejectUpstream("state-unavailable");
  }

  if (isDeadlineExceeded()) return rejectUpstream("deadline-exceeded");
  const closing = await fetchEvmBlockHeader("ethereum", block, options);
  throwIfAborted(signal);
  if (closing?.hash !== head.hash) {
    return rejectUpstream(!closing && isDeadlineExceeded() ? "deadline-exceeded" : "canonical-check");
  }

  try {
    const data = rows as `0x${string}`[];
    const [reserve0, reserve1, , , , , sqrtPrice, , liquidity, snapshotBlock, , , custom, hookStatus] =
      decodeAbiParameters(TVL_TYPES, data[0]!);
    if (snapshotBlock !== BigInt(block) || sqrtPrice <= 0n || liquidity <= 0n || custom || hookStatus !== 0) {
      return rejectNoData("pool-state");
    }
    if (BigInt(data[4]!) !== 6n || BigInt(data[5]!) !== 18n) {
      return rejectUpstream("decimals");
    }
    if (BigInt(data[6]!) !== 0n || BigInt(data[7]!) !== 0n) {
      return rejectNoData("execution-disabled");
    }
    if (reserve0 < MIN_SIDE_RESERVE_USDT_RAW || reserve1 < MIN_SIDE_RESERVE_USDS_RAW) {
      return rejectNoData("insufficient-depth");
    }

    const [smallSellUsdt] = decodeAbiParameters(QUOTE_TYPES, data[1]!);
    const [impactSellUsdt] = decodeAbiParameters(QUOTE_TYPES, data[2]!);
    const [smallBuyUsds] = decodeAbiParameters(QUOTE_TYPES, data[3]!);
    if (
      smallSellUsdt <= 0n ||
      impactSellUsdt <= 0n ||
      smallBuyUsds <= 0n ||
      smallSellUsdt >= reserve0 ||
      impactSellUsdt >= reserve0 ||
      smallBuyUsds >= reserve1
    ) {
      return rejectNoData("quote-bounds");
    }

    const sellUnitUsdt = Number(smallSellUsdt) / 1e6;
    const impactSellUnitUsdt = Number(impactSellUsdt) / 1e6 / Number(SELL_IMPACT_USDS_UNITS);
    const buyUnitUsdt = 1 / (Number(smallBuyUsds) / 1e18);
    if (
      !Number.isFinite(sellUnitUsdt) ||
      sellUnitUsdt <= 0 ||
      !Number.isFinite(impactSellUnitUsdt) ||
      impactSellUnitUsdt <= 0 ||
      !Number.isFinite(buyUnitUsdt) ||
      buyUnitUsdt <= 0
    ) {
      return rejectNoData("price-invalid");
    }

    if (
      Math.abs(sellUnitUsdt / buyUnitUsdt - 1) > MAX_QUOTE_SPREAD_OR_IMPACT_RATIO ||
      Math.abs(impactSellUnitUsdt / sellUnitUsdt - 1) > MAX_QUOTE_SPREAD_OR_IMPACT_RATIO
    ) {
      return rejectNoData("quote-impact");
    }

    const midUsdtPerUsds = (sellUnitUsdt + buyUnitUsdt) / 2;
    const price = midUsdtPerUsds * usdtUsd.price;
    if (!Number.isFinite(price) || price <= 0 || price >= 10_000) {
      return rejectNoData("price-invalid");
    }

    const tvlUsd = (Number(reserve0) / 1e6) * usdtUsd.price + (Number(reserve1) / 1e18) * price;
    if (!Number.isFinite(tvlUsd) || tvlUsd < MIN_TVL_USD) {
      return rejectNoData("tvl-floor");
    }

    const observedAt = Math.min(head.timestamp, usdtUsd.observedAt);
    const observedAgeSec = Math.floor(Date.now() / 1000) - observedAt;
    if (observedAgeSec < 0 || observedAgeSec > maxAgeSec) {
      return rejectUpstream("dependency-age");
    }

    return {
      kind: "ok",
      value: {
        ...empty,
        quote: {
          price,
          observedAt,
          blockNumber: block,
          tvlUsd,
          poolKey: USDS_UNISWAP_V4_POOL_KEY,
          upstreamKeys: USDS_UNISWAP_V4_UPSTREAM_KEYS,
        },
      },
    };
  } catch {
    return rejectUpstream("state-malformed");
  }
}
