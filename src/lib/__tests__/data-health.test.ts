import { describe, expect, it } from "vitest";
import type { ApiMeta } from "@/lib/api";
import { ApiFetchError } from "@/lib/api";
import { deriveDataHealth, formatDataHealthWarning, getDataHealthBoundaries, mergeHealthStates, parseDataHealthWarnings, type DataHealthInfo } from "@/lib/data-health";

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
    const stateAtAge = (ageMs: number) =>
      deriveDataHealth(
        {
          label: "Prices",
          dataUpdatedAt: NOW - ageMs,
          staleTime: STALE_TIME,
          hasData: true,
        },
        NOW,
      ).state;

    expect(stateAtAge(0)).toBe("fresh");
    expect(stateAtAge(8 * STALE_TIME)).toBe("fresh");
    expect(stateAtAge(8 * STALE_TIME + 1)).toBe("degraded");
    expect(stateAtAge(12 * STALE_TIME)).toBe("degraded");
    expect(stateAtAge(12 * STALE_TIME + 1)).toBe("stale");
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
    const intervalSec = 3600;
    const input = {
      label: "Yield Rankings",
      dataUpdatedAt: NOW,
      staleTime: intervalSec * 1000,
      hasData: true,
      meta: meta({
        updatedAt: NOW / 1000 - 2 * intervalSec,
        freshBudgetSec: 2 * intervalSec,
        degradedBudgetSec: 4 * intervalSec,
      }),
    };
    expect(deriveDataHealth(input, NOW).state).toBe("fresh");
    expect(deriveDataHealth(input, NOW + 1).state).toBe("degraded");
    expect(deriveDataHealth(input, NOW + 2 * intervalSec * 1000).state).toBe("degraded");
    expect(deriveDataHealth(input, NOW + 2 * intervalSec * 1000 + 1).state).toBe("stale");
    expect(deriveDataHealth({
      ...input,
      meta: meta({
        updatedAt: NOW / 1000 - 5 * intervalSec,
        ageSeconds: 5 * intervalSec,
        freshBudgetSec: 2 * intervalSec,
        degradedBudgetSec: 4 * intervalSec,
        status: "stale",
        warning: '110 - "Response is stale"',
      }),
    }, NOW).state).toBe("stale");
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
    const health = deriveDataHealth(
      {
        label: "Prices",
        dataUpdatedAt: NOW - 2 * 60_000,
        staleTime: STALE_TIME,
        hasData: true,
        meta: meta({
          updatedAt: Math.floor((NOW - 2 * 60_000) / 1000),
          ageSeconds: 120,
          warning: '110 - "Response is stale"',
        }),
      },
      NOW,
    );

    expect(health.state).toBe("degraded");
  });

  it("distinguishes age, source, and refresh degradation reasons", () => {
    const degradedByAge = deriveDataHealth(
      { label: "Prices", dataUpdatedAt: NOW - 9 * STALE_TIME, staleTime: STALE_TIME, hasData: true },
      NOW,
    );
    const degradedByCacheWarning = deriveDataHealth(
      {
        label: "Prices",
        dataUpdatedAt: NOW,
        staleTime: STALE_TIME,
        hasData: true,
        meta: meta({ warning: '110 - "Response is stale"' }),
      },
      NOW,
    );
    const degradedBySource = deriveDataHealth(
      {
        label: "Prices",
        dataUpdatedAt: NOW,
        staleTime: STALE_TIME,
        hasData: true,
        meta: meta({ warning: "upstream provider incomplete" }),
      },
      NOW,
    );
    const degradedByDependency = deriveDataHealth(
      {
        label: "Prices",
        dataUpdatedAt: NOW,
        staleTime: STALE_TIME,
        hasData: true,
        meta: meta({ dependencies: { reportCards: { status: "degraded", ageSeconds: 0 } } }),
      },
      NOW,
    );
    const degradedByAgeAndDependency = deriveDataHealth(
      {
        label: "Prices",
        dataUpdatedAt: NOW - 9 * STALE_TIME,
        staleTime: STALE_TIME,
        hasData: true,
        meta: meta({
          updatedAt: Math.floor((NOW - 9 * STALE_TIME) / 1000),
          dependencies: { reportCards: { status: "degraded", ageSeconds: 0 } },
        }),
      },
      NOW,
    );
    const failedRefresh = deriveDataHealth(
      {
        label: "Prices",
        dataUpdatedAt: NOW,
        staleTime: STALE_TIME,
        hasData: true,
        error: new Error("network"),
      },
      NOW,
    );

    expect(degradedByAge.degradationReason).toBe("age");
    expect(degradedByCacheWarning.degradationReason).toBe("age");
    expect(degradedBySource.degradationReason).toBe("source");
    expect(degradedByDependency.degradationReason).toBe("source");
    expect(degradedByAgeAndDependency.degradationReason).toBe("age");
    expect(failedRefresh.degradationReason).toBe("refresh");
  });

  it("classifies producer updatedAt instead of backend status or browser fetch time", () => {
    const producerUpdatedAtSec = Math.floor((NOW - 5 * 60 * 60_000) / 1000);
    const health = deriveDataHealth(
      {
        label: "Depeg Events",
        dataUpdatedAt: NOW - 30_000,
        staleTime: STALE_TIME,
        hasData: true,
        meta: meta({ updatedAt: producerUpdatedAtSec, ageSeconds: 18_000 }),
      },
      NOW,
    );

    expect(health.state).toBe("stale");
    expect(health.ageMs).toBe(NOW - producerUpdatedAtSec * 1000);
    expect(health.dataUpdatedAt).toBe(producerUpdatedAtSec * 1000);
  });

  it("preserves backend stale status as a floor without using it as a second clock", () => {
    const health = deriveDataHealth(
      {
        label: "Prices",
        dataUpdatedAt: NOW,
        staleTime: STALE_TIME,
        hasData: true,
        meta: meta({ updatedAt: (NOW - 60_000) / 1000, ageSeconds: 13 * 15 * 60, status: "stale" }),
      },
      NOW,
    );

    expect(health.state).toBe("stale");
    expect(health.ageMs).toBe(60_000);
  });

  it("reclassifies hydrated data as time passes without a refetch", () => {
    const updatedAt = NOW - 8 * STALE_TIME;
    const input = {
      label: "Prices",
      dataUpdatedAt: NOW,
      staleTime: STALE_TIME,
      hasData: true,
      meta: meta({ updatedAt: updatedAt / 1000 }),
    };

    expect(deriveDataHealth(input, NOW).state).toBe("fresh");
    expect(deriveDataHealth(input, NOW + 1).state).toBe("degraded");
  });

  it("clamps slight producer clock skew to zero age", () => {
    const health = deriveDataHealth(
      {
        label: "Chains",
        dataUpdatedAt: NOW,
        staleTime: STALE_TIME,
        hasData: true,
        meta: meta({ updatedAt: (NOW + 5_000) / 1000 }),
      },
      NOW,
    );

    expect(health.state).toBe("fresh");
    expect(health.ageMs).toBe(0);
  });

  it("uses a degraded dependency as a floor without overriding stale producer age", () => {
    const buildHealth = (ageMs: number) =>
      deriveDataHealth(
        {
          label: "Chains",
          dataUpdatedAt: NOW,
          staleTime: STALE_TIME,
          hasData: true,
          meta: meta({
            updatedAt: (NOW - ageMs) / 1000,
            dependencies: { reportCards: { status: "stale", ageSeconds: 0 } },
          }),
        },
        NOW,
      );

    expect(buildHealth(60_000).state).toBe("degraded");
    expect(buildHealth(13 * STALE_TIME).state).toBe("stale");
  });

  it("preserves warning-only degraded state without inventing an age", () => {
    const health = deriveDataHealth(
      {
        label: "Daily Digest",
        dataUpdatedAt: 0,
        staleTime: 24 * 60 * 60_000,
        hasData: true,
        meta: { status: "degraded", warning: '110 - "Response is degraded"' } as ApiMeta,
      },
      NOW,
    );

    expect(health).toMatchObject({
      state: "degraded",
      dataUpdatedAt: 0,
      ageMs: null,
      meta: {
        status: "degraded",
        warning: '110 - "Response is degraded"',
      },
    });
  });

  it("surfaces a refresh failure while preserving backend-fresh cached data", () => {
    const updatedAtMs = NOW - 2 * 60_000;
    const health = deriveDataHealth(
      {
        label: "Mint/Burn Flows",
        dataUpdatedAt: updatedAtMs,
        staleTime: 60 * 60_000,
        error: new Error("network"),
        hasData: true,
        meta: meta({ updatedAt: Math.floor(updatedAtMs / 1000), ageSeconds: 120 }),
      },
      NOW,
    );

    expect(health.state).toBe("degraded");
    expect(health.message).toBe("Using last successful data while refresh retries.");
    expect(health.dataUpdatedAt).toBe(Math.floor(updatedAtMs / 1000) * 1000);
  });

  it("keeps stale cached data stale when a refresh fails instead of lowering it to degraded", () => {
    const health = deriveDataHealth(
      {
        label: "Prices",
        dataUpdatedAt: NOW - 13 * STALE_TIME,
        staleTime: STALE_TIME,
        error: new Error("network"),
        hasData: true,
      },
      NOW,
    );

    expect(health.state).toBe("stale");
    expect(health.degradationReason).toBe("refresh");
    expect(health.message).toBe("Using last successful data while refresh retries.");
  });

  it("returns error on non-503 error with no data", () => {
    const health = deriveDataHealth(
      {
        label: "Prices",
        dataUpdatedAt: 0,
        staleTime: STALE_TIME,
        error: new ApiFetchError("/api/stablecoins", 500, null),
        hasData: false,
      },
      NOW,
    );

    expect(health.state).toBe("error");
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
