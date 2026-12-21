// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DigestAtAGlanceStrip, DigestSnapshot } from "@/components/digest/digest-snapshot";
import { makeReportCardsV9Response } from "@/test/fixtures/safety-score-v9";
import { COMPLETE_DIGEST_SAFETY_MAP as completeSafetyMap } from "@shared/test-utils/digest-safety-map";

const { useDigestSnapshotMock } = vi.hoisted(() => ({
  useDigestSnapshotMock: vi.fn(),
}));
const viewport = vi.hoisted(() => ({ near: true }));
vi.mock("@/hooks/use-near-viewport", () => ({
  useNearViewport: () => ({ ref: vi.fn(), near: viewport.near }),
}));

vi.mock("@/hooks/api-hooks", () => ({
  useDigestSnapshot: useDigestSnapshotMock,
}));

afterEach(() => {
  vi.clearAllMocks();
  viewport.near = true;
});

function mockSnapshot(inputData: Record<string, unknown>, depegEvents: unknown[] = [], extra: Record<string, unknown> = {}) {
  useDigestSnapshotMock.mockReturnValue({
    data: { date: "2026-09-01", inputData, prevInputData: null, depegEvents, blacklistEvents: [], ...extra },
    isLoading: false, isError: false,
  });
}

describe("DigestSnapshot", () => {
  it("does not admit the dated snapshot query until its article section reaches the viewport", () => {
    viewport.near = false;
    mockSnapshot({ totalMcapUsd: 1e9 });
    const { rerender } = render(<DigestSnapshot date="2026-09-01" />);
    expect(useDigestSnapshotMock).not.toHaveBeenCalled();
    viewport.near = true;
    rerender(<DigestSnapshot date="2026-09-01" />);
    expect(useDigestSnapshotMock).toHaveBeenCalledWith("2026-09-01");
  });

  it.each([
    ["9.98", "V9"],
    ["10.0", "V10"],
  ])("labels the captured %s publication without relabelling historical editions", (methodologyVersion, majorLabel) => {
    const { safetyScoreIdentity } = makeReportCardsV9Response();
    mockSnapshot({
      totalMcapUsd: 250_000_000_000,
      safetyScores: {
        model: "v9",
        mentionedCoins: [],
        gradeDistribution: { A: 1, B: 2 },
        provenance: { ...safetyScoreIdentity, methodologyVersion, publishedAt: 1_756_684_800 },
      },
    });

    render(<DigestSnapshot date="2026-09-01" />);

    expect(screen.getByText(`${majorLabel} distribution: A 1, B 2`)).toBeTruthy();
  });

  it.each([
    { cause: "C", score: 35, reason: "undisclosed by issuer" },
    { cause: "U", score: 50, reason: "unresolved" },
  ])("describes archived $cause priced unknowns without a pipeline label", ({ cause, score, reason }) => {
    mockSnapshot({ safetyScores: { model: "v9", mentionedCoins: [{
      symbol: "TEST", grade: "C", score: 48, ratingStatus: "rated",
      partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["exit"], causes: [] },
      pillars: { backing: { score: 70 }, exit: { score: null, aggregationDisposition: "unavailable", pricedUnknown: { cause, score } }, control: { score: 60 } },
      reasonCodes: [], caps: [], bindingCap: null,
    }], gradeDistribution: { C: 1 }, provenance: { ...makeReportCardsV9Response().safetyScoreIdentity, methodologyVersion: "10.0", publishedAt: 1_756_684_800 } } });
    const { container } = render(<DigestSnapshot date="2026-09-01" />);
    expect(container.textContent).toContain(`Exit ${reason} (assumed ${score})`);
    expect(container.textContent).not.toContain("pipeline gap");
  });
  it("prints rounded scores, labelled reason codes and duplicate symbols without debug syntax", () => {
    const coin = { symbol: "USDA", grade: "C", score: 47.81, pillars: { backing: { score: 53.239999999999995 }, exit: { score: 42.54 }, control: { score: 60 } }, reasonCodes: ["missing-reserve-composition"], caps: [], bindingCap: null };
    mockSnapshot({
      totalMcapUsd: 250e9,
      safetyScores: { model: "v9", mentionedCoins: [coin, { ...coin, score: 30 }], gradeDistribution: { C: 2 }, provenance: { ...makeReportCardsV9Response().safetyScoreIdentity, methodologyVersion: "10.0", publishedAt: 1_756_684_800 } },
      yieldAnomalies: [{ symbol: "USDA", currentApy: 12.345678, apy7d: 10, apy30d: 8.5, warnings: ["negative-trend"], mcapUsd: 1 }],
    });
    const text = render(<DigestSnapshot date="2026-09-01" />).container.textContent ?? "";
    expect(text).toContain("backing 53.2, exit 42.5, control 60");
    expect(text).toContain("Reserve composition not published");
    expect(text).toContain("12.35% APY");
    expect(text).toContain("Negative trend");
    expect(text).not.toMatch(/=|missing-reserve-composition|negative-trend/);
  });

  it("keeps the edition's captured depeg count when the day-overlap query returns other episodes", () => {
    mockSnapshot(
      { totalMcapUsd: 250e9, activeDepegCount: 1, topDepegs: [{ stablecoinId: "usdx-x", symbol: "USDX", bps: -120, startedAt: 1_756_684_800 }] },
      [
        { stablecoinId: "usdy-y", symbol: "USDY", direction: "below", peakDeviationBps: -300, startedAt: 1_756_600_000, endedAt: 1_756_650_000 },
        { stablecoinId: "usdz-z", symbol: "USDZ", direction: "above", peakDeviationBps: 210, startedAt: 1_756_610_000, endedAt: null },
      ],
    );
    render(<DigestSnapshot date="2026-09-01" />);
    expect(screen.getByText(/active depeg at publication/)).toBeTruthy();
    expect(screen.getByText("1")).toBeTruthy();
    expect(screen.getByText(/USDX/)).toBeTruthy();
    expect(screen.getByText("Episodes active at any point this day")).toBeTruthy();
    expect(screen.getByText(/USDY/)).toBeTruthy();
  });

  it("renders captured current severity separately from a deep historical peak and links stablecoinId", () => {
    mockSnapshot({
      totalMcapUsd: 1e9, activeDepegCount: 1,
      topDepegs: [{ stablecoinId: "usdc-circle", symbol: "USDC", bps: -5000, currentBps: -100, severityBasis: "current", mcapUsd: 1e8 }],
      redemptionBackstops: [{ stablecoinId: "usdc-circle", symbol: "USDC", effectiveExitScore: 92, immediateCapacityUsd: 5e8, immediateCapacityRatio: 0.5 }],
      dataNotes: ["Partial band-stable coverage"],
    });
    render(<DigestSnapshot date="2026-09-01" />);
    const links = screen.getAllByText("USDC");
    expect(links[0]!.closest("a")?.getAttribute("href")).toMatch(/^\/stablecoin\/usdc-circle\/?$/);
    const row = links[0]!.closest("li")!;
    expect(row.textContent).toContain("-100 bps below peg");
    expect(row.textContent).toContain("historical peak -5000 bps");
    expect(row.textContent).not.toContain("-5000 bps below peg");
    expect(screen.getByText("Partial band-stable coverage")).toBeTruthy();
  });

  it("labels a peak fallback and legacy capture as historical with current unavailable", () => {
    mockSnapshot({
      totalMcapUsd: 1e9, activeDepegCount: 2,
      topDepegs: [
        { symbol: "USDC", bps: -5000, severityBasis: "peak-fallback", mcapUsd: 1e8 },
        { symbol: "USDT", bps: -900, mcapUsd: 1e8 },
      ],
    });
    render(<DigestSnapshot date="2026-09-01" />);
    expect(screen.getByText("USDC").closest("li")!.textContent).toContain("historical peak; current unavailable");
    expect(screen.getByText("USDT").closest("li")!.textContent).toContain("historical peak; current unavailable");
  });

  it("labels peer-relative peaks with and without a current peg deviation", () => {
    const peak = { bps: -963, peakBasis: "peer-relative", mcapUsd: 1e8 };
    mockSnapshot({ activeDepegCount: 2, topDepegs: [
      { ...peak, symbol: "EURC", severityBasis: "peak-fallback" },
      { ...peak, symbol: "AUDD", severityBasis: "current", currentBps: 120 },
    ] });
    render(<DigestSnapshot date="2026-09-01" />);
    expect(screen.getByText("EURC").closest("li")!.textContent).toContain("-963 bps below the peer median");
    expect(screen.getByText("AUDD").closest("li")!.textContent).toMatch(/\+120 bps above peg.*historical peak -963 bps below the peer median/);
  });

  it("renders weeklySummary rollups on weekly pages without single-day blacklist mislabeling", () => {
    mockSnapshot({ totalMcapUsd: 100e9 }, [], {
      date: "2026-10-05-weekly",
      weeklySummary: {
        weekStart: "2026-09-29", weekEnd: "2026-10-05", dailyEditionCount: 7, uniqueDepegSignals: 3,
        psiRange: { min: 82, max: 91, start: 84, end: 90, dominantBand: "STEADY", observedDays: 7 },
        mcapRange: { startUsd: 95e9, endUsd: 100e9, changeUsd: 5e9, changePct: 5.26 }, gaugeRange: { min: -12, max: 4 },
        blacklistSummary: { totalEvents: 12, knownAmountUsd: 4e6, coverageComplete: true },
        forwardLookScoreboard: { hit: 2, missed: 1, pending: 0, expired: 1, unavailable: 0 },
        topRiskSignals: [{ id: "w1", kind: "depeg", label: "USDC slip", symbols: ["USDC"], date: "2026-10-04" }],
      },
      blacklistEvents: [{ stablecoin: "USDC", chainName: "Ethereum", eventType: "blacklist", address: "0x1", amountNative: null, amountUsdAtEvent: 100, amountStatus: "resolved", timestamp: 1 }],
      blacklistSummary: { totalEvents: 1, knownAmountUsd: 100, valuedEvents: 1, unavailableAmountEvents: 0 },
    });
    render(<><DigestAtAGlanceStrip date="2026-10-05-weekly" /><DigestSnapshot date="2026-10-05-weekly" hideAtAGlance /></>);
    expect(screen.getByText(/Weekly Blacklist Coverage/)).toBeTruthy();
    expect(screen.getByText(/events across the week/)).toBeTruthy();
    expect(screen.queryByText(/on this day/)).toBeNull();
  });

  it("lists only investment warnings in archived yield anomalies", () => {
    mockSnapshot({
      totalMcapUsd: 1e9,
      yieldAnomalies: [
        { symbol: "AGED", currentApy: 5, apy7d: 5, apy30d: 5, warnings: ["aging", "data-stale"], mcapUsd: 1 },
        { symbol: "MIXD", currentApy: 6, apy7d: 5, apy30d: 5, warnings: ["negative-trend", "aging"], mcapUsd: 1 },
      ],
    });
    render(<DigestSnapshot date="2026-09-01" />);
    expect(screen.queryByText("AGED")).toBeNull();
    expect(screen.getByText("MIXD")).toBeTruthy();
    expect(screen.queryByText(/Aging observation|Data stale/)).toBeNull();
  });

  it("marks absent market fields as uncaptured instead of publishing zero readings", () => {
    mockSnapshot({ totalMcapUsd: 250_000_000_000, activeDepegCount: 0, topDepegs: [] });

    render(<DigestSnapshot date="2026-09-01" />);

    expect(screen.queryByText("Not captured for this edition")).toBeNull();
    expect(screen.getByText(/7d matched-cohort change:/).closest("p")!.textContent).toBe("7d matched-cohort change: —");
    expect(screen.queryByText(/\$0/)).toBeNull();
    expect(screen.queryByText(/\+0\.00%/)).toBeNull();
  });

  it.each([
    ["unobserved", 0, { complete: false, observedCount: 0, unavailableCount: 2 }, null, "Not captured for this edition"],
    // Currency labels follow the shared two-decimal compact formatter.
    ["partial", 100e9, { complete: false, observedCount: 1, unavailableCount: 1 }, "$100.00B", "1/2 coins observed"],
    ["carried", 100e9, { complete: false, observedCount: 1, unavailableCount: 1, carriedCount: 1 }, "$100.00B", "1/3 coins observed"],
    ["legacy", 100e9, undefined, "$100.00B", "coverage unproven"],
    ["observed zero", 0, { complete: true, observedCount: 2, unavailableCount: 0 }, "$0", "2/2 coins observed"],
  ])("qualifies %s supply without inventing a complete total or delta", (_name, totalMcapUsd, supplyCoverage, amount, qualifier) => {
    mockSnapshot({ totalMcapUsd, supplyCoverage, mcap7dDelta: 10e9 });
    render(<DigestSnapshot date="2026-09-01" />);
    const market = screen.getByText("Market Snapshot").closest("h3")!.parentElement!;
    expect(market.textContent).toContain(qualifier);
    if (amount) expect(market.textContent).toContain(amount);
    else expect(market.textContent).not.toContain("$0");
    expect(market.textContent).not.toContain("from yesterday");
    if (!supplyCoverage?.complete) expect(market.textContent).not.toContain("Total mcap:");
  });

  it.each([
    [{ coveredCoins: 1, totalCoins: 2, coveredMcapUsd: 100e9 }, 10e9, "11.11%"],
    [undefined, 10e9, null],
    [{ coveredCoins: 1, totalCoins: 2, coveredMcapUsd: 10e9 }, 10e9, null],
    [{ coveredCoins: 0, totalCoins: 2, coveredMcapUsd: 0 }, 0, null],
  ])("uses the matched-cohort seven-day denominator and withholds unproven percentages", (mcap7dDeltaCoverage, mcap7dDelta, percent) => {
    mockSnapshot({ totalMcapUsd: 1e12, mcap7dDelta, mcap7dDeltaCoverage });
    render(<DigestSnapshot date="2026-09-01" />);
    const market = screen.getByText("Market Snapshot").closest("h3")!.parentElement!;
    if (percent) expect(market.textContent).toContain(percent);
    else expect(market.textContent).not.toContain("%");
  });

  it.each([
    ["null with covered cohort", null, { coveredCoins: 2, totalCoins: 2, coveredMcapUsd: 100e9 }],
    ["null with empty cohort", null, { coveredCoins: 0, totalCoins: 2, coveredMcapUsd: 0 }],
    ["legacy zero with empty cohort", 0, { coveredCoins: 0, totalCoins: 2, coveredMcapUsd: 0 }],
  ])("withholds the seven-day change for %s", (_name, mcap7dDelta, mcap7dDeltaCoverage) => {
    mockSnapshot({ totalMcapUsd: 1e12, mcap7dDelta, mcap7dDeltaCoverage });
    render(<DigestSnapshot date="2026-09-01" />);
    const line = screen.getByText(/7d matched-cohort change:/).closest("p")!;
    expect(line.textContent).toBe("7d matched-cohort change: —");
    expect(line.textContent).not.toContain("$0");
  });

  it("keeps a measured-flat seven-day change", () => {
    mockSnapshot({ totalMcapUsd: 1e12, mcap7dDelta: 0, mcap7dDeltaCoverage: { coveredCoins: 2, totalCoins: 2, coveredMcapUsd: 100e9 } });
    render(<DigestSnapshot date="2026-09-01" />);
    expect(screen.getByText(/7d matched-cohort change:/).closest("p")!.textContent).toContain("$0");
  });

  it.each([
    ["2026-08-29", "2026-09-01", true],
    ["2026-08-24", "2026-08-30", true],
    ["2026-08-29", "2026-09-01", false],
    [null, null, true],
  ])("labels only proven supply comparisons with their actual captured endpoints", (fromDate, toDate, supplyComparable) => {
    const supplyCoverage = { complete: true, observedCount: 2, unavailableCount: 0, memberFingerprint: "a".repeat(64) };
    useDigestSnapshotMock.mockReturnValue({
      data: {
        date: "2026-09-01-weekly",
        inputData: { totalMcapUsd: 100e9, aggregateUniverse: "core-stablecoins-v1", supplyCoverage },
        prevInputData: { totalMcapUsd: 90e9, aggregateUniverse: "core-stablecoins-v1", supplyCoverage },
        comparison: fromDate ? { fromDate, toDate, supplyComparable } : null,
        depegEvents: [], blacklistEvents: [],
      },
      isLoading: false, isError: false,
    });
    render(<DigestSnapshot date="2026-09-01-weekly" />);
    const market = screen.getByText("Market Snapshot").closest("h3")!.parentElement!;
    if (fromDate && supplyComparable) expect(market.textContent).toContain(`+$10.00B from ${fromDate} to ${toDate}`);
    else expect(market.textContent).not.toContain(" from ");
    expect(market.textContent).not.toContain("yesterday");
  });

  it.each([null, 0])("renders a failed depeg read unavailable, not an observed %s or day-overlap count", (activeDepegCount) => {
    mockSnapshot({
      totalMcapUsd: 1e9, activeDepegCount, resolvedDepegCount: null,
      depegSignalKeys: { active: null, resolved: null }, degradedSources: ["active-depegs-query"], topDepegs: [],
    }, [{ stablecoinId: "usdc-circle", symbol: "USDC", direction: "below", peakDeviationBps: -200, startedAt: 1, endedAt: null }]);
    render(<DigestSnapshot date="2026-10-10" />);
    expect(screen.getByText("Active depeg count unavailable for this edition")).toBeTruthy();
    expect(screen.getByText("Episodes active at any point this day")).toBeTruthy();
    expect(screen.queryByText("No active depegs at publication")).toBeNull();
    expect(screen.queryByText(/active depegs? at publication/)).toBeNull();
  });

  it("publishes full daily count and qualified subtotal rather than capped sample statistics", () => {
    mockSnapshot({ totalMcapUsd: 100e9 }, [], {
      blacklistEvents: Array.from({ length: 50 }, (_, i) => ({ stablecoin: "USDC", chainName: "Ethereum", eventType: "blacklist", address: `address-${i}`, amountNative: null, amountUsdAtEvent: i === 0 ? null : 10, amountStatus: "resolved", timestamp: i })),
      blacklistSummary: { totalEvents: 52, knownAmountUsd: 500, valuedEvents: 50, unavailableAmountEvents: 2 },
    });
    render(<DigestSnapshot date="2026-09-01" />);
    expect(screen.getByText(/events on this day/).textContent).toContain("52");
    expect(screen.getByText(/known subtotal/).textContent).toContain("$500");
    expect(screen.getByText(/known subtotal/).textContent).toContain("2 unvalued");
    expect(screen.getByText("Showing latest 5 of 52 events")).toBeTruthy();
    expect(screen.queryByText(/totaling/)).toBeNull();
  });
});

describe("DigestSnapshot safety map", () => {
  const seedMap = (safetyMap: unknown) =>
    mockSnapshot({ totalMcapUsd: 100e9, mcap7dDelta: 0, activeDepegCount: 0, topDepegs: [], safetyMap }, [], { date: "2026-08-30" });

  it("renders the stored dated poster, deterministic tally, and unavailable fallback on image error", () => {
    seedMap(completeSafetyMap);
    render(<DigestSnapshot date="2026-08-30" />);
    const image = screen.getByAltText(/Safety Score Map for August 30, 2026/i);
    expect(image.getAttribute("src")).toContain("date=2026-08-30");
    expect(image.getAttribute("src")).not.toContain("latest");
    const mapRegion = screen.getByRole("region", { name: "The dated market census behind this edition" });
    expect(mapRegion.textContent).toContain("Graded supply: $100.0B across 10 coins (incl. tracked variants)");
    expect(mapRegion.textContent).toContain("A tier: 2 coins · 70.0%");
    expect(mapRegion.textContent).toContain("C/D/F tiers: 6 coins · 15.0%");
    fireEvent.error(image);
    expect(screen.getByText("The map is not available right now")).toBeTruthy();
    expect(screen.queryByText(/Graded supply:/)).toBeNull();
  });

  it("fails closed when the stored map is incomplete", () => {
    seedMap({ ...completeSafetyMap, imageUrl: "https://pharos.watch/safety-scores/map.png" });
    render(<DigestSnapshot date="2026-08-30" />);
    expect(screen.queryByText("The dated market census behind this edition")).toBeNull();
    expect(screen.queryByText(/Graded supply:/)).toBeNull();
  });
});

describe("DigestSnapshot retention", () => {
  const retained = { date: "2026-09-01", inputData: { totalMcapUsd: 0, supplyCoverage: { complete: true, observedCount: 2, unavailableCount: 0 }, activeDepegCount: null }, prevInputData: null, depegEvents: [], blacklistEvents: [] };

  it("keeps the retained dated snapshot through a failed refetch and recovery, and stays unavailable initially", () => {
    useDigestSnapshotMock.mockReturnValue({ data: retained, isLoading: false, isError: false });
    const { rerender } = render(<DigestSnapshot date="2026-09-01" />);
    const before = screen.getByText("Market Snapshot").closest("h3")!.parentElement!.textContent;
    expect(before).toContain("$0");
    expect(before).toContain("2/2 coins observed");
    useDigestSnapshotMock.mockReturnValue({ data: retained, isLoading: false, isError: true });
    rerender(<DigestSnapshot date="2026-09-01" />);
    expect(screen.queryByText("Digest context is unavailable for this archive entry.")).toBeNull();
    expect(screen.getByText("Market Snapshot").closest("h3")!.parentElement!.textContent).toBe(before);
    useDigestSnapshotMock.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    rerender(<DigestSnapshot date="2026-09-01" />);
    expect(screen.getByText("Digest context is unavailable for this archive entry.")).toBeTruthy();
    expect(screen.queryByText("Market Snapshot")).toBeNull();
  });
});
