import { parseAbi, toFunctionSelector } from "viem/utils";
import { fixedPointFeeBpsCeil, observerFields, type ProxyIdentity } from "./executable-redemption-observer-helpers";
import { fail, readStateWithPlan, type ExecutableRedemptionObserverDescriptor } from "./executable-redemption-read-client";

const COIN_ID = "mf-one-midas";
const VAULT = "0x44b0440e35c596e858cea433d0d82f5a985fd19c";
const MTBILL_VAULT = "0x569d7dccbf6923350521ecbc28a555a500c4f0ec";
const USTB_REDEMPTION = "0x4c21b7577c8fe8b0b0669165ee7c8f67fa1454cf";
const MF_ONE_RATE = "0xcf4e49f5e750af8f2f9aa1642b68e5839d9c1c00";
/** The published mF-ONE NAV feed. A vault pointed at another feed would pay a different price. */
const MF_ONE_NAV_FEED = "0x8d51dbc85ceef637c97d02bdaabb5e274850e68c";
const MTBILL_RATE = "0xfcee9754e8c375e145303b7ce7beca3201734a2b";
const MF_ONE = "0x238a700ed6165261cf8b2e544ba797bc11e466ba";
const MTBILL = "0xdd629e5241cbc5919847783e6c96b2de4754e438";
const USTB = "0x43415eb6ff9db7e26a15b704e7a3edce97d31c4e";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const MIDAS_PROXY_HASH = "0x4d9be648c5bf39973670d9f8b481d5d0b971e6a2db2deccc6b98cde21c5dd83e";
const IDENTITIES: readonly ProxyIdentity[] = [
  { address: VAULT, codeHash: MIDAS_PROXY_HASH, implementationAddress: "0x2118d1d95f82b0778c9335eafb3a65838c4d8067", implementationCodeHash: "0xb05e72e3b2e0bb680da7239e762579faf4947a1f1a8aee21edf3ad822774a0c5" },
  { address: MTBILL_VAULT, codeHash: MIDAS_PROXY_HASH, implementationAddress: "0x489a797714708cf088d158714a376d8ff740d701", implementationCodeHash: "0x27aa9964035b78cbd935b5078164e33daca6a38039de584e1928c91870f502bf" },
  { address: USTB_REDEMPTION, codeHash: "0x0152b23450922d29cceffd85359ef2ee89f34c31bedd8e30ca26db0a55951ceb", implementationAddress: "0x8efba8af37af48d2e0a04b0aae60f0e9bc8de007", implementationCodeHash: "0xf8e6a670dbe39b91950adea0c5474f20256465a32c31b9f8a9a2e649ea8dd26d" },
];
const WAD = 10n ** 18n;
/** Midas counts allowances and rates in 18 decimals; USDC has 6. */
const USDC_SCALE = 10n ** 12n;
/** Rounds Ethereum gas up: 1 bp of the smallest scored request (100,000 USD) is 10 USD. */
const GAS_ALLOWANCE_BPS = 1;
const ABI = parseAbi([
  "function paused() view returns (bool)",
  "function fnPaused(bytes4 selector) view returns (bool)",
  "function instantFee() view returns (uint256)",
  "function instantDailyLimit() view returns (uint256)",
  "function dailyLimits(uint256 day) view returns (uint256)",
  "function tokensConfig(address token) view returns (address dataFeed, uint256 fee, uint256 allowance, bool stable)",
  "function waivedFeeRestriction(address account) view returns (bool)",
  "function mToken() view returns (address)",
  "function mTokenDataFeed() view returns (address)",
  "function redemptionVault() view returns (address)",
  "function ustbRedemption() view returns (address)",
  "function aggregator() view returns (address)",
  "function getDataInBase18() view returns (uint256)",
  "function maxUstbRedemptionAmount() view returns (uint256 superstateTokenAmount, uint256 usdPerUstbChainlinkRaw)",
  "function redemptionFee() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);
const REDEEM_INSTANT = toFunctionSelector("redeemInstant(address,uint256,uint256)");
const field = observerFields(ABI);
const min = (...values: bigint[]) => values.reduce((low, value) => (value < low ? value : low));

type TokenConfig = readonly [dataFeed: string, fee: bigint, allowance: bigint, stable: boolean];

/**
 * USDC an approved holder can take out of Midas's mF-ONE vault at once. The
 * vault keeps no USDC: it burns its own mTBILL, whose vault in turn sells USTB
 * to Superstate. Every step of that chain has its own limit.
 */
export const observeMidasMfOneInstant: ExecutableRedemptionObserverDescriptor["observe"] = async (blockNumber, blockTimestamp, rpcOptions, client, ctx, signal) => {
  const day = BigInt(Math.floor(blockTimestamp / 86_400));
  const vaultFields = <const Prefix extends "vault" | "mtbill">(prefix: Prefix, contract: string) => [
    field(`${prefix}-paused`, contract, "paused"),
    field(`${prefix}-instant-paused`, contract, "fnPaused", [REDEEM_INSTANT]),
    field(`${prefix}-daily-limit`, contract, "instantDailyLimit"),
    field(`${prefix}-daily-used`, contract, "dailyLimits", [day]),
    field(`${prefix}-usdc-config`, contract, "tokensConfig", [USDC]),
    field(`${prefix}-usdc`, USDC, "balanceOf", [contract]),
    field(`${prefix}-token`, contract, "mToken"),
    field(`${prefix}-rate-feed`, contract, "mTokenDataFeed"),
  ];
  const { values: s } = await readStateWithPlan(COIN_ID, "mfone-instant-state", [
    ...vaultFields("vault", VAULT),
    ...vaultFields("mtbill", MTBILL_VAULT),
    field("vault-fee", VAULT, "instantFee"),
    field("vault-next", VAULT, "redemptionVault"),
    field("vault-nav-feed", MF_ONE_RATE, "aggregator"),
    field("vault-rate", MF_ONE_RATE, "getDataInBase18"),
    field("vault-mtbill", MTBILL, "balanceOf", [VAULT]),
    field("mtbill-rate", MTBILL_RATE, "getDataInBase18"),
    field("mtbill-fee-waived", MTBILL_VAULT, "waivedFeeRestriction", [VAULT]),
    field("mtbill-next", MTBILL_VAULT, "ustbRedemption"),
    field("mtbill-ustb", USTB, "balanceOf", [MTBILL_VAULT]),
    field("ustb-paused", USTB_REDEMPTION, "paused"),
    field("ustb-fee", USTB_REDEMPTION, "redemptionFee"),
    field("ustb-max", USTB_REDEMPTION, "maxUstbRedemptionAmount"),
  ], IDENTITIES, blockNumber, rpcOptions, client, ctx, signal);
  const amount = (label: string) => s[label] as bigint;
  const flag = (label: string) => s[label] as boolean;
  for (const [label, expected] of [
    ["vault-token", MF_ONE], ["vault-rate-feed", MF_ONE_RATE], ["vault-nav-feed", MF_ONE_NAV_FEED], ["vault-next", MTBILL_VAULT],
    ["mtbill-token", MTBILL], ["mtbill-rate-feed", MTBILL_RATE], ["mtbill-next", USTB_REDEMPTION],
  ] as const) {
    if ((s[label] as string).toLowerCase() !== expected) fail(COIN_ID, `${label} identity drift`);
  }
  const vaultConfig = s["vault-usdc-config"] as TokenConfig;
  const mtbillConfig = s["mtbill-usdc-config"] as TokenConfig;
  if (!vaultConfig[3] || !mtbillConfig[3]) fail(COIN_ID, "USDC is no longer paid at one dollar");
  if (amount("vault-rate") <= 0n || amount("mtbill-rate") <= 0n) fail(COIN_ID, "redemption rate is not positive");

  const remaining = (prefix: "vault" | "mtbill") => {
    const left = amount(`${prefix}-daily-limit`) - amount(`${prefix}-daily-used`);
    return left > 0n ? left : 0n;
  };
  // Superstate sells USTB for USDC only while its fee is zero: the mTBILL vault reverts otherwise.
  const [ustbMax, ustbPrice] = s["ustb-max"] as readonly [bigint, bigint];
  const ustbUsdc = flag("ustb-paused") || amount("ustb-fee") > 0n ? 0n : min(amount("mtbill-ustb"), ustbMax) * ustbPrice / 10n ** 6n;
  const mtbillOpen = !flag("mtbill-paused") && !flag("mtbill-instant-paused") && flag("mtbill-fee-waived");
  const mtbillUsdc = mtbillOpen
    ? min(
      min(amount("vault-mtbill"), remaining("mtbill")) * amount("mtbill-rate") / WAD / USDC_SCALE,
      mtbillConfig[2] / USDC_SCALE,
      amount("mtbill-usdc") + ustbUsdc,
    )
    : 0n;

  const feeRaw = vaultConfig[1] + amount("vault-fee");
  const feeBps = fixedPointFeeBpsCeil(feeRaw, 10_000n, COIN_ID);
  const afterFee = (gross: bigint) => gross * (10_000n - feeRaw) / 10_000n;
  const closed = flag("vault-paused") || flag("vault-instant-paused");
  const funded = amount("vault-usdc") + mtbillUsdc;
  const capacityRaw = closed ? 0n : min(
    afterFee(remaining("vault") * amount("vault-rate") / WAD / USDC_SCALE),
    afterFee(vaultConfig[2] / USDC_SCALE),
    funded,
  );
  const open = capacityRaw > 0n;
  return {
    capacityRaw,
    capacityState: closed ? "closed" : "measured",
    capacityKind: "live-direct-bounded",
    capacitySource: "midas-mfone-instant-vault-limits",
    freshnessKind: "same-run-onchain",
    routeStatusSource: "onchain",
    routeStatus: closed ? "paused" : open ? "open" : "degraded",
    routeStatusReason: closed
      ? "Midas has paused instant mF-ONE redemption"
      : open
        ? "Approved holders can redeem mF-ONE for USDC at once, up to what is left of the vault's daily limit"
        : "Instant mF-ONE redemption is open, but today's limit or its USDC funding is used up",
    underlyingDecimals: 6,
    settlementDelaySec: 0,
    feeBps,
    allInFeeBps: feeBps + GAS_ALLOWANCE_BPS,
    holderEligibility: "whitelisted-primary",
    outputAssetKeys: ["usdc-circle"],
    blockNumber,
    sourceTimestamp: blockTimestamp,
    sourceUrls: IDENTITIES.map(({ address }) => `https://etherscan.io/address/${address}#code`),
    diagnostics: {
      outputAssetAddress: USDC, vault: VAULT, fundedUsdcRaw: funded.toString(),
      dailyLimitMfOneRaw: amount("vault-daily-limit").toString(), dailyUsedMfOneRaw: amount("vault-daily-used").toString(),
      rateRaw: amount("vault-rate").toString(),
    },
  };
};
