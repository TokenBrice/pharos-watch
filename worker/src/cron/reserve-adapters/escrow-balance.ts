import {
  parseLiveReserveAdapterParams,
  type LiveReserveAdapterParamsByKey,
} from "@shared/lib/live-reserve-adapters";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import type { RedemptionRouteStatus } from "@shared/types/redemption";
import { encodeBalanceOfCallData, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";
import { decodeAbiWordAt, decodeUint256Word } from "../../lib/evm-abi-codec";
import { wholeSlice, validateDecimals } from "./slice-math";
import {
  buildCoverageShortfallWarnings,
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  bindAdapterCalls,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveDegradedWarning,
  reserveInfoWarning,
} from "./helpers";
import { RedemptionReadUnavailableError, type AdapterFn } from "./types";

const ADAPTER = "escrow-balance";
const MAX_MULTI_READS = 16;
const WAD = 10n ** 18n;

type EscrowBalanceParams = LiveReserveAdapterParamsByKey[typeof ADAPTER];
type EscrowBalanceMultiParams = Extract<EscrowBalanceParams, { reads: unknown }>;

function readSlice(params: EscrowBalanceParams): ReserveSlice {
  const escrowContract = "reads" in params ? params.reads[0]!.contract : params.contract;
  return {
    ...wholeSlice(`escrow-balance:${escrowContract.toLowerCase()}`, params.slice),
    ...(params.slice.blacklistable != null ? { blacklistable: params.slice.blacklistable } : {}),
  };
}

function encodeSelectorCall(selector: string, args?: readonly string[]): string {
  return `${selector}${(args ?? []).map((word) => word.slice(2)).join("")}`;
}


function parseFirstUint256Word(result: string | null): bigint | null {
  return decodeUint256Word(decodeAbiWordAt(result, 0));
}

async function fetchMultiReadCapacity(
  coin: ReserveAdapterCoin,
  params: EscrowBalanceMultiParams,
  onchain: ReturnType<typeof bindAdapterCalls>,
): Promise<{
  capacityRaw: string[];
  capacityUsd: number;
  routeStatus: RedemptionRouteStatus;
  routeStatusReason: string;
}> {
  if (params.reads.length > MAX_MULTI_READS) {
    throw new Error(`${ADAPTER}: capacity read count exceeds ${MAX_MULTI_READS} for ${coin.id}`);
  }

  const capacityRaw: string[] = [];
  let capacityUsd = 0;

  for (const [index, read] of params.reads.entries()) {
    if (read.identityCheck) {
      const identityRaw = await onchain.uint256(
        read.contract,
        encodeSelectorCall(read.identityCheck.selector, read.identityCheck.args),
      );
      if (identityRaw == null) {
        throw new Error(`${ADAPTER}: identity check ${index + 1} failed for ${coin.id}`);
      }
      if (identityRaw !== BigInt(read.identityCheck.expectedAddress)) {
        throw new Error(`${ADAPTER}: identity check ${index + 1} mismatch for ${coin.id}`);
      }
    }

    const valueRaw = "selector" in read
      ? parseFirstUint256Word(
          await onchain.raw(read.contract, encodeSelectorCall(read.selector, read.args)),
        )
      : await onchain.uint256(read.contract, encodeBalanceOfCallData(read.erc20BalanceOf));
    if (valueRaw == null) {
      throw new Error(`${ADAPTER}: capacity read ${index + 1} failed for ${coin.id}`);
    }

    capacityRaw.push(valueRaw.toString());
    capacityUsd += decimalNumberFromBigInt(valueRaw, read.decimals);
  }

  let paused = false;
  if (params.pauseCheck) {
    const pausedRaw = await onchain.uint256(
      params.pauseCheck.contract,
      encodeSelectorCall(params.pauseCheck.selector, params.pauseCheck.args),
    );
    if (pausedRaw == null) {
      throw new Error(`${ADAPTER}: pause check failed for ${coin.id}`);
    }
    paused = pausedRaw !== 0n;
  }

  if (paused) {
    return {
      capacityRaw,
      capacityUsd,
      routeStatus: "paused",
      routeStatusReason: "Configured on-chain redemption pause check returned true",
    };
  }
  if (capacityUsd > 0 && params.pauseCheck) {
    return {
      capacityRaw,
      capacityUsd,
      routeStatus: "open",
      routeStatusReason:
        `${params.reads.length} pinned capacity reads succeeded with a positive sum and the on-chain pause check returned false`,
    };
  }
  if (capacityUsd > 0) {
    return {
      capacityRaw,
      capacityUsd,
      routeStatus: "unknown",
      routeStatusReason: `${params.reads.length} pinned capacity reads succeeded, but no route gate was observed`,
    };
  }
  return {
    capacityRaw,
    capacityUsd,
    routeStatus: "unknown",
    routeStatusReason: `${params.reads.length} pinned capacity reads succeeded but summed capacity is zero`,
  };
}

async function readRedemptionFeeBps(
  params: EscrowBalanceParams,
  onchain: ReturnType<typeof bindAdapterCalls>,
  coinId: string,
): Promise<{ feeBps?: number; warnings: LiveReserveWarning[] }> {
  if (!params.redemptionFee) return { warnings: [] };
  const raw = await onchain.uint256(params.redemptionFee.contract, params.redemptionFee.selector);
  if (raw == null || raw >= WAD) {
    // A failed or out-of-range fee read withholds the fee; never coerce to zero (R1/R2).
    return {
      warnings: [
        reserveInfoWarning(
          "escrow-redemption-fee-unavailable",
          `Redemption fee read failed or was out of range for ${coinId}`,
        ),
      ],
    };
  }
  return {
    feeBps: Number((raw * 100_000_000n + WAD - 1n) / WAD) / 10_000,
    warnings: [],
  };
}

function compareEscrowSupply(balanceUsd: number, supplyUsd: number | undefined) {
  const coverageRatio = supplyUsd != null && supplyUsd > 0 ? balanceUsd / supplyUsd : undefined;
  return {
    warnings: [
      ...buildCoverageShortfallWarnings({
        code: "reserve-undercollateralized",
        message: (pct) => `Escrow backing covers ${pct}% of coin supply`,
        coverageRatio,
      }),
      ...(balanceUsd === 0 ? [reserveDegradedWarning(
        "escrow-balance-zero", "The observed escrow balance is zero; no immediate redemption capacity remains",
      )] : []),
      ...(supplyUsd != null && supplyUsd <= 0 ? [reserveDegradedWarning(
        "escrow-nonpositive-supply", "Observed coin liabilities are nonpositive; coverage ratios are unavailable",
      )] : []),
    ],
    metadata: supplyUsd == null ? {} : {
      totalReserveUsd: balanceUsd,
      supplyUsd,
      ...(coverageRatio != null ? { collateralizationRatio: coverageRatio } : {}),
    },
    capacityUsd: supplyUsd == null ? balanceUsd : Math.min(balanceUsd, supplyUsd),
    capacityRatioOfSupply: coverageRatio == null ? undefined : Math.min(1, coverageRatio),
  };
}

/**
 * Reads the redemption capacity of a coin whose exit route is paid out of
 * reviewer-pinned escrow/reserve state. The original mode performs one
 * token-denominated view call; the bounded multi-read mode sums several pinned
 * selector or ERC-20 balance reads and withholds the observation if any read or
 * identity check fails. Contracts are config-owned rather than resolved from
 * the coin's deployments because the payout state can live elsewhere.
 */
export const fetchEscrowBalanceReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const input = requireOnchainInput(config.inputs.primary, ADAPTER);
  const params = parseLiveReserveAdapterParams(ADAPTER, config.params);

  const onchain = bindAdapterCalls(input, params, signal, ctx);

  let supplyUsd: number | undefined;
  if (params.compareToCoinSupply) {
    const contract = coin.contracts?.find((deployment) => deployment.chain === input.chain);
    if (!contract) throw new Error(`${ADAPTER}: no ${input.chain} coin contract configured for ${coin.id}`);
    const decimals = validateDecimals(contract.decimals, `${ADAPTER} coin supply decimals`);
    const supplyRaw = await onchain.uint256(contract.address, TOTAL_SUPPLY_SELECTOR);
    if (supplyRaw == null) {
      throw new RedemptionReadUnavailableError(`${ADAPTER}: totalSupply() failed for ${coin.id}`);
    }
    supplyUsd = decimalNumberFromBigInt(supplyRaw, decimals);
  }

  let routeStatus: RedemptionRouteStatus = "unknown";
  let routeStatusReason: string | undefined;
  let observedPause: boolean;
  let escrowBalanceUsd: number;
  let observation: { contractAddresses: string[]; escrowBalanceReadCount: number; escrowBalancesRaw: string[] }
    | { contractAddress: string; escrowBalanceRaw: string };
  if ("reads" in params) {
    const multiRead = await fetchMultiReadCapacity(coin, params, onchain);
    escrowBalanceUsd = multiRead.capacityUsd;
    routeStatus = multiRead.routeStatus;
    routeStatusReason = multiRead.routeStatusReason;
    observedPause = !!params.pauseCheck;
    observation = {
      contractAddresses: [...new Set(params.reads.map((read) => read.contract))],
      escrowBalanceReadCount: params.reads.length,
      escrowBalancesRaw: multiRead.capacityRaw,
    };
  } else {
    const raw = await onchain.uint256(params.contract, encodeSelectorCall(params.selector, params.args));
    if (raw == null) throw new RedemptionReadUnavailableError(`${ADAPTER}: escrow balance call failed for ${coin.id}`);
    escrowBalanceUsd = decimalNumberFromBigInt(raw, params.decimals);
    observation = { contractAddress: params.contract, escrowBalanceRaw: raw.toString() };
    observedPause = !!params.pausedSelector;
    if (params.pausedSelector) {
      const paused = await onchain.uint256(params.contract, params.pausedSelector);
      if (paused == null) throw new Error(`${ADAPTER}: pause check failed for ${coin.id}`);
      routeStatus = paused === 0n ? "open" : "paused";
    }
  }

  const fee = await readRedemptionFeeBps(params, onchain, coin.id);
  const comparison = compareEscrowSupply(escrowBalanceUsd, supplyUsd);
  const warnings = [...comparison.warnings, ...fee.warnings];

  return {
    slices: [readSlice(params)],
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({ proofKind: "escrow-balance-view" }),
      chain: input.chain,
      ...observation,
      escrowBalanceUsd,
      ...comparison.metadata,
      ...buildRedemptionSnapshotMetadata({
        capacityUsd: routeStatus === "paused" ? 0 : comparison.capacityUsd,
        ...(comparison.capacityRatioOfSupply != null ? {
          capacityRatioOfSupply: routeStatus === "paused" ? 0 : comparison.capacityRatioOfSupply,
        } : {}),
        capacityKind: supplyUsd == null ? "live-direct" : "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        routeStatus,
        ...(routeStatusReason ? { routeStatusReason } : {}),
        ...(observedPause
          ? { routeStatusSource: "onchain" as const, routeObserved: true as const }
          : { routeStatusSource: "static-config" as const }),
        ...(fee.feeBps != null ? { feeBps: fee.feeBps } : {}),
        ...(params.holderEligibility ? { holderEligibility: params.holderEligibility } : {}),
        ...(params.settlementDelaySec != null
          ? { settlementDelaySec: params.settlementDelaySec }
          : {}),
        ...(params.redemptionOutputAssetKey
          ? { outputAssetKeys: [params.redemptionOutputAssetKey] }
          : {}),
        sourceUrls: params.sourceUrls,
      }),
    },
  };
};
