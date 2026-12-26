import { describe, expect, it, vi } from "vitest";
import { hasBudgetFailure, queryCrux, readGa4Report, routeFamily, summarizeRatings, summarizeVitals } from "../analyze-web-vitals.mjs";

function row(value: string, id: string, { event = "web_vital", path = "/", name = "LCP", surface = "(not set)" } = {}) {
  return { dimensionValues: [event, path, name, value, id, "navigate", surface].map((value) => ({ value })) };
}

describe("GA4 web vitals analysis", () => {
  it("uses nearest-rank p75 per metric identity, retaining the worst cumulative update", () => {
    const groups = summarizeVitals([row("100", "a"), row("150", "a"), row("200", "b"), row("300", "c"), row("400", "d")]);
    expect(groups).toEqual([{ family: "home", metric: "LCP", navigation: "navigate", samples: 4, p75: 300, budget: 2500, overBudget: false }]);
  });
  it("keeps readiness surfaces and route families distinct and preserves explicit CLS zero", () => {
    const groups = summarizeVitals([
      row("0", "cls", { name: "CLS" }),
      row("12000", "ready", { event: "fresh_data_ready", path: "/stablecoin/usdt-tether/", surface: "detail-summary" }),
    ]);
    expect(groups.find((g) => g.metric === "CLS")).toMatchObject({ p75: 0, overBudget: false });
    expect(groups.find((g) => g.metric.startsWith("fresh_data"))).toMatchObject({ family: "stablecoin-detail", p75: 12000, overBudget: true });
    expect(routeFamily("/docs/api/")).toBe("prose");
    expect(summarizeVitals([])).toEqual([]);
  });
  it("rejects absent identities and unavailable numeric observations, never turning them into zero", () => {
    expect(() => summarizeVitals([row("(not set)", "a")])).toThrow("Missing GA4 event dimensions");
    expect(() => summarizeVitals([row("12", "(not set)")])).toThrow("Missing GA4 event dimensions");
    expect(() => summarizeVitals([row("NaN", "a")])).toThrow("Invalid numeric value");
  });
  const metadata = (...names: string[]) => Response.json({ dimensions: names.map((apiName) => ({ apiName })) });
  const ratings = ["pagePath", "deviceCategory", "customEvent:name", "customEvent:rating"];
  const exact = ["eventName", "pagePath", "customEvent:name", "customEvent:value", "customEvent:id", "customEvent:navigation_type"];
  const rating = (rating: string, count: number, path = "/") => ({
    dimensionValues: [path, "mobile", "CLS", rating].map((value) => ({ value })),
    metricValues: [{ value: String(count) }],
  });

  it("withholds verdicts that unknown ratings could flip", () => {
    expect(summarizeRatings([rating("good", 1), rating("unknown", 99),
      rating("(not set)", 8, "/safety-scores/")])).toMatchObject([
      { rated: 1, total: 100, ratedGoodShare: 1, verdict: "unknown" },
      { rated: 0, total: 8, ratedGoodShare: null, verdict: "unknown" },
    ]);
    expect(summarizeRatings([rating("good", 3), rating("unknown", 1)])[0].verdict).toBe("pass");
    expect(summarizeRatings([rating("poor", 2), rating("unknown", 1)])[0].verdict).toBe("fail");
  });

  it("reads metadata before running the rating-only fallback and paginates all event counts", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(metadata(...ratings))
      .mockResolvedValueOnce(Response.json({ rowCount: 2, rows: [rating("good", 3, "/stablecoin/a/")] }))
      .mockResolvedValueOnce(Response.json({ rowCount: 2, rows: [rating("poor", 2, "/stablecoin/b/")] }));
    const result = await readGa4Report("123", "token", 7, "auto", fetcher);
    const url = "https://analyticsdata.googleapis.com/v1beta/properties/123";
    expect(fetcher.mock.calls.map(([endpoint]) => endpoint)).toEqual([url + "/metadata", url + ":runReport", url + ":runReport"]);
    expect(JSON.parse(fetcher.mock.calls[1][1].body).dimensions.map(({ name }: { name: string }) => name)).toEqual(ratings);
    expect(JSON.parse(fetcher.mock.calls[2][1].body).offset).toBe(1);
    expect(result.ratings).toMatchObject({ status: "ok", rowsRead: 2, families: [{ path: "stablecoin-detail", ratedGoodShare: 0.6 }] });
    expect(hasBudgetFailure({ ...result, crux: null })).toBe(true);
    expect(result.exact).toMatchObject({ status: "unknown", detail: expect.stringContaining("Do not register raw unique id"), missingDimensions: expect.arrayContaining(["customEvent:id"]) });
  });

  it("preserves clean ratings when exact p75 is cardinality-limited, sampled or thresholded", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(metadata(...new Set([...ratings, ...exact])))
      .mockResolvedValueOnce(Response.json({ rowCount: 1, rows: [rating("good", 1)] }))
      .mockResolvedValueOnce(Response.json({ metadata: { dataLossFromOtherRow: true, subjectToThresholding: true,
        samplingMetadatas: [{ samplesReadCount: "1", samplingSpaceSize: "20" }] } }));
    const result = await readGa4Report("123", "token", 7, "auto", fetcher);
    expect(result.ratings).toMatchObject({ status: "ok", quality: { cardinalityLoss: false } });
    expect(result.exact).toEqual({ status: "unknown", reason: "incomplete-ga4-report", rowsRead: 0,
      quality: { cardinalityLoss: true, thresholded: true, sampling: [{ samplesReadCount: "1", samplingSpaceSize: "20" }] } });
  });

  it("runs exact p75 with the three extra dimensions and adds readiness when surface exists", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(metadata(...exact, "customEvent:surface"))
      .mockResolvedValueOnce(Response.json({ rowCount: 1, rows: [row("100", "a")] }));
    const result = await readGa4Report("123", "token", 7, "exact", fetcher);
    expect(result).toMatchObject({ ratings: null, exact: { status: "ok", groups: [{ p75: 100, samples: 1 }] } });
    expect(JSON.parse(fetcher.mock.calls[1][1].body).dimensionFilter.filter.inListFilter.values).toEqual(["web_vital", "fresh_data_ready"]);
  });

  it("retains clean unknown ratings and the exact-mode API error verbatim", async () => {
    const body = '{"error":{"message":"request denied"}}';
    const fetcher = vi.fn()
      .mockResolvedValueOnce(metadata(...new Set([...ratings, ...exact])))
      .mockResolvedValueOnce(Response.json({ rowCount: 1, rows: [rating("(not set)", 1)] }))
      .mockResolvedValueOnce(new Response(body, { status: 403 }));
    expect(await readGa4Report("123", "token", 7, "auto", fetcher)).toMatchObject({
      ratings: { status: "ok", groups: [{ verdict: "unknown" }] },
      exact: { status: "unknown", reason: "ga4-read-failed", detail: `GA4 Data API HTTP 403: ${body}` },
    });
    fetcher.mockResolvedValueOnce(metadata(...ratings)).mockResolvedValueOnce(Response.json({ rowCount: 1, rows: [] }));
    expect((await readGa4Report("123", "token", 7, "rating", fetcher)).ratings)
      .toMatchObject({ reason: "ga4-read-failed", detail: expect.stringContaining("pagination ended") });
  });

  it("reports no-data CrUX records and missing metrics as unknown", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ record: { metrics: { cumulative_layout_shift: { percentiles: { p75: "0.00" } } } } }));
    const result = await queryCrux("test-key", fetcher);
    expect(result[0]).toMatchObject({ status: "unknown", reason: "no data" });
    expect(result[1]).toMatchObject({ metrics: [
      { metric: "LCP", p75: null, budget: 2500, verdict: "unknown" },
      { metric: "INP", p75: null, budget: 200, verdict: "unknown" },
      { metric: "CLS", p75: 0, budget: 0.1, verdict: "pass" },
    ] });
  });
});
