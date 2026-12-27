import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import FlowsPage from "@/app/flows/page";
import { useMintBurnFlows } from "@/hooks/use-mint-burn-flows";
import { makeMintBurnFlowCoin } from "@/test-utils/mint-burn-fixtures";

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

vi.mock("@/hooks/use-mint-burn-flows", () => ({
  useMintBurnFlows: vi.fn(),
}));

vi.mock("@/components/mint-burn/flow-chart", () => ({
  FlowChart: () => <div>chart</div>,
}));

vi.mock("@/components/mint-burn/flow-table", () => ({
  FlowTable: ({ coins }: { coins: ReturnType<typeof makeMintBurnFlowCoin>[] }) =>
    coins.map((coin) => [coin.pressureShiftScore, coin.pressureShiftState, coin.netFlowDirection24h].join("|")),
}));

vi.mock("@/components/query-error-notice", () => ({
  QueryErrorNotice: () => null,
}));

const mockUseMintBurnFlows = vi.mocked(useMintBurnFlows);

function makeQueryResult(overrides: Record<string, unknown> = {}) {
  return {
    data: undefined,
    meta: null,
    isLoading: false,
    error: null,
    dataUpdatedAt: Date.now(),
    refetch: vi.fn(),
    ...overrides,
  } as unknown as ReturnType<typeof useMintBurnFlows>;
}

function buildFlowData(syncWarning: string | null, freshnessStatus: "degraded" | "stale" = "degraded") {
  return {
    gauge: {
      score: 0,
      band: "NEUTRAL",
      intensitySemantics: "signed-v2",
      flightToQuality: false,
      flightIntensity: 0,
      trackedCoins: 1,
      trackedMcapUsd: 100_000_000_000,
    },
    coins: [makeMintBurnFlowCoin()],
    hourly: [],
    updatedAt: Math.floor(Date.now() / 1000),
    windowHours: 24,
    scope: {
      chainIds: ["ethereum", "arbitrum"],
      label: "Configured issuance chains",
    },
    hourlyScope: { chainIds: ["tron"], label: "Recovered hourly chains" },
    sync: {
      lastSuccessfulSyncAt: Math.floor(Date.now() / 1000) - 3_000,
      freshnessStatus,
      warning: syncWarning,
      criticalLaneHealthy: false,
    },
  };
}

function renderFlows(data: ReturnType<typeof buildFlowData>, warning?: string, error?: Error) {
  const ageSeconds = error ? 120 : 3_000;
  const meta = { updatedAt: Math.floor(Date.now() / 1000) - ageSeconds, ageSeconds, status: error ? "fresh" : "degraded", warning };
  mockUseMintBurnFlows.mockImplementation((hours) =>
    makeQueryResult(hours === 168 ? { data } : { data, meta, error: error ?? null }));
  return renderToStaticMarkup(<FlowsPage />);
}

describe("FlowsPage", () => {
  beforeEach(() => {
    mockUseMintBurnFlows.mockReset();
  });

  it("keeps dated coverage and the FAQ after a failed first read", () => {
    mockUseMintBurnFlows.mockReturnValue(makeQueryResult({ error: new Error("401") }));
    const html = renderToStaticMarkup(<FlowsPage />);
    expect(html).toMatch(/supply as of <time>\d{4}-\d{2}-\d{2}/);
    expect(html).toContain('href="/stablecoin/');
    expect(html).toContain("Mint/burn flow FAQ");
  });

  it.each(["degraded", "stale"] as const)("names a %s sync warning only once it is stale, as a hero chip", (freshnessStatus) => {
    const html = renderFlows(buildFlowData("Mint/burn sync freshness is behind the 30-minute cron cadence.", freshnessStatus));
    expect(html.includes('data-reason-codes="freshness-stale"')).toBe(freshnessStatus === "stale");
    expect(html.includes("Sync delayed")).toBe(freshnessStatus === "stale");
    expect(html).not.toContain("Data may be delayed");
  });

  it("passes signed values and states to the flow table unchanged", () => {
    mockUseMintBurnFlows.mockReturnValue(makeQueryResult({ data: buildFlowData(null) }));

    const html = renderToStaticMarkup(<FlowsPage />);

    expect(html).toContain("-42|worsening|burning");
    expect(html).toContain("Hourly scope: Recovered hourly chains");
    expect(html).toContain("Hourly volume scope: Recovered hourly chains");
  });

  it("keeps a delayed read off the hero and body when no sync-specific warning exists", () => {
    const html = renderFlows(buildFlowData(null), '110 - "Response is stale"');
    expect(html).not.toContain("Mint/burn sync freshness is degraded");
    expect(html).not.toContain("Live refresh is running behind");
    expect(html).not.toContain("data-health-degraded");
    expect(html).not.toContain("Data delayed");
  });

  it("keeps a failed refresh over saved data off the hero when fresh API metadata accompanies a retry error", () => {
    const html = renderFlows(buildFlowData(null), undefined, new Error("network"));
    expect(html).not.toContain("Refresh failed; showing saved data");
    expect(html).not.toContain("data-health-degraded");
    expect(html).not.toContain("Older snapshot");
  });

});
