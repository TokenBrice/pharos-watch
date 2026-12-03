import { describe, expect, it, afterEach, vi } from "vitest";
import { CLIENT_CORE_AGGREGATE_ACTIVE_IDS } from "@shared/lib/stablecoins/aggregate-client-registry";
import {
  buildHomepageHeroSnapshot,
  buildLiveHomepageHeroSnapshot,
  describeHomepageSupplyCoverage,
  isHomepageSupplyComplete,
  type HomepageHeroSnapshot,
} from "@shared/lib/homepage-hero-snapshot";
import { HOMEPAGE_HERO_MAX_FALLBACK_AGE_MS, selectHomepageHeroSnapshot } from "@/lib/homepage-hero-snapshot";
import { makeChainGapGuard, makeStablecoin } from "@shared/test-utils/stablecoin";
import {
  HOMEPAGE_EVIDENCE_MAX_CHARS, HOMEPAGE_EVIDENCE_METHODOLOGY as methodology, HOMEPAGE_EVIDENCE_VERSION as version,
  mergeHomepageEvidence, parseHomepageEvidence, persistHomepageEvidence, restoreHomepageEvidence,
} from "@/lib/homepage-evidence-persistence";
import { DEPEG_DEWS_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/constants";
import { reconcileHomepageEvidence } from "@/lib/homepage-evidence";
import { HOMEPAGE_EVIDENCE_TEST_NOW as now, makeHomepageEvidence } from "@/test/fixtures/homepage-evidence";
import { deriveDataHealth } from "@/lib/data-health";
import { DATA_HEALTH_PRESETS } from "@/lib/data-health-config";
import { ACTIVE_STABLECOIN_ID_SET } from "@/lib/stablecoin-static-data";
import { HOMEPAGE_COHORT_BUCKET_IDS } from "@shared/lib/homepage-cohort-config";

function snapshot(asOfISO: string, totalUsd: number): HomepageHeroSnapshot {
  return {
    asOfISO,
    totalUsd,
    nonUsdUsd: 0,
    nonUsdShare: 0,
    supplyUnavailableCount: 0,
    supplyObservedCount: CLIENT_CORE_AGGREGATE_ACTIVE_IDS.size,
    supplyExpectedCount: CLIENT_CORE_AGGREGATE_ACTIVE_IDS.size,
    supplyMissingCount: 0,
    supplyPartialCount: 0,
    supplyCoverageUnknownCount: 0,
    cohort: {
      ts: Date.parse(asOfISO),
      usdt: totalUsd,
      usdc: 0,
      sky: 0,
      others: 0,
      nonUsd: 0,
      total: totalUsd,
    },
  };
}

describe("selectHomepageHeroSnapshot", () => {
  const nowMs = Date.parse("2026-08-22T12:00:00.000Z");
  const fallbackSnapshot = snapshot("2026-08-22T00:00:00.000Z", 100);

  it("prefers live data over a fresh static fallback", () => {
    const liveSnapshot = snapshot("2026-08-22T11:45:00.000Z", 200);

    expect(selectHomepageHeroSnapshot({ liveSnapshot, fallbackSnapshot, nowMs })).toEqual({
      status: "available",
      source: "live",
      snapshot: liveSnapshot,
    });
  });

  it("returns unavailable when the static fallback has expired", () => {
    const expiredFallback = snapshot(
      new Date(nowMs - HOMEPAGE_HERO_MAX_FALLBACK_AGE_MS - 1).toISOString(),
      100,
    );

    expect(selectHomepageHeroSnapshot({
      liveSnapshot: null,
      fallbackSnapshot: expiredFallback,
      nowMs,
    })).toEqual({
      status: "unavailable",
      source: "unavailable",
      snapshot: null,
    });
  });

  it("accepts a fallback at the exact maximum age", () => {
    const boundary = snapshot(new Date(nowMs - HOMEPAGE_HERO_MAX_FALLBACK_AGE_MS).toISOString(), 100);
    expect(selectHomepageHeroSnapshot({ liveSnapshot: null, fallbackSnapshot: boundary, nowMs })).toEqual({
      status: "available", source: "fallback", snapshot: boundary,
    });
  });

  it.each([new Date(nowMs + 1).toISOString(), null, "invalid"])(
    "rejects an unusable fallback timestamp %s",
    (asOfISO) => {
      expect(selectHomepageHeroSnapshot({
        liveSnapshot: null,
        fallbackSnapshot: { ...fallbackSnapshot, asOfISO },
        nowMs,
      })).toEqual({ status: "unavailable", source: "unavailable", snapshot: null });
    },
  );
  it("retains an old successful generation without selecting it as live", () => {
    const liveSnapshot = snapshot("2020-01-01T00:00:00Z", 200);
    expect(selectHomepageHeroSnapshot({ liveSnapshot, fallbackSnapshot, nowMs })).toEqual({
      status: "available", source: "retained", snapshot: liveSnapshot,
    });
  });

  it("retains figures without inventing an as-of date when producer time is absent", () => {
    const liveSnapshot = buildLiveHomepageHeroSnapshot({
      peggedAssets: [makeStablecoin({ id: "usdt-tether", circulating: { peggedUSD: 200 } })],
    });
    expect(liveSnapshot.asOfISO).toBeNull();
    expect(liveSnapshot.cohort.ts).toBe(0);
    expect(liveSnapshot.totalUsd).toBe(200);
    expect(selectHomepageHeroSnapshot({ liveSnapshot, fallbackSnapshot, nowMs })).toEqual({
      status: "available", source: "retained", snapshot: liveSnapshot,
    });
  });
});

describe("buildLiveHomepageHeroSnapshot supply availability", () => {
  const asset = (id: string, circulating: Record<string, number> | undefined, pegType = "peggedUSD") =>
    makeStablecoin({ id, pegType, circulating });

  it("excludes unavailable supply from sums, counts it, and never reports its cohort as $0", () => {
    const result = buildLiveHomepageHeroSnapshot({
      peggedAssets: [
        asset("usdt-tether", {}),
        asset("usdc-circle", { peggedUSD: 60 }),
        asset("usds-sky", { peggedUSD: 30 }),
        asset("dai-makerdao", { peggedUSD: 0 }),
      ],
    });

    expect(result.supplyUnavailableCount).toBe(1);
    expect(result.totalUsd).toBe(90);
    expect(result.cohort.usdt).toBeNull();
    expect(result.cohort.usdc).toBe(60);
    // Explicit zero DAI is observed, so the Sky cohort stays known.
    expect(result.cohort.sky).toBe(30);
  });

  it("leaves a cohort unavailable when a core member is absent from the payload", () => {
    const result = buildLiveHomepageHeroSnapshot({
      peggedAssets: [
        asset("usdt-tether", { peggedUSD: 100 }),
        asset("usdc-circle", { peggedUSD: 60 }),
        asset("usds-sky", { peggedUSD: 30 }),
      ],
    });

    expect(result.supplyUnavailableCount).toBe(0);
    expect(result.cohort.usdt).toBe(100);
    expect(result.cohort.sky).toBeNull();
    expect(result.supplyMissingCount).toBe(CLIENT_CORE_AGGREGATE_ACTIVE_IDS.size - 3);
    expect(result.cohort.others).toBeNull();
  });

  it.each([{ peggedAssets: [] }, { peggedAssets: [asset("usdt-tether", {})] }])("never selects a no-observation live snapshot as a $0 market", ({ peggedAssets }) => {
    const result = buildLiveHomepageHeroSnapshot({ peggedAssets });
    expect(result.totalUsd).toBeNull();
    expect(result.nonUsdUsd).toBeNull();
    expect(result.cohort.total).toBeNull();
    const nowMs = Date.parse("2026-08-22T12:00:00Z");
    const fallback = snapshot("2026-08-22T00:00:00Z", 100);
    expect(selectHomepageHeroSnapshot({ liveSnapshot: result, fallbackSnapshot: fallback, nowMs }).source).toBe("fallback");
    expect(selectHomepageHeroSnapshot({ liveSnapshot: result, fallbackSnapshot: { ...fallback, totalUsd: null }, nowMs }).status).toBe("unavailable");
  });

  it("preserves a fully observed zero market and unavailable non-USD subgroup", () => {
    const zeros = buildLiveHomepageHeroSnapshot({
      peggedAssets: [...CLIENT_CORE_AGGREGATE_ACTIVE_IDS].map((id) => asset(id, { peggedUSD: 0 })),
    }, Date.parse("2026-08-22T11:45:00Z") / 1000);
    expect(zeros.totalUsd).toBe(0);
    expect(zeros.nonUsdShare).toBeNull();
    expect(zeros.cohort.others).toBe(0);
    expect(zeros.supplyObservedCount).toBe(zeros.supplyExpectedCount);
    expect(selectHomepageHeroSnapshot({
      liveSnapshot: zeros, fallbackSnapshot: snapshot("2026-08-22T00:00:00Z", 100),
      nowMs: Date.parse("2026-08-22T12:00:00Z"),
    }).source).toBe("live");
    const partial = buildLiveHomepageHeroSnapshot({
      peggedAssets: [asset("usdc-circle", { peggedUSD: 100 }), asset("eurc-circle", {}, "peggedEUR")],
    });
    expect(partial.nonUsdUsd).toBeNull();
    expect(partial.nonUsdShare).toBeNull();
  });

  it("counts omitted non-named core assets in aggregate completeness", () => {
    const rows = [...CLIENT_CORE_AGGREGATE_ACTIVE_IDS].map((id) => asset(id, { peggedUSD: 1 }));
    const full = buildLiveHomepageHeroSnapshot({ peggedAssets: rows });
    expect(full.supplyMissingCount).toBe(0);
    const partial = buildLiveHomepageHeroSnapshot({ peggedAssets: rows.filter((row) => row.id !== "eurc-circle") });
    expect(partial.supplyUnavailableCount).toBe(0);
    expect(partial.supplyMissingCount).toBe(1);
    expect(partial.supplyObservedCount).toBe(partial.supplyExpectedCount - 1);
    expect(partial.cohort.others).toBe(partial.totalUsd! - 4);
    expect(partial.nonUsdShare).toBeNull();
  });
  it.each([undefined, {}])("keeps observed shares and Others when an asset is missing or unavailable (%s)", (missingSupply) => {
    const result = buildLiveHomepageHeroSnapshot({ peggedAssets: [
      asset("usdt-tether", { peggedUSD: 100 }),
      asset("usdc-circle", { peggedUSD: 60 }),
      asset("usds-sky", { peggedUSD: 20 }),
      asset("dai-makerdao", { peggedUSD: 0 }),
      asset("eurc-circle", { peggedEUR: 20 }, "peggedEUR"),
      ...(missingSupply ? [asset("usde-ethena", missingSupply)] : []),
    ] });
    expect(result.totalUsd).toBe(200);
    expect(result.nonUsdShare).toBe(0.1);
    expect(result.cohort.others).toBe(20);
    expect(result.supplyUnavailableCount).toBe(missingSupply ? 1 : 0);
  });

  it("keeps Others available independently of a missing named cohort", () => {
    const result = buildLiveHomepageHeroSnapshot({ peggedAssets: [
      asset("usdt-tether", {}),
      asset("eurc-circle", { peggedEUR: 20 }, "peggedEUR"),
    ] });
    expect(result.cohort.usdt).toBeNull();
    expect(result.cohort.others).toBe(20);
    expect(result.nonUsdShare).toBe(1);
  });
  it("leaves a wholly omitted non-USD population unavailable, with complete zero controls", () => {
    const rows = [...CLIENT_CORE_AGGREGATE_ACTIVE_IDS].map((id) =>
      asset(id, { peggedUSD: 0 }, id === "eurc-circle" ? "peggedEUR" : "peggedUSD"));
    const complete = buildLiveHomepageHeroSnapshot({ peggedAssets: rows });
    expect(complete.supplyMissingCount).toBe(0);
    expect(complete.nonUsdUsd).toBe(0);
    const omitted = buildLiveHomepageHeroSnapshot({ peggedAssets: rows.filter((row) => row.pegType === "peggedUSD") });
    expect(omitted.supplyMissingCount).toBe(1);
    expect(omitted.supplyObservedCount).toBe(omitted.supplyExpectedCount - 1);
    expect(omitted.nonUsdUsd).toBeNull();
    expect(omitted.nonUsdShare).toBeNull();
    expect(omitted.cohort.nonUsd).toBeNull();
  });
});

describe("homepage hero chain coverage (K-031)", () => {
  const everyCoreAsset = (overrides: Record<string, Partial<Parameters<typeof makeStablecoin>[0]>> = {}) =>
    [...CLIENT_CORE_AGGREGATE_ACTIVE_IDS].map((id) =>
      makeStablecoin({ id, pegType: "peggedUSD", circulating: { peggedUSD: 100 }, ...overrides[id] }));

  it("keeps a numeric partial-chain remainder in the subtotal but never calls it complete", () => {
    const complete = buildLiveHomepageHeroSnapshot({ peggedAssets: everyCoreAsset() });
    expect(complete).toMatchObject({ supplyPartialCount: 0, supplyCoverageUnknownCount: 0 });
    expect(isHomepageSupplyComplete(complete)).toBe(true);

    const partial = buildLiveHomepageHeroSnapshot({ peggedAssets: everyCoreAsset({
      "usdt-tether": { circulating: { peggedUSD: 97 }, supplyChainGuard: makeChainGapGuard(true) },
    }) });
    expect(partial.supplyObservedCount).toBe(CLIENT_CORE_AGGREGATE_ACTIVE_IDS.size);
    expect(partial.supplyPartialCount).toBe(1);
    expect(partial.totalUsd).toBe(complete.totalUsd! - 3);
    expect(isHomepageSupplyComplete(partial)).toBe(false);
    expect(describeHomepageSupplyCoverage(partial))
      .toBe(`Partial · ${CLIENT_CORE_AGGREGATE_ACTIVE_IDS.size - 1}/${CLIENT_CORE_AGGREGATE_ACTIVE_IDS.size} assets observed`);
    // The named cohort with a partial member is unavailable; the provider-independent total stays numeric.
    expect(partial.cohort.usdt).toBeNull();
    expect(partial.cohort.usdc).toBe(100);

    // Below the guard's materiality bound the published amount is whole: the cohort stays numeric.
    const immaterial = buildLiveHomepageHeroSnapshot({ peggedAssets: everyCoreAsset({
      "usdt-tether": { supplyChainGuard: makeChainGapGuard() },
    }) });
    expect(immaterial).toMatchObject({ supplyPartialCount: 0, cohort: { usdt: 100 } });
    expect(isHomepageSupplyComplete(immaterial)).toBe(true);
  });

  it("treats static dataset rows without recorded provenance as legacy, never partial", () => {
    const rows = [...CLIENT_CORE_AGGREGATE_ACTIVE_IDS].map((id) => ({
      id, pegType: "peggedUSD", circulatingUsd: 100,
      supplyCoverage: id === "usdc-circle" ? "unknown" as const : "complete" as const,
    }));
    const snapshot = buildHomepageHeroSnapshot(rows, "2026-10-27T00:00:00.000Z");
    expect(snapshot).toMatchObject({ supplyCoverageUnknownCount: 1, supplyPartialCount: 0 });
    expect(snapshot.cohort.usdc).toBe(100);
    expect(snapshot.cohort.usdt).toBe(100);
    expect(isHomepageSupplyComplete(snapshot)).toBe(true);
    expect(describeHomepageSupplyCoverage(snapshot)).toBeNull();
  });

  it("keeps the observed-count verdict for a payload without coverage counts", () => {
    const legacy = snapshot("2026-10-27T00:00:00.000Z", 100);
    delete legacy.supplyPartialCount;
    delete legacy.supplyCoverageUnknownCount;
    expect(isHomepageSupplyComplete(legacy)).toBe(true);
    expect(describeHomepageSupplyCoverage(legacy)).toBeNull();
  });
});

describe("Homepage evidence persistence", () => {
  const encode = (snapshot = makeHomepageEvidence(), overrides?: { version?: number; methodology?: string }) =>
    JSON.stringify({ version, methodology, snapshot, ...overrides });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  describe("compact homepage evidence admission", () => {
    it("restores original per-lane clocks and budgets, never receipt time", () => {
      const saved = makeHomepageEvidence(now / 1000 - 60), restored = parseHomepageEvidence(encode(saved), now);
      expect(restored).toEqual(saved);
      const selected = reconcileHomepageEvidence(undefined, restored, now);
      expect(selected.retainedLanes).toEqual(["market", "psi", "incidents"]);
      expect(selected.data?.market.meta).toMatchObject({ updatedAt: saved.market.meta.updatedAt, freshBudgetSec: saved.market.meta.freshBudgetSec, status: "stale", reason: "retained-browser-evidence" });
      expect(deriveDataHealth({ ...DATA_HEALTH_PRESETS.stablecoins, hasData: true, dataUpdatedAt: now, meta: selected.data?.market.meta }, now).state).toBe("stale");
    });
    it("expires at the producer-age limit, inclusively, and rejects future/unknown clocks", () => {
      const boundary = makeHomepageEvidence((now - HOMEPAGE_HERO_MAX_FALLBACK_AGE_MS) / 1000);
      expect(parseHomepageEvidence(encode(boundary), now)).not.toBeNull();
      expect(parseHomepageEvidence(encode(boundary), now + 1)).toBeNull();
      expect(parseHomepageEvidence(encode(makeHomepageEvidence(now / 1000 + 1)), now)).toBeNull();
      const unknown = makeHomepageEvidence();
      for (const lane of Object.values(unknown)) lane.meta = { ...lane.meta, updatedAt: null, ageSeconds: null, status: "unknown", reason: "missing-generation" };
      expect(parseHomepageEvidence(encode(unknown), now)).toBeNull();
      expect(reconcileHomepageEvidence(undefined, boundary, now + 1).data?.market.data).toBeNull();
    });
    it.each([
      "{", "null", JSON.stringify({ version: 0 }), encode(undefined, { methodology: "old" }),
      encode(undefined, { version: version + 1 }),
      encode(undefined, { version: 1 }),
      encode().replace('"totalUsd":100', '"totalUsd":"broken"'), "x".repeat(HOMEPAGE_EVIDENCE_MAX_CHARS + 1),
    ])("tolerates corruption, schema/format and methodology changes", (raw) => { expect(parseHomepageEvidence(raw, now)).toBeNull(); });
    it("expires independent lanes without withholding a younger sibling", () => {
      const saved = makeHomepageEvidence((now - HOMEPAGE_HERO_MAX_FALLBACK_AGE_MS - 1) / 1000);
      saved.psi = makeHomepageEvidence().psi;
      const restored = parseHomepageEvidence(encode(saved), now);
      expect(restored).not.toBeNull();
      const selected = reconcileHomepageEvidence(undefined, restored, now);
      expect(selected.retainedLanes).toEqual(["psi"]);
      expect(selected.data?.market.data).toBeNull();
      expect(selected.data?.incidents.data).toBeNull();
      expect(selected.data?.psi.data).toEqual(saved.psi.data);
      const corruptDate = makeHomepageEvidence(); corruptDate.market.data!.asOfISO = "invalid-date";
      expect(parseHomepageEvidence(encode(corruptDate), now)).toBeNull();
    });
    it("reconciles independently by generation, not envelope receipt, and qualifies equal/newer live evidence", () => {
      const saved = makeHomepageEvidence(now / 1000 - 60), live = makeHomepageEvidence(now / 1000 - 120);
      live.psi = makeHomepageEvidence().psi;
      const selection = reconcileHomepageEvidence(live, saved, now);
      expect(selection.retainedLanes).toEqual(["market", "incidents"]);
      expect(selection.data?.market.data).toEqual(saved.market.data);
      expect(selection.data?.psi).toEqual(live.psi);
      expect(reconcileHomepageEvidence(saved, saved, now).retainedLanes).toEqual([]);
      expect(reconcileHomepageEvidence(makeHomepageEvidence(), saved, now).retainedLanes).toEqual([]);
      const merged = mergeHomepageEvidence(saved, live, now);
      expect(merged.market).toEqual(saved.market); expect(merged.psi).toEqual(live.psi);
    });
    it("keeps a failed live lane retained, never fresh or measured zero", () => {
      const saved = makeHomepageEvidence(now / 1000 - 60), failed = makeHomepageEvidence();
      failed.incidents = { data: null, meta: { ...failed.incidents.meta, updatedAt: null, ageSeconds: null, status: "unknown", reason: "source-read-failed" } };
      const result = reconcileHomepageEvidence(failed, saved, now);
      expect(result.data?.incidents.data?.activeDepegCount).toBe(1);
      expect(result.data?.incidents.meta.status).toBe("stale");
      expect(result.retainedLanes).toEqual(["incidents"]);
      expect(reconcileHomepageEvidence(failed, null, now).data?.incidents.data).toBeNull();
    });
    it("rejects the previous peg methodology and admits split/unsplit incidents", () => {
      const currentPeg = `peg:${DEPEG_DEWS_METHODOLOGY_VERSION}`;
      expect(version).toBe(2);
      expect(methodology.split(";")).toContain(currentPeg);
      expect(parseHomepageEvidence(encode().replace(currentPeg, "peg:6.57"), now)).toBeNull();
      for (const d of [{ activeDepegCount: 17, recentActiveDepegCount: 4, longRunningActiveDepegCount: 13 }, { activeDepegCount: 17 }]) {
        const s = makeHomepageEvidence(now / 1000 - 30); s.incidents.data = d;
        expect(parseHomepageEvidence(encode(s), now)?.incidents.data).toEqual(d);
      }
    });
  });

  function installIndexedDb(initial?: string) {
    let stored = initial;
    const close = vi.fn(), put = vi.fn((value: string) => { stored = value; });
    const database = {
      close, objectStoreNames: { contains: () => true },
      transaction: vi.fn(() => {
        const tx = { oncomplete: null as (() => void) | null, onabort: null, onerror: null, objectStore: () => ({ put, get: () => {
          const req = { result: stored, onsuccess: null as (() => void) | null };
          queueMicrotask(() => { req.onsuccess?.(); queueMicrotask(() => tx.oncomplete?.()); }); return req;
        } }) };
        return tx;
      }),
    };
    const open = vi.fn(() => { const req = { result: database, onsuccess: null as (() => void) | null, onerror: null, onblocked: null }; queueMicrotask(() => req.onsuccess?.()); return req; });
    vi.stubGlobal("indexedDB", { open });
    return { open, database, put, close, stored: () => stored };
  }

  describe("asynchronous IndexedDB envelope", () => {
    it("roundtrips only the compact validated projection and reconciles newer stored generations", async () => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      const disk = installIndexedDb(), data = makeHomepageEvidence();
      await persistHomepageEvidence({ ...data, privateField: "not-persisted", cards: ["not-persisted"] });
      expect(disk.put).toHaveBeenCalledOnce();
      expect(disk.stored()).not.toContain("not-persisted");
      expect(disk.stored()!.length).toBeLessThan(HOMEPAGE_EVIDENCE_MAX_CHARS);
      await expect(restoreHomepageEvidence()).resolves.toEqual(data);
      await persistHomepageEvidence(makeHomepageEvidence(now / 1000 - 60));
      await expect(restoreHomepageEvidence()).resolves.toEqual(data);
      for (const mode of ["readwrite", "readonly"]) expect(disk.database.transaction).toHaveBeenCalledWith("snapshots", mode);
      expect(disk.close).toHaveBeenCalled();
    });
    it("does not write invalid publications and tolerates unavailable or corrupt storage", async () => {
      const disk = installIndexedDb("{");
      await persistHomepageEvidence({ cards: Array(1000).fill({}) });
      expect(disk.open).not.toHaveBeenCalled();
      await expect(restoreHomepageEvidence()).resolves.toBeNull();
      vi.stubGlobal("indexedDB", { open: () => { throw new Error("Storage denied"); } });
      await expect(restoreHomepageEvidence()).resolves.toBeNull();
      await expect(persistHomepageEvidence(makeHomepageEvidence())).resolves.toBeUndefined();
      vi.stubGlobal("indexedDB", undefined);
      await expect(restoreHomepageEvidence()).resolves.toBeNull();
    });
  });
});

describe("HOMEPAGE_COHORT_BUCKET_IDS", () => {
  it("references only active stablecoin ids", () => {
    for (const ids of Object.values(HOMEPAGE_COHORT_BUCKET_IDS)) {
      for (const id of ids) {
        expect(ACTIVE_STABLECOIN_ID_SET.has(id)).toBe(true);
      }
    }
  });
});
