import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import { encodeUint256 } from "../../lib/evm-selectors";
import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  fetchOnchainRateBps,
  bindAdapterCalls,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveDegradedWarning,
  valueUsdFromBigIntPrice,
} from "./helpers";
import { readMezoMusdBacking, readMezoRedeemableDebt } from "./mezo-musd-issuance";
import type { AdapterFn } from "./types";

const ADAPTER_KEY = "liquity-native-active-pool";
const DEFAULT_DEBT_DECIMALS = 18;
const DEFAULT_PRICE_DECIMALS = 18;
const DEFAULT_REDEMPTION_RATE_DECIMALS = 18;

function encodeUint256SelectorCall(selector: string, value: bigint): `0x${string}` {
  return `${selector}${encodeUint256(value)}` as `0x${string}`;
}

function ratio18(raw: bigint | null): number | null {
  if (raw == null) return null;
  const value = decimalNumberFromBigInt(raw, 18);
  return Number.isFinite(value) ? value : null;
}

export const fetchLiquityNativeActivePoolReserves: AdapterFn = async (_coin, config, signal, callerCtx) => {
  const input = requireOnchainInput(config.inputs.primary, ADAPTER_KEY);
  const params = parseLiveReserveAdapterParams(ADAPTER_KEY, config.params);
  // Loans outside the pool only reconcile with supply inside one block.
  const ctx = params.issuance
    ? (await pinnedBlockPlan({
        chain: input.chain, signal, ctx: callerCtx, rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl,
      })).ctx
    : callerCtx;
  const timeoutMs = 12_000;
  const debtDecimals = params.debtDecimals ?? DEFAULT_DEBT_DECIMALS;
  const priceDecimals = params.priceDecimals ?? DEFAULT_PRICE_DECIMALS;
  const onchain = bindAdapterCalls(input, params, signal, ctx, timeoutMs);

  const [debtRaw, collateralRaw, priceRaw, mcrRaw, redemptionFeeBps] = await Promise.all([
    onchain.uint256(params.activePoolAddress, params.debtSelector),
    onchain.uint256(params.activePoolAddress, params.collateralBalanceSelector),
    onchain.uint256(params.priceFeedAddress, params.priceSelector),
    onchain.uint256(params.troveManagerAddress, params.mcrSelector),
    params.borrowerOperationsAddress && params.redemptionRateSelector
      ? fetchOnchainRateBps(
          input,
          {
            contract: params.borrowerOperationsAddress,
            selector: params.redemptionRateSelector,
            decimals: params.redemptionRateDecimals ?? DEFAULT_REDEMPTION_RATE_DECIMALS,
          },
          signal,
          ctx,
          params.rpcUrl,
          params.fallbackRpcUrl,
        )
      : Promise.resolve(null),
  ]);

  if (debtRaw == null || debtRaw <= 0n) throw new Error(`${ADAPTER_KEY} active-pool debt read is zero/unreadable`);
  if (collateralRaw == null || collateralRaw <= 0n) {
    throw new Error(`${ADAPTER_KEY} native collateral balance read is zero/unreadable`);
  }
  if (priceRaw == null || priceRaw <= 0n) throw new Error(`${ADAPTER_KEY} collateral price read is zero/unreadable`);
  if (mcrRaw == null || mcrRaw <= 0n) throw new Error(`${ADAPTER_KEY} MCR read is zero/unreadable`);

  const tcrRaw = await onchain.uint256(
    params.troveManagerAddress,
    encodeUint256SelectorCall(params.tcrSelector, priceRaw),
  );

  const priceUsd = decimalNumberFromBigInt(priceRaw, priceDecimals);
  const collateralUsd = valueUsdFromBigIntPrice(collateralRaw, params.collateralDecimals, priceUsd);
  const totalDebtUsd = decimalNumberFromBigInt(debtRaw, debtDecimals);
  if (!Number.isFinite(collateralUsd) || collateralUsd <= 0) {
    throw new Error(`${ADAPTER_KEY} collateral value is invalid`);
  }
  if (!Number.isFinite(totalDebtUsd) || totalDebtUsd <= 0) {
    throw new Error(`${ADAPTER_KEY} debt value is invalid`);
  }

  const backing = params.issuance
    ? await readMezoMusdBacking(
        params, params.issuance, input.chain, { debt: debtRaw, collateralUsd }, priceUsd, signal, ctx,
      )
    : null;
  const collateralizationRatio = backing
    ? backing.totalReserveUsd / backing.liabilitiesUsd
    : collateralUsd / totalDebtUsd;
  const tcr = ratio18(tcrRaw);
  const mcr = ratio18(mcrRaw);
  const routeOpen = tcrRaw != null && tcrRaw >= mcrRaw;
  const capacityUsd = routeOpen && params.redemption && params.borrowerOperationsAddress
    ? await readMezoRedeemableDebt(
        params,
        { sortedTroves: params.redemption.sortedTrovesAddress, borrowerOperations: params.borrowerOperationsAddress },
        input.chain, { debt: debtRaw, priceRaw, mcrRaw }, signal, ctx,
      )
    : undefined;
  const routeStatus = tcrRaw == null ? "unknown" : routeOpen ? "open" : "degraded";
  const routeStatusReason =
    tcrRaw == null
      ? "Could not verify system TCR against MCR"
      : routeOpen
        ? undefined
        : "System TCR is below MCR, so redemptions are not currently a healthy open route";
  const warnings: LiveReserveWarning[] = [];
  if (!routeOpen) {
    warnings.push(reserveDegradedWarning(
      "redemption-route-status-degraded",
      routeStatusReason ?? "Native active-pool redemption route status could not be verified as open",
    ));
  }

  return {
    slices: backing?.slices ?? [
      {
        sourceKey: `liquity-native-active-pool:${params.activePoolAddress.toLowerCase()}`,
        name: params.collateralLabel,
        pct: 100,
        risk: params.collateralRisk,
      },
    ],
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({
        proofKind: "liquity-native-active-pool",
      }),
      chain: input.chain,
      activePoolAddress: params.activePoolAddress,
      ...(backing ? { totalLiabilitiesUsd: backing.liabilitiesUsd } : { totalDebtUsd }),
      totalReserveUsd: backing?.totalReserveUsd ?? collateralUsd,
      collateralizationRatio,
      collateralPriceUsd: priceUsd,
      ...(tcr != null ? { totalCollateralRatio: tcr } : {}),
      ...(mcr != null ? { minimumCollateralRatio: mcr } : {}),
      ...buildRedemptionSnapshotMetadata({
        // Gross ActivePool debt is backing diagnostics, not executable eligible Trove debt.
        ...(capacityUsd != null ? { capacityUsd, capacityKind: "live-direct-bounded" as const } : {}),
        freshnessKind: "same-run-onchain",
        routeStatus,
        routeStatusSource: "onchain",
        routeObserved: true,
        ...(routeStatusReason ? { routeStatusReason } : {}),
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        ...(params.sourceUrls ? { sourceUrls: params.sourceUrls } : {}),
        feeBps: redemptionFeeBps,
      }),
      details: {
        debtRaw: debtRaw.toString(),
        collateralRaw: collateralRaw.toString(),
        priceRaw: priceRaw.toString(),
        mcrRaw: mcrRaw.toString(),
        tcrRaw: tcrRaw?.toString() ?? null,
        ...backing?.details,
      },
    },
  };
};
