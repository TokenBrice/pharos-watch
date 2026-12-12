import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { pegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import { CHAIN_META, resolveChainId } from "@shared/types/chain-identity";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { aggregateChains } from "@shared/lib/chains/aggregator";
import { chainCirculatingForDisplay } from "@shared/lib/chains/circulating";
import { buildSupplyObservationProvenance, classifySupplyCoverage } from "@shared/lib/supply-provenance";
import { StablecoinListResponseSchema, SupplyChainGuardProvenanceSchema, SupplyGapFillProvenanceSchema, type StablecoinDetailResponse } from "@shared/types/supply";
import { projectStablecoinLiveSummary } from "@shared/lib/stablecoin-live-summary";
import {
  getCirculatingRawOrNull as currentSupply,
  getPrevDayRawOrNull as prevDaySupply,
  getPrevMonthRawOrNull as prevMonthSupply,
  getPrevWeekRawOrNull as prevWeekSupply,
  getUsdMarketCapBaselineOrNull as marketCapBaseline,
  SUPPLEMENTAL_RESTORE_MAX_AGE_SEC as MAX_CARRY_AGE,
} from "@shared/lib/supply";
import { makeChainBaseline as baseline, makeChainLeg as leg, makeChartPoint as chartPoint, makeDropoutUsdg, makeGapFill as gapFill } from "@shared/test-utils/stablecoin";
import { buildChainRpcs, hasRegistryRpc } from "../../../lib/chain-registry";
import { normalizeStablecoinsPayload } from "../shared";
import { overlayCanonicalDetail } from "../../../api/stablecoin-detail/price";
import type { PeggedAsset } from "../enrich-prices-shared";

const mocks = vi.hoisted(() => ({ chart: vi.fn(), onchain: vi.fn(), solana: vi.fn(), nativeAggregate: vi.fn(), getCache: vi.fn(), setCache: vi.fn() }));
vi.mock(import("../../../lib/fetch-retry"), async (importOriginal) => ({ ...(await importOriginal()), fetchTextWithRetry: mocks.chart }));
vi.mock(import("../../reserve-adapters/onchain"), async (importOriginal) => ({ ...(await importOriginal()), fetchErc20TotalSupply: mocks.onchain }));
vi.mock(import("../../../lib/chain-observation"), async (importOriginal) => ({ ...(await importOriginal()), fetchSolanaTokenSupply: mocks.solana }));
vi.mock(import("../../../lib/db-cache"), async (importOriginal) => ({ ...(await importOriginal()), getCache: mocks.getCache, setCacheIfNewer: mocks.setCache }));
vi.mock(import("../supplemental-assets/onchain-supply"), async (importOriginal) => ({
  ...(await importOriginal()), fetchCuratedAggregateOnChainMcap: mocks.nativeAggregate,
}));

import {
  CHAIN_DROPOUT_ONCHAIN_ROSTER,
  CHAIN_DROPOUT_POLICY,
  ChainDropoutStateSchema,
  guardChainDropouts,
  loadChainDropoutState,
  persistChainDropoutState,
  type ChainDropoutState,
  type SupplyChainGuardResult,
} from "../chain-dropout-guard";
import { REVIEWED_CHAIN_SUPPLY_COLLAPSES } from "../chain-dropout-seed";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { fillMissingSupplyHistory } from "../phase-helpers";

const NOW = Date.parse("2026-10-09T06:00:00Z") / 1000;
const NO_DB = {} as D1Database;
const DAY = 86400;
const CARRY_EXPIRED = NOW + MAX_CARRY_AGE + 1;
const LATE_NOW = Date.parse("2026-11-10T00:00:00Z") / 1000;
const USDG = "usdg-paxos";
const SOFID = "sofid-sofi";
const xlayerContract = ACTIVE_META_BY_ID.get(USDG)!.contracts!.find((entry) => entry.chain === "xlayer")!;

const OUSD_AMOUNTS = { tempo: 250e6, ethereum: 150e6, base: 78e6, solana: 4e6 };

const XLAYER_SCALE = 10n ** BigInt(xlayerContract.decimals!);

const usdg: () => PeggedAsset = makeDropoutUsdg;
const usdAsset = (total: number, chainCirculating: PeggedAsset["chainCirculating"], id = USDG): PeggedAsset =>
  ({ ...usdg(), id, circulating: { peggedUSD: total }, chainCirculating });
const sofid = (Ethereum: { current: number } | null, total = 3e6 + (Ethereum?.current ?? 0)) =>
  usdAsset(total, { Base: leg(3e6), ...(Ethereum ? { Ethereum } : {}) }, SOFID);
const xusd = { id: "xusd-straitsx", name: "StraitsX XUSD", symbol: "XUSD", pegType: "peggedUSD", pegMechanism: "fiat-backed", supplySource: "defillama" } as const;

const xlayerRow = (asset: PeggedAsset) => asset.chainCirculating!["X Layer"];

function usdgXlayer(): PeggedAsset {
  const asset = usdg();
  asset.chainCirculating = { "X Layer": xlayerRow(asset) };
  return asset;
}

const persist = (result: SupplyChainGuardResult, now = NOW) => persistChainDropoutState(NO_DB, result, now);
const loadState = () => loadChainDropoutState(NO_DB);

function runGuard(asset: PeggedAsset, options: Partial<Omit<Parameters<typeof guardChainDropouts>[0], "assets">> = {}) {
  return guardChainDropouts({ assets: [asset], now: NOW, state: emptyState(), ...options });
}

const normalize = (asset: PeggedAsset, now?: number) => normalizeStablecoinsPayload({ peggedAssets: [asset] }, now);
const publish = (asset: PeggedAsset) => StablecoinListResponseSchema.parse(normalize(asset)).peggedAssets[0];
const fromPublication = (asset?: PeggedAsset) => ({ previousAssetsById: new Map(asset ? [[asset.id, asset]] : []) });
const restoredGuard = (status: "quarantined" | "unavailable", quarantinedSince?: number) => ({
  supplyRestored: true, supplyChainGuard: { status, ...(quarantinedSince == null ? {} : { quarantinedSince }) },
});
const firstChain = (asset: Pick<PeggedAsset, "supplyChainGuard">) => asset.supplyChainGuard?.chains[0];
const guardStatus = (asset: PeggedAsset) => asset.supplyChainGuard?.status;
const pairKey = (id: string, chain?: string) => JSON.stringify([id, chain]);
const xlayerKey = pairKey(USDG, "xlayer");
const solanaRpcs = buildChainRpcs("test-alchemy");
const filled = (asset: PeggedAsset, value = 0.000055) => Object.assign(asset, { priceListFillDefault: { value, upstreamSource: null } });
const emptyState = (): ChainDropoutState => ({ version: 1, pairs: {} });
const released = (baselineUsd: number, releasedAt: number) => ({ baselineUsd, quarantinedSince: null, releasedAt });
const nativeRead = (observedAt: number) => ({ resolution: "onchain-total-supply", observedAt, observedAtKind: "local-read" });

function expectXusdRepair(asset: PeggedAsset, pair: ChainDropoutState["pairs"][string], now: number, listCurrentUsd: number | null) {
  expect(asset).toMatchObject({ chainCirculating: { Solana: { current: 50_505 } }, supplyObservedAt: now - 900,
    supplyChainGuard: { status: "repaired", chains: [{ chainId: "solana", listCurrentUsd, repairedCurrentUsd: 50_505,
      ...nativeRead(now) }] } });
  expect(asset.supplyRestored).toBeUndefined();
  expect(pair).toMatchObject({ ...released(50_505, now), baselineObservedAt: now });
}

function expectFillWithheld(asset: PeggedAsset, result: SupplyChainGuardResult, hasEthereum = true) {
  expect(result.unavailableAssetIds).toEqual([asset.id]);
  expect(currentSupply(asset)).toBeNull();
  expect(asset).toMatchObject({ supplyUnavailableReason: "supply-chain-dropout",
    chainCirculating: { Base: { current: null }, ...(hasEthereum ? { Ethereum: { current: null } } : {}) } });
  expect(asset.supplyRestored).toBeUndefined();
  expect(asset.supplyObservedAt).toBeUndefined();
}

function savedState(assetId: string, ...pairs: Omit<ChainDropoutState["pairs"][string], "assetId" | "baselineSource">[]): ChainDropoutState {
  return { version: 1, pairs: Object.fromEntries(pairs.map((pair) => [pairKey(assetId, pair.chainId), {
    ...pair, assetId, baselineSource: "state" as const,
  }])) };
}

const bridgeState = () => savedState(USDG, baseline("xlayer", 100e6, LATE_NOW - 900), baseline("ethereum", 20e6, LATE_NOW - 900));

async function persistForReload(result: SupplyChainGuardResult) {
  await persist(result);
  const saved = ChainDropoutStateSchema.parse(JSON.parse(mocks.setCache.mock.calls[0][2]));
  mocks.getCache.mockResolvedValue({ value: JSON.stringify(saved), updatedAt: NOW });
  return saved;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
  mocks.onchain.mockResolvedValue(null);
  mocks.solana.mockResolvedValue(null);
  mocks.chart.mockResolvedValue(null);
  mocks.nativeAggregate.mockResolvedValue(null);
  mocks.getCache.mockResolvedValue(null);
  mocks.setCache.mockResolvedValue({ written: true, skippedBecauseNewer: false });
});
afterEach(() => vi.restoreAllMocks());

describe("chain dropout guard", () => {
  it.each(["small", "low-chart", "large", "list-share", "ambiguous", "chart", "carry"])("admits only vetted fill-default Open USD after a native read failure (%s)", async (mode) => {
    const carry = mode === "carry";
    const amounts = { ...OUSD_AMOUNTS, solana: mode === "large" || carry ? 50e6 : OUSD_AMOUNTS.solana };
    const entries = Object.entries(amounts);
    const rows = Object.fromEntries(entries.map(([chain, amount]) => [CHAIN_META[chain].name, { current: amount / 1e6 }]));
    const total = Object.values(rows).reduce((sum, row) => sum + row.current, 0) + (mode === "list-share" ? 45 : 0);
    if (mode === "list-share") rows.Solana.current = 50;
    const asset = filled(usdAsset(total, rows, "ousd-open-standard"));
    const since = NOW - (carry ? 1 : 8) * DAY;
    const state = savedState(asset.id, ...entries.map(([chainId, amount]) => ({ ...baseline(chainId, amount, since, since),
      ...(mode === "ambiguous" ? { ambiguousSince: NOW - DAY, heldTotalUsd: null } : {}) })));
    mocks.onchain.mockImplementation(async ({ chain }: { chain: keyof typeof amounts }) => BigInt(amounts[chain]) * 10n ** 6n);
    if (mode === "chart") mocks.chart.mockResolvedValue(chartPoint(4e6, NOW));
    if (mode === "low-chart") mocks.chart.mockResolvedValue(chartPoint(100, NOW));
    const rosterLen = CHAIN_DROPOUT_ONCHAIN_ROSTER.length;
    CHAIN_DROPOUT_ONCHAIN_ROSTER.push(...Object.keys(amounts).map((chainId) => ({ assetId: asset.id, chainId })));
    try {
      const result = await runGuard(asset, { state, chainRpcs: solanaRpcs });
      const partial = mode === "small" || mode === "low-chart";
      expect(currentSupply(asset)).toBe(carry ? 528e6 : partial ? 478e6 : null);
      expect(result.unavailableAssetIds).toEqual(partial || carry ? [] : [asset.id]);
      if (carry) {
        expect(result.repaired).toBe(3);
        expect(guardStatus(asset)).toBe("quarantined");
      }
      if (partial) expect(asset).toMatchObject({ supplyObservedAt: NOW,
        supplyChainGuard: { status: "chains-unavailable", partialCoverage: true, quarantinedSince: since },
        chainCirculating: { Solana: { current: null }, Ethereum: { current: 150e6 } } });
    } finally {
      CHAIN_DROPOUT_ONCHAIN_ROSTER.length = rosterLen;
    }
  });

  it.each([
    ["fusd-finchain", ["Ethereum"], 950_000],
    ["fusd-finchain", ["Ethereum", "Avalanche"], 950_000],
    ["fusd-finchain", ["Ethereum"], 50],
    ["moveusd-cfx", ["Solana"], 114e6, true, true],
    ["moveusd-cfx", ["Solana", "Ethereum"], 114e6, true],
    ["doc-money-on-chain", ["Rootstock"], 2_300_000, false, false, true],
    ["nusd-nexus", ["Ethereum"], 1_360_000, false, false, true],
    ["usdnr-nerona", ["Fluent"], 1_280_000, false, false, true],
  ] as const)("rejects fill-rescaled %s (%s) while preserving bounded guard carry", async (id, labels, baselineUsd, native = false, admitted = false, carried?) => {
    const current = native ? 6345.816067559877 : 50;
    const nativeUsd = 114853902.359254;
    const asset = usdAsset(current * labels.length, Object.fromEntries(labels.map((label) => [label, leg(current, baselineUsd)])), id);
    asset.price = native ? null : 1;
    filled(asset);
    const incoming = structuredClone(asset);
    if (native) mocks.solana.mockResolvedValue(114853902359254n);
    if (!carried) mocks.chart.mockResolvedValue(chartPoint(baselineUsd, NOW));
    const state = savedState(id, ...labels.map((label) => baseline(resolveChainId(label)!, baselineUsd, NOW - DAY)));
    const result = await runGuard(asset, { state, chainRpcs: solanaRpcs });
    expect(currentSupply(asset)).toBe(carried ? baselineUsd : admitted ? nativeUsd : null);
    expect(result.unavailableAssetIds).toEqual(admitted || carried ? [] : [id]);
    expect(asset.supplyRestored).toBe(carried ? true : undefined);
    if (admitted) expect(guardStatus(asset)).toBe("repaired");
    expect([prevDaySupply(asset), prevWeekSupply(asset), prevMonthSupply(asset)]).toEqual([null, null, null]);
    expect(Object.values(asset.chainCirculating!).map((row) => row.current)).toEqual(labels.map(() => admitted ? nativeUsd : null));
    const published = publish(asset);
    expect(published).toMatchObject({ circulating: asset.circulating });
    expect(published.supplyUnavailableReason).toBe(admitted || carried ? undefined : "supply-chain-dropout");
    if (carried) {
      await runGuard(incoming, { now: CARRY_EXPIRED, state: result.state });
      expect(incoming).toMatchObject({ circulating: {}, supplyUnavailableReason: "supply-chain-dropout", supplyChainGuard: { status: "unavailable", quarantinedSince: NOW } });
    }
  });

  it.each(["fresh", "unavailable", "missing-leg", "stale", "future", "nonconserving"])("admits only a complete fresh USDon census (%s), retaining its actual read clock", async (mode) => {
    vi.spyOn(Date, "now").mockReturnValue((NOW + 120) * 1000);
    const nativeObservedAt = NOW + 60;
    const asset: PeggedAsset = {
      ...usdg(), id: "usdon-ondo", symbol: "USDon", name: "USDon", circulating: { peggedUSD: 65e6 },
      chains: ["Ethereum", "BSC"],
      chainCirculating: { Ethereum: { current: 35e6 }, BSC: { current: 30e6 } },
    };
    const state = savedState(asset.id, { ...baseline("solana", 8_925_000, NOW - 8 * DAY, NOW - 8 * DAY), ambiguousSince: NOW - 8 * DAY, heldTotalUsd: null });
    if (mode === "fresh") filled(asset);
    const chainCirculating: Record<string, { current: number; chainId: string }> = {
      Ethereum: { current: 35e6, chainId: "ethereum" }, BSC: { current: 30e6, chainId: "bsc" },
      Solana: { current: 13e6, chainId: "solana" },
    };
    if (mode === "missing-leg") delete chainCirculating.Ethereum;
    mocks.nativeAggregate.mockResolvedValue(mode === "unavailable" ? null : {
      mcap: mode === "nonconserving" ? 100e6 : 78e6, supplySource: "onchain-total-supply",
      observedAt: mode === "stale" ? NOW + 120 - 1801 : mode === "future" ? NOW + 120 + 61 : nativeObservedAt,
      chainCirculating,
    });
    const result = await runGuard(asset, { state });
    expect(mocks.nativeAggregate).toHaveBeenCalledTimes(1);
    expect(mocks.nativeAggregate.mock.calls[0][0].id).toBe(asset.id);
    expect(mocks.nativeAggregate.mock.calls[0][1]).toBe(1);
    if (mode !== "fresh") {
      expect(result).toMatchObject({ repaired: 0, unavailableAssetIds: [asset.id] });
      expect(asset).toMatchObject(restoredGuard("unavailable"));
      expect(currentSupply(asset)).toBeNull();
      return;
    }
    expect(result).toMatchObject({ flagged: 1, repaired: 1, historyFetches: 0, quarantinedAssetIds: [], unavailableAssetIds: [] });
    expect(asset).toMatchObject({
      circulating: { peggedUSD: 78e6 }, supplySource: "onchain-total-supply", supplyObservedAt: nativeObservedAt,
      chainCirculating: { Solana: { current: 13e6 } },
      supplyChainGuard: { status: "repaired", chains: [nativeRead(nativeObservedAt)] },
    });
    expect(asset.supplyRestored).toBeUndefined();
    expect(asset).toMatchObject({ circulatingPrevDay: null, circulatingPrevWeek: null, circulatingPrevMonth: null });
    const saved = Object.values(result.state.pairs).find((pair) => pair.chainId === "solana")!;
    expect(saved).toMatchObject({ baselineUsd: 13e6, baselineObservedAt: nativeObservedAt, quarantinedSince: null });
    expect([saved.ambiguousSince, saved.heldTotalUsd]).toEqual([undefined, undefined]);
  });

  it("keeps pre-resolved corroboration URLs incumbent-only even with promoted Dwellir", async () => {
    const chainRpcs = buildChainRpcs("test-alchemy", undefined, { dwellirApiKey: "test-dwellir" });
    const xlayer = chainRpcs.get("xlayer")!;
    const incumbentUrls = ["https://primary.example", "https://fallback.example"];
    const dwellir = chainRpcs.get("sonic")!.endpoints.find((endpoint) => endpoint.operator === "dwellir")!;
    xlayer.endpoints = [
      { ...dwellir, position: "registry" },
      ...incumbentUrls.map((url) => ({ url, operator: "public" as const, keyed: false, position: "registry" as const,
        stateHistory: "archive" as const, logsHistory: "full" as const })),
    ];
    const asset = usdgXlayer();
    await runGuard(asset, { chainRpcs });
    expect(mocks.onchain.mock.calls[0]?.filter((argument) => typeof argument === "string" && argument.startsWith("https://")))
      .toEqual(incumbentUrls);
  });

  it.each([false, true])("requires Open USD's healthy small legs in its full native repair (missing: %s)", async (missing) => {
    const amounts = OUSD_AMOUNTS;
    const rows = Object.fromEntries(Object.keys(amounts).map((chain) => [CHAIN_META[chain].name, leg(100, 200_000)]));
    const asset = usdAsset(400, rows, "ousd-open-standard");
    const state = savedState(asset.id, { ...baseline("ethereum", 150e6, NOW - DAY, NOW - DAY), ambiguousSince: NOW - DAY, heldTotalUsd: 479e6 });
    const chainCirculating = Object.fromEntries(Object.entries(amounts).filter(([chain]) => !missing || chain !== "solana")
      .map(([chainId, current]) => [CHAIN_META[chainId].name, { chainId, current }]));
    mocks.nativeAggregate.mockResolvedValue({ mcap: Object.values(chainCirculating).reduce((sum, row) => sum + row.current, 0),
      supplySource: "onchain-total-supply", observedAt: NOW, chainCirculating });
    const result = await runGuard(asset, { state });
    expect(asset.supplyRestored).toBe(missing ? true : undefined);
    expect(currentSupply(asset)).toBe(missing ? 479e6 : 482e6);
    expect(result.state.pairs[pairKey(asset.id, "ethereum")].ambiguousSince).toBe(missing ? NOW - DAY : undefined);
    if (!missing) expect(asset.chainCirculating![CHAIN_META.solana.name].current).toBe(4e6);
  });

  it.each([false, true])("repairs USDG from fresh chart and native observations (mixed: %s)", async (mixed) => {
    const asset = usdg();
    const values: Record<string, number> = { "X Layer": 1_428_126_998.38, Ink: 63_474_779.8, "Hyperliquid L1": 1_209_462.75 };
    const chartAt = NOW - 6 * 3600;
    if (mixed) {
      asset.supplyObservedAt = NOW - 900;
      mocks.onchain.mockResolvedValueOnce(1_409_030_000n * XLAYER_SCALE);
    }
    mocks.chart.mockImplementation(async (url: string) => {
      const label = decodeURIComponent(new URL(url).pathname.split("/").pop()!);
      return chartPoint(values[label], chartAt);
    });
    const result = await runGuard(asset);
    expect(result).toMatchObject({ flagged: 3, repaired: 3, historyFetches: mixed ? 2 : 3, quarantinedAssetIds: [] });
    expect(currentSupply(asset)).toBeCloseTo(mixed ? 3_119_014_242.55 : 3_138_111_240.93, 2);
    expect(asset).toMatchObject({ supplySource: "defillama-chain-repair", supplyObservedAt: chartAt, supplyChainGuard: { status: "repaired", reason: "supply-chain-dropout" } });
    for (const chain of asset.supplyChainGuard!.chains) {
      expect(chain).toMatchObject(mixed && chain.chainId === "xlayer"
        ? nativeRead(NOW)
        : { resolution: "defillama-chain-history", observedAt: chartAt, observedAtKind: "upstream" });
    }
    expect(asset.supplyRestored).toBeUndefined();
    expect(asset.circulatingPrevDay).toEqual({ peggedUSD: 3_134_000_000 });
    expect(xlayerRow(asset).circulatingPrevDay).toBe(1_427_900_000);
    if (!mixed) expect(mocks.chart.mock.calls[0][0]).toContain("stablecoincharts/X%20Layer?stablecoin=286");
    expect(publish(asset).supplyChainGuard).toEqual(asset.supplyChainGuard);
  });

  it("parses legacy guard provenance without observedAtKind and pre-lapse seed baselines", () => {
    const legacy = {
      reason: "supply-chain-dropout", status: "repaired",
      chains: [{
        chainId: "xlayer", chainLabel: "X Layer", listCurrentUsd: 0,
        baselineUsd: 1_427_900_000, baselineObservedAt: NOW - DAY, baselineSource: "state",
        resolution: "onchain-total-supply", repairedCurrentUsd: 1_409_030_000, observedAt: NOW,
      }],
    };
    expect(SupplyChainGuardProvenanceSchema.parse(legacy)).toEqual(legacy);
    expect(ChainDropoutStateSchema.safeParse({ version: 1, pairs: {
      [xlayerKey]: { assetId: USDG, ...baseline("xlayer", 1_427_900_000, NOW - DAY), baselineSource: "seed" },
    } }).success).toBe(true);
    expect(SupplyChainGuardProvenanceSchema.safeParse({
      ...legacy, chains: [{ ...legacy.chains[0], observedAtKind: "fetch-time" }],
    }).success).toBe(false);
  });

  it("keeps gap-fill provenance additive and validates nonempty withheld historical buckets", () => {
    const legacy = gapFill("xlayer", 100e6, 110e6, NOW, 1.2);
    expect(SupplyGapFillProvenanceSchema.parse(legacy)).toEqual(legacy);
    const withheld = { ...legacy, withheldHistoricalBuckets: ["day", "week", "month"] };
    expect(SupplyGapFillProvenanceSchema.parse(withheld)).toEqual(withheld);
    expect(SupplyGapFillProvenanceSchema.safeParse({ ...legacy, withheldHistoricalBuckets: [] }).success).toBe(false);
    expect(SupplyGapFillProvenanceSchema.safeParse({ ...legacy, withheldHistoricalBuckets: ["year"] }).success).toBe(false);
  });

  it("freezes vetted baseline across multi-day zeros, expires carry without releasing, then releases only on recovery", async () => {
    const aged = () => {
      const asset = usdg();
      for (const label of ["X Layer", "Ink", "Hyperliquid L1"]) asset.chainCirculating![label].circulatingPrevDay = 0;
      return asset;
    };
    const day1 = usdg();
    const first = await runGuard(day1);
    expect(day1).toMatchObject(restoredGuard("quarantined", NOW));
    expect(xlayerRow(day1).current).toBeNull();
    expect(currentSupply(day1)).toBe(1_645_300_000 + 1_427_900_000 + 63_600_000 + 1_200_000);
    await persistForReload(first);
    const loaded = await loadState();
    const day2 = aged();
    const second = await runGuard(day2, { now: NOW + DAY, ...loaded });
    expect(second.flagged).toBe(3);
    expect(firstChain(day2)).toMatchObject({ baselineSource: "state", baselineUsd: 1_427_900_000, baselineObservedAt: NOW - DAY });
    expect(day2.supplyChainGuard?.quarantinedSince).toBe(NOW);
    const day8 = aged();
    const eighth = await runGuard(day8, { now: CARRY_EXPIRED, state: second.state });
    expect(eighth).toMatchObject({ flagged: 3, quarantinedAssetIds: [USDG], unavailableAssetIds: [USDG] });
    expect(day8).toMatchObject({ circulating: {}, ...restoredGuard("unavailable", NOW) });
    expect(currentSupply(day8)).toBeNull();
    const recovered = usdg();
    xlayerRow(recovered).current = 1_400_000_000;
    recovered.chainCirculating!.Ink.current = 64e6;
    recovered.chainCirculating!["Hyperliquid L1"].current = 1_300_000;
    recovered.circulating = { peggedUSD: 3_110_600_000 };
    const recovery = await runGuard(recovered, { now: NOW + 9 * DAY, state: eighth.state });
    expect(recovery.flagged).toBe(0);
    expect(recovered.supplyRestored).toBeUndefined();
    expect(recovered.supplyChainGuard).toBeUndefined();
    expect(recovery.state.pairs[xlayerKey]).toMatchObject({ baselineUsd: 1_400_000_000, baselineObservedAt: NOW + 9 * DAY, quarantinedSince: null });
  });

  it("withholds the list's partial history when a carried total replaces the provider aggregate", async () => {
    const asset: PeggedAsset = {
      ...usdg(), id: "buidl-blackrock", name: "BlackRock USD Institutional Digital Liquidity Fund", symbol: "BUIDL",
      circulating: { peggedUSD: 2_007_537_545.52 },
      circulatingPrevDay: { peggedUSD: 2_007_537_545.52 },
      circulatingPrevWeek: { peggedUSD: 1_998_000_000 },
      circulatingPrevMonth: { peggedUSD: 1_989_000_000 },
      chains: ["Ethereum"],
      chainCirculating: { Ethereum: leg(2_007_537_545.52) },
    };
    const state = savedState("buidl-blackrock", baseline("solana", 107_427_733.81, NOW - DAY));

    const result = await runGuard(asset, { state });

    expect(result.quarantinedAssetIds).toEqual(["buidl-blackrock"]);
    expect(asset).toMatchObject(restoredGuard("quarantined"));
    expect(currentSupply(asset)).toBeCloseTo(2_114_965_279.33, 2);
    expect([prevDaySupply(asset), prevWeekSupply(asset), prevMonthSupply(asset)]).toEqual([null, null, null]);
  });

  it.each([
    ["buidl-blackrock", 107_427_733.81, false], ["buidl-blackrock", 107_427_733.81, true],
    ["fxusd-f-x-protocol", 5_245_864.66, true],
  ] as const)("preserves %s carry/display before review, then excludes its omitted Tempo leg (%s, %s)", async (id, tempoBaselineUsd, ambiguous) => {
    const rows: Record<string, number> = id === "buidl-blackrock"
      ? { Ethereum: 401_541_068.11, Solana: 812_650_279.58, Avalanche: 793_346_197.83 } : { Ethereum: 70_096_078.49 };
    const observedTotal = Object.values(rows).reduce((sum, value) => sum + value, 0);
    const asset: PeggedAsset = {
      ...usdAsset(observedTotal, Object.fromEntries(Object.entries(rows).map(([label, current]) => [label, leg(current)])), id),
      chains: Object.keys(rows),
    };
    const incoming = structuredClone(asset);
    const key = pairKey(id, "tempo");
    const state = savedState(id, { ...baseline("tempo", tempoBaselineUsd, NOW - DAY, NOW - DAY), ...(ambiguous ? { ambiguousSince: NOW - DAY, heldTotalUsd: observedTotal + tempoBaselineUsd } : {}) });

    await runGuard(asset, { state });

    const published = publish(asset);
    const headline = currentSupply(published)!;
    expect(headline).toBeCloseTo(observedTotal + tempoBaselineUsd, 2);
    expect(published.supplyChainGuard).toMatchObject({ status: "quarantined", chains: [{ chainId: "tempo", resolution: "carried-baseline" }] });
    expect(published.chainCirculating.Tempo.current).toBeNull();
    const view = aggregateChains({ peggedAssets: [published], safetyScores: {}, pegRates: {}, updatedAt: NOW });
    expect(view.supplyCoverage?.chainIdsWithUnavailableObservations).toEqual(["tempo"]);
    const display = chainCirculatingForDisplay(published)!;
    expect(display.Tempo.current).toBe(tempoBaselineUsd);
    expect(Object.values(display).reduce((sum, row) => sum + row.current!, 0)).toBeCloseTo(headline, 2);
    const reviewedAt = Date.parse("2026-12-06T14:57:00Z") / 1000;
    const expiresAt = reviewedAt + 14 * DAY;
    const beforeReview = reviewedAt - 3 * DAY;
    const otherBaseline = observedTotal / 19 + 1;
    for (const [now, incident, restored, expected, other] of [
      [reviewedAt, beforeReview, null, observedTotal],
      [reviewedAt + 8 * DAY, beforeReview, null, observedTotal],
      [expiresAt, beforeReview, null, null],
      [reviewedAt - 1, beforeReview, null, headline],
      [reviewedAt + 2, reviewedAt + 1, null, headline],
      [reviewedAt, beforeReview, tempoBaselineUsd, headline],
      [reviewedAt, beforeReview, tempoBaselineUsd / 10, id === "buidl-blackrock" ? observedTotal + tempoBaselineUsd / 10 : headline],
      [reviewedAt + 2, beforeReview, null, observedTotal + otherBaseline, "plain"],
      [reviewedAt + 2, beforeReview, null, null, "ambiguous"],
    ] as const) {
      const next = structuredClone(incoming);
      const saved = structuredClone(state);
      Object.assign(saved.pairs[key], { quarantinedSince: incident, baselineObservedAt: incident - 900 });
      if (other) saved.pairs[pairKey(id, "polygon")] = {
        assetId: id, ...baseline("polygon", otherBaseline, now - 900, now - 1), baselineSource: "state",
        ...(other === "ambiguous" ? { ambiguousSince: now - 1, heldTotalUsd: headline + otherBaseline } : {}),
      };
      if (restored != null) {
        next.chainCirculating!.Tempo = { current: restored };
        next.circulating = { peggedUSD: observedTotal + restored };
      }
      const result = await runGuard(next, { now, state: saved });
      if (expected == null) expect(currentSupply(next)).toBeNull();
      else expect(currentSupply(next)).toBeCloseTo(expected, 2);
      const retryOptions = { now: now + 900, ...fromPublication(next) };
      if (other) {
        const recovered = structuredClone(incoming);
        const retry = await runGuard(recovered, retryOptions);
        expect(retry.state.pairs[key].quarantinedSince).toBe(incident);
        expect(recovered.supplyChainGuard?.chains.find((chain) => chain.chainId === "tempo")?.reviewedExclusion).toBeDefined();
      }
      if (expected !== observedTotal) continue;
      expect(result).toMatchObject({ quarantinedAssetIds: [], unavailableAssetIds: [], historyFetches: 0 });
      const released = publish(next);
      expect(released.supplyRestored).toBeUndefined();
      expect(classifySupplyCoverage(buildSupplyObservationProvenance(released))).toBe("partial");
      expect(released.supplyChainGuard).toMatchObject({ status: "chains-unavailable", partialCoverage: true, quarantinedSince: incident,
        chains: [{ resolution: "unavailable", reviewedExclusion: { reason: "reviewed-excluded", reviewedAt, expiresAt, quarantinedSince: incident } }] });
      vi.mocked(Date.now).mockReturnValue(now * 1000);
      const detail = await overlayCanonicalDetail(NO_DB, id, new Response("{}"), {
        kind: "ok", updatedAt: now, payload: { peggedAssets: [released] },
      });
      // A state-clocked preferred plan (BUIDL) never displays a provider row.
      expect(await detail.json()).toMatchObject(id === "buidl-blackrock" ? { currentCirculatingUSD: {} }
        : { currentCirculatingUSD: released.circulating, currentSupplyExcludedChains: ["Tempo"] });
      const recovered = structuredClone(incoming);
      const retry = await runGuard(recovered, retryOptions);
      expect(currentSupply(recovered)).toBe(observedTotal);
      expect(retry.state.pairs[key]).toMatchObject({ baselineUsd: tempoBaselineUsd, quarantinedSince: incident });
    }
  });

  it.each([
    [false, USDG, "peggedUSD"], [true, USDG, "peggedUSD"], [false, "eurc-circle", "peggedEUR"],
    [false, "eurc-circle", "peggedEUR", "matching"], [false, "eurc-circle", "peggedEUR", "chain-mismatch"],
  ] as const)("checks carried history (aged day: %s, %s, %s, close: %s)", async (aged, id, peg, close?: string) => {
    const now = LATE_NOW;
    const week = { observedAt: now - 8 * DAY, circulatingUsd: 980e6, circulatingNative: null };
    const state = emptyState();
    if (aged) state.pairs[xlayerKey] = {
      assetId: USDG, ...baseline("xlayer", 100e6, now - DAY, now - DAY), baselineSource: "state",
    };
    const asset: PeggedAsset = {
      ...usdg(), id, pegType: peg,
      circulating: { [peg]: 900e6 },
      circulatingPrevDay: { [peg]: aged ? 900e6 : 1e9 },
      circulatingPrevWeek: { [peg]: 1e9 },
      circulatingPrevMonth: { [peg]: 1e9 },
      ...(peg === "peggedEUR" ? { supplyChangeBaselines: { week } } : {}),
      chains: ["Ethereum", "X Layer"],
      chainCirculating: {
        Ethereum: leg(900e6),
        "X Layer": leg(0, aged ? 0 : 100e6, close === "chain-mismatch" ? 90e6 : 100e6, 100e6),
      },
    };

    const result = await runGuard(asset, { now, state });

    expect(result.quarantinedAssetIds).toEqual([id]);
    expect(asset).toMatchObject(restoredGuard("quarantined"));
    expect(currentSupply(asset)).toBe(1e9);
    expect(prevDaySupply(asset)).toBe(aged || peg !== "peggedUSD" ? null : 1e9);
    expect(prevWeekSupply(asset)).toBe(peg === "peggedUSD" ? 1e9 : null);
    expect(prevMonthSupply(asset)).toBe(peg === "peggedUSD" ? 1e9 : null);
    expect(asset.supplyChangeBaselines).toBeUndefined();
    if (peg === "peggedUSD") return;
    vi.mocked(Date.now).mockReturnValue(now * 1000);
    await fillMissingSupplyHistory(mockD1([{ match: "FROM supply_history", rows: close ? [{
      stablecoin_id: id, snapshot_date: week.observedAt, circulating_usd: week.circulatingUsd,
      supply_provenance: JSON.stringify({ supplySource: asset.supplySource, supplyObservedAt: week.observedAt, supplyChainGuard: null }),
    }] : [] }]), [asset]);
    const [wire] = normalize(asset, now).peggedAssets;
    expect(wire.supplyChangeBaselines?.week ?? null).toEqual(close === "matching" ? week : null);
    expect(prevWeekSupply(wire)).toBe(close === "matching" ? week.circulatingUsd : null);
    expect(marketCapBaseline(wire, "day")).toBeNull();
  });

  it.each([false, true])("keeps omitted quarantined chains sticky across generations (empty map: %s)", async (emptyMap) => {
    const initial = usdAsset(20e6, { Ethereum: leg(20e6), Sonic: leg(0, 80e6) }, "usdc-circle");
    const state = savedState("usdc-circle", baseline("sonic", 80e6, NOW - DAY));
    const first = await runGuard(initial, { state });
    expect(currentSupply(initial)).toBe(100e6);
    const omitted = () => usdAsset(emptyMap ? 0 : 20e6, emptyMap ? {} : { Ethereum: leg(20e6) }, "usdc-circle");
    const next = omitted();
    const second = await runGuard(next, { now: NOW + 900, state: first.state });
    expect(second.flagged).toBe(emptyMap ? 2 : 1);
    expect(currentSupply(next)).toBe(100e6);
    expect(next.chainCirculating!.Sonic.current).toBeNull();
    expect(next).toMatchObject(restoredGuard("quarantined", NOW));
    expect(next.supplyChainGuard?.chains.find((chain) => chain.chainId === "sonic")).toMatchObject({
      listCurrentUsd: null, baselineUsd: 80e6, baselineObservedAt: NOW - DAY,
    });

    const recovered = omitted();
    await runGuard(recovered, { now: NOW + 1800, stateReadFailed: true, ...fromPublication(next) });
    expect(currentSupply(recovered)).toBe(100e6);
    expect(recovered.supplyChainGuard?.quarantinedSince).toBe(NOW);
    expect(recovered.chainCirculating!.Sonic.current).toBeNull();

    const expired = omitted();
    const expiry = await runGuard(expired, { now: CARRY_EXPIRED, state: second.state });
    expect(currentSupply(expired)).toBeNull();
    expect(expiry.unavailableAssetIds).toEqual(["usdc-circle"]);
    expect(expired).toMatchObject(restoredGuard("unavailable", NOW));
  });

  describe("minority-share quarantine past the carry ceiling", () => {
    const hyperevmKey = pairKey(USDG, "hyperevm");
    // frxUSD-shaped: a persisted ambiguous hold on an omitted chain with no recovered observation.
    function setup(baselineUsd: number, quarantinedAgoSec: number) {
      const now = LATE_NOW;
      const quarantinedSince = now - quarantinedAgoSec;
      const state = savedState(USDG, { ...baseline("hyperevm", baselineUsd, quarantinedSince - 5 * DAY, quarantinedSince),
        ambiguousSince: quarantinedSince, heldTotalUsd: 95e6 + baselineUsd });
      const asset: PeggedAsset = { ...usdAsset(95e6, { Ethereum: leg(95e6) }), supplyObservedAt: now - 600, chains: ["Ethereum"] };
      return { now, quarantinedSince, state, asset };
    }

    it.each([-1, 1])("publishes partial coverage on either side of carry expiry (offset: %s)", async (offset) => {
      // 5% of the vetted whole-asset total: the inclusive share bound.
      const { now, quarantinedSince, state, asset } = setup(5e6, MAX_CARRY_AGE + offset);
      const result = await runGuard(asset, { now, state });
      expect(currentSupply(asset)).toBe(95e6);
      expect(asset.supplyRestored).toBeUndefined();
      expect(asset.supplyObservedAt).toBe(now - 600);
      expect(asset.chainCirculating!.HyperEVM.current).toBeNull();
      expect(SupplyChainGuardProvenanceSchema.parse(asset.supplyChainGuard)).toMatchObject({
        status: "chains-unavailable", partialCoverage: true, quarantinedSince,
        chains: [{ chainId: "hyperevm", listCurrentUsd: null, baselineUsd: 5e6, resolution: "unavailable" }],
      });
      expect(result).toMatchObject({ quarantinedAssetIds: [USDG], unavailableAssetIds: [] });
      expect(result.state.pairs[hyperevmKey]).toMatchObject({ quarantinedSince, baselineUsd: 5e6 });

      const next = setup(5e6, 0).asset;
      const recovered = await runGuard(next, { now: now + 900, stateReadFailed: true, ...fromPublication(asset) });
      expect(next.supplyChainGuard).toMatchObject({ status: "chains-unavailable", partialCoverage: true, quarantinedSince });
      expect(recovered.state.pairs[hyperevmKey]).toMatchObject({ quarantinedSince, baselineUsd: 5e6 });
    });

    it.each([-1, 1])("carries larger deficits only within the carry ceiling (offset: %s)", async (offset) => {
      const { now, quarantinedSince, state, asset } = setup(5_100_000, MAX_CARRY_AGE + offset);
      const result = await runGuard(asset, { now, state });
      expect(currentSupply(asset)).toBe(offset < 0 ? 100_100_000 : null);
      expect(asset).toMatchObject({
        supplyRestored: true, supplyObservedAt: quarantinedSince - 5 * DAY,
        supplyChainGuard: { status: offset < 0 ? "quarantined" : "unavailable" },
      });
      expect(asset.supplyChainGuard).not.toHaveProperty("partialCoverage");
      expect(result.unavailableAssetIds).toEqual(offset < 0 ? [] : [USDG]);
    });

    it("never synthesizes a clock when the provider row carries none", async () => {
      const { now, state, asset } = setup(5e6, MAX_CARRY_AGE + 1);
      delete asset.supplyObservedAt;
      await runGuard(asset, { now, state });
      expect(asset.supplyObservedAt).toBeUndefined();
      expect(asset.supplyChainGuard).toMatchObject({ status: "chains-unavailable", partialCoverage: true });
    });

    it("leaves full coverage unchanged", async () => {
      const asset = { ...usdAsset(95e6, { Ethereum: leg(95e6) }), supplyObservedAt: NOW - 600, chains: ["Ethereum"] };
      await runGuard(asset);
      expect(asset.supplyChainGuard).toBeUndefined();
      expect(asset.supplyObservedAt).toBe(NOW - 600);
      expect(asset.supplyRestored).toBeUndefined();
      expect(currentSupply(asset)).toBe(95e6);
    });

    it.each([false, true])("withholds unclocked carry without borrowing another baseline clock (clocked sibling: %s)", async (sibling) => {
      const { now, quarantinedSince, state, asset } = setup(5_100_000, 900);
      const clocked = Object.values(state.pairs)[0]!;
      if (sibling) state.pairs[pairKey(USDG, "sonic")] = {
        assetId: USDG, ...baseline("sonic", 5e6, 0, quarantinedSince), baselineSource: "state",
      };
      else clocked.baselineObservedAt = 0;
      const result = await runGuard(asset, { now, state });
      expect(currentSupply(asset)).toBeNull();
      expect(asset.supplyObservedAt).toBeUndefined();
      expect(asset.supplyChainGuard).toMatchObject({ status: "unavailable" });
      expect(result.unavailableAssetIds).toEqual([USDG]);
      expect(clocked.baselineObservedAt).toBe(sibling ? quarantinedSince - 5 * DAY : 0);
    });
  });

  it.each([false, true])("imports provider baselines, not gap-fills (synthetic: %s)", async (synthetic) => {
    // iUSD's reviewed BSC baseline is `gap` at `t`.
    const current = 70_800_808, prior = 74_722_177, gap = 3926614.153173417, t = 1794510910, later = t + 2 * DAY;
    const previous = { ...usdAsset(prior + gap, { Ethereum: leg(prior), BSC: leg(gap) }, "iusd-infinifi"), supplyObservedAt: t };
    if (synthetic) Object.assign(previous, { supplySource: "coingecko-gap-fill",
      supplyGapFill: gapFill("bsc", prior, prior + gap, t) });
    const first = await runGuard(previous, { now: t });
    const fresh = () => usdAsset(current, { Ethereum: leg(current, prior) }, previous.id);
    const next = fresh(), key = pairKey(previous.id, "bsc");
    const result = await runGuard(next, { now: t + 900, state: first.state,
      ...fromPublication(previous) });
    expect(result.flagged).toBe(synthetic ? 0 : 1);
    expect(result.quarantinedAssetIds).toEqual(synthetic ? [] : [previous.id]);
    expect(currentSupply(next)).toBe(synthetic ? current : current + gap);
    expect(result.state.pairs[key]?.baselineUsd).toBe(synthetic ? undefined : gap);
    expect(guardStatus(next)).toBe(synthetic ? undefined : "quarantined");
    if (synthetic) return;
    const empty = emptyState();
    for (const state of [empty, result.state]) {
      const asset = fresh();
      const run = await runGuard(asset, { now: later, state, stateReadFailed: state === empty, ...fromPublication(next) });
      expect([run.state.pairs[key], asset.supplyChainGuard, currentSupply(asset)]).toEqual([undefined, undefined, current]);
    }
    // A later list prev-day bootstrap backdated onto the retired clock, with a near-equal value, stays guarded.
    const listed = fresh(), omitted = fresh(), near = 3926614.4;
    listed.chainCirculating!.BSC = leg(1e6, near);
    const learned = await runGuard(listed, { now: t + DAY });
    const kept = await runGuard(omitted, { now: later, state: learned.state });
    expect([kept.state.pairs[key]?.baselineUsd, omitted.supplyChainGuard?.status, currentSupply(omitted)])
      .toEqual([near, "quarantined", current + near]);
  });

  it("recovers omitted material identities from the previous accepted publication even without a saved pair", async () => {
    const Ethereum = { current: 20e6 };
    const usdc = (total: number, chains: PeggedAsset["chainCirculating"]) =>
      ({ ...usdAsset(total, chains, "usdc-circle"), supplyObservedAt: NOW - 900 });
    const previous = usdc(100e6, { Ethereum, Sonic: { current: 80e6 } });
    const next = usdc(20e6, { Ethereum: { ...Ethereum } });
    const result = await runGuard(next, fromPublication(previous));
    expect(result.flagged).toBe(1);
    expect(currentSupply(next)).toBe(100e6);
    expect(next.chainCirculating!.Sonic.current).toBeNull();
    expect(next.supplyRestored).toBe(true);
  });

  it("publishes a native-confirmed positive amount over the list zero", async () => {
    mocks.onchain.mockResolvedValue(40_000_000n * XLAYER_SCALE);
    const asset = usdgXlayer();
    asset.supplyObservedAt = NOW - 900;
    const before = currentSupply(asset)!;
    const result = await runGuard(asset);
    expect(xlayerRow(asset).current).toBe(40e6);
    expect(asset.supplyChainGuard?.chains.find((chain) => chain.chainId === "xlayer"))
      .toMatchObject({ ...nativeRead(NOW), listCurrentUsd: 0, repairedCurrentUsd: 40e6 });
    const xlayer = result.state.pairs[xlayerKey];
    expect(xlayer).toMatchObject(released(40e6, NOW));
    expect(guardStatus(asset)).toBe("repaired");
    expect(asset.supplyRestored).toBeUndefined();
    expect(asset.supplySource).toBe("defillama-chain-repair");
    expect(asset.supplyObservedAt).toBe(NOW - 900);
    expect(currentSupply(asset)).toBe(before + 40e6);
  });

  it.each([
    [null, "fresh"], [10_000, "fresh"], [50_505, "fresh"], [null, "null"], [null, "error"], [null, "deadline"],
  ] as const)("publishes native XUSD once only after a successful read (list: %s, read: %s)", async (listCurrent, mode) => {
    const now = Date.parse("2026-10-29T10:50:19Z") / 1000;
    const firstFlaggedAt = Date.parse("2026-10-23T11:46:56Z") / 1000;
    const key = pairKey(xusd.id, "solana");
    const state = savedState(xusd.id, baseline("solana", 12_052_667, firstFlaggedAt - 900, firstFlaggedAt));
    const asset: PeggedAsset = {
      ...xusd,
      circulating: { peggedUSD: 46e6 + (listCurrent ?? 0) }, supplyObservedAt: now - 900,
      chains: ["Ethereum", ...(listCurrent == null ? [] : ["Solana"])],
      chainCirculating: {
        Ethereum: leg(46e6),
        ...(listCurrent == null ? {} : { Solana: { current: listCurrent } }),
      },
    };
    mocks.solana.mockResolvedValue(mode === "null" ? null : 50_505n * 10n ** 6n);
    if (mode === "error") mocks.solana.mockRejectedValue(new Error("rpc down"));
    if (mode === "deadline") vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("guard deadline", "TimeoutError")));
    const signal = new AbortController().signal;
    const result = await runGuard(asset, { now, state, signal, chainRpcs: solanaRpcs });
    expect(mocks.solana).toHaveBeenCalledTimes(1);
    expect(mocks.solana).toHaveBeenCalledWith("4UbvZiomFvXDnZSz6vdHiDNiHozH2ykTEqjhhbVHiv9z", expect.any(AbortSignal), undefined, expect.any(String), undefined);
    expect(mocks.onchain).not.toHaveBeenCalled();
    const pair = result.state.pairs[key];
    if (mode !== "fresh") {
      if (mode === "deadline") expect(AbortSignal.timeout).toHaveBeenCalledWith(CHAIN_DROPOUT_POLICY.solanaReadTimeoutMs);
      expect(result).toMatchObject({ repaired: 0, quarantinedAssetIds: [xusd.id] });
      expect(asset).toMatchObject({ supplyRestored: true, chainCirculating: { Solana: { current: null } },
        supplyChainGuard: { status: "quarantined", quarantinedSince: firstFlaggedAt, chains: [{ listCurrentUsd: null, resolution: "carried-baseline" }] } });
      expect(asset.supplyChainGuard!.chains[0].observedAtKind).toBeUndefined();
      expect(pair).toMatchObject({ baselineUsd: 12_052_667, quarantinedSince: firstFlaggedAt });
      expect(pair.releasedAt).toBeUndefined();
      return;
    }
    expect(result).toMatchObject({ flagged: 1, repaired: 1, historyFetches: 0, quarantinedAssetIds: [], unavailableAssetIds: [] });
    expect(asset).toMatchObject({ circulating: { peggedUSD: 46_050_505 }, supplySource: "defillama-chain-repair" });
    expectXusdRepair(asset, pair, now, listCurrent);
    expect(asset.chains).toContain("Solana");
    expect(asset.chainCirculating!.Ethereum.current).toBe(46e6);
    expect(publish(asset).supplyChainGuard)
      .toEqual(asset.supplyChainGuard);
  });

  it.each([
    ["state", 0, "confirmed"], ["publication", 0, "confirmed"],
    ["clean", 1_000, "confirmed"], ["state", 1_000, "confirmed"],
    ["state", 0, "null"], ["failed-write", 0, "null"], ["state", 0, "error"], ["state", 0, "above-collapse"],
  ] as const)("handles production XUSD ambiguity from %s with gain %s and native read %s", async (source, gain, read) => {
    const now = Date.parse("2026-10-29T12:00:00Z") / 1000;
    const firstFlaggedAt = 1792756016;
    const heldTotalUsd = 58_187_635.87;
    const baselineUsd = 12_052_667.17;
    const baselineObservedAt = 1792754140;
    const bsc = 21_983_043.6, ethereum = 12_147_519.4;
    const asset: PeggedAsset = {
      ...xusd,
      circulating: { peggedUSD: 34_130_563 }, supplyObservedAt: now - 900, chains: ["BSC", "Ethereum"],
      chainCirculating: { BSC: { current: bsc }, Ethereum: { current: ethereum } },
    };
    const state = savedState(xusd.id, { ...baseline("solana", baselineUsd, baselineObservedAt, source === "failed-write" ? null : firstFlaggedAt),
      ...(source === "state" ? { ambiguousSince: firstFlaggedAt, heldTotalUsd } : {}) },
    baseline("bsc", bsc - gain, now - 900), baseline("ethereum", ethereum, now - 900));
    const previous: PeggedAsset = { ...structuredClone(asset), circulating: { peggedUSD: heldTotalUsd }, supplyRestored: true,
      supplyChainGuard: { reason: "supply-chain-dropout", status: "quarantined", quarantinedSince: firstFlaggedAt, concurrentGainUsd: 0,
        chains: [{ chainId: "solana", chainLabel: "Solana", listCurrentUsd: null, baselineUsd,
          baselineObservedAt, baselineSource: "state", resolution: "carried-baseline" }] } };
    mocks.solana.mockResolvedValue(read === "null" ? null : BigInt(read === "above-collapse" ? 8e6 : 50_505) * 10n ** 6n);
    if (read === "error") mocks.solana.mockRejectedValue(new Error("rpc down"));
    const stateReadFailed = source === "publication";
    const result = await runGuard(asset, { now, chainRpcs: solanaRpcs, stateReadFailed,
      state: stateReadFailed ? emptyState() : state,
      ...fromPublication(stateReadFailed || source === "failed-write" ? previous : undefined) });
    const pair = result.state.pairs[pairKey(xusd.id, "solana")];
    if (read === "confirmed") {
      expect(result).toMatchObject({ repaired: 1, historyFetches: 0, quarantinedAssetIds: [], unavailableAssetIds: [] });
      expect(currentSupply(asset)).toBeCloseTo(34_181_068, 2);
      expectXusdRepair(asset, pair, now, null);
      expect(asset.supplyChainGuard!.concurrentGainUsd).toBeUndefined();
      expect([pair.ambiguousSince, pair.heldTotalUsd]).toEqual([undefined, undefined]);
    } else {
      expect(result).toMatchObject({ repaired: 0, quarantinedAssetIds: [xusd.id] });
      expect(currentSupply(asset)).toBe(heldTotalUsd);
      expect(asset).toMatchObject({ ...restoredGuard("quarantined"), chainCirculating: { Solana: { current: null } } });
      expect(pair).toMatchObject({ baselineUsd, quarantinedSince: firstFlaggedAt, ambiguousSince: firstFlaggedAt, heldTotalUsd });
      expect(pair.releasedAt).toBeUndefined();
    }
  });

  it("recovers a native-confirmed zero despite later read failures", async () => {
    mocks.onchain.mockResolvedValueOnce(0n);
    const first = usdgXlayer();
    const confirmed = await runGuard(first);
    expect(xlayerRow(first).current).toBe(0);
    expect(first.supplyRestored).toBeUndefined();
    const saved = await persistForReload(confirmed);
    expect(Object.values(saved.pairs)).toEqual([expect.objectContaining({ chainId: "xlayer", baselineUsd: 0, releasedAt: NOW })]);

    const loaded = await loadState();
    mocks.onchain.mockRejectedValue(new Error("rpc down"));
    mocks.chart.mockResolvedValue({ response: { ok: false, status: 503 }, body: "" });
    const next = usdgXlayer();
    const later = await runGuard(next, { now: NOW + 3600, ...loaded });
    expect(later.flagged).toBe(0);
    expect(xlayerRow(next).current).toBe(0);
    expect(next.supplyRestored).toBeUndefined();
    expect(next.supplyChainGuard).toBeUndefined();
    expect(currentSupply(next)).toBe(currentSupply(usdg()));

    mocks.getCache.mockRejectedValue(new Error("D1 unavailable"));
    const unreadable = await loadState();
    expect(unreadable.stateReadFailed).toBe(true);
    const afterFailure = usdgXlayer();
    expect(next.supplyChainGuard).toBeUndefined();
    const recovered = await runGuard(afterFailure, { now: NOW + 7200, ...unreadable, ...fromPublication(next) });
    expect(recovered.flagged).toBe(0);
    expect(xlayerRow(afterFailure).current).toBe(0);
    expect(afterFailure.supplyRestored).toBeUndefined();
    expect(afterFailure.supplyChainGuard).toBeUndefined();
  });

  it.each([
    ["native zero", 0, 0, 25e6],
    ["native below list", 30e6, 10e6, 35e6],
  ])("keeps a %s confirmation despite a concurrent healthy-chain gain", async (_case, listUsd, nativeUsd, expectedTotal) => {
    const now = LATE_NOW;
    mocks.onchain.mockResolvedValue(BigInt(nativeUsd) * XLAYER_SCALE);
    const state = bridgeState();
    const asset = usdAsset(25e6 + listUsd, { Ethereum: leg(25e6, 20e6), "X Layer": leg(listUsd, 100e6) });
    const result = await runGuard(asset, { now, state });
    expect(currentSupply(asset)).toBe(expectedTotal);
    expect(xlayerRow(asset).current).toBe(nativeUsd);
    expect(asset.supplyRestored).toBeUndefined();
    expect(asset.supplyChainGuard).toMatchObject({ status: "repaired", chains: [{ resolution: "onchain-total-supply", repairedCurrentUsd: nativeUsd }] });
    expect(result.state.pairs[xlayerKey]).toMatchObject(released(nativeUsd, now));
  });

  it("withholds an ambiguous total when a chain lacks a reference and current", async () => {
    const now = LATE_NOW;
    const state = bridgeState();
    const asset = usdAsset(25e6, { Ethereum: leg(25e6, 20e6), "X Layer": leg(0, 100e6), Ink: { current: null } });
    const result = await runGuard(asset, { now, state });
    expect(asset.circulating).toEqual({});
    expect(asset).toMatchObject(restoredGuard("unavailable"));
    expect(result.unavailableAssetIds).toEqual([USDG]);
    expect(result.state.pairs[xlayerKey]).toMatchObject({ heldTotalUsd: null, quarantinedSince: now });
  });

  it("recovers an invalidated hold and staggered expiry across retained and empty state", async () => {
    const now = LATE_NOW, t1 = now - DAY, t2 = t1 + 900, t3 = t2 + 900, t0 = now - MAX_CARRY_AGE;
    mocks.onchain.mockResolvedValueOnce(0n);
    mocks.setCache.mockRejectedValueOnce(new Error("D1 write failed"));
    const eth = pairKey(USDG, "ethereum"), sol = pairKey(USDG, "solana");
    const st0 = savedState(USDG,
      { ...baseline("ethereum", 10e6, t1 - 900, t1), ambiguousSince: t1, heldTotalUsd: 100e6 },
      { ...baseline("solana", 80e6, t2, t3), ambiguousSince: t3, heldTotalUsd: 100e6 },
      baseline("xlayer", 100e6, now - 900, now - 900));
    const zero = () => usdAsset(0, { Ethereum: leg(0), Solana: leg(0), "X Layer": leg(0, 100e6) });
    const a = zero(), r0 = await runGuard(a, { now, state: structuredClone(st0) });
    await expect(persist(r0, now)).resolves.toBeUndefined();
    expect([mocks.setCache.mock.calls.length, xlayerRow(a).current, a.chainCirculating!.Solana.current, a.circulating, a.supplyChainGuard?.concurrentGainUsd, r0.unavailableAssetIds]).toEqual([1, 0, null, {}, 0, [USDG]]);
    expect(a).toMatchObject(restoredGuard("unavailable", t1));
    expect(r0.state.pairs[sol]).toMatchObject({ heldTotalUsd: null, quarantinedSince: t3 });
    const pub = normalize(a).peggedAssets[0];
    for (const [prev, st] of [[pub, st0], [undefined, st0], [pub, emptyState()]] as const) {
      if (st === st0) st0.pairs[sol].heldTotalUsd = 100e6;
      const retry = zero(), r = await runGuard(retry, { now: now + 900, state: st, ...fromPublication(prev) });
      const sc = st === st0 ? t3 : t2;
      expect([currentSupply(retry), guardStatus(retry)]).toEqual([null, "unavailable"]);
      expect(r.state.pairs).toMatchObject({
        [eth]: { heldTotalUsd: null, quarantinedSince: t1, ambiguousSince: t1 },
        [sol]: { heldTotalUsd: null, baselineObservedAt: t2, quarantinedSince: sc, ambiguousSince: sc },
      });
    }
    const c = usdAsset(0, { Ethereum: leg(0), Solana: leg(0) });
    const c1 = await runGuard(c, { now, state: savedState(USDG, baseline("ethereum", 10e6, t0 - 900, t0), baseline("solana", 80e6, t2, t3)) });
    for (const st of [c1.state, emptyState()]) {
      const rec = usdAsset(10e6, { Ethereum: leg(10e6), Solana: leg(0) });
      const r = await runGuard(rec, { now: now + 900, state: st, ...fromPublication(normalize(c).peggedAssets[0]) });
      expect([currentSupply(rec), guardStatus(rec), r.state.pairs[sol].quarantinedSince]).toEqual([90e6, "quarantined", st === c1.state ? t3 : t2]);
    }
  });

  it.each([[undefined, 0], [NOW - 900, 0], [NOW - 900, 0.5]] as const)("uses only epoch repair clocks (incoming %s, run offset %s)", async (listObservedAt, offset) => {
    mocks.onchain.mockResolvedValue(1_409_030_000n * XLAYER_SCALE);
    const asset = usdgXlayer();
    if (listObservedAt != null) asset.supplyObservedAt = listObservedAt;
    await runGuard(asset, { now: NOW + offset });
    expect(xlayerRow(asset).current).toBe(1_409_030_000);
    expect(guardStatus(asset)).toBe("repaired");
    if (offset) {
      expect(asset.supplyObservedAt).toBeUndefined();
      return;
    }
    expect(firstChain(asset)).toMatchObject(nativeRead(NOW));
    // Oldest component observation: the repair read (sync clock) and, when named, the list clock.
    const aggregateClock = listObservedAt == null ? NOW : Math.min(NOW, listObservedAt);
    expect(asset.supplyObservedAt).toBe(aggregateClock);
    const published = publish(asset);
    expect(firstChain(published)).toMatchObject({ observedAt: NOW, observedAtKind: "local-read" });
    expect(published.supplyObservedAt).toBe(aggregateClock);
    expect(mocks.onchain.mock.calls[0][1]).toBe(xlayerContract.address);
  });

  it.each(["failed-read", "invalid-json", "invalid-schema"])("recovers the last quarantine without clobbering state after %s", async (failure) => {
    const outage = (prevDay: number) => usdAsset(321_300_000, { Ethereum: leg(321_300_000), Solana: leg(0, prevDay) });
    const day1 = outage(627_500_000);
    await runGuard(day1);
    expect(day1).toMatchObject(restoredGuard("quarantined", NOW));

    if (failure === "failed-read") mocks.getCache.mockRejectedValue(new Error("D1 unavailable"));
    else mocks.getCache.mockResolvedValue({ value: failure === "invalid-json" ? "{" : '{"version":2,"pairs":{}}', updatedAt: NOW });
    const loaded = await loadState();
    expect(loaded.stateReadFailed).toBe(true);
    const cold = await runGuard(usdg(), { ...loaded, state: structuredClone(loaded.state) });
    expect(cold.quarantinedAssetIds).toEqual([day1.id]);
    await persist(cold);
    const day2 = outage(0);
    const result = await runGuard(day2, {
      now: NOW + DAY, ...loaded, ...fromPublication(day1),
    });
    expect(result.quarantinedAssetIds).toEqual([day1.id]);
    expect(day2.chainCirculating!.Solana.current).toBeNull();
    expect(day2.supplyChainGuard).toMatchObject({ status: "quarantined", quarantinedSince: NOW });
    expect(currentSupply(day2)).toBe(948_800_000);
    await persist(result, NOW + DAY);
    expect(mocks.setCache).not.toHaveBeenCalled();
  });

  it.each([
    ["non-array chart", JSON.stringify({ error: "unavailable" })],
    ["unparseable chart", "{"],
    ["latest chart point without a usable peg bucket", JSON.stringify([
      { date: NOW - 2 * DAY, totalCirculatingUSD: { peggedUSD: 1_400_000_000 } },
      { date: NOW - 3600, totalCirculatingUSD: { peggedUSD: -1 } },
    ])],
  ])("fails closed when the native read throws and the chart is a %s", async (_case, body) => {
    mocks.onchain.mockRejectedValue(new Error("rpc down"));
    mocks.chart.mockResolvedValue({ response: { ok: true }, body });
    const asset = usdgXlayer();
    const result = await runGuard(asset);
    expect(result).toMatchObject({ repaired: 0, quarantinedAssetIds: [USDG] });
    expect(xlayerRow(asset).current).toBeNull();
    expect(firstChain(asset)).toMatchObject({ resolution: "carried-baseline" });
    expect(Object.values(result.state.pairs)[0]).toMatchObject({ quarantinedSince: NOW, chartAttemptedAt: NOW });
    expect(Object.values(result.state.pairs)[0].chartPoint).toBeUndefined();
  });

  it.each([
    ["full", 100e6],
    ["partial", 85e6],
  ])("avoids double-counting %s reattribution across persisted runs", async (_case, source) => {
    const start = LATE_NOW;
    const bridged = (sourceUsd: number, destinationUsd: number) => usdAsset(sourceUsd + destinationUsd, {
      Ethereum: leg(sourceUsd, 80e6), "X Layer": leg(destinationUsd, 20e6),
    });
    mocks.chart.mockResolvedValue(chartPoint(20e6, start - 3600));
    const healthy = await runGuard(bridged(80e6, 20e6), { now: start });
    expect(healthy.flagged).toBe(0);

    let state = healthy.state;
    for (const now of [start + 900, start + 1800]) {
      await persist({ ...healthy, state }, now);
      mocks.getCache.mockResolvedValue({ value: mocks.setCache.mock.lastCall![2], updatedAt: now });
      const loaded = await loadState();
      const outage = bridged(source, 0);
      const run = await runGuard(outage, { now, ...loaded });
      // Hold $100M across the later $120M / $105M double-count risk.
      expect(currentSupply(outage)).toBe(100e6);
      expect(xlayerRow(outage).current).toBeNull();
      expect(outage.chainCirculating!.Ethereum.current).toBe(source);
      expect(outage.supplyChainGuard).toMatchObject({ status: "quarantined", chains: [{ chainId: "xlayer", resolution: "carried-baseline" }] });
      const repair = firstChain(outage);
      expect([repair?.repairedCurrentUsd, repair?.observedAtKind]).toEqual([undefined, undefined]);
      state = run.state;
    }
  });

  it("preserves the incident clock when a healthy-chain gain blocks release", async () => {
    mocks.onchain.mockResolvedValue(40_000_000n * XLAYER_SCALE);
    const asset = usdg();
    asset.chainCirculating = {
      "X Layer": xlayerRow(asset),
      Ethereum: leg(330e6, 321_300_000),
    };
    asset.circulating = { peggedUSD: 330e6 };
    const result = await runGuard(asset);
    expect(xlayerRow(asset).current).toBeNull();
    expect(asset.supplyChainGuard).toMatchObject({ status: "quarantined", quarantinedSince: NOW, concurrentGainUsd: 8_700_000 });
    const repair = firstChain(asset);
    expect([repair?.repairedCurrentUsd, repair?.observedAtKind]).toEqual([undefined, undefined]);
    expect(currentSupply(asset)).toBeGreaterThan(0);
    const xlayer = result.state.pairs[xlayerKey];
    expect(xlayer).toMatchObject({ quarantinedSince: NOW, baselineSource: "list-prev-day", ambiguousSince: NOW });
    expect(xlayer.baselineUsd).toBeGreaterThan(1_400_000_000);
    expect(xlayer.releasedAt).toBeUndefined();
  });

  it.each([0, 600_000])("keeps the aggregate after an immaterial dropout (list %s)", async (listCurrent) => {
    const asset: PeggedAsset = { ...usdg(), circulatingNative: 1_645_300_000,
      chainCirculating: { "Hyperliquid L1": leg(listCurrent, 1_200_000, 1_100_000, 1e6) } };
    const before = { ...asset.circulating };
    const result = await runGuard(asset);
    expect(asset.circulating).toEqual(before);
    expect(asset.supplyRestored).toBeUndefined();
    expect(asset.chainCirculating!["Hyperliquid L1"].current).toBeNull();
    expect(guardStatus(asset)).toBe("chains-unavailable");
    expect(result.quarantinedAssetIds).toEqual([]);
    // Pricing v6.90: an uncounted gap compares the same chains at both ends.
    await fillMissingSupplyHistory(mockD1([{ match: "FROM supply_history",
      rows: [{ stablecoin_id: asset.id, snapshot_date: NOW - NOW % DAY - DAY, circulating_usd: 1 }] }]), [asset]);
    const wire = publish(asset);
    const matched = listCurrent === 0;
    expect([wire.supplyChainGuard?.matchedComparisonWindows, marketCapBaseline(wire, "day"), prevMonthSupply(wire)])
      .toEqual(matched ? [["day", "week", "month"], 3_132_800_000, 2_899_000_000] : [undefined, null, null]);
    const detail = await (await overlayCanonicalDetail(NO_DB, asset.id, new Response("{}"),
      { kind: "ok", updatedAt: NOW, payload: { peggedAssets: [wire] } })).json() as StablecoinDetailResponse;
    expect([detail.currentSupplyComparisonExcludedChains, projectStablecoinLiveSummary(detail, asset.id).nativeSupply.prevWeek])
      .toEqual(matched ? [["Hyperliquid L1"], 2_998_900_000] : [undefined, null]);
    // After recovery a stored gap withholds only a prior that counts it.
    const recovered: PeggedAsset = { ...usdg(), chainCirculating: { "Hyperliquid L1": leg(1_200_000, listCurrent || 1_200_000) } };
    await fillMissingSupplyHistory(mockD1([{ match: "FROM supply_history", rows: [{ stablecoin_id: asset.id,
      snapshot_date: NOW - NOW % DAY - DAY, circulating_usd: 1, supply_provenance: JSON.stringify(buildSupplyObservationProvenance(asset)) }] }]), [recovered]);
    expect(marketCapBaseline(publish(recovered), "day")).toBe(matched ? 3_134_000_000 : null);
  });

  it.each([
    { pointOffset: -DAY, material: false }, { pointOffset: 0, material: false },
    { pointOffset: DAY, material: false }, { pointOffset: DAY, material: true },
  ])("checks low-chart release at $pointOffset seconds (material: $material)", async ({ pointOffset, material }) => {
    const current = 44_854_806.82, baselineUsd = 94_886_012;
    const aggregate = material ? 80e6 : 70e9;
    const tempoAsset = (prevDay = current) => ({
      ...usdAsset(aggregate, { Tempo: leg(current, prevDay) }, "usdc-circle"), symbol: "USDC",
    });
    const initial = tempoAsset(baselineUsd);
    if (!material) mocks.chart.mockResolvedValue(chartPoint(current, NOW));
    const first = await runGuard(initial);
    expect(initial.chainCirculating!.Tempo.current).toBeNull();
    expect(initial.supplyRestored).toBe(material ? true : undefined);
    const state = ChainDropoutStateSchema.parse(JSON.parse(JSON.stringify(first.state)));
    const pair = state.pairs[pairKey(initial.id, "tempo")];
    expect(pair.quarantinedSince).toBe(NOW);

    mocks.chart.mockResolvedValue(chartPoint(current, NOW + pointOffset));
    const later = tempoAsset(material ? baselineUsd : current);
    const result = await runGuard(later, { now: NOW + DAY, state });
    expect(result.quarantinedAssetIds).toEqual(material ? [later.id] : []);
    expect(later.supplyRestored).toBe(material ? true : undefined);
    if (!material) expect(later.circulating).toEqual({ peggedUSD: aggregate });

    const released = !material && pointOffset > 0;
    expect(later.chainCirculating!.Tempo.current).toBe(released ? current : null);
    expect(pair).toMatchObject(released
      ? { baselineUsd: current, baselineObservedAt: NOW + DAY, quarantinedSince: null }
      : { baselineUsd, quarantinedSince: NOW });
    if (released) {
      expect(later.supplyChainGuard).toBeUndefined();
      expect((await runGuard(later, { now: NOW + DAY + 900, state })).flagged).toBe(0);
    } else {
      expect(guardStatus(later)).toBe(material ? "quarantined" : "chains-unavailable");
      if (material) expect(later.supplyChainGuard?.quarantinedSince).toBe(NOW);
    }
  });

  it.each([
    ["satusd-river", "arbitrum", 10_735_947.2549878, 1_149_846.870580486, "2026-10-16T06:18:46Z"],
    ["satusd-river", "bob", 15_262_228.437422091, 1_361_964.0212558752, "2026-11-03T10:09:25Z"],
    ["satusd-river", "base", 10_558_605.699254569, 239_013.52127648407, "2026-11-03T10:09:25Z"],
    ["satusd-river", "ethereum", 8_377_639.753921411, 932_368.8165761745, "2026-11-03T10:09:23Z"],
    ["dusd-standx", "solana", 3_013_043.925487889, 786_947.5441566098, "2026-11-03T10:16:00Z"],
    ["eurs-stasis", "polygon", 2_125_295.460187289, 472_657.74823731947, "2026-10-16T06:18:46Z"],
    ["sbc-brale", "polygon", 1_846_461.79, 362_696.62, "2026-11-06T18:42:00Z"],
    ["sbc-brale", "solana", 15_916_420.30, 7_797_825.36, "2026-11-07T19:45:46Z"],
    ["gbpa-agant", "ethereum", 1_338_734.83, 136.06, "2026-11-07T19:45:46Z"],
    ["europ-schuman", "solana", 5_470_671.34, 2_397_116.59, "2026-11-06T18:42:00Z"],
    ["tryb-bilira", "plasma", 1_419_521, 267_810, "2026-11-04T00:05:26Z"],
    ["usdq-quantoz", "ethereum", 7e6, 2e6, "2026-11-04T09:03:51Z"],
    ["usdglo-glo", "base", 1_018_000, 91_319.484821, "2026-11-04T09:03:51Z"],
    ["xusd-straitsx", "ethereum", 12_144_969.806298984, 2_148_027.40, "2026-12-04T10:45:00Z"],
    ["m-m0", "ethereum", 248_092_006.84381402, 113_885_228.02, "2026-12-04T10:45:00Z"],
    ["fusd-finchain", "ethereum", 3_680_000, 502_758.15, "2026-12-05T16:01:00Z"],
    ["pathusd-bridge", "tempo", 30_117_926.12, 2_114_434.24, "2026-12-05T16:01:00Z"],
    ["usdm-mega", "ethereum", 2_091_897.5314519221, 1_429.465063489278, "2026-12-12T11:32:00Z"],
  ] as const)("accepts only dated reviewed %s / %s reductions, not omitted or later incidents", async (assetId, chainId, baselineUsd, current, reviewDate) => {
    const chainLabel = CHAIN_META[chainId].name;
    const pegKey = pegTypeFromCurrency(ACTIVE_META_BY_ID.get(assetId)!.flags.pegCurrency)!;
    const reviewedAt = Date.parse(reviewDate) / 1000;
    const entry = REVIEWED_CHAIN_SUPPLY_COLLAPSES.find((r) => r.assetId === assetId && r.chainId === chainId && r.reviewedAt === reviewedAt);
    assert(entry?.policy === "accept-observed-collapse");
    const range = entry.reviewedChainUsdRange;
    if (assetId === "usdm-mega") expect(range).toEqual([1_425, 1_435]);
    const key = pairKey(assetId, chainId);
    const makeState = (since = reviewedAt - DAY) => savedState(assetId, {
      ...baseline(chainId, baselineUsd, since - 900, since), ambiguousSince: since, heldTotalUsd: 20e6,
    });
    const companionLabel = chainLabel === "Ethereum" ? "Avalanche" : "Ethereum";
    const makeAsset = (includeChain = true, chainUsd: number = current): PeggedAsset => ({
      id: assetId, name: assetId, symbol: assetId, pegType: pegKey, supplySource: "defillama",
      circulating: { [pegKey]: 4e6 + (includeChain ? chainUsd : 0) },
      circulatingPrevDay: { [pegKey]: 4e6 + baselineUsd },
      chainCirculating: {
        [companionLabel]: leg(4e6, 3e6),
        ...(includeChain ? { [chainLabel]: leg(chainUsd) } : {}),
      },
    });
    const asset = makeAsset();
    const original = structuredClone(asset);
    const accepted = await runGuard(asset, { now: reviewedAt, state: makeState() });
    expect(accepted.quarantinedAssetIds).toEqual([]);
    expect(accepted.historyFetches).toBe(0);
    expect(asset).toEqual(original);
    const pair = accepted.state.pairs[key];
    expect(pair).toMatchObject(released(current, reviewedAt));
    expect([pair.ambiguousSince, pair.heldTotalUsd]).toEqual([undefined, undefined]);

    for (const scenario of [
      { now: reviewedAt - 1, state: makeState(), asset: makeAsset() },
      { now: reviewedAt + 900, state: makeState(reviewedAt + 1), asset: makeAsset() },
      { now: reviewedAt, state: makeState(), asset: makeAsset(false) },
      // Deeper collapses stay quarantined.
      ...(range ? [{ now: reviewedAt, state: makeState(), asset: makeAsset(true, range[0] - 1) }] : []),
    ]) {
      const held = await runGuard(scenario.asset, { now: scenario.now, state: scenario.state });
      expect(held.quarantinedAssetIds).toEqual([assetId]);
      expect(scenario.asset.chainCirculating![chainLabel].current).toBeNull();
      expect(held.state.pairs[key].releasedAt).toBeUndefined();
    }
  });

  it("retires only fUSD's exact reviewed Ethereum baseline and publishes the provider total", async () => {
    const entry = REVIEWED_CHAIN_SUPPLY_COLLAPSES.find((r) => r.assetId === "fusd-finchain" && r.chainId === "ethereum")!;
    if (entry.policy !== "retire-baseline") throw new Error("expected fUSD retire-baseline review");
    const { reviewedAt, baselineObservedAt, baselineUsd } = entry, key = pairKey(entry.assetId, "ethereum");
    const total = 1_454_436.03;
    const fresh = () => usdAsset(total, { Ethereum: leg(502_693.22, 502_597.71), Avalanche: leg(512_717.81),
      Monad: leg(436_968.36), Sonic: leg(2_056.65) }, entry.assetId);
    for (const [stored, now, retired] of [[baselineUsd, reviewedAt, true], [baselineUsd, reviewedAt - 1, false],
      [baselineUsd + 1e-6, reviewedAt, false]] as const) {
      const asset = fresh();
      const state = savedState(entry.assetId, { ...baseline("ethereum", stored, baselineObservedAt, baselineObservedAt + 898),
        ambiguousSince: baselineObservedAt + 898, heldTotalUsd: 2_405_607.6190240216 });
      const result = await runGuard(asset, { now, state });
      expect([currentSupply(asset), asset.supplyChainGuard, result.quarantinedAssetIds]).toEqual(retired
        ? [total, undefined, []] : [2_405_607.6190240216, expect.anything(), [entry.assetId]]);
      // Re-bootstrapped from the list's sub-$1M prev-day, the pair is not retained.
      if (retired) expect(result.state.pairs[key]).toBeUndefined();
    }
    const published: PeggedAsset = {
      ...usdAsset(2_000_000, { Ethereum: { current: null }, Avalanche: leg(512_717.81) }, entry.assetId),
      supplyChainGuard: {
        reason: "supply-chain-dropout", status: "quarantined", quarantinedSince: baselineObservedAt + 898, concurrentGainUsd: 500_000,
        chains: [{ chainLabel: "Ethereum", chainId: "ethereum", baselineUsd, baselineObservedAt, listCurrentUsd: 502_693.22,
          baselineSource: "state", resolution: "unavailable" }],
      },
    };
    const reconciled = await runGuard(fresh(), {
      now: reviewedAt - 1,
      ...fromPublication(published),
      state: savedState(entry.assetId, { ...baseline("ethereum", baselineUsd, baselineObservedAt, baselineObservedAt + 1800),
        ambiguousSince: baselineObservedAt + 1800, heldTotalUsd: 2_405_607.6190240216 }),
    });
    expect(reconciled.state.pairs[key]).toMatchObject({ ambiguousSince: baselineObservedAt + 898, heldTotalUsd: 2_000_000 });
  });

  it("confirms an upward baseline move only on a second distinct run (fUSD spike, #2519)", async () => {
    const FUSD = "fusd-finchain", key = pairKey(FUSD, "ethereum"), spike = 1_454_436.03, prevDay = 502_597.71;
    const run = async (ethereum: number, now: number, state = emptyState()) =>
      runGuard(usdAsset(ethereum + 512_717.81, { Ethereum: leg(ethereum, prevDay), Avalanche: leg(512_717.81) }, FUSD), { now, state });
    const armed = () => run(spike, NOW).then((result) => result.state);
    const spiked = await run(spike, NOW);
    expect(spiked.state.pairs[key]).toMatchObject({ baselineUsd: prevDay, baselineSource: "list-prev-day", pendingIncreaseUsd: spike, pendingIncreaseAt: NOW });
    // The pending rise survives the strict state round trip; the honest lower read neither flags nor keeps it.
    const back = await run(502_693.22, NOW + 900, await persistForReload(spiked));
    expect([back.flagged, back.quarantinedAssetIds, back.state.pairs[key]]).toEqual([0, [], undefined]);
    // A second distinct run raises the baseline to the lower observation (with its clock) and holds the rest.
    const confirmed = await run(spike + 1, NOW + 900, await armed());
    expect(confirmed.state.pairs[key]).toMatchObject({ baselineUsd: spike, baselineObservedAt: NOW, baselineSource: "state",
      pendingIncreaseUsd: spike + 1, pendingIncreaseAt: NOW + 900 });
    // A decrease applies at once and clears the pending rise.
    const lower = await run(1.2e6, NOW + 1800, confirmed.state);
    expect(lower.state.pairs[key]).toEqual({ assetId: FUSD, chainLabel: "Ethereum", chainId: "ethereum", baselineUsd: 1.2e6,
      baselineObservedAt: NOW + 1800, baselineSource: "state", quarantinedSince: null });
    // The same run clock or a pending rise older than two sync intervals re-arms instead of confirming.
    for (const now of [NOW, NOW + 1801]) {
      expect((await run(spike, now, await armed())).state.pairs[key]).toMatchObject({ baselineUsd: prevDay, pendingIncreaseAt: now });
    }
  });

  it("drops a stale pair when the current chain row is unobserved", async () => {
    const asset = { ...usdg(), id: SOFID, chainCirculating: { Ethereum: { current: null } } };
    const state = savedState(asset.id, baseline("ethereum", 9e8, NOW - 8 * DAY), baseline("ink", 1, NOW));
    const result = await runGuard(asset, { state });
    expect(result.state.pairs).not.toHaveProperty([pairKey(asset.id, "ethereum")]);
    expect(result.flagged).toBe(0);
  });

  it("rekeys a label pair once its chain is registered instead of shadowing the row (USDC Elysium)", async () => {
    const usdc = () => ({ ...usdAsset(66e6, { Ethereum: leg(60e6), Elysium: leg(6e6, 6.2e6) }, "usdc-circle"), supplyObservedAt: NOW - 900 });
    const labelPair = { assetId: "usdc-circle", chainLabel: "Elysium", baselineUsd: 6.4e6, baselineObservedAt: NOW - 2 * DAY,
      baselineSource: "state" as const, quarantinedSince: NOW - DAY };
    const saved = savedState("usdc-circle", baseline("elysium", 6.4e6, NOW - 2 * DAY, NOW - DAY));
    saved.pairs[pairKey("usdc-circle", "label:Elysium")] = labelPair;
    const previous = usdc();
    previous.supplyChainGuard = { reason: "supply-chain-dropout", status: "chains-unavailable", chains: [
      { chainId: "elysium", chainLabel: "Elysium", listCurrentUsd: null, baselineUsd: 6.4e6, baselineObservedAt: NOW - 2 * DAY, baselineSource: "state", resolution: "unavailable" },
      { chainLabel: "Elysium", listCurrentUsd: null, baselineUsd: 6.4e6, baselineObservedAt: NOW - 2 * DAY, baselineSource: "state", resolution: "unavailable" },
    ] };
    for (const [state, options] of [[saved, {}], [{ version: 1, pairs: { [pairKey("usdc-circle", "label:Elysium")]: labelPair } }, {}],
      [emptyState(), { ...fromPublication(previous), stateReadFailed: true }]] as const) {
      const asset = usdc();
      const result = await runGuard(asset, { state: structuredClone(state), ...options });
      expect(result.flagged).toBe(0);
      expect(asset.chainCirculating!.Elysium.current).toBe(6e6);
      expect(asset.supplyChainGuard).toBeUndefined();
      expect(Object.keys(result.state.pairs)).not.toContain(pairKey("usdc-circle", "label:Elysium"));
      expect(result.state.pairs[pairKey("usdc-circle", "elysium")]).toMatchObject({ chainId: "elysium", quarantinedSince: null, baselineUsd: 6e6 });
    }
  });

  it("withholds provider anchors that predate GHO's reviewed perimeter change", async () => {
    const reviewedAt = Date.parse("2026-11-13T10:30:00Z") / 1000;
    for (const [age, kept] of [[-1, 0], [0, 0], [2 * DAY, 1], [8 * DAY, 2], [31 * DAY, 3]] as const) {
      const asset: PeggedAsset = usdAsset(3e8, { Ethereum: leg(2e8, 8e8), Base: leg(1e8) }, "gho-aave");
      const state = savedState(asset.id, baseline("ethereum", 8e8, reviewedAt - DAY, reviewedAt - 900));
      const result = await runGuard(asset, { now: reviewedAt + age, state });
      if (age < 0) { expect(result.quarantinedAssetIds).toEqual([asset.id]); continue; }
      expect(result.quarantinedAssetIds).toEqual([]);
      expect(currentSupply(asset)).toBe(3e8);
      expect([prevDaySupply(asset), prevWeekSupply(asset), prevMonthSupply(asset)].map((value) => value != null))
        .toEqual([kept > 0, kept > 1, kept > 2]);
      expect([asset.chainCirculating!.Ethereum.circulatingPrevDay, asset.chainCirculating!.Base.circulatingPrevDay]).toEqual([kept ? 8e8 : null, 1e8]);
    }
  });

  it("retains DOLA's baseline until a clean reviewed observation at or after cutover", async () => {
    const cut = 1796040000, id = "dola-inverse-finance", key = pairKey(id, "ethereum");
    const rev = 54_651_778.12742587, bUsd = 130_460_982.0642948, oUsd = 2_420_145.87257413;
    const base = baseline("ethereum", bUsd, 1795892429, 1795893335);
    const cp = () => savedState(id, base);
    const dola = (cur: number) => usdAsset(cur + oUsd, { Ethereum: leg(cur, bUsd), Base: { current: oUsd } }, id);
    const expectBaseline = ({ state }: SupplyChainGuardResult) => {
      const pair = state.pairs[key];
      expect(pair).toMatchObject(base);
      expect(pair.releasedAt).toBeUndefined();
    };
    const held = (a: PeggedAsset, r: SupplyChainGuardResult) => {
      expect(r).toMatchObject({ flagged: 1, quarantinedAssetIds: [id] });
      expectBaseline(r);
      expect(a.chainCirculating!.Ethereum.current).toBeNull();
      expect(currentSupply(a)).toBeCloseTo(bUsd + oUsd);
    };
    for (const [cur, now] of [[rev, cut - 1], [0, cut], [64e6, cut]]) { const a = dola(cur); held(a, await runGuard(a, { now, state: cp() })); }
    for (const [fillUsd, fillPx, nextUsd] of [[rev, 0.42, 30e6], [65.4e6, 0.49, 35e6]]) {
      const bad = filled(dola(fillUsd), fillPx);
      const r1 = await runGuard(bad, { now: cut, state: cp() });
      expectFillWithheld(bad, r1);
      if (fillUsd === rev) expect(r1).toMatchObject({ flagged: 1, quarantinedAssetIds: [id] });
      expectBaseline(r1);
      const next = dola(nextUsd); held(next, await runGuard(next, { now: cut + 900, state: r1.state }));
    }
    for (const now of [cut, cut + 900]) {
      const a = { ...dola(rev), supplyObservedAt: now };
      const r = await runGuard(a, { now, state: cp() });
      expect(r.quarantinedAssetIds).toEqual([]);
      expect(r.state.pairs[key]).toMatchObject(released(rev, now));
      expect(currentSupply(a)).toBeCloseTo(rev + oUsd);
      expect(prevDaySupply(a)).toBeNull();
      expect(a.chainCirculating!.Ethereum).toMatchObject({ current: rev, circulatingPrevDay: null });
      expect(a.supplyChainGuard).toBeUndefined();
      if (now === cut) {
        const next = dola(46e6);
        const retry = await runGuard(next, { now: cut + 900, state: cp(), ...fromPublication(normalize(a).peggedAssets[0]) });
        expect(retry).toMatchObject({ flagged: 0, quarantinedAssetIds: [] });
        expect(currentSupply(next)).toBeCloseTo(46e6 + oUsd);
      }
    }
  });

  it.each([[null], [null, "empty"], [null, "failed-write"], [{ current: 1e6 }], [{ current: 999_999 }], [leg(1e6, 4e6)]] as const)("withholds fill-default SOFID retries, then accepts clean supply (%#)", async (retry, mode?) => {
    const id = SOFID, eth = pairKey(id, "ethereum"), base = pairKey(id, "base");
    const init = savedState(id, baseline("base", 10e6, NOW),
      ...(mode === "failed-write" ? [] : [baseline("ethereum", retry ? 9e8 : 2e6, NOW - 8 * DAY)]));
    let st = structuredClone(init), pub = fromPublication();
    for (const [i, row] of [retry || mode === "failed-write" ? { current: 1e6 } : null, retry].entries()) {
      const a = filled(sofid(row), retry ? 0.49 : undefined);
      if (i && mode) st = mode === "empty" ? emptyState() : init;
      const r = await runGuard(a, { now: NOW + i * 900, state: st, ...pub });
      expectFillWithheld(a, r, row != null);
      expect(a.supplyChainGuard).toMatchObject({ status: "unavailable", chains: [{ chainId: "base", resolution: "unavailable" }] });
      expect(r.state.pairs[eth]).toBeUndefined();
      expect(r.state.pairs[base]).toMatchObject({ baselineUsd: 10e6, quarantinedSince: NOW, fillDefaultCarryBlocked: true });
      st = ChainDropoutStateSchema.parse(r.state);
      pub = fromPublication(normalize(a).peggedAssets[0]);
    }
    if (mode === "failed-write") {
      const exp = sofid(null);
      await runGuard(exp, { now: NOW + MAX_CARRY_AGE + 30, state: structuredClone(st) });
      expect([currentSupply(exp), guardStatus(exp)]).toEqual([null, "unavailable"]);
    }
    const clean = usdAsset(10.4e6, { Ethereum: leg(4e5), Base: leg(10e6) }, id);
    const r = await runGuard(clean, { now: NOW + 1800, state: st, ...pub });
    expect(r).toMatchObject({ flagged: 0, quarantinedAssetIds: [], unavailableAssetIds: [] });
    expect([currentSupply(clean), r.state.pairs[base].fillDefaultCarryBlocked, r.state.pairs[eth]]).toEqual([10.4e6, undefined, undefined]);
    expect(r.state.pairs[base]).toMatchObject({ baselineUsd: 10e6, quarantinedSince: null });
  });

  it("recovers a native-low baseline after a failed guard state write", async () => {
    const id = "moveusd-cfx", prior = () => savedState(id, baseline("solana", 114e6, NOW));
    const move = (e = 0) => filled(usdAsset(1 + e, { Solana: leg(1), ...(e ? { Ethereum: leg(e) } : {}) }, id));
    const a1 = move(1e6);
    mocks.solana.mockResolvedValueOnce(40_000_000_000_000n);
    await runGuard(a1, { chainRpcs: solanaRpcs, state: prior() });
    expect(a1.supplyUnavailableReason).toBe("supply-chain-dropout");
    const opt = { now: NOW + 900, chainRpcs: solanaRpcs, ...fromPublication(normalize(a1).peggedAssets[0]) };
    for (const state of [emptyState(), prior()]) {
      const a2 = move(), r = await runGuard(a2, { ...opt, state });
      expect(currentSupply(a2)).toBeNull();
      expect(r.state.pairs[pairKey(id, "solana")]).toMatchObject({ baselineUsd: 40e6, fillDefaultCarryBlocked: true, releasedAt: NOW });
    }
    const clean = usdAsset(40e6, { Solana: leg(40e6) }, id);
    expect([(await runGuard(clean, { ...opt, state: prior() })).flagged, currentSupply(clean)]).toEqual([0, 40e6]);
  });

  it.each([["aggregate residue", 4e6, null], ["unvetted gain", 6e6, 3e6], ["chart repair", 4e6, 1e6]] as const)("withholds fill-default SOFID with %s", async (mode, tot, eth) => {
    const a = filled(sofid(eth == null ? null : leg(eth), tot));
    const st = savedState(SOFID, baseline("base", 10e6, NOW), ...(eth == null ? [] : [baseline("ethereum", 2e6, NOW)]));
    if (mode === "chart repair") st.pairs[pairKey(SOFID, "ethereum")].chartPoint = { valueUsd: 2e6, pointDate: NOW, fetchedAt: NOW };
    const r = await runGuard(a, { state: st }), b = r.state.pairs[pairKey(SOFID, "base")];
    expectFillWithheld(a, r, eth != null);
    expect([guardStatus(a), b.baselineUsd, b.quarantinedSince]).toEqual(["unavailable", 10e6, NOW]);
    if (mode === "chart repair") expect(r.repaired).toBe(1);
    if (mode !== "unvetted gain") return;
    expect([b.ambiguousSince, b.heldTotalUsd]).toEqual([undefined, undefined]);
    const clean = sofid(leg(2e6));
    await runGuard(clean, { now: NOW + 900, state: r.state, ...fromPublication(a) });
    expect(currentSupply(clean)).toBe(12e6);
    expect(clean).toMatchObject({ supplyChainGuard: { status: "quarantined" }, chainCirculating: { Ethereum: { current: 2e6 }, Base: { current: null } } });
  });

  it.each([[3, 0, {}, 2], [8, 0, {}, 1], [8, 0, { releasedAt: 1 }, 2], [5, 3, {}, 2], [9, -9, {}, 2], [8, 0, {}, 2, 9e8], [8, 0, {}, 2, 0, USDG]])("list scope, stale pairs %#", async (a, i, x, n, p = 0, id = SOFID) => {
    const row = (c = 0, k = id, pd = 5e6) => usdAsset(c, { Ethereum: leg(c, pd) }, k);
    const state = savedState(id, baseline("ink", 1, NOW + i * DAY), { ...baseline("ethereum", 9e8, NOW - a * DAY), ...x });
    expect((await guardChainDropouts({ assets: [row(0, "eurq-quantoz"), row(0, "xaut-tether"), row(1e6)], now: NOW, state,
      previousAssetsById: new Map(p ? [[id, row(p)]] : []) })).flagged).toBe(n);
    if (a === 8 && n === 1) {
      const bad = filled(row(1e6, id, 1e6), 0.49);
      const r1 = await runGuard(bad, { now: NOW, state: savedState(id, baseline("ink", 1, NOW), baseline("ethereum", 9e8, NOW - 8 * DAY)) });
      expect(r1).toMatchObject({ flagged: 0, quarantinedAssetIds: [], unavailableAssetIds: [id] });
      const next = row(2e6, id, 2e6);
      expect(await runGuard(next, { now: NOW + 900, state: r1.state })).toMatchObject({ flagged: 0, quarantinedAssetIds: [] });
      expect(currentSupply(next)).toBe(2e6);
    }
  });

  it.each([
    ["frxusd-frax", "hyperevm", 91_508_143.55, 91_465_070.06, 3_749_116.70, 29, 24, 43_073.49],
    ["frax-frax", "fraxtal", 75_952_535, 70_831_863, 10_926_256, 3, 3, null],
  ] as const)("keeps %s's reviewed omission of %s past expiry", async (id, ch, tot, eth, prev, bD, qD, hl) => {
    const entry = REVIEWED_CHAIN_SUPPLY_COLLAPSES.find((r) => r.assetId === id && r.chainId === ch)!;
    const { reviewedAt } = entry;
    const asset = usdAsset(tot, { Ethereum: { current: eth }, ...(hl == null ? {} : { "Hyperliquid L1": { current: hl } }) }, id);
    const res = await runGuard(asset, { now: reviewedAt + 400 * DAY, state: savedState(id, baseline(ch, prev, reviewedAt - bD * DAY, reviewedAt - qD * DAY)) });
    expect([currentSupply(asset), asset.supplyRestored, asset.chainCirculating![CHAIN_META[ch].name].current, res.quarantinedAssetIds]).toEqual([tot, undefined, null, []]);
    expect(firstChain(asset)?.reviewedExclusion).toMatchObject({
      reason: "reviewed-excluded", expiresAt: id === "frxusd-frax" ? Date.parse("2100-01-01T00:00:00Z") / 1000 : entry.excludeOmittedUntil,
    });
  });

  it("keeps low chart evidence quarantined and caches hourly", async () => {
    mocks.chart.mockResolvedValue(chartPoint(0, NOW));
    const first = await runGuard(usdg());
    expect(first.quarantinedAssetIds).toEqual([USDG]);
    expect(await runGuard(usdg(), { now: NOW + 900, state: first.state })).toMatchObject({ historyFetches: 0, flagged: 3 });
    expect(mocks.chart).toHaveBeenCalledTimes(3);
  });

  it("prioritizes deficits and caps sequential fresh chart attempts", async () => {
    const a = usdg();
    a.chainCirculating = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`Unknown ${i}`, leg(0, (i + 1) * 1e6)]));
    let inflight = 0, peak = 0;
    mocks.chart.mockImplementation(async () => { inflight++; peak = Math.max(peak, inflight); await Promise.resolve(); inflight--; return null; });
    expect(await runGuard(a)).toMatchObject({ flagged: 10, historyFetches: CHAIN_DROPOUT_POLICY.maxHistoryFetches });
    expect([peak, mocks.chart.mock.calls[0][0]]).toEqual([1, expect.stringContaining("Unknown%209")]);
  });

  it("bootstraps from prevDay and respects threshold boundaries", async () => {
    const a = usdg();
    a.chainCirculating = { "X Layer": leg(5e5, 1e6), Ink: leg(0, 999_999) };
    await runGuard(a);
    expect(a.supplyChainGuard?.chains).toHaveLength(1);
    expect(firstChain(a)).toMatchObject({ baselineSource: "list-prev-day", baselineUsd: 1e6 });
    expect(a.chainCirculating!.Ink.current).toBe(0);
  });

  it("ignores frozen, restored, reconciled and skipped assets", async () => {
    const assets = [{ ...usdg(), frozen: true }, { ...usdg(), supplyRestored: true }, { ...usdg(), supplySource: "coingecko-gap-fill" }];
    expect((await guardChainDropouts({ assets, now: NOW, state: emptyState() })).flagged).toBe(0);
    expect((await runGuard(usdg(), { skipAssetIds: new Set([USDG]) })).flagged).toBe(0);
    expect(mocks.chart).not.toHaveBeenCalled();
  });

  it("keeps dropout repair roster backed by RPC and unique contract", () => {
    const rpcs = buildChainRpcs("test-placeholder");
    for (const p of CHAIN_DROPOUT_ONCHAIN_ROSTER) {
      expect(CHAIN_META[p.chainId]).toBeDefined();
      expect(hasRegistryRpc(rpcs.get(p.chainId))).toBe(true);
      expect(ACTIVE_META_BY_ID.get(p.assetId)?.contracts?.filter((e) => e.chain === p.chainId)).toHaveLength(1);
    }
    expect(ChainDropoutStateSchema.parse(emptyState())).toEqual({ version: 1, pairs: {} } satisfies ChainDropoutState);
  });

  it("repairs SBC native Solana and Polygon stocks", async () => {
    const a: PeggedAsset = { id: "sbc-brale", name: "Brale SBC", symbol: "SBC", pegType: "peggedUSD",
      circulating: { peggedUSD: 2e6 }, chainCirculating: { Ethereum: leg(2e6), Polygon: leg(0) } };
    mocks.solana.mockResolvedValue(5_900_000n * 10n ** 9n);
    mocks.onchain.mockResolvedValue(355_000n * 10n ** 18n);
    const st = savedState(a.id, baseline("solana", 159e5, LATE_NOW - DAY), baseline("polygon", 18e5, LATE_NOW - DAY), baseline("ethereum", 2e6, LATE_NOW - DAY));
    expect(await runGuard(a, { now: LATE_NOW, state: st, chainRpcs: solanaRpcs })).toMatchObject({ repaired: 2, quarantinedAssetIds: [] });
    expect(mocks.solana.mock.calls[0]?.[0]).toBe("DBAzBUXaLj1qANCseUPZz4sp9F8d2sc78C4vKjhbTGMA");
    expect(mocks.onchain.mock.calls[0]?.slice(0, 2)).toEqual([expect.objectContaining({ chain: "polygon" }), "0xfdcc3dd6671eab0709a4c0f3f53de9a333d80798"]);
    expect(a).toMatchObject({
      circulating: { peggedUSD: 8_255_000 }, supplySource: "defillama-chain-repair",
      chainCirculating: { Solana: { current: 5_900_000 }, Polygon: { current: 355_000 } },
    });
    expect(mocks.chart).not.toHaveBeenCalled();
  });
});
