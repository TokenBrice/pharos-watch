// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { makeApiRequestAttributionResponse, makeAttributionMeasurement } from "@/test-utils/status-fixtures";
import { RequestSourceAttributionCard } from "../request-source-attribution-card";
import type { ApiRequestAttributionResponse } from "@pharos/contracts/request-source";
import { ApiKeyLoadTable } from "../api-key-load-table";

const sampled = makeAttributionMeasurement({
  kind: "estimated", observedSampleCount: 1, probabilityStrata: [{ inverseRate: 64, observedSampleCount: 1 }],
  reason: "low-sample", standardError: null,
});

describe("RequestSourceAttributionCard", () => {
  it("marks estimates, sample sizes/rates, low precision and captured failures distinctly", () => {
    const stats = makeApiRequestAttributionResponse();
    stats.totals = {
      siteRequests: 64, externalRequests: 64, totalRequests: 128, siteSharePct: 50, externalSharePct: 50,
      measurement: { siteRequests: sampled, externalRequests: sampled, totalRequests: sampled, siteSharePct: sampled, externalSharePct: sampled },
    };
    stats.siteDelivery.pagesUpstreamTimeouts = 3;
    stats.siteDelivery.pagesUpstreamFetches = 64;
    stats.siteDelivery.measurement.pagesUpstreamFetches = sampled;
    stats.lanes = [{ lane: "site-api", ...stats.totals }];
    stats.routes = [{ routeKey: "a", routePath: "/api/a", ...stats.totals }];
    render(<RequestSourceAttributionCard stats={stats} />);
    expect(screen.getAllByText(/Est\. 64/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Observed samples: 1 \(1\/64: 1\)/)).toBeTruthy();
    expect(screen.getByText(/precision unavailable below 30 sampled events/)).toBeTruthy();
    expect(screen.getByText("Estimated worker load")).toBeTruthy();
    expect(screen.getByText("Captured Pages timeouts").parentElement?.textContent).toBe("Captured Pages timeouts3");
    expect(screen.getByText("Pages cache hits (historical)")).toBeTruthy();
  });

  it("does not call zero selected observations zero requests", () => {
    const stats = makeApiRequestAttributionResponse();
    const empty = makeAttributionMeasurement({ ...sampled, observedSampleCount: 0, coverage: "unknown", probabilityStrata: [{ inverseRate: 64, observedSampleCount: 0 }] });
    stats.totals.measurement = { siteRequests: empty, externalRequests: empty, totalRequests: empty, siteSharePct: empty, externalSharePct: empty };
    render(<RequestSourceAttributionCard stats={stats} />);
    expect(screen.getAllByText("No sampled observations").length).toBeGreaterThan(0);
    expect(screen.queryByText(/No requests/i)).toBeNull();
    expect(screen.getByText(/Missing observations do not prove no traffic/)).toBeTruthy();
  });

  it("renders only the latest eight buckets without recalculating full-window demand", () => {
    const stats = makeApiRequestAttributionResponse({ totals: { totalRequests: 98765 } });
    stats.buckets = Array.from({ length: 10 }, (_, index) => ({ bucketStart: 1_700_000_000 + index * 3600, ...stats.totals, totalRequests: 1 }));
    const { container } = render(<RequestSourceAttributionCard stats={stats} />);
    expect(screen.getByText("Latest 8 observed buckets")).toBeTruthy();
    expect(screen.getByText("98.8k")).toBeTruthy();
    expect(container.querySelectorAll(".h-2")).toHaveLength(8);
  });

  it("keeps failed reads visible instead of presenting retained traffic as current evidence", () => {
    render(<RequestSourceAttributionCard stats={makeApiRequestAttributionResponse()} error="Attribution query failed" />);
    expect(screen.getByText("Attribution query failed")).toBeTruthy();
    expect(screen.queryByText("Total demand")).toBeNull();
  });
});

function makeStats(overrides: Partial<ApiRequestAttributionResponse> = {}): ApiRequestAttributionResponse {
  return {
    ...makeApiRequestAttributionResponse(),
    totals: {
      siteRequests: 600,
      externalRequests: 400,
      totalRequests: 1000,
      siteSharePct: 60,
      externalSharePct: 40,
      measurement: makeApiRequestAttributionResponse().totals.measurement,
    },
    siteDelivery: {
      totalSiteRequests: 600,
      pagesCacheHits: 420,
      pagesUpstreamFetches: 150,
      pagesUpstreamTimeouts: 20,
      pagesUpstreamErrors: 10,
      publicApiSiteRequests: 120,
      measurement: makeApiRequestAttributionResponse().siteDelivery.measurement,
    },
    keyedPublicApi: {
      keyedRequests: 220,
      unkeyedRequests: 280,
      totalRequests: 500,
      keyedSharePct: 44,
      unkeyedSharePct: 56,
      totalKeys: 3,
      returnedKeys: 2,
      omittedKeys: 1,
      omittedRequests: 20,
      truncated: true,
      measurement: makeApiRequestAttributionResponse().keyedPublicApi.measurement,
    },
    apiKeys: [
      {
        apiKeyId: 7,
        name: "Partner A",
        maskedToken: "ph_live_0123456789abcdef_********",
        trafficClass: "external",
        isActive: true,
        expiresAt: 1_700_100_000,
        rateLimitPerMinute: 180,
        requestCount: 150,
        shareOfKeyedRequestsPct: 68.18,
        shareOfTotalPublicApiRequestsPct: 30,
        measurement: {
          requestCount: makeAttributionMeasurement(), shareOfKeyedRequestsPct: makeAttributionMeasurement(),
          shareOfTotalPublicApiRequestsPct: makeAttributionMeasurement(),
        },
      },
      {
        apiKeyId: 9,
        name: "Site Automation",
        maskedToken: "ph_live_fedcba9876543210_********",
        trafficClass: "site",
        isActive: false,
        expiresAt: null,
        rateLimitPerMinute: 120,
        requestCount: 50,
        shareOfKeyedRequestsPct: 22.73,
        shareOfTotalPublicApiRequestsPct: 10,
        measurement: {
          requestCount: makeAttributionMeasurement(), shareOfKeyedRequestsPct: makeAttributionMeasurement(),
          shareOfTotalPublicApiRequestsPct: makeAttributionMeasurement(),
        },
      },
    ],
    scope: {
      countsTotalSiteDemand: true,
      countsWorkerLoad: true,
      includesPagesProxyCacheHits: true,
    },
    ...overrides,
  };
}

describe("ApiKeyLoadTable", () => {
  it("renders an empty state when there is no keyed traffic", () => {
    render(
      <ApiKeyLoadTable
        stats={makeStats({
          keyedPublicApi: {
            keyedRequests: 0,
            unkeyedRequests: 500,
            totalRequests: 500,
            keyedSharePct: 0,
            unkeyedSharePct: 100,
            totalKeys: 0,
            returnedKeys: 0,
            omittedKeys: 0,
            omittedRequests: 0,
            truncated: false,
            measurement: makeApiRequestAttributionResponse().keyedPublicApi.measurement,
          },
          apiKeys: [],
        })}
      />,
    );

    expect(screen.getByText(/No authenticated API-key load recorded in this window/i)).toBeTruthy();
  });

  it("renders loading and error states", () => {
    const { rerender } = render(<ApiKeyLoadTable stats={null} isLoading />);
    expect(screen.getByText(/Loading API key load/i)).toBeTruthy();

    rerender(<ApiKeyLoadTable stats={null} error="upstream failed" />);
    expect(screen.getByText("upstream failed")).toBeTruthy();
  });
  it("keeps recorded key load while labeling an estimated public denominator", () => {
    const stats = makeStats();
    const mixed = makeAttributionMeasurement({
      kind: "mixed", recordedCount: 220, observedSampleCount: 35,
      probabilityStrata: [{ inverseRate: 64, observedSampleCount: 35 }], standardError: 375,
    });
    stats.keyedPublicApi.measurement.totalRequests = mixed;
    stats.keyedPublicApi.measurement.keyedSharePct = mixed;
    stats.apiKeys[0].measurement.shareOfTotalPublicApiRequestsPct = mixed;
    render(<ApiKeyLoadTable stats={stats} />);
    expect(screen.getByText(/Mixed recorded and estimated basis/)).toBeTruthy();
    expect(screen.getByText("Est. 30.0%")).toBeTruthy();
    expect(screen.getByText("150")).toBeTruthy();
    expect(screen.getByText(/Per-key counts and keyed shares are recorded, unsampled/)).toBeTruthy();
  });

  it("renders an unavailable keyed denominator without substituting zero", () => {
    const stats = makeStats();
    const unavailable = makeAttributionMeasurement({ kind: "unavailable", coverage: "unknown", reason: "invalid-key-regime", standardError: null });
    stats.keyedPublicApi.totalRequests = null;
    stats.keyedPublicApi.unkeyedRequests = null;
    stats.keyedPublicApi.keyedSharePct = null;
    stats.keyedPublicApi.measurement.totalRequests = unavailable;
    stats.keyedPublicApi.measurement.unkeyedRequests = unavailable;
    stats.keyedPublicApi.measurement.keyedSharePct = unavailable;
    stats.apiKeys[0].shareOfTotalPublicApiRequestsPct = null;
    stats.apiKeys[0].measurement.shareOfTotalPublicApiRequestsPct = unavailable;
    render(<ApiKeyLoadTable stats={stats} />);
    expect(screen.getByText(/Unavailable: invalid-key-regime/)).toBeTruthy();
    expect(screen.getAllByText("Unavailable").length).toBeGreaterThan(0);
    expect(screen.getByText("150")).toBeTruthy();
    expect(screen.queryByText(/No authenticated API-key load/)).toBeNull();
  });
});
