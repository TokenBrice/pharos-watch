import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSupplyHistorySnapshot, runFreezeStablecoin } from "../maintenance/freeze-stablecoin";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function freezeAt(time: string) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(time));
  vi.stubEnv("PHAROS_API_KEY", "fixture-key");
}

function captureLog() {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const lines = () => log.mock.calls.map(([value]) => String(value));
  return {
    lines,
    json: () => lines().filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)),
  };
}

function supplyResponse(...ids: string[]) {
  return Response.json({ peggedAssets: ids.map((id) => ({ id })) });
}

describe("runFreezeStablecoin", () => {
  it.each(["array", "envelope"])("prints the selected asset and rounded peak from a history %s", async (shape) => {
    freezeAt("2026-04-27T01:02:03Z");
    const { json } = captureLog();
    const history = [{ circulatingUsd: 1.2 }, { circulatingUsd: 1234.6 }, { circulatingUsd: 500 }];
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ peggedAssets: [{ id: "other" }, { id: "fixture", symbol: "FXT" }] }))
      .mockResolvedValueOnce(Response.json(shape === "array" ? history : { history })));
    await runFreezeStablecoin(["fixture"]);
    expect(json()).toEqual([
      { id: "fixture", capturedAt: "2026-04-27T01:02:03.000Z", peggedAssetRow: { id: "fixture", symbol: "FXT" } },
      expect.objectContaining({ status: "frozen", frozenAt: "2026-04-27",
        obituary: expect.objectContaining({ peakMcap: 1235, deathDate: "2026-04" }) }),
    ]);
  });

  it.each([
    { name: "missing API key", key: "", responses: [], error: /PHAROS_API_KEY/ },
    { name: "failed stablecoins read", responses: [new Response(null, { status: 503 })], error: /503/ },
    { name: "failed history read", responses: [supplyResponse("fixture"), new Response(null, { status: 502 })], error: /502/ },
    {
      name: "absent and unregistered asset", responses: [supplyResponse("other")],
      error: /missing from \/api\/stablecoins and the stablecoin registry/,
    },
    ...[[], [{ circulatingUsd: 0 }, { circulatingUsd: -1 }]].map((history) => ({
      name: history.length ? "nonpositive history" : "empty history",
      responses: [supplyResponse("fixture"), Response.json(history)],
      error: /unable to compute peakMcap/,
    })),
  ])("rejects $name without printing an actionable plan", async (row) => {
    vi.stubEnv("PHAROS_API_KEY", "key" in row ? row.key : "key");
    const { lines } = captureLog();
    const responses = [...row.responses];
    vi.stubGlobal("fetch", vi.fn(async () => responses.shift()!));
    await expect(runFreezeStablecoin(["fixture"])).rejects.toThrow(row.error);
    expect(lines().filter((line) => line.startsWith("{"))).toEqual([]);
  });
});

describe("supply-history fallback", () => {
  const identity = { name: "Kinka", symbol: "XNK", backing: "rwa-backed", pegCurrency: "GOLD" };

  it("uses the newest observed supply point, registry identity and an unavailable price", () => {
    const newest = 1_790_000_000;
    const snapshot = buildSupplyHistorySnapshot({
      coinId: "xnk-kinka",
      identity,
      points: [
        { date: 1_770_000_000, circulatingUsd: 1250.4 },
        { date: newest, circulatingUsd: 980.2 },
      ],
    });
    expect(snapshot).toEqual({
      capturedAt: new Date(newest * 1000).toISOString(),
      peakMcap: 1250,
      peggedAssetRow: {
        id: "xnk-kinka",
        name: "Kinka",
        symbol: "XNK",
        pegType: "peggedGOLD",
        pegMechanism: "rwa-backed",
        price: null,
        priceSource: "missing",
        supplySource: "supply-history",
        circulating: { peggedGOLD: 980.2 },
        circulatingPrevDay: {},
        circulatingPrevWeek: {},
        circulatingPrevMonth: {},
        chainCirculating: {},
        chains: [],
      },
    });
  });

  it("keeps an explicit zero on the newest row as observed supply", () => {
    const snapshot = buildSupplyHistorySnapshot({
      coinId: "xnk-kinka",
      identity,
      points: [{ date: 1_770_000_000, circulatingUsd: 100 }, { date: 1_790_000_000, circulatingUsd: 0 }],
    });
    expect(snapshot.peggedAssetRow.circulating).toEqual({ peggedGOLD: 0 });
  });

  it.each([
    { name: "no positive observation", points: [{ date: 1, circulatingUsd: null }], error: /unable to compute peakMcap/ },
    { name: "no rows", points: [], error: /unable to compute peakMcap/ },
    { name: "unknown currency", pegCurrency: "XYZ", points: [{ date: 1, circulatingUsd: 10 }], error: /cannot derive a peg type/ },
  ])("fails closed on $name", ({ pegCurrency = identity.pegCurrency, points, error }) => {
    expect(() => buildSupplyHistorySnapshot({
      coinId: "xnk-kinka", identity: { ...identity, pegCurrency }, points,
    })).toThrow(error);
  });

  it("prints a fallback plan when the live payload omits the coin", async () => {
    freezeAt("2026-10-30T09:00:00Z");
    const { json, lines } = captureLog();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(supplyResponse("usdc-circle"))
      .mockResolvedValueOnce(Response.json([
        { date: 1_790_000_000, circulatingUsd: 1250.4, price: 0.98 },
        { date: 1_793_000_000, circulatingUsd: 980.2, price: 0.97 },
      ]));
    vi.stubGlobal("fetch", fetchMock);

    await runFreezeStablecoin(["xnk-kinka"]);

    expect(String(fetchMock.mock.calls[1][0])).toContain("stablecoin=xnk-kinka&range=all");
    expect(json()).toEqual([
      {
        id: "xnk-kinka",
        capturedAt: new Date(1_793_000_000 * 1000).toISOString(),
        peggedAssetRow: expect.objectContaining({
          price: null,
          priceSource: "missing",
          supplySource: "supply-history",
          circulating: { peggedGOLD: 980.2 },
        }),
      },
      expect.objectContaining({ status: "frozen", frozenAt: "2026-10-30",
        obituary: expect.objectContaining({ peakMcap: 1250, deathDate: "2026-10" }) }),
    ]);
    expect(lines())
      .toContain("Fallback snapshot: supply observed 2026-10-26T07:33:20.000Z from /api/supply-history; price unavailable.");
  });
});
