import { observerFields } from "./executable-redemption-observer-helpers";
import { parseAbi, toFunctionSelector } from "viem/utils";
import { fail, readStateWithPlan, type ExecutableRedemptionObserverDescriptor } from "./executable-redemption-read-client";

const COIN_ID = "mai-qidao";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const MORPHO_PSM_HASH = "0x04d7768c47548394554f4d2f5e11cd9721cc0899a470bd03e722b75099c16520";
// The Base PSMs in QiDao's contract registry. None is a proxy, so the pinned
// code also fixes the wait: scheduleWithdraw stamps block time plus 3 days.
const PSMS = [
  { address: "0x83d41737d086033a9c3ace2f1ad9350d7d91cf02", codeHash: "0xb4840ab65ae78eacda99bb3b94446d681c55f94ce5a73551639ef50fa4195d56", gem: "0xef6ed674486e54507d0f711c0d388bd8a1552e6f", kind: "beefy" },
  { address: "0x88960e693ce3bd88e8b46450097ab9ec25b6cd4c", codeHash: MORPHO_PSM_HASH, gem: "0xc0c5689e6f4d256e861f65465b691aeecc0deb12", kind: "erc4626" },
  { address: "0x19286b2786b0abd65334cc054f5763b95fd39022", codeHash: MORPHO_PSM_HASH, gem: "0xbeef010f9cb27031ad51e3333f9af9c6b1228183", kind: "erc4626" },
] as const;
const SETTLEMENT_DELAY_SEC = 259_200;
/** Rounds gas up: 1 bp of the smallest scored request (100,000 USD) is 10 USD.
 * Base receipts reviewed 2026-12-24 used under 310,000 gas to request and under
 * 600,000 to claim, at most 0.00001 ETH together. */
const GAS_ALLOWANCE_BPS = 1;
const ABI = parseAbi([
  "function totalStableLiquidity() view returns (uint256)",
  "function totalQueuedLiquidity() view returns (uint256)",
  "function withdrawalFee() view returns (uint256)",
  "function decimalDifference() view returns (uint256)",
  "function underlying() view returns (address)",
  "function gem() view returns (address)",
  "function stopped() view returns (bool)",
  "function upgradeTime() view returns (uint256)",
  "function paused(bytes4) view returns (bool)",
  "function maxWithdraw(address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function balance() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);
const REQUEST_SELECTOR = toFunctionSelector("scheduleWithdraw(uint256)");
const CLAIM_SELECTOR = toFunctionSelector("withdraw()");
const field = observerFields(ABI);
const min = (left: bigint, right: bigint) => (left < right ? left : right);

/** USDC that new MAI withdrawal requests can still claim on Base, net of requests already queued. */
export const observeMaiPsmQueue: ExecutableRedemptionObserverDescriptor["observe"] = async (blockNumber, blockTimestamp, rpcOptions, client, ctx, signal) => {
  const { values: s } = await readStateWithPlan(COIN_ID, "mai-psm-state", PSMS.flatMap(({ address, gem, kind }, i) => [
    field(`${i}-liquidity`, address, "totalStableLiquidity"),
    field(`${i}-queued`, address, "totalQueuedLiquidity"),
    field(`${i}-fee`, address, "withdrawalFee"),
    field(`${i}-decimals`, address, "decimalDifference"),
    field(`${i}-usdc`, address, "underlying"),
    field(`${i}-gem`, address, "gem"),
    field(`${i}-stopped`, address, "stopped"),
    field(`${i}-upgrade`, address, "upgradeTime"),
    field(`${i}-request-paused`, address, "paused", [REQUEST_SELECTOR]),
    field(`${i}-claim-paused`, address, "paused", [CLAIM_SELECTOR]),
    ...(kind === "erc4626"
      ? [field(`${i}-redeemable`, gem, "maxWithdraw", [address])]
      : [field(`${i}-shares`, gem, "balanceOf", [address]), field(`${i}-assets`, gem, "balance"), field(`${i}-supply`, gem, "totalSupply")]),
  ]), PSMS, blockNumber, rpcOptions, client, ctx, signal);

  const psms = PSMS.map(({ address, gem, kind }, i) => {
    if ((s[`${i}-usdc`] as string).toLowerCase() !== USDC || (s[`${i}-gem`] as string).toLowerCase() !== gem || s[`${i}-decimals`] !== 12n) {
      fail(COIN_ID, `PSM ${address} output or vault identity drift`);
    }
    const liquidity = s[`${i}-liquidity`] as bigint;
    const queued = s[`${i}-queued`] as bigint;
    const feeBps = s[`${i}-fee`] as bigint;
    if (queued > liquidity || feeBps > 10_000n) fail(COIN_ID, `PSM ${address} accounting is out of range`);
    if (kind === "beefy" && s[`${i}-supply`] === 0n) fail(COIN_ID, `PSM ${address} vault supply is zero`);
    const redeemable = kind === "erc4626"
      ? s[`${i}-redeemable`] as bigint
      : (s[`${i}-shares`] as bigint) * (s[`${i}-assets`] as bigint) / (s[`${i}-supply`] as bigint);
    const funded = min(liquidity, redeemable);
    // The PSM's own guard: a scheduled shutdown closes both calls at upgradeTime,
    // and a request made now is only claimable after the wait.
    const closed = s[`${i}-request-paused`] === true || s[`${i}-claim-paused`] === true ||
      (s[`${i}-stopped`] === true && BigInt(blockTimestamp + SETTLEMENT_DELAY_SEC) > (s[`${i}-upgrade`] as bigint));
    return { address, liquidity, queued, redeemable, feeBps, closed, available: closed || funded <= queued ? 0n : funded - queued };
  });
  const open = psms.filter((psm) => !psm.closed);
  const available = psms.reduce((sum, psm) => sum + psm.available, 0n);
  const feeBps = open.length > 0 ? Number(open.reduce((max, psm) => (psm.feeBps > max ? psm.feeBps : max), 0n)) : null;
  return {
    capacityRaw: available,
    capacityState: open.length > 0 ? "measured" : "closed",
    capacityKind: "live-direct-bounded",
    capacitySource: "mai-base-psm-liquidity-net-of-queue",
    freshnessKind: "same-run-onchain",
    routeStatusSource: "onchain",
    routeStatus: open.length === 0 ? "paused" : available > 0n ? "open" : "degraded",
    routeStatusReason: open.length === 0
      ? "Every Base PSM blocks new MAI withdrawal requests or their claims"
      : available > 0n
        ? "Any holder can request USDC from the Base PSMs and claim it after 3 days"
        : "Requests already queued cover all USDC in the Base PSMs",
    underlyingDecimals: 6,
    settlementDelaySec: SETTLEMENT_DELAY_SEC,
    feeBps,
    allInFeeBps: feeBps == null ? null : Math.min(feeBps + GAS_ALLOWANCE_BPS, 10_000),
    holderEligibility: "any-holder",
    outputAssetKeys: ["usdc-circle"],
    blockNumber,
    sourceTimestamp: blockTimestamp,
    sourceUrls: [
      "https://docs.mai.finance/docs/functions/smart-contract-addresses",
      "https://docs.mai.finance/docs/peg-stability-module",
      ...PSMS.map(({ address }) => `https://basescan.org/address/${address}#readContract`),
    ],
    diagnostics: {
      outputAssetAddress: USDC,
      psms: psms.map((psm) => ({
        address: psm.address, liquidityRaw: psm.liquidity.toString(), queuedRaw: psm.queued.toString(),
        redeemableRaw: psm.redeemable.toString(), availableRaw: psm.available.toString(), closed: psm.closed,
      })),
    },
  };
};
