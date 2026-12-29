import { COINGECKO_MICRO_VOLUME_OUTLIER_REASON } from "@shared/lib/pricing-source-policy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { DatabaseSync } from "node:sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { normalizeStablecoinsPayload } from "../sync-stablecoins/payload-normalize";
import {
  loadPriceCorroborationObservations,
  writePriceCorroborationObservations,
} from "../sync-stablecoins/price-corroboration-observations";
import * as detection from "../detect-depegs";
import * as confirmation from "../confirm-pending-depegs";
import * as coverage from "../../lib/stablecoin-publication-coverage";
import * as exclusions from "../../lib/defillama-contract-quote-exclusions";
import type { PeggedAsset } from "../sync-stablecoins/enrich-prices";
import { makePeggedAsset } from "../sync-stablecoins/__tests__/_fixtures";
import { isAbortResult, runDepegPipeline, runPostEnrichmentPricePipeline } from "../sync-stablecoins/post-enrichment";
import type { PrimaryPriceResult } from "../sync-stablecoins/enrich-prices";
import { buildPriceValidationContext, type PriceValidationContext } from "../../lib/price-validation";
import { createAuthoritativeLivePriceOverrideStats } from "../../lib/authoritative-price-sources";
import { computePriceConsensus } from "../../lib/price-consensus";
import { applyConsensusResults, prevalidatePrices, type PrimaryPriceWithFiatPremiumEvidence } from "../sync-stablecoins/pricing";

const fixtures = setupSqliteFixtures(afterEach);

function makeCacheDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  return { sqlite, db: createSqliteD1(sqlite) };
}

function makeValidationContext(asset: PeggedAsset): PriceValidationContext {
  return buildPriceValidationContext({
    stablecoinId: asset.id,
    pegType: asset.pegType,
    navToken: asset.navToken,
    commodityOunces: asset.commodityOunces,
  });
}

function makeAsset(overrides: Partial<PeggedAsset> = {}): PeggedAsset {
  return makePeggedAsset({
    id: "eurc-circle",
    name: "EURC",
    symbol: "EURC",
    geckoId: "euro-coin",
    pegType: "peggedEUR",
    pegMechanism: "fiat-backed",
    circulating: { peggedEUR: 1_000_000 },
    price: 1.12,
    priceSource: "coingecko",
    priceConfidence: "single-source",
    priceObservedAt: 1_700_000_000,
    priceObservedAtMode: "upstream",
    navToken: false,
    ...overrides,
  });
}

function pipelineInput(
  asset: PeggedAsset,
  db: D1Database = mockD1(),
): Parameters<typeof runPostEnrichmentPricePipeline>[0] {
  return {
    assets: [asset], db, syncStartSec: 1_700_000_050,
    validationReferences: {
      rates: { peggedEUR: 1.08 }, type: "fresh", updatedAt: 1_700_000_000,
      typeByPeg: { peggedEUR: "fresh" },
    },
    validationContexts: { get: makeValidationContext },
    previousTrustedPrices: new Map(), priceCache: new Map(),
    authoritativeOverrides: new Map(), authoritativeOverrideStats: createAuthoritativeLivePriceOverrideStats(),
  };
}

const depegCensus = {
  scope: "psi-non-nav-before-supply-floor" as const,
  evaluatedAt: 1_700_000_000,
  eligibleCount: 3,
  observedCount: 1,
  unavailableCount: 2,
  belowFloorCount: 0,
  reasonCounts: { "asset-absent": 1, "primary-unusable": 1 },
};

describe("runDepegPipeline capacity holds", () => {
  it.each(["detection", "confirmation"] as const)("propagates %s holds independently of thrown errors", async (stage) => {
    const detect = vi.spyOn(detection, "detectDepegEvents").mockResolvedValue({ status: "completed", census: depegCensus });
    const confirm = vi.spyOn(confirmation, "confirmPendingDepegs").mockResolvedValue({ status: "completed", providerDiagnostics: [] });
    const held = { status: "held", reason: "depeg-open-event-limit-reached" } as const;
    if (stage === "detection") detect.mockResolvedValue({ ...held, census: null });
    else confirm.mockResolvedValue({ ...held, providerDiagnostics: [] });
    try {
      const result = await runDepegPipeline(mockD1(), [], undefined, undefined, undefined, "", "");
      expect(result).toMatchObject({
        depegHeldReason: "depeg-open-event-limit-reached", depegErrorCount: 0, depegErrors: [],
      });
      expect(result).toMatchObject(stage === "detection"
        ? { depegObservation: null, depegObservationUnavailableReason: "depeg-open-event-limit-reached" }
        : { depegObservation: depegCensus });
      if (stage === "confirmation") expect(result).not.toHaveProperty("depegObservationUnavailableReason");
    } finally {
      detect.mockRestore();
      confirm.mockRestore();
    }
  });

  it("keeps a late detector hold's completed census and names detector and confirmation errors", async () => {
    const detect = vi.spyOn(detection, "detectDepegEvents")
      .mockResolvedValueOnce({ status: "held", reason: "depeg-open-event-limit-reached", census: depegCensus })
      .mockRejectedValueOnce(new Error("boom"));
    const confirm = vi.spyOn(confirmation, "confirmPendingDepegs")
      .mockResolvedValueOnce({ status: "completed", providerDiagnostics: [] })
      .mockRejectedValueOnce(new Error("confirm boom"));
    try {
      const late = await runDepegPipeline(mockD1(), [], undefined, undefined, undefined, "", "");
      expect(late).toMatchObject({ depegHeldReason: "depeg-open-event-limit-reached", depegObservation: depegCensus });
      expect(late).not.toHaveProperty("depegObservationUnavailableReason");
      await expect(runDepegPipeline(mockD1(), [], undefined, undefined, undefined, "", "")).resolves.toMatchObject({
        depegErrorCount: 2, depegErrors: ["detection: Error: boom", "confirmation: Error: confirm boom"],
        depegObservation: null, depegObservationUnavailableReason: "depeg-detection-error",
      });
    } finally {
      detect.mockRestore();
      confirm.mockRestore();
    }
  });
});

describe("runPostEnrichmentPricePipeline", () => {
  it.each([
    ["gbpm-mento", "peggedGBP", 1.32, "coingecko-low-volume", 40 * 3600, 900, true],
    ["usdt-tether", "peggedUSD", 1, "coinmarketcap", 1200, 900, true],
    ["usdt-tether", "peggedUSD", 1, "coingecko-low-volume", 8 * 86400, 900, false],
    ["usdt-tether", "peggedUSD", 1, "coinmarketcap", 3601, 900, true],
    ["usdt-tether", "peggedUSD", 1, "coinmarketcap", 7292, 900, true],
    ["usdt-tether", "peggedUSD", 1, "coinmarketcap", 8401, 900, false],
    ["usdt-tether", "peggedUSD", 1, "coingecko-onchain-address", 901, 900, false],
    ["usdt-tether", "peggedUSD", 0.998, "defillama-contract", 2 * 3600, 900, true],
    ["usdt-tether", "peggedUSD", 0.998, "defillama-contract", 3 * 3600 + 60, 900, false],
    ["gbpm-mento", "peggedGBP", 1.32, "coingecko-low-volume", 41 * 3600, 3601, true],
    ["usdt-tether", "peggedUSD", 1, "coingecko-low-volume", 40 * 3600, 4501, false],
    ["usdt-tether", "peggedUSD", 1, "cached", 60, 30, false],
    ["usdt-tether", "peggedUSD", 0.45, "coinmarketcap", 60, 30, false],
    ["usdt-tether", "peggedUSD", 1, "coinmarketcap", -60, 30, false],
  ] as const)("revalidates staged %s %s %s %s evidence aged %s with stage age %s", async (
    id, pegType, price, source, observationAge, stageAge, accepted,
  ) => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const { sqlite, db } = makeCacheDb();
    const asset = makeAsset({ id, pegType, price: null, priceSource: undefined, priceConfidence: null });
    try {
      await writePriceCorroborationObservations(db, [{
        id, source, price, observedAt: now - observationAge, observedAtMode: "upstream",
      }], now - stageAge);
      const result = await runPostEnrichmentPricePipeline({
        ...pipelineInput(asset, db), syncStartSec: now,
        validationReferences: { rates: { [pegType]: pegType === "peggedUSD" ? 1 : price }, type: "fresh", updatedAt: now },
      }, "");
      expect(isAbortResult(result)).toBe(false);
      const normalized = normalizeStablecoinsPayload({ peggedAssets: [asset] }).peggedAssets[0]!;
      expect(normalized.price).toBe(accepted ? price : null);
      if (accepted) {
        expect(normalized.priceSource).toBe(source);
        expect(normalized.priceConfidence).toBe("fallback");
        expect(normalized.priceObservedAt).toBe(now - observationAge);
      }
    } finally {
      clock.mockRestore();
      sqlite.close();
    }
  });

  it("accounts for staged quotes and recovers only eligible undated list prices", async () => {
    const now = 1_800_000_000;
    const isExcluded = exclusions.isDefiLlamaContractQuoteExcluded;
    const guard = vi.spyOn(exclusions, "isDefiLlamaContractQuoteExcluded")
      .mockImplementation(id => id === "iusd-indigo-protocol" || isExcluded(id));
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const { sqlite, db } = makeCacheDb();
    const missing = makeAsset({ id: "usdt-tether", pegType: "peggedUSD", price: null });
    const priced = makeAsset({ id: "usdc-circle", pegType: "peggedUSD", price: 1 });
    const observation = (id: string, price = 1) => ({
      id, source: "coinmarketcap", price, observedAt: now - 60, observedAtMode: "upstream" as const,
    });
    try {
      await writePriceCorroborationObservations(db, [
        { ...observation(missing.id, 0.45), observedAt: now - 120 }, observation(missing.id), { ...observation(missing.id, 1.001), observedAt: now - 90 },
        observation(priced.id), observation("absent"),
        { ...observation(missing.id), source: "cached" },
        { ...observation(missing.id), observedAt: null },
        { ...observation(missing.id), observedAt: now + 1 },
        { ...observation(missing.id), observedAt: now - 3600 },
      ], now - 30);
      const result = await runPostEnrichmentPricePipeline({
        ...pipelineInput(missing, db), assets: [missing, priced],
      }, "");
      if (isAbortResult(result)) throw new Error("unexpected abort");
      expect(missing.price).toBe(1);
      expect(missing.priceSource).toBe("coinmarketcap");
      expect(priced.price).toBe(1);
      expect(priced.priceSource).toBe("coingecko");
      expect(result.cachedFallbackCount).toBe(1);
      expect(result.priceObservationEffectiveness).toEqual({
        stagingStatus: "ok", stagingSlotStartedAt: now - 30, stagingAgeSec: 30, hourlyStagingStatus: "ok", dexStagingStatus: "missing",
        loadedObservationCount: 9, eligibleObservationCount: 3,
        discarded: { sourceIneligible: 1, unknownTime: 1, futureTime: 1, sourceExpired: 0, superseded: 3 },
        publication: { alreadyPriced: 1, assetAbsent: 1, policyRejected: 0, selected: 1, notNeededAfterSelection: 0 },
        minimumFreshnessHeadroomSec: 8340,
      });
      const effectiveness = result.priceObservationEffectiveness!;
      expect(Object.values(effectiveness.discarded).reduce((sum, count) => sum + count, 0)
        + effectiveness.eligibleObservationCount).toBe(effectiveness.loadedObservationCount);
      expect(Object.values(effectiveness.publication).reduce((sum, count) => sum + count, 0))
        .toBe(effectiveness.eligibleObservationCount);
      // Even with no missing assets, the read measures observations that are not needed.
      const second = await runPostEnrichmentPricePipeline(pipelineInput(priced, db), "");
      if (isAbortResult(second)) throw new Error("unexpected abort");
      expect(second.priceObservationEffectiveness?.publication).toEqual({
        alreadyPriced: 1, assetAbsent: 2, policyRejected: 0, selected: 0, notNeededAfterSelection: 0,
      });
      expect(second.cachedFallbackCount).toBe(0);
      // Contract fills collapse related variants, even alongside undated list recoveries.
      const assets = ["nusd-nexus", "usdu-usdu-finance", "usdc-circle", "usdcx-movement"].map((id) =>
        makeAsset({ id, pegType: "peggedUSD", price: null, priceSource: undefined, priceConfidence: null }));
      const list = (id: string, pegType = "peggedUSD", price = 0.999) => makeAsset({
        id, pegType, price, priceSource: "defillama", priceObservedAt: null, priceObservedAtMode: "unknown", priceSyncedAt: now,
      });
      const recovered = list("alusdb-alchemix"), mirrored = list("tbrl-tenbin", "peggedREAL", 0.17700838);
      const deferred = list("pyusd-paypal");
      const review = { owner: "ops", reason: "fixture", sources: ["https://example.org"], reviewedAt: now, expiresAt: now + 60 };
      const reviews = coverage.resolveStablecoinPriceGapReviews([recovered.id, deferred.id], now, [
        { ...review, stablecoinId: recovered.id, alertOnly: true }, { ...review, stablecoinId: deferred.id },
      ]);
      vi.spyOn(coverage, "resolveStablecoinPriceGapReviews").mockReturnValueOnce(reviews);
      const mirror = "coingecko-mirror", validationReferences = { rates: { peggedREAL: 0.17695 }, type: "fresh" as const,
        updatedAt: now, typeByPeg: { peggedREAL: "fresh" as const }, updatedAtByPeg: { peggedREAL: now },
        sourceModeByPeg: { peggedREAL: "live" as const } };
      // Published and cached mirrors block recovery at their price, not a missing asset's own contract quote.
      const published = [0.999746, 0.9981].map((price, i) => makeAsset({
        id: ["usdt-tether", "usds-sky"][i], pegType: "peggedUSD", price, priceSource: mirror, priceConfidence: "fallback", priceObservedAt: now - 60 }));
      const priceCache = new Map([[assets[0].id, { price: 0.9982, source: mirror, updatedAt: 1 }]]);
      const listFill = { ...list("usdm-moneta"), priceListFillDefault: { value: 0.9983, upstreamSource: null } };
      const rejected: [PeggedAsset, number, number?, string?, "local_fetch"?][] = [
        [list("fpi-frax"), 0.9988], // A frozen contract quote cannot veto the active recovery at this price.
        [list("rcusd-r25"), 0.9987, 1801], [list("rusd-reservoir"), 0.98],
        [list("usdso-somnia"), 1], [list("usdnr-nerona"), 0.99987355779],
        [list("itry-brix", "peggedTRY", 0.0195), 0.01951], [list("iusd-indigo-protocol"), 0.9995],
        [list("usdo-openeden"), 0.99987355779, 120, mirror], [list("cgusd-cygnus-finance"), 0.98, 120, mirror],
        [list("brz-transfero", "peggedREAL", 0.177), 0.17695, 120, mirror],
        [list("frxusd-frax"), 0.9984, 120, mirror, "local_fetch"], [listFill, 0.9983, 120, mirror],
        [list("gho-aave"), 0.9981, 120, mirror], [list("lusd-liquity"), 0.9982, 120, mirror],
      ];
      const retained = [...rejected.map(([asset]) => asset), deferred];
      const before = structuredClone(retained);
      const contract = (asset: PeggedAsset, price: number, age = 120, source = "defillama-contract", observedAtMode: "upstream" | "local_fetch" = "upstream") => ({
        ...observation(asset.id, price), source, observedAt: now - age, observedAtMode,
      });
      await writePriceCorroborationObservations(db, [
        ...assets.map((asset, i) => contract(asset, i < 2 ? 0.99987355779 : 0.999746)),
        contract(recovered, 0.9988, 1800), contract(mirrored, 0.1769, 1200), contract(mirrored, 0.17700838, 818, mirror),
        ...rejected.map((row) => contract(...row)), observation(recovered.id), contract(deferred, 0.9991),
      ], now - 10);
      const fillResult = await runPostEnrichmentPricePipeline({
        ...pipelineInput(recovered, db), assets: [...assets, recovered, mirrored, ...published, ...retained], syncStartSec: now, validationReferences, priceCache,
      }, "");
      expect(assets.map((asset) => asset.price)).toEqual([null, null, 0.999746, 0.999746]);
      expect(retained).toEqual(before);
      expect(recovered).toMatchObject({ price: 0.9988, priceObservedAt: now - 1800, priceUpdatedAt: now - 1800,
        priceSource: "defillama-contract", priceConfidence: "fallback", priceObservedAtMode: "upstream",
        agreeSources: ["defillama-contract"], consensusSources: ["defillama-contract"] });
      // A CoinGecko re-export recovers on its own label and clock; the older contract row adds no vote.
      expect(mirrored).toMatchObject({ price: 0.17700838, priceObservedAt: now - 818, priceSource: mirror,
        priceConfidence: "fallback", agreeSources: [mirror], consensusSources: [mirror] });
      expect(fillResult).toMatchObject({ priceCacheEntries: [], priceObservationEffectiveness: { publication: {
        alreadyPriced: 3, assetAbsent: 0, policyRejected: 16, selected: 4, notNeededAfterSelection: 0,
      } } });
      // Alone, so the repeated-price guard cannot mask the exact-peg one.
      const exact = list("dola-inverse-finance");
      await writePriceCorroborationObservations(db, [contract(exact, 1, 120, mirror)], now - 5);
      await runPostEnrichmentPricePipeline({ ...pipelineInput(exact, db), syncStartSec: now }, "");
      expect(exact).toEqual(list("dola-inverse-finance"));
    } finally {
      guard.mockRestore();
      clock.mockRestore();
      sqlite.close();
    }
  });

  it.each([
    [null, 1000, "missing", null, 0],
    ["[]", 1002, "future", null, 0],
    ["[]", 1001 - 4500, "expired", null, 0],
    ["not-json", 1000, "invalid", null, 0],
    ['[{"id":"bad"}]', 1000, "ok", 1, 1],
    ["[]", 1000, "ok", 0, 0],
  ] as const)("reports staging state for %s at %s", async (value, slot, status, loadedCount, sourceIneligible) => {
    const { sqlite, db } = makeCacheDb();
    if (value !== null) sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run("price:corroboration-observations:v1", value, slot);
    try {
      const result = await loadPriceCorroborationObservations(db, 1001);
      expect(result.byId.size).toBe(0);
      expect(result.summary.stagingStatus).toBe(status);
      expect(result.summary.loadedObservationCount).toBe(loadedCount);
      expect(result.summary.discarded.sourceIneligible).toBe(sourceIneligible);
    } finally {
      sqlite.close();
    }
  });

  it("reports cache read errors but propagates cancellation", async () => {
    const db = { prepare: () => { throw new Error("private database error"); } } as unknown as D1Database;
    expect((await loadPriceCorroborationObservations(db, 1001)).summary).toMatchObject({
      stagingStatus: "read-error", loadedObservationCount: null,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(loadPriceCorroborationObservations(db, 1001, controller.signal)).rejects.toThrow();
  });

  it("clears an empty hourly collection and rejects an older stage writer", async () => {
    const { sqlite, db } = makeCacheDb();
    const rows = [{ id: "usdt-tether", source: "coinmarketcap", price: 1, observedAt: 1000, observedAtMode: "upstream" as const }];
    try {
      await writePriceCorroborationObservations(db, rows, 1000);
      expect((await loadPriceCorroborationObservations(db, 1001)).byId.size).toBe(1);
      await writePriceCorroborationObservations(db, [], 1002);
      await writePriceCorroborationObservations(db, rows, 1001);
      expect((await loadPriceCorroborationObservations(db, 1003)).byId.size).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it.each([true, false])("publishes BRZ pool-backed premiums when upstreams are independent (%s)", async (independent) => {
    const asset = makeAsset({ id: "brz-transfero", symbol: "BRZ", pegType: "peggedREAL", price: null });
    const premium = 0.2 * 1.23, syncStartSec = Math.floor(Date.now() / 1000), sources = ["curve-dex", "uniswap-v3-dex"], observedAt = syncStartSec - 60;
    const consensus = computePriceConsensus(sources.map((source) => ({ source, price: premium, observedAt, observedAtMode: "upstream", weight: 1 })), 0.2, 50)!;
    const input = {
      ...pipelineInput(asset),
      syncStartSec,
      validationReferences: { rates: { peggedREAL: 0.2 }, type: "fresh" as const, updatedAt: observedAt },
      primaryPriceResults: new Map<string, PrimaryPriceWithFiatPremiumEvidence>([[asset.id, {
        ...consensus, dlPrice: null, cgPrice: null, candidateSources: sources,
        fiatPremiumEvidence: {
          "curve-dex": { priceUsd: premium, observedAtSec: observedAt, upstreamKeys: ["ethereum:pool-a"] },
          "uniswap-v3-dex": { priceUsd: premium, observedAtSec: observedAt, upstreamKeys: [independent ? "ethereum:pool-b" : "ethereum:pool-a"] },
        },
      }]]),
    };
    applyConsensusResults({ ...input, reason: "primary" });
    expect(asset.price).toBe(independent ? premium : null);
    prevalidatePrices({ ...input, logLabel: "premium test" });
    const result = await runPostEnrichmentPricePipeline(input, "");

    expect(result).toMatchObject({ rejectedCount: 0 });
    expect(asset.price).toBe(independent ? premium : null);
  });

  it("stages replay-safe prices without writing price_cache before canonical publication", async () => {
    const asset = makeAsset({
      id: "usdc-circle", symbol: "USDC", price: 0.9998, pegType: "peggedUSD",
      priceSyncedAt: 1_700_000_050, agreeSources: ["coingecko"], consensusSources: ["coingecko"],
    });
    const { db, sqlite } = fixtures.open();
    sqlite.exec("INSERT INTO price_cache (asset_id, price, updated_at) VALUES ('usdc-circle', 1.01, 100)");
    const stored = () => sqlite.prepare("SELECT * FROM price_cache").all();
    const incumbent = stored();

    const result = await runPostEnrichmentPricePipeline({
      ...pipelineInput(asset, db), assets: [asset, makeAsset({ frozen: true })],
      validationReferences: undefined,
    }, "");

    expect(isAbortResult(result)).toBe(false);
    if (isAbortResult(result)) throw new Error("unexpected abort result");
    expect(result.priceCacheEntries).toEqual([{
      id: "usdc-circle", price: 0.9998, source: "coingecko", confidence: "single-source",
      observedAt: 1_700_000_000, observedAtMode: "upstream", syncedAt: 1_700_000_050,
      agreeSources: ["coingecko"], consensusSources: ["coingecko"],
    }]);
    expect(stored()).toEqual(incumbent);
  });

  it("keeps a severe fallback when same-run CoinGecko and DexScreener quotes corroborate it", async () => {
    const asset = makeAsset({
      id: "fixture-usd", name: "Fixture", symbol: "FIX", geckoId: undefined,
      pegType: "peggedUSD",
      price: 0.3904,
      priceSource: "dexscreener-exact",
      priceConfidence: "fallback",
      consensusSources: ["dexscreener-exact"],
      agreeSources: ["dexscreener-exact"],
    });
    const primaryPriceResults = new Map<string, PrimaryPriceResult>([
      [asset.id, {
        price: 0.390247,
        source: "coingecko",
        selectedSource: "coingecko",
        confidence: "single-source",
        dlPrice: null,
        cgPrice: 0.390247,
        candidateSources: ["coingecko"],
        agreeSources: ["coingecko"],
        allPrices: { coingecko: 0.390247 },
        observedAt: 1_700_000_000,
        observedAtMode: "upstream",
      }],
    ]);

    const result = await runPostEnrichmentPricePipeline({
      ...pipelineInput(asset), primaryPriceResults, validationReferences: undefined,
    }, "");

    expect(isAbortResult(result)).toBe(false);
    if (isAbortResult(result)) {
      throw new Error("unexpected abort result");
    }
    expect(result.rejectedCount).toBe(0);
    expect(asset.price).toBe(0.3904);
    expect(asset.priceSource).toBe("dexscreener-exact");
  });

  // CR-43 / m6: old par rows (`protocol-redeem`) must age out on the source's own
  // 15-minute budget, measured from the row's write clock.
  it.each([
    [899, 1.27],
    [900, null],
    [84 * 86_400, null],
  ] as const)("republishes a legacy protocol-redeem par row aged %ss only inside its budget", async (ageSec, expected) => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const { sqlite, db } = makeCacheDb();
    const asset = makeAsset({
      id: "chfau-allunity", symbol: "CHFAU", geckoId: undefined, pegType: "peggedCHF", circulating: { peggedCHF: 6_300_000 },
      price: null, priceSource: undefined, priceConfidence: null, priceObservedAt: null, priceObservedAtMode: null,
    });
    const legacyParRow = {
      price: 1.27, updatedAt: now - ageSec, source: "protocol-redeem", confidence: "high" as const,
      observedAt: now - ageSec, observedAtMode: "local_fetch" as const, syncedAt: now - ageSec,
      agreeSources: ["protocol-redeem"], consensusSources: ["protocol-redeem"],
    };
    try {
      const result = await runPostEnrichmentPricePipeline({
        ...pipelineInput(asset, db), syncStartSec: now, priceCache: new Map([[asset.id, legacyParRow]]),
        validationReferences: { rates: { peggedCHF: 1.27 }, type: "fresh", updatedAt: now, typeByPeg: { peggedCHF: "fresh" } },
      }, "");
      if (isAbortResult(result)) throw new Error("unexpected abort");
      expect(asset.price ?? null).toBe(expected);
      if (expected != null) expect(asset).toMatchObject({ priceSource: "cached", priceConfidence: "fallback" });
    } finally {
      clock.mockRestore();
      sqlite.close();
    }
  });

  it.each([
    ["iusd-initia", "defillama-contract", null],
    ["iusd-initia", "protocol-redeem", null],
    ["weusd-picwe", "protocol-redeem", null],
    ["usdr-rise", "defillama-contract", null],
    ["alusdb-alchemix", "defillama-contract", 0.99907],
    ["svzchf-frankencoin", "dexscreener-exact", null, "base"],
    ["svzchf-frankencoin", "defillama-contract", null],
  ] as [string, string, number | null, string?][])("replays a stored %s %s quote only while this release still collects it", async (id, source, expected, chain) => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const quote = { price: 0.99907, observedAt: now - 420, observedAtMode: "upstream" as const };
    try {
      for (const store of source === "protocol-redeem" ? ["cached"] : ["cached", "staged"]) {
        const { sqlite, db } = makeCacheDb();
        if (store === "staged") {
          const stagedRow = source === "dexscreener-exact"
            ? { id, source, chain, target: "0xpool", price: 0.99907, observedAt: null, observedAtMode: "unknown" as const,
                recentActivity: { evidence: "positive-volume-m5" as const, collectedAt: now - 420 } }
            : { id, source, chain, ...quote };
          await writePriceCorroborationObservations(db, [stagedRow], now - 60);
        }
        const asset = makeAsset({ id, pegType: "peggedUSD", circulating: { peggedUSD: 1_449_615 }, price: null, priceSource: undefined, priceConfidence: null });
        const result = await runPostEnrichmentPricePipeline({
          ...pipelineInput(asset, db), syncStartSec: now,
          priceCache: new Map(store === "cached" ? [[id, { ...quote, updatedAt: now - 420, source, confidence: "single-source", syncedAt: now - 420,
            hasExplicitClocks: true, agreeSources: [source], consensusSources: [source] }]] : []),
        }, "");
        sqlite.close();
        expect([store, asset.price ?? null]).toEqual([store, expected]);
        if (store === "staged") expect(result).toMatchObject({ priceObservationEffectiveness: { publication: { policyRejected: expected == null ? 1 : 0 } } });
      }
    } finally { clock.mockRestore(); }
  });

  it.each([
    ["hbd-hive", 1.13, null, undefined], ["hbd-hive", 0.96, 0.96, undefined],
    ...["coingecko+kraken", "coingecko+uniswap-v3-dex"].map(source => ["frnt-wyoming", 1, null, undefined, source] as const),
    ["sbold-k3-capital", 1.09, 1.09, undefined, "protocol-redeem"], ["sbold-k3-capital", 1.09, null, undefined, "protocol-redeem", true],
    ...["frnt-wyoming", "hbd-hive"].flatMap(id => [true, false].map(first => [id, 0.4, null, first] as const)),
  ] as const)("checks cached and staged CG evidence for %s at %s (expected %s, CG first %s)", async (id, price, expected, first, source = "coingecko", unreadable = undefined) => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const { sqlite, db } = makeCacheDb();
    const quote = { price, observedAt: now - 60, observedAtMode: "upstream" as const };
    const rows = source !== "coingecko" ? [] : [{ id, source: "coingecko-low-volume", ...quote }];
    if (first != null) rows.push({ id, source: "jupiter", ...quote });
    await writePriceCorroborationObservations(db, first === false ? rows.reverse() : rows, now);
    const asset = makeAsset({ id, pegType: "peggedUSD", price: null, priceSource: undefined, priceConfidence: null });
    try {
      const result = await runPostEnrichmentPricePipeline({
        ...pipelineInput(asset, db), syncStartSec: now, hiveVetoPrice: 0.93, validationReferences: undefined,
        authoritativeOverrideStats: { ...createAuthoritativeLivePriceOverrideStats(), ...(unreadable && { vaultRateLedgerReason: "vault-rate-ledger-unreadable" }) },
        rejectedCgReasons: id === "hbd-hive" ? undefined : new Map([[id, COINGECKO_MICRO_VOLUME_OUTLIER_REASON]]),
        priceCache: new Map([[id, { ...quote, updatedAt: quote.observedAt, source, confidence: "single-source",
          syncedAt: quote.observedAt, agreeSources: source.split("+"), consensusSources: source.split("+") }]]),
      }, "");
      if (isAbortResult(result)) throw new Error("unexpected abort");
      expect(asset.price ?? null).toBe(expected);
      if (expected == null) expect(result.priceObservationEffectiveness?.publication.policyRejected).toBe(rows.length);
    } finally {
      clock.mockRestore();
      sqlite.close();
    }
  });
});
