import { V9_QUALITY_PILLARS } from "./safety-score-v9-quality-pillars";
import { ReportCardGradeSchema, type ReportCardGrade } from "./report-card-grade";
import { z } from "zod";

export const V9EvidenceLevelSchema = z.enum(["strong", "adequate", "limited", "insufficient"]);
export type V9EvidenceLevel = z.infer<typeof V9EvidenceLevelSchema>;

// Public fact tuple references bind this append-only order; never reorder or remove an owner.
const V9_EVIDENCE_RESPONSIBILITIES = [
  "measured-adverse", "issuer-undisclosed", "integration-missing",
  "producer-failed", "method-unsupported", "published-evidence-expired",
  "unresearched", "public-data-uncurated",
] as const;
export const V9EvidenceResponsibilitySchema = z.enum(V9_EVIDENCE_RESPONSIBILITIES);
export const V9BoundedEvidenceResponsibilitySchema = V9EvidenceResponsibilitySchema.exclude(["measured-adverse"]);
export const V9_PUBLIC_EVIDENCE_RESPONSIBILITIES: readonly (typeof V9_EVIDENCE_RESPONSIBILITIES)[number][] =
  [...V9EvidenceResponsibilitySchema.options].sort();

export const V9_ACCESS_POSTURE_FIELDS = ["transfer", "freezeExposure", "primaryExit", "governance"] as const;
export const V9AccessPostureFieldSchema = z.enum(V9_ACCESS_POSTURE_FIELDS);
const V9_ACCESS_TRANSFER_VALUES = ["permissionless", "restrictable", "permissioned", "unknown"] as const;
export const V9AccessTransferSchema = z.enum(V9_ACCESS_TRANSFER_VALUES);
const V9_ACCESS_FREEZE_EXPOSURE_VALUES = ["none-known", "upstream", "direct", "possible", "unknown"] as const;
export const V9AccessFreezeExposureSchema = z.enum(V9_ACCESS_FREEZE_EXPOSURE_VALUES);
const V9_ACCESS_PRIMARY_EXIT_VALUES = [
  "permissionless", "eligibility-gated", "issuer-discretionary", "none", "undisclosed", "unknown",
] as const;
export const V9AccessPrimaryExitSchema = z.enum(V9_ACCESS_PRIMARY_EXIT_VALUES);
const V9_ACCESS_GOVERNANCE_VALUES = ["immutable", "distributed", "concentrated", "single-entity", "unknown"] as const;
export const V9AccessGovernanceSchema = z.enum(V9_ACCESS_GOVERNANCE_VALUES);

export const V9QualityPillarSchema = z.enum(V9_QUALITY_PILLARS);
export type { V9QualityPillar } from "./safety-score-v9-quality-pillars";

export const V9GradeSchema = ReportCardGradeSchema;
export type V9Grade = ReportCardGrade;

// Public fact tuple references bind this append-only order: never reorder or remove a code.
export const V9_REASON_CODES = [
  "bounded-mechanism-review",
  "bounded-unknown-reserve-exposure",
  "correlated-exit-routes",
  "critical-unresolved",
  "future-dated-input-fact",
  "historical-critical-input",
  "implementation-parent-cycle",
  "incomparable-route-requests",
  "incomplete-dex-route-coverage",
  "incomplete-oracle-liquidation-branch",
  "inherited-access-exposure",
  "reviewed-possible-access",
  "insufficient-evidence",
  "material-bridge-supply-unmatched",
  "material-dependency-unavailable",
  "material-reserve-slice-unstructured",
  "material-unknown-reserve-exposure",
  "mint-control-question",
  "missing-applicable-peg",
  "missing-archetype",
  "missing-bridge-route-rows",
  "missing-bridge-routes",
  "missing-custody-profile",
  "missing-implementation-date",
  "missing-latest-assurance-report",
  "missing-mint-authority",
  "missing-oracle-profile",
  "missing-parent-score",
  "missing-peg-input",
  "peg-price-unavailable-adverse-history",
  "peg-supply-floor-withheld",
  "missing-pillar",
  "missing-access-review",
  "missing-pillar-evidence",
  "missing-required-oracle-branches",
  "missing-reserve-composition",
  "missing-runtime-route-evidence",
  "missing-same-notional-route",
  "unproven-settlement-bound",
  "missing-upgrade-control",
  "missing-upgradeability-review",
  "nonmaterial-bridge-supply-unmatched",
  "nonmaterial-dependency-unavailable",
  "no-viable-exit-path",
  "oracle-topology-undisclosed",
  "parent-cycle",
  "partial-reserve-review",
  "stale-audited-reserve-composition",
  "runtime-bridge-materiality-unavailable",
  "scoped-control-question",
  "selected-bridge-route-missing",
  "selected-bridge-route-unresolved",
  "unknown-control-cap-authority",
  "unknown-control-mint-ability",
  "unknown-upgrade-authority",
  "unresolved-control-identity",
  "unresolved-exit-output",
  "unresolved-mint-authority",
  "unresolved-oracle-branch-applicability",
  "unsupported-same-notional-route",
  "unreviewed-dependency-relationships",
  "unreviewed-oracle-profile",
  "unreviewed-reserve-envelope",
  "partial-evidence-pipeline-gap",
  "single-pillar-pipeline-gap",
  "all-pillars-pipeline-gap",
  "f-without-measured-adverse",
  "expired-reviewed-reserve-composition",
  "tokenized-fund-not-graded",
] as const;
export const V9ReasonCodeSchema = z.enum(V9_REASON_CODES);
export type V9ReasonCode = z.infer<typeof V9ReasonCodeSchema>;

/** Liability-share totals within this limit are rounding noise, not overlap diagnostics. */
export const V9_AUTHORITY_SHARE_ROUNDOFF_LIMIT = 1.001;

export const V9CapSourceSchema = z.enum([
  "active-depeg",
  "parent",
  "track-record",
  "realized-holder-loss",
  "speculative-credit",
]);
export type V9CapSource = z.infer<typeof V9CapSourceSchema>;

export const V9PolicyTreatmentSchema = z.enum(["pillar", "NR", "diagnostic"]);

export const V9PathKindSchema = z.enum([
  "serial-dependency",
  "collateral-exposure",
  "deployment-control",
  "optional-exit",
  "local-component",
  "peg",
  "methodology",
]);

export const V9ReasonOwnerDomainSchema = z.enum([
  "backing",
  "exit",
  "control",
  "dependency",
  "peg",
  "evidence",
  "methodology",
]);
export type V9ReasonOwnerDomain = z.infer<typeof V9ReasonOwnerDomainSchema>;

export const V9ReasonReleaseSeveritySchema = z.enum(["diagnostic", "review-required", "release-blocker"]);

export const V9ManualInputClassificationSchema = z.enum([
  "missing-data",
  // A current, evidenced structural verdict (owner ruling 2026-07-27): the
  // fact is measured, not absent; no danger or missing-data predicate keys on
  // this class.
  "measured-structural",
  "unresolved-methodology",
  "unsupported-design",
]);

export const V9AssetPremiumKindSchema = z.enum(["market-anchor-longevity"]);
export type V9AssetPremiumKind = z.infer<typeof V9AssetPremiumKindSchema>;

/**
 * Documentation-class vocabulary (R5, one authority): an open C/U compiled gap
 * whose resolution cannot materially move a published score.
 *
 * Decision B: nothing declared here may be read by scoring. The class never
 * changes `evidenceLevel`, `limitedEvidenceCauses`, `limitingCauseGapIds`,
 * reason treatment, cause, responsibility, binding, mixture weights, caps or
 * gap identity. Consumers are limited to counting
 * (`shared/lib/safety-score-v9/open-questions.ts`), public labels, the
 * evidence-gap registry band and the `openEvidence.byCard[].documentationOnlyLimited`
 * card annotation, which is derived from the unchanged witnesses.
 */
export const V9DocumentationReasonSchema = z.enum([
  // 3a: `causeScope.factorKey` is `keyCustody`, which no scored component reads.
  "no-scoring-path",
  // 3c: mint reconciliation/supervision unknown, a credit the mint grade already withholds.
  "unknown-scores-as-no-credit",
  // 3b: policy treatment is `diagnostic`; vetoed when the datum alone gates a pillar.
  "unscored-diagnostic",
  // 3d: `incomplete-dex-route-coverage` portfolio label; never a limiting witness.
  "coverage-label",
  // 3e: deployment share below `documentationImmaterialSharePct` and non-binding.
  "immaterial-deployment",
  // 3f: reserve exposure weight below `reserveDustBookSharePct` of the reserve book.
  "reserve-dust",
]);
export type V9DocumentationReason = z.infer<typeof V9DocumentationReasonSchema>;

/**
 * Classification vocabulary for a documentation threshold: `documentation.ts`
 * reports it and the evidence-gap queue carries it. It is not a policy key —
 * the policy block declares only which percent key supplies the bar.
 */
export const V9DocumentationThresholdKindSchema = z.enum(["known-share-pct", "reserve-book-share"]);
export type V9DocumentationThresholdKind = z.infer<typeof V9DocumentationThresholdKindSchema>;
