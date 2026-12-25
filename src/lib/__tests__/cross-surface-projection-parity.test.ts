import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { getResolvedBlacklistStatus, getResolvedBlacklistStatusLabel } from "@shared/lib/blacklist-status";
import { FREEZE_STATUS_TAXONOMY, NO_VERIFIED_RESERVE_REPORT_LABEL, normalizeFreezeStatusFromReview, normalizeFreezeStatusFromV9Exposure } from "@shared/lib/classification";
import { projectV9Table } from "@shared/lib/report-cards-v9-projections";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { SafetyGradeQualifierLabels } from "@/components/safety-scores/safety-grade-qualifier-labels";
import { KeyLinksCard } from "@/components/stablecoin-detail/key-links-card";
import { STATIC_COMPARISON_PAGE_BY_SLUG, buildComparisonAtAGlanceRows } from "@/lib/compare-pages";
import { buildStablecoinDetailDescription } from "@/lib/page-metadata";
import { buildPegAtAGlanceRows } from "@/lib/peg-hub-content";
import { admitSafetyScoresPreviewRows, formatSafetyScoreCell, toSnapshotSafetyAssessment } from "@/lib/safety-grade-snapshot";
import { buildV9SafetyTableRows } from "@/lib/safety-score-v9-consumers";
import { projectBlacklistable } from "@/lib/screener-filters";
import { buildStablecoinDatasetJsonLd } from "@/lib/stablecoin-detail-json-ld";
import { buildHeroPassportItems } from "@/lib/stablecoin-detail-passport";
import { resolveYieldDisplaySafety } from "@/lib/yield-presentation";
import { resolveYieldZone } from "@/lib/yield-scatter";
import { makeReportCardsV9Response, makeV9Card } from "@/test/fixtures/safety-score-v9";
import { renderStablecoinDetail } from "../../../scripts/lib/markdown-renderers";

// One coin, one fact, every reader surface. The nightly twin sweeps the active
// registry; Worker price and grade admission sits in monetization-endpoints.test.ts.
const LLMS = readFileSync("public/llms.txt", "utf8").split("\n");

function surfacesOf(id: string, status = getResolvedBlacklistStatus(id)) {
  const coin = TRACKED_META_BY_ID.get(id)!;
  const { peg, ...hub } = { peg: coin.flags.pegCurrency, ...buildPegAtAGlanceRows(coin.flags.pegCurrency, [CLIENT_TRACKED_META_BY_ID.get(id)!]).rows[0]! };
  return {
    coin, peg, hub,
    freeze: buildHeroPassportItems({
      coin, chainCount: 0, blacklistStatus: status, resolvedMechanismArchetype: null, mintAuthority: { status: "not-reviewed", mintPathLabel: "", mintPathShortLabel: "" },
      redemptionBackstop: null, pegScoreResult: null, isNavToken: coin.flags.navToken,
    }).find((item) => item.key === "freeze")!.value,
    markdown: renderStablecoinDetail(id),
    keyLinks: renderToStaticMarkup(createElement(KeyLinksCard, { meta: coin })),
    description: buildStablecoinDetailDescription(coin),
    jsonLd: JSON.stringify(buildStablecoinDatasetJsonLd(coin)),
    llms: LLMS.find((line) => line.includes(`/stablecoin/${id}/)`)) ?? "",
  };
}

describe("golden cohort", () => {
  it.each([
    ["usdt-tether", "direct", true], ["usdc-circle", "direct", true], ["lusd-liquity", "none-known", null], ["dai-makerdao", "upstream", null],
    ["susde-ethena", "direct", null], ["euri-banking-circle", "direct", false], ["usdinfra-dawn", "direct", false], ["buidl-blackrock", "direct", null],
  ] as const)("%s reads %s with verified report %s", (id, freeze, verifiedReport) => {
    const s = surfacesOf(id), labels = FREEZE_STATUS_TAXONOMY[freeze], chains = new Set(s.coin.contracts?.map((c) => c.chain)).size;
    expect([s.freeze, s.hub.freeze, projectBlacklistable(getResolvedBlacklistStatus(id)), getResolvedBlacklistStatusLabel(id)])
      .toEqual([labels.passportLabel, labels.pegHubLabel, labels.bucketKey, labels.shortLabel]);
    expect(s.hub.chains).toBe(String(chains));

    const prose = [s.markdown, s.jsonLd, s.description, s.llms].join("\n");
    expect(s.markdown.includes("**NAV reference:**")).toBe(s.coin.flags.navToken);
    expect(s.markdown.includes("**Peg:**")).toBe(!s.coin.flags.navToken);
    if (s.coin.flags.navToken) expect(prose).not.toMatch(/stablecoin [^.\n]*pegged to/i);

    if (verifiedReport === null) return;
    expect(s.hub.reserveEvidence === NO_VERIFIED_RESERVE_REPORT_LABEL).toBe(!verifiedReport);
    expect([s.keyLinks.includes("View reserves"), s.jsonLd.includes('"citation"')]).toEqual([verifiedReport, verifiedReport]);
    if (!verifiedReport) expect(`${s.keyLinks}${prose}`).not.toMatch(/self-reported|real-time/i);
  });

  it("counts chains, not contracts, in a static comparison", () => {
    const page = STATIC_COMPARISON_PAGE_BY_SLUG.get("usdt-tether-vs-usdc-circle")!;
    const row = buildComparisonAtAGlanceRows(page).find(({ label }) => label === "Tracked chains")!;
    for (const [coin, text] of [[page.left, row.left], [page.right, row.right]] as const) {
      expect(text).toBe(`${new Set(coin.contracts!.map((c) => c.chain)).size} chains (${coin.contracts!.length} contracts)`);
    }
  });

  it("never reads an unreviewed or unknown freeze status as clear", () => {
    expect(surfacesOf("lusd-liquity", null).freeze).toBe("Not reviewed");
    expect([projectBlacklistable(null), normalizeFreezeStatusFromReview(undefined), normalizeFreezeStatusFromV9Exposure("unknown")]).toEqual([null, null, null]);
  });
});

it("keeps a provisional, held letter qualified from the dated preview through hydration", () => {
  const gradeHold = { rawGrade: "C+" as const, heldFromGenerationId: "gen-prev" };
  const card = makeV9Card({ id: "usdt-tether", score: 61, grade: "B-", provisional: true, unknownPricedWeightShare: 0.55, gradeHold });
  const table = projectV9Table(makeReportCardsV9Response({ cards: [card] }));
  Object.assign(table.cards[0]!, { provisional: true, unknownPricedWeightShare: 0.55, gradeHold });
  const rows = buildV9SafetyTableRows(table, table.safetyScoreIdentity);
  const hydrated = rows.status === "available" ? rows.value[0]! : null;
  expect(hydrated).toMatchObject({ grade: "B-", score: 61, provisional: true, unknownPricedWeightShare: 0.55, gradeHold });

  const dated = { stablecoinId: card.id, safetyGrade: "B-", safetyScore: 61, ratingStatus: "rated", safetyDisplay: { provisional: true, gradeHold } };
  const [preview] = admitSafetyScoresPreviewRows([dated], [TRACKED_META_BY_ID.get(card.id)!], { ratedCount: 1, notRatedCount: 0, pipelineGapCount: 0 }).rows;
  const qualifiers = { provisional: true, gradeHoldRawGrade: "C+" as const };
  expect(preview).toMatchObject(qualifiers);
  const assessment = toSnapshotSafetyAssessment("B-", 61, dated.safetyDisplay)!;
  expect(assessment).toMatchObject(qualifiers);
  expect(formatSafetyScoreCell(assessment)).toBe("B- (61, provisional, grade held)");
  expect(toSnapshotSafetyAssessment("B-", 61, { gradeHold: { ...gradeHold, rawGrade: "A" } })).toBeNull();
  expect(renderToStaticMarkup(createElement(SafetyGradeQualifierLabels, qualifiers))).toMatch(/Provisional.*raw band is C\+.*Grade held/);
});

it("shows no measured safety for a default-safety yield row or a fund", () => {
  const row = { safetyScore: 40, safetyGrade: "D" as const, provenance: { usedDefaultSafety: true } };
  const unavailable = { safetyScore: null, safetyGrade: null };
  expect(resolveYieldDisplaySafety(row)).toEqual({ ...unavailable, usedDefaultSafety: true });
  expect(resolveYieldDisplaySafety({ ...row, provenance: { safetyProvenance: "default-safety" } })).toMatchObject(unavailable);
  expect(resolveYieldDisplaySafety({ ...row, provenance: null, isTokenizedFund: true })).toMatchObject(unavailable);
  expect(resolveYieldDisplaySafety({ ...row, provenance: null })).toEqual({ safetyScore: 40, safetyGrade: "D", usedDefaultSafety: false });
  expect(resolveYieldZone(resolveYieldDisplaySafety(row).safetyScore, 9, 4)).toBeNull();
});
