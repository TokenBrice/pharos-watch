// Nightly tier: PR coverage retained by scripts/ci/check-dependency-review-gaps.ts
// (the static-guards STRUCTURAL_CHECKS entry builds and evaluates the audit on the repo every code PR).
import { describe, expect, it } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveAdapterKey, LiveReservesConfig } from "@shared/types/live-reserves";
import type { SafetyScoreV9CurrentCard } from "@shared/types/safety-score-v9-public";
import { SAFETY_SCORE_METHODOLOGY_VERSION as METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import {
  makeReportCardsV9Card as mkCard, makeReportCardsV9PartialCard as mkPartial, makeReportCardsV9Pillars as mkPillars,
  makeReportCardsV9ArchivedResponse as mkArchived, makeReportCardsV9Response as mkResp,
  type ReportCardsV9ResponseFixturePreset,
} from "@shared/test-utils/report-cards-v9";
import { makeCoverageCoin as coin } from "./helpers/coverage-coin";
import { dependencyReview, reserveReview, targetDisposition } from "./generate-dependency-coverage-audit.test-support";
import { buildDependencyCoverageAudit as runAudit, evaluateDependencyCoverageStructure as evalStruct } from "../lib/dependency-coverage-audit";
import ledger from "@shared/data/coverage-dispositions/dependency-coverage-reviewed-ledger.json";
import { runCli } from "../maintenance/generate-dependency-coverage-audit";
import { reconcileDependencyGraph, renderDependencyGraphReconciliationMarkdown } from "../maintenance/reconcile-dependency-graph";

const liveConfig = (adapter: LiveReserveAdapterKey): LiveReservesConfig => ({
  adapter, version: 1, semantics: "collateral-mix",
  inputs: { primary: { kind: "http-json", url: `https://example.test/${adapter}.json` } },
});
const PRESET = {
  safetyScoreIdentity: {
    model: "v9", schemaVersion: 1, methodologyVersion: METHODOLOGY_VERSION, policyId: "safety-score-v9",
    policyDigest: "a".repeat(64), evaluationBuildDigest: "b".repeat(64),
    baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`, publicationGenerationId: "v9-publication-audit-test",
  },
  defaultUpdatedAt: 1_752_534_060, asOfSec: 1_752_534_000,
  source: { candidateId: "safety-score-v9:v1:audit-test", factSetDigest: "c".repeat(64), resultDigest: "d".repeat(64), sourceGenerations: { reportCards: "source-1" } },
} satisfies ReportCardsV9ResponseFixturePreset;

interface CardIn { id: string; score?: number | null; overallScore?: number | null; backingFromLiveReserves?: boolean; dependencyCoverage?: SafetyScoreV9CurrentCard["dependencyCoverage"]; }
interface EdgeIn {
  from: string; to: string; kind?: "serial" | "basket";
  materiality?: "serial" | "serial-blocked" | "basket-weighted" | "basket-bounded-unknown";
  weight: number | null; type?: "collateral" | "mechanism";
  provenance?: SafetyScoreV9CurrentCard["dependencies"]["serial"][number]["provenance"];
}
const sc = (id: string, score: number | null): CardIn => ({ id, score });
const prov = (source: "variant" | "manual" | "live-reserve") => ({ source, evidenceAsOf: null, intermediary: null });
const adapterRev = (adapter: string, extra: Record<string, unknown> = {}) => ({
  adapter, reviewer: "reviewer", reviewedAt: "2026-07-12",
  sourceFiles: [`worker/src/cron/reserve-adapters/${adapter}.ts`], rationale: "Fixture adapter mapping review.", ...extra,
});

function reportCardFixture(inputCards: CardIn[], edges: EdgeIn[] = [], opts: { methodologyVersion?: string; version?: "report9" } = {}) {
  const scoreById = new Map(inputCards.map((c) => [c.id, c.score ?? c.overallScore ?? null]));
  const parentEv = (edge: EdgeIn, gaps: string[]) => {
    const score = scoreById.get(edge.from) ?? null;
    return {
      upstreamAssetId: edge.from, score, ratingStatus: score == null ? "not-rated" as const : "rated" as const,
      partialEvidence: null, causeGapRefs: score == null ? [gaps.indexOf(`parent:${edge.from}:unknown`)] : [],
      limitedEvidenceCauses: score == null ? ["U" as const] : [], ...(edge.provenance ? { provenance: edge.provenance } : {}),
    };
  };
  const cards = inputCards.map((c): SafetyScoreV9CurrentCard => {
    const score = scoreById.get(c.id) ?? null;
    const gaps = [...new Set(edges.filter((e) => e.to === c.id && scoreById.get(e.from) == null).map((e) => `parent:${e.from}:unknown`))].sort();
    const serial = edges.filter((e) => e.to === c.id && (e.kind === "serial" || e.type === "mechanism"))
      .map((e) => ({ ...parentEv(e, gaps), blocked: e.materiality === "serial-blocked" })).sort((a, b) => a.upstreamAssetId.localeCompare(b.upstreamAssetId));
    const basket = edges.filter((e) => e.to === c.id && e.kind !== "serial" && e.type !== "mechanism")
      .map((e) => ({ ...parentEv(e, gaps), weight: e.weight ?? 0, boundedUnknown: e.materiality === "basket-bounded-unknown" })).sort((a, b) => a.upstreamAssetId.localeCompare(b.upstreamAssetId));
    return mkCard({
      id: c.id, localCauseGaps: gaps, score, backingFromLiveReserves: c.backingFromLiveReserves, dependencyCoverage: c.dependencyCoverage,
      ...(score === null ? {
        grade: "NR", ratingStatus: "not-rated", qualityScore: null, pegMultiplier: null, pegAdjustedScore: null,
        pillars: mkPillars({ backing: null, exit: null, control: null }), weakestPillar: null,
        nrReasons: [{ code: "missing-pillar", message: "Required pillar evidence is missing.", field: "backing", origin: "asset" }], breakdowns: null,
      } : {}),
      dependencies: { serial, basket, cycleBlocked: false, reasonCodes: [] },
    });
  }).sort((a, b) => a.id.localeCompare(b.id));
  const preset = { ...PRESET, safetyScoreIdentity: { ...PRESET.safetyScoreIdentity, methodologyVersion: opts.methodologyVersion ?? METHODOLOGY_VERSION } };
  return (opts.version === "report9" ? mkResp : mkArchived)(preset, () => mkCard(), { cards });
}

const upstreamMechanism = () => ({ name: "Mechanism claim", pct: 100, risk: "low", coinId: "upstream", depType: "mechanism" } as const);
const usdcCollateral = () => ({ name: "USDC", pct: 100, risk: "low", coinId: "usdc-circle", depType: "collateral" } as const);
const parentEdge = (from: string, weight: number, type: EdgeIn["type"]): EdgeIn => ({ from, to: "dependent", weight, type });
const basketEdge = (weight: number): EdgeIn => ({ from: "upstream", to: "dependent", kind: "basket", weight });
const upstreamReport = (edges: EdgeIn[], opts?: Parameters<typeof reportCardFixture>[2]) => reportCardFixture([sc("upstream", 80), sc("dependent", 70)], edges, opts);
const usdcReport = () => reportCardFixture([sc("usdc-circle", 80)]);

const activeCoins: StablecoinMeta[] = [
  coin({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" }),
  coin({ id: "usdt-tether", symbol: "USDT", name: "Tether USD" }),
  coin({ id: "wrap-usdc", symbol: "wUSDC", reserves: [usdcCollateral()] }),
  coin({ id: "manual-usdt", symbol: "mUSDT", dependencies: [{ id: "usdt-tether", weight: 0.5, type: "mechanism" }], dependencyReview: dependencyReview([{ id: "usdt-tether", type: "mechanism", weight: 0.5, reason: "Fixture mechanism dependency." }]) }),
  coin({ id: "cash-only", symbol: "CASH", reserves: [{ name: "Cash", pct: 90, risk: "very-low" }, { name: "Stablecoin basket", pct: 10, risk: "low", depType: "mechanism" }] }),
  coin({ id: "lone-high", symbol: "LONE", name: "Lone High", contracts: [{ chain: "base", address: "0x0000000000000000000000000000000000000001", decimals: 18 }] }),
];

describe("generate-dependency-coverage-audit", () => {
  it("joins the latest dated review per claim without admitting edges or counting superseded seeds", () => {
    const row = { ...ledger.decisions.find((item) => item.status === "resolved")!, dependentId: "wrap-usdc", upstreamId: "usdc-circle" };
    const seed = { ...ledger.decisions[0], claimGroupId: row.claimGroupId };
    const reviewLedger = { ...ledger, decisions: [
      row, { ...row, rationale: "Same-day update" }, seed, { ...row, firstSeenAt: "2025-01-01", reviewedAt: "2025-01-02" },
    ] };
    const input = { activeCoins: [], reviewLedger };
    const audit = runAudit(input);
    expect(audit.reviewLedger).toMatchObject({
      decisionCount: 4, counts: { open: 0, resolved: 1 },
      claims: [{ rationale: "Same-day update", edgePresent: false, marketCapUsd: null }],
    });
    expect(audit.dependencyEdges).toEqual([]);
    expect(runAudit({ activeCoins, reviewLedger }).reviewLedger.claims[0].edgePresent).toBe(true);
    expect(() => runAudit({ ...input, reviewLedger: { ...ledger, decisions: [{ ...row, reviewedAt: null }] } })).toThrow();
  });

  it("reconciles published dependency origins independently of live backing and retains unknown set-level facts", () => {
    const runtimeCoins = ["parent", "variant", "manual", "live", "mixed", "legacy"].map((id) => coin({ id }));
    const reportCards = reportCardFixture(runtimeCoins.map(({ id }) => ({ id, score: 80, backingFromLiveReserves: true })), [
      { from: "parent", to: "variant", kind: "serial", weight: null, provenance: prov("variant") },
      { from: "parent", to: "manual", kind: "serial", weight: null, provenance: prov("manual") },
      { from: "parent", to: "live", kind: "basket", weight: 0.4, provenance: prov("live-reserve") },
      { from: "parent", to: "mixed", kind: "serial", weight: null, provenance: prov("variant") },
      { from: "parent", to: "mixed", kind: "basket", weight: 0.2, provenance: prov("live-reserve") },
      { from: "parent", to: "legacy", kind: "basket", weight: 0.3 },
    ]);
    const audit = runAudit({ activeCoins: runtimeCoins, reportCards });
    expect(audit.dependencyProvenance.map(({ coinId, source, dependencyFromLive, publishedSources, unknownSourceCount }) => ({ coinId, source, dependencyFromLive, publishedSources, unknownSourceCount }))).toEqual([
      { coinId: "parent", source: null, dependencyFromLive: null, publishedSources: [], unknownSourceCount: 0 },
      { coinId: "variant", source: "variant", dependencyFromLive: false, publishedSources: ["variant"], unknownSourceCount: 0 },
      { coinId: "manual", source: "manual", dependencyFromLive: false, publishedSources: ["manual"], unknownSourceCount: 0 },
      { coinId: "live", source: "live-reserve", dependencyFromLive: true, publishedSources: ["live-reserve"], unknownSourceCount: 0 },
      { coinId: "mixed", source: "mixed", dependencyFromLive: true, publishedSources: ["live-reserve", "variant"], unknownSourceCount: 0 },
      { coinId: "legacy", source: null, dependencyFromLive: null, publishedSources: [], unknownSourceCount: 1 },
    ]);
    for (const row of audit.dependencyProvenance) {
      expect(row).toMatchObject({ baseSource: null, fallbackReason: null, backingFromLiveReserves: true, availableWeight: null, unavailableWeight: null, mappedLiveReserveShare: null, unmappedLiveReserveShare: null });
    }
    expect(audit.dependencyEdges.find((e) => e.to === "variant")?.dependencySource).toBe("variant");
    expect(audit.dependencyEdges.find((e) => e.to === "live")?.weight).toBe(0.4);
  });

  it("classifies the consumed parent lane and keeps dispositions while any graph or role input is unavailable", () => {
    const parent = mkPartial("backing", "A", { id: "parent" });
    const pe = { reasonCode: parent.partialEvidence!.reasonCode, excludedPillars: parent.partialEvidence!.excludedPillars, causes: parent.partialEvidence!.causes };
    const baseRole = { upstreamAssetId: "parent", weight: 1, targetPillar: "control" as const, ratingStatus: "rated" as const, limitedEvidenceCauses: [], cycleBlocked: false, evidenceRefIds: [], failureDomains: [] };
    const child = mkCard({
      id: "child", localCauseGaps: ["parent-backing", "parent-oracle"],
      dependencies: {
        serial: [{ upstreamAssetId: "parent", score: 80, ratingStatus: "rated", partialEvidence: pe, causeGapRefs: [], limitedEvidenceCauses: [], blocked: false }],
        basket: [{ upstreamAssetId: "parent", weight: 0.35, score: null, ratingStatus: "pipeline-gap", partialEvidence: null, causeGapRefs: [0], limitedEvidenceCauses: [], boundedUnknown: true }],
        roles: [
          { ...baseRole, edgeKey: "control", exposureKey: "control", riskEventKey: "control", role: "control-operator", inheritedDimensions: ["control"], unavailableDimensions: [], score: 80, partialEvidence: null, causeGapRefs: [], boundedUnknown: false },
          { ...baseRole, edgeKey: "oracle", exposureKey: "oracle", riskEventKey: "oracle", role: "oracle-nav", inheritedDimensions: ["oracle-nav"], unavailableDimensions: ["oracle-nav"], score: null, partialEvidence: pe, causeGapRefs: [1], boundedUnknown: true },
        ],
        cycleBlocked: false, reasonCodes: [],
      },
    });
    const coins = [coin({ id: "parent" }), coin({ id: "child" })], dispositions = [targetDisposition("parent", "active")];
    const auditCards = (card: SafetyScoreV9CurrentCard) => runAudit({ activeCoins: coins, targetDispositions: dispositions, reportCards: mkResp(PRESET, mkCard, { cards: [card, parent] }) });
    const audit = auditCards(child);
    expect(audit.dependencyEdges.map((e) => [e.reportKind, e.targetScoreability, e.reportedWeight])).toEqual([["basket", "pipeline-gap", 0.35], ["serial", "scoreable", null]]);
    expect([audit.summary.unavailableTargetEdgeCount, audit.summary.unavailableTargetDispositionGapCount, audit.targetDispositionValidationIssues]).toEqual([1, 0, []]);

    const roleOnlyGap = mkCard({ ...child, localCauseGaps: ["parent-oracle"], dependencies: { ...child.dependencies, basket: [], roles: child.dependencies.roles!.map((r) => ({ ...r, causeGapRefs: r.score === null ? [0] : [] })) } });
    expect(auditCards(roleOnlyGap).targetDispositionValidationIssues).toEqual([]);
    expect(auditCards(mkCard({ ...roleOnlyGap, dependencies: { ...roleOnlyGap.dependencies, serial: [] } })).targetDispositionValidationIssues).toEqual([]);
    const allAvailable = mkCard({ ...child, localCauseGaps: [], dependencies: { ...child.dependencies, basket: [], roles: child.dependencies.roles!.filter((r) => r.score !== null) } });
    expect(auditCards(allAvailable).targetDispositionValidationIssues).toContainEqual(expect.objectContaining({ targetId: "parent", reason: "target-now-scoreable" }));
  });

  it("propagates older held publication provenance separately from newer capture and checkout", () => {
    const rc = usdcReport();
    rc.publicationHealth = { ...rc.publicationHealth, status: "held", attemptedAtSec: rc.updatedAt + 60, heldSinceSec: rc.updatedAt + 60, reasons: [{ code: "dex-stale" }] };
    const audit = runAudit({ activeCoins, reportCards: rc, generatedAt: "2026-10-08T12:00:00Z", checkoutRevision: "a".repeat(40) });
    expect(audit.provenance.publication).toEqual({ safetyScoreIdentity: rc.safetyScoreIdentity, asOfSec: rc.asOfSec, updatedAt: rc.updatedAt, source: rc.source, publicationHealth: rc.publicationHealth });
    const report = reconcileDependencyGraph(JSON.parse(JSON.stringify(audit)), "b".repeat(40));
    expect(report.provenance).toEqual({ publication: audit.provenance.publication, auditCheckoutRevision: "a".repeat(40), checkoutRevision: "b".repeat(40), publicationComparisonStatus: audit.summary.publicationComparisonStatus });
    const md = renderDependencyGraphReconciliationMarkdown(report);
    for (const frag of ["Audit capture: 2026-10-08T12:00:00Z", `As of: ${rc.asOfSec}; updated: ${rc.updatedAt}; health: held`, "sourceGenerations"]) expect(md).toContain(frag);
  });

  it("keeps absent legacy provenance unknown and rejects malformed provided provenance", () => {
    const audit = runAudit({ activeCoins, reportCards: usdcReport() });
    const next = runAudit({ activeCoins, reportCards: reportCardFixture([sc("usdc-circle", 80)], [], { version: "report9" }) });
    expect([next.summary, next.provenance]).toEqual([audit.summary, audit.provenance]);
    const legacy = JSON.parse(JSON.stringify(audit));
    delete legacy.provenance;
    const report = reconcileDependencyGraph(legacy, null);
    expect([report.provenance.publication, report.provenance.auditCheckoutRevision]).toEqual([null, null]);
    expect(renderDependencyGraphReconciliationMarkdown(report)).toContain("Publication identity and clocks: unknown / legacy capture.");
    const malformed = JSON.parse(JSON.stringify(audit));
    malformed.provenance.publication.source.sourceGenerations = { reserves: 42 };
    expect(() => reconcileDependencyGraph(malformed, null)).toThrow();
    const invalidClock = usdcReport();
    invalidClock.updatedAt = invalidClock.asOfSec - 1;
    expect(() => runAudit({ activeCoins, reportCards: invalidClock })).toThrow();
    expect(runAudit({ activeCoins }).provenance).toEqual({ publication: null, checkoutRevision: null });
  });

  it("warns on publication skew while retaining provenance failures and deferring authored-kind checks", () => {
    const coins = [coin({ id: "upstream" }), coin({ id: "dependent", reserves: [upstreamMechanism()] })];
    const rc = upstreamReport([basketEdge(1)], { methodologyVersion: `${METHODOLOGY_VERSION}.1` });
    const audit = runAudit({ activeCoins: coins, reportCards: rc, targetDispositions: [targetDisposition("upstream", "active", { reviewer: "" })] });
    expect([audit.summary.publicationComparisonStatus, audit.summary.publishedKindMismatchCount, audit.warnings.some((w) => w.startsWith("checkout-production-skew:"))]).toEqual(["checkout-production-skew", 1, true]);
    expect(evalStruct(audit, { publishedOnly: true })).toEqual(["target disposition validation issue invariant failed with 1 finding"]);
    expect(evalStruct(audit)).toContain("published kind mismatch invariant failed with 1 finding");
    const matched = runAudit({ activeCoins: coins, reportCards: upstreamReport([basketEdge(1)]) });
    expect(matched.summary.publicationComparisonStatus).toBe("matched");
    expect(evalStruct(matched, { publishedOnly: true })).toEqual(["published kind mismatch invariant failed with 1 finding"]);
  });

  it("accepts several unit-weight serial parents while rejecting overweight baskets and partial serial claims", () => {
    const audit = runAudit({ activeCoins: [
      coin({ id: "parent-a" }), coin({ id: "parent-b" }),
      coin({ id: "serial", dependencies: [{ id: "parent-a", weight: 1, type: "wrapper" }, { id: "parent-b", weight: 1, type: "mechanism" }] }),
      coin({ id: "basket", dependencies: [{ id: "parent-a", weight: 0.6, type: "collateral" }, { id: "parent-b", weight: 0.6, type: "collateral" }] }),
      coin({ id: "partial-serial", dependencies: [{ id: "parent-a", weight: 0.9, type: "mechanism" }] }),
    ] });
    expect(audit.overweightEffectiveSets).toEqual([expect.objectContaining({ coinId: "basket", totalWeight: 1.2 })]);
    expect(audit.summary.invalidSerialDependencyWeightCount).toBe(1);
    expect(evalStruct(audit)).toContain("invalid serial dependency weight invariant failed with 1 finding");
  });

  it("gates missing authored types and published kind disagreements", () => {
    const coins = [coin({ id: "upstream" }), coin({ id: "dependent", reserves: [{ name: "Legacy untyped", pct: 20, risk: "low", coinId: "upstream" }, { name: "Reviewed mechanism", pct: 80, risk: "low", coinId: "upstream", depType: "mechanism" }] })];
    const audit = runAudit({ activeCoins: coins, reportCards: upstreamReport([basketEdge(0.8)]) });
    expect([audit.summary.coinIdWithoutDepTypeCount, audit.summary.publishedKindMismatchCount]).toEqual([1, 1]);
    expect(evalStruct(audit, { publishedOnly: true })).toEqual(["published kind mismatch invariant failed with 1 finding", "coinId without depType invariant failed with 1 finding"]);
    const staticAudit = runAudit({ activeCoins: coins });
    expect(staticAudit.summary.publishedKindMismatchCount).toBeNull();
    expect(evalStruct(staticAudit)).toEqual(["invalid serial dependency weight invariant failed with 1 finding", "coinId without depType invariant failed with 1 finding"]);
  });

  it.each(["serial", "basket"] as const)("compares published %s edges with variant precedence over reserve slices", (kind) => {
    const coins = [coin({ id: "upstream" }), coin({ id: "dependent", variantOf: "upstream", reserves: [{ name: "Parent shares", pct: 100, risk: "low", coinId: "upstream", depType: "collateral" }] })];
    const audit = runAudit({ activeCoins: coins, reportCards: upstreamReport([{ from: "upstream", to: "dependent", kind, weight: kind === "serial" ? null : 1 }]) });
    expect(audit.summary.publishedKindMismatchCount).toBe(kind === "serial" ? 0 : 1);
  });

  it("gates untyped published runtime coverage even when authored reserves are typed", () => {
    const coins = [coin({ id: "upstream" }), coin({ id: "dependent", reserves: [{ name: "USDC", pct: 100, risk: "low", coinId: "upstream", depType: "collateral" }] })];
    const cards: CardIn[] = [{ id: "upstream", score: 80 }, { id: "dependent", score: 70, dependencyCoverage: [{ upstreamLabel: "USDC", upstreamAssetId: "upstream", share: 1, reason: "coinId-without-depType", sourceAsOf: null, identityVerified: true }] }];
    const audit = runAudit({ activeCoins: coins, reportCards: reportCardFixture(cards) });
    expect([audit.summary.coinIdWithoutDepTypeCount, audit.summary.publishedCoinIdWithoutDepTypeCount]).toEqual([0, 1]);
    expect(evalStruct(audit, { publishedOnly: true })).toEqual(["published runtime coinId without depType invariant failed with 1 finding"]);
    const skewed = runAudit({ activeCoins: coins, reportCards: reportCardFixture(cards, [], { methodologyVersion: "0.0" }) });
    expect([skewed.summary.publicationComparisonStatus, skewed.summary.publishedCoinIdWithoutDepTypeCount, evalStruct(skewed, { publishedOnly: true })]).toEqual(["checkout-production-skew", 1, []]);
  });

  it("counts manual collateral omitted by the linked reserve identity set", () => {
    const audit = runAudit({ activeCoins: [
      coin({ id: "represented" }), coin({ id: "omitted" }),
      coin({ id: "dependent", reserves: [{ name: "Represented reserve", pct: 80, risk: "low", coinId: "represented", depType: "collateral" }], dependencies: [{ id: "omitted", type: "collateral", weight: 0.2 }], dependencyReview: dependencyReview([{ id: "omitted", type: "collateral", weight: 0.2, reason: "Manual holding." }]) }),
    ] });
    expect(audit.summary.mixedSourceGuardCount).toBe(1);
    expect(evalStruct(audit)).toContain("mixed-source authoring guard invariant failed with 1 finding");
  });

  it("preserves blocked and bounded lanes and unwraps site-data payloads", () => {
    const reportCards = reportCardFixture([sc("upstream", null), sc("dependent", 70)], [
      { from: "upstream", to: "dependent", kind: "serial", materiality: "serial-blocked", weight: null },
      { from: "upstream", to: "dependent", kind: "basket", materiality: "basket-bounded-unknown", weight: 0.3 },
    ]);
    const input = { activeCoins: [coin({ id: "upstream" }), coin({ id: "dependent" })], generatedAt: "2026-09-01T00:00:00.000Z" };
    const audit = runAudit({ ...input, reportCards });
    expect(audit.dependencyEdges).toEqual(expect.arrayContaining([
      expect.objectContaining({ reportMateriality: "serial-blocked", reportedWeight: null, targetScoreability: "active-nr" }),
      expect.objectContaining({ reportMateriality: "basket-bounded-unknown", reportedWeight: 0.3, targetScoreability: "active-nr" }),
    ]));
    expect(runAudit({ ...input, reportCards: { payload: reportCards } })).toEqual(audit);
  });

  it("rejects legacy and malformed report-card inputs through the canonical schema", () => {
    expect(() => runAudit({ activeCoins: [], reportCards: { cards: [{ id: "dependent", overallScore: 70 }], dependencyGraph: { edges: [] } } })).toThrow("Report-card input is malformed");
    expect(() => runAudit({ activeCoins: [], reportCards: { ...reportCardFixture([sc("dependent", 70)]), model: "v8" } })).toThrow("model");
  });

  it("finds raw-suppressed self edges, effective duplicates, SCCs, authored repeats, and true overweight sets", () => {
    const audit = runAudit({ activeCoins: [
      coin({ id: "self", dependencies: [{ id: "self", weight: 1, type: "collateral" }] }),
      coin({ id: "cycle-a", dependencies: [{ id: "cycle-b", weight: 1, type: "mechanism" }] }),
      coin({ id: "cycle-b", dependencies: [{ id: "cycle-a", weight: 1, type: "mechanism" }] }),
      coin({ id: "dup-target" }),
      coin({ id: "duplicate", dependencies: [{ id: "dup-target", weight: 0.25, type: "collateral" }, { id: "dup-target", weight: 0.25, type: "collateral" }] }),
      coin({ id: "target-a" }), coin({ id: "target-b" }),
      coin({ id: "overweight", dependencies: [{ id: "target-a", weight: 0.7, type: "collateral" }, { id: "target-b", weight: 0.5, type: "collateral" }] }),
      coin({ id: "floating-one", dependencies: [{ id: "target-a", weight: 0.1, type: "collateral" }, { id: "target-b", weight: 0.2, type: "mechanism" }, { id: "dup-target", weight: 0.7, type: "wrapper" }] }),
      coin({ id: "split-reserve", reserves: [{ name: "Route one", pct: 40, risk: "low", coinId: "target-a", depType: "collateral" }, { name: "Route two", pct: 30, risk: "medium", coinId: "target-a", depType: "collateral" }] }),
    ] });
    expect(audit.summary).toMatchObject({ staticSelfEdgeCount: 1, staticDuplicateEdgeCount: 1, staticStronglyConnectedComponentCount: 1, rawAuthoredDuplicateCount: 1, overweightEffectiveSetCount: 1 });
    expect(audit.staticGraphDiagnostics.stronglyConnectedComponents).toEqual([["cycle-a", "cycle-b"]]);
    expect(audit.rawAuthoredDuplicates).toEqual(expect.arrayContaining([
      expect.objectContaining({ coinId: "duplicate", source: "dependencies", indices: [0, 1] }),
      expect.objectContaining({ coinId: "split-reserve", source: "reserves", classification: "split positions", indices: [0, 1] }),
    ]));
    expect(audit.overweightEffectiveSets.map((r) => r.coinId)).toEqual(["overweight"]);
  });

  it("reports runtime lifecycle, scoreability, canonical provenance, availability, and adapter review", () => {
    const runtimeCoins = [
      coin({ id: "scoreable", symbol: "GOOD" }), coin({ id: "active-nr", symbol: "NR" }),
      coin({ id: "dependent", symbol: "DEP", liveReservesConfig: liveConfig("accountable") }), coin({ id: "legacy", symbol: "LEG" }),
    ];
    const trackedCoins = [...runtimeCoins, coin({ id: "prelaunch", symbol: "PRE", status: "pre-launch" }), coin({ id: "frozen", symbol: "FRZ", status: "frozen" })];
    const reportCards = reportCardFixture([sc("scoreable", 82), sc("active-nr", null), sc("dependent", 70), sc("legacy", 60)], [
      parentEdge("scoreable", 0.5, "collateral"), parentEdge("active-nr", 0.2, "mechanism"),
      parentEdge("prelaunch", 0.1, "collateral"), parentEdge("frozen", 0.1, "collateral"), parentEdge("missing", 0.1, "collateral"),
    ]);
    const audit = runAudit({
      activeCoins: runtimeCoins, trackedCoins, reportCards,
      targetDispositions: [targetDisposition("active-nr", "active"), targetDisposition("prelaunch", "pre-launch"), targetDisposition("frozen", "frozen")],
      adapterMappingReviews: [adapterRev("accountable")],
    });
    expect(audit.dependencyEdges.map((r) => [r.from, r.targetLifecycle, r.targetScoreability])).toEqual([
      ["active-nr", "active", "active-nr"], ["frozen", "frozen", "frozen"], ["missing", "unknown", "unknown-target"],
      ["prelaunch", "pre-launch", "pre-launch"], ["scoreable", "active", "scoreable"],
    ]);
    expect(audit.dependencyProvenance.find((r) => r.coinId === "dependent")).toMatchObject({ source: null, baseSource: null, availableWeight: null, unavailableWeight: null, mappedLiveReserveShare: null, unmappedLiveReserveShare: null });
    expect(audit.dependencyProvenance.find((r) => r.coinId === "legacy")).toMatchObject({ source: null, availableWeight: null, mappedLiveReserveShare: null });
    expect(audit.adapterMappingReviewGaps).toEqual([]);
    expect(audit.summary).toMatchObject({ unknownTargetEdgeCount: 1, unavailableTargetEdgeCount: 4, unavailableTargetDispositionGapCount: 1, adapterMappingReviewGapCount: 0 });
  });

  it("uses delimiter matchers, preserves ambiguous candidates, excludes generic symbols, and validates reserve dispositions", () => {
    const subject = coin({
      id: "subject", symbol: "SUB",
      reserves: [
        { name: "USDC vault", pct: 20, risk: "low" }, { name: "CASH reserve", pct: 20, risk: "very-low" },
        { name: "MUSDCX strategy", pct: 15, risk: "medium" }, { name: "Stablecoin basket", pct: 15, risk: "low" },
        { name: "External CDP position", pct: 10, risk: "medium" }, { name: "Mystery dependency", pct: 10, risk: "high", depType: "mechanism" },
        { name: "USDC changed slice", pct: 10, risk: "low" },
      ],
      reserveReview: reserveReview({ confidence: "manual-review", knownUnknownExposurePct: 20, nonLinkDispositions: [
        { reserveIndex: 0, reserveName: "USDC vault", pct: 20, disposition: "insufficient-evidence", rationale: "The label alone is not enough to prove the upstream claim.", candidateCoinIds: ["usdc-circle", "usdc-other"] },
        { reserveIndex: 6, reserveName: "Old USDC slice", pct: 10, disposition: "not-applicable", rationale: "This fingerprint is intentionally stale for the audit fixture." },
        { reserveIndex: 0, reserveName: "USDC vault", pct: 20, disposition: "not-applicable", rationale: "This duplicate fingerprint is intentionally stale for the audit fixture." },
      ] }),
    });
    const audit = runAudit({ activeCoins: [subject], trackedCoins: [subject, coin({ id: "usdc-circle", symbol: "USDC" }), coin({ id: "usdc-other", symbol: "USDC" }), coin({ id: "cash-generic", symbol: "CASH" }), coin({ id: "cdp-generic", symbol: "CDP" })] });
    expect(audit.materialUnlinkedReserveSlices.map((r) => r.reserveIndex)).toEqual([5, 0, 3, 6]);
    expect(audit.materialUnlinkedReserveSlices.find((r) => r.reserveIndex === 0)).toMatchObject({ candidateCoinIds: ["usdc-circle", "usdc-other"], matchedSymbols: ["USDC"], reviewStatus: "unresolved", disposition: "insufficient-evidence" });
    expect(audit.materialUnlinkedReserveSlices.find((r) => r.reserveIndex === 6)?.reviewStatus).toBe("unreviewed");
    expect(audit.reserveDispositions).toEqual(expect.arrayContaining([
      expect.objectContaining({ reserveIndex: 0, reviewStatus: "unresolved" }),
      expect.objectContaining({ reserveIndex: 0, reviewStatus: "stale" }),
      expect.objectContaining({ reserveIndex: 6, reviewStatus: "stale", currentReserveName: "USDC changed slice" }),
    ]));
    expect(audit.summary).toMatchObject({ materialUnlinkedReserveSliceCount: 4, unresolvedMaterialReserveSliceCount: 4, staleReserveDispositionCount: 2 });
  });

  it("surfaces exact manual dependency review gaps and stale relationships", () => {
    const missing = coin({ id: "missing-review", dependencies: [{ id: "upstream", weight: 1, type: "mechanism" }] });
    const stale = coin({ id: "stale-review", dependencies: [{ id: "upstream", weight: 1, type: "collateral" }], dependencyReview: dependencyReview([{ id: "different", type: "collateral", weight: 1, reason: "Stale fixture row." }]) });
    const audit = runAudit({ activeCoins: [coin({ id: "upstream" }), coin({ id: "different" }), missing, stale] });
    expect(audit.manualDependencyReviewGaps).toEqual([
      expect.objectContaining({ coinId: "missing-review", dependencyId: "upstream", reason: "missing-review" }),
      expect.objectContaining({ coinId: "stale-review", dependencyId: "different", reason: "stale-relationship" }),
      expect.objectContaining({ coinId: "stale-review", dependencyId: "upstream", reason: "missing-relationship" }),
    ]);
    expect(audit.summary.manualDependencyReviewGapCount).toBe(3);
  });

  it("still reports a relationship that names neither a manual, reserve, nor variant edge", () => {
    const variant = coin({ id: "vault-variant", variantOf: "parent-asset", dependencyReview: dependencyReview([{ id: "unrelated", type: "wrapper", weight: 1, reason: "Stale fixture row." }]) });
    const audit = runAudit({ activeCoins: [coin({ id: "parent-asset" }), coin({ id: "unrelated" }), variant] });
    expect(audit.manualDependencyReviewGaps).toEqual([expect.objectContaining({ coinId: "vault-variant", dependencyId: "unrelated", reason: "stale-relationship" })]);
  });

  it("validates unavailable-target and dynamic adapter registries against current runtime facts", () => {
    const coins = [coin({ id: "mapped", liveReservesConfig: liveConfig("accountable") }), coin({ id: "upstream" }), coin({ id: "orphan" })];
    const audit = runAudit({
      activeCoins: coins, trackedCoins: coins, adapterMappingReviews: [],
      targetDispositions: [targetDisposition("upstream", "pre-launch"), targetDisposition("orphan", "pre-launch")],
      reportCards: reportCardFixture([sc("upstream", 80), { id: "mapped", score: 70, backingFromLiveReserves: true }], [{ from: "upstream", to: "mapped", weight: 1, type: "collateral", provenance: prov("live-reserve") }]),
    });
    expect(audit.targetDispositionValidationIssues).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: "upstream", reason: "lifecycle-mismatch" }),
      expect.objectContaining({ targetId: "upstream", reason: "target-now-scoreable" }),
      expect.objectContaining({ targetId: "orphan", reason: "lifecycle-mismatch" }),
      expect.objectContaining({ targetId: "orphan", reason: "no-current-edge" }),
    ]));
    expect(audit.adapterMappingReviewGaps).toEqual([expect.objectContaining({ coinId: "mapped", adapter: "accountable", reason: "missing-review" })]);
    expect(audit.summary).toMatchObject({ adapterMappingReviewCoverageEvaluated: true, adapterMappingReviewCoverageStatus: "evaluated-with-gaps" });
  });

  it("fails the structural evaluator for a malformed target disposition", () => {
    const coins = [coin({ id: "upstream" }), coin({ id: "dependent", reserves: [{ name: "Upstream", pct: 100, risk: "low", coinId: "upstream", depType: "collateral" }] })];
    const audit = runAudit({ activeCoins: coins, trackedCoins: coins, targetDispositions: [targetDisposition("upstream", "active", { reviewer: "" })] });
    expect(audit.targetDispositionValidationIssues).toEqual([expect.objectContaining({ targetId: "upstream", reason: "invalid-provenance" })]);
    expect(evalStruct(audit)).toEqual(["target disposition validation issue invariant failed with 1 finding"]);
  });

  it("does not require adapter mapping review for live backing without a published mapped dependency", () => {
    const coins = [coin({ id: "upstream" }), coin({ id: "mapped", reserves: [{ name: "Upstream", pct: 100, risk: "low", coinId: "upstream", depType: "collateral" }], liveReservesConfig: liveConfig("accountable") })];
    const reportCards = reportCardFixture([{ id: "mapped", score: 70, backingFromLiveReserves: true }]);
    const clean = runAudit({ activeCoins: coins, reportCards, adapterMappingReviews: [adapterRev("accountable", { reviewedAt: "2026-09-01" })] });
    const rcGap = runAudit({ activeCoins: coins, reportCards, adapterMappingReviews: [] });
    const staticGap = runAudit({ activeCoins: coins, adapterMappingReviews: [] });
    expect(clean.summary).toMatchObject({ adapterMappingReviewGapCount: 0, adapterMappingReviewCoverageEvaluated: true, adapterMappingReviewCoverageStatus: "evaluated-clean" });
    expect(rcGap.summary).toMatchObject({ adapterMappingReviewGapCount: 0, adapterMappingReviewCoverageEvaluated: true, adapterMappingReviewCoverageStatus: "evaluated-clean" });
    expect(staticGap.summary).toMatchObject({ adapterMappingReviewGapCount: 1, adapterMappingReviewCoverageEvaluated: true, adapterMappingReviewCoverageStatus: "evaluated-with-gaps" });
    expect([evalStruct(clean), evalStruct(rcGap), evalStruct(staticGap, { requireAdapterMappingCoverage: true })])
      .toEqual([[], [], ["adapter mapping review gap invariant failed with 1 finding"]]);
  });

  it.each(["suspended", "staged"] as const)("retains explicit %s provenance only for all-suspended authored bindings", (status) => {
    const source = coin({ id: "legacy", liveReservesConfig: { ...liveConfig("sodax-sonic"), suspended: { reason: "Wrong liability identity", since: "2026-10-08" } } });
    const review = adapterRev("sodax-sonic", { reviewedAt: "2026-10-08", rationale: "New-token census cannot attest legacy liabilities.", retainedBinding: { status, reason: "The only authored binding is suspended for wrong identity." } });
    const audit = runAudit({ activeCoins: [], sourceCoins: [source], adapterMappingReviews: [review] });
    expect([audit.adapterMappingReviewGaps, evalStruct(audit, { requireAdapterMappingCoverage: true }), audit.dependencyEdges]).toEqual([[], [], []]);
    const { retainedBinding: _r, ...unmarked } = review as typeof review & { retainedBinding?: unknown };
    void _r;
    expect(runAudit({ activeCoins: [], sourceCoins: [source], adapterMappingReviews: [unmarked] }).adapterMappingReviewGaps)
      .toEqual([expect.objectContaining({ adapter: "sodax-sonic", reason: "stale-review" })]);
    const live = coin({ id: "new", liveReservesConfig: liveConfig("sodax-sonic") });
    for (const [sourceCoins, reviews] of [
      [[], [review]], [[live], [review]], [[source, live], [review]],
      [[source], [{ ...review, retainedBinding: { status, reason: " " } }]],
    ] as const) {
      const gaps = runAudit({ activeCoins: [], sourceCoins: [...sourceCoins], adapterMappingReviews: [...reviews] }).adapterMappingReviewGaps;
      expect(gaps).toContainEqual(expect.objectContaining({ reason: "stale-review" }));
      expect(gaps).toContainEqual(expect.objectContaining({ reason: "invalid-provenance" }));
    }
  });

  it.each([
    { identityVerified: true, upstreamAssetId: "upstream", reason: "outside-active-set:upstream", referenced: true },
    { identityVerified: true, upstreamAssetId: "upstream", reason: "missing-reserve-composition", referenced: true, lifecycle: "active" as const },
    { identityVerified: true, upstreamAssetId: "upstream", reason: "outside-active-set:upstream", referenced: false, lifecycle: "active" as const },
    { identityVerified: false, upstreamAssetId: null, reason: "missing-reserve-composition", referenced: false },
    { identityVerified: false, upstreamAssetId: null, reason: "outside-active-set:upstream", referenced: false },
    { identityVerified: true, upstreamAssetId: null, reason: "outside-active-set:upstream", referenced: false },
    { identityVerified: true, upstreamAssetId: "upstream", reason: "unresolved", referenced: false },
  ])("requires verified withheld references for target dispositions: $identityVerified/$upstreamAssetId/$reason", ({ referenced, lifecycle = "quarantined" as const, ...coverage }) => {
    const upstream = coin({ id: "upstream", ...(lifecycle === "active" ? {} : { status: lifecycle }) }), dependent = coin({ id: "dependent" });
    const audit = runAudit({
      activeCoins: [dependent], trackedCoins: [upstream, dependent], targetDispositions: [targetDisposition("upstream", lifecycle)],
      reportCards: reportCardFixture([{ id: "dependent", score: 70, dependencyCoverage: [{ upstreamLabel: "Upstream", share: 0.12, sourceAsOf: null, ...coverage }] }]),
    });
    expect(audit.targetDispositionValidationIssues.map((i) => i.reason)).toEqual(referenced ? [] : ["no-current-edge"]);
    expect(audit.dependencyEdges).toEqual([]);
  });

  it("reports a retained link missing from the current report even when the static registry still has it", () => {
    const audit = runAudit({
      activeCoins: [coin({ id: "upstream", symbol: "UP" }), coin({ id: "dependent", symbol: "DEP", dependencies: [{ id: "upstream", weight: 1, type: "collateral" }] })],
      targetDispositions: [targetDisposition("upstream", "active")],
      reportCards: reportCardFixture([sc("upstream", null), sc("dependent", 70)]),
    });
    expect(audit.targetDispositionValidationIssues).toContainEqual(expect.objectContaining({ targetId: "upstream", reason: "no-current-edge" }));
  });

  it("enforces zero-tolerance graph invariants and review gaps without requiring edge-count growth", () => {
    const withEdge = runAudit({ activeCoins: [coin({ id: "upstream", symbol: "UP" }), coin({ id: "dependent", symbol: "DEP", reserves: [{ name: "UP", pct: 100, risk: "low", coinId: "upstream", depType: "collateral" }] })] });
    const withoutEdge = runAudit({ activeCoins: [coin({ id: "upstream", symbol: "UP" }), coin({ id: "dependent", symbol: "DEP" })] });
    expect([withEdge.summary.staticEdgeCount, withoutEdge.summary.staticEdgeCount, evalStruct(withEdge), evalStruct(withoutEdge)]).toEqual([1, 0, [], []]);
    const linkageFailure = runAudit({ activeCoins: [coin({ id: "broken", reserves: [{ name: "Stablecoin basket", pct: 100, risk: "low", depType: "mechanism" }] })] });
    expect(evalStruct(linkageFailure)).toEqual(["depType without coinId invariant failed with 1 finding"]);
    expect(linkageFailure.summary.reserveSlicesMissingCoinId).toBe(1);
  });

  it("fails on explicit missing input files", async () => {
    await expect(runCli(["--report-cards", "agents/missing-report-cards.json"], process.cwd())).rejects.toThrow("--report-cards file not found");
    await expect(runCli(["--stablecoins", "agents/missing-stablecoins.json"], process.cwd())).rejects.toThrow("--stablecoins file not found");
  });

  it("rejects empty report-card input while preserving static mode", () => {
    expect(() => runAudit({ activeCoins: [], reportCards: reportCardFixture([]) })).toThrow("Report-card input is malformed at cards: expected at least one card.");
    expect(() => runAudit({ activeCoins: [] })).not.toThrow();
  });
});
