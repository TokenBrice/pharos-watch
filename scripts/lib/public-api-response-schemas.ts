import {
  ComplianceCoinResponseSchema,
  ComplianceListResponseSchema,
} from "@shared/types/compliance-api";
import { ResolveResponseSchema } from "@shared/types/resolve";
import { RiskCheckResponseSchema } from "@shared/types/risk-check";
import { DependencyScenariosResponseSchema } from "@shared/types/dependency-scenarios";
import { z } from "zod";
import { ApiMetaEnvelopeSchema } from "@pharos/contracts/api-meta";

import { NominalPriceReferenceSchema, PriceConfidenceSchema, PriceObservedAtModeSchema, PricePublicationReasonSchema } from "@shared/types/price";
import { ChainsResponseSchema } from "@shared/types/chains";
import {
  DependencyGraphNodeSchema,
  DependencyGraphResponseSchema,
  DependencyGraphPricedEffectSchema,
  DependencyGraphResolvedCapSchema,
  DependencyGraphResolvedAdjustmentSchema,
} from "@shared/types/dependency-graph";
import {
  DigestArchiveResponseSchema,
  DigestSafetyContextSchema,
  DigestSnapshotResponseSchema,
  DigestChangeSummarySchema,
  DigestForwardLookOutcomeSchema,
  DigestNextTriggerSchema,
  DigestStandingConditionSchema,
  DigestRiskTapeItemSchema,
} from "@shared/types/digest";
import {
  DdrFrozenDurationSchema,
  DdrOfficialLockOutcomeSchema,
  DdrResolutionSchema,
  DdrResponseSchema,
  DdrV2ResponseRowSchema,
} from "@shared/types/depeg-resolver";
import {
  DdrrResponseOpenApiSchema,
  DdrrRowSchema,
  DdrrV2SummaryMetricsSchema,
  DdrrV2SummarySegmentSchema,
} from "@shared/types/depeg-resolver-review";
import { StablecoinReservesResponseSchema } from "@shared/types/live-reserves";
import {
  BlacklistResponseSchema,
  BlacklistSummaryResponseSchema,
} from "@shared/types/blacklist";
import {
  DepegEventSchema,
  DepegEventsResponseSchema,
  PegSummaryResponseSchema,
} from "@shared/types/peg";
import { PegReferenceHoldSchema } from "@shared/lib/peg-utils";
import { FxReferenceEvidenceSchema, SelectedPegReferenceSchema } from "@shared/types/fx-reference";
import {
  DexLiquidityMapSchema,
} from "@shared/types/dex-liquidity";
import { DexLiquidityHistoryResponseSchema } from "@shared/types/dex-liquidity-history";
import {
  NonUsdShareResponseSchema,
  PegBucketsSchema,
  StablecoinChartResponseSchema,
  StablecoinDetailResponseSchema,
  StablecoinListResponseSchema,
  SupplyHistoryResponseSchema,
} from "@shared/types/supply";
import {
  PriceDerivationSchema,
} from "@shared/types/price";
import {
  StressSignalDetailResponseSchema,
  StressSignalsAllResponseSchema,
} from "@shared/types/stress";
import {
  MintBurnEventsResponseSchema,
  MintBurnFlowsResponseSchema,
  MintBurnPerCoinResponseSchema,
} from "@shared/types/mint-burn";
import { RedemptionBackstopsResponseSchema } from "@shared/types/redemption";
import {
  ReportCardsV9DependencyGraphSchema,
  SafetyGradesResponseSchema,
  V9PublicationHealthSchema,
} from "@shared/types/report-cards-v9";
import { ReportCardsV9ResponseSchema } from "@shared/types/report-cards-v9-current";
import { ReportCardsV9DetailResponseSchema } from "@shared/types/report-cards-v9-projections";
import { DexRetiredSolidlyLegacyModelSchema } from "@shared/types/dex-execution-legacy";
import { SafetyScoreV9CommonModeGroupsSchema, SafetyScoreV9CurrentCardSchema } from "@shared/types/safety-score-v9-public";
import { SafetyScoreV9ScoreTraceSchema } from "@shared/types/safety-score-v9-public-trace";
import { SafetyScorePublicationIdentitySchema } from "@shared/types/safety-score-publication";
import {
  SafetyScoreHistoryResponseSchema,
  SafetyScoreHistoryV2ResponseSchema,
} from "@shared/types/safety-score-history";
import { StabilityIndexResponseSchema, UsdsStatusResponseOutputSchema } from "@shared/types/stability";
import { ListingClassSchema } from "@shared/types/stablecoin-taxonomy";
import { HealthResponseSchema, PublicStatusHistoryResponseSchema } from "@shared/types/status";
import { TelegramPulseOutputSchema } from "@shared/types/status/telegram";
import { TapeEventsResponseSchema } from "@shared/types/tape-event";
import {
  YieldAdapterManifestResponseSchema,
  YieldHistoryResponseSchema,
  YieldPysInputsAtPublishSchema,
  YieldRankingsResponseSchema,
  YieldVenueRiskScoresSchema,
} from "@shared/types/yield";
import { YieldRankingsSummaryResponseSchema } from "@shared/types/yield-summary";

export const StablecoinSummaryResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  symbol: z.string(),
  pegType: z.string(),
  pegMechanism: z.string(),
  listingClass: ListingClassSchema.nullable(),
  priceUsd: z.number().nullable(),
  priceSource: z.string().nullable(),
  priceConfidence: PriceConfidenceSchema.nullable(),
  pricePublicationReason: PricePublicationReasonSchema.optional(),
  /** Source observation clock; null when no observed quote was published. */
  priceObservedAt: z.number().nullable(),
  priceSyncedAt: z.number().nullable(),
  priceUpdatedAt: z.number().nullable(),
  priceObservedAtMode: PriceObservedAtModeSchema.nullable().optional(),
  nominalPriceReference: NominalPriceReferenceSchema.optional(),
  priceDerivation: PriceDerivationSchema.optional(),
  supplySource: z.string().nullable(),
  supplyObservedAt: z.number().nullable(),
  supplyRestored: z.boolean(),
  supplyByPegUsd: PegBucketsSchema,
  supplyUsd: z.object({
    /** `null` when the coin is present but its current peg buckets are absent, empty or wholly invalid. */
    current: z.number().nullable(),
    /** Machine-readable reason when `current` is null; `null` when current supply was observed (including an explicit zero). */
    currentUnavailableReason: z.enum(["supply-buckets-missing"]).nullable(),
    prevDay: z.number().nullable(),
    prevWeek: z.number().nullable(),
    prevMonth: z.number().nullable(),
    /** Each change is null unless both current and the previous value were observed. */
    change1d: z.number().nullable(),
    change7d: z.number().nullable(),
    change30d: z.number().nullable(),
  }),
  chainCount: z.number(),
  updatedAt: z.number(),
});

const SnapshotIndexEntrySchema = z.object({
  snapshotDate: z.string(),
  methodologyVersions: z.record(z.string(), z.string()).nullable(),
  safetyScoreIdentity: SafetyScorePublicationIdentitySchema.nullable(),
  contentHash: z.string(),
  byteSize: z.number(),
  createdAt: z.number(),
});

export const SnapshotsIndexResponseSchema = z.object({
  snapshots: z.array(SnapshotIndexEntrySchema),
  pagination: z.object({
    limit: z.number(),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  }),
});

const SnapshotCoinScoreRowSchema = z
  .object({ stablecoinId: z.string() })
  .passthrough()
  .nullable();

export const SnapshotCoinResponseSchema = z.object({
  snapshotDate: z.string(),
  stablecoinId: z.string(),
  generatedAt: z.number(),
  methodologyVersions: z.record(z.string(), z.string()).nullable(),
  safetyScoreIdentity: SafetyScorePublicationIdentitySchema.nullable(),
  // The stored snapshot envelope guarantees the id; remaining stablecoin fields are versioned data.
  stablecoin: z.object({ id: z.string() }).passthrough(),
  scores: z.object({
    // `reportCard` serves either a strict V9 card or a legacy V8 map entry, and `psi` is the
    // envelope-level PSI object that legacy V1 rows never bound to a schema, so these two stay
    // JsonValue fields on purpose: a faithful schema would have to accept two mutually
    // incompatible historical shapes. Same deliberate debt as `snapshot-day` in the endpoint list.
    reportCard: z.unknown().nullable(),
    psi: z.unknown().nullable(),
    dews: SnapshotCoinScoreRowSchema,
    liquidity: SnapshotCoinScoreRowSchema,
  }),
});

const DailyDigestRiskSignalArtifactSchema = z.object({
  kind: z.literal("depeg"),
  symbol: z.string(),
  bps: z.number(),
  mcapUsd: z.number().nullable(),
  severity: z.enum(["critical", "watch"]),
  activeCount: z.number().optional(),
  date: z.string().nullable().optional(),
});

/** Output shape of the daily digest endpoint, without its runtime defaulting transform. */
export const DailyDigestResponseArtifactSchema = z.object({
  digest: z.string().nullable(),
  digestTitle: z.string().nullable(),
  digestExtended: z.string().nullable(),
  generatedAt: z.number().nullable(),
  editionNumber: z.number().nullable(),
  riskSignal: DailyDigestRiskSignalArtifactSchema.nullable(),
  changeSummary: DigestChangeSummarySchema.nullable(),
  nextTriggers: z.array(DigestNextTriggerSchema).nullable(),
  forwardLookOutcomes: z.array(DigestForwardLookOutcomeSchema).nullable(),
  riskTape: z.array(DigestRiskTapeItemSchema).nullable(),
  standingConditions: z.array(DigestStandingConditionSchema).nullable(),
});

/** JSON error body: runtime bodies always carry `error`; `reason`, `message` and diagnostics vary. */
export const ApiErrorSchema = z.looseObject({
  error: z.string(),
  reason: z.string().optional(),
});

const digestUnavailable = DigestSafetyContextSchema.options.find((branch) => branch.shape.status.value === "unavailable");
if (!digestUnavailable) throw new Error("Missing unavailable digest safety context schema");

/**
 * Named nested contracts keep the largest response families readable in the
 * generated components section without changing their runtime validators.
 */
export const PUBLIC_API_RESPONSE_COMPONENT_SCHEMAS = {
  ApiError: ApiErrorSchema,
  DdrFrozenDuration: DdrFrozenDurationSchema,
  DdrOfficialLockOutcome: DdrOfficialLockOutcomeSchema,
  DdrResolution: DdrResolutionSchema,
  DdrV2ResponseRow: DdrV2ResponseRowSchema,
  DdrrRow: DdrrRowSchema,
  DdrrV2SummaryMetrics: DdrrV2SummaryMetricsSchema,
  DdrrV2SummarySegment: DdrrV2SummarySegmentSchema,
  // These contracts share field signatures with other components but need distinct descriptions.
  DigestSafetyContextUnavailable: digestUnavailable,
  RetiredSolidlyQuoteCheck: DexRetiredSolidlyLegacyModelSchema.in.shape.solidlyState.shape.quoteChecks.element,
  SafetyScoreV9CardPillars: SafetyScoreV9CurrentCardSchema.shape.pillars,
  SafetyScoreV9EffectiveScoringWeights: SafetyScoreV9ScoreTraceSchema.shape.aggregation.unwrap().shape.effectiveScoringWeights,
  SafetyScoreV9BoundedUncertaintyAttribution: SafetyScoreV9ScoreTraceSchema.shape.boundedUncertaintyAttribution,
  SafetyScoreV9CommonModeGroup: SafetyScoreV9CommonModeGroupsSchema.element,
  ListingClass: ListingClassSchema,
  ReportCardsV9DependencyGraph: ReportCardsV9DependencyGraphSchema,
  DependencyGraphNode: DependencyGraphNodeSchema,
  DependencyGraphPricedEffect: DependencyGraphPricedEffectSchema,
  DependencyGraphResolvedCap: DependencyGraphResolvedCapSchema,
  DependencyGraphResolvedAdjustment: DependencyGraphResolvedAdjustmentSchema,
  V9PublicationHealth: V9PublicationHealthSchema,
  YieldPysInputsAtPublish: YieldPysInputsAtPublishSchema,
  YieldVenueRiskScores: YieldVenueRiskScoresSchema,
} as const satisfies Record<string, z.ZodType>;

/**
 * snapshot-day deliberately remains a JsonValue debt entry in the artifact
 * catalog: it is a raw historical V8/V9 producer envelope whose large inline
 * union would be brittle and low-value as a published schema.
 */

// Frontend schemas validate the body after metadata extraction. Public schemas
// describe the complete wire response, including the reserved map entry.
const FreshnessEnvelopeShape = { _meta: ApiMetaEnvelopeSchema.optional() };

export const PUBLIC_API_RESPONSE_SCHEMAS = {
  HealthResponse: HealthResponseSchema,
  StablecoinDetailResponse: StablecoinDetailResponseSchema,
  StablecoinSummaryResponse: StablecoinSummaryResponseSchema,
  NonUsdShareResponse: NonUsdShareResponseSchema,
  SnapshotsIndexResponse: SnapshotsIndexResponseSchema,
  SnapshotCoinResponse: SnapshotCoinResponseSchema,
  StablecoinListResponse: StablecoinListResponseSchema.extend({
    ...FreshnessEnvelopeShape,
    // The runtime map decoders quarantine invalid entries. Document the normalized values.
    fxReferenceObservations: z.record(z.string(), FxReferenceEvidenceSchema).optional(),
    selectedPegReferences: z.record(z.string(), SelectedPegReferenceSchema).optional(),
  }),
  StablecoinReservesResponse: StablecoinReservesResponseSchema,
  StablecoinChartResponse: StablecoinChartResponseSchema,
  PegSummaryResponse: PegSummaryResponseSchema,
  DexLiquidityResponse: DexLiquidityMapSchema,
  DepegEventsResponse: DepegEventsResponseSchema.extend({
    events: z.array(DepegEventSchema.safeExtend({
      referenceHold: PegReferenceHoldSchema.optional(),
    })),
  }),
  TapeEventsResponse: TapeEventsResponseSchema,
  UsdsStatusResponse: UsdsStatusResponseOutputSchema.extend(FreshnessEnvelopeShape),
  DexLiquidityHistoryResponse: DexLiquidityHistoryResponseSchema,
  ReportCardsV9Response: ReportCardsV9ResponseSchema,
  ReportCardsV9DetailResponse: ReportCardsV9DetailResponseSchema,
  SafetyGradesResponse: SafetyGradesResponseSchema,
  DependencyGraphResponse: DependencyGraphResponseSchema,
  DependencyScenariosResponse: DependencyScenariosResponseSchema,
  DdrResponse: DdrResponseSchema,
  DdrrResponse: DdrrResponseOpenApiSchema,
  RedemptionBackstopsResponse: RedemptionBackstopsResponseSchema,
  StabilityIndexResponse: StabilityIndexResponseSchema,
  BlacklistResponse: BlacklistResponseSchema,
  BlacklistSummaryResponse: BlacklistSummaryResponseSchema,
  StressSignalsResponse: z.union([StressSignalsAllResponseSchema, StressSignalDetailResponseSchema]),
  MintBurnFlowsResponse: z.union([MintBurnFlowsResponseSchema, MintBurnPerCoinResponseSchema]),
  MintBurnEventsResponse: MintBurnEventsResponseSchema,
  YieldRankingsResponse: YieldRankingsResponseSchema,
  // `?projection=summary` returns a different 200 body from the same path, so both
  // variants are published and the operation points at both (F5).
  YieldRankingsSummaryResponse: YieldRankingsSummaryResponseSchema,
  YieldAdapterManifestResponse: YieldAdapterManifestResponseSchema,
  YieldHistoryResponse: YieldHistoryResponseSchema,
  ChainsResponse: ChainsResponseSchema,
  SupplyHistoryResponse: SupplyHistoryResponseSchema,
  SafetyScoreHistoryResponse: SafetyScoreHistoryResponseSchema,
  SafetyScoreHistoryV2Response: SafetyScoreHistoryV2ResponseSchema,
  DailyDigestResponse: DailyDigestResponseArtifactSchema,
  DigestArchiveResponse: DigestArchiveResponseSchema,
  DigestSnapshotResponse: DigestSnapshotResponseSchema,
  PublicStatusHistoryResponse: PublicStatusHistoryResponseSchema,
  TelegramPulseResponse: TelegramPulseOutputSchema,
  ComplianceListResponse: ComplianceListResponseSchema,
  ComplianceCoinResponse: ComplianceCoinResponseSchema,
  ResolveResponse: ResolveResponseSchema,
  RiskCheckResponse: RiskCheckResponseSchema,
} as const satisfies Record<string, z.ZodType>;

export type PublicApiResponseSchemaName = keyof typeof PUBLIC_API_RESPONSE_SCHEMAS;
