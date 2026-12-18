// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { buildCoverageFeatureSummary, buildCoverageRow, COVERAGE_FEATURES } from "@/lib/coverage";
import type { CoverageFeatureSummary, CoverageStatus } from "@/lib/coverage";
import { CoverageFeatureSnapshotRow } from "@/components/coverage/coverage-feature-snapshot";
import { CoverageFeatureSnapshotCard } from "@/components/coverage/coverage-page-sections";
import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import { coverageLensFeatures } from "@/lib/coverage-features";
import { CoverageBadge } from "@/components/coverage/coverage-badge";

describe("CoverageFeatureSnapshotRow", () => {
  it("renders a pipeline gap as unavailable, never NR or an ordinary missing safety row", () => {
    const row = buildCoverageRow({
      coin: makeStablecoinMeta(), marketCapUsd: 100, hasPegCoverage: true,
      safetyScore: null, safetyRatingStatus: "pipeline-gap",
      safetyReasonCodes: ["single-pillar-pipeline-gap"],
      dexCoverageClass: null, hasYieldCoverage: false, flowCoverageStatus: null,
    });
    const feature = COVERAGE_FEATURES.find((entry) => entry.key === "safety")!;
    const { container } = render(<CoverageFeatureSnapshotRow summary={buildCoverageFeatureSummary(feature, [row])} />);
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("Safety Score coverage: data n/a 1");
    expect(container.textContent).toContain("n/a 1");
    expect(container.textContent).toContain("/0");
    expect(container.textContent).not.toMatch(/NR|Not rated|not covered/);
  });

  it("excludes intentionally ungraded tokenized funds from the Safety denominator and stacked bar", () => {
    const rated = buildCoverageRow({
      coin: makeStablecoinMeta({ id: "usdc-circle" }), marketCapUsd: 200, hasPegCoverage: true,
      safetyScore: 85, safetyRatingStatus: "rated", dexCoverageClass: null, hasYieldCoverage: false, flowCoverageStatus: null,
    });
    const fund = buildCoverageRow({
      coin: { ...makeStablecoinMeta({ id: "buidl-blackrock" }), listingClass: "tokenized-fund" },
      marketCapUsd: 800, hasPegCoverage: true, safetyScore: null, safetyRatingStatus: "not-rated",
      safetyReasonCodes: ["tokenized-fund-not-graded"], dexCoverageClass: null, hasYieldCoverage: false, flowCoverageStatus: null,
    });
    const feature = COVERAGE_FEATURES.find((entry) => entry.key === "safety")!;
    const summary = buildCoverageFeatureSummary(feature, [rated, fund]);
    const { container } = render(<CoverageFeatureSnapshotRow summary={summary} />);
    expect(summary).toMatchObject({ availableCount: 1, totalCount: 1, coveragePct: 100 });
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("Safety Score coverage: rated 1");
    expect(container.textContent).toContain("1/1");
    expect(container.textContent).not.toContain("not covered");
  });

  it("uses only mint-authority route buckets for stacked-bar semantics", () => {
    const summary: CoverageFeatureSummary = {
      feature: COVERAGE_FEATURES.find((feature) => feature.key === "mintAuthority")!,
      availableCount: 1,
      totalCount: 2,
      coveragePct: 50,
      coverageUnavailable: false,
      coveredMcapUsd: 800,
      marketCapObservedCount: 2,
      marketCapComplete: true,
      mcapSharePct: 80,
      countLabel: "Reviewed authority",
      coverageLabel: "50% with reviewed mint authority",
      shareLabel: "Reviewed mint-authority market-cap reach",
      breakdown: [
        { key: "issuer-or-backend-mint", label: "issuer/backend", count: 1 },
        { key: "unknown", label: "unknown", count: 1 },
        { key: "score-concentrated", label: "Concentrated", count: 1 },
        { key: "score-nr", label: "NR", count: 1 },
      ],
      denominatorBreakdown: [
        { key: "issuer-or-backend-mint", label: "issuer/backend", count: 1 },
        { key: "unknown", label: "unknown", count: 1 },
        { key: "score-concentrated", label: "Concentrated", count: 1 },
        { key: "score-nr", label: "NR", count: 1 },
      ],
    };

    render(<CoverageFeatureSnapshotRow summary={summary} />);

    const bar = screen.getByRole("img", {
      name: "Mint Authority coverage: issuer/backend 1, unknown 1",
    });

    expect(bar).toBeTruthy();
    expect(bar.querySelectorAll("[title]")).toHaveLength(2);
    expect(bar.getAttribute("aria-label")).not.toContain("Concentrated");
    expect(bar.getAttribute("aria-label")).not.toContain("NR");
  });

  it("stacks legacy DEX rows in their own bucket and counts only true gaps as not covered", () => {
    const summary: CoverageFeatureSummary = {
      feature: COVERAGE_FEATURES.find((feature) => feature.key === "dex")!,
      availableCount: 3,
      totalCount: 4,
      coveragePct: 75,
      coverageUnavailable: false,
      coveredMcapUsd: 0,
      marketCapObservedCount: 4,
      marketCapComplete: true,
      mcapSharePct: null,
      countLabel: "Coin count",
      coverageLabel: "75% of active coins",
      shareLabel: "Active market-cap reach",
      breakdown: [
        { key: "primary", label: "primary", count: 2 },
        { key: "legacy", label: "legacy", count: 1 },
        { key: "data-unavailable", label: "data n/a", count: 1 },
      ],
      denominatorBreakdown: [
        { key: "primary", label: "primary", count: 2 },
        { key: "legacy", label: "legacy", count: 1 },
      ],
    };

    render(<CoverageFeatureSnapshotRow summary={summary} />);

    const label = screen.getByRole("img").getAttribute("aria-label") ?? "";
    expect(label).toContain("primary 2");
    expect(label).toContain("legacy 1");
    expect(label).toContain("data n/a 1");
    // One unobserved row is the only true gap; the n/a row must not inflate it.
    expect(label).toContain("not covered 1");
  });

  it("renders Data n/a instead of 0% when the whole feature is unavailable", () => {
    const summary: CoverageFeatureSummary = {
      feature: COVERAGE_FEATURES.find((feature) => feature.key === "yield")!,
      availableCount: 0,
      totalCount: 0,
      coveragePct: null,
      coverageUnavailable: true,
      coveredMcapUsd: 0,
      marketCapObservedCount: 0,
      marketCapComplete: true,
      mcapSharePct: null,
      countLabel: "Coin count",
      coverageLabel: "Data n/a",
      shareLabel: "Active market-cap reach",
      breakdown: [{ key: "data-unavailable", label: "data n/a", count: 3 }],
      denominatorBreakdown: [],
    };

    render(<CoverageFeatureSnapshotRow summary={summary} />);

    expect(screen.getAllByText("Data n/a").length).toBeGreaterThan(0);
    expect(screen.queryByText("0%")).toBeNull();
  });

  it("reconciles the price depth bar with the narrowed denominator", () => {
    const base = {
      coin: makeStablecoinMeta(), marketCapUsd: 100, hasPegCoverage: true,
      safetyScore: null, safetyRatingStatus: "not-rated" as const, dexCoverageClass: null,
      hasYieldCoverage: false, flowCoverageStatus: null,
    };
    const navFlags = { ...makeStablecoinMeta().flags, navToken: true };
    const feature = COVERAGE_FEATURES.find((entry) => entry.key === "price")!;
    const summary = buildCoverageFeatureSummary(feature, [
      buildCoverageRow({ ...base, consensusSources: ["a", "b", "c"] }),
      buildCoverageRow({ ...base, coin: makeStablecoinMeta({ id: "unknown-depth" }) }),
      buildCoverageRow({
        ...base,
        coin: makeStablecoinMeta({ id: "nav-only", flags: navFlags }),
        hasPegCoverage: false,
      }),
      buildCoverageRow({ ...base, coin: makeStablecoinMeta({ id: "unpriced" }), currentPriceUnavailable: true }),
    ]);
    const { container } = render(<CoverageFeatureSnapshotRow summary={summary} />);

    const bar = screen.getByRole("img");
    // The denominator admits the known-depth tracked row and the uncovered row;
    // price-only and unknown-depth rows stay outside it.
    expect(summary.totalCount).toBe(2);
    expect(bar.getAttribute("aria-label")).toContain("not covered 1");
    expect(bar.getAttribute("aria-label")).not.toContain("price-only");
    expect(container.textContent).not.toContain("tracked 2");
  });

  it("qualifies the price cap share when the denominator excludes active rows", () => {
    const base = {
      coin: makeStablecoinMeta(), marketCapUsd: 100, hasPegCoverage: true,
      safetyScore: null, safetyRatingStatus: "not-rated" as const, dexCoverageClass: null,
      hasYieldCoverage: false, flowCoverageStatus: null,
    };
    const feature = COVERAGE_FEATURES.find((entry) => entry.key === "price")!;
    const summary = buildCoverageFeatureSummary(feature, [
      buildCoverageRow({ ...base, consensusSources: ["a", "b", "c"] }),
      buildCoverageRow({
        ...base,
        coin: makeStablecoinMeta({
          id: "nav-only",
          flags: { ...makeStablecoinMeta().flags, navToken: true },
        }),
        marketCapUsd: 900,
        hasPegCoverage: false,
      }),
    ]);
    render(<CoverageFeatureSnapshotRow summary={summary} />);

    expect(screen.getByText("of known cap")).toBeTruthy();
  });

  it("renders an empty price denominator as n/a rather than a data outage", () => {
    const feature = COVERAGE_FEATURES.find((entry) => entry.key === "price")!;
    const summary = buildCoverageFeatureSummary(feature, [
      buildCoverageRow({
        coin: makeStablecoinMeta({
          id: "nav-only",
          flags: { ...makeStablecoinMeta().flags, navToken: true },
        }),
        marketCapUsd: 100,
        hasPegCoverage: false,
        safetyScore: null,
        safetyRatingStatus: "not-rated",
        dexCoverageClass: null,
        hasYieldCoverage: false,
        flowCoverageStatus: null,
      }),
    ]);
    expect(summary.coveragePct).toBeNull();
    expect(summary.coverageUnavailable).toBe(false);
    const { container } = render(<CoverageFeatureSnapshotRow summary={summary} />);

    expect(container.textContent).not.toContain("Data n/a");
  });

  it("labels observed-only snapshot ratios as known cap", () => {
    const feature = COVERAGE_FEATURES.find((entry) => entry.key === "yield")!;
    const base = buildCoverageRow({
      coin: makeStablecoinMeta(), marketCapUsd: 100, hasPegCoverage: true,
      safetyScore: null, safetyRatingStatus: "not-rated", dexCoverageClass: null, hasYieldCoverage: true, flowCoverageStatus: null,
    });
    const summary = buildCoverageFeatureSummary(feature, [
      base, { ...base, id: "unknown", marketCapAvailable: false },
    ]);
    render(<CoverageFeatureSnapshotRow summary={summary} />);
    expect(screen.getByText("of known cap")).toBeTruthy();
  });

  it("renders a report-cards outage as a data n/a reserve segment, not a coverage gap", () => {
    const base = {
      coin: makeStablecoinMeta(), marketCapUsd: 100, hasPegCoverage: true,
      safetyScore: null, safetyRatingStatus: "not-rated" as const, dexCoverageClass: null,
      hasYieldCoverage: false, flowCoverageStatus: null, dataAvailability: { reserves: false },
    };
    const feature = COVERAGE_FEATURES.find((entry) => entry.key === "reserves")!;
    const summary = buildCoverageFeatureSummary(feature, [
      buildCoverageRow({ ...base }),
      buildCoverageRow({ ...base, coin: makeStablecoinMeta({ id: "second" }) }),
    ]);
    const reader = buildCoverageFeatureSummary(coverageLensFeatures(undefined)[0], [buildCoverageRow(base)]);
    const { container } = render(<CoverageFeatureSnapshotRow summary={summary} lenses={[reader]} />);
    expect(container.textContent).toContain("Reserve reader reach n/a");
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("Reserve view coverage: data n/a 2");
    expect(container.textContent).toContain("of known cap");
    expect(container.textContent).not.toContain("not covered");
  });

  it("renders cap skew unavailable without naming a feature when no share is observed", () => {
    render(<CoverageFeatureSnapshotCard
      featureSummaries={[]}
      sourceDepthProgress={{
        totalCount: 0, atTargetCount: 0, exactTwoCount: 0, belowTargetCount: 0,
        marketCapComplete: false, atTargetPct: null, atTargetMcapPct: null, exactTwoMcapPct: null,
      }}
      widestFeature={null} narrowestFeature={null} mostConcentratedFeature={null}
    />);
    const tile = screen.getByText("Cap skew").parentElement!;
    expect(tile.textContent).toMatch(/n\/a/);
    expect(tile.textContent).not.toContain("Price");
  });

  it("renders narrow gap segments with crisp semantic foreground contrast and no mid-word truncation", () => {
    const summary: CoverageFeatureSummary = {
      feature: COVERAGE_FEATURES.find((feature) => feature.key === "dex")!,
      availableCount: 162,
      totalCount: 185,
      coveragePct: 88,
      coverageUnavailable: false,
      coveredMcapUsd: 900,
      marketCapObservedCount: 185,
      marketCapComplete: true,
      mcapSharePct: 90,
      countLabel: "Coin count",
      coverageLabel: "88% of active coins",
      shareLabel: "Active market-cap reach",
      breakdown: [
        { key: "primary", label: "primary", count: 162 },
      ],
      denominatorBreakdown: [{ key: "primary", label: "primary", count: 162 }],
    };

    render(<CoverageFeatureSnapshotRow summary={summary} />);

    const gapSegment = screen.getByTitle("not covered: 23");
    expect(gapSegment.className).toContain("bg-muted");
    expect(gapSegment.className).toContain("text-foreground");
    expect(gapSegment.className).not.toContain("text-white");
    // At ~12.4% width, full "not covered 23" would clip to "not cover..."; compact "gap 23" fits cleanly.
    expect(gapSegment.textContent).toBe("gap 23");
  });

  it("exposes an accessible legend disclosure when narrow slices hide inline labels and wires row filter actions", () => {
    const onFilterFeature = vi.fn();
    const summary: CoverageFeatureSummary = {
      feature: COVERAGE_FEATURES.find((feature) => feature.key === "reserves")!,
      availableCount: 150,
      totalCount: 185,
      coveragePct: 81,
      coverageUnavailable: false,
      coveredMcapUsd: 900,
      marketCapObservedCount: 185,
      marketCapComplete: true,
      mcapSharePct: 92,
      countLabel: "Score-grade live",
      coverageLabel: "81% with score-grade live reserves",
      shareLabel: "Score-grade live reserve market-cap reach",
      breakdown: [
        { key: "live", label: "score-grade", count: 150 },
        { key: "checking", label: "checking", count: 2 },
        { key: "data-unavailable", label: "data n/a", count: 3 },
      ],
      denominatorBreakdown: [
        { key: "live", label: "score-grade", count: 150 },
        { key: "checking", label: "checking", count: 2 },
      ],
    };

    const { container } = render(
      <CoverageFeatureSnapshotRow summary={summary} onFilterFeature={onFilterFeature} />,
    );

    expect(container.querySelectorAll(".pharos-chart-legend-chip").length).toBe(4);
    expect(container.textContent).toContain("Breakdown");
    expect(container.textContent).toContain("checking");
    expect(container.textContent).toContain("data n/a");

    fireEvent.click(
      screen.getByRole("button", { name: "Score-grade: filter matrix to coins with score-grade live reserves" }),
    );
    expect(onFilterFeature).toHaveBeenCalledWith("live-reserves");
  });
});

function status(overrides: Partial<CoverageStatus> = {}): CoverageStatus {
  return {
    kind: "tracked",
    label: "Tracked",
    spokenLabel: "Tracked coverage",
    tone: "emerald",
    available: true,
    sortRank: 2,
    detail: "Coverage is available.",
    ...overrides,
  };
}

describe("CoverageBadge", () => {
  it("uses source count and pricing source names in content and accessible labels", () => {
    const { container } = render(
      <CoverageBadge
        status={status({
          label: "3+ src",
          spokenLabel: "Price covered by at least three sources",
          detail: "Three independent price sources are available.",
          sourceCount: 3,
          sourceNames: ["coingecko"],
          priceConfidence: "high",
        })}
      />,
    );

    const badge = screen.getByLabelText(
      "Price covered by at least three sources (3 sources). High confidence — CoinGecko",
    );
    expect(badge.getAttribute("title")).toBe("High confidence — CoinGecko");
    expect(container.textContent).toContain("3+ src");
    expect(container.textContent).toContain("(3 sources)");
  });

  it("preserves state-specific labels for unavailable redemption states", () => {
    const { rerender } = render(
      <CoverageBadge
        status={status({
          kind: "data-unavailable",
          label: "Data n/a",
          spokenLabel: "Data unavailable",
          tone: "slate",
          available: false,
          detail: "Redemption backstop data is unavailable.",
        })}
      />,
    );

    expect(screen.getByLabelText("Data unavailable. Redemption backstop data is unavailable.")).toBeTruthy();

    rerender(
      <CoverageBadge
        status={status({
          kind: "impaired",
          label: "Impaired",
          spokenLabel: "Impaired route",
          tone: "amber",
          available: false,
          detail: "Current market evidence contradicts strong redemption coverage.",
        })}
      />,
    );

    expect(
      screen.getByLabelText("Impaired route. Current market evidence contradicts strong redemption coverage."),
    ).toBeTruthy();
  });

  it("renders routine absent slate cells quietly in compact mode while keeping hatched dashed pills for unavailable/checking", () => {
    const { rerender } = render(
      <CoverageBadge
        compact
        status={status({
          kind: "none",
          label: "Not Covered",
          spokenLabel: "Not covered",
          tone: "slate",
          available: false,
          detail: "No route configured.",
        })}
      />,
    );

    const quiet = screen.getByLabelText("Not covered. No route configured.");
    expect(quiet.getAttribute("title")).toBe("No route configured.");
    expect(quiet.className).toContain("text-muted-foreground");
    expect(quiet.className).not.toContain("text-muted-foreground/75");
    expect(quiet.className).not.toContain("border-dashed");
    expect(quiet.className).not.toContain("rounded-sm");

    rerender(
      <CoverageBadge
        compact
        status={status({
          kind: "data-unavailable",
          label: "Data n/a",
          spokenLabel: "Data unavailable",
          tone: "amber",
          available: false,
          detail: "Feed offline.",
        })}
      />,
    );

    const unavailable = screen.getByLabelText("Data unavailable. Feed offline.");
    expect(unavailable.className).toContain("border-dashed");
    expect(unavailable.className).toContain("rounded-sm");

    rerender(
      <CoverageBadge
        compact
        status={status({
          kind: "checking",
          label: "Checking",
          spokenLabel: "Checking live reserve sync",
          tone: "amber",
          available: false,
          detail: "Live reserve sync is checking.",
        })}
      />,
    );

    const checking = screen.getByLabelText("Checking live reserve sync. Live reserve sync is checking.");
    expect(checking.className).toContain("border-dashed");
    expect(checking.className).toContain("rounded-sm");
  });

  it("uses a distinct diamond glyph for rose badges so rose and slate differ without color", () => {
    const { container } = render(
      <CoverageBadge
        compact
        status={status({
          kind: "missing",
          label: "Missing",
          spokenLabel: "Missing",
          tone: "rose",
          available: false,
          detail: "No observed price.",
        })}
      />,
    );

    const badge = screen.getByLabelText("Missing. No observed price.");
    expect(badge.className).toContain("rounded-sm");
    expect(badge.className).toContain("min-w-[3.75rem]");
    expect(container.textContent).toContain("\u25C6");
    expect(container.textContent).not.toContain("\u2212");
  });
});
