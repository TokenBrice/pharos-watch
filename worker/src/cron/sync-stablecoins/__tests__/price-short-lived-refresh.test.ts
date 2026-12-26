import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { SOLANA_MINT_BY_ID as mints } from "../enrich-prices-pass-common";
import * as dlPass from "../enrich-prices-defillama-pass";
import * as jupPass from "../enrich-prices-jupiter-pass";
import * as providers from "../../../lib/pricing-provider-lifecycle";
import * as exclusions from "../../../lib/defillama-contract-quote-exclusions";
import { runShortLivedPriceRefresh as refresh } from "../price-short-lived-refresh";
import { resolveStablecoinPriceGapReviews } from "../../../lib/stablecoin-publication-coverage";
import { applyResolvedPrice } from "../enrich-prices-shared";
import { makePeggedAsset as asset } from "./_fixtures";

const mockContracts = () => vi.spyOn(dlPass, "runDlContractPasses").mockResolvedValue(noContracts);
const mockPasses = () => ({
  contracts: mockContracts(),
  jupiter: vi.spyOn(jupPass, "runJupiterPass").mockResolvedValue(empty),
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const now = 1_800_000_000;
const empty = { resolved: 0, failures: [] };
const noContracts = { ...empty, pass1: 0, pass1b: 0 };
const absent = (id: string) => asset({ id, price: null });
const dl = "defillama-contract";
const m = "m-m0";
const usdk = "usdk-kast";
const xo = "xo-exodus";
const address = "coingecko-onchain-address";
const pair = [address, dl];
const priced = (id: string, priceSource: string) =>
  asset({ id, price: 1, priceSource, priceConfidence: "fallback", priceObservedAt: now });
const single = (id: string) => asset({ ...priced(id, "coingecko"), priceConfidence: "single-source",
  consensusSources: ["coingecko"], agreeSources: ["coingecko"] });
const upstreamSingle = (id: string) => asset({ ...single(id), priceObservedAtMode: "upstream" });

describe("short-lived fallback refresh", () => {
  it("refreshes serially without mutating publication", async () => {
    const { contracts, jupiter } = mockPasses();
    const key = "isDefiLlamaContractQuoteExcluded";
    const isExcluded = exclusions[key];
    vi.spyOn(exclusions, key)
      .mockImplementation(id => id === "iusd-indigo-protocol" || isExcluded(id));
    const undated = asset({ id: "alusdb-alchemix", price: 0.99, priceSource: "defillama",
      priceConfidence: "single-source", priceSyncedAt: now, address: "ethereum:0xwrong" });
    const assets = [
      priced(m, dl), priced(xo, "jupiter"),
      priced("usdc-circle", "coingecko"), absent(usdk),
      undated, { ...undated, id: "iusd-indigo-protocol" }, absent("not-tracked"),
    ];
    contracts.mockImplementation(async (cohort) => {
      expect(cohort.map(a => a.id)).toEqual([m, usdk, undated.id]);
      expect(cohort[2].address).toBeUndefined();
      expect(cohort.every(a => a.price == null)).toBe(true);
      applyResolvedPrice(cohort[0], .997, dl, "single-source", now + 10, "upstream");
      return { ...noContracts, resolved: 1, pass1: 1 };
    });
    jupiter.mockImplementation(async (cohort) => {
      expect(cohort.map(a => a.id)).toEqual([xo, usdk]);
      applyResolvedPrice(cohort[0], .999, "jupiter", "fallback", now + 20);
      return { resolved: 1, failures: [] };
    });
    const chainRpcs = new Map();
    const result = await refresh({ assets, jupiterApiKey: "test-key", chainRpcs });
    expect(contracts).toHaveBeenCalledBefore(jupiter);
    expect(jupiter).toHaveBeenCalledWith(expect.any(Array), undefined, undefined,
      expect.any(AbortSignal), "test-key", chainRpcs, undefined);
    expect(result.observations).toEqual([
      { id: m, source: dl, price: 0.997, observedAt: now + 10, observedAtMode: "upstream" },
      { id: xo, source: "jupiter", price: 0.999, observedAt: now + 20, observedAtMode: "local_fetch" },
    ]);
    expect([assets[0].price, assets[1].price, assets[3].price]).toEqual([1, 1, null]);
  });

  it("requires current ownership for reviewed gaps", async () => {
    const { contracts, jupiter } = mockPasses();
    expect(resolveStablecoinPriceGapReviews([m, xo], Date.UTC(2026, 9, 16) / 1000).activeById.size).toBe(0);
    await refresh({
      assets: [
        priced(m, "coingecko+defillama-contract"), priced(xo, "coingecko+jupiter"),
        absent(usdk),
        { ...priced("usda-avalon", dl), price: null },
        { ...priced("dllr-sovryn", "jupiter"), price: null },
        { ...priced("usdn-smardex", "defillama-contract+jupiter"), priceObservedAt: null, priceUpdatedAt: null, priceSyncedAt: null },
        { ...priced("usdo-openeden", address), agreeSources: pair },
        { ...priced("aid-gaib", address), agreeSources: pair },
        { ...priced("usdt-tether", address), priceConfidence: "low", consensusSources: pair },
        { ...single("usdc-circle"), consensusSources: ["coingecko", dl, "jupiter"] },
      ],
      reviewedGapIds: new Set([m, xo, usdk, "usda-avalon", "dllr-sovryn", "usdn-smardex", "aid-gaib"]),
    });
    const missing = (id: string) => expect.objectContaining({ id, price: null });
    expect(contracts).toHaveBeenCalledWith(
      [m, "usdo-openeden", "usdt-tether"].map(missing),
      undefined, expect.any(AbortSignal), undefined,
    );
    expect(jupiter).toHaveBeenCalledWith([missing(xo)], undefined, undefined, expect.any(AbortSignal),
      undefined, undefined, undefined);
  });

  it.each([
    [0, 15, 12, 12, { "rpc-cap": 1 }],
    [1, 15, 7, 0, { deadline: expect.any(Number) }],
    [35, 15, 12, 11, { "expired-at-handoff": 1, "rpc-cap": 1 }],
    [50, 0, 0, 0, { capacity: 15 }],
  ] as const)("reserves %i mints before Jupiter checks", async (reserved, selected, reads, admitted, reasons) => {
    mockContracts();
    const slot = now + 540;
    vi.useFakeTimers({ now: slot * 1000 });
    const ids = ["usdc-circle", "usdt-tether", "usdg-paxos", "ausd-agora", usdk, "pyusd-paypal",
      "jupusd-jupiter", "usdu-unitas", "fdusd-first-digital", "usds-sky", "usdp-paxos",
      "cash-phantom", "dusd-standx", "usdtb-ethena", "usx-solstice"];
    const mint = (id: string) => mints.get(id)!;
    const cohort = [...ids, m, "eurc-circle", "usde-ethena"];
    const assets = cohort.map(upstreamSingle);
    assets.at(-1)!.agreeSources = ["coingecko", "kraken"];
    const batch = [...new Set([xo, ...mints.keys()])].filter(id => !cohort.includes(id)).slice(0, reserved);
    const rpc = (matchBody: string, result: number) =>
      ({ match: "solana.com", matchBody, body: { jsonrpc: "2.0", id: 1, result } });
    const fetch = mockFetch([
      { match: "api.jup.ag", body: Object.fromEntries([xo, ...ids].map((id, i) => [mint(id), {
        usdPrice: .998, decimals: i === 2 ? 9 : 6, blockId: 5000 + i, liquidity: i === 3 ? null : 50000,
      }])) },
      rpc("getSlot", 5050), rpc("[5000]", slot - 10),
      ...(reserved === 35 ? [rpc("[5005]", slot - 360), rpc("[5004]", slot - 361)] : []),
      reserved === 1 ? { match: "solana.com", respond: () => ({ stall: true }) } : rpc("getBlockTime", slot - 20),
    ]);
    const pending = refresh({ assets: [...assets, ...batch.map(absent)],
      syncStartSec: slot, jupiterApiKey: "key", reviewedGapIds: new Set(["eurc-circle"]) });
    await vi.advanceTimersByTimeAsync(21_000);
    const { observations, jupiterChecks: rows, jupiterRefresh } = await pending;
    const [quote, head, ...blocks] = fetch.getHistory();
    const requested = batch.concat([...ids].sort().slice(0, selected)).map(mint);
    expect(decodeURIComponent(quote.url)).toBe("https://api.jup.ag/price/v3?ids=" + requested.join(","));
    expect(head.body).toContain("getSlot");
    expect(blocks.map(r => JSON.parse(r.body!))).toMatchObject([
      ...(reserved ? [5000] : []), ...Array.from({ length: reads }, (_, i) => 5015 - i),
    ].map(block => ({ method: "getBlockTime", params: [block] })));
    expect(observations).toEqual(reserved ? [
      { id: xo, source: "jupiter", price: .998, observedAt: slot - 10, observedAtMode: "upstream" },
    ] : []);
    expect(jupiterRefresh).toMatchObject({ failedPasses: [], timedOut: false, checks: { eligible: 15,
      selected, admitted, reasons, rejected: admitted ? 14 - admitted : 0, unknown: admitted ? 1 : 15 } });
    expect(rows?.[0]).toEqual(admitted ?
      { id: ids[14], mint: mint(ids[14]), price: .998, blockId: 5015, observedAt: slot - 20, liquidityUsd: 50000 } : undefined);
    if (reserved === 35) expect(rows?.at(-1)).toMatchObject({ blockId: 5005, observedAt: slot - 360 });
  });

  it("isolates optional failure and keeps the recovery timeout visible", async () => {
    vi.useFakeTimers({ now: now * 1000 });
    const input = { assets: [upstreamSingle("usdc-circle")], syncStartSec: now, jupiterApiKey: "key" };
    vi.spyOn(providers, "isProviderCircuitAllowed").mockResolvedValueOnce(false);
    const fetch = mockFetch([{ match: "api.jup.ag", respond: () => new Response("{") }]);
    for (const reason of ["circuit-open", "provider"]) {
      expect((await refresh(input)).jupiterRefresh.checks?.reasons).toEqual({ [reason]: 1 });
    }
    expect(fetch).toHaveBeenCalledOnce();
    const { jupiter } = mockPasses();
    jupiter.mockRejectedValueOnce(new Error("offline"));
    expect((await refresh(input)).jupiterRefresh.checks?.reasons).toEqual({ "read-error": 1 });
    jupiter.mockImplementationOnce((_a, _fx, _db, signal) => new Promise((_resolve, reject) =>
      signal!.addEventListener("abort", () => reject(signal!.reason))));
    const pending = refresh({ assets: [absent(xo)] });
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await pending).jupiterRefresh).toMatchObject({ timedOut: true, failedPasses: ["jupiter-timeout"] });
  });

  it("continues after a contract failure", async () => {
    const { contracts, jupiter } = mockPasses();
    contracts.mockResolvedValueOnce({ ...noContracts, failures: ["dl-contracts"] });
    const result = await refresh({ assets: [absent(m)] });
    expect(result.contractRefresh.failedPasses).toEqual(["dl-contracts"]);
    expect(jupiter).toHaveBeenCalledOnce();
    expect(result.observations).toEqual([]);
  });

  it("propagates cancellation before Jupiter", async () => {
    const { contracts, jupiter } = mockPasses();
    const caller = new AbortController();
    const reason = new Error("slot lost");
    contracts.mockImplementationOnce(async () => {
      caller.abort(reason);
      throw reason;
    });
    await expect(refresh({ assets: [absent(m)], signal: caller.signal })).rejects.toBe(reason);
    expect(jupiter).not.toHaveBeenCalled();
  });
});
