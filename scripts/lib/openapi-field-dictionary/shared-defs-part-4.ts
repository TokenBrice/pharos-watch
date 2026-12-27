/**
 * OpenAPI field descriptions for SharedComponents.$defs — Shard 4/4.
 *
 * All descriptions are source-grounded in `shared/types/*.ts` and adhere to ADR-28 null
 * semantics, explicit units/clocks, and 12..280 character hygiene ending with a period.
 */

export const SHARED_DEFS_PATH_PART_4: Record<string, string> = {
  // Shared_diagnostics_governance_process_hb095121d0580 — disambiguate governance vs process fields
  "SharedComponents.$defs.Shared_diagnostics_governance_process_hb095121d0580.governance.coverage":
    "Issuance governance proof coverage (`complete` when all governance gates reconcile, or `incomplete`).",
  "SharedComponents.$defs.Shared_diagnostics_governance_process_hb095121d0580.governance.diagnosticCount":
    "Total count of issuance governance diagnostics attached to the governance proof summary.",
  "SharedComponents.$defs.Shared_diagnostics_governance_process_hb095121d0580.process.coverage":
    "Overall affirmative operational-flow issuance process coverage (`complete` or `incomplete`).",
  "SharedComponents.$defs.Shared_diagnostics_governance_process_hb095121d0580.process.diagnosticCount":
    "Total count of operational-flow diagnostics attached to the issuance process summary.",

  // Shared_duration_relatedContext_resolution_h3134374940e7 — disambiguate frozen top-level vs sourceRow fields
  "SharedComponents.$defs.Shared_duration_relatedContext_resolution_h3134374940e7.resolution":
    "Sealed Stage 1 DDR mechanistic resolution outlook (tier, kill/anchor factors, and missing-input reasons).",
  "SharedComponents.$defs.Shared_duration_relatedContext_resolution_h3134374940e7.duration":
    "Sealed Stage 2 DDR duration forecast anchored to wall-clock target timestamps from the lock point.",
  "SharedComponents.$defs.Shared_duration_relatedContext_resolution_h3134374940e7.relatedContext":
    "Sealed market, DEWS, liquidity, Safety Score, and supply context captured at prediction lock.",
  "SharedComponents.$defs.Shared_duration_relatedContext_resolution_h3134374940e7.sourceRow.status":
    "Registry lifecycle status (`active` or `frozen`) of the stablecoin at capture time, or null when unavailable.",
  "SharedComponents.$defs.Shared_duration_relatedContext_resolution_h3134374940e7.sourceRow.resolution":
    "Stage 1 DDR mechanistic resolution verdict recorded on the underlying source row before freezing.",
  "SharedComponents.$defs.Shared_duration_relatedContext_resolution_h3134374940e7.sourceRow.duration":
    "Unanchored Stage 2 DDR empirical landmark duration estimate recorded on the underlying source row.",
  "SharedComponents.$defs.Shared_duration_relatedContext_resolution_h3134374940e7.sourceRow.relatedContext":
    "Sealed related market, DEWS, liquidity, safety, and supply context embedded on the underlying source row.",
  "SharedComponents.$defs.Shared_duration_relatedContext_resolution_h3134374940e7.sourceRow.inputs.structural.status":
    "Stablecoin registry lifecycle status captured in the `ddr-inputs-v1` structural snapshot, or null when unavailable.",

  // Shared_assumptions_failures_id_hcd7a497dc224 — disambiguate assetId across shock, results, and failures
  "SharedComponents.$defs.Shared_assumptions_failures_id_hcd7a497dc224.shock.assetId":
    "Canonical Pharos stablecoin ID of the root asset receiving the hypothetical contagion shock.",
  "SharedComponents.$defs.Shared_assumptions_failures_id_hcd7a497dc224.results.assetId":
    "Canonical Pharos stablecoin ID of the root or downstream asset evaluated under this scenario.",
  "SharedComponents.$defs.Shared_assumptions_failures_id_hcd7a497dc224.failures.assetId":
    "Canonical Pharos stablecoin ID of the asset whose hypothetical scenario evaluation failed.",

  // Shared_Union_h1eef8e06025c — disambiguate top-level docs label/url vs sources[] label/url
  "SharedComponents.$defs.Shared_Union_h1eef8e06025c.label":
    "Human-readable title of the primary redemption documentation or backstop reference.",
  "SharedComponents.$defs.Shared_Union_h1eef8e06025c.url":
    "Primary HTTPS URL documenting the redemption route terms, access rules, or capacity.",
  "SharedComponents.$defs.Shared_Union_h1eef8e06025c.sources.label":
    "Human-readable citation label identifying an individual supporting redemption documentation source.",
  "SharedComponents.$defs.Shared_Union_h1eef8e06025c.sources.url":
    "HTTPS URL of an individual supporting redemption documentation source.",

  // Shared_genius_mica_h22ab465b3ead (`ComplianceRegimesEnvelopeSchema`) MiCA review freshness fields
  "SharedComponents.$defs.Shared_genius_mica_h22ab465b3ead.mica.cliffRemediationDate":
    "ISO date (`YYYY-MM-DD`) of the EU MiCA cliff-remediation baseline used to classify review freshness.",
  "SharedComponents.$defs.Shared_genius_mica_h22ab465b3ead.mica.latestReviewedAt":
    "Most recent ISO review date (`YYYY-MM-DD`) recorded across tracked EU MiCA compliance profiles, or null when undated.",
  "SharedComponents.$defs.Shared_genius_mica_h22ab465b3ead.mica.oldestReviewedAt":
    "Oldest ISO review date (`YYYY-MM-DD`) recorded across tracked EU MiCA compliance profiles, or null when undated.",
  "SharedComponents.$defs.Shared_genius_mica_h22ab465b3ead.mica.datedRows":
    "Count of tracked EU MiCA compliance profiles carrying an explicit `reviewedAt` ISO date.",
  "SharedComponents.$defs.Shared_genius_mica_h22ab465b3ead.mica.undatedRows":
    "Count of tracked EU MiCA compliance profiles currently lacking a `reviewedAt` ISO date.",
};

export const SHARED_DEFS_PART_4: Record<string, Record<string, string>> = {
  // 1. SafetyScoreV9IssuanceSummarySchema (54 unique fields + 4 path overrides = 58)
  Shared_diagnostics_governance_process_hb095121d0580: {
    governance:
      "Issuance governance proof summary covering governor authority, decision rules, voting control, and diagnostics.",
    governorAuthorityKey:
      "Canonical authority key identifying the governing contract or multisig over issuance controls.",
    decisionRule:
      "Governance decision rule governing issuance changes (`affirmative-vote` or `minority-veto`).",
    minUnavoidableDelaySec:
      "Minimum unavoidable public execution delay in seconds on governance-approved issuance, or null when unestablished.",
    votingPower:
      "Governance voting-power snapshot mechanism (`holding-period-weighted`, `lock-escrowed`, `past-block-checkpoint`, `live-balance`, or `unknown`).",
    vetoQuorumBps:
      "Minority-veto quorum threshold in basis points (1-10000), or null when `decisionRule` is `affirmative-vote`.",
    vetoOverride:
      "Override condition that can bypass a minority veto (`none`, `symmetric-vote-destruction`, `insolvency-gated-restructure`, `unknown`), or null.",
    enumerable:
      "True when all governance issuance paths and controllers are exhaustively enumerable from verified state.",
    votingControl:
      "Compact voting-control concentration, census reconciliation, and privilege summary for governance qualification.",
    incompleteReasonCount:
      "Total count of incomplete-coverage reasons recorded against the issuance governance proof.",
    nonGovernorUnboundedPathCount:
      "Count of unbounded issuance paths reachable outside the reviewed governor authority.",
    incompleteReasonCounts:
      "Per-code frequency breakdown of governance incomplete-coverage reasons summing to `incompleteReasonCount`.",
    process:
      "Affirmative operational-flow issuance process summary covering member census, path classes, delays, and reward bounds.",
    kind:
      "Issuance process classification literal (`affirmative-operational-flow`).",
    authorityCoverage:
      "Coverage verdict (`complete` or `incomplete`) for the authority census of operational issuance controllers.",
    executionCoverage:
      "Coverage verdict (`complete` or `incomplete`) for execution-scope proofs across operational issuance paths.",
    economicReachClosed:
      "True when economic reach across all operational issuance targets and recipients is proven closed.",
    inventoryComplete:
      "True when the inventory of operational issuance contracts and members is complete.",
    memberCount:
      "Total count of contracts or roles in the operational issuance member census.",
    matchedMemberCount:
      "Count of operational issuance census members matched to verified runtime implementations and states.",
    unknownMemberCount:
      "Count of operational issuance census members whose identity or runtime state remains unknown.",
    discretionaryPathCount:
      "Count of discretionary governance-controlled issuance paths in the process inventory.",
    operationalPathCount:
      "Total count of operational issuance paths (sum of formula, keeper-initial, keeper-recurring, and other operational paths).",
    formulaPathCount:
      "Count of deterministic formula-driven operational issuance paths (e.g. bounded interest accrual).",
    keeperInitialPathCount:
      "Count of one-time or initial keeper-triggered operational issuance paths.",
    keeperRecurringPathCount:
      "Count of recurring keeper-triggered operational issuance paths.",
    fundedKeeperRecurringPathCount:
      "Count of recurring keeper operational paths with nonzero reward funding.",
    otherOperationalPathCount:
      "Count of classified operational issuance paths outside formula and keeper categories.",
    envelopeTransitionPathCount:
      "Count of paths capable of raising or transitioning operational issuance envelopes.",
    minDiscretionaryPublicDelaySec:
      "Minimum public delay in seconds before a discretionary issuance path can execute, or null when unestablished.",
    minEnvelopeRaisePublicDelaySec:
      "Minimum public delay in seconds before an envelope-raise path can execute, or null when absent or unestablished.",
    minOperationalExerciseDelaySec:
      "Minimum delay in seconds before an operational issuance path can be exercised, or null when unestablished.",
    formulaQualified:
      "True when all formula-driven issuance paths satisfy V9 qualification and rate-bound screens.",
    keeperQualified:
      "True when all keeper-driven issuance paths satisfy V9 qualification and reward-bound screens.",
    otherClassesQualified:
      "True when all remaining classified operational issuance paths satisfy V9 qualification rules.",
    maxAnnualInterestGrowthPpm:
      "Maximum annual interest-driven supply growth in parts per million (1,000,000 = 100%), or null when unavailable.",
    maxKeeperProportionalRewardPpm:
      "Maximum proportional keeper reward per execution in parts per million, or null when unavailable.",
    maxKeeperFixedRewardSupplyPpm:
      "Maximum fixed keeper reward expressed in parts per million of native supply, or null when unavailable.",
    minKeeperRecurringIntervalSec:
      "Minimum interval in seconds between funded recurring keeper executions, or null when no funded recurring path exists.",
    maxKeeperRepeatRewardSupplyPpmPer86400Sec:
      "Upper bound on repeated keeper rewards per 86,400 seconds in parts per million of native supply, or null when unavailable.",
    keeperSupplyScreenBasis:
      "Exact native-unit supply and raw reward numerators underlying keeper supply-screen ppm ratios, or null when unavailable.",
    expiresAtSec:
      "Unix-second (UTC) expiration timestamp of the reviewed issuance process proof, or null when unclocked.",
    nonGovernorDiscretionaryPathCount:
      "Count of discretionary issuance paths executable by an authority other than the reviewed governor.",
    unclassifiedExpansionPathCount:
      "Count of supply-expansion paths not classified into a reviewed discretionary or operational category.",
    unknownRecipientPathCount:
      "Count of operational issuance paths whose token recipient set is not proven closed.",
    evidenceRefCount:
      "Total number of evidence references backing the operational issuance process proof.",
    diagnostics:
      "Grouped issuance governance and process diagnostics with unique control references and bounded exemplars.",
    code:
      "Machine-readable V10.05 issuance process diagnostic reason code (e.g. `authority-census-incomplete`, `review-expired`).",
    gate:
      "Issuance qualification gate identifier (`shared`, `D29`, `D30`, `D32`, `H0`, `H1`, `H2`, `H3`, or `H4`) where the diagnostic fired.",
    classId:
      "Identifier of the operational execution class associated with this diagnostic, or null when not class-scoped.",
    field:
      "Schema or proof field name targeted by this issuance diagnostic group.",
    count:
      "Total number of individual diagnostic instances collapsed into this diagnostic summary group.",
    controlRefs:
      "Complete deduplicated list of deployment control references affected by this diagnostic group.",
    exemplars:
      "Bounded sample (1-3 items) of concrete process diagnostic instances illustrating this group.",
  },

  // 2. DdrV2FrozenPayloadSchema (48 unique fields + 8 path overrides = 56)
  Shared_duration_relatedContext_resolution_h3134374940e7: {
    sourceRow:
      "Underlying unanchored DDR assessment row captured at the moment the prediction was sealed.",
    symbol:
      "Ticker symbol of the stablecoin experiencing the depeg incident.",
    name:
      "Human-readable display name of the stablecoin experiencing the depeg incident.",
    eventId:
      "Database event ID of the confirmed depeg incident assessed by this DDR row.",
    startedAt:
      "Unix-second (UTC) timestamp when the confirmed depeg incident opened.",
    direction:
      "Direction of the peg break relative to par (`above` or `below`).",
    suppressed:
      "True when Stage 2 duration estimates are withheld due to a terminal verdict or insufficient empirical support.",
    suppressedReason:
      "Machine-readable or human reason explaining why Stage 2 duration output was suppressed, or null when shown.",
    stratum:
      "Human-readable empirical survival-model stratum label used (e.g. `below · severe · USD`), or null when suppressed.",
    medianSec:
      "Empirical median time-to-repeg in seconds for comparable historical incidents, or null when suppressed or unestimable.",
    iqrSec:
      "Two-element `[p15, p85]` typical recovery duration band in seconds (legacy field name retained), or null when unavailable.",
    ageStatus:
      "Incident duration maturity band (`ordinary`, `extended`, `chronic_tail`, or `data_issue`), or null when unavailable.",
    horizons:
      "Per-horizon (`6h`, `24h`, `7d`, `30d`) empirical resolution probability cells and comparable support counts.",
    estimand:
      "Survival estimand definition (`cumulative_incidence` in DDRv5+, or legacy `conditional_recovery`).",
    unresolvedShare30d:
      "Estimated fraction (0-1) of comparable historical incidents still unresolved or terminal after 30 days, or null.",
    inputs:
      "DDRv5 raw decision-input snapshot (`ddr-inputs-v1`) recording exact rubric inputs for historical replay.",
    version:
      "Schema version tag (`ddr-inputs-v1`) of the sealed DDR decision-input snapshot.",
    breakDepthBps:
      "Observed peg break depth in basis points (100 bps = 1%) fed into the DDR resolution rubric.",
    circulatingUsd:
      "Circulating stablecoin supply in USD at assessment time, or null when supply was unavailable (never zero).",
    supply:
      "Supply-dynamics input block capturing coverage, 7d/30d supply changes, and abnormal mint-surge detection.",
    covered:
      "True when supply-change history was available to evaluate supply-weaponization signals.",
    change7dPct:
      "Trailing 7-day circulating supply percentage change in percentage points, or null when unavailable.",
    change30dPct:
      "Trailing 30-day circulating supply percentage change in percentage points, or null when unavailable.",
    mintSurge:
      "True when abnormal mint expansion occurred into the peg break, or null when supply coverage was unavailable.",
    mintSurgeCoverage:
      "Data lane used to evaluate `mintSurge` (`mint-burn-hourly`, `supply-history-proxy`, or `unavailable`), or null.",
    exit:
      "Exit-liquidity and bank-run input block combining DEX TVL changes, redemption capacity, and V9 exit diagnostics.",
    tvlChange7dPct:
      "Trailing 7-day DEX pool TVL change in percentage points, or null when unavailable.",
    tvlChangeSinceOnsetPct:
      "DEX pool TVL change in percentage points measured since depeg onset, or null when unavailable.",
    redemptionCapacityRatio:
      "Ratio (0-1+) of modeled primary redemption capacity to circulating supply, or null when unavailable.",
    redemptionRouteFamily:
      "Primary redemption route family string read by the DDR rubric, or null when unavailable.",
    bankRun:
      "True when mint-burn flow telemetry signaled active bank-run redemption pressure, or null when unavailable.",
    v9ReasonCodes:
      "Safety Score V9 exit-related reason codes present at assessment time, or null when V9 inputs were unavailable.",
    v9StressRequestUsd:
      "Safety Score V9 exit stress-test notional in USD used to evaluate exit completion, or null when unavailable.",
    v9ExecutableUsd:
      "Executable exit volume in USD reported by Safety Score V9 at `v9StressRequestUsd`, or null when unavailable.",
    v9CompletionRatio:
      "Fraction (0-1) of `v9StressRequestUsd` executable within the V9 cost bound, or null when unavailable.",
    blacklistSurge:
      "True when anomalous on-chain freeze or blacklist activity coincided with the depeg, or null when unmonitored.",
    structural:
      "Structural stablecoin risk attributes (mechanism, authority, reserves, wind-down) read by the DDR rubric.",
    mechanismArchetype:
      "Registry peg-mechanism archetype classification read by the DDR rubric, or null when unclassified.",
    authorityPosture:
      "Mint-authority centralization and control posture summary, or null when unreviewed.",
    mintPath:
      "Primary token minting path classification read by the DDR rubric, or null when unreviewed.",
    mintAuthorityScoreBand:
      "Qualitative mint-authority risk score band read by the DDR rubric, or null when unavailable.",
    collateralQuality:
      "Curated reserve collateral-quality classification from the registry, or null when unavailable.",
    custodyModel:
      "Curated reserve custody-model classification from the registry, or null when unavailable.",
    canBeBlacklisted:
      "Whether holder balances can be frozen (`true`, `false`, `possible`, or `inherited`), or null when unknown.",
    dependencyImpaired:
      "True when a critical upstream stablecoin or collateral dependency was actively impaired, or null when unknown.",
    veryHighReservePct:
      "Percentage (0-100) of reserves classified in the `very-high` risk tier, or null when reserve breakdown is unavailable.",
    highOrWorseReservePct:
      "Percentage (0-100) of reserves classified in `high` or `very-high` risk tiers, or null when unavailable.",
    windDownAnnouncedAt:
      "ISO date (`YYYY-MM-DD`) when an official protocol or issuer wind-down was announced, or null when none.",
  },

  // 3. DependencyScenarioArtifactSchema.scenarios[] (27 unique fields + 3 path overrides = 32 total occurrences)
  Shared_assumptions_failures_id_hcd7a497dc224: {
    id:
      "Unique scenario identifier within the precomputed dependency contagion artifact.",
    rootId:
      "Canonical Pharos stablecoin ID of the cohort root asset shocked in this scenario.",
    shock:
      "Hypothetical contagion shock applied to `rootId` (`score-limit`, `depeg`, or `mint-control-compromise`).",
    kind:
      "Contagion shock discriminator (`score-limit`, `depeg`, or `mint-control-compromise`).",
    dimension:
      "Score dimension capped by a `score-limit` shock (`final` overall score or `backing` pillar score).",
    limit:
      "Hypothetical upper score ceiling (0-100) imposed on `dimension` by a `score-limit` shock.",
    activeDepegBps:
      "Hypothetical active peg break magnitude in positive basis points applied by a `depeg` shock.",
    template:
      "Depeg shock duration template (`one-hour-history-and-exit-held` or `one-day-history-and-exit-held`) holding history and exit fixed.",
    assumptions:
      "Explicit list of human-readable modeling assumptions governing this hypothetical contagion scenario.",
    results:
      "Per-asset baseline versus modeled Safety Score outcomes for the root and all affected downstream stablecoins.",
    publishedScore:
      "Baseline published Safety Score V9 numeric value (0-100) before the shock, or null when unrated or pipeline-gap.",
    publishedGrade:
      "Baseline published Safety Score V9 letter grade (`A+` through `F`, or `NR`), or null on pipeline-gap.",
    publishedRatingStatus:
      "Baseline Safety Score V9 rating disposition (`rated`, `not-rated`, or `pipeline-gap`).",
    publishedPartialEvidence:
      "Baseline compact partial-evidence summary naming excluded pillars and causes, or null when fully evidenced.",
    publishedPillars:
      "Baseline compact Safety Score V9 backing, exit, and control pillar scores and dispositions.",
    modeledScore:
      "Hypothetical post-shock Safety Score V9 numeric value (0-100), or null when unrated or pipeline-gap.",
    modeledGrade:
      "Hypothetical post-shock Safety Score V9 letter grade (`A+` through `F`, or `NR`), or null on pipeline-gap.",
    modeledRatingStatus:
      "Hypothetical post-shock Safety Score V9 rating disposition (`rated`, `not-rated`, or `pipeline-gap`).",
    modeledPartialEvidence:
      "Post-shock compact partial-evidence summary naming excluded pillars and causes, or null when fully evidenced.",
    modeledPillars:
      "Post-shock compact Safety Score V9 backing, exit, and control pillar scores and dispositions.",
    deltaScore:
      "Signed score change (`modeledScore - publishedScore`, in -100..100), or null when either score is unavailable.",
    minHop:
      "Shortest directed dependency hop distance from `rootId` to this asset (`0` for root), or null when unreachable.",
    roles:
      "Dependency economic roles connecting this asset to the shocked root in the modeled propagation path.",
    failures:
      "Assets whose scenario re-evaluation failed rather than producing a modeled score.",
    code:
      "Machine-readable failure code explaining why this asset could not be evaluated under the scenario.",
  },

  // 4. SafetyScoreV9ExitBreakdownSchema.primaryRoute (29 properties)
  Shared_Union_h5e5a32408661: {
    key:
      "Stable route identifier key within the asset's Safety Score V9 Exit breakdown.",
    routeId:
      "Canonical typed route ID uniquely naming the evaluated DEX pool or redemption rail.",
    routeFamily:
      "V9 exit route family (`dex-amm`, `dex-orderbook`, `issuer-redemption`, `protocol-redemption`, or `eventual-redemption`).",
    lane:
      "Exit execution lane discriminator (`dex` or `redemption`).",
    label:
      "Human-readable display label describing this primary exit route.",
    feeEvidence:
      "Reviewed fee-disclosure gap marker (`undisclosed-reviewed` or `disclosed-unquantified`) when exact fee bps are absent.",
    score:
      "Reconciled primary exit route score (0-100) after confidence factor and caps, or null when excluded.",
    physicalToUsd:
      "Physical-commodity-to-USD settlement conversion trace for metal-backed redemption routes.",
    executionCertificate:
      "Public exact-request execution certificate proving simulated or orderbook-walked exit capacity and gates.",
    components:
      "Canonical six-component exit score breakdown (`access`, `settlement`, `executionCertainty`, `capacity`, `outputAssetQuality`, `cost`).",
    confidenceFactor:
      "Overall route confidence multiplier (0-1) equal to the minimum factor across `confidenceDimensions`.",
    confidenceDimensions:
      "Three-dimensional route confidence breakdown (`observation`, `model`, `capacityMethod`) with causal gaps.",
    capacityEvidenceTier:
      "Evidence strength tier for route capacity (`live-direct`, `live-queue-proxy`, `documented`, `heuristic`, or `unknown`).",
    rawSameNotionalCostBps:
      "Raw all-in exit execution cost in basis points at the requested stress notional, or null when unmeasured.",
    supportedComponentCeiling:
      "Weighted component score ceiling (0-100) prior to confidence scaling and caps, or null when excluded.",
    capsApplied:
      "Sorted unique list of V9 exit route cap identifiers applied to bound the primary route score.",
    capacity:
      "Observed or simulated stress-notional exit capacity snapshot for this primary route, or null when unavailable.",
    completionRatio:
      "Fraction (0-1) of `requestedNotionalUsd` executable through this route within `maxCostBps`.",
    executionCostBps:
      "Realized execution fee and slippage cost in basis points at the evaluated notional, or null when unavailable.",
    settlementDelaySec:
      "Expected or bounded settlement completion delay in seconds for this exit route.",
    capacityScoringHorizon:
      "Settlement horizon class (`immediate`, `daily`, `queued`, `eventual`, or `unknown`) governing capacity scoring.",
    chain:
      "Canonical Pharos chain ID hosting this exit route, or null for off-chain or chain-agnostic rails.",
    protocol:
      "Protocol or venue identifier executing this exit route, or null when inapplicable or off-chain.",
    poolId:
      "Pool or contract identifier on `chain` for DEX exit routes, or null for non-pool routes.",
    payoutAssets:
      "List of assets delivered upon exiting through this route, or null when unresolved or unenumerated.",
    inputCapacityUsd:
      "Measured gross input capacity in USD available at the route before output valuation.",
    testedNotionalUsd:
      "Exact positive trade notional in USD probed by the execution adapter or simulator.",
    costEvidence:
      "Precision class of `executionCostBps` (`measured` exact quote cost or `upper-bound` request limit).",
    evidenceKind:
      "Exit route evidence kind (e.g. `measured-executable-depth`, `live-reserve-state`, `documented-terms`).",
  },

  // 5. ReferenceAdmissionSchema (6 union-wide fields covering 4 branches × 6 = 24 occurrences)
  Shared_Union_hc283b4ed5428: {
    kind:
      "Peg reference source category (`fx`, `median`, `fallback`, or `none` when no reference was available).",
    source:
      "Upstream FX or commodity reference provider (e.g. `frankfurter`, `chainlink`, `peer-median`), or null when unavailable.",
    cadence:
      "Publication cadence of the peg reference (`intraday`, `business-daily`, or `calendar-daily`), or null when unavailable.",
    generation:
      "Opaque source generation identifier of the evaluated FX or peer-median reference cohort, or null when unavailable.",
    status:
      "Peg reference admission verdict (`admitted`, `held-closed-session`, `stale-reference`, or `unavailable`).",
    reason:
      "Machine-readable admission or withholding reason code corresponding to `status` (e.g. `live-reference`, `reference-market-closed`, `reference-over-budget`, `no-reference`).",
  },

  // 6. ActivePriceCoverageGapSchema[] (18 properties)
  Shared_array_he66b8248bc7b: {
    symbol:
      "Ticker symbol of the active stablecoin currently missing an admitted market price.",
    marketCapUsd:
      "Current circulating market capitalization in USD from this publication, or null when supply is unavailable.",
    lastKnownMarketCapUsd:
      "Most recent prior known market capitalization in USD retained across absent rows (never a current market cap), or null.",
    lastKnownMarketCapObservedAt:
      "Unix-second (UTC) observation timestamp of `lastKnownMarketCapUsd`, or null when unavailable.",
    lastKnownMarketCapSource:
      "Origin of `lastKnownMarketCapUsd` (`publication` or `supply_history`), or null when unavailable.",
    currentPrice:
      "Unadmitted or rejected candidate price in USD observed in the latest run, or null when no candidate existed.",
    currentSource:
      "Upstream pricing source of `currentPrice` in the latest run, or null when no candidate existed.",
    currentObservedAt:
      "Unix-second (UTC) observation timestamp of `currentPrice`, or null when unobserved.",
    currentConfidence:
      "Confidence tier of `currentPrice` in the latest run, or null when unpriced.",
    consecutiveMissingGenerations:
      "Positive count of consecutive publication generations missing an admitted price, or null when streak continuity is unknown.",
    streakUnavailableReason:
      "Machine-readable reason (`previous-coverage-read-failed` or `previous-coverage-malformed`) when `consecutiveMissingGenerations` is null, or null otherwise.",
    lastAcceptedPrice:
      "Most recent historically accepted market price in USD for this asset, or null if none is recorded.",
    lastAcceptedSource:
      "Pricing source behind `lastAcceptedPrice`, or null when no prior accepted price is recorded.",
    lastAcceptedObservedAt:
      "Unix-second (UTC) observation timestamp of `lastAcceptedPrice`, or null when unavailable.",
    rejectionReason:
      "Machine-readable reason explaining why this asset lacks an admitted live price in the current generation.",
    alertEligible:
      "True when this missing-price gap should trigger operator alerting (false when acknowledged or within a scheduled market closure).",
    acknowledgedGap:
      "Reviewed time-bounded gap acknowledgement suppressing alerts until expiry while preserving missing-price accounting, or null.",
    scheduledClosure:
      "Verified source market-hours closure calendar record suppressing escalation during scheduled closures, or null.",
  },

  // 7. PhysicalToUsdTraceSchema (17 properties)
  Shared_assumptions_branch_costBps_habcfe72f2d49: {
    endpoint:
      "Target fiat settlement endpoint currency (`USD`) for the modeled physical-commodity cash-out trace.",
    holderScope:
      "Holder eligibility class (`verified-customer`) assumed by the physical-commodity cash-out model.",
    branch:
      "Physical-to-USD realization pathway (`modelled-metal-sale` or `best-effort-issuer-cash-out`).",
    lots:
      "Integer number of discrete physical delivery lots (e.g. bullion bars) required to cover `requestedNotionalUsd`, or null when rejected.",
    tokens:
      "Number of commodity-backed tokens redeemed across `lots`, or null when the trace was rejected.",
    grossUsd:
      "Gross USD value of the redeemed physical metal before issuer fees and dealer spreads, or null when rejected.",
    netUsd:
      "Net USD proceeds after applying reviewed redemption fees and cash-out costs, or null when rejected.",
    costBps:
      "Modeled all-in physical-to-USD realization cost in basis points (100 bps = 1%), or null when rejected.",
    minimumUsd:
      "Minimum USD redemption notional required for physical delivery or issuer cash-out, or null when inapplicable or rejected.",
    maximumSettlementSec:
      "Upper-bound settlement duration in seconds to receive USD proceeds, or null when unproven or rejected.",
    modelConfidence:
      "Confidence tier (`medium` or `low`) assigned to the physical-to-USD realization model.",
    assumptions:
      "Policy assumption flags applied when exact issuer schedules are incomplete (`fee-policy-assumed`, `settlement-maximum-policy-assumed`).",
    reviewExpiresAt:
      "ISO date or timestamp string when the underlying physical redemption terms review expires.",
    termsMaxAgeSec:
      "Maximum permitted age in seconds for the reviewed physical redemption terms.",
    metalPriceMaxAgeSec:
      "Maximum permitted age in seconds for the underlying spot metal reference price.",
    metalPriceObservedAtSec:
      "Unix-second (UTC) observation timestamp of the spot metal price used to value physical lots.",
    rejectionReason:
      "Machine-readable reason explaining why the physical-to-USD trace could not produce a scoreable quote, or null when valid.",
  },

  // 8. DexMeasuredExecutionTokenSchema (15 properties)
  Shared_address_decimals_marketMark_hba9c5d3bd241: {
    address:
      "Canonical lowercase EVM smart-contract address (`0x`-prefixed 40 hex chars) of the quoted pool token.",
    symbol:
      "Display ticker symbol resolved from the DEX pool source for this token.",
    decimals:
      "ERC-20 token decimal precision (0-255) used to convert raw integer swap amounts.",
    referencePriceUsd:
      "Independent positive USD reference price per token unit used to value measured swap quotes.",
    trackedAssetId:
      "Canonical Pharos stablecoin ID when this pool token maps to a tracked Pharos asset.",
    marketMark:
      "Independent multi-source market mark provenance backing `referencePriceUsd` at target capture time.",
    source:
      "Upstream pricing provider or consensus source identifier behind `marketMark.priceUsd`.",
    observedAtMode:
      "Observation timestamp provenance mode (`upstream`) confirming the mark reflects an upstream source clock.",
    corroboration:
      "Corroboration policy literal (`multi-source`) confirming multi-provider agreement on the market mark.",
    valuationPolicy:
      "Valuation policy identifier (`independent-token-market-v1`) governing independent token marking.",
    fxReference:
      "FX reference provenance used to convert a non-USD token market mark into USD.",
    pegKey:
      "Normalized currency or commodity peg key (e.g. `peggedEUR`) of the applied FX reference.",
    cadence:
      "Update cadence of the FX reference (`intraday`, `business-daily`, or `calendar-daily`).",
    mode:
      "FX reference delivery mode (`live` freshly fetched or `cached` carried within budget).",
    sourceDate:
      "Source publication date string of the underlying FX fixing (e.g. `YYYY-MM-DD`), or null when intraday or unavailable.",
  },

  // 9. DexVolumeAvailabilitySchema (13 properties)
  Shared_admittedTvlUsd_asOfSec_completeness_h47f453b8dec2: {
    completeness:
      "Aggregate volume window completeness across retained pools (`complete`, `partial`, `missing`, `stale`, or `unknown`).",
    reason:
      "Machine-readable incompleteness cause when `completeness` is not `complete` (e.g. `pool-observations-missing`, `pool-observations-stale`), or null when complete.",
    partialGrossUsd:
      "Sum of admitted in-budget pool volume in USD across measured pools (a lower bound when incomplete), or null when none measured.",
    measuredPoolCount:
      "Count of retained pools with an admitted in-budget volume observation (including genuine zero), or null when unknown.",
    missingPoolCount:
      "Count of retained pools lacking a usable volume value or observation clock, or null when unknown.",
    stalePoolCount:
      "Count of retained pools whose volume observation exceeded `maxObservationAgeSec`, or null when unknown.",
    windowSec:
      "Length of the measured DEX volume window in seconds (e.g. `86400` for 24h or `604800` for 7d).",
    maxObservationAgeSec:
      "Freshness budget in seconds used to admit pool volume observations, or null on legacy unrecorded rows.",
    oldestObservedAtSec:
      "Unix-second (UTC) timestamp of the oldest admitted pool volume observation in the window, or null when none.",
    newestObservedAtSec:
      "Unix-second (UTC) timestamp of the newest admitted pool volume observation in the window, or null when none.",
    admittedTvlUsd:
      "Total TVL in USD across retained pools whose volume observations were admitted in-budget, or null when unavailable.",
    retainedTvlUsd:
      "Total scoring TVL in USD across all retained pools in the completeness denominator, or null when unavailable.",
    volumeCoverage:
      "Fraction (0-1) of `retainedTvlUsd` backed by pools with admitted volume observations (`admittedTvlUsd / retainedTvlUsd`), or null.",
  },

  // 10. DigestNextTriggerSchema (12 properties)
  Shared_candidateId_comparator_detail_h9190c7b9554f: {
    id:
      "Stable trigger identifier used to track follow-up outcomes across consecutive digest editions.",
    label:
      "Concise human-readable title describing the forward-looking watch condition.",
    metric:
      "Tracked Pharos metric evaluated by this trigger (`depeg-bps`, `supply-1d-usd`, `supply-7d-usd`, `bank-run-gauge`, `dews-band`, `psi-score`, `yield-apy`, or `liquidity-score`).",
    comparator:
      "Comparison operator applied against `thresholdValue` (`abs-gte`, `gte`, `lte`, `lt`, or `band-gte`).",
    thresholdLabel:
      "Formatted human-readable threshold string displayed to readers (e.g. `>= 100 bps`, `ALERT+`).",
    thresholdValue:
      "Numeric threshold value evaluated by `comparator` when the trigger metric is quantitative.",
    supplyValuationPriceUsd:
      "Positive USD valuation price paired with native supply triggers to keep threshold comparisons consistent.",
    symbol:
      "Ticker symbol of the specific stablecoin watched by this trigger when coin-scoped.",
    candidateId:
      "Identifier of the digest editorial candidate that originated this watch trigger.",
    repeatedCount:
      "Count of consecutive prior digest editions that carried this trigger unchanged (used for TTL expiry).",
    rationale:
      "Brief analytical explanation of why breaching this threshold would be market-relevant.",
    detail:
      "Current baseline reading and supporting context for monitoring this trigger.",
  },

  // 11. ExitExecutionCertificateSchema.source (7 union-wide fields covering 2 branches = 11 occurrences)
  Shared_Union_h7be57c654263: {
    kind:
      "Execution state anchor discriminator (`block` for on-chain RPC state or `venue` for off-chain orderbook/API snapshots).",
    number:
      "Non-negative on-chain block number pinning the exact state read by a `block`-anchored execution certificate.",
    hash:
      "Cryptographic block hash uniquely identifying the pinned block for a `block`-anchored execution certificate.",
    timestamp:
      "Unix-second (UTC) timestamp of the pinned chain block or off-chain venue snapshot.",
    sequence:
      "Venue-assigned snapshot sequence identifier pinning the orderbook or API state for a `venue`-anchored certificate.",
    complete:
      "True when the source state or orderbook snapshot was completely captured without missing legs.",
    truncated:
      "True when the source orderbook or query response was truncated, preventing `exact-complete` certification.",
  },

  // 12. DexAmmExecutionTokenSchema (11 properties)
  Shared_address_balance_decimals_h73f16104eb8f: {
    address:
      "Smart-contract or native token address of this pool token on the pool's chain.",
    symbol:
      "Display ticker symbol of this AMM pool token.",
    decimals:
      "Token decimal precision (0-255) for scaling raw pool reserve integers.",
    balance:
      "Positive normalized token reserve balance held in the AMM pool (in human token units).",
    referencePriceUsd:
      "Positive USD valuation price per normalized reserve unit used in AMM slippage simulation.",
    rawUnitPriceUsd:
      "Independent USD price per original token unit before Curve stored-rate reserve normalization.",
    referencePriceSource:
      "Provenance class of `referencePriceUsd` (`source-token-usd`, `tracked-market`, `peg-reference`, or `pool-implied`).",
    referencePriceSourceId:
      "Specific upstream feed or asset identifier that supplied `referencePriceUsd`.",
    referencePriceObservedAt:
      "Unix-second (UTC) observation timestamp of `referencePriceUsd`.",
    trackedAssetId:
      "Canonical Pharos stablecoin ID when this AMM pool token corresponds to a tracked stablecoin.",
    weight:
      "Normalized Balancer weighted-pool token weight (0-1, summing to 1 across pool tokens).",
  },

  // 13. AdmittedProviderRowExclusionSchema (11 properties)
  Shared_deploymentRouteKey_review_supplyShare_h164283c6a282: {
    review:
      "Human-reviewed exclusion record proving an upstream provider chain row belongs to a distinct stablecoin asset.",
    assetId:
      "Canonical Pharos stablecoin ID from whose supply partition the misattributed provider row is excluded.",
    providerChainLabel:
      "Exact chain label string emitted by the upstream supply provider for the misattributed row.",
    belongsToAssetId:
      "Canonical Pharos stablecoin ID of the distinct asset that actually owns the excluded contract supply.",
    reviewedAtSec:
      "Unix-second (UTC) timestamp when the provider-row exclusion review was completed.",
    expiresAtSec:
      "Unix-second (UTC) expiration timestamp after which this exclusion review must be renewed.",
    evidenceUrls:
      "List of primary HTTPS URLs substantiating why the provider chain row belongs to `belongsToAssetId`.",
    rationale:
      "Concise analyst rationale explaining the provider attribution error and verified token ownership.",
    provenance:
      "Pinned DefiLlama adapter commit and on-chain RPC verification provenance backing the exclusion review.",
    deploymentRouteKey:
      "Canonical deployment or bridge-route key associated with the excluded provider supply row.",
    supplyShare:
      "Fraction (0-1) of the asset's reported supply represented by the excluded misattributed provider row.",
  },

  // 14. SafetyScoreV9ControlBreakdownSchema.components[] (10 properties)
  Shared_array_h765ca3419730: {
    key:
      "Unique sorted component identifier within the Safety Score V9 Control pillar breakdown.",
    label:
      "Human-readable display label naming this control-risk component (e.g. mint authority or bridge rail).",
    kind:
      "Control risk category (`mint`, `oracle`, `bridge`, or `inventory`).",
    score:
      "Component Control score (0-100), or null when excluded due to a pipeline or uncurated evidence gap.",
    cause:
      "Controlling V9 evidence cause code (`A`, `B`, `C`, `U`, or `D`), or null for a cleanly included component.",
    scoringDisposition:
      "Scoring disposition (`included`, `excluded-pipeline`, `excluded-uncurated`, `bounded-uncertainty`, `measured-adverse`, or `not-applicable`).",
    effectiveScoringWeight:
      "Effective scoring weight (0-1); zero for excluded or not-applicable diagnostics, one for active control components.",
    binding:
      "True when this component binds the minimum-component Control pillar evaluation.",
    posture:
      "Concise summary label of the component's evaluated control posture (e.g. immutable, multisig, unknown).",
    controlDetailRefs:
      "Sorted unique zero-based indices into `controlDetails` linking to exact authority and execution-path proofs.",
  },

  // 15. ReportCardsV9DependencyEdgeSchema[] (9 properties)
  Shared_array_h486bf921e3b4: {
    from:
      "Canonical Pharos stablecoin ID of the upstream dependency asset providing backing, peg, or wrapper support.",
    to:
      "Canonical Pharos stablecoin ID of the downstream dependent stablecoin.",
    kind:
      "Dependency propagation topology (`serial` for single-parent inheritance or `basket` for weighted reserve exposure).",
    dependencyType:
      "Structural dependency classification (`wrapper`, `mechanism`, or `collateral`).",
    materiality:
      "V9 scoring materiality (`serial`, `serial-blocked`, `basket-weighted`, or `basket-bounded-unknown`).",
    weight:
      "Reserve exposure weight (0-1) for `basket` edges, or null for `serial` dependencies.",
    upstreamScore:
      "Published Safety Score V9 numeric score (0-100) of the upstream `from` asset, or null when unrated.",
    wrapperForm:
      "Reviewed wrapper form (`pure`, `senior-tranche`, `native-staked`, `strategy-vault`, `bond-maturity`, or `risk-absorption`) on `serial` edges, or null.",
    provenance:
      "Dependency evidence source, observation date, and optional intermediary wrapper/bridge provenance.",
  },

  // 16. DdrHorizonCellSchema (9 properties)
  Shared_horizon_intervalClosures_intervalNonClosures_h8a005494041b: {
    horizon:
      "Forward evaluation window from the assessment landmark (`6h`, `24h`, `7d`, or `30d`).",
    state:
      "Empirical support and skill-gate state (`benchmarked`, `thin_support`, `no_comparable_closures`, `chronic_tail`, `unsupported`, `data_issue`, or `not_informative`).",
    probability:
      "Weighted empirical resolution probability (0-1) within `horizon`, or null when not displayable.",
    probabilityDisplay:
      "Human-readable Wilson confidence interval label (e.g. `35-55%`), or null when not displayable.",
    probabilityInterval:
      "Numeric `{ lower, upper }` Wilson confidence bounds (0-1) around `probability`, or null when unavailable.",
    rawAtRisk:
      "Count of comparable historical depeg events still open entering this horizon.",
    uniqueCoins:
      "Count of distinct stablecoins represented in the comparable risk set for this horizon.",
    intervalClosures:
      "Count of comparable historical events that recovered within this horizon interval.",
    intervalNonClosures:
      "Count of comparable historical events that remained unrecovered past this horizon.",
  },

  // 17. V9AccessLookthroughSummarySchema (8 properties)
  Shared_Union_haab286c343a5: {
    diagnosticOnly:
      "Always `true`, marking freeze lookthrough as a diagnostic-only read that does not alter transfer inheritance or scores.",
    coverageState:
      "Lookthrough claim-graph coverage verdict (`complete` when fully priced and reviewed, or `incomplete`).",
    knownAdverseReachShare:
      "Disjoint union fraction (0-1) of the admitted claim graph under current freeze/seizure reach, or null when unpriced.",
    reviewedNoCurrentReachShare:
      "Disjoint union fraction (0-1) of the admitted claim graph verified to have no current freeze reach, or null when unpriced.",
    unresolvedCoverageShare:
      "Remaining fraction (0-1) of the admitted claim graph with unresolved lookthrough coverage, or null when unpriced.",
    authorities:
      "Originating freeze/seizure authorities discovered across the claim graph with per-authority reach shares and paths.",
    unresolved:
      "Unresolved branches of the claim graph with machine-readable reasons and evidence responsibilities.",
    evidenceRefIds:
      "Sorted unique evidence reference IDs substantiating the claim-graph lookthrough summary.",
  },

  // 18. DigestV9SafetyPillarSchema (8 properties)
  Shared_aggregationDisposition_evidenceLevel_freshness_h4bc78a5e61b9: {
    score:
      "Safety Score V9 pillar numeric score (0-100) for this digest-mentioned coin, or null when excluded or unavailable.",
    aggregationDisposition:
      "Pillar aggregation disposition (`included`, `excluded-a-b`, or `unavailable`) in the published Safety Score.",
    pricedUnknown:
      "Bounded-uncertainty cause (`C` or `U`) and imputed score applied when an excluded pillar was priced as unknown.",
    evidenceLevel:
      "Qualitative evidence strength level (`strong`, `adequate`, `limited`, or `insufficient`) for this pillar.",
    freshness:
      "Pillar evidence freshness verdict (`current`, `stale`, or `unknown`) at publication time.",
    reasons:
      "Structured list of machine-readable reason codes and explanations attached to this pillar.",
    code:
      "Machine-readable Safety Score V9 reason code explaining a penalty, cap, or evidence limitation.",
    message:
      "Human-readable explanation accompanying the Safety Score V9 pillar reason code.",
  },

  // 19. RedemptionDocsSchema (3 unique fields + 4 path overrides = 7)
  Shared_Union_h1eef8e06025c: {
    provenance:
      "Origin of the redemption documentation entry (`config-reviewed`, `live-reserve-display`, `proof-of-reserves`, or `preferred-link`).",
    sources:
      "Additional cited documentation links specifying which redemption attributes each source substantiates.",
    supports:
      "List of redemption model dimensions (`route`, `capacity`, `fees`, `access`, `settlement`) supported by this source.",
  },

  // 20. SafetyScoreV9UnresolvedDeploymentExposureSchema[] (7 properties)
  Shared_array_had06a5e36f45: {
    signalKey:
      "Canonical identifier of the deployment-scoped risk signal whose supply share could not be resolved.",
    riskEventKey:
      "Identifier of the modeled failure or risk event associated with this unresolved deployment exposure.",
    failureDomainKeys:
      "Sorted unique failure-domain identifiers (`kind:key`) implicated by this unresolved deployment exposure.",
    economicLossScope:
      "Economic loss scope literal (`deployment`) indicating loss is scoped to an unresolved deployment slice.",
    exposedScore:
      "Modeled risk score (0-100) that applies to the exposed deployment slice.",
    exposureShare:
      "Always `null` on unresolved exposures, confirming the holder supply share was unmeasured rather than assumed zero.",
    reason:
      "Human-readable explanation of why the deployment exposure share remained unresolved.",
  },

  // 21. SafetyScoreV9ControlDetailSchema.executionPaths[] (7 properties)
  Shared_activation_capabilities_entrypointKind_hfb4014998d6e: {
    id:
      "Unique execution-path identifier within the controller's reviewed V9 execution scope.",
    targetDeployment:
      "Chain-qualified deployment ID (`<chain>:<address>`) of the target contract or account invoked by this path.",
    entrypointKind:
      "Chain-specific invocation format (`evm-selector`, `solana-instruction`, or `xrpl-transaction`).",
    entrypoints:
      "Non-empty list of reachable function selectors, instruction names, or transaction types on `targetDeployment`.",
    activation:
      "Path activation state (`active`, `counterfactual`, `disabled-reactivatable`, `disabled-final`, or `unknown`).",
    reach:
      "Liability reach of the execution path (`root`, `deployment`, `other-liability`, or `unknown`).",
    capabilities:
      "Privileged capabilities reachable through this path (`mint`, `burn`, `upgrade`, `freeze`, `seize`, `oracle-update`, `bridge-mint`, `custody-transfer`, `parameter-change`).",
  },

  // 22. ReviewedProviderRowExclusionSchema.provenance (7 properties)
  Shared_adapterSourceUrl_blockHash_blockNumber_h45c809f579dd: {
    provider:
      "Upstream supply provider identifier (`defillama`) whose chain row is being excluded.",
    providerAssetId:
      "Provider-internal stablecoin identifier (e.g. DefiLlama pegged asset ID) inspected during verification.",
    adapterSourceUrl:
      "Commit-pinned raw GitHub URL of the DefiLlama `peggedassets-server` adapter source file.",
    blockHash:
      "32-byte `0x`-prefixed block hash pinning the on-chain RPC verification state.",
    rpcUrl:
      "HTTPS RPC endpoint URL used to verify the on-chain contract identity at `blockNumber`.",
    remoteChainId:
      "Canonical Pharos chain ID on which the misattributed remote token contract was verified.",
    remoteTokenAddress:
      "Lowercase EVM contract address (`0x`-prefixed 40 hex chars) of the verified remote token.",
  },

  // 23. ExitExecutionRouteFailureSchema[] (6 properties)
  Shared_array_hac9b4d1116e2: {
    modelId:
      "Identifier of the exit execution model that withheld a route certificate.",
    reason:
      "Machine-readable diagnostic reason explaining why the producer withheld this execution route.",
    responsibility:
      "Failure ownership classification (`producer-failed` for runtime/data errors or `method-unsupported`).",
    priceLeg:
      "Failing input or output valuation leg details when the route was withheld due to price staleness or absence.",
    leg:
      "Valuation side (`input` or `output`) whose reference price failed capture admission.",
    capturePriceMaxAgeSec:
      "Maximum allowed reference price age in seconds enforced at execution capture time.",
  },

  // 24. DigestSupplyCoverageSchema (6 properties)
  Shared_carriedCount_carriedIds_complete_h5e0cfbc33f7b: {
    complete:
      "True when every core stablecoin in the aggregate universe had a fresh observed supply (zero unavailable and zero carried).",
    observedCount:
      "Count of core universe stablecoins with freshly observed circulating supply in this digest run.",
    unavailableCount:
      "Count of core universe stablecoins whose circulating supply was unavailable and excluded from `totalMcapUsd`.",
    carriedCount:
      "Count of core universe stablecoins carried forward via outage fallback rather than freshly observed.",
    carriedIds:
      "Canonical Pharos stablecoin IDs of every member counted in `carriedCount`.",
    memberFingerprint:
      "Lowercase SHA-256 hex digest of `[aggregateUniverse, sortedMemberIds]` verifying cohort comparability.",
  },

  // 25. DependencyGraphCommonModeGroupSchema[] (6 properties)
  Shared_id_key_kind_hd251108e33dc: {
    id:
      "Canonical common-mode failure-domain identifier formatted as `<kind>:<key>`.",
    kind:
      "Failure-domain category (`reserve-issuer`, `reserve-custodian`, `mint-control`, `upgrade-control`, `oracle-feed`, `bridge-route`, `redemption-rail`, `output-asset`, `chain`, or `dex-protocol`).",
    key:
      "Normalized entity or infrastructure key within `kind` identifying the shared risk source.",
    memberAssetIds:
      "Sorted unique canonical Pharos stablecoin IDs (at least two) sharing exposure to this failure domain.",
    pricedEffectsIncomplete:
      "Present as `true` when an evaluated cap or deployment adjustment referencing this domain lacked a complete card reference.",
    pricedEffects:
      "Per-member references linking this common-mode domain to published caps and deployment adjustments on member cards.",
  },

  // 26. LenderBookFailedAttemptSchema (6 properties)
  Shared_acquiredAtSec_assetId_contentSha256_h4b4f43f099bf: {
    assetId:
      "Canonical Pharos stablecoin ID whose on-chain lender-book observation attempt failed.",
    acquiredAtSec:
      "Unix-second (UTC) timestamp when the failed lender-book acquisition attempt completed.",
    status:
      "Failed lender-book observation status literal (`unavailable`).",
    reason:
      "Machine-readable failure reason code (e.g. `rpc-unavailable`, `block-changed`, `incomplete-census`, `unreconciled`).",
    failedDeploymentKey:
      "Deployment key (`<chain>:<vault>`) where lender-book capture failed, or null for whole-asset failures.",
    deployments:
      "Always `null` on unavailable lender-book attempts, ensuring failed reads never emit partial books.",
  },

  // 27. PegSummaryCoinSchema.pegReference (5 properties)
  Shared_Union_h03eca269b5e3: {
    valueUsd:
      "Authoritative peg reference value in USD per single token unit (positive number).",
    usdPerTroyOunce:
      "Unscaled spot commodity reference price in USD per troy ounce for gold/silver-pegged assets (never the per-token peg).",
    source:
      "Peg reference derivation method (`median` peer group, `fx` market feed, or `fallback` static rate).",
    contributorCount:
      "Number of upstream feeds or peer stablecoins contributing to this peg reference.",
    asOf:
      "Unix-second (UTC) observation timestamp of the underlying peg reference reading.",
  },

  // 28. ExitExecutionIdentitySchema (5 properties)
  Shared_assetId_deployment_endpoint_h7e8dbf4e0b27: {
    assetId:
      "Canonical Pharos stablecoin ID of the input asset being exited.",
    deployment:
      "Chain-qualified deployment identifier (`<chain>:<address>`) of the reviewed exit contract or vault.",
    endpoint:
      "Target settlement endpoint or asset identifier (e.g. `USD` or canonical output key) certified by this model.",
    outputAssetKeys:
      "Non-empty list of canonical output asset keys delivered upon executing this exit route.",
    implementationIdentity:
      "Deterministic identity pinning the reviewed smart-contract implementation bytecode or adapter version.",
  },

  // 29. SafetyScoreV9PublicReasonSchema[] (5 properties)
  Shared_cause_causeGapRefs_code_h56d28e3120bc: {
    code:
      "Machine-readable Safety Score V9 reason code identifying a scoring cap, evidence gap, or adverse finding.",
    message:
      "Human-readable explanation describing the scoring effect or missing evidence behind `code`.",
    path:
      "Dot- or colon-delimited fact path locating the affected component or exposure, or null for card-wide reasons.",
    cause:
      "Controlling V9 evidence cause code (`A`, `B`, `C`, `U`, or `D`), or null when not gap-attributed.",
    scoringDisposition:
      "How the reason affected scoring (`included`, `excluded-pipeline`, `excluded-uncurated`, `bounded-uncertainty`, `measured-adverse`, or `not-applicable`).",
  },

  // 30. DigestSignalChangeSchema[] (5 properties)
  Shared_detail_id_kind_h4d83a7b43836: {
    id:
      "Stable signal identifier used to diff new, worsened, improved, resolved, and repeated signals across editions.",
    label:
      "Short editorial headline summarizing the signal change.",
    kind:
      "Signal domain category (`depeg`, `resolved-depeg`, `psi`, `supply`, `mint-burn`, `dews`, `grade`, `yield`, `liquidity`, `blacklist`, `market`, or `gauge`).",
    symbols:
      "Ticker symbols of stablecoins implicated by this digest signal change.",
    detail:
      "Concise quantitative summary comparing the signal's current reading against the prior edition.",
  },

  // 31. ReserveIntermediarySchema (5 properties)
  Shared_chain_contract_kind_h60d26bddaeaa: {
    kind:
      "Intermediary wrapper or custody mechanism (`bridge`, `wrapper-token`, or `vault-share`).",
    label:
      "Human-readable display name of the intermediary bridge, wrapper token, or vault.",
    chain:
      "Canonical Pharos chain ID where the intermediary contract operates.",
    contract:
      "Smart-contract address of the intermediary bridge, wrapper, or vault on `chain`.",
    verified:
      "True when the intermediary contract identity and underlying claim linkage have been verified.",
  },

  // 32. LenderBookObservationSchema ok branch (5 properties)
  Shared_acquiredAtSec_assetId_censusScope_h0e41d3a6dd6b: {
    assetId:
      "Canonical Pharos stablecoin ID whose on-chain lender collateral book was observed.",
    acquiredAtSec:
      "Unix-second (UTC) timestamp when the finalized lender-book snapshot was acquired.",
    status:
      "Successful lender-book observation status literal (`ok`).",
    censusScope:
      "Scope guarantee literal (`complete-nav-accounted-current-book`) proving zero-residual NAV reconciliation.",
    deployments:
      "Sorted per-deployment vault observations (VaultV2 / MetaMorpho) with finalized block pins and market allocations.",
  },

  // 33. ChainsSupplyCoverageSchema (4 properties)
  Shared_aggregateUnavailableAssetCount_chainIdsWithUnavailableObservations_chainUnavailableObservationCount_h04b2cd077bb7: {
    aggregateUnavailableAssetCount:
      "Count of tracked assets with unavailable aggregate supply (excluded from `globalTotalUsd`), including missing core IDs.",
    missingAssetIds:
      "Expected core stablecoin IDs absent from the current generation and counted in `aggregateUnavailableAssetCount`.",
    chainUnavailableObservationCount:
      "Count of asset-chain supply observations unavailable in this generation and excluded from chain totals.",
    chainIdsWithUnavailableObservations:
      "Canonical Pharos chain IDs having at least one unavailable supply observation (including chains omitted for zero observed rows).",
  },

  // 34. FxMedianContributorSchema (4 properties)
  Shared_assetId_derivation_observedAtMode_hc349d4fc287c: {
    assetId:
      "Canonical Pharos stablecoin ID of the peer contributor included in the median peg reference, when recorded.",
    observedAtMode:
      "Observation timestamp provenance mode (`upstream`, `local_fetch`, `unknown`, `nominal_reference`, or `unsupported`) of this contributor's quote.",
    provenanceKey:
      "Stable provenance key identifying the contributor's quote source or exchange lane.",
    derivation:
      "Quote derivation method of this contributor (`traded-market`, `nav`, `oracle`, or `spot-derived`).",
  },

  // 35. ResolveLinksSchema (4 properties)
  Shared_compliance_detail_riskCheck_he6203bf6a6d3: {
    compliance:
      "Relative Pharos API path to fetch regulatory compliance details for the resolved stablecoin.",
    riskCheck:
      "Relative Pharos API path to fetch the unified multi-signal risk check for the resolved stablecoin.",
    detail:
      "Relative Pharos API path to fetch the full stablecoin detail payload for the resolved asset.",
    summary:
      "Relative Pharos API path to fetch the compact stablecoin summary payload for the resolved asset.",
  },

  // 36. DigestV9SafetyCapSchema (4 properties)
  Shared_binding_kind_limit_h2d83647384b0: {
    kind:
      "Safety Score V9 cap rule category applied to this mentioned coin.",
    limit:
      "Maximum numeric Safety Score (0-100) permitted by this cap rule.",
    reason:
      "Human-readable or coded explanation of why this cap rule triggered.",
    binding:
      "True when this cap actively constrained the coin's published Safety Score.",
  },

  // 37. SafetyScoreV9DeploymentRiskTraceSchema (4 properties)
  Shared_adjustments_method_totalAdjustmentPoints_h34809a617392: {
    method:
      "Deployment-risk scoring algorithm literal (`holder-slice-exposure-weighted-v2`).",
    totalAdjustmentPoints:
      "Total Safety Score points deducted across all attributed deployment adjustments (0-100), or null when unavailable.",
    adjustments:
      "Sorted list of exposure-weighted deployment risk adjustments reconciling `scoreBefore`, `scoreAfter`, and `adjustmentPoints`.",
    unresolvedExposures:
      "Deployment-scoped risk signals whose holder supply share could not be measured and therefore carry null `exposureShare`.",
  },

  // 38. SafetyScoreV9DocumentationEvidenceSchema (4 properties)
  Shared_criticalFactCount_semantics_summaries_h3ea8e7cf19e3: {
    semantics:
      "Documentation-class evidence carrier schema literal (`documentation-class-v1`).",
    totalFactCount:
      "Total number of documentation-classified evidence facts recorded on this report card.",
    criticalFactCount:
      "Always `0`, confirming documentation-class gaps are never counted as critical scoring facts.",
    summaries:
      "Per-reason counts of documentation-classified facts reconciled against `totalFactCount`.",
  },

  // 40. DigestSnapshotResponseSchema.comparison (3 properties)
  Shared_Union_hf86bb5ae1f7f: {
    fromDate:
      "UTC calendar date (`YYYY-MM-DD`) of the earlier captured daily snapshot in the comparison pair.",
    toDate:
      "UTC calendar date (`YYYY-MM-DD`) of the later captured daily snapshot in the comparison pair.",
    supplyComparable:
      "True when both comparison endpoints share an identical complete core universe fingerprint for supply deltas.",
  },

  // 41. SafetyScoreV9ExitBreakdownSchema.stressRequest (3 properties)
  Shared_Union_h360cbd5592cf: {
    comparisonWindowSec:
      "Settlement comparison window in seconds used to evaluate exit routes on a common time horizon.",
    supplyObservedAtSec:
      "Unix-second (UTC) observation timestamp of the circulating supply used to size `requestedNotionalUsd`, or null.",
    sizingUncertaintyReason:
      "Reason stress notional sizing was uncertain (`missing-supply`, `stale-supply`, or `unusable-supply`), or null when cleanly sized.",
  },

  // 42. V9OpenEvidenceOwnerSchema[] (3 properties)
  Shared_array_h3a83a7207662: {
    responsibility:
      "Evidence gap owner classification (canonical V9 responsibility such as `issuer-undisclosed` or `producer-failed`, or `mixed` for multi-owner questions).",
    questions:
      "Number of headline open-bucket evidence questions attributed to this owner.",
    obligations:
      "Number of underlying evidence obligations across those open-bucket questions for this owner.",
  },

  // 43. ReserveObservationEnvelopeSchema.obligations[] (3 properties)
  Shared_array_h044fdc90d79d: {
    key:
      "Canonical obligation identifier naming a required reserve-observation check or leg.",
    disposition:
      "Verification disposition for this reserve obligation (`included`, `omitted`, or `unresolved`).",
    reason:
      "Concise explanation justifying why the obligation was included, omitted, or left unresolved.",
  },

  // 44. V9LocalAuthorityExposureSchema.slices[] (3 properties)
  Shared_deploymentLabel_quality_share_he7eecdb12755: {
    deploymentLabel:
      "Human-readable deployment or chain-group label for this display-only local authority slice.",
    share:
      "Positive fraction (0-1) of the asset's circulating supply subject to this local deployment authority.",
    quality:
      "Evaluated authority quality score (0-100) for this local deployment slice.",
  },

  // 45. SafetyScoreV9EvidenceSummarySchema (3 properties)
  Shared_freshness_level_reasons_h4038f10bba85: {
    level:
      "Overall card evidence strength level (`strong`, `adequate`, `limited`, or `insufficient`).",
    freshness:
      "Aggregate evidence freshness verdict (`current`, `stale`, or `unknown`) reconciled across pillars.",
    reasons:
      "Deduplicated list of Safety Score V9 evidence reason records supporting `level` and `freshness`.",
  },

  // 46. NominalPriceReferenceSchema (3 properties)
  Shared_fxObservedAt_fxReferenceType_mode_hd969d18209ab: {
    price:
      "Nominal par reference price in USD per token unit (distinct from observed market quotes).",
    source:
      "Identifier of the par reference authority (e.g. `protocol-par`) supplying the nominal price.",
    mode:
      "Price provenance literal (`nominal_reference`) distinguishing par references from market observations.",
  },

  // 47. RedemptionCostScenarioScoresSchema (3 properties)
  Shared_activeUser_institutional_retail_hf5e7d82c351e: {
    retail:
      "Redemption cost-efficiency score (0-100) for a retail-sized exit notional, or null when unavailable.",
    activeUser:
      "Redemption cost-efficiency score (0-100) for an active-user exit notional, or null when unavailable.",
    institutional:
      "Redemption cost-efficiency score (0-100) for an institutional-sized exit notional, or null when unavailable.",
  },

  // 48. SafetyScoreV9DependencyProvenanceSchema (3 properties)
  Shared_evidenceAsOf_intermediary_source_h88000a67cfde: {
    source:
      "Origin of the dependency edge (`live-reserve`, `live-unmapped`, `curated-reserve`, `manual`, `none`, or `variant`).",
    evidenceAsOf:
      "ISO date or timestamp string recording when the underlying dependency evidence was observed, or null.",
    intermediary:
      "Verified or unverified bridge, wrapper-token, or vault-share intermediary standing in the dependency chain, or null.",
  },

  // 50. SafetyScoreV9IssuanceGovernanceSummarySchema.incompleteReasonCounts[] (2 properties)
  Shared_array_h61dc9526b7f1: {
    code:
      "Machine-readable governance incomplete-coverage reason code.",
    count:
      "Positive count of occurrences of this governance incomplete-coverage reason code.",
  },

  // 51. YieldResponseFreshnessMetaSchema (2 properties)
  Shared_ageSeconds_assessedAt_degradedBudgetSec_hbee21cb64214: {
    reason:
      "Machine-readable freshness degradation or staleness reason for the yield rankings snapshot, or null when fresh.",
    status:
      "Freshness verdict (`fresh`, `degraded`, or `stale`) evaluated against the yield rankings age budgets.",
  },

  // 52. DexAmmExecutionModelSchema.capture (2 properties)
  Shared_blockHash_blockNumber_blockTimestamp_ha65bc042dac0: {
    blockHash:
      "32-byte `0x`-prefixed hex block hash pinning the exact EVM state captured for the AMM execution model.",
    blockTimestamp:
      "Unix-second (UTC) block timestamp of the pinned EVM block captured for the AMM execution model.",
  },

  // 53. SafetyScoreV9CurrentCard.supply (2 properties)
  Shared_asOfSec_circulatingUsdAtEvaluation_generationId_hfa5c6184130c: {
    circulatingUsdAtEvaluation:
      "Circulating stablecoin supply in USD observed at Safety Score evaluation time, or null when unavailable.",
    generationId:
      "Source supply generation identifier consumed during Safety Score evaluation, or null when unavailable.",
  },

  // 54. ExitPayoutAssetsSchema[] (2 properties)
  Shared_key_symbol_h0c86ae262570: {
    key:
      "Canonical Pharos asset key (stablecoin ID, fiat key, or `commodity:*` key) of the redemption payout asset.",
    symbol:
      "Human-readable ticker symbol of the redemption payout asset.",
  },

  // 55. V9ReserveCompositionAdmissionSchema (2 properties)
  Shared_age_reasons_hb4c50ddcb76e: {
    reasons:
      "Non-empty list of machine-readable admission blocker codes explaining why local reserve composition was not admitted.",
    age:
      "Composition observation timestamp and freshness budget present whenever `reasons` includes `beyond-age-budget`.",
  },

  // 56. DdrrTerminalEvidenceIntervalSchema (2 properties)
  Shared_end_start_h25e81779b87b: {
    start:
      "Inclusive lower-bound Unix-second (UTC) timestamp of the uncertainty interval for terminal collapse evidence.",
    end:
      "Inclusive upper-bound Unix-second (UTC) timestamp of the uncertainty interval for terminal collapse evidence.",
  },

  // 57. SafetyScoreV8PublicationIdentitySchema (1 property)
  Shared_Union_h30df182c5bcd: {
    model:
      "Retired Safety Score model discriminator literal (`v8`) retained on historical publication identities.",
  },

  // 58. ComplianceRegimesEnvelopeSchema (2 properties)
  Shared_genius_mica_h22ab465b3ead: {
    mica:
      "EU MiCA review freshness summary (cliff remediation date, oldest/latest review dates, and dated vs undated row counts).",
    genius:
      "Statutory timeline, rulemaking phase, effectiveness flag, and primary source metadata for the U.S. GENIUS Act regime.",
  },

  // 59. RedemptionOutputDependencyResolutionSchema (1 property)
  Shared_resolutionState_stablecoinId_h3b60bfddc9d4: {
    resolutionState:
      "Resolution state of the redemption output stablecoin's own exit backstop (`resolved`, `missing-cache`, `missing-capacity`, `failed`, or `impaired`).",
  },
};
