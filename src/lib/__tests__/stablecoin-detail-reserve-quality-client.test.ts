import { describe, expect, it } from "vitest";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import type { ReserveReview, CustodyProfile } from "@shared/types/stablecoin-meta-primitives";
import type { ReserveSlice } from "@shared/types/reserves";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import {
  formatReserveQualityPct,
  projectReserveQualityClientSummary,
  type ReserveQualityClientSummary,
} from "../stablecoin-detail-reserve-quality-client";
import { projectReserveAdmissionClientSummary } from "../stablecoin-detail-reserve-admission-client";
import { resolveNamedFirmReserveReportMaxAgeSec } from "@shared/lib/safety-score-v9/reserve-admission";
import { describeReserveScoreAdmission, resolveReviewedReserveScoreAttribution } from "../reserve-score-admission";
import {
  formatCustodySharePct,
  isCustodyStructureUndisclosed,
  projectCustodyClientSummary,
  shouldDisplayCustodyModule,
  type CustodyClientSummary,
} from "../stablecoin-detail-custody-client";
import { buildStablecoinDetailClientCoin } from "../stablecoin-detail-client-coin";
import { projectReserveLookThroughClientSummary } from "../stablecoin-detail-reserve-look-through-client";
import { MAX_MINT_AUTHORITY_DETAIL_CONTROLS } from "../stablecoin-detail-mint-authority-client";

const coinWith = (reserves: unknown, reserveReview?: unknown): StablecoinMeta =>
  ({ id: "test-coin", reserves, reserveReview }) as unknown as StablecoinMeta;
const proj = (reserves: unknown, reserveReview?: unknown) =>
  projectReserveQualityClientSummary(coinWith(reserves, reserveReview));
const slice = (name: string, pct: number, risk: string, assetClass: string, liquidityHorizon?: string) =>
  ({ name, pct, risk, assetClass, ...(liquidityHorizon ? { liquidityHorizon } : {}) });

const USDC_LIKE_SLICES: ReserveSlice[] = [
  {
    name: "U.S. Treasury bills", pct: 80, risk: "very-low", assetClass: "treasury-bill",
    liquidityHorizon: "one-day", issuerOrObligor: "U.S. Treasury", riskFactors: ["duration", "liquidity"],
  },
  { name: "Bank deposits", pct: 20, risk: "low", assetClass: "bank-deposit", liquidityHorizon: "immediate" },
];

const USDC_LIKE_REVIEW: ReserveReview = {
  reviewedAt: "2026-07-18", reviewer: "Kimi RESERVE shard-3", confidence: "verified",
  sources: [{ label: "Circle reserve report", url: "https://example.com/reserves" }],
  rationale: "Server-only rationale.", compositionBasis: "Monthly attestation composition table.",
  compositionAsOf: "2026-06-30", scope: "full-composition",
  knownUnknownExposure: "No undisclosed obligors in the attested basket.", knownUnknownExposurePct: 0,
};

const USDC_LIKE_PROFILE: CustodyProfile = {
  providers: [
    { name: "The Bank of New York Mellon", role: "custodian", sharePct: 88, jurisdiction: "United States" },
    { name: "Systemically important and other regulated banks (not individually disclosed)", role: "bank" },
  ],
  segregation: "segregated", bankruptcyRemoteness: "contractual-only", rehypothecation: "prohibited",
  reviewedAt: "2026-07-17", reviewer: "Kimi FIAT-CTRL shard-11", confidence: "verified",
  sources: [{ label: "Circle 10-K", url: "https://example.com/10k" }],
  uncertainty: "Bank-level split beyond BNY is not individually disclosed.",
};

function expectProvenanceOnly(
  summary: ReserveQualityClientSummary,
  expected: {
    reviewedAt: string; asOf: string | null; confidenceLabel: string;
    compositionBasis: string | null; knownUnknownExposureNote: string | null;
    sources: ReserveQualityClientSummary["sources"]; sliceCount?: number; checkNullStats?: boolean;
  },
) {
  expect(summary.evidenceBasis).toBe("provenance-only");
  expect(summary.chipLabel).toBeNull();
  expect(summary.lede).toBeNull();
  expect(summary.ladder).toEqual([]);
  if (expected.checkNullStats) {
    expect(summary.liquidWithinOneDayPct).toBeNull();
    expect(summary.unknownHorizonPct).toBeNull();
    expect(summary.unidentifiedObligorsPct).toBeNull();
    expect(summary.slices).toEqual([]);
  }
  if (expected.sliceCount !== undefined) expect(summary.sliceCount).toBe(expected.sliceCount);
  expect(summary.reviewedAt).toBe(expected.reviewedAt);
  expect(summary.asOf).toBe(expected.asOf);
  expect(summary.confidenceLabel).toBe(expected.confidenceLabel);
  expect(summary.compositionBasis).toBe(expected.compositionBasis);
  expect(summary.knownUnknownExposureNote).toBe(expected.knownUnknownExposureNote);
  expect(summary.sources).toEqual(expected.sources);
}

describe("projectReserveQualityClientSummary", () => {
  it.each([
    [90, 0, "Highly liquid", "state-positive"],
    [89.96, 0, "Mostly liquid", ""],
    [60, 0, "Mostly liquid", "blue"],
    [60, 40, "Mostly liquid", ""],
    [59.96, 0, "Mixed liquidity", ""],
    [0, 39.96, "Mixed liquidity", ""],
  ])("classifies raw liquidity %s and unknown share %s before display rounding", (liquid, unknown, chip, tone) => {
    const summary = proj([
      { ...USDC_LIKE_SLICES[1], pct: liquid },
      slice("Unknown", unknown, "high", "other", "unknown"),
      slice("Locked", 100 - liquid - unknown, "medium", "other", "over-seven-days"),
    ])!;
    expect(summary.chipLabel).toBe(chip);
    expect(summary.chipToneClass).toContain(tone);
    expect(summary.liquidWithinOneDayPct).toBe(liquid);
    expect(summary.unknownHorizonPct).toBe(unknown);
  });

  it("retains tiny known liquidity without asserting complete nondisclosure", () => {
    const summary = proj([{ ...USDC_LIKE_SLICES[1], pct: 0.04 }, slice("Unknown", 99.96, "high", "other", "unknown")])!;
    expect(summary.ladder[0].pct).toBe(0.04);
    expect(formatReserveQualityPct(summary.ladder[0].pct)).toBe("<0.1%");
    expect(summary.lede).toContain("at least <0.1%");
    expect(summary.lede).not.toContain("for any of the basket");
  });

  it.each(["selected-slices", "classification-only", "dependency-relationships"] as const)(
    "preserves contextual 100-total slices without whole-basket quality claims (%s)",
    (scope) => {
      const summary = proj(USDC_LIKE_SLICES, { ...USDC_LIKE_REVIEW, scope })!;
      expect({
        evidenceBasis: summary.evidenceBasis, slicesLen: summary.slices.length,
        liquidWithinOneDayPct: summary.liquidWithinOneDayPct, unknownHorizonPct: summary.unknownHorizonPct,
        unidentifiedObligorsPct: summary.unidentifiedObligorsPct, ladder: summary.ladder,
        compositionBasis: summary.compositionBasis,
      }).toEqual({
        evidenceBasis: "contextual", slicesLen: 2, liquidWithinOneDayPct: null, unknownHorizonPct: null,
        unidentifiedObligorsPct: null, ladder: [], compositionBasis: USDC_LIKE_REVIEW.compositionBasis,
      });
      expect(summary.lede).not.toContain("100% convertible");
      expect(summary.chipLabel).not.toBe("Highly liquid");
    },
  );

  it("retains the legacy reviewless curated-book quality contract", () => {
    expect(proj(USDC_LIKE_SLICES)).toMatchObject({
      evidenceBasis: "legacy-curated", populationId: "test-coin", liquidWithinOneDayPct: 100, chipLabel: "Highly liquid",
    });
  });

  it("preserves a positive sub-display-precision asset instead of publishing zero exposure", () => {
    const summary = proj([
      { ...USDC_LIKE_SLICES[0], pct: 99.99536 },
      slice("Corporate bonds", 0.00464, "high", "public-credit", "unknown"),
    ], USDC_LIKE_REVIEW);
    const bonds = summary?.slices.find((s) => s.name === "Corporate bonds");
    expect(bonds?.pct).toBe(0.00464);
    expect(formatReserveQualityPct(bonds!.pct)).toBe("<0.1%");
    expect(formatReserveQualityPct(0)).toBe("0%");
    expect(summary?.asOf).toBe("2026-06-30");
  });

  it("keeps a near-whole share short of 100% at display precision", () => {
    expect(formatReserveQualityPct(99.99757415980419)).toBe(">99.9%");
    expect(formatReserveQualityPct(99.96)).toBe(">99.9%");
    expect(formatReserveQualityPct(100)).toBe("100%");
  });

  it.each([
    [99.99999962097924, 3.790207601143955e-7],
    [0.0067, 99.9933],
    [0.005757310118, 99.994242689881],
    [3.651e-8, 99.99999996349],
    [9.352639691815362e-15, 99.99999999999999],
  ])("bounds a rounded-to-whole share beside a positive opposite share (%s / %s)", (liquid, unknown) => {
    const summary = proj([
      slice("Liquid", liquid, "very-low", "cash", "immediate"),
      slice("Untimed", unknown, "high", "other", "unknown"),
      slice("Rest", 100 - liquid - unknown, "medium", "other", "over-seven-days"),
    ])!;
    expect(summary.lede).not.toContain("100%");
    expect(summary.lede).not.toContain("at least >");
    expect(summary.lede).not.toContain("≥ >");
  });

  it("ignores float-summation dust at the full-basket boundary", () => {
    const basket = (h1: string, h2: string) => [
      slice("Cash", 24.3, "very-low", "cash", h1),
      slice("T-bills", 64.6, "very-low", "treasury-bill", h2),
      slice("Deposits", 11.1, "low", "bank-deposit", h2),
    ];
    const wholeLiquid = proj(basket("immediate", "one-day"))!;
    expect(wholeLiquid.liquidWithinOneDayPct).toBe(100);
    expect(wholeLiquid.lede).toBe("3 reviewed reserve slices: 100% convertible within one day.");
    expect(wholeLiquid.chipLabel).toBe("Highly liquid");

    const wholeUnknown = proj(basket("unknown", "unknown"))!;
    expect(wholeUnknown.unknownHorizonPct).toBe(100);
    expect(wholeUnknown.lede).toBe("3 reviewed reserve slices: no published exit timeline for any of the basket.");
  });

  it("projects only review provenance when a full-composition review misses one quality dimension", () => {
    expectProvenanceOnly(proj([slice("Cash", 100, "very-low", "cash")], USDC_LIKE_REVIEW)!, {
      reviewedAt: "2026-07-18", asOf: "2026-06-30", confidenceLabel: "Verified",
      compositionBasis: "Monthly attestation composition table.",
      knownUnknownExposureNote: "No undisclosed obligors in the attested basket.",
      sources: [{ label: "Circle reserve report", url: "https://example.com/reserves" }],
      checkNullStats: true,
    });
  });

  it.each([["usde-ethena", "Verified"], ["usdon-ondo", "Probable"]])(
    "projects provenance only for the reviewed full-composition book %s",
    (id, confidenceLabel) => {
      const coin = TRACKED_META_BY_ID.get(id)!;
      const review = coin.reserveReview!;
      expectProvenanceOnly(projectReserveQualityClientSummary(coin)!, {
        reviewedAt: review.reviewedAt, asOf: review.compositionAsOf ?? null, confidenceLabel,
        compositionBasis: review.compositionBasis ?? null, knownUnknownExposureNote: review.knownUnknownExposure ?? null,
        sources: review.sources, sliceCount: coin.reserves!.length,
      });
    },
  );

  it.each([undefined, [], [{ name: "Cash", pct: 100, risk: "very-low", liquidityHorizon: "immediate" }], [slice("Cash", 100, "very-low", "cash")]])(
    "returns null without reserves or with one quality dimension uncurated (%#)",
    (reserves) => expect(proj(reserves)).toBeNull(),
  );

  it("projects the ladder, review aggregates, and slice detail", () => {
    const summary = proj(USDC_LIKE_SLICES, USDC_LIKE_REVIEW);
    expect(summary).not.toBeNull();
    const s = summary!;
    expect(s.chipToneClass).toContain("state-positive");
    expect({
      evidenceBasis: s.evidenceBasis, populationId: s.populationId, chipLabel: s.chipLabel, lede: s.lede,
      ladder: s.ladder, liquidWithinOneDayPct: s.liquidWithinOneDayPct, unknownHorizonPct: s.unknownHorizonPct,
      unidentifiedObligorsPct: s.unidentifiedObligorsPct, selfExposurePct: s.selfExposurePct,
      asOf: s.asOf, sliceCount: s.sliceCount, confidenceLabel: s.confidenceLabel, reviewedAt: s.reviewedAt,
      compositionBasis: s.compositionBasis, knownUnknownExposureNote: s.knownUnknownExposureNote, sources: s.sources,
    }).toEqual({
      evidenceBasis: "full-composition", populationId: "test-coin", chipLabel: "Highly liquid",
      lede: "2 reviewed reserve slices: 100% convertible within one day.",
      ladder: [{ key: "immediate", label: "Immediate", pct: 20 }, { key: "one-day", label: "≤ 1 day", pct: 80 }],
      liquidWithinOneDayPct: 100, unknownHorizonPct: 0, unidentifiedObligorsPct: 0, selfExposurePct: null,
      asOf: "2026-06-30", sliceCount: 2, confidenceLabel: "Verified", reviewedAt: "2026-07-18",
      compositionBasis: "Monthly attestation composition table.",
      knownUnknownExposureNote: "No undisclosed obligors in the attested basket.",
      sources: [{ label: "Circle reserve report", url: "https://example.com/reserves" }],
    });
    expect(s.slices[0]).toEqual({
      key: "U.S. Treasury bills:0", name: "U.S. Treasury bills", pct: 80, assetClassLabel: "Treasury bills",
      horizonLabel: "≤ 1 day", riskLabel: "Very low", risk: "very-low", obligor: "U.S. Treasury",
      riskFactorLabels: ["duration", "liquidity"],
    });
    expect(s.slices[1]!.obligor).toBeNull();
    expect(s.slices[1]!.riskFactorLabels).toEqual([]);
  });

  it("counts a missing liquidity horizon as unknown and orders the ladder", () => {
    const summary = proj([
      slice("Private credit fund", 45, "high", "private-credit"),
      slice("Cash", 25, "very-low", "cash", "immediate"),
      slice("Tokenized notes", 30, "medium", "tokenized-security", "over-seven-days"),
    ])!;
    expect(summary.ladder).toEqual([
      { key: "immediate", label: "Immediate", pct: 25 },
      { key: "over-seven-days", label: "> 7 days", pct: 30 },
      { key: "unknown", label: "Unknown", pct: 45 },
    ]);
    expect(summary.unknownHorizonPct).toBe(45);
    expect(summary.liquidWithinOneDayPct).toBe(25);
    expect(summary.lede).toContain("at least 25% convertible within one day; 45% has no published exit timeline.");
  });

  it("leads with the disclosure gap, not a 0% figure, when no horizon is published at all", () => {
    const summary = proj([slice("Undisclosed reserve basket", 100, "high", "other", "unknown")], { knownUnknownExposurePct: 100 })!;
    expect(summary.unknownHorizonPct).toBe(100);
    expect(summary.liquidWithinOneDayPct).toBe(0);
    expect(summary.lede).not.toContain("0% convertible");
  });

  it("states a known-negative convertibility only for the disclosed part of a partly opaque basket", () => {
    const summary = proj([
      slice("Private credit fund", 40, "high", "private-credit"),
      slice("Tokenized notes", 60, "medium", "tokenized-security", "over-seven-days"),
    ])!;
    expect(summary.lede).toBe("2 reviewed reserve slices: none of the disclosed basket converts within one day; 40% has no published exit timeline.");
  });

  it.each([[40, "Opaque exit"], [39.9, "Mixed liquidity"]] as const)("classifies %s percent unknown at the opacity boundary", (unknown, label) => {
    const summary = proj([
      slice("Cash", 59, "very-low", "cash", "immediate"),
      slice("Undisclosed holdings", unknown, "high", "other", "unknown"),
      slice("Private credit", 41 - unknown, "high", "private-credit", "over-seven-days"),
    ])!;
    expect(summary.chipLabel).toBe(label);
    expect(summary.chipToneClass).toContain("state-warn");
  });

  it.each([
    [[slice("Credit", 20, "medium", "private-credit", "over-seven-days"), ...Array.from({ length: 5 }, (_, i) => slice(`Cash ${i}`, 16, "very-low", "cash", "immediate"))], "Credit", 20],
    [[slice("Hedged basis book", 62.44, "high", "hedged-crypto", "seven-days"), slice("Cash", 37.56, "very-low", "cash", "immediate")], "Hedged basis book", 62.4],
  ])("surfaces a medium-or-worse top slice at or above the concentration floor (%#)", (reserves, topPositionName, topPositionPct) => {
    expect(proj(reserves)).toMatchObject({ topPositionName, topPositionPct });
  });

  it("sums self-reserve dispositions into the self-exposure share", () => {
    const summary = proj(USDC_LIKE_SLICES, {
      ...USDC_LIKE_REVIEW, knownUnknownExposurePct: 12.56,
      nonLinkDispositions: [
        { reserveIndex: 0, reserveName: "Governance token", pct: 6.5, disposition: "self-reserve", rationale: "Issuer's own token." },
        { reserveIndex: 1, reserveName: "Protocol LP", pct: 2.25, disposition: "self-reserve", rationale: "Issuer-owned position." },
        { reserveIndex: 2, reserveName: "Exogenous asset", pct: 40, disposition: "untracked-exogenous-asset", rationale: "Untracked." },
      ],
    })!;
    expect(summary.selfExposurePct).toBe(8.75);
    expect(summary.unidentifiedObligorsPct).toBe(12.56);
    expect(summary.lede).toContain("8.8% is issuer self-exposure rather than independent collateral.");
  });

  it("leaves self-exposure null when the review records no self-reserve disposition", () => {
    const summary = proj(USDC_LIKE_SLICES, {
      ...USDC_LIKE_REVIEW,
      nonLinkDispositions: [{ reserveIndex: 0, reserveName: "Exogenous asset", pct: 40, disposition: "untracked-exogenous-asset", rationale: "Untracked." }],
    })!;
    expect(summary.selfExposurePct).toBeNull();
  });

  it("does not surface a top position below the 20% floor, with low risk or alone", () => {
    const summary = proj([
      slice("Cash", 19, "high", "cash", "immediate"),
      ...["A", "B", "C", "D"].map((l) => slice(`T-bills ${l}`, 18, "very-low", "treasury-bill", "one-day")),
      slice("T-bills E", 9, "very-low", "treasury-bill", "one-day"),
    ])!;
    expect(summary.topPositionName).toBeNull();
    expect(proj(USDC_LIKE_SLICES)).toMatchObject({ topPositionName: null, topPositionPct: null });
    expect(proj([slice("Book", 100, "high", "hedged-crypto", "seven-days")]))
      .toMatchObject({ topPositionName: null, topPositionPct: null, lede: expect.stringContaining("1 reviewed reserve slice:") });
  });

  it("keeps review-derived fields null without a reserve review", () => {
    const s = proj(USDC_LIKE_SLICES)!;
    expect({
      unidentifiedObligorsPct: s.unidentifiedObligorsPct, selfExposurePct: s.selfExposurePct,
      asOf: s.asOf, confidenceLabel: s.confidenceLabel, reviewedAt: s.reviewedAt,
      compositionBasis: s.compositionBasis, knownUnknownExposureNote: s.knownUnknownExposureNote, sources: s.sources,
    }).toEqual({
      unidentifiedObligorsPct: null, selfExposurePct: null, asOf: null, confidenceLabel: null,
      reviewedAt: null, compositionBasis: null, knownUnknownExposureNote: null, sources: [],
    });
  });
});

describe("reserve score admission", () => {
  it("names what an unadmitted review misses, at the card clock", () => {
    const at = Date.parse("2026-06-30") / 1_000, day = 86_400;
    const card = (key: string) => ({ breakdowns: { backing: { components: [{ key }] } } }) as never, out = card("reserve:unclassified-residual");
    const review = (patch: object) => projectReserveAdmissionClientSummary(coinWith(USDC_LIKE_SLICES, { ...USDC_LIKE_REVIEW, ...patch }));
    expect(review({})).toMatchObject({ blockers: [], compositionAtSec: at, maxAgeSec: 38 * day });
    expect(describeReserveScoreAdmission(review({}), card("reserve:reserve:x"), at + 90 * day)).toBeNull();
    expect(describeReserveScoreAdmission(review({}), out, at + 38 * day)).toMatch(/did not pass its reserve admission checks\.$/);
    expect(describeReserveScoreAdmission(review({}), out, at + 51 * day)).toMatch(/within 38 days; this one is dated 2026-06-30, 51 days before scoring\.$/);
    expect(describeReserveScoreAdmission(review({ scope: "selected-slices", confidence: "manual-review", compositionAsOf: undefined }), out, at))
      .toMatch(/this one covers selected slices only, has manual review confidence and has no composition date\.$/);

    const filingUrl = "https://www.sec.gov/Archives/edgar/data/1974395/000162828026073949/fcc-20260930.htm";
    const compositionFiling = { regulator: "sec" as const, form: "10-Q" as const, accession: "0001628280-26-073949", periodEnd: "2026-09-30", filedAt: "2026-11-16", url: filingUrl };
    const filedBase = { reviewedAt: "2026-11-23", compositionAsOf: "2026-09-30", sources: [{ label: "Q3 2026 10-Q", url: filingUrl }], compositionFiling };
    const filedReview = review(filedBase);
    const filedAt = Date.parse("2026-09-30") / 1_000;
    expect(filedReview).toMatchObject({ blockers: [], compositionAtSec: filedAt, maxAgeSec: 135 * day });
    expect(describeReserveScoreAdmission(filedReview, out, filedAt + 136 * day))
      .toMatch(/within 135 days; this one is dated 2026-09-30, 136 days before scoring\.$/);
    expect(review({ ...filedBase, reviewedAt: "2026-10-15" })).toMatchObject({ maxAgeSec: 38 * day });
    expect(review({ ...filedBase, sources: [{ label: "Other", url: "https://example.com/other" }] })).toMatchObject({ maxAgeSec: 38 * day });
    const tenK = { ...USDC_LIKE_REVIEW, ...filedBase, compositionFiling: { ...compositionFiling, form: "10-K" as const } };
    expect(["2026-09-30", "2026-06-30"].map((end) => resolveNamedFirmReserveReportMaxAgeSec(tenK, end, null))).toEqual([135 * day, 120 * day]);

    const rated = (patch: object, components: object[] = [{ key: "reserve:reserve:x", source: "reserve-exposure", effectiveScoringWeight: 1 }]) =>
      ({ ratingStatus: "rated", breakdowns: { backing: { components } }, ...patch }) as never;
    const clean = review({});
    expect(resolveReviewedReserveScoreAttribution({ isTokenizedFund: true, summary: clean, card: rated({ backingFromLiveReserves: false }) })).toBe(false);
    expect(resolveReviewedReserveScoreAttribution({ isTokenizedFund: false, summary: clean, card: rated({ backingFromLiveReserves: true }) })).toBe(false);
    expect(resolveReviewedReserveScoreAttribution({ isTokenizedFund: false, summary: clean, card: rated({ backingFromLiveReserves: false }) })).toBe(true);
    expect(resolveReviewedReserveScoreAttribution({ isTokenizedFund: false, summary: clean, card: rated({ backingFromLiveReserves: false }, []) })).toBeNull();
    expect(resolveReviewedReserveScoreAttribution({ isTokenizedFund: false, summary: clean, card: rated({ backingFromLiveReserves: false }, [{ key: "reserve:reserve:x", source: "reserve-exposure", effectiveScoringWeight: 0 }]) })).toBeNull();
    expect(resolveReviewedReserveScoreAttribution({ isTokenizedFund: false, summary: clean, card: rated({}) })).toBeNull();
    expect(resolveReviewedReserveScoreAttribution({ isTokenizedFund: false, summary: clean, card: { ratingStatus: "not-rated", breakdowns: null } as never })).toBeNull();
    expect(resolveReviewedReserveScoreAttribution({ isTokenizedFund: false, summary: review({ scope: "selected-slices" }), card: null })).toBe(false);
  });
});

describe("Custody evidence", () => {
  const custodyCoin = (custodyProfile: unknown): StablecoinMeta => ({ id: "test-coin", custodyProfile }) as unknown as StablecoinMeta;
  const bank = (name: string, sharePct?: number) => ({ name, role: "bank" as const, ...(sharePct !== undefined ? { sharePct } : {}) });
  function project(profile: CustodyProfile): CustodyClientSummary {
    const summary = projectCustodyClientSummary(custodyCoin(profile));
    expect(summary).not.toBeNull();
    return summary!;
  }

  const NAMED_WITHOUT_SHARES_PROFILE: CustodyProfile = {
    ...USDC_LIKE_PROFILE,
    providers: [
      { name: "Maerki Baumann & Co. AG", role: "custodian", jurisdiction: "Switzerland" },
      { name: "Ankura Trust Company LLC", role: "other", jurisdiction: "United States" },
    ],
    bankruptcyRemoteness: "structured", rehypothecation: "unknown", knownUnknownExposurePct: 100,
  };

  const USDT_LIKE_PROFILE: CustodyProfile = {
    ...USDC_LIKE_PROFILE,
    providers: [{ name: "Reserve custodians and counterparties (not publicly identified)", role: "other" }],
    segregation: "unknown", bankruptcyRemoteness: "unknown", rehypothecation: "unknown",
    confidence: "manual-review", knownUnknownExposurePct: 100,
  };

  const USDE_LIKE_PROFILE: CustodyProfile = {
    ...USDC_LIKE_PROFILE,
    providers: ["Copper", "Ceffu", "Fireblocks", "Anchorage Digital Bank", "Kraken Custody"].map((name) => ({ name, role: "custodian" as const })),
    segregation: "omnibus", rehypothecation: "unknown",
  };

  describe("projectCustodyClientSummary", () => {
    it("returns null without a custody profile or with a malformed providers field", () => {
      expect(projectCustodyClientSummary(custodyCoin(undefined))).toBeNull();
      expect(projectCustodyClientSummary(custodyCoin({ sentinel: true }))).toBeNull();
    });

    it("projects named providers with disclosed shares first and keeps placeholders out of the roster", () => {
      const summary = project({ ...USDC_LIKE_PROFILE, providers: [...USDC_LIKE_PROFILE.providers].reverse() });
      expect(summary.providers).toHaveLength(1);
      expect(summary.providers[0]).toMatchObject({ name: "The Bank of New York Mellon", sharePct: 88, jurisdiction: "United States" });
      expect(summary.unnamedHolders.map((h) => h.description)).toEqual([USDC_LIKE_PROFILE.providers[1]!.name]);
      expect(summary.sharesDisclosed).toBe(true);
      expect(summary.confidenceVerified).toBe(true);
      expect(summary.reviewedAt).toBe("2026-07-17");
    });

    it("tells reviewed placeholders apart from named providers with an undisclosed allocation", () => {
      const unnamed = [
        "Reserve custodians and counterparties (not publicly identified)",
        "Custodian(s) not publicly named in the June 2026 report",
        "Undisclosed Australian bank",
        "One or more undisclosed FDIC-insured reserve banks",
        "BlackOpal LiquidStone II FIDC custodian and administrator (unnamed)",
        "ISC Reserve A and Reserve B (ETF shares and USD cash; specific custodians undisclosed)",
        "Tether International, S.A. de C.V. (reserve owner; MXNT custodian roster undisclosed)",
        "Caverna Auctus Inc. (issuer and contractual asset owner; operational custodians undisclosed)",
        "GHP Consulting Pte. Ltd. (ORI030 account confirmation; underlying custodian undisclosed)",
        "MoonPay Digital Assets Limited (issuer-designated PYUSD receiving addresses; custodian undisclosed)",
        "apcxUSDT reserve wallet (controller undisclosed)",
      ];
      const named = [
        "BitGo Trust Company, Inc. (IAUon Final Terms custodian; crypto/fiat custody, allocation undisclosed)",
        "Alpaca Securities LLC (IAUon Final Terms broker and custodian; allocation undisclosed)",
        "WBTC Bitcoin custodians (downstream borrower-collateral layer; exact custodian allocation undisclosed)",
        "TRON DAO Reserve / USDD protocol contracts (self-custodied; no third-party custodian)",
        "Reservoir Protocol on-chain Asset Adapter / PSM contracts (self-custodied balance sheet; no third-party custodian)",
        "JuiceDollar StablecoinBridge and position contracts (ownerless, non-upgradeable) on Citrea - self-custodied, no third-party custodian",
        "Westpac Banking Corporation",
      ];
      const summary = project({ ...USDC_LIKE_PROFILE, providers: [...unnamed, ...named].map((name) => ({ name, role: "custodian" as const })) });
      expect(summary.providers.map((p) => p.name)).toEqual(named);
      expect(summary.unnamedHolders.map((h) => h.description)).toEqual(unnamed);
    });

    it("does not claim a named custodian when the reviewed row says the custodian is undisclosed", () => {
      const summary = project({
        ...USDC_LIKE_PROFILE,
        providers: [{ name: "ISC Reserve A and Reserve B (ETF shares and USD cash; specific custodians undisclosed)", role: "other" }],
      });
      expect(summary.providers).toEqual([]);
      expect(summary.unnamedHolders).toHaveLength(1);
      expect(summary.summary).not.toMatch(/named custody provider/);
    });

    it("treats named providers without shares as undisclosed shares, not a 100 % undisclosed exposure", () => {
      for (const profile of [NAMED_WITHOUT_SHARES_PROFILE, USDT_LIKE_PROFILE]) {
        const summary = project(profile);
        expect(summary.sharesDisclosed).toBe(false);
        expect(summary.undisclosedSharePct).toBeNull();
        expect(summary.shareSegments).toBeNull();
      }
    });

    it("builds share segments that cover the whole when shares exist, with the undisclosed share last", () => {
      const summary = project({ ...USDC_LIKE_PROFILE, providers: [bank("UMB Bank, N.A.", 97.9), bank("DEKA Bank")], knownUnknownExposurePct: 2.1 });
      expect(summary.undisclosedSharePct).toBe(2.1);
      const segments = summary.shareSegments!;
      expect(segments.map((s) => s.kind)).toEqual(["provider", "undisclosed"]);
      expect(segments.reduce((total, s) => total + s.pct, 0)).toBeCloseTo(100, 6);
    });

    it("quantifies a partial undisclosed share against named providers whose split is not disclosed", () => {
      const summary = project({ ...USDE_LIKE_PROFILE, knownUnknownExposurePct: 69.2 });
      expect(summary.undisclosedSharePct).toBe(69.2);
      const segments = summary.shareSegments!;
      expect(segments.map((s) => s.kind)).toEqual(["unsplit", "undisclosed"]);
      expect(segments[0]!.providerKeys).toHaveLength(USDE_LIKE_PROFILE.providers.length);
      expect(segments.reduce((total, s) => total + s.pct, 0)).toBeCloseTo(100, 6);
    });

    it("never draws a single segment, and merges providers past the fourth into one segment", () => {
      expect(project({ ...USDC_LIKE_PROFILE, providers: [USDC_LIKE_PROFILE.providers[0]!] }).shareSegments?.map((s) => s.kind)).toEqual(["provider", "unattributed"]);
      expect(project({ ...USDC_LIKE_PROFILE, providers: [bank("Westpac Banking Corporation", 100)] }).shareSegments).toBeNull();

      const summary = project({ ...USDC_LIKE_PROFILE, providers: [40, 20, 15, 10, 8, 7].map((pct, i) => bank(`Bank ${i + 1}`, pct)) });
      const segments = summary.shareSegments!;
      expect(segments).toHaveLength(5);
      expect(segments.flatMap((s) => s.providerKeys).toSorted()).toEqual(summary.providers.map((p) => p.key).toSorted());
      expect(segments.reduce((total, s) => total + s.pct, 0)).toBeCloseTo(100, 6);
    });

    it("reads the three protection rungs in order, with unknown never drawn as failed", () => {
      expect(project(USDC_LIKE_PROFILE).protection.map((r) => [r.key, r.state])).toEqual([
        ["segregation", "met"], ["bankruptcy-remoteness", "partial"], ["rehypothecation", "met"],
      ]);
      expect(project(USDE_LIKE_PROFILE).protection.map((r) => r.state)).toEqual(["failed", "partial", "unknown"]);
      expect(project({ ...USDC_LIKE_PROFILE, segregation: "mixed", bankruptcyRemoteness: "none", rehypothecation: "permitted" }).protection.map((r) => r.state))
        .toEqual(["partial", "failed", "failed"]);
    });

    it("reads the header chip off the meter, so it never contradicts a lit rung or a named custodian", () => {
      const postureOf = (overrides: Partial<CustodyProfile>) => project({ ...USDC_LIKE_PROFILE, ...overrides }).postureKey;
      expect(postureOf({})).toBe("segregated");
      expect(postureOf({ bankruptcyRemoteness: "structured" })).toBe("segregated-remote");
      expect(postureOf({ segregation: "mixed" })).toBe("mixed");
      expect(project(USDE_LIKE_PROFILE).postureKey).toBe("omnibus");
      expect(postureOf({ providers: [{ name: "The Bank of New York Mellon", role: "custodian" }], segregation: "unknown", bankruptcyRemoteness: "structured", rehypothecation: "unknown" })).toBe("partly-disclosed");
      expect(postureOf({ segregation: "unknown", bankruptcyRemoteness: "unknown", rehypothecation: "unknown" })).toBe("structure-undisclosed");
      expect(project(USDT_LIKE_PROFILE).postureKey).toBe("undisclosed");

      for (const segregation of ["segregated", "mixed", "omnibus", "unknown"] as const) {
        for (const bankruptcyRemoteness of ["structured", "contractual-only", "none", "unknown"] as const) {
          const summary = project({ ...USDC_LIKE_PROFILE, segregation, bankruptcyRemoteness, rehypothecation: "prohibited" });
          expect(summary.postureLabel).not.toMatch(/^undisclosed$/i);
          expect(summary.postureLabel.length).toBeLessThanOrEqual(30);
        }
      }
    });

    it("names a leading share only when no tie or unknown remainder could exceed it", () => {
      const withProviders = (providers: CustodyProfile["providers"]) =>
        project({ ...USDC_LIKE_PROFILE, providers, rehypothecation: "unknown" }).summary;
      expect(withProviders([bank("Minor bank", 20), bank("Major bank", 80)])).toContain("80%");
      expect(withProviders([bank("First bank"), bank("Second bank")])).not.toMatch(/\d%/);
      expect(withProviders([bank("Known minor bank", 20), bank("Unallocated bank")])).not.toMatch(/\d%/);
      expect(withProviders([bank("Tied bank", 50), bank("Other tied bank", 50)])).not.toMatch(/\d%/);
    });
  });

  describe("isCustodyStructureUndisclosed", () => {
    it("is true only when none of the three structure facts is established", () => {
      expect(isCustodyStructureUndisclosed(project(USDT_LIKE_PROFILE))).toBe(true);
      expect(isCustodyStructureUndisclosed(project({ ...USDT_LIKE_PROFILE, rehypothecation: "prohibited" }))).toBe(false);
      expect(isCustodyStructureUndisclosed(project(USDE_LIKE_PROFILE))).toBe(false);
    });
  });

  describe("formatCustodySharePct", () => {
    it("prints at most one decimal, drops a trailing zero and never rounds a positive share to zero", () => {
      for (const [val, out] of [[97.5, "97.5%"], [100, "100%"], [92.5059, "92.5%"], [0.00002927, "<0.1%"], [0, "0%"]] as const) {
        expect(formatCustodySharePct(val)).toBe(out);
      }
    });
  });

  describe("shouldDisplayCustodyModule", () => {
    it("hides the module for an explicit onchain custodyModel even on a fiat-cash archetype", () => {
      expect(shouldDisplayCustodyModule({ custodyModel: "onchain" }, "fiat-cash")).toBe(false);
    });
  });
});

const coin = (id: string, overrides: Record<string, unknown> = {}): StablecoinMeta =>
  ({ id, symbol: id.toUpperCase(), ...overrides }) as unknown as StablecoinMeta;

const PARENT = coin("par", {
  symbol: "PAR",
  reserves: [
    { name: "Cash", pct: 60, risk: "very-low", assetClass: "cash", liquidityHorizon: "immediate", issuerOrObligor: "Banks" },
    slice("BTC", 40, "high", "cryptoasset", "one-day"),
  ],
  reserveReview: { reviewedAt: "2026-09-30", compositionAsOf: "2026-09-15", sources: [{ label: "Parent reserve report", url: "https://example.com/parent-reserves" }] },
});
const UNCLASSIFIED_PARENT = coin("raw", { symbol: "RAW", reserves: [{ name: "Strategy basket", pct: 100, risk: "medium", issuerOrObligor: "Strategy desk" }] });
const PROVENANCE_PARENT = coin("provenance", {
  symbol: "PROV",
  reserves: [{ name: "Liquid Cash strategy basket", pct: 100, risk: "medium", assetClass: "other", issuerOrObligor: "Strategy desk" }],
  reserveReview: { scope: "full-composition", reviewedAt: "2026-10-27" },
});
const PARENTS: ReadonlyMap<string, StablecoinMeta> = new Map([
  [PARENT.id, PARENT], [UNCLASSIFIED_PARENT.id, UNCLASSIFIED_PARENT], [PROVENANCE_PARENT.id, PROVENANCE_PARENT],
  ["empty", coin("empty", { reserves: [] })],
]);
const wrapperOf = (parentId: string, sliceOverrides: Record<string, unknown> = {}) =>
  coin("wrapper", { reserves: [{ name: "Vault shares", pct: 100, risk: "medium", coinId: parentId, depType: "wrapper", ...sliceOverrides }] });

describe("projectReserveLookThroughClientSummary", () => {
  it.each(["selected-slices", "classification-only", "dependency-relationships"])(
    "rejects explicitly contextual wrapper or parent scope even when rows total 100%% (%s)",
    (scope) => {
      const wrapper = wrapperOf("par");
      expect(projectReserveLookThroughClientSummary({ ...wrapper, reserveReview: { scope } as never }, PARENTS)).toBeNull();
      expect(projectReserveLookThroughClientSummary(wrapper, new Map([["par", { ...PARENT, reserveReview: { scope } as never }]]))).toBeNull();
      expect(projectReserveLookThroughClientSummary(
        { ...wrapper, reserveReview: { scope: "full-composition" } as never },
        new Map([["par", { ...PARENT, reserveReview: { scope: "full-composition" } as never }]]),
      )).toMatchObject({ parentId: "par" });
    },
  );

  it("joins a single wrapper slice to its parent's reviewed slices, dated by the parent's review", () => {
    const summary = projectReserveLookThroughClientSummary(wrapperOf("par"), PARENTS);
    expect(summary).toMatchObject({
      parentId: "par", parentSymbol: "PAR", parentReviewedAt: "2026-09-30", parentCompositionAsOf: "2026-09-15",
      parentSources: [{ label: "Parent reserve report", url: "https://example.com/parent-reserves" }],
    });
    expect(summary!.slices.map((s) => [s.name, s.pct, s.risk])).toEqual([["Cash", 60, "very-low"], ["BTC", 40, "high"]]);
    expect(summary!.slices.every((s) => s.assetClassLabel != null)).toBe(true);
  });

  it("carries a parent's unclassified slices without inventing an asset class", () => {
    const summary = projectReserveLookThroughClientSummary(wrapperOf("raw"), PARENTS)!;
    expect(summary.slices).toMatchObject([{ name: "Strategy basket", pct: 100, risk: "medium", obligor: "Strategy desk", assetClassLabel: null }]);
    expect(summary.parentReviewedAt).toBeNull();
    expect(summary.parentCompositionAsOf).toBeNull();
    expect(summary.parentSources).toEqual([]);
  });

  it("draws a provenance-only parent's slices from its curated basket", () => {
    const summary = projectReserveLookThroughClientSummary(wrapperOf("provenance"), PARENTS)!;
    expect(summary.parentReviewedAt).toBe("2026-10-27");
    expect(summary.slices).toMatchObject([{ name: "Liquid Cash strategy basket", pct: 100, risk: "medium", obligor: "Strategy desk", assetClassLabel: null }]);
  });

  it.each([
    ["a non-wrapper dependency", wrapperOf("par", { depType: "collateral" })],
    ["an unlinked slice", wrapperOf("par", { coinId: undefined, depType: undefined })],
    ["an untracked parent", wrapperOf("missing")],
    ["a parent with no reviewed slices", wrapperOf("empty")],
    ["a self-link", coin("par", { reserves: [{ name: "Self", pct: 100, risk: "low", coinId: "par", depType: "wrapper" }] })],
    ["a basket of two slices", coin("wrapper", { reserves: [{ name: "Vault shares", pct: 50, risk: "medium", coinId: "par", depType: "wrapper" }, { name: "Cash", pct: 50, risk: "very-low" }] })],
  ])("does not join %s", (_case, wrapper) => {
    expect(projectReserveLookThroughClientSummary(wrapper, PARENTS)).toBeNull();
  });
});

describe("buildStablecoinDetailClientCoin reserve look-through", () => {
  it("attaches the look-through only when the join holds", () => {
    expect(buildStablecoinDetailClientCoin(wrapperOf("par"), { parentById: PARENTS }).reserveLookThrough?.parentSymbol).toBe("PAR");
    expect("reserveLookThrough" in buildStablecoinDetailClientCoin(wrapperOf("par"))).toBe(false);
    expect("reserveLookThrough" in buildStablecoinDetailClientCoin(PARENT, { parentById: PARENTS })).toBe(false);
  });
});

describe("Stablecoin detail client coin gating", () => {
  const MINT_AUTHORITY_SUMMARY_KEYS = ["mintPath", "authorityPosture", "confidence", "summary", "headline", "inheritedFrom",
    "mintIncidents", "controls", "totalControlCount", "controlCensusUrl", "sources", "reviewedAt", "sourceFreeRationale", "unresolvedQuestions"];
  const MINT_AUTHORITY_CONTROL_KEYS = ["label", "role", "authorityType", "directMintAbility", "chain", "address", "threshold",
    "signerCount", "timelockDelaySec", "capDescription", "canRaiseCap", "modulesOrGuardsStatus", "keyCustodyAttestation"];
  const detailCoin = (overrides: Record<string, unknown>) => coin("test-coin", {
    flags: { backing: "crypto-backed", governance: "decentralized", pegCurrency: "USD", rwa: false, navToken: false, yieldBearing: false },
    custodyProfile: { ...USDC_LIKE_PROFILE, providers: [{ name: "Example Custodian", role: "custodian", sharePct: 100 }], sources: [], uncertainty: "" },
    oracleRisk: { tier: "redundant-with-failover", summary: "External feeds with response validation." },
    ...overrides,
  });

  describe("buildStablecoinDetailClientCoin display gating", () => {
    it("preserves USDU's two reviewed self-referential claim labels across the server boundary", () => {
      const c = buildStablecoinDetailClientCoin(TRACKED_META_BY_ID.get("usdu-usdu-finance")!);
      expect(c.reserves?.map((row) => row.name)).toEqual([
        "Self-referential claim (Curve LP in USDU/EURU and USDU/CHFU pools (CurveSeedAdapterV1))",
        "Self-referential claim (Morpho USDU Core vault shares)",
        "USDC Morpho vault shares (swap module)",
        "USDT Morpho vault shares (swap module)",
      ]);
      expect(c).not.toHaveProperty("reserveReview");
    });

    it("attaches the reserve quality summary while stripping the server-only reserve review", () => {
      const clientCoin = buildStablecoinDetailClientCoin(detailCoin({ reserves: USDC_LIKE_SLICES, reserveReview: USDC_LIKE_REVIEW }));
      expect(clientCoin.reserveQualitySummary).toBeDefined();
      expect(clientCoin.reserveQualitySummary!.chipLabel).toBe("Highly liquid");
      expect("reserveReview" in clientCoin).toBe(false);
    });

    it("projects reserve provenance only when slices miss a quality attribute", () => {
      const clientCoin = buildStablecoinDetailClientCoin(detailCoin({ reserves: [{ name: "Cash", pct: 100, risk: "very-low" }], reserveReview: USDC_LIKE_REVIEW }));
      expect(clientCoin.reserveQualitySummary?.evidenceBasis).toBe("provenance-only");
      expect(clientCoin.reserveQualitySummary?.chipLabel).toBeNull();
      expect(clientCoin.reserveQualitySummary?.reviewedAt).toBe("2026-07-18");
      expect("reserveReview" in clientCoin).toBe(false);
    });

    it("projects only allowlisted mint-authority fields and keeps an overflowing census in display priority", () => {
      const abilities = ["none", "parameter-only", "upgrade-only", "cap-limited", "unknown", "can-authorize", "direct"] as const;
      const controls = [...abilities, ...abilities].map((directMintAbility, i) => ({
        label: `control-${i}`, role: "minter", authorityType: "contract", directMintAbility, chain: "ethereum",
        address: `0x${String(i).padStart(40, "0")}`, threshold: 2, signerCount: 3, timelockDelaySec: 0,
        capDescription: "Bounded by the reviewed minter allowance.", canRaiseCap: true, modulesOrGuardsStatus: "verified",
        keyCustodyAttestation: { kind: "multisig", sources: [{ label: "Custody attestation", url: "https://example.com/custody" }] },
      }));
      const client = buildStablecoinDetailClientCoin(detailCoin({
        mintAuthority: {
          mintPath: "issuer-direct-mint", authorityPosture: "unbounded-reconciled", confidence: "verified",
          summary: "Fixture mint authority summary.", headline: "Fixture headline", controls,
          review: { reviewedAt: "2026-07-18", sourceFreeRationale: "Server-only rationale." },
        },
      }));
      const summary = client.mintAuthoritySummary!;
      expect(Object.keys(summary).every((k) => MINT_AUTHORITY_SUMMARY_KEYS.includes(k))).toBe(true);
      expect(summary.controls).toHaveLength(MAX_MINT_AUTHORITY_DETAIL_CONTROLS);
      expect(summary.controls?.map((c) => c.label)).toEqual([
        "control-6", "control-13", "control-5", "control-12", "control-4", "control-11",
        "control-3", "control-10", "control-2", "control-9", "control-1", "control-8",
      ]);
      expect(summary.totalControlCount).toBe(controls.length);
      expect(summary.controlCensusUrl).toContain("/mint-authority/test-coin.json");
      for (const control of summary.controls ?? []) {
        expect(Object.keys(control).every((k) => MINT_AUTHORITY_CONTROL_KEYS.includes(k)), control.label).toBe(true);
        expect(Object.keys(control.keyCustodyAttestation!)).toEqual(["kind", "sources"]);
      }
      expect(new Set(summary.sources?.map((s) => s.url)).size).toBe(summary.sources?.length ?? 0);
      expect(client).not.toHaveProperty("mintAuthority");
      expect(client).not.toHaveProperty("mintAuthorityParentSummaries");
      expect(buildStablecoinDetailClientCoin(detailCoin({}))).not.toHaveProperty("mintAuthoritySummary");
    });

    it("resolves direct canonical entity IDs across custody, attestor, bridge, and oracle projections while excluding indirect exposures", () => {
      const seenRawNames: string[] = [];
      const customCustody = projectCustodyClientSummary(
        detailCoin({
          custodyProfile: {
            ...USDC_LIKE_PROFILE,
            providers: [
              { name: "The Bank of New York Mellon (reserve accounts)", role: "custodian", sharePct: 100 },
              { name: "Reserve custodians and counterparties (not publicly identified)", role: "other" },
            ],
          },
        }),
        {
          resolveEntityId: (raw) => {
            seenRawNames.push(raw);
            return raw === "The Bank of New York Mellon (reserve accounts)" ? "bny-mellon" : undefined;
          },
        },
      )!;
      // Resolution runs on raw provider.name before shortName truncation, and skips unnamed holders.
      expect(seenRawNames).toEqual(["The Bank of New York Mellon (reserve accounts)"]);
      expect(customCustody.providers[0]).toMatchObject({ shortName: "The Bank of New York Mellon", entityId: "bny-mellon" });

      const usdc = buildStablecoinDetailClientCoin(TRACKED_META_BY_ID.get("usdc-circle")!);
      expect(usdc.attestorEntityId).toBe("deloitte-and-touche-llp");
      expect(usdc.bridgeRouteRiskSummary?.protocolEntities?.some((p) => p.entityId === "circle-cctp")).toBe(true);

      const usde = buildStablecoinDetailClientCoin(TRACKED_META_BY_ID.get("usde-ethena")!);
      expect(usde.bridgeRouteRiskSummary?.protocolEntities).toContainEqual({ label: "LayerZero", entityId: "layerzero" });
      expect(usde.bridgeRouteRiskSummary?.protocolEntityByKey?.["layerzero-v2"]).toBe("layerzero");

      const audd = buildStablecoinDetailClientCoin(TRACKED_META_BY_ID.get("audd-novatti")!);
      expect(audd.custodyProfileSummary?.providers.some((p) => p.entityId === "westpac-banking-corporation")).toBe(true);

      // Indirect (look-through-issuer) custody binding must never produce a direct entity link.
      const asusdf = buildStablecoinDetailClientCoin(TRACKED_META_BY_ID.get("asusdf-astherus")!);
      const ceffuRow = asusdf.custodyProfileSummary?.providers.find((p) => p.name.startsWith("Ceffu"));
      expect(ceffuRow).toBeDefined();
      expect(ceffuRow?.entityId).toBeUndefined();
    });
  });
});
