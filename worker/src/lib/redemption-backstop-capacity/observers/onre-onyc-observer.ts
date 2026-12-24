import { parseAbi, toFunctionSelector } from "viem/utils";
import { SAME_NOTIONAL_EXIT_REQUEST_POLICY } from "@shared/lib/redemption-backstop-scoring";
import { abiObservation } from "../../reserve-observation/evm-observation-plan";
import { observerFields } from "./executable-redemption-observer-helpers";
import { fail, readStateWithPlan, type ExecutableRedemptionObservation, type ExecutableRedemptionObserverDescriptor } from "./executable-redemption-read-client";

const COIN_ID = "onyc-onre";
const DIAMOND = "0xf199fc4f70a020745c41aa452a0dc43db9a2ca2d";
const OFFER_FACET = "0xb92ea0ac8a01226cece07f7b4386a2022bb88763";
const ONYC = "0xad6cbfc79da040713bffb939f16927c15badc837";
const USDG = "0xe343167631d89b6ffc58b88d6b7fb0228795491d";
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
/** keccak256(seed, ONyc, USDG, permissionless flow): the only ONyc-to-USDG offer the Diamond holds. */
const SELL_OFFER_ID = "0x86092dbbf68dd31d80637436a5709cacee0b8dfc80749269d769089ca48b1535";
const IDENTITIES = [
  { address: DIAMOND, codeHash: "0xbf5ae68cef99ea0923d83f92bfb3d707385e0432da5fa4c114862780088c724c" },
  { address: OFFER_FACET, codeHash: "0xea78ccbdb964640a77ab191cdc0b765545b2bbef0361b07c00a1e491e59dbcf2" },
] as const;
/** Whole ONyc. The haircut only grows with size, so the largest affordable rung also bounds every smaller sale. */
const SALE_SIZES = [10_000, 25_000, 50_000, 100_000, 200_000, 300_000, 500_000, 750_000, 1_000_000, 1_250_000, 1_500_000, 2_000_000, 3_000_000, 5_000_000] as const;
/** Rounds Ethereum gas up: 1 bp of the smallest scored request (100,000 USD) is 10 USD. */
const GAS_ALLOWANCE_BPS = 1;
const ABI = parseAbi([
  "struct Accounting { uint256 price; uint256 grossInputAmount; uint256 feeAmount; uint256 netInputAmount; uint256 amountOut; uint256 liquidityRefillAmount; uint256 proceedsAmount; }",
  "struct Offer { address tokenIn; uint8 flow; uint8 direction; bytes32 quoterId; bytes32 feeConfigId; bytes32 proceedsVaultId; bytes32 liquidityVaultId; address tokenOut; uint8 tokenOutDecimals; uint8 tokenInDecimals; bool enabled; bool exists; }",
  "function previewExecution(bytes32 offerConfigId, uint256 grossInputAmount) view returns (Accounting)",
  "function getOfferConfig(bytes32 offerConfigId) view returns (Offer)",
  "function appConfig() view returns (bool isKilled, address approver1, address approver2)",
  "function permissionlessSettlementAccount() view returns (address)",
  "function facetAddress(bytes4 selector) view returns (address)",
  "function balanceOf(address account) view returns (uint256)",
]);
const PREVIEW_SELECTOR = toFunctionSelector("previewExecution(bytes32,uint256)");
const field = observerFields(ABI);

interface Accounting { price: bigint; grossInputAmount: bigint; amountOut: bigint }
interface Offer { tokenIn: string; flow: number; direction: number; tokenOut: string; tokenOutDecimals: number; tokenInDecimals: number; enabled: boolean }

/**
 * USDG that any holder can take out of OnRe's Ethereum vault in one sale within
 * the shared cost limit. The vault balance overstates this: its haircut climbs
 * steeply, and past a point a larger sale returns less USDG. Every affordable size
 * is kept, because a USDG price below par shrinks the largest one.
 */
export const observeOnreOnyc: ExecutableRedemptionObserverDescriptor["observe"] = async (blockNumber, blockTimestamp, rpcOptions, client, ctx, signal) => {
  const read = <const Fields extends Parameters<typeof readStateWithPlan>[2]>(label: string, fields: Fields, identities: Parameters<typeof readStateWithPlan>[3]) =>
    readStateWithPlan(COIN_ID, label, fields, identities, blockNumber, rpcOptions, client, ctx, signal);
  const { values: s } = await read("onyc-offer-state", [
    field("offer", DIAMOND, "getOfferConfig", [SELL_OFFER_ID]),
    field("app", DIAMOND, "appConfig"),
    field("settlement-account", DIAMOND, "permissionlessSettlementAccount"),
    field("offer-facet", DIAMOND, "facetAddress", [PREVIEW_SELECTOR]),
    field("vault-usdg", USDG, "balanceOf", [DIAMOND]),
  ], IDENTITIES);
  const offer = s.offer as Offer;
  if (offer.tokenIn.toLowerCase() !== ONYC || offer.tokenOut.toLowerCase() !== USDG || offer.flow !== 1 || offer.direction !== 1 ||
      offer.tokenInDecimals !== 9 || offer.tokenOutDecimals !== 6 || (s["offer-facet"] as string).toLowerCase() !== OFFER_FACET) {
    fail(COIN_ID, "offer or facet identity drift");
  }
  const [killed] = s.app as readonly [boolean, string, string];
  const closed = killed || !offer.enabled || s["settlement-account"] === ZERO_ADDRESS;

  const sales: NonNullable<ExecutableRedemptionObservation["sales"]>[number][] = [];
  let smallestCostBps: number | null = null;
  if (!closed) {
    const { values: quotes } = await read("onyc-sale-quotes", SALE_SIZES.map((size, index) => abiObservation({
      label: `preview-${size}`, contract: DIAMOND, abi: ABI, functionName: "previewExecution", args: [SELL_OFFER_ID, BigInt(size) * 10n ** 9n],
      // A sale beyond the vault or its price wall reverts. The smallest one must always answer.
      ...(index > 0 ? { allowFailure: true, optional: true as const } : {}),
    })), []);
    for (const size of SALE_SIZES) {
      const quote = quotes[`preview-${size}`] as Accounting | null;
      if (!quote) break;
      const value = (quote.price * quote.grossInputAmount) / 10n ** 12n;
      if (quote.grossInputAmount !== BigInt(size) * 10n ** 9n || value <= 0n || quote.amountOut > value || quote.amountOut > (s["vault-usdg"] as bigint)) {
        fail(COIN_ID, "sale quote does not reconcile");
      }
      // Rounded up at 0.01 bp, the finest step a page prints.
      const costBps = Number(((value - quote.amountOut) * 1_000_000n + value - 1n) / value) / 100;
      smallestCostBps ??= costBps;
      if (costBps + GAS_ALLOWANCE_BPS > SAME_NOTIONAL_EXIT_REQUEST_POLICY.maxCostBps) break;
      sales.unshift({
        capacityRaw: quote.amountOut, feeBps: costBps, allInFeeBps: costBps + GAS_ALLOWANCE_BPS, routeStatus: "open",
        routeStatusReason: `One sale of ${size.toLocaleString("en-US")} ONyc on Ethereum is quoted at ${costBps} bps including the haircut`,
        diagnostics: { saleOnyc: size },
      });
    }
  }
  sales.push({
    capacityRaw: 0n, feeBps: smallestCostBps, allInFeeBps: smallestCostBps == null ? null : smallestCostBps + GAS_ALLOWANCE_BPS,
    routeStatus: closed ? "paused" : "degraded",
    routeStatusReason: closed ? "OnRe has switched off instant ONyc sales on Ethereum" : "Even a 10,000 ONyc sale on Ethereum is quoted above the cost limit",
    diagnostics: { saleOnyc: null },
  });
  return {
    ...sales[0]!,
    sales,
    capacityState: closed ? "closed" : "measured",
    capacityKind: "live-direct-bounded",
    capacitySource: "onre-ethereum-offer-quote-within-cost-limit",
    freshnessKind: "same-run-onchain",
    routeStatusSource: "onchain",
    underlyingDecimals: 6,
    settlementDelaySec: 0,
    holderEligibility: "any-holder",
    outputAssetKeys: ["usdg-paxos"],
    blockNumber,
    sourceTimestamp: blockTimestamp,
    sourceUrls: [
      "https://docs.onre.finance/technical-resources/redemptions-and-onchain-liquidity",
      ...IDENTITIES.map(({ address }) => `https://etherscan.io/address/${address}#code`),
    ],
    diagnostics: {
      outputAssetAddress: USDG, diamond: DIAMOND, offerConfigId: SELL_OFFER_ID,
      vaultUsdgRaw: (s["vault-usdg"] as bigint).toString(), ...sales[0]!.diagnostics,
      costLimitBps: SAME_NOTIONAL_EXIT_REQUEST_POLICY.maxCostBps, smallestSaleCostBps: smallestCostBps, solanaVaultCounted: false,
    },
  };
};
