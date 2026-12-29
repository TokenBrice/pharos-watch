import { decimalNumberFromBigInt } from "../helpers";
import { parseBoundedDecimals, ratioFromRaw } from "../slice-math";
import type { ExecutableRedemptionObservation } from "../../../lib/redemption-backstop-capacity/observers/executable-redemption-read-client";
import {
  SOURCE_TELEMETRY_KEYS, makeObservation, makeUnavailableObservation, routeForSource,
  type CapacityProbeResult, type Erc4626CapacityObservation, type Erc4626CapacityPauseProbe,
  type Erc4626CapacitySource, type ObserveConfiguredErc4626CapacityInput, type RedemptionCapacityTelemetry,
} from "./capacity-observation";

type Erc4626CapacityDiagnostics = { capacityUnavailable?: true; collateralHealthGate?: "open" | "restricted" | "unreadable" };

function decodeErc20Decimals(raw: bigint | null): number | null {
  return raw == null ? null : parseBoundedDecimals(raw);
}

export async function observeConfiguredErc4626Capacity(
  input: ObserveConfiguredErc4626CapacityInput,
): Promise<Erc4626CapacityObservation | null> {
  const configured = input.configured;
  if (!configured) {
    const underlyingDecimals = decodeErc20Decimals(input.underlyingDecimalsRaw);
    return input.idleCapacityRaw != null && underlyingDecimals != null
      ? makeObservation("erc4626-idle-underlying", input.idleCapacityRaw, underlyingDecimals)
      : null;
  }

  const underlyingDecimals = decodeErc20Decimals(input.underlyingDecimalsRaw);
  let probe: CapacityProbeResult;
  let source: Erc4626CapacitySource;
  switch (configured.source) {
    case "atomic-full-backing":
      return makeObservation(
        "erc4626-atomic-full-backing",
        input.supplyAssetsRaw,
        underlyingDecimals ?? 0,
        [],
        undefined,
        underlyingDecimals == null ? { capacityUnavailable: true } : {},
      );
    case "fraxtal-hop-withdrawable": {
      const { observeFraxtalHopCapacity } = await import("./capacity-fraxtal");
      return observeFraxtalHopCapacity(input, configured);
    }
    case "morpho-vault-v2": {
      const { fetchMorphoVaultV2Liquidity } = await import("./morpho");
      source = "morpho-vault-v2-liquidity";
      probe = await fetchMorphoVaultV2Liquidity({ ...input, config: configured });
      break;
    }
    case "morpho-vault-v1": {
      const { fetchMorphoVaultV1Liquidity } = await import("./morpho");
      source = "morpho-vault-v1-liquidity";
      probe = await fetchMorphoVaultV1Liquidity({ ...input, config: configured });
      break;
    }
    case "yearn-v3-withdrawable": {
      const { fetchYearnV3WithdrawableCapacity } = await import("./capacity-yearn");
      source = configured.source;
      probe = await fetchYearnV3WithdrawableCapacity({ ...input, settlementDelaySec: configured.settlementDelaySec });
      break;
    }
    case "stusds-unused-funds": {
      const { fetchStusdsUnusedFundsCapacity } = await import("./capacity-stusds");
      source = configured.source;
      probe = await fetchStusdsUnusedFundsCapacity({ ...input, config: configured });
      break;
    }
    case "sbold-sp-withdrawable": {
      const { fetchSboldSpWithdrawableCapacity } = await import("./capacity-sbold");
      source = configured.source;
      probe = await fetchSboldSpWithdrawableCapacity(input);
      break;
    }
    default: {
      const unhandled: never = configured;
      throw new Error(`Unsupported ERC-4626 capacity profile: ${String(unhandled)}`);
    }
  }

  if (probe.capacityRaw != null && underlyingDecimals != null) {
    return makeObservation(source, probe.capacityRaw, underlyingDecimals, probe.warnings, probe.route, probe.diagnostics, probe.telemetry);
  }

  return makeUnavailableObservation(source, input.idleCapacityRaw, underlyingDecimals, probe.warnings, probe.route, undefined, probe.diagnostics);
}

const MORPHO_LIQUIDITY_OPEN_REASON =
  "Morpho listed-vault in-kind liquidity positive via protocol API this run";

const ROUTE_OPEN_REASON_BY_CAPACITY_SOURCE: Partial<Record<Erc4626CapacitySource, string>> = {
  "erc4626-atomic-full-backing":
    "Reviewer-asserted unconstrained external-savings redemption; full convertible backing readable on-chain this run",
  "erc4626-idle-underlying":
    "Idle underlying redemption liquidity readable on-chain this run; no on-chain pause surface reported paused",
  "morpho-vault-v1-liquidity": MORPHO_LIQUIDITY_OPEN_REASON,
  "morpho-vault-v2-liquidity": MORPHO_LIQUIDITY_OPEN_REASON,
  "yearn-v3-withdrawable":
    "Yearn V3 withdrawable liquidity positive and isShutdown() false this run",
  "sbold-sp-withdrawable":
    "sBOLD Stability Pool withdrawable BOLD positive via calcFragments() this run",
};

function resolveRouteOpenness(
  capacitySource: Erc4626CapacitySource,
  capacityRaw: bigint,
  pauseProbe: Erc4626CapacityPauseProbe,
): Pick<RedemptionCapacityTelemetry, "routeStatus" | "routeStatusSource" | "routeStatusReason"> {
  if (pauseProbe.paused === true) {
    return {
      routeStatus: "paused",
      routeStatusSource: "onchain",
      routeStatusReason: "Vault paused() returned true on-chain",
    };
  }
  if (pauseProbe.shutdown === true) {
    return {
      routeStatus: "paused",
      routeStatusSource: "onchain",
      routeStatusReason: "Yearn vault isShutdown() returned true on-chain",
    };
  }
  if (capacityRaw <= 0n) return {};
  // A null pause word covers both a vault without the surface and a failed
  // probe; neither supports an openness verdict, so publish none.
  if (pauseProbe.paused == null) return {};
  if (capacitySource === "yearn-v3-withdrawable" && pauseProbe.shutdown !== false) return {};
  const routeStatusReason = ROUTE_OPEN_REASON_BY_CAPACITY_SOURCE[capacitySource];
  if (!routeStatusReason) return {};
  const protocolApi = routeForSource(capacitySource).freshnessKind === "same-run-api";
  return {
    routeStatus: "open",
    routeStatusSource: protocolApi ? "protocol-api" : "onchain",
    routeStatusReason,
  };
}

type ProjectableCapacity = RedemptionCapacityTelemetry & {
  capacityState?: ExecutableRedemptionObservation["capacityState"];
};

export function buildExecutableRedemptionCapacityTelemetry(
  observation: ExecutableRedemptionObservation,
  supplyAssetsRaw: bigint,
): ProjectableCapacity | null {
  const quantified = observation.capacityState !== "unquantified";
  const capacityRaw =
    observation.capacityRaw > supplyAssetsRaw ? supplyAssetsRaw : observation.capacityRaw;
  const capacityUsd = quantified ? decimalNumberFromBigInt(capacityRaw, observation.underlyingDecimals) : null;
  if (capacityUsd != null && (!Number.isFinite(capacityUsd) || capacityUsd < 0)) return null;
  const capacityRatioOfSupply = quantified ? ratioFromRaw(capacityRaw, supplyAssetsRaw) : null;
  return {
    capacityState: observation.capacityState,
    ...(capacityUsd != null ? { capacityUsd } : {}),
    // Required internally, but a diagnostic placeholder is never projected as capacity.
    capacityRaw: capacityRaw.toString(),
    capacitySource: observation.capacitySource,
    ...(observation.settlementBoundUnproven ? { settlementBoundUnproven: true } : {}),
    freshnessKind: observation.freshnessKind,
    routeStatusSource: observation.routeStatusSource,
    underlyingDecimals: observation.underlyingDecimals,
    ...(capacityRatioOfSupply != null ? { capacityRatioOfSupply } : {}),
    capacityKind: observation.capacityKind,
    ...(observation.settlementDelaySec != null
      ? { settlementDelaySec: observation.settlementDelaySec }
      : {}),
    blockNumber: observation.blockNumber,
    sourceTimestamp: observation.sourceTimestamp,
    sourceUrls: observation.sourceUrls,
    holderEligibility: observation.holderEligibility,
    routeStatus: observation.routeStatus,
    routeStatusReason: observation.routeStatusReason,
    ...(observation.feeBps != null ? { feeBps: observation.feeBps } : {}),
    outputAssetKeys: observation.outputAssetKeys,
    observerDiagnostics: observation.diagnostics,
  };
}

export function finalizeErc4626RedemptionCapacity(input: {
  supplyAssetsRaw: bigint;
  idleCapacityRaw: bigint | null;
  diagnosticIdleBalanceRaw?: bigint | null;
  configured: Erc4626CapacityObservation | null;
  pause: Erc4626CapacityPauseProbe;
}): RedemptionCapacityTelemetry | null {
  const { configured } = input;
  if (!configured || configured.diagnostics.capacityUnavailable === true) return null;
  // Remote withdrawability is diagnostic, not an executable whole-route bound.
  // Retain the accepted packet and route diagnosis without emitting a fake zero
  // or falling back to independently measured Ethereum idle.
  if (configured.source === "fraxtal-hop-withdrawable" && configured.route.settlementBoundUnproven) return null;

  const { supplyAssetsRaw, idleCapacityRaw, pause } = input;
  const diagnosticIdleRaw = input.diagnosticIdleBalanceRaw !== undefined ? input.diagnosticIdleBalanceRaw : idleCapacityRaw;
  const underlyingDecimals = configured.underlyingDecimals;
  if (configured.source === "erc4626-atomic-full-backing") {
    const capacityUsd = decimalNumberFromBigInt(supplyAssetsRaw, underlyingDecimals);
    if (!Number.isFinite(capacityUsd) || capacityUsd < 0) return null;
    const capacityRatioOfSupply = ratioFromRaw(supplyAssetsRaw, supplyAssetsRaw);
    return {
      capacityUsd,
      capacityRaw: supplyAssetsRaw.toString(),
      capacitySource: "erc4626-atomic-full-backing",
      ...configured.route,
      ...(diagnosticIdleRaw != null ? { idleUnderlyingBalanceRaw: diagnosticIdleRaw.toString() } : {}),
      underlyingDecimals,
      ...(capacityRatioOfSupply != null ? { capacityRatioOfSupply } : {}),
      ...resolveRouteOpenness("erc4626-atomic-full-backing", supplyAssetsRaw, pause),
    };
  }

  const idleRaw = idleCapacityRaw ?? 0n;
  // Source-bound routes and vaults whose wallet cash is excluded from
  // redemption accounting cannot use wallet cash as an executable floor.
  // MetaMorpho V1/V1.1 ordinary withdrawals source market claims, not donations.
  // stUSDS's vault balance is first-loss capital encumbered by Lockstake debt.
  const sourceBound = idleCapacityRaw == null ||
    configured.source === "fraxtal-hop-withdrawable" ||
    configured.source === "morpho-vault-v1-liquidity" ||
    configured.source === "stusds-unused-funds";
  let capacitySource: Erc4626CapacitySource = sourceBound ? configured.source : "erc4626-idle-underlying";
  let uncappedCapacityRaw = sourceBound ? configured.capacityRaw : idleRaw;
  if (
    configured.source !== "erc4626-idle-underlying" &&
    configured.capacityRaw > uncappedCapacityRaw
  ) {
    capacitySource = configured.source;
    uncappedCapacityRaw = configured.capacityRaw;
  }
  const capacityRaw = uncappedCapacityRaw > supplyAssetsRaw ? supplyAssetsRaw : uncappedCapacityRaw;
  const capacityUsd = decimalNumberFromBigInt(capacityRaw, underlyingDecimals);
  if (!Number.isFinite(capacityUsd) || capacityUsd < 0) return null;

  const capacityRatioOfSupply = ratioFromRaw(capacityRaw, supplyAssetsRaw);
  const route = configured.route;
  const provenance = routeForSource(capacitySource);
  const diagnostics = configured.diagnostics as Erc4626CapacityDiagnostics;
  const usesSboldSpWithdrawable = configured.source === "sbold-sp-withdrawable";
  const observedRouteOpenness = resolveRouteOpenness(capacitySource, capacityRaw, pause);
  const defaultRouteOpenness = observedRouteOpenness.routeStatus === "paused"
    ? observedRouteOpenness
    : route.routeStatus === "paused" || route.routeStatus === "degraded"
      ? {
          routeStatus: route.routeStatus,
          routeStatusSource: route.routeStatusSource,
          routeStatusReason: route.routeStatusReason,
        }
      : configured.diagnostics.routeOpennessUnproven === true
        ? {}
        : observedRouteOpenness;
  const routeOpenness =
    usesSboldSpWithdrawable && defaultRouteOpenness.routeStatus !== "paused"
      ? diagnostics.collateralHealthGate === "restricted"
        ? {
            routeStatus: "degraded" as const,
            routeStatusSource: "onchain" as const,
            routeStatusReason:
              "sBOLD collateral in BOLD exceeds maxCollInBold; _maxWithdraw() and _maxRedeem() return zero",
          }
        : diagnostics.collateralHealthGate !== "open"
          ? {
              routeStatus: "unknown" as const,
              routeStatusReason: "sBOLD collateral-health gate could not be read on-chain this run",
            }
          : defaultRouteOpenness.routeStatus === "open"
          ? {
              routeStatus: "open" as const,
              routeStatusSource: "onchain" as const,
              routeStatusReason:
                "sBOLD Stability Pool withdrawable BOLD positive and collateral-health gate open on-chain this run",
            }
          : defaultRouteOpenness
      : defaultRouteOpenness;
  // Per-source raw projections arrive with the observation. Publish them when
  // the probe's source actually backs the capacity, except Morpho, whose
  // liquidity fields document the configured source regardless of the winner.
  const publishProbeTelemetry =
    capacitySource === configured.source ||
    configured.source === "morpho-vault-v1-liquidity" ||
    configured.source === "morpho-vault-v2-liquidity";

  return {
    capacityUsd,
    capacityRaw: capacityRaw.toString(),
    capacitySource,
    freshnessKind: provenance.freshnessKind,
    ...(diagnosticIdleRaw != null ? { idleUnderlyingBalanceRaw: diagnosticIdleRaw.toString() } : {}),
    underlyingDecimals,
    ...(capacityRatioOfSupply != null ? { capacityRatioOfSupply } : {}),
    ...routeOpenness,
    ...(usesSboldSpWithdrawable && route.capacityKind
      ? { capacityKind: route.capacityKind }
      : {}),
    ...(capacitySource === "yearn-v3-withdrawable"
      ? {
          settlementDelaySec: route.settlementDelaySec,
          ...(route.capacityKind ? { capacityKind: route.capacityKind } : {}),
        }
      : {}),
    ...(capacitySource === "fraxtal-hop-withdrawable"
      ? { ...route, ...routeOpenness, capacityKind: route.capacityKind ?? "documented-bound" as const }
      : {}),
    ...(publishProbeTelemetry ? configured.telemetry : {}),
  };
}

export function projectErc4626RedemptionMetadata(
  telemetry: ProjectableCapacity,
): Record<string, unknown> {
  return {
    ...(telemetry.capacityState !== "unquantified" ? { redemptionCapacityRaw: telemetry.capacityRaw } : {}),
    redemptionCapacitySource: telemetry.capacitySource,
    ...(telemetry.idleUnderlyingBalanceRaw != null ? { idleUnderlyingBalanceRaw: telemetry.idleUnderlyingBalanceRaw } : {}),
    underlyingDecimals: telemetry.underlyingDecimals,
    ...projectPresentCapacityFields(telemetry, SOURCE_TELEMETRY_KEYS),
  };
}

function projectPresentCapacityFields<Key extends keyof RedemptionCapacityTelemetry>(
  telemetry: RedemptionCapacityTelemetry,
  keys: readonly Key[],
): Pick<RedemptionCapacityTelemetry, Key> {
  const projected = {} as Pick<RedemptionCapacityTelemetry, Key>;
  for (const key of keys) {
    const value = telemetry[key];
    if (value != null) projected[key] = value;
  }
  return projected;
}

/** Nested public fields, without raw source diagnostics or adapter-owned route overrides. */
export function projectErc4626RedemptionTelemetry(telemetry: ProjectableCapacity) {
  return {
    ...(telemetry.capacityState != null ? { capacityState: telemetry.capacityState } : {}),
    ...projectPresentCapacityFields(telemetry, ["capacityUsd", "capacityRatioOfSupply", "outputAssetKeys"]),
    capacityKind: telemetry.capacityKind ?? "live-direct" as const,
    ...projectPresentCapacityFields(telemetry, [
      "settlementBoundUnproven", "settlementDelaySec", "blockNumber", "sourceTimestamp",
      "sourceUrls", "holderEligibility", "feeBps", "observerDiagnostics", "freshnessKind",
    ]),
  };
}
