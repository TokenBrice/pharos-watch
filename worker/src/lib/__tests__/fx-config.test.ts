import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FX_RATE_BOUNDS } from "@shared/lib/peg-price-bounds";
import { PEG_CURRENCY_VALUES } from "@shared/types/core";
import { getPegTaxonomyByCurrency } from "@shared/lib/peg-taxonomy";
import { EXPECTED_FX_PEG_KEYS, PRIMARY_PEG_TYPE_TO_CURRENCY_PAIRS, SECONDARY_PEG_TYPE_TO_CURRENCY_PAIRS, invertUnitsPerUsd, isValidFxRate, PRIMARY_CURRENCY_TO_PEG, REALTIME_FX_CURRENCY_TO_PEG, SECONDARY_FX_CURRENCY_TO_PEG } from "../fx-config";
import { getNaturalFxCadence, inferFxSourceCadence } from "../fx-cadence";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { sha256Hex } from "@shared/lib/sha256";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type { D1PreparedStatement } from "@shared/types/cloudflare-runtime";
import { setCacheIfNewer } from "../db-cache";
import {
  buildFxCacheStatus,
  getEcbFixingClocks,
  getFxReferenceTypeFromState,
  getFxSourceStatus,
  hydrateFxRateState,
  loadFxRateState,
  persistFxRateState,
  type FxRateState,
  type FxRatesMeta,
  type FxRateSourceMode,
} from "../fx-rate-state";
import { fetchRealtimeFxRates } from "../fx-realtime";
import { FxSyncRunState } from "../../cron/sync-fx-rates-helpers";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { canCarryForwardFxRates, inheritFxSourceMetadata } from "../fx-source-metadata";
import type { FxSourceCadence } from "../fx-cadence";

describe("fx-config currency maps", () => {
  it("covers every schema fiat FX peg with a live source and realtime recovery", () => {
    for (const currency of PEG_CURRENCY_VALUES) {
      const peg = getPegTaxonomyByCurrency(currency)!;
      if (peg.pegClass !== "fiat_fx") continue;
      const sourcePeg = PRIMARY_CURRENCY_TO_PEG[currency] ?? SECONDARY_FX_CURRENCY_TO_PEG[currency.toLowerCase()];
      expect(sourcePeg, `${currency} daily FX source`).toBe(peg.canonicalPegType);
      expect(REALTIME_FX_CURRENCY_TO_PEG[currency], `${currency} realtime FX source`).toBe(peg.canonicalPegType);
      expect(EXPECTED_FX_PEG_KEYS).toContain(peg.canonicalPegType);
    }
  });

  it.each([
    ["peggedCZK", 21.8],
    ["peggedPLN", 3.8998],
    ["peggedAED", 3.6725],
    ["peggedNZD", 1.7],
  ] as const)("rejects inverted and dollar-normalized %s provider mistakes", (pegKey, unitsPerUsd) => {
    expect(isValidFxRate(pegKey, invertUnitsPerUsd(unitsPerUsd))).toBe(true);
    expect(isValidFxRate(pegKey, unitsPerUsd)).toBe(false);
    expect(isValidFxRate(pegKey, 1)).toBe(false);
  });

  it("SECONDARY (lowercase keys) and REALTIME (uppercase keys) agree on the same currencies", () => {
    for (const [lowerKey, pegValue] of Object.entries(SECONDARY_FX_CURRENCY_TO_PEG)) {
      const upperKey = lowerKey.toUpperCase();
      expect(REALTIME_FX_CURRENCY_TO_PEG[upperKey], `missing ${upperKey} in REALTIME`).toBe(pegValue);
    }
  });

  it("SECONDARY keys are lowercase and REALTIME keys are uppercase", () => {
    for (const key of Object.keys(SECONDARY_FX_CURRENCY_TO_PEG)) {
      expect(key).toBe(key.toLowerCase());
    }
    for (const key of Object.keys(REALTIME_FX_CURRENCY_TO_PEG)) {
      expect(key).toBe(key.toUpperCase());
    }
  });

  it("every expected peg key has sanity bounds so isValidFxRate fails closed", () => {
    for (const pegKey of EXPECTED_FX_PEG_KEYS) {
      const bounds = FX_RATE_BOUNDS[pegKey];
      expect(bounds, `missing FX_RATE_BOUNDS for ${pegKey}`).toBeDefined();
      expect(bounds![0]).toBeGreaterThan(0);
      expect(bounds![1]).toBeGreaterThan(bounds![0]);
    }

    for (const [pegKey, unitsPerUsd] of [
      ["peggedVND", 26_000],
      ["peggedIDR", 15_800],
      ["peggedCOP", 3_200],
    ] as const) {
      const exact = 1 / unitsPerUsd;
      const inverted = invertUnitsPerUsd(unitsPerUsd);
      const bounds = FX_RATE_BOUNDS[pegKey]!;
      expect(inverted).toBe(exact);
      expect(Math.abs(inverted - exact) / exact).toBe(0);
      expect(inverted).toBeGreaterThanOrEqual(bounds[0]);
      expect(inverted).toBeLessThanOrEqual(bounds[1]);
    }
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => invertUnitsPerUsd(invalid)).toThrow(RangeError);
    }
  });
});

describe("fx cadence classification", () => {
  // The declared provider pairs, not the derived Records, are the source of
  // truth for which source serves a peg; iterating them keeps the assertion
  // from restating fx-cadence.ts's own Set construction.
  it.each(PRIMARY_PEG_TYPE_TO_CURRENCY_PAIRS.map(([pegKey]) => pegKey))(
    "classifies %s as business-daily",
    (pegKey) => {
      expect(getNaturalFxCadence(pegKey)).toBe("business-daily");
      expect(inferFxSourceCadence(pegKey)).toBe("business-daily");
    },
  );

  it.each(SECONDARY_PEG_TYPE_TO_CURRENCY_PAIRS.map(([pegKey]) => pegKey))(
    "classifies %s as calendar-daily",
    (pegKey) => {
      expect(getNaturalFxCadence(pegKey)).toBe("calendar-daily");
      expect(inferFxSourceCadence(pegKey)).toBe("calendar-daily");
    },
  );

  it("keeps the two daily providers on disjoint peg sets so precedence cannot hide a duplicate", () => {
    const declared = [
      ...PRIMARY_PEG_TYPE_TO_CURRENCY_PAIRS.map(([pegKey]) => pegKey),
      ...SECONDARY_PEG_TYPE_TO_CURRENCY_PAIRS.map(([pegKey]) => pegKey),
    ];
    expect(new Set(declared).size).toBe(declared.length);
    expect(new Set(declared)).toEqual(new Set(EXPECTED_FX_PEG_KEYS));
  });

  it.each(["peggedUSD", "peggedGOLD", "peggedSILVER", "peggedUNKNOWN"])(
    "classifies %s as intraday by default",
    (pegKey) => {
      expect(getNaturalFxCadence(pegKey)).toBeNull();
      expect(inferFxSourceCadence(pegKey)).toBe("intraday");
    },
  );

  it("preserves explicit cadence before the natural default", () => {
    expect(inferFxSourceCadence("peggedEUR", "calendar-daily")).toBe("calendar-daily");
    expect(inferFxSourceCadence("peggedEUR", "business-daily")).toBe("business-daily");
  });
});

function buildState(meta: Record<string, unknown>, rates: Record<string, number>) {
  const nowSec = Math.floor(Date.now() / 1000);
  return hydrateFxRateState(
    { value: JSON.stringify(rates), updatedAt: nowSec - 60 },
    { value: JSON.stringify(meta), updatedAt: nowSec - 60 },
  );
}

describe("fx-rate-state cadence-aware freshness", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["2026-11-13", "13:10", "15:00"],
    ["2026-06-12", "12:10", "14:00"],
  ])("stamps the %s fixing at the local concertation and separate publication", (day, observed, published) => {
    const sec = (clock: string) => Date.parse(`${day}T${clock}:00Z`) / 1000;
    expect(getEcbFixingClocks(day, sec("10:00"))).toBeNull();
    expect(getEcbFixingClocks(day, sec(observed))).toEqual({ observedAtSec: sec(observed), publishedAtSec: undefined });
    expect(getEcbFixingClocks(day, sec(published))).toEqual({ observedAtSec: sec(observed), publishedAtSec: sec(published) });
  });

  it("uses the legacy UTC cutoff for a verified legacy ECB fixing and Berlin for a clocked fixing", () => {
    const observedAtSec = Date.parse("2026-11-16T13:10:00Z") / 1000;
    vi.setSystemTime(new Date("2026-11-18T14:59:00Z"));
    const rates = { peggedEUR: 1.10 };
    const legacyMeta = {
      usableSyncAt: Date.now() / 1000 - 60, ratesSha256: sha256Hex(JSON.stringify(rates)), mode: "live",
      sources: { frankfurter: "ok" }, sourceUpdatedAtByPeg: { peggedEUR: observedAtSec },
      sourceModeByPeg: { peggedEUR: "live" }, sourceCadenceByPeg: { peggedEUR: "business-daily" },
      sourceDateByPeg: { peggedEUR: "2026-11-16" },
    };
    const legacy = buildState(legacyMeta, rates);
    const clocked = buildState({ ...legacyMeta, observations: { peggedEUR: {
      pegKey: "peggedEUR", usdPerUnit: 1.10, observedAtSec, cadence: "business-daily", source: "frankfurter",
    } } }, rates);
    expect(legacy?.metadataIdentity).toBe("verified");
    expect(clocked?.observations?.peggedEUR).toBeDefined();
    for (const [time, legacyType, clockedType] of [
      ["14:59", "fresh", "fresh"], ["15:01", "fresh", "stale"], ["16:00", "stale", "stale"],
    ] as const) {
      const now = Date.parse(`2026-11-18T${time}:00Z`) / 1000;
      expect(getFxReferenceTypeFromState(legacy, "peggedEUR", 21600, now)).toBe(legacyType);
      expect(getFxReferenceTypeFromState(clocked, "peggedEUR", 21600, now)).toBe(clockedType);
    }
  });


  it.each(["business-daily", "calendar-daily"] as const)(
    "rejects persisted future and impossible source days for %s", (cadence) => {
      vi.setSystemTime(new Date("2026-03-11T08:00:00Z"));
      const now = Math.floor(Date.now() / 1000);
      for (const sourceDate of ["2099-01-01", "2026-03-12", "2026-02-30"]) {
        const state = buildState({
          usableSyncAt: now - 60, mode: "live", consecutiveFallbackRuns: 0,
          sourceUpdatedAtByPeg: { peggedEUR: now - 60 },
          sourceModeByPeg: { peggedEUR: "live" },
          sourceCadenceByPeg: { peggedEUR: cadence },
          sourceDateByPeg: { peggedEUR: sourceDate },
        }, { peggedEUR: 1.08 });
        expect(getFxReferenceTypeFromState(state, "peggedEUR", 21600, now)).toBe("none");
        expect(getFxSourceStatus(now - 60, "live", now, { pegKey: "peggedEUR", cadence, sourceDate })).toBe("none");
        expect(buildFxCacheStatus(state, 1800, now).cacheStatus.sourceStatus).not.toBe("fresh");
      }
    },
  );

  it("admits today's date-only source before its nominal publication hour", () => {
    vi.setSystemTime(new Date("2026-03-11T08:00:00Z"));
    const now = Math.floor(Date.now() / 1000);
    expect(getFxSourceStatus(now, "live", now, {
      pegKey: "peggedEUR", cadence: "business-daily", sourceDate: "2026-03-11",
    })).toBe("fresh");
  });

  it.each(["sourceLastSuccessAtBySource", "sourceLastSuccessAt"])(
    "hydrates source-success aliases once from %s", (field) => {
      const state = buildState({
        [field]: {
          "secondary:jsdelivr": 123.9, jsdelivr: 456, fawazahmed0: 789,
          "pages.dev": 234, "jsdelivr-versioned": 345, "openexchange-rates": 456,
          "gold-api.com": 567, "chainlink-feeds": 678, unknown: 999,
        },
      }, { peggedEUR: 1.08 });
      expect(state?.sourceLastSuccessAtBySource).toEqual({
        "secondary:jsdelivr": 123, "secondary:pages.dev": 234, "secondary:jsdelivr-versioned": 345,
        openExchangeRates: 456, metals: 567, chainlink: 678,
      });
    },
  );

  it.each([null, [], "bad", { chainlink: {}, metals: -1, openExchangeRates: "123" }].map((value) => ({ value })))(
    "drops malformed source-success metadata $value", ({ value }) => {
      expect(buildState({ sourceLastSuccessAtBySource: value }, { peggedEUR: 1.08 })?.sourceLastSuccessAtBySource).toEqual({});
    },
  );

  it("does not attach source-success metadata from a rejected generation", () => {
    const state = hydrateFxRateState(
      { value: JSON.stringify({ peggedEUR: 1.08 }), updatedAt: 100 },
      { value: JSON.stringify({ sourceLastSuccessAtBySource: { chainlink: 999 } }), updatedAt: 99 },
    );
    expect(state?.metadataIdentity).toBe("generation-mismatch");
    expect(state?.sourceLastSuccessAtBySource).toEqual({});
  });
  it.each([
    ["keeps business-daily references fresh before the next publish window", {
      clock: "2026-03-11T08:00:00Z",
      hoursSinceObservation: 16,
      observationDate: "2026-03-10",
    }],
    ["keeps Friday business-daily references fresh through the weekend", {
      clock: "2026-03-15T12:00:00Z",
      hoursSinceObservation: 44,
      observationDate: "2026-03-13",
    }],
  ])("%s", (_title, { clock, hoursSinceObservation, observationDate }) => {
    vi.setSystemTime(new Date(clock));
    const nowSec = Math.floor(Date.now() / 1000);
    const state = buildState(
      {
        usableSyncAt: nowSec - 60,
        mode: "live",
        sourceUpdatedAtByPeg: { peggedEUR: nowSec - (hoursSinceObservation * 3600) },
        sourceModeByPeg: { peggedEUR: "live" },
        sourceCadenceByPeg: { peggedEUR: "business-daily" },
        sourceDateByPeg: { peggedEUR: observationDate },
        consecutiveFallbackRuns: 0,
      },
      { peggedEUR: 1.08 },
    );

    expect(state).not.toBeNull();
    expect(getFxReferenceTypeFromState(state, "peggedEUR", 6 * 3600, nowSec)).toBe("fresh");
    expect(buildFxCacheStatus(state, 1800, nowSec).cacheStatus.sourceStatus).toBe("fresh");
  });

  it("keeps business-daily references fresh through TARGET closing days", () => {
    // The ECB page still shows 2026-04-02 on Easter Monday because both
    // 2026-04-03 (Good Friday) and 2026-04-06 (Easter Monday) are TARGET
    // closing days and therefore not publish days.
    vi.setSystemTime(new Date("2026-04-06T19:00:00Z"));
    const nowSec = Math.floor(Date.now() / 1000);
    const state = buildState(
      {
        usableSyncAt: nowSec - 60,
        mode: "live",
        sourceUpdatedAtByPeg: { peggedAUD: nowSec - (48 * 3600) },
        sourceModeByPeg: { peggedAUD: "live" },
        sourceCadenceByPeg: { peggedAUD: "business-daily" },
        sourceDateByPeg: { peggedAUD: "2026-04-02" },
        consecutiveFallbackRuns: 0,
      },
      { peggedAUD: 0.64 },
    );

    expect(state).not.toBeNull();
    expect(getFxReferenceTypeFromState(state, "peggedAUD", 6 * 3600, nowSec)).toBe("fresh");
    expect(buildFxCacheStatus(state, 1800, nowSec).cacheStatus.sourceStatus).toBe("fresh");
  });

  it("flags 1 missed business-daily publish as degraded", () => {
    vi.setSystemTime(new Date("2026-04-07T18:00:00Z"));
    const nowSec = Math.floor(Date.now() / 1000);
    const state = buildState(
      {
        usableSyncAt: nowSec - 60,
        mode: "live",
        sourceUpdatedAtByPeg: { peggedAUD: nowSec - (5 * DAY_SECONDS) },
        sourceModeByPeg: { peggedAUD: "live" },
        sourceCadenceByPeg: { peggedAUD: "business-daily" },
        sourceDateByPeg: { peggedAUD: "2026-04-02" },
        consecutiveFallbackRuns: 0,
      },
      { peggedAUD: 0.64 },
    );

    expect(state).not.toBeNull();
    expect(buildFxCacheStatus(state, 1800, nowSec).cacheStatus.sourceStatus).toBe("degraded");
  });

  it("flags 2 missed business-daily publishes as stale", () => {
    vi.setSystemTime(new Date("2026-04-08T18:00:00Z"));
    const nowSec = Math.floor(Date.now() / 1000);
    const state = buildState(
      {
        usableSyncAt: nowSec - 60,
        mode: "live",
        sourceUpdatedAtByPeg: { peggedAUD: nowSec - (6 * DAY_SECONDS) },
        sourceModeByPeg: { peggedAUD: "live" },
        sourceCadenceByPeg: { peggedAUD: "business-daily" },
        sourceDateByPeg: { peggedAUD: "2026-04-02" },
        consecutiveFallbackRuns: 0,
      },
      { peggedAUD: 0.64 },
    );

    expect(state).not.toBeNull();
    expect(getFxReferenceTypeFromState(state, "peggedAUD", 6 * 3600, nowSec)).toBe("stale");
    expect(buildFxCacheStatus(state, 1800, nowSec).cacheStatus.sourceStatus).toBe("stale");
  });

  it("keeps intraday degradation visible in health while treating it as stale for strict reference checks", () => {
    vi.setSystemTime(new Date("2026-03-11T08:00:00Z"));
    const nowSec = Math.floor(Date.now() / 1000);
    const state = buildState(
      {
        usableSyncAt: nowSec - 60,
        mode: "cached-fallback",
        sourceUpdatedAtByPeg: { peggedGOLD: nowSec - (8 * 3600) },
        sourceModeByPeg: { peggedGOLD: "cached" },
        sourceCadenceByPeg: { peggedGOLD: "intraday" },
        sourceDateByPeg: { peggedGOLD: null },
        consecutiveFallbackRuns: 1,
      },
      { peggedGOLD: 2900 },
    );

    expect(state).not.toBeNull();
    expect(getFxReferenceTypeFromState(state, "peggedGOLD", 6 * 3600, nowSec)).toBe("stale");
    expect(buildFxCacheStatus(state, 1800, nowSec).cacheStatus.sourceStatus).toBe("degraded");
  });

  it("keeps malformed metadata rates usable but never attaches fabricated provenance", () => {
    vi.setSystemTime(new Date("2026-03-11T08:00:00Z"));
    const nowSec = Math.floor(Date.now() / 1000);

    const state = hydrateFxRateState(
      { value: JSON.stringify({ peggedEUR: 1.08 }), updatedAt: nowSec - 60 },
      { value: "{bad json", updatedAt: nowSec - 60 },
    );

    expect(state).not.toBeNull();
    expect(state?.metadataIdentity).toBe("malformed");
    expect(state?.rates).toEqual({ peggedEUR: 1.08 });
    // The rates row's own publication clock remains the cache age...
    expect(state?.usableSyncAt).toBe(nowSec - 60);
    // ...but it is never substituted for a source observation time.
    expect(state?.sourceUpdatedAtByPeg.peggedEUR).toBeNull();
    expect(state?.sourceModeByPeg.peggedEUR).toBeUndefined();
    expect(getFxReferenceTypeFromState(state, "peggedEUR", 6 * 3600, nowSec)).toBe("stale");
  });

  it("returns null when the rates cache JSON is malformed", () => {
    const state = hydrateFxRateState(
      { value: "{bad json", updatedAt: 1_700_000_000 },
      null,
    );

    expect(state).toBeNull();
  });
});

const NOW_SEC = Math.floor(Date.parse("2026-03-11T08:00:00Z") / 1000);

function liveMeta(syncAt: number, sourceUpdatedAt: number | null = syncAt - 60): FxRatesMeta {
  return {
    usableSyncAt: syncAt,
    mode: "live",
    sourceUpdatedAtByPeg: { peggedEUR: sourceUpdatedAt },
    sourceModeByPeg: { peggedEUR: "live" },
    sourceCadenceByPeg: { peggedEUR: "intraday" },
    sourceDateByPeg: { peggedEUR: null },
    consecutiveFallbackRuns: 0,
  };
}

function verifiedRows(rates: Record<string, number>, meta: FxRatesMeta, updatedAt: number) {
  const ratesValue = JSON.stringify(rates);
  return {
    rates: { value: ratesValue, updatedAt },
    meta: { value: JSON.stringify({ ...meta, ratesSha256: sha256Hex(ratesValue) }), updatedAt },
  };
}

describe("fx-rate-state generation identity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SEC * 1000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });
  it.each([61, 3600])("rejects future publication clocks instead of grading age zero healthy (+%ss)", (futureSec) => {
    const rates = Object.fromEntries(EXPECTED_FX_PEG_KEYS.map((key) => [key, 1]));
    const meta = liveMeta(NOW_SEC + futureSec);
    for (const key of EXPECTED_FX_PEG_KEYS) {
      meta.sourceUpdatedAtByPeg[key] = NOW_SEC - 120;
      meta.sourceModeByPeg[key] = "live";
      meta.sourceCadenceByPeg![key] = "intraday";
    }
    const rows = verifiedRows(rates, meta, NOW_SEC + futureSec);
    const state = hydrateFxRateState(rows.rates, rows.meta);
    expect(buildFxCacheStatus(state, 1800, NOW_SEC)).toMatchObject({
      statusFloor: "stale", cacheStatus: { healthy: false, ageSeconds: null, timestampReason: "future-timestamp" },
    });
  });
  it("retains the canonical allowed publication skew without a negative age", () => {
    const rows = verifiedRows({ peggedEUR: 1 }, liveMeta(NOW_SEC + 60, NOW_SEC - 120), NOW_SEC + 60);
    expect(buildFxCacheStatus(hydrateFxRateState(rows.rates, rows.meta), 1800, NOW_SEC).cacheStatus)
      .toMatchObject({ ageSeconds: 0, timestampReason: undefined });
  });

  it("admits a digest-verified pair as one generation", () => {
    const rates = Object.fromEntries(EXPECTED_FX_PEG_KEYS.map((key) => [key, key === "peggedEUR" ? 1.08 : 1]));
    const meta = liveMeta(NOW_SEC - 60);
    for (const key of EXPECTED_FX_PEG_KEYS) {
      meta.sourceUpdatedAtByPeg[key] = NOW_SEC - 120;
      meta.sourceModeByPeg[key] = "live";
      meta.sourceCadenceByPeg![key] = "intraday";
    }
    const rows = verifiedRows(rates, meta, NOW_SEC - 60);
    const state = hydrateFxRateState(rows.rates, rows.meta);

    expect(state?.metadataIdentity).toBe("verified");
    expect(getFxReferenceTypeFromState(state, "peggedEUR", 6 * 3600, NOW_SEC)).toBe("fresh");
    expect(buildFxCacheStatus(state, 1800, NOW_SEC)).toMatchObject({
      statusFloor: "healthy",
      cacheStatus: { healthy: true, degraded: false, degradedReason: null, sourceStatus: "fresh" },
    });
  });

  it("cannot report healthy FX status for incomplete expected coverage despite fresh present observations", () => {
    const rows = verifiedRows({ peggedEUR: 1.08 }, liveMeta(NOW_SEC - 60), NOW_SEC - 60);
    const state = hydrateFxRateState(rows.rates, rows.meta);
    expect(getFxReferenceTypeFromState(state, "peggedEUR", 6 * 3600, NOW_SEC)).toBe("fresh");
    expect(buildFxCacheStatus(state, 1800, NOW_SEC)).toMatchObject({
      statusFloor: "degraded",
      cacheStatus: { healthy: false, degraded: true, sourceStatus: "fresh" },
    });
    expect(buildFxCacheStatus(state, 1800, NOW_SEC).cacheStatus.degradedReason)
      .toContain("incomplete-expected-fx-coverage:");
    expect(buildFxCacheStatus(state, 1800, NOW_SEC).warning).toContain("peggedGBP");
  });

  it.each([
    ["the metadata row belongs to an older publication", NOW_SEC - 1_860, undefined],
    ["the metadata row belongs to a newer publication", NOW_SEC - 30, undefined],
    // Same clock second, different run: only the content digest can tell them apart.
    ["an identical-second run published different rates", NOW_SEC - 60, { peggedEUR: 1.2 }],
  ] as const)("rejects the pair when %s", (_label, metaUpdatedAt, digestRates) => {
    const ratesValue = JSON.stringify({ peggedEUR: 1.08 });
    const state = hydrateFxRateState(
      { value: ratesValue, updatedAt: NOW_SEC - 60 },
      {
        value: JSON.stringify({
          ...liveMeta(metaUpdatedAt),
          ratesSha256: sha256Hex(digestRates ? JSON.stringify(digestRates) : ratesValue),
        }),
        updatedAt: metaUpdatedAt,
      },
    );

    expect(state?.metadataIdentity).toBe("generation-mismatch");
    expect(state?.rates).toEqual({ peggedEUR: 1.08 });
    expect(state?.usableSyncAt).toBe(NOW_SEC - 60);
    expect(state?.sourceUpdatedAtByPeg.peggedEUR).toBeNull();
    expect(getFxReferenceTypeFromState(state, "peggedEUR", 6 * 3600, NOW_SEC)).toBe("stale");
    expect(buildFxCacheStatus(state, 1800, NOW_SEC)).toMatchObject({
      statusFloor: "degraded",
      cacheStatus: {
        healthy: false,
        degraded: true,
        degradedReason: "fx-metadata-generation-mismatch",
        sourceStatus: "degraded",
      },
    });
  });

  it.each([
    ["rejects a legacy pre-digest metadata row whose timestamp does not match the rates row", {
      metadataAge: 1_860,
      identity: "generation-mismatch",
      reference: "stale",
    }],
    ["admits a legacy pre-digest pair only when both rows share one publication clock", {
      metadataAge: 60,
      identity: "legacy-timestamp",
      reference: "fresh",
    }],
  ])("%s", (_title, { metadataAge, identity, reference }) => {
    const state = hydrateFxRateState(
      { value: JSON.stringify({ peggedEUR: 1.08 }), updatedAt: NOW_SEC - 60 },
      { value: JSON.stringify(liveMeta(NOW_SEC - metadataAge)), updatedAt: NOW_SEC - metadataAge },
    );

    expect(state?.metadataIdentity).toBe(identity);
    expect(getFxReferenceTypeFromState(state, "peggedEUR", 6 * 3600, NOW_SEC)).toBe(reference);
  });

  it("treats a corrupt digest as malformed metadata", () => {
    const state = hydrateFxRateState(
      { value: JSON.stringify({ peggedEUR: 1.08 }), updatedAt: NOW_SEC - 60 },
      { value: JSON.stringify({ ...liveMeta(NOW_SEC - 60), ratesSha256: "not-a-digest" }), updatedAt: NOW_SEC - 60 },
    );

    expect(state?.metadataIdentity).toBe("malformed");
    expect(buildFxCacheStatus(state, 1800, NOW_SEC).cacheStatus.degradedReason).toBe("fx-metadata-malformed");
  });

  it("never reports missing metadata as healthy even when the rates row is seconds old", () => {
    const state = hydrateFxRateState({ value: JSON.stringify({ peggedEUR: 1.08 }), updatedAt: NOW_SEC - 5 }, null);

    expect(state?.metadataIdentity).toBe("missing");
    expect(buildFxCacheStatus(state, 1800, NOW_SEC)).toMatchObject({
      statusFloor: "degraded",
      cacheStatus: { healthy: false, degraded: true, degradedReason: "fx-metadata-missing" },
    });
  });
});

describe("fx-rate-state shared per-peg admission", () => {
  function stateWith(meta: Partial<FxRatesMeta>, rates: Record<string, number>): FxRateState | null {
    const rows = verifiedRows(rates, {
      usableSyncAt: NOW_SEC - 60,
      mode: "live",
      sourceUpdatedAtByPeg: {},
      sourceModeByPeg: {},
      consecutiveFallbackRuns: 0,
      ...meta,
    }, NOW_SEC - 60);
    return hydrateFxRateState(rows.rates, rows.meta);
  }

  it("degrades health for a live metal without a source time, matching the pricing verdict", () => {
    const state = stateWith({
      sourceUpdatedAtByPeg: { peggedEUR: NOW_SEC - 600, peggedGOLD: null },
      sourceModeByPeg: { peggedEUR: "live", peggedGOLD: "live" },
      sourceCadenceByPeg: { peggedEUR: "intraday", peggedGOLD: "intraday" },
    }, { peggedEUR: 1.08, peggedGOLD: 2900 });

    expect(getFxReferenceTypeFromState(state, "peggedGOLD", 6 * 3600, NOW_SEC)).toBe("none");
    expect(getFxReferenceTypeFromState(state, "peggedEUR", 6 * 3600, NOW_SEC)).toBe("fresh");
    const status = buildFxCacheStatus(state, 1800, NOW_SEC);
    expect(status).toMatchObject({
      statusFloor: "degraded",
      cacheStatus: {
        healthy: false,
        degraded: true,
        degradedReason: "fx-source-provenance-unknown:peggedGOLD=source-time-missing",
        sourceStatus: "degraded",
      },
    });
    expect(status.warning).toContain("peggedGOLD (source-time-missing)");
  });

  it("names every peg without provenance and keeps a stale peg's stale verdict", () => {
    const state = stateWith({
      sourceUpdatedAtByPeg: { peggedEUR: NOW_SEC - 30 * 3600, peggedJPY: NOW_SEC - 60, peggedCHF: NOW_SEC + 3600 },
      sourceModeByPeg: { peggedEUR: "live", peggedCHF: "live" },
      sourceCadenceByPeg: { peggedEUR: "intraday", peggedJPY: "intraday", peggedCHF: "intraday" },
    }, { peggedEUR: 1.08, peggedJPY: 0.0067, peggedCHF: 1.1 });

    expect(getFxReferenceTypeFromState(state, "peggedJPY", 6 * 3600, NOW_SEC)).toBe("none");
    expect(getFxReferenceTypeFromState(state, "peggedCHF", 6 * 3600, NOW_SEC)).toBe("none");
    expect(buildFxCacheStatus(state, 1800, NOW_SEC)).toMatchObject({
      statusFloor: "stale",
      cacheStatus: {
        healthy: false,
        sourceStatus: "stale",
        degradedReason: "fx-source-provenance-unknown:peggedJPY=source-provenance-missing,peggedCHF=source-time-future",
      },
    });
  });

  it("applies the shared 60s skew boundary to per-peg source clocks independently of publication time", () => {
    const admissible = stateWith({
      sourceUpdatedAtByPeg: { peggedEUR: NOW_SEC + 60 },
      sourceModeByPeg: { peggedEUR: "live" },
      sourceCadenceByPeg: { peggedEUR: "intraday" },
    }, { peggedEUR: 1.08 });
    expect(buildFxCacheStatus(admissible, 1800, NOW_SEC).cacheStatus)
      .toMatchObject({ sourceStatus: "fresh", sourceAgeSeconds: 0 });

    const skewed = stateWith({
      sourceUpdatedAtByPeg: { peggedEUR: NOW_SEC + 61 },
      sourceModeByPeg: { peggedEUR: "live" },
      sourceCadenceByPeg: { peggedEUR: "intraday" },
    }, { peggedEUR: 1.08 });
    expect(buildFxCacheStatus(skewed, 1800, NOW_SEC).cacheStatus)
      .toMatchObject({ sourceStatus: "degraded", sourceAgeSeconds: null, degradedReason: "fx-source-provenance-unknown:peggedEUR=source-time-future" });
  });
});

describe("fx-rate-state pair publication on real SQLite", () => {
  const fixtures = createLatestSchemaFixtureTracker();
  const RATES_A = { peggedEUR: 1.08 };
  const RATES_B = { peggedEUR: 1.09 };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SEC * 1000);
  });

  afterEach(() => {
    fixtures.closeAll();
    vi.useRealTimers();
  });

  /** "A"/"B" when the rates and their metadata are one generation, "unavailable" when explicitly unverifiable. */
  function generationOf(state: FxRateState | null, syncA: number, syncB: number): string {
    if (!state) return "absent";
    if (state.metadataIdentity !== "verified") return state.metadataIdentity === "legacy-timestamp" ? "legacy" : "unavailable";
    const ratesGeneration = state.rates.peggedEUR === RATES_A.peggedEUR ? "A" : state.rates.peggedEUR === RATES_B.peggedEUR ? "B" : "?";
    const metaGeneration = state.usableSyncAt === syncA ? "A" : state.usableSyncAt === syncB ? "B" : "?";
    return ratesGeneration === metaGeneration ? ratesGeneration : `split:${ratesGeneration}/${metaGeneration}`;
  }

  it("reads both-old while a competing publication commits between reader statements", async () => {
    const { db } = fixtures.open();
    const syncA = NOW_SEC - 1_800;
    const syncB = NOW_SEC - 60;
    await persistFxRateState(db, RATES_A, liveMeta(syncA), syncA);

    // Every cache read after the first waits for a competing publication to commit,
    // so any multi-statement reader would straddle the two generations.
    let cacheReads = 0;
    let competingPublished = false;
    const straddlingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, {
            get(stmt, stmtProp, stmtReceiver) {
              if (stmtProp === "bind") return (...args: unknown[]) => wrap(stmt.bind(...args));
              if ((stmtProp === "all" || stmtProp === "first") && sql.includes("FROM cache")) {
                return async (...args: unknown[]) => {
                  if (cacheReads++ > 0 && !competingPublished) {
                    competingPublished = true;
                    await persistFxRateState(db, RATES_B, liveMeta(syncB), syncB);
                  }
                  return (stmt[stmtProp] as (...callArgs: unknown[]) => Promise<unknown>)(...args);
                };
              }
              return Reflect.get(stmt, stmtProp, stmtReceiver);
            },
          });
          return wrap(target.prepare(sql));
        };
      },
    });

    const straddled = await loadFxRateState(straddlingDb);
    expect(cacheReads).toBe(1);
    expect(generationOf(straddled, syncA, syncB)).toBe("A");

    await persistFxRateState(db, RATES_B, liveMeta(syncB), syncB);
    expect(generationOf(await loadFxRateState(db), syncA, syncB)).toBe("B");
  });

  it("rolls the whole pair back when the metadata statement fails", async () => {
    const { db, sqlite } = fixtures.open();
    const syncA = NOW_SEC - 1_800;
    const syncB = NOW_SEC - 60;
    await persistFxRateState(db, RATES_A, liveMeta(syncA), syncA);
    sqlite.exec(`
      CREATE TEMP TRIGGER fail_fx_meta_insert BEFORE INSERT ON cache WHEN NEW.key = 'fx-rates-meta'
        BEGIN SELECT RAISE(ABORT, 'injected metadata write failure'); END;
      CREATE TEMP TRIGGER fail_fx_meta_update BEFORE UPDATE ON cache WHEN NEW.key = 'fx-rates-meta'
        BEGIN SELECT RAISE(ABORT, 'injected metadata write failure'); END;
    `);

    await expect(persistFxRateState(db, RATES_B, liveMeta(syncB), syncB)).rejects.toThrow(/injected metadata write failure/);

    expect(generationOf(await loadFxRateState(db), syncA, syncB)).toBe("A");
    expect(sqlite.prepare("SELECT updated_at FROM cache WHERE key = 'fx-rates'").get()).toEqual({ updated_at: syncA });
  });

  it("refuses to half-write into a legacy split pair and recovers with the next newer publication", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    // Legacy split: rates from a newer run, metadata from an older one.
    insert.run("fx-rates", JSON.stringify({ peggedEUR: 1.07 }), NOW_SEC - 600);
    insert.run("fx-rates-meta", JSON.stringify(liveMeta(NOW_SEC - 3_600)), NOW_SEC - 3_600);
    expect((await loadFxRateState(db))?.metadataIdentity).toBe("generation-mismatch");

    // A run between the two clocks may not advance the older metadata row alone.
    const between = await persistFxRateState(db, RATES_A, liveMeta(NOW_SEC - 1_800), NOW_SEC - 1_800);
    expect(between).toEqual({ written: false, skippedBecauseNewer: true });
    expect(sqlite.prepare("SELECT updated_at FROM cache WHERE key = 'fx-rates-meta'").get()).toEqual({ updated_at: NOW_SEC - 3_600 });
    expect((await loadFxRateState(db))?.metadataIdentity).toBe("generation-mismatch");

    const newer = await persistFxRateState(db, RATES_B, liveMeta(NOW_SEC - 60), NOW_SEC - 60);
    expect(newer).toEqual({ written: true, skippedBecauseNewer: false });
    expect(generationOf(await loadFxRateState(db), NOW_SEC - 1_800, NOW_SEC - 60)).toBe("B");
  });

  it("keeps identical-second publications coherent and detects a same-second partial overwrite", async () => {
    const { db } = fixtures.open();
    const sameSecond = NOW_SEC - 60;
    const metaA = { ...liveMeta(sameSecond), sources: { run: "A" } };
    const metaB = { ...liveMeta(sameSecond), sources: { run: "B" } };

    await persistFxRateState(db, RATES_A, metaA, sameSecond);
    await persistFxRateState(db, RATES_B, metaB, sameSecond);
    const replaced = await loadFxRateState(db);
    expect(replaced?.metadataIdentity).toBe("verified");
    expect(replaced?.rates).toEqual(RATES_B);
    expect(replaced?.sources).toEqual({ run: "B" });

    // A writer that lands only the rates row at the same clock second cannot pass
    // as matched: the surviving metadata describes different bytes.
    await setCacheIfNewer(db, "fx-rates", JSON.stringify(RATES_A), sameSecond);
    const partial = await loadFxRateState(db);
    expect(partial?.metadataIdentity).toBe("generation-mismatch");
    expect(getFxReferenceTypeFromState(partial, "peggedEUR", 6 * 3600, NOW_SEC)).toBe("stale");
  });
});

describe("fetchRealtimeFxRates", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const NOW_SEC = Math.floor(Date.parse("2025-06-15T12:00:00Z") / 1000);

  it("returns USD-per-unit rates with the upstream snapshot time", async () => {
    mockFetch([{
      match: () => true,
      body: {
        timestamp: NOW_SEC - 1_800,
        rates: { JPY: 150.5, EUR: 0.925, BRL: 5.1, ZAR: 18.2, VND: 26000, IDR: 15800, COP: 3200 },
      },
    }]);
    const result = await fetchRealtimeFxRates("test-key", undefined, NOW_SEC);
    expect(result.completed).toBe(true);
    expect(result.rejection).toBeNull();
    expect(result.observation?.observedAt).toBe(NOW_SEC - 1_800);
    const rates = result.observation?.rates ?? new Map<string, number>();
    expect(rates.get("peggedJPY")).toBeCloseTo(1 / 150.5, 6);
    expect(rates.get("peggedEUR")).toBeCloseTo(1 / 0.925, 4);
    expect(rates.get("peggedREAL")).toBeCloseTo(1 / 5.1, 4);

    const dailyState = new FxSyncRunState({
      prevState: null,
      syncStartSec: Math.floor(Date.parse("2025-06-15T12:00:00Z") / 1000),
      expectedPegKeys: ["peggedVND", "peggedIDR", "peggedCOP"],
      initialSources: {},
      validateRate: (pegKey, rate, prevRate) => isValidFxRate(pegKey, rate, prevRate, "[fx-realtime:test]"),
    });
    dailyState.applySecondaryRates({
      endpoint: "pages.dev",
      payload: { date: "2025-06-15", usd: { vnd: 26_000, idr: 15_800, cop: 3_200 } },
    }, [
      ["vnd", "peggedVND"],
      ["idr", "peggedIDR"],
      ["cop", "peggedCOP"],
    ]);
    for (const pegKey of ["peggedVND", "peggedIDR", "peggedCOP"] as const) {
      expect(rates.get(pegKey)).toBe(dailyState.usableRates[pegKey]);
    }
  });

  it.each([
    ["null", null],
    ["string", String(NOW_SEC - 60)],
  ] as const)("rejects a %s provider timestamp as timestamp-missing instead of a fetch failure", async (_label, timestamp) => {
    mockFetch([{ match: () => true, body: { timestamp, rates: { EUR: 0.925 } } }]);

    const result = await fetchRealtimeFxRates("test-key", undefined, NOW_SEC);

    expect(result.completed).toBe(true);
    expect(result.observation).toBeNull();
    expect(result.rejection).toEqual({ reason: "timestamp-missing", upstreamTimestamp: null });
  });

  it.each([
    ["missing", undefined, "timestamp-missing"],
    ["stale beyond one missed hourly publish", NOW_SEC - 2 * 3600 - 1, "timestamp-stale"],
    ["future-skewed", NOW_SEC + 1, "timestamp-future"],
  ] as const)("rejects a %s upstream timestamp instead of stamping the fetch time", async (_label, timestamp, reason) => {
    mockFetch([{ match: () => true, body: { timestamp, rates: { EUR: 0.925 } } }]);

    const result = await fetchRealtimeFxRates("test-key", undefined, NOW_SEC);

    expect(result.completed).toBe(true);
    expect(result.observation).toBeNull();
    expect(result.rejection).toEqual({ reason, upstreamTimestamp: timestamp ?? null });
  });

  it("admits snapshots at the inclusive age and decision-clock boundaries", async () => {
    for (const timestamp of [NOW_SEC - 2 * 3600, NOW_SEC]) {
      mockFetch([{ match: () => true, body: { timestamp, rates: { EUR: 0.925 } } }]);
      const result = await fetchRealtimeFxRates("test-key", undefined, NOW_SEC);
      expect(result.observation?.observedAt).toBe(timestamp);
    }
  });

  it.each([403, 429, 500])("returns HTTP %s without retrying and cancels the error body", async (status) => {
    const response = new Response("error", { status, headers: { "Retry-After": "1" } });
    const cancel = vi.spyOn(response.body!, "cancel");
    const fetchMock = mockFetch([{ match: () => true, outcomes: [{ response }] }]);

    const result = await fetchRealtimeFxRates("test-key", undefined, NOW_SEC);

    expect(result).toMatchObject({ completed: true, observation: null, statusCode: status });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("validates rates against bounds before returning", async () => {
    mockFetch([{
      match: () => true,
      body: {
        timestamp: NOW_SEC - 600,
        rates: { JPY: 0.001, EUR: 0.925 }, // JPY rate is absurd (1 JPY = $1000)
      },
    }]);
    const result = await fetchRealtimeFxRates("test-key", undefined, NOW_SEC);
    expect(result.completed).toBe(true);
    expect(result.observation?.rates.has("peggedJPY")).toBe(false); // rejected by bounds
    expect(result.observation?.rates.has("peggedEUR")).toBe(true);
  });
});

function sourceMaps() {
  return {
    times: {} as Record<string, number | null>,
    modes: {} as Record<string, FxRateSourceMode>,
    cadences: {} as Record<string, FxSourceCadence>,
    dates: {} as Record<string, string | null>,
  };
}

describe("FX carry-forward source metadata", () => {
  it.each([
    ["intraday", "2026-10-08T08:00:00Z", "2026-10-08T22:00:00Z", null, "degraded", false],
    ["calendar-daily", "2026-10-09T08:00:00Z", "2026-10-11T22:00:00Z", "2026-10-09", "stale", false],
    ["business-daily", "2026-10-09T08:00:00Z", "2026-10-11T22:00:00Z", "2026-10-09", "fresh", true],
  ] as const)("preserves explicit %s cadence and original age through carry eligibility and inheritance", (cadence, observed, assessed, sourceDate, status, carried) => {
    const observedAt = Date.parse(observed) / 1000;
    const now = Date.parse(assessed) / 1000;
    const state = hydrateFxRateState(
      { value: JSON.stringify({ peggedEUR: 1.08 }), updatedAt: observedAt },
      { value: JSON.stringify({
        usableSyncAt: observedAt, mode: "live", consecutiveFallbackRuns: 0,
        sourceUpdatedAtByPeg: { peggedEUR: observedAt }, sourceModeByPeg: { peggedEUR: "live" },
        sourceCadenceByPeg: { peggedEUR: cadence }, sourceDateByPeg: { peggedEUR: sourceDate },
      }), updatedAt: observedAt },
    );
    expect(state).not.toBeNull();
    expect(canCarryForwardFxRates(["peggedEUR"], state, { peggedEUR: 1.08 }, now)).toBe(carried);
    const maps = sourceMaps();
    inheritFxSourceMetadata(state, "peggedEUR", maps.times, maps.modes, maps.cadences, maps.dates);
    expect(maps.times.peggedEUR).toBe(observedAt);
    expect(maps.cadences.peggedEUR).toBe(cadence);
    expect(maps.dates.peggedEUR).toBe(sourceDate);
    expect(getFxSourceStatus(maps.times.peggedEUR, maps.modes.peggedEUR, now, {
      pegKey: "peggedEUR", cadence: maps.cadences.peggedEUR, sourceDate: maps.dates.peggedEUR,
    })).toBe(status);
  });

  it("infers natural daily cadence only for legacy metadata with no recorded cadence", () => {
    const observedAt = Date.parse("2026-10-08T08:00:00Z") / 1000;
    const state = hydrateFxRateState(
      { value: JSON.stringify({ peggedEUR: 1.08 }), updatedAt: observedAt },
      { value: JSON.stringify({
        usableSyncAt: observedAt, mode: "live", consecutiveFallbackRuns: 0,
        sourceUpdatedAtByPeg: { peggedEUR: observedAt }, sourceModeByPeg: { peggedEUR: "live" },
      }), updatedAt: observedAt },
    );
    const maps = sourceMaps();
    inheritFxSourceMetadata(state, "peggedEUR", maps.times, maps.modes, maps.cadences, maps.dates);
    expect(maps.cadences.peggedEUR).toBe("business-daily");
    expect(maps.dates.peggedEUR).toBe("2026-10-08");
    expect(maps.times.peggedEUR).toBe(observedAt);
  });
});
