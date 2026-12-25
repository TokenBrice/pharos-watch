import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { pegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import { CHAIN_META, resolveChainId } from "@shared/types/chain-identity";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { isProviderBackfillFencedByNativeCutover } from "@shared/lib/onchain-supply-probe";
import { SUPPLY_PERIMETER_CHANGES } from "@shared/lib/supply-perimeter-changes";
import { aggregateChains } from "@shared/lib/chains/aggregator";
import { chainCirculatingForDisplay } from "@shared/lib/chains/circulating";
import { buildSupplyObservationProvenance, classifySupplyCoverage } from "@shared/lib/supply-provenance";
import { StablecoinListResponseSchema, SupplyChainGuardProvenanceSchema as GuardSchema, SupplyGapFillProvenanceSchema as GapSchema, type StablecoinDetailResponse } from "@shared/types/supply";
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
import type { PeggedAsset as Asset } from "../enrich-prices-shared";

const mocks = vi.hoisted(() => ({ chart: vi.fn(), onchain: vi.fn(), solana: vi.fn(), nativeAggregate: vi.fn(), stellar: vi.fn(), contractSupply: vi.fn(), header: vi.fn(), getCache: vi.fn(), setCache: vi.fn() }));
vi.mock(import("../../../lib/fetch-retry"), async (importOriginal) => ({ ...(await importOriginal()), fetchTextWithRetry: mocks.chart }));
vi.mock(import("../../reserve-adapters/onchain"), async (importOriginal) => ({ ...(await importOriginal()), fetchErc20TotalSupply: mocks.onchain }));
vi.mock(import("../../../lib/evm-rpc"), async (importOriginal) => ({
  ...(await importOriginal()), fetchEvmBlockNumber: async () => 100 + mocks.header.mock.calls.length, fetchEvmBlockHeader: mocks.header,
  fetchEvmUint256AtBlock: (chain, address, _data, _block, options) => mocks.onchain({ chain }, address, options?.stateBlockHash),
}));
vi.mock(import("../../../lib/chain-observation"), async (importOriginal) => ({ ...(await importOriginal()), fetchSolanaTokenSupply: mocks.solana }));
vi.mock(import("../supplemental-assets/stellar-supply"), async (importOriginal) => ({ ...(await importOriginal()), fetchStellarSupply: mocks.stellar, observeStellarSupply: async () => ({ rawSupply: await mocks.stellar(), observedAt: NOW - 9 }) }));
vi.mock(import("../../../lib/db-cache"), async (importOriginal) => ({ ...(await importOriginal()), getCache: mocks.getCache, setCacheIfNewer: mocks.setCache }));
vi.mock(import("../supplemental-assets/onchain-supply"), async (importOriginal) => ({
  ...(await importOriginal()), fetchCuratedAggregateOnChainMcap: mocks.nativeAggregate, fetchOnChainSupplyForContract: mocks.contractSupply,
}));

import {
  CHAIN_DROPOUT_ONCHAIN_ROSTER,
  CHAIN_DROPOUT_POLICY,
  ChainDropoutStateSchema,
  guardChainDropouts,
  hasChainDropoutBaseline,
  loadChainDropoutState,
  persistChainDropoutState,
  type ChainDropoutState as GuardState,
  type SupplyChainGuardResult as GuardResult,
} from "../chain-dropout-guard";
import { REVIEWED_CHAIN_SUPPLY_COLLAPSES } from "../chain-dropout-seed";
import { addReviewedMissingLegs, settleMissingLegProvenance } from "../missing-legs";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { fillMissingSupplyHistory } from "../phase-helpers";

const NOW = Date.parse("2026-10-09T06:00:00Z") / 1000;
const NO_DB = {} as D1Database;
const DAY = 86400;
const CARRY_EXPIRED = NOW + MAX_CARRY_AGE + 1;
const LATE_NOW = Date.parse("2026-11-10T00:00:00Z") / 1000;
const DROPOUT = "supply-chain-dropout";
const BUIDL_ID = "buidl-blackrock";
const HYPER_L1 = "Hyperliquid L1";
const NATIVE = "onchain-total-supply";
const REPAIR = "defillama-chain-repair";
const PARTIAL = "chains-unavailable";
const USDG = "usdg-paxos";
const SOFID = "sofid-sofi";
const xlayerContract = ACTIVE_META_BY_ID.get(USDG)!.contracts!.find((entry) => entry.chain === "xlayer")!;

const OUSD_AMOUNTS = { tempo: 250e6, ethereum: 150e6, base: 78e6, solana: 4e6 };

const XLAYER_SCALE = 10n ** BigInt(xlayerContract.decimals!);

const usd = (peggedUSD: number) => ({ peggedUSD });
const usdg: () => Asset = makeDropoutUsdg;
const usdAsset = (total: number, chainCirculating: Asset["chainCirculating"], id = USDG): Asset =>
  ({ ...usdg(), id, circulating: usd(total), chainCirculating });
const sofid = (Ethereum: { current: number } | null, total = 3e6 + (Ethereum?.current ?? 0)) =>
  usdAsset(total, { Base: leg(3e6), ...(Ethereum ? { Ethereum } : {}) }, SOFID);
const xusd = { id: "xusd-straitsx", name: "StraitsX XUSD", symbol: "XUSD", pegType: "peggedUSD", pegMechanism: "fiat-backed", supplySource: "defillama" } as const;

function mockXusdRead(mode: "fresh" | "confirmed" | "null" | "error" | "deadline" | "above-collapse") {
  mocks.solana.mockResolvedValue(mode === "null" ? null : BigInt(mode === "above-collapse" ? 8e6 : 50_505) * 10n ** 6n);
  if (mode === "error") mocks.solana.mockRejectedValue(new Error("rpc down"));
}

const mockXlayer = (amount: bigint) => mocks.onchain.mockResolvedValue(amount * XLAYER_SCALE);
const mockChart = (amount: number, at = NOW) => mocks.chart.mockResolvedValue(chartPoint(amount, at));

const xlayerRow = (asset: Asset) => asset.chainCirculating!["X Layer"];

function usdgXlayer(): Asset {
  const asset = usdg();
  asset.chainCirculating = { "X Layer": xlayerRow(asset) };
  return asset;
}

const persist = (result: GuardResult, now = NOW) => persistChainDropoutState(NO_DB, result, now);
const loadState = () => loadChainDropoutState(NO_DB);

function runGuard(asset: Asset, options: Partial<Omit<Parameters<typeof guardChainDropouts>[0], "assets">> = {}) {
  return guardChainDropouts({ assets: [asset], now: NOW, state: emptyState(), ...options });
}

const guardAt = (asset: Asset, now: number, state: GuardState) => runGuard(asset, { now, state });
const recoverFrom = (asset: Asset, now: number, previous: Asset) =>
  runGuard(asset, { now, stateReadFailed: true, ...fromPublication(previous) });
const normalize = (asset: Asset, now?: number) => normalizeStablecoinsPayload({ peggedAssets: [asset] }, now);
const publish = (asset: Asset) => StablecoinListResponseSchema.parse(normalize(asset)).peggedAssets[0];
const fromPublication = (asset?: Asset) => ({ previousAssetsById: new Map(asset ? [[asset.id, asset]] : []) });
const restoredGuard = (status: "quarantined" | "unavailable", quarantinedSince?: number) => ({
  supplyRestored: true, supplyChainGuard: { status, ...(quarantinedSince == null ? {} : { quarantinedSince }) },
});
const firstChain = (asset: Pick<Asset, "supplyChainGuard">) => asset.supplyChainGuard?.chains[0];
const guardChain = (asset: Asset, id: string) => asset.supplyChainGuard?.chains.find((chain) => chain.chainId === id);
const guardStatus = (asset: Asset) => asset.supplyChainGuard?.status;
const pairKey = (id: string, chain?: string) => JSON.stringify([id, chain]);
const xlayerKey = pairKey(USDG, "xlayer");
const solanaRpcs = buildChainRpcs("test-alchemy");
const filled = (asset: Asset, value = 0.000055) => Object.assign(asset, { priceListFillDefault: { value, upstreamSource: null } });
const emptyState = (): GuardState => ({ version: 1, pairs: {} });
const released = (baselineUsd: number, releasedAt: number) => ({ baselineUsd, quarantinedSince: null, releasedAt });
const nativeRead = (observedAt: number) => ({ resolution: NATIVE, observedAt, observedAtKind: "local-read" });

function heldBaseline(chain: string, usd: number, observedAt: number, since: number, heldTotalUsd: number | null) {
  return { ...baseline(chain, usd, observedAt, since), ambiguousSince: since, heldTotalUsd };
}

const expectNoRepair = (repair: ReturnType<typeof firstChain>) =>
  expect([repair?.repairedCurrentUsd, repair?.observedAtKind]).toEqual([undefined, undefined]);
const expectPair = (r: GuardResult, key: string, fields: object) => expect(r.state.pairs[key]).toMatchObject(fields);
const expectStatus = (asset: Asset, status: ReturnType<typeof guardStatus>) => expect(guardStatus(asset)).toBe(status);
const expectHeld = (r: GuardResult, id: string) => expect(r).toMatchObject({ repaired: 0, quarantinedAssetIds: [id] });
const expectNoHistory = (asset: Asset) =>
  expect([prevDaySupply(asset), prevWeekSupply(asset), prevMonthSupply(asset)]).toEqual([null, null, null]);
const expectNoRestore = (asset: Pick<Asset, "supplyRestored">) => expect(asset.supplyRestored).toBeUndefined();
const expectNoSupply = (asset: Asset) => expect(currentSupply(asset)).toBeNull();
const expectSupply = (asset: Asset, usd: number | null) => expect(currentSupply(asset)).toBe(usd);
const expectRestored = (asset: Asset, ...args: Parameters<typeof restoredGuard>) => expect(asset).toMatchObject(restoredGuard(...args));
const expectQuarantine = (result: GuardResult, ids: string[]) => expect(result.quarantinedAssetIds).toEqual(ids);
const expectUnavailable = (result: GuardResult, ids: string[]) => expect(result.unavailableAssetIds).toEqual(ids);
const expectGuard = (asset: Pick<Asset, "supplyChainGuard">, fields: object) => expect(asset.supplyChainGuard).toMatchObject(fields);
const expectNoGuard = (asset: Asset) => expect(asset.supplyChainGuard).toBeUndefined();
const expectMissingLeg = (asset: Asset, label: string) => expect(asset.chainCirculating![label].current).toBeNull();

function expectNativeRepair(result: GuardResult, counts: { flagged?: number } = {}) {
  expect(result).toMatchObject({ ...counts, repaired: 1, historyFetches: 0, quarantinedAssetIds: [], unavailableAssetIds: [] });
}

function expectXusdRepair(asset: Asset, pair: GuardState["pairs"][string], now: number, listCurrentUsd: number | null) {
  expect(asset).toMatchObject({ chainCirculating: { Solana: { current: 50_505 } }, supplyObservedAt: now - 900,
    supplyChainGuard: { status: "repaired", chains: [{ chainId: "solana", listCurrentUsd, repairedCurrentUsd: 50_505,
      ...nativeRead(now) }] } });
  expectNoRestore(asset);
  expect(pair).toMatchObject({ ...released(50_505, now), baselineObservedAt: now });
}

function expectFillWithheld(asset: Asset, result: GuardResult, hasEthereum = true) {
  expectUnavailable(result, [asset.id]);
  expectNoSupply(asset);
  expect(asset).toMatchObject({ supplyUnavailableReason: DROPOUT,
    chainCirculating: { Base: { current: null }, ...(hasEthereum ? { Ethereum: { current: null } } : {}) } });
  expectNoRestore(asset);
  expect(asset.supplyObservedAt).toBeUndefined();
}

function savedState(assetId: string, ...pairs: Omit<GuardState["pairs"][string], "assetId" | "baselineSource">[]): GuardState {
  return { version: 1, pairs: Object.fromEntries(pairs.map((pair) => [pairKey(assetId, pair.chainId), {
    ...pair, assetId, baselineSource: "state" as const,
  }])) };
}

const bridgeState = () => savedState(USDG, baseline("xlayer", 100e6, LATE_NOW - 900), baseline("ethereum", 20e6, LATE_NOW - 900));

async function persistForReload(result: GuardResult) {
  await persist(result);
  const saved = ChainDropoutStateSchema.parse(JSON.parse(mocks.setCache.mock.calls[0][2]));
  mocks.getCache.mockResolvedValue({ value: JSON.stringify(saved), updatedAt: NOW });
  return saved;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
  for (const read of [mocks.onchain, mocks.solana, mocks.chart, mocks.stellar, mocks.nativeAggregate, mocks.getCache]) read.mockResolvedValue(null);
  mocks.setCache.mockResolvedValue({ written: true, skippedBecauseNewer: false });
  mocks.header.mockImplementation(async (_chain, number) => ({ number, hash: `0x${number}`, timestamp: NOW - 30 }));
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
    if (mode === "chart") mockChart(4e6);
    if (mode === "low-chart") mockChart(100);
    const rosterLen = CHAIN_DROPOUT_ONCHAIN_ROSTER.length;
    CHAIN_DROPOUT_ONCHAIN_ROSTER.push(...Object.keys(amounts).map((chainId) => ({ assetId: asset.id, chainId })));
    try {
      const result = await runGuard(asset, { state, chainRpcs: solanaRpcs });
      const partial = mode === "small" || mode === "low-chart";
      expectSupply(asset, carry ? 528e6 : partial ? 478e6 : null);
      expectUnavailable(result, partial || carry ? [] : [asset.id]);
      if (carry) {
        expect(result.repaired).toBe(3);
        expectStatus(asset, "quarantined");
      }
      if (partial) expect(asset).toMatchObject({ supplyObservedAt: NOW,
        supplyChainGuard: { status: PARTIAL, partialCoverage: true, quarantinedSince: since },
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
    if (!carried) mockChart(baselineUsd);
    const state = savedState(id, ...labels.map((label) => baseline(resolveChainId(label)!, baselineUsd, NOW - DAY)));
    const result = await runGuard(asset, { state, chainRpcs: solanaRpcs });
    expectSupply(asset, carried ? baselineUsd : admitted ? nativeUsd : null);
    expectUnavailable(result, admitted || carried ? [] : [id]);
    expect(asset.supplyRestored).toBe(carried ? true : undefined);
    if (admitted) expectStatus(asset, "repaired");
    expectNoHistory(asset);
    expect(Object.values(asset.chainCirculating!).map((row) => row.current)).toEqual(labels.map(() => admitted ? nativeUsd : null));
    const published = publish(asset);
    expect(published).toMatchObject({ circulating: asset.circulating });
    expect(published.supplyUnavailableReason).toBe(admitted || carried ? undefined : DROPOUT);
    if (carried) {
      await guardAt(incoming, CARRY_EXPIRED, result.state);
      expect(incoming).toMatchObject({ circulating: {}, supplyUnavailableReason: DROPOUT, supplyChainGuard: { status: "unavailable", quarantinedSince: NOW } });
    }
  });

  it.each(["fresh", "unavailable", "missing-leg", "stale", "future", "nonconserving"])("admits only a complete fresh USDon census (%s), retaining its actual read clock", async (mode) => {
    vi.spyOn(Date, "now").mockReturnValue((NOW + 120) * 1000);
    const nativeObservedAt = NOW + 60;
    const asset: Asset = {
      ...usdg(), id: "usdon-ondo", symbol: "USDon", name: "USDon", circulating: usd(65e6),
      chains: ["Ethereum", "BSC"],
      chainCirculating: { Ethereum: { current: 35e6 }, BSC: { current: 30e6 } },
    };
    const state = savedState(asset.id, heldBaseline("solana", 8_925_000, NOW - 8 * DAY, NOW - 8 * DAY, null));
    if (mode === "fresh") filled(asset);
    const chainCirculating: Record<string, { current: number; chainId: string }> = {
      Ethereum: { current: 35e6, chainId: "ethereum" }, BSC: { current: 30e6, chainId: "bsc" },
      Solana: { current: 13e6, chainId: "solana" },
    };
    if (mode === "missing-leg") delete chainCirculating.Ethereum;
    mocks.nativeAggregate.mockResolvedValue(mode === "unavailable" ? null : {
      mcap: mode === "nonconserving" ? 100e6 : 78e6, supplySource: NATIVE,
      observedAt: mode === "stale" ? NOW + 120 - 1801 : mode === "future" ? NOW + 120 + 61 : nativeObservedAt,
      chainCirculating,
    });
    const result = await guardAt(asset, NOW, state);
    expect(mocks.nativeAggregate).toHaveBeenCalledTimes(1);
    expect(mocks.nativeAggregate.mock.calls[0][0].id).toBe(asset.id);
    expect(mocks.nativeAggregate.mock.calls[0][1]).toBe(1);
    if (mode !== "fresh") {
      expect(result).toMatchObject({ repaired: 0, unavailableAssetIds: [asset.id] });
      expectRestored(asset, "unavailable");
      expectNoSupply(asset);
      return;
    }
    expectNativeRepair(result, { flagged: 1 });
    expect(asset).toMatchObject({
      circulating: usd(78e6), supplySource: NATIVE, supplyObservedAt: nativeObservedAt,
      chainCirculating: { Solana: { current: 13e6 } },
      supplyChainGuard: { status: "repaired", chains: [nativeRead(nativeObservedAt)] },
    });
    expectNoRestore(asset);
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
    const state = savedState(asset.id, heldBaseline("ethereum", 150e6, NOW - DAY, NOW - DAY, 479e6));
    const chainCirculating = Object.fromEntries(Object.entries(amounts).filter(([chain]) => !missing || chain !== "solana")
      .map(([chainId, current]) => [CHAIN_META[chainId].name, { chainId, current }]));
    mocks.nativeAggregate.mockResolvedValue({ mcap: Object.values(chainCirculating).reduce((sum, row) => sum + row.current, 0),
      supplySource: NATIVE, observedAt: NOW, chainCirculating });
    const result = await guardAt(asset, NOW, state);
    expect(asset.supplyRestored).toBe(missing ? true : undefined);
    expectSupply(asset, missing ? 479e6 : 482e6);
    expect(result.state.pairs[pairKey(asset.id, "ethereum")].ambiguousSince).toBe(missing ? NOW - DAY : undefined);
    if (!missing) expect(asset.chainCirculating![CHAIN_META.solana.name].current).toBe(4e6);
  });

  it.each([false, true])("repairs USDG from fresh chart and native observations (mixed: %s)", async (mixed) => {
    const asset = usdg();
    const values: Record<string, number> = { "X Layer": 1_428_126_998.38, Ink: 63_474_779.8, [HYPER_L1]: 1_209_462.75 };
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
    expect(asset).toMatchObject({ supplySource: REPAIR, supplyObservedAt: chartAt, supplyChainGuard: { status: "repaired", reason: DROPOUT } });
    for (const chain of asset.supplyChainGuard!.chains) {
      expect(chain).toMatchObject(mixed && chain.chainId === "xlayer"
        ? nativeRead(NOW)
        : { resolution: "defillama-chain-history", observedAt: chartAt, observedAtKind: "upstream" });
    }
    expectNoRestore(asset);
    expect(asset.circulatingPrevDay).toEqual(usd(3_134_000_000));
    expect(xlayerRow(asset).circulatingPrevDay).toBe(1_427_900_000);
    if (!mixed) expect(mocks.chart.mock.calls[0][0]).toContain("stablecoincharts/X%20Layer?stablecoin=286");
    expect(publish(asset).supplyChainGuard).toEqual(asset.supplyChainGuard);
  });

  it("parses legacy guard provenance without observedAtKind and pre-lapse seed baselines", () => {
    const legacy = {
      reason: DROPOUT, status: "repaired",
      chains: [{
        chainId: "xlayer", chainLabel: "X Layer", listCurrentUsd: 0,
        baselineUsd: 1_427_900_000, baselineObservedAt: NOW - DAY, baselineSource: "state",
        resolution: NATIVE, repairedCurrentUsd: 1_409_030_000, observedAt: NOW,
      }],
    };
    expect(GuardSchema.parse(legacy)).toEqual(legacy);
    expect(ChainDropoutStateSchema.safeParse({ version: 1, pairs: {
      [xlayerKey]: { assetId: USDG, ...baseline("xlayer", 1_427_900_000, NOW - DAY), baselineSource: "seed" },
    } }).success).toBe(true);
    expect(GuardSchema.safeParse({
      ...legacy, chains: [{ ...legacy.chains[0], observedAtKind: "fetch-time" }],
    }).success).toBe(false);
  });

  it("keeps gap-fill provenance additive and validates nonempty withheld historical buckets", () => {
    const legacy = gapFill("xlayer", 100e6, 110e6, NOW, 1.2);
    expect(GapSchema.parse(legacy)).toEqual(legacy);
    const withheld = { ...legacy, withheldHistoricalBuckets: ["day", "week", "month"] };
    expect(GapSchema.parse(withheld)).toEqual(withheld);
    expect(GapSchema.safeParse({ ...legacy, withheldHistoricalBuckets: [] }).success).toBe(false);
    expect(GapSchema.safeParse({ ...legacy, withheldHistoricalBuckets: ["year"] }).success).toBe(false);
  });

  it("freezes vetted baseline across multi-day zeros, expires carry without releasing, then releases only on recovery", async () => {
    const aged = () => {
      const asset = usdg();
      for (const label of ["X Layer", "Ink", HYPER_L1]) asset.chainCirculating![label].circulatingPrevDay = 0;
      return asset;
    };
    const day1 = usdg();
    const first = await runGuard(day1);
    expectRestored(day1, "quarantined", NOW);
    expect(xlayerRow(day1).current).toBeNull();
    expectSupply(day1, 1_645_300_000 + 1_427_900_000 + 63_600_000 + 1_200_000);
    await persistForReload(first);
    const loaded = await loadState();
    const day2 = aged();
    const second = await runGuard(day2, { now: NOW + DAY, ...loaded });
    expect(second.flagged).toBe(3);
    expect(firstChain(day2)).toMatchObject({ baselineSource: "state", baselineUsd: 1_427_900_000, baselineObservedAt: NOW - DAY });
    expect(day2.supplyChainGuard?.quarantinedSince).toBe(NOW);
    const day8 = aged();
    const eighth = await guardAt(day8, CARRY_EXPIRED, second.state);
    expect(eighth).toMatchObject({ flagged: 3, quarantinedAssetIds: [USDG], unavailableAssetIds: [USDG] });
    expect(day8).toMatchObject({ circulating: {}, ...restoredGuard("unavailable", NOW) });
    expectNoSupply(day8);
    const recovered = usdg();
    xlayerRow(recovered).current = 1_400_000_000;
    recovered.chainCirculating!.Ink.current = 64e6;
    recovered.chainCirculating![HYPER_L1].current = 1_300_000;
    recovered.circulating = usd(3_110_600_000);
    const recovery = await guardAt(recovered, NOW + 9 * DAY, eighth.state);
    expect(recovery.flagged).toBe(0);
    expectNoRestore(recovered);
    expectNoGuard(recovered);
    expectPair(recovery, xlayerKey, { baselineUsd: 1_400_000_000, baselineObservedAt: NOW + 9 * DAY, quarantinedSince: null });
  });

  it("withholds the list's partial history when a carried total replaces the provider aggregate", async () => {
    const asset: Asset = {
      ...usdg(), id: BUIDL_ID, name: "BlackRock USD Institutional Digital Liquidity Fund", symbol: "BUIDL",
      circulating: usd(2_007_537_545.52),
      circulatingPrevDay: usd(2_007_537_545.52),
      circulatingPrevWeek: usd(1_998_000_000),
      circulatingPrevMonth: usd(1_989_000_000),
      chains: ["Ethereum"],
      chainCirculating: { Ethereum: leg(2_007_537_545.52) },
    };
    const state = savedState(BUIDL_ID, baseline("solana", 107_427_733.81, NOW - DAY));

    const result = await guardAt(asset, NOW, state);

    expectQuarantine(result, [BUIDL_ID]);
    expectRestored(asset, "quarantined");
    expect(currentSupply(asset)).toBeCloseTo(2_114_965_279.33, 2);
    expectNoHistory(asset);
  });

  it.each([
    [BUIDL_ID, 107_427_733.81, false], [BUIDL_ID, 107_427_733.81, true],
    ["fxusd-f-x-protocol", 5_245_864.66, true],
  ] as const)("preserves %s carry/display before review, then excludes its omitted Tempo leg (%s, %s)", async (id, tempoBaselineUsd, ambiguous) => {
    const rows: Record<string, number> = id === BUIDL_ID
      ? { Ethereum: 401_541_068.11, Solana: 812_650_279.58, Avalanche: 793_346_197.83 } : { Ethereum: 70_096_078.49 };
    const observedTotal = Object.values(rows).reduce((sum, value) => sum + value, 0);
    const asset: Asset = {
      ...usdAsset(observedTotal, Object.fromEntries(Object.entries(rows).map(([label, current]) => [label, leg(current)])), id),
      chains: Object.keys(rows),
    };
    const incoming = structuredClone(asset);
    const key = pairKey(id, "tempo");
    const state = savedState(id, { ...baseline("tempo", tempoBaselineUsd, NOW - DAY, NOW - DAY), ...(ambiguous ? { ambiguousSince: NOW - DAY, heldTotalUsd: observedTotal + tempoBaselineUsd } : {}) });

    await guardAt(asset, NOW, state);

    const published = publish(asset);
    const headline = currentSupply(published)!;
    expect(headline).toBeCloseTo(observedTotal + tempoBaselineUsd, 2);
    expectGuard(published, { status: "quarantined", chains: [{ chainId: "tempo", resolution: "carried-baseline" }] });
    expect(published.chainCirculating.Tempo.current).toBeNull();
    const view = aggregateChains({ peggedAssets: [published], safetyScores: {}, pegRates: {}, updatedAt: NOW });
    expect(view.supplyCoverage?.chainIdsWithUnavailableObservations).toEqual(["tempo"]);
    const display = chainCirculatingForDisplay(published)!;
    expect(display.Tempo.current).toBe(tempoBaselineUsd);
    expect(Object.values(display).reduce((sum, row) => sum + row.current!, 0)).toBeCloseTo(headline, 2);
    const { reviewedAt } = REVIEWED_CHAIN_SUPPLY_COLLAPSES.find((r) => r.assetId === id && r.chainId === "tempo")!;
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
      [reviewedAt, beforeReview, tempoBaselineUsd / 10, id === BUIDL_ID ? observedTotal + tempoBaselineUsd / 10 : headline],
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
      const result = await guardAt(next, now, saved);
      if (expected == null) expectNoSupply(next);
      else expect(currentSupply(next)).toBeCloseTo(expected, 2);
      const retryOptions = { now: now + 900, ...fromPublication(next) };
      if (other) {
        const recovered = structuredClone(incoming);
        const retry = await runGuard(recovered, retryOptions);
        expect(retry.state.pairs[key].quarantinedSince).toBe(incident);
        expect(guardChain(recovered, "tempo")?.reviewedExclusion).toBeDefined();
      }
      if (expected !== observedTotal) continue;
      expect(result).toMatchObject({ quarantinedAssetIds: [], unavailableAssetIds: [], historyFetches: 0 });
      const released = publish(next);
      expectNoRestore(released);
      expect(classifySupplyCoverage(buildSupplyObservationProvenance(released))).toBe("partial");
      expectGuard(released, { status: PARTIAL, partialCoverage: true, quarantinedSince: incident,
        chains: [{ resolution: "unavailable", reviewedExclusion: { reason: "reviewed-excluded", reviewedAt, expiresAt, quarantinedSince: incident } }] });
      vi.mocked(Date.now).mockReturnValue(now * 1000);
      const detail = await overlayCanonicalDetail(NO_DB, id, new Response("{}"), {
        kind: "ok", updatedAt: now, payload: { peggedAssets: [released] },
      });
      // A state-clocked preferred plan (BUIDL) never displays a provider row.
      expect(await detail.json()).toMatchObject(id === BUIDL_ID ? { currentCirculatingUSD: {} }
        : { currentCirculatingUSD: released.circulating, currentSupplyExcludedChains: ["Tempo"] });
      const recovered = structuredClone(incoming);
      const retry = await runGuard(recovered, retryOptions);
      expectSupply(recovered, observedTotal);
      expectPair(retry, key, { baselineUsd: tempoBaselineUsd, quarantinedSince: incident });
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
    const asset: Asset = {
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

    const result = await runGuard(asset, { now, state, fxFallbackRates: { peggedEUR: 1.12 } });
    if (peg === "peggedEUR") expect(mocks.nativeAggregate).toHaveBeenCalledWith(
      expect.objectContaining({ id }), 1.12, expect.any(Map), undefined);

    expectQuarantine(result, [id]);
    expectRestored(asset, "quarantined");
    expectSupply(asset, 1e9);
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
    const first = await guardAt(initial, NOW, state);
    expectSupply(initial, 100e6);
    const omitted = () => usdAsset(emptyMap ? 0 : 20e6, emptyMap ? {} : { Ethereum: leg(20e6) }, "usdc-circle");
    const next = omitted();
    const second = await guardAt(next, NOW + 900, first.state);
    expect(second.flagged).toBe(emptyMap ? 2 : 1);
    expectSupply(next, 100e6);
    expectMissingLeg(next, "Sonic");
    expectRestored(next, "quarantined", NOW);
    expect(guardChain(next, "sonic")).toMatchObject({
      listCurrentUsd: null, baselineUsd: 80e6, baselineObservedAt: NOW - DAY,
    });

    const recovered = omitted();
    await recoverFrom(recovered, NOW + 1800, next);
    expectSupply(recovered, 100e6);
    expect(recovered.supplyChainGuard?.quarantinedSince).toBe(NOW);
    expectMissingLeg(recovered, "Sonic");

    const expired = omitted();
    const expiry = await guardAt(expired, CARRY_EXPIRED, second.state);
    expectNoSupply(expired);
    expectUnavailable(expiry, ["usdc-circle"]);
    expectRestored(expired, "unavailable", NOW);
  });

  describe("minority-share quarantine past the carry ceiling", () => {
    const ethereumOnly = (now: number): Asset =>
      ({ ...usdAsset(95e6, { Ethereum: leg(95e6) }), supplyObservedAt: now - 600, chains: ["Ethereum"] });
    const hyperevmKey = pairKey(USDG, "hyperevm");
    // frxUSD-shaped: a persisted ambiguous hold on an omitted chain with no recovered observation.
    function setup(baselineUsd: number, quarantinedAgoSec: number) {
      const now = LATE_NOW;
      const quarantinedSince = now - quarantinedAgoSec;
      const state = savedState(USDG, heldBaseline("hyperevm", baselineUsd, quarantinedSince - 5 * DAY, quarantinedSince, 95e6 + baselineUsd));
      const asset = ethereumOnly(now);
      return { now, quarantinedSince, state, asset };
    }

    it.each([-1, 1])("publishes partial coverage on either side of carry expiry (offset: %s)", async (offset) => {
      // 5% of the vetted whole-asset total: the inclusive share bound.
      const { now, quarantinedSince, state, asset } = setup(5e6, MAX_CARRY_AGE + offset);
      const result = await guardAt(asset, now, state);
      expectSupply(asset, 95e6);
      expectNoRestore(asset);
      expect(asset.supplyObservedAt).toBe(now - 600);
      expectMissingLeg(asset, "HyperEVM");
      expect(GuardSchema.parse(asset.supplyChainGuard)).toMatchObject({
        status: PARTIAL, partialCoverage: true, quarantinedSince,
        chains: [{ chainId: "hyperevm", listCurrentUsd: null, baselineUsd: 5e6, resolution: "unavailable" }],
      });
      expect(result).toMatchObject({ quarantinedAssetIds: [USDG], unavailableAssetIds: [] });
      expectPair(result, hyperevmKey, { quarantinedSince, baselineUsd: 5e6 });

      const next = setup(5e6, 0).asset;
      const recovered = await recoverFrom(next, now + 900, asset);
      expectGuard(next, { status: PARTIAL, partialCoverage: true, quarantinedSince });
      expectPair(recovered, hyperevmKey, { quarantinedSince, baselineUsd: 5e6 });
    });

    it.each([-1, 1])("carries larger deficits only within the carry ceiling (offset: %s)", async (offset) => {
      const { now, quarantinedSince, state, asset } = setup(5_100_000, MAX_CARRY_AGE + offset);
      const result = await guardAt(asset, now, state);
      expectSupply(asset, offset < 0 ? 100_100_000 : null);
      expect(asset).toMatchObject({
        supplyRestored: true, supplyObservedAt: quarantinedSince - 5 * DAY,
        supplyChainGuard: { status: offset < 0 ? "quarantined" : "unavailable" },
      });
      expect(asset.supplyChainGuard).not.toHaveProperty("partialCoverage");
      expectUnavailable(result, offset < 0 ? [] : [USDG]);
    });

    it("never synthesizes a clock when the provider row carries none", async () => {
      const { now, state, asset } = setup(5e6, MAX_CARRY_AGE + 1);
      delete asset.supplyObservedAt;
      await guardAt(asset, now, state);
      expect(asset.supplyObservedAt).toBeUndefined();
      expectGuard(asset, { status: PARTIAL, partialCoverage: true });
    });

    it("leaves full coverage unchanged", async () => {
      const asset = ethereumOnly(NOW);
      await runGuard(asset);
      expectNoGuard(asset);
      expect(asset.supplyObservedAt).toBe(NOW - 600);
      expectNoRestore(asset);
      expectSupply(asset, 95e6);
    });

    it.each([false, true])("withholds unclocked carry without borrowing another baseline clock (clocked sibling: %s)", async (sibling) => {
      const { now, quarantinedSince, state, asset } = setup(5_100_000, 900);
      const clocked = Object.values(state.pairs)[0]!;
      if (sibling) state.pairs[pairKey(USDG, "sonic")] = {
        assetId: USDG, ...baseline("sonic", 5e6, 0, quarantinedSince), baselineSource: "state",
      };
      else clocked.baselineObservedAt = 0;
      const result = await guardAt(asset, now, state);
      expectNoSupply(asset);
      expect(asset.supplyObservedAt).toBeUndefined();
      expectGuard(asset, { status: "unavailable" });
      expectUnavailable(result, [USDG]);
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
    expectQuarantine(result, synthetic ? [] : [previous.id]);
    expectSupply(next, synthetic ? current : current + gap);
    expect(result.state.pairs[key]?.baselineUsd).toBe(synthetic ? undefined : gap);
    expectStatus(next, synthetic ? undefined : "quarantined");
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
    const kept = await guardAt(omitted, later, learned.state);
    expect([kept.state.pairs[key]?.baselineUsd, omitted.supplyChainGuard?.status, currentSupply(omitted)])
      .toEqual([near, "quarantined", current + near]);
  });

  it("recovers omitted material identities from the previous accepted publication even without a saved pair", async () => {
    const Ethereum = { current: 20e6 };
    const usdc = (total: number, chains: Asset["chainCirculating"]) =>
      ({ ...usdAsset(total, chains, "usdc-circle"), supplyObservedAt: NOW - 900 });
    const previous = usdc(100e6, { Ethereum, Sonic: { current: 80e6 } });
    const next = usdc(20e6, { Ethereum: { ...Ethereum } });
    const result = await runGuard(next, fromPublication(previous));
    expect(result.flagged).toBe(1);
    expectSupply(next, 100e6);
    expectMissingLeg(next, "Sonic");
    expect(next.supplyRestored).toBe(true);
    // A label pair whose chain is since registered never shadows that chain's row (USDC Elysium).
    const pair = { ...baseline("elysium", 7e6, NOW, NOW), assetId: next.id, baselineSource: "state" as const };
    // Restored assets skip observation. A lone label must retain its baseline under the registered key.
    const migrated = await runGuard(next, { state: { version: 1, pairs: {
      [pairKey(next.id, "label:Elysium")]: { ...pair, chainId: undefined },
    } } });
    expect(migrated.state.pairs).toEqual({ [pairKey(next.id, "elysium")]: pair });
    const pairs = { [pairKey(next.id, "elysium")]: pair, [pairKey(next.id, "label:Elysium")]: { ...pair, chainId: undefined } };
    const elysium = usdc(6e6, { Elysium: leg(6e6) }), rekeyed = await runGuard(elysium, { state: { version: 1, pairs } });
    expect([rekeyed.flagged, elysium.chainCirculating!.Elysium.current, Object.keys(rekeyed.state.pairs)]).toEqual([0, 6e6, [pairKey(next.id, "elysium")]]);
  });

  it("publishes a native-confirmed positive amount over the list zero", async () => {
    mockXlayer(40_000_000n);
    const asset = usdgXlayer();
    asset.supplyObservedAt = NOW - 900;
    const before = currentSupply(asset)!;
    const result = await runGuard(asset);
    expect(xlayerRow(asset).current).toBe(40e6);
    expect(guardChain(asset, "xlayer"))
      .toMatchObject({ ...nativeRead(NOW), listCurrentUsd: 0, repairedCurrentUsd: 40e6 });
    const xlayer = result.state.pairs[xlayerKey];
    expect(xlayer).toMatchObject(released(40e6, NOW));
    expectStatus(asset, "repaired");
    expectNoRestore(asset);
    expect(asset.supplySource).toBe(REPAIR);
    expect(asset.supplyObservedAt).toBe(NOW - 900);
    expectSupply(asset, before + 40e6);
  });

  it.each([
    [null, "fresh"], [10_000, "fresh"], [50_505, "fresh"], [null, "null"], [null, "error"], [null, "deadline"],
  ] as const)("publishes native XUSD once only after a successful read (list: %s, read: %s)", async (listCurrent, mode) => {
    const now = Date.parse("2026-10-29T10:50:19Z") / 1000;
    const firstFlaggedAt = Date.parse("2026-10-23T11:46:56Z") / 1000;
    const key = pairKey(xusd.id, "solana");
    const state = savedState(xusd.id, baseline("solana", 12_052_667, firstFlaggedAt - 900, firstFlaggedAt));
    const asset: Asset = {
      ...xusd,
      circulating: usd(46e6 + (listCurrent ?? 0)), supplyObservedAt: now - 900,
      chains: ["Ethereum", ...(listCurrent == null ? [] : ["Solana"])],
      chainCirculating: {
        Ethereum: leg(46e6),
        ...(listCurrent == null ? {} : { Solana: { current: listCurrent } }),
      },
    };
    mockXusdRead(mode);
    if (mode === "deadline") vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("guard deadline", "TimeoutError")));
    const signal = new AbortController().signal;
    const result = await runGuard(asset, { now, state, signal, chainRpcs: solanaRpcs });
    expect(mocks.solana).toHaveBeenCalledTimes(1);
    expect(mocks.solana).toHaveBeenCalledWith("4UbvZiomFvXDnZSz6vdHiDNiHozH2ykTEqjhhbVHiv9z", expect.any(AbortSignal), undefined, expect.any(String), undefined);
    expect(mocks.onchain).not.toHaveBeenCalled();
    const pair = result.state.pairs[key];
    if (mode !== "fresh") {
      if (mode === "deadline") expect(AbortSignal.timeout).toHaveBeenCalledWith(CHAIN_DROPOUT_POLICY.solanaReadTimeoutMs);
      expectHeld(result, xusd.id);
      expect(asset).toMatchObject({ supplyRestored: true, chainCirculating: { Solana: { current: null } },
        supplyChainGuard: { status: "quarantined", quarantinedSince: firstFlaggedAt, chains: [{ listCurrentUsd: null, resolution: "carried-baseline" }] } });
      expect(asset.supplyChainGuard!.chains[0].observedAtKind).toBeUndefined();
      expect(pair).toMatchObject({ baselineUsd: 12_052_667, quarantinedSince: firstFlaggedAt });
      expect(pair.releasedAt).toBeUndefined();
      return;
    }
    expectNativeRepair(result, { flagged: 1 });
    expect(asset).toMatchObject({ circulating: usd(46_050_505), supplySource: REPAIR });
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
    const asset: Asset = {
      ...xusd,
      circulating: usd(34_130_563), supplyObservedAt: now - 900, chains: ["BSC", "Ethereum"],
      chainCirculating: { BSC: { current: bsc }, Ethereum: { current: ethereum } },
    };
    const state = savedState(xusd.id, { ...baseline("solana", baselineUsd, baselineObservedAt, source === "failed-write" ? null : firstFlaggedAt),
      ...(source === "state" ? { ambiguousSince: firstFlaggedAt, heldTotalUsd } : {}) },
    baseline("bsc", bsc - gain, now - 900), baseline("ethereum", ethereum, now - 900));
    const previous: Asset = { ...structuredClone(asset), circulating: usd(heldTotalUsd), supplyRestored: true,
      supplyChainGuard: { reason: DROPOUT, status: "quarantined", quarantinedSince: firstFlaggedAt, concurrentGainUsd: 0,
        chains: [{ chainId: "solana", chainLabel: "Solana", listCurrentUsd: null, baselineUsd,
          baselineObservedAt, baselineSource: "state", resolution: "carried-baseline" }] } };
    mockXusdRead(read);
    const stateReadFailed = source === "publication";
    const result = await runGuard(asset, { now, chainRpcs: solanaRpcs, stateReadFailed,
      state: stateReadFailed ? emptyState() : state,
      ...fromPublication(stateReadFailed || source === "failed-write" ? previous : undefined) });
    const pair = result.state.pairs[pairKey(xusd.id, "solana")];
    if (read === "confirmed") {
      expectNativeRepair(result);
      expect(currentSupply(asset)).toBeCloseTo(34_181_068, 2);
      expectXusdRepair(asset, pair, now, null);
      expect(asset.supplyChainGuard!.concurrentGainUsd).toBeUndefined();
      expect([pair.ambiguousSince, pair.heldTotalUsd]).toEqual([undefined, undefined]);
    } else {
      expectHeld(result, xusd.id);
      expectSupply(asset, heldTotalUsd);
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
    expectNoRestore(first);
    const saved = await persistForReload(confirmed);
    expect(Object.values(saved.pairs)).toEqual([expect.objectContaining({ chainId: "xlayer", baselineUsd: 0, releasedAt: NOW })]);

    const loaded = await loadState();
    mocks.onchain.mockRejectedValue(new Error("rpc down"));
    mocks.chart.mockResolvedValue({ response: { ok: false, status: 503 }, body: "" });
    const next = usdgXlayer();
    const later = await runGuard(next, { now: NOW + 3600, ...loaded });
    expect(later.flagged).toBe(0);
    expect(xlayerRow(next).current).toBe(0);
    expectNoRestore(next);
    expectNoGuard(next);
    expectSupply(next, currentSupply(usdg()));

    mocks.getCache.mockRejectedValue(new Error("D1 unavailable"));
    const unreadable = await loadState();
    expect(unreadable.stateReadFailed).toBe(true);
    const afterFailure = usdgXlayer();
    expectNoGuard(next);
    const recovered = await runGuard(afterFailure, { now: NOW + 7200, ...unreadable, ...fromPublication(next) });
    expect(recovered.flagged).toBe(0);
    expect(xlayerRow(afterFailure).current).toBe(0);
    expectNoRestore(afterFailure);
    expectNoGuard(afterFailure);
  });

  it.each([
    ["native zero", 0, 0, 25e6],
    ["native below list", 30e6, 10e6, 35e6],
  ])("keeps a %s confirmation despite a concurrent healthy-chain gain", async (_case, listUsd, nativeUsd, expectedTotal) => {
    const now = LATE_NOW;
    mockXlayer(BigInt(nativeUsd));
    const state = bridgeState();
    const asset = usdAsset(25e6 + listUsd, { Ethereum: leg(25e6, 20e6), "X Layer": leg(listUsd, 100e6) });
    const result = await guardAt(asset, now, state);
    expectSupply(asset, expectedTotal);
    expect(xlayerRow(asset).current).toBe(nativeUsd);
    expectNoRestore(asset);
    expectGuard(asset, { status: "repaired", chains: [{ resolution: NATIVE, repairedCurrentUsd: nativeUsd }] });
    expectPair(result, xlayerKey, released(nativeUsd, now));
  });

  it("withholds an ambiguous total when a chain lacks a reference and current", async () => {
    const now = LATE_NOW;
    const state = bridgeState();
    const asset = usdAsset(25e6, { Ethereum: leg(25e6, 20e6), "X Layer": leg(0, 100e6), Ink: { current: null } });
    const result = await guardAt(asset, now, state);
    expect(asset.circulating).toEqual({});
    expectRestored(asset, "unavailable");
    expectUnavailable(result, [USDG]);
    expectPair(result, xlayerKey, { heldTotalUsd: null, quarantinedSince: now });
  });

  it("recovers an invalidated hold and staggered expiry across retained and empty state", async () => {
    const now = LATE_NOW, t1 = now - DAY, t2 = t1 + 900, t3 = t2 + 900, t0 = now - MAX_CARRY_AGE;
    mocks.onchain.mockResolvedValueOnce(0n);
    mocks.setCache.mockRejectedValueOnce(new Error("D1 write failed"));
    const eth = pairKey(USDG, "ethereum"), sol = pairKey(USDG, "solana");
    const st0 = savedState(USDG,
      heldBaseline("ethereum", 10e6, t1 - 900, t1, 100e6),
      heldBaseline("solana", 80e6, t2, t3, 100e6),
      baseline("xlayer", 100e6, now - 900, now - 900));
    const zero = () => usdAsset(0, { Ethereum: leg(0), Solana: leg(0), "X Layer": leg(0, 100e6) });
    const a = zero(), r0 = await guardAt(a, now, structuredClone(st0));
    await expect(persist(r0, now)).resolves.toBeUndefined();
    expect([mocks.setCache.mock.calls.length, xlayerRow(a).current, a.chainCirculating!.Solana.current, a.circulating, a.supplyChainGuard?.concurrentGainUsd, r0.unavailableAssetIds]).toEqual([1, 0, null, {}, 0, [USDG]]);
    expectRestored(a, "unavailable", t1);
    expectPair(r0, sol, { heldTotalUsd: null, quarantinedSince: t3 });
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
    mockXlayer(1_409_030_000n);
    const asset = usdgXlayer();
    if (listObservedAt != null) asset.supplyObservedAt = listObservedAt;
    await runGuard(asset, { now: NOW + offset });
    expect(xlayerRow(asset).current).toBe(1_409_030_000);
    expectStatus(asset, "repaired");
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
    expectRestored(day1, "quarantined", NOW);

    if (failure === "failed-read") mocks.getCache.mockRejectedValue(new Error("D1 unavailable"));
    else mocks.getCache.mockResolvedValue({ value: failure === "invalid-json" ? "{" : '{"version":2,"pairs":{}}', updatedAt: NOW });
    const loaded = await loadState();
    expect(loaded.stateReadFailed).toBe(true);
    const cold = await runGuard(usdg(), { ...loaded, state: structuredClone(loaded.state) });
    expectQuarantine(cold, [day1.id]);
    await persist(cold);
    const day2 = outage(0);
    const result = await runGuard(day2, {
      now: NOW + DAY, ...loaded, ...fromPublication(day1),
    });
    expectQuarantine(result, [day1.id]);
    expectMissingLeg(day2, "Solana");
    expectGuard(day2, { status: "quarantined", quarantinedSince: NOW });
    expectSupply(day2, 948_800_000);
    await persist(result, NOW + DAY);
    expect(mocks.setCache).not.toHaveBeenCalled();
  });

  it.each([
    ["non-array chart", JSON.stringify({ error: "unavailable" })],
    ["unparseable chart", "{"],
    ["latest chart point without a usable peg bucket", JSON.stringify([
      { date: NOW - 2 * DAY, totalCirculatingUSD: usd(1_400_000_000) },
      { date: NOW - 3600, totalCirculatingUSD: { peggedUSD: -1 } },
    ])],
  ])("fails closed when the native read throws and the chart is a %s", async (_case, body) => {
    mocks.onchain.mockRejectedValue(new Error("rpc down"));
    mocks.chart.mockResolvedValue({ response: { ok: true }, body });
    const asset = usdgXlayer();
    const result = await runGuard(asset);
    expectHeld(result, USDG);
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
    mockChart(20e6, start - 3600);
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
      expectSupply(outage, 100e6);
      expect(xlayerRow(outage).current).toBeNull();
      expect(outage.chainCirculating!.Ethereum.current).toBe(source);
      expectGuard(outage, { status: "quarantined", chains: [{ chainId: "xlayer", resolution: "carried-baseline" }] });
      const repair = firstChain(outage);
      expectNoRepair(repair);
      state = run.state;
    }
  });

  it("preserves the incident clock when a healthy-chain gain blocks release", async () => {
    mockXlayer(40_000_000n);
    const asset = usdg();
    asset.chainCirculating = {
      "X Layer": xlayerRow(asset),
      Ethereum: leg(330e6, 321_300_000),
    };
    asset.circulating = usd(330e6);
    const result = await runGuard(asset);
    expect(xlayerRow(asset).current).toBeNull();
    expectGuard(asset, { status: "quarantined", quarantinedSince: NOW, concurrentGainUsd: 8_700_000 });
    const repair = firstChain(asset);
    expectNoRepair(repair);
    expect(currentSupply(asset)).toBeGreaterThan(0);
    const xlayer = result.state.pairs[xlayerKey];
    expect(xlayer).toMatchObject({ quarantinedSince: NOW, baselineSource: "list-prev-day", ambiguousSince: NOW });
    expect(xlayer.baselineUsd).toBeGreaterThan(1_400_000_000);
    expect(xlayer.releasedAt).toBeUndefined();
  });

  it.each([0, 600_000])("keeps the aggregate after an immaterial dropout (list %s)", async (listCurrent) => {
    const asset: Asset = { ...usdg(), circulatingNative: 1_645_300_000,
      chainCirculating: { [HYPER_L1]: leg(listCurrent, 1_200_000, 1_100_000, 1e6) } };
    const before = { ...asset.circulating };
    const result = await runGuard(asset);
    expect(asset.circulating).toEqual(before);
    expectNoRestore(asset);
    expectMissingLeg(asset, HYPER_L1);
    expectStatus(asset, PARTIAL);
    expectQuarantine(result, []);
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
      .toEqual(matched ? [[HYPER_L1], 2_998_900_000] : [undefined, null]);
    // After recovery a stored gap withholds only a prior that counts it.
    const recovered: Asset = { ...usdg(), chainCirculating: { [HYPER_L1]: leg(1_200_000, listCurrent || 1_200_000) } };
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
    if (!material) mockChart(current);
    const first = await runGuard(initial);
    expectMissingLeg(initial, "Tempo");
    expect(initial.supplyRestored).toBe(material ? true : undefined);
    const state = ChainDropoutStateSchema.parse(JSON.parse(JSON.stringify(first.state)));
    const pair = state.pairs[pairKey(initial.id, "tempo")];
    expect(pair.quarantinedSince).toBe(NOW);

    mockChart(current, NOW + pointOffset);
    const later = tempoAsset(material ? baselineUsd : current);
    const result = await guardAt(later, NOW + DAY, state);
    expectQuarantine(result, material ? [later.id] : []);
    expect(later.supplyRestored).toBe(material ? true : undefined);
    if (!material) expect(later.circulating).toEqual(usd(aggregate));

    const released = !material && pointOffset > 0;
    expect(later.chainCirculating!.Tempo.current).toBe(released ? current : null);
    expect(pair).toMatchObject(released
      ? { baselineUsd: current, baselineObservedAt: NOW + DAY, quarantinedSince: null }
      : { baselineUsd, quarantinedSince: NOW });
    if (released) {
      expectNoGuard(later);
      expect((await guardAt(later, NOW + DAY + 900, state)).flagged).toBe(0);
    } else {
      expectStatus(later, material ? "quarantined" : PARTIAL);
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
    ["dola-inverse-finance", "ethereum", 130_460_982.06, 54_651_778.13, "2026-11-30T12:00:00Z"],
    ["fusd-finchain", "ethereum", 3_680_000, 502_758.15, "2026-12-05T16:01:00Z"],
    ["pathusd-bridge", "tempo", 30_117_926.12, 2_114_434.24, "2026-12-05T16:01:00Z"],
    ["hyusd-hylo", "solana", 12_227_702.244400585, 4_298_896.6088402625, "2026-12-12T17:56:59Z"],
    ["usdm-mega", "ethereum", 2_091_897.5314519221, 1_429.465063489278, "2026-12-12T11:32:00Z"],
    ["audd-novatti", "xrpl", 2_277_942.4165107533, 201_209.95778766056, "2026-12-16T22:35:00Z"],
    ["fdusd-first-digital", "sui", 23_513_008.268, 3_573_523.71, "2026-12-23T08:28:50Z"],
    ["eusd-electronic-usd", "base", 5_525_339.55, 2_334_726.49, "2026-12-24T10:45:00Z"],
    ["gho-aave", "avalanche", 65_017_059.88, 20_058_853.7, null],
    ["btcusd-btcfi", "base", 3_717_861.9, 844_794.47, null],
    ["usdq-quantoz", "ethereum", 2_001_208, 453_137.31, null],
  ] as const)("accepts only dated reviewed %s / %s reductions, not omitted or later incidents", async (assetId, chainId, baselineUsd, current, reviewDate) => {
    const chainLabel = CHAIN_META[chainId].name;
    const pegKey = pegTypeFromCurrency(ACTIVE_META_BY_ID.get(assetId)!.flags.pegCurrency)!;
    // Null takes the release clock of the asset's latest perimeter entry, which is set at release.
    const reviewedAt = reviewDate ? Date.parse(reviewDate) / 1000
      : SUPPLY_PERIMETER_CHANGES.filter((change) => change.stablecoinId === assetId).at(-1)!.changedAt;
    const entry = REVIEWED_CHAIN_SUPPLY_COLLAPSES.find((r) => r.assetId === assetId && r.chainId === chainId && r.reviewedAt === reviewedAt);
    assert(entry?.policy === "accept-observed-collapse");
    const range = entry.reviewedChainUsdRange;
    if (assetId === "usdm-mega") expect(range).toEqual([1_425, 1_435]);
    const key = pairKey(assetId, chainId);
    const makeState = (since = reviewedAt - DAY) => savedState(assetId, heldBaseline(chainId, baselineUsd, since - 900, since, 20e6));
    const companionLabel = chainLabel === "Ethereum" ? "Avalanche" : "Ethereum";
    const makeAsset = (includeChain = true, chainUsd: number = current): Asset => ({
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
    const accepted = await guardAt(asset, reviewedAt, makeState());
    expectQuarantine(accepted, []);
    expect(accepted.historyFetches).toBe(0);
    // A provider accounting change also withholds the anchors that count the earlier quantity.
    const perimeter = SUPPLY_PERIMETER_CHANGES.some((change) => change.stablecoinId === assetId && change.changedAt === reviewedAt);
    const noAnchors = { circulatingPrevDay: null, circulatingPrevWeek: null, circulatingPrevMonth: null };
    expect(asset).toEqual(perimeter ? { ...original, ...noAnchors, chainCirculating: { ...original.chainCirculating,
      [chainLabel]: { current, ...noAnchors } } } : original);
    const pair = accepted.state.pairs[key];
    expect(pair).toMatchObject(released(current, reviewedAt));
    expect([pair.ambiguousSince, pair.heldTotalUsd]).toEqual([undefined, undefined]);

    for (const scenario of [
      { now: reviewedAt - 1, state: makeState(), asset: makeAsset() },
      { now: reviewedAt + 900, state: makeState(reviewedAt + 1), asset: makeAsset() },
      { now: reviewedAt, state: makeState(), asset: makeAsset(false) },
      // Collapses outside the reviewed range stay quarantined.
      ...(range ? [range[0] - 1, range[1] + 1].filter((usd) => usd <= baselineUsd / 2)
        .map((usd) => ({ now: reviewedAt, state: makeState(), asset: makeAsset(true, usd) })) : []),
    ]) {
      const held = await guardAt(scenario.asset, scenario.now, scenario.state);
      expectQuarantine(held, [assetId]);
      expect(scenario.asset.chainCirculating![chainLabel].current).toBeNull();
      expect(held.state.pairs[key].releasedAt).toBeUndefined();
    }
  });

  it("retires only fUSD's exact reviewed Ethereum baseline and publishes the provider total", async () => {
    const entry = REVIEWED_CHAIN_SUPPLY_COLLAPSES.find((r) => r.assetId === "fusd-finchain" && r.chainId === "ethereum")!;
    if (entry.policy !== "retire-baseline") throw new Error("expected fUSD retire-baseline review");
    const { reviewedAt, baselineObservedAt, baselineUsd } = entry, key = pairKey(entry.assetId, "ethereum");
    const priorState = (usd: number, delay: number) =>
      savedState(entry.assetId, heldBaseline("ethereum", usd, baselineObservedAt, baselineObservedAt + delay, 2_405_607.6190240216));
    const total = 1_454_436.03;
    const fresh = () => usdAsset(total, { Ethereum: leg(502_693.22, 502_597.71), Avalanche: leg(512_717.81),
      Monad: leg(436_968.36), Sonic: leg(2_056.65) }, entry.assetId);
    for (const [stored, now, retired] of [[baselineUsd, reviewedAt, true], [baselineUsd, reviewedAt - 1, false],
      [baselineUsd + 1e-6, reviewedAt, false]] as const) {
      const asset = fresh();
      const state = priorState(stored, 898);
      const result = await guardAt(asset, now, state);
      expect([currentSupply(asset), asset.supplyChainGuard, result.quarantinedAssetIds]).toEqual(retired
        ? [total, undefined, []] : [2_405_607.6190240216, expect.anything(), [entry.assetId]]);
      // Re-bootstrapped from the list's sub-$1M prev-day, the pair is not retained.
      if (retired) expect(result.state.pairs[key]).toBeUndefined();
    }
    const published: Asset = {
      ...usdAsset(2_000_000, { Ethereum: { current: null }, Avalanche: leg(512_717.81) }, entry.assetId),
      supplyChainGuard: {
        reason: DROPOUT, status: "quarantined", quarantinedSince: baselineObservedAt + 898, concurrentGainUsd: 500_000,
        chains: [{ chainLabel: "Ethereum", chainId: "ethereum", baselineUsd, baselineObservedAt, listCurrentUsd: 502_693.22,
          baselineSource: "state", resolution: "unavailable" }],
      },
    };
    const reconciled = await runGuard(fresh(), {
      now: reviewedAt - 1,
      ...fromPublication(published),
      state: priorState(baselineUsd, 1800),
    });
    expectPair(reconciled, key, { ambiguousSince: baselineObservedAt + 898, heldTotalUsd: 2_000_000 });
  });

  it("confirms an upward baseline move only on a second distinct run (fUSD spike, #2519)", async () => {
    const FUSD = "fusd-finchain", key = pairKey(FUSD, "ethereum"), spike = 1_454_436.03, prevDay = 502_597.71;
    const run = async (ethereum: number, now: number, state = emptyState()) =>
      runGuard(usdAsset(ethereum + 512_717.81, { Ethereum: leg(ethereum, prevDay), Avalanche: leg(512_717.81) }, FUSD), { now, state });
    const armed = () => run(spike, NOW).then((result) => result.state);
    const spiked = await run(spike, NOW);
    expectPair(spiked, key, { baselineUsd: prevDay, baselineSource: "list-prev-day", pendingIncreaseUsd: spike, pendingIncreaseAt: NOW });
    // The pending rise survives the strict state round trip; the honest lower read neither flags nor keeps it.
    const back = await run(502_693.22, NOW + 900, await persistForReload(spiked));
    expect([back.flagged, back.quarantinedAssetIds, back.state.pairs[key]]).toEqual([0, [], undefined]);
    // A second distinct run raises the baseline to the lower observation (with its clock) and holds the rest.
    const confirmed = await run(spike + 1, NOW + 900, await armed());
    expectPair(confirmed, key, { baselineUsd: spike, baselineObservedAt: NOW, baselineSource: "state",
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
    const result = await guardAt(asset, NOW, state);
    expect(result.state.pairs).not.toHaveProperty([pairKey(asset.id, "ethereum")]);
    expect(result.flagged).toBe(0);
  });

  it("withholds provider anchors that predate GHO's reviewed perimeter change", async () => {
    const reviewedAt = Date.parse("2026-11-13T10:30:00Z") / 1000;
    for (const [age, kept] of [[-1, 0], [0, 0], [2 * DAY, 1], [8 * DAY, 2], [31 * DAY, 3]] as const) {
      const asset: Asset = usdAsset(3e8, { Ethereum: leg(2e8, 8e8), Base: leg(1e8) }, "gho-aave");
      const state = savedState(asset.id, baseline("ethereum", 8e8, reviewedAt - DAY, reviewedAt - 900));
      const result = await guardAt(asset, reviewedAt + age, state);
      if (age < 0) { expectQuarantine(result, [asset.id]); continue; }
      expectQuarantine(result, []);
      expectSupply(asset, 3e8);
      expect([prevDaySupply(asset), prevWeekSupply(asset), prevMonthSupply(asset)].map((value) => value != null))
        .toEqual([kept > 0, kept > 1, kept > 2]);
      expect([asset.chainCirculating!.Ethereum.circulatingPrevDay, asset.chainCirculating!.Base.circulatingPrevDay]).toEqual([kept ? 8e8 : null, 1e8]);
    }
  });

  it("keeps DOLA's baseline through a fill-default row, then adopts the reviewed publication", async () => {
    const cut = 1796040000, id = "dola-inverse-finance", bUsd = 130_460_982.0642948, oUsd = 2_420_145.87257413, reviewed = 54_651_778.12742587;
    const base = baseline("ethereum", bUsd, 1795892429, 1795893335);
    const cp = () => savedState(id, base);
    const dola = (cur: number) => usdAsset(cur + oUsd, { Ethereum: leg(cur, bUsd), Base: { current: oUsd } }, id);
    for (const [fillUsd, fillPx, nextUsd] of [[reviewed, 0.42, 30e6], [65.4e6, 0.49, 35e6]]) {
      const bad = filled(dola(fillUsd), fillPx);
      const r1 = await guardAt(bad, cut, cp());
      expectFillWithheld(bad, r1);
      const next = dola(nextUsd);
      expectPair(await guardAt(next, cut + 900, r1.state), pairKey(id, "ethereum"), base);
      expect(currentSupply(next)).toBeCloseTo(bUsd + oUsd);
    }
    const accepted = { ...dola(reviewed), supplyObservedAt: cut };
    await guardAt(accepted, cut, cp());
    const next = dola(46e6);
    const retry = await runGuard(next, { now: cut + 900, state: cp(), ...fromPublication(normalize(accepted).peggedAssets[0]) });
    expect(retry).toMatchObject({ flagged: 0, quarantinedAssetIds: [] });
    expect(currentSupply(next)).toBeCloseTo(46e6 + oUsd);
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
      expectGuard(a, { status: "unavailable", chains: [{ chainId: "base", resolution: "unavailable" }] });
      expect(r.state.pairs[eth]).toBeUndefined();
      expectPair(r, base, { baselineUsd: 10e6, quarantinedSince: NOW, fillDefaultCarryBlocked: true });
      st = ChainDropoutStateSchema.parse(r.state);
      pub = fromPublication(normalize(a).peggedAssets[0]);
    }
    if (mode === "failed-write") {
      const exp = sofid(null);
      await guardAt(exp, NOW + MAX_CARRY_AGE + 30, structuredClone(st));
      expect([currentSupply(exp), guardStatus(exp)]).toEqual([null, "unavailable"]);
    }
    const clean = usdAsset(10.4e6, { Ethereum: leg(4e5), Base: leg(10e6) }, id);
    const r = await runGuard(clean, { now: NOW + 1800, state: st, ...pub });
    expect(r).toMatchObject({ flagged: 0, quarantinedAssetIds: [], unavailableAssetIds: [] });
    expect([currentSupply(clean), r.state.pairs[base].fillDefaultCarryBlocked, r.state.pairs[eth]]).toEqual([10.4e6, undefined, undefined]);
    expectPair(r, base, { baselineUsd: 10e6, quarantinedSince: null });
  });

  it("recovers a native-low baseline after a failed guard state write", async () => {
    const id = "moveusd-cfx", prior = () => savedState(id, baseline("solana", 114e6, NOW));
    const move = (e = 0) => filled(usdAsset(1 + e, { Solana: leg(1), ...(e ? { Ethereum: leg(e) } : {}) }, id));
    const a1 = move(1e6);
    mocks.solana.mockResolvedValueOnce(40_000_000_000_000n);
    await runGuard(a1, { chainRpcs: solanaRpcs, state: prior() });
    expect(a1.supplyUnavailableReason).toBe(DROPOUT);
    const opt = { now: NOW + 900, chainRpcs: solanaRpcs, ...fromPublication(normalize(a1).peggedAssets[0]) };
    for (const state of [emptyState(), prior()]) {
      const a2 = move(), r = await runGuard(a2, { ...opt, state });
      expectNoSupply(a2);
      expectPair(r, pairKey(id, "solana"), { baselineUsd: 40e6, fillDefaultCarryBlocked: true, releasedAt: NOW });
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
    expectSupply(clean, 12e6);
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
      expect(await guardAt(next, NOW + 900, r1.state)).toMatchObject({ flagged: 0, quarantinedAssetIds: [] });
      expectSupply(next, 2e6);
    }
  });

  it.each([
    ["frxusd-frax", "hyperevm", 91_508_143.55, 91_465_070.06, 3_749_116.70, 29, 24, 43_073.49],
    ["frax-frax", "fraxtal", 75_952_535, 70_831_863, 10_926_256, 3, 3, null],
  ] as const)("keeps %s's reviewed omission of %s past expiry", async (id, ch, tot, eth, prev, bD, qD, hl) => {
    const entry = REVIEWED_CHAIN_SUPPLY_COLLAPSES.find((r) => r.assetId === id && r.chainId === ch)!;
    const { reviewedAt } = entry;
    const asset = usdAsset(tot, { Ethereum: { current: eth }, ...(hl == null ? {} : { [HYPER_L1]: { current: hl } }) }, id);
    const res = await runGuard(asset, { now: reviewedAt + 400 * DAY, state: savedState(id, baseline(ch, prev, reviewedAt - bD * DAY, reviewedAt - qD * DAY)) });
    expect([currentSupply(asset), asset.supplyRestored, asset.chainCirculating![CHAIN_META[ch].name].current, res.quarantinedAssetIds]).toEqual([tot, undefined, null, []]);
    expect(firstChain(asset)?.reviewedExclusion).toMatchObject({
      reason: "reviewed-excluded", expiresAt: id === "frxusd-frax" ? Date.parse("2100-01-01T00:00:00Z") / 1000 : entry.excludeOmittedUntil,
    });
  });

  it("keeps low chart evidence quarantined and caches hourly", async () => {
    mockChart(0);
    const first = await runGuard(usdg());
    expectQuarantine(first, [USDG]);
    expect(await guardAt(usdg(), NOW + 900, first.state)).toMatchObject({ historyFetches: 0, flagged: 3 });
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
    expect(ChainDropoutStateSchema.parse(emptyState())).toEqual({ version: 1, pairs: {} } satisfies GuardState);
  });

  it("repairs SBC native Solana and Polygon stocks", async () => {
    const a: Asset = { id: "sbc-brale", name: "Brale SBC", symbol: "SBC", pegType: "peggedUSD",
      circulating: usd(2e6), chainCirculating: { Ethereum: leg(2e6), Polygon: leg(0) } };
    mocks.solana.mockResolvedValue(5_900_000n * 10n ** 9n);
    mocks.onchain.mockResolvedValue(355_000n * 10n ** 18n);
    const st = savedState(a.id, baseline("solana", 159e5, LATE_NOW - DAY), baseline("polygon", 18e5, LATE_NOW - DAY), baseline("ethereum", 2e6, LATE_NOW - DAY));
    expect(await runGuard(a, { now: LATE_NOW, state: st, chainRpcs: solanaRpcs })).toMatchObject({ repaired: 2, quarantinedAssetIds: [] });
    expect(mocks.solana.mock.calls[0]?.[0]).toBe("DBAzBUXaLj1qANCseUPZz4sp9F8d2sc78C4vKjhbTGMA");
    expect(mocks.onchain.mock.calls[0]?.slice(0, 2)).toEqual([expect.objectContaining({ chain: "polygon" }), "0xfdcc3dd6671eab0709a4c0f3f53de9a333d80798"]);
    expect(a).toMatchObject({
      circulating: usd(8_255_000), supplySource: REPAIR,
      chainCirculating: { Solana: { current: 5_900_000 }, Polygon: { current: 355_000 } },
    });
    expect(mocks.chart).not.toHaveBeenCalled();
  });

  // Replays of past incidents (#2791): held baseline, provider value, then the listed contract's total supply on chain.
  it.each<[string, string, string, number, number | null, number | null, boolean?, number?]>([
    ["eUSD Base burn", "eusd-electronic-usd", "base", 5_525_000, 2_334_492, 2_335_057, true],
    ["AUDD Stellar redemption", "audd-novatti", "stellar", 2_839_000, 1_313_000, 2_024_355, true],
    ["empty second contract", "alusd-alchemix", "ethereum", 6e6, 2e6, 2e6, true],
    ["GHO Avalanche reserve", "gho-aave", "avalanche", 65_020_000, 20_060_153, 65_076_764],
    ["BtcUSD Base vault", "btcusd-btcfi", "base", 3_735_793, 844_851, 3_734_259],
    ["M Ethereum bridge lock", "m-m0", "ethereum", 248_090_000, 113_900_000, 287_468_273],
    ["fUSD one-run spike (#2519)", "fusd-finchain", "ethereum", 1_454_041, 502_600, 1_454_436],
    ["FDUSD Sui, no reader", "fdusd-first-digital", "sui", 23_513_000, 3_574_000, 3_582_528],
    ["failed read", "eusd-electronic-usd", "base", 5_525_000, 2_334_492, null],
    ["missing row", "eusd-electronic-usd", "base", 5_525_000, null, 2_335_057],
    ["fill-default price", "eusd-electronic-usd", "base", 5_525_000, 2_334_492, 2_335_057, false, 0.6],
    ["chain above half the baseline", "eusd-electronic-usd", "base", 5e6, 2_450_000, 2_550_000],
  ])("accepts a lower provider value only when the chain agrees: %s", async (_name, id, chain, held, list, read, accepted = false, fill) => {
    const label = CHAIN_META[chain].name, pegType = id === "audd-novatti" ? "peggedAUD" : "peggedUSD";
    const { decimals } = ACTIVE_META_BY_ID.get(id)!.contracts!.find((entry) => entry.chain === chain)!;
    const total = 5e6 + (list ?? 0);
    const row = (): Asset => ({ ...usdAsset(total, { Other: leg(5e6), [label]: { current: list } }, id), pegType, circulating: { [pegType]: total } });
    const heldState = () => ({ state: savedState(id, baseline(chain, held, NOW - DAY, NOW - DAY)), fxFallbackRates: { peggedAUD: 0.6486 } });
    const asset = fill ? filled(row(), fill) : row();
    const reader = chain === "stellar" ? mocks.stellar : mocks.onchain;
    // Any contract after the first reads zero.
    reader.mockImplementation(async () => (reader.mock.calls.length > 1 ? 0n : read == null ? null : BigInt(read) * 10n ** BigInt(decimals!)));
    const result = await runGuard(asset, heldState());
    expect(result.quarantinedAssetIds).toEqual(accepted ? [] : [id]);
    if (accepted) {
      expectNoGuard(asset);
      expect([currentSupply(asset), asset.chainCirculating![label].current, asset.supplySource]).toEqual([total, list, "defillama"]);
      expectPair(result, pairKey(id, chain), released(list!, NOW));
      // The publication alone keeps the release when the state write failed and the chain can no longer be read.
      reader.mockResolvedValue(null);
      const next = row();
      expect((await runGuard(next, { ...heldState(), now: NOW + 900, ...fromPublication(asset) })).flagged).toBe(0);
      expectSupply(next, total);
    } else {
      expectSupply(asset, 5e6 + held);
      expectPair(result, pairKey(id, chain), { baselineUsd: held, quarantinedSince: NOW - DAY });
    }
  });

  it.each([["supply moves between two contracts", 30], ["the head is stale", 301]])("keeps the hold when %s", async (_name, age) => {
    mocks.header.mockImplementation(async (_chain, number) => ({ number, hash: `0x${number}`, timestamp: NOW - age }));
    // Only a read at the first contract's block still finds $4M in the second one.
    const first = ACTIVE_META_BY_ID.get("alusd-alchemix")!.contracts!.find((entry) => entry.chain === "ethereum")!.address;
    mocks.onchain.mockImplementation(async (_input, address, block) => (address === first ? 2n : age === 30 && block === "0x100" ? 4n : 0n) * 10n ** 24n);
    const result = await runGuard(usdAsset(7e6, { Other: leg(5e6), Ethereum: { current: 2e6 } }, "alusd-alchemix"),
      { state: savedState("alusd-alchemix", baseline("ethereum", 6e6, NOW - DAY, NOW - DAY)) });
    expectQuarantine(result, ["alusd-alchemix"]);
  });

  it("reads at most four chains a run, one at a time, and starts at another coin next run", async () => {
    const held = [["eusd-electronic-usd", "base"], ["gho-aave", "avalanche"], ["btcusd-btcfi", "base"], ["alusd-alchemix", "ethereum"], ["fdusd-first-digital", "ethereum"]];
    let inflight = 0, peak = 0;
    mocks.onchain.mockImplementation(async () => { peak = Math.max(peak, ++inflight); await Promise.resolve(); inflight--; return null; });
    let state = emptyState();
    for (const [id, chain] of held) Object.assign(state.pairs, savedState(id, baseline(chain, 3e6, NOW - DAY, NOW - DAY)).pairs);
    const reads: string[][] = [];
    for (const now of [NOW, NOW + 900]) {
      mocks.onchain.mockClear();
      const assets = held.map(([id, chain]) => usdAsset(101e6, { Other: leg(100e6), [CHAIN_META[chain].name]: leg(1e6) }, id));
      ({ state } = await guardChainDropouts({ assets, now, state }));
      reads.push(mocks.onchain.mock.calls.map((call) => call[1]));
    }
    expect([peak, ...reads.map((run) => run.length)]).toEqual([1, CHAIN_DROPOUT_POLICY.maxConfirmPairs, CHAIN_DROPOUT_POLICY.maxConfirmPairs]);
    expect(new Set(reads.flat()).size).toBe(held.length);
  });

  // null: the read deadline has already passed.
  it.each([true, false, null])("accepts a coin only when all of its flagged chains confirm (all: %s)", async (all) => {
    if (all === null) vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort());
    // $3M moved from Avalanche to Base: carrying Avalanche next to an accepted Base row would count it twice.
    const asset = usdAsset(25e6, { Ethereum: leg(20e6), Base: leg(4e6), Avalanche: leg(1e6) }, "gho-aave");
    mocks.onchain.mockImplementation(async ({ chain }: { chain: string }) => (chain === "base" ? 4n * 10n ** 24n : all ? 10n ** 24n : null));
    const result = await runGuard(asset, { state: savedState("gho-aave", baseline("ethereum", 20e6, NOW - DAY), baseline("base", 10e6, NOW - DAY, NOW - DAY), baseline("avalanche", 4e6, NOW - DAY)) });
    expectSupply(asset, all ? 25e6 : 34e6);
    expectQuarantine(result, all ? [] : ["gho-aave"]);
  });

  describe("reviewed missing legs", () => {
    const USDM = "cusd-celo", START = SUPPLY_PERIMETER_CHANGES.find((change) => change.stablecoinId === USDM)!.changedAt;
    const usdm = (rows: Asset["chainCirculating"] = {}, total = 5e6) => usdAsset(total, { Celo: leg(5e6), ...rows }, USDM);
    const mockLeg = (mcap: number | null) =>
      mocks.contractSupply.mockResolvedValue(mcap && { mcap, observedAt: START - 9, stateClocked: true });

    async function run(asset: Asset, now: number, state = emptyState(), price: number | null = 1, publication = fromPublication()) {
      mocks.contractSupply.mockClear();
      const observation = { usd: null, price }, listObservations = new Map([[asset, observation]]);
      const { unreconciled: unreconciledAssets, notStarted } = await addReviewedMissingLegs({ assets: [asset], listObservations,
        ...publication, hasGuardBaseline: (id, chain) => hasChainDropoutBaseline(state, id, chain), now });
      const result = await runGuard(asset, { now, state, unreconciledAssets, ...publication });
      settleMissingLegProvenance([asset], listObservations);
      return { state: result.state, listed: observation.usd, notStarted, seen: [mocks.contractSupply.mock.calls.length, currentSupply(asset), asset.supplyRestored] };
    }

    it("counts Polygon USDm once through every provider and read state", async () => {
      mockLeg(1.5e6);
      // A provider zero leaves a zero baseline: it neither starts the coin nor makes the first read a pending rise.
      const zeroed = () => savedState(USDM, baseline("polygon", 0, START - DAY));
      expect(await run(usdm(), START - 1, zeroed())).toMatchObject({ seen: [0, 5e6, undefined], notStarted: [] });
      expect(await run(usdm({}, 7e6), START + DAY)).toMatchObject({ seen: [0, 7e6, undefined], notStarted: ["cusd-celo:polygon"] });
      const first = usdm();
      const { state, seen } = await run(first, START, zeroed());
      expect(seen).toEqual([1, 6.5e6, undefined]);
      expect(state.pairs[pairKey(USDM, "polygon")]).toMatchObject({ baselineUsd: 1.5e6, baselineObservedAt: START - 9 });
      expect(publish(first)).toMatchObject({ chainCirculating: { Polygon: { chainId: "polygon", current: 1.5e6 } }, supplyMissingLegs: {
        providerCurrentUsd: 5e6, legs: [{ chainId: "polygon", currentUsd: 1.5e6, source: NATIVE, observedAt: START - 9 }] } });
      expect(buildSupplyObservationProvenance(first)?.supplyMissingLegs).toEqual(first.supplyMissingLegs);
      expectNoHistory(first);
      expect([START - DAY, START].map((day) => isProviderBackfillFencedByNativeCutover(USDM, day))).toEqual([false, true]);
      // The first state write failed, so the zero baseline is back; the publication still holds the chain.
      mocks.contractSupply.mockRejectedValue(new Error("rpc down"));
      expect((await run(usdm(), START + 900, zeroed(), 1, fromPublication(publish(first) as Asset))).seen).toEqual([1, 6.5e6, true]);
      for (const [asset, read, price, ...expected] of [
        [usdm(), 1.6e6, 1, 1, 6.6e6, undefined],
        [usdm(), null, 1, 1, 6.5e6, true], // a failed read is held, never published as a fall
        [usdm(), 1e5, 1, 1, 6.5e6, true], // nor is a collapsed one
        [usdm(), 9e6, null, 0, 6.5e6, true],
        [usdm({}, 7e6), 9e6, 1, 0, 6.5e6, true], // $7M may already hold the chain, so nothing is added to it
        [usdm({ Polygon: leg(1.7e6) }, 6.7e6), 9e6, 1, 0, 6.7e6, undefined],
        [usdm({ Polygon: leg(0) }), 9e6, 1, 0, 6.5e6, true],
      ] as const) {
        if (read) mockLeg(read);
        else mocks.contractSupply.mockRejectedValue(new Error("rpc down"));
        expect((await run(asset, START + DAY, structuredClone(state), price)).seen).toEqual(expected);
        expect(asset.supplyMissingLegs?.legs.length).toBe(read === 1.6e6 ? 1 : undefined);
        // With the guard state lost, the held publication still proves the coin started.
        if (read) continue;
        mockLeg(1.6e6);
        expect((await run(usdm(), START + 2 * DAY, emptyState(), 1, fromPublication(publish(asset) as Asset))).seen).toEqual([1, 6.6e6, undefined]);
      }
    });

    it.each([[200e6, 200e6, undefined], [84e6, 84e6, undefined], [60e6, 63.2e6, true]])("takes a rejected read out before the gap is judged ($%s)", async (listed, published, restored) => {
      mockLeg(1e5);
      const asset = usdm({ Celo: leg(listed) }, listed);
      const settled = await run(asset, START + DAY, savedState(USDM, baseline("polygon", 3.2e6, START)));
      expect(settled.seen).toEqual([1, published, restored]);
      if (!restored) expect(settled.listed).toBe(listed);
      expect(asset.supplyMissingLegs).toBeUndefined();
    });

    it("starts wARS only with both chains and adopts the provider's Hyperliquid L1 row", async () => {
      const wars = (rows: Asset["chainCirculating"], total: number): Asset => ({ ...usdAsset(total, { Ethereum: leg(8e6), ...rows }, "wars-argentine-peso"),
        pegType: "peggedARS", circulating: { peggedARS: total } });
      mockLeg(5e5);
      mocks.contractSupply.mockResolvedValueOnce(null);
      expect((await run(wars({}, 8e6), START)).seen).toEqual([2, 8e6, undefined]);
      expect((await run(wars({ Other: { ...leg(5e5), chainId: "hyperliquid" }, HyperEVM: leg(5e5) }, 9e6), START)).seen).toEqual([0, 9e6, undefined]);
      expect((await run(wars({ HyperEVM: { ...leg(5e5), chainId: "base" } }, 8.5e6), START)).seen).toEqual([0, 8.5e6, undefined]);
      // A provider zero on Arc does not stop HyperEVM after the first day.
      const zeroArc = await run(wars({ Arc: leg(0) }, 8e6), START);
      expect((await run(wars({ Arc: leg(0) }, 8e6), START + DAY, zeroArc.state)).seen).toEqual([1, 8.5e6, undefined]);
      const listed = wars({ [HYPER_L1]: leg(5e5) }, 8.5e6);
      expect((await run(listed, START)).seen).toEqual([1, 9e6, undefined]);
      expect(mocks.contractSupply.mock.lastCall![0]).toMatchObject({ supplyContract: { chain: "arc" }, curated: { excludedHolders: { length: 2 } } });
      expect(Object.keys(listed.chainCirculating!)).toEqual(["Ethereum", "HyperEVM", "Arc"]);
      expect(listed.supplyMissingLegs?.legs).toMatchObject([{ chainId: "arc", source: "onchain-circulating-supply" }]);
    });
  });
});
