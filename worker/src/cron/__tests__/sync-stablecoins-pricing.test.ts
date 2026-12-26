import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyConsensusResults, buildDlListPrices, createValidationContextResolver } from "../sync-stablecoins/pricing";
import { validatePrimaryPriceCandidate } from "../../lib/price-publish-policy";
import type { PrimaryPriceResult } from "../sync-stablecoins/enrich-prices";
import type { PeggedAsset } from "../sync-stablecoins/enrich-prices";
import { makePeggedAsset } from "../sync-stablecoins/__tests__/_fixtures";
import { normalizeStablecoinsPayload } from "../sync-stablecoins/shared";

vi.mock("../../lib/price-publish-policy", () => ({
  validatePrimaryPriceCandidate: vi.fn(),
  validatePublishedAssetPrice: vi.fn(),
}));

const validatePrimaryPriceCandidateMock = vi.mocked(validatePrimaryPriceCandidate);

function makeAsset(overrides: Partial<PeggedAsset> = {}): PeggedAsset {
  return makePeggedAsset({ pegMechanism: "fiat-backed", ...overrides });
}

function makePriceResult(overrides: Partial<PrimaryPriceResult> = {}): PrimaryPriceResult {
  return {
    price: 1.001,
    source: "coingecko",
    confidence: "high",
    selectedSource: "coingecko",
    dlPrice: null,
    cgPrice: null,
    candidateSources: ["coingecko"],
    agreeSources: ["coingecko"],
    observedAt: 1_700_000_000,
    observedAtMode: "upstream",
    ...overrides,
  };
}

describe("DefiLlama list quote origin", () => {
  it("keeps an undated incumbent undated through repeated sync and publication", () => {
    const asset = makeAsset({ id: "usdt-tether", price: 1, priceSource: "defillama", priceObservedAt: null,
      priceUpdatedAt: 1_700_000_000, priceObservedAtMode: "unknown" });
    for (const syncStartSec of [1_700_000_060, 1_700_000_120]) {
      expect(buildDlListPrices([asset]).get(asset.id)?.observedAt).toBeNull();
      applyConsensusResults({ assets: [asset], primaryPriceResults: new Map(),
        validationContexts: createValidationContextResolver(), syncStartSec, reason: "primary" });
      expect(normalizeStablecoinsPayload({ peggedAssets: [asset] }).peggedAssets[0]).toMatchObject({
        price: 1, priceObservedAt: null, priceUpdatedAt: null, priceSyncedAt: syncStartSec,
      });
    }
  });

  it.each([undefined, "defillama", "defillama-list"])("retains upstream list quotes with source %s", (priceSource) => {
    const asset = makeAsset({ id: "usdt-tether", supplySource: undefined, price: 1,
      priceSource, priceObservedAt: 1_700_000_000, priceObservedAtMode: "upstream" });
    expect(buildDlListPrices([asset]).get(asset.id)).toEqual({
      price: 1, observedAt: 1_700_000_000, observedAtMode: "upstream",
    });
  });

  it.each(["defillama-contract", "coingecko", "coingecko-mirror", "coingecko-low-volume", "protocol-redeem"])(
    "does not relabel supplemental %s prices when supply is onchain", (priceSource) => {
      const asset = makeAsset({ id: "sreusd-resupply", supplySource: "onchain-total-supply",
        price: 1.024822430690978, priceSource, priceObservedAt: 1_700_000_000 });
      expect(buildDlListPrices([asset]).has(asset.id)).toBe(false);
    },
  );
});

describe("pricing application helpers", () => {
  beforeEach(() => {
    validatePrimaryPriceCandidateMock.mockReset();
    validatePrimaryPriceCandidateMock.mockReturnValue({
      accepted: true,
      reason: "ok",
    });
  });

  it("applies primary consensus candidate and stamps metadata", () => {
    const assets = [
      makeAsset({
        id: "usdt-tether",
        supplySource: undefined,
      }),
    ];
    const archives = [makeAsset({ id: "fpi-frax", price: 1.14 }), makeAsset({ id: "archive", frozen: true, price: 1 })];
    expect(buildDlListPrices(archives).size).toBe(0);
    const before = archives.map(asset => ({ ...asset, supplySource: "defillama" }));
    const candidate = makePriceResult({
      price: 1.003,
      source: "coingecko+pyth",
      selectedSource: "pyth",
      candidateSources: ["coingecko", "pyth", "defillama-list"],
      agreeSources: ["coingecko", "pyth"],
    });
    applyConsensusResults({
      assets: [...assets, ...archives],
      primaryPriceResults: new Map([["usdt-tether", candidate], ["fpi-frax", candidate]]),
      validationContexts: createValidationContextResolver(),
      syncStartSec: 1_800_000_000,
      reason: "primary",
    });

    expect(archives).toEqual(before);
    expect(assets[0].price).toBe(1.003);
    expect(assets[0].priceSource).toBe("coingecko+pyth");
    expect(assets[0].priceSelectedSource).toBe("pyth");
    expect(assets[0].consensusSources).toEqual(["coingecko", "pyth", "defillama-list"]);
    expect(assets[0].agreeSources).toEqual(["coingecko", "pyth"]);
    expect(assets[0].priceObservedAt).toBe(1_700_000_000);
    expect(assets[0].priceObservedAtMode).toBe("upstream");
    expect(assets[0].priceSyncedAt).toBe(1_800_000_000);
    expect(assets[0].priceConfidence).toBe("high");
  });

  it.each([
    ["fusd-freedom-dollar", "coingecko-low-volume", "fallback", 1790853290],
    ["usdt-tether", "coingecko", "single-source", 1791304200],
  ] as const)("preserves retained %s confidence and original observation clock", (id, source, confidence, observedAt) => {
    const asset = makeAsset({ id, price: 0.9979, priceSource: source, priceConfidence: confidence,
      priceObservedAt: observedAt, priceUpdatedAt: observedAt, priceObservedAtMode: "upstream" });
    applyConsensusResults({
      assets: [asset], primaryPriceResults: new Map(), validationContexts: createValidationContextResolver(),
      syncStartSec: 1791304218, reason: "primary",
    });
    expect(asset).toMatchObject({ price: 0.9979, priceSource: source, priceConfidence: confidence,
      priceObservedAt: observedAt, priceObservedAtMode: "upstream", priceSyncedAt: 1791304218 });
  });

  it("repairs an already inflated retained low-volume confidence without renewing its observation", () => {
    const asset = makeAsset({ id: "fusd-freedom-dollar", price: 0.9979057499084988,
      priceSource: "coingecko-low-volume", priceConfidence: "single-source",
      priceObservedAt: 1790853290, priceUpdatedAt: 1790853290, priceObservedAtMode: "upstream",
      supplyRestored: true });
    applyConsensusResults({ assets: [asset], primaryPriceResults: new Map(),
      validationContexts: createValidationContextResolver(), syncStartSec: 1791309661, reason: "primary" });
    expect(asset).toMatchObject({ price: 0.9979057499084988, priceSource: "coingecko-low-volume",
      priceConfidence: "fallback", priceObservedAt: 1790853290, priceObservedAtMode: "upstream",
      priceSyncedAt: 1791309661, supplyRestored: true });
  });

  it.each([900, 901])("bounds missing-candidate retention at the CG budget (age=%i)", (age) => {
    const assets = [
      makeAsset({
        price: 0.999,
        priceSource: "coingecko",
        priceObservedAt: 1_800_000_000 - age,
        priceUpdatedAt: 1_800_000_000 - age,
        priceConfidence: "single-source",
      }),
    ];

    applyConsensusResults({
      assets,
      primaryPriceResults: new Map<string, PrimaryPriceResult>(),
      validationContexts: createValidationContextResolver(),
      syncStartSec: 1_800_000_000,
      reason: "primary",
    });

    expect(assets[0].price).toBe(age <= 900 ? 0.999 : null);
    expect(normalizeStablecoinsPayload({ peggedAssets: assets }).peggedAssets[0].priceSource)
      .toBe(age <= 900 ? "coingecko" : "missing");
    expect(assets[0].priceObservedAt).toBe(age <= 900 ? 1_800_000_000 - age : null);
  });

  it("clears CoinGecko-family intake prices when primary rejected CG, but retains DefiLlama intake", () => {
    const assets = [
      makeAsset({ id: "hbd-hive", price: 1.13, priceSource: "coingecko-mirror", priceObservedAt: 1_800_000_000 - 30, priceObservedAtMode: "upstream" }),
      makeAsset({ id: "usdt-tether", price: 1.0, priceSource: "defillama", priceObservedAt: 1_800_000_000 - 30, priceObservedAtMode: "upstream" }),
    ];
    applyConsensusResults({
      assets, primaryPriceResults: new Map(), validationContexts: createValidationContextResolver(),
      syncStartSec: 1_800_000_000, reason: "primary",
      rejectedCgReasons: new Map([["hbd-hive", "hive_market_divergence_veto"], ["usdt-tether", "coingecko_micro_volume_outlier"]]),
    });
    expect(assets[0].price).toBeNull();
    expect(assets[1].price).toBe(1.0);
  });

  it.each([900, 901])("bounds rejected-candidate retention at the CG budget (age=%i)", (age) => {
    const assets = [
      makeAsset({
        id: "usdt-tether",
        price: 1.001,
        priceSource: "coingecko",
        priceConfidence: "single-source",
        priceObservedAt: 1_800_000_000 - age,
      }),
    ];
    const candidate = makePriceResult({
      price: 1.08,
      source: "coingecko",
      confidence: "single-source",
    });

    validatePrimaryPriceCandidateMock.mockReturnValue({
      accepted: false,
      reason: "temporal-jump-quarantine",
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    applyConsensusResults({
      assets,
      primaryPriceResults: new Map([["usdt-tether", candidate]]),
      validationContexts: createValidationContextResolver(),
      syncStartSec: 1_800_000_000,
      reason: "primary",
    });

    expect(assets[0].price).toBe(age <= 900 ? 1.001 : null);
    expect(normalizeStablecoinsPayload({ peggedAssets: assets }).peggedAssets[0].priceSource)
      .toBe(age <= 900 ? "coingecko" : "missing");
    expect(assets[0].priceObservedAt).toBe(age <= 900 ? 1_800_000_000 - age : null);
    warnSpy.mockRestore();
  });

  it("primary pass defaults supply source", () => {
    const primaryOnly = [
      makeAsset({
        id: "usdt-tether",
      }),
    ];

    applyConsensusResults({
      assets: primaryOnly,
      primaryPriceResults: new Map([["usdt-tether", makePriceResult({ price: 1.0 })]]),
      validationContexts: createValidationContextResolver(),
      syncStartSec: 1_800_000_000,
      reason: "primary",
    });

    expect(primaryOnly[0].supplySource).toBe("defillama");
  });
});
