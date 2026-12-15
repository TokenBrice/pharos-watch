import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcEndpoint } from "../../../lib/chain-registry";
import { makeChainRpcConfig, makeChainRpcs, registryRpcEndpoint } from "../../../test-helpers/chain-rpc-fixtures.test-support";
import { createOptionalSourceBudget, fetchOnChainRates, resolveRpcUrls, runTimedOptionalSource } from "../sources-rpc";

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
  ON_CHAIN_RATE_CONFIGS: ["slow", "fast", "bad", "retry"].map((id) => ({
    stablecoinId: id, chain: "ethereum", contract: id, selector: "0x07a2d13a", decimals: 0,
    inputAmount: id === "bad" ? "invalid" : "1",
    tvlRead: id === "fast" ? { kind: "erc4626-total-assets", decimals: 0 } : undefined,
  })),
}));

describe("fetchOnChainRates", () => {
  const chains = makeChainRpcs(["ethereum"]);
  it("holds two slots through body reads and isolates bad configs in registry order", async () => {
    vi.useFakeTimers();
    let active = 0, peak = 0;
    const finished: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const id = init?.body ? JSON.parse(String(init.body)).params[0].to : "explorer";
      peak = Math.max(peak, ++active);
      return new Response(new ReadableStream({
        start(controller) {
          setTimeout(() => {
            const result = id === "retry" ? "0x00" : "0x01";
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, result })));
            controller.close();
            finished.push(id);
            active--;
          }, id === "slow" ? 20 : 1);
        },
      }));
    });
    const pending = fetchOnChainRates(undefined, chains, "key");
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;
    expect([peak, active]).toEqual([2, 0]);
    expect(finished).toEqual(["fast", "fast", "retry", "explorer", "slow"]);
    expect([...result.rates.keys()]).toEqual(["slow", "fast", "retry"]);
    expect(result.rates.get("fast")?.sourceTvlUsd).toBe(1);
    expect(result).toMatchObject({
      failureBreakdown: { rejected: 1 }, attemptedCount: 4, explorerAttemptedCount: 1, explorerResolvedCount: 1,
    });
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
