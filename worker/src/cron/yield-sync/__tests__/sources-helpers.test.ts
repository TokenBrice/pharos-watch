import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HYPEREVM_HISTORY_RPC_URL } from "@shared/lib/evm-rpc-capabilities";
import { BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { fetchHermeticaStakingSource, fetchMetalXSource } from "../sources-optional-native-p3";
import { CHAINLINK_NAV_YIELD_CONFIGS, CHAINLINK_NAV_YIELD_ENABLED_IDS, fetchChainlinkNavReads } from "../sources-chainlink-nav";
import { ON_CHAIN_RATE_CONFIGS } from "../../../lib/yield-config/yield-config-rate-sources";
import type { RpcEndpoint } from "../../../lib/chain-registry";
import { makeChainRpcConfig, makeChainRpcs, registryRpcEndpoint } from "../../../test-helpers/chain-rpc-fixtures.test-support";
import {
  fetchBprotocolLqtyOnlySource,
  fetchCurveScrvusdCurrentRateSource,
  fetchIdleCdoFalconxSource,
  fetchLidoEarnUsdSource,
  fetchLiquityV2StabilityPoolSource,
  fetchMonetrixSusdmSource,
  LIQUITY_V2_SP_CONFIG,
} from "../sources-optional-onchain";
import { createOptionalSourceBudget, loadYieldPriceEvidence, resolveRpcUrls, runTimedOptionalSource } from "../optional-source-runtime";
import { fetchCompoundV3SupplyRates } from "../sources-compound-v3";
import { fetchOnChainRates } from "../sources-onchain-rates";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function supplementalEndpoint(url: string): RpcEndpoint {
  return {
    url,
    operator: "dwellir",
    keyed: true,
    position: "supplemental",
    stateHistory: "archive",
    logsHistory: "full",
    verifiedAt: "2026-09-23",
  };
}

const primary = "https://rpc.example.com";
const fallback = "https://fallback.example.com";
const rpc = makeChainRpcConfig({ chainId: "ethereum", rpcUrls: [primary, fallback] });

describe("resolveRpcUrls", () => {
  it("prefers the fallback URL by default and drops the missing side", () => {
    expect(resolveRpcUrls(rpc)).toEqual([fallback, primary]);
    expect(resolveRpcUrls({ ...rpc, endpoints: [registryRpcEndpoint(primary)] })).toEqual([primary]);
    expect(resolveRpcUrls({ ...rpc, endpoints: [registryRpcEndpoint(""), registryRpcEndpoint(fallback)] }))
      .toEqual([fallback]);
    expect(resolveRpcUrls(undefined)).toEqual([]);
  });

  it("honours primary-first ordering", () => {
    expect(resolveRpcUrls(rpc, { order: "primary-first" })).toEqual([primary, fallback]);
  });

  it("rotates by seed parity so retries alternate the first endpoint", () => {
    for (const seed of [0, 1, 2]) {
      expect(resolveRpcUrls(rpc, { order: "rotate", seed }))
        .toEqual(seed === 1 ? [primary, fallback] : [fallback, primary]);
    }
    expect(resolveRpcUrls(rpc, { order: "rotate" })).toEqual([fallback, primary]);
  });

  it("deduplicates a primary that repeats the fallback URL in every order", () => {
    const duplicate = { ...rpc, endpoints: [registryRpcEndpoint(primary), registryRpcEndpoint(primary)] };
    expect(resolveRpcUrls(duplicate)).toEqual([primary]);
    expect(resolveRpcUrls(duplicate, { order: "primary-first" })).toEqual([primary]);
    expect(resolveRpcUrls(duplicate, { order: "rotate", seed: 1 })).toEqual([primary]);
  });

  it("excludes promoted Dwellir without displacing either incumbent URL", () => {
    const promoted = { ...supplementalEndpoint("https://dwellir.example"), position: "registry" as const };
    for (const index of [0, 1]) {
      const endpoints = [...rpc.endpoints];
      endpoints.splice(index, 0, promoted);
      expect(resolveRpcUrls({ ...rpc, endpoints })).toEqual(resolveRpcUrls(rpc));
      expect(resolveRpcUrls({ ...rpc, endpoints }, { order: "primary-first" }))
        .toEqual(resolveRpcUrls(rpc, { order: "primary-first" }));
    }
  });

  it("ignores a trailing supplemental endpoint in every order", () => {
    const extra = supplementalEndpoint("https://api-ethereum-mainnet.n.dwellir.com");
    const withDwellir = { ...rpc, endpoints: [...rpc.endpoints, extra] };
    expect(resolveRpcUrls(withDwellir)).toEqual(resolveRpcUrls(rpc));
    expect(resolveRpcUrls(withDwellir, { order: "primary-first" })).toEqual([primary, fallback]);
    expect(resolveRpcUrls(withDwellir, { order: "rotate", seed: 1 })).toEqual([primary, fallback]);
    expect(resolveRpcUrls(withDwellir)).not.toContain(extra.url);
    const only = supplementalEndpoint("https://api-base-mainnet-archive.n.dwellir.com");
    expect(resolveRpcUrls({ ...rpc, endpoints: [only] })).toEqual([]);
  });
});

vi.mock("../../../lib/yield-config/yield-config-rate-sources", () => ({
  ON_CHAIN_RATE_CONFIGS: ["slow", "stusds-sky", "bad", "retry", "queued"].map((id) => ({
    stablecoinId: id, chain: id === "slow" ? "base" : id === "queued" ? "arbitrum" : "ethereum",
    contract: id === "stusds-sky" ? "0x99cd4ec3f88a45940936f469e4bb72a2a701eeb9" : id,
    selector: "0x07a2d13a", decimals: 0, inputAmount: id === "bad" ? "invalid" : "1",
    tvlRead: id === "stusds-sky" ? { kind: "erc4626-total-assets", decimals: 18 } : undefined,
  })),
}));

const chains = makeChainRpcs(["ethereum", "base", "arbitrum"]);
const prices = (id: string, price = 1.2, priceSource = "coingecko") =>
  new Map([[id, { price, priceSource, priceObservedAt: Math.floor(Date.now() / 1000), priceObservedAtMode: "upstream" as const, priceUpdatedAt: null }]]);
const word = (value: bigint, id = 1) => ({ id, jsonrpc: "2.0", result: "0x" + value.toString(16).padStart(64, "0") });
const unit = 10n ** 18n;
const headTime = Math.floor(Date.now() / 1000) - 12;
const header = { jsonrpc: "2.0", id: 1, result: { number: "0x2a", timestamp: "0x" + headTime.toString(16), hash: "0x" + "ab".repeat(32) } };

describe("fetchOnChainRates", () => {
  it("records unbound TVL without a partial-fetch warning", async () => {
    const config = { ...ON_CHAIN_RATE_CONFIGS[1]!, stablecoinId: "unbound" };
    vi.spyOn(ON_CHAIN_RATE_CONFIGS, Symbol.iterator).mockReturnValueOnce([config].values());
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(header)).mockResolvedValueOnce(Response.json(word(unit)));
    const warn = vi.spyOn(console, "warn");
    const result = await fetchOnChainRates(undefined, chains, null, { prices: new Map() });
    expect(result.failureBreakdown).toEqual({ "tvl-binding-unavailable": 1 });
    expect(warn).not.toHaveBeenCalled();
  });

  it("holds two slots through body reads, keeping registry order and isolating batch failures", async () => {
    vi.useFakeTimers();
    let active = 0, peak = 0;
    const finished: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const body = init?.body && JSON.parse(String(init.body));
      const batch = Array.isArray(body);
      const id = body?.method === "eth_getBlockByNumber" ? "header" : batch ? "batch" : !body ? "explorer" : body.params[0].data === "0x01e1d114" ? "tvl" : body.params[0].to;
      if (batch) expect(body.every((call: { params: unknown[] }) => call.params[1] === "0x2a")).toBe(true);
      else if (body?.method === "eth_call") expect(body.params[1]).toBe("0x2a");
      peak = Math.max(peak, ++active);
      return new Response(new ReadableStream({
        start(controller) {
          setTimeout(() => {
            const result = id === "header" ? header : batch ? [{ id: 2, jsonrpc: "2.0", error: { code: -32000, message: "failed" } }, word(1n)]
              : word(id === "tvl" ? 2n * unit : 1n);
            controller.enqueue(new TextEncoder().encode(JSON.stringify(result)));
            controller.close();
            finished.push(id);
            active--;
          }, id === "slow" ? 20 : 1);
        },
      }));
    });
    const pending = fetchOnChainRates(undefined, chains, "key", { prices: prices("usds-sky") });
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;
    expect([peak, active]).toEqual([2, 0]);
    expect(finished.filter((id) => id === "header")).toHaveLength(3);
    expect(finished.filter((id) => id !== "header")).toEqual(["batch", "explorer", "queued", "slow", "tvl"]);
    expect([...result.rates.keys()]).toEqual(["slow", "stusds-sky", "retry", "queued"]);
    expect(result.rates.get("stusds-sky")).toMatchObject({ sourceTvlUsd: 2.4, sourceObservedAt: headTime });
    expect(result).toMatchObject({
      failureBreakdown: { rejected: 1 }, attemptedCount: 5, explorerAttemptedCount: 1, explorerResolvedCount: 1,
    });
  });

  it("bounds stalled requests and skips queued rates without explorer retries", async () => {
    vi.useFakeTimers();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((_, init) =>
      new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))));
    const pending = fetchOnChainRates(undefined, chains, "key", { deadlineMs: Date.now() + 10 });
    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;
    expect(result.rates.size).toBe(0);
    expect(result.failureBreakdown).toEqual({ rejected: 1, "deadline-exceeded": 3, "skipped-due-to-deadline": 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops scheduling on parent cancellation", async () => {
    const parent = new AbortController();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response());
    const pending = fetchOnChainRates(parent.signal, chains);
    parent.abort(new Error("cancelled"));
    await expect(pending).rejects.toBe(parent.signal.reason);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

it("requires a fresh cache clock independently of the quote", async () => {
  const startSec = Math.floor(Date.now() / 1000);
  const value = JSON.stringify({ peggedAssets: [{ id: "test", symbol: "T", ...prices("test").get("test") }] });
  for (const updatedAt of [startSec, startSec + 1, 1]) {
    const map = await loadYieldPriceEvidence({ startSec, db: {} as D1Database }, { value, updatedAt });
    expect(map.has("test")).toBe(updatedAt === startSec);
  }
});

it("values configured Compound decimals without symbol inference and rejects nominal quotes", async () => {
  const targets = [{ stablecoinId: "usdc-circle", chain: "base", symbol: "alias", comet: "0x0000000000000000000000000000000000000001" }];
  const padWord = (v: bigint) => v.toString(16).padStart(64, "0");
  const encodeAggregate3Words = (values: bigint[]) => {
    let offsetBytes = values.length * 32;
    const offsets: string[] = [];
    const tuples: string[] = [];
    for (const v of values) {
      offsets.push(padWord(BigInt(offsetBytes)));
      const tuple = padWord(1n) + padWord(64n) + padWord(32n) + padWord(v);
      tuples.push(tuple);
      offsetBytes += tuple.length / 2;
    }
    return `0x${padWord(32n)}${padWord(BigInt(values.length))}${offsets.join("")}${tuples.join("")}`;
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "eth_getBlockByNumber") return Response.json(header);
    const data: string = body.params[0].data;
    const count = parseInt(data.slice(10 + 64, 10 + 128), 16);
    const words = count === 3
      ? [2_000_000n, 2_000_000n, 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913n]
      : Array(count).fill(2_000_000n);
    return Response.json({ id: 1, jsonrpc: "2.0", result: encodeAggregate3Words(words) });
  });
  const read = (source: string) => fetchCompoundV3SupplyRates(targets, undefined, chains, prices("usdc-circle", 0.9, source));
  expect((await read("coingecko")).results[0].yield.sourceTvlUsd).toBe(1.8);
  expect((await read("protocol-par")).telemetry.missingReasonCounts).toEqual({ "usd-price-unavailable": 1 });
});

it("uses USD reward denominators, simple BOLD interest and crvUSD underlying value", async () => {
  const now = Math.floor(Date.now() / 1000);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    if (!init?.body) return Response.json({ liquity: { usd: 2 } });
    const body = JSON.parse(String(init.body));
    if (Array.isArray(body)) return Response.json([3n, ...Array(3).fill([unit ** 2n, 0n, 10n * unit]).flat()]
      .map((value, i) => word(value, i + 1)));
    return Response.json(word(body.params[0].data === "0xb140384b" ? 31_999_999n * unit : 10n * unit));
  });
  const lusd = await fetchBprotocolLqtyOnlySource(now, undefined, chains, null, prices("lusd-liquity"));
  expect(lusd?.apyReward).toBeCloseTo(2 * (1 - 0.5 ** (1 / 365)) * 36500 / 12);
  const lagPrices = (obs: number) => loadYieldPriceEvidence({ startSec: now, db: {} as D1Database }, {
    updatedAt: now - 600,
    value: JSON.stringify({ peggedAssets: [{ id: "lusd-liquity", symbol: "LUSD", price: 1.2, priceSource: "curve-onchain", priceObservedAt: obs, priceObservedAtMode: "upstream", priceUpdatedAt: null }] }),
  });
  expect((await fetchBprotocolLqtyOnlySource(now, undefined, chains, null, await lagPrices(now - 540)))?.sourceTvlUsd).toBe(12);
  expect(await fetchBprotocolLqtyOnlySource(now, undefined, chains, null, await lagPrices(now - 1200))).toBeNull();
  expect(await fetchBprotocolLqtyOnlySource(now, undefined, chains)).toBeNull();
  const bold = await fetchLiquityV2StabilityPoolSource(now, LIQUITY_V2_SP_CONFIG, undefined, chains, prices("bold-liquity"));
  expect(bold).toMatchObject({ currentApy: expect.closeTo(7.5), sourceTvlUsd: 36, yieldSource: expect.stringContaining("APR") });
  expect((await fetchCurveScrvusdCurrentRateSource(now, undefined, chains, prices("crvusd-curve")))?.sourceTvlUsd).toBe(12);
  expect((await fetchCurveScrvusdCurrentRateSource(now, undefined, chains, prices("scrvusd-curve")))?.sourceTvlUsd).toBeNull();
});

describe("createOptionalSourceBudget", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("aborts with the label and elapsed budget once the timeout fires", async () => {
    const budget = createOptionalSourceBudget("Aave V3 supply rates", 25_000);

    await vi.advanceTimersByTimeAsync(24_999);
    expect(budget.budgetController.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(budget.budgetController.signal.aborted).toBe(true);
    expect(budget.signal.aborted).toBe(true);
    expect((budget.budgetController.signal.reason as Error).message).toBe(
      "Aave V3 supply rates budget exhausted after 25s",
    );
    budget.cleanup();
  });

  it("propagates a caller abort without aborting the budget controller", () => {
    const external = new AbortController();
    const budget = createOptionalSourceBudget("fixture source", 30_000, external.signal);

    expect(budget.signal).not.toBe(external.signal);
    external.abort(new Error("run cancelled"));

    expect(budget.signal.aborted).toBe(true);
    expect(budget.signal.reason).toEqual(new Error("run cancelled"));
    // The caller's abort is not the budget's own failure, so the budget signal
    // stays clean for the code that inspects it for exhaustion.
    expect(budget.budgetController.signal.aborted).toBe(false);
    budget.cleanup();
  });

  it("cleanup cancels the pending timeout so the budget never aborts", async () => {
    const budget = createOptionalSourceBudget("fixture source", 30_000);
    budget.cleanup();

    await vi.advanceTimersByTimeAsync(120_000);

    expect(budget.budgetController.signal.aborted).toBe(false);
    expect(budget.signal.aborted).toBe(false);
  });
});

describe("runTimedOptionalSource", () => {
  it.each(["throw", "null", "abort"] as const)("isolates %s with one outcome only for a source exception", async (mode) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onOutcome = vi.fn();
    const parent = new AbortController();
    const error = new Error("reader failed");
    const result = runTimedOptionalSource("fixture source", parent.signal, async (signal) => {
      if (mode === "null") return null;
      if (mode === "abort") parent.abort(error);
      expect(signal.aborted).toBe(mode === "abort");
      throw error;
    }, null, onOutcome);
    if (mode === "abort") await expect(result).rejects.toBe(error);
    else await expect(result).resolves.toBeNull();
    expect(onOutcome.mock.calls).toEqual(mode === "throw" ? [[{ label: "fixture source", outcome: "failed" }]] : []);
    expect(warn).toHaveBeenCalledTimes(mode === "throw" ? 1 : 0);
    if (mode === "throw") expect(JSON.parse(warn.mock.calls[0][0])).toMatchObject({
      event: "optional_yield_source_failed", job: "sync-yield-data", source: "fixture source", errorMessage: error.message,
    });
  });

  it("reports an exhausted source budget once without aborting its parent", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onOutcome = vi.fn();
    const parent = new AbortController();
    const result = runTimedOptionalSource("fixture source", parent.signal, (signal) =>
      new Promise<null>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    null, onOutcome);
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(result).resolves.toBeNull();
    expect(parent.signal.aborted).toBe(false);
    expect(onOutcome.mock.calls).toEqual([[{ label: "fixture source", outcome: "timeout" }]]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("pinned native yield", () => {
  const signal = new AbortController().signal;
  const now = 1797616264;
  const pin = 419842012;
  const timestamp = "2026-12-18T17:47:51.500";
  const underlying_symbol = { sym: "6,XMD", contract: "xmd.token" };
  const amount = (n: string) => ({ contract: "xmd.token", quantity: n + " XMD" });
  const delta = (table: string, data: unknown) => ({
    last_indexed_block: pin, deltas: [{
      table, data, timestamp, present: 1, scope: "lending.loan", block_num: pin - 52,
      code: table === "accounts" ? "xmd.token" : "lending.loan", primary_key: table === "markets" ? "1145919564" : "4476248",
    }],
  });
  const info = {
    chain_id: "384da888112027f0321850a169f737c33e53b388aad48b5adace4bab97f437e0",
    last_irreversible_block_num: pin, last_irreversible_block_time: "2026-12-18T17:48:17.500",
  };
  const market = delta("markets", {
    underlying_symbol, share_symbol: { sym: "6,LXMD", contract: "shares.loan" }, stable_loans_enabled: false,
    total_variable_borrows: amount("1284465.577264"), total_stable_borrows: amount("0.000000"),
    total_reserves: amount("35432.322559"), variable_accrual_time: timestamp, reserve_factor: 0.2,
    variable_interest_model: { base_rate_half_second: 0, slope_half_second: 7.9365e-10, jump_slope_half_second: 1.269841e-8, kink: 0.9 },
  });
  const run = (start = now, score = 61) => fetchMetalXSource(start, signal, prices("xmd-metal-dollar", 0.9747270015787918), score);
  const primary = "https://proton.eu.eosamsterdam.net/v2/";
  const cash = delta("accounts", { amount: 323364.324118, symbol: "XMD" });
  const flags = (redeem_enabled = true) => delta("markets.enbl", { underlying_symbol, mint_enabled: true, redeem_enabled });
  /** Answers by path; `down` returns the status of a host that must fail. */
  const serve = (rows: { market?: unknown; flags?: unknown } = {}, down: (url: string) => number | undefined = () => undefined) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const status = down(url);
      if (status) return new Response(null, { status });
      return Response.json(url.endsWith("/get_info") ? info : url.includes("table=accounts") ? cash
        : url.includes("table=markets.enbl") ? rows.flags ?? flags() : rows.market ?? market);
    });
  it("compounds the Metal X supply rate after utilization and reserves at one irreversible block", async () => {
    const fetch = serve();
    const source = await run();
    expect(source?.currentApy).toBeCloseTo(3.01570914, 7);
    expect(source?.sourceTvlUsd).toBeCloseTo(1532658.3773, 3);
    expect(source?.chain).toBe("xpr");
    expect(source?.sourceObservedAt).toBe(Date.parse(timestamp + "Z") / 1000 - 0.5);
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [url] of fetch.mock.calls.slice(1)) expect(url).toContain("before=419842012&limit=1");
  });

  it("rejects stale, incomplete, unindexed, unconfirmed and disabled XPR reads", async () => {
    const fetch = serve();
    expect(await run(now, 49)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    await expect(run(now + 86400)).rejects.toThrow("clock");
    const late = { ...market, deltas: [{ ...market.deltas[0], timestamp: "2026-12-18T17:48:18.000" }] };
    for (const [rows, error] of [
      [{ market: { ...market, last_indexed_block: pin - 1 } }, "invalid-response"], [{ market: { deltas: [] } }, "invalid-response"],
      [{ market: late }, "unconfirmed-row"], [{ flags: flags(false) }, "unsupported-market"],
    ] as const) {
      fetch.mockClear();
      serve(rows);
      await expect(run()).rejects.toThrow(error);
    }
    // A disabled market is not asked again at the next host, which may still show it enabled.
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("fails over per XPR read and throws once both hosts fail", async () => {
    const fetch = serve({}, (url) => url.startsWith("https://proton.greymass.com") ? 503 : url.startsWith(primary) ? 504 : undefined);
    expect((await run())?.currentApy).toBeCloseTo(3.01570914, 7);
    expect(fetch.mock.calls.filter(([url]) => String(url).startsWith("https://proton.eosusa.io/v2/"))).toHaveLength(3);
    const headers = fetch.mock.calls[1]![1]?.headers as Record<string, string>;
    expect([headers.Accept, Boolean(headers["User-Agent"])]).toEqual(["application/json", true]);
    for (const path of ["get_info", "table=accounts"]) {
      serve({}, (url) => url.includes(path) ? 503 : undefined);
      await expect(run()).rejects.toThrow("invalid-response");
    }
  });

  it.each([
    ["hangs", 60_000],
    ["refuses at once", 0],
  ])("answers inside the 12 s source budget when every primary XPR host %s and each fallback needs 3.8 s", async (_case, primaryMs) => {
    vi.useFakeTimers();
    const down = (url: string) => url.startsWith("https://proton.greymass.com") || url.startsWith(primary) ? 429 : undefined;
    const respond = serve({}, down).getMockImplementation()!;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      await new Promise((resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        setTimeout(resolve, down(String(input)) ? primaryMs : 3_800);
      });
      return respond(input, init);
    });
    const result = runTimedOptionalSource("Metal X", undefined, (budget) =>
      fetchMetalXSource(now, budget, prices("xmd-metal-dollar", 0.9747270015787918), 61), null);
    await vi.advanceTimersByTimeAsync(11_999);
    await expect(result).resolves.toMatchObject({ venueProtocol: "metal-x" });
  });

  it("binds sUSDh to its Stacks tip, admits mid-run blocks up to wall clock, and rejects par fallback", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const tip = "ab".repeat(32);
    const read = (balance: string, rows: Record<string, number>[] = [], blockTime = now - 12) => {
      fetch.mockResolvedValueOnce(Response.json({ canonical: true, height: 9754084, block_time: blockTime, index_block_hash: "0x" + tip }));
      for (const result of ["0x0703", "0x03", ...["7acac41", balance, "692a2fd8d03b"].map((s) => "0x0701" + s.padStart(32, "0"))]) {
        fetch.mockResolvedValueOnce(Response.json({ okay: true, result }));
      }
      return fetchHermeticaStakingSource(now, signal, prices("usdh-hermetica", 1), 50,
        mockD1([{ match: "FROM yield_history", rows }]));
    };
    vi.useFakeTimers();
    try {
      vi.setSystemTime((now + 90) * 1000);
      expect(await read("8768258bc0c1", [], now + 45)).toMatchObject({
        observationKind: "anchor-only", sourceObservedAt: now + 45, exchangeRate: 1.28756801,
      });
      fetch.mockResolvedValueOnce(Response.json({ canonical: true, height: 9754084, block_time: now + 120, index_block_hash: "0x" + tip }));
      await expect(fetchHermeticaStakingSource(now, signal, prices("usdh-hermetica", 1), 50, mockD1([]))).rejects.toThrow("clock");
    } finally {
      vi.useRealTimers();
    }
    expect(await read("8768258bc0c1")).toMatchObject({
      observationKind: "anchor-only", sourceObservedAt: now - 12, exchangeRate: 1.28756801, sourceTvlUsd: 1488813.76264385,
    });
    for (const [url] of fetch.mock.calls.slice(-5)) expect(url).toContain("?tip=" + tip);
    const prior = now - 12 - 7 * 86400;
    expect(await read("8768258bc0c1", [{ exchange_rate: 1.287, source_observed_at: prior }]))
      .toMatchObject({ comparisonAnchorObservedAt: prior, currentApy: expect.closeTo(2.329, 1) });
    await expect(read("0")).rejects.toThrow("unreconciled");
  });
});

describe("fetchChainlinkNavReads", () => {
  const nowSec = Date.parse("2026-12-25T10:00:00Z") / 1000;
  const all = new Set(CHAINLINK_NAV_YIELD_CONFIGS.map((config) => config.stablecoinId));
  const at = (iso: string) => Date.parse(`${iso}:00Z`) / 1000;
  const words = (...values: (bigint | number)[]) => `0x${values.map((value) => value.toString(16).padStart(64, "0")).join("")}`;
  const round = (id: bigint | number, answer: number, updatedAt: number) => words(id, answer, updatedAt, updatedAt, id);
  /** Live rounds read on 2026-12-25; every other feed answers the daily default. */
  const live: Record<string, Record<string, string>> = {
    "mglo-midas-fasanara": { latest: round(9, 102277588, at("2026-12-24T13:53")), "round-8": round(8, 101720039, at("2026-11-25T13:53")) },
    "mglobal-midas-fasanara": { latest: round(10, 103839618, at("2026-12-24T10:51")), "round-9": round(9, 103347058, at("2026-11-25T10:51")) },
    "ustb-superstate": { latest: round((1n << 64n) + 12n, 11326271, at("2026-12-24T16:00")) },
  };
  const read = async (feeds = live, enabledIds: ReadonlySet<string> = all) => {
    const multicall = vi.fn(async ({ calls }: { chain?: string; calls: readonly { label: string }[] }) => calls.map(({ label }) => {
      const [id, kind] = label.split(":");
      const answers = feeds[id] ?? { latest: round((1n << 64n) + 5n, 106601200, at("2026-12-24T14:56")) };
      const returnData = kind === "feed-decimals"
        ? words(id === "ustb-superstate" ? 6 : 8)
        : answers[kind === "feed-latest-round-data" ? "latest" : kind];
      return { label, success: returnData != null, returnData: returnData ?? "0x" };
    }));
    return { multicall, reads: await fetchChainlinkNavReads({ nowSec, enabledIds, multicall: multicall as never }) };
  };

  it("enables all nine Operator-approved Chainlink NAV feeds including ustb-superstate", async () => {
    const { multicall, reads } = await read(live, CHAINLINK_NAV_YIELD_ENABLED_IDS);
    expect([CHAINLINK_NAV_YIELD_ENABLED_IDS.size, reads.size, multicall.mock.calls.length]).toEqual([9, 9, 2]);
    expect(reads.get("ustb-superstate")).toEqual({
      rate: 11.326271,
      sourceObservedAt: at("2026-12-24T16:00"),
      venueProtocol: "invesco-ustb",
    });
    // Offline callers without chainRpcs or a multicall harness do not issue live RPC calls.
    const offline = await fetchChainlinkNavReads({ nowSec });
    expect(offline.size).toBe(0);
  });

  it("reads all nine feeds in one batch per chain and settles monthly funds on their own epoch", async () => {
    const { multicall, reads } = await read();
    expect(multicall.mock.calls.map(([call]) => call.chain).sort()).toEqual(["base", "ethereum"]);
    expect([...reads.keys()].sort()).toEqual([...all].sort());
    expect(reads.get("eutbl-spiko")).toEqual({ rate: 1.066012, sourceObservedAt: at("2026-12-24T14:56"), returnDenomination: "EUR", venueProtocol: "spiko" });
    expect(reads.get("ustb-superstate")).toEqual({ rate: 11.326271, sourceObservedAt: at("2026-12-24T16:00"), venueProtocol: "invesco-ustb" });
    expect(reads.get("mglo-midas-fasanara")).toMatchObject({
      rate: 1.02277588, previousEpoch: { exchangeRate: 1.01720039, recordedAt: at("2026-11-25T13:53") },
    });
  });

  it.each([
    ["a missing previous round", "2026-12-24T13:53", {}],
    ["a mid-month correction", "2026-12-24T13:53", { "round-8": round(8, 101720039, at("2026-12-20T13:53")) }],
    ["a skipped month", "2026-12-24T13:53", { "round-8": round(8, 101720039, at("2026-10-25T13:53")) }],
    ["a feed past its age bound", "2026-11-01T00:00", { "round-8": round(8, 101720039, at("2026-10-01T00:00")) }],
  ])("omits a monthly fund on %s and keeps the others", async (_case, latest, rounds) => {
    const { reads } = await read({ ...live, "mglo-midas-fasanara": { latest: round(9, 102277588, at(latest)), ...rounds } });
    expect([reads.has("mglo-midas-fasanara"), reads.size]).toEqual([false, all.size - 1]);
  });

  it("replays a 68h Friday->Monday weekend for ustb-superstate under the business-day floor and rejects past 6d", async () => {
    // ustb-superstate.json omits maxOracleAgeSec; without the business-day floor it failed every weekend (>48h).
    const fridayClose = at("2026-12-18T16:00");
    const mondayMidday = fridayClose + 68 * 3600;
    const multicall = vi.fn(async ({ calls }: { chain?: string; calls: readonly { label: string }[] }) => calls.map(({ label }) => {
      const [, kind] = label.split(":");
      const returnData = kind === "feed-decimals"
        ? words(6)
        : round((1n << 64n) + 12n, 11326271, fridayClose);
      return { label, success: true, returnData };
    }));
    const weekendReads = await fetchChainlinkNavReads({
      nowSec: mondayMidday,
      enabledIds: new Set(["ustb-superstate"]),
      multicall: multicall as never,
    });
    expect(weekendReads.get("ustb-superstate")).toEqual({
      rate: 11.326271,
      sourceObservedAt: fridayClose,
      venueProtocol: "invesco-ustb",
    });

    const expiredReads = await fetchChainlinkNavReads({
      nowSec: fridayClose + BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC + 1,
      enabledIds: new Set(["ustb-superstate"]),
      multicall: multicall as never,
    });
    expect(expiredReads.has("ustb-superstate")).toBe(false);
  });
});

describe("on-chain optional readers (#2936)", () => {
  const now = 1_798_541_000;
  const addrWord = (addr: string, id: number) => ({ id, jsonrpc: "2.0", result: "0x" + addr.replace(/^0x/, "").toLowerCase().padStart(64, "0") });
  const u256Word = (val: bigint, id: number) => ({ id, jsonrpc: "2.0", result: "0x" + val.toString(16).padStart(64, "0") });

  it("inverts Lido Mellow Oracle priceD18, uses report timestamp, and fails closed on isSuspicious", async () => {
    const reportHex = (priceD18: bigint, ts: number, suspicious: boolean) =>
      "0x"
      + priceD18.toString(16).padStart(64, "0")
      + BigInt(ts).toString(16).padStart(64, "0")
      + (suspicious ? 1n : 0n).toString(16).padStart(64, "0");
    const reportTs = now - 3600;
    const priceD18 = 953998358948196190144010325358n; // ~1.048220 USDC/earnUSD
    const shares = 51_440_372_510_369_879_990_888_729n; // 51.44M shares
    const stubBatch = (suspicious: boolean, ts = reportTs) =>
      vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([
        addrWord("0x014e6da8f283c4af65b2aa0f201438680a004452", 1),
        { id: 2, jsonrpc: "2.0", result: reportHex(priceD18, ts, suspicious) },
        u256Word(shares, 3),
      ]));

    // Fail-closed when isSuspicious === true or timestamp is stale (>72h).
    stubBatch(true);
    expect(await fetchLidoEarnUsdSource(now, undefined, chains, prices("usdc-circle", 1), mockD1([]))).toBeNull();
    stubBatch(false, now - 4 * 86_400);
    expect(await fetchLidoEarnUsdSource(now, undefined, chains, prices("usdc-circle", 1), mockD1([]))).toBeNull();

    // Anchor-only seed when no 7d anchor exists yet.
    stubBatch(false);
    const seed = await fetchLidoEarnUsdSource(
      now,
      undefined,
      chains,
      prices("usdc-circle", 1),
      mockD1([{ match: "FROM yield_history", rows: [] }]),
    );
    expect(seed).toMatchObject({
      observationKind: "anchor-only",
      sourceKey: "onchain:earnusd-lido",
      sourceObservedAt: reportTs,
      venueProtocol: "mellow-core",
    });
    expect(seed?.exchangeRate).toBeCloseTo(1.04822, 4);
    expect(seed?.sourceTvlUsd).toBeGreaterThan(50_000_000);

    // Full APY when a prior 7d anchor exists.
    stubBatch(false);
    const anchorTs = reportTs - 10 * 86_400;
    const db = mockD1([{ match: "FROM yield_history", rows: [{ exchange_rate: 1.0466, observed_at: anchorTs }] }]);
    const full = await fetchLidoEarnUsdSource(now, undefined, chains, prices("usdc-circle", 1), db);
    expect(full?.observationKind).toBeUndefined();
    expect(full?.comparisonAnchorObservedAt).toBe(anchorTs);
    expect(full?.currentApy).toBeGreaterThan(5);
    expect(full?.currentApy).toBeLessThan(7);
  });

  it("reads IdleCDO FalconX virtualPrice(AA), anchors across 15-45d epochs, preserves 0% epochs, falls back to daily history, and fails closed on invalid clocks", async () => {
    const epochDuration = 2_462_400n; // 28.5d
    const epochEnd = BigInt(now + 86_400); // settles tomorrow -> current epoch started 27.5d ago
    const settledAt = Number(epochEnd - epochDuration);
    const stubBatch = (overrides?: {
      virtualPrice?: bigint;
      defaulted?: bigint;
      duration?: bigint;
      end?: bigint;
      running?: bigint;
    }) =>
      vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([
        u256Word(overrides?.virtualPrice ?? 1_129_544n, 1), // virtualPrice = 1.129544
        addrWord("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", 2), // token() = USDC
        addrWord("0xc26a6fa2c37b38e549a4a1807543801db684f99c", 3), // AATranche()
        u256Word(overrides?.defaulted ?? 0n, 4), // defaulted()
        u256Word(142_720_296_062_875n, 5), // getContractValue() = 142.72M
        u256Word(overrides?.duration ?? epochDuration, 6),
        u256Word(overrides?.end ?? epochEnd, 7),
        u256Word(overrides?.running ?? 1n, 8), // isEpochRunning()
      ]));

    // Fail-closed cases: defaulted, zero clocks, epochDuration outside 15-45d,
    // !isEpochRunning && epochEnd > startSec, and malformed ABI bool words for isEpochRunning.
    for (const bad of [
      { defaulted: 1n },
      { end: 0n },
      { duration: 0n },
      { duration: BigInt(14 * 86_400) },
      { duration: BigInt(46 * 86_400) },
      { running: 0n, end: BigInt(now + 3600) },
      { running: 2n },
      { running: 255n },
    ]) {
      stubBatch(bad);
      expect(await fetchIdleCdoFalconxSource(now, undefined, chains, prices("usdc-circle", 1), mockD1([]))).toBeNull();
    }

    // Overdue running epoch (isEpochRunning === 1n && epochEnd <= startSec): must NOT advance settledAt
    // to epochEnd until stopEpoch() clears isEpochRunning on-chain.
    const overdueEnd = BigInt(now - 3600);
    const overdueSettledAt = Number(overdueEnd - epochDuration);
    stubBatch({ end: overdueEnd, running: 1n });
    const overduePrior = overdueSettledAt - 28 * 86_400;
    const overdueRes = await fetchIdleCdoFalconxSource(
      now,
      undefined,
      chains,
      prices("usdc-circle", 1),
      mockD1([{ match: "optional-onchain-anchor", rows: [{ exchange_rate: 1.121, observed_at: overduePrior }] }]),
    );
    expect(overdueRes?.sourceObservedAt).toBe(overdueSettledAt);

    // Completed settlement (!isEpochRunning && epochEnd <= startSec): advances settledAt to epochEnd.
    stubBatch({ end: overdueEnd, running: 0n });
    const settledPrior = Number(overdueEnd) - 28 * 86_400;
    const settledRes = await fetchIdleCdoFalconxSource(
      now,
      undefined,
      chains,
      prices("usdc-circle", 1),
      mockD1([{ match: "optional-onchain-anchor", rows: [{ exchange_rate: 1.121, observed_at: settledPrior }] }]),
    );
    expect(settledRes?.sourceObservedAt).toBe(Number(overdueEnd));

    // Genuine 0% epoch (rate === priorRate) is preserved, never dropped via distinctFromRate.
    stubBatch({ virtualPrice: 1_121_000n });
    const priorEpochAt = settledAt - 28 * 86_400;
    const zeroEpoch = await fetchIdleCdoFalconxSource(
      now,
      undefined,
      chains,
      prices("usdc-circle", 1),
      mockD1([{ match: "optional-onchain-anchor", rows: [{ exchange_rate: 1.121, observed_at: priorEpochAt }] }]),
    );
    expect(zeroEpoch).toMatchObject({
      currentApy: 0,
      apyBase: 0,
      returnWindowDays: 28,
      sourceObservedAt: settledAt,
      comparisonAnchorObservedAt: priorEpochAt,
    });

    // <2 epochs (neither yield_history nor yield_history_daily has a prior epoch): emits anchor-only seed.
    stubBatch();
    const bootstrap = await fetchIdleCdoFalconxSource(
      now,
      undefined,
      chains,
      prices("usdc-circle", 1),
      mockD1([
        { match: "optional-onchain-anchor-daily", rows: [] },
        { match: "optional-onchain-anchor", rows: [] },
      ]),
    );
    expect(bootstrap).toMatchObject({
      observationKind: "anchor-only",
      sourceObservedAt: settledAt,
      comparisonAnchorObservedAt: null,
      exchangeRate: 1.129544,
    });

    // Daily archive fallback beyond 30d: yield_history empty, yield_history_daily has prior epoch.
    stubBatch();
    const dailyDb = mockD1([
      { match: "optional-onchain-anchor-daily", rows: [{ exchange_rate: 1.121, observed_at: priorEpochAt }] },
      { match: "optional-onchain-anchor", rows: [] },
    ]);
    const full = await fetchIdleCdoFalconxSource(now, undefined, chains, prices("usdc-circle", 1), dailyDb);
    expect(full).toMatchObject({
      sourceKey: "onchain:aa-falconx-mev-capital",
      venueProtocol: "pareto-credit",
      sourceObservedAt: settledAt,
      comparisonAnchorObservedAt: priorEpochAt,
      exchangeRate: 1.129544,
      returnWindowDays: 28,
    });
    expect(full?.currentApy).toBeGreaterThan(8);
    expect(full?.currentApy).toBeLessThan(15);
    expect(full?.sourceTvlUsd).toBeCloseTo(142_720_296.06, 0);

    // SQLite end-to-end: NULL source_observed_at rows in BOTH yield_history and yield_history_daily
    // must NEVER substitute recorded_at to fabricate an epoch APY.
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      const id = "aa-falconx-mev-capital";
      const sourceKey = "onchain:aa-falconx-mev-capital";
      sqlite.prepare(
        `INSERT INTO yield_history (
          stablecoin_id, source_key, recorded_at, source_observed_at, is_best,
          apy, apy_base, exchange_rate, data_source, publication_state
        ) VALUES (?, ?, ?, NULL, 0, 0, NULL, 1.121, 'onchain', 'published')`,
      ).run(id, sourceKey, priorEpochAt);
      sqlite.prepare(
        `INSERT INTO yield_history_daily (
          stablecoin_id, source_key, snapshot_date, recorded_at, source_observed_at, is_best,
          apy, apy_base, exchange_rate, data_source, publication_state
        ) VALUES (?, ?, ?, ?, NULL, 0, 0, NULL, 1.121, 'onchain', 'published')`,
      ).run(id, sourceKey, Math.floor(priorEpochAt / 86_400) * 86_400, priorEpochAt);

      stubBatch();
      const nullClockRes = await fetchIdleCdoFalconxSource(now, undefined, chains, prices("usdc-circle", 1), db);
      expect(nullClockRes).toMatchObject({
        observationKind: "anchor-only",
        sourceObservedAt: settledAt,
        comparisonAnchorObservedAt: null,
      });

      // Once a daily row carries an explicit non-null source_observed_at, FalconX resolves cleanly.
      const validDailyTs = priorEpochAt - 86_400;
      sqlite.prepare(
        `INSERT INTO yield_history_daily (
          stablecoin_id, source_key, snapshot_date, recorded_at, source_observed_at, is_best,
          apy, apy_base, exchange_rate, data_source, publication_state
        ) VALUES (?, ?, ?, ?, ?, 0, 0, NULL, 1.121, 'onchain', 'published')`,
      ).run(id, sourceKey, Math.floor(validDailyTs / 86_400) * 86_400, validDailyTs, validDailyTs);

      stubBatch();
      const validClockRes = await fetchIdleCdoFalconxSource(now, undefined, chains, prices("usdc-circle", 1), db);
      expect(validClockRes?.observationKind).toBeUndefined();
      expect(validClockRes?.comparisonAnchorObservedAt).toBe(validDailyTs);
      expect(validClockRes?.currentApy).toBeGreaterThan(8);
    } finally {
      sqlite.close();
    }
  });

  it("pins Monetrix sUSDM reads to a fresh HyperEVM block header over HYPEREVM_HISTORY_RPC_URL and rejects stale nodes", async () => {
    const headNumber = 0x12345;
    const headTimestamp = now - 90;
    const seenRequests: Array<{ url: string; body: unknown }> = [];
    const stubHyperEvm = (blockTimestamp: number) =>
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const body = JSON.parse(String(init?.body));
        seenRequests.push({ url: String(input), body });
        if (!Array.isArray(body) && body.method === "eth_getBlockByNumber") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              number: `0x${headNumber.toString(16)}`,
              timestamp: `0x${blockTimestamp.toString(16)}`,
              hash: `0x${"ab".repeat(32)}`,
            },
          });
        }
        return Response.json([
          addrWord("0xe2d2959f89b6389deb624bf076fe7d9e5401f377", 1), // asset() = USDM
          u256Word(1_047_360n, 2), // convertToAssets(1e12) = 1.047360
          u256Word(1_597_276_573_900n, 3), // totalAssets = 1.597M USDM
        ]);
      });

    // Safety floor gate runs before any RPC call.
    const safetySpy = stubHyperEvm(headTimestamp);
    expect(await fetchMonetrixSusdmSource(now, undefined, prices("usdm-monetrix", 1), 49, mockD1([]))).toBeNull();
    expect(safetySpy).not.toHaveBeenCalled();

    // Stale HyperEVM node (>6h old block timestamp) fails closed without issuing eth_call batch.
    seenRequests.length = 0;
    stubHyperEvm(now - 7 * 3600);
    expect(await fetchMonetrixSusdmSource(now, undefined, prices("usdm-monetrix", 1), 60, mockD1([]))).toBeNull();
    expect(seenRequests.every((r) => !Array.isArray(r.body))).toBe(true);

    // Future HyperEVM node (>5m skew) fails closed.
    seenRequests.length = 0;
    stubHyperEvm(now + 600);
    expect(await fetchMonetrixSusdmSource(now, undefined, prices("usdm-monetrix", 1), 60, mockD1([]))).toBeNull();

    // Fresh HyperEVM block pins eth_call batch to head.number on HYPEREVM_HISTORY_RPC_URL and uses head.timestamp.
    seenRequests.length = 0;
    stubHyperEvm(headTimestamp);
    const anchorTs = headTimestamp - 7 * 86_400;
    const db = mockD1([{ match: "FROM yield_history", rows: [{ exchange_rate: 1.0455, observed_at: anchorTs }] }]);
    const full = await fetchMonetrixSusdmSource(now, undefined, prices("usdm-monetrix", 1), 60, db);
    expect(full).toMatchObject({
      sourceKey: "onchain:usdm-monetrix",
      chain: "hyperevm",
      venueProtocol: "monetrix-usdm",
      yieldType: "lending-opportunity",
      exchangeRate: 1.04736,
      sourceObservedAt: headTimestamp,
      comparisonAnchorObservedAt: anchorTs,
    });
    expect(full?.currentApy).toBeGreaterThan(8);
    expect(full?.sourceTvlUsd).toBeCloseTo(1_597_276.57, 1);
    expect(seenRequests.every((r) => r.url === HYPEREVM_HISTORY_RPC_URL)).toBe(true);
    const batchCall = seenRequests.find((r) => Array.isArray(r.body))?.body as Array<{ params: unknown[] }>;
    expect(batchCall).toHaveLength(3);
    expect(batchCall.every((call) => call.params[1] === `0x${headNumber.toString(16)}`)).toBe(true);
  });
});
