import { parseAbi } from "viem/utils";
import type { Abi } from "abitype";
import type { ReserveSlice } from "@shared/types/reserves";
import { DASHBOARD_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { mapWithConcurrency } from "../../lib/concurrency";
import { abiObservation, executeEvmObservationPlan, pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import type { AdapterContext, AdapterFn } from "./types";
import { chainlinkFeedCalls, parseChainlinkFeed } from "./chainlink-feed";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  fetchDefiLlamaPrices,
  fetchOnchainMulticall3,
  requireOnchainInput,
  reserveInfoWarning,
  slicesFromValues,
  unverifiedFreshnessMetadata,
  verifiedFreshnessMetadata,
} from "./helpers";

const ADAPTER_KEY = "re-metrics";

type TokenKey = "susde" | "usde" | "usdc" | "usdt";
const TOKENS: Record<TokenKey, { name: string; risk: ReserveSlice["risk"]; priceAddress: string }> = {
  susde: { name: "sUSDe (delta-neutral ETH basis)", risk: "high", priceAddress: "0x9d39a5de30e57443bff2a8307a4256c8797a3497" },
  usde: { name: "USDe (delta-neutral ETH basis)", risk: "high", priceAddress: "0x4c9edd5852cd905f086c759e8383e09bff1e68b3" },
  usdc: { name: "USDC reserves", risk: "low", priceAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
  usdt: { name: "USDT reserves", risk: "low", priceAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7" },
};

const SHARED_CUSTODY = "0x295f67fdb21255a3db82964445628a706fbe689e";
const REDEMPTION_VAULT = "0x5c454f5526e41fbe917b63475cd8ca7e4631b147";
/** Capital layers, custody and redemption wallets from docs.re.xyz/protocol/smart-contract-addresses. */
const BOOKS: ReadonlyArray<{
  chain: string;
  tokens: Partial<Record<TokenKey, { address: string; decimals: number }>>;
  holders: readonly string[];
}> = [
  {
    chain: "ethereum",
    tokens: {
      susde: { address: TOKENS.susde.priceAddress, decimals: 18 },
      usde: { address: TOKENS.usde.priceAddress, decimals: 18 },
      usdc: { address: TOKENS.usdc.priceAddress, decimals: 6 },
      usdt: { address: TOKENS.usdt.priceAddress, decimals: 6 },
    },
    holders: [
      "0x4691c475be804fa85f91c2d6d0adf03114de3093", "0xe1886be2ba8b2496c2044a77516f63a734193082", SHARED_CUSTODY,
      "0xd4374008c88321eb2e59abd311156c44b25831e9", REDEMPTION_VAULT, "0x9ea38e09f41a9de53972a68268ba0dcc6d2fadf8",
    ],
  },
  {
    chain: "base",
    tokens: {
      susde: { address: "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2", decimals: 18 },
      usdc: { address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6 },
    },
    holders: [
      "0xd75ea2fd3d00399df7b7241ab7a189085ab2ede9", SHARED_CUSTODY,
      "0x9ab62aebabe738ab233c447eedce88d1d0a61fe3", "0x19aff1c007397bdb7f82bda18151c28ab4335896",
    ],
  },
  {
    chain: "arbitrum",
    tokens: {
      susde: { address: "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2", decimals: 18 },
      usdc: { address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6 },
      usdt: { address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", decimals: 6 },
    },
    holders: [
      "0x802edbb1ec20548a4388abc337e4011718eb0291", SHARED_CUSTODY,
      "0xfd4016ea13ca8acc04a11a99702df076a4d3b852", "0xfb602cb83c9c15b4cc49340dc9ad7a8c23754bb0",
    ],
  },
  {
    chain: "avalanche",
    tokens: {
      usdc: { address: "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e", decimals: 6 },
      usdt: { address: "0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7", decimals: 6 },
    },
    holders: [
      "0xb22a8533e6cd81598f82514a42f0b3161745fbe1", SHARED_CUSTODY,
      "0xe13292f97e38da0c64398de5e0bfc95180de9d23", "0x4f1ff9b995472b27a6bafec967986f35bf1adae4",
    ],
  },
];

/** "Re Offchain Reserves": the off-chain capital The Network Firm attests daily through Chainlink. */
const OFFCHAIN_FEED = { chain: "avalanche", address: "0xc79a363a3f849d8b3f6a1932f748ea9d4fb2f607" };
/** Curve reUSD/sUSDe LP held in custody. Its virtual price already applies both token rates. */
const CURVE_LP = "0x5c2ab69eb2bf12a2f4572d178687bd4660512972";
const REDEMPTION_GATEWAY = "0x8aeb9453ef22cb38abc7a3af9c208f65c1bfe31e";
const INSTANT_REDEMPTION = "0xa31deebb3680a3007120e74bcbdf4df36f042a40";
const PAYOUT_REGISTRY = "0xf788624278dc0d5b4e494f834932e6938aa2bdc3";
const GATEWAY_INSTANT_MODE = 1;
/** Wallet balances are current state: an RPC head this far behind cannot sit beside today's off-chain report. */
const MAX_BLOCK_AGE_SEC = 10 * 60;

const ABI: Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function get_virtual_price() view returns (uint256)",
  "function currentMode() view returns (uint8)",
  "function instantRedemption() view returns (address)",
  "function activePayoutToken() view returns (address)",
  "function availableBalance(address) view returns (uint256)",
  "function getRemainingDailyLimit() view returns (uint256)",
  "function getRemainingUserLimit(address) view returns (uint256)",
  "function paused() view returns (bool)",
  "function feeBps() view returns (uint16)",
  "function maxRedemption() view returns (uint256)",
]);

const field = (label: string, contract: string, functionName: string, args?: readonly unknown[]) =>
  abiObservation({ label, contract, abi: ABI, functionName, args });
/** A failed route read withholds capacity only; it never withholds the reserve book. */
const routeField = (label: string, contract: string, functionName: string, args?: readonly unknown[]) =>
  abiObservation({ label, contract, abi: ABI, functionName, args, optional: true, allowFailure: true });

async function readBook(book: (typeof BOOKS)[number], signal: AbortSignal, ctx: AdapterContext | undefined) {
  const { chain } = book;
  const plan = await pinnedBlockPlan({ chain, signal, ctx: { ...ctx, observedBlock: undefined } });
  const tokens = Object.entries(book.tokens) as Array<[TokenKey, { address: string; decimals: number }]>;
  const { values } = await executeEvmObservationPlan({
    adapterKey: ADAPTER_KEY,
    fields: [
      ...tokens.flatMap(([key, { address }]) => book.holders.map((holder) => field(`${key}:${holder}`, address, "balanceOf", [holder]))),
      ...(chain === "ethereum" ? [
        field("lp-balance", CURVE_LP, "balanceOf", [SHARED_CUSTODY]),
        field("lp-virtual-price", CURVE_LP, "get_virtual_price"),
        routeField("mode", REDEMPTION_GATEWAY, "currentMode"),
        routeField("module", REDEMPTION_GATEWAY, "instantRedemption"),
        routeField("payout", PAYOUT_REGISTRY, "activePayoutToken"),
        routeField("available", REDEMPTION_VAULT, "availableBalance", [TOKENS.susde.priceAddress]),
        routeField("daily", INSTANT_REDEMPTION, "getRemainingDailyLimit"),
        // A wallet that has not redeemed today, so its full daily allowance.
        routeField("wallet", INSTANT_REDEMPTION, "getRemainingUserLimit", [`0x${"0".repeat(40)}`]),
        routeField("gateway-paused", REDEMPTION_GATEWAY, "paused"),
        routeField("module-paused", INSTANT_REDEMPTION, "paused"),
        routeField("fee", INSTANT_REDEMPTION, "feeBps"),
        // Largest reUSD value one call accepts, in USD with 18 decimals. A role holder can change it.
        routeField("transaction", INSTANT_REDEMPTION, "maxRedemption"),
      ] : []),
    ],
    read: (calls) => fetchOnchainMulticall3({ calls, chain, signal, ctx: plan.ctx }),
  });
  return {
    block: plan.observedBlock,
    values: values as Record<string, unknown>,
    amounts: tokens.map(([key, { decimals }]) => [key, book.holders.reduce(
      (sum, holder) => sum + decimalNumberFromBigInt(values[`${key}:${holder}`] as bigint, decimals), 0,
    )] as const),
  };
}

function buildRedemption({ block, values }: Awaited<ReturnType<typeof readBook>>, susdePrice: number) {
  const { mode, module, payout, available, daily, wallet, fee, transaction, "gateway-paused": gatewayPaused, "module-paused": modulePaused } = values;
  if (typeof mode !== "number" || typeof fee !== "number" || typeof gatewayPaused !== "boolean" || typeof modulePaused !== "boolean" ||
      typeof available !== "bigint" || typeof daily !== "bigint" || typeof wallet !== "bigint" || typeof transaction !== "bigint" ||
      String(module).toLowerCase() !== INSTANT_REDEMPTION || String(payout).toLowerCase() !== TOKENS.susde.priceAddress) {
    const redemptionHoldBlocked = (module != null && String(module).toLowerCase() !== INSTANT_REDEMPTION) ||
      (payout != null && String(payout).toLowerCase() !== TOKENS.susde.priceAddress) ||
      (mode != null && mode !== GATEWAY_INSTANT_MODE) || gatewayPaused === true || modulePaused === true ||
      [available, daily, wallet, transaction].includes(0n);
    return { availableUsd: undefined, redemption: undefined, redemptionHoldBlocked };
  }
  const open = mode === GATEWAY_INSTANT_MODE && !gatewayPaused && !modulePaused;
  // The payout leaves the vault only; the custody wallet refills it later.
  const payable = [daily, wallet].reduce((lowest, limit) => (limit < lowest ? limit : lowest), available);
  const availableUsd = open ? decimalNumberFromBigInt(payable, 18) * susdePrice : 0;
  return { availableUsd, redemptionHoldBlocked: false, ...buildRedemptionSnapshotMetadata({
    // The route is one atomic call, so inventory above the transaction limit cannot fill a larger request.
    capacityUsd: Math.min(availableUsd, decimalNumberFromBigInt(transaction, 18)),
    capacityKind: "live-direct-bounded",
    freshnessKind: "same-run-onchain",
    sourceTimestamp: block.timestamp,
    blockNumber: block.number,
    executionChain: "ethereum",
    routeStatus: open ? "open" : "paused",
    routeStatusSource: "onchain",
    routeObserved: true,
    routeStatusReason: open
      ? "Instant redemption is open to approved holders"
      : "Instant redemption is paused or replaced by a redemption window",
    holderEligibility: "verified-customer",
    settlementDelaySec: 0,
    feeBps: fee,
    outputAssetKeys: ["susde-ethena"],
    sourceUrls: ["https://docs.re.xyz/protocol/smart-contract-addresses.md", `https://etherscan.io/address/${REDEMPTION_GATEWAY}`],
  }) };
}

/**
 * Protocol-wide Re book: attested off-chain capital plus every documented wallet.
 * It backs reUSD and reUSDe together, so no slice links to a tracked coin.
 */
export const fetchReMetricsReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  requireOnchainInput(config.inputs.primary, ADAPTER_KEY);
  const now = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  const [books, feedResults, { prices, warnings, observations }] = await Promise.all([
    mapWithConcurrency(BOOKS, 4, (book) => readBook(book, signal, ctx)),
    fetchOnchainMulticall3({ calls: chainlinkFeedCalls(OFFCHAIN_FEED.address), chain: OFFCHAIN_FEED.chain, signal, ctx: { ...ctx, observedBlock: undefined } }),
    fetchDefiLlamaPrices(
      Object.entries(TOKENS).map(([key, { priceAddress }]) => ({ key, chain: "ethereum", address: priceAddress })), signal, ctx,
    ),
  ]);
  const price = (key: TokenKey) => {
    const value = prices.get(key);
    if (value == null) throw new Error(`${ADAPTER_KEY}: missing price for ${key}`);
    return value;
  };
  const feed = parseChainlinkFeed(feedResults, "chainlink-por", now, DASHBOARD_SOURCE_MAX_AGE_SEC);
  const blockTimes = books.map(({ block }) => block.timestamp);
  if (blockTimes.some((time) => !(time >= now - MAX_BLOCK_AGE_SEC && time <= now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC))) {
    throw new Error(`${ADAPTER_KEY}: block clock outside the ${MAX_BLOCK_AGE_SEC}s budget`);
  }
  // One quote without an admissible clock leaves the date of the whole book unproven.
  const quoteTimes = [...observations.values()].map(({ quoteTimestamp }) =>
    quoteTimestamp != null && quoteTimestamp <= now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC ? quoteTimestamp : NaN);
  const bookTime = Math.min(feed.updatedAt, ...blockTimes, ...quoteTimes);
  const freshness = Number.isNaN(bookTime)
    ? unverifiedFreshnessMetadata(ADAPTER_KEY, "A token quote carries no usable timestamp") : verifiedFreshnessMetadata(bookTime);
  const offchainCapitalUsd = decimalNumberFromBigInt(feed.answer, feed.decimals);
  const tokenUsd = Object.fromEntries((Object.keys(TOKENS) as TokenKey[]).map((key) => [key, price(key) * books
    .flatMap(({ amounts }) => amounts).reduce((sum, [token, amount]) => sum + (token === key ? amount : 0), 0)])) as Record<TokenKey, number>;
  const ethereum = books[0];
  const lpUsd = decimalNumberFromBigInt(ethereum.values["lp-balance"] as bigint, 18)
    * decimalNumberFromBigInt(ethereum.values["lp-virtual-price"] as bigint, 18);
  const { availableUsd, redemption, redemptionHoldBlocked } = buildRedemption(ethereum, price("susde"));

  return {
    ...(redemptionHoldBlocked ? { redemptionHoldBlocked } : {}),
    slices: slicesFromValues([
      { value: offchainCapitalUsd, sourceKey: "re-metrics:offchain-capital", name: "Off-chain insurance / reinsurance capital", risk: "medium" as const },
      ...(Object.keys(TOKENS) as TokenKey[]).map((key) => ({
        value: tokenUsd[key], sourceKey: `re-metrics:token:${key}`, name: TOKENS[key].name, risk: TOKENS[key].risk,
      })),
      { value: lpUsd, sourceKey: "re-metrics:token:reusd/susde", name: "reUSD / sUSDe LP position", risk: "high" as const },
    ].filter(({ value }) => value > 0).sort((left, right) => right.value - left.value), null),
    warnings: [
      ...warnings,
      // The wallets back reUSD and reUSDe together, and no source allocates the
      // pooled off-chain capital or its loss order between them.
      reserveInfoWarning(
        "re-metrics-token-attribution-withheld",
        "Protocol-pooled composition remains unlinked: token-attributed off-chain backing and tranche waterfall are unavailable",
      ),
      ...(redemption ? [] : [reserveInfoWarning(
        "re-metrics-redemption-incomplete",
        "Instant redemption state was unreadable or changed identity; route capacity withheld",
      )]),
    ],
    metadata: {
      compositionScope: "protocol-pooled",
      tokenAttribution: "withheld-offchain-denominator-and-tranche-waterfall",
      offchainCapitalUsd,
      totalReserveUsd: offchainCapitalUsd + lpUsd + Object.values(tokenUsd).reduce((sum, value) => sum + value, 0),
      stableAssetUsd: tokenUsd.usdc + tokenUsd.usdt,
      ...freshness,
      ...(redemption ? { redemption } : {}),
      details: {
        ...("details" in freshness ? freshness.details : {}),
        observedBlocks: books.map(({ block }) => block),
        ...(availableUsd != null ? { redemptionAvailableUsd: availableUsd } : {}),
      },
    },
  };
};
