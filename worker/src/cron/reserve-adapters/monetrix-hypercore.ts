import { toFunctionSelector } from "viem/utils";
import { SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { TOTAL_SUPPLY_SELECTOR, encodeAddress, encodeBalanceOfCallData, encodeUint256 } from "../../lib/evm-selectors";
import { customObservation, executeEvmObservationPlan } from "../../lib/reserve-observation/evm-observation-plan";
import { MULTICALL3_ADDRESS } from "../../lib/evm-rpc";
import { decimalNumberFromBigInt, fetchOnchainMulticall3, requireOnchainInput, verifiedFreshnessMetadata } from "./helpers";
import { compositionPctFromRaw } from "./slice-math";
import type { AdapterFn } from "./types";

const KEY = "monetrix-hypercore";
const USDM = "0xe2d2959f89b6389deb624bf076fe7d9e5401f377";
const USDC = "0xb88339cb7199b77e23db6e890353e22632ba630f";
const VAULT = "0x5586c2c8223c73ec0b41d6352748e6c173372e11";
const ESCROW = "0xa118b1dbeb940944d071dbec787a2d2e8d3b6578";
/** 2-of-3 multisig that runs the portfolio-margin account: supplied HYPE and BTC, borrowed USDC, short perps. */
const STRATEGY = "0x6e25e5d971bda9799f7a5242f4720b5b3f939200";
const ACCOUNTANT = "0x8950a5136f3994f82b998e37e1183b8a37c12705";
/** `unit` is 10^(token wei decimals - perp size decimals), which turns balance x oracle price into 6-decimal USDC. */
const HEDGES = [
  { key: "hype", token: 150n, perp: 159n, unit: 10n ** 6n },
  { key: "btc", token: 197n, perp: 0n, unit: 10n ** 5n },
] as const;

/** Signed ABI words. HyperCore precompiles take ABI-encoded arguments without a selector. */
const words = (label: string, contract: string, data: string, count: number) =>
  customObservation({ label, contract, data, decode: (raw) => {
    if (raw.length !== 2 + 64 * count) throw new Error(`${KEY}: malformed ${label}`);
    return Array.from({ length: count }, (_, index) => BigInt.asIntN(256, BigInt(`0x${raw.slice(2 + 64 * index, 66 + 64 * index)}`)));
  } });
const precompile = (label: string, suffix: string, count: number, ...args: string[]) =>
  words(label, `0x${suffix.padStart(40, "0")}`, `0x${args.join("")}`, count);
const account = (name: string, holder: string) => [
  precompile(`${name}:perp`, "80f", 4, encodeUint256(0n), encodeAddress(holder)),
  precompile(`${name}:spot-usdc`, "801", 3, encodeAddress(holder), encodeUint256(0n)),
  precompile(`${name}:lend-usdc`, "811", 4, encodeAddress(holder), encodeUint256(0n)),
  ...HEDGES.map(({ key, token }) => precompile(`${name}:spot-${key}`, "801", 3, encodeAddress(holder), encodeUint256(token))),
];

/**
 * Splits USDM backing with the terms of Monetrix's own totalBackingSigned():
 * vault and escrow USDC, and for each HyperCore account its perp value, spot
 * balances, supplied tokens and USDC supplied less USDC borrowed.
 *
 * The parts must add up to that total exactly. A new asset, account, HLP
 * deposit or accounting rule breaks the sum and withholds the snapshot.
 */
export const fetchMonetrixHypercoreReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const { chain } = requireOnchainInput(config.inputs.primary, KEY);
  if (coin.id !== "usdm-monetrix" || chain !== "hyperevm") throw new Error(`${KEY}: unreviewed coin or chain`);

  // Most HyperEVM nodes serve these precompiles at the latest block only, so
  // one batch reads every value and its own block number and time.
  const { values } = await executeEvmObservationPlan({
    adapterKey: KEY,
    fields: [
      words("block", MULTICALL3_ADDRESS, toFunctionSelector("getBlockNumber()"), 1),
      words("time", MULTICALL3_ADDRESS, toFunctionSelector("getCurrentBlockTimestamp()"), 1),
      words("total", ACCOUNTANT, toFunctionSelector("totalBackingSigned()"), 1),
      words("supply", USDM, TOTAL_SUPPLY_SELECTOR, 1),
      words("vault-usdc", USDC, encodeBalanceOfCallData(VAULT), 1),
      words("escrow-usdc", USDC, encodeBalanceOfCallData(ESCROW), 1),
      ...account("vault", VAULT),
      ...account("strategy", STRATEGY),
      ...HEDGES.flatMap(({ key, token, perp }) => [
        precompile(`price-${key}`, "807", 1, encodeUint256(perp)),
        precompile(`strategy:lend-${key}`, "811", 4, encodeAddress(STRATEGY), encodeUint256(token)),
      ]),
    ],
    read: (calls) => fetchOnchainMulticall3({
      chain, calls, signal, ctx: { ...ctx, observedBlock: undefined }, fallbackRpcUrl: SUPPLY_RPC_DEFAULTS.hyperevm.rpcUrl,
    }),
  });
  const word = (label: string, index = 0) => (values as Record<string, bigint[]>)[label]![index]!;
  // HyperCore USDC has 8 decimals; Monetrix floors each term to 6.
  const spotUsdc = (name: string) => word(`${name}:spot-usdc`) / 100n;
  const netLentUsdc = (name: string) => word(`${name}:lend-usdc`, 3) / 100n - word(`${name}:lend-usdc`, 1) / 100n;
  const hedgeValue = HEDGES.reduce((sum, { key, unit }) => sum + [
    word(`vault:spot-${key}`), word(`strategy:spot-${key}`), word(`strategy:lend-${key}`, 3),
  ].reduce((value, balance) => value + balance * word(`price-${key}`) / unit, 0n), 0n);

  const cash = word("vault-usdc") + word("escrow-usdc") + spotUsdc("vault");
  const lent = netLentUsdc("vault");
  const hedged = hedgeValue + word("vault:perp") + word("strategy:perp") + spotUsdc("strategy") + netLentUsdc("strategy");
  const total = word("total");
  const supply = word("supply");
  if (cash + lent + hedged !== total) {
    throw new Error(`${KEY}: components ${cash + lent + hedged} do not add up to accountant total ${total}`);
  }
  if (total <= 0n || supply <= 0n) throw new Error(`${KEY}: empty backing or supply`);

  const observedBlock = { chain, number: Number(word("block")), timestamp: Number(word("time")) };
  return {
    slices: [
      { sourceKey: `${KEY}:hedged-position`, name: "Hedged HYPE and BTC position on Hyperliquid, net of its loan",
        pct: compositionPctFromRaw(hedged, total, KEY), risk: "high" as const, assetClass: "protocol-position" as const },
      { sourceKey: `${KEY}:lent-usdc`, name: "USDC lent on Hyperliquid",
        pct: compositionPctFromRaw(lent, total, KEY), risk: "medium" as const, assetClass: "protocol-position" as const,
        coinId: "usdc-circle", depType: "collateral" as const },
      { sourceKey: `${KEY}:cash-usdc`, name: "USDC held by the vault and the redemption escrow",
        pct: compositionPctFromRaw(cash, total, KEY), risk: "low" as const, assetClass: "stablecoin" as const,
        coinId: "usdc-circle", depType: "collateral" as const },
    ].filter(({ pct }) => pct > 0),
    metadata: {
      ...verifiedFreshnessMetadata(observedBlock.timestamp),
      observedBlock,
      totalReserveUsd: decimalNumberFromBigInt(total, 6),
      collateralizationRatio: decimalNumberFromBigInt(total, 6) / decimalNumberFromBigInt(supply, 6),
      unknownExposurePct: 0,
      details: {
        proofKind: "monetrix-accountant-components", accountant: ACCOUNTANT, totalBackingRaw: total.toString(),
        borrowedUsdcRaw: (word("strategy:lend-usdc", 1) / 100n).toString(), hedgeAssetsRaw: hedgeValue.toString(),
        strategyPerpValueRaw: word("strategy:perp").toString(),
      },
    },
  };
};
