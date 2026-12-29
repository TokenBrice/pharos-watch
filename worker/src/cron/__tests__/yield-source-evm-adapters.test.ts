import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";

vi.mock("../../lib/evm-rpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/evm-rpc")>();
  return {
    ...actual,
    fetchEvmBlockHeaderAtTag: vi.fn(async () => ({ number: 42, timestamp: Math.floor(Date.now() / 1000) - 15 })),
    fetchEvmMulticall3Aggregate3AtBlock: vi.fn(),
  };
});

import type { ChainRpcConfig } from "../../lib/chain-registry";
import { fetchEvmMulticall3Aggregate3AtBlock, type EvmMulticall3Call } from "../../lib/evm-rpc";
import { COMPOUND_V3_COMETS } from "../../lib/yield-config/family-registry";
import { makeChainRpcConfig } from "../../test-helpers/chain-rpc-fixtures.test-support";
import { deploymentFor } from "../yield-sync/optional-source-runtime";
import { fetchCompoundV3SupplyRates } from "../yield-sync/sources-compound-v3";
import { loadYieldSyncState } from "../yield-sync/state";
import { appendPoolFamilyYieldSources } from "../yield-sync/resolve-pools";
import type { ResolvedYieldCandidate, ResolvedYieldEntry } from "../yield-sync/types";

const mockMulticall = vi.mocked(fetchEvmMulticall3Aggregate3AtBlock);

function uintWord(value: bigint): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function addrWord(address: string): `0x${string}` {
  return `0x${address.replace(/^0x/, "").toLowerCase().padStart(64, "0")}`;
}

function makeChainRpcs(chains: string[] = ["ethereum"]): Map<string, ChainRpcConfig> {
  return new Map(chains.map((chain): [string, ChainRpcConfig] => [
    chain,
    makeChainRpcConfig({
      chainId: chain,
      rpcUrls: [`https://rpc.${chain}.example.com`, `https://fallback.${chain}.example.com`],
      explorerUrl: `https://explorer.${chain}.example.com`,
    }),
  ]));
}

const usdcPrices = () => new Map([
  ["usdc-circle", {
    price: 0.98, priceSource: "coingecko", priceObservedAt: Math.floor(Date.now() / 1000),
    priceObservedAtMode: "upstream" as const, priceUpdatedAt: null,
  }],
  ["usdt-tether", {
    price: 1.0, priceSource: "coingecko", priceObservedAt: Math.floor(Date.now() / 1000),
    priceObservedAtMode: "upstream" as const, priceUpdatedAt: null,
  }],
]);

function answerCompoundCalls(
  calls: readonly EvmMulticall3Call[],
  values: { util: bigint; supply: bigint; rate: bigint; baseTokenByComet?: Record<string, string> },
) {
  const defaultBaseToken = (call: EvmMulticall3Call): string => {
    const mapped = values.baseTokenByComet?.[call.target.toLowerCase()];
    if (mapped) return mapped;
    const [chain, symbol] = call.label.split(":");
    const id = symbol === "USDT" ? "usdt-tether" : symbol === "USDS" ? "usds-sky" : "usdc-circle";
    return deploymentFor(id, chain!)!.address;
  };
  return calls.map((call) => {
    if (call.callData.startsWith("0xc55dae63")) {
      return { label: call.label, success: true, returnData: addrWord(defaultBaseToken(call)) };
    }
    const word = call.callData.startsWith("0x7eb71131")
      ? values.util
      : call.callData.startsWith("0x18160ddd")
        ? values.supply
        : values.rate;
    return { label: call.label, success: true, returnData: uintWord(word) };
  });
}

describe("fetchCompoundV3SupplyRates", () => {
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

  it("derives APY from per-second supply rate via Multicall3", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const nowSec = Math.floor(Date.now() / 1000);
    mockMulticall.mockImplementation(async (_chain, calls) =>
      answerCompoundCalls(calls, {
        util: 687_700_000_000_000_000n,
        supply: 125_000_000_000_000n,
        rate: 795_585_475n,
      }),
    );

    const { results, telemetry } = await fetchCompoundV3SupplyRates(
      [
        { stablecoinId: "usdc-circle", chain: "ethereum", comet: "0xc3d688B66703497DAA19211EEdff47f25384cdc3", symbol: "USDC" },
      ],
      undefined,
      makeChainRpcs(),
      usdcPrices(),
    );
    expect(results.length).toBe(1);
    expect(results[0].stablecoinId).toBe("usdc-circle");
    expect(results[0].yield.currentApy).toBeGreaterThan(0);
    expect(results[0].yield.sourcePool).toBe("0xc3d688B66703497DAA19211EEdff47f25384cdc3");
    expect(results[0].yield.sourceTvlUsd).toBe(122_500_000);
    expect(results[0].yield.sourceKey).toContain("protocol-api:compound-v3-supply:");
    expect(results[0].yield.sourceObservedAt).toBe(nowSec - 15);
    expect(mockMulticall.mock.calls.map(call => call[2])).toEqual([42, 42]);
    expect(results[0].yield.comparisonAnchorObservedAt).toBeNull();
    expect(telemetry.resolvedTargetCount).toBe(1);
    expect(telemetry.emittedCount).toBe(1);
    expect(telemetry.missingTargetCount).toBe(0);
    expect(mockMulticall).toHaveBeenCalledWith(
      "ethereum",
      expect.any(Array),
      42,
      expect.objectContaining({
        extraRpcUrls: [
          "https://fallback.ethereum.example.com",
          "https://rpc.ethereum.example.com",
        ],
        maxRetries: 0,
      }),
    );
  });

  it("batches multiple Comets on the same chain into one Multicall3 request per pass", async () => {
    mockMulticall.mockImplementation(async (_chain, calls) =>
      answerCompoundCalls(calls, {
        util: 687_700_000_000_000_000n,
        supply: 50_000_000_000_000n,
        rate: 795_585_475n,
      }),
    );

    const { results, telemetry } = await fetchCompoundV3SupplyRates(
      [
        { stablecoinId: "usdc-circle", chain: "ethereum", comet: "0xc3d688B66703497DAA19211EEdff47f25384cdc3", symbol: "USDC" },
        { stablecoinId: "usdt-tether", chain: "ethereum", comet: "0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840", symbol: "USDT" },
      ],
      undefined,
      makeChainRpcs(["ethereum"]),
      usdcPrices(),
    );

    expect(results).toHaveLength(2);
    expect(telemetry.resolvedTargetCount).toBe(2);
    // 1 Multicall3 for [util, totalSupply, baseToken] × 2 comets + 1 Multicall3 for [getSupplyRate] × 2 comets.
    expect(mockMulticall).toHaveBeenCalledTimes(2);
    expect(mockMulticall.mock.calls[0]![1]).toHaveLength(6);
    expect(mockMulticall.mock.calls[1]![1]).toHaveLength(2);
  });

  it("drops legacy bridged Arbitrum USDC.e from COMPOUND_V3_COMETS and rejects mismatched baseToken() on-chain", async () => {
    expect(
      COMPOUND_V3_COMETS.some((comet) => comet.comet.toLowerCase() === "0xa5edbdd9646f8dff606d7448e414884c7d905dca"),
    ).toBe(false);

    const bridgedComet = "0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA";
    const nativeComet = "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf";
    mockMulticall.mockImplementation(async (_chain, calls) =>
      answerCompoundCalls(calls, {
        util: 687_700_000_000_000_000n,
        supply: 50_000_000_000_000n,
        rate: 795_585_475n,
        baseTokenByComet: {
          // Legacy Arbitrum USDC.e address (not native Arbitrum USDC 0xaf88...5831).
          [bridgedComet.toLowerCase()]: "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8",
        },
      }),
    );

    const { results, telemetry } = await fetchCompoundV3SupplyRates(
      [
        { stablecoinId: "usdc-circle", chain: "arbitrum", comet: bridgedComet, symbol: "USDC" },
        { stablecoinId: "usdc-circle", chain: "arbitrum", comet: nativeComet, symbol: "USDC" },
      ],
      undefined,
      makeChainRpcs(["arbitrum"]),
      usdcPrices(),
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.comet).toBe(nativeComet);
    expect(results[0]!.baseTokenAddress).toBe("0xaf88d065e77c8cc2239327c5edb3a432268e5831");
    expect(telemetry.missingTargetCount).toBe(1);
    expect(telemetry.missingReasonCounts["base-token-mismatch"]).toBe(1);
  });

  it("isolates partial per-market Multicall3 failures so healthy Comets survive and failed markets never emit 0%", async () => {
    const usdcComet = "0xc3d688B66703497DAA19211EEdff47f25384cdc3";
    const usdtComet = "0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840";
    mockMulticall.mockImplementation(async (_chain, calls) =>
      answerCompoundCalls(calls, {
        util: 687_700_000_000_000_000n,
        supply: 50_000_000_000_000n,
        rate: 795_585_475n,
      }).map((res, index) =>
        calls[index]!.target.toLowerCase() === usdtComet.toLowerCase() && calls[index]!.callData.startsWith("0xd955759d")
          ? { label: res.label, success: false, returnData: "0x" as const }
          : res,
      ),
    );

    const { results, telemetry } = await fetchCompoundV3SupplyRates(
      [
        { stablecoinId: "usdc-circle", chain: "ethereum", comet: usdcComet, symbol: "USDC" },
        { stablecoinId: "usdt-tether", chain: "ethereum", comet: usdtComet, symbol: "USDT" },
      ],
      undefined,
      makeChainRpcs(["ethereum"]),
      usdcPrices(),
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.stablecoinId).toBe("usdc-circle");
    expect(results[0]!.yield.currentApy).toBeGreaterThan(0);
    expect(results.some((r) => r.stablecoinId === "usdt-tether")).toBe(false);
    expect(telemetry.missingTargetCount).toBe(1);
    expect(telemetry.missingReasonCounts["supply-rate-unavailable"]).toBe(1);
  });

  it("returns empty telemetry on RPC failure", async () => {
    mockMulticall.mockResolvedValue(null);
    const { results, telemetry } = await fetchCompoundV3SupplyRates(
      [{ stablecoinId: "usdc-circle", chain: "ethereum", comet: "0xabc", symbol: "USDC" }],
      undefined,
      makeChainRpcs(),
    );
    expect(results).toEqual([]);
    expect(telemetry.missingTargetCount).toBe(1);
    expect(telemetry.missingReasonCounts["utilization-unavailable"]).toBe(1);
  });

  it("still probes the primary RPC when no fallback URL exists", async () => {
    mockMulticall.mockImplementation(async (_chain, calls) =>
      answerCompoundCalls(calls, {
        util: 687_700_000_000_000_000n,
        supply: 25_000_000_000_000n,
        rate: 795_585_475n,
      }),
    );

    const chainRpcs = new Map<string, ChainRpcConfig>([[
      "ethereum",
      makeChainRpcConfig({
        chainId: "ethereum",
        rpcUrls: ["https://rpc.ethereum.example.com"],
        explorerUrl: "https://explorer.ethereum.example.com",
      }),
    ]]);

    const { results } = await fetchCompoundV3SupplyRates(
      [{ stablecoinId: "usdc-circle", chain: "ethereum", comet: "0xabc", symbol: "USDC" }],
      undefined,
      chainRpcs,
      usdcPrices(),
    );

    expect(results).toHaveLength(1);
    expect(mockMulticall).toHaveBeenCalledWith(
      "ethereum",
      expect.any(Array),
      42,
      expect.objectContaining({
        extraRpcUrls: ["https://rpc.ethereum.example.com"],
      }),
    );
  });

  it("rejects retired legacy Arbitrum USDC.e (0xA5ED) from a 2h-old v1 supplemental cache during rolling-upgrade hydration and resolution", async () => {
    const nowSec = 1_798_541_000;
    const cachedAt = nowSec - 2 * 3600;
    const nativeArbUsdc = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
    const legacyComet = "0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA";
    const nativeComet = "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf";

    const legacyCandidate: ResolvedYieldCandidate = {
      symbol: "USDC",
      chain: "arbitrum",
      // Pre-upgrade v1 snapshots stamped native Arbitrum USDC's tracked address onto the legacy 0xA5ED Comet.
      address: nativeArbUsdc,
      yield: {
        currentApy: 5.1,
        apyBase: 5.1,
        apyReward: null,
        sourcePool: legacyComet,
        sourceTvlUsd: 25_000_000,
        dataSource: "protocol-api",
        exchangeRate: null,
        sourceKey: `protocol-api:compound-v3-supply:arbitrum:${legacyComet.toLowerCase()}`,
        yieldSource: "Compound V3 (arbitrum)",
        yieldType: "lending-opportunity",
        sourceObservedAt: cachedAt,
        comparisonAnchorObservedAt: null,
      },
    };
    const nativeCandidate: ResolvedYieldCandidate = {
      symbol: "USDC",
      chain: "arbitrum",
      address: nativeArbUsdc,
      yield: {
        currentApy: 4.4,
        apyBase: 4.4,
        apyReward: null,
        sourcePool: nativeComet,
        sourceTvlUsd: 80_000_000,
        dataSource: "protocol-api",
        exchangeRate: null,
        sourceKey: `protocol-api:compound-v3-supply:arbitrum:${nativeComet.toLowerCase()}`,
        yieldSource: "Compound V3 (arbitrum)",
        yieldType: "lending-opportunity",
        sourceObservedAt: cachedAt,
        comparisonAnchorObservedAt: null,
      },
    };
    const wrongAssetCandidate: ResolvedYieldCandidate = {
      ...nativeCandidate,
      address: "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8", // bridged USDC.e address bound to native Comet
    };

    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
        "yield:supplemental-sources:v1:compoundV3",
        JSON.stringify({
          version: 1,
          updatedAt: cachedAt,
          source: "sync-yield-supplemental",
          sourceCount: 3,
          data: [legacyCandidate, nativeCandidate, wrongAssetCandidate],
        }),
        cachedAt,
      );

      // 1. Hydration via loadYieldSyncState drops retired 0xA5ED and mismatched asset bindings, keeping native 0x9c4e.
      const loaded = await loadYieldSyncState({ db, startSec: nowSec });
      expect(loaded.supplementalCandidates.map((c) => c.yield.sourceKey)).toEqual([
        nativeCandidate.yield.sourceKey,
      ]);

      // 2. Direct resolution via appendPoolFamilyYieldSources also enforces active COMPOUND_V3_COMETS admission.
      const resolved: ResolvedYieldEntry[] = [];
      appendPoolFamilyYieldSources({
        resolved,
        dlPools: [],
        supplementalCandidates: [legacyCandidate, nativeCandidate, wrongAssetCandidate],
        safetyScores: new Map([["usdc-circle", { score: 90, grade: "A" }]]),
        safetySnapshotAvailable: true,
        stablecoinSupplyById: new Map([["usdc-circle", 30_000_000_000]]),
        stablecoinSupplyMapState: "ok",
      });
      expect(resolved.map((entry) => entry.yield?.sourceKey)).toEqual([
        nativeCandidate.yield.sourceKey,
      ]);
    } finally {
      sqlite.close();
    }
  });
});
