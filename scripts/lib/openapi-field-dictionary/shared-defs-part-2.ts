/**
 * OpenAPI field descriptions for SharedComponents.$defs — Shard 2/4.
 * Grounded in owning Zod contracts under `shared/types/`.
 */

export const SHARED_DEFS_PATH_PART_2: Record<string, string> = {
  // Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e — nested path disambiguations
  "SharedComponents.$defs.Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e.chainSupplyRotation.change7dUsd":
    "Signed 7-day stablecoin market-cap change in USD on this blockchain network.",
  "SharedComponents.$defs.Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e.chainSupplyRotation.topMovers.change7dUsd":
    "Signed 7-day market-cap change in USD for this top-moving stablecoin on the chain.",
  "SharedComponents.$defs.Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e.storyClusters.id":
    "Stable unique identifier of the multi-pipeline digest story cluster.",
  "SharedComponents.$defs.Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e.biggestSupplyChange.id":
    "Canonical Pharos stablecoin ID of the asset with the largest 7-day supply move.",
  "SharedComponents.$defs.Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e.stabilityIndex.score":
    "Pharos Stability Index score (0-100) captured for this digest snapshot.",
  "SharedComponents.$defs.Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e.safetyScores.mentionedCoins.score":
    "Published Safety Score numeric value (0-100) for the mentioned coin, or null when unrated in V9.",
  "SharedComponents.$defs.Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e.safetyScores.mentionedCoins.pillars.backing":
    "V9 Backing pillar snapshot (`score`, `aggregationDisposition`, `pricedUnknown`, evidence level, freshness, reasons).",
  "SharedComponents.$defs.Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e.safetyScores.model":
    "Safety Score model generation (`v9` or legacy `v8`) represented in this digest snapshot.",
  "SharedComponents.$defs.Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e.safetyScores.provenance.model":
    "Safety Score model generation (`v9` or legacy `v8`) attested by the publication provenance envelope.",

  // Shared_array_h0e1bfe252112 — nested path disambiguations (exit breakdown alternatives)
  "SharedComponents.$defs.Shared_array_h0e1bfe252112.routeSuspension.routeId":
    "Canonical route identifier naming the specific suspended redemption channel.",
  "SharedComponents.$defs.Shared_array_h0e1bfe252112.conversion.inputCapacityUsd":
    "Observed gross input capacity in USD for the conversion step, or null when unmeasured.",
  "SharedComponents.$defs.Shared_array_h0e1bfe252112.testedInput.inputCapacityUsd":
    "Observed gross input capacity in USD available at the tested notional size.",

  // Shared_Union_h91c0d1b9538b — safetySnapshot vs liveSafetyHydration disambiguations
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.safetySnapshot.kind":
    "Availability state of the publish-time Safety Score snapshot (`ok` or `degraded`).",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.safetySnapshot.coverageRatio":
    "Fraction (0-1) of tracked coins covered by the publish-time Safety Score snapshot, or null when unknown.",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.safetySnapshot.coveredCount":
    "Number of tracked coins carrying a Safety Score in the publish-time snapshot.",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.safetySnapshot.trackedCount":
    "Total tracked coins expected in the publish-time Safety Score snapshot, or null when unknown.",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.safetySnapshot.reason":
    "Machine-readable degradation reason for the publish-time Safety Score snapshot, or null when `ok`.",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.safetySnapshot.source":
    "Upstream authority for the publish-time Safety Score snapshot (`safety-score-v9-publication` or legacy `report-card-cache`).",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.liveSafetyHydration.kind":
    "Availability state of request-time live Safety Score hydration (`ok` or `degraded`).",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.liveSafetyHydration.coverageRatio":
    "Fraction (0-1) of tracked coins covered by live Safety Score hydration, or null when unknown.",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.liveSafetyHydration.coveredCount":
    "Number of tracked coins successfully hydrated with live Safety Scores at request time.",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.liveSafetyHydration.trackedCount":
    "Total tracked coins evaluated during live Safety Score hydration, or null when unknown.",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.liveSafetyHydration.reason":
    "Machine-readable reason live Safety Score hydration degraded, or null when `ok`.",
  "SharedComponents.$defs.Shared_Union_h91c0d1b9538b.liveSafetyHydration.source":
    "Source backing live Safety Score hydration (`safety-score-v9-publication` or historical cache/snapshot labels).",

  // Shared_completeness_confidence_deploymentRefs_h264c3d244e35 — denominator digest disambiguation
  "SharedComponents.$defs.Shared_completeness_confidence_deploymentRefs_h264c3d244e35.wholeAssetDenominator.sourceSha256":
    "Lowercase SHA-256 hex digest of the source document attesting the whole-asset denominator.",
};

export const SHARED_DEFS_PART_2: Record<string, Record<string, string>> = {
  Shared_activeDepegCount_aggregateUniverse_biggestSupplyChange_hd2690f28b68e: {
    supplyCoverage:
      "Supply observation completeness counts for `totalMcapUsd`; totals are known subtotals unless complete.",
    mcap7dDelta:
      "Signed 7-day aggregate market-cap change in USD across paired core coins, or null when no comparison pair exists.",
    mcap7dDeltaCoverage:
      "Cohort coverage denominator behind `mcap7dDelta`, excluding coins lacking a prior-week supply baseline.",
    coveredCoins:
      "Number of core-universe coins carrying both current and prior-week supply observations.",
    totalCoins:
      "Total number of coins in the scoped digest aggregate universe.",
    coveredMcapUsd:
      "Current aggregate market capitalization in USD of `coveredCoins`; canonical denominator for 7-day percentage deltas.",
    activeDepegCount:
      "Uncapped count of open confirmed depeg events across tracked coins, or null when the query was unavailable.",
    resolvedDepegCount:
      "Uncapped count of recently recovered depeg events before display filters, or null when unavailable.",
    depegSignalKeys:
      "Full active and resolved depeg incident identity keys used for weekly recap deduplication.",
    active:
      "Incident identity keys for all active depegs captured in this edition, or null when unavailable.",
    resolved:
      "Incident identity keys for all resolved depegs captured in this edition, or null when unavailable.",
    degradedSources:
      "Identifiers of upstream Pharos data lanes that were degraded during digest snapshot assembly.",
    dataNotes:
      "Deterministic caveat ledger recording coverage gaps, partial flags, or missing comparison windows.",
    redemptionBackstops:
      "Redemption backstop and $1M DEX execution slippage context rows attached to stressed stablecoins.",
    chainSupplyRotation:
      "7-day chain-level stablecoin supply rotation summaries computed from the stablecoins cache.",
    currentMcapUsd:
      "Current circulating stablecoin market capitalization in USD observed on this blockchain network.",
    change7dPct:
      "Signed 7-day percentage change in chain stablecoin supply, or null when the prior-week baseline is zero or absent.",
    topMovers:
      "Top individual stablecoin supply movers contributing to this chain's 7-day rotation.",
    symbol:
      "Ticker symbol of the referenced stablecoin.",
    storyClusters:
      "Multi-pipeline editorial story clusters joining related coin and macro risk signals before lead selection.",
    kind:
      "Scope of the story cluster (`coin` for single-asset events or `macro` for market-wide shifts).",
    symbols:
      "Ticker symbols of stablecoins involved in this story cluster.",
    title:
      "Concise editorial headline summarizing the story cluster.",
    impactScore:
      "Composite editorial materiality score used to rank story clusters.",
    corroboratingPipelines:
      "List of independent Pharos signal pipelines corroborating this story cluster.",
    artifactRisk:
      "Estimated likelihood that the cluster reflects a data or feed artifact (`none`, `low`, `medium`, or `high`).",
    novelty:
      "Temporal trajectory classification (`new`, `worsening`, `improving`, `reversal`, `accelerating`, `decelerating`, `recurring`, `chronic`, or `structural`).",
    confidence:
      "Editorial signal confidence tier (`high`, `medium`, or `low`) based on corroborating evidence.",
    headlineFacts:
      "Grounded bullet-point factual statements extracted from Pharos pipelines for this cluster.",
    whyItMatters:
      "Plain-language synthesis explaining the structural or market significance of the story cluster.",
    memberCandidateIds:
      "Identifiers of underlying editorial candidate signals merged into this story cluster.",
    exitContext:
      "Paired redemption backstop and $1M DEX slippage summary for the cluster's primary asset.",
    suppressReason:
      "Machine-readable editorial suppression reason when this cluster is excluded from lead promotion.",
    changeSummary:
      "Structured diff of new, worsened, improved, resolved, and repeated risk signals since the prior edition.",
    nextTriggers:
      "Forward-looking quantitative thresholds and market catalysts monitored for subsequent digest editions.",
    forwardLookOutcomes:
      "Retrospective hit, miss, pending, expired, or unavailable evaluations of prior-edition triggers.",
    riskTape:
      "Curated high-signal risk tape headline cards summarizing key market conditions for this edition.",
    safetyContext:
      "Safety Score availability status, expected model (`v8` or `v9`), publication identity, and clock for this edition.",
    safetyMap:
      "Dated, capture-matched Safety Score snapshot map used by this exact digest edition.",
    topDepegs:
      "Ranked active confirmed depeg incidents captured in this digest input snapshot.",
    bps:
      "Signed peak peg deviation in basis points (100 bps = 1%) of the open depeg event.",
    direction:
      "Direction of the peg break (`above` or `below` par).",
    startedAt:
      "Unix-second (UTC) timestamp when the depeg event opened.",
    peakBasis:
      "Reference basis for the reported peak deviation (`peer-relative` when measured against peers).",
    currentBps:
      "Signed live peg deviation in basis points relative to the event's active peg reference.",
    pegReference:
      "Peg reference value used to measure `currentBps` (USD authoritative reference or event-native par).",
    pegReferenceBasis:
      "Present as `current` when a USD-quoted peg reference was re-read during this digest run.",
    quoteMode:
      "Price quote domain (`native-peg` or `usd`) shared by this depeg event's prices and deviations.",
    peakPriceNative:
      "Observed asset price in its native peg currency at peak deviation.",
    currentPriceNative:
      "Current observed asset price in its native peg currency.",
    severityBasis:
      "Deviation basis driving severity classification (`current` live quote or `peak-fallback` stored peak).",
    standingConditions:
      "Chronic ongoing depeg conditions carried across editions so repeat headlines are separated from new breaks.",
    stabilityIndex:
      "Pharos Stability Index score, condition band, and component readings captured at edition time, or null.",
    band:
      "Qualitative Pharos Stability Index condition band (e.g. `BEDROCK`, `STEADY`, `TREMOR`, `MELTDOWN`).",
    components:
      "Individual Pharos Stability Index sub-component readings contributing to `stabilityIndex.score`.",
    severity:
      "PSI severity sub-component penalizing active depeg depth, or null when unavailable.",
    breadth:
      "PSI breadth sub-component penalizing depegging market-cap share, or null when unavailable.",
    stressBreadth:
      "PSI stress-breadth sub-component reflecting universe-wide DEWS stress, or null when unavailable.",
    trend:
      "PSI trend sub-component reflecting 7-day market-cap momentum, or null when unavailable.",
    biggestSupplyChange:
      "Single stablecoin recording the largest absolute 7-day USD supply change, or null when unavailable.",
    name:
      "Human-readable display name of the stablecoin.",
    changeUsd:
      "Signed 7-day circulating supply change in USD for the biggest supply mover.",
    currentMcap:
      "Current circulating market capitalization in USD of the biggest supply mover.",
    quantityEvidence:
      "Pinned native-unit supply checkpoints and USD valuation price backing the reported supply move.",
    safetyScores:
      "Published Safety Score snapshot (V9 or legacy V8) for mentioned coins and universe grade distribution.",
    mentionedCoins:
      "Per-coin Safety Score records for stablecoins referenced in this digest edition.",
    grade:
      "Published Safety Score letter grade (e.g. `A`, `B+`, `NR`) for the mentioned coin.",
    pillars:
      "V9 Safety Score pillar snapshots (`backing`, `exit`, and `control`) for the mentioned coin.",
    exit:
      "V9 Exit pillar snapshot (`score`, `aggregationDisposition`, `pricedUnknown`, evidence level, freshness, reasons).",
    control:
      "V9 Control pillar snapshot (`score`, `aggregationDisposition`, `pricedUnknown`, evidence level, freshness, reasons).",
    reasonCodes:
      "Sorted list of V9 Safety Score machine-readable reason codes active on the mentioned coin.",
    caps:
      "Evaluated V9 Safety Score cap candidates (both binding and non-binding) for the mentioned coin.",
    bindingCap:
      "Single V9 Safety Score cap actively constraining the coin's published score, or null if uncapped.",
    gradeDistribution:
      "Map of Safety Score V9 letter grades to counts of tracked coins in that grade band.",
    provenance:
      "Safety Score publication identity and publication timestamp (`publishedAt` in Unix seconds UTC).",
    peg:
      "Legacy V8 Peg Stability dimension score (0-100), or null when unavailable.",
    liq:
      "Legacy V8 Liquidity dimension score (0-100), or null when unavailable.",
    medianGrade:
      "Legacy V8 median Safety Score letter grade across rated stablecoins.",
    aboveBCount:
      "Legacy V8 count of rated stablecoins scoring above a `B` grade.",
    fCount:
      "Legacy V8 count of rated stablecoins assigned an `F` grade.",
    yieldAnomalies:
      "Stablecoins exhibiting active yield anomaly warning signals captured for this digest edition.",
    apy7dAverage:
      "Mean of the trailing 7 days' APY observations in percentage points, or null when unmeasured.",
    warnings:
      "Active yield anomaly warning codes triggered for this stablecoin.",
    liquidityShifts:
      "Stablecoins with notable day-over-day DEX Liquidity Score or TVL changes.",
    currentScore:
      "Current composite DEX Liquidity Score (0-100) for the shifted coin.",
    previousScore:
      "Prior-day composite DEX Liquidity Score (0-100) used for comparison.",
    scoreDelta:
      "Signed day-over-day change (`currentScore - previousScore`) in DEX Liquidity Score points.",
    currentTvl:
      "Current admitted DEX pool TVL in USD for the shifted coin.",
    tvlChangePct:
      "Fractional day-over-day change in raw DEX TVL (e.g. `-0.42` for -42%), or null when unavailable.",
    expectedScoreDeltaFromTvl:
      "DEX Liquidity Score move implied solely by `tvlChangePct` under log-scale TVL depth, or null.",
    coverageClass:
      "DEX liquidity coverage provenance class of the newer observation (`primary` or `mixed`).",
    coverageConfidence:
      "Numeric confidence weight (0-1) of the DEX liquidity coverage observation.",
    supplyVelocity:
      "Coins showing notable 1-day and 7-day circulating supply acceleration or contraction.",
    coin:
      "Ticker symbol or identifier of the stablecoin in the supply velocity entry.",
    change1d:
      "Signed 1-day circulating supply change in USD.",
    change7d:
      "Signed 7-day circulating supply change in USD.",
    signal:
      "Classification label describing the observed supply velocity pattern.",
    resolvedDepegs:
      "Depeg incidents that recently recovered back to peg, summarized for this digest edition.",
    peakBps:
      "Maximum signed peg deviation in basis points reached before the incident recovered.",
    durationHours:
      "Total elapsed duration of the resolved depeg incident in hours.",
  },

  Shared_array_h0e1bfe252112: {
    key:
      "Unique exit-breakdown route key distinguishing this alternative route within the asset's Exit pillar.",
    routeId:
      "Canonical exit route identifier joining this alternative route to its route catalog entry.",
    routeFamily:
      "V9 exit route family (`dex-amm`, `dex-orderbook`, `issuer-redemption`, `protocol-redemption`, or `eventual-redemption`).",
    lane:
      "Execution lane category of the alternative exit route (`dex` or `redemption`).",
    label:
      "Human-readable display label identifying the venue, protocol, or redemption channel.",
    score:
      "Evaluated route score (0-100), or null when the route is excluded or represents a conversion step.",
    included:
      "True when this alternative route was eligible and included in Exit pillar scoring comparisons.",
    exclusionReason:
      "V9 reason code explaining why the alternative route was excluded from scoring, or null if included.",
    physicalToUsd:
      "Modelled physical-commodity-to-USD cash-out trace for commodity-redeemable assets when applicable.",
    routeSuspension:
      "Reviewed channel-level suspension record when this specific redemption rail is formally suspended.",
    channel:
      "Named redemption channel covered by the reviewed route suspension record.",
    suspendedAt:
      "ISO date (`YYYY-MM-DD`) when the channel suspension took effect.",
    reason:
      "Concise factual explanation of why the redemption channel was suspended.",
    sources:
      "Primary-source URLs and verbatim quotes substantiating the reviewed channel suspension.",
    payoutAssets:
      "Enumerated payout asset identities delivered by this alternative route, or null when unresolved.",
    conversion:
      "Conversion-step execution evidence when this entry models a non-independent asset conversion.",
    testedNotionalUsd:
      "Tested input trade notional in USD used to measure executable exit depth.",
    evidenceKind:
      "Classification of the underlying depth or terms evidence backing the conversion quote.",
    testedInput:
      "Measured gross input capacity paired with the exact tested notional size in USD.",
    executionCertificate:
      "On-chain or simulated execution certificate pinning model ID, generation, and observation timestamp.",
    confidenceFactor:
      "Minimum multiplier (0-1) across route confidence dimensions, or null when unscored.",
    confidenceDimensions:
      "Per-dimension confidence factors (`observation`, `model`, `capacityMethod`), or null when unavailable.",
    capacityEvidenceTier:
      "Evidence strength tier for route capacity (`live-direct`, `live-queue-proxy`, `documented`, `heuristic`, or `unknown`).",
    rawSameNotionalCostBps:
      "Unadjusted execution cost in basis points at the asset's stress notional, or null when unavailable.",
    capacityScoringHorizon:
      "Time horizon over which modeled route capacity is scored (`immediate`, `daily`, `queued`, `eventual`, or `unknown`).",
    settlementDelaySec:
      "Expected or upper-bound redemption settlement delay in seconds.",
    capacity:
      "Compact capacity summary (`executableUsd`, `requestedNotionalUsd`, `completionRatio`), or null when unavailable.",
    completionRatio:
      "Fraction (0-1) of the requested stress exit notional executable within the configured cost cap.",
  },

  Shared_accessPosture_backingFromLiveReserves_bindingCap_h95cccbd27a9e: {
    id:
      "Canonical Pharos stablecoin ID (lowercase kebab-case) for this Safety Score V9 card.",
    localCauseGaps:
      "Card-local table of canonical evidence-gap IDs referenced by numeric indices within this card.",
    foreignCauseGapRefs:
      "Sorted indices into the publication's `foreignCauseGaps` table naming inherited upstream gaps.",
    backingFromLiveReserves:
      "True when the asset's Backing reserve exposures were compiled from an accepted live-reserve snapshot.",
    reserveCompositionAdmission:
      "Diagnostic explanation when local reserve composition failed admission into V9 Backing scoring.",
    supply:
      "Circulating supply snapshot (`circulatingUsdAtEvaluation`, clock, and generation ID) pinned at evaluation.",
    dependencyCoverage:
      "Audited reserve-to-upstream dependency mapping rows including unverified or uncovered exposures.",
    score:
      "Published Safety Score V9 numeric score (0-100), or null on `not-rated` or `pipeline-gap` cards.",
    grade:
      "Published Safety Score V9 letter grade (`A+` through `F`, or `NR`), or null on `pipeline-gap`.",
    gradeHold:
      "Two-publication grade-stability hold details naming `rawGrade` and `heldFromGenerationId` while transitioning.",
    provisional:
      "Present as `true` when more than 50% of effective scoring weight is priced under bounded uncertainty.",
    unknownPricedWeightShare:
      "Fraction (0.5-1] of total effective scoring weight priced as bounded unknown when `provisional` is true.",
    localAuthorityExposure:
      "Display-only summary of worst local deployment authority quality and covered supply share.",
    qualityScore:
      "Weighted pillar mean quality score (0-100) before peg adjustment, or null when unrated or pipeline-gap.",
    pegMultiplier:
      "Historical peg-stability multiplier (0-1) applied to aggregated quality, or null when unrated or pipeline-gap.",
    pegAdjustedScore:
      "Post-deployment pre-cap score (0-100) after peg and deployment adjustments, or null when unrated.",
    pillars:
      "Three V9 quality pillar summaries (`backing`, `exit`, and `control`) with scores, dispositions, and reasons.",
    weakestPillar:
      "Lowest-scoring included pillar (`pillar` name and `score`), or null when unrated or pipeline-gap.",
    caps:
      "All evaluated V9 score cap candidates with source, limit, reason, and whether each cap binds.",
    bindingCap:
      "Single evaluated cap actively constraining the published score, or null when no cap binds.",
    nrReasons:
      "Explicit reasons explaining why the card is `not-rated` (`NR`); empty on rated and pipeline-gap cards.",
    reasonCodes:
      "Unique sorted list of all machine-readable V9 reason codes active on this card.",
    evidence:
      "Aggregate evidence level, freshness verdict, and public reason list summarizing card-wide evidence quality.",
    accessPosture:
      "Holder access posture across transferability, freeze exposure, primary exit, governance, and freeze look-through.",
    dependencies:
      "Evaluated serial, basket, and economic-role upstream dependencies with cycle flags and reason codes.",
    scoreTrace:
      "Full deterministic V9 scoring trace covering aggregation, stages, deployment risk, attribution, and adjustments.",
    breakdowns:
      "Component-level Backing, Exit, and Control pillar diagnostic breakdowns, or null on `not-rated` cards.",
    witnessTexts:
      "Optional card-local interned witness-text string table for compact wire transport of repeated strings.",
  },

  Shared_Union_h91c0d1b9538b: {
    selectionMethod:
      "Algorithm used to pick the primary yield source per coin (`confidence-weighted`).",
    benchmark:
      "Primary USD risk-free benchmark rate metadata used for baseline yield comparisons.",
    benchmarks:
      "Registry of currency-specific risk-free benchmark rate snapshots keyed by benchmark code.",
    dlPools:
      "Ingestion provenance for the DefiLlama yield-pool feed consumed during rankings publication.",
    mode:
      "Acquisition mode used for DefiLlama pool inputs (`dex-cache`, `direct-fetch`, or `unavailable`).",
    fallbackMode:
      "Identifier of the fallback ingestion strategy used for DefiLlama pools, or null on the primary path.",
    safetySnapshot:
      "Coverage and freshness provenance of the publish-time Safety Score snapshot paired into rankings.",
    maxAgeSeconds:
      "Maximum permitted age in seconds for the publish-time Safety Score snapshot before degradation.",
    liveSafetyHydration:
      "Request-time live Safety Score hydration provenance overlaying fresh ratings onto cached rankings.",
    fallback:
      "Present as `publish-time-snapshot` when live hydration fell back to the cached publish-time safety values.",
  },

  Shared_blocks_completeness_confidence_hc8ad42013b82: {
    scopeId:
      "Stable identifier of the reviewed reserve scope covered by this on-chain observation.",
    liabilityBookKey:
      "Canonical identifier of the issuer or protocol liability book matched against observed reserves.",
    deploymentRefs:
      "Normalized economic deployment keys (`chain:kind:address`) included in this on-chain observation scope.",
    confidence:
      "Reviewer verification tier for this on-chain reserve observation (`verified` or `unknown`).",
    sources:
      "Timestamped primary-source URLs and SHA-256 digests supporting this on-chain observation.",
    reviewedAtSec:
      "Unix-second (UTC) timestamp when the reviewer verified this on-chain observation record.",
    expiresAtSec:
      "Unix-second (UTC) expiration timestamp after which this observation review must be renewed.",
    sourceGeneration:
      "Identifier of the upstream snapshot or adapter generation from which this observation was compiled.",
    sourceSha256:
      "Lowercase SHA-256 hex digest of the canonical on-chain observation source payload.",
    completeness:
      "Coverage completeness of the on-chain observation relative to the liability book (`complete`, `partial`, or `unknown`).",
    obligations:
      "Reviewed list of reserve-scope obligations with `included`, `omitted`, or `unresolved` dispositions.",
    kind:
      "Discriminator identifying this reserve observation envelope as `onchain-observation`.",
    blocks:
      "Pinned finalized or safe blockchain block headers anchoring every on-chain quantity read.",
    quantities:
      "Exact raw on-chain contract call reads (deployment, selector, raw decimal amount, decimals) supporting reserves.",
    ratio:
      "Exact decimal reserve-to-liability ratio derived from pinned on-chain quantities, or null when uncomputed.",
    numerator:
      "Exact unsigned decimal string representing the observed reserve numerator.",
    denominator:
      "Exact unsigned decimal string representing the matched liability denominator.",
    unitBasis:
      "Accounting unit basis shared by `numerator` and `denominator` (e.g. token units or USD).",
  },

  Shared_completeness_confidence_deploymentRefs_h264c3d244e35: {
    scopeId:
      "Stable identifier of the reviewed reserve scope covered by this portfolio observation.",
    liabilityBookKey:
      "Canonical identifier of the issuer or protocol liability book matched against the observed portfolio.",
    deploymentRefs:
      "Normalized economic deployment keys (`chain:kind:address`) included in this portfolio observation scope.",
    confidence:
      "Reviewer verification tier for this portfolio reserve observation (`verified` or `unknown`).",
    sources:
      "Timestamped primary-source URLs and SHA-256 digests supporting this portfolio observation.",
    reviewedAtSec:
      "Unix-second (UTC) timestamp when the reviewer verified this portfolio observation record.",
    expiresAtSec:
      "Unix-second (UTC) expiration timestamp after which this observation review must be renewed.",
    sourceGeneration:
      "Identifier of the upstream report or adapter generation from which this observation was compiled.",
    sourceSha256:
      "Lowercase SHA-256 hex digest of the primary portfolio observation source artifact.",
    completeness:
      "Coverage completeness of the portfolio observation relative to the liability book (`complete`, `partial`, or `unknown`).",
    obligations:
      "Reviewed list of reserve-scope obligations with `included`, `omitted`, or `unresolved` dispositions.",
    kind:
      "Discriminator identifying this reserve observation envelope as `portfolio-observation`.",
    wholeAssetDenominator:
      "Whole-asset liability denominator anchoring portfolio reserve weights, or null when unavailable.",
    amount:
      "Exact unsigned decimal string representing the whole-asset denominator quantity.",
    unitBasis:
      "Accounting unit basis in which `amount` is denominated (e.g. `USD` or native token units).",
  },

  Shared_AUD_BRL_CAD_hb9436c409b4c: {
    USD:
      "USD 3-month U.S. Treasury Bill risk-free benchmark rate metadata.",
    USD_EFFR:
      "USD effective federal funds rate (EFFR) benchmark metadata, or null when unavailable.",
    EUR:
      "EUR 3-month compounded €STR risk-free benchmark metadata, or null when unavailable.",
    CHF:
      "CHF 3-month compounded SARON risk-free benchmark metadata, or null when unavailable.",
    GBP:
      "GBP 3-month compounded SONIA risk-free benchmark metadata, or null when unavailable.",
    JPY:
      "JPY overnight uncollateralized call rate (TONA proxy) benchmark metadata, or null when unavailable.",
    MXN:
      "MXN 28-day CETES primary auction benchmark metadata, or null when unavailable.",
    BRL:
      "BRL SELIC overnight annualized benchmark metadata, or null when unavailable.",
    AUD:
      "AUD Reserve Bank of Australia cash-rate target benchmark metadata, or null when unavailable.",
    CAD:
      "CAD Bank of Canada policy Bank Rate (proxy) benchmark metadata, or null when unavailable.",
    RUB:
      "RUB Central Bank of Russia key rate benchmark metadata, or null when unavailable.",
    TRY:
      "TRY BIST TLREF overnight benchmark metadata, or null when unavailable.",
    SGD:
      "SGD SORA benchmark metadata slot; currently null while no stable public feed is wired.",
  },

  Shared_array_ha8d1657d8bc0: {
    key:
      "Unique sorted component key identifying this Backing reserve exposure, residual, concentration, or mechanism row.",
    label:
      "Human-readable display label for the reserve slice or mechanism constraint.",
    source:
      "Backing component origin (`reserve-exposure`, `reserve-residual`, `reserve-concentration`, or `mechanism`).",
    score:
      "Component quality score (0-100), or null when excluded as an unscored diagnostic.",
    cause:
      "Evidence-gap cause taxonomy code (`A`, `B`, `C`, `U`, or `D`) when evidence limits this component, or null.",
    scoringDisposition:
      "How the component entered Backing aggregation (`included`, `excluded-pipeline`, `excluded-uncurated`, `bounded-uncertainty`, `measured-adverse`, or `not-applicable`).",
    effectiveScoringWeight:
      "Normalized weight (0-1) applied to this component in Backing evaluation; defaults to 0 when excluded.",
    wholeAssetWeight:
      "Share (0-1) of total asset backing represented by this slice before re-weighting, or null when unavailable.",
    weightedContribution:
      "Product of `score` and `effectiveScoringWeight` (0-100) contributed to the evaluated Backing score.",
    observationState:
      "Observation completeness of the underlying fact (`known`, `missing`, `stale`, `unsupported`, or `bounded-unknown`).",
    admittedScoreCeiling:
      "Admitted-price ceiling (0-100) binding an expired reviewed composition's residual or rewritten reserve slice.",
    factors:
      "Sub-factor score breakdown (`assetClass`, `liquidity`, `maturity`, `obligorConcentration`) for reserve exposures.",
  },

  Shared_ageSeconds_currency_fallbackMode_h35be08bc6f53: {
    key:
      "Canonical yield benchmark series key (`USD`, `USD_EFFR`, `EUR`, `CHF`, `GBP`, `JPY`, `MXN`, `BRL`, `AUD`, `CAD`, `RUB`, `TRY`, or `SGD`).",
    label:
      "Human-readable display name of the risk-free benchmark series (e.g. `USD 3M T-Bill`).",
    currency:
      "ISO 4217 currency code in which this benchmark rate is quoted.",
    rate:
      "Annualized risk-free benchmark rate in percentage points (e.g. `4.25` for 4.25%).",
    recordDate:
      "ISO publication date (`YYYY-MM-DD`) of the underlying central-bank or market rate print, or null when unknown.",
    source:
      "Upstream data provider identifier supplying this benchmark rate print (e.g. FRED, ECB, BoE).",
    isFallback:
      "True when a fallback benchmark value was substituted because the live primary feed was unavailable.",
    fallbackMode:
      "Machine-readable fallback mode used when `isFallback` is true, or null on live reads.",
    isProxy:
      "True when the series is an administered or proxy policy rate rather than a direct overnight benchmark.",
    maxFetchAgeSec:
      "Maximum allowed age in seconds for the fetched benchmark cache before staleness triggers.",
    maxRecordAgeSec:
      "Per-series maximum allowed age in seconds for `recordDate`, accounting for market holiday cadences.",
    recordAgeSec:
      "Elapsed age in seconds of `recordDate` at publication time, or null when `recordDate` is absent or unparseable.",
  },

  Shared_Union_hfa7f8aec4149: {
    method:
      "Pillar aggregation formula identifier (`smooth-bounded-headroom`).",
    score:
      "Aggregated quality score (0-100) bounded between `weakestScore` and `weightedPillarMean`.",
    weightedPillarMean:
      "Weighted arithmetic mean (0-100) across included and priced-unknown pillars using `effectiveScoringWeights`.",
    weakestPillar:
      "Name of the lowest-scoring quality pillar (`backing`, `exit`, or `control`) anchoring headroom.",
    weakestScore:
      "Numeric score (0-100) of `weakestPillar`.",
    headroom:
      "Configured smooth-bounded headroom parameter (0-100] limiting how far aggregate score may rise above `weakestScore`.",
    includedPillars:
      "Sorted list of quality pillars (`backing`, `exit`, `control`) with measured scores included in aggregation.",
    excludedPillars:
      "Sorted list of quality pillars excluded from direct measurement due to pipeline gaps or unavailability.",
    pricedUnknownPillars:
      "Optional entry for an excluded pillar priced under `C` or `U` bounded uncertainty rather than re-weighted out.",
    effectiveScoringWeights:
      "Normalized pillar weights (`backing`, `exit`, `control`) summing to 1 used in `weightedPillarMean`.",
    supportCeiling:
      "Upper score bound (0-100) equal to `weightedPillarMean` supported by the evaluated pillars.",
  },

  Shared_affiliatedAggregateShareBps_affiliatedUnilateralRouteCount_censusReconciliationCount_h82ecd68d453c: {
    observationState:
      "Whether governance voting power distribution was fully reconciled (`known` or `unknown`).",
    qualified:
      "True when voting control passed every governance decentralization and census reconciliation gate.",
    largestSingleControllerShareBps:
      "Voting share of the largest single controller in basis points (0-10000), or null when unknown.",
    affiliatedAggregateShareBps:
      "Combined voting share of affiliated controllers in basis points (0-10000), or null when unknown.",
    affiliatedUnilateralRouteCount:
      "Count of governance routes where affiliated holders can pass proposals unilaterally.",
    unknownAboveThresholdVoteOwnershipControllerCount:
      "Count of above-threshold voting controllers whose beneficial ownership remains unknown.",
    otherHolderVoteOperatorControllerCount:
      "Count of controllers able to operate or vote tokens belonging to other holders.",
    privilegedVoteCreation:
      "Whether privileged actors can mint or create voting power (`none`, `governor-only`, `independent`, or `unknown`).",
    forcedDelegation:
      "Whether voting power can be forcibly delegated without holder consent (`none`, `governor-only`, `independent`, or `unknown`).",
    censusReconciliationCount:
      "Total number of voting-power census reconciliations evaluated across governance routes.",
    unreconciledCensusCount:
      "Number of voting-power census checks that failed exact pinned-supply conservation.",
  },

  Shared_assessedAt_attemptId_fetchAgeSec_h571c2525d752: {
    stale:
      "True when the reserve snapshot exceeds its fetch or source-age freshness budget or has an invalid clock.",
    staleReasons:
      "Machine-readable staleness causes (`fetch-age`, `source-age`, or `invalid-fetch-clock`).",
    attemptId:
      "Unique sync attempt identifier that produced this reserve snapshot, or null when unrecorded.",
    fetchAgeSec:
      "Elapsed seconds between `fetchedAt` and `assessedAt`, or null when `fetchedAt` is unavailable.",
    fetchBudgetSec:
      "Maximum allowed fetch age in seconds for this reserve adapter before staleness.",
    freshnessMode:
      "Reserve adapter freshness verification mode (`verified`, `unverified`, `not-applicable`), or null when unknown.",
    sourceFreshnessInvalid:
      "True when the upstream source timestamp is missing, malformed, or future-dated relative to policy.",
    sourceTimestamp:
      "Upstream source publication or block timestamp in Unix seconds (UTC), or null when unavailable.",
    sourceAgeSec:
      "Elapsed seconds between `sourceTimestamp` and `assessedAt`, or null when `sourceTimestamp` is unavailable.",
    sourceAgeBudgetSec:
      "Effective maximum allowed source age in seconds for this reserve feed, or null when not applicable.",
    sourceAgeBudgetCap:
      "Policy tier setting `sourceAgeBudgetSec` (`scoring`, `adapter`, or `fetch-budget`), or null when unbudgeted.",
  },

  Shared_adverseAttribution_aggregation_boundedUncertaintyAttribution_h2675a2eb5239: {
    legacyAliases:
      "Semantic mapping documenting how top-level V9 card fields map to score-trace stage names.",
    aggregation:
      "Smooth-bounded-headroom pillar aggregation trace, or null when the card is unrated or pipeline-gap.",
    stages:
      "Ordered numeric score pipeline from `weightedPillarMean` through peg, deployment, and cap stages.",
    deploymentRisk:
      "Holder-slice exposure-weighted deployment risk trace with attributed adjustments and unresolved exposures.",
    adverseAttribution:
      "Causal attribution ledger listing measured adverse factors lowering the asset's score.",
    evidenceResponsibility:
      "Limiting-fact cause ledger attributing evidence gaps across responsibility owners and documentation classes.",
    wrapperParentLimit:
      "Wrapper or concentrated-collateral parent score ceiling applied to this asset, or null when inapplicable.",
    scoreAdjustments:
      "Ordered list of additive asset-level score adjustments (e.g. market-anchor longevity premium).",
    boundedUncertaintyAttribution:
      "Causal attribution ledger listing `C` and `U` bounded-uncertainty penalties applied to the score.",
    providerRowExclusions:
      "Reviewed provider supply rows excluded from deployment attribution on this card when present.",
  },

  Shared_authority_controlKey_diagnostics_hcbb13a19e23a: {
    controlKey:
      "Unique sorted identifier of the evaluated deployment control surface (mint, upgrade, oracle, or bridge).",
    authority:
      "Compiled cryptographic authority governing this control surface, or null when immutable or absent.",
    authorityKey:
      "Canonical identifier of the controlling authority (deployment key or `consensus:hyperliquid`).",
    model:
      "Authority-ladder model (`none`, `eoa`, `multisig`, `governance`, `contract`, `issuer-backend`, `validator-quorum`, `chain-consensus`, or `unknown`).",
    threshold:
      "Uniform M-of-N signing quorum (`required` of `total` signers), or null when non-multisig or weighted.",
    weightedQuorum:
      "Weighted multisig quorum specification when signer weights are non-uniform.",
    sameChainSystemTransport:
      "Same-chain system transport binding (Hyperliquid Core/EVM mapping) required for `chain-consensus`.",
    diagnostics:
      "Diagnostic messages or reconciliation warnings recorded for this control authority.",
    executionPaths:
      "Enumerated contract execution paths reachable by this authority (target, entrypoints, activation, reach, capabilities).",
  },

  Shared_appliedPoints_configuredPoints_kind_h879e520608f4: {
    source:
      "Origin category of this score adjustment (`asset-premium`).",
    kind:
      "Specific asset-premium rule identifier (`market-anchor-longevity`).",
    label:
      "Human-readable display label describing the applied score adjustment.",
    configuredPoints:
      "Maximum positive adjustment points (0-20] configured by policy for this premium rule.",
    appliedPoints:
      "Actual positive adjustment points (0-20] added to the score stage.",
    scoreBefore:
      "Continuous score (0-100) immediately before applying this adjustment.",
    scoreAfter:
      "Continuous score (0-100) immediately after applying this adjustment.",
    publishedScoreBefore:
      "Published rounded score (0-100) that would have applied without this adjustment.",
    publishedScoreAfter:
      "Published rounded score (0-100) after applying this adjustment.",
  },

  Shared_cause_causeGapRefs_effectiveScoringWeight_hd439195c7ef1: {
    key:
      "Canonical Exit pillar component key (`access`, `settlement`, `executionCertainty`, `capacity`, `outputAssetQuality`, or `cost`).",
    label:
      "Human-readable display name of this Exit route scoring component.",
    score:
      "Evaluated component score (0-100), or null when excluded as an unscored diagnostic.",
    cause:
      "Evidence-gap cause taxonomy code (`A`, `B`, `C`, `U`, or `D`) when evidence limits this component, or null.",
    scoringDisposition:
      "How the component entered route scoring (`included`, `excluded-pipeline`, `excluded-uncurated`, `bounded-uncertainty`, `measured-adverse`, or `not-applicable`).",
    effectiveScoringWeight:
      "Normalized weight (0-1) actually applied to this component after exclusions; defaults to 0 when excluded.",
    weight:
      "Policy-configured base weight (0-1) assigned to this Exit route component before exclusions.",
    weightedContribution:
      "Product of `score` and `effectiveScoringWeight` (0-100) contributed to the primary route score.",
  },

  Shared_Union_h27a717eb5833: {
    reviewedAt:
      "Unix-second (UTC) timestamp when this scheduled market-closure calendar review was recorded.",
    calendarId:
      "Identifier of the trading or business calendar establishing the scheduled market closure.",
    reason:
      "Machine-readable closure cause (`market-closed`) suppressing price-gap alert escalation.",
    lane:
      "Pricing or quote lane affected by the scheduled market closure.",
    owner:
      "Operator or review owner accountable for maintaining the market-hours calendar entry.",
    reviewReason:
      "Human-readable justification explaining why the asset's price feed pauses during this calendar window.",
    sources:
      "Primary-source URLs documenting the exchange or market trading hours.",
    reviewDeadline:
      "Unix-second (UTC) deadline by which the scheduled-closure review must be renewed.",
  },

  Shared_aggregationDisposition_causeGapRefs_components_h8e65a73eb75c: {
    aggregationDisposition:
      "Whether this pillar entered card aggregation (`included`, `excluded-a-b`, or `unavailable`); defaults to `included`.",
    supportedComponentKeys:
      "List of component keys providing measured scoring support within this pillar.",
    score:
      "Published pillar score (0-100), or null when excluded, unavailable, or unrated.",
    evidenceLevel:
      "Qualitative strength of evidence backing this pillar (`strong`, `adequate`, `limited`, or `insufficient`).",
    freshness:
      "Freshness verdict for the pillar's underlying evidence (`current`, `stale`, or `unknown`).",
    components:
      "Ordered list of evaluated component keys or witness identifiers within this pillar.",
    reasons:
      "Deduplicated public reason entries explaining penalties, limits, or exclusions on this pillar.",
  },

  Shared_dewsBand_dewsScore_liquidityScore_h67fca70d8f8b: {
    dewsBand:
      "Qualitative DEWS stress band (`CALM` to `DANGER`) captured alongside the DDR event, or null when unavailable.",
    dewsScore:
      "DEWS early-warning stress score (0-100) captured alongside the DDR event, or null when unavailable.",
    safetyContext:
      "Safety Score publication identity binding status and provenance captured for this DDR context.",
    status:
      "Safety Score identity binding status (`v9-identified`, `identity-missing`, `identity-mismatch`, `unsupported-model`, or `cache-unavailable`).",
    reason:
      "Machine-readable explanation when Safety Score context is degraded or unmatched, or null when identified.",
    identity:
      "Pinned Safety Score publication identity bound to `safetyGrade` and `safetyScore`, or null when unavailable.",
    mintSurge:
      "True when abnormal mint expansion occurred into the depeg break, or null when supply coverage is missing.",
  },

  Shared_assetKeys_basketWeights_currency_hcd48b43a87ed: {
    kind:
      "Exit route output class (`tracked-stablecoin`, `fiat`, `collateral`, `physical-commodity-delivery`, `unresolved-asset`, `unresolved-basket`, or `unknown`).",
    currency:
      "ISO currency code delivered on a `fiat` redemption output.",
    sameNotionalEligible:
      "Explicitly `false` on physical-commodity delivery routes that cannot claim same-notional USD settlement.",
    unboundedDeliveryCap:
      "Upper quality score cap (0-100) applied to physical-commodity delivery lacking bounded settlement terms.",
    trackedAssetIds:
      "Canonical Pharos stablecoin IDs delivered when output is one or more tracked stablecoins.",
    assetKeys:
      "Canonical output asset identifiers (up to 32, e.g. `commodity:xau` or token keys) delivered by the route.",
    basketWeights:
      "Normalized payout asset weights (`assetId`, `symbol`, `weight` in 0-1) for multi-asset basket outputs.",
  },

  Shared_Union_h4c609d8e69d4: {
    parentKind:
      "Relationship triggering the parent score ceiling (`serial` wrapper or `concentrated-collateral`).",
    parentAssetId:
      "Canonical Pharos stablecoin ID of the scored upstream parent asset constraining this card.",
    parentScore:
      "Published score (0-100) of the constraining upstream parent asset.",
    form:
      "Wrapper risk form (`pure`, `senior-tranche`, `native-staked`, `strategy-vault`, `bond-maturity`, or `risk-absorption`).",
    appliedDiscount:
      "Score deduction in points (0-100) subtracted from `parentScore` according to `form`.",
    limit:
      "Resulting maximum score ceiling (0-100), equal to `max(0, floor(parentScore - appliedDiscount))`.",
  },

  Shared_array_h3099887cdf6d: {
    key:
      "Backing sub-group identifier (`reserves` or `mechanism`).",
    label:
      "Human-readable display name of the Backing sub-group.",
    score:
      "Evaluated score (0-100) for this Backing sub-group, or null when excluded as a diagnostic.",
    cause:
      "Evidence-gap cause taxonomy code (`A`, `B`, `C`, `U`, or `D`) limiting this group, or null.",
    scoringDisposition:
      "How the group entered Backing evaluation (`included`, `excluded-pipeline`, `excluded-uncurated`, `bounded-uncertainty`, `measured-adverse`, or `not-applicable`).",
    effectiveScoringWeight:
      "Normalized weight (0-1) applied to this Backing sub-group; defaults to 0 when excluded.",
  },

  Shared_array_he8e03ab9b784: {
    upstreamAssetId:
      "Canonical Pharos stablecoin ID of the required serial upstream parent asset.",
    score:
      "Evaluated score (0-100) of the serial upstream parent, or null when not-rated or pipeline-gap.",
    blocked:
      "True when serial dependency inheritance was blocked (e.g. unrated upstream or dependency cycle).",
    dependencyType:
      "Structural dependency class linking the asset to its parent (`wrapper`, `mechanism`, or `collateral`).",
    wrapperForm:
      "Wrapper risk structure (`pure`, `senior-tranche`, `native-staked`, `strategy-vault`, `bond-maturity`, `risk-absorption`), or null.",
    provenance:
      "Source, evidence date, and intermediary provenance backing this serial dependency edge.",
  },

  Shared_expectedCount_notRatedCount_notRatedIds_hfd993176f6bf: {
    expectedCount:
      "Total number of tracked stablecoins expected in this Safety Score V9 publication cohort.",
    ratedCount:
      "Number of cohort assets publishing a numeric V9 Safety Score (`ratingStatus: \"rated\"`).",
    notRatedCount:
      "Number of cohort assets legitimately withheld as `not-rated` (`NR`, e.g. tokenized funds or insufficient evidence).",
    notRatedIds:
      "Unique sorted list of Pharos stablecoin IDs with `ratingStatus: \"not-rated\"`.",
    pipelineGapCount:
      "Number of cohort assets withheld specifically due to an upstream pipeline gap (`ratingStatus: \"pipeline-gap\"`).",
    pipelineGapIds:
      "Unique sorted list of Pharos stablecoin IDs with `ratingStatus: \"pipeline-gap\"`.",
  },

  Shared_actualEndedAt_actualRemainingSec_kind_ha55c65b90c3c: {
    reviewedAt:
      "Unix-second (UTC) timestamp when this DDRR actual-outcome record was reviewed.",
    kind:
      "Observed post-lock incident outcome (`recovered`, `terminal`, `orphan_closed`, `still_open`, `source_missing`, `data_issue`, or `invalidated`).",
    actualEndedAt:
      "Unix-second (UTC) timestamp when the depeg incident recovered or terminated, or null while open or unknown.",
    actualRemainingSec:
      "Actual elapsed seconds from prediction lock to incident resolution, or null while unresolved or unknown.",
    terminalEvidenceAt:
      "Unix-second (UTC) timestamp of verified terminal collapse or wind-down evidence, or null when non-terminal or unknown.",
    terminalEvidenceInterval:
      "Bounded Unix-second (UTC) interval (`start`, `end`) bracketing imprecise terminal evidence, or null.",
    terminalEvidencePrecision:
      "Calendar granularity of `terminalEvidenceAt` (`day`, `month`, or `unknown`), or null when non-terminal.",
  },

  Shared_effectiveExitScore_feeBps_immediateCapacityRatio_h698880bb0695: {
    symbol:
      "Ticker symbol of the stablecoin.",
    effectiveExitScore:
      "Combined exitability score (0-100) blending primary redemption backstop and DEX liquidity, or null when unrated.",
    immediateCapacityRatio:
      "Immediately redeemable capacity as a fraction (0-1) of circulating supply, or null when unavailable.",
    queueEnabled:
      "True when the primary redemption rail uses an asynchronous withdrawal queue.",
    settlementDelaySec:
      "Expected or upper-bound redemption settlement delay in seconds, or null when unknown.",
    slippage1mBps:
      "Estimated DEX execution slippage in basis points for a $1,000,000 sell trade, or null when unavailable.",
  },

  Shared_chain_finality_hash_hc01159a9ee7d: {
    chain:
      "Canonical Pharos blockchain network identifier on which this block was observed.",
    number:
      "On-chain block height anchoring the pinned reserve state read.",
    hash:
      "66-character `0x`-prefixed block hash cryptographically pinning the observed chain state.",
    timestamp:
      "On-chain block timestamp in Unix seconds (UTC).",
    finality:
      "Consensus finality commitment level of the pinned block (`safe` or `finalized`).",
  },

  Shared_ageSec_currentDeviationBps_currentDeviationObservedAtSec_hadbbf03bacef: {
    currentEventId:
      "Live database ID of the currently matched depeg event row, or null when the source event is missing.",
    currentDeviationObservedAtSec:
      "Unix-second (UTC) source observation timestamp of the live `currentDeviationBps` quote.",
    eventState:
      "Live lifecycle state of the underlying depeg event (`active`, `closed_pending_review`, `source_event_missing`, or `event_invalidated`).",
    stale:
      "True when the live overlay is older than its freshness threshold or could not be refreshed.",
    degradedReason:
      "Machine-readable reason why live overlay refresh degraded, or null when healthy.",
  },

  Shared_decimals_deploymentRef_key_hcdd5e0aa5ebc: {
    key:
      "Logical identifier naming this pinned on-chain reserve quantity read.",
    deploymentRef:
      "Normalized economic deployment key (`chain:kind:address`) of the queried contract.",
    selector:
      "ABI function selector or read method identifier invoked on the target contract.",
    rawAmount:
      "Exact unsigned decimal integer string returned by the contract before decimal scaling.",
    decimals:
      "Token or accounting decimal precision (0-36) scaling `rawAmount`.",
  },

  Shared_documentation_issuer_obligations_h7cdd4a0eb0f9: {
    questions:
      "Total published Safety Score V9 open-evidence questions (`open + issuer + documentation`).",
    open:
      "Count of headline actionable open-evidence questions owned by Pharos pipelines, curation, or research.",
    issuer:
      "Count of evidence questions attributable to verified issuer nondisclosure.",
    documentation:
      "Count of evidence questions classified strictly in the documentation-inventory bucket.",
    obligations:
      "Total distinct underlying evidence obligations summed across all open-evidence questions.",
  },

  Shared_Union_hc66349701226: {
    reviewedAt:
      "Unix-second (UTC) timestamp when this active-price coverage gap acknowledgement was reviewed.",
    owner:
      "Operator or reviewer accountable for this acknowledged active-price coverage gap.",
    reason:
      "Human-readable justification explaining why the missing live price is temporarily acknowledged.",
    sources:
      "Primary-source URLs substantiating the acknowledged price-coverage gap.",
    expiresAt:
      "Unix-second (UTC) expiration timestamp after which the price gap resumes alert eligibility.",
  },

  Shared_Union_h5f1e56d163d8: {
    nativeSupplyRaw:
      "Exact unsigned raw integer circulating native supply denominator used for keeper reward screening, or null.",
    maxFixedRewardRaw:
      "Exact unsigned raw integer maximum single fixed keeper reward mint amount, or null.",
    maxRepeatRewardRawPer86400Sec:
      "Exact unsigned raw integer maximum repeated keeper reward mintable per 86,400 seconds (24h), or null.",
    nativeUnits:
      "Unit basis label describing the raw integer scale of the keeper supply screen fields.",
  },

  Shared_array_h9806a47bd6c8: {
    source:
      "Originating V9 evaluation stage (`active-depeg`, `parent-score`, `peg-performance`, `pillar-score`, `reason`, `structural-signal`, or `realized-holder-loss`).",
    path:
      "Structured attribution path locating the exact adverse fact, pillar, or parent reference.",
    message:
      "Concise human-readable description of the measured adverse factor lowering the score.",
    responsibility:
      "Fixed responsibility classification (`measured-adverse`) distinguishing observed risk from evidence gaps.",
  },

  Shared_address_chain_chainName_h935102c3320c: {
    chain:
      "Canonical Pharos chain slug identifying the blockchain network (e.g. `ethereum`, `arbitrum`).",
    address:
      "Checksummed or canonical token contract address on the deployment chain.",
    decimals:
      "ERC-20 or native token decimal precision, or null when unrecorded.",
    role:
      "Deployment classification on this chain (`canonical` official deployment or `traded` bridged/secondary token).",
  },

  Shared_evidenceId_gateId_observedAtSec_hadd7bcc1a4e8: {
    gateId:
      "Identifier of the pre-execution redemption gate checked for this route certificate.",
    verdict:
      "Gate evaluation outcome (`passed`, `closed`, `unsupported`, or `unavailable`).",
    evidenceId:
      "Identifier of the evidence artifact supporting this execution gate verdict.",
    reason:
      "Machine-readable reason explaining a non-`passed` gate verdict, or null when `passed`.",
  },

  Shared_classificationWarning_criticalLaneHealthy_freshnessStatus_ha8a7bd50b484: {
    lastSuccessfulSyncAt:
      "Unix-second (UTC) timestamp of the most recent successful mint/burn ingestion sync, or null when unknown.",
    warning:
      "Human-readable freshness or scan-coverage warning for mint/burn flows, or null when healthy.",
    classificationWarning:
      "Warning explaining degraded or unavailable Safety Score classification for flight-to-quality buckets, or null.",
    criticalLaneHealthy:
      "True when the critical-tier Ethereum mint/burn sync lane is healthy and within its freshness budget.",
  },

  Shared_datums_facts_questions_h0c2614c01fbd: {
    questions:
      "Count of distinct open-evidence questions classified in the documentation bucket.",
    datums:
      "Total documentation-classified evidence datums (obligations) across the publication.",
    facts:
      "Count of underlying evidence facts mapped to documentation-classified datums (never exceeding `datums`).",
    reasons:
      "Unique sorted breakdown of documentation-classification reason codes and their datum counts.",
  },

  Shared_ageDays_currentBps_mcapUsd_h2650ead469a4: {
    symbol:
      "Ticker symbol of the stablecoin carrying a chronic ongoing depeg condition.",
    ageDays:
      "Elapsed duration of the ongoing depeg incident in days.",
    currentBps:
      "Current signed peg deviation in basis points (100 bps = 1%).",
    peakBps:
      "Peak signed peg deviation in basis points reached during the ongoing incident.",
  },

  Shared_policy_version_hdeeaabf13e9a: {
    version:
      "Safety Score V9 methodology version string governing this publication response.",
    policy:
      "Applied Safety Score V9 policy bundle metadata (`id` and `semanticDigest`).",
    id:
      "Identifier of the Safety Score V9 policy bundle governing this evaluation.",
    semanticDigest:
      "Lowercase 64-character SHA-256 hex digest pinning the exact semantic Safety Score V9 policy ruleset.",
  },

  Shared_Union_hb42955f5ee7b: {
    ecosystem:
      "Underlying protocol or collateral ecosystem where yield-source risk is concentrated.",
    severity:
      "Reviewed concentration risk severity tier (`low`, `medium`, or `high`).",
    note:
      "Concise analyst explanation of the ecosystem dependency concentration risk.",
  },

  Shared_array_h435060ee0598: {
    upstreamAssetId:
      "Canonical Pharos stablecoin ID of the upstream asset in this economic dependency role.",
    economicRole:
      "V9 economic dependency role (`serial-claim`, `basket-exposure`, `exit-dependency`, `control-operator`, or `oracle-nav`).",
    weight:
      "Exposure share (0-1) attributed to this upstream asset under the named economic role.",
  },

  Shared_autoRepaired_parentIncidentKey_repairSources_he76fde1e2971: {
    autoRepaired:
      "Present as `true` when the underlying DDRR incident record underwent automated source-event repair.",
    repairSources:
      "Non-empty list of data sources or repair passes that corrected the underlying incident record.",
    parentIncidentKey:
      "Canonical incident key of the parent depeg incident when this row was merged or split from another.",
  },

  Shared_id_reasons_state_h20b9b8466952: {
    id:
      "Public status component identifier (`website-api`, `stablecoin-data`, `charts`, `risk-signals`, `safety-scores`, `liquidity`, `yield`, `mint-burn`, `blacklist`, or `data-refresh`).",
    state:
      "Component availability state at this transition (`operational`, `delayed`, `degraded`, or `outage`).",
    reasons:
      "Machine-readable cause codes explaining a non-operational component state; empty when operational.",
  },

  Shared_capacityMethod_model_observation_hf4897fee30c7: {
    observation:
      "Confidence multiplier and causal gaps for the freshness and directness of exit-route observations.",
    model:
      "Confidence multiplier and causal gaps for the execution or pricing model estimating exit slippage.",
    capacityMethod:
      "Confidence multiplier and causal gaps for the method measuring executable redemption or DEX capacity.",
  },

  Shared_causes_excludedPillars_reasonCode_hea4c67bc338d: {
    reasonCode:
      "Fixed partial-evidence marker (`partial-evidence-pipeline-gap`) indicating A/B exclusions on a rated asset.",
    excludedPillars:
      "Sorted list of quality pillars (`backing`, `exit`, `control`) excluded from aggregation due to pipeline or curation gaps.",
    causes:
      "Sorted evidence-gap cause codes (`A` pipeline or `B` uncurated) behind the partial-evidence state.",
  },

  Shared_apy30dDelta_calculationMode_confidenceTier_h580f09625bc3: {
    apy30dDelta:
      "Signed 30-day APY difference in percentage points relative to the selected primary yield source.",
    rejectionReasonCode:
      "Reason this alternative yield source was not selected (`thinner`, `stale`, `lower-confidence`, `rewards-only`, `smaller`, or `unspecified`).",
    selectionRank:
      "1-based rank assigned to this candidate source during confidence-weighted yield selection.",
  },

  Shared_affected_state_title_hef0b1bc28b01: {
    state:
      "Overall reader-facing Pharos platform status (`operational`, `delayed`, `degraded`, `partial-outage`, or `major-outage`).",
    title:
      "Plain-language headline summarizing current platform availability for readers.",
    affected:
      "Non-operational public status component IDs ordered worst-first; empty when operational.",
  },

  Shared_Union_hb10d01a56cad: {
    cohort:
      "Root stablecoin IDs and selection rule defining the stress-test scenario cohort.",
    scenarios:
      "Evaluated contagion stress scenarios (up to 45) with shocks, assumptions, modeled score deltas, and failures.",
  },

  Shared_Union_h57c8565a24b5: {
    lower:
      "Lower Wilson confidence interval bound (0-1) on the horizon resolution probability.",
    upper:
      "Upper Wilson confidence interval bound (0-1) on the horizon resolution probability.",
  },

  Shared_array_h2f27d7c3743e: {
    kind:
      "Failure-domain category (`reserve-issuer`, `reserve-custodian`, `mint-control`, `upgrade-control`, `oracle-feed`, `bridge-route`, `redemption-rail`, `output-asset`, `chain`, or `dex-protocol`).",
    key:
      "Canonical entity, contract, or infrastructure identifier within the failure-domain category.",
  },

  Shared_chainId_currentUsd_observedAt_h4b79845d8e9b: {
    currentUsd:
      "On-chain circulating or total supply in USD read directly for this missing provider chain leg.",
    source:
      "Reviewed on-chain read method (`onchain-total-supply` or `onchain-circulating-supply` excluding named wallets).",
  },

  Shared_cause_causeGapRefs_factor_ha34901442968: {
    factor:
      "Confidence scaling multiplier (0-1) applied to this exit-route confidence dimension; always 1 for A/B gaps.",
    cause:
      "Evidence-gap cause taxonomy code (`A`, `B`, `C`, `U`, or `D`) when this factor is reduced or diagnostic, or null.",
  },

  Shared_knownCount_unavailableCount_h9cb11e6c0d81: {
    knownCount:
      "Number of blacklist events in this bucket carrying a resolved USD balance valuation.",
    unavailableCount:
      "Number of blacklist events in this bucket whose USD valuation could not be resolved (never counted as zero).",
  },

  Shared_items_semantics_h4e8a61596a0f: {
    semantics:
      "Fixed adverse-attribution contract version identifier (`causal-measured-adverse-v1`).",
    items:
      "Unique sorted list of measured adverse factors causally reducing this asset's V9 Safety Score.",
  },

  Shared_quote_url_hc7543bc590a8: {
    url:
      "Primary-source HTTP/HTTPS URL documenting the redemption channel suspension.",
    quote:
      "Verbatim excerpt from `url` attesting the suspension terms and effective date.",
  },

  Shared_observedAt_quantity_hab5125a1f4cc: {
    quantity:
      "Observed circulating supply in native token units at the pinned supply checkpoint.",
  },
};
