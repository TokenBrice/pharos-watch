import { describe, expect, it } from "vitest";

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import executionReviewRegistry from "@shared/data/safety-score-v9/exit-execution-model-reviews-v1.json";
import reserveBounds from "@shared/data/safety-score-v9/reserve-bound-facts-v1.json";
import { compileBridgeReach } from "@shared/lib/safety-score-v9/bridge-outsider-reach";
import { normalizeDeploymentId } from "@shared/types/deployment-id";
import { compileReviewedControlScope, v1005ReviewIsCurrent, weightedReviewIsCurrent } from "@shared/lib/safety-score-v9/control-scope";
import { V9_REVIEW_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/safety-score-v9/evidence";
import { exitExecutionInKindReviewDigest, exitExecutionReviewDigest } from "@shared/lib/safety-score-v9/exit-execution";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { admitV10ReserveObservation, resolveV10ReserveObservationDeploymentRefs } from "@shared/lib/safety-score-v9/reserve-scope";
import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { ExitExecutionModelReviewSchema } from "@shared/types/exit-route";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { buildSafetyScoreV9ReserveBoundFacts, compileSafetyScoreV9ReserveBoundFacts } from "../../src/lib/safety-score-v9/extension-reserve-bounds";
import { buildSafetyScoreV9BaselineExtension } from "../../src/lib/safety-score-v9/extension";
import { getSafetyScoreV9MechanismOverlayEvidence } from "../../src/lib/safety-score-v9/extension-mechanism";
import { makeV9FixedInput } from "../../src/test-helpers/v9-fixed-input";
import {
  buildCurationExpiryQueue,
  buildCurationExpiryReport,
  defaultCurationExpirySources,
  enumerateEvidenceFamilyBoundaries,
  groupRenewalCalendar,
  parseCurationExpiryHorizon,
  renderCurationExpiryQueue,
  runCurationExpiryQueue,
  renderCurationExpiryReport,
  utcWeekStartDate,
  type CurationExpirySources,
} from "../list-curation-expiry-queue";

// 2026-08-20T13:17:29Z, the clock of the incident capture this queue was built for.
const CLOCK_SEC = 1_787_231_849;
const DAY = 86_400;

function isoDaysAgo(days: number): string {
  return new Date((CLOCK_SEC - days * DAY) * 1_000).toISOString().slice(0, 10);
}

function curatedMeta(id: string, compositionAsOf: string, reviewOverrides: Record<string, unknown> = {}): StablecoinMeta {
  return {
    id, name: id, symbol: id.toUpperCase(), flags: {},
    reserves: [{ name: "USDC backing", pct: 100, risk: "low", coinId: "usdc-circle", depType: "collateral" }],
    reserveReview: {
      reviewedAt: compositionAsOf, reviewer: "test", confidence: "verified", scope: "full-composition",
      knownUnknownExposurePct: 0, compositionAsOf, sources: [{ label: "test", url: "https://example.com/" }], ...reviewOverrides,
    },
  } as unknown as StablecoinMeta;
}

function replayFixture(o: { liveReserveMap?: Record<string, unknown>; liveToFallbackCoins?: string[]; supplyById?: Record<string, number | null> } = {}) {
  return {
    pipeline: {
      fixedInput: { clockSec: CLOCK_SEC, liveReserveMap: o.liveReserveMap ?? {}, liveToFallbackCoins: o.liveToFallbackCoins ?? [] },
      evaluatedSet: { assets: Object.entries(o.supplyById ?? {}).map(([assetId, circulatingUsd]) => ({ assetId, stressState: { exitPortfolio: { circulatingUsd } } })) },
    },
  };
}

describe("buildCurationExpiryQueue", () => {
  it("lists only admitted compositions expiring within the lookahead, sorted by evaluated-set supply", () => {
    const metaById = new Map<string, StablecoinMeta>([
      // Admitted today, crosses the 31-day + 7-day grace bound within
      // the 10-day lookahead.
      ["small-expiring", curatedMeta("small-expiring", isoDaysAgo(30))],
      ["big-expiring", curatedMeta("big-expiring", isoDaysAgo(30))],
      ["unknown-supply-expiring", curatedMeta("unknown-supply-expiring", isoDaysAgo(30))],
      // Inadmissible today (non-zero known unknown): the worklist owns it.
      ["gap-inadmissible", curatedMeta("gap-inadmissible", isoDaysAgo(5), { knownUnknownExposurePct: 1.3 })],
      // Already past the 38-day effective bound: also worklist territory, not preventive.
      ["expired-out", curatedMeta("expired-out", isoDaysAgo(40))],
      // Fresh composition: admitted now and at the lookahead — excluded.
      ["fresh-ok", curatedMeta("fresh-ok", isoDaysAgo(2))],
      // Would expire, but a live snapshot published this cycle — excluded.
      ["live-covered", curatedMeta("live-covered", isoDaysAgo(25))],
    ]);

    const rows = buildCurationExpiryQueue(
      replayFixture({
        liveReserveMap: { "live-covered": [{ name: "live", pct: 100, risk: "low" }] },
        supplyById: { "big-expiring": 5_000_000, "small-expiring": 10_000, "unknown-supply-expiring": null },
      }),
      10, metaById,
    );
    expect(rows.map((r) => [r.assetId, r.supplyUsd])).toEqual([["unknown-supply-expiring", null], ["big-expiring", 5_000_000], ["small-expiring", 10_000]]);
    expect(rows.every((r) => r.hasCollateralLinks && r.adapterState === "none")).toBe(true);
  });

  it("distinguishes null, missing and observed zero supply in deterministic ordering and rendered totals", () => {
    const ids = ["zero", "unknown-z", "known", "unknown-a"];
    const rows = buildCurationExpiryQueue(
      replayFixture({ supplyById: { zero: 0, "unknown-z": null, known: 42 } }),
      10, new Map(ids.map((id) => [id, curatedMeta(id, isoDaysAgo(30))])),
    );
    expect(rows.map((r) => [r.assetId, r.supplyUsd, r.supplyAvailability])).toEqual([
      ["unknown-a", null, "unavailable"], ["unknown-z", null, "unavailable"], ["known", 42, "known"], ["zero", 0, "known"],
    ]);
    expect(rows[0].supplyUnavailableReason).toBe("missing-captured-supply");
    const md = renderCurationExpiryQueue(rows, 10);
    expect(md).toContain("2 known, 2 unavailable; known-supply subtotal USD 42 (not a full-cohort total)");
    expect(md).toContain("| unknown-a | unavailable | missing-captured-supply |");
    expect(md).toContain("| zero | 0 | known |");
  });
});

// Active evidence families. Registries are injected: no live-registry counts.

const HORIZON_SEC = CLOCK_SEC + 10 * DAY;
const isoSec = (sec: number) => new Date(sec * 1_000).toISOString();
const isoDate = (sec: number) => isoSec(sec).slice(0, 10);

function emptySources(o: Partial<CurationExpirySources> = {}): CurationExpirySources {
  const metaById = new Map<string, StablecoinMeta>();
  const s: CurationExpirySources = { classificationsFor: () => [], metaById, executionReviews: [], supplyAttribution: {}, economicPlanQuarantines: new Map(), transferReviews: [], reserveBoundFacts: {}, wrapperReviews: {}, operationalResilienceOverlays: null, ...o };
  if (!o.metaById) {
    const r = [...s.executionReviews, ...Object.values(s.supplyAttribution).flat(), ...s.transferReviews] as { assetId?: string; identity?: { assetId?: string } }[];
    for (const id of [...Object.keys(s.reserveBoundFacts), ...r.map((x) => x.assetId ?? x.identity?.assetId)]) if (id) metaById.set(id, {} as never);
  }
  return s;
}

function familyReplay(o: { supplyById?: Record<string, number | null>; liveReserveMap?: Record<string, unknown>; compiledAssets?: unknown[] | null; extensionAssets?: unknown[] | null; economicModels?: Record<string, string> } = {}) {
  const base = replayFixture({ supplyById: o.supplyById, liveReserveMap: o.liveReserveMap });
  return {
    pipeline: {
      ...base.pipeline,
      fixedInput: {
        ...base.pipeline.fixedInput, baseInputGenerationId: "base-gen", sourceGeneration: "source-gen",
        safetyScoreV9SupplyAttributionById: Object.fromEntries(Object.entries(o.economicModels ?? {}).map(([id, model]) => [id, { model }])),
      },
      ...(o.compiledAssets === null ? {} : { compiledFacts: { assets: o.compiledAssets ?? [] } }),
      ...(o.extensionAssets === null ? {} : { extension: { assets: o.extensionAssets ?? [] } }),
    },
  };
}

function executionReview(assetId: string, reviewedAt: string, expiresAt: string) {
  const template = ExitExecutionModelReviewSchema.parse(executionReviewRegistry.reviews[0]);
  return { ...template, identity: { ...template.identity, assetId }, reviewedAt, expiresAt };
}

function transferReview(assetId: string, reviewedAt: string, attestation?: { reviewedAt: string; expiresAt: string }) {
  return {
    assetId,
    reviewedAt,
    ...(attestation ? { transferScopeAttestation: { ...attestation, deploymentKey: `ethereum:0x${"1".repeat(40)}` } } : {}),
  };
}

function rowKeys(rows: readonly { family: string; assetId: string; disposition: string }[]) {
  return rows.map((row) => [row.family, row.assetId, row.disposition]);
}

describe("buildCurationExpiryReport evidence families", () => {
  it.each([
    ["gusd-gemini", "2027-02-07"],
    ["usdc-circle", "2027-03-10"],
    ["gdlr-doma", "2027-02-03"],
    ["pyusd-paypal", null],
  ] as const)("queues only report-derived assurance for %s (last admitted %s)", (assetId, date) => {
    const metaById = new Map([[assetId, ACTIVE_META_BY_ID.get(assetId)!]]);
    const initial = makeV9FixedInput({ assetId, clockSec: Date.parse("2026-12-22T16:00:00Z") / 1_000 });
    const extension = buildSafetyScoreV9BaselineExtension(initial, { metaById });
    const compiled = extension.assets[0];
    const governing = compiled?.componentEvidence.find(row => row.componentKey === "mechanism-risk-review:governing-assurance:assuranceAndReconciliation");
    expect(compiled?.researchEvidence.find(row => governing?.evidenceKeys.includes(row.evidenceKey))?.sourceId)
      .toBe(date === null ? "safety-score-v9.mechanism-review-overlay" : "stablecoin.proof-of-reserves.latest-report");
    expect(compiled?.mechanismRiskReview).toMatchObject({
      assuranceAndReconciliation: { status: { observationState: "known" } },
    });
    const replay = familyReplay({ extensionAssets: extension.assets, liveReserveMap: initial.liveReserveMap });
    replay.pipeline.fixedInput.clockSec = initial.clockSec;
    const sources = emptySources({ metaById });
    const report = buildCurationExpiryReport(replay, 0, sources, initial.clockSec, parseCurationExpiryHorizon("2027-03-15"));
    expect(report.status).toBe("complete");
    expect(report.reserveRows).toEqual([]);
    if (date === null) {
      expect(report.upcoming.some((row) => row.family === "assurance-report")).toBe(false);
      return;
    }
    expect(report.upcoming).toContainEqual(expect.objectContaining({
      family: "assurance-report", assetId, scope: "assuranceAndReconciliation",
      boundarySemantics: "inclusive", lastAdmittedSec: Date.parse(date) / 1_000, disposition: "admitted",
    }));
    const cutoff = buildCurationExpiryReport(replay, 0, sources, initial.clockSec, parseCurationExpiryHorizon(date));
    expect(cutoff.upcoming.some((row) => row.family === "assurance-report")).toBe(false);
    const expired = makeV9FixedInput({ assetId, clockSec: Date.parse(date) / 1_000 + 1 });
    replay.pipeline.fixedInput.clockSec = expired.clockSec;
    replay.pipeline.extension = buildSafetyScoreV9BaselineExtension(expired, { metaById });
    expect(buildCurationExpiryReport(replay, 0, sources, expired.clockSec).lapsed)
      .toContainEqual(expect.objectContaining({ family: "assurance-report", assetId, disposition: "lapsed" }));
  });

  it.each([
    ["mechanism-risk-review", true, "assurance-overlay-digest-mismatch"],
    ["mechanism-risk-review", false, "assurance-overlay-evidence-unresolved"],
    ["mechanism-risk-review-history", true, null],
  ] as const)("uses the captured PYUSD overlay under %s (evidence present: %s)", (componentKey, hasEvidence, diagnostic) => {
    const assetId = "pyusd-paypal";
    const clockSec = Date.parse("2026-12-22T16:00:00Z") / 1_000;
    const metaById = new Map([[assetId, ACTIVE_META_BY_ID.get(assetId)!]]);
    const { assets: [asset] } = buildSafetyScoreV9BaselineExtension(makeV9FixedInput({ assetId, clockSec }), { metaById });
    const overlay = getSafetyScoreV9MechanismOverlayEvidence(assetId, "fiat-cash", clockSec)!;
    const sourceId = "safety-score-v9.mechanism-review-overlay";
    const evidence = new ReviewEvidenceBuilder(assetId, clockSec);
    const { assuranceAndReconciliation: _assurance, ...components } = overlay.payload.components;
    evidence.add({
      ...overlay, componentKeys: [componentKey], sourceId, publishedBy: "unknown", confidence: "manual-review",
      payload: { ...overlay.payload, components },
    });
    const captured = evidence.finish();
    const replay = familyReplay({ extensionAssets: [{
      ...asset,
      componentEvidence: [...asset.componentEvidence.filter((row) => row.componentKey !== "mechanism-risk-review" && !row.componentKey.startsWith("mechanism-risk-review:governing-assurance:")), ...captured.componentEvidence],
      researchEvidence: [...asset.researchEvidence.filter((row) => row.sourceId !== sourceId), ...(hasEvidence ? captured.researchEvidence : [])],
    }] });
    replay.pipeline.fixedInput.clockSec = clockSec;
    const report = buildCurationExpiryReport(replay, 90, emptySources({ metaById }), clockSec);
    expect(report.status).toBe(diagnostic ? "partial" : "complete");
    if (diagnostic) {
      expect(report.diagnostics).toContainEqual({
        family: "assurance-report", assetId, scope: "assuranceAndReconciliation", message: diagnostic,
      });
      expect(report.upcoming.some((row) => row.family === "assurance-report")).toBe(false);
    } else {
      expect(report.upcoming).toContainEqual(expect.objectContaining({
        family: "assurance-report", assetId, lastAdmittedSec: Date.parse("2027-03-10") / 1_000,
      }));
    }
  });

  it("lists execution reviews at the exact inclusive boundary but not one second later, joined to compiled certificates", () => {
    const due = executionReview("exec-due", isoSec(CLOCK_SEC - 20 * DAY), isoSec(HORIZON_SEC - 1));
    const later = executionReview("exec-later", isoSec(CLOCK_SEC - 20 * DAY), isoSec(HORIZON_SEC));
    const unjoined = executionReview("exec-unjoined", isoSec(CLOCK_SEC - 20 * DAY), isoSec(CLOCK_SEC + DAY));
    const report = buildCurationExpiryReport(
      familyReplay({
        compiledAssets: [{
          assetId: "exec-due",
          exitRoutes: [{ routeKey: "redemption:g:r", scoreEligible: true, executionCertificate: { reviewDigest: exitExecutionInKindReviewDigest(due) } }],
        }],
      }),
      10,
      emptySources({ executionReviews: [due, later, unjoined] }),
    );
    expect(report.status).toBe("complete");
    expect(rowKeys(report.upcoming).sort()).toEqual([
      ["execution-review", "exec-due", "admitted"],
      ["execution-review", "exec-unjoined", "unknown"],
    ]);
    const dueRow = report.upcoming.find((row) => row.assetId === "exec-due")!;
    expect(dueRow.lastAdmittedSec).toBe(HORIZON_SEC - 1);
    expect(dueRow.boundarySemantics).toBe("inclusive");
    expect(dueRow.scope).toContain(exitExecutionReviewDigest(due));
    expect(report.upcoming.find((row) => row.assetId === "exec-unjoined")!.reason).toBe("no-captured-certificate-for-review");
    expect(report.census.find((row) => row.family === "execution-review")).toMatchObject({ records: 3, upcoming: 2, later: 1 });
  });

  it("treats a missing compiled-facts join as an explicit partial census, never a healthy admission", () => {
    const review = executionReview("exec-due", isoSec(CLOCK_SEC - DAY), isoSec(CLOCK_SEC + DAY));
    const report = buildCurationExpiryReport(familyReplay({ compiledAssets: null }), 10, emptySources({ executionReviews: [review] }));
    expect(report.status).toBe("partial");
    expect(report.diagnostics.map((row) => row.message)).toContain("replay-field-missing:pipeline.compiledFacts.assets");
    expect(report.upcoming[0]).toMatchObject({ disposition: "unknown", reason: "replay-compiled-facts-missing" });
    const markdown = renderCurationExpiryReport(report);
    expect(markdown).toContain("Report status: **partial**");
    expect(markdown.indexOf("## Census diagnostics")).toBeLessThan(markdown.indexOf("## Upcoming active evidence deadlines"));
  });

  it("projects supply plans, partitions, exclusions and native single-route reviews with their own boundary semantics", () => {
    const window = (assetId: string, expiresAtSec: number, extra: Record<string, unknown> = {}) =>
      ({ assetId, reviewedAtSec: CLOCK_SEC - 20 * DAY, expiresAtSec, ...extra });
    const maxAgeDays = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.reviewMaxAgeDays;
    const report = buildCurationExpiryReport(
      familyReplay({
        economicModels: { "plan-admitted": "reviewed-economic-deployment-partition-v1" },
        extensionAssets: [
          { assetId: "plan-admitted", supplyReview: { selectedBridgeRoutes: [] } },
          { assetId: "excluded", supplyReview: { selectedBridgeRoutes: [], providerRowExclusions: [{ review: { assetId: "excluded", chainId: "fraxtal", contractAddress: "0xabc" } }] } },
          { assetId: "native", supplyReview: { selectedBridgeRoutes: [{ deploymentRouteKey: "gnosis:native", supplyShare: 1 }] } },
        ],
      }),
      10,
      emptySources({
        economicPlanQuarantines: new Map([["plan-quarantined", new Error("bad plan")]]),
        supplyAttribution: {
          // Exclusive explicit expiry: expiresAtSec = horizon is last admitted one second earlier.
          reviews: [window("plan-admitted", HORIZON_SEC), window("plan-quarantined", HORIZON_SEC), window("plan-later", HORIZON_SEC + 1)],
          providerChainPartitionReviews: [window("partitioned", CLOCK_SEC + DAY, { chainId: "xlayer" })],
          providerRowExclusionReviews: [window("excluded", CLOCK_SEC + DAY, { chainId: "fraxtal", contractAddress: "0xabc" })],
          nativeSingleRouteReviews: [{ assetId: "native", routeId: "gnosis:native", reviewedAt: isoDate(HORIZON_SEC - maxAgeDays * DAY - DAY) }],
        },
      }),
    );
    expect(rowKeys(report.upcoming).sort()).toEqual([
      ["supply-native-single-route", "native", "admitted"],
      ["supply-partition", "partitioned", "unknown"],
      ["supply-plan", "plan-admitted", "admitted"],
      ["supply-plan", "plan-quarantined", "rejected"],
      ["supply-row-exclusion", "excluded", "admitted"],
    ]);
    const plan = report.upcoming.find((row) => row.assetId === "plan-admitted")!;
    expect(plan).toMatchObject({ boundarySec: HORIZON_SEC, boundarySemantics: "exclusive", lastAdmittedSec: HORIZON_SEC - 1 });
    expect(report.census.find((row) => row.family === "supply-plan")!.later).toBe(1);
  });

  it("derives transfer review and scope-attestation boundaries independently, with an earlier policy cap winning", () => {
    const accessMaxAge = V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.accessReviewMaxAgeSec;
    const topReviewed = isoDate(HORIZON_SEC - accessMaxAge - DAY);
    const report = buildCurationExpiryReport(familyReplay(), 10, emptySources({
      transferReviews: [
        // Explicit expiry first (exclusive at the attestation date).
        transferReview("explicit-first", isoDate(CLOCK_SEC - DAY), { reviewedAt: isoDate(CLOCK_SEC - DAY), expiresAt: isoDate(CLOCK_SEC + 2 * DAY) }),
        // The review-age bound closes before an authored far-future expiry.
        transferReview("policy-first", isoDate(CLOCK_SEC - DAY), {
          reviewedAt: isoDate(CLOCK_SEC + 5 * DAY - V9_REVIEW_EVIDENCE_MAX_AGE_SEC),
          expiresAt: isoDate(CLOCK_SEC + 400 * DAY),
        }),
        transferReview("top-level-due", topReviewed),
      ],
    }));
    const byAsset = (assetId: string, family: string) => report.upcoming.find((row) => row.assetId === assetId && row.family === family)!;
    expect(byAsset("explicit-first", "transfer-scope")).toMatchObject({ controllingBudget: "explicit expiresAt", boundarySemantics: "exclusive" });
    expect(byAsset("policy-first", "transfer-scope").controllingBudget).toContain("reviewedResearchMaxAgeSec");
    expect(byAsset("policy-first", "transfer-scope").boundarySemantics).toBe("inclusive");
    expect(byAsset("top-level-due", "transfer-review")).toMatchObject({ disposition: "unknown", reason: "material-scope-join-not-reproduced" });
    expect(report.upcoming.filter((row) => row.family === "transfer-review").map((row) => row.assetId)).toEqual(["top-level-due"]);
  });

  it("enrolls scoped control questions and process reviews from mint and bridge profiles via exported resolvers", () => {
    const questionReviewed = HORIZON_SEC - 1 - 90 * DAY;
    const processExpires = isoDate(CLOCK_SEC + 3 * DAY);
    const meta = {
      ...curatedMeta("controlled", isoDaysAgo(2)),
      mintAuthority: {
        authorityGraph: { review: {
          observedAt: isoDate(CLOCK_SEC - 10 * DAY), reviewedAt: isoDate(CLOCK_SEC - 9 * DAY), expiresAt: processExpires, reviewer: "test",
          pin: { chain: "ethereum", position: "1", hash: `0x${"a".repeat(64)}`, timestamp: isoSec(CLOCK_SEC - 10 * DAY) },
        } },
        review: { scopedQuestions: [{ controlRef: "ethereum:0xabc", question: "Is the minter key independent?", reviewedAt: isoSec(questionReviewed), reviewer: "test" }] },
      },
      bridgeRouteRisk: { controls: [{ outsiderReach: [{ routeRef: "ethereum:0xdef", kind: "escrow", observedAt: isoDate(HORIZON_SEC - DAY - 90 * DAY) }] }], scopedQuestions: [{ controlRef: "route-a", question: "Who can pause the bridge?", reviewedAt: isoDate(CLOCK_SEC - 200 * DAY), reviewer: "test" }] },
    } as unknown as StablecoinMeta;
    const report = buildCurationExpiryReport(familyReplay(), 10, emptySources({ metaById: new Map([["controlled", meta]]) }));
    const process = report.upcoming.find((row) => row.family === "mint-control")!;
    expect(process).toMatchObject({ assetId: "controlled", disposition: "admitted", lastAdmittedSec: Date.parse(`${processExpires}T00:00:00Z`) / 1_000 });
    expect(process.scope).toContain("mintAuthority/authorityGraph/review");
    const question = report.upcoming.find((row) => row.family === "scoped-control-question")!;
    expect(question.lastAdmittedSec).toBe(HORIZON_SEC - 1);
    expect(question.scope).toContain("ethereum:0xabc");
    expect(report.upcoming.find((row) => row.family === "bridge-control")).toMatchObject({ disposition: "admitted", lastAdmittedSec: Date.parse(isoDate(HORIZON_SEC - DAY)) / 1_000, scope: expect.stringContaining("outsider-reach ethereum:0xdef") });
    expect(report.lapsed.map((row) => [row.family, row.scope.split(" ")[0]])).toEqual([["scoped-control-question", "bridge-control"]]);
  });

  it("enrolls erc4626-deployed-exposure on the 90d standing-structure budget", () => {
    const mk = (id: string, reviewedAt: string) => ({
      ...curatedMeta(id, isoDaysAgo(2)),
      liveReservesConfig: { adapter: "erc4626-single-asset", params: { deployedExposure: { basis: "Reviewed allocation", reviewedAt } } },
    }) as unknown as StablecoinMeta;
    const maxDays = V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.standingStructureMaxAgeSec / DAY;
    const rep = buildCurationExpiryReport(familyReplay({ liveReserveMap: { due: [{ name: "x", pct: 100, risk: "low" }] } }), 10, emptySources({
      metaById: new Map([["due", mk("due", isoDaysAgo(maxDays - 5))], ["lapsed", mk("lapsed", isoDaysAgo(maxDays + 1))], ["fresh", mk("fresh", isoDaysAgo(10))]]),
    }));
    expect([rowKeys(rep.upcoming), rowKeys(rep.lapsed)]).toEqual([[["erc4626-deployed-exposure", "due", "admitted"]], [["erc4626-deployed-exposure", "lapsed", "lapsed"]]]);
    expect(rep.census.find((r) => r.family === "erc4626-deployed-exposure")).toMatchObject({ records: 3, upcoming: 1, lapsed: 1, later: 1 });
  });

  it("keeps a live-covered asset's family rows even though its reserve-composition row is skipped", () => {
    const report = buildCurationExpiryReport(
      familyReplay({ liveReserveMap: { "live-covered": [{ name: "live", pct: 100, risk: "low" }] } }),
      10,
      emptySources({
        metaById: new Map([["live-covered", curatedMeta("live-covered", isoDaysAgo(30))]]),
        transferReviews: [transferReview("live-covered", isoDate(CLOCK_SEC - DAY), { reviewedAt: isoDate(CLOCK_SEC - DAY), expiresAt: isoDate(CLOCK_SEC + DAY) })],
      }),
    );
    expect(report.reserveRows).toEqual([]);
    expect(rowKeys(report.upcoming)).toEqual([["transfer-scope", "live-covered", "unknown"]]);
  });

  it("isolates malformed records and conflicting duplicate identities, merging exact aliases", () => {
    const good = transferReview("good", isoDate(CLOCK_SEC - DAY), { reviewedAt: isoDate(CLOCK_SEC - DAY), expiresAt: isoDate(CLOCK_SEC + DAY) });
    const conflicting = transferReview("dup", isoDate(CLOCK_SEC - DAY), { reviewedAt: isoDate(CLOCK_SEC - DAY), expiresAt: isoDate(CLOCK_SEC + 2 * DAY) });
    const report = buildCurationExpiryReport(familyReplay(), 10, emptySources({
      transferReviews: [{ assetId: "broken" }, good, good, conflicting,
        transferReview("dup", isoDate(CLOCK_SEC - DAY), { reviewedAt: isoDate(CLOCK_SEC - DAY), expiresAt: isoDate(CLOCK_SEC + 3 * DAY) })],
    }));
    expect(report.status).toBe("partial");
    expect(report.diagnostics.map((row) => row.scope)).toContain("transfer-review-overlays-v1.json#/reviews/0");
    expect(report.diagnostics.map((row) => row.message)).toContain("duplicate-scope-identity-with-conflicting-clocks");
    expect(report.upcoming.filter((row) => row.assetId === "good")).toHaveLength(1);
    expect(report.upcoming.filter((row) => row.assetId === "dup")).toHaveLength(1);
  });

  it("sums supply once per distinct asset and keeps null, missing and observed zero distinct", () => {
    const window = (assetId: string, chainId: string) => ({ assetId, chainId, reviewedAtSec: CLOCK_SEC - DAY, expiresAtSec: CLOCK_SEC + DAY });
    const report = buildCurationExpiryReport(familyReplay({ supplyById: { multi: 100, zero: 0, nulled: null } }), 10, emptySources({
      supplyAttribution: { providerChainPartitionReviews: [window("multi", "a"), window("multi", "b"), window("zero", "a"), window("nulled", "a"), window("missing", "a")] },
    }));
    expect(report.upcoming.map((row) => [row.assetId, row.supplyUsd])).toEqual([
      ["missing", null], ["nulled", null], ["multi", 100], ["multi", 100], ["zero", 0],
    ]);
    expect(report.upcoming.map((row) => row.supplyUnavailableReason)).toEqual(["missing-captured-supply", null, null, null, null]);
    expect(renderCurationExpiryReport(report)).toContain("2 known, 2 unavailable; known-supply subtotal USD 100 (not a full-cohort total)");
  });

  it("accounts wrapper and operational overlays as an inactive/history census, never as upcoming renewals", () => {
    const report = buildCurationExpiryReport(familyReplay(), 10, emptySources({
      wrapperReviews: { reviews: [{ assetId: "w", reviewedAt: isoDate(CLOCK_SEC - DAY), expiresAt: isoDate(CLOCK_SEC + DAY) }], localReviews: [{ assetId: "w", expiresAtSec: CLOCK_SEC - DAY }] },
      operationalResilienceOverlays: [{ assetId: "o", expiresAt: isoDate(CLOCK_SEC + DAY) }],
    }));
    expect(report.upcoming).toEqual([]);
    expect(report.inactiveHistory.map((row) => [row.disposition, row.records, row.datesPassed, row.datesWithinLookahead])).toEqual([
      ["inactive", 1, 0, 1], ["inactive", 1, 1, 0], ["history", 1, 0, 1],
    ]);
    const absent = buildCurationExpiryReport(familyReplay(), 10, emptySources()).inactiveHistory[2]!;
    expect(absent.records).toBeNull();
  });

  it("omits inactive assets and keeps C scopes through their last second", () => {
    const t = 1795651200, rep = familyReplay(), src = defaultCurationExpirySources(); rep.pipeline.fixedInput.clockSec = t;
    const u = src.reserveBoundFacts["usdy-ondo-finance"]!, r = buildCurationExpiryReport(rep, 45, emptySources({
      classificationsFor: () => [0, 1].map(age => ({ cause: "C", scope: { pillar: "backing" }, id: "review",
        reviewedAt: isoSec(t - V9_REVIEW_EVIDENCE_MAX_AGE_SEC - age) })) as never,
      metaById: new Map([["ok", {} as never]]), reserveBoundFacts: { ok: u, off: u },
      executionReviews: [executionReview("off", isoSec(t - DAY), isoSec(t - 1))],
      supplyAttribution: { reviews: [{ assetId: "off", reviewedAtSec: t - DAY, expiresAtSec: t + DAY }] },
      transferReviews: [transferReview("off", "2026-11-25", { reviewedAt: "2026-11-25", expiresAt: "2026-11-27" })],
    }));
    expect(r.nondisclosure).toHaveLength(1);
    expect(renderCurationExpiryReport(r)).toContain("ok · backing · review");
    const l = buildCurationExpiryReport(rep, 45, src);
    expect([rowKeys(r.upcoming), r.lapsed, r.census.filter((c) => c.inactive === 1).map((c) => c.family), [...l.upcoming, ...l.lapsed].every((x) => ACTIVE_META_BY_ID.has(x.assetId))]).toEqual([
      [["reserve-bound-fact", "ok", "unknown"]], [], ["execution-review", "supply-plan", "transfer-review", "transfer-scope", "reserve-bound-fact"], true,
    ]);
  });
});

describe("evidence family boundary parity with production resolvers (canonical registries)", () => {
  const { boundaries, diagnostics } = enumerateEvidenceFamilyBoundaries(replayFixture(), defaultCurationExpirySources());

  it("queues commodity reviews at UTC midnight", () => {
    const rows = boundaries.filter((row) => row.family === "physical-to-usd");
    expect(rows.some((row) => row.lastAdmittedSec === Date.parse("2027-02-25T00:00:00Z") / 1000
      && row.controllingBudget === "physicalToUsd.reviewExpiresAt")).toBe(true);
  });

  it("parses every canonical record without census diagnostics", () => {
    expect(diagnostics).toEqual([]);
  });

  it("matches execution-scope, weighted-quorum and process-review resolvers at the exact boundary and one second later", () => {
    let checked = 0;
    for (const row of boundaries.filter((entry) => entry.family === "mint-control" || entry.family === "bridge-control")) {
      const meta = ACTIVE_META_BY_ID.get(row.assetId)!;
      const pointer = row.source.replace(/^meta\./, "").split("/");
      const record = pointer.reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], meta) as never;
      const kind = row.scope.split(" ")[0];
      if (kind === "execution-scope") {
        const expired = (clockSec: number) => compileReviewedControlScope(record, (record as { controllerDeployment: string }).controllerDeployment,
          row.assetId, clockSec, V9_REVIEW_EVIDENCE_MAX_AGE_SEC).diagnostics.includes("execution-review-expired");
        expect([row.source, expired(row.lastAdmittedSec), expired(row.lastAdmittedSec + 1)]).toEqual([row.source, false, true]);
      } else if (kind === "outsider-reach") {
        const profile = meta.bridgeRouteRisk!, control = profile.controls![Number(pointer[2])]!;
        const deploymentId = normalizeDeploymentId((record as { routeRef: string }).routeRef);
        const current = (clockSec: number) => compileBridgeReach({ assetId: row.assetId, deploymentId, clockSec,
          controls: [{ control, failureDomainKeys: ["bridge"] }], tokenShare: () => 0 })[0]!.mintShare !== null;
        expect([row.source, current(row.lastAdmittedSec), current(row.lastAdmittedSec + 1)]).toEqual([row.source, true, false]);
      } else {
        const current = (clockSec: number) => kind === "weighted-quorum"
          ? weightedReviewIsCurrent(record, clockSec, V9_REVIEW_EVIDENCE_MAX_AGE_SEC)
          : v1005ReviewIsCurrent(record, clockSec, V9_REVIEW_EVIDENCE_MAX_AGE_SEC);
        // Other gates (status, pins) may reject at both clocks; the boundary never extends.
        expect([row.source, current(row.lastAdmittedSec + 1)]).toEqual([row.source, false]);
      }
      checked += 1;
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("matches the scoped reserve-observation admission at the exact boundary and one second later", () => {
    const rows = boundaries.filter((entry) => entry.family === "reserve-observation");
    for (const row of rows) {
      const meta = ACTIVE_META_BY_ID.get(row.assetId)!;
      const observation = meta.reserveReview!.observations![Number(row.source.split("/").pop())]!;
      const expired = (clockSec: number) => admitV10ReserveObservation({
        observation, deploymentRefs: resolveV10ReserveObservationDeploymentRefs(meta), clockSec, policy: V9_CANDIDATE_POLICY_V1.policy,
      }).rejectionCodes.includes("expired");
      expect([row.source, expired(row.lastAdmittedSec), expired(row.lastAdmittedSec + 1)]).toEqual([row.source, false, true]);
    }
    expect(rows.length).toBeGreaterThan(0);
  });

  it("matches production bound compilation across expiry boundaries", () => {
    const rows = boundaries.filter((e) => e.family === "reserve-bound-fact");
    const { aggregate, previousAggregate } = reserveBounds.maturityPresentations["usdg-paxos"];
    const assets = reserveBounds.assets as Record<string, readonly { factKey: string; scope: { exposureKey?: string } }[]>;
    let transitions = 0;
    for (const row of rows) {
      const k = assets[row.assetId]?.find((f) => f.factKey === (row.scope === previousAggregate ? aggregate : row.scope))?.scope.exposureKey;
      const p = k ? [{ name: "x", pct: 100, risk: "very-low" as const, sourceKey: k }] : [];
      const state = (clockSec: number, key = row.scope) => compileSafetyScoreV9ReserveBoundFacts({
        fixedInput: { clockSec, liveReserveMap: { [row.assetId]: p }, liveReserveProvenanceMap: {}, pegDataById: {}, sourceGeneration: "g" },
        extension: { sources: { liveReserves: { generationId: "g", maxAgeSec: null }, researchOverlays: { generationId: "g" } } },
        asset: { assetId: row.assetId, reserveBoundFacts: buildSafetyScoreV9ReserveBoundFacts(row.assetId, p, { clockSec }) },
        evidence: new Map(), gaps: new Map(), causeResolutionDiagnostics: [],
      } as never).find((f) => f.fact.factKey === key)?.status.observationState ?? null;
      if (row.scope === previousAggregate) {
        for (const t of [row.lastAdmittedSec, row.lastAdmittedSec + 1]) expect([state(t), state(t, aggregate)]).toEqual([null, "known"]);
      } else {
        const a = state(row.lastAdmittedSec), b = state(row.lastAdmittedSec + 1);
        if (a === "known") { transitions++; expect([row.scope, b]).toEqual([row.scope, "stale"]); }
        else expect([row.scope, a, b]).toEqual([row.scope, "unsupported", "unsupported"]);
      }
    }
    expect(transitions).toBeGreaterThan(0);
  });
});

function certifiedReview(assetId: string, boundarySec: number) {
  const review = executionReview(assetId, isoSec(CLOCK_SEC - 20 * DAY), isoSec(boundarySec));
  return {
    review,
    compiled: { assetId, exitRoutes: [{ routeKey: `redemption:${assetId}`, scoreEligible: true, executionCertificate: { reviewDigest: exitExecutionReviewDigest(review) } }] },
  };
}

describe("renewal calendar and absolute horizon", () => {
  const HORIZON = parseCurationExpiryHorizon("2027-01-19")!;

  it("parses --horizon as the exclusive UTC start of a real calendar date", () => {
    expect(HORIZON).toEqual({ date: "2027-01-19", startSec: Date.parse("2027-01-19T00:00:00Z") / 1_000 });
    // Engines roll 2027-02-30 forward; the UTC round trip rejects it.
    expect(parseCurationExpiryHorizon("2027-02-30")).toBeNull();
    expect(parseCurationExpiryHorizon("2027-1-19")).toBeNull();
    expect(parseCurationExpiryHorizon("19/01/2027")).toBeNull();
  });

  it("starts every UTC week on Monday and rolls over at Monday 00:00:00Z", () => {
    const at = (iso: string) => Date.parse(iso) / 1_000;
    expect(utcWeekStartDate(at("2026-11-23T00:00:00Z"))).toBe("2026-11-23");
    expect(utcWeekStartDate(at("2026-11-23T00:00:01Z"))).toBe("2026-11-23");
    expect(utcWeekStartDate(at("2026-11-29T23:59:59Z"))).toBe("2026-11-23");
    expect(utcWeekStartDate(at("2026-11-30T00:00:00Z"))).toBe("2026-11-30");
    // ISO-week year boundary: Friday 2027-01-01 belongs to the week of 2026-12-28.
    expect(utcWeekStartDate(at("2027-01-01T12:00:00Z"))).toBe("2026-12-28");
  });

  it("groups upcoming rows by the UTC Monday of their effective boundary", () => {
    const sunday = certifiedReview("expires-sunday", Date.parse("2026-11-29T23:59:59Z") / 1_000);
    const monday = certifiedReview("expires-monday", Date.parse("2026-11-30T00:00:00Z") / 1_000);
    const report = buildCurationExpiryReport(familyReplay({ compiledAssets: [sunday.compiled, monday.compiled] }), 200, emptySources({ executionReviews: [sunday.review, monday.review] }));
    expect(groupRenewalCalendar(report.upcoming).map((w) => [w.weekStart, w.rows.map((r) => r.assetId)])).toEqual([["2026-11-23", ["expires-sunday"]], ["2026-11-30", ["expires-monday"]]]);
    const md = renderCurationExpiryReport(report, { byWeek: true });
    expect(md).toContain("## Renewal calendar by UTC week (Monday start)");
    expect(md).toContain("| 2026-11-23 | 2026-11-29 | 2026-11-15 | execution-review | execution-review | expires-sunday |");
    expect(md).toContain("| 2026-11-30 | 2026-11-30 | 2026-11-16 | execution-review | execution-review | expires-monday |");
  });

  it("adds the calendar only on request, leaving the default report byte-identical", () => {
    const row = certifiedReview("default-window", CLOCK_SEC + 5 * DAY);
    const report = buildCurationExpiryReport(familyReplay({ compiledAssets: [row.compiled] }), 10, emptySources({ executionReviews: [row.review] }), CLOCK_SEC);
    expect(report.horizon).toBeNull();
    const plain = renderCurationExpiryReport(report);
    expect(plain.startsWith("# Safety Score evidence pre-expiry queue (lookahead 10d)\n")).toBe(true);
    expect(plain).not.toContain("Renewal calendar");
    expect(plain).not.toContain("horizon");
    const withCalendar = renderCurationExpiryReport(report, { byWeek: true });
    const censusAt = plain.indexOf("## Family census");
    expect(withCalendar.slice(0, withCalendar.indexOf("## Renewal calendar"))).toBe(plain.slice(0, censusAt));
    expect(withCalendar.slice(withCalendar.indexOf("## Family census"))).toBe(plain.slice(censusAt));
    expect(withCalendar).toContain("| 2026-08-24 | 2026-08-25 | 2026-08-11 | execution-review | execution-review | default-window |");
  });

  it("ends the window at the exclusive UTC start of --horizon, excluding the named date itself", () => {
    const inside = certifiedReview("expires-inside", HORIZON.startSec - 1);
    const atHorizon = certifiedReview("expires-at-horizon", HORIZON.startSec);
    const report = buildCurationExpiryReport(
      familyReplay({ compiledAssets: [inside.compiled, atHorizon.compiled] }), 10,
      emptySources({ executionReviews: [inside.review, atHorizon.review] }), CLOCK_SEC, HORIZON,
    );
    expect([report.lookaheadDays, report.horizon]).toEqual([null, HORIZON]);
    expect(report.upcoming.map((r) => [r.assetId, r.lastAdmittedSec])).toEqual([["expires-inside", HORIZON.startSec - 1]]);
    expect(report.census.find((r) => r.family === "execution-review")).toMatchObject({ upcoming: 1, later: 1 });
    const md = renderCurationExpiryReport(report);
    expect(md.startsWith("# Safety Score evidence pre-expiry queue (horizon 2027-01-19, exclusive UTC start)\n")).toBe(true);
    expect(md).toContain("## Curated reserve pre-expiry queue (horizon 2027-01-19, exclusive UTC start)");
  });

  it("applies the absolute horizon to the curated composition queue", () => {
    const metaById = new Map([["composition-due", curatedMeta("composition-due", isoDaysAgo(30))]]);
    expect(buildCurationExpiryQueue(replayFixture(), 10, metaById, undefined, parseCurationExpiryHorizon("2026-08-27"))).toEqual([]);
    expect(buildCurationExpiryQueue(replayFixture(), 10, metaById, undefined, parseCurationExpiryHorizon("2026-08-29")).map((r) => r.assetId)).toEqual(["composition-due"]);
  });

  it("rejects --horizon usage errors at the CLI boundary", () => {
    const dir = mkdtempSync(join(tmpdir(), "expiry-queue-flags-"));
    try {
      const replayPath = join(dir, "replay.json"), outputPath = join(dir, "queue.md");
      writeFileSync(replayPath, JSON.stringify({
        pipeline: {
          fixedInput: { clockSec: Date.parse("2026-10-01T00:00:00Z") / 1_000, liveReserveMap: {}, liveToFallbackCoins: [] },
          compiledFacts: { assets: [] }, extension: { assets: [] }, evaluatedSet: { assets: [] },
        },
      }));
      const run = (...args: string[]) => runCurationExpiryQueue(["--replay", replayPath, ...args]);
      expect(run("--horizon", "2027-01-19", "--by-week", "--output", outputPath)).toBe(0);
      const md = readFileSync(outputPath, "utf8");
      expect(md.startsWith("# Safety Score evidence pre-expiry queue (horizon 2027-01-19, exclusive UTC start)")).toBe(true);
      expect(md).toContain("## Renewal calendar by UTC week (Monday start)");
      expect(md).not.toContain("usdy-ondo-finance");
      for (const [args, msg] of [
        [["--days", "10", "--horizon", "2027-01-19"], "--days and --horizon cannot be used together"],
        [["--horizon", "2027-02-30"], "--horizon must be a UTC calendar date in YYYY-MM-DD form"],
        [["--horizon", "2026-09-01"], "is not after the capture clock"],
      ] as const) {
        expect(() => run(...args)).toThrow(expect.objectContaining({ exitCode: 2, message: expect.stringContaining(msg) }));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
