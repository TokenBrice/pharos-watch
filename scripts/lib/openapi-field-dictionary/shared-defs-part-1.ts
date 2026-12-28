/**
 * OpenAPI field descriptions for SharedComponents.$defs — Shard 1/4.
 *
 * Grounded in owning Zod schemas under `shared/types/` and aligned with
 * `scripts/lib/openapi-field-dictionary/index.ts` resolution precedence:
 *   1. Exact dotted path (`SHARED_DEFS_PATH_PART_1` -> `SCHEMA_PATH_DESCRIPTIONS`)
 *   2. Shared-def local property (`SHARED_DEFS_PART_1` -> `SHARED_DEF_FIELD_DESCRIPTIONS`)
 */

export const SHARED_DEFS_PATH_PART_1: Record<string, string> = {
  // Shared_array_hcebe7102d345 (`ReserveBoundedFactOutputSchema`) nested-path disambiguations
  "SharedComponents.$defs.Shared_array_hcebe7102d345.scope.kind":
    "Granularity discriminator for the bounded-fact scope (`reserve-envelope`, `exposure`, or `sub-instrument`).",
  "SharedComponents.$defs.Shared_array_hcebe7102d345.scope.instrumentId":
    "Identifier of the specific sub-instrument within the referenced reserve exposure targeted by this fact.",
  "SharedComponents.$defs.Shared_array_hcebe7102d345.scope.coverageAsOfSec":
    "Unix-second (UTC) snapshot timestamp for `scope.coveredShare`, matching the fact `asOfSec`.",
  "SharedComponents.$defs.Shared_array_hcebe7102d345.provenance.kind":
    "Provenance mode (`reviewed-research` for analyst-verified terms or `producer-observation` for automated telemetry).",
  "SharedComponents.$defs.Shared_array_hcebe7102d345.maximumTerm.unit":
    "Calendar unit (`days` or `calendar-months`) for the contractual maximum maturity term.",
  "SharedComponents.$defs.Shared_array_hcebe7102d345.allocations.maximumTerm":
    "Maximum permitted maturity term (`value` and `unit`) for this eligible asset class, or null when uncapped.",
  "SharedComponents.$defs.Shared_array_hcebe7102d345.allocations.maximumTerm.unit":
    "Calendar unit (`days` or `calendar-months`) for this eligible asset class's maximum maturity term.",
  "SharedComponents.$defs.Shared_array_hcebe7102d345.instruments.denomination":
    "Currency or unit denomination of this holding's `grossMarkedValue`, matching the parent fact `denomination`.",
  "SharedComponents.$defs.Shared_array_hcebe7102d345.businessDayTerms.stages.businessDays":
    "Non-negative integer business days allocated to this sequential realization or payment stage.",

  // Shared_Union_hf2ac9d6bcb05 (`SafetyScoreV9BreakdownsSchema`) pillar-specific component lists
  "SharedComponents.$defs.Shared_Union_hf2ac9d6bcb05.backing.components":
    "Sorted Backing pillar reserve-exposure, residual, concentration, and mechanism scoring components.",
  "SharedComponents.$defs.Shared_Union_hf2ac9d6bcb05.control.components":
    "Sorted Control pillar authority components (`mint`, `oracle`, `bridge`, `inventory`) scored by binding minimum.",
};

export const SHARED_DEFS_PART_1: Record<string, Record<string, string>> = {
  Shared_array_hcebe7102d345: {
    factKey: "Stable unique key identifying this bounded reserve fact within the reserve snapshot.",
    scope: "Target coverage scope of the bounded fact (`reserve-envelope`, `exposure`, or `sub-instrument`).",
    coveredShare: "Fraction (0-1) of the reserve exposure represented by the targeted sub-instrument, or null when unmeasured.",
    publisher: "Issuer, fund manager, custodian, or authority publishing the primary source document.",
    provenance: "Evidence provenance block (`reviewed-research` or `producer-observation`) recording review or observer metadata.",
    confidence: "Qualitative confidence tier (`high`, `medium`, or `low`) assigned to the bounded reserve fact provenance.",
    kind: "Bounded reserve fact discriminator (`contractual-maturity-maximum`, `observed-portfolio-maturity`, `eligibility-envelope`, `currently-liquid-fraction`, `maturity-applicability`, `stressed-realization-bound`, or `business-calendar-liquidity`).",
    claimId: "Stable identifier linking this maturity cap or applicability claim to its governing disclosure.",
    legallyBinding: "True when the stated maturity cap or eligibility constraint is legally binding under governing documents.",
    allInScope: "True when the stated maturity bound, applicability rule, or calendar liquidity terms cover 100% of `scope`.",
    maximumTerm: "Contractual maximum maturity term (`value` and `unit`) governing instruments within `scope`.",
    value: "Non-negative integer count of `unit` specifying the maximum maturity term duration.",
    coveredGrossValue: "Aggregate gross marked value of observed holdings in `denomination`, or null when gross coverage is unavailable.",
    totalGrossValue: "Total gross reserve value in `denomination` forming the coverage denominator, or null when unavailable.",
    coverageAsOfSec: "Unix-second (UTC) snapshot timestamp for `coveredGrossValue` and `totalGrossValue`, matching `asOfSec`.",
    denomination: "Currency or unit denomination shared by `coveredGrossValue`, `totalGrossValue`, and observed `instruments`.",
    observedMaximumDays: "Longest observed remaining maturity in non-negative integer days across reported holdings, or null when unstated.",
    instruments: "Sorted roster of observed portfolio holdings with individual maturity clocks and gross marked values.",
    instrumentId: "Unique identifier of an observed portfolio holding within `instruments` (e.g. CUSIP, ISIN, or tranche ID).",
    maturityAtSec: "Scheduled maturity timestamp of the holding in Unix seconds (UTC), or null for open-ended or undated instruments.",
    grossMarkedValue: "Non-negative gross marked value of this portfolio holding in `denomination`.",
    exhaustive: "True when `allocations` exhaustively partition 100% of permitted reserve asset classes.",
    allocations: "Permitted asset-class allocation bounds (`minShare`, `maxShare`, and optional `maximumTerm`) sorted by `assetClass`.",
    assetClass: "Normalized reserve collateral asset class (e.g. `cash`, `treasury-bill`, `repo`, `money-market-fund`, `stablecoin`).",
    minShare: "Minimum permitted portfolio allocation share (0-1 fraction) for this `assetClass`.",
    maxShare: "Maximum permitted portfolio allocation share (0-1 fraction) for this `assetClass`.",
    assetId: "Identifier of the native liquid reserve asset measured by this `currently-liquid-fraction` fact.",
    unit: "Native token or currency unit in which `currentlyWithdrawable` and `totalHeld` are denominated.",
    chain: "Canonical Pharos blockchain slug where the currently liquid reserve balance was observed.",
    currentlyWithdrawable: "Non-negative reserve amount in `unit` immediately withdrawable at `snapshotAtSec` (bounded by `totalHeld`).",
    totalHeld: "Positive total reserve amount held in `unit` at `snapshotAtSec` forming the liquidity denominator.",
    snapshotAtSec: "Unix-second (UTC) timestamp when `currentlyWithdrawable` and `totalHeld` were captured, matching `asOfSec`.",
    availabilityMeaning: "Fixed semantic tag (`currently-withdrawable-native-asset`) defining how `currentlyWithdrawable` is interpreted.",
    conclusion: "Maturity applicability determination (`not-applicable` or `open-ended`) for assets without fixed maturity dates.",
    governingInstrument: "Name or citation of the governing legal document establishing the maturity applicability conclusion.",
    collateralId: "Identifier of the reserve collateral asset evaluated under the stressed realization scenario.",
    scenario: "Label describing the stressed market or liquidation scenario tested for this realization bound.",
    haircutBudgetBps: "Maximum permitted realization haircut in basis points (0-10000; 100 bps = 1%) under the stressed scenario.",
    settlementAsset: "Target settlement currency or asset delivered upon stressed realization or business-calendar redemption.",
    executionConditions: "Summary of operational or market execution conditions governing the stressed realization bound.",
    realizationStage: "Settlement milestone reached at `elapsedTimeSec` (`collateral-transfer` or `final-cash-settlement`).",
    elapsedTimeSec: "Elapsed liquidation or settlement duration in non-negative integer seconds to reach `realizationStage`.",
    availableDuring: "Operating schedule during which redemption liquidity is available (`business-day` or `banking-hours`).",
    businessDayTerms: "Structured business-day redemption settlement terms, holiday calendar, cutoff, assurance, and gating conditions.",
    businessDays: "Total stated normal settlement duration in non-negative integer business days under `calendarId`.",
    calendarId: "Banking holiday calendar identifier (`us-federal-reserve`, `luxembourg-banking-target`, `frankfurt-banking-target`, `brazil-b3-national`, or `hong-kong-banking`).",
    cutoff: "Daily redemption submission cutoff time, timezone, and optional `receipt-day` basis.",
    time: "Intraday submission cutoff time in 24-hour `HH:MM` format, or null when `basis` is `receipt-day`.",
    timezone: "IANA timezone identifier governing `cutoff.time` and business-day settlement boundaries.",
    basis: "Present as `receipt-day` when the contract uses receipt-day processing with no intraday cutoff time.",
    assurance: "Strength of the stated settlement timeline (`binding-guarantee` or best-effort `target`).",
    conditional: "True when contractual gates or conditions can defer payment beyond the stated normal business-day term.",
    conditions: "Contractual gates or deferral conditions applicable when `conditional` is true; empty when unconditional.",
    accessPrerequisites: "Onboarding or eligibility prerequisites that must be completed prior to `startEvent`.",
    startEvent: "Trigger event from which the `businessDays` settlement clock starts counting.",
    stages: "Sequential realization and payment stages whose `businessDays` sum to the stated normal business-day term.",
    name: "Human-readable name of an individual sequential settlement stage within `businessDayTerms.stages`.",
  },

  Shared_Union_hf2ac9d6bcb05: {
    backing: "Detailed Backing pillar breakdown covering evaluated and published scores, adjustments, sub-groups, and components.",
    evaluatedScore: "Pillar score (0-100) before pillar-level adjustments, or null when excluded or unavailable.",
    publishedScore: "Published pillar score (0-100) after pillar-level adjustments, or null when excluded or unavailable.",
    aggregationDisposition: "Pillar aggregation disposition (`included`, `excluded-a-b`, or `unavailable`); defaults to `included`.",
    aggregationWeight: "Effective weight (0-1) assigned to this pillar in composite quality aggregation; 0 when excluded.",
    adjustments: "Ordered pillar-level score adjustments reconciling `evaluatedScore` to `publishedScore`.",
    groups: "Canonical Backing sub-groups (`reserves` and `mechanism`) summarizing weighted component scores.",
    exit: "Detailed Exit Capacity pillar breakdown covering stress sizing, primary route, diversification, and alternatives.",
    stressRequest: "Same-notional stress exit request sizing parameters and supply observation provenance, or null when unavailable.",
    primaryRoute: "Selected primary DEX or redemption exit route breakdown with 6 sub-components and capacity proof, or null.",
    diversification: "Secondary independent exit-route diversification bonus applied on top of `primaryRoute`, or null.",
    alternatives: "Sorted non-primary candidate exit routes evaluated alongside `primaryRoute`, including excluded routes.",
    control: "Detailed Control pillar breakdown covering authority method, issuance governance, control details, and components.",
    method: "Fixed Control pillar aggregation method (`minimum-binding-component`).",
    issuanceSummary: "Structured summary of issuance governance, operational mint processes, and process-gate diagnostics.",
    controlDetails: "Deduplicated control-authority records referenced by index from `control.components[].controlDetailRefs`.",
  },

  Shared_account_accruedMethod_adapter_hd3179bdf3428: {
    account: "Canonical lowercased EVM address (`0x` + 40 hex) of the lender vault or adapter account holding the Morpho position.",
    adapter: "Canonical lowercased EVM address of the VaultV2 adapter contract holding the position, or null for direct vaults.",
    morpho: "Canonical lowercased EVM address of the Morpho Blue core singleton contract read at the pinned block.",
    marketId: "32-byte lowercased hex Morpho Blue market identifier (`0x` + 64 hex) hashing the immutable market parameters.",
    loanToken: "Canonical lowercased EVM address of the Morpho market loan token matching the deployment's loan asset.",
    collateralToken: "Canonical lowercased EVM address of the market collateral token, or zero address for `unsecured` markets.",
    oracle: "Canonical lowercased EVM address of the Morpho Blue price oracle contract governing the market.",
    irm: "Canonical lowercased EVM address of the Morpho Blue interest rate model contract governing the market.",
    lltvRaw: "Liquidation loan-to-value threshold as an unsigned uint256 decimal string scaled by 1e18 (WAD); `0` when unsecured.",
    supplySharesRaw: "Lender account's Morpho Blue supply shares at the pinned block as an unsigned uint256 decimal string.",
    positionBorrowSharesRaw: "Lender account's Morpho Blue borrow shares as a uint256 decimal string (must be `0` for lender-only claims).",
    positionCollateralRaw: "Lender account's posted Morpho Blue collateral in raw token units (must be `0` for lender-only claims).",
    marketSupplyAssetsRaw: "Total Morpho Blue market supply assets in raw loan-token base units at the pinned block (uint256 string).",
    marketSupplySharesRaw: "Total Morpho Blue market supply shares at the pinned block as an unsigned uint256 decimal string.",
    marketBorrowAssetsRaw: "Total Morpho Blue market borrow assets in raw loan-token base units at the pinned block (uint256 string).",
    marketBorrowSharesRaw: "Total Morpho Blue market borrow shares at the pinned block as an unsigned uint256 decimal string.",
    marketLastUpdateSec: "Unix-second (UTC) timestamp when Morpho Blue last accrued interest for this market (at or before pin clock).",
    marketFeeRaw: "Morpho Blue protocol fee rate as an unsigned uint256 decimal string scaled by 1e18 (WAD).",
    includedAssetsRaw: "Reconciled loan-token claim included in the lender book in raw loan-token base units (uint256 string).",
    accruedMethod: "Accrued-interest balance calculation method (`adapter-expected-supply-assets` or `morpho-blue-expected-balances`).",
    collateralMode: "Market collateralization mode (`collateralized` when `collateralToken` is non-zero, or `unsecured`).",
  },

  Shared_admittedCount_admittedPairs_disabledCount_haf78a80d5428: {
    evaluatedAt: "Unix-second (UTC) timestamp when mint/burn leg admission and publication readiness were evaluated.",
    requiredBaselineSec: "Minimum continuous scanned baseline history in seconds required before a mint/burn leg is admitted.",
    legsScope: "Present as `non-admitted` when `legs` omits admitted entries and reports only pending or disabled legs.",
    legCount: "Total count of configured mint/burn contract legs across admitted, pending, and disabled states.",
    admittedCount: "Count of configured mint/burn contract legs currently admitted into published flow metrics.",
    pendingAdmissionCount: "Count of configured mint/burn contract legs awaiting baseline, freshness, or completeness admission.",
    disabledCount: "Count of configured mint/burn contract legs administratively or structurally disabled.",
    admittedPairs: "Compact list of `[stablecoinId, chainId]` tuples identifying all admitted mint/burn producer pairs.",
    legs: "Per-contract mint/burn admission diagnostics (filtered to non-admitted legs when `legsScope` is `non-admitted`).",
    status: "Admission status of the mint/burn contract leg (`admitted`, `pending-admission`, or `disabled`).",
    reason: "Machine-readable admission or exclusion reason (e.g. `baseline-incomplete`, `frontier-stale`, `operator-disabled`), or null.",
    disposition: "Structural classification (`bridge-spoke-non-issuer-flow`) marking a disabled non-issuer bridge spoke leg.",
    admittedAt: "Unix-second (UTC) timestamp when this mint/burn leg was admitted, or null if not admitted.",
    baselineFrom: "Earliest Unix-second (UTC) timestamp of continuous scanned baseline coverage for this leg, or null.",
    baselineTo: "Latest Unix-second (UTC) timestamp of continuous scanned baseline coverage for this leg, or null.",
    coveredSeconds: "Total continuously scanned baseline duration in seconds for this leg, or null when unavailable.",
    frontierAgeSec: "Elapsed age in seconds between `evaluatedAt` and this leg's latest scanned block frontier, or null.",
  },

  Shared_completeness_confidence_deploymentRefs_hb668e37f9ac9: {
    scopeId: "Stable identifier naming the reviewed reserve-coverage scope for this standing-structure observation.",
    liabilityBookKey: "Canonical liability book key identifying the token obligations covered by this reserve scope.",
    deploymentRefs: "Normalized B4 economic deployment keys covered by this standing-structure reserve observation.",
    confidence: "Reviewer confidence classification (`verified` or `unknown`) for this standing-structure observation.",
    sources: "Primary-source URLs with fetch timestamps and SHA-256 digests substantiating this reserve observation.",
    reviewedAtSec: "Unix-second (UTC) timestamp when a human reviewer last verified this reserve observation.",
    expiresAtSec: "Unix-second (UTC) timestamp after which this standing-structure review expires and must be renewed.",
    sourceGeneration: "Generation identifier of the upstream source artifact or review bundle behind this observation.",
    sourceSha256: "Lowercase 64-character SHA-256 hex digest of the underlying source artifact.",
    completeness: "Scope coverage completeness classification (`complete`, `partial`, or `unknown`).",
    obligations: "Enumerated liability-book obligation entries recording inclusion disposition (`included`, `omitted`, `unresolved`) and reason.",
    kind: "Fixed discriminator (`standing-structure`) identifying a static legal/structural reserve observation without a balance snapshot.",
    wholeHolderClaim: "True when token holders hold a direct claim over the entire observed reserve pool under the standing structure.",
    instrumentKey: "Canonical identifier of the governing legal or financial instrument defining the standing reserve structure.",
  },

  Shared_Union_heacc1eb1b769: {
    kind: "Exit-route scope discriminator (`chain-contract`, `venue`, `issuer`, or `protocol`).",
    chain: "Canonical Pharos blockchain slug where the smart contract, pool, or protocol exit route operates.",
    contractOrPoolId: "On-chain contract address or canonical DEX pool identifier for a `chain-contract` exit route.",
    protocol: "Protocol slug identifying the DEX, PSM, or redemption protocol executing this exit route.",
    venue: "Exchange or off-chain trading venue identifier for a `venue`-scoped exit route.",
    issuerId: "Canonical issuer identifier for a direct `issuer`-scoped primary redemption route.",
  },

  Shared_array_h837c530d34b4: {
    signalKey: "Canonical key identifying the deployment-risk signal that triggered this score adjustment.",
    sourceSignalKeys: "Unique sorted underlying signal keys aggregated into this deployment-risk adjustment.",
    riskEventKey: "Identifier of the shared failure or risk event modeled by this deployment adjustment.",
    failureDomainKey: "Canonical failure-domain key (`kind:key`) linking this deployment exposure to common-mode risk groups.",
    nominalExposureShare: "Nominal holder supply share (0-1 fraction) exposed to this deployment risk before overlap capping.",
    exposureShare: "Effective holder supply share (0-1 fraction) priced by this deployment adjustment (bounded by `nominalExposureShare`).",
    exposedScore: "Effective Safety Score (0-100) assigned to the exposed deployment slice under this risk event.",
    scoreBefore: "Asset score (0-100) immediately prior to applying this deployment-risk adjustment.",
    scoreAfter: "Asset score (0-100) immediately after applying this deployment-risk adjustment.",
    adjustmentPoints: "Actual score deduction in points (0-100) applied (`scoreBefore - scoreAfter`).",
    modeledLossPoints: "Uncapped modeled expected score loss in points (0-100) before zero-floor clamping.",
    reason: "Human-readable explanation of the deployment risk exposure and any authority-overlap handling.",
  },

  Shared_blockHash_blockNumber_blockTimestamp_h9fbaedaecee0: {
    variant: "Solidly-v2 DEX fork variant (`aerodrome` or `velodrome`) whose exact pool state was captured.",
    stable: "Fixed `true` flag confirming the pool uses the Solidly stable-pair (`x^3*y + y^3*x`) invariant.",
    reserve0: "Positive raw integer reserve balance of token 0 in smallest base units at the pinned block.",
    reserve1: "Positive raw integer reserve balance of token 1 in smallest base units at the pinned block.",
    fee: "Non-negative integer pool swap fee in basis points (`0..9999`, where `feeRate = fee / 10000`).",
    blockHash: "32-byte hex EVM block hash (`0x` + 64 hex) pinning the captured Solidly pool state.",
    blockTimestamp: "Unix-second (UTC) block timestamp of the pinned EVM block where pool reserves were read.",
    factoryAddress: "EVM contract address (`0x` + 40 hex) of the Aerodrome or Velodrome pool factory.",
    poolAddress: "EVM contract address (`0x` + 40 hex) of the captured Solidly stable pool.",
    verifiedQuoteCount: "Number of on-chain quote verification checks that passed against the local Solidly simulator.",
    quoteChecks: "Exact on-chain swap quote samples (`tokenInIndex`, `amountIn`, `amountOut`) verifying simulator parity.",
    capacityChecks: "Optional per-notional binary-search execution proofs verifying executable USD capacity within cost bounds.",
  },

  Shared_assessmentId_createdAt_createdBy_h35c119c18a8c: {
    id: "Primary database identifier of this DDR prediction erratum record.",
    state: "Fixed lifecycle marker (`invalidated`) indicating the referenced frozen DDR prediction was invalidated.",
    publicPredictionId: "Identifier of the invalidated frozen `public_prediction` record.",
    eventId: "Depeg event ID associated with the invalidated DDR prediction.",
    assessmentId: "DDR assessment ID that produced the invalidated prediction row.",
    reason: "Machine-readable invalidation cause (`false_positive`, `disputed`, `no_data`, `event_identity_error`, `input_corruption`, `lifecycle_status_error`, `implementation_bug`, or `hash_mismatch`).",
    operatorNote: "Operator audit note explaining the evidence and rationale for issuing the erratum.",
    rowHashBefore: "Content hash of the frozen prediction row prior to invalidation, or null when unavailable.",
    replacementAssessmentId: "Replacement DDR assessment ID superseding the invalidated prediction, or null if none.",
    replacementRowHash: "Content hash of the replacement prediction row, or null when no replacement was issued.",
    createdBy: "Identifier of the operator or automated workflow that recorded the erratum.",
  },

  Shared_correctCount_durationScoredCount_invalidatedCount_h259d4f9ad03a: {
    reviewedRowCount: "Total DDRR reviewed rows for this stablecoin across forecasts, no-calls, coverage, and invalidations.",
    reviewedForecastCount: "Count of frozen DDR predictions reviewed for this stablecoin.",
    scoredCount: "Count of reviewed DDR forecasts for this stablecoin with a scored directional verdict.",
    correctCount: "Count of scored DDR forecasts for this stablecoin whose resolution verdict matched the actual outcome.",
    missCount: "Count of scored DDR forecasts for this stablecoin whose resolution verdict missed the actual outcome.",
    pendingCount: "Count of reviewed DDR forecasts for this stablecoin whose underlying depeg incident is still open.",
    noCallCount: "Count of eligible incidents for this stablecoin locked as `no_call` due to insufficient signal.",
    notCalledCount: "Count of coverage rows for this stablecoin that did not receive a locked forecast or no-call.",
    invalidatedCount: "Count of DDR predictions for this stablecoin subsequently invalidated by erratum.",
    durationScoredCount: "Count of recovered incidents for this stablecoin whose predicted remaining duration was scored.",
    medianAbsoluteDurationErrorSec: "Median absolute error in seconds between predicted and actual remaining duration, or null when unscored.",
  },

  Shared_capacityProfileConfidence_dailyLimitUsd_eventualUsd_h789da77ac95e: {
    immediateUsd: "Estimated immediately redeemable capacity in USD available without waiting for a daily reset or queue, or null.",
    dailyLimitUsd: "Estimated 24-hour redemption capacity cap in USD, or null when uncapped or unobserved.",
    queuedUsd: "Estimated redemption capacity in USD accessible through a withdrawal queue, or null when unqueued or unobserved.",
    eventualUsd: "Estimated total eventual redeemable capacity in USD across full collateral realization, or null.",
    scoringUsd: "Effective capacity figure in USD consumed by the redemption scoring formula, or null when unavailable.",
    settlementBoundUnproven: "Present as `true` when the open route lacks a proven settlement completion time bound.",
    scoringHorizon: "Time horizon governing `scoringUsd` (`immediate`, `daily`, `queued`, `eventual`, or `unknown`).",
    capacityProfileConfidence: "Confidence tier of this capacity profile (`live-direct`, `live-proxy`, `dynamic`, `documented-bound`, or `heuristic`).",
    modeledExitSizeUsd: "Target notional exit size in USD modeled when evaluating this redemption capacity profile.",
    exitRouteObservations: "Same-notional redemption exit-route observations embedded in this capacity profile.",
  },

  Shared_classId_code_controlRef_hf04989edce11: {
    code: "Machine-readable V9 issuance-process diagnostic code naming the failed or unresolved governance/operational gate.",
    gate: "Issuance-process evaluation gate identifier (`shared`, `D29`, `D30`, `D32`, `H0`, `H1`, `H2`, `H3`, or `H4`).",
    controlRef: "Canonical deployment reference (`chain:address` or B4 key) of the affected control contract, or null.",
    pathId: "Identifier of the specific issuance execution path implicated by this diagnostic, or null.",
    classId: "Identifier of the operational execution class implicated by this diagnostic, or null.",
    memberRef: "Canonical deployment reference of the affected governance or multisig member, or null.",
    field: "Exact schema field or property path within the issuance-process record that triggered the diagnostic.",
    evidenceRefIds: "Bounded list (at most 3 exemplars) of captured evidence reference IDs supporting this diagnostic.",
    evidenceRefCount: "Total count of supporting evidence references before exemplar truncation (0 iff `evidenceRefIds` is empty).",
  },

  Shared_generation_kind_observation_h89343c70e005: {
    kind: "Selected peg-reference source class (`fx` for live FX feed or `fallback` for carried/fallback reference).",
    generation: "Producer generation identifier of the FX or fallback reference snapshot selected for this peg.",
    observation: "Underlying FX reference rate observation (`pegKey`, `usdPerUnit`, `source`, `cadence`, and clocks).",
    pegKey: "Normalized currency or commodity peg key (e.g. `EUR`, `GBP`, `XAU`) identifying this reference.",
    usdPerUnit: "Positive USD value per single peg unit reported by the selected FX or commodity reference.",
    source: "Upstream FX or commodity feed provider (`frankfurter`, `openExchangeRates`, `fawazahmed0`, `exchangeRateApi`, `chainlink`, `gold-api.com`, or `peer-median`).",
    cadence: "Publication cadence of the reference feed (`intraday`, `business-daily`, or `calendar-daily`).",
    publishedAtSec: "Unix-second (UTC) timestamp when the upstream feed published the rate (at or after `observedAtSec`).",
    repricing: "Optional session-open repricing metadata comparing the pre-close reference against the first in-session tick.",
  },

  Shared_array_hd00ba99cced1: {
    upstreamAssetId: "Canonical Pharos ID of the upstream reserve or collateral asset in this dependency basket.",
    weight: "Normalized basket exposure weight (0-1 fraction) of this upstream asset within the dependent asset's reserves.",
    score: "Upstream asset Backing-pillar or effective score (0-100) entering the basket calculation, or null when unavailable.",
    collateralParentScore: "Premium-free whole-card Safety Score (0-100) of the upstream collateral parent, distinct from Backing-only `score`.",
    boundedUnknown: "True when missing upstream evidence was priced using a policy bounded-uncertainty score rather than omitted.",
    dependencyType: "Structural dependency classification (`wrapper`, `mechanism`, or `collateral`).",
    wrapperForm: "Always null on basket dependencies (wrapper form applies only to serial wrapper dependencies).",
    provenance: "Source, evidence date, and optional custodian/intermediary provenance backing this basket dependency edge.",
  },

  Shared_coinCount_eventCount_incidentCount_hc516ee517fef: {
    trainingWindow: "Empirical historical depeg training interval (`start` and `end` in Unix seconds UTC) used by DDR.",
    start: "Inclusive start timestamp in Unix seconds (UTC) of the DDR historical training window.",
    end: "Inclusive end timestamp in Unix seconds (UTC) of the DDR historical training window.",
    eventCount: "Number of raw historical depeg event rows ingested inside `trainingWindow`.",
    incidentCount: "Number of merged historical depeg incidents formed from `eventCount` for DDR calibration.",
    coinCount: "Number of distinct stablecoins represented in the DDR historical training corpus.",
    quarantinedCoins: "Count of stablecoins excluded from DDR training due to data-quality quarantine.",
    trainingRowsTruncated: "True when the database query hit its row cap and truncated historical DDR training rows.",
  },

  Shared_Union_h8ead548ff953: {
    semantics: "Fixed counting-semantics discriminator (`open-question-v1`) governing this open-evidence summary.",
    totals: "Publication-wide question and obligation counts partitioned across `open`, `issuer`, and `documentation` buckets.",
    owners: "Headline `open`-bucket question and obligation counts broken down by evidence responsibility owner (and `mixed`).",
    reasons: "Unique reason-code breakdown sorted by `bucket` and `code`, counting affected questions and obligations.",
    documentation: "Inventory of documentation-classified open questions, datums, facts, and per-reason datum counts.",
    issuer: "Summary of issuer-nondisclosure (`C`) questions, affected asset count, and oldest/newest review timestamps.",
    byCard: "Sorted per-card open-evidence and documentation obligation tallies; omitted cards carry zero obligations.",
  },

  Shared_capacityEvidenceQuality_feeEvidenceQuality_holderCohortBreadth_hadc9405f732e: {
    capacityEvidenceQuality: "Sub-score (0-100) rating reliability and directness of the redemption capacity evidence.",
    feeEvidenceQuality: "Sub-score (0-100) rating precision and verification quality of the redemption fee evidence.",
    routeStatusFreshness: "Sub-score (0-100) rating recency of the operational route-status verification.",
    holderCohortBreadth: "Sub-score (0-100) rating how broadly token holders qualify for the primary redemption rail.",
    sourceQuality: "Sub-score (0-100) rating authority and verifiability of the redemption documentation and telemetry sources.",
    reviewedDocAgeDays: "Age in days since primary redemption documentation was last reviewed, or null when unreviewed.",
    reasons: "Human-readable diagnostic notes explaining confidence deductions or caveats in this redemption model.",
  },

  Shared_detail_id_label_h991dcd02f657: {
    id: "Unique identifier of this evaluated forward-look outcome record.",
    triggerId: "Identifier of the prior digest `nextTriggers` entry whose condition was evaluated.",
    label: "Concise reader-facing title summarizing the monitored condition or threshold.",
    metric: "Monitored Pharos metric (`depeg-bps`, `supply-1d-usd`, `supply-7d-usd`, `bank-run-gauge`, `dews-band`, `psi-score`, `yield-apy`, or `liquidity-score`).",
    status: "Evaluation outcome of the trigger (`hit`, `missed`, `pending`, `expired`, or `unavailable`).",
    detail: "Plain-language summary of observed readings explaining the trigger evaluation outcome.",
    sourceDate: "UTC calendar date (`YYYY-MM-DD`) of the prior edition that originally published the trigger, or null.",
  },

  Shared_freezeExposure_freezeLookthrough_governance_h8e7743c296ce: {
    transfer: "Token transfer restriction posture (`permissionless`, `restrictable`, `permissioned`, or `unknown`).",
    freezeExposure: "Balance-freeze exposure classification (`none-known`, `upstream`, `direct`, `possible`, or `unknown`).",
    primaryExit: "Primary redemption access posture (`permissionless`, `eligibility-gated`, `issuer-discretionary`, `none`, `undisclosed`, or `unknown`).",
    governance: "Protocol governance posture (`immutable`, `distributed`, `concentrated`, `single-entity`, or `unknown`).",
    unknownFields: "Sorted list of access-posture dimensions (`transfer`, `freezeExposure`, `primaryExit`, `governance`) currently equal to `unknown`.",
    signals: "Unique sorted machine-readable signal identifiers summarizing observed access and freeze controls.",
    reasons: "Unique structured V9 public reason records substantiating the asset's access-posture classifications.",
    freezeLookthrough: "Optional diagnostic lookthrough quantifying upstream reserve freeze reach across holdings, or null.",
  },

  Shared_array_h17a0332731d0: {
    upstreamLabel: "Human-readable name of the upstream reserve or dependency entity from the source disclosure.",
    upstreamAssetId: "Canonical Pharos stablecoin ID of the upstream asset, or null when `identityVerified` is false or untracked.",
    share: "Exposed reserve share (0-1 fraction) attributable to this upstream entity, or null when unquantified.",
    reason: "Explanation of why this upstream dependency is unmapped, partially verified, or excluded from scoring.",
    sourceAsOf: "Date or timestamp string indicating when the underlying dependency disclosure was reported, or null.",
    identityVerified: "True when the upstream entity was conclusively matched to a canonical tracked Pharos asset ID.",
  },

  Shared_burnCompleteness_completeness_mintCompleteness_hdf47f3a67893: {
    completeness: "Overall mint/burn event classification completeness for this window (`complete`, `partial`, or `unknown`).",
    mintCompleteness: "Classification completeness for mint events in this window (`complete`, `partial`, or `unknown`).",
    burnCompleteness: "Classification completeness for burn events in this window (`complete`, `partial`, or `unknown`).",
    unresolvedMintEventCount: "Count of observed mint events in recorded hours whose economic flow classification remained unresolved.",
    unresolvedBurnEventCount: "Count of observed burn events in recorded hours whose economic flow classification remained unresolved.",
    unavailableReason: "Cause of withheld classified flow metrics (`classification-unresolved` or `classification-unknown`), or null when complete.",
  },

  Shared_documentation_factPathPrefixes_facts_h13d6f45a43a2: {
    semantics: "Fixed evidence-accounting discriminator (`limiting-fact-cause-v2`) governing this responsibility trace.",
    totalFactCount: "Total count of causal evidence-fact tuples present in `facts`.",
    facts: "Compact 7-element causal fact tuples recording reason code, path, source gap, owner, criticality, cause, and gap refs.",
    factPathPrefixes: "Optional interned string prefix table referenced by numeric index from compact paths inside `facts`.",
    summaries: "Per-responsibility summary rows in canonical owner order reconciling fact, critical, and documentation counts.",
    documentation: "Optional additive T2 summary isolating documentation-classified non-critical facts and reason counts.",
  },

  Shared_array_h446e52b5f828: {
    code: "Canonical Safety Score V9 reason code naming the gap, exclusion, or condition causing `NR` or withhold.",
    message: "Human-readable explanation of the condition that prevented full rating of the asset.",
    field: "Exact input or card field path implicated by this `NR` reason, or null when asset-wide.",
    origin: "Whether the blocking condition originated on this `asset` directly or propagated from an `upstream` dependency.",
    causes: "V9 evidence cause codes (`C` issuer nondisclosure, `U` unresearched, or `D` measured adverse) behind this reason.",
  },

  Shared_basis_current_dayAgo_hbbe2077355cf: {
    basis: "Fixed quantity-basis marker (`native-quantity`) indicating supply deltas were computed in native token units.",
    current: "Latest native-unit circulating supply checkpoint (`quantity` and Unix-second UTC `observedAt`).",
    weekAgo: "Prior-week native-unit circulating supply checkpoint (`quantity` and Unix-second UTC `observedAt`).",
    dayAgo: "Optional prior-day native-unit circulating supply checkpoint (`quantity` and Unix-second UTC `observedAt`).",
    valuationObservedAt: "Unix-second (UTC) observation timestamp of `valuationPriceUsd` used to value native supply deltas.",
  },

  Shared_burnCompleteness_completeness_mintCompleteness_h55af73ca7b96: {
    completeness: "Overall USD valuation completeness for this flow window (`complete`, `partial`, or `unknown`).",
    mintCompleteness: "USD valuation completeness for counted mint events (`complete`, `partial`, or `unknown`).",
    burnCompleteness: "USD valuation completeness for counted effective burn events (`complete`, `partial`, or `unknown`).",
    unpricedMintEventCount: "Count of mint events lacking a USD valuation in hours with recorded coverage (lower bound if `unknown`).",
    unpricedBurnEventCount: "Count of effective burn events lacking a USD valuation in hours with recorded coverage.",
  },

  Shared_detail_id_label_h5692aceab480: {
    id: "Stable identifier for this daily digest risk-tape metric slot.",
    label: "Concise display label naming the headline risk or market metric on the risk tape.",
    value: "Formatted metric reading shown on the digest risk tape (e.g. score, percentage, or USD figure).",
    tone: "Visual severity tone for the risk-tape item (`critical`, `warning`, `neutral`, or `positive`).",
    detail: "Optional short context string clarifying the delta, threshold, or caveat behind `value`.",
  },

  Shared_binding_kind_limit_h8ce32fb62f02: {
    kind: "Specific Safety Score V9 cap rule identifier (e.g. active-depeg severity or wrapper parent cap).",
    limit: "Maximum Safety Score ceiling (0-100) imposed by this cap rule.",
    source: "Policy source category that triggered the cap (`active-depeg`, `parent`, `track-record`, `realized-holder-loss`, or `speculative-credit`).",
    reason: "Human-readable explanation describing why this score cap applies to the asset.",
    binding: "True when this cap actively constrained the asset's published Safety Score.",
  },

  Shared_basket_cycleBlocked_reasonCodes_hbb1a06955ef8: {
    serial: "Sorted serial/wrapper upstream dependencies whose scores directly cap or transmit into this asset.",
    basket: "Sorted reserve-basket upstream dependencies weighted by reserve exposure share.",
    roles: "Optional sorted economic-role dependency edges targeting specific pillars (`exit` or `control`).",
    cycleBlocked: "True when a circular dependency graph cycle blocked score propagation for this asset.",
    reasonCodes: "Unique sorted Safety Score V9 reason codes generated while resolving this asset's dependencies.",
  },

  Shared_array_hc49ee061edea: {
    code: "Canonical Safety Score V9 reason code grouped in the publication-level open-evidence summary.",
    bucket: "Disjoint open-evidence bucket (`documentation`, `issuer`, or `open`) counted by this reason row.",
    questions: "Count of unique open-evidence questions in `bucket` attributed to this reason `code`.",
    obligations: "Count of distinct evidence obligations in `bucket` attributed to this reason `code`.",
  },

  Shared_candidateId_factSetDigest_resultDigest_h618451346663: {
    candidateId: "Identifier of the Safety Score V9 publication candidate promoted into this accepted snapshot.",
    factSetDigest: "Lowercase 64-character SHA-256 hex digest of the compiled V9 input fact set.",
    resultDigest: "Lowercase 64-character SHA-256 hex digest of the deterministic V9 evaluation result payload.",
    sourceGenerations: "Map of upstream producer lane names (e.g. `dex`, `reserves`, `peg`) to consumed generation IDs.",
  },

  Shared_endpoint_evidenceId_maximumCompletionSec_h66497ddcd863: {
    endpoint: "Settlement destination or final payout rail identifier certified by the execution certificate.",
    maximumCompletionSec: "Proven upper bound on settlement completion latency in non-negative integer seconds, or null if unproven.",
    evidenceId: "Identifier of the reviewed evidence record establishing the settlement endpoint and completion bound.",
    scope: "Optional marker (`executed-input-only`) clarifying that settlement certification covers only executed input.",
  },

  Shared_delta_kind_scoreAfter_h16b9812fdaac: {
    kind: "Pillar adjustment stage (`unresolved-deployment-share`, `operational-resilience-credit`, or `dependency-limit`).",
    scoreBefore: "Pillar score (0-100) immediately before applying this adjustment stage.",
    scoreAfter: "Pillar score (0-100) immediately after applying this adjustment stage.",
    delta: "Signed score change in points (-100 to +100) equal to `scoreAfter - scoreBefore`.",
  },

  Shared_assets_newestReviewedAtSec_oldestReviewedAtSec_h0fe46b3b76d2: {
    questions: "Total count of issuer-nondisclosure (`C`) questions across the Safety Score V9 publication.",
    assets: "Count of distinct tracked assets carrying at least one issuer-nondisclosure (`C`) question.",
    oldestReviewedAtSec: "Earliest Unix-second (UTC) issuer-nondisclosure review timestamp across the publication, or null if none.",
    newestReviewedAtSec: "Latest Unix-second (UTC) issuer-nondisclosure review timestamp across the publication, or null if none.",
  },

  Shared_blockHash_blockNumber_blockTimestamp_hf084ffc817e8: {
    blockHash: "32-byte hex EVM block hash (`0x` + 64 hex) pinning the AMM execution state capture.",
    blockTimestamp: "Unix-second (UTC) timestamp of the pinned EVM block for the AMM execution capture.",
    inputReference: "Pinned USD reference price, source ID, and observation timestamp for the swapped input asset.",
    outputReference: "Pinned USD reference price, source ID, and observation timestamp for the received output asset.",
  },

  Shared_knownAmountUsd_totalEvents_unavailableAmountEvents_h306e9b20327b: {
    totalEvents: "Total unsuppressed on-chain blacklist or freeze events recorded during the closed UTC day.",
    knownAmountUsd: "Aggregate USD value across `valuedEvents`, or null when no event amount could be priced.",
    valuedEvents: "Count of blacklist events on the UTC day whose affected token amount was priced in USD.",
    unavailableAmountEvents: "Count of blacklist events on the UTC day whose USD amount was unavailable rather than zero.",
  },

  Shared_Union_h9bb2302f5554: {
    agrees: "True when the TVL-weighted DEX reference price agrees with the primary price within tolerance.",
    sourcePools: "Number of admitted DEX liquidity pools contributing to the DEX price cross-check.",
    sourceTvl: "Total TVL in USD across the DEX pools contributing to the DEX price cross-check.",
  },

  Shared_Union_hf48270966ae9: {
    routeKey: "Canonical key identifying the secondary independent exit route granting the diversification bonus.",
    routeLabel: "Human-readable label of the secondary independent exit route granting the diversification bonus.",
    bonus: "Additive Exit Capacity pillar score bonus (0-100 points) credited for independent route diversification.",
  },

  Shared_array_ha8b508f7e310: {
    code: "Machine-readable warning code identifying a yield rankings degradation or coverage caveat.",
    message: "Human-readable explanation of the active yield rankings warning.",
    reasons: "Optional list of granular sub-reason codes detailing the underlying causes of the warning.",
  },

  Shared_assetId_capIndices_deploymentAdjustmentIndices_h6ba6cd5ae176: {
    assetId: "Canonical Pharos ID of the common-mode group member whose card carries these priced effects.",
    capIndices: "Unique sorted zero-based indices into the member card's `caps` array linked to this common-mode group.",
    deploymentAdjustmentIndices: "Unique sorted zero-based indices into the member card's `scoreTrace.deploymentRisk.adjustments` array.",
  },

  Shared_cutoffAt_generationId_schemaVersion_h0722d21da37b: {
    generationId: "Opaque identifier of the yield publication generation served by this response, or null when unavailable.",
    cutoffAt: "Unix-second (UTC) ingestion cutoff timestamp bounding observations admitted to this generation, or null.",
    status: "Publication lifecycle state of the yield generation (`staged`, `published`, or `failed`), or null.",
  },

  Shared_hash_number_timestamp_hac98a664d8fc: {
    number: "Non-negative integer on-chain block height at which the exit execution attempt was simulated.",
    hash: "Block hash string identifying the exact pinned chain block for the execution attempt.",
    timestamp: "Unix-second (UTC) block timestamp of the pinned block for the execution attempt.",
  },

  Shared_pegAdjustedScore_qualityScore_score_h266836dec030: {
    qualityScore: "Fixed compatibility mapping (`weighted-pillar-mean`) documenting the legacy `qualityScore` card alias.",
    pegAdjustedScore: "Fixed compatibility mapping (`post-deployment-pre-cap-score`) documenting the legacy `pegAdjustedScore` alias.",
    score: "Fixed compatibility mapping (`post-cap-public-score`) documenting the legacy top-level `score` card field.",
  },

  Shared_aggregationDisposition_pricedUnknown_score_h017c58cf9f19: {
    score: "Projected Safety Score V9 pillar score (0-100), or null when excluded or unavailable.",
    aggregationDisposition: "Pillar aggregation disposition (`included`, `excluded-a-b`, or `unavailable`); omitted defaults to `included`.",
    pricedUnknown: "Present when an excluded/unavailable pillar entered aggregation at a policy bounded-uncertainty score.",
  },

  Shared_firstInSessionObservedAtSec_preCloseUsdPerUnit_sessionOpenedAtSec_hd4791e4e63b7: {
    source: "FX reference provider supplying the session-open repricing quote (matches the parent observation provider).",
    preCloseUsdPerUnit: "Last USD-per-unit reference rate observed prior to market close before the new session opened, or null.",
    firstInSessionObservedAtSec: "Unix-second (UTC) timestamp of the first FX observation recorded after `sessionOpenedAtSec`.",
  },

  Shared_ageSeconds_freshBudgetSec_generationId_h6ae1f23b08de: {
    generationId: "Accepted generation identifier of this upstream dependency snapshot, or null when unversioned or unavailable.",
    status: "Independent freshness verdict of this dependency (`fresh`, `degraded`, `stale`, or `unavailable`).",
    reason: "Machine-readable cause explaining a non-fresh or unavailable dependency status, or null when fresh.",
  },

  Shared_array_hde4806adb970: {
    reason: "Documentation-class reason code (`no-scoring-path`, `unknown-scores-as-no-credit`, `unscored-diagnostic`, `coverage-label`, `immaterial-deployment`, or `reserve-dust`).",
    datums: "Count of documentation-classified evidence datums carrying this exact reason code.",
  },

  Shared_backing_control_exit_h27ac35653406: {
    backing: "Compact Backing pillar score, aggregation disposition, and optional priced-unknown metadata.",
    exit: "Compact Exit Capacity pillar score, aggregation disposition, and optional priced-unknown metadata.",
    control: "Compact Control pillar score, aggregation disposition, and optional priced-unknown metadata.",
  },

  Shared_cause_score_h2821952fca6f: {
    cause: "Evidence cause code (`C` issuer nondisclosure or `U` unresearched) governing this priced-unknown pillar.",
    score: "Policy bounded-uncertainty score (0-100) substituted for the unknown pillar during composite aggregation.",
  },

  Shared_dexMaxAgeSec_dexObservedAtSec_h790610d4ea43: {
    dexMaxAgeSec: "Maximum permitted DEX observation age in non-negative integer seconds for Exit pillar freshness.",
    dexObservedAtSec: "Per-card DEX observation timestamps in Unix seconds (UTC) aligned by index to `cards`; null when unobserved.",
  },

  Shared_kind_valueUsd_h4321600c0358: {
    kind: "Direction of the proven one-sided net-flow bound (`lower` for net >= `valueUsd`, `upper` for net <= `valueUsd`).",
    valueUsd: "Signed USD boundary value proving a lower or upper bound on a withheld partially valued net flow.",
  },

  Shared_rootIds_selection_h5eff13182f0c: {
    rootIds: "Canonical Pharos IDs (up to 15) of root stablecoins selected for systemic contagion stress scenarios.",
    selection: "Identifier or rule label describing how `rootIds` were selected for this scenario cohort.",
  },

  Shared_acceptedPublicationGenerationId_ageSec_budgetSec_h8c961a1db9c0: {
    status: "Scenario artifact freshness verdict (`current`, `earlier-generation`, `stale`, or `unavailable`).",
    reason: "Machine-readable explanation when `status` is not `current`, or null when `status` is `current`.",
  },

  Shared_compositionAsOfSec_maxAgeSec_h662b7492aabf: {
    compositionAsOfSec: "Unix-second (UTC) as-of timestamp of the reserve composition rejected for exceeding `maxAgeSec`.",
  },

  Shared_baseInputGenerationId_evaluationBuildDigest_evaluatorCommitSha_ha6ad6aed4b71: {
    model: "Safety Score model discriminator (`v9`) identifying an active V9 publication identity.",
  },

  Shared_unsupportedReasons_h5dcef4561628: {
    unsupportedReasons: "Map of machine-readable capability-gate rejection reason codes to counts of unsupported DEX pools.",
  },
};
