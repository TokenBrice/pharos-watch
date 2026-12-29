import { describe, expect, it } from "vitest";
import type { ApiMeta } from "@/lib/api";
import { ApiFetchError } from "@/lib/api";
import { deriveDataHealth, formatDataHealthWarning, getDataHealthBoundaries, mergeHealthStates, summarizePublicHealth, parseDataHealthWarnings, type DataHealthInfo } from "@/lib/data-health";

const NOW = Date.parse("2026-08-29T12:00:00.000Z");
const STALE_TIME = 15 * 60_000;

function healthEntry(overrides: Partial<DataHealthInfo> = {}): DataHealthInfo {
  return {
    label: "Prices",
    state: "fresh",
    message: "",
    dataUpdatedAt: NOW,
    ageMs: 0,
    staleTime: STALE_TIME,
    meta: null,
    ...overrides,
  };
}

function meta(overrides: Partial<ApiMeta> = {}): ApiMeta {
  return {
    updatedAt: Math.floor(NOW / 1000),
    ageSeconds: 0,
    status: "fresh",
    ...overrides,
  } as ApiMeta;
}

describe("HTTP Warning presentation", () => {
  it("removes protocol syntax but preserves commas, newlines, escapes, and machine reasons", () => {
    const first = '199 - "Quality drift (assets=USDC, USDT)\nReview \\"source\\" evidence"';
    const second = '110 api.pharos.watch "Response is stale" "Mon, 19 Oct 2026 23:00:00 GMT"';
    const raw = `${first}, ${second}`;
    expect(formatDataHealthWarning(raw)).toBe('Quality drift (assets=USDC, USDT)\nReview "source" evidence\nResponse is stale');
    expect(parseDataHealthWarnings(raw).map((entry) => entry.raw)).toEqual([first, second]);
  });

  it("keeps plain warning prose and mixed plain advisories intact", () => {
    const plain = "Source partial, totals retained\nRetry is available";
    expect(formatDataHealthWarning(plain)).toBe(plain);
    expect(formatDataHealthWarning(`199 - "Classification unavailable", ${plain}`))
      .toBe(`Classification unavailable\n${plain}`);
  });

  it.each([
    '199 - "unterminated',
    '199 - "trailing escape\\',
    '199 - "message" unexpected',
    '199 - "message""date"',
    '199 - "message" "unterminated date',
    '199 - "message" "date" "extra"',
  ])("preserves malformed warning syntax: %s", (raw) => {
    expect(formatDataHealthWarning(raw)).toBe(raw);
  });

  it("decodes empty and long escaped messages without regex backtracking", () => {
    expect(formatDataHealthWarning('199 - ""')).toBe("");
    const escaped = "\\\\".repeat(10_000);
    expect(formatDataHealthWarning(`199 - "${escaped}"`)).toBe("\\".repeat(10_000));
    const malformed = `199 - "${escaped}`;
    expect(formatDataHealthWarning(malformed)).toBe(malformed);
  });

  it("does not mutate raw metadata used by refresh and age classification", () => {
    const raw = '199 - "Latest sync-dex-liquidity run failed; serving last successful dataset (failedSources=a,b)"';
    const inputMeta = meta({ warning: raw });
    expect(formatDataHealthWarning(raw)).not.toContain("199 -");
    expect(inputMeta.warning).toBe(raw);
    expect(deriveDataHealth({
      label: "Liquidity", hasData: true, dataUpdatedAt: NOW, staleTime: STALE_TIME, meta: inputMeta,
    }, NOW).degradationReason).toBe("refresh");
  });
});

describe("deriveDataHealth", () => {
  const served = (overrides: Partial<ApiMeta>, dataUpdatedAt = NOW) =>
    ({ label: "Prices", dataUpdatedAt, staleTime: STALE_TIME, hasData: true, meta: meta(overrides) });

  it.each([
    [new ApiFetchError("/api/prices", 503, '{"error":"Data not yet available"}'), false, "unavailable", "Data is not yet available.", undefined],
    [new ApiFetchError("/api/prices", 503, '{"error":"maintenance"}'), false, "error", "Failed to load data.", undefined],
    [new Error("failed"), false, "error", "Failed to load data.", undefined],
    [new Error("failed"), true, "degraded", "Using last successful data while refresh retries.", "refresh"],
    [undefined, false, "unavailable", "Data is not yet available.", undefined],
    [undefined, true, "fresh", "Data is fresh.", undefined],
  ] as const)("preserves the complete result for error=%s and hasData=%s", (error, hasData, state, message, reason) => {
    const health = deriveDataHealth({ label: "Prices", dataUpdatedAt: NOW, staleTime: STALE_TIME, error, hasData }, NOW);
    expect(health).toStrictEqual({
      label: "Prices", state, message, dataUpdatedAt: NOW, ageMs: 0, staleTime: STALE_TIME, meta: null,
      ...(reason == null ? {} : { degradationReason: reason }),
    });
  });

  it.each([
    ["stale", "stale"],
    ["unknown", "unavailable"],
  ] as const)("keeps %s producer authority distinct from a recent successful request", (status, state) => {
    const health = deriveDataHealth({
      label: "Events",
      dataUpdatedAt: NOW,
      staleTime: STALE_TIME,
      hasData: true,
      meta: { updatedAt: null, ageSeconds: null, status, reason: "producer-unavailable", warning: "Unavailable" },
    }, NOW);
    expect(health.state).toBe(state);
    expect(health.ageMs).toBeNull();
    expect(health.dataUpdatedAt).toBe(0);
  });

  it("uses exact fresh, degraded, and stale threshold boundaries", () => {
    const stateAt = (ageMs: number) => deriveDataHealth({ label: "Prices", dataUpdatedAt: NOW - ageMs, staleTime: STALE_TIME, hasData: true }, NOW).state;
    expect([0, 8 * STALE_TIME, 8 * STALE_TIME + 1, 12 * STALE_TIME, 12 * STALE_TIME + 1].map(stateAt))
      .toEqual(["fresh", "fresh", "degraded", "degraded", "stale"]);
  });

  it.each([[7200, "degraded"], [7200.001, "stale"]] as const)("caps catch-up at 2x the stale budget (age %ss)", (ageSeconds, state) => {
    const input = { label: "Chain Data", dataUpdatedAt: NOW, staleTime: 1_800_000, hasData: true,
      meta: meta({ updatedAt: (NOW - ageSeconds * 1000) / 1000, freshBudgetSec: 1800, degradedBudgetSec: 3600 }),
      catchUp: { observedAt: NOW / 1000, sources: [{ label: "Backfill", lastSucceededAt: null }] } };
    expect(deriveDataHealth(input, NOW).state).toBe(state);
    expect(getDataHealthBoundaries(input)).toContain(NOW - ageSeconds * 1000 + 7_200_001);
  });

  it.each([
    [1800, "fresh"],
    [1800.001, "degraded"],
    [3600, "degraded"],
    [3600.001, "stale"],
    [4000, "stale"],
  ] as const)("uses served chains budgets at age %ss", (ageSeconds, state) => {
    const health = deriveDataHealth({
      label: "Chain Data",
      dataUpdatedAt: NOW,
      staleTime: 1_800_000,
      hasData: true,
      meta: meta({ updatedAt: (NOW - ageSeconds * 1000) / 1000, freshBudgetSec: 1800, degradedBudgetSec: 3600 }),
    }, NOW);
    expect(health.state).toBe(state);
  });

  it("keeps stale yield publications stale and ages hydrated generations under served budgets", () => {
    const H = 3_600_000, budgets = { freshBudgetSec: 7200, degradedBudgetSec: 14_400 };
    const input = { label: "Yield Rankings", dataUpdatedAt: NOW, staleTime: H, hasData: true, meta: meta({ updatedAt: (NOW - 2 * H) / 1000, ...budgets }) };
    expect([NOW, NOW + 1, NOW + 2 * H, NOW + 2 * H + 1].map((t) => deriveDataHealth(input, t).state)).toEqual(["fresh", "degraded", "degraded", "stale"]);
    const stale = meta({ updatedAt: (NOW - 5 * H) / 1000, ageSeconds: 18_000, ...budgets, status: "stale", warning: '110 - "Response is stale"' });
    expect(deriveDataHealth({ ...input, meta: stale }, NOW).state).toBe("stale");
  });

  it.each(["stale", "degraded"] as const)("preserves the server %s floor independently of producer age", (status) => {
    const input = { label: "Chains", dataUpdatedAt: NOW, staleTime: STALE_TIME, hasData: true, meta: meta({ status }) };
    expect(deriveDataHealth(input, NOW).state).toBe(status);
    expect(deriveDataHealth(input, NOW + 13 * STALE_TIME).state).toBe("stale");
  });

  it("falls back to legacy age bands only when served budgets are absent", () => {
    const input = { label: "Chains", dataUpdatedAt: NOW, staleTime: STALE_TIME, hasData: true, meta: meta() };
    expect(deriveDataHealth(input, NOW + 8 * STALE_TIME).state).toBe("fresh");
    expect(deriveDataHealth(input, NOW + 12 * STALE_TIME).state).toBe("degraded");
    expect(deriveDataHealth(input, NOW + 12 * STALE_TIME + 1).state).toBe("stale");
  });

  it("keeps dependency warnings separate from served age bands", () => {
    const input = {
      label: "Chains", dataUpdatedAt: NOW, staleTime: STALE_TIME, hasData: true,
      meta: meta({
        freshBudgetSec: 1800, degradedBudgetSec: 3600,
        dependencies: { reportCards: { status: "stale" as const, ageSeconds: 0 } },
      }),
    };
    expect(deriveDataHealth(input, NOW).state).toBe("degraded");
    expect(deriveDataHealth(input, NOW + 4_000_000).state).toBe("stale");
  });

  it("uses server warnings as a degradation floor", () => {
    const input = served({ updatedAt: (NOW - 120_000) / 1000, ageSeconds: 120, warning: '110 - "Response is stale"' });
    expect(deriveDataHealth(input, NOW).state).toBe("degraded");
  });

  it("distinguishes age, source, and refresh degradation reasons", () => {
    const reason = (input: Parameters<typeof deriveDataHealth>[0]) => deriveDataHealth(input, NOW).degradationReason;
    const dependency = { reportCards: { status: "degraded" as const, ageSeconds: 0 } };
    expect([
      reason({ label: "Prices", dataUpdatedAt: NOW - 9 * STALE_TIME, staleTime: STALE_TIME, hasData: true }),
      reason(served({ warning: '110 - "Response is stale"' })),
      reason(served({ warning: "upstream provider incomplete" })),
      reason(served({ dependencies: dependency })),
      reason(served({ updatedAt: Math.floor((NOW - 9 * STALE_TIME) / 1000), dependencies: dependency })),
      reason({ label: "Prices", dataUpdatedAt: NOW, staleTime: STALE_TIME, hasData: true, error: new Error("network") }),
    ]).toEqual(["age", "age", "source", "source", "age", "refresh"]);
  });

  it("classifies producer updatedAt instead of backend status or browser fetch time", () => {
    const updatedAtSec = (NOW - 18_000_000) / 1000;
    expect(deriveDataHealth(served({ updatedAt: updatedAtSec, ageSeconds: 18_000 }, NOW - 30_000), NOW))
      .toMatchObject({ state: "stale", ageMs: 18_000_000, dataUpdatedAt: updatedAtSec * 1000 });
  });

  it("preserves backend stale status as a floor without using it as a second clock", () => {
    expect(deriveDataHealth(served({ updatedAt: (NOW - 60_000) / 1000, ageSeconds: 11_700, status: "stale" }), NOW))
      .toMatchObject({ state: "stale", ageMs: 60_000 });
  });

  it("reclassifies hydrated data as time passes without a refetch", () => {
    const input = served({ updatedAt: (NOW - 8 * STALE_TIME) / 1000 });
    expect([NOW, NOW + 1].map((t) => deriveDataHealth(input, t).state)).toEqual(["fresh", "degraded"]);
  });

  it("clamps slight producer clock skew to zero age", () => {
    expect(deriveDataHealth(served({ updatedAt: (NOW + 5_000) / 1000 }), NOW)).toMatchObject({ state: "fresh", ageMs: 0 });
  });

  it("fails closed on a future-skewed producer clock instead of clamping it to a fresh age", () => {
    expect(deriveDataHealth(served({ updatedAt: (NOW + 120_000) / 1000 }), NOW)).toMatchObject({
      state: "unavailable",
      ageMs: null,
      dataUpdatedAt: 0,
    });
  });

  it("preserves server freshness when pre-hydration callers pass nowMs=0 with zero dataUpdatedAt", () => {
    const staleAt = 1_760_000_000;
    expect(deriveDataHealth({
      label: "Chains",
      dataUpdatedAt: 0,
      staleTime: 600_000,
      hasData: true,
      meta: { updatedAt: staleAt, ageSeconds: 9_000, status: "stale" },
    }, 0)).toMatchObject({
      state: "stale",
      ageMs: 9_000_000,
      dataUpdatedAt: staleAt * 1000,
    });

    expect(deriveDataHealth({
      label: "Chains",
      dataUpdatedAt: 0,
      staleTime: 600_000,
      hasData: true,
      meta: { updatedAt: staleAt, ageSeconds: null, status: "degraded" },
    }, 0)).toMatchObject({
      state: "degraded",
      ageMs: null,
      dataUpdatedAt: staleAt * 1000,
    });
  });

  it("uses a degraded dependency as a floor without overriding stale producer age", () => {
    const at = (ageMs: number) => deriveDataHealth(served({
      updatedAt: (NOW - ageMs) / 1000, dependencies: { reportCards: { status: "stale", ageSeconds: 0 } },
    }), NOW).state;
    expect([at(60_000), at(13 * STALE_TIME)]).toEqual(["degraded", "stale"]);
  });

  it("never ages served metadata without a valid producer clock from the browser receipt (R3/R6)", () => {
    const warningOnly = { ...served({}, NOW - 1_000), meta: { status: "degraded", warning: "x" } as ApiMeta };
    for (const input of [warningOnly, ...[Number.NaN, Infinity, 0].map((updatedAt) => served({ updatedAt }, NOW - 1_000))]) {
      expect(deriveDataHealth(input, NOW)).toMatchObject({ dataUpdatedAt: 0, ageMs: null, state: input === warningOnly ? "degraded" : "unavailable" });
      expect(getDataHealthBoundaries(input)).toEqual([]);
    }
    expect(deriveDataHealth({ ...warningOnly, meta: undefined }, NOW)).toMatchObject({ state: "fresh", ageMs: 1_000 });
  });

  const retrying = "Using last successful data while refresh retries.";

  it("surfaces a refresh failure while preserving backend-fresh cached data", () => {
    const input = { ...served({ updatedAt: (NOW - 120_000) / 1000, ageSeconds: 120 }, NOW - 120_000), error: new Error("network") };
    expect(deriveDataHealth(input, NOW)).toMatchObject({ state: "degraded", message: retrying, dataUpdatedAt: NOW - 120_000 });
  });

  it("keeps stale cached data stale when a refresh fails instead of lowering it to degraded", () => {
    const input = { label: "Prices", dataUpdatedAt: NOW - 13 * STALE_TIME, staleTime: STALE_TIME, error: new Error("network"), hasData: true };
    expect(deriveDataHealth(input, NOW)).toMatchObject({ state: "stale", degradationReason: "refresh", message: retrying });
  });

  it("returns error on non-503 error with no data", () => {
    const error = new ApiFetchError("/api/stablecoins", 500, null);
    expect(deriveDataHealth({ label: "Prices", dataUpdatedAt: 0, staleTime: STALE_TIME, error, hasData: false }, NOW).state).toBe("error");
  });
});

describe("mergeHealthStates", () => {
  it("picks highest-priority state and aggregates labels", () => {
    const merged = mergeHealthStates([
      healthEntry({ label: "Prices", state: "fresh", dataUpdatedAt: 10 }),
      healthEntry({ label: "Liquidity", state: "stale", dataUpdatedAt: 9, ageMs: 10 }),
      healthEntry({ label: "Report Cards", state: "degraded", dataUpdatedAt: 8, ageMs: 5 }),
    ]);

    expect(merged.state).toBe("stale");
    expect(merged.affectedLabels).toEqual(["Liquidity", "Report Cards"]);
    expect(merged.latestUpdatedAt).toBe(9);
  });

  it("ranks error above unavailable above stale", () => {
    const stale = healthEntry({ label: "Liquidity", state: "stale", dataUpdatedAt: 30 });
    const unavailable = healthEntry({ label: "Digests", state: "unavailable", dataUpdatedAt: 20 });
    const errored = healthEntry({ label: "Prices", state: "error", dataUpdatedAt: 10 });

    expect(mergeHealthStates([stale, unavailable]).state).toBe("unavailable");
    expect(mergeHealthStates([unavailable, errored]).state).toBe("error");
    expect(mergeHealthStates([errored, stale, unavailable]).state).toBe("error");
    expect(mergeHealthStates([errored, stale, unavailable]).affectedLabels).toEqual([
      "Prices",
      "Liquidity",
      "Digests",
    ]);
  });

  it("reports a fresh aggregate with no labels for empty input", () => {
    expect(mergeHealthStates([])).toEqual({ state: "fresh", affectedLabels: [], latestUpdatedAt: null });
  });

  it("does not label a stale dataset with a fresher healthy dataset timestamp", () => {
    const reportCardsUpdatedAt = Date.parse("2026-07-27T12:46:53.000Z");
    const pricesUpdatedAt = Date.parse("2026-07-27T17:45:13.000Z");

    const merged = mergeHealthStates([
      healthEntry({
        label: "Report Cards",
        state: "stale",
        dataUpdatedAt: reportCardsUpdatedAt,
        ageMs: 5 * 60 * 60_000,
      }),
      healthEntry({ label: "Prices", state: "fresh", dataUpdatedAt: pricesUpdatedAt, ageMs: 13 * 60_000 }),
    ]);

    expect(merged.state).toBe("stale");
    expect(merged.affectedLabels).toEqual(["Report Cards"]);
    expect(merged.latestUpdatedAt).toBe(reportCardsUpdatedAt);
  });

  it("reports no timestamp when every affected entry lacks one", () => {
    const merged = mergeHealthStates([
      healthEntry({ label: "Digests", state: "unavailable", dataUpdatedAt: 0, ageMs: null }),
      healthEntry({ label: "Prices", state: "fresh", dataUpdatedAt: NOW }),
    ]);

    expect(merged.state).toBe("unavailable");
    expect(merged.affectedLabels).toEqual(["Digests"]);
    expect(merged.latestUpdatedAt).toBeNull();
  });
});

describe("summarizePublicHealth", () => {
  it("groups public claims by severity while keeping reason codes in query order", () => {
    const stale = healthEntry({ state: "stale", meta: meta({ reason: "snapshot-expired" }) });
    const advisory = healthEntry({ state: "degraded", degradationReason: "source" });
    expect(summarizePublicHealth([advisory])).toBeNull();
    expect(summarizePublicHealth([advisory, stale])?.lastSuccessfulAt).toBe(NOW);
    const mixed = summarizePublicHealth([
      stale,
      advisory,
      healthEntry({ state: "error", label: "Supply history" }),
      healthEntry({ state: "unavailable", label: "Reserves" }),
    ]);
    expect(mixed).toEqual({
      state: "error",
      title: "Refresh failed",
      messages: [
        "Could not refresh Supply history.",
        "Reserves has not populated yet.",
        expect.stringMatching(/^Prices last refreshed over /),
      ],
      reasonCodes: ["snapshot-expired", "error", "unavailable"],
      lastSuccessfulAt: null,
    });
  });
});
