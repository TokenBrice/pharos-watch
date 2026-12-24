import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import { buildCoverageShortfallWarnings } from "./helpers";
import { capacityFromTokenAmounts } from "./slice-math";
import type { AdapterResult } from "./types";

export interface WrapperCoverage {
  totalSupplyRaw: bigint;
  wrapperDecimals: number;
  underlyingBalanceRaw: bigint;
  underlyingDecimals: number;
  capacityUsd: number;
  capacityRatioOfSupply: number | undefined;
  collateralizationRatio: number | undefined;
}

export function readWrapperCoverage(args: {
  totalSupplyRaw: bigint;
  wrapperDecimals: number;
  underlyingBalanceRaw: bigint;
  underlyingDecimals: number;
}): WrapperCoverage {
  return {
    ...args,
    ...capacityFromTokenAmounts(
      args.underlyingBalanceRaw,
      args.underlyingDecimals,
      args.totalSupplyRaw,
      args.wrapperDecimals,
    ),
  };
}

export function wrapperCoverageResult(args: {
  coverage: WrapperCoverage;
  slice: ReserveSlice;
  otherSlices?: ReserveSlice[];
  warningMessage: (coveragePct: string) => string;
  warnings?: LiveReserveWarning[];
  metadata: Record<string, unknown>;
  redemption: {
    routeStatus: "open" | "paused" | "cohort-limited" | "unknown";
    routeStatusSource: "onchain" | "static-config";
    routeStatusReason?: string;
    holderEligibility: "any-holder" | "whitelisted-primary";
    /** Set when the measured exit is narrower than the wrapper's whole backing. */
    capacity?: Pick<WrapperCoverage, "capacityUsd" | "capacityRatioOfSupply">;
    outputAssetKeys?: readonly string[];
    sourceUrls?: string[];
  };
}): AdapterResult {
  const { coverage } = args;
  const capacity = args.redemption.capacity ?? coverage;
  const warnings = [
    ...buildCoverageShortfallWarnings({
      code: "reserve-undercollateralized",
      message: args.warningMessage,
      coverageRatio: coverage.collateralizationRatio,
    }),
    ...(args.warnings ?? []),
  ];
  return {
    slices: [args.slice, ...(args.otherSlices ?? [])],
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...args.metadata,
      totalSupplyRaw: coverage.totalSupplyRaw.toString(),
      wrapperDecimals: coverage.wrapperDecimals,
      underlyingBalanceRaw: coverage.underlyingBalanceRaw.toString(),
      underlyingDecimals: coverage.underlyingDecimals,
      ...(coverage.collateralizationRatio != null && Number.isFinite(coverage.collateralizationRatio)
        ? { collateralizationRatio: coverage.collateralizationRatio }
        : {}),
      redemption: {
        capacityUsd: capacity.capacityUsd,
        ...(capacity.capacityRatioOfSupply != null
          ? { capacityRatioOfSupply: capacity.capacityRatioOfSupply }
          : {}),
        capacityKind: "live-direct" as const,
        freshnessKind: "same-run-onchain" as const,
        routeStatus: args.redemption.routeStatus,
        routeStatusSource: args.redemption.routeStatusSource,
        ...(args.redemption.routeStatusReason ? { routeStatusReason: args.redemption.routeStatusReason } : {}),
        holderEligibility: args.redemption.holderEligibility,
        settlementDelaySec: 0,
        ...(args.redemption.outputAssetKeys ? { outputAssetKeys: [...args.redemption.outputAssetKeys] } : {}),
        ...(args.redemption.sourceUrls ? { sourceUrls: args.redemption.sourceUrls } : {}),
      },
    },
  };
}
