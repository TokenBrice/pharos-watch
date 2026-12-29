import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonResponse } from "@shared/test-utils/mock-fetch";
import { mockWorkerFixture } from "../../../../test-helpers/cron";
import type { MockRegistryStablecoin } from "../../../../test-helpers/cron/mock-registry";
import { buildChainRpcs } from "../../../../lib/chain-registry";
import * as evmRpc from "../../../../lib/evm-rpc";
import type * as FetchRetry from "../../../../lib/fetch-retry";
import syrup from "@shared/data/stablecoins/coins/syrupusdt-maple.json";
import { StablecoinListResponseSchema } from "@shared/types/supply";
import ftusd from "@shared/data/stablecoins/coins/ftusd-flying-tulip.json";
import aa from "@shared/data/stablecoins/coins/aa-falconx-mev-capital.json";
import zsd from "@shared/data/stablecoins/coins/zsd-zephyr-protocol.json";
import zys from "@shared/data/stablecoins/coins/zys-zephyr-protocol.json";
import ustb from "@shared/data/stablecoins/coins/ustb-superstate.json";
import { CHAIN_META } from "@shared/types/chain-identity";
import buidl from "@shared/data/stablecoins/coins/buidl-blackrock.json";
import usyc from "@shared/data/stablecoins/coins/usyc-hashnote.json";
import reusd from "@shared/data/stablecoins/coins/reusd-re-protocol.json";
import dusd from "@shared/data/stablecoins/coins/dusd-dialectic.json";
import hbd from "@shared/data/stablecoins/coins/hbd-hive.json";
import eutbl from "@shared/data/stablecoins/coins/eutbl-spiko.json";
import wm from "@shared/data/stablecoins/coins/wm-m0.json";
import susd from "@shared/data/stablecoins/coins/susd-solayer.json";
import usd3 from "@shared/data/stablecoins/coins/usd3-3jane.json";
import msusd from "@shared/data/stablecoins/coins/msusd-metronome.json";
import m from "@shared/data/stablecoins/coins/m-m0.json";
import ausd from "@shared/data/stablecoins/coins/ausd-agora.json";
import mai from "@shared/data/stablecoins/coins/mai-qidao.json";

const fetchWithRetryMock = vi.fn();
const probeTrackedTokenSupplyMock = vi.fn();
const fetchErc20TotalSupplyMock = vi.fn();
const resolveVaultNavSupplyPriceMock = vi.fn();
const fetchHiveHbdProtocolSupplyMock = vi.fn();
const payoutMock = vi.fn();

vi.mock("@shared/lib/stablecoins/worker-runtime-registry", () => {
  const coin = (m: MockRegistryStablecoin) => ({ id: m.id, name: m.name, symbol: m.symbol,
    geckoId: m.geckoId, detailProvider: m.detailProvider, contracts: m.contracts,
    flags: { pegCurrency: "USD", backing: m.flags!.backing, governance: m.flags!.governance,
      yieldBearing: m.flags!.yieldBearing === true, navToken: m.flags!.navToken === true } });
  return mockWorkerFixture({
    stablecoins: [
    { ...coin(ftusd), detailProvider: "coingecko" },
    { id: "susds-sky", name: "Savings USDS", symbol: "sUSDS", geckoId: "susds", detailProvider: "coingecko",
      contracts: [{ chain: "ethereum", address: "0x1111111111111111111111111111111111111111", decimals: 18 }],
      flags: { pegCurrency: "USD", backing: "rwa-backed", governance: "centralized", yieldBearing: true, navToken: true } },
    ...[aa, zsd, zys, syrup].map(coin),
    { ...ustb, flags: { ...ustb.flags, pegCurrency: "USD" } },
    { ...hbd, flags: { ...hbd.flags, pegCurrency: "USD" } },
    ...[buidl, usyc, reusd, dusd, susd, usd3].map((meta) => ({ ...meta, flags: { ...meta.flags, pegCurrency: "USD" } })),
    eutbl,
  ],
  });
});

vi.mock("../../../../lib/chain-observation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../lib/chain-observation")>()),
  fetchSolanaTokenSupply: () => probeTrackedTokenSupplyMock(undefined, { kind: "onchain-solana" }),
}));

vi.mock("../usdy-aptos-supply", () => ({
  fetchAptosSupply: async () => ({ rawSupply: 1_000_000n, observedAt: Math.floor(Date.now() / 1000) }),
}));
vi.mock("../../../../lib/native-token-supply", () => ({
  observeSolanaTokenSupply: async () => {
    const rawSupply = await probeTrackedTokenSupplyMock(undefined, { kind: "onchain-solana" });
    return rawSupply == null ? null : { rawSupply, slot: 100, observedAt: Math.floor(Date.now() / 1000) };
  },
}));

vi.mock("../../../../lib/fetch-retry", async (importOriginal) => ({
  ...(await importOriginal<typeof FetchRetry>()),
  fetchWithRetry: (...args: unknown[]) => fetchWithRetryMock(...args),
  fetchTextWithRetry: async (...args: unknown[]) => {
    const response = await fetchWithRetryMock(...args);
    if (!response) return null;
    return { response, body: await response.text() };
  },
}));

vi.mock("../../../reserve-adapters/helpers", () => ({
  fetchOnchainUint256: vi.fn(),
  fetchErc20TotalSupply: (...args: unknown[]) => fetchErc20TotalSupplyMock(...args),
  probeTrackedTokenSupply: (...args: unknown[]) => probeTrackedTokenSupplyMock(...args),
}));

vi.mock("../../../../lib/authoritative-price-sources", () => ({
  getFreshSingleSourceNavParentId: () => null,
  resolveVaultNavSupplyPrice: (...args: unknown[]) => resolveVaultNavSupplyPriceMock(...args),
}));

vi.mock("../../../../lib/authoritative-price-sources/susd-solayer", () => ({ fetchSusdSolayerNavPrice: () => payoutMock() }));

vi.mock("../../../reserve-adapters/hive-hbd-protocol", () => ({
  fetchHiveHbdProtocolSupply: (...args: unknown[]) => fetchHiveHbdProtocolSupplyMock(...args),
}));

import { fetchFiatCoinGeckoTokens as fetchFiatTokens, FIAT_CG_METAS } from "../fiat-cg";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { prevalidatePrices, applyConsensusResults, createValidationContextResolver } from "../../pricing";
import { normalizeStablecoinsPayload } from "../../payload-normalize";
import { restoreMissingTrackedAssets, reviewedOnchainSupplyHoldFields } from "../../supply-restore";
import { overlayFallbackCuratedAggregateSupply } from "../../fallback-intake";
import { captureChainSplitProvenance } from "../../../../lib/safety-score-v9/capture";
import { validatePublishedAssetPrice } from "../../../../lib/price-publish-policy";
import { TOTAL_SUPPLY_SELECTOR } from "../../../../lib/evm-selectors";

function supplyReads() {
  probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) => {
    const chain = input.kind === "onchain-solana" ? "solana" : input.chain;
    if (chain === "ethereum") return 1_900_000_000_000_000n;
    if (chain === "bsc") return 100_000_000_000_000n;
    if (chain === "solana") return 10_000_000_000_000n;
    return 1_000_000n;
  });
  fetchErc20TotalSupplyMock.mockImplementation(async input => input.chain === "arc" ? 0n : probeTrackedTokenSupplyMock(undefined, input));
}
function scanner(clock: unknown) {
  fetchWithRetryMock.mockImplementation(async url => Response.json(String(url).includes("/livestats") ? {
    zsd_circ: 1_000, zsd_price: 1.003, zys_circ: 200, zys_price: 1.9,
    ...(clock === undefined ? {} : { block_timestamp: clock }),
  } : { coins: {} }));
}
const emptyPrices = () => jsonResponse({ coins: {} });
const withheld = [buidl, usyc, susd, usd3].map(meta => expect.objectContaining({
  id: meta.id, price: null, circulating: {}, supplySource: "onchain-supply-withheld",
  chainCirculating: Object.fromEntries(meta.contracts.map(c => [CHAIN_META[c.chain].name, { chainId: c.chain, current: null }])),
}));

describe("fetchFiatCoinGeckoTokens", () => {
  const coinGeckoCap = 2_388_281_169.538671;
  let nowSec: number, observedAt: number;
  beforeEach(() => {
    nowSec = Math.floor(Date.now() / 1000);
    observedAt = nowSec - 30;
    vi.spyOn(evmRpc, "fetchEvmBlockNumber").mockResolvedValue(100);
    vi.spyOn(evmRpc, "fetchEvmBlockHeader").mockResolvedValue({ number: 100, hash: `0x${"1".repeat(64)}`, timestamp: observedAt });
    vi.spyOn(evmRpc, "fetchEvmUint256AtBlock").mockImplementation(async (chain) => probeTrackedTokenSupplyMock(undefined, { chain }));
    fetchWithRetryMock.mockReset();
    probeTrackedTokenSupplyMock.mockReset();
    fetchErc20TotalSupplyMock.mockReset();
    resolveVaultNavSupplyPriceMock.mockReset().mockResolvedValue(null);
    fetchHiveHbdProtocolSupplyMock.mockReset().mockResolvedValue(null);
    payoutMock.mockReset().mockResolvedValue(null);
  });

  it.each([1.147623593824928, null])("values Solayer sUSD at its payout %s, never at a quote", async (price) => {
    fetchWithRetryMock.mockImplementation(emptyPrices);
    probeTrackedTokenSupplyMock.mockResolvedValue(544_022_296_328n);
    payoutMock.mockResolvedValue(price && { price, observedAt: observedAt - 9 });
    const rows = await fetchFiatTokens({ [susd.geckoId]: { usd: 1.11, usd_market_cap: 713_984, last_updated_at: observedAt } });
    const row = rows.find(({ id }) => id === susd.id)!, unavailable = { circulating: {}, supplySource: "onchain-supply-withheld" };
    expect(row).toMatchObject(price
      ? { price: 1.11, circulating: { peggedUSD: expect.closeTo(624_332.82, 1) }, valuationPriceUsd: price, valuationObservedAtSec: observedAt - 9 }
      : unavailable);
    await overlayFallbackCuratedAggregateSupply([row]);
    expect(row).toMatchObject(unavailable);
  });

  it.each([1.0349854, null])("values Lorenzo sUSD1+ at its contract NAV %s, never at CoinGecko's cap or quote", async (nav) => {
    const lorenzo = WORKER_TRACKED_META_BY_ID.get("susd1plus-lorenzo")!;
    FIAT_CG_METAS.push(lorenzo);
    try {
      fetchWithRetryMock.mockImplementation(emptyPrices);
      vi.mocked(evmRpc.fetchEvmUint256AtBlock).mockImplementation(async (chain) =>
        ({ bsc: 100n, ethereum: 10n, plume: 5n })[chain as string]! * 10n ** 18n);
      resolveVaultNavSupplyPriceMock.mockImplementation(async (id) =>
        id === lorenzo.id && nav ? { price: nav, observedAt: observedAt - 9, source: "protocol-redeem" } : null);
      const unavailable = { circulating: {}, supplySource: "onchain-supply-withheld" };
      // A fresh quote stays the coin's own market price; a days-old one is not published. Neither values the stock.
      for (const quotedAt of [observedAt, nowSec - 5 * 86_400]) {
        resolveVaultNavSupplyPriceMock.mockClear();
        const row = (await fetchFiatTokens({
          [lorenzo.geckoId!]: { usd: 1.009, usd_market_cap: 78_048_119, last_updated_at: quotedAt },
        })).find(({ id }) => id === lorenzo.id)!;
        expect(row).toMatchObject(nav ? {
          circulating: { peggedUSD: expect.closeTo(115 * nav, 9) }, circulatingNative: 115,
          valuationPriceUsd: nav, valuationObservedAtSec: observedAt - 9,
          supplySource: "onchain-total-supply", supplyObservedAt: observedAt, supplyObservedAtKind: "pinned-state",
          chainCirculating: { BSC: { chainId: "bsc" }, Ethereum: { chainId: "ethereum" }, Plume: { chainId: "plume" } },
        } : unavailable);
        expect(row.price).toBe(quotedAt === observedAt ? 1.009 : null);
        expect(resolveVaultNavSupplyPriceMock.mock.calls.filter(([id]) => id === lorenzo.id)).toHaveLength(1);
      }
    } finally { FIAT_CG_METAS.pop(); }
  });

  async function readHbd(supply: number | null, previous?: object) {
    fetchHiveHbdProtocolSupplyMock.mockImplementation(async () => {
      if (supply == null) throw new Error("nodes disagree");
      return { supply, observedAt };
    });
    fetchWithRetryMock.mockImplementation(emptyPrices);
    const assets = await fetchFiatTokens({
      [hbd.geckoId]: { usd: 1.53, usd_market_cap: 99_000_000, last_updated_at: observedAt },
    }, undefined, undefined, undefined, undefined, new Map(previous && [[hbd.id, { ...hbd, ...previous }]]));
    return assets.find(row => row.id === hbd.id)!;
  }

  it("values HBD native supply at its last published price, never at CoinGecko's cap", async () => {
    expect(await readHbd(1_000, { price: 0.9, priceObservedAt: observedAt })).toMatchObject({
      circulating: { peggedUSD: 900 }, price: null, valuationPriceUsd: 0.9, valuationObservedAtSec: observedAt,
      supplySource: "onchain-circulating-supply", supplyObservedAt: observedAt, chains: ["Hive"], chainCirculating: {},
    });
    expect(fetchHiveHbdProtocolSupplyMock).toHaveBeenCalledWith(hbd.liveReservesConfig, expect.any(AbortSignal));
  });

  it("keeps HBD's market valuation for a day, then carries the last figure, never par", async () => {
    const row = { circulating: { peggedUSD: 900 }, valuationPriceUsd: 0.9, valuationObservedAtSec: nowSec - 86_000 };
    expect((await readHbd(0, row)).circulating).toEqual({ peggedUSD: 0 });
    expect(await readHbd(1_000, { ...row, valuationObservedAtSec: nowSec - 87_000 })).toBeUndefined();
    expect(await readHbd(1_000)).toMatchObject({ circulating: {}, supplySource: "onchain-supply-withheld" });
  });

  it("carries HBD at the newest published price for seven days, then keeps the row without a supply", async () => {
    const previous = { ...await readHbd(1_000, { price: 0.9, priceObservedAt: observedAt }), price: 0.8, priceObservedAt: nowSec };
    const restore = (row: object, at = nowSec) => {
      const { assets, droppedIds } = restoreMissingTrackedAssets([], new Map([[hbd.id, { ...previous, ...row }]]), at);
      expect(droppedIds).not.toContain(hbd.id);
      return assets.find(({ id }) => id === hbd.id);
    };
    const carried = { circulating: { peggedUSD: 800 }, valuationPriceUsd: 0.8, valuationObservedAtSec: nowSec, supplyObservedAt: observedAt, supplyRestored: true };
    expect(restore({})).toMatchObject(carried);
    expect(restore({ ...carried, price: null }, nowSec + 6 * 86_400)).toMatchObject(carried);
    const unavailable = { price: null, circulating: {}, supplySource: "onchain-supply-withheld" };
    expect(restore({}, nowSec + 7 * 86_400)).toMatchObject(unavailable);
    // The undated $1 of rows from before Pricing 7.72 is no market price.
    const nominal = { price: null, circulating: { peggedUSD: 1_000 }, valuationPriceUsd: 1, valuationObservedAtSec: undefined };
    expect(restore(nominal)).toMatchObject(unavailable);
    expect(restore({ ...nominal, price: 0.8 })).toMatchObject(carried);
  });

  it("withholds HBD on a native read failure despite a CoinGecko cap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await readHbd(null)).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"reason":"hive-native-supply-unavailable"'));
    } finally {
      warn.mockRestore();
    }
  });

  it("publishes USTB from its configured supplemental source when the DefiLlama list omits it", async () => {
    const marketCap = 84_341_804.96;
    fetchWithRetryMock.mockResolvedValueOnce(jsonResponse({ coins: {
      [`coingecko:${ustb.geckoId}`]: { price: 1.16, timestamp: nowSec - 60 },
    } }));

    const result = await fetchFiatTokens({ [ustb.geckoId!]: { usd: 1.15, usd_market_cap: marketCap, last_updated_at: nowSec } });

    expect(result.find((asset) => asset.id === ustb.id)).toMatchObject({
      id: ustb.id, price: 1.16, priceSource: "coingecko-mirror", priceObservedAt: nowSec - 60, priceObservedAtMode: "upstream",
      supplySource: "coingecko-fallback", supplyObservedAt: nowSec, circulating: { peggedUSD: marketCap }, circulatingNative: marketCap / 1.15,
      valuationPriceUsd: 1.15, valuationObservedAtSec: nowSec, chainCirculating: {},
    });
    // The shared fixture still probes unpriced plain-par ftUSD, never USTB.
    expect(probeTrackedTokenSupplyMock.mock.calls.map(([meta]) => meta.id)).toEqual(["ftusd-flying-tulip"]);
  });

  it("publishes DefiLlama-delisted reUSD from its CoinGecko supplemental source", async () => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    const result = await fetchFiatTokens({ [reusd.geckoId!]: { usd: 1.11, usd_market_cap: 351_324_232.3378745, last_updated_at: nowSec } });
    expect(result.find((asset) => asset.id === reusd.id))
      .toMatchObject({ id: reusd.id, price: 1.11, priceSource: "coingecko", priceObservedAt: nowSec, circulating: { peggedUSD: expect.any(Number) } });
  });

  it.each([usyc, buidl])("values $id native stock instead of its CoinGecko cap", async (meta) => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    supplyReads();
    const asset = (await fetchFiatTokens({ [meta.geckoId!]: { usd: 1.14, usd_market_cap: coinGeckoCap, last_updated_at: nowSec } }))
      .find((row) => row.id === meta.id)!;
    expect(asset).toMatchObject({
      id: meta.id, price: 1.14, priceSource: "coingecko", priceObservedAt: nowSec, supplySource: "onchain-total-supply", supplyObservedAt: expect.any(Number),
      chainCirculating: { Ethereum: { chainId: "ethereum" }, BSC: { chainId: "bsc" }, Solana: { chainId: "solana" },
        ...(meta === usyc ? { Arc: { chainId: "arc", current: 0 } } : {}) },
    });
    expect(asset).not.toHaveProperty("chainPartition");
    expect(asset).not.toHaveProperty("supplyUnavailableReason");
    expect(asset.circulating?.peggedUSD).toBeCloseTo((meta === usyc ? 2_010_000_000 : 3_910_000_007) * 1.14, meta === usyc ? 6 : 4);
    expect(asset.circulating?.peggedUSD).not.toBe(coinGeckoCap);
    expect(asset.chainCirculating?.Ethereum?.current).toBeCloseTo((meta === usyc ? 1_900_000_000 : 3_800_000_000) * 1.14, 6);
    expect(asset.chainCirculating?.BSC?.current).toBeCloseTo(100_000_000 * 1.14, 6);
    expect(asset.chainCirculating?.Solana?.current).toBeCloseTo(10_000_000 * 1.14, 6);
  });

  it.each([[false, 100, 0], [true, 100, 0], [false, 0.005, -3600], [false, 0.998, 601], [null, 1, 0], [undefined, 1, 0]] as const)("rejects BUIDL quote before repricing (%s/%s/%s)", async (outage, usd, offset) => {
    supplyReads();
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    vi.spyOn(Date, "now").mockReturnValue((nowSec + 2) * 1000);
    const prior = new Map([[buidl.id, { price: usd, source: "curve-onchain", confidence: "high" as const,
      observedAt, updatedAt: observedAt, agreeSources: [] }]]);
    const asset = (await fetchFiatTokens({ [buidl.geckoId]: {
      usd, last_updated_at: nowSec + offset,
    } }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, nowSec, outage == null ? null : prior))
      .find(row => row.id === buidl.id)!;
    if (outage === true || outage === null) await overlayFallbackCuratedAggregateSupply([asset], undefined, undefined, undefined, undefined, outage === null ? null : prior);
    const input = { assets: [asset], validationContexts: createValidationContextResolver(), previousTrustedPrices: prior, logLabel: "test" };
    applyConsensusResults({ ...input, primaryPriceResults: new Map(), syncStartSec: nowSec, reason: "primary" });
    prevalidatePrices(input);
    expect([asset.price, asset.circulating]).toEqual([outage == null ? 1 : null, {}]);
    Object.assign(asset, { price: 1, priceSource: "curve-onchain", priceConfidence: "high",
      priceObservedAt: nowSec, priceObservedAtMode: "upstream" });
    prevalidatePrices(input);
    expect([asset.price, asset.circulating]).toEqual([1, {}]);
    vi.restoreAllMocks();
  });

  it.each([usyc, buidl])("withholds $id supply instead of its CoinGecko cap", async (meta) => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    const result = await fetchFiatTokens({ [meta.geckoId!]: { usd: 1.14, usd_market_cap: coinGeckoCap, last_updated_at: nowSec } });
    expect(result.find((row) => row.id === meta.id)).toEqual(expect.objectContaining({
      id: meta.id, price: 1.14, priceSource: "coingecko", priceObservedAt: nowSec,
      supplySource: "onchain-supply-withheld", supplyUnavailableReason: undefined, circulating: {},
      chainCirculating: Object.fromEntries(meta.contracts.map(c => [CHAIN_META[c.chain].name, { chainId: c.chain, current: null }])),
    }));
    if (meta.id === buidl.id) {
      expect(evmRpc.fetchEvmUint256AtBlock).toHaveBeenCalledWith(
        "ethereum", buidl.contracts[0].address, expect.any(String), 100,
        expect.objectContaining({ stateBlockHash: `0x${"1".repeat(64)}` }),
      );
    } else {
      expect(probeTrackedTokenSupplyMock.mock.calls.some(([probe]) => probe?.id === meta.id)).toBe(true);
    }
  });

  it("does not invent USTB supply or par when its current market observations are unavailable", async () => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    expect((await fetchFiatTokens({})).find((asset) => asset.id === ustb.id)).toBeUndefined();
    expect(probeTrackedTokenSupplyMock.mock.calls.map(([meta]) => meta.id)).toEqual(["ftusd-flying-tulip"]);
  });

  it("publishes unavailable sFRAX despite a fresh positive CG cap and preserves independent price", async () => {
    FIAT_CG_METAS.push({
      ...FIAT_CG_METAS[0]!, id: "sfrax-frax", name: "Staked FRAX", symbol: "sFRAX", geckoId: "fixture-unreconciled-sfrax",
      flags: { ...FIAT_CG_METAS[0]!.flags, yieldBearing: true, navToken: true },
    });
    try {
      fetchWithRetryMock.mockImplementationOnce(emptyPrices);
      const result = await fetchFiatTokens({
        "fixture-unreconciled-sfrax": { usd: 1.14, usd_market_cap: 99_999_999, last_updated_at: nowSec },
      });
      const held = result.find(({ id }) => id === "sfrax-frax")!;
      expect(held).toMatchObject({
        circulating: {}, supplySource: "onchain-supply-withheld", supplyUnavailableReason: "economic-float-unreconciled",
        price: 1.14, priceObservedAt: nowSec,
      });
      expect(held.supplyObservedAt).toBeUndefined();
      expect(held.supplyRestored).toBeUndefined();
      expect(probeTrackedTokenSupplyMock.mock.calls.filter(([meta]) => meta?.id === "sfrax-frax")).toHaveLength(0);
      expect(resolveVaultNavSupplyPriceMock.mock.calls.filter(([id]) => id === "sfrax-frax")).toHaveLength(0);
    } finally {
      FIAT_CG_METAS.pop();
    }
  });

  it("values msUSD, AUSD, MAI and M only at a dated quote, never at a nominal dollar", async () => {
    const metas = [msusd, ausd, mai, m];
    FIAT_CG_METAS.push(...metas.map((meta) => ({ ...meta, flags: { ...meta.flags, pegCurrency: "USD" } }) as unknown as (typeof FIAT_CG_METAS)[number]));
    try {
      const undated = Object.fromEntries([msusd, ausd, mai].map(({ geckoId }) => [`coingecko:${geckoId}`, { price: 0.86 }]));
      fetchWithRetryMock.mockImplementation(async () => jsonResponse({ coins: undated }));
      const supply = vi.mocked(evmRpc.fetchEvmUint256AtBlock).mockImplementation(async (_chain, _to, data) =>
        (data === TOTAL_SUPPLY_SELECTOR ? 100n : 1n) * 10n ** 18n);
      const read = async (usd?: number) => (await fetchFiatTokens(usd ? { [msusd.geckoId]: { usd, last_updated_at: nowSec } } : {},
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, nowSec, new Map())).slice(-4);
      expect((await read(0.83))[0]).toMatchObject({ supplySource: "onchain-circulating-supply", valuationPriceUsd: 0.83 });
      supply.mockClear();
      expect(await read()).toEqual(metas.map(({ id }) =>
        expect.objectContaining({ id, price: null, circulating: {}, supplySource: "onchain-supply-withheld" })));
      expect(supply.mock.calls.filter(([, to]) => metas.some(({ contracts }) => contracts.some(({ address }) => address === to)))).toEqual([]);
    } finally { FIAT_CG_METAS.splice(-4); }
  });

  it("withholds wm-m0 rather than publishing CoinGecko fallback", async () => {
    FIAT_CG_METAS.push({ ...wm, flags: { ...wm.flags, pegCurrency: "USD", yieldBearing: false, navToken: false } } as (typeof FIAT_CG_METAS)[number]);
    try {
      fetchWithRetryMock.mockImplementationOnce(emptyPrices);
      const res = await fetchFiatTokens({ "wrappedm-by-m0": { usd: 1, usd_market_cap: 7e7, last_updated_at: nowSec } });
      expect(res.find((r) => r.id === "wm-m0")).toMatchObject({ circulating: {}, supplySource: "onchain-supply-withheld" });
    } finally { FIAT_CG_METAS.pop(); }
  });

  it("retains the EURQ cap without converting it at a rejected FX quote", async () => {
    fetchWithRetryMock.mockImplementation(emptyPrices);
    FIAT_CG_METAS.push({ ...FIAT_CG_METAS[0]!, id: "eurq-quantoz", geckoId: "eurq", contracts: [],
      flags: { ...FIAT_CG_METAS[0]!.flags, pegCurrency: "EUR", navToken: false, yieldBearing: false } });
    try {
      const rates = { peggedEUR: 1.1 };
      const rows = await fetchFiatTokens({ eurq: { usd: 0.3, usd_market_cap: 1e8, last_updated_at: nowSec } },
        undefined, undefined, rates, undefined, undefined, undefined, undefined, nowSec, new Map(), undefined,
        { rates, type: "fresh", updatedAt: nowSec });
      expect(rows.find(row => row.id === "eurq-quantoz")).toMatchObject({
        circulating: { peggedEUR: 1e8 }, circulatingNative: null, valuationPriceUsd: null, valuationObservedAtSec: null,
      });
    } finally { FIAT_CG_METAS.pop(); }
  });

  it("checks Movement once when no pinned reserve observation is available", async () => {
    const meta = WORKER_TRACKED_META_BY_ID.get("usdcx-movement")!;
    const ledger = vi.spyOn(await import("../../../../lib/chain-observation"), "fetchMoveFungibleAssetSupply").mockResolvedValue(null);
    FIAT_CG_METAS.push(meta);
    try {
      fetchWithRetryMock.mockImplementation(emptyPrices);
      const rows = await fetchFiatTokens({
        [meta.geckoId!]: { usd: 1, usd_market_cap: 100, last_updated_at: nowSec },
      }, undefined, buildChainRpcs());
      expect(ledger).toHaveBeenCalledOnce();
      expect(rows.find(t => t.id === meta.id)?.supplySource).toBe("onchain-supply-withheld");
    } finally { FIAT_CG_METAS.pop(); }
  });

  it("counts all five Legacy sUSDC vaults even with a fresh Ethereum-only cap, or withholds the total", async () => {
    const legacySpark = WORKER_TRACKED_META_BY_ID.get("susdc-spark-v1")!;
    FIAT_CG_METAS.push(legacySpark);
    try {
      fetchWithRetryMock.mockImplementation(emptyPrices);
      const read = async () => (await fetchFiatTokens({
        [legacySpark.geckoId!]: { usd: 1.125, usd_market_cap: 4.5, last_updated_at: nowSec },
      })).find(({ id }) => id === legacySpark.id);
      const units = 4n * 10n ** 18n;
      let active = 0, peak = 0;
      const rpc = vi.mocked(evmRpc.fetchEvmUint256AtBlock).mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return units;
      });
      const complete = await read();
      expect(complete).toMatchObject({
        price: 1.125, circulatingNative: 20, circulating: { peggedUSD: 22.5 },
        supplySource: "onchain-total-supply", supplyObservedAt: observedAt, supplyObservedAtKind: "pinned-state",
      });
      expect(Object.keys(complete!.chainCirculating!)).toHaveLength(5);
      expect(peak).toBe(1);
      rpc.mockImplementation(async chain => chain === "arbitrum" ? null : units);
      expect(await read()).toMatchObject({ price: 1.125, circulating: {}, supplySource: "onchain-supply-withheld" });
      vi.useFakeTimers();
      try {
        rpc.mockImplementationOnce((_chain, _to, _data, _block, options) => new Promise((_resolve, reject) =>
          options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason))));
        const late = read();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await late).toMatchObject({ price: 1.125, supplySource: "onchain-supply-withheld" });
      } finally { vi.useRealTimers(); }
    } finally { FIAT_CG_METAS.pop(); }
  });

  it("keeps fresh CoinGecko market cap when its on-chain partition cannot be read", async () => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    const result = await fetchFiatTokens({ "flying-tulip-usd": { usd: 1, usd_market_cap: 868_459.9588768134, last_updated_at: nowSec } });

    expect(result.map((asset) => asset.id)).toEqual(["ftusd-flying-tulip", buidl.id, usyc.id, susd.id, usd3.id]);
    expect(result.find((asset) => asset.id === "ftusd-flying-tulip")).toMatchObject({
      supplySource: "coingecko-fallback", supplyObservedAt: nowSec, circulating: { peggedUSD: 868_459.9588768134 }, chainCirculating: {},
    });
    expect(result.find((asset) => asset.id === usyc.id)).toMatchObject({ price: null, circulating: {}, supplySource: "onchain-supply-withheld" });
    expect(probeTrackedTokenSupplyMock).not.toHaveBeenCalled();
    expect(fetchErc20TotalSupplyMock).toHaveBeenCalledTimes(1);
  });

  it("uses curated aggregate on-chain supply when CoinGecko market cap is stale", async () => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, { chain }) =>
      ({ ethereum: 1_884_739_402_999n, sonic: 37_578_423_196n, bsc: 15_179_716_900n })[chain as string] ?? null);
    const result = await fetchFiatTokens({ "flying-tulip-usd": { usd: 1, usd_market_cap: 868_459.9588768134, last_updated_at: nowSec - 7 * 86_400 } });

    expect(result.map((asset) => asset.id)).toEqual(["ftusd-flying-tulip", buidl.id, usyc.id, susd.id, usd3.id]);
    const ftusd = result.find((asset) => asset.id === "ftusd-flying-tulip")!;
    expect(ftusd.chainCirculating?.Ethereum).not.toHaveProperty("circulatingPrevDay");
    expect(ftusd).toMatchObject({ id: "ftusd-flying-tulip", supplySource: "onchain-total-supply", supplyObservedAt: expect.any(Number),
      circulating: { peggedUSD: 1_937_497.543095 }, chainCirculating: { Ethereum: { current: 1_884_739.402999 }, Sonic: { current: 37_578.423196 }, BSC: { current: 15_179.7169 } } });
    expect(probeTrackedTokenSupplyMock).toHaveBeenCalledTimes(3);
  });

  it("binds native syrupUSDT rows to the first actual census read", async () => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    const clock = vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);
    probeTrackedTokenSupplyMock.mockImplementation(async (meta, input) => {
      if (meta?.id !== syrup.id) return null;
      clock.mockReturnValue((nowSec + 4) * 1000);
      return input.chain === "ethereum" ? 100_000_000n : 10_000_000n;
    });
    const assets = await fetchFiatTokens({ syrupusdt: { usd: 1.12, last_updated_at: nowSec } });
    const list = StablecoinListResponseSchema.parse(normalizeStablecoinsPayload({ peggedAssets: assets }));
    const asset = list.peggedAssets.find(row => row.id === syrup.id)!;
    expect(asset.chainPartition).toBeUndefined();
    const wrongField = { ...asset, chainPartition: asset.nativeChainPartition, nativeChainPartition: undefined };
    const share = { basis: "onchain-share", admission: "entered", ratio: 1, observedAt: nowSec, onchainUsd: 1 };
    for (const row of [wrongField, { ...asset, chainPartition: share }, { ...asset, supplyObservedAt: undefined }]) {
      expect(StablecoinListResponseSchema.safeParse({ peggedAssets: [row] }).success).toBe(false);
    }
    expect(asset).toMatchObject({ supplySource: "onchain-total-supply",
      nativeChainPartition: { basis: "onchain-native", admission: "entered", observedAt: nowSec, ratio: 1 } });
    const rows = Object.fromEntries(Object.entries(asset.chainCirculating).map(([label, r]) => [label, { current: r.current! }]));
    expect(Object.keys(rows)).toHaveLength(5);
    const captured = captureChainSplitProvenance([asset], { [syrup.id]: rows }, nowSec - 1, nowSec + 4);
    expect(captured.chainSplitProvenanceById[syrup.id]).toEqual({
      basis: "onchain-native", admission: "entered", originalSplitSec: nowSec, sourceUpdatedAtSec: nowSec - 1,
      chainRowsSha256: asset.nativeChainPartition!.chainRowsSha256,
    });
    const outage = { ...assets.find(row => row.id === syrup.id)!, nativeChainPartition: undefined, supplyRestored: true };
    await overlayFallbackCuratedAggregateSupply([outage]);
    expect(outage).toMatchObject({ nativeChainPartition: { observedAt: nowSec + 4, admission: "entered" } });
    expect(outage.supplyRestored).toBeUndefined();
    clock.mockRestore();
  });

  it("publishes DUSD from its Ethereum-canonical roster when the CoinGecko cap is stale", async () => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, { chain }) =>
      ({ ethereum: 1_557_829_462_801_000_000_000_000n, ink: 14_928_115_493_000_000_000_000n })[chain as string] ?? null);    const row = (await fetchFiatTokens({ [dusd.geckoId!]: { usd: 1.12, usd_market_cap: 1_761_714.26, last_updated_at: nowSec - 25 * 60 * 60 } }))
      .find((asset) => asset.id === dusd.id);
    expect(row).toMatchObject({ price: null, priceSource: undefined, supplySource: "onchain-total-supply" });
    // USD values: Ink is reallocated out of the Ethereum total, not summed.
    expect(row?.circulating?.peggedUSD).toBeCloseTo(1_557_829.462801 * 1.12, 4);
    expect(row?.chainCirculating?.Ethereum?.current).toBeCloseTo((1_557_829.462801 - 14_928.115493) * 1.12, 4);
    expect(row?.chainCirculating?.Ink?.current).toBeCloseTo(14_928.115493 * 1.12, 4);
  });

  it.each([["defillama-contract", 1.2], ["coingecko", 1.19]])("values USD3's exact chain stock from %s", async (priceSource, price) => {
    // Past the mirror's 15 minutes.
    const coins = price === 1.2 ? { [`ethereum:${usd3.contracts[0]!.address}`]: { price, symbol: "USD3", timestamp: nowSec - 1_000, confidence: 0.99 } } : {};
    fetchWithRetryMock.mockImplementation(async () => jsonResponse({ coins }));
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) => input.chain === "ethereum" ? 95_000_000_000_000n : null);
    fetchErc20TotalSupplyMock.mockResolvedValue(1_000_000_000_000n);
    const cg = { [usd3.geckoId]: { usd: 1.19, usd_market_cap: 1e9, last_updated_at: nowSec } };
    const rows = await fetchFiatTokens(cg, undefined, undefined, undefined, undefined, undefined, undefined, undefined, nowSec, new Map());
    const row = rows.find((asset) => asset.id === usd3.id);
    expect(row).toMatchObject({ priceSource, supplySource: "onchain-total-supply", circulatingNative: 95_000_000 });
    // Base's locked copy comes out of the Ethereum row.
    expect([row?.chainCirculating?.Ethereum?.current, row?.chainCirculating?.Base?.current]).toEqual([94e6 * price, 1e6 * price]);
  });

  it("skips NAV supply fallback when the price lane is missing instead of par-valuing", async () => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    expect(await fetchFiatTokens({ susds: { usd_market_cap: 0 } })).toEqual(withheld);
    expect(probeTrackedTokenSupplyMock.mock.calls.filter(([meta]) => meta?.id === "susds-sky")).toHaveLength(0);
  });

  it("reports AA's missing admitted NAV separately from an unreadable totalSupply", async () => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await fetchFiatTokens({});
      expect(result.find((asset) => asset.id === aa.id)).toBeUndefined();
      expect(probeTrackedTokenSupplyMock.mock.calls.filter(([meta]) => meta?.id === aa.id)).toHaveLength(0);
      expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({
        event: "supplemental-supply-withheld",
        metadata: expect.objectContaining({ stablecoinId: aa.id, reason: "nav-price-unavailable" }),
      }));
    } finally {
      warn.mockRestore();
    }
  });

  it.each([true, false])("protocol-redeem NAV supply available=%s", async (available) => {
    fetchWithRetryMock.mockImplementationOnce(emptyPrices);
    if (available) {
      probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) => input.chain === "ethereum" ? 3_000_000n * 10n ** 18n : null);
      resolveVaultNavSupplyPriceMock.mockResolvedValue({
        price: 1.04, source: "protocol-redeem", confidence: "high", observedAt: nowSec - 60, observedAtMode: "local_fetch",
        metadata: { inheritedFrom: "usdc-circle" },
      });
    }
    const previousAssetsById = new Map([["usdc-circle", { id: "usdc-circle", name: "USDC", symbol: "USDC" }]]);
    const result = await fetchFiatTokens({ susds: { usd_market_cap: 0 } },
      undefined, undefined, undefined, undefined, previousAssetsById);
    if (available) {
      const susds = result.find((asset) => asset.id === "susds-sky");
      expect(susds).toMatchObject({
        id: "susds-sky", price: null, circulating: { peggedUSD: 3_120_000 },
        chainCirculating: { Ethereum: { current: 3_120_000, chainId: "ethereum" } },
      });
      expect(susds?.priceSource).toBeUndefined();
      expect([susds?.supplyObservedAt, susds?.supplyObservedAtKind]).toEqual([observedAt, "pinned-state"]);
    } else {
      expect(result).toEqual(withheld);
      expect(["susds-sky", aa.id, buidl.id].map((id) => resolveVaultNavSupplyPriceMock.mock.calls.filter(([called]) => called === id).length)).toEqual([1, 1, 0]);
    }
  });

  it.each([
    ["stale", -14_401], ["future", 660], ["invalid", "not-a-clock"], ["null", null],
  ])("cannot publish a %s scanner quote through supplemental intake and consensus carry", async (_label, clock) => {
    scanner(typeof clock === "number" ? nowSec + clock : clock);
    const supplementalAssets = await fetchFiatTokens({});
    expect(supplementalAssets.find((asset) => asset.id === "zsd-zephyr-protocol")?.supplyObservedAt).toBeNull();
    const assets = normalizeStablecoinsPayload({ peggedAssets: supplementalAssets }).peggedAssets;
    const validationContexts = createValidationContextResolver();
    applyConsensusResults({
      assets, primaryPriceResults: new Map(), validationContexts, syncStartSec: nowSec, reason: "primary",
    });
    const zsd = assets.find((asset) => asset.id === "zsd-zephyr-protocol")!;
    expect(zsd).toMatchObject({
      price: null, priceConfidence: null, priceObservedAt: null, priceUpdatedAt: null,
      priceSyncedAt: null, circulating: { peggedUSD: 1_000 },
    });
    expect(zsd).not.toHaveProperty("supplyObservedAt");
    expect(validatePublishedAssetPrice({ asset: zsd, validationContext: validationContexts.get(zsd) }).accepted).toBe(false);
    expect(assets.some((asset) => asset.id === "zys-zephyr-protocol")).toBe(false);
  });

  it.each(["fresh", "undated", "preferred"] as const)("retains the %s price lane through supplemental publication", async (lane) => {
    const observedAt = nowSec - 60;
    scanner(lane === "undated" ? undefined : lane === "preferred" ? nowSec - 14_401 : observedAt);
    const assets = normalizeStablecoinsPayload({
      peggedAssets: await fetchFiatTokens(lane === "preferred" ? {
        "zephyr-protocol-stable-dollar": { usd: 0.998, last_updated_at: observedAt },
      } : {}),
    }).peggedAssets;
    const validationContexts = createValidationContextResolver();
    applyConsensusResults({
      assets, primaryPriceResults: new Map(), validationContexts, syncStartSec: nowSec, reason: "primary",
    });
    const zsd = assets.find((asset) => asset.id === "zsd-zephyr-protocol")!;
    expect(zsd).toMatchObject({
      price: lane === "preferred" ? 0.998 : 1.003,
      priceSource: lane === "preferred" ? "coingecko" : "zephyr-scanner",
      priceObservedAt: lane === "undated" ? null : observedAt,
      priceObservedAtMode: lane === "undated" ? null : "upstream",
      circulating: { peggedUSD: lane === "preferred" ? 998 : 1_000 },
    });
    expect(validatePublishedAssetPrice({ asset: zsd, validationContext: validationContexts.get(zsd) }).accepted).toBe(true);
    if (lane !== "preferred") {
      expect(assets.find((asset) => asset.id === "zys-zephyr-protocol")).toMatchObject({
        price: 1.9, priceObservedAt: lane === "undated" ? null : observedAt, circulating: { peggedUSD: 380 },
      });
    }
  });
});

describe("fiat CoinGecko NAV continuity", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  it("retains fresh CoinGecko supply when an issuer perimeter refuses only its on-chain roster", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({ coins: {} }))));
    const nowSec = Math.floor(Date.now() / 1000), marketCap = 1_798_801_917.8;
    const rows = await fetchFiatTokens({ [eutbl.geckoId]: {
      usd: 1.14, usd_market_cap: marketCap, last_updated_at: nowSec,
    } });
    const row = rows.find((asset) => asset.id === eutbl.id)!;
    expect(row).toMatchObject({ id: eutbl.id, supplySource: "coingecko-fallback", supplyObservedAt: nowSec,
      circulating: { peggedEUR: marketCap }, chainCirculating: {},
    });
    expect(reviewedOnchainSupplyHoldFields(row, nowSec)).toBeNull();
  });
});
