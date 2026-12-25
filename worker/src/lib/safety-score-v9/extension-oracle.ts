/** Compiles reviewed oracle inventory without assigning borrower risk to allocations. */
import { unknownQuality, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { V9_REVIEW_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/safety-score-v9/evidence";
import { domainDigest, normalizeFailureDomains } from "@shared/lib/safety-score-v9/primitives";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { lenderBookAdmissionReason, lenderOracleBranchKey } from "@shared/lib/safety-score-v9/lender-book-registry";
import { resolveChainId } from "@shared/types/chain-identity";
import type { LenderBookObservation } from "@shared/types/safety-score-v9-lender-book";
import type { OracleRiskBranch, OracleRiskProfile } from "@shared/types/stablecoin-meta-control-schemas";
import { V9LapsedOracleTierSchema, type V9FailureDomainRef } from "@shared/types/safety-score-v9-facts";
import { ReviewDateSchema } from "@shared/types/stablecoin-meta-primitives";
import type { OracleRiskTier } from "@shared/types/oracle-risk";
import {
  confidenceForResearch,
  requiredStatus,
  researchReviewObservationState,
  reviewedObservationState,
  notApplicableStatus,
  type ExtensionAsset,
  type V9ExtensionRegistryMeta,
} from "./extension-shared";
import type { ReviewEvidenceBuilder, ReviewEvidenceComponentKey } from "@shared/lib/safety-score-v9/review-evidence";

const ORACLE_BRANCH_ADAPTERS = [
  ["feed", (branch: OracleRiskBranch) => (branch.feeds?.length ?? 0) > 0 || branch.fallbackBehavior != null],
  ["collateral-parameter", (branch: OracleRiskBranch) => (branch.collateralParameters?.length ?? 0) > 0],
  [
    "liquidation",
    (branch: OracleRiskBranch) => branch.liquidationMechanism != null || branch.liquidationDelaySec != null,
  ],
  ["backstop", (branch: OracleRiskBranch) => branch.backstop != null],
  ["shutdown-bad-debt", (branch: OracleRiskBranch) => branch.shutdownOrBadDebtBehavior != null],
] as const;

// A claim on identified metal has no oracle- or liquidation-dependent
// stabilization path any more than a custodial cash claim does: nothing is
// liquidated against a price feed, and the token-versus-metal spread is the peg
// layer's measurement. `commodity-claim` was added here at the v9.14 phase-2
// migration — phase 1 could not have caught the omission, because its
// zero-coin guard meant no asset ever reached this branch on the new archetype.
const ORACLE_FREE_ARCHETYPES: Record<string, true> = { "fiat-cash": true, "commodity-claim": true };
const ISSUER_NAV_ARCHETYPES: Record<string, true> = { tbill: true, "rwa-credit-fund": true, "ucits-trs-fund": true };

// V9 oracle branch-materiality lever (owner ruling 2026-07-23). A multi-branch
// CDP should be graded on the per-market oracle branches that carry material
// debt, not dragged to its worst branch regardless of that branch's size. The
// lever is active only once at least one branch carries a measured share;
// otherwise the reviewed aggregate tier stands (fail-safe for unmeasured
// multi-branch profiles, so byte-held assets never move). Within an active
// profile a branch is material when its measured share reaches the shared
// deployment-materiality floor OR its share is unmeasured (fail-closed). Weak
// branches below the floor stop driving the top tier but leave a graded,
// non-binding diagnostic: >= the moderate floor -> moderate@74, else low.
const ORACLE_BRANCH_MATERIAL_SHARE_PCT = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality.deploymentMaterialSharePct;
const ORACLE_SUB_MATERIAL_MODERATE_MIN_SHARE_PCT = 5;

function isWeakOracleTier(tier: OracleRiskTier): boolean {
  return tier === "single-source-or-laggy";
}

function worstOracleTier(worst: OracleRiskTier, candidate: OracleRiskTier): OracleRiskTier {
  const policy = V9_CANDIDATE_POLICY_V1.policy.semantic;
  const candidateQuality = candidate === "opaque-or-unknown"
    ? unknownQuality("control", undefined, policy) : policy.control.oracleTierQuality[candidate];
  const worstQuality = worst === "opaque-or-unknown"
    ? unknownQuality("control", undefined, policy) : policy.control.oracleTierQuality[worst];
  return candidateQuality < worstQuality ||
    (candidateQuality === worstQuality &&
      ((isWeakOracleTier(candidate) && !isWeakOracleTier(worst)) ||
        (isWeakOracleTier(candidate) === isWeakOracleTier(worst) && candidate < worst)))
    ? candidate : worst;
}

export function deriveOracleBranchMateriality(
  branches: readonly OracleRiskBranch[],
  authoredTier: OracleRiskTier,
): { tier: OracleRiskTier; subMaterialWeakBand?: "moderate" | "low" } {
  const measured = branches.some((branch) => branch.debtSharePct !== undefined);
  if (!measured) return { tier: authoredTier };
  const isMaterial = (branch: OracleRiskBranch): boolean =>
    branch.debtSharePct === undefined || branch.debtSharePct >= ORACLE_BRANCH_MATERIAL_SHARE_PCT;
  const materialTiers = branches.filter(isMaterial).map((branch) => branch.tier);
  const tier = materialTiers.length === 0 ? authoredTier : materialTiers.reduce(worstOracleTier);
  const subMaterialWeak = branches.filter(
    (branch) => branch.debtSharePct !== undefined && !isMaterial(branch) && isWeakOracleTier(branch.tier),
  );
  if (subMaterialWeak.length === 0) return { tier };
  const subMaterialWeakBand = subMaterialWeak.some(
    (branch) => branch.debtSharePct! >= ORACLE_SUB_MATERIAL_MODERATE_MIN_SHARE_PCT,
  )
    ? "moderate"
    : "low";
  return { tier, subMaterialWeakBand };
}

/**
 * NAV materiality is separate from CDP debt materiality. This consumes an
 * admitted complete book; it neither changes reviewed debt shares nor prices
 * collateral quality. Unjoined reviewed weights remain material; an unmatched
 * positive claim disables relief and diagnoses the unchanged reviewed aggregate.
 */
export function deriveMorphoOracleBranchMateriality(
  branches: readonly OracleRiskBranch[],
  authoredTier: OracleRiskTier,
  book: Extract<LenderBookObservation, { status: "ok" }>,
  paths: NonNullable<OracleRiskProfile["paths"]>,
): { tier: OracleRiskTier; missingBranch: boolean } {
  const materialTiers: OracleRiskTier[] = [];
  const joinedPaths = new Set<string>();
  let hasBorrowerExposure = false;
  // The policy literal is admitted as exactly .01. Use its reciprocal for the
  // exact integer comparison, never a float/display-rounded NAV percentage.
  const thresholdScale = BigInt(1 / V9_CANDIDATE_POLICY_V1.policy.semantic.backing.lenderCollateralBook.oracleMaterialNavShare);
  for (const deployment of book.deployments) {
    const claims = new Map<string, { marketId: string; oracle: string; assets: bigint; ambiguousOracle: boolean }>();
    for (const market of deployment.markets) {
      const key = lenderOracleBranchKey(deployment.chain, market.morpho, market.marketId);
      const existing = claims.get(key);
      if (existing) {
        existing.assets += BigInt(market.includedAssetsRaw);
        existing.ambiguousOracle ||= existing.oracle !== canonicalEvmAddress(market.oracle);
      } else {
        claims.set(key, { marketId: market.marketId, oracle: canonicalEvmAddress(market.oracle) ?? market.oracle,
          assets: BigInt(market.includedAssetsRaw), ambiguousOracle: false });
      }
    }
    const nav = BigInt(deployment.realAssetsRaw ?? deployment.totalAssetsRaw);
    for (const [key, claim] of claims) {
      if (claim.assets > 0n) hasBorrowerExposure = true;
      const matching = branches.filter((branch) => {
        const id = branch.id.toLowerCase();
        return (id === `market-${claim.marketId.slice(2)}` || id === claim.marketId ||
          id === key || id === `oracle-${claim.oracle}`) &&
          (!branch.chains || branch.chains.includes(deployment.chain)) &&
          paths.some((path) => path.branchId === branch.id && path.chain === deployment.chain &&
            canonicalEvmAddress(path.address) === claim.oracle &&
            path.applicability?.disposition === "branches-required");
      });
      // A core-qualified key disambiguates otherwise identical markets. Bare
      // market/oracle reviews cannot establish which core owns the NAV weight.
      const unambiguousCore = matching[0]?.id.toLowerCase() === key ||
        [...claims.values()].filter((candidate) =>
          candidate.marketId === claim.marketId && candidate.oracle === claim.oracle,
        ).length === 1;
      if (matching.length !== 1 || !unambiguousCore || claim.ambiguousOracle) {
        if (claim.assets > 0n) return { tier: authoredTier, missingBranch: true };
        continue;
      }
      const branch = matching[0]!;
      for (const path of paths) {
        if (path.branchId === branch.id && path.chain === deployment.chain &&
            canonicalEvmAddress(path.address) === claim.oracle) joinedPaths.add(path.id);
      }
      if (thresholdScale * claim.assets >= nav) materialTiers.push(branch.tier);
    }
  }
  // All-idle is not proof of an oracleless mechanism.
  if (!hasBorrowerExposure) return { tier: authoredTier, missingBranch: false };
  for (const branch of branches) {
    const branchPaths = paths.filter((path) => path.branchId === branch.id);
    if (branchPaths.length === 0 || branchPaths.some((path) => !joinedPaths.has(path.id))) {
      materialTiers.push(branch.tier);
    }
  }
  const tier = materialTiers.length === 0 ? authoredTier : materialTiers.reduce(worstOracleTier);
  return { tier, missingBranch: false };
}

type OraclePath = NonNullable<OracleRiskProfile["paths"]>[number];

function reviewedPathScope(path: OraclePath) {
  const review = path.applicability;
  if (!review || reviewedObservationState(confidenceForResearch(review.confidence)) !== "known") return;
  if (review.confidence === "verified" && review.disposition === "not-applicable" &&
      path.pricingAuthority === "none") return "exempt";
  if ((review.disposition === "branches-required" || review.disposition === "top-level-only") &&
      (path.pricingAuthority === "external-price" || path.pricingAuthority === "internal-price")) return "applicable";
}

// Select the same effective tier for live pricing and for the historical limit.
// This calculation creates no evidence and does not change any observation clock.
function oracleTopology(
  profile: OracleRiskProfile,
  issuerNav: boolean,
  variantKind: V9ExtensionRegistryMeta["variantKind"],
  paths: OraclePath[] | undefined,
  unresolvedPaths: boolean,
  admittedBook: Extract<LenderBookObservation, { status: "ok" }> | undefined,
) {
  const confidence = confidenceForResearch(profile.confidence);
  const applicableBranches = paths
    ? profile.branches?.filter((branch) => paths.some((path) => path.branchId === branch.id)) ?? []
    : profile.branches ?? [];
  const lendingPaths = paths?.filter((path) => path.applicability?.disposition === "branches-required");
  const topLevelPaths = paths?.filter((path) => path.applicability?.disposition === "top-level-only") ?? [];
  const onlyShareAccounting = admittedBook && topLevelPaths.every((path) =>
    path.id === "vault-nav" && path.pricingAuthority === "internal-price" &&
    admittedBook.deployments.some((deployment) => deployment.chain === path.chain &&
      deployment.vault === canonicalEvmAddress(path.address)),
  );
  const morphoMateriality = admittedBook && !unresolvedPaths && onlyShareAccounting && lendingPaths
    ? deriveMorphoOracleBranchMateriality(applicableBranches, profile.tier, admittedBook, lendingPaths)
    : undefined;
  const missingPathBranch = (lendingPaths?.some((path) =>
    !path.branchId || !applicableBranches.some((branch) => branch.id === path.branchId),
  ) ?? false);
  // The fund mechanism establishes top-level NAV applicability, not the state
  // of any independently inventoried path. Retain those paths and their gaps.
  const topState = unresolvedPaths || missingPathBranch
    ? "bounded-unknown"
    : issuerNav || paths || profile.branchApplicability?.disposition === "branches-required" ||
        profile.branchApplicability?.disposition === "top-level-only"
      ? reviewedObservationState(confidence)
      : "bounded-unknown";
  const branchesRequired = !issuerNav && (paths
    ? (lendingPaths?.length ?? 0) > 0
    : profile.branchApplicability?.disposition === "branches-required" && !!profile.branches?.length);
  const materiality: { tier: OracleRiskTier; subMaterialWeakBand?: "moderate" | "low" } =
    admittedBook
      ? morphoMateriality
        // The NAV lever may only remove reviewed constraints, never create a
        // worse aggregate than the pre-v10.19 top-level NAV guard.
        ? { tier: worstOracleTier(profile.tier, morphoMateriality.tier) === morphoMateriality.tier
            ? profile.tier : morphoMateriality.tier }
        : { tier: profile.tier }
      : branchesRequired && topState !== "missing" && topLevelPaths.length === 0
        ? deriveOracleBranchMateriality(applicableBranches, profile.tier)
        : { tier: profile.tier };
  const savingsRate = variantKind === "savings-passthrough" && topState === "known" && !branchesRequired &&
    profile.tier === "privileged-internal-pricing" &&
    (paths ? topLevelPaths.length > 0 && topLevelPaths.every((path) => path.pricingAuthority === "internal-price")
      : profile.branchApplicability?.disposition === "top-level-only");
  const knownPathTier = unresolvedPaths && reviewedObservationState(confidence) === "known" && paths?.length
    ? materiality.tier : undefined;
  return { applicableBranches, missingPathBranch, branchesRequired, topState, materiality, morphoMateriality,
    savingsRate, knownPathTier };
}

/**
 * Derive canonical `oracle-feed` failure domains from currently applicable
 * oracle branches (after staleness and applicability exclusions).
 *
 * - Feeds with an address emit `feed:<chain>:<address>` (canonical lowercase EVM
 *   address when applicable; trimmed native address otherwise).
 * - Feeds without an address emit explicit feed-level `failureDomainKeys`
 *   (skipping bare chain tags so chain domains are never mislabeled as feeds).
 */
export function deriveOracleFeedFailureDomains(
  applicableBranches: readonly OracleRiskBranch[],
): V9FailureDomainRef[] {
  const domains: V9FailureDomainRef[] = [];
  for (const branch of applicableBranches) {
    for (const feed of branch.feeds ?? []) {
      if (feed.address) {
        const chain = resolveChainId(feed.chain) ?? feed.chain.trim().toLowerCase();
        const address = canonicalEvmAddress(feed.address) ?? feed.address.trim();
        if (chain.length > 0 && address.length > 0) {
          domains.push({ kind: "oracle-feed", key: `feed:${chain}:${address}` });
        }
        continue;
      }
      for (const rawKey of feed.failureDomainKeys ?? []) {
        const trimmed = rawKey.trim().toLowerCase();
        if (!trimmed || resolveChainId(trimmed) !== null) continue;
        domains.push({ kind: "oracle-feed", key: trimmed });
      }
    }
  }
  return normalizeFailureDomains(domains);
}

export function adaptOracleReview(
  meta: V9ExtensionRegistryMeta,
  archetype: string,
  evidence: ReviewEvidenceBuilder,
  clockSec: number,
  lenderBook?: LenderBookObservation,
): NonNullable<ExtensionAsset["economicControlReview"]>["oracle"] {
  const profile: OracleRiskProfile | undefined = meta.oracleRisk;
  // Fund valuation remains an economic pricing authority even when a relay
  // publishes it and no liquidation consumes it. Absence of research is U,
  // never an archetype exemption or an invented adverse topology.
  const issuerNav = ISSUER_NAV_ARCHETYPES[archetype] === true;
  if (!profile?.reviewedAt || !profile.reviewer || !profile.confidence) {
    if (!profile && !issuerNav && meta.flags?.navToken !== true && ORACLE_FREE_ARCHETYPES[archetype] === true) {
      return {
        status: notApplicableStatus(
          "v9.control.oracle-review",
          `The ${archetype} mechanism archetype has no oracle- or liquidation-dependent stabilization path.`,
          [],
        ),
        tier: null,
        liquidationBranchesApplicable: false,
        branches: [],
      };
    }
    return {
      status: requiredStatus("v9.control.oracle-review", "missing", `oracle:${meta.id}`),
      tier: null,
      liquidationBranchesApplicable: !issuerNav,
      branches: [],
    };
  }
  const confidence = confidenceForResearch(profile.confidence);
  const componentKeys: ReviewEvidenceComponentKey[] = [
    "economic-control:oracle",
    ...ORACLE_BRANCH_ADAPTERS.map(([branch]) => `economic-control:oracle:${branch}` as const),
  ];
  const evidenceKeys = evidence.add({
    componentKeys,
    sourceId: "stablecoin-meta.oracle-risk",
    reviewedAt: profile.reviewedAt,
    publishedBy: "unknown",
    confidence,
    sources: profile.sources,
    payload: profile,
    maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
  });
  const lenderPolicy = V9_CANDIDATE_POLICY_V1.policy.semantic.backing.lenderCollateralBook;
  const admittedBook = lenderBook?.status === "ok" &&
    lenderBookAdmissionReason(lenderBook, meta.id, clockSec, lenderPolicy) === null
    ? lenderBook : undefined;
  // Reconstruct only what the retained scope could substantiate before expiry.
  // An unknown or exempt inventory and a savings-rate setter had no oracle tier
  // to lose. Superseding the registry review replaces this limit automatically.
  const lapsedLimit = () => {
    if (!profile.sources?.length || reviewedObservationState(confidence) !== "known") return {};
    const scopeDates = profile.paths?.map((path) => path.applicability?.reviewedAt)
      ?? [profile.branchApplicability?.reviewedAt];
    if ([profile.reviewedAt, ...scopeDates].some((date) => date !== undefined &&
        (!ReviewDateSchema.safeParse(date).success || Date.parse(date) / 1000 > clockSec))) return {};
    const limitFor = (applicable: OraclePath[] | undefined, unresolved: boolean) => {
      if (!issuerNav && applicable?.length === 0) return;
      const prior = oracleTopology(profile, issuerNav, meta.variantKind, applicable, unresolved, admittedBook);
      if (prior.savingsRate) return;
      const tier = V9LapsedOracleTierSchema.safeParse(
        prior.topState === "known" ? prior.materiality.tier : prior.knownPathTier,
      );
      if (tier.success) return { lapsedAdverseTier: tier.data };
    };
    if (!profile.paths) return limitFor(undefined, false) ?? {};

    // At each last valid second, simultaneous lapses still share one topology.
    // Search newest first: a later favorable lapse cannot clear an earlier limit.
    const profileStart = Date.parse(profile.reviewedAt!) / 1000;
    const profileEnd = profileStart + V9_REVIEW_EVIDENCE_MAX_AGE_SEC;
    const boundaries = new Set([profileEnd]);
    const inventory = profile.paths.map((path) => {
      const scope = reviewedPathScope(path);
      if (!scope || !path.applicability) return;
      const start = Date.parse(path.applicability.reviewedAt) / 1000;
      const end = start + V9_REVIEW_EVIDENCE_MAX_AGE_SEC;
      if (scope === "applicable") boundaries.add(end);
      return { path, scope, start, end };
    });
    for (const at of [...boundaries].sort((a, b) => b - a)) {
      if (at >= clockSec || at < profileStart || at > profileEnd) continue;
      const applicable: OraclePath[] = [];
      let unresolved = false;
      for (const entry of inventory) {
        if (!entry || at < entry.start || at > entry.end) {
          unresolved = true;
        } else if (entry.scope === "applicable") {
          applicable.push(entry.path);
        }
      }
      const limit = limitFor(applicable, unresolved);
      if (limit) return limit;
    }
    return {};
  };
  if (researchReviewObservationState(profile.reviewedAt, clockSec) === "stale") {
    return {
      status: requiredStatus("v9.control.oracle-review", "stale", `oracle:${meta.id}`, evidenceKeys),
      ...lapsedLimit(),
      tier: null,
      liquidationBranchesApplicable: !issuerNav,
      branches: [],
    };
  }
  // Explicit paths take precedence over the aggregate inventory disposition.
  // A new/unreviewed facilitator cannot inherit another path's exemption.
  const currentPaths: OraclePath[] | undefined = profile.paths ? [] : undefined;
  let expiredPricingPath = false;
  const paths = profile.paths?.map((path) => {
    const review = path.applicability;
    const pathEvidenceKeys = review ? evidence.add({
      componentKeys: ["economic-control:oracle"],
      sourceId: "stablecoin-meta.oracle-risk",
      reviewedAt: review.reviewedAt,
      publishedBy: "unknown",
      confidence: confidenceForResearch(review.confidence),
      sources: review.sources,
      payload: path,
      maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
    }) : [];
    const current = review && researchReviewObservationState(review.reviewedAt, clockSec) === "current";
    const scope = reviewedPathScope(path);
    if (scope === "applicable") {
      if (current) currentPaths?.push(path);
      else expiredPricingPath = true;
    }
    const status = current && scope === "exempt"
      ? notApplicableStatus("v9.control.oracle-review", review.rationale, pathEvidenceKeys)
      : requiredStatus(
          "v9.control.oracle-review",
          current && scope === "applicable" ? "known" : current ? "bounded-unknown" : review ? "stale" : "missing",
          `oracle:${meta.id}:path:${path.id}`,
          pathEvidenceKeys,
        );
    return {
      id: path.id,
      chain: path.chain,
      address: path.address,
      branchId: path.branchId ?? null,
      applicability: status.applicability,
      observationState: status.observationState,
    };
  }).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  if (!issuerNav && paths?.every((path) => path.applicability.state === "not-applicable")) {
    return {
      status: notApplicableStatus(
        "v9.control.oracle-review",
        "Every identified path is reviewed as having no price-sensitive oracle or internal valuation authority.",
        evidenceKeys,
      ),
      tier: null,
      liquidationBranchesApplicable: false,
      branches: [],
      paths,
    };
  }
  const aggregateApplicability = !paths ? profile.branchApplicability : undefined;
  const aggregateStale = aggregateApplicability &&
    researchReviewObservationState(aggregateApplicability.reviewedAt, clockSec) === "stale";
  // Fund NAV is independently applicable. An expired liquidation disposition
  // cannot substantiate (or invalidate) a current NAV price review.
  if (aggregateApplicability && !(issuerNav && aggregateStale)) {
    const applicabilityEvidenceKeys = evidence.add({
      componentKeys: ["economic-control:oracle"],
      sourceId: "stablecoin-meta.oracle-risk-applicability",
      reviewedAt: aggregateApplicability.reviewedAt,
      publishedBy: "unknown",
      confidence,
      sources: aggregateApplicability.sources,
      payload: aggregateApplicability,
      maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
    });
    if (aggregateStale) {
      return {
        status: requiredStatus("v9.control.oracle-review", "stale", `oracle:${meta.id}`, applicabilityEvidenceKeys),
        ...lapsedLimit(),
        tier: null,
        liquidationBranchesApplicable: true,
        branches: [],
      };
    }
    if (!issuerNav && aggregateApplicability.disposition === "not-applicable" && profile.confidence === "verified") {
      return {
        status: notApplicableStatus("v9.control.oracle-review", aggregateApplicability.rationale, applicabilityEvidenceKeys),
        tier: null,
        liquidationBranchesApplicable: false,
        branches: [],
      };
    }
  }
  const unresolvedPaths = paths?.some((path) => path.observationState !== "known") ?? false;
  const { applicableBranches, missingPathBranch, branchesRequired, topState, materiality, morphoMateriality,
    savingsRate, knownPathTier } = oracleTopology(profile, issuerNav, meta.variantKind, currentPaths, unresolvedPaths, admittedBook);
  if (morphoMateriality && admittedBook) {
    evidenceKeys.push(...evidence.add({
      componentKeys,
      sourceId: morphoMateriality.missingBranch
        ? "live-reserves.morpho-lender-book-oracle-materiality-unjoined-claim-fallback"
        : "live-reserves.morpho-lender-book-oracle-materiality",
      reviewedAtSec: admittedBook.acquiredAtSec,
      observedAtSec: Math.min(admittedBook.acquiredAtSec, ...admittedBook.deployments.map((deployment) => deployment.pin.timestampSec)),
      publishedBy: "unknown",
      confidence: "verified",
      payload: { book: admittedBook, materiality: morphoMateriality },
      maxAgeSec: lenderPolicy.observationMaxAgeSec,
    }));
  }
  const branches = branchesRequired
      ? ORACLE_BRANCH_ADAPTERS.map(([branchKind, predicate]) => {
          // An explicit review owns this kind's confidence and census. It cannot
          // promote another kind (in particular, unresolved nested feed facts).
          const review = profile.branchKindReviews?.find((candidate) => candidate.kind === branchKind);
          const kindBranches = review ? profile.branches ?? [] : applicableBranches;
          const complete = !missingPathBranch && kindBranches.length > 0 && kindBranches.every(predicate) &&
            (!review || kindBranches.every((branch) => review.branchIds.includes(branch.id)));
          const kindEvidenceKeys = review ? evidence.add({
            componentKeys: [`economic-control:oracle:${branchKind}`],
            sourceId: "stablecoin-meta.oracle-risk-kind",
            reviewedAt: review.reviewedAt,
            publishedBy: "unknown",
            confidence: confidenceForResearch(review.confidence),
            sources: review.sources,
            payload: { review, branches: kindBranches },
            maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
          }) : evidenceKeys;
          const state = !complete
            ? "missing"
            : review && researchReviewObservationState(review.reviewedAt, clockSec) === "stale"
              ? "stale"
              : reviewedObservationState(review ? confidenceForResearch(review.confidence) : confidence);
          return {
            branch: branchKind,
            status: requiredStatus(
              "v9.control.oracle-review",
              state,
              `oracle:${meta.id}:${branchKind}`,
              state === "known" || state === "bounded-unknown" || state === "stale" ? kindEvidenceKeys : [],
            ),
            // Price feeds have no deployment-control record in `controls`;
            // feed-level failure domains are projected on `oracle.failureDomains`.
            controlKey: null,
            mechanismKey: complete
              ? `oracle-mechanism:${meta.id}:${branchKind}:${domainDigest("safety-score-v9.oracle-branch.v1", {
                  branchKind,
                  branches: kindBranches,
                }).slice(0, 16)}`
              : null,
            inheritedFromAssetId: null,
          };
        })
      : [];
  // Derive feed-level oracle failure domains strictly from current applicable
  // branches (after all profile/path staleness and not-applicable returns).
  const oracleFailureDomains =
    topState === "missing" || savingsRate ? [] : deriveOracleFeedFailureDomains(applicableBranches);
  return {
    status: unresolvedPaths
      ? {
          ...requiredStatus("v9.control.oracle-review", "bounded-unknown", `oracle:${meta.id}`, evidenceKeys),
          applicability: {
            state: "unresolved",
            policyRuleId: "v9.control.oracle-review",
            rationale: "At least one identified path lacks current verified pricing applicability.",
            gapId: `extension-gap:oracle:${meta.id}`,
          },
        }
      : requiredStatus(
          "v9.control.oracle-review",
          topState,
          `oracle:${meta.id}`,
          topState === "known" || topState === "bounded-unknown" ? evidenceKeys : [],
        ),
    tier: topState === "missing" ? null : materiality.tier,
    ...(savingsRate ? { pricingKind: "savings-rate" as const } : {}),
    ...(knownPathTier ? { knownPathTier } : {}),
    ...(expiredPricingPath ? lapsedLimit() : {}),
    liquidationBranchesApplicable: !issuerNav &&
      (paths ? branchesRequired : profile.branchApplicability?.disposition !== "top-level-only"),
    ...(materiality.subMaterialWeakBand !== undefined
      ? { subMaterialWeakBand: materiality.subMaterialWeakBand }
      : {}),
    branches,
    ...(paths ? { paths } : {}),
    ...(oracleFailureDomains.length > 0 ? { failureDomains: oracleFailureDomains } : {}),
  };
}
