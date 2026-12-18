import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ON_CHAIN_RATE_CONFIGS } from "../../../lib/yield-config/yield-config-rate-sources";
import type { RpcEndpoint } from "../../../lib/chain-registry";
import { makeChainRpcConfig, makeChainRpcs, registryRpcEndpoint } from "../../../test-helpers/chain-rpc-fixtures.test-support";
import { fetchBprotocolLqtyOnlySource, fetchCurveScrvusdCurrentRateSource, fetchLiquityV2StabilityPoolSource, LIQUITY_V2_SP_CONFIG } from "../sources-optional-onchain";
import { createOptionalSourceBudget, fetchCompoundV3SupplyRates, fetchOnChainRates, loadYieldPriceEvidence, resolveRpcUrls, runTimedOptionalSource } from "../sources-rpc";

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

describe("fetchOnChainRates", () => {
  it("records unbound TVL without a partial-fetch warning", async () => {
    const config = { ...ON_CHAIN_RATE_CONFIGS[1]!, stablecoinId: "unbound" };
    vi.spyOn(ON_CHAIN_RATE_CONFIGS, Symbol.iterator).mockReturnValueOnce([config].values());
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(word(unit)));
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
      const id = batch ? "batch" : !body ? "explorer" : body.params[0].data === "0x01e1d114" ? "tvl" : body.params[0].to;
      peak = Math.max(peak, ++active);
      return new Response(new ReadableStream({
        start(controller) {
          setTimeout(() => {
            const result = batch ? [{ id: 2, jsonrpc: "2.0", error: { code: -32000, message: "failed" } }, word(1n)]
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
    expect(finished).toEqual(["batch", "explorer", "queued", "slow", "tvl"]);
    expect([...result.rates.keys()]).toEqual(["slow", "stusds-sky", "retry", "queued"]);
    expect(result.rates.get("stusds-sky")?.sourceTvlUsd).toBe(2.4);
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
  const targets = [{ stablecoinId: "usdc-circle", chain: "base", symbol: "alias", comet: "comet" }];
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(word(2_000_000n)));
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
