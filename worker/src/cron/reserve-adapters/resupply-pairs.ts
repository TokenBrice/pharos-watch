import { requireNonZeroAddressWord } from "./onchain";
import { customObservation, pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { toErrorMessage } from "@shared/lib/error-utils";
import { decodeAbiParameters } from "viem/utils";
import { throwIfAborted } from "../../lib/abort";
import type { AdapterFn, AdapterResult } from "./types";
import { encodeAddressCallData, encodeUint256, DECIMALS_SELECTOR } from "../../lib/evm-selectors";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  executeMulticallObservationPlan,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveDegradedWarning,
  slicesFromValues,
} from "./helpers";
import { decodeStrictBoolWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import { requireEvmAddress, normalizeEvmAddress } from "../../lib/reserve-observation/evm";
import {
  ERC4626_ASSET_SELECTOR as ASSET_SELECTOR,
  ERC4626_CONVERT_TO_ASSETS_SELECTOR as CONVERT_TO_ASSETS_SELECTOR,
} from "./erc4626";

type ResupplyPairsParams = LiveReserveAdapterParamsByKey["resupply-pairs"];
type ResupplyUnderlyingDescriptor = ResupplyPairsParams["underlyings"][number];

interface ResupplyPairSnapshot {
  pairKey: string;
  pairAddress: `0x${string}`;
  underlyingAddress: `0x${string}`;
  collateralAddress: `0x${string}`;
  underlyingDecimals: number;
  totalBorrowAmount: bigint;
  totalBorrowShares: bigint;
  totalCollateralShares: bigint;
  totalCollateralAssets: bigint;
  maxRedeemableDebt?: bigint;
}

const UNDERLYING_SELECTOR = "0x6f307dc3";
const COLLATERAL_SELECTOR = "0xd8dfeb45";
const GET_PAIR_ACCOUNTING_SELECTOR = "0xcdd72d52";
const GET_MAX_REDEEMABLE_DEBT_SELECTOR = "0x43bad45b";
const GUARD_ENABLED_SELECTOR = "0x901654fc";
const PERMISSIONLESS_PRICE_THRESHOLD_SELECTOR = "0x0e3d9f3c";
const REUSD_ORACLE_PRICE_SELECTOR = "0xc6af1dda";
const REDEMPTION_GUARD_DECIMALS = 18;

interface RedemptionGuardSnapshot {
  guardEnabled: boolean;
  permissionlessPriceThreshold: bigint;
  reUsdOraclePrice: bigint;
}

interface RedemptionTelemetryInput {
  redemptionHandlerAddress: `0x${string}`;
  guard: RedemptionGuardSnapshot;
}

function buildUnderlyingMap(
  underlyings: readonly ResupplyUnderlyingDescriptor[] | undefined,
): Map<string, ResupplyUnderlyingDescriptor> {
  const byAddress = new Map<string, ResupplyUnderlyingDescriptor>();
  for (const underlying of underlyings ?? []) {
    const address = normalizeEvmAddress(underlying.address);
    if (address) byAddress.set(address, underlying);
  }
  return byAddress;
}

function decodePairAccounting(
  raw: string | null,
  pairAddress: string,
): {
  totalBorrowAmount: bigint;
  totalBorrowShares: bigint;
  totalCollateral: bigint;
} {
  if (typeof raw !== "string") {
    throw new Error(`resupply-pairs getPairAccounting() call failed for ${pairAddress}`);
  }
  const [_claimableFees, totalBorrowAmount, totalBorrowShares, totalCollateral] = decodeAbiParameters(
    [{ type: "uint256" }, { type: "uint128" }, { type: "uint128" }, { type: "uint256" }],
    raw as `0x${string}`,
  ) as readonly [bigint, bigint, bigint, bigint];
  return { totalBorrowAmount, totalBorrowShares, totalCollateral };
}

function requireTelemetryValue<Value>(value: Value | null, context: string): Value {
  if (value == null) throw new Error(`resupply-pairs ${context} call failed`);
  return value;
}

function encodeConvertToAssetsCall(shares: bigint): `0x${string}` {
  return `${CONVERT_TO_ASSETS_SELECTOR}${encodeUint256(shares)}` as `0x${string}`;
}

function encodeGetMaxRedeemableDebtCall(pairAddress: `0x${string}`): `0x${string}` {
  return encodeAddressCallData(GET_MAX_REDEEMABLE_DEBT_SELECTOR, pairAddress);
}

function buildRedemptionTelemetry(
  snapshots: readonly ResupplyPairSnapshot[],
  input: RedemptionTelemetryInput | undefined,
): Pick<NonNullable<AdapterResult["metadata"]>, "redemption"> {
  if (!input) return {};
  let capacityUsd = 0;
  for (const snapshot of snapshots) {
    if (snapshot.maxRedeemableDebt == null) {
      throw new Error(`resupply-pairs missing redemption capacity for ${snapshot.pairAddress}`);
    }
    capacityUsd += decimalNumberFromBigInt(snapshot.maxRedeemableDebt, snapshot.underlyingDecimals);
  }

  const permissionlessOpen =
    !input.guard.guardEnabled || input.guard.reUsdOraclePrice < input.guard.permissionlessPriceThreshold;
  const routeStatusReason = permissionlessOpen
    ? "Resupply redemption guard permits same-transaction holder redemptions"
    : "Resupply redemption guard currently limits redemptions to the protocol redemption operator until the reUSD oracle price is below the permissionless threshold";

  return {
    ...buildRedemptionSnapshotMetadata({
      capacityUsd,
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
      routeStatus: permissionlessOpen ? "open" : "cohort-limited",
      routeStatusSource: "onchain",
      routeObserved: true,
      routeStatusReason,
      holderEligibility: permissionlessOpen ? "any-holder" : "whitelisted-primary",
      settlementDelaySec: 0,
      sourceUrls: [
        "https://docs.resupply.fi/resupply-protocol/stability-mechanics",
        "https://github.com/resupplyfi/resupply/blob/main/src/protocol/RedemptionHandler.sol",
      ],
      redemptionHandlerAddress: input.redemptionHandlerAddress,
      guardEnabled: input.guard.guardEnabled,
      reUsdOraclePrice: decimalNumberFromBigInt(input.guard.reUsdOraclePrice, REDEMPTION_GUARD_DECIMALS),
      permissionlessPriceThreshold: decimalNumberFromBigInt(
        input.guard.permissionlessPriceThreshold,
        REDEMPTION_GUARD_DECIMALS,
      ),
    }),
  };
}

export function adaptResupplyPairSnapshots(
  snapshots: readonly ResupplyPairSnapshot[],
  underlyings: readonly ResupplyUnderlyingDescriptor[] | undefined,
  redemptionTelemetry?: RedemptionTelemetryInput,
  chain = "ethereum",
): AdapterResult {
  const underlyingByAddress = buildUnderlyingMap(underlyings);
  const valueByUnderlying = new Map<
    string,
    {
      value: number;
      descriptor: ResupplyUnderlyingDescriptor;
      pairCount: number;
    }
  >();
  const components: Array<Record<string, unknown>> = [];
  let totalBorrowUsd = 0;
  let totalCollateralAssetsUsd = 0;

  for (const snapshot of snapshots) {
    totalBorrowUsd += decimalNumberFromBigInt(snapshot.totalBorrowAmount, snapshot.underlyingDecimals);
    if (snapshot.totalCollateralAssets === 0n) {
      if (snapshot.totalBorrowAmount > 0n) {
        throw new Error(
          `resupply-pairs ${snapshot.pairAddress} has positive borrow and zero converted collateral assets`,
        );
      }
      continue;
    }

    const underlyingAddress = normalizeEvmAddress(snapshot.underlyingAddress);
    const descriptor = underlyingAddress ? underlyingByAddress.get(underlyingAddress) : undefined;
    if (!underlyingAddress || !descriptor) {
      throw new Error(`resupply-pairs unmapped positive-collateral underlying ${snapshot.underlyingAddress}`);
    }

    const value = decimalNumberFromBigInt(snapshot.totalCollateralAssets, snapshot.underlyingDecimals);
    totalCollateralAssetsUsd += value;
    const current = valueByUnderlying.get(underlyingAddress);
    valueByUnderlying.set(underlyingAddress, {
      descriptor,
      value: (current?.value ?? 0) + value,
      pairCount: (current?.pairCount ?? 0) + 1,
    });
    components.push({
      pairKey: snapshot.pairKey,
      pairAddress: snapshot.pairAddress,
      underlyingAddress: snapshot.underlyingAddress,
      collateralAddress: snapshot.collateralAddress,
      totalBorrowAmount: snapshot.totalBorrowAmount.toString(),
      totalBorrowShares: snapshot.totalBorrowShares.toString(),
      totalCollateralShares: snapshot.totalCollateralShares.toString(),
      totalCollateralAssets: snapshot.totalCollateralAssets.toString(),
      ...(snapshot.maxRedeemableDebt != null ? { maxRedeemableDebt: snapshot.maxRedeemableDebt.toString() } : {}),
    });
  }

  if (totalCollateralAssetsUsd <= 0 || valueByUnderlying.size === 0) {
    throw new Error("resupply-pairs found no positive converted collateral assets");
  }

  return {
    slices: slicesFromValues(
      [...valueByUnderlying.values()].map(({ descriptor, value }) => ({
        sourceKey: `resupply-pairs:${chain}:${descriptor.address.toLowerCase()}`,
        value,
        name: descriptor.name,
        risk: descriptor.risk,
        ...(descriptor.coinId ? { coinId: descriptor.coinId } : {}),
        ...(descriptor.depType ? { depType: descriptor.depType } : {}),
      })),
    ),
    metadata: {
      totalBorrowUsd,
      totalCollateralAssetsUsd,
      pairCount: snapshots.length,
      activePairCount: components.length,
      ...buildRedemptionTelemetry(snapshots, redemptionTelemetry),
      ...notApplicableFreshnessMetadata({
        proofKind: "resupply-pair-accounting",
        components,
      }),
    },
  };
}

export const fetchResupplyPairsReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const input = requireOnchainInput(config.inputs.primary, "resupply-pairs");
  const params = parseLiveReserveAdapterParams("resupply-pairs", config.params);
  const plan = await pinnedBlockPlan({ chain: input.chain, signal, ctx, ...params });
  ctx = plan.ctx;
  const callOptions = {
    chain: input.chain,
    signal,
    ctx,
    rpcUrl: params.rpcUrl,
    fallbackRpcUrl: params.fallbackRpcUrl,
    timeoutMs: 12_000,
  };

  const redemptionHandlerAddress = params.redemptionHandlerAddress
    ? requireEvmAddress(params.redemptionHandlerAddress, "resupply-pairs redemption handler is not a valid address")
    : undefined;
  const pairs = params.pairs.map((pair, index) => {
    throwIfAborted(signal);
    return {
      ...pair,
      index,
      pairAddress: requireEvmAddress(pair.address, `resupply-pairs configured pair ${pair.key} is not a valid address`),
    };
  });

  const firstStage = await executeMulticallObservationPlan({
    adapterKey: "resupply-pairs",
    ...callOptions,
    fields: [
      ...(redemptionHandlerAddress ? [
        customObservation({
          label: "guard-enabled", contract: redemptionHandlerAddress, data: GUARD_ENABLED_SELECTOR,
          optional: true, decode: decodeStrictBoolWord,
        }),
        customObservation({
          label: "permissionless-price-threshold", contract: redemptionHandlerAddress, data: PERMISSIONLESS_PRICE_THRESHOLD_SELECTOR,
          optional: true, decode: decodeUint256Word,
        }),
        customObservation({
          label: "reusd-oracle-price", contract: redemptionHandlerAddress, data: REUSD_ORACLE_PRICE_SELECTOR,
          optional: true, decode: decodeUint256Word,
        }),
      ] : []),
      ...pairs.flatMap(({ index, pairAddress }) => [
        customObservation({
          label: `pair:${index}:underlying`, contract: pairAddress, data: UNDERLYING_SELECTOR,
          decode: (raw) => requireNonZeroAddressWord(raw, `resupply-pairs underlying() for ${pairAddress}`),
        }),
        customObservation({
          label: `pair:${index}:accounting`, contract: pairAddress, data: GET_PAIR_ACCOUNTING_SELECTOR,
          decode: (raw) => decodePairAccounting(raw, pairAddress),
        }),
        customObservation({
          label: `pair:${index}:collateral`, contract: pairAddress, data: COLLATERAL_SELECTOR,
          decode: (raw) => requireNonZeroAddressWord(raw, `resupply-pairs collateral() for ${pairAddress}`),
        }),
        ...(redemptionHandlerAddress ? [customObservation({
          label: `pair:${index}:max-redeemable-debt`, contract: redemptionHandlerAddress,
          data: encodeGetMaxRedeemableDebtCall(pairAddress), optional: true, decode: decodeUint256Word,
        })] : []),
      ]),
    ],
    onDecodeError: (error) => { throw error; },
    multicallErrorMessage: "resupply-pairs first-stage multicall failed",
  });
  const pairState = pairs.map(({ index, pairAddress, ...pair }) => ({
    ...pair, index, pairAddress,
    underlyingAddress: firstStage.values[`pair:${index}:underlying`],
    collateralAddress: firstStage.values[`pair:${index}:collateral`],
    accounting: firstStage.values[`pair:${index}:accounting`],
  }));

  if (redemptionHandlerAddress) {
    const values = firstStage.values;
    const price = values["reusd-oracle-price"];
    const threshold = values["permissionless-price-threshold"];
    const guardBlocks = values["guard-enabled"] === true
      && price != null
      && threshold != null
      && price >= threshold;
    const allZeroRedeemableDebt = pairs.length > 0
      && pairs.every(({ index }) => values[`pair:${index}:max-redeemable-debt`] === 0n);
    if (guardBlocks || allZeroRedeemableDebt) {
      ctx?.recordRedemptionHoldConstraint?.({ blocked: true });
    }
  }

  const secondStage = await executeMulticallObservationPlan({
    adapterKey: "resupply-pairs",
    ...callOptions,
    fields: pairState.flatMap(({ index, collateralAddress, underlyingAddress, accounting }) => [
      customObservation({
        label: `pair:${index}:collateral-assets`, contract: collateralAddress,
        data: encodeConvertToAssetsCall(accounting.totalCollateral),
        optional: true, decode: decodeUint256Word,
      }),
      customObservation({
        label: `pair:${index}:vault-asset`, contract: collateralAddress, data: ASSET_SELECTOR,
        decode: (raw) => requireNonZeroAddressWord(raw, `resupply-pairs asset() for ${collateralAddress}`),
      }),
      customObservation({
        label: `pair:${index}:underlying-decimals`, contract: underlyingAddress, data: DECIMALS_SELECTOR,
        optional: true, decode: decodeUint256Word,
      }),
    ]),
    onDecodeError: (error) => { throw error; },
    multicallErrorMessage: "resupply-pairs collateral conversion multicall failed",
  });

  const snapshots = pairState.map(({
    index,
    key,
    pairAddress,
    underlyingAddress,
    collateralAddress,
    accounting,
  }) => {
    const totalCollateralAssets = requireTelemetryValue(
      secondStage.values[`pair:${index}:collateral-assets`], `convertToAssets() for ${collateralAddress}`,
    );
    const vaultAsset = secondStage.values[`pair:${index}:vault-asset`];
    if (vaultAsset !== normalizeEvmAddress(underlyingAddress)) {
      throw new Error(
        `resupply-pairs collateral vault ${collateralAddress} asset() mismatch: expected ${underlyingAddress}, got ${vaultAsset}`,
      );
    }
    const underlyingDecimalsRaw = requireTelemetryValue(
      secondStage.values[`pair:${index}:underlying-decimals`], `decimals() for ${underlyingAddress}`,
    );
    if (underlyingDecimalsRaw > 36n) {
      throw new Error(`resupply-pairs underlying ${underlyingAddress} decimals() out of range`);
    }
    return {
      pairKey: key,
      pairAddress,
      underlyingAddress,
      collateralAddress,
      underlyingDecimals: Number(underlyingDecimalsRaw),
      totalBorrowAmount: accounting.totalBorrowAmount,
      totalBorrowShares: accounting.totalBorrowShares,
      totalCollateralShares: accounting.totalCollateral,
      totalCollateralAssets,
    };
  });

  const warnings: NonNullable<AdapterResult["warnings"]> = [];
  let snapshotsWithRedemption: readonly ResupplyPairSnapshot[] = snapshots;
  let redemptionTelemetry: RedemptionTelemetryInput | undefined;
  let redemptionHoldBlocked = false;
  if (redemptionHandlerAddress) {
    try {
      const guard: RedemptionGuardSnapshot = {
        guardEnabled: requireTelemetryValue(
          firstStage.values["guard-enabled"], `guardEnabled() for ${redemptionHandlerAddress}`,
        ),
        permissionlessPriceThreshold: requireTelemetryValue(
          firstStage.values["permissionless-price-threshold"], `permissionlessPriceThreshold() for ${redemptionHandlerAddress}`,
        ),
        reUsdOraclePrice: requireTelemetryValue(
          firstStage.values["reusd-oracle-price"], `reUsdOraclePrice() for ${redemptionHandlerAddress}`,
        ),
      };
      snapshotsWithRedemption = snapshots.map((snapshot, index) => ({
        ...snapshot,
        maxRedeemableDebt: requireTelemetryValue(
          firstStage.values[`pair:${index}:max-redeemable-debt`], `getMaxRedeemableDebt() for ${snapshot.pairAddress}`,
        ),
      }));
      redemptionTelemetry = { redemptionHandlerAddress, guard };
    } catch (error) {
      const values = firstStage.values;
      const price = values["reusd-oracle-price"];
      const threshold = values["permissionless-price-threshold"];
      redemptionHoldBlocked = (values["guard-enabled"] === true && price != null && threshold != null && price >= threshold) ||
        snapshots.every((_, index) => values[`pair:${index}:max-redeemable-debt`] === 0n);
      warnings.push(reserveDegradedWarning(
        "resupply-redemption-telemetry-failed",
        `Resupply redemption telemetry decode failed; reserves published without redemption metadata: ${toErrorMessage(error)}`,
      ));
    }
  }

  const result = adaptResupplyPairSnapshots(
    snapshotsWithRedemption,
    params.underlyings,
    redemptionTelemetry,
  );
  return {
    ...result,
    ...(redemptionHoldBlocked ? { redemptionHoldBlocked } : {}),
    ...(warnings.length > 0 ? { warnings: [...(result.warnings ?? []), ...warnings] } : {}),
    metadata: { ...result.metadata, observedBlock: plan.observedBlock },
  };
};
