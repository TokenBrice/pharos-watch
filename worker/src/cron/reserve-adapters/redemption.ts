import { toErrorMessage } from "@shared/lib/error-utils";
import type {
  LiveReserveInput,
  LiveReserveRedemptionTelemetry,
  LiveReserveRedemptionTelemetryKnownFields,
  LiveReserveSnapshotMetadata,
} from "@shared/types/live-reserves";
import { LiveReserveRedemptionTelemetrySchema } from "@shared/types/live-reserves";
import type { RedemptionHolderEligibility } from "@shared/types/redemption";
import type { RedemptionHoldLimits } from "../../lib/redemption-backstop/reserve-reading";
import { RedemptionHoldBlockedError, RedemptionHoldLimitedError, type AdapterContext } from "./types";
import { fetchOnchainRateBps, type OnchainRateProbe } from "./onchain";

/** Inspect the settled probe before propagating a concurrent book failure. */
export function requireReserveRead<T>(result: PromiseSettledResult<T>, blocked = false, limits?: RedemptionHoldLimits): T {
  if (result.status === "fulfilled") return result.value;
  if (blocked) throw new RedemptionHoldBlockedError(toErrorMessage(result.reason), { cause: result.reason });
  if (limits && Object.values(limits).some((limit) => limit != null)) throw new RedemptionHoldLimitedError(toErrorMessage(result.reason), limits, { cause: result.reason });
  throw result.reason;
}

type EvmInput = Extract<LiveReserveInput, { kind: "onchain-evm" }>;

type LiveRouteStatusSource = Extract<
  LiveReserveRedemptionTelemetryKnownFields["routeStatusSource"],
  "onchain" | "protocol-api"
>;
/** Opaque protocol diagnostics, separate from the schema-owned common wire fields. */
interface RedemptionSnapshotMetadataExtensions {
  basketWeights?: Array<{ assetId: string; weight: number }>;
  chainCapacities?: Array<Record<string, unknown>>;
  sharedResourceKey?: string;
  redemptionHandlerAddress?: string;
  guardEnabled?: boolean;
  reUsdOraclePrice?: number;
  permissionlessPriceThreshold?: number;
  litePsmAddress?: string;
  litePsmPocket?: string;
  litePsmGem?: string;
  litePsmUsdcBalanceRaw?: string;
}


type BuildRedemptionSnapshotMetadataBase = Omit<
  LiveReserveRedemptionTelemetryKnownFields,
  "feeBps" | "routeStatusSource"
> & RedemptionSnapshotMetadataExtensions & {
  feeBps?: LiveReserveRedemptionTelemetryKnownFields["feeBps"] | null;
};

type BuildRedemptionSnapshotMetadataOptions =
  | (BuildRedemptionSnapshotMetadataBase & {
      routeStatusSource?: Exclude<LiveReserveRedemptionTelemetryKnownFields["routeStatusSource"], LiveRouteStatusSource>;
      routeObserved?: never;
    })
  | (BuildRedemptionSnapshotMetadataBase & {
      routeStatusSource: LiveRouteStatusSource;
      routeObserved: true;
    });

interface DocumentedRedemptionTelemetryOptions {
  holderEligibility?: RedemptionHolderEligibility;
}

export function buildDocumentedRedemptionTelemetry(
  sourceTimestamp?: number | null,
  options: DocumentedRedemptionTelemetryOptions = {},
): LiveReserveRedemptionTelemetry {
  return {
    capacityKind: "documented-bound",
    freshnessKind: sourceTimestamp != null ? "verified-source-timestamp" : "unverified",
    ...(sourceTimestamp != null ? { sourceTimestamp } : {}),
    routeStatus: "unknown",
    ...(options.holderEligibility ? { holderEligibility: options.holderEligibility } : {}),
  };
}

export function buildRedemptionSnapshotMetadata(
  options: BuildRedemptionSnapshotMetadataOptions,
): Pick<LiveReserveSnapshotMetadata, "redemption"> {
  const { feeBps, routeObserved, routeStatusSource, capacityRatioOfSupply, ...redemption } = options;
  // A finite share above 1 is a real observation the unit-ratio wire field cannot
  // carry; clamping would publish a capped statistic (R7), so omit only the share
  // and keep capacityUsd. Non-finite or negative shares pass through to fatal
  // output validation rather than being filtered into a valid claim.
  const publishedCapacityRatio =
    capacityRatioOfSupply != null && Number.isFinite(capacityRatioOfSupply) && capacityRatioOfSupply > 1
      ? undefined
      : capacityRatioOfSupply;
  // Preserve malformed arrays for fatal output validation; never filter bad evidence into a valid claim.
  if (redemption.sourceUrls !== undefined &&
    LiveReserveRedemptionTelemetrySchema.shape.sourceUrls.safeParse(redemption.sourceUrls).success) {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const url of redemption.sourceUrls) {
      const value = new URL(url).toString();
      if (!seen.has(value)) {
        seen.add(value);
        normalized.push(value);
      }
    }
    redemption.sourceUrls = normalized;
  }
  const routeStatusSourceRequiresObservation =
    routeStatusSource === "onchain" || routeStatusSource === "protocol-api";
  return {
    redemption: {
      ...redemption,
      ...(publishedCapacityRatio !== undefined ? { capacityRatioOfSupply: publishedCapacityRatio } : {}),
      ...(routeStatusSource != null && (!routeStatusSourceRequiresObservation || routeObserved === true)
        ? { routeStatusSource }
        : {}),
      ...(feeBps != null ? { feeBps } : {}),
    },
  };
}

export async function probeOptionalRedemptionRateBps(
  input: EvmInput,
  probe: OnchainRateProbe | undefined,
  signal: AbortSignal,
  ctx?: AdapterContext,
  rpcUrl?: string,
  fallbackRpcUrl?: string,
): Promise<number | null> {
  if (!probe) {
    return null;
  }

  return fetchOnchainRateBps(input, probe, signal, ctx, rpcUrl, fallbackRpcUrl);
}
