import { toFunctionSelector } from "viem/utils";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import type { ReserveSlice } from "@shared/types/reserves";
import { requireCompletedChainlinkRound } from "../../lib/chainlink-round-data";
import {
  DECIMALS_SELECTOR, LATEST_ROUND_DATA_SELECTOR, TOTAL_SUPPLY_SELECTOR, encodeAddress, encodeBalanceOfCallData, encodeUint256,
} from "../../lib/evm-selectors";
import {
  addressObservation, customObservation, executeEvmObservationPlan, pinnedBlockPlan, uint256Observation,
} from "../../lib/reserve-observation/evm-observation-plan";
import {
  ERC4626_ASSET_SELECTOR, ERC4626_CONVERT_TO_ASSETS_SELECTOR, ERC4626_TOTAL_ASSETS_SELECTOR, computeErc4626NavConsistencyFromResult,
} from "./erc4626";
import { fetchOnchainMulticall3, requireOnchainInput, verifiedFreshnessMetadata } from "./helpers";
import { buildRedemptionSnapshotMetadata } from "./redemption";
import { buildUnknownExposureWarning, compositionPctFromRaw, decimalNumberFromBigInt, ratioFromRaw } from "./slice-math";
import { reserveDegradedWarning } from "./warnings";
import type { AdapterFn } from "./types";

const KEY = "maple-syrup-pool";
// Reviewed 2026-12-24 at Ethereum block 26702654: the pool, its manager, the loan manager and the six strategy managers
// add up to totalAssets() exactly.
const POOL = "0x80ac24aa929eaf5013f6436cda2a7ba190f5cc0b";
const POOL_MANAGER = "0x7ad5ffa5fdf509e30186f4609c2f6269f4b6158f";
const LOAN_MANAGER = "0x6aceb4caba81fa6a8065059f3a944fb066a10fac";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const RLUSD = "0x8292bb45bf1ee4d140127049757c2e0ff06317ed";
const USTB = "0x43415eb6ff9db7e26a15b704e7a3edce97d31c4e";
const USTB_NAV_FEED = "0x289b5036cd942e619e1ee48670f98d214e745aac";
/** The fund prices on business days. A longer silence than a holiday weekend cannot value the wallet. */
const USTB_NAV_MAX_AGE_SEC = 7 * 86_400;
const AAVE_STRATEGY = { manager: "0x083ae322f060777bcf5a2801c5c13a8e3ec54ec1", underlying: "0x331601031b6781531c3dc20e15c4c11814ae02d5" };
/** Allocation strategies: the contract books USDC a Maple-run wallet took out at cost and cannot see what it bought. */
const ALLOCATIONS = [
  { manager: "0x019b109329fb69047d2f7420b641b103306f0d4e", underlying: "0xa129ce4e20897c4ef57d1d0b24b8537109ec324b",
    taker: "0x0f6b3ead281c44c4f4571ab494836f9001827a11", use: "rlusd" },
  { manager: "0xe8c04874b1332a95ba15961c5e4a13f28ba65c3c", underlying: "0x973a4d8605592525f5029c3ab989304a186561df",
    taker: "0xecf5fd0b39c81e850c1aa2a2c7b3bffe396abc73", use: "ustb" },
  { manager: "0x32b84210deab0a44e48e4da8c98f82620df9bec2", underlying: "0x4454815d04aec6c69585aaba8373a316ebcf7649",
    taker: "0x649aef93e8688e74965f1e60ce4eb6b273180de1", use: "dexLiquidity" },
  { manager: "0xfd0c3501be98a21be893fffc288fa267b41a1acc", underlying: "0x79c3461594f7c319e63b6d0227eb41c01ab1b993", taker: null, use: null },
  { manager: "0x0ba365b4059db87dda04575ebeca5ae1a9881180", underlying: "0x25d73704b0df8f84839461da0399627bec91c495", taker: null, use: null },
] as const;
/** The pool manager's own list, in its order. totalAssets() adds these up, so a replaced or added entry must not be read as before. */
const STRATEGY_LIST = [LOAN_MANAGER, ALLOCATIONS[2].manager, ALLOCATIONS[0].manager, ALLOCATIONS[3].manager, ALLOCATIONS[1].manager,
  ALLOCATIONS[4].manager, AAVE_STRATEGY.manager];
/**
 * Not on Maple's list of managed wallets. Tied to the pool by transfers of 2026-12-05: the strategy paid the listed taker
 * 95,000,000 USDC (tx 0x1e457340a23c652f66e14c80453e6ff4f44f5807f226fde88edaf122dcbe3ad0), the taker sent all of it here
 * (tx 0x15100b749743dcd9bc2dd2b0ea82150d7537424b270849b48584d3992826adda), and 8,404,137.18 USTB were minted to this wallet
 * within the next 102 blocks.
 */
const USTB_WALLET = "0x1fcc47ee0f19ca0f07f8b987f0ad32ac204c03a7";

const min = (a: bigint, b: bigint) => a < b ? a : b;

export const fetchMapleSyrupPoolReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const { chain } = requireOnchainInput(config.inputs.primary, KEY);
  if (coin.id !== "syrupusdc-maple" || chain !== "ethereum"
    || !coin.contracts?.some((c) => c.chain === chain && c.address.toLowerCase() === POOL && c.decimals === 6)) {
    throw new Error(`${KEY}: unreviewed pool`);
  }
  const uint = <const L extends string>(label: L, contract: string, data: string) => uint256Observation({ label, contract, data });
  const identity = <const L extends string>(label: L, contract: string, signature: string, expected: string) =>
    addressObservation({ label, contract, data: toFunctionSelector(signature),
      verify: (value) => value === expected ? null : `${label} changed` });
  const decimals = <const L extends string>(label: L, contract: string, expected: bigint) => uint256Observation({
    label, contract, data: DECIMALS_SELECTOR, verify: (value) => value === expected ? null : `${label} changed` });
  const share = `${toFunctionSelector("assetsOf(address)")}${encodeAddress(POOL_MANAGER)}`;

  // Any unread field throws, so the last accepted split stays until its own age limit. Nothing is read as zero.
  const pin = await pinnedBlockPlan({ chain, signal, ctx, requireHash: true });
  const read = (calls: Parameters<typeof fetchOnchainMulticall3>[0]["calls"]) =>
    fetchOnchainMulticall3({ chain, calls, stateBlockHash: pin.observedBlock.blockHash, signal, ctx: pin.ctx });
  const { values } = await executeEvmObservationPlan({
    adapterKey: KEY,
    fields: [
      addressObservation({ label: "asset", contract: POOL, data: ERC4626_ASSET_SELECTOR,
        verify: (value) => value === USDC ? null : "asset changed" }),
      identity("manager", POOL, "manager()", POOL_MANAGER),
      uint256Observation({ label: "strategyListLength", contract: POOL_MANAGER, data: toFunctionSelector("strategyListLength()"),
        verify: (value) => value === BigInt(STRATEGY_LIST.length) ? null : "strategy list length changed" }),
      ...STRATEGY_LIST.map((expected, index) => addressObservation({ label: `strategyList${index}`, contract: POOL_MANAGER,
        data: `${toFunctionSelector("strategyList(uint256)")}${encodeUint256(BigInt(index))}`,
        verify: (value) => value === expected ? null : `strategy ${index} changed` })),
      uint("totalAssets", POOL, ERC4626_TOTAL_ASSETS_SELECTOR),
      uint("totalSupply", POOL, TOTAL_SUPPLY_SELECTOR),
      uint("unrealizedLosses", POOL, toFunctionSelector("unrealizedLosses()")),
      uint("poolCash", USDC, encodeBalanceOfCallData(POOL)),
      uint("loans", LOAN_MANAGER, toFunctionSelector("assetsUnderManagement()")),
      identity("aaveStrategy", AAVE_STRATEGY.manager, "underlyingStrategy()", AAVE_STRATEGY.underlying),
      uint("aave", AAVE_STRATEGY.manager, share),
      uint("rlusd", RLUSD, encodeBalanceOfCallData(ALLOCATIONS[0].taker)),
      uint("ustb", USTB, encodeBalanceOfCallData(USTB_WALLET)),
      decimals("usdcDecimals", USDC, 6n), decimals("rlusdDecimals", RLUSD, 18n),
      decimals("ustbDecimals", USTB, 6n), decimals("navDecimals", USTB_NAV_FEED, 6n),
      customObservation({ label: "nav", contract: USTB_NAV_FEED, data: LATEST_ROUND_DATA_SELECTOR,
        decode: (raw) => requireCompletedChainlinkRound(raw, "USTB NAV") }),
      ...ALLOCATIONS.flatMap(({ manager, underlying, taker }, index) => [
        identity(`strategy${index}`, manager, "underlyingStrategy()", underlying),
        uint(`share${index}`, manager, share),
        uint(`deployed${index}`, underlying, toFunctionSelector("totalDeployedAssets()")),
        ...(taker ? [uint(`taken${index}`, underlying, `${toFunctionSelector("deployedAssetsOf(address)")}${encodeAddress(taker)}`)] : []),
      ]),
    ],
    read,
  });
  const v = values as typeof values & Record<string, bigint>;
  const navAge = (ctx?.nowSec ?? Math.floor(Date.now() / 1000)) - v.nav.updatedAt;
  if (navAge < 0 || navAge > USTB_NAV_MAX_AGE_SEC) throw new Error(`${KEY}: USTB NAV is ${navAge} seconds old`);

  // Holdings are capped at what the pool booked: a wallet's surplus is not the pool's until Maple returns it. Money booked
  // later can hide in that surplus (0.5M RLUSD and 0.02M USTB at review), because the reader does not follow transfers.
  const held = { rlusd: v.rlusd / 10n ** 12n, ustb: v.ustb * v.nav.answer / 10n ** 6n, dexLiquidity: v.taken2! };
  const traced = { rlusd: 0n, ustb: 0n, dexLiquidity: 0n };
  let cash = v.poolCash;
  let booked = v.poolCash + v.loans + v.aave;
  for (const [index, { use }] of ALLOCATIONS.entries()) {
    const poolShare = v[`share${index}`]!;
    const deployed = min(poolShare, v[`deployed${index}`]!);
    booked += poolShare;
    cash += poolShare - deployed;
    if (use) traced[use] = min(min(deployed, v[`taken${index}`]!), held[use]);
  }
  if (v.totalAssets <= 0n || booked > v.totalAssets) throw new Error(`${KEY}: strategies exceed totalAssets()`);
  // Whatever a new strategy, another wallet or a missing holding leaves over stays visible as one unknown row.
  const untraced = v.totalAssets - cash - v.loans - v.aave - traced.rlusd - traced.ustb - traced.dexLiquidity;

  const rows: (Omit<ReserveSlice, "pct" | "sourceKey"> & { key: string; raw: bigint })[] = [
    { key: "loans", raw: v.loans, name: "Collateralized Maple loans to institutions", risk: "medium", assetClass: "private-credit" },
    { key: "rlusd", raw: traced.rlusd, name: "RLUSD in a wallet run by Maple", risk: "medium", assetClass: "stablecoin",
      coinId: "rlusd-ripple", depType: "collateral" },
    { key: "ustb", raw: traced.ustb, name: "USTB fund shares in a wallet linked to the pool", risk: "medium",
      assetClass: "fund-share", coinId: "ustb-superstate", depType: "collateral" },
    { key: "aave", raw: v.aave, name: "Aave V3 USDC supply", risk: "medium", assetClass: "protocol-position",
      coinId: "usdc-circle", depType: "collateral" },
    { key: "dex-liquidity", raw: traced.dexLiquidity, name: "Exchange liquidity run by Maple (at cost)", risk: "high",
      assetClass: "protocol-position" },
    { key: "usdc", raw: cash, name: "Idle USDC in the pool and its strategies", risk: "low", assetClass: "stablecoin",
      coinId: "usdc-circle", depType: "collateral" },
    { key: "untraced", raw: untraced, name: "Maple strategy money not traced to a holding", risk: "high" },
  ];
  // What all shares convert to at the same block. It must agree with totalAssets(), and it is what redemption cash is compared with.
  const { rawByLabel } = await executeEvmObservationPlan({ adapterKey: KEY, read, fields: [
    uint("claim", POOL, `${ERC4626_CONVERT_TO_ASSETS_SELECTOR}${encodeUint256(v.totalSupply)}`)] });
  const nav = computeErc4626NavConsistencyFromResult({ totalAssetsRaw: v.totalAssets, totalSupplyRaw: v.totalSupply,
    convertResult: rawByLabel.get("claim") ?? null, warningCode: "erc4626-nav-divergence" });

  const claimRaw = nav.convertToAssetsRaw ?? 0n;

  const pct = (raw: bigint) => compositionPctFromRaw(raw, v.totalAssets, KEY);
  const unknownExposurePct = pct(traced.dexLiquidity + untraced);
  const warnings: LiveReserveWarning[] = [...nav.warnings];
  if (v.unrealizedLosses > 0n) warnings.push(reserveDegradedWarning("maple-unrealized-losses",
    `Maple marked ${decimalNumberFromBigInt(v.unrealizedLosses, 6)} USDC of the pool as impaired`));
  if (untraced > 0n) warnings.push(buildUnknownExposureWarning({ adapterKey: KEY, code: "maple-untraced-strategy",
    message: "Maple strategy money without a holding we can read", unknownExposurePct }));
  return {
    slices: rows.filter((row) => row.raw > 0n).map(({ key, raw, ...row }) => ({ sourceKey: `${KEY}:${key}`, ...row, pct: pct(raw) })),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      // The split is only as fresh as the fund price in it, so a stored split expires with that price.
      ...verifiedFreshnessMetadata(Math.min(pin.observedBlock.timestamp, v.nav.updatedAt)),
      details: {
        proofKind: "maple-pool-strategies-and-wallets", pool: POOL, totalAssetsRaw: v.totalAssets.toString(),
        totalSupplyRaw: v.totalSupply.toString(), unrealizedLossesRaw: v.unrealizedLosses.toString(),
        rlusdBalanceRaw: v.rlusd.toString(), ustbBalanceRaw: v.ustb.toString(), ustbNavRaw: v.nav.answer.toString(),
        ustbNavUpdatedAt: v.nav.updatedAt, ustbWallet: USTB_WALLET,
        navConsistencyRatio: nav.navConsistencyRatio,
      },
      observedBlock: pin.observedBlock,
      totalReserveUsd: decimalNumberFromBigInt(v.totalAssets, 6),
      unknownExposurePct,
      ...buildRedemptionSnapshotMetadata({
        capacityUsd: decimalNumberFromBigInt(v.poolCash, 6),
        // Without a converted claim that covers the cash, no share of the supply is known to be redeemable.
        capacityRatioOfSupply: claimRaw >= v.poolCash ? ratioFromRaw(v.poolCash, claimRaw) : undefined,
        capacityKind: "live-direct",
        freshnessKind: "same-run-onchain",
        routeStatus: "unknown",
      }),
    },
  };
};
