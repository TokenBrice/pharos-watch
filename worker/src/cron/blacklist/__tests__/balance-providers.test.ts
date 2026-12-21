import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import {
  fetchEvmTokenBalance,
  fetchEvmTokenBalanceRaw,
  fetchTronTokenCurrentBalance,
} from "../../../lib/blacklist/balance-providers";
import type { ContractEventConfig } from "../../../lib/blacklist-contracts";
import type { ChainRpcConfig, RpcEndpoint } from "../../../lib/chain-registry";
import { createBudget } from "../../../lib/evm-logs";

import { ethereumConfig } from "./balance.test-support";

/** Registry-only chain config: this lane resolves chain RPCs from registry endpoints. */
function chainRpcFixture(urls: string[]): Map<string, ChainRpcConfig> {
  const endpoints: RpcEndpoint[] = urls.map((url) => ({
    url,
    operator: "public",
    keyed: false,
    position: "registry",
    stateHistory: "archive",
    logsHistory: "full",
  }));
  return new Map([
    ["ethereum", {
      chainId: "ethereum",
      chainName: "Ethereum",
      type: "evm",
      endpoints,
      explorerUrl: "https://etherscan.io",
    }],
  ]);
}

const tronConfig: ContractEventConfig = {
  configKey: "tron-tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t",
  chain: {
    chainId: "tron",
    chainName: "Tron",
    evmChainId: null,
    explorerUrl: "https://tronscan.org",
    type: "tron",
  },
  stablecoinId: "usdt-tether",
  stablecoin: "USDT",
  contractAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
  decimals: 6,
  events: [],
};

describe("fetchTronTokenCurrentBalance", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([1, 10])("stops Tron REST fallback when JSON-RPC exhausts budget %i", async (limit) => {
    const fetchMock = mockFetch([
      { match: "/jsonrpc", status: 503, body: { result: null } },
      { match: "/v1/accounts/", body: { data: [{ trc20: [{ [tronConfig.contractAddress]: "1000000" }] }] } },
    ], { requireMatch: true });
    const budget = createBudget(limit);
    budget.count = limit - 1;
    const amount = await fetchTronTokenCurrentBalance(
      tronConfig, "TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2Aa", null, async (fn) => fn(), budget,
    );
    expect(budget.count).toBe(limit);
    expect(amount).toBeNull();
    expect(fetchMock.getHistory()).toHaveLength(1);
  });

  it("extracts the configured token balance from the Tron account payload", async () => {
    mockFetch([{
      match: "api.trongrid.io",
      body: {
        data: [
          {
            trc20: [
              { TXYZ: "1" },
              { [tronConfig.contractAddress]: "50000003770001" },
            ],
          },
        ],
      },
    }]);

    const amount = await fetchTronTokenCurrentBalance(
      tronConfig,
      "0x2004662f694f30fd269e4cccba222654b5f0538b",
      null,
      async (fn) => fn(),
      createBudget(10),
    );

    expect(amount).toBe(50_000_003.770001);
  });

  it.each(["   ", "0x00", "-1", "1.2", "0"])("validates both encodings before resolving a Tron balance (%j)", async (raw) => {
    mockFetch([
      { match: "/jsonrpc", body: { jsonrpc: "2.0", id: 1, result: "0x00" } },
      { match: "/v1/accounts/", body: { data: [{ trc20: [{ [tronConfig.contractAddress]: raw }] }] } },
    ]);
    const budget = createBudget(2);
    expect(await fetchTronTokenCurrentBalance(tronConfig, "TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2Aa", null,
      async (fn) => fn(), budget)).toBe(raw === "0" ? 0 : null);
    expect(budget.count).toBe(2);
  });

  it("returns null when the account has no tracked token balance entry", async () => {
    mockFetch([{
      match: "api.trongrid.io",
      body: { data: [{ trc20: [{ TXYZ: "1" }] }] },
    }]);

    const amount = await fetchTronTokenCurrentBalance(
      tronConfig,
      "TCtVtrdy8sSXGMx1QYUjMrAvau1pduC2Aa",
      null,
      async (fn) => fn(),
      createBudget(10),
    );

    expect(amount).toBeNull();
  });
});

describe.each([100, "latest"] as const)("fetchEvmTokenBalance at %s", (blockNumberOrTag) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips registry-positioned Dwellir in balance recovery", async () => {
    const rpcs = chainRpcFixture(["https://chain-rpc.test"]);
    const config = rpcs.get("ethereum")!;
    config.endpoints = [{
      url: "https://dwellir-balance.test", operator: "dwellir", keyed: true,
      position: "registry", stateHistory: "archive", logsHistory: "full",
    }, ...config.endpoints];
    const fetchMock = mockFetch([
      { match: "chain-rpc.test", body: { id: 1, result: "0x0f4240" } },
    ], { requireMatch: true });
    const amount = await fetchEvmTokenBalance(
      ethereumConfig, "0x0000000000000000000000000000000000000abc", blockNumberOrTag,
      null, null, async (fn) => fn(), createBudget(10), undefined, rpcs,
    );
    expect(amount).toBe(1);
    expect(fetchMock.getHistory().map((call) => call.url)).toEqual(["https://chain-rpc.test/"]);
  });

  it("reads the requested balance via the Etherscan proxy path", async () => {
    const fetchMock = mockFetch([{
      match: "etherscan.io",
      body: {
        status: "1",
        message: "OK",
        result: "0x0000000000000000000000000000000000000000000000000000000002faf080",
      },
    }]);

    const amount = await fetchEvmTokenBalance(
      ethereumConfig,
      "0x0000000000000000000000000000000000000abc",
      blockNumberOrTag,
      "test-key",
      null, // no dRPC
      async (fn) => fn(),
      createBudget(10),
    );

    expect(amount).toBe(50);
    expect(new URL(fetchMock.getHistory()[0].url).searchParams.get("tag"))
      .toBe(blockNumberOrTag === "latest" ? "latest" : "0x64");
  });

  it.each([0, 1, 2])("selects the first successful provider after %i failures", async (failures) => {
    const fetchMock = mockFetch([
      { match: "drpc.org", body: { id: 1, result: failures > 0 ? null : "0x0f4240" } },
      { match: "chain-rpc.test", body: { id: 1, result: failures > 1 ? null : "0x1e8480" } },
      { match: "etherscan.io", body: { result: "0x2dc6c0" } },
    ], { requireMatch: true });
    const amount = await fetchEvmTokenBalance(
      ethereumConfig, "0x0000000000000000000000000000000000000abc", blockNumberOrTag,
      "etherscan-key", "drpc-key", async (fn) => fn(), createBudget(10), undefined,
      chainRpcFixture(["https://chain-rpc.test"]),
    );
    expect(amount).toBe(failures + 1);
    const history = fetchMock.getHistory();
    expect(history.map(({ url }) => new URL(url).hostname)).toEqual(
      ["lb.drpc.org", "chain-rpc.test", "api.etherscan.io"].slice(0, failures + 1),
    );
    for (const request of history) {
      expect(request.body ? JSON.parse(request.body).params[1] : new URL(request.url).searchParams.get("tag"))
        .toBe(blockNumberOrTag === "latest" ? "latest" : "0x64");
    }
  });

  it("retains an observed zero without consulting later providers", async () => {
    const fetchMock = mockFetch([{ match: "drpc.org", body: { id: 1, result: `0x${"0".repeat(64)}` } }], { requireMatch: true });
    expect(await fetchEvmTokenBalance(
      ethereumConfig, "0x0000000000000000000000000000000000000abc", blockNumberOrTag,
      "etherscan-key", "drpc-key", async (fn) => fn(), createBudget(10),
    )).toBe(0);
    expect(fetchMock.getHistory()).toHaveLength(1);
  });
});

describe("fetchEvmTokenBalanceRaw", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["drpc", "chain_rpc", "etherscan"] as const)("preserves raw precision through %s", async (provider) => {
    const raw = 9_007_199_254_740_993n;
    const fetchMock = mockFetch([
      { match: "drpc.org", body: { id: 1, result: "0x" + raw.toString(16) } },
      { match: "chain-rpc.test", body: { id: 1, result: "0x" + raw.toString(16) } },
      { match: "etherscan.io", body: { result: "0x" + raw.toString(16) } },
    ], { requireMatch: true });
    const budget = createBudget(10);
    const onProviderAttempt = vi.fn();
    expect(await fetchEvmTokenBalanceRaw(
      ethereumConfig, "0x0000000000000000000000000000000000000abc", 100,
      "etherscan-key", provider === "drpc" ? "drpc-key" : null, async (fn) => fn(), budget,
      undefined, provider === "chain_rpc" ? chainRpcFixture(["https://chain-rpc.test"]) : undefined,
      { onProviderAttempt },
    )).toBe(raw);
    expect(budget.count).toBe(1);
    expect(fetchMock.getHistory()).toHaveLength(1);
    expect(onProviderAttempt).toHaveBeenCalledExactlyOnceWith(provider);
  });

  it.each([["0x00", 0n], [null, null]] as const)("reads pinned state without an unpinned fallback for %s", async (result, expected) => {
    const now = Math.floor(Date.now() / 1000);
    const header = { number: 100, timestamp: now - 1, hash: `0x${"a".repeat(64)}` as const };
    const fetchMock = mockFetch([{ match: "chain-rpc.test", body: { jsonrpc: "2.0", id: 1, result } }], { requireMatch: true });
    const budget = createBudget(10);
    expect(await fetchEvmTokenBalanceRaw(
      ethereumConfig, "0x0000000000000000000000000000000000000abc", header.number,
      "etherscan-key", "drpc-key", async (fn) => fn(), budget,
      undefined, chainRpcFixture(["https://chain-rpc.test"]),
      { finalizedPin: { chainId: "ethereum", header, finalized: header, observedAtSec: now, maxAgeSec: 300 } },
    )).toBe(expected);
    const history = fetchMock.getHistory();
    expect(history).toHaveLength(1);
    expect(JSON.parse(history[0]!.body!).params[1]).toEqual({ blockHash: header.hash, requireCanonical: true });
    expect(budget.count).toBe(1);
  });

  it.each(["0x", "-1", "0xzz", "0x" + "ff".repeat(33)])("rejects invalid uint256 %s and tries the next provider", async (result) => {
    const fetchMock = mockFetch([
      { match: "drpc.org", body: { id: 1, result } },
      { match: "chain-rpc.test", body: { id: 1, result: "0x00" } },
    ], { requireMatch: true });
    const budget = createBudget(10);
    expect(await fetchEvmTokenBalanceRaw(
      ethereumConfig, "0x0000000000000000000000000000000000000abc", 100,
      "etherscan-key", "drpc-key", async (fn) => fn(), budget,
      undefined, chainRpcFixture(["https://chain-rpc.test"]),
    )).toBe(0n);
    expect(budget.count).toBe(2);
    expect(fetchMock.getHistory()).toHaveLength(2);
  });

  it.each(["drpc", "etherscan"] as const)("does not retry %s or exceed the subrequest budget on HTTP failure", async (provider) => {
    const fetchMock = mockFetch([
      { match: provider === "drpc" ? "drpc.org" : "etherscan.io", body: {}, status: 503 },
    ], { requireMatch: true });
    const budget = createBudget(1);
    expect(await fetchEvmTokenBalanceRaw(
      ethereumConfig, "0x0000000000000000000000000000000000000abc", 100,
      "etherscan-key", provider === "drpc" ? "drpc-key" : null, async (fn) => fn(), budget,
    )).toBeNull();
    expect(budget.count).toBe(1);
    expect(fetchMock.getHistory()).toHaveLength(1);
  });

  it("stops fallback when the runtime deadline expires after a failed read", async () => {
    const now = Date.now();
    const fetchMock = mockFetch([{
      match: "chain-rpc.test",
      respond: () => {
        vi.spyOn(Date, "now").mockReturnValue(now + 100);
        return { body: { id: 1, result: null } };
      },
    }], { requireMatch: true });
    const budget = createBudget(10);
    expect(await fetchEvmTokenBalanceRaw(
      ethereumConfig, "0x0000000000000000000000000000000000000abc", 100,
      "etherscan-key", null, async (fn) => fn(), budget,
      undefined, chainRpcFixture(["https://chain-rpc.test", "https://fallback.test"]),
      { deadlineMs: now + 100 },
    )).toBeNull();
    expect(budget.count).toBe(1);
    expect(fetchMock.getHistory()).toHaveLength(1);
  });

  it("rechecks the deadline after waiting for the Etherscan limiter", async () => {
    const now = Date.now();
    const fetchMock = mockFetch([], { requireMatch: true });
    const budget = createBudget(10);
    expect(await fetchEvmTokenBalanceRaw(
      ethereumConfig, "0x0000000000000000000000000000000000000abc", 100,
      "etherscan-key", null, async (fn) => {
        vi.spyOn(Date, "now").mockReturnValue(now + 100);
        return fn();
      }, budget, undefined, undefined, { deadlineMs: now + 100 },
    )).toBeNull();
    expect(budget.count).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
