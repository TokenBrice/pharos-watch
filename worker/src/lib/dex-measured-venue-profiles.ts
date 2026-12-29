import { UNISWAP_V4_DEPLOYMENT } from "@shared/lib/measured-execution-deployment-policies";
import {
  CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
  FLUID_DEX_ADAPTER_PROFILE_ID,
} from "@shared/lib/p4-exit-route-capability-policy";
import type { PriceCheck } from "@shared/types/price";
import type { DexApiPool } from "./dex-api-types";

export type DexExecutionCheckSource = Extract<PriceCheck, { kind: "dex-execution" }>["source"];

export type DexMeasuredScoringLookupMode =
  | "pancake-exact"
  | "slipstream-fingerprint"
  | "fluid-exact";

export interface DexMeasuredVenueProfile {
  readonly adapterProfileId: string;
  /** Normalized protocol name from `normalizeProtocol(pool.project)`. */
  readonly normalizedProtocol?: string;
  /** Raw `pool.project` aliases matched during scoring direct-target lookup. */
  readonly scoringProjects?: readonly string[];
  /** Optional `pool.poolType` prefix required for telemetry fallback and scoring direct lookup. */
  readonly poolTypePrefix?: string;
  /** Direct-API pool source mapped to this venue for pricing-only probes. */
  readonly directApiPricingSource?: DexApiPool["source"];
  /** Whether direct-API pricing probes require explicit `isPricingProbeQuoterDeployment(...)` admission. */
  readonly requirePricingProbeDeployment?: boolean;
  /** Price-check source label emitted by `price-execution-sources.ts`. */
  readonly executionCheckSource?: DexExecutionCheckSource;
  /**
   * Explicit QuoterV2 enrichment routing flag.
   * Aero (`aero-slipstream-metaquoter`) stays `false` (#1630: shadow targets must
   * not enter the active exit-route coverage denominator) and Uniswap V4 stays `false`.
   */
  readonly routedForEnrichment: boolean;
  /**
   * Explicit single-target shortlist-retention flag consumed by `measured-execution/join.ts`.
   * Excludes Uniswap V4, Aero Metaquoter, HyperSwap V3, Kodiak V3, and multi-target Curve packets.
   */
  readonly retainable: boolean;
  readonly retainedPoolType?: string;
  readonly retainedSource?: "dl" | "direct_api";
  /** Whether `route-telemetry.ts` falls back to this profile from protocol/poolType when no target is attached. */
  readonly telemetryFallback: boolean;
  readonly scoringLookupMode?: DexMeasuredScoringLookupMode;
}

const UNISWAP_V3_SHADOW_PRICING_SOURCE = "uniswap-v3-shadow";

const DEX_MEASURED_VENUE_PROFILES: readonly DexMeasuredVenueProfile[] = [
  {
    adapterProfileId: "uniswap-v3-quoter-v2",
    normalizedProtocol: "uniswap-v3",
    directApiPricingSource: UNISWAP_V3_SHADOW_PRICING_SOURCE,
    executionCheckSource: "uniswap-v3-dex",
    routedForEnrichment: true,
    retainable: true,
    retainedPoolType: "uniswap-v3-measured-retained",
    retainedSource: "dl",
    telemetryFallback: true,
  },
  {
    adapterProfileId: UNISWAP_V4_DEPLOYMENT.adapterProfileId,
    normalizedProtocol: "uniswap-v4",
    executionCheckSource: "uniswap-v4-dex",
    routedForEnrichment: false,
    retainable: false,
    telemetryFallback: true,
  },
  {
    adapterProfileId: "pancakeswap-v3-quoter-v2",
    normalizedProtocol: "pancakeswap",
    scoringProjects: ["pancakeswap"],
    poolTypePrefix: "pancakeswap-v3",
    directApiPricingSource: "pancakeswap",
    requirePricingProbeDeployment: true,
    executionCheckSource: "pancakeswap-dex",
    routedForEnrichment: true,
    retainable: true,
    retainedPoolType: "pancakeswap-v3-measured-retained",
    retainedSource: "direct_api",
    telemetryFallback: true,
    scoringLookupMode: "pancake-exact",
  },
  {
    adapterProfileId: "aerodrome-slipstream-quoter-v2",
    normalizedProtocol: "aerodrome",
    scoringProjects: ["aerodrome", "aerodrome-slipstream"],
    poolTypePrefix: "aerodrome-slipstream",
    directApiPricingSource: "aerodrome-slipstream",
    executionCheckSource: "aerodrome-dex",
    routedForEnrichment: true,
    retainable: true,
    retainedPoolType: "aerodrome-slipstream-measured-retained",
    retainedSource: "direct_api",
    telemetryFallback: true,
    scoringLookupMode: "slipstream-fingerprint",
  },
  {
    adapterProfileId: "aero-slipstream-metaquoter",
    normalizedProtocol: "aero",
    directApiPricingSource: "aero-slipstream",
    executionCheckSource: "aero-dex",
    // Aero's Metaquoter profile is registered but not routed into active enrichment:
    // attached shadow targets gate their pools and would enter the active exit-route
    // coverage denominator (#1630).
    routedForEnrichment: false,
    retainable: false,
    telemetryFallback: false,
  },
  {
    adapterProfileId: "hyperswap-v3-quoter-v2",
    normalizedProtocol: "hyperswap-v3",
    routedForEnrichment: true,
    retainable: false,
    telemetryFallback: true,
  },
  {
    adapterProfileId: "kodiak-v3-quoter-v2",
    normalizedProtocol: "kodiak-v3",
    routedForEnrichment: true,
    retainable: false,
    telemetryFallback: true,
  },
  {
    adapterProfileId: FLUID_DEX_ADAPTER_PROFILE_ID,
    normalizedProtocol: "fluid",
    scoringProjects: ["fluid"],
    routedForEnrichment: false,
    retainable: true,
    retainedPoolType: "fluid-dex-measured-retained",
    retainedSource: "direct_api",
    telemetryFallback: false,
    scoringLookupMode: "fluid-exact",
  },
  {
    adapterProfileId: CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
    routedForEnrichment: false,
    retainable: true,
    retainedPoolType: "curve-stableswap-ng-measured-retained",
    retainedSource: "dl",
    telemetryFallback: false,
  },
] as const;

const DEX_MEASURED_VENUE_PROFILE_BY_ID: ReadonlyMap<string, DexMeasuredVenueProfile> = new Map(
  DEX_MEASURED_VENUE_PROFILES.map((profile) => [profile.adapterProfileId, profile]),
);

const ENRICHMENT_QUOTER_PROFILE_BY_PROTOCOL: ReadonlyMap<string, DexMeasuredVenueProfile> = new Map(
  DEX_MEASURED_VENUE_PROFILES
    .filter((profile) => profile.routedForEnrichment && profile.normalizedProtocol != null)
    .map((profile) => [profile.normalizedProtocol!, profile]),
);

const DIRECT_PRICING_VENUE_BY_SOURCE: ReadonlyMap<DexApiPool["source"], DexMeasuredVenueProfile> = new Map(
  DEX_MEASURED_VENUE_PROFILES
    .filter((profile) => profile.directApiPricingSource != null)
    .map((profile) => [profile.directApiPricingSource!, profile]),
);

export const DEX_EXECUTION_CHECK_SOURCES: ReadonlyMap<string, DexExecutionCheckSource> = new Map(
  DEX_MEASURED_VENUE_PROFILES
    .filter((profile): profile is DexMeasuredVenueProfile & { executionCheckSource: DexExecutionCheckSource } =>
      profile.executionCheckSource != null)
    .map((profile) => [profile.adapterProfileId, profile.executionCheckSource]),
);

export function resolveEnrichmentQuoterProfileId(normalizedProtocol: string): string | null {
  return ENRICHMENT_QUOTER_PROFILE_BY_PROTOCOL.get(normalizedProtocol)?.adapterProfileId ?? null;
}

export function resolveTelemetryFallbackProfileId(normalizedProtocol: string, poolType: string): string | null {
  for (const profile of DEX_MEASURED_VENUE_PROFILES) {
    if (!profile.telemetryFallback || profile.normalizedProtocol !== normalizedProtocol) continue;
    if (profile.poolTypePrefix != null && !poolType.startsWith(profile.poolTypePrefix)) continue;
    return profile.adapterProfileId;
  }
  return null;
}

export function resolveDirectPricingVenueProfile(source: DexApiPool["source"]): DexMeasuredVenueProfile | null {
  return DIRECT_PRICING_VENUE_BY_SOURCE.get(source) ?? null;
}

export function resolveRetainableVenueProfile(
  adapterProfileId: string,
): (DexMeasuredVenueProfile & { retainedPoolType: string; retainedSource: "dl" | "direct_api" }) | null {
  const profile = DEX_MEASURED_VENUE_PROFILE_BY_ID.get(adapterProfileId);
  if (!profile || !profile.retainable || !profile.retainedPoolType || !profile.retainedSource) return null;
  return profile as DexMeasuredVenueProfile & { retainedPoolType: string; retainedSource: "dl" | "direct_api" };
}

export function resolveScoringDirectTargetProfile(
  project: string,
  poolType: string,
): (DexMeasuredVenueProfile & { scoringLookupMode: DexMeasuredScoringLookupMode }) | null {
  for (const profile of DEX_MEASURED_VENUE_PROFILES) {
    if (!profile.scoringLookupMode || !profile.scoringProjects?.includes(project)) continue;
    if (profile.poolTypePrefix != null && !poolType.startsWith(profile.poolTypePrefix)) continue;
    return profile as DexMeasuredVenueProfile & { scoringLookupMode: DexMeasuredScoringLookupMode };
  }
  return null;
}
