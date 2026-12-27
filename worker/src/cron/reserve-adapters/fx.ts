import { mapWithConcurrency } from "../../lib/concurrency";
import { toErrorMessage } from "@shared/lib/error-utils";
import { getCanonicalReserveAssetRisk } from "@shared/lib/reserve-asset-risk";
import {
  RedemptionHoldBlockedError,
  RedemptionHoldLimitedError,
  RedemptionReadUnavailableError,
  type AdapterFn,
  type AdapterContext,
  type AdapterResult,
} from "./types";
import {
  decimalNumberFromBigInt,
  fetchDefiLlamaPrices,
  bindAdapterCalls,
  buildRedemptionSnapshotMetadata,
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  slicesFromValues,
  valueUsdFromBigIntPrice,
} from "./helpers";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { multicallResultOrNull } from "./erc4626";
import { decodeStrictBoolWord } from "../../lib/evm-abi-codec";
import { PAUSED_SELECTOR } from "../../lib/evm-selectors";

const TOKEN_META = {
  wstETH: {
    chain: "ethereum",
    // The pool's `getTotalRawCollaterals()` reports collateral in the pool's *base*
    // token unit: the wstETH pool's base token is stETH (wstETH enters through the
    // pool's rate provider, currently ~1.2436 stETH per wstETH), so the raw amount
    // is stETH-denominated and must be valued with the stETH price. The issuer API
    // names the same figure `stETHBalance`. Pricing it with the wstETH price
    // overstates this pool by ~24%.
    rawUnitAddress: "0xae7ab96520de3a18e5e111b5eaab095312d7fe84", // stETH
    rawUnitDecimals: 18,
    risk: getCanonicalReserveAssetRisk("WSTETH") ?? "low",
    name: "wstETH (Lido)",
    poolAddress: "0x6Ecfa38FeE8a5277B91eFdA204c235814F0122E8",
  },
  wbtc: {
    chain: "ethereum",
    // The WBTC pool's rate provider is identity (rate 1), so its raw collateral is
    // WBTC itself, expressed on the pool's unified 1e18 scale.
    rawUnitAddress: "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", // WBTC
    rawUnitDecimals: 18,
    risk: getCanonicalReserveAssetRisk("WBTC") ?? "medium",
    name: "WBTC",
    poolAddress: "0xAB709e26Fa6B0A30c119D8c55B887DeD24952473",
  },
};

const FX_POOL_KEYS = Object.keys(TOKEN_META) as Array<keyof typeof TOKEN_META>;

const GET_TOTAL_RAW_COLLATERALS_SELECTOR = "0xee65a03c";
const GET_TOTAL_RAW_DEBTS_SELECTOR = "0xf9d45fd2";

// PoolManager.redeem() reverts while PoolConfiguration.isRedeemAllowed() is
// false, which is whenever fxUSD's oracle price is at or near par. The manager's
// configuration() pointer is immutable. Verified source and state at Ethereum
// block 26699724 (2026-12-24).
const POOL_MANAGER = "0x250893ca4ba5d05626c785e8da758026928fcd24";
const POOL_CONFIGURATION = "0x16b334f2644cc00b85db1a1eff0c2c395e00c28d";
const IS_REDEEM_ALLOWED_SELECTOR = "0xc00c2ceb";
const IS_REDEEM_PAUSED_SELECTOR = "0x3cd9b53c";

type FxBalance = { key: keyof typeof TOKEN_META; amountRaw: bigint; debtRaw: bigint };
/** Pools whose debt can be redeemed against now; null when a gate is unreadable. */
type FxRedeemGate = { closedReason: string | null; openPools: ReadonlySet<FxBalance["key"]> } | null;

async function buildFxResult(
  balances: FxBalance[],
  gate: FxRedeemGate,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<AdapterResult> {
  if (balances.length === 0) {
    throw new Error("fx returned no positive collateral balances");
  }

  const { prices: priceMap, warnings } = await fetchDefiLlamaPrices(
    balances.map(({ key }) => ({
      key,
      chain: TOKEN_META[key].chain,
      address: TOKEN_META[key].rawUnitAddress,
    })),
    signal,
    ctx,
  );

  const knownValues = balances.map(({ key, amountRaw }) => {
    const price = priceMap.get(key);
    if (price == null) {
      throw new Error(`Missing DefiLlama price for ${key}`);
    }
    return {
      sourceKey: `fx:${key.toLowerCase()}`,
      value: valueUsdFromBigIntPrice(amountRaw, TOKEN_META[key].rawUnitDecimals, price),
      name: TOKEN_META[key].name,
      risk: TOKEN_META[key].risk,
    };
  });
  const capacityUsd = gate == null || gate.closedReason != null ? 0 : balances.reduce(
    (sum, entry) => sum + (gate.openPools.has(entry.key) ? decimalNumberFromBigInt(entry.debtRaw, 18) : 0),
    0,
  );

  return {
    slices: slicesFromValues(knownValues),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({
        proofKind: "fx-pool-direct-onchain",
        poolCount: balances.length,
      }),
      ...buildRedemptionSnapshotMetadata({
        // An unreadable gate supports neither an amount nor a route status.
        ...(gate == null
          ? { routeStatus: "unknown", routeStatusSource: "static-config" }
          : {
              capacityUsd,
              capacityKind: "live-proxy-validated",
              routeStatus: gate.closedReason == null ? "open" : "paused",
              ...(gate.closedReason == null ? { settlementDelaySec: 0 } : { routeStatusReason: gate.closedReason }),
              routeStatusSource: "onchain",
              routeObserved: true,
            }),
        freshnessKind: "same-run-onchain",
        holderEligibility: "any-holder",
        sourceUrls: ["https://fxprotocol.gitbook.io/fx-docs"],
      }),
    },
  };
}

function resolveFxRedeemGate(read: (label: string) => boolean | null): FxRedeemGate {
  const allowed = read("allowed");
  const managerPaused = read("manager-paused");
  const poolPaused = FX_POOL_KEYS.map((key) => [key, read(key)] as const);
  if (allowed == null || managerPaused == null || poolPaused.some(([, paused]) => paused == null)) return null;
  const openPools = new Set(poolPaused.flatMap(([key, paused]) => paused ? [] : [key]));
  const closedReason = managerPaused || openPools.size === 0
    ? "f(x) redemptions are paused by the protocol"
    : allowed ? null : "f(x) allows redemption only while its fxUSD oracle price is below the protocol limit, and it is not below it now";
  return { closedReason, openPools };
}

export const fetchFxReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const input = requireOnchainInput(config.inputs.primary, "fx");
  const params = parseLiveReserveAdapterParams("fx", config.params);
  const reads = await mapWithConcurrency(FX_POOL_KEYS, 4, async (key) => {
    const meta = TOKEN_META[key];
    const onchain = bindAdapterCalls(input, params, signal, ctx, 12_000);
    const [amountRaw, debtRaw] = await Promise.all([
      onchain.uint256(meta.poolAddress, GET_TOTAL_RAW_COLLATERALS_SELECTOR),
      onchain.uint256(meta.poolAddress, GET_TOTAL_RAW_DEBTS_SELECTOR),
    ]);
    return { key, amountRaw, debtRaw };
  });
  const missing = reads.find(({ amountRaw, debtRaw }) => amountRaw == null || debtRaw == null);
  if (missing) {
    const msg = `fx on-chain ${missing.amountRaw == null ? "collateral" : "debt"} read failed for ${missing.key}`;
    const eligibleReads = reads.filter(({ amountRaw }) => amountRaw !== 0n);
    if (eligibleReads.every(({ debtRaw }) => debtRaw != null)) {
      if (eligibleReads.every(({ debtRaw }) => debtRaw === 0n)) throw new RedemptionHoldBlockedError(msg);
      throw new RedemptionHoldLimitedError(msg, {
        capacityUsd: eligibleReads.reduce((sum, { debtRaw }) => sum + decimalNumberFromBigInt(debtRaw!, 18), 0),
      }, { cause: new RedemptionReadUnavailableError(msg) });
    }
    throw new RedemptionReadUnavailableError(msg);
  }
  const balances: FxBalance[] = reads.map(({ key, amountRaw, debtRaw }) => ({
    key, amountRaw: amountRaw!, debtRaw: debtRaw!,
  }));
  const fundedBalances = balances.filter((entry) => entry.amountRaw > 0n);
  const fundedDebtUsd = fundedBalances.reduce((sum, { debtRaw }) => sum + decimalNumberFromBigInt(debtRaw, 18), 0);
  ctx?.recordRedemptionHoldConstraint?.(fundedDebtUsd === 0 ? { blocked: true } : { limits: { capacityUsd: fundedDebtUsd } });
  const wrapDebtConstraint = (err: unknown, blocked: boolean, capacityUsd: number): unknown => {
    if (signal.aborted || err instanceof RedemptionHoldBlockedError || err instanceof RedemptionHoldLimitedError) return err;
    const msg = toErrorMessage(err);
    if (blocked || capacityUsd === 0) return new RedemptionHoldBlockedError(msg, { cause: err });
    return new RedemptionHoldLimitedError(msg, { capacityUsd }, { cause: err });
  };

  let gates: Awaited<ReturnType<typeof fetchOnchainMulticall3>>;
  try {
    gates = await fetchOnchainMulticall3({
      calls: [
        { label: "allowed", contract: POOL_CONFIGURATION, data: IS_REDEEM_ALLOWED_SELECTOR },
        { label: "manager-paused", contract: POOL_MANAGER, data: PAUSED_SELECTOR },
        ...FX_POOL_KEYS.map((key) => ({ label: key, contract: TOKEN_META[key].poolAddress, data: IS_REDEEM_PAUSED_SELECTOR })),
      ],
      chain: input.chain, rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl,
      signal, ctx, timeoutMs: 12_000,
    });
  } catch (err) {
    throw wrapDebtConstraint(err, fundedDebtUsd === 0, fundedDebtUsd);
  }

  const read = (label: string) => decodeStrictBoolWord(multicallResultOrNull(gates, label));
  const gate = resolveFxRedeemGate(read);
  const redeemableDebtUsd = fundedBalances
    .filter(({ key }) => (gate ? gate.openPools.has(key) : read(key) !== true))
    .reduce((sum, { debtRaw }) => sum + decimalNumberFromBigInt(debtRaw, 18), 0);
  const holdBlocked = (gate != null && gate.closedReason != null) ||
    (!gate && (read("allowed") === false || read("manager-paused") === true || FX_POOL_KEYS.some((key) => read(key) === true))) ||
    redeemableDebtUsd === 0;
  ctx?.recordRedemptionHoldConstraint?.(holdBlocked ? { blocked: true } : { limits: { capacityUsd: redeemableDebtUsd } });
  let result: AdapterResult;
  try {
    result = await buildFxResult(
      fundedBalances,
      gate, signal, ctx,
    );
  } catch (err) {
    throw wrapDebtConstraint(err, holdBlocked, redeemableDebtUsd);
  }
  // Open debt still bounds the route when its gate cannot be read.
  if (!gate) result.redemptionHoldLimits = { capacityUsd: redeemableDebtUsd };
  if (!gate && holdBlocked) result.redemptionHoldBlocked = true;
  return result;
};
