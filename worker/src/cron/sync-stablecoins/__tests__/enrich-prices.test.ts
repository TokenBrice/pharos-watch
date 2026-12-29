import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { enrichMissingPrices, hasMissingPrice } from "../enrich-prices";
import { runDlContractPasses } from "../enrich-prices-defillama-pass";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import type { EnrichmentProgressReporter } from "../enrich-prices-progress";
import { makePeggedAsset } from "./_fixtures";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import {
  collectMissingPriceCandidates,
  isFreshFallbackObservedAt,
  isUsableFallbackPrice,
  parseUnixOrIsoTimestampSec,
} from "../enrich-prices-pass-common";

describe("enrichMissingPrices", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("returns all-zero stats and completes progress without any provider pass when only archives lack prices", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const assets = [
      makePeggedAsset({ id: "priced-a", symbol: "PRCA", price: 1.0002 }),
      makePeggedAsset({ id: "priced-b", symbol: "PRCB", price: 0.998 }),
    ];
    expect(assets.some((asset) => hasMissingPrice(asset))).toBe(false);
    assets.push(makePeggedAsset({ id: "fpi-frax", price: null }));
    const progressEvents: unknown[] = [];
    const onProgress: EnrichmentProgressReporter = (event) => {
      progressEvents.push(event);
    };

    const stats = await enrichMissingPrices(assets, { jupiterApiKey: null, coingeckoApiKey: null, onProgress });

    expect(stats).toEqual({
      totalMissing: 0,
      pass1: 0,
      pass1b: 0,
      passCmc: 0,
      passJupiter: 0,
      passDex: 0,
      passCgLowVolume: 0,
      finalMissing: 0,
      failedPasses: [],
    });
    expect(progressEvents).toEqual([
      { phase: "start", totalMissing: 0 },
      { phase: "complete", totalMissing: 0, finalMissing: 0, failedPasses: [] },
    ]);
    // The fast path exits before any provider, FX, or database work runs.
    expect(fetchSpy).not.toHaveBeenCalled();
    // Already-priced assets pass through untouched.
    expect(assets.map((asset) => asset.price)).toEqual([1.0002, 0.998, null]);
  });

  it("stamps explicit fallback confidence and the provider clock before returning a recovered price", async () => {
    const now = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const geckoId = ACTIVE_META_BY_ID.get("dllr-sovryn")!.geckoId!;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => Response.json(
      String(url).includes("/simple/price") ? { [geckoId]: { usd: 1, last_updated_at: now - 30 } } : { coins: {}, pairs: [] },
    )));
    const assets = [makePeggedAsset({ id: "dllr-sovryn", geckoId, price: null })];
    const stats = await enrichMissingPrices(assets);
    expect(stats).toMatchObject({ passCgLowVolume: 1, finalMissing: 0 });
    expect(assets[0]).toMatchObject({
      price: 1, priceSource: "coingecko-low-volume", priceConfidence: "fallback",
      priceObservedAt: now - 30, priceObservedAtMode: "upstream",
    });
  });
});

describe("fallback quote admission helpers", () => {
  it("preserves source indexes and omits unavailable enrichment rather than admitting it", () => {
    const assets = [
      makePeggedAsset({ id: "priced", price: 1 }),
      makePeggedAsset({ id: "missing", price: null }),
      makePeggedAsset({ id: "zero", price: 0 }),
    ];
    expect(collectMissingPriceCandidates(assets).map(({ asset, index }) => [asset.id, index])).toEqual([
      ["missing", 1], ["zero", 2],
    ]);
    expect(collectMissingPriceCandidates(assets, (asset) => asset.id === "missing" ? { target: "exact-address" } : null)).toEqual([
      { asset: assets[1], index: 1, target: "exact-address" },
    ]);
    expect(assets.map((asset) => asset.price)).toEqual([1, null, 0]);
  });

  it("requires an available clock inside the age and future-skew budgets", () => {
    const now = 1_777_000_000;
    expect(isFreshFallbackObservedAt(now - 600, 600, now)).toBe(true);
    expect(isFreshFallbackObservedAt(now - 601, 600, now)).toBe(false);
    expect(isFreshFallbackObservedAt(now + 120, 600, now)).toBe(true);
    expect(isFreshFallbackObservedAt(now + 121, 600, now)).toBe(false);
    for (const missing of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isFreshFallbackObservedAt(missing, 600, now)).toBe(false);
    }
  });

  it("parses upstream Unix/ISO clocks without inventing unavailable timestamps", () => {
    expect(parseUnixOrIsoTimestampSec(1_777_000_000.9)).toBe(1_777_000_000);
    expect(parseUnixOrIsoTimestampSec("2026-01-01T00:00:00Z")).toBe(1_767_225_600);
    for (const missing of [null, undefined, "", "not-a-date", Number.NaN, {}]) {
      expect(parseUnixOrIsoTimestampSec(missing)).toBeNull();
    }
  });

  it("admits plausible USD quotes and rejects nonpositive, nonfinite and out-of-peg values", () => {
    const asset = makePeggedAsset({ id: "usdt-tether", pegType: "peggedUSD" });
    expect(isUsableFallbackPrice(asset, 1, undefined)).toBe(true);
    for (const price of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 100]) {
      expect(isUsableFallbackPrice(asset, price, undefined)).toBe(false);
    }
  });

  it.each([
    ["HTTP 503", () => new Response("upstream error", { status: 503 })],
    ["malformed envelope", () => Response.json({ coins: "not-an-object" })],
  ] as const)("records DL_COINS circuit failure when an earlier batch succeeds before a later %s", async (_label, makeSecondResponse) => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      // Create enough contract addresses (> DL_CONTRACT_MAX_URL_LENGTH = 8,000) to force 2 DefiLlama batches.
      const assets = Array.from({ length: 175 }, (_, index) => makePeggedAsset({
        id: `batch-coin-${index}`,
        symbol: `BC${index}`,
        address: `0x${index.toString(16).padStart(40, "0")}`,
        chains: ["Ethereum"],
        price: null,
      }));
      let callCount = 0;
      vi.stubGlobal("fetch", vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) return Response.json({ coins: {} });
        return makeSecondResponse();
      }));

      const result = await runDlContractPasses(assets, undefined, undefined, db);
      expect(callCount).toBeGreaterThanOrEqual(2);
      expect(result.failures).toContain("dl-contracts");

      const row = sqlite
        .prepare("SELECT value FROM cache WHERE key = ?")
        .get(`circuit:${CIRCUIT_SOURCE.DL_COINS}`) as { value?: string } | undefined;
      expect(row?.value).toBeTruthy();
      expect(JSON.parse(row!.value!)).toMatchObject({ consecutiveFailures: 1 });
    } finally {
      sqlite.close();
    }
  });
});
