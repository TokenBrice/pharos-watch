import { describe, expect, it } from "vitest";
import mechanismOverlays from "@shared/data/safety-score-v9/mechanism-review-overlays-v1.json";
import transferOverlays from "@shared/data/safety-score-v9/transfer-review-overlays-v1.json";
import stablecoinsGenerated from "@shared/data/stablecoins/coins.generated.json";
import type { StablecoinMeta } from "../stablecoin-meta-schemas";
import { SafetyScoreV9MechanismReviewOverlayFileSchema, uncoveredCollateralizationRatios, type SafetyScoreV9MechanismReviewOverlay } from "../safety-score-v9-mechanism-overlays";
import { SafetyScoreV9ReviewedTransferFileSchema } from "../safety-score-v9-transfer-overlays";
import { V1005CompiledVotingControlSchema, V1005IssuanceProcessSchema } from "../safety-score-v9-facts";
import { makeCompiledVotingControl, makeOperationalIssuanceProcess } from "../../lib/__tests__/safety-score-v9-fixtures.test-support";

// The one compiler fallback able to grade a fiat-cash/commodity-claim
// assuranceAndReconciliation or tbill lossRecoveryDesign component `known`
// rather than bounded-unknown is `assuranceFact()`
// (worker/src/lib/safety-score-v9/extension-mechanism.ts), driven solely by
// complete, date-qualified `proofOfReserves.latestReport` observations. `expandOverlayReview` gives any curated
// component entry priority over that fallback, so a curated `unavailable`
// row on that exact field silently demotes a known fact to bounded-unknown
// (ODR-C2). This mirrors the guard documented in
// docs/process/mechanism-overlay-evidence-standard.md.
const ASSURANCE_COMPONENT_BY_ARCHETYPE: Readonly<Record<string, string>> = {
  "fiat-cash": "assuranceAndReconciliation",
  "commodity-claim": "assuranceAndReconciliation",
  tbill: "lossRecoveryDesign",
};

const mechanismFixture = { schemaVersion: 1, note: "Fixture", overlays: [mechanismOverlays.overlays[0]] };
const transferFixture = { schemaVersion: 1, note: "Fixture", reviews: [transferOverlays.reviews[0]] };

describe("shared Safety Score V9 overlay boundaries", () => {
  it("requires conserved source measurements rather than trusting complete compiled process labels", () => {
    const positive = makeOperationalIssuanceProcess();
    expect(V1005IssuanceProcessSchema.safeParse(positive).success).toBe(true);
    for (const changed of [
      { unknownMemberCount: 1 },
      { formulaPathCount: 2 },
      { fundedKeeperRecurringPathCount: 2 },
      { fundedKeeperRecurringPathCount: 0, minKeeperRecurringIntervalSec: null },
      { maxKeeperRepeatRewardSupplyPpmPer86400Sec: 0 },
      { minOperationalExerciseDelaySec: null },
      { votingControl: makeCompiledVotingControl({ qualified: false }) },
    ]) expect(V1005IssuanceProcessSchema.safeParse({ ...positive, ...changed }).success).toBe(false);
    const zero = makeOperationalIssuanceProcess({ fundedKeeperRecurringPathCount: 0, minKeeperRecurringIntervalSec: null,
      maxKeeperRepeatRewardSupplyPpmPer86400Sec: 0, keeperSupplyScreenBasis: { nativeSupplyRaw: "1000000", maxFixedRewardRaw: "10", maxRepeatRewardRawPer86400Sec: "0", nativeUnits: "native" } });
    expect(V1005IssuanceProcessSchema.safeParse(zero).success).toBe(true);
  });

  it("rejects unreconciled voting power even when the compiled label claims qualification", () => {
    const positive = makeCompiledVotingControl();
    expect(V1005CompiledVotingControlSchema.safeParse(positive).success).toBe(true);
    const changed = structuredClone(positive);
    changed.censusReconciliations[0]!.accountedPowerRaw = "99";
    expect(V1005CompiledVotingControlSchema.safeParse(changed).success).toBe(false);
    expect(V1005CompiledVotingControlSchema.safeParse({ ...positive, otherHolderVoteOperatorControllerIds: ["caster"] }).success).toBe(false);
  });

  it.each(["ucits-trs-fund", "shared-reserve", "protocol-position"] as const)(
    "requires charged unknowns rather than applicability or synthetic-metric relief for %s",
    (archetype) => {
      const sourceUrl = "https://example.com/current-disclosure";
      const row = {
        assetId: "fixture-family", archetype, reviewedAt: "2026-10-01",
        sources: [{ label: "Current exact-token disclosures", url: sourceUrl }],
        notes: "Exact current identity; complete recovery information not published.", metrics: {},
        components: { defaultRecovery: { applicability: "unavailable", rationale: "Default priority and funded recovery not disclosed in searched terms.", sourceUrl } },
      };
      const fixture = { schemaVersion: 1, note: "Native-family boundary fixture", overlays: [row] };
      expect(SafetyScoreV9MechanismReviewOverlayFileSchema.safeParse(fixture).success).toBe(true);
      for (const invalid of [
        { ...row, components: { defaultRecovery: { ...row.components.defaultRecovery, applicability: "not-applicable" } } },
        { ...row, metrics: { exogenousBackingShare: 1 } },
        { ...row, analogousMetrics: { reserveSurplusPct: 100 } },
        { ...row, components: { defaultRecovery: { ...row.components.defaultRecovery, sourceUrl: "https://example.com/unlisted" } } },
      ]) {
        expect(SafetyScoreV9MechanismReviewOverlayFileSchema.safeParse({ ...fixture, overlays: [invalid] }).success).toBe(false);
      }
    },
  );

  it("rejects a malformed mechanism row instead of allowing a frontend cast", () => {
    expect(SafetyScoreV9MechanismReviewOverlayFileSchema.safeParse(mechanismFixture).success).toBe(true);
    const malformed = { ...mechanismFixture, overlays: [{ ...mechanismFixture.overlays[0], unexpectedPublishedField: true }] };
    expect(SafetyScoreV9MechanismReviewOverlayFileSchema.safeParse(malformed).success).toBe(false);
    expect(SafetyScoreV9MechanismReviewOverlayFileSchema.safeParse({ ...malformed, overlays: [{ ...mechanismOverlays.overlays[0], reviewedAt: "2026-02-31" }] }).success).toBe(false);
  });

  describe("swanUSD mechanism evidence", () => {
    const overlay = mechanismOverlays.overlays.find(({ assetId }) => assetId === "swanusd-swan")!;

    it("keeps CDP collateralization scoped to the CDP book", () => {
      expect(overlay).not.toHaveProperty("collateralizationMeasurement");
      expect(overlay.metrics?.collateralizationRatio).toBeGreaterThan(0);
    });

    it("dates the deployment-specific bounty scope", () => {
      expect(overlay.sources.find(({ url }) => url.endsWith("bug-bounties/287"))?.label).toContain("2026-10-29");
      expect(overlay.notes).toMatch(/Sherlock's 2026-10-29 scope list excluded/);
    });

    it("records the raw oracle price floor", () => {
      expect(overlay.notes).toContain("a floor of 1 raw unit");
    });
  });

  it.each(["2026-10-18", "2026-10-18T12:30:01Z", "2026-10-18T12:30:01.125Z", "2024-02-29T00:00:00.1Z"])(
    "accepts strict review pin %s for overlays and independent components", (reviewedAt) => {
      const row = structuredClone(mechanismFixture.overlays[0]!);
      const componentKey = Object.keys(row.components)[0]!;
      const components = {
        ...row.components,
        [componentKey]: { ...row.components[componentKey as keyof typeof row.components], review: {
          reviewedAt, reviewer: "Fixture reviewer", rationale: "Pinned component evidence.", sources: row.sources,
        } },
      };
      expect(SafetyScoreV9MechanismReviewOverlayFileSchema.safeParse({
        ...mechanismFixture, overlays: [{ ...row, reviewedAt, components }],
      }).success).toBe(true);
    },
  );

  it.each([
    "2026-02-30T12:30:01Z", "2025-02-29T00:00:00Z", "0000-01-01T00:00:00Z",
    "2026-10-18T24:00:00Z", "2026-10-18T12:60:00Z", "2026-10-18T12:30:60Z",
    "2026-10-18T12:30:01+00:00", "2026-10-18T12:30:01-01:00", "2026-10-18T12:30Z",
    "2026-10-18T12:30:01", "2026-10-18T12:30:01.1234Z", "2026-10-18 12:30:01Z",
  ])("rejects malformed or non-UTC review pin %s at both scopes", (reviewedAt) => {
    const row = mechanismFixture.overlays[0]!;
    const componentKey = Object.keys(row.components)[0]!;
    expect(SafetyScoreV9MechanismReviewOverlayFileSchema.safeParse({
      ...mechanismFixture, overlays: [{ ...row, reviewedAt }],
    }).success).toBe(false);
    expect(SafetyScoreV9MechanismReviewOverlayFileSchema.safeParse({
      ...mechanismFixture, overlays: [{ ...row, components: {
        ...row.components,
        [componentKey]: { ...row.components[componentKey as keyof typeof row.components], review: {
          reviewedAt, reviewer: "Fixture reviewer", rationale: "Pinned component evidence.", sources: row.sources,
        } },
      } }],
    }).success).toBe(false);
  });

  it("rejects transfer rows without a canonical deployment", () => {
    expect(SafetyScoreV9ReviewedTransferFileSchema.safeParse(transferFixture).success).toBe(true);
    const malformed = structuredClone(transferFixture) as Record<string, unknown> & {
      reviews: Array<{ deployments: Array<{ scope: string }> }>;
    };
    malformed.reviews[0]!.deployments.forEach((deployment) => {
      deployment.scope = "additional";
    });
    expect(SafetyScoreV9ReviewedTransferFileSchema.safeParse(malformed).success).toBe(false);
  });

  it.each([
    [SafetyScoreV9MechanismReviewOverlayFileSchema, { ...mechanismFixture, overlays: [mechanismFixture.overlays[0], mechanismFixture.overlays[0]] }, "overlays"],
    [SafetyScoreV9ReviewedTransferFileSchema, { ...transferFixture, reviews: [transferFixture.reviews[0], transferFixture.reviews[0]] }, "reviews"],
  ])("rejects duplicate asset identities at the collection path", (schema, input, path) => {
    const result = schema.safeParse(input);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(expect.objectContaining({ code: "custom", path: [path] }));
    }
  });

  it.each([
    { name: "a missing haircut", ratio: 0.9, overlay: {}, uncovered: true },
    { name: "a haircut that covers it", ratio: 0.9, overlay: { collateralizationMeasurement: { ratio: 0.904 } }, uncovered: false },
    { name: "a haircut that has grown too small", ratio: 0.9, overlay: { collateralizationMeasurement: { ratio: 0.93 } }, uncovered: true },
    { name: "a recorded reason", ratio: 0.9, overlay: { ratioBelowOneReason: { downToRatio: 0.9 } }, uncovered: false },
    { name: "a reason that no longer covers it", ratio: 0.9, overlay: { ratioBelowOneReason: { downToRatio: 0.95 } }, uncovered: true },
    { name: "rounding", ratio: 0.9951, overlay: {}, uncovered: false },
  ])("treats a ratio below 1 with $name as uncovered=$uncovered", ({ ratio, overlay, uncovered }) => {
    const row = (metrics: object) => ({ assetId: "alpha", metrics, ...overlay }) as SafetyScoreV9MechanismReviewOverlay;
    expect(uncoveredCollateralizationRatios([row({ collateralizationRatio: ratio })]).map((gap) => gap.source))
      .toEqual(uncovered ? ["recorded"] : []);
    expect(uncoveredCollateralizationRatios([row({})], new Map([["alpha", ratio]])).map((gap) => gap.source))
      .toEqual(uncovered ? ["live"] : []);
  });

  it("never shadows a complete canonical assurance report with unavailable curation", () => {
    const assetIdsWithAssuranceReport = new Set(
      (stablecoinsGenerated as Array<Pick<StablecoinMeta, "id" | "proofOfReserves">>)
        .filter((coin) => {
          const report = coin.proofOfReserves?.latestReport;
          return report?.periodEnd != null &&
            report.publishedAt != null &&
            report.assuranceMethod !== "unknown" &&
            report.scope !== "unknown";
        })
        .map((coin) => coin.id),
    );

    const overlays = (mechanismOverlays as { overlays: Array<Record<string, unknown>> }).overlays;
    const violations = overlays.flatMap((overlay) => {
      const archetype = overlay.archetype as string;
      const assuranceField = ASSURANCE_COMPONENT_BY_ARCHETYPE[archetype];
      if (!assuranceField) return [];
      const components = overlay.components as Record<string, { applicability?: string }> | undefined;
      const component = components?.[assuranceField];
      if (component?.applicability !== "unavailable") return [];
      if (!assetIdsWithAssuranceReport.has(overlay.assetId as string)) return [];
      return [`${overlay.assetId}.${assuranceField}`];
    });

    expect(violations).toEqual([]);
  });
});
