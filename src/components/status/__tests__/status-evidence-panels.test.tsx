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
    expect([screen.getByText("Circuit breaker evidence unavailable (circuits-read-failed)."), screen.queryByText("No circuit breakers registered")]).toEqual([expect.anything(), null]);
  });
});

describe("ScoreImpactPanel", () => {
  it("keeps missing reserve evidence unknown rather than clean or zero", () => {
    const { container } = render(<ScoreImpactPanel reserveComposition={makeReserveComposition({ status: "unavailable" })} />);
    expect([screen.getByText("unavailable"), screen.queryByText("clean"), screen.getAllByText("Unknown").length]).toEqual([expect.anything(), null, 4]);
    expect(container.textContent).not.toContain("0.0%");
  });
});

describe("MetadataIntegrityCard", () => {
  const mkWarning = (i: number): ReserveDriftEntry => ({ coinId: `warning-${i}`, liveCollateralScore: 50, curatedCollateralScore: 75, delta: 25 });

  it("discloses the full warning count while initially showing six rows", async () => {
    render(<MetadataIntegrityCard reserveDrift={Array.from({ length: 8 }, (_, i) => mkWarning(i + 1))} />);
    expect([screen.getByText("8 warnings (6 shown)"), screen.getByText("warning-6"), screen.queryByText("warning-7")]).toEqual([expect.anything(), expect.anything(), null]);
    fireEvent.click(screen.getByText("Show remaining 2 warnings"));
    expect([await screen.findByText("warning-7"), screen.getByText("warning-8")]).toEqual([expect.anything(), expect.anything()]);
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
    const s = makeHealthyStatusResponse();
    render(<SystemDiagnostics state={s.state} staleness={s.staleness} probe={s.probe} discrepancy={{ ...s.discrepancy, statusSeverity: null, severityDelta: null, discrepancyReason: "status-unreadable" }} nowSeconds={s.timestamp} />);
    expect([screen.getByText("reason: status authority unreadable"), screen.getByText(/delta unavailable/), screen.queryByText("none")]).toEqual([expect.anything(), expect.anything(), null]);
  });

  it.each([null, 0, 3])("renders the actual nullable streak (%s)", (streak) => {
    const s = makeHealthyStatusResponse();
    render(<SystemDiagnostics state={s.state} staleness={s.staleness} probe={s.probe} discrepancy={{ ...s.discrepancy, consecutiveDivergent: streak }} nowSeconds={s.timestamp} />);
    expect(screen.getByText(`streak: ${streak ?? "unavailable"}`)).toBeTruthy();
    if (streak == null) expect(screen.queryByText("streak: 0")).toBeNull();
  });
});

const makeReserveHealth = (ov: Partial<Exclude<StatusResponse["reserveComposition"], { status: "unavailable" }>> = {}): Exclude<StatusResponse["reserveComposition"], { status: "unavailable" }> =>
  makeReserveComposition({ status: "healthy", configuredCoins: 100, freshCoins: 100, freshCoverageRatio: 1, authoritativeFreshCoverageRatio: 1, lastSuccessAt: 1_712_600_000, oldestFreshAgeSec: 600, independentFreshEligible: 90, staticValidatedFresh: 10, ...ov });

describe("ReserveSyncHealthCard", () => {
  it("does not turn a failed read into zero coverage or healthy sync", () => {
    const { container } = render(<ReserveSyncHealthCard health={makeReserveComposition({ status: "unavailable" })} nowSeconds={1_712_600_120} />);
    expect([screen.getByText("Unavailable"), screen.queryByText("healthy"), screen.queryByText("Configured")]).toEqual([expect.anything(), null, null]);
    expect(container.textContent).not.toContain("0.0%");
  });

  it("explains conservative report-card inputs when reserve evidence is degraded", () => {
    render(<ReserveSyncHealthCard health={makeReserveHealth({ status: "degraded", freshCoins: 74, degradedCoins: 71, healthDegradedCoins: 3, deferredCoins: 48, freshCoverageRatio: 0.7365, authoritativeFreshCoverageRatio: 0.7329, nextCursorStablecoinId: "a7a5-old-vector", runBudgetTruncated: true, deferredAt: 1_712_600_000, persistentlyStaleIndependentCoins: [{ stablecoinId: "usdo-openeden", ageSec: 1_300_000 }] })} nowSeconds={1_712_600_120} />);
    for (const t of ["Report-card inputs are conservative", /Safety scoring only trusts score-grade reserve evidence/, "73.7% fresh", "73.3% score-grade", "resume a7a5-old-vector"]) expect(screen.getByText(t)).toBeTruthy();
    expect([screen.getByText("Degraded").parentElement?.textContent, screen.getByText(/Queue pressure:/).textContent]).toEqual(["Degraded3", expect.stringContaining("run budget truncated")]);
  });

  it("does not flag conservative inputs for a healthy lane at live 73.7% score-grade coverage", () => {
    const { container } = render(<ReserveSyncHealthCard health={makeReserveHealth({ freshCoins: 74, degradedCoins: 39, errorCoins: 7, freshCoverageRatio: 0.7374, authoritativeFreshCoverageRatio: 0.7374 })} nowSeconds={1_712_600_120} />);
    expect([screen.queryByText("Report-card inputs are conservative"), container.textContent]).toEqual([null, expect.stringContaining("73.7% fresh, 73.7% authoritative")]);
  });

  it("does not label all-cohort counters as part of a fresh-evidence partition", () => {
    render(<ReserveSyncHealthCard health={makeReserveHealth({ freshCoins: 250, independentFreshUnverified: 8, staticValidatedFresh: 60, weakProbeFresh: 42, independentFreshEligible: 140, writeTimeoutUncertain: 1 })} nowSeconds={1_712_600_120} />);
    expect([screen.getByText("Snapshot evidence mix"), screen.queryByText("Fresh Evidence Mix"), screen.getByText("Write-timeout uncertain")]).toEqual([expect.anything(), null, expect.anything()]);
  });

  it("shows the by-design degraded count and keeps pre-split rows unavailable", () => {
    const { container } = render(<ReserveSyncHealthCard health={makeReserveHealth({
      adapterReliabilityAvailability: { status: "available", computedAt: 1_712_590_000 },
      adapterReliability: [
        { adapterKey: "chainlink-nav", attempts: 10, ok: 4, degraded: 6, degradedByDesign: 5, error: 0, skipped: 0, successRate: 0.9 },
        { adapterKey: "legacy-row", attempts: 2, ok: 2, degraded: 0, error: 0, skipped: 0, successRate: 1 },
      ],
    })} nowSeconds={1_712_600_120} />);
    const rows = Array.from(container.querySelectorAll("table[aria-label='30-day adapter reliability'] tbody tr"));
    expect([screen.getByText("By design"), screen.getByText("Computed:").querySelector("time")?.dateTime, rows[0]?.textContent, rows[0]!.querySelectorAll("td")[4]?.textContent, rows[1]!.querySelectorAll("td")[4]?.textContent])
      .toEqual([expect.anything(), "2024-04-08T15:26:40.000Z", expect.stringContaining("90.0%"), "5", "—"]);
  });

  it.each([
    [{ adapterReliabilityAvailability: { status: "unavailable", reason: "reserve_adapter_reliability_query_failed" } }, "reserve_adapter_reliability_query_failed"],
    [{ adapterReliabilityAvailability: { status: "available" } }, "No attempts in 30 days"],
    [{ configuredCoins: 0, freshCoins: 0, adapterReliabilityAvailability: { status: "available" } }, "No configured adapters"],
    [{}, "History unknown (legacy payload)"],
  ] as const)("names the adapter reliability state before reading empty rows (%#)", (ov, expected) => {
    const { container } = render(<ReserveSyncHealthCard health={makeReserveHealth({ adapterReliability: [], ...ov })} nowSeconds={1_712_600_120} />);
    expect([screen.getByText("30-day Adapter Reliability"), screen.getByText(expected), container.querySelector("table[aria-label='30-day adapter reliability']")]).toEqual([expect.anything(), expect.anything(), null]);
  });

  it("keeps failed reliability reads unknown even with retained rows or no configured adapters", () => {
    const { container } = render(<ReserveSyncHealthCard health={makeReserveHealth({
      configuredCoins: 0, freshCoins: 0,
      adapterReliabilityAvailability: { status: "unavailable", reason: "reserve_adapter_reliability_query_failed" },
      adapterReliability: [{ adapterKey: "retained", attempts: 12, ok: 12, degraded: 0, error: 0, skipped: 0, successRate: 1 }],
    })} nowSeconds={1_712_600_120} />);
    const reliability = screen.getByText("30-day Adapter Reliability").parentElement!;
    expect([screen.getByText("Unavailable · counts unknown"), screen.getByText("reserve_adapter_reliability_query_failed"), reliability.querySelector("p"), screen.queryByText("No configured adapters"), container.querySelector("table[aria-label='30-day adapter reliability']")])
      .toEqual([expect.anything(), expect.anything(), null, null, null]);
  });
});

const legacy = { totalAssets: 567, lastSync: 100, confidenceDistribution: { high: 115, "single-source": 325, low: 20, fallback: 1 }, sourceDistribution: { missing: 106 } };
const liveShape = {
  totalAssets: 570, lastSync: 100, confidenceDistribution: { high: 116, "single-source": 335, low: 16, fallback: 7 }, sourceDistribution: { missing: 96 },
  active: {
    totalAssets: 335, confidenceDistribution: { high: 115, "single-source": 187, low: 16, fallback: 7 }, sourceDistribution: { missing: 10 },
    confidenceMarketCapUsd: { high: 312_472_000_000, "single-source": 11_096_000_000, low: 154_000_000, fallback: 2_000_000 },
    pricedMarketCapUsd: 323_724_000_000, supplyCoverage: { complete: true, observedCount: 335, unavailableCount: 0 },
  },
};
const renderCard = (raw: unknown) => { const health = PriceSourceHealthSchema.parse(raw); return { health, ...render(<PriceSourceHealthCard health={health} nowSeconds={100} />) }; };

it.each([[-5, 0, 7], [99, 7, 0], [3, 3, 4]])("bounds closure count %s by the remaining missing rows", (input, scheduledClosure, unacknowledged) => {
  expect(getPriceSourceHealthMissingCounts(9, 2, input)).toEqual({ acknowledged: 2, scheduledClosure, unacknowledged });
});

describe("price source health scope", () => {
  it("labels old payloads as cache-wide instead of claiming active scope", () => {
    renderCard(legacy);
    for (const t of [/567 cached assets/, "106", "20.3%"]) expect(screen.getByText(t)).toBeTruthy();
  });

  it("shows active missing prices while retaining all-cache counts", () => {
    renderCard({ ...legacy, active: { totalAssets: 334, confidenceDistribution: { high: 111, "single-source": 186, low: 20, fallback: 1 }, sourceDistribution: { missing: 16 } } });
    for (const t of [/334 active assets/, "16", "4.8%", /Full cache: 567 rows · 106 missing/]) expect(screen.getByText(t)).toBeTruthy();
  });
});

describe("price confidence value coverage and missing splits", () => {
  it("displays value-weighted shares when corroborated prices cover complete supply", () => {
    renderCard(liveShape);
    for (const t of ["115", "96.5% of value", "3.4% of value"]) expect(screen.getByText(t)).toBeTruthy();
  });

  it("withholds full-cohort value shares when priced supply coverage is partial", () => {
    renderCard({ ...liveShape, active: { ...liveShape.active, supplyCoverage: { complete: false, observedCount: 334, unavailableCount: 1 } } });
    expect([screen.queryByText(/% of value/), screen.getByText(/known priced-supply subtotal/).textContent]).toEqual([null, expect.stringContaining("1 unavailable")]);
  });

  it("does not publish a zero-dollar exposure when no supply was observed", () => {
    renderCard({ ...liveShape, active: { ...liveShape.active, pricedMarketCapUsd: 0, confidenceMarketCapUsd: { high: 0, "single-source": 0, low: 0, fallback: 0 }, supplyCoverage: { complete: false, observedCount: 0, unavailableCount: 335 } } });
    expect([screen.getByText(/Priced supply unavailable/), screen.queryByText(/\$0/)]).toEqual([expect.anything(), null]);
  });

  it("keeps scheduled closures distinct from acknowledgements and drives Missing from unacknowledged gaps", () => {
    const { unmount } = renderCard({ ...liveShape, active: { ...liveShape.active, sourceDistribution: { missing: 7 }, acknowledgedMissingCount: 2, scheduledClosureMissingCount: 5 } });
    const closed = within(screen.getByText("Missing").parentElement!);
    expect([closed.getByText("0"), closed.getByText(/2 acknowledged · 5 market closed/)]).toEqual([expect.anything(), expect.anything()]);
    unmount();
    renderCard({ ...liveShape, active: { ...liveShape.active, sourceDistribution: { missing: 9 }, acknowledgedMissingCount: 5 } });
    expect([within(screen.getByText("Missing").parentElement!).getByText("4"), screen.getByText(/5 acknowledged/)]).toEqual([expect.anything(), expect.anything()]);
  });
});

describe("Markets and Missing tile review parity", () => {
  it.each([
    ["all acknowledged", 4, 4, true, 0, "healthy", undefined], ["partially acknowledged", 4, 2, true, 2, "watch", undefined],
    ["expired review producer count", 4, 0, true, 4, "critical", undefined], ["legacy full-cache fallback", 4, undefined, false, 4, "critical", undefined],
    ["calendar closed", 5, 0, true, 0, "healthy", 5],
  ] as const)("uses unacknowledged counts for %s", (_, missing, ack, active, expected, severity, closed) => {
    const dist = { totalAssets: 10, confidenceDistribution: { high: 6, "single-source": 0, low: 0, fallback: 0 }, sourceDistribution: { missing }, acknowledgedMissingCount: ack, scheduledClosureMissingCount: closed };
    const { health } = renderCard({ ...dist, lastSync: 100, ...(active ? { active: dist } : {}) });
    const cov = { primary: 10, mixed: 0, fallback: 0, legacy: 0, unobserved: 0 };
    const data = {
      ...makeHealthyStatusResponse(), priceSourceHealth: health,
      liquidityHealth: { lastRunStatus: "ok", currentCoverage: 10, previousCoverage: 10, currentGlobalTvl: 100, previousGlobalTvl: 100, currentTop10CoveredTvl: 100, previousTop10CoveredTvl: 100, currentTop10GuardTvl: 100, previousTop10GuardTvl: 100, failedSources: [], nearCoverageGuard: false, nearValueGuard: false, nearMajorCoverageGuard: false, currentCoverageClasses: cov, previousCoverageClasses: cov },
      coingeckoPriceDiff: { checkedAt: 100, trackedWithGeckoId: 10, comparedCoins: 10, mismatchedCount: 0, thresholdPct: 5, rows: [] },
    };
    const tile = within(screen.getByText("Missing").parentElement!);
    expect(tile.getByText(String(expected))).toBeTruthy();
    if ((ack ?? 0) > 0) expect(tile.getByText(/acknowledged/)).toBeTruthy();
    expect(buildPipelineModeSummaries(data).find((m) => m.id === "markets")).toMatchObject({ issueCount: expected, severity });
  });
});

const classes = { primary: 0, mixed: 0, fallback: 0, legacy: 0, unobserved: 0 };
const bootstrap = {
  lastRunStatus: "ok", currentCoverage: 1, previousCoverage: 0, currentGlobalTvl: 100, previousGlobalTvl: null,
  currentTop10CoveredTvl: 0, previousTop10CoveredTvl: 0, currentTop10GuardTvl: 0, previousTop10GuardTvl: 0,
  failedSources: [], nearCoverageGuard: false, nearValueGuard: false, nearMajorCoverageGuard: false,
  currentCoverageClasses: { ...classes, primary: 1 }, previousCoverageClasses: classes, baselineReadFailures: [],
};

describe("liquidity baseline presentation", () => {
  it("names the coverage-carrying run instead of claiming the newest run", () => {
    render(<LiquidityHealthCard health={LiquidityHealthSchema.parse(bootstrap)} />);
    expect([screen.getByText("Coverage run ok"), screen.queryByText(/Last run/)]).toEqual([expect.anything(), null]);
  });

  it("renders failed prior evidence as unavailable instead of zero", () => {
    render(<LiquidityHealthCard health={LiquidityHealthSchema.parse({ ...bootstrap, lastRunStatus: "degraded", previousCoverage: null, previousCoverageClasses: null, currentTop10CoveredTvl: null, previousTop10CoveredTvl: null, currentTop10GuardTvl: null, previousTop10GuardTvl: null, baselineReadFailures: ["top-ten-read-failed", "coverage-classes-read-failed"] })} />);
    const prev = within(screen.getByText("Previous coverage mix").parentElement!);
    expect([prev.getByText("Unavailable"), prev.queryByText("0"), screen.getByText(/top-ten-read-failed/), screen.getAllByText("prev unavailable").length]).toEqual([expect.anything(), null, expect.anything(), 3]);
  });

  it("retains observed zero in a successful empty bootstrap", () => {
    render(<LiquidityHealthCard health={LiquidityHealthSchema.parse(bootstrap)} />);
    const prev = within(screen.getByText("Previous coverage mix").parentElement!);
    expect([prev.queryByText("Unavailable"), prev.getAllByText("0").length, screen.getByText("prev 0"), screen.queryByText(/Baseline evidence unavailable/)]).toEqual([null, 4, expect.anything(), null]);
  });
});

describe("CacheFreshnessTable", () => {
  it.each([
    [null, undefined, /input quality for the latest update could not be read, so it is unknown/i],
    [true, "safety-snapshot-coverage", /reported incomplete inputs.*safety-snapshot-coverage/i],
  ] as const)("keeps fresh data operational when input quality is %s and shows the notice", async (degraded, degradedReason, note) => {
    render(<CacheFreshnessTable caches={{ "fx-rates": { ageSeconds: 60, maxAge: 1_800, healthy: true, degraded, degradedReason } }} />);
    expect(screen.queryByTestId("cache-freshness-unhealthy-table")).toBeNull();
    fireEvent.click(screen.getByText("1 healthy cache"));
    const row = within(await screen.findByTestId("cache-freshness-healthy-table")).getByText("fx-rates").closest("tr")!;
    expect([within(row).getByText("Operational"), within(row).getByText(note)]).toEqual([expect.anything(), expect.anything()]);
  });

  it("distinguishes producer cadence, endpoint target, and availability budget", async () => {
    const dexCache: CacheStatus = { ageSeconds: 7_200, maxAge: 43_200, healthy: true, producerJob: "sync-dex-liquidity", producerIntervalSec: 1_800, endpointMaxAge: 3_600, availabilityMaxAge: 43_200, endpointBudgetReason: "Endpoint warning target.", availabilityBudgetReason: "Availability budget.", upstreamProvider: "DefiLlama" };
    render(<CacheFreshnessTable caches={{ "dex-liquidity": dexCache }} />);
    expect([screen.getByText(/By default, each lane is Delayed past/i), screen.getByText(/that lane's Delayed multiple of that basis/i), screen.getByText("1 healthy cache").closest("summary")?.className, screen.queryByTestId("cache-freshness-healthy-table")])
      .toEqual([expect.anything(), expect.anything(), expect.stringContaining("min-h-11"), null]);
    fireEvent.click(screen.getByText("1 healthy cache"));
    const shell = await screen.findByTestId("cache-freshness-healthy-table");
    expect([shell.getAttribute("data-table-id"), within(shell).getByRole("table", { name: /healthy cache freshness/i }), within(shell).getByRole("columnheader", { name: "Lane" })]).toEqual(["cache-freshness-healthy", expect.anything(), expect.anything()]);
    const row = within(screen.getByText("dex-liquidity").closest("tr")!);
    for (const t of [/availability budget 12h/i, /sync-dex-liquidity · every 30m/i, /basis 1h/i, /warning after 8h/i, /endpoint basis differs/i, "Endpoint warning target. · Availability budget."]) expect(row.getByText(t)).toBeTruthy();
  });

  it("lists a fresh cached-fallback lane as degraded, not as a healthy cache", () => {
    render(<CacheFreshnessTable caches={{ "fx-rates": { ageSeconds: 60, maxAge: 1_800, healthy: true, mode: "cached-fallback", consecutiveFallbackRuns: 3 } }} />);
    expect(screen.queryByText(/healthy cache/)).toBeNull();
    const row = within(within(screen.getByTestId("cache-freshness-unhealthy-table")).getByText("fx-rates").closest("tr")!);
    expect([row.getByText("Degraded"), row.getByText("3 fallback run(s)")]).toEqual([expect.anything(), expect.anything()]);
  });

  it("uses the yield-data override for its band and threshold labels", () => {
    render(<CacheFreshnessTable caches={{ "yield-data": { ageSeconds: 14_400, maxAge: 3_600, healthy: false, producerJob: "sync-yield-data", endpointMaxAge: 3_600, availabilityMaxAge: 3_600 } }} />);
    expect(screen.getByTestId("cache-freshness-unhealthy-table")).toBeTruthy();
    const row = within(screen.getByText("yield-data").closest("tr")!);
    expect([row.getByText("Delayed"), row.getByText("warning after 3h"), row.queryByText("warning after 8h"), row.getByText("Delayed >3.00x · degraded >6.00x · outage >12.00x")])
      .toEqual([expect.anything(), expect.anything(), null, expect.anything()]);
  });
});

const [firstPublicPath, secondPublicPath] = ENDPOINT_GROUPS.public;
const probe = (path: string, ov: Partial<EndpointProbeResult>): EndpointProbeResult => ({ path, status: 200, latencyMs: 12, ...ov });

describe("EndpointHealthGrid", () => {
  it("counts a semantically degraded error response once", () => {
    render(<EndpointHealthGrid probes={[probe(firstPublicPath!, { status: 503, semanticStatus: "degraded" }), probe(secondPublicPath!, {})]} isLoading={false} groups={["public"]} />);
    expect(screen.getByText(/1 of 2 passing, 1 failed or unreachable\./)).toBeTruthy();
  });

  it("labels a semantically degraded 2xx probe as slow data", () => {
    render(<EndpointHealthGrid probes={[probe(firstPublicPath!, { semanticStatus: "degraded" })]} isLoading={false} groups={["public"]} />);
    expect([screen.getByText("Slow data"), screen.getByText(/0 of 1 passing, 1 with slow data\./)]).toEqual([expect.anything(), expect.anything()]);
  });

  it("reports a failed probe run instead of an empty sample", () => {
    render(<EndpointHealthGrid probes={undefined} isLoading={false} error={new Error("blocked")} groups={["public"]} />);
    expect([screen.getByText("Browser probes could not run: blocked"), screen.queryByText(/No browser probe samples yet/)]).toEqual([expect.anything(), null]);
  });
});
