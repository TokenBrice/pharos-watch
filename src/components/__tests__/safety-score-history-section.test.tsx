import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { useSafetyScoreHistoryV2Mock } = vi.hoisted(() => ({
  useSafetyScoreHistoryV2Mock: vi.fn(),
}));

vi.mock("@/hooks/api-hooks", () => ({
  useSafetyScoreHistoryV2: useSafetyScoreHistoryV2Mock,
}));

import { SafetyScoreHistorySection } from "@/components/stablecoin-detail/safety-score-history-section";
import { SafetyScoreHistoryV2ResponseSchema } from "@shared/types/safety-score-history";

// Stable "now" so streak calculations are deterministic
const NOW_SEC = 1_742_000_000; // ~2025-03-15
const TEST_DIGEST = "a".repeat(64);

function makeV9Identity(methodologyVersion: string, publicationGenerationId: string) {
  return {
    model: "v9" as const,
    schemaVersion: 1 as const,
    methodologyVersion,
    policyId: "v9-test-policy",
    policyDigest: TEST_DIGEST,
    evaluationBuildDigest: TEST_DIGEST,
    baseInputGenerationId: `report-cards-input:v1:${TEST_DIGEST}`,
    publicationGenerationId,
  };
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW_SEC * 1000);
});
afterEach(() => {
  vi.restoreAllMocks();
});

import { afterEach } from "vitest";

const renderUsdtHistory = () => renderToStaticMarkup(<SafetyScoreHistorySection stablecoinId="usdt-tether" />);
const FRESH = { updatedAt: NOW_SEC - 3_600, ageSeconds: 3_600, status: "fresh" };

/** One identity-aware read; `data: undefined` is a missing read, `legacyHistory: undefined` an older body. */
function mockRead(data: { history?: unknown[]; legacyHistory?: unknown[]; malformedRows?: number } | undefined, lane: Record<string, unknown> = {}) {
  useSafetyScoreHistoryV2Mock.mockReturnValue({
    data: data && { schemaVersion: 2, history: [], legacyHistory: [], ...data },
    meta: FRESH,
    isLoading: false,
    error: null,
    ...lane,
  });
}

describe("SafetyScoreHistorySection", () => {
  beforeEach(() => {
    useSafetyScoreHistoryV2Mock.mockReset();
    mockRead({});
  });

  it("renders summary stats, timeline bar, and transition list", () => {
    mockRead({
      legacyHistory: [
        {
          date: 1_741_000_000,
          grade: "B",
          score: 74,
          prevGrade: null,
          prevScore: null,
          methodologyVersion: "5.5",
        },
        {
          date: 1_741_500_000,
          grade: "B+",
          score: 78,
          prevGrade: "B",
          prevScore: 74,
          methodologyVersion: "5.5",
        },
      ],
    });

    const html = renderUsdtHistory();

    expect(html).toContain("Best grade");
    expect(html).toContain("Lowest grade");
    // The read's producer generation bounds the dated streak.
    expect(html).toContain(`Streak as of ${new Date((NOW_SEC - 3_600) * 1000).toISOString().slice(0, 10)}`);
    expect(html).not.toContain("Current streak");
    // The dated streak spans both mobile columns so its label fits on one line at 390px.
    expect(html).toContain('class="pharos-inset px-3 py-1.5 col-span-2 sm:col-span-1"><p class="pharos-label">Streak as of');

    // One row grammar: a direction glyph, then "from X"; the verb stays for assistive tech.
    expect(html).toContain('<span class="sr-only">Upgraded </span>from B');
    expect(html).toContain("▲");
    expect(html).not.toContain("Upgraded from B");

    // Initial grade still present
    expect(html).toContain("Initial grade");
    expect(html).toContain(`Safety Score history as of ${new Date((NOW_SEC - 3_600) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
    expect(html).not.toContain("Legacy history");
    expect(html).not.toContain("data-grade-history-legacy-unavailable");
    // The header chip is the age chip every module carries, dated at the
    // lane's producer generation, never a bare calendar date.
    expect(html).toContain(`dateTime="${new Date((NOW_SEC - 3_600) * 1000).toISOString()}"`);
    expect(html).not.toMatch(/>\d{4}-\d{2}-\d{2}<\/span>/);
    expect(html).not.toMatch(/\bnow\b/i);
  });

  const baseline = (date: number, grade: string, score: number, version: string, transitionKind = "methodology-boundary-baseline", boundaryCause?: string) => ({
    date, grade, score, prevGrade: null, prevScore: null,
    transitionKind, ...(boundaryCause ? { boundaryCause } : {}), safetyScoreIdentity: makeV9Identity(version, `g-${version}`),
  });

  it("merges identity-aware grade changes and collapses repeated baselines", () => {
    mockRead({
      legacyHistory: [
        { date: 1_740_000_000, grade: "C+", score: 61, prevGrade: "B-", prevScore: 65, methodologyVersion: "8.17" },
      ],
      history: [
        baseline(1_740_100_000, "C+", 64, "9.1"),
        baseline(1_740_200_000, "D", 49, "9.2"),
        baseline(1_740_300_000, "D", 48, "9.21"),
      ],
    });

    const html = renderToStaticMarkup(<SafetyScoreHistorySection stablecoinId="nusd-neutrl" />);

    // A re-baselined row names its source grade with a neutral glyph and a quiet tag.
    expect(html).toContain('<span aria-hidden="true">▼ </span>from C+');
    expect(html).toContain(">Methodology</span>");
    expect(html).not.toContain("Methodology baseline");
    expect(html).toContain('aria-label="Safety grade D, score 49"');
    expect(html).toContain("Streak as of ");
    expect(html).not.toContain("Show 1 more");
  });

  describe("methodology blips, timeline axis and the live grade", () => {
    const DAY = 86_400;
    beforeEach(() => {
      mockRead({ history: [
        baseline(NOW_SEC - 3 * DAY, "A+", 90, "9.90"),
        baseline(NOW_SEC - 2 * DAY, "C", 55, "9.92"),
        baseline(NOW_SEC - DAY, "A+", 90, "9.94"),
        baseline(NOW_SEC - 600, "B", 72, "9.95"),
      ] }, { meta: { updatedAt: NOW_SEC - 60, ageSeconds: 60, status: "fresh" } });
    });

    it("keeps a reverted one-day methodology blip out of the lowest grade and names it", () => {
      const html = renderToStaticMarkup(<SafetyScoreHistorySection stablecoinId="usdc-circle" />);
      const lowest = html.slice(html.indexOf("Lowest grade"), html.indexOf("Streak as of"));
      expect(lowest).toContain('aria-label="Safety grade B, score 72"');
      expect(lowest).not.toContain('aria-label="Safety grade C, score 55"');
      // The note sits under the tiles, so it never leaves the Best tile half empty.
      expect(lowest).not.toContain("Excludes");
      expect(html).toContain("Lowest grade excludes a one-day methodology blip: C (55)");
      expect(html).toContain("Methodology · reverted next day");
      // The grade that did not revert keeps its plain methodology tag.
      expect(html.match(/reverted next day/g)).toHaveLength(1);
    });

    it("counts a recovery grade in extremes and keeps the next organic move distinct", () => {
      const history = [
        baseline(NOW_SEC - 3 * DAY, "B", 72, "9.9", "initial-baseline"),
        baseline(NOW_SEC - 2 * DAY, "D", 42, "9.9", "restoration-baseline"),
        { ...baseline(NOW_SEC - DAY, "B", 72, "9.9", "organic-grade-change"), prevGrade: "D", prevScore: 42 },
      ];
      mockRead({ history });
      const html = renderUsdtHistory();
      expect(html.slice(html.indexOf("Lowest grade"), html.indexOf("Streak as of"))).toContain("Safety grade D, score 42");
      expect(html).toContain(">Recovery</span>");
      expect(html).toContain("Upgraded </span>from D");
      expect(html).not.toMatch(/Downgraded|Methodology restored|methodology blip|reverted next day/);
      mockRead({ history: history.slice(1), legacyHistory: undefined });
      expect(renderUsdtHistory()).not.toMatch(/Lowest grade|reverted next day/);
      mockRead({ legacyHistory: history.map(({ date, score, grade }) => ({
        date, score, grade, prevGrade: null, prevScore: null, methodologyVersion: "6.0",
      })) });
      expect(renderUsdtHistory()).not.toMatch(/Recovery|methodology blip/);
    });

    it("excludes a one-day rollback with an explicit methodology transition", () => {
      mockRead({ history: [
        baseline(NOW_SEC - 3 * DAY, "B", 72, "9.9"),
        baseline(NOW_SEC - 2 * DAY, "D", 42, "9.8", "rollback-baseline"),
        baseline(NOW_SEC - DAY, "B", 72, "9.9", "restoration-baseline"),
      ] });
      expect(renderUsdtHistory()).toContain("Lowest grade excludes a one-day methodology blip: D (42)");
    });

    it("labels evaluator-build boundaries with approved copy while keeping the one-day blip guard", () => {
      mockRead({ history: [
        baseline(NOW_SEC - 3 * DAY, "A+", 90, "10.75", "initial-baseline"),
        baseline(NOW_SEC - 2 * DAY, "C", 55, "10.75", "methodology-boundary-baseline", "evaluator-build"),
        baseline(NOW_SEC - DAY, "A+", 90, "10.75", "methodology-boundary-baseline", "evaluator-build"),
      ] });
      const html = renderToStaticMarkup(<SafetyScoreHistorySection stablecoinId="usdc-circle" />);
      expect(html.slice(html.indexOf("Lowest grade"), html.indexOf("Streak as of"))).toContain('aria-label="Safety grade A+, score 90"');
      expect(html).toContain(">Scoring update · reverted next day</span>");
      expect(html).toContain(">Scoring update</span>");
      expect(html).toContain("Scoring data or code changed since the previous grade, so the two are not directly compared. The grade may have moved because of market data.");
      expect(html).not.toContain("Methodology update");
    });

    it("dates the grade strip at its start, middle and end and keys its colours", () => {
      const html = renderToStaticMarkup(<SafetyScoreHistorySection stablecoinId="usdc-circle" />);
      const ticks = [...html.matchAll(/<span class="text-(?:left|center|right)">([^<]+)<\/span>/g)].map((match) => match[1]);
      expect(ticks).toHaveLength(3);
      expect(ticks[0]).toBe(new Date((NOW_SEC - 3 * DAY) * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }));
      expect(html).toContain('aria-label="Timeline legend"');
      expect(html).toContain("A grades");
      expect(html).toContain("B grades");
      expect(html).toContain("C grades");
    });

    it("says when today's daily close differs from the live grade", () => {
      const live = renderToStaticMarkup(
        <SafetyScoreHistorySection stablecoinId="xaut-tether" liveGrade={{ grade: "A-", score: 81 }} />,
      );
      expect(live).toContain("today&#x27;s row reads B (72), while the live Safety Score is A- (81)");
      const same = renderToStaticMarkup(
        <SafetyScoreHistorySection stablecoinId="xaut-tether" liveGrade={{ grade: "B", score: 73 }} />,
      );
      expect(same).not.toContain("data-grade-history-live-note");
      expect(renderToStaticMarkup(<SafetyScoreHistorySection stablecoinId="xaut-tether" />)).not.toContain("live Safety Score");
    });
  });

  const LEGACY_B = [{ date: 1_741_000_000, grade: "B", score: 74, prevGrade: null, prevScore: null, methodologyVersion: "6.0" }];
  const V2_ROWS = [{
    date: 1_741_500_000, grade: "B+", score: 78, prevGrade: "B", prevScore: 74,
    transitionKind: "organic-grade-change", safetyScoreIdentity: makeV9Identity("9.30", "v2"),
  }];

  it("omits provenance and the streak when the read's generation is unknown", () => {
    mockRead({ legacyHistory: LEGACY_B }, { meta: null });
    const html = renderUsdtHistory();
    expect(html).not.toContain(" as of ");
    expect(html).not.toContain("Streak");
    expect(html).toContain("Best grade");
    mockRead({ legacyHistory: LEGACY_B }, { meta: { updatedAt: null } });
    expect(renderUsdtHistory()).not.toContain("Streak");
  });

  it("treats missing legacyHistory or malformedRows > 0 as incomplete history (R1)", () => {
    const validFixture = SafetyScoreHistoryV2ResponseSchema.parse({ schemaVersion: 2, history: V2_ROWS, legacyHistory: LEGACY_B, malformedRows: 1 });
    mockRead({ history: V2_ROWS, legacyHistory: undefined });
    const noLegacy = renderUsdtHistory();
    expect(noLegacy).toContain("data-grade-history-legacy-unavailable");
    expect(noLegacy).toContain("Upgraded </span>from B");
    expect(noLegacy).not.toContain("Best grade");
    expect(noLegacy).not.toContain("Lowest grade");
    expect(noLegacy).not.toContain("Streak");
    expect(noLegacy).not.toContain('aria-label="Timeline legend"');

    // Empty V2 without legacyHistory stays visible with its producer header stamp.
    mockRead({ legacyHistory: undefined });
    const empty = renderUsdtHistory();
    expect(empty).toContain("Grade History");
    expect(empty).toContain("data-grade-history-legacy-unavailable");
    expect(empty).toContain("Safety Score history as of ");

    // Schema-valid body with malformedRows > 0 keeps valid rows visible but suppresses extremes/streak/open segment.
    mockRead({ history: validFixture.history, legacyHistory: [], malformedRows: validFixture.malformedRows });
    const malformed = renderUsdtHistory();
    expect(malformed).toContain('data-grade-history-malformed-rows="1"');
    expect(malformed).toContain("Upgraded </span>from B");
    expect(malformed).not.toContain("Best grade");
    expect(malformed).not.toContain("Lowest grade");
    expect(malformed).not.toContain("Streak");
    expect(malformed).not.toContain('aria-label="Timeline legend"');
  });

  it("caps a stale retained timeline and streak at its fixed as-of, not now", () => {
    const v2Generation = 1_741_600_000; // ~4.6 days before NOW_SEC
    mockRead({ history: V2_ROWS, legacyHistory: LEGACY_B }, {
      meta: { updatedAt: v2Generation, ageSeconds: NOW_SEC - v2Generation, status: "stale" },
      error: new Error("refresh failed"),
    });
    const html = renderUsdtHistory();
    const asOf = new Date(v2Generation * 1000).toISOString().slice(0, 10);
    expect(html).toContain(`Streak as of ${asOf}`);
    expect(html).toContain(">1d</span>");
    expect(html).not.toMatch(/\bnow\b/i);
    const endLabel = new Date(v2Generation * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
    expect(html).toContain(`to ${endLabel}`);
    // Two segments over the capped span: B for 500,000s, B+ for 100,000s.
    expect(html).toMatch(/width:83\.3/);
    expect(html).toMatch(/width:16\.6/);
  });

  it("names a failed read with nothing retained, and omits a loading or successful empty one", () => {
    mockRead(undefined, { meta: null, error: new Error("v2 down") });
    const failed = renderUsdtHistory();
    expect(failed).toContain("Could not refresh Safety Score history");
    expect(failed).not.toContain("Failed to load this dataset");

    mockRead(undefined, { meta: null, isLoading: true });
    expect(renderUsdtHistory()).toBe("");
    mockRead({});
    expect(renderUsdtHistory()).toBe("");
  });

  it("keeps a retained refresh failure silent and warns only on material age", () => {
    mockRead({ legacyHistory: LEGACY_B }, { error: new Error("refetch failed") });
    const silent = renderUsdtHistory();
    // The age chip's live region stays empty; no notice is drawn.
    expect(silent).not.toMatch(/role="status"[^>]*>[^<]/);
    expect(silent).not.toContain("Showing an older snapshot");

    mockRead({ legacyHistory: LEGACY_B }, { meta: { updatedAt: NOW_SEC - 30 * 86_400, ageSeconds: 30 * 86_400, status: "stale" } });
    const stale = renderUsdtHistory();
    expect(stale).toContain("Showing an older snapshot");
    expect(stale).toContain("Safety Score history");
  });

  it("names no best or lowest grade when every observation is NR", () => {
    mockRead({
      legacyHistory: [{ date: 1_741_000_000, grade: "NR", score: null, prevGrade: null, prevScore: null, methodologyVersion: "6.0" }],
    });
    const html = renderUsdtHistory();
    expect(html).not.toContain("Best grade");
    expect(html).not.toContain("Lowest grade");
  });

  it("ends the streak and the open segment at the last observation when the asset has no current grade", () => {
    mockRead({ history: V2_ROWS, legacyHistory: LEGACY_B });
    const html = renderToStaticMarkup(
      <SafetyScoreHistorySection stablecoinId="xmd-metal-dollar" currentlyRated={false} />,
    );
    // The job-wide grade-history clock cannot carry a pipeline-gap asset's last grade forward.
    expect(html).not.toContain("Streak as of");
    const timeline = /aria-label="Grade timeline: ([^"]*)"/.exec(html)?.[1];
    expect(timeline).toBeDefined();
    expect(timeline).not.toContain("B+");
  });
});
