import { describe, expect, it } from "vitest";
import { chainSplitRowsSha256 } from "@shared/lib/safety-score-v9/economic-partition";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { StablecoinListResponseSchema } from "@shared/types/supply";
import { CHAIN_META } from "@shared/types/chain-identity";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import {
  getCirculatingRawOrNull,
  SUPPLEMENTAL_RESTORE_MAX_AGE_SEC,
  SUPPLEMENTAL_RESTORE_MAX_FUTURE_SKEW_SEC,
} from "@shared/lib/supply";
import type { PeggedAsset } from "../enrich-prices-shared";
import { loadPreviousStablecoinsById, mergeSupplementalLastKnownGood, restoreCuratedAggregateChainPartition, restoreMissingTrackedAssets, restorePreferredNativeSupply, reviewedOnchainSupplyHoldFields, withholdUnclockedCarriedSupply } from "../supply-restore";
import { normalizeStablecoinsPayload } from "../payload-normalize";
import { CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS, getOnchainSupplyHoldReason } from "@shared/lib/onchain-supply-probe";

const NOW_SEC = 1_780_000_000;

function asset(input: Partial<PeggedAsset> & Pick<PeggedAsset, "id" | "symbol">): PeggedAsset {
  return {
    name: input.symbol,
    pegType: "peggedUSD",
    pegMechanism: "fiat-backed",
    price: null,
    priceSource: "missing",
    circulating: {},
    chainCirculating: {},
    chains: [],
    ...input,
  } as PeggedAsset;
}

function metaFor(id: string) {
  const meta = ACTIVE_STABLECOINS.find(entry => entry.id === id);
  if (!meta) throw new Error(`missing preferred supply fixture: ${id}`);
  return meta;
}

function merge(current: PeggedAsset, previous: PeggedAsset) {
  return mergeSupplementalLastKnownGood([current], new Map([[previous.id, previous]]), new Set(), NOW_SEC);
}

function track(previous: PeggedAsset) {
  const result = restoreMissingTrackedAssets([], new Map([[previous.id, previous]]), NOW_SEC);
  return { ...result, asset: result.assets.find(row => row.id === previous.id)! };
}

function restores(previous: PeggedAsset) {
  return [merge(asset({ id: previous.id, symbol: previous.symbol }), previous).assets[0],
    track(previous).asset];
}

function xaut(input: Partial<PeggedAsset>) {
  return asset({ id: "xaut-tether", symbol: "XAUT", supplySource: "onchain-circulating-supply", ...input });
}

const chainRow = (current: number) => ({ current, circulatingPrevDay: 0, circulatingPrevWeek: 0, circulatingPrevMonth: 0 });
const syrupChainCirculating = (overrides: Record<string, ReturnType<typeof chainRow>> = {}) => ({
  Ethereum: chainRow(70_000_000), Plasma: chainRow(10_000_000), BSC: chainRow(10_000_000), Mantle: chainRow(10_000_000), Ink: chainRow(0), ...overrides,
});
// syrupUSDT's fresh CoinGecko fallback row and its last curated on-chain packet.
const syrup = (input: Partial<PeggedAsset> = {}) => asset({ id: "syrupusdt-maple", symbol: "syrupUSDT", supplySource: "coingecko-fallback", circulating: { peggedUSD: 100_000_000 }, ...input });
const syrupPacket = (input: Partial<PeggedAsset> = {}) => syrup({ supplySource: "onchain-total-supply", chainCirculating: syrupChainCirculating(), supplyObservedAt: NOW_SEC - 900, ...input });

/** The merge kept the fresh row and restored nothing. */
function expectKept(result: ReturnType<typeof merge>, current: PeggedAsset, expiredIds: string[] = []) {
  expect([result.restoredCount, result.expiredRestoreIds]).toEqual([0, expiredIds]);
  expect(result.assets).toEqual([current]);
  expect(result.assets[0]).toBe(current);
}
const withheldXaut = () => xaut({ circulating: {}, supplySource: "onchain-supply-withheld", price: 3_500, priceSource: "coingecko" });

describe("mergeSupplementalLastKnownGood carry-forward ceiling", () => {
  it("bootstraps BUIDL before native carry", () => {
    const id = "buidl-blackrock";
    const native = asset({ id, symbol: "BUIDL", supplySource: "onchain-total-supply", supplyObservedAt: NOW_SEC,
      circulating: { peggedUSD: 1000 }, chainCirculating: Object.fromEntries(
        metaFor(id).contracts!.map(c => [CHAIN_META[c.chain].name, { current: 100 }])) });
    const legacy = asset({ ...native, supplySource: "defillama", supplyRestored: true, supplyObservedAt: NOW_SEC - 60,
      circulating: { peggedUSD: 900 }, chainCirculating: { ...native.chainCirculating, Tempo: { current: null } },
      supplyChainGuard: { reason: "supply-chain-dropout", status: "chains-unavailable", partialCoverage: true, chains: [{
        chainLabel: "Tempo", listCurrentUsd: null, baselineUsd: 100, baselineObservedAt: NOW_SEC - 60,
        baselineSource: "seed", resolution: "unavailable",
      }] } });
    expect(restorePreferredNativeSupply(native, { ...legacy, supplyRestored: undefined }, NOW_SEC).circulating).toEqual({});
    let previous = legacy;
    for (const [success, supplySource, supplyObservedAt] of [
      [false, "defillama", NOW_SEC - 60], [true, "onchain-total-supply", NOW_SEC], [false, "onchain-total-supply", NOW_SEC],
    ] as const) {
      previous = success ? merge(native, previous).assets[0]
        : restorePreferredNativeSupply(asset({ id, symbol: "BUIDL" }), previous, NOW_SEC + 1);
      const packet = supplySource === "defillama" ? legacy : native;
      expect(previous).toMatchObject({ supplySource, supplyObservedAt, circulating: packet.circulating });
      expect(previous.chainCirculating).toEqual(packet.chainCirculating);
      expect(previous.supplyRestored).toBe(success ? undefined : true);
      expect(previous.supplyChainGuard).toEqual(packet.supplyChainGuard);
    }
  });
  it.each(["usg-tangent", "usyc-hashnote", "jtrsy-anemoy"].map(metaFor))(
    "restores only bounded native supply for preferred $id", (meta) => {
      const labels = [...new Set(meta.contracts!
        .filter(({ address }) => !CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS[meta.id]?.some((copy) => copy.address === address))
        .map((contract) => CHAIN_META[contract.chain].name))];
      for (const [source, age, admitted] of [
        ["coingecko-fallback", 60, false],
        ["onchain-total-supply", 60, true],
        ["onchain-total-supply", SUPPLEMENTAL_RESTORE_MAX_AGE_SEC + 1, false],
      ] as const) {
        const previous = asset({
          id: meta.id, symbol: meta.symbol, supplySource: source, supplyObservedAt: NOW_SEC - age,
          circulating: { peggedUSD: labels.length * 100 },
          chainCirculating: Object.fromEntries(labels.map((label) => [label, { current: 100 }])),
        });
        const supplemental = merge(asset({ id: meta.id, symbol: meta.symbol }), previous);
        const tracked = track(previous);
        const trackedAsset = tracked.asset;
        expect(supplemental.restoredCount).toBe(admitted ? 1 : 0);
        expect(tracked.restoredIds.includes(meta.id)).toBe(admitted);
        if (admitted) {
          for (const restored of [supplemental.assets[0], trackedAsset]) {
            expect(restored.supplySource).toBe(source);
            expect(restored.circulating).toEqual(previous.circulating);
            expect(restored.chainCirculating).toEqual(previous.chainCirculating);
            expect(restored.supplyObservedAt).toBe(previous.supplyObservedAt);
          }
        } else {
          expect(supplemental.assets[0].circulating).toEqual({});
          expect(tracked.droppedIds).not.toContain(meta.id);
          expect(trackedAsset).toMatchObject({ circulating: {}, supplySource: "onchain-supply-withheld" });
          expect(trackedAsset.supplyUnavailableReason).toBeUndefined();
          expect(getCirculatingRawOrNull(trackedAsset)).toBeNull();
          expect(trackedAsset.supplyObservedAt).toBeUndefined();
          expect(trackedAsset.supplyRestored).toBeUndefined();
        }
      }
    },
  );

  it("restores USG's keeper-adjusted circulating packet across an unreadable read", () => {
    const previousFor = (age: number) => asset({
      id: "usg-tangent",
      symbol: "USG",
      supplySource: "onchain-circulating-supply",
      supplyObservedAt: NOW_SEC - age,
      circulating: { peggedUSD: 4_040_000 },
      chainCirculating: { Ethereum: { chainId: "ethereum", current: 4_040_000 } },
      chains: ["Ethereum"],
    });

    const preferred = (previous: PeggedAsset) => restorePreferredNativeSupply(
      asset({ id: previous.id, symbol: previous.symbol, supplySource: "onchain-supply-withheld" }), previous, NOW_SEC,
    );
    for (const age of [60, SUPPLEMENTAL_RESTORE_MAX_AGE_SEC]) {
      const previous = previousFor(age);
      const { supplySource, supplyObservedAt, circulating, chainCirculating } = previous;
      for (const row of [...restores(previous), preferred(previous)]) {
        expect(row).toMatchObject({ supplySource, supplyObservedAt, circulating, chainCirculating, supplyRestored: true });
      }
    }
    expect(preferred(previousFor(SUPPLEMENTAL_RESTORE_MAX_AGE_SEC + 1)).supplyRestored).toBeUndefined();
  });

  it.each([
    { id: "ustb-superstate", labels: ["Ethereum", "Plume", "Solana"] },
    { id: "gtusdcp-gauntlet", labels: ["Ethereum", "Base", "Arbitrum"] },
  ])("rejects $id chain partitions through every carry path while preserving CoinGecko supply", ({ id, labels }) => {
    const current = asset({ id, symbol: id, circulating: { peggedUSD: 300 }, supplySource: "coingecko-fallback" });
    const previous = asset({
      ...current, supplyObservedAt: NOW_SEC - 60,
      chainCirculating: Object.fromEntries(labels.map((label) => [label, { current: 100 }])),
    });
    for (const withProvenance of [false, true]) {
      previous.chainPartition = withProvenance ? {
        basis: "onchain-share", observedAt: NOW_SEC - 60, onchainUsd: 300, ratio: 1, admission: "entered",
      } : undefined;
      expect(restoreCuratedAggregateChainPartition(current, previous, NOW_SEC, true)).toBeNull();
      const restored = restores(previous);
      for (const row of restored) {
        expect(row.circulating).toEqual(previous.circulating);
        expect(row.supplyObservedAt).toBe(previous.supplyObservedAt);
        expect(row.chainCirculating).toEqual({});
        expect(row.chainPartition).toBeUndefined();
      }
    }
    previous.supplySource = "onchain-total-supply";
    previous.chainPartition = undefined;
    expect(restoreCuratedAggregateChainPartition(current, previous, NOW_SEC)).toBeNull();
    const restoredStock = track(previous);
    const restoredAsset = restoredStock.asset;
    if (id === "ustb-superstate") {
      expect(restoredAsset?.chainCirculating).toEqual(previous.chainCirculating);
      expect(restoredAsset?.supplySource).toBe("onchain-total-supply");
    } else {
      expect(restoredAsset).toBeUndefined();
      expect(restoredStock.droppedIds).toContain(id);
      expect(merge(asset({ id, symbol: id }), previous).restoredCount).toBe(0);
    }
  });

  it("withholds sBOLD’s pre-hold stock, valuation and baselines through publication and both restore paths", () => {
    const id = "sbold-k3-capital";
    const poisoned = asset({
      id, symbol: "sBOLD", supplySource: "onchain-total-supply", supplyObservedAt: NOW_SEC - 60,
      circulatingNative: 4.4e19, circulating: { peggedUSD: 4.8e19 }, circulatingPrevDay: { peggedUSD: 4.8e19 },
      chainCirculating: { Ethereum: { current: 4.8e19 } }, valuationPriceUsd: 1.09, valuationObservedAtSec: NOW_SEC - 60,
      supplyChangeBaselines: { day: { observedAt: NOW_SEC - 86400, circulatingUsd: 4.8e19, circulatingNative: 4.4e19 } },
    });
    for (const row of [...restores(poisoned), ...normalizeStablecoinsPayload({ peggedAssets: [poisoned] }, NOW_SEC).peggedAssets]) {
      expect(row).toMatchObject({ supplySource: "onchain-supply-withheld", supplyUnavailableReason: "economic-float-unreconciled",
        circulating: {}, chainCirculating: { Ethereum: { current: null } } });
      expect(getCirculatingRawOrNull(row)).toBeNull();
      for (const key of ["circulatingNative", "valuationPriceUsd", "valuationObservedAtSec", "supplyObservedAt", "supplyRestored", "supplyChangeBaselines"] as const) {
        expect(row[key]).toBeUndefined();
      }
    }
  });

  it("clears admitted chain partition provenance when the reviewed supply hold withholds the row", () => {
    const current = asset({
      id: "sfrax-frax", symbol: "sFRAX", supplySource: "coingecko-fallback", circulating: { peggedUSD: 100 },
      chainPartition: { basis: "onchain-share", observedAt: NOW_SEC - 60, onchainUsd: 100, ratio: 1, admission: "entered" },
    });
    const hold = reviewedOnchainSupplyHoldFields(current, NOW_SEC);
    expect(hold).toHaveProperty("chainPartition", undefined);
    const [normalized] = normalizeStablecoinsPayload({ peggedAssets: [current] }, NOW_SEC).peggedAssets;
    expect(normalized.supplySource).toBe("onchain-supply-withheld");
    expect(normalized.circulating).toEqual({});
    expect(normalized.chainPartition).toBeUndefined();
    expect(current.chainPartition).toBeDefined();
  });
  it("keeps restorable CG supply when its independently aged chain partition expires", () => {
    const previous = syrup({ supplyObservedAt: NOW_SEC - 60, chainCirculating: syrupChainCirculating(),
      chainPartition: { basis: "onchain-share", observedAt: NOW_SEC - SUPPLEMENTAL_RESTORE_MAX_AGE_SEC - 1,
        onchainUsd: 100_000_000, ratio: 1, admission: "carried" },
    });
    for (const restored of restores(previous)) {
      expect(restored.circulating).toEqual(previous.circulating);
      expect(restored.supplyObservedAt).toBe(NOW_SEC - 60);
      expect(restored.chainCirculating).toEqual({});
      expect(restored.chainPartition).toBeUndefined();
    }
  });
  it.each([
    ["hbusdt-hyperbeat", "coingecko", 94_041, false],
    ["tryb-bilira", "coingecko-low-volume", 604_800, true],
    ["usdc-circle", "chainlink-nav", 345_600, true],
    ["usdc-circle", "coingecko+pyth", 300, true],
    ["usdc-circle", "coingecko+pyth", 301, false],
  ] as const)("restores %s supply independently of %s price age %i", (id, source, age, admitted) => {
    const previous = asset({
      id, symbol: id, price: 1, priceSource: source,
      priceObservedAt: NOW_SEC - age, priceObservedAtMode: "upstream",
      supplyObservedAt: NOW_SEC - 60, circulating: { peggedUSD: 123_456 },
    });
    for (const restored of restores(previous)) {
      expect(restored.circulating).toEqual(previous.circulating);
      expect(restored.supplyObservedAt).toBe(NOW_SEC - 60);
      expect(restored.supplyRestored).toBe(true);
      expect(restored.price).toBe(admitted ? 1 : null);
      expect(normalizeStablecoinsPayload({ peggedAssets: [restored] }).peggedAssets[0].priceSource)
        .toBe(admitted ? source : "missing");
      expect(restored.priceObservedAt).toBe(admitted ? NOW_SEC - age : null);
    }
    expect(previous.price).toBe(1);
    expect(previous.priceSource).toBe(source);
  });
  it.each([
    ["coingecko", null],
    ["coingecko", Number.NaN],
    ["coingecko", NOW_SEC + 601],
    ["defillama", null],
  ] as const)("drops a carried %s price whose original observation %s is unproven", (source, priceObservedAt) => {
    const previous = asset({
      id: "usdc-circle", symbol: "USDC", price: 1, priceSource: source, priceObservedAt,
      supplyObservedAt: NOW_SEC - 60, circulating: { peggedUSD: 123_456 },
    });
    const restored = track(previous).asset;
    expect(restored.circulating).toEqual(previous.circulating);
    expect(restored.supplyRestored).toBe(true);
    expect(restored.price).toBeNull();
  });
  it("strips legacy synthetic chain history before cache restoration, preserving observed zero", async () => {
    const db = mockD1([{ match: "FROM cache", rows: [{ updated_at: NOW_SEC, value: JSON.stringify({ peggedAssets: [
      asset({ id: "paxg-paxos", symbol: "PAXG", supplySource: "onchain-total-supply", chainCirculating: { Ethereum: chainRow(100) } }),
      asset({ id: "usdc-circle", symbol: "USDC", supplySource: "defillama", chainCirculating: { Ethereum: chainRow(100) } }),
    ] }) }] }]);
    const { previousAssetsById } = await loadPreviousStablecoinsById(db);
    expect(previousAssetsById.get("paxg-paxos")?.chainCirculating?.Ethereum).toEqual({ current: 100 });
    expect(previousAssetsById.get("usdc-circle")?.chainCirculating?.Ethereum?.circulatingPrevDay).toBe(0);
  });
  it.each(["cngn-compliant-naira", "cusdo-openeden", "syzusd-yuzu"])(
    "does not restore obsolete on-chain roster for %s through either supplemental path", (id) => {
      const previous = asset({ id, symbol: id, circulating: { peggedUSD: 100 },
        supplySource: "onchain-total-supply", supplyObservedAt: NOW_SEC - 60,
        chainCirculating: { Ethereum: chainRow(100) },
      });
      for (const current of [[], [asset({ id, symbol: id })]]) {
        const result = mergeSupplementalLastKnownGood(current, new Map([[id, previous]]), new Set(), NOW_SEC);
        expect(result.restoredCount).toBe(0);
        expect(result.assets.some((row) => row.supplySource === "onchain-total-supply")).toBe(false);
      }
    },
  );

  it("carries the whole native census without granting share carry", () => {
    const previous = syrupPacket({ nativeChainPartition: { basis: "onchain-native", observedAt: NOW_SEC - 900,
      onchainUsd: 100_000_000, ratio: 1, admission: "entered", chainRowsSha256: chainSplitRowsSha256(syrupChainCirculating()) } });
    for (const row of restores(previous)) {
      expect(row.nativeChainPartition).toEqual({ ...previous.nativeChainPartition, admission: "carried" });
      expect(row.chainCirculating).toEqual(previous.chainCirculating);
    }
    expect(restoreCuratedAggregateChainPartition(syrup(), previous, NOW_SEC, true)).toBeNull();
    previous.nativeChainPartition!.chainRowsSha256 = "a".repeat(64);
    expect(merge(syrup({ circulating: {} }), previous).restoredCount).toBe(0);
  });

  it("does not implicitly restore a CG-detail partition without a current unreadable read", () => {
    const current = syrup({ price: 1.12, priceSource: "defillama", priceUpdatedAt: NOW_SEC,
      circulating: { peggedUSD: 100_000_000.05 }, circulatingPrevDay: { peggedUSD: 104_000_000 } });
    const previous = syrupPacket({ price: 1.1, priceSource: "coingecko", circulatingPrevDay: { peggedUSD: 90_000_000 } });

    const result = merge(current, previous);

    expectKept(result, current);
    expect(result.assets[0].supplyRestored).toBeUndefined();
    expect(result.assets[0].supplyObservedAt).toBeUndefined();
    expect(result.assets[0].chainCirculating).not.toBe(previous.chainCirculating);
    // Other supplemental lanes retain their existing exact-total restoration contract.
    expect(restoreCuratedAggregateChainPartition(current, previous, NOW_SEC)?.asset.chainCirculating)
      .toEqual(previous.chainCirculating);
    expect(
      StablecoinListResponseSchema.safeParse(normalizeStablecoinsPayload({ peggedAssets: result.assets })).success,
    ).toBe(true);
  });

  it.each<[string, Partial<PeggedAsset>, string[]?]>([
    ["extra stale chain", { chainCirculating: syrupChainCirculating({ Ethereum: chainRow(69_000_000), "Removed Chain": chainRow(1_000_000) }) }],
    ["negative circulating bucket", { circulating: { peggedUSD: 101_000_000, unexpected: -1_000_000 } }],
    ["malformed chain history", { chainCirculating: syrupChainCirculating({ Ethereum: { ...chainRow(70_000_000), circulatingPrevWeek: -1 } }) }],
    ["expired observation", { supplyObservedAt: NOW_SEC - SUPPLEMENTAL_RESTORE_MAX_AGE_SEC - 1 }, ["syrupusdt-maple"]],
    ["future observation", { supplyObservedAt: NOW_SEC + SUPPLEMENTAL_RESTORE_MAX_FUTURE_SKEW_SEC + 1 }, ["syrupusdt-maple"]],
  ])("retains the fresh fallback when the curated packet has %s", (_label, patch, expiredIds = []) => {
    const current = syrup();
    const previous = syrupPacket(patch);
    expectKept(merge(current, previous), current);
    expect(restoreCuratedAggregateChainPartition(current, previous, NOW_SEC)?.expired ? [current.id] : [])
      .toEqual(expiredIds);
  });

  it("does not restore syrupUSDC's old partition after the Arc deployment expands its roster", () => {
    const current = syrup({ id: "syrupusdc-maple", symbol: "syrupUSDC" });
    const previous = syrupPacket({ id: current.id, symbol: current.symbol, chainCirculating: {
      Ethereum: chainRow(70_000_000), Base: chainRow(10_000_000), Arbitrum: chainRow(5_000_000), Solana: chainRow(10_000_000),
      Ink: chainRow(0), Monad: chainRow(5_000_000), "Robinhood Chain": chainRow(0), Tempo: chainRow(0),
    } });
    expectKept(merge(current, previous), current);
  });

  it.each([false, true])("requires corrected SkyLink evidence for generic sUSDS partition carry (%s)", (corrected) => {
    const current = asset({ id: "susds-sky", symbol: "sUSDS", supplySource: "coingecko-fallback", circulating: { peggedUSD: 100 } });
    const previous = asset({ ...current, supplySource: "onchain-total-supply", supplyObservedAt: NOW_SEC - 60,
      chainCirculating: { Ethereum: { current: corrected ? 50 : 60 }, Base: { current: 10 }, Optimism: { current: 10 },
        Arbitrum: { current: 10 }, Unichain: { current: 10 },
        ...(corrected ? { "sUSDS unattributed SkyLink escrow": { current: 10 } } : {}) },
    });

    expect(restoreCuratedAggregateChainPartition(current, previous, NOW_SEC)?.asset.chainCirculating)
      .toEqual(corrected ? previous.chainCirculating : undefined);
  });

  it.each(["defillama", "coingecko-fallback", undefined] as const)(
    "refuses XAUT carry-forward from %s across merge and missing-tracked restore",
    (supplySource) => {
      const current = withheldXaut();
      const previous = xaut({ circulating: { peggedGOLD: 2_800_000_000 }, supplySource, supplyObservedAt: NOW_SEC - 60 });
      expectKept(merge(current, previous), current, ["xaut-tether"]);
      const tracked = track(previous);
      expect(tracked.restoredIds).not.toContain("xaut-tether");
      expect(tracked.droppedIds).toContain("xaut-tether");
    },
  );

  it.each([-1, NOW_SEC - 0.5])("refuses an invalid supply observation %s", (supplyObservedAt) => {
    const current = xaut({ circulating: {} });
    expectKept(merge(current, xaut({ circulating: { peggedUSD: 500_000_000 }, supplyObservedAt })), current, ["xaut-tether"]);
  });

  it("publishes an admitted zero over a prior positive and carries native quantity with an unread one", () => {
    const zero = xaut({ circulating: { peggedUSD: 0 }, chainCirculating: { Ethereum: chainRow(0) }, supplySource: "onchain-total-supply", supplyObservedAt: NOW_SEC - 30 });
    const previous = xaut({ circulating: { peggedUSD: 100 }, circulatingNative: 749_423.56, supplyObservedAt: NOW_SEC - 86_400 });
    const result = merge(zero, previous);
    expectKept(result, zero);
    const normalized = normalizeStablecoinsPayload({ peggedAssets: result.assets }, NOW_SEC);
    expect(getCirculatingRawOrNull(normalized.peggedAssets[0])).toBe(0);
    expect(StablecoinListResponseSchema.safeParse(normalized).success).toBe(true);
    expect(merge(withheldXaut(), previous).assets[0]).toMatchObject({ circulatingNative: 749_423.56, price: 3_500 });
    expect(track(previous).restoredIds).toContain("xaut-tether");
  });

  it("keeps hold, primary-duplicate and expired-predecessor precedence around a current zero", () => {
    const zero = (id: string) => asset({ id, symbol: id, circulating: { peggedUSD: 0 }, supplyObservedAt: NOW_SEC - 30 });
    const expiredPrevious = xaut({ circulating: { peggedUSD: 100 },
      supplyObservedAt: NOW_SEC - SUPPLEMENTAL_RESTORE_MAX_AGE_SEC - 1,
    });
    const result = mergeSupplementalLastKnownGood(
      [zero("sfrax-frax"), zero("usdc-circle"), zero("xaut-tether")],
      new Map([[expiredPrevious.id, expiredPrevious]]),
      new Set(["usdc-circle"]),
      NOW_SEC,
    );
    expect(result.skippedDuplicates).toBe(1);
    expect([result.restoredCount, result.expiredRestoreIds]).toEqual([0, []]);
    const byId = new Map(result.assets.map((row) => [row.id, row]));
    expect(byId.has("usdc-circle")).toBe(false);
    expect(byId.get("sfrax-frax")?.supplySource).toBe("onchain-supply-withheld");
    expect(getCirculatingRawOrNull(byId.get("xaut-tether"))).toBe(0);
  });

  it("refuses a prior value that names no observation clock instead of re-dating it", () => {
    const current = asset({ id: "paxg-paxos", symbol: "PAXG", circulating: {} });
    const previous = asset({ ...current, circulating: { peggedUSD: 900_000_000 } });

    const result = merge(current, previous);

    expect(result.restoredCount).toBe(0);
    expect(result.unclockedRestoreIds).toEqual(["paxg-paxos"]);
    expect(result.assets[0]).toBe(current);
    expect(getCirculatingRawOrNull(result.assets[0])).toBeNull();
    expect(result.assets[0]?.supplyObservedAt).toBeUndefined();
    expect(result.assets[0]?.supplyRestored).toBeUndefined();
  });

  it("does not re-date a carried row from the cache write clock", async () => {
    const carried = asset({
      id: "usdc-circle", symbol: "USDC", supplySource: "coingecko-fallback",
      circulating: { peggedUSD: 100 }, supplyRestored: true,
    });
    const observed = asset({
      id: "usdt-tether", symbol: "USDT", supplySource: "defillama",
      circulating: { peggedUSD: 100 },
    });
    // Pre-release rows of state-clocked preferred plans: an unclocked native packet and CADD's DefiLlama cap.
    const preRelease = [asset({ id: "zarm-mento", symbol: "ZARm", supplySource: "onchain-total-supply",
      circulating: { peggedZAR: 650 }, chainCirculating: { Celo: { chainId: "celo", current: 650 } }, chains: ["Celo"] }),
    asset({ id: "cadd-cad-digital", symbol: "CADD", supplySource: "defillama", circulating: { peggedCAD: 9_000 } })];
    const db = mockD1([
      { match: "FROM cache", rows: [{ updated_at: NOW_SEC, value: JSON.stringify({ peggedAssets: [carried, observed, ...preRelease] }) }] },
    ]);

    const { previousAssetsById } = await loadPreviousStablecoinsById(db);

    expect(previousAssetsById.get("usdt-tether")?.supplyObservedAt).toBe(NOW_SEC);
    expect(previousAssetsById.get("usdc-circle")?.supplyObservedAt).toBeUndefined();
    const restored = restoreMissingTrackedAssets([], previousAssetsById, NOW_SEC);
    expect(restored.restoredIds).not.toContain("usdc-circle");
    for (const { id, symbol } of preRelease) {
      expect(previousAssetsById.get(id)?.supplyObservedAt).toBeUndefined();
      expect(restorePreferredNativeSupply(asset({ id, symbol }), previousAssetsById.get(id), NOW_SEC + 60))
        .toMatchObject({ circulating: {}, supplySource: "onchain-supply-withheld" });
    }
  });

  it("restores a v7.2 state-clock enrollee only from a packet its pinned reader marked", async () => {
    const packet = (id: string, rows: Record<string, string>, peg: string, supplyObservedAtKind?: "pinned-state") => asset({ id, symbol: id,
      supplySource: "onchain-total-supply", supplyObservedAt: NOW_SEC - 60, supplyObservedAtKind, circulating: { [peg]: 100 * Object.keys(rows).length },
      chainCirculating: Object.fromEntries(Object.entries(rows).map(([label, chainId]) => [label, { chainId, current: 100 }])) });
    // BRLA was pinned before v7.2; EURI's complete pre-release packet names only a valid run second.
    const brla = packet("brla-brla-digital", { Polygon: "polygon", Gnosis: "gnosis", Celo: "celo", Base: "base",
      Ethereum: "ethereum", BSC: "bsc", Avalanche: "avalanche", Arc: "arc", Tempo: "tempo" }, "peggedREAL");
    for (const kind of [undefined, "pinned-state"] as const) {
      const euri = packet("euri-banking-circle", { Ethereum: "ethereum", BSC: "bsc" }, "peggedEUR", kind);
      const value = JSON.stringify(StablecoinListResponseSchema.parse(normalizeStablecoinsPayload({ peggedAssets: [euri, brla] })));
      const { previousAssetsById: prev } = await loadPreviousStablecoinsById(mockD1([{ match: "FROM cache", rows: [{ updated_at: NOW_SEC, value }] }]));
      // The first pinned read fails, so each coin falls back to its cached packet.
      expect([euri, brla].map(({ id }) => restorePreferredNativeSupply(asset({ id, symbol: id }), prev.get(id), NOW_SEC + 60))
        .map((row) => [row.supplyObservedAtKind, getCirculatingRawOrNull(row)])).toEqual([[kind, kind ? 200 : null], [undefined, 900]]);
      expect(restoreMissingTrackedAssets([], prev, NOW_SEC).restoredIds.sort()).toEqual(kind ? [brla.id, euri.id] : [brla.id]);
    }
  });

  it("withholds a carried supply value that names no clock and leaves current rows alone", () => {
    const unclockedCarry = asset({
      id: "isc-international-stable-currency", symbol: "ISC", supplySource: "coingecko-fallback",
      circulating: { peggedVAR: 2_352_730 }, supplyRestored: true,
      chainCirculating: { Solana: { chainId: "solana", current: 2_352_730 } },
      chains: ["Solana"],
    });
    const clockedCarry = asset({
      id: "savusd-avant", symbol: "avUSD", supplySource: "coingecko-fallback",
      circulating: { peggedUSD: 97_425_260 }, supplyRestored: true, supplyObservedAt: NOW_SEC - 300,
    });
    const currentObservation = asset({
      id: "usdc-circle", symbol: "USDC", supplySource: "defillama", circulating: { peggedUSD: 1_000 },
    });

    const withheld = withholdUnclockedCarriedSupply([unclockedCarry, clockedCarry, currentObservation]);

    expect(withheld).toEqual(["isc-international-stable-currency"]);
    expect(getCirculatingRawOrNull(unclockedCarry)).toBeNull();
    expect(unclockedCarry.circulatingPrevDay).toBeNull();
    expect(unclockedCarry.chainCirculating).toEqual({ Solana: { chainId: "solana", current: null } });
    expect(unclockedCarry.supplyRestored).toBeUndefined();
    expect(unclockedCarry.supplyObservedAt).toBeUndefined();
    expect(clockedCarry.circulating).toEqual({ peggedUSD: 97_425_260 });
    expect(clockedCarry.supplyObservedAt).toBe(NOW_SEC - 300);
    expect(clockedCarry.supplyRestored).toBe(true);
    expect(currentObservation.circulating).toEqual({ peggedUSD: 1_000 });
  });
});

function trackedAsset(input: Partial<PeggedAsset> & Pick<PeggedAsset, "id" | "symbol">): PeggedAsset {
  return {
    name: input.symbol,
    circulating: {},
    ...input,
  } as PeggedAsset;
}

/** Full active-tracked intake minus the ids under test, so droppedIds assertions stay exact. */
function fullActiveIntake(omitIds: string[] = []): PeggedAsset[] {
  const omitted = new Set(omitIds);
  return ACTIVE_STABLECOINS.filter((meta) => !omitted.has(meta.id)).map((meta) =>
    trackedAsset({ id: meta.id, symbol: meta.symbol, circulating: { peggedUSD: 1 } }),
  );
}

const restoreOmitted = (id: string, previous: PeggedAsset) =>
  restoreMissingTrackedAssets(fullActiveIntake([id]), new Map([[id, previous]]), NOW_SEC);
const usdcRow = (input: Partial<PeggedAsset> = {}) => trackedAsset({
  id: "usdc-circle", symbol: "USDC", circulating: { peggedUSD: 70_000_000_000 }, supplyObservedAt: NOW_SEC - 900, ...input,
});

describe("restoreMissingTrackedAssets", () => {
  it.each(["cngn-compliant-naira", "cusdo-openeden", "syzusd-yuzu"])(
    "does not restore obsolete on-chain roster for %s", (id) => {
      const previous = trackedAsset({ id, symbol: id, circulating: { peggedUSD: 100 },
        supplySource: "onchain-total-supply", supplyObservedAt: NOW_SEC - 60,
        chainCirculating: { Ethereum: { current: 100 } },
      });
      const result = restoreOmitted(id, previous);
      expect(result.restoredIds).not.toContain(id);
      expect(result.assets.some((row) => row.id === id)).toBe(false);
    },
  );

  it("restores a tracked coin the intake list omitted", () => {
    const result = restoreOmitted("usdc-circle", usdcRow());

    expect(result.restoredIds).toEqual(["usdc-circle"]);
    expect(result.droppedIds).toEqual([]);
    expect(result.assets[0]).toMatchObject({
      id: "usdc-circle",
      circulating: { peggedUSD: 70_000_000_000 },
      supplyRestored: true,
    });
  });

  it("restores the curated pegMechanism vocabulary instead of the cached upstream label", () => {
    // United Stables is reviewed rwa-backed, which the published DefiLlama
    // vocabulary spells fiat-backed; a cached crypto-backed row must not carry.
    const id = "u-united-stables";
    const previous = usdcRow({ id, symbol: "U", pegMechanism: "crypto-backed" });
    const result = restoreOmitted(id, previous);
    expect(result.assets.find((row) => row.id === id)?.pegMechanism).toBe("fiat-backed");
  });

  it("restores an omitted supplemental tracked coin exactly once through tracked coverage", () => {
    const id = "paxg-paxos";
    const previous = usdcRow({ id, symbol: "PAXG", circulating: { peggedGOLD: 1_000_000 } });
    const result = restoreOmitted(id, previous);

    expect(result.restoredIds).toEqual([id]);
    expect(result.assets).toHaveLength(1);
    // Gold publishes the registry backing ("rwa-backed"), exactly as the
    // supplemental gold/silver lane does; it is not a fiat peg.
    expect(result.assets[0]).toMatchObject({ id, supplyRestored: true, pegMechanism: "rwa-backed" });
  });

  it.each<[string, string, string[]?]>([["iusd-initia", "defillama-contract"], ["iusd-initia", "protocol-redeem"], ["susdc-spark", "dexscreener-exact"],
    ["iusd-initia", "cached", ["defillama-contract"]], ["iusd-initia", "cached"], ["iusd-initia", "cached", ["cached"]], ["iusd-initia", "cached", ["coingecko"]]])(
    "restores the supply of %s without a retired %s quote (%s)", (id, priceSource, agreeSources) => {
      const { asset: row } = track(asset({ id, symbol: id, circulating: { peggedUSD: 100 }, price: 0.99907, priceSource, agreeSources,
        priceObservedAt: NOW_SEC - 900, priceObservedAtMode: "upstream", supplySource: "defillama", supplyObservedAt: NOW_SEC - 900 }));
      expect(row).toMatchObject({ price: agreeSources?.[0] === "coingecko" ? 0.99907 : null, circulating: id === "susdc-spark" ? {} : { peggedUSD: 100 } });
    });

  it.each<[string, string[], PeggedAsset[], string[]]>([
    ["does not restore coins already present in the intake list", [], [usdcRow()], []],
    ["ignores previous rows that are not active tracked coins", [], [usdcRow({ id: "not-a-tracked-coin" })], []],
    ["degrades (reports as dropped) past the carry-forward ceiling", ["usdc-circle"],
      [usdcRow({ supplyObservedAt: NOW_SEC - SUPPLEMENTAL_RESTORE_MAX_AGE_SEC - 1 })], ["usdc-circle"]],
    ["degrades when the previous row has no usable supply", ["usdc-circle"], [usdcRow({ circulating: {} })], ["usdc-circle"]],
    ["keeps reporting a coin absent from both the intake and the previous payload as dropped", ["usdc-circle"], [], ["usdc-circle"]],
  ])("%s", (_name, omitted, previous, droppedIds) => {
    expect(restoreMissingTrackedAssets(fullActiveIntake(omitted), new Map(previous.map((row) => [row.id, row])), NOW_SEC))
      .toEqual({ assets: [], restoredIds: [], droppedIds });
  });

  it("clears carried contract-NAV prices when restoring Lorenzo sUSD1+ across clocked, unclocked-clone, and supplemental paths", () => {
    const id = "susd1plus-lorenzo";
    const nativeSupply = {
      supplySource: "onchain-total-supply" as const,
      supplyObservedAtKind: "pinned-state" as const,
      circulating: { peggedUSD: 79_970_000 },
      chainCirculating: {
        BSC: { chainId: "bsc", current: 79_969_850 },
        Ethereum: { chainId: "ethereum", current: 140 },
        Plume: { chainId: "plume", current: 10 },
      },
      chains: ["BSC", "Ethereum", "Plume"],
    };
    const prevLive = trackedAsset({
      id, symbol: "sUSD1+", ...nativeSupply, supplyObservedAt: NOW_SEC - 840,
      price: 1.035, priceSource: "protocol-redeem", priceConfidence: "high",
      priceObservedAt: NOW_SEC - 840, priceObservedAtMode: "upstream",
      agreeSources: ["protocol-redeem"], consensusSources: ["protocol-redeem"],
    });
    const prevCachedRate = trackedAsset({
      id, symbol: "sUSD1+", ...nativeSupply, supplyObservedAt: NOW_SEC - 10_800,
      price: 1.035, priceSource: "protocol-redeem-cached-rate", priceConfidence: "low",
      priceObservedAt: NOW_SEC - 10_800, priceObservedAtMode: "local_fetch",
      agreeSources: ["protocol-redeem-cached-rate"], consensusSources: ["protocol-redeem-cached-rate"],
    });
    const prevUnclocked = trackedAsset({
      id, symbol: "sUSD1+", ...nativeSupply, supplyObservedAt: undefined,
      price: 1.035, priceSource: "protocol-redeem", priceConfidence: "high",
      priceObservedAt: NOW_SEC - 600, priceObservedAtMode: "upstream",
      agreeSources: ["protocol-redeem"], consensusSources: ["protocol-redeem"],
    });

    for (const previous of [prevLive, prevCachedRate]) {
      const restored = restoreOmitted(id, previous);
      expect(restored.restoredIds).toEqual([id]);
      const row = restored.assets.find((entry) => entry.id === id)!;
      expect(row).toMatchObject({ circulating: { peggedUSD: 79_970_000 }, supplyRestored: true, price: null, priceSource: undefined, priceConfidence: null });
    }

    // Clone path when prior supply has no observation clock: supply withheld and price cleared.
    const unclocked = restoreOmitted(id, prevUnclocked);
    const unclockedRow = unclocked.assets.find((entry) => entry.id === id)!;
    expect(unclockedRow).toMatchObject({ supplySource: "onchain-supply-withheld", circulating: {}, price: null, priceSource: undefined, priceConfidence: null });

    // Supplemental carry-forward when current supplemental row has unavailable supply.
    const suppMissing = trackedAsset({ id, symbol: "sUSD1+", circulating: {}, chainCirculating: {}, price: null });
    const merged = mergeSupplementalLastKnownGood([suppMissing], new Map([[id, prevLive]]), new Set(), NOW_SEC);
    expect(merged.restoredCount).toBe(1);
    expect(merged.assets[0]).toMatchObject({ id, circulating: { peggedUSD: 79_970_000 }, supplyRestored: true, price: null, priceSource: undefined, priceConfidence: null });
  });

  it("keeps a reviewed hold published with withheld supply when its prior row has none", () => {
    const id = ACTIVE_STABLECOINS.find((meta) => getOnchainSupplyHoldReason(meta.id))!.id;
    // Publication always withholds a held coin, so the previous row is the withheld one.
    const previous = trackedAsset({ id, symbol: id, supplySource: "onchain-supply-withheld", price: 1, priceObservedAt: NOW_SEC - 60 });

    const result = restoreOmitted(id, previous);

    expect(result.restoredIds).not.toContain(id);
    expect(result.droppedIds).not.toContain(id);
    const row = result.assets.find((entry) => entry.id === id)!;
    expect(row).toMatchObject({ supplySource: "onchain-supply-withheld", supplyUnavailableReason: getOnchainSupplyHoldReason(id), circulating: {}, price: null });
    expect(getCirculatingRawOrNull(row)).toBeNull();
    expect(row.supplyRestored).toBeUndefined();
    expect(row.supplyObservedAt).toBeUndefined();
  });
});
