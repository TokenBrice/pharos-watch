import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { savePriceCache, getPriceCache } from "../../../lib/price-cache";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createValidationContextResolver, applyConsensusResults, applyProtocolPriceOverrides, buildPreviousTrustedPriceLookup, prevalidatePrices, type AppliedAuthoritativeOverride } from "../pricing";
import { runSharedPriceCompletion } from "../post-enrichment";
import type { PeggedAsset, PrimaryPriceResult } from "../enrich-prices";
import { createAuthoritativeLivePriceOverrideStats as createStats } from "../../../lib/authoritative-price-sources";
import { loadOpenConfirmedDepegs } from "../../../lib/open-confirmed-depegs";
import { MAX_OPEN_DEPEG_EVENTS } from "../../../lib/depeg-threshold-policy";
import { classifyPrimaryDepegTrust } from "../../../lib/depeg-trust-policy";
import { writePriceCorroborationObservations } from "../price-corroboration-observations";
import { normalizeStablecoinsPayload } from "../payload-normalize";


const authoritativeMocks = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock("../../../lib/authoritative-price-sources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/authoritative-price-sources")>();
  return {
    ...actual,
    fetchAuthoritativeLivePriceOverrides: authoritativeMocks.fetch,
  };
});

describe("runSharedPriceCompletion authoritative repair", () => {
  beforeEach(() => {
    authoritativeMocks.fetch.mockReset().mockResolvedValue(new Map());
  });

  it("re-resolves local authoritative dependencies after fallback without repeating RPC providers", async () => {
    authoritativeMocks.fetch.mockResolvedValueOnce(new Map([["wm-m0", { price: 0.9998, source: "protocol-redeem", confidence: "high", observedAt: 1_800_000_000, observedAtMode: "local_fetch" }]]));
    const asset: PeggedAsset = { id: "wm-m0", name: "Wrapped M", symbol: "wM", pegType: "peggedUSD", price: null };
    const chainRpcs = new Map();
    const initialOverrides = new Map();
    const result = await runSharedPriceCompletion({
      assets: [asset], db: mockD1([]), syncStartSec: 1_800_000_000, validationContexts: createValidationContextResolver(),
      authoritativeOverrides: initialOverrides, chainRpcs, authoritativeOverrideStats: createStats(), priceCache: new Map(),
    }, "");
    expect(authoritativeMocks.fetch).toHaveBeenCalledOnce();
    expect(authoritativeMocks.fetch).toHaveBeenCalledWith([asset], undefined, undefined, expect.objectContaining({ localRepairOnly: true, chainRpcs }));
    expect(asset).toMatchObject({ price: 0.9998, priceSource: "protocol-redeem", priceConfidence: "high" });
    expect(result).toMatchObject({
      authoritativeOverrideCount: 1,
      authoritativeOverrideCounts: { fetched: 0, admitted: 0, repaired: 1, finalWinning: 1 },
    });
    expect(initialOverrides.size).toBe(0);
  });

  it("preserves first-pass override counts when pass-2 local repair finds no additional overrides", async () => {
    const asset: PeggedAsset = {
      id: "susde-ethena",
      name: "Staked USDe",
      symbol: "sUSDe",
      pegType: "peggedUSD",
      price: 1.15,
      priceSource: "protocol-redeem",
      priceSelectedSource: "protocol-redeem",
      priceConfidence: "high",
      priceObservedAt: 1_799_999_970,
      priceObservedAtMode: "upstream",
      priceUpdatedAt: 1_799_999_970,
      priceSyncedAt: 1_800_000_000,
      agreeSources: ["protocol-redeem"],
      consensusSources: ["protocol-redeem"],
    };
    const initialOverrides = new Map([[asset.id, {
      price: 1.15,
      source: "protocol-redeem",
      confidence: "high" as const,
      observedAt: 1_799_999_970,
      observedAtMode: "upstream" as const,
    }]]);
    const result = await runSharedPriceCompletion({
      assets: [asset],
      db: mockD1([]),
      syncStartSec: 1_800_000_000,
      validationContexts: createValidationContextResolver(),
      authoritativeOverrides: initialOverrides,
      authoritativeOverrideStats: createStats(),
      priceCache: new Map(),
      initialAuthoritativeOverrideFetchedCount: 1,
      initialAuthoritativeOverrideAdmittedCount: 1,
    }, "");
    expect(result).toMatchObject({
      authoritativeOverrideCount: 1,
      authoritativeOverrideCounts: { fetched: 1, admitted: 1, repaired: 0, finalWinning: 1 },
    });
  });

  it("does not count a rejected stale override as finalWinning even when the asset holds a fresh same-price quote", async () => {
    const now = 1_800_000_000;
    const asset: PeggedAsset = {
      id: "susde-ethena",
      name: "Staked USDe",
      symbol: "sUSDe",
      pegType: "peggedUSD",
      price: 1.15,
      priceSource: "protocol-redeem",
      priceSelectedSource: "protocol-redeem",
      priceConfidence: "high",
      priceObservedAt: now - 30,
      priceObservedAtMode: "upstream",
      priceUpdatedAt: now - 30,
      priceSyncedAt: now,
      agreeSources: ["protocol-redeem"],
      consensusSources: ["protocol-redeem"],
    };
    const staleOverride = {
      price: 1.15,
      source: "protocol-redeem",
      confidence: "high" as const,
      observedAt: now - 20_000,
      observedAtMode: "upstream" as const,
    };
    const initialOverrides = new Map([[asset.id, staleOverride]]);
    const stats = createStats();
    const contexts = createValidationContextResolver();
    const appliedOverrides = new Map<string, AppliedAuthoritativeOverride>();
    const admitted = applyProtocolPriceOverrides({
      assets: [asset],
      overrides: initialOverrides,
      validationContexts: contexts,
      syncStartSec: now,
      assessmentAtSec: now,
      authoritativeOverrideStats: stats,
      appliedOverrides,
    });
    expect(admitted).toBe(0);
    expect(appliedOverrides.size).toBe(0);

    const result = await runSharedPriceCompletion({
      assets: [asset],
      db: mockD1([]),
      syncStartSec: now,
      validationContexts: contexts,
      authoritativeOverrides: initialOverrides,
      authoritativeOverrideStats: stats,
      priceCache: new Map(),
      initialAuthoritativeOverrideFetchedCount: 1,
      initialAuthoritativeOverrideAdmittedCount: admitted,
      appliedAuthoritativeOverrides: appliedOverrides,
    }, "");
    expect(result).toMatchObject({
      authoritativeOverrideCount: 0,
      authoritativeOverrideCounts: { fetched: 1, admitted: 0, repaired: 0, finalWinning: 0 },
    });
  });

  it("distinguishes unchanged pass-2 reapplications from genuine repairs and keeps pass-1 winners on rejected repairs", async () => {
    const now = 1_800_000_000;
    const asset: PeggedAsset = { id: "wm-m0", name: "Wrapped M", symbol: "wM", pegType: "peggedUSD", price: null };
    const pass1Override = {
      price: 0.9998,
      source: "protocol-redeem",
      confidence: "high" as const,
      observedAt: now - 20,
      observedAtMode: "upstream" as const,
    };
    const initialOverrides = new Map([[asset.id, pass1Override]]);
    const contexts = createValidationContextResolver();
    const stats = createStats();
    const appliedOverrides = new Map<string, AppliedAuthoritativeOverride>();
    const admitted = applyProtocolPriceOverrides({
      assets: [asset],
      overrides: initialOverrides,
      validationContexts: contexts,
      syncStartSec: now,
      assessmentAtSec: now,
      authoritativeOverrideStats: stats,
      appliedOverrides,
    });
    expect(admitted).toBe(1);

    // Unchanged pass-2 reapplication should not count as a genuine repair.
    authoritativeMocks.fetch.mockResolvedValueOnce(new Map([[asset.id, { ...pass1Override }]]));
    const unchanged = await runSharedPriceCompletion({
      assets: [asset],
      db: mockD1([]),
      syncStartSec: now,
      validationContexts: contexts,
      authoritativeOverrides: initialOverrides,
      authoritativeOverrideStats: stats,
      priceCache: new Map(),
      initialAuthoritativeOverrideFetchedCount: 1,
      initialAuthoritativeOverrideAdmittedCount: admitted,
      appliedAuthoritativeOverrides: appliedOverrides,
    }, "");
    expect(unchanged).toMatchObject({
      authoritativeOverrideCount: 1,
      authoritativeOverrideCounts: { fetched: 1, admitted: 1, repaired: 0, finalWinning: 1 },
    });

    // A stale pass-2 repair is rejected and preserves pass-1's winning identity.
    authoritativeMocks.fetch.mockResolvedValueOnce(new Map([[asset.id, {
      ...pass1Override,
      price: 1.0001,
      observedAt: now - 20_000,
    }]]));
    const rejectedRepair = await runSharedPriceCompletion({
      assets: [asset],
      db: mockD1([]),
      syncStartSec: now,
      validationContexts: contexts,
      authoritativeOverrides: initialOverrides,
      authoritativeOverrideStats: stats,
      priceCache: new Map(),
      initialAuthoritativeOverrideFetchedCount: 1,
      initialAuthoritativeOverrideAdmittedCount: admitted,
      appliedAuthoritativeOverrides: appliedOverrides,
    }, "");
    expect(rejectedRepair).toMatchObject({
      authoritativeOverrideCount: 1,
      authoritativeOverrideCounts: { fetched: 1, admitted: 1, repaired: 0, finalWinning: 1 },
    });
  });

  it("does not count an unchanged pass-2 nominal protocol-par override as a repair", async () => {
    const now = 1_800_000_000;
    const asset: PeggedAsset = { id: "usbd-bima", name: "USBD", symbol: "USBD", pegType: "peggedUSD", price: null };
    const parOverride = {
      price: 1,
      source: "protocol-par",
      confidence: null,
      observedAt: null,
      observedAtMode: "nominal_reference" as const,
    };
    const initialOverrides = new Map([[asset.id, parOverride]]);
    const contexts = createValidationContextResolver();
    const stats = createStats();
    const appliedOverrides = new Map<string, AppliedAuthoritativeOverride>();
    const admitted = applyProtocolPriceOverrides({
      assets: [asset],
      overrides: initialOverrides,
      validationContexts: contexts,
      syncStartSec: now,
      assessmentAtSec: now,
      authoritativeOverrideStats: stats,
      appliedOverrides,
    });
    expect(admitted).toBe(1);
    expect(asset).toMatchObject({ price: 1, priceSource: "protocol-par", priceObservedAtMode: "nominal_reference" });

    authoritativeMocks.fetch.mockResolvedValueOnce(new Map([[asset.id, { ...parOverride }]]));
    const result = await runSharedPriceCompletion({
      assets: [asset],
      db: mockD1([]),
      syncStartSec: now,
      validationContexts: contexts,
      authoritativeOverrides: initialOverrides,
      authoritativeOverrideStats: stats,
      priceCache: new Map(),
      initialAuthoritativeOverrideFetchedCount: 1,
      initialAuthoritativeOverrideAdmittedCount: admitted,
      appliedAuthoritativeOverrides: appliedOverrides,
    }, "");
    expect(result).toMatchObject({
      authoritativeOverrideCount: 1,
      authoritativeOverrideCounts: { fetched: 1, admitted: 1, repaired: 0, finalWinning: 1 },
    });
  });

  it("withholds a Lorenzo NAV replay that crosses its 900s expiry during the corroboration D1 read", async () => {
    vi.useFakeTimers();
    const baseSec = 1_800_000_000;
    vi.setSystemTime(baseSec * 1_000);
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const asset: PeggedAsset = {
        id: "susd1plus-lorenzo",
        name: "sUSD1+",
        symbol: "sUSD1+",
        pegType: "peggedUSD",
        price: null,
      };
      const origPrepare = db.prepare.bind(db);
      let advancedDuringRead = false;
      vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
        const stmt = origPrepare(sql);
        if (!advancedDuringRead && sql.includes("FROM cache")) {
          const origBind = stmt.bind.bind(stmt);
          stmt.bind = (...args: unknown[]) => {
            const bound = origBind(...args);
            const origFirst = bound.first.bind(bound);
            bound.first = async <T = Record<string, unknown>>(colName?: string) => {
              advancedDuringRead = true;
              vi.setSystemTime((baseSec + 2) * 1_000);
              return colName !== undefined ? origFirst<T>(colName) : origFirst<T>();
            };
            return bound;
          };
        }
        return stmt;
      });

      const result = await runSharedPriceCompletion({
        assets: [asset],
        db,
        syncStartSec: baseSec,
        validationContexts: createValidationContextResolver(),
        authoritativeOverrides: new Map(),
        authoritativeOverrideStats: createStats(),
        // Age is 899s before the D1 corroboration read, aging to 901s (> 900s NAV limit) during the read.
        priceCache: new Map([[asset.id, {
          price: 1.035,
          source: "protocol-redeem",
          confidence: "high",
          updatedAt: baseSec - 899,
          observedAt: baseSec - 899,
          observedAtMode: "upstream",
          syncedAt: baseSec - 899,
          hasExplicitClocks: true,
          agreeSources: ["protocol-redeem"],
          consensusSources: ["protocol-redeem"],
        }]]),
      }, "");

      expect(advancedDuringRead).toBe(true);
      expect(asset.price).toBeNull();
      expect(result).toMatchObject({ cachedFallbackCount: 0 });
    } finally {
      sqlite.close();
      vi.useRealTimers();
    }
  });

  it("reuses the loaded replay snapshot without another D1 price-cache read", async () => {
    const now = Math.floor(Date.now() / 1000);
    const asset: PeggedAsset = { id: "fixture-usd", name: "Fixture", symbol: "FIX", pegType: "peggedUSD", price: null };
    // Strict D1 has only the corroboration read; a replay-table reload would fail.
    const db = mockD1([{ match: "FROM cache", rows: [] }]);
    const result = await runSharedPriceCompletion({
      assets: [asset], db, syncStartSec: now, validationContexts: createValidationContextResolver(),
      authoritativeOverrides: new Map(), authoritativeOverrideStats: createStats(),
      priceCache: new Map([[asset.id, {
        price: 1, updatedAt: now - 30, source: "coingecko", confidence: "single-source",
        observedAt: now - 30, observedAtMode: "upstream", syncedAt: now - 30,
      }]]),
    }, "");
    expect(result).toMatchObject({ cachedFallbackCount: 1 });
    expect(asset).toMatchObject({ price: 1, priceSource: "cached", priceConfidence: "fallback", priceObservedAt: now - 30 });
  });

  it("replays a clockless quote with its collection clock but skips frozen FPI", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const now = Math.floor(Date.now() / 1000);
      const asset: PeggedAsset = { id: "dllr-sovryn", name: "Sovryn Dollar", symbol: "DLLR", pegType: "peggedUSD", price: null };
      const fpi: PeggedAsset = { id: "fpi-frax", name: "Frax Price Index", symbol: "FPI", pegType: "peggedVAR", price: null };
      await savePriceCache(db, [
        { id: fpi.id, price: 5.87, source: "coingecko", observedAt: now, observedAtMode: "upstream", syncedAt: now },
        { id: asset.id, price: 0.998, source: "coingecko-low-volume", confidence: "fallback",
          observedAt: null, observedAtMode: "unknown", syncedAt: now - 60 },
      ]);
      const result = await runSharedPriceCompletion({ assets: [asset, fpi], db, syncStartSec: now,
        validationContexts: createValidationContextResolver(), authoritativeOverrides: new Map(),
        authoritativeOverrideStats: createStats(), priceCache: await getPriceCache(db),
      }, "");
      expect(result).toMatchObject({ cachedFallbackCount: 1 });
      expect(fpi.price).toBeNull();
      expect(asset).toMatchObject({ price: 0.998, priceObservedAt: null, priceUpdatedAt: null, priceSyncedAt: now - 60 });
    } finally {
      sqlite.close();
    }
  });

  it.each([
    ["defillama", "unknown", 60, false],
    ["chainlink-nav", "upstream", 5 * 86_400, true],
    ["chainlink-nav", "upstream", 48 * 3600, false],
  ] as const)("replays %s only within its original observation policy", async (source, mode, age, accepted) => {
    const now = Math.floor(Date.now() / 1000);
    const id = source === "defillama" ? "usdt-tether" : accepted ? "mf-one-midas" : "eutbl-spiko";
    const asset: PeggedAsset = { id, name: id, symbol: id, pegType: id === "eutbl-spiko" ? "peggedEUR" : "peggedUSD", price: null };
    const observedAt = now - age;
    const result = await runSharedPriceCompletion({
      assets: [asset], db: mockD1([{ match: "FROM cache", rows: [] }]), syncStartSec: now,
      validationContexts: createValidationContextResolver(),
      authoritativeOverrides: new Map(), authoritativeOverrideStats: createStats(),
      priceCache: new Map([[id, {
        price: 1.001, updatedAt: observedAt, source, confidence: "single-source",
        observedAt, observedAtMode: mode, syncedAt: observedAt, hasExplicitClocks: true,
      }]]),
    }, "");
    expect(result).toMatchObject({ cachedFallbackCount: Number(accepted) });
    if (accepted) expect(asset).toMatchObject({ priceSource: "cached", priceObservedAt: observedAt, priceUpdatedAt: observedAt });
    else expect(asset.price).toBeNull();
  });

  it("withholds an uncorroborated Curve exact-pool override and does not re-apply pass-1 overrides in pass-2", async () => {
    const asset: PeggedAsset = { id: "fixture-usd", name: "Fixture", symbol: "FIX", pegType: "peggedUSD", price: null };
    authoritativeMocks.fetch.mockResolvedValueOnce(new Map([[asset.id, { price: 0.194, source: "curve-thin-onchain", confidence: "fallback", observedAt: 1_799_999_940, observedAtMode: "upstream" }]]));
    const result = await runSharedPriceCompletion({
      assets: [asset], db: mockD1([]), syncStartSec: 1_800_000_000, validationContexts: createValidationContextResolver(),
      authoritativeOverrides: new Map([[asset.id, { price: 1.0, source: "protocol-redeem", confidence: "high", observedAt: 1_800_000_000, observedAtMode: "local_fetch" }]]),
      previousTrustedPrices: new Map([[asset.id, { price: 1, source: "pyth", confidence: "high", observedAt: 1_799_000_000, agreeSources: ["pyth"] }]]),
      authoritativeOverrideStats: createStats(), priceCache: new Map(),
    }, "");
    expect("authoritativeOverrideStats" in result).toBe(true);
    if (!("authoritativeOverrideStats" in result)) throw new Error("Expected shared price completion result");
    expect(result).toMatchObject({ authoritativeOverrideCount: 0, rejectedCount: 0 });
    expect(result.authoritativeOverrideStats.assetAttempts).toEqual([
      expect.objectContaining({ assetId: asset.id, adapter: "curve-thin-onchain", source: "curve-thin-onchain", state: "attempted", result: "rejected", rejectionClass: "severe_downside_requires_corroboration" }),
    ]);
    expect(asset.price).toBeNull();
    expect(asset.priceSource).toBeUndefined();
  });

  describe("contract-NAV-only pricing for Lorenzo sUSD1+ (DEC-20261228-22)", () => {
    const ID = "susd1plus-lorenzo";
    const complete = async (overrides: {
      asset?: Partial<PeggedAsset>; replay?: { price: number; source: string }; staged?: boolean; rejected?: boolean;
    }) => {
      const { db, sqlite } = createLatestSchemaSqlite();
      try {
        const now = Math.floor(Date.now() / 1000);
        const quote = (price: number, source: string) => ({ price, priceSource: source, priceConfidence: "single-source" as const,
          priceObservedAt: now - 60, priceObservedAtMode: "upstream" as const, priceSyncedAt: now, agreeSources: [source], consensusSources: [source] });
        const asset: PeggedAsset = { id: ID, name: "sUSD1+", symbol: "sUSD1+", pegType: "peggedUSD", navToken: true, price: null,
          ...(overrides.asset?.price ? quote(overrides.asset.price as number, overrides.asset.priceSource!) : {}), ...overrides.asset };
        if (overrides.replay) await savePriceCache(db, [{ id: ID, ...overrides.replay, confidence: "high", observedAt: now - 60,
          observedAtMode: "upstream", syncedAt: now - 60, agreeSources: [overrides.replay.source], consensusSources: [overrides.replay.source] }]);
        if (overrides.staged) await writePriceCorroborationObservations(db, [
          { id: ID, source: "defillama-contract", price: 1.0656, observedAt: now - 60, observedAtMode: "upstream" },
        ], now - 60);
        const stats = createStats();
        if (overrides.rejected) stats.rejectedVaultRateIds = [ID];
        const result = await runSharedPriceCompletion({
          assets: [asset], db, syncStartSec: now, validationContexts: createValidationContextResolver(),
          authoritativeOverrides: new Map(), authoritativeOverrideStats: stats, priceCache: await getPriceCache(db),
        }, "");
        if (!("priceCacheEntries" in result)) throw new Error("Expected a completed run");
        return { asset, entries: result.priceCacheEntries };
      } finally { sqlite.close(); }
    };

    it.each([[1.009, "coingecko"], [1.0656, "dexscreener-exact"], [1.0656, "protocol-redeem+coingecko"]])(
      "withholds a %s market quote from %s and never caches it", async (price, priceSource) => {
        const { asset, entries } = await complete({ asset: { price, priceSource } });
        expect(asset).toMatchObject({ price: null, priceConfidence: null, priceObservedAt: null });
        expect(entries).toEqual([]);
      });

    it("admits no staged or cached market quote after withholding", async () => {
      for (const input of [{ staged: true }, { replay: { price: 1.009, source: "coingecko" } }]) {
        const { asset, entries } = await complete({ asset: { price: 1.009, priceSource: "coingecko" }, ...input });
        expect(asset.price, JSON.stringify(input)).toBeNull();
        expect(entries).toEqual([]);
      }
    });

    it("replays its own cached NAV product, unless this run rejected the NAV", async () => {
      const input = { asset: { price: 1.009, priceSource: "coingecko" }, replay: { price: 1.035, source: "protocol-redeem" } };
      const replayed = await complete(input);
      expect(replayed.asset).toMatchObject({ price: 1.035, priceSource: "cached", agreeSources: ["protocol-redeem"] });
      expect(replayed.entries).toEqual([]);
      expect((await complete({ ...input, rejected: true })).asset.price).toBeNull();
    });

    it("rejects malformed or undated SQLite price_cache rows for Lorenzo while admitting a valid dated protocol-redeem row", async () => {
      const now = Math.floor(Date.now() / 1000);
      type ReplayRow = {
        source: string; updated_at: number; observed_at: number | null; synced_at: number | null;
        agree_sources_json: string | null; consensus_sources_json: string | null; observed_at_mode?: string | null;
      };
      const runRow = async (row: ReplayRow) => {
        const { db, sqlite } = createLatestSchemaSqlite();
        try {
          sqlite.prepare(
            `INSERT INTO price_cache (asset_id, price, updated_at, source, confidence, observed_at, observed_at_mode, synced_at, agree_sources_json, consensus_sources_json)
             VALUES (?, 1.035, ?, ?, 'high', ?, ?, ?, ?, ?)`,
          ).run(ID, row.updated_at, row.source, row.observed_at, row.observed_at_mode ?? "upstream", row.synced_at, row.agree_sources_json, row.consensus_sources_json);
          const asset: PeggedAsset = { id: ID, name: "sUSD1+", symbol: "sUSD1+", pegType: "peggedUSD", navToken: true, price: null };
          const result = await runSharedPriceCompletion({
            assets: [asset], db, syncStartSec: now, validationContexts: createValidationContextResolver(),
            authoritativeOverrides: new Map(), authoritativeOverrideStats: createStats(), priceCache: await getPriceCache(db),
          }, "");
          if (!("priceCacheEntries" in result)) throw new Error("Expected a completed run");
          return asset;
        } finally { sqlite.close(); }
      };

      const valid: ReplayRow = {
        source: "protocol-redeem", updated_at: now - 60, observed_at: now - 60, synced_at: now - 60,
        agree_sources_json: '["protocol-redeem"]', consensus_sources_json: '["protocol-redeem"]',
      };
      expect(await runRow(valid)).toMatchObject({ price: 1.035, priceSource: "cached", priceConfidence: "fallback", priceObservedAt: now - 60 });

      const malformedCases: Array<[string, Partial<ReplayRow>]> = [
        ["CoinGecko contributors", { agree_sources_json: '["coingecko"]', consensus_sources_json: '["coingecko"]' }],
        ["mismatched consensusSources", { consensus_sources_json: '["coingecko"]' }],
        ["mixed market contributor", { agree_sources_json: '["protocol-redeem","coingecko"]' }],
        ["unreadable JSON agreeSources", { agree_sources_json: "{bad" }],
        ["non-string JSON contributor", { agree_sources_json: '["protocol-redeem",123]' }],
        ["empty contributors", { agree_sources_json: "[]", consensus_sources_json: "[]" }],
        ["null contributors", { agree_sources_json: null, consensus_sources_json: null }],
        ["null observed_at with recent synced_at", { observed_at: null, synced_at: now - 60, updated_at: now - 60 }],
        ["null observed_at and null synced_at", { observed_at: null, synced_at: null, updated_at: now - 60 }],
        ["stale observed_at with fresh synced_at", { observed_at: now - 7 * 3600, synced_at: now - 60, updated_at: now - 60 }],
        ["future observed_at", { observed_at: now + 300, synced_at: now - 60, updated_at: now - 60 }],
        ["cached-rate source in price_cache", { source: "protocol-redeem-cached-rate", agree_sources_json: '["protocol-redeem-cached-rate"]', consensus_sources_json: '["protocol-redeem-cached-rate"]' }],
      ];
      for (const [label, patch] of malformedCases) {
        expect((await runRow({ ...valid, ...patch })).price, label).toBeNull();
      }
    });

    it("keeps an accepted NAV price and caches only that", async () => {
      const { asset, entries } = await complete({ asset: { price: 1.035, priceSource: "protocol-redeem", priceConfidence: "high" } });
      expect(asset).toMatchObject({ price: 1.035, priceSource: "protocol-redeem" });
      expect(entries).toMatchObject([{ id: ID, price: 1.035, source: "protocol-redeem" }]);
    });
  });

  it("loads open confirmed depegs fail-closed and publishes low-confidence continuity without caching or trust", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const now = Math.floor(Date.now() / 1000);
      sqlite.prepare(
        `INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price, peg_reference, source)
         VALUES (1,'pmusd-raac','pmUSD','peggedUSD','below',-5920,?,NULL,0.408,1,'live'),(2,'deadzone-usd','DZN','peggedUSD','below',-2500,?,NULL,0.75,1,'live'),
                (3,'closed-coin','CLS','peggedUSD','below',-500,1000,2000,0.95,1,'live'),(4,'disputed-coin','DSP','peggedUSD','below',-500,1000,NULL,0.95,1,'live'),
                (5,'flip-coin','FLP','peggedUSD','above',300,1000,NULL,1.03,1,'live'),(6,'flip-coin','FLP','peggedUSD','below',-400,2000,NULL,0.96,1,'live')`,
      ).run(now - 86_400, now - 86_400);
      sqlite.prepare("INSERT INTO depeg_event_provenance (event_id, source_kind, audit_verdict, created_at, updated_at) VALUES (4,'live','disputed',1000,1000)").run();
      sqlite.prepare(
        "INSERT INTO depeg_pending (stablecoin_id, symbol, peg_type, direction, first_seen_bps, first_seen_at, first_price, last_seen_bps, last_seen_at, last_price, peg_reference, reason) VALUES ('pending-only','PND','peggedUSD','below',-5500,1500,0.45,-5500,1500,0.45,1,'confirmation-window')",
      ).run();
      await writePriceCorroborationObservations(db, [
        { id: "pmusd-raac", source: "defillama-contract", price: 0.408, observedAt: now - 60, observedAtMode: "upstream" },
        { id: "deadzone-usd", source: "dexscreener-exact", chain: "ethereum", target: "0xpool", price: 0.75, recentActivity: { evidence: "positive-volume-m5", collectedAt: now - 60 }, observedAt: null, observedAtMode: "unknown" },
        { id: "pending-only", source: "defillama-contract", price: 0.4081, observedAt: now - 60, observedAtMode: "upstream" },
      ], now - 60);

      const openDepegs = await loadOpenConfirmedDepegs(db);
      expect(openDepegs).toMatchObject({ status: "ok", openEventCount: 4 });
      expect(Object.fromEntries(openDepegs.byId)).toEqual({ "pmusd-raac": { direction: "below" }, "deadzone-usd": { direction: "below" }, "flip-coin": { direction: "below" } });
      expect(await loadOpenConfirmedDepegs({ prepare: () => { throw new Error("d1 down"); } } as unknown as D1Database)).toEqual({
        status: "unavailable", reason: "open-depeg-read-failed", byId: new Map(), openEventCount: null,
      });
      expect(await loadOpenConfirmedDepegs(mockD1([{
        match: "FROM depeg_events",
        rows: Array.from({ length: MAX_OPEN_DEPEG_EVENTS }, (_, i) => ({ id: i + 1, stablecoin_id: `c-${i}`, direction: "below", started_at: 1000 + i, audit_verdict: null })),
      }]))).toEqual({ status: "unavailable", reason: "open-depeg-limit-reached", byId: new Map(), openEventCount: null });

      const row = (id: string): PeggedAsset => ({ id, name: id, symbol: id.toUpperCase(), pegType: "peggedUSD", price: null });
      const prim = (price: number, allPrices: Record<string, number>, source = "coingecko+defillama-list"): PrimaryPriceResult => ({
        price, source, selectedSource: "coingecko", confidence: "single-source", dlPrice: allPrices["defillama-list"] ?? null, cgPrice: allPrices.coingecko ?? null,
        candidateSources: Object.keys(allPrices), agreeSources: Object.keys(allPrices), allPrices, observedAt: now - 30, observedAtMode: "upstream",
      });
      const ctx = createValidationContextResolver();
      const base = { db, syncStartSec: now, validationContexts: ctx, openConfirmedDepegs: openDepegs.byId, authoritativeOverrides: new Map(), authoritativeOverrideStats: createStats(), priceCache: new Map() };

      const pAsset = row("pmusd-raac");
      const pMap = new Map([["pmusd-raac", prim(0.40765, { coingecko: 0.4078, "defillama-list": 0.4075 })]]);
      applyConsensusResults({ assets: [pAsset], primaryPriceResults: pMap, openConfirmedDepegs: openDepegs.byId, validationContexts: ctx, syncStartSec: now, reason: "primary" });
      prevalidatePrices({ assets: [pAsset], primaryPriceResults: pMap, openConfirmedDepegs: openDepegs.byId, validationContexts: ctx, logLabel: "Pre-reject" });
      const pDone = await runSharedPriceCompletion({ ...base, assets: [pAsset], primaryPriceResults: pMap }, "");
      expect("priceCacheEntries" in pDone && pDone.priceCacheEntries).toEqual([]);
      expect(pAsset).toMatchObject({ price: 0.40765, priceConfidence: "low", pricePublicationReason: "open-confirmed-depeg-continuity" });
      expect(classifyPrimaryDepegTrust(pAsset, now)).toBe("confirm_required");
      expect(buildPreviousTrustedPriceLookup(new Map([[pAsset.id, pAsset]]), now).size).toBe(0);
      expect(normalizeStablecoinsPayload({ peggedAssets: [pAsset] }).peggedAssets[0]).toMatchObject({ priceConfidence: "low", pricePublicationReason: "open-confirmed-depeg-continuity" });

      const [fAsset, dzAsset, pendAsset] = [row("pmusd-raac"), row("deadzone-usd"), row("pending-only")];
      const sMap = new Map([["pmusd-raac", prim(0.4078, { coingecko: 0.4078 }, "coingecko")], ["deadzone-usd", prim(0.76, { coingecko: 0.76 }, "coingecko")], ["pending-only", prim(0.4078, { coingecko: 0.4078 }, "coingecko")]]);
      const sDone = await runSharedPriceCompletion({ ...base, assets: [fAsset, dzAsset, pendAsset], primaryPriceResults: sMap }, "");
      expect("priceCacheEntries" in sDone && sDone.priceCacheEntries).toEqual([]);
      expect(fAsset).toMatchObject({ price: 0.408, priceSource: "defillama-contract", priceConfidence: "low", pricePublicationReason: "open-confirmed-depeg-continuity" });
      expect(dzAsset).toMatchObject({ price: 0.75, priceSource: "dexscreener-exact", priceConfidence: "low", pricePublicationReason: "open-confirmed-depeg-continuity" });
      expect(pendAsset.price).toBeNull();
      expect(classifyPrimaryDepegTrust(fAsset, now)).toBe("confirm_required");
      expect(classifyPrimaryDepegTrust(dzAsset, now)).toBe("confirm_required");
    } finally {
      sqlite.close();
    }
  });
});
