// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LiquidityHealthSchema, type ReserveDriftEntry } from "@shared/types/status/yield-liquidity";
import { makeReserveComposition } from "@shared/types/__tests__/status.test-support";
import { makeHealthyStatusResponse } from "@/test-utils/status-fixtures";
import { CircuitBreakerTable } from "../circuit-breaker-table";
import { MetadataIntegrityCard } from "../metadata-integrity-card";
import { ScoreImpactPanel } from "../score-impact-panel";
import { SystemDiagnostics } from "../system-diagnostics";
import type { StatusResponse } from "@shared/types/status";
import { ReserveSyncHealthCard } from "../reserve-sync-health";
import { getPriceSourceHealthMissingCounts } from "@shared/lib/pricing-sources";
import { PriceSourceHealthSchema } from "@shared/types/pricing-source-health";
import { PriceSourceHealthCard } from "@/components/status/price-source-health";
import { buildPipelineModeSummaries } from "@/lib/pipeline-workspace-model";
import { LiquidityHealthCard } from "@/components/status/liquidity-health";
import { CacheFreshnessTable } from "../cache-freshness-table";
import type { CacheStatus } from "@shared/types/status/core";
import type { EndpointProbeResult } from "@shared/types/status/public-health";
import { EndpointHealthGrid } from "../endpoint-health-grid";
import { ENDPOINT_GROUPS } from "@/hooks/use-endpoint-probes";

describe("CircuitBreakerTable", () => {
  it("does not treat a failed circuit read as an empty registered set", () => {
    render(<CircuitBreakerTable circuits={null} unavailableReason="circuits-read-failed" />);
    expect(screen.getByText("Circuit breaker evidence unavailable (circuits-read-failed).")).toBeTruthy();
    expect(screen.queryByText("No circuit breakers registered")).toBeNull();
  });
});

describe("ScoreImpactPanel", () => {
  it("keeps missing reserve evidence unknown rather than clean or zero", () => {
    const { container } = render(
      <ScoreImpactPanel
        reserveComposition={makeReserveComposition({ status: "unavailable" })}
      />,
    );
    expect(screen.getByText("unavailable")).toBeTruthy();
    expect(screen.queryByText("clean")).toBeNull();
    expect(container.textContent).not.toContain("0.0%");
    expect(screen.getAllByText("Unknown")).toHaveLength(4);
  });
});

describe("MetadataIntegrityCard", () => {
  function makeWarning(index: number): ReserveDriftEntry {
    return {
      coinId: `warning-${index}`,
      liveCollateralScore: 50,
      curatedCollateralScore: 75,
      delta: 25,
    };
  }

  it("discloses the full warning count while initially showing six rows", async () => {
    const warnings = Array.from({ length: 8 }, (_, index) => makeWarning(index + 1));

    render(<MetadataIntegrityCard reserveDrift={warnings} />);

    expect(screen.getByText("8 warnings (6 shown)")).toBeTruthy();
    expect(screen.getByText("warning-6")).toBeTruthy();
    expect(screen.queryByText("warning-7")).toBeNull();

    fireEvent.click(screen.getByText("Show remaining 2 warnings"));

    expect(await screen.findByText("warning-7")).toBeTruthy();
    expect(screen.getByText("warning-8")).toBeTruthy();
  });

  it("distinguishes a clean empty watchlist from an unavailable or failed read", () => {
    const { rerender } = render(<MetadataIntegrityCard reserveDrift={[]} />);
    expect(screen.getByText(/No reserve-score drift above/)).toBeTruthy();
    rerender(<MetadataIntegrityCard reserveDrift={undefined} />);
    expect(screen.getByText(/no zero count is inferred/)).toBeTruthy();
    rerender(<MetadataIntegrityCard reserveDrift={undefined} reserveDriftError={{ code: "reserve_drift_computation_failed", message: "Unavailable" }} />);
    expect(screen.getByText(/Reserve drift loader failed/)).toBeTruthy();
  });
});

describe("SystemDiagnostics discrepancy evidence", () => {
  it("renders unreadable status authority as an unavailable comparison", () => {
    const status = makeHealthyStatusResponse();
    render(<SystemDiagnostics state={status.state} staleness={status.staleness} probe={status.probe}
      discrepancy={{ ...status.discrepancy, statusSeverity: null, severityDelta: null, discrepancyReason: "status-unreadable" }}
      nowSeconds={status.timestamp} />);
    expect(screen.getByText("reason: status authority unreadable")).toBeTruthy();
    expect(screen.getByText(/delta unavailable/)).toBeTruthy();
    expect(screen.queryByText("none")).toBeNull();
  });
  it.each([null, 0, 3])("renders the actual nullable streak (%s)", (streak) => {
    const status = makeHealthyStatusResponse();
    render(<SystemDiagnostics
      state={status.state}
      staleness={status.staleness}
      probe={status.probe}
      discrepancy={{ ...status.discrepancy, consecutiveDivergent: streak }}
      nowSeconds={status.timestamp}
    />);
    expect(screen.getByText(`streak: ${streak ?? "unavailable"}`)).toBeTruthy();
    if (streak == null) expect(screen.queryByText("streak: 0")).toBeNull();
  });
});

function makeReserveHealth(
  overrides: Partial<Exclude<StatusResponse["reserveComposition"], { status: "unavailable" }>> = {},
): Exclude<StatusResponse["reserveComposition"], { status: "unavailable" }> {
  return makeReserveComposition({
    status: "healthy",
    configuredCoins: 100,
    freshCoins: 100,
    freshCoverageRatio: 1,
    authoritativeFreshCoverageRatio: 1,
    lastSuccessAt: 1_712_600_000,
    oldestFreshAgeSec: 600,
    independentFreshEligible: 90,
    staticValidatedFresh: 10,
    ...overrides,
  });
}

describe("ReserveSyncHealthCard", () => {
  it("does not turn a failed read into zero coverage or healthy sync", () => {
    const { container } = render(
      <ReserveSyncHealthCard health={makeReserveComposition({ status: "unavailable" })} nowSeconds={1_712_600_120} />,
    );
    expect(screen.getByText("Unavailable")).toBeTruthy();
    expect(container.textContent).not.toContain("0.0%");
    expect(screen.queryByText("healthy")).toBeNull();
    expect(screen.queryByText("Configured")).toBeNull();
  });

  it("explains conservative report-card inputs when reserve evidence is degraded", () => {
    render(
      <ReserveSyncHealthCard
        health={makeReserveHealth({
          status: "degraded",
          freshCoins: 74,
          degradedCoins: 71,
          healthDegradedCoins: 3,
          deferredCoins: 48,
          freshCoverageRatio: 0.7365,
          authoritativeFreshCoverageRatio: 0.7329,
          nextCursorStablecoinId: "a7a5-old-vector",
          runBudgetTruncated: true,
          deferredAt: 1_712_600_000,
          persistentlyStaleIndependentCoins: [{ stablecoinId: "usdo-openeden", ageSec: 1_300_000 }],
        })}
        nowSeconds={1_712_600_120}
      />,
    );

    expect(screen.getByText("Report-card inputs are conservative")).toBeTruthy();
    expect(screen.getByText("Degraded").parentElement?.textContent).toBe("Degraded3");
    expect(screen.getByText(/Safety scoring only trusts score-grade reserve evidence/)).toBeTruthy();
    expect(screen.getByText("73.7% fresh")).toBeTruthy();
    expect(screen.getByText("73.3% score-grade")).toBeTruthy();
    expect(screen.getByText("resume a7a5-old-vector")).toBeTruthy();
    expect(screen.getByText(/Queue pressure:/).textContent).toContain("run budget truncated");
  });

  it("does not flag conservative inputs for a healthy lane at live 73.7% score-grade coverage", () => {
    // Live 2026-09-22 payload: reserveComposition.status healthy,
    // authoritativeFreshCoverageRatio 0.7374 (>= 0.5 documented floor),
    // no deferred tail, no truncation, no uncertain writes. The banner must
    // match the triage notice and Score impact monitor: no hold.
    const { container } = render(
      <ReserveSyncHealthCard
        health={makeReserveHealth({
          freshCoins: 74,
          degradedCoins: 39,
          errorCoins: 7,
          freshCoverageRatio: 0.7374,
          authoritativeFreshCoverageRatio: 0.7374,
        })}
        nowSeconds={1_712_600_120}
      />,
    );

    expect(screen.queryByText("Report-card inputs are conservative")).toBeNull();
    expect(container.textContent).toContain("73.7% fresh, 73.7% authoritative");
  });

  it("does not label all-cohort counters as part of a fresh-evidence partition", () => {
    render(
      <ReserveSyncHealthCard
        health={makeReserveHealth({
          freshCoins: 250,
          independentFreshUnverified: 8,
          staticValidatedFresh: 60,
          weakProbeFresh: 42,
          independentFreshEligible: 140,
          writeTimeoutUncertain: 1,
        })}
        nowSeconds={1_712_600_120}
      />,
    );

    expect(screen.getByText("Snapshot evidence mix")).toBeTruthy();
    expect(screen.queryByText("Fresh Evidence Mix")).toBeNull();
    expect(screen.getByText("Write-timeout uncertain")).toBeTruthy();
  });

  it("shows the by-design degraded count and keeps pre-split rows unavailable", () => {
    const { container } = render(
      <ReserveSyncHealthCard
        health={makeReserveHealth({
          adapterReliabilityAvailability: { status: "available", computedAt: 1_712_590_000 },
          adapterReliability: [
            { adapterKey: "chainlink-nav", attempts: 10, ok: 4, degraded: 6, degradedByDesign: 5, error: 0, skipped: 0, successRate: 0.9 },
            { adapterKey: "legacy-row", attempts: 2, ok: 2, degraded: 0, error: 0, skipped: 0, successRate: 1 },
          ],
        })}
        nowSeconds={1_712_600_120}
      />,
    );
    const rows = Array.from(container.querySelectorAll("table[aria-label='30-day adapter reliability'] tbody tr"));
    expect(screen.getByText("By design")).toBeTruthy();
    expect(screen.getByText("Computed:").querySelector("time")?.dateTime).toBe("2024-04-08T15:26:40.000Z");
    expect(rows[0]?.textContent).toContain("90.0%");
    expect(Array.from(rows[0]!.querySelectorAll("td")).map((cell) => cell.textContent)[4]).toBe("5");
    expect(Array.from(rows[1]!.querySelectorAll("td")).map((cell) => cell.textContent)[4]).toBe("—");
  });
  it.each([
    [{ adapterReliabilityAvailability: { status: "unavailable", reason: "reserve_adapter_reliability_query_failed" } }, "reserve_adapter_reliability_query_failed"],
    [{ adapterReliabilityAvailability: { status: "available" } }, "No attempts in 30 days"],
    [{ configuredCoins: 0, freshCoins: 0, adapterReliabilityAvailability: { status: "available" } }, "No configured adapters"],
    [{}, "History unknown (legacy payload)"],
  ] as const)("names the adapter reliability state before reading empty rows (%#)", (overrides, expected) => {
    const { container } = render(
      <ReserveSyncHealthCard health={makeReserveHealth({ adapterReliability: [], ...overrides })} nowSeconds={1_712_600_120} />,
    );
    expect(screen.getByText("30-day Adapter Reliability")).toBeTruthy();
    expect(screen.getByText(expected)).toBeTruthy();
    expect(container.querySelector("table[aria-label='30-day adapter reliability']")).toBeNull();
  });

  it("keeps failed reliability reads unknown even with retained rows or no configured adapters", () => {
    const { container } = render(
      <ReserveSyncHealthCard
        health={makeReserveHealth({
          configuredCoins: 0,
          freshCoins: 0,
          adapterReliabilityAvailability: { status: "unavailable", reason: "reserve_adapter_reliability_query_failed" },
          adapterReliability: [{ adapterKey: "retained", attempts: 12, ok: 12, degraded: 0, error: 0, skipped: 0, successRate: 1 }],
        })}
        nowSeconds={1_712_600_120}
      />,
    );
    const reliability = screen.getByText("30-day Adapter Reliability").parentElement!;
    expect(screen.getByText("Unavailable · counts unknown")).toBeTruthy();
    expect(screen.getByText("reserve_adapter_reliability_query_failed")).toBeTruthy();
    expect(reliability.querySelector("p")).toBeNull();
    expect(screen.queryByText("No configured adapters")).toBeNull();
    expect(container.querySelector("table[aria-label='30-day adapter reliability']")).toBeNull();
  });
});

const legacy = {
  totalAssets: 567, lastSync: 100,
  confidenceDistribution: { high: 115, "single-source": 325, low: 20, fallback: 1 },
  sourceDistribution: { missing: 106 },
};

const liveShape = {
  totalAssets: 570, lastSync: 100,
  confidenceDistribution: { high: 116, "single-source": 335, low: 16, fallback: 7 },
  sourceDistribution: { missing: 96 },
  active: {
    totalAssets: 335,
    confidenceDistribution: { high: 115, "single-source": 187, low: 16, fallback: 7 },
    sourceDistribution: { missing: 10 },
    confidenceMarketCapUsd: { high: 312_472_000_000, "single-source": 11_096_000_000, low: 154_000_000, fallback: 2_000_000 },
    pricedMarketCapUsd: 323_724_000_000,
    supplyCoverage: { complete: true, observedCount: 335, unavailableCount: 0 },
  },
};

function renderCard(raw: unknown) {
  const health = PriceSourceHealthSchema.parse(raw);
  const view = render(<PriceSourceHealthCard health={health} nowSeconds={100} />);
  return { health, ...view };
}

it.each([[-5, 0, 7], [99, 7, 0], [3, 3, 4]])("bounds closure count %s by the remaining missing rows", (input, scheduledClosure, unacknowledged) => {
  expect(getPriceSourceHealthMissingCounts(9, 2, input)).toEqual({ acknowledged: 2, scheduledClosure, unacknowledged });
});

describe("price source health scope", () => {
  it("labels old payloads as cache-wide instead of claiming active scope", () => {
    renderCard(legacy);
    expect(screen.getByText(/567 cached assets/)).toBeTruthy();
    expect(screen.getByText("106")).toBeTruthy();
    expect(screen.getByText("20.3%")).toBeTruthy();
  });

  it("shows active missing prices while retaining all-cache counts", () => {
    renderCard({
      ...legacy,
      active: { totalAssets: 334, confidenceDistribution: { high: 111, "single-source": 186, low: 20, fallback: 1 }, sourceDistribution: { missing: 16 } },
    });
    expect(screen.getByText(/334 active assets/)).toBeTruthy();
    expect(screen.getByText("16")).toBeTruthy();
    expect(screen.getByText("4.8%")).toBeTruthy();
    expect(screen.getByText(/Full cache: 567 rows · 106 missing/)).toBeTruthy();
  });
});

describe("price confidence value coverage and missing splits", () => {
  it("displays value-weighted shares when corroborated prices cover complete supply", () => {
    renderCard(liveShape);
    expect(screen.getByText("115")).toBeTruthy();
    expect(screen.getByText("96.5% of value")).toBeTruthy();
    expect(screen.getByText("3.4% of value")).toBeTruthy();
  });

  it("withholds full-cohort value shares when priced supply coverage is partial", () => {
    renderCard({ ...liveShape, active: { ...liveShape.active, supplyCoverage: { complete: false, observedCount: 334, unavailableCount: 1 } } });
    expect(screen.queryByText(/% of value/)).toBeNull();
    expect(screen.getByText(/known priced-supply subtotal/).textContent).toContain("1 unavailable");
  });

  it("does not publish a zero-dollar exposure when no supply was observed", () => {
    renderCard({
      ...liveShape,
      active: {
        ...liveShape.active, pricedMarketCapUsd: 0,
        confidenceMarketCapUsd: { high: 0, "single-source": 0, low: 0, fallback: 0 },
        supplyCoverage: { complete: false, observedCount: 0, unavailableCount: 335 },
      },
    });
    expect(screen.getByText(/Priced supply unavailable/)).toBeTruthy();
    expect(screen.queryByText(/\$0/)).toBeNull();
  });

  it("keeps scheduled closures distinct from acknowledgements and drives Missing from unacknowledged gaps", () => {
    const { unmount } = renderCard({
      ...liveShape,
      active: { ...liveShape.active, sourceDistribution: { missing: 7 }, acknowledgedMissingCount: 2, scheduledClosureMissingCount: 5 },
    });
    const closedTile = within(screen.getByText("Missing").parentElement!);
    expect(closedTile.getByText("0")).toBeTruthy();
    expect(closedTile.getByText(/2 acknowledged · 5 market closed/)).toBeTruthy();
    unmount();

    renderCard({ ...liveShape, active: { ...liveShape.active, sourceDistribution: { missing: 9 }, acknowledgedMissingCount: 5 } });
    expect(within(screen.getByText("Missing").parentElement!).getByText("4")).toBeTruthy();
    expect(screen.getByText(/5 acknowledged/)).toBeTruthy();
  });
});

describe("Markets and Missing tile review parity", () => {
  it.each([
    ["all acknowledged", 4, 4, true, 0, "healthy", undefined],
    ["partially acknowledged", 4, 2, true, 2, "watch", undefined],
    ["expired review producer count", 4, 0, true, 4, "critical", undefined],
    ["legacy full-cache fallback", 4, undefined, false, 4, "critical", undefined],
    ["calendar closed", 5, 0, true, 0, "healthy", 5],
  ] as const)("uses unacknowledged counts for %s", (_label, missing, acknowledgedMissingCount, active, expectedCount, severity, scheduledClosureMissingCount) => {
    const dist = { totalAssets: 10, confidenceDistribution: { high: 6, "single-source": 0, low: 0, fallback: 0 }, sourceDistribution: { missing }, acknowledgedMissingCount, scheduledClosureMissingCount };
    const { health } = renderCard({ ...dist, lastSync: 100, ...(active ? { active: dist } : {}) });
    const cov = { primary: 10, mixed: 0, fallback: 0, legacy: 0, unobserved: 0 };
    const data = {
      ...makeHealthyStatusResponse(), priceSourceHealth: health,
      liquidityHealth: {
        lastRunStatus: "ok", currentCoverage: 10, previousCoverage: 10,
        currentGlobalTvl: 100, previousGlobalTvl: 100, currentTop10CoveredTvl: 100, previousTop10CoveredTvl: 100,
        currentTop10GuardTvl: 100, previousTop10GuardTvl: 100, failedSources: [],
        nearCoverageGuard: false, nearValueGuard: false, nearMajorCoverageGuard: false,
        currentCoverageClasses: cov, previousCoverageClasses: cov,
      },
      coingeckoPriceDiff: { checkedAt: 100, trackedWithGeckoId: 10, comparedCoins: 10, mismatchedCount: 0, thresholdPct: 5, rows: [] },
    };
    const tile = within(screen.getByText("Missing").parentElement!);
    expect(tile.getByText(String(expectedCount))).toBeTruthy();
    if ((acknowledgedMissingCount ?? 0) > 0) expect(tile.getByText(/acknowledged/)).toBeTruthy();
    expect(buildPipelineModeSummaries(data).find((mode) => mode.id === "markets")).toMatchObject({ issueCount: expectedCount, severity });
  });
});

const classes = { primary: 0, mixed: 0, fallback: 0, legacy: 0, unobserved: 0 };
const bootstrap = {
  lastRunStatus: "ok", currentCoverage: 1, previousCoverage: 0,
  currentGlobalTvl: 100, previousGlobalTvl: null,
  currentTop10CoveredTvl: 0, previousTop10CoveredTvl: 0,
  currentTop10GuardTvl: 0, previousTop10GuardTvl: 0,
  failedSources: [], nearCoverageGuard: false, nearValueGuard: false, nearMajorCoverageGuard: false,
  currentCoverageClasses: { ...classes, primary: 1 }, previousCoverageClasses: classes,
  baselineReadFailures: [],
};

describe("liquidity baseline presentation", () => {
  it("names the coverage-carrying run instead of claiming the newest run", () => {
    render(<LiquidityHealthCard health={LiquidityHealthSchema.parse(bootstrap)} />);

    expect(screen.getByText("Coverage run ok")).toBeTruthy();
    expect(screen.queryByText(/Last run/)).toBeNull();
  });

  it("renders failed prior evidence as unavailable instead of zero", () => {
    const health = LiquidityHealthSchema.parse({ ...bootstrap, lastRunStatus: "degraded",
      previousCoverage: null, previousCoverageClasses: null,
      currentTop10CoveredTvl: null, previousTop10CoveredTvl: null,
      currentTop10GuardTvl: null, previousTop10GuardTvl: null,
      baselineReadFailures: ["top-ten-read-failed", "coverage-classes-read-failed"],
    });
    render(<LiquidityHealthCard health={health} />);
    const previous = within(screen.getByText("Previous coverage mix").parentElement!);
    expect(previous.getByText("Unavailable")).toBeTruthy();
    expect(previous.queryByText("0")).toBeNull();
    expect(screen.getByText(/top-ten-read-failed/)).toBeTruthy();
    expect(screen.getAllByText("prev unavailable")).toHaveLength(3);
  });

  it("retains observed zero in a successful empty bootstrap", () => {
    render(<LiquidityHealthCard health={LiquidityHealthSchema.parse(bootstrap)} />);
    const previous = within(screen.getByText("Previous coverage mix").parentElement!);
    expect(previous.queryByText("Unavailable")).toBeNull();
    expect(previous.getAllByText("0")).toHaveLength(4);
    expect(screen.getByText("prev 0")).toBeTruthy();
    expect(screen.queryByText(/Baseline evidence unavailable/)).toBeNull();
  });
});

describe("CacheFreshnessTable", () => {
  it.each([
    [null, undefined, /input quality for the latest update could not be read, so it is unknown/i],
    [true, "safety-snapshot-coverage", /reported incomplete inputs.*safety-snapshot-coverage/i],
  ] as const)("keeps fresh data operational when input quality is %s and shows the notice", async (degraded, degradedReason, note) => {
    render(<CacheFreshnessTable caches={{ "fx-rates": {
      ageSeconds: 60, maxAge: 1_800, healthy: true, degraded, degradedReason,
    } }} />);

    expect(screen.queryByTestId("cache-freshness-unhealthy-table")).toBeNull();
    fireEvent.click(screen.getByText("1 healthy cache"));
    const table = await screen.findByTestId("cache-freshness-healthy-table");
    const row = within(table).getByText("fx-rates").closest("tr")!;
    expect(within(row).getByText("Operational")).toBeTruthy();
    expect(within(row).getByText(note)).toBeTruthy();
  });

  it("distinguishes producer cadence, endpoint target, and availability budget", async () => {
    const dexCache: CacheStatus = {
      ageSeconds: 7_200,
      maxAge: 43_200,
      healthy: true,
      producerJob: "sync-dex-liquidity",
      producerIntervalSec: 1_800,
      endpointMaxAge: 3_600,
      availabilityMaxAge: 43_200,
      endpointBudgetReason: "Endpoint warning target.",
      availabilityBudgetReason: "Availability budget.",
      upstreamProvider: "DefiLlama",
    };

    render(<CacheFreshnessTable caches={{ "dex-liquidity": dexCache }} />);

    expect(screen.getByText(/By default, each lane is Delayed past/i)).toBeTruthy();
    expect(screen.getByText(/that lane's Delayed multiple of that basis/i)).toBeTruthy();
    expect(screen.getByText("1 healthy cache").closest("summary")?.className).toContain("min-h-11");
    // Collapsed healthy detail is not mounted until the operator opens it.
    expect(screen.queryByTestId("cache-freshness-healthy-table")).toBeNull();
    fireEvent.click(screen.getByText("1 healthy cache"));
    const tableShell = await screen.findByTestId("cache-freshness-healthy-table");
    expect(tableShell.getAttribute("data-table-id")).toBe("cache-freshness-healthy");
    expect(within(tableShell).getByRole("table", { name: /healthy cache freshness/i })).toBeTruthy();
    expect(within(tableShell).getByRole("columnheader", { name: "Lane" })).toBeTruthy();
    const row = screen.getByText("dex-liquidity").closest("tr");
    expect(row).not.toBeNull();
    expect(within(row as HTMLTableRowElement).getByText(/availability budget 12h/i)).toBeTruthy();
    expect(within(row as HTMLTableRowElement).getByText(/sync-dex-liquidity · every 30m/i)).toBeTruthy();
    expect(within(row as HTMLTableRowElement).getByText(/basis 1h/i)).toBeTruthy();
    expect(within(row as HTMLTableRowElement).getByText(/warning after 8h/i)).toBeTruthy();
    expect(within(row as HTMLTableRowElement).getByText(/endpoint basis differs/i)).toBeTruthy();
    expect(
      within(row as HTMLTableRowElement).getByText("Endpoint warning target. · Availability budget."),
    ).toBeTruthy();
  });

  it("lists a fresh cached-fallback lane as degraded, not as a healthy cache", () => {
    const fxCache: CacheStatus = {
      ageSeconds: 60,
      maxAge: 1_800,
      healthy: true,
      mode: "cached-fallback",
      consecutiveFallbackRuns: 3,
    };

    render(<CacheFreshnessTable caches={{ "fx-rates": fxCache }} />);

    expect(screen.queryByText(/healthy cache/)).toBeNull();
    const table = screen.getByTestId("cache-freshness-unhealthy-table");
    const row = within(table).getByText("fx-rates").closest("tr");
    expect(row).not.toBeNull();
    expect(within(row as HTMLTableRowElement).getByText("Degraded")).toBeTruthy();
    expect(within(row as HTMLTableRowElement).getByText("3 fallback run(s)")).toBeTruthy();
  });

  it("uses the yield-data override for its band and threshold labels", () => {
    const yieldCache: CacheStatus = {
      ageSeconds: 14_400,
      maxAge: 3_600,
      healthy: false,
      producerJob: "sync-yield-data",
      endpointMaxAge: 3_600,
      availabilityMaxAge: 3_600,
    };

    render(<CacheFreshnessTable caches={{ "yield-data": yieldCache }} />);

    expect(screen.getByTestId("cache-freshness-unhealthy-table")).toBeTruthy();
    const row = screen.getByText("yield-data").closest("tr");
    expect(row).not.toBeNull();
    expect(within(row as HTMLTableRowElement).getByText("Delayed")).toBeTruthy();
    expect(within(row as HTMLTableRowElement).getByText("warning after 3h")).toBeTruthy();
    expect(within(row as HTMLTableRowElement).queryByText("warning after 8h")).toBeNull();
    expect(
      within(row as HTMLTableRowElement).getByText("Delayed >3.00x · degraded >6.00x · outage >12.00x"),
    ).toBeTruthy();
  });

});

const [firstPublicPath, secondPublicPath] = ENDPOINT_GROUPS.public;

function probe(path: string, overrides: Partial<EndpointProbeResult>): EndpointProbeResult {
  return { path, status: 200, latencyMs: 12, ...overrides };
}

describe("EndpointHealthGrid", () => {
  it("counts a semantically degraded error response once", () => {
    const probes = [
      probe(firstPublicPath!, { status: 503, semanticStatus: "degraded" }),
      probe(secondPublicPath!, {}),
    ];

    render(<EndpointHealthGrid probes={probes} isLoading={false} groups={["public"]} />);

    // 1 healthy + 0 degraded + 1 stale must sum to the two samples: the probe
    // that is both HTTP-failing and semantically degraded is one sample.
    expect(screen.getByText(/1 of 2 passing, 1 failed or unreachable\./)).toBeTruthy();
  });

  it("labels a semantically degraded 2xx probe as slow data", () => {
    render(
      <EndpointHealthGrid probes={[probe(firstPublicPath!, { semanticStatus: "degraded" })]} isLoading={false} groups={["public"]} />,
    );

    expect(screen.getByText("Slow data")).toBeTruthy();
    expect(screen.getByText(/0 of 1 passing, 1 with slow data\./)).toBeTruthy();
  });

  it("reports a failed probe run instead of an empty sample", () => {
    render(<EndpointHealthGrid probes={undefined} isLoading={false} error={new Error("blocked")} groups={["public"]} />);

    expect(screen.getByText("Browser probes could not run: blocked")).toBeTruthy();
    expect(screen.queryByText(/No browser probe samples yet/)).toBeNull();
  });
});
