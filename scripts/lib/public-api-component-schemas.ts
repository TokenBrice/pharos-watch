import { z } from "zod";
import { ApiMetaEnvelopeSchema } from "@pharos/contracts/api-meta";

import { BlacklistSummaryResponseSchema, BlacklistValuationCoverageSchema } from "@shared/types/blacklist";
import {
  ChainDetailSchema,
  ChainEnvironmentRiskValueSchema,
  ChainsFreshnessMetaSchema,
  ChainsSupplyCoverageSchema,
  ChainSummarySchema,
} from "@shared/types/chains";
import { ComplianceCoinResponseSchema } from "@shared/types/compliance-api";
import {
  DdrAnchoredHorizonCellSchema,
  DdrFactorSchema,
  DdrForecastReadinessBackstopSchema,
  DdrForecastReadinessSchema,
  DdrFrozenDurationSchema,
  DdrHorizonCellSchema,
  DdrLineageSchema,
  DdrOfficialLockOutcomeSchema,
  DdrPredictionErratumSchema,
  DdrResolutionSchema,
  DdrV2FrozenPayloadSchema,
  DdrV2LiveOverlaySchema,
  DdrV2NoCallPayloadSchema,
  DdrV2ResponseRowSchema,
} from "@shared/types/depeg-resolver";
import {
  DdrrLineageSchema,
  DdrrRowSchema,
  DdrrStablecoinSummarySchema,
  DdrrTerminalEvidenceIntervalSchema,
  DdrrV2ActualOutcomeDetailSchema,
  DdrrV2SummaryMetricsSchema,
  DdrrV2SummarySegmentSchema,
} from "@shared/types/depeg-resolver-review";
import {
  DependencyGraphCommonModeGroupSchema,
  DependencyGraphNodeSchema,
  DependencyGraphPricedEffectSchema,
  DependencyGraphResolvedAdjustmentSchema,
  DependencyGraphResolvedCapSchema,
} from "@shared/types/dependency-graph";
import {
  DependencyScenarioArtifactSchema,
  DependencyScenariosResponseSchema,
} from "@shared/types/dependency-scenarios";
import {
  DexAmmExecutionModelSchema,
  DexAmmExecutionTokenSchema,
} from "@shared/types/dex-execution";
import { DexRetiredSolidlyLegacyModelSchema } from "@shared/types/dex-execution-legacy";
import {
  DexLiquidityMapSchema,
  DexVolumeAvailabilityRecordSchema,
} from "@shared/types/dex-liquidity";
import {
  DigestChangeSummarySchema,
  DigestForwardLookOutcomeSchema,
  DigestNextTriggerSchema,
  DigestRedemptionBackstopContextSchema,
  DigestRiskSignalSchema,
  DigestRiskTapeItemSchema,
  DigestSafetyContextSchema,
  DigestSnapshotResponseSchema,
  DigestStandingConditionSchema,
  DigestSupplyCoverageSchema,
  DigestSupplyQuantityEvidenceSchema,
  DigestV9SafetyCoinSchema,
} from "@shared/types/digest";
import {
  DexExitRouteObservationSchema,
  ExitExecutionCertificateSchema,
  ExitExecutionPublicCertificateSchema,
  ExitExecutionRequestPointSchema,
  ExitExecutionRouteFailureSchema,
  ExitRouteCapacityPointSchema,
  ExitRouteObservationCoverageSchema,
  ExitRouteObservationHistorySchema,
  ExitRouteObservationSchema,
  ExitRouteOutputSchema,
  PhysicalToUsdTraceSchema,
} from "@shared/types/exit-route";
import {
  FxMedianContributorSchema,
  FxRepricingSchema,
  SelectedPegReferenceSchema,
} from "@shared/types/fx-reference";
import {
  LiveReserveRedemptionOutputValuationSchema,
  ReserveFeedReviewSchema,
  ReserveFreshnessViewSchema,
} from "@shared/types/live-reserves";
import {
  DexMeasuredExecutionProfileSchema,
  DexMeasuredExecutionPublicProfileSchema,
} from "@shared/types/measured-execution";
import { MethodologyEnvelopeSchema } from "@shared/types/methodology-envelope";
import {
  MintBurnClassificationSchema,
  MintBurnFlowsResponseSchema,
  MintBurnPublicationSchema,
  MintBurnScanWindowSchema,
  MintBurnSignedNetBoundSchema,
  MintBurnValuationSchema,
} from "@shared/types/mint-burn";
import { DepegAdmittedCoverageSchema, PegSummaryCoinSchema } from "@shared/types/peg";
import {
  NominalPriceReferenceSchema,
  PriceCheckSchema,
  PriceDerivationSchema,
} from "@shared/types/price";
import { SnapshotCoinScoreRowSchema } from "@shared/types/public-snapshot";
import {
  RedemptionBackstopEntrySchema,
  RedemptionCapacityProfileSchema,
  RedemptionConfidenceDetailsSchema,
  RedemptionCostScenarioScoresSchema,
  RedemptionDocsSchema,
  RedemptionOutputDependencyResolutionSchema,
  RedemptionRouteSuspensionSchema,
} from "@shared/types/redemption";
import { ReferenceAdmissionSchema } from "@shared/types/reference-admission";
import {
  ReportCardsV9DependencyEdgeSchema,
  ReportCardsV9DependencyGraphSchema,
  SafetyGradesResponseSchema,
  V9PublicationHealthSchema,
} from "@shared/types/report-cards-v9";
import { ReportCardsV9ResponseSchema } from "@shared/types/report-cards-v9-current";
import {
  ReportCardsV9DetailResponseSchema,
  ReportCardsV9NeighborhoodCardSchema,
} from "@shared/types/report-cards-v9-projections";
import { ReserveBoundedFactSchema } from "@shared/types/reserve-bounded-facts";
import { ConsumedReserveInputSchema } from "@shared/types/reserve-input";
import { ReserveIntermediarySchema } from "@shared/types/reserves";
import { ResolveResponseSchema } from "@shared/types/resolve";
import { SafetyScoreHistoryPointSchema } from "@shared/types/safety-score-history";
import {
  SafetyScorePublicationIdentitySchema,
  SafetyScoreV9PublicationIdentitySchema,
} from "@shared/types/safety-score-publication";
import { V9AccessLookthroughSummarySchema } from "@shared/types/safety-score-v9-access-lookthrough";
import {
  V9CompactPartialEvidenceSchema,
  V9EvidencePillarSchema,
  V9EvidencePillarsSchema,
} from "@shared/types/safety-score-v9-causes";
import { V9SameChainSystemTransportSchema } from "@shared/types/safety-score-v9-control-scope";
import {
  V1005IssuanceProcessObjectSchema,
  V1005ProcessDiagnosticObjectSchema,
  V9DeploymentControlFactBaseSchema,
} from "@shared/types/safety-score-v9-fact-control";
import { V9FailureDomainRefSchema } from "@shared/types/safety-score-v9-fact-primitives";
import {
  LenderBookFailedAttemptSchema,
  LenderBookObservationSchema,
} from "@shared/types/safety-score-v9-lender-book";
import {
  V9OpenEvidenceByCardSchema,
  V9OpenEvidenceSchema,
  V9OpenEvidenceTotalsSchema,
} from "@shared/types/safety-score-v9-open-evidence";
import {
  SafetyScoreV9BreakdownsSchema,
  SafetyScoreV9IssuanceSummarySchema,
} from "@shared/types/safety-score-v9-public-breakdowns";
import {
  V9ConfidenceDimensionsSchema,
  V9PartialEvidenceSchema,
} from "@shared/types/safety-score-v9-public-causes";
import {
  SafetyScoreV9AccessPostureSchema,
  SafetyScoreV9CapSchema,
  SafetyScoreV9NrReasonSchema,
  SafetyScoreV9PillarFreshnessSchema,
  SafetyScoreV9PillarSchema,
  SafetyScoreV9PublicReasonListSchema,
} from "@shared/types/safety-score-v9-public-facts";
import {
  SafetyScoreV9HistoricalScoreTraceSchema,
  SafetyScoreV9ScoreTraceSchema,
} from "@shared/types/safety-score-v9-public-trace";
import {
  SafetyScoreV9CommonModeGroupsSchema,
  SafetyScoreV9CompletenessSchema,
  SafetyScoreV9CurrentCardBaseSchema,
  SafetyScoreV9CurrentCardSchema,
  SafetyScoreV9DependencyProvenanceSchema,
  SafetyScoreV9EvidenceSummarySchema,
  SafetyScoreV9ResolvedCurrentCardSchema,
} from "@shared/types/safety-score-v9-public";
import { V9PublicationHoldReasonSchema } from "@shared/types/safety-score-v9-publication-health";
import { ReserveObservationEnvelopeSchema } from "@shared/types/safety-score-v9-reserve-scope";
import {
  AdmittedProviderRowExclusionSchema,
  ReviewedProviderRowExclusionSchema,
} from "@shared/types/safety-score-v9-supply-attribution";
import {
  V9DocumentationReasonSchema,
  V9EvidenceResponsibilitySchema,
  V9ReasonCodeSchema,
} from "@shared/types/safety-score-v9-vocabulary";
import {
  StabilityIndexComponentsSchema,
  StabilityIndexDailyProvenanceSchema,
} from "@shared/types/stability";
import { ListingClassSchema } from "@shared/types/stablecoin-taxonomy";
import { ActivePriceCoverageHealthSchema } from "@shared/types/status/core";
import {
  PublicStatusHeadlineSchema,
  PublicStatusTransitionComponentSchema,
} from "@shared/types/status/public-health";
import {
  StressSignalDataReasonSchema,
  StressSignalEntrySchema,
} from "@shared/types/stress";
import {
  SupplyChainGuardProvenanceSchema,
  SupplyMissingLegsProvenanceSchema,
} from "@shared/types/supply-provenance-schemas";
import {
  YieldDependencyConcentrationSchema,
  YieldHistoryPointSchema,
  YieldPublicationMetadataSchema,
  YieldPublicDecisionAlternativeSchema,
  YieldPublicDecisionLedgerSchema,
  YieldSourceRiskSchema,
} from "@shared/types/yield-evidence-schemas";
import {
  YieldCoinCohortSchema,
  YieldPysInputsAtPublishSchema,
  YieldVenueRiskScoresSchema,
} from "@shared/types/yield";
import {
  YieldRankingSummaryAltSourceSchema,
  YieldRankingsSummaryResponseSchema,
} from "@shared/types/yield-summary";
import { YieldTypeSchema } from "@shared/types/yield-vocabulary";

/** JSON error body: runtime bodies always carry `error`; `reason`, `message` and diagnostics vary. */
export const ApiErrorSchema = z.looseObject({
  error: z.string(),
  reason: z.string().optional(),
});

function requireBranch<T>(candidate: T | undefined, label: string): T {
  if (!candidate) throw new Error(`Missing expected union branch for OpenAPI component: ${label}`);
  return candidate;
}

const digestSafetyContextAvailable = requireBranch(
  DigestSafetyContextSchema.options.find((branch) => branch.shape.status.value === "available"),
  "DigestSafetyContextAvailable",
);
const digestSafetyContextUnavailable = requireBranch(
  DigestSafetyContextSchema.options.find((branch) => branch.shape.status.value === "unavailable"),
  "DigestSafetyContextUnavailable",
);

const dexExecutionPriceCheck = requireBranch(
  PriceCheckSchema.options.find((branch) => branch.shape.kind.value === "dex-execution"),
  "DexExecutionPriceCheck",
);
const jupiterPriceCheck = requireBranch(
  PriceCheckSchema.options.find((branch) => branch.shape.kind.value === "jupiter"),
  "JupiterPriceCheck",
);
const chainlinkHeartbeatPriceCheck = requireBranch(
  PriceCheckSchema.options.find((branch) => branch.shape.kind.value === "chainlink-heartbeat"),
  "ChainlinkHeartbeatPriceCheck",
);

const selectedPegReferenceDirect = requireBranch(
  SelectedPegReferenceSchema.options.find((branch) => branch.shape.kind instanceof z.ZodEnum),
  "SelectedPegReferenceDirect",
);
const selectedPegReferenceMedian = requireBranch(
  SelectedPegReferenceSchema.options.find(
    (branch) => branch.shape.kind instanceof z.ZodLiteral && branch.shape.kind.value === "median",
  ),
  "SelectedPegReferenceMedian",
);

const reserveStandingStructureObservation = requireBranch(
  ReserveObservationEnvelopeSchema.options.find(
    (branch): branch is Extract<(typeof ReserveObservationEnvelopeSchema.options)[number], { shape: { kind: z.ZodLiteral<"standing-structure"> } }> =>
      branch.shape.kind.value === "standing-structure",
  ),
  "ReserveStandingStructureObservation",
);
const reservePortfolioObservation = requireBranch(
  ReserveObservationEnvelopeSchema.options.find(
    (branch): branch is Extract<(typeof ReserveObservationEnvelopeSchema.options)[number], { shape: { kind: z.ZodLiteral<"portfolio-observation"> } }> =>
      branch.shape.kind.value === "portfolio-observation",
  ),
  "ReservePortfolioObservation",
);
const reserveOnchainObservation = requireBranch(
  ReserveObservationEnvelopeSchema.options.find(
    (branch): branch is Extract<(typeof ReserveObservationEnvelopeSchema.options)[number], { shape: { kind: z.ZodLiteral<"onchain-observation"> } }> =>
      branch.shape.kind.value === "onchain-observation",
  ),
  "ReserveOnchainObservation",
);

const lenderBookObservationOk = requireBranch(
  LenderBookObservationSchema.options.find(
    (branch): branch is Extract<(typeof LenderBookObservationSchema.options)[number], { shape: { status: z.ZodLiteral<"ok"> } }> =>
      branch.shape.status.value === "ok",
  ),
  "LenderBookObservationOk",
);

const resolveDeploymentResponse = requireBranch(
  ResolveResponseSchema.options.find(
    (branch): branch is Extract<(typeof ResolveResponseSchema.options)[number], { shape: { mode: z.ZodLiteral<"deployment"> } }> =>
      branch.shape.mode.value === "deployment",
  ),
  "ResolveSingleDeploymentResponse",
);

const missingActiveAssetSchema = ActivePriceCoverageHealthSchema.shape.missingActiveAssets.element;
const yieldBenchmarksMapSchema = YieldRankingsSummaryResponseSchema.shape.benchmarks.unwrap();
const v9ExitBreakdown = SafetyScoreV9BreakdownsSchema.shape.exit;
const v9ExitPrimaryRoute = v9ExitBreakdown.shape.primaryRoute.unwrap();
const v9ControlBreakdown = SafetyScoreV9BreakdownsSchema.shape.control;
const v9ControlDetail = v9ControlBreakdown.shape.controlDetails.unwrap().element;
const v9IssuanceGovernance = SafetyScoreV9IssuanceSummarySchema.shape.governance.unwrap();
const v9TraceAggregation = SafetyScoreV9HistoricalScoreTraceSchema.shape.aggregation.unwrap();
const v9TraceDeploymentRisk = SafetyScoreV9HistoricalScoreTraceSchema.shape.deploymentRisk;
const v9TraceEvidenceResponsibility = SafetyScoreV9HistoricalScoreTraceSchema.shape.evidenceResponsibility;
const v9TraceDocumentation = v9TraceEvidenceResponsibility.shape.documentation.unwrap();
const v9LocalAuthorityExposure = SafetyScoreV9CurrentCardBaseSchema.shape.localAuthorityExposure.unwrap();
const v9ReserveCompositionAdmission = SafetyScoreV9CurrentCardBaseSchema.shape.reserveCompositionAdmission.unwrap();
const solidlyPoolState = DexAmmExecutionModelSchema.shape.solidlyState.unwrap();
const canonicalAttempt = ExitExecutionRequestPointSchema.shape.canonicalAttempt.unwrap();

/**
 * Stable, human-readable OpenAPI 3.1 component schemas (`#/components/schemas/<Name>`).
 *
 * Every reused sub-schema and domain enum published across endpoints is registered
 * here under a canonical PascalCase name so generated SDKs never inherit hashed
 * `Shared_*_h<12hex>` identifiers and OpenAPI prose remains isolated from runtime
 * Worker/browser bundles (and V9-hashed `shared/types/` modules).
 */
export const PUBLIC_API_RESPONSE_COMPONENT_SCHEMAS = {
  // Core wire contracts, freshness, price, peg & supply
  ApiError: ApiErrorSchema,
  ApiMetaEnvelope: ApiMetaEnvelopeSchema,
  FreshnessDistribution: BlacklistSummaryResponseSchema.shape.freezeLedgerMeta.unwrap().shape.freshnessDistribution,
  ListingClass: ListingClassSchema,
  MethodologyEnvelope: MethodologyEnvelopeSchema,
  NominalPriceReference: NominalPriceReferenceSchema,
  PriceDerivation: PriceDerivationSchema,
  DexExecutionPriceCheck: dexExecutionPriceCheck,
  JupiterPriceCheck: jupiterPriceCheck,
  ChainlinkHeartbeatPriceCheck: chainlinkHeartbeatPriceCheck,
  CurrentPegReference: PegSummaryCoinSchema.shape.pegReference.unwrap().unwrap(),
  DexPriceCheck: PegSummaryCoinSchema.shape.dexPriceCheck.unwrap().unwrap(),
  DepegAdmittedCoverageInterval: DepegAdmittedCoverageSchema.element,
  ReferenceAdmission: ReferenceAdmissionSchema,
  FxMedianContributor: FxMedianContributorSchema,
  FxRepricing: FxRepricingSchema,
  SelectedPegReferenceDirect: selectedPegReferenceDirect,
  SelectedPegReferenceMedian: selectedPegReferenceMedian,
  SupplyChainGuardEntry: SupplyChainGuardProvenanceSchema.shape.chains.element,
  SupplyMissingLegEntry: SupplyMissingLegsProvenanceSchema.shape.legs.element,
  SnapshotCoinScoreRow: SnapshotCoinScoreRowSchema,

  // Public status & price-coverage health
  ActivePriceCoverageGap: missingActiveAssetSchema,
  ActivePriceAcknowledgedGap: missingActiveAssetSchema.shape.acknowledgedGap.unwrap().unwrap(),
  ActivePriceScheduledClosure: missingActiveAssetSchema.shape.scheduledClosure.unwrap().unwrap(),
  PublicStatusHeadline: PublicStatusHeadlineSchema,
  PublicStatusTransitionComponent: PublicStatusTransitionComponentSchema,

  // Daily digest & archive
  DigestBlacklistSummary: DigestSnapshotResponseSchema.shape.blacklistSummary.unwrap(),
  DigestChangeSummary: DigestChangeSummarySchema,
  DigestForwardLookOutcome: DigestForwardLookOutcomeSchema,
  DigestNextTrigger: DigestNextTriggerSchema,
  DigestRedemptionBackstopContext: DigestRedemptionBackstopContextSchema,
  DigestRiskSignal: DigestRiskSignalSchema,
  DigestRiskTapeItem: DigestRiskTapeItemSchema,
  DigestSafetyContextAvailable: digestSafetyContextAvailable,
  DigestSafetyContextUnavailable: digestSafetyContextUnavailable,
  DigestSignalChange: DigestChangeSummarySchema.shape.newSignals.element,
  DigestSnapshotComparison: DigestSnapshotResponseSchema.shape.comparison.unwrap().unwrap(),
  DigestSnapshotInputData: DigestSnapshotResponseSchema.shape.inputData.unwrap(),
  DigestStandingCondition: DigestStandingConditionSchema,
  DigestSupplyCoverage: DigestSupplyCoverageSchema,
  DigestSupplyQuantityEvidence: DigestSupplyQuantityEvidenceSchema,
  DigestSupplyQuantityPoint: DigestSupplyQuantityEvidenceSchema.shape.current,
  DigestV9SafetyCap: DigestV9SafetyCoinSchema.shape.caps.element,
  DigestV9SafetyPillar: DigestV9SafetyCoinSchema.shape.pillars.shape.backing,

  // Chains, blacklist, mint/burn flows, stability index & DEWS stress
  ChainDetail: ChainDetailSchema,
  ChainEnvironmentRiskValue: ChainEnvironmentRiskValueSchema,
  ChainsFreshnessDependency: ChainsFreshnessMetaSchema.shape.dependencies.unwrap().shape.reportCards,
  ChainsFreshnessMeta: ChainsFreshnessMetaSchema,
  ChainsSupplyCoverage: ChainsSupplyCoverageSchema,
  ChainSummary: ChainSummarySchema,
  BlacklistValuationCoverage: BlacklistValuationCoverageSchema,
  MintBurnClassification: MintBurnClassificationSchema,
  MintBurnHourlyBucket: MintBurnFlowsResponseSchema.shape.hourly.element,
  MintBurnHourlyWindow: MintBurnFlowsResponseSchema.shape.window.unwrap(),
  MintBurnPublication: MintBurnPublicationSchema,
  MintBurnScanWindow: MintBurnScanWindowSchema,
  MintBurnScope: MintBurnFlowsResponseSchema.shape.scope.unwrap(),
  MintBurnSignedNetBound: MintBurnSignedNetBoundSchema,
  MintBurnSyncStatus: MintBurnFlowsResponseSchema.shape.sync.unwrap(),
  MintBurnValuation: MintBurnValuationSchema,
  StabilityIndexComponents: StabilityIndexComponentsSchema,
  StabilityIndexDailyProvenance: StabilityIndexDailyProvenanceSchema,
  StressSignalAmplifiers: StressSignalEntrySchema.shape.amplifiers.unwrap(),
  StressSignalDataReason: StressSignalDataReasonSchema,
  StressSignalEntry: StressSignalEntrySchema,
  StressSubSignalReading: StressSignalEntrySchema.shape.signals.valueType,

  // Compliance & resolve
  ComplianceApiRow: ComplianceCoinResponseSchema.shape.coin,
  ComplianceRegimesEnvelope: ComplianceCoinResponseSchema.shape.regimes,
  ResolveCoinIdentity: resolveDeploymentResponse.shape.coin,
  ResolveDeployment: resolveDeploymentResponse.shape.deployment,
  ResolveLinks: resolveDeploymentResponse.shape.links,

  // Depeg resolver (DDR) & review (DDRR)
  DdrFactor: DdrFactorSchema,
  DdrForecastReadiness: DdrForecastReadinessSchema,
  DdrForecastReadinessBackstop: DdrForecastReadinessBackstopSchema,
  DdrFrozenDuration: DdrFrozenDurationSchema,
  DdrHorizonCell: DdrHorizonCellSchema,
  DdrLineage: DdrLineageSchema,
  DdrOfficialLockOutcome: DdrOfficialLockOutcomeSchema,
  DdrPredictionErratum: DdrPredictionErratumSchema,
  DdrProbabilityInterval: DdrAnchoredHorizonCellSchema.shape.probabilityInterval.unwrap(),
  DdrRelatedContext: DdrV2FrozenPayloadSchema.shape.relatedContext,
  DdrResolution: DdrResolutionSchema,
  DdrV2FrozenPayload: DdrV2FrozenPayloadSchema,
  DdrV2LiveOverlay: DdrV2LiveOverlaySchema,
  DdrV2NoCallPayload: DdrV2NoCallPayloadSchema,
  DdrV2ResponseRow: DdrV2ResponseRowSchema,
  DdrrLineage: DdrrLineageSchema,
  DdrrRow: DdrrRowSchema,
  DdrrStablecoinSummary: DdrrStablecoinSummarySchema,
  DdrrTerminalEvidenceInterval: DdrrTerminalEvidenceIntervalSchema,
  DdrrV2ActualOutcomeDetail: DdrrV2ActualOutcomeDetailSchema,
  DdrrV2SummaryMetrics: DdrrV2SummaryMetricsSchema,
  DdrrV2SummarySegment: DdrrV2SummarySegmentSchema,

  // DEX liquidity, AMM execution, reserves, redemption & exit routes
  DexAmmCaptureBlock: DexAmmExecutionModelSchema.shape.capture.unwrap(),
  DexAmmExecutionEvidence: DexExitRouteObservationSchema.shape.ammExecutionEvidence.unwrap(),
  DexAmmExecutionToken: DexAmmExecutionTokenSchema,
  DexMeasuredExecutionToken: DexMeasuredExecutionProfileSchema.shape.tokenIn,
  DexVolumeAvailability: DexVolumeAvailabilityRecordSchema.shape["24h"],
  DexWeeklyExitRouteBaseline: DexLiquidityMapSchema.valueType.shape.weeklyExitRouteBaselines.unwrap().element,
  FluidDexUncappedZeroQuote: DexMeasuredExecutionPublicProfileSchema.shape.fluidDexPoolProvenance.unwrap().shape.uncappedZeroQuotes.element,
  RetiredSolidlyQuoteCheck: DexRetiredSolidlyLegacyModelSchema.in.shape.solidlyState.shape.quoteChecks.element,
  SolidlyCapacityCheck: solidlyPoolState.shape.capacityChecks.unwrap().element,
  SolidlyPoolExecutionState: solidlyPoolState,
  SolidlyQuoteCheck: solidlyPoolState.shape.quoteChecks.element,
  ConsumedReserveInput: ConsumedReserveInputSchema,
  LiveReserveOutputBasketWeight: LiveReserveRedemptionOutputValuationSchema.shape.basketWeights.element,
  ReserveBoundedFact: ReserveBoundedFactSchema,
  ReserveEvidenceSource: reserveStandingStructureObservation.shape.sources.element,
  ReserveFeedReviewSource: ReserveFeedReviewSchema.shape.sources.element,
  ReserveFreshnessView: ReserveFreshnessViewSchema,
  ReserveIntermediary: ReserveIntermediarySchema,
  ReserveLiabilityObligation: reserveStandingStructureObservation.shape.obligations.element,
  ReserveOnchainObservation: reserveOnchainObservation,
  ReserveOnchainPinnedBlock: reserveOnchainObservation.shape.blocks.element,
  ReserveOnchainQuantity: reserveOnchainObservation.shape.quantities.element,
  ReservePortfolioObservation: reservePortfolioObservation,
  ReserveStandingStructureObservation: reserveStandingStructureObservation,
  RedemptionCapacityProfile: RedemptionCapacityProfileSchema,
  RedemptionConfidenceDetails: RedemptionConfidenceDetailsSchema,
  RedemptionCostScenarioScores: RedemptionCostScenarioScoresSchema,
  RedemptionDocs: RedemptionDocsSchema,
  RedemptionExitRouteObservationCoverage: RedemptionBackstopEntrySchema.shape.exitRouteObservationCoverage.unwrap(),
  RedemptionOutputDependencyResolution: RedemptionOutputDependencyResolutionSchema,
  RedemptionSuspensionSource: RedemptionRouteSuspensionSchema.shape.sources.element,
  ExitExecutionAssetLeg: ExitExecutionCertificateSchema.shape.inputReference,
  ExitExecutionCanonicalAttempt: canonicalAttempt,
  ExitExecutionCertificate: ExitExecutionCertificateSchema,
  ExitExecutionCertificateSource: ExitExecutionCertificateSchema.shape.source,
  ExitExecutionFeeLeg: ExitExecutionRequestPointSchema.shape.fees.element,
  ExitExecutionGate: ExitExecutionCertificateSchema.shape.gates.element,
  ExitExecutionIdentity: ExitExecutionCertificateSchema.shape.identity,
  ExitExecutionPinnedBlock: canonicalAttempt.shape.block,
  ExitExecutionPublicCertificate: ExitExecutionPublicCertificateSchema,
  ExitExecutionRequestPoint: ExitExecutionRequestPointSchema,
  ExitExecutionRouteFailure: ExitExecutionRouteFailureSchema,
  ExitExecutionSettlement: ExitExecutionCertificateSchema.shape.settlement,
  ExitPayoutAsset: v9ExitBreakdown.shape.alternatives.element.shape.payoutAssets.unwrap().unwrap().element,
  ExitRouteBasketWeight: ExitRouteOutputSchema.shape.basketWeights.unwrap().element,
  ExitRouteCapacityPoint: ExitRouteCapacityPointSchema,
  ExitRouteObservation: ExitRouteObservationSchema,
  ExitRouteObservationCoverage: ExitRouteObservationCoverageSchema,
  ExitRouteObservationHistory: ExitRouteObservationHistorySchema,
  ExitRouteOutput: ExitRouteOutputSchema,
  ExitRouteScope: DexExitRouteObservationSchema.shape.scope,
  PhysicalToUsdTrace: PhysicalToUsdTraceSchema,

  // Yield intelligence
  YieldAlternateSourceSummary: YieldCoinCohortSchema.shape.rankings.element.shape.alternateSummary.unwrap().unwrap().shape.bestAlternateByApy.unwrap(),
  YieldBenchmarkRate: yieldBenchmarksMapSchema.shape.USD,
  YieldBenchmarksMap: yieldBenchmarksMapSchema,
  YieldDecisionReasonCode: YieldPublicDecisionLedgerSchema.shape.selectedReasonCode,
  YieldDependencyConcentration: YieldDependencyConcentrationSchema,
  YieldHistoryPoint: YieldHistoryPointSchema,
  YieldPublicationMetadata: YieldPublicationMetadataSchema,
  YieldPublicDecisionAlternative: YieldPublicDecisionAlternativeSchema,
  YieldPysInputsAtPublish: YieldPysInputsAtPublishSchema,
  YieldRankingsProvenance: YieldRankingsSummaryResponseSchema.shape.provenance.unwrap().unwrap(),
  YieldRankingSummaryAltSource: YieldRankingSummaryAltSourceSchema,
  YieldRankingsWarning: YieldRankingsSummaryResponseSchema.shape.warnings.unwrap().element,
  YieldResponseFreshnessMeta: YieldRankingsSummaryResponseSchema.shape._meta.unwrap(),
  YieldSourceRisk: YieldSourceRiskSchema,
  YieldType: YieldTypeSchema,
  YieldVenueRiskScores: YieldVenueRiskScoresSchema,

  // Dependency graph & scenarios
  DependencyGraphCommonModeGroup: DependencyGraphCommonModeGroupSchema,
  DependencyGraphNode: DependencyGraphNodeSchema,
  DependencyGraphPricedEffect: DependencyGraphPricedEffectSchema,
  DependencyGraphResolvedAdjustment: DependencyGraphResolvedAdjustmentSchema,
  DependencyGraphResolvedCap: DependencyGraphResolvedCapSchema,
  DependencyGraphRole: DependencyGraphNodeSchema.shape.roles.element,
  DependencyScenarioArtifact: DependencyScenarioArtifactSchema,
  DependencyScenarioCohort: DependencyScenarioArtifactSchema.shape.cohort,
  DependencyScenarioEntry: DependencyScenarioArtifactSchema.shape.scenarios.element,
  DependencyScenariosFreshness: DependencyScenariosResponseSchema.shape.freshness,

  // Safety Score history, publication, report cards & V9 trace/evidence
  SafetyGradeEntry: SafetyGradesResponseSchema.shape.grades.element,
  SafetyScoreHistoryPoint: SafetyScoreHistoryPointSchema,
  SafetyScorePublicationIdentity: SafetyScorePublicationIdentitySchema,
  SafetyScoreV9PublicationIdentity: SafetyScoreV9PublicationIdentitySchema,
  ReportCardsV9DependencyEdge: ReportCardsV9DependencyEdgeSchema,
  ReportCardsV9DependencyGraph: ReportCardsV9DependencyGraphSchema,
  ReportCardsV9DetailScope: ReportCardsV9DetailResponseSchema.shape.scope,
  ReportCardsV9Methodology: ReportCardsV9ResponseSchema.shape.methodology,
  ReportCardsV9NeighborhoodCard: ReportCardsV9NeighborhoodCardSchema,
  ReportCardsV9PublicationSource: ReportCardsV9ResponseSchema.shape.source,
  AdmittedProviderRowExclusion: AdmittedProviderRowExclusionSchema,
  ProviderRowExclusionProvenance: ReviewedProviderRowExclusionSchema.shape.provenance,
  LenderBookFailedAttempt: LenderBookFailedAttemptSchema,
  LenderBookMorphoMarket: lenderBookObservationOk.shape.deployments.element.shape.markets.element,
  LenderBookObservationOk: lenderBookObservationOk,
  LenderBookPin: lenderBookObservationOk.shape.deployments.element.shape.pin,
  LenderDeploymentObservation: lenderBookObservationOk.shape.deployments.element,
  SafetyScoreV9AccessPosture: SafetyScoreV9AccessPostureSchema,
  SafetyScoreV9AdverseAttribution: SafetyScoreV9ScoreTraceSchema.shape.adverseAttribution,
  SafetyScoreV9AdverseAttributionItem: SafetyScoreV9ScoreTraceSchema.shape.adverseAttribution.shape.items.element,
  SafetyScoreV9AggregationTrace: v9TraceAggregation,
  SafetyScoreV9BackingComponent: SafetyScoreV9BreakdownsSchema.shape.backing.shape.components.element,
  SafetyScoreV9BackingFactor: SafetyScoreV9BreakdownsSchema.shape.backing.shape.components.element.shape.factors.unwrap().element,
  SafetyScoreV9BackingGroup: SafetyScoreV9BreakdownsSchema.shape.backing.shape.groups.element,
  SafetyScoreV9BasketDependency: SafetyScoreV9CurrentCardBaseSchema.shape.dependencies.shape.basket.element,
  SafetyScoreV9BoundedUncertaintyAttribution: SafetyScoreV9ScoreTraceSchema.shape.boundedUncertaintyAttribution,
  SafetyScoreV9BoundedUncertaintyItem: SafetyScoreV9ScoreTraceSchema.shape.boundedUncertaintyAttribution.shape.items.element,
  SafetyScoreV9Breakdowns: SafetyScoreV9BreakdownsSchema,
  SafetyScoreV9Cap: SafetyScoreV9CapSchema,
  SafetyScoreV9CardDependencies: SafetyScoreV9CurrentCardBaseSchema.shape.dependencies,
  SafetyScoreV9CardPillars: SafetyScoreV9CurrentCardSchema.shape.pillars,
  SafetyScoreV9CardSupply: SafetyScoreV9CurrentCardBaseSchema.shape.supply.unwrap(),
  SafetyScoreV9CommonModeGroup: SafetyScoreV9CommonModeGroupsSchema.element,
  SafetyScoreV9CommonModePricedEffect: SafetyScoreV9CommonModeGroupsSchema.element.shape.pricedEffects.unwrap().element,
  SafetyScoreV9Completeness: SafetyScoreV9CompletenessSchema,
  SafetyScoreV9ControlComponent: v9ControlBreakdown.shape.components.element,
  SafetyScoreV9ControlDetail: v9ControlDetail,
  SafetyScoreV9ControlExecutionPath: v9ControlDetail.shape.executionPaths.unwrap().element,
  SafetyScoreV9DependencyCoverageEntry: SafetyScoreV9CurrentCardBaseSchema.shape.dependencyCoverage.unwrap().element,
  SafetyScoreV9DependencyProvenance: SafetyScoreV9DependencyProvenanceSchema,
  SafetyScoreV9DeploymentRiskAdjustment: v9TraceDeploymentRisk.shape.adjustments.element,
  SafetyScoreV9DeploymentRiskTrace: v9TraceDeploymentRisk,
  SafetyScoreV9DocumentationEvidence: v9TraceDocumentation,
  SafetyScoreV9DocumentationReasonSummary: v9TraceDocumentation.shape.summaries.element,
  SafetyScoreV9EffectiveScoringWeights: SafetyScoreV9ScoreTraceSchema.shape.aggregation.unwrap().shape.effectiveScoringWeights,
  SafetyScoreV9EvidenceResponsibility: v9TraceEvidenceResponsibility,
  SafetyScoreV9EvidenceResponsibilitySummary: v9TraceEvidenceResponsibility.shape.summaries.element,
  SafetyScoreV9EvidenceSummary: SafetyScoreV9EvidenceSummarySchema,
  SafetyScoreV9ExitAlternativeRoute: v9ExitBreakdown.shape.alternatives.element,
  SafetyScoreV9ExitDiversification: v9ExitBreakdown.shape.diversification.unwrap(),
  SafetyScoreV9ExitPrimaryRoute: v9ExitPrimaryRoute,
  SafetyScoreV9ExitRouteComponent: v9ExitPrimaryRoute.shape.components.element,
  SafetyScoreV9ExitStressRequest: v9ExitBreakdown.shape.stressRequest.unwrap(),
  SafetyScoreV9GradeHold: SafetyScoreV9CurrentCardBaseSchema.shape.gradeHold.unwrap(),
  SafetyScoreV9IssuanceDiagnosticExemplar: SafetyScoreV9IssuanceSummarySchema.shape.diagnostics.element.shape.exemplars.element,
  SafetyScoreV9IssuanceIncompleteReasonCount: v9IssuanceGovernance.shape.incompleteReasonCounts.element,
  SafetyScoreV9IssuanceSummary: SafetyScoreV9IssuanceSummarySchema,
  SafetyScoreV9IssuanceVotingControl: v9IssuanceGovernance.shape.votingControl,
  SafetyScoreV9LegacyAliases: SafetyScoreV9HistoricalScoreTraceSchema.shape.legacyAliases,
  SafetyScoreV9NrReason: SafetyScoreV9NrReasonSchema,
  SafetyScoreV9Pillar: SafetyScoreV9PillarSchema,
  SafetyScoreV9PillarAdjustment: SafetyScoreV9BreakdownsSchema.shape.backing.shape.adjustments.element,
  SafetyScoreV9PillarFreshness: SafetyScoreV9PillarFreshnessSchema,
  SafetyScoreV9PricedUnknownPillar: v9TraceAggregation.shape.pricedUnknownPillars.unwrap().element,
  SafetyScoreV9PublicReason: SafetyScoreV9PublicReasonListSchema.element,
  SafetyScoreV9ResolvedCurrentCard: SafetyScoreV9ResolvedCurrentCardSchema,
  SafetyScoreV9RoleDependency: SafetyScoreV9CurrentCardBaseSchema.shape.dependencies.shape.roles.unwrap().element,
  SafetyScoreV9ScoreAdjustment: SafetyScoreV9ScoreTraceSchema.shape.scoreAdjustments.element,
  SafetyScoreV9ScoreTrace: SafetyScoreV9ScoreTraceSchema,
  SafetyScoreV9ScoreTraceStages: SafetyScoreV9HistoricalScoreTraceSchema.shape.stages,
  SafetyScoreV9SerialDependency: SafetyScoreV9CurrentCardBaseSchema.shape.dependencies.shape.serial.element,
  SafetyScoreV9UnresolvedDeploymentExposure: v9TraceDeploymentRisk.shape.unresolvedExposures.element,
  SafetyScoreV9WeakestPillar: SafetyScoreV9CurrentCardBaseSchema.shape.weakestPillar.unwrap(),
  SafetyScoreV9WrapperParentLimit: SafetyScoreV9ScoreTraceSchema.shape.wrapperParentLimit.unwrap(),
  V9AccessLookthroughSummary: V9AccessLookthroughSummarySchema,
  V9CompactPartialEvidence: V9CompactPartialEvidenceSchema,
  V9ConfidenceDimension: V9ConfidenceDimensionsSchema.shape.observation,
  V9ConfidenceDimensions: V9ConfidenceDimensionsSchema,
  V9ControlAuthorityThreshold: V9DeploymentControlFactBaseSchema.shape.authority.unwrap().shape.threshold.unwrap(),
  V9DocumentationReason: V9DocumentationReasonSchema,
  V9EvidencePillar: V9EvidencePillarSchema,
  V9EvidencePillars: V9EvidencePillarsSchema,
  V9EvidenceResponsibility: V9EvidenceResponsibilitySchema,
  V9FailureDomainKind: V9FailureDomainRefSchema.shape.kind,
  V9FailureDomainRef: V9FailureDomainRefSchema,
  V9KeeperSupplyScreenBasis: V1005IssuanceProcessObjectSchema.shape.keeperSupplyScreenBasis.unwrap(),
  V9LocalAuthorityExposure: v9LocalAuthorityExposure,
  V9LocalAuthorityExposureSlice: v9LocalAuthorityExposure.shape.slices.element,
  V9MintProcessDiagnosticCode: V1005ProcessDiagnosticObjectSchema.shape.code,
  V9OpenEvidence: V9OpenEvidenceSchema,
  V9OpenEvidenceByCard: V9OpenEvidenceByCardSchema,
  V9OpenEvidenceDocumentation: V9OpenEvidenceSchema.shape.documentation,
  V9OpenEvidenceDocumentationReason: V9OpenEvidenceSchema.shape.documentation.shape.reasons.element,
  V9OpenEvidenceIssuerSummary: V9OpenEvidenceSchema.shape.issuer,
  V9OpenEvidenceOwner: V9OpenEvidenceSchema.shape.owners.element,
  V9OpenEvidenceReason: V9OpenEvidenceSchema.shape.reasons.element,
  V9OpenEvidenceTotals: V9OpenEvidenceTotalsSchema,
  V9PartialEvidence: V9PartialEvidenceSchema,
  V9PillarPricedUnknown: V9EvidencePillarSchema.shape.pricedUnknown.unwrap(),
  V9PublicationHealth: V9PublicationHealthSchema,
  V9PublicationHoldReason: V9PublicationHoldReasonSchema,
  V9ReasonCode: V9ReasonCodeSchema,
  V9ReserveCompositionAdmission: v9ReserveCompositionAdmission,
  V9ReserveCompositionAge: v9ReserveCompositionAdmission.shape.age.unwrap(),
  V9SameChainSystemTransport: V9SameChainSystemTransportSchema,
} as const satisfies Record<string, z.ZodType>;
