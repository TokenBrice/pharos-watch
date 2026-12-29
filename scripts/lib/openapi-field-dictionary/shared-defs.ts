import type { SchemaDictionaryFragment } from "./types";

/**
 * Field overrides targeting `<ComponentName>.<fieldName>` and
 * exact dotted paths inside named OpenAPI component schemas.
 */
export const SHARED_DEFS_DICTIONARY: SchemaDictionaryFragment = {
  paths: {
    "FluidDexUncappedZeroQuote.directZeroProof.blockHash":
      "Pinned block hash of the direct pool call.",
    "FluidDexUncappedZeroQuote.directZeroProof.target":
      "Fluid DEX pool contract that received the direct call.",
    "FluidDexUncappedZeroQuote.directZeroProof.callData":
      "ABI-encoded `swapIn` call data sent to the pool.",
    "FluidDexUncappedZeroQuote.directZeroProof.returnData":
      "Raw revert data returned by the pool.",
    "StabilityIndexDailyProvenance.componentSampleCounts.severity":
      "Count of intraday PSI samples contributing to the daily average severity sub-score.",
    "StabilityIndexDailyProvenance.componentSampleCounts.breadth":
      "Count of intraday PSI samples contributing to the daily average breadth sub-score.",
    "StabilityIndexDailyProvenance.componentSampleCounts.stressBreadth":
      "Count of intraday PSI samples contributing to the daily average stress-breadth sub-score.",
    "StabilityIndexDailyProvenance.componentSampleCounts.trend":
      "Count of intraday PSI samples contributing to the daily average trend sub-score.",
    "PriceDerivation.cachedVaultRate.rate":
      "Cached ERC-4626 vault exchange rate multiplying the parent asset quote.",
    "PriceDerivation.cachedVaultRate.rateObservedAt":
      "Unix-second (UTC) timestamp when the cached vault exchange rate was originally observed.",
    "SupplyChainGuardEntry.reviewedExclusion.reason":
      "Exclusion review marker (`reviewed-excluded`) for a broken upstream provider chain feed.",
    "SupplyChainGuardEntry.reviewedExclusion.expiresAt":
      "Unix-second (UTC) expiration timestamp of the reviewed chain exclusion.",
    "SupplyChainGuardEntry.reviewedExclusion.quarantinedSince":
      "Unix-second (UTC) timestamp when the excluded chain drop was first quarantined.",
    "SupplyChainGuardEntry.reviewedExclusion.reviewedAt":
      "Unix-second (UTC) timestamp when the reviewed chain exclusion was recorded.",
  },
  schemas: {
    MethodologyEnvelope: {
      version: "Pharos methodology version string active for this response.",
      versionLabel: "Human-readable formatted methodology version label (e.g. `v10.01`).",
      currentVersion: "Latest canonical Pharos methodology version string.",
      currentVersionLabel: "Human-readable formatted label for the latest canonical methodology version.",
      changelogPath: "Site path to the public methodology changelog document.",
      asOf: "Effective timestamp in Unix seconds (UTC) for the methodology envelope.",
      isCurrent: "True when the response methodology matches the latest canonical version.",
    },
    FreshnessDistribution: {
      fresh: "Count of tracked rows within the fresh age threshold.",
      degraded: "Count of tracked rows in the degraded age band.",
      stale: "Count of tracked rows past the staleness threshold.",
    },
    SafetyGradeEntry: {
      id: "Canonical Pharos stablecoin ID.",
      score: "Published Safety Score numeric value (0-100), or null on not-rated or pipeline-gap.",
      grade: "Published Safety Score letter grade (e.g. `A`, `B+`, `NR`), or null on pipeline-gap.",
      provisional: "Present as `true` when more than 50% of effective scoring weight is priced under bounded uncertainty.",
      unknownPricedWeightShare: "Fraction (0.5-1] of total effective scoring weight priced as bounded unknown when `provisional` is true.",
      gradeHold: "Two-publication grade-stability hold details naming `rawGrade` and `heldFromGenerationId` while transitioning.",
    },
    SafetyScoreHistoryPoint: {
      date: "Unix-second (UTC) timestamp when this historical Safety Score grade was recorded.",
      grade: "Published Safety Score letter grade at this point in history.",
      score: "Published Safety Score numeric value (0-100), or null when unrated.",
      prevGrade: "Immediately preceding Safety Score letter grade before this change, or null.",
      prevScore: "Immediately preceding Safety Score numeric value (0-100), or null.",
    },
    StabilityIndexComponents: {
      severity: "PSI severity component penalizing depth of active depeg deviations, or null when unavailable.",
      breadth: "PSI breadth component penalizing share of market cap depegging, or null when unavailable.",
      stressBreadth: "PSI stress-breadth component reflecting elevated DEWS stress across the universe, or null.",
      trend: "PSI trend component reflecting 7-day aggregate market-cap momentum, or null when unavailable.",
    },
    StabilityIndexDailyProvenance: {
      aggregation: "Daily PSI aggregation method (`all-day`).",
      sampleCount: "Total intraday PSI samples averaged into this daily point.",
      componentSampleCounts: "Per-component intraday sample counts behind partial daily averages, or null on legacy rows.",
      methodologyBreakdown: "Map of PSI methodology version strings to intraday sample counts on this day.",
    },
    PriceDerivation: {
      inheritedFrom: "Canonical Pharos ID of the parent stablecoin from which this quote was derived.",
      parentSource: "Primary pricing source of the parent asset quote, or null when unavailable.",
      parentConfidence: "Price confidence tier of the parent asset quote, or null when unavailable.",
      parentObservedAt: "Unix-second (UTC) observation clock of the parent asset quote, or null.",
      parentObservedAtMode: "Observation clock provenance mode of the parent asset quote, or null.",
      parentReplaySafe: "True when the parent quote is safe for historical replay valuation.",
      navMethod: "On-chain ERC-4626 vault read method (`convertToAssets` or `previewRedeem`) for a live NAV quote.",
      cachedVaultRate: "Cached vault exchange rate substituted when a live on-chain vault read was unavailable.",
    },
    ReserveEvidenceSource: {
      url: "Primary-source HTTPS URL backing this evidence or document reference.",
      accessedAtSec: "Unix-second (UTC) timestamp when the referenced URL was fetched and fingerprinted.",
    },
    ReserveFeedReviewSource: {
      url: "Primary HTTPS evidence URL supporting this operational feed review.",
      evidenceDate: "ISO date (`YYYY-MM-DD`) of the cited evidence publication.",
    },
    LiveReserveOutputBasketWeight: {
      assetId: "Canonical Pharos stablecoin or collateral asset identifier in the output basket.",
      weight: "Normalized basket weight (0-1) summing to 1 across all output basket assets.",
    },
    StressSignalEntry: {
      score: "DEWS early-warning stress score (0-100; higher indicates greater stress).",
      band: "Qualitative DEWS stress band (`CALM`, `WATCH`, `ALERT`, `WARNING`, or `DANGER`).",
      signals: "Map of individual DEWS sub-signal names to current values and availability flags.",
      amplifiers: "Market-wide PSI and contagion stress multipliers applied to this DEWS score.",
      ageClassification: "Freshness classification of this DEWS row (`fresh`, `lagging`, `stale`, or `retainedLastValid`).",
      newestReturnedComputedAt: "Newest `computedAt` across the aggregate response for retention comparison, or null in single-coin mode.",
    },
    StressSubSignalReading: {
      value: "Numeric reading of this individual DEWS stress sub-signal.",
      available: "True when the underlying data for this DEWS sub-signal was observed in-budget.",
      tvlDelta7dUnavailableReason: "Machine-readable reason why 7-day TVL delta comparison was unavailable for this signal.",
    },
    StressSignalAmplifiers: {
      psi: "Market-wide Pharos Stability Index stress amplification multiplier.",
      contagion: "Cross-asset dependency contagion stress amplification multiplier.",
    },
    SupplyChainGuardEntry: {
      chainLabel: "Human-readable display name of the affected blockchain network.",
      listCurrentUsd: "Current chain supply in USD reported by the primary list feed, or null when missing.",
      baselineUsd: "Prior vetted chain supply baseline in USD used to detect the dropout.",
      baselineObservedAt: "Unix-second (UTC) observation timestamp of `baselineUsd`.",
      baselineSource: "Provenance of `baselineUsd` (`state`, `seed`, or `list-prev-day`).",
      resolution: "Dropout guard repair resolution (`onchain-total-supply`, `defillama-chain-history`, `carried-baseline`, or `unavailable`).",
      reviewedExclusion: "Reviewed time-bounded exclusion record for a known broken provider chain feed.",
      repairedCurrentUsd: "Repaired chain supply in USD substituted by the dropout guard.",
      observedAtKind: "Clock provenance of the chain repair (`upstream` or `local-read`).",
    },
  },
};
