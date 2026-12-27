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

  it("batches all eligible mints even with no recovery", async () => {
    const fetch = mockFetch([{ match: "api.jup.ag", body: {} }]);
    const result = await refresh({ assets: [...mints.keys()].map(upstreamSingle), syncStartSec: now, jupiterApiKey: "key" });
    const sizes = fetch.getHistory().map(r => new URL(r.url).searchParams.get("ids")!.split(",").length);
    expect(sizes).toEqual([50, result.jupiterRefresh.checks!.eligible - 50]);
    expect(result.jupiterRefresh.checks!.selected).toBe(sizes[0] + sizes[1]);
  });

  it.each([0, 1, 2, 35, 50])("reserves %i mints before Jupiter checks", async reserved => {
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
    const fetch = mockFetch([
      { match: "api.jup.ag", body: Object.fromEntries([xo, ...ids].map((id, i) => [mint(id), {
        usdPrice: .998, decimals: i === 2 ? 9 : 6, blockId: 5000 + i, liquidity: i === 3 ? null : 50000,
      }])) },
      { match: "solana.com", matchBody: "getSlot", body: { jsonrpc: "2.0", id: 1, result: 8050 } },
      { match: "solana.com", respond: async request => {
        type Call = { id: number; params: number[] };
        const body = await request.json() as Call | Call[];
        const reply = ({ id, params: [block] }: Call) => ({ jsonrpc: "2.0", id,
          result: slot - (block === 5000 ? 10 : block === 5005 ? 270 : block === 5004 ? 271 : 20) });
        if (!Array.isArray(body)) return reserved === 2 && body.params[0] !== 5000 ? { stall: true } : Response.json(reply(body));
        if (reserved === 1 || reserved === 2) return new Response("", { status: 400 });
        return Response.json(body.map(reply).reverse());
      } },
    ]);
    const pending = refresh({ assets: [...assets, ...batch.map(absent)],
      syncStartSec: slot, jupiterApiKey: "key", reviewedGapIds: new Set(["eurc-circle"]) });
    await vi.advanceTimersByTimeAsync(21_000);
    const { observations, jupiterChecks: rows, jupiterRefresh } = await pending;
    const calls = fetch.getHistory();
    const requests = calls.filter(r => r.url.includes("api.jup.ag")).map(r => new URL(r.url).searchParams.get("ids")!.split(","));
    expect(requests.map(r => r.length)).toEqual(reserved === 50 ? [50, 16] : reserved === 35 ? [50, 1] : [reserved + 16]);
    expect(requests.flat()).toEqual(batch.concat([...ids, "usde-ethena"].sort()).map(mint));
    expect(calls.filter(r => r.body?.includes("getSlot"))).toHaveLength(1);
    const blocks = calls.filter(r => r.body?.includes("getBlockTime")).map(r => JSON.parse(r.body!));
    expect(observations).toEqual(reserved ? [
      { id: xo, source: "jupiter", price: .998, observedAt: slot - 10, observedAtMode: "upstream" },
    ] : []);
    if (reserved === 2) {
      expect(rows ?? []).toEqual([]);
      expect(blocks.flat().some(r => r.params[0] === 5000)).toBe(true);
      expect(blocks.flat().filter(r => r.params[0] !== 5000).length).toBeGreaterThan(0);
      expect(jupiterRefresh).toMatchObject({ timedOut: false, failedPasses: [], checks: {
        eligible: 17, selected: 17, admitted: 0, rejected: 2, unknown: 15, reasons: { deadline: expect.any(Number) },
      } });
      return;
    }
    expect(blocks.length).toBe(reserved === 1 ? 15 : reserved >= 35 ? 2 : 1);
    expect(new Set(blocks.flat().map(r => r.params[0]))).toEqual(new Set([
      ...(reserved ? [5000] : []), ...ids.map((_, i) => 5001+i).filter(n => ![5002,5003].includes(n)),
    ]));
    const admitted = reserved ? 13 : 12;
    const selected = jupiterRefresh.checks!.selected;
    expect(selected).toBeGreaterThanOrEqual(16);
    expect(jupiterRefresh).toMatchObject({ failedPasses: [], timedOut: false, checks: {
      eligible: selected, admitted, rejected: 3, unknown: selected - admitted - 3, reasons: { "expired-at-handoff": 1 } } });
    expect(rows).toContainEqual({ id: ids[14], mint: mint(ids[14]), price: .998, blockId: 5015,
      observedAt: slot - 20, liquidityUsd: 50000 });
    expect(rows).toContainEqual(expect.objectContaining({ blockId: 5005, observedAt: slot - 270 }));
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
