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
import {
  COMPOUND_V3_COMETS,
  isAdmittedCompoundV3Candidate,
  REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  type SupplementalSourceFamilyKey,
} from "../../lib/yield-config/family-registry";
import { loadYieldHealthSummary } from "../../lib/status/yield-health";
import {
  buildYieldSupplementalRunOutcome,
  getYieldSupplementalFamilyCacheKey,
  getYieldSupplementalRunOutcomeCacheKey,
  supplementalFamilySnapshotHash,
  type SupplementalFamilyCacheResult,
} from "../yield-sync/cache";
import { runNonDlYieldCoverageAudit } from "../yield-coverage-audit";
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

  it("guards non-string nested fields in isAdmittedCompoundV3Candidate and quarantines only a malformed { chain: {} } cached candidate through loadYieldSyncState", async () => {
    const nowSec = 1_798_541_000;
    const cachedAt = nowSec - 1800;
    const nativeArbUsdc = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
    const nativeComet = "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf";
    const validCandidate: ResolvedYieldCandidate = {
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
    const malformedChainCandidate = {
      ...validCandidate,
      yield: {
        ...validCandidate.yield,
        chain: {},
      },
    };

    // Direct calls with malformed non-string nested fields return false instead of throwing.
    for (const malformed of [
      malformedChainCandidate,
      { ...validCandidate, chain: {} },
      { ...validCandidate, symbol: {} },
      { ...validCandidate, address: {} },
      { ...validCandidate, stablecoinId: {} },
      { ...validCandidate, yield: { ...validCandidate.yield, sourcePool: {} } },
      { ...validCandidate, yield: { ...validCandidate.yield, sourceKey: {} } },
    ]) {
      expect(() =>
        isAdmittedCompoundV3Candidate(malformed as unknown as Parameters<typeof isAdmittedCompoundV3Candidate>[0]),
      ).not.toThrow();
      expect(
        isAdmittedCompoundV3Candidate(malformed as unknown as Parameters<typeof isAdmittedCompoundV3Candidate>[0]),
      ).toBe(false);
    }
    expect(
      isAdmittedCompoundV3Candidate(validCandidate, {} as unknown as string),
    ).toBe(false);

    // Mixed valid + malformed { chain: {} } cache row through loadYieldSyncState quarantines only the malformed row.
    vi.useFakeTimers();
    vi.setSystemTime(nowSec * 1000);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
        getYieldSupplementalFamilyCacheKey("compoundV3"),
        JSON.stringify({
          version: 1,
          updatedAt: cachedAt,
          source: "sync-yield-supplemental",
          sourceCount: 2,
          data: [malformedChainCandidate, validCandidate],
        }),
        cachedAt,
      );

      const loaded = await loadYieldSyncState({ db, startSec: nowSec });
      expect(loaded.supplementalCandidates.map((candidate) => candidate.yield.sourceKey)).toEqual([
        validCandidate.yield.sourceKey,
      ]);
      expect(loaded.supplementalMeta.unavailableRequiredFamilies).not.toContain("compoundV3");
    } finally {
      fetchSpy.mockRestore();
      vi.useRealTimers();
      sqlite.close();
    }
  });

  it("treats a retired-only 0xA5ED Compound V3 snapshot as unavailable across loadYieldSyncState, loadYieldHealthSummary, and runNonDlYieldCoverageAudit while preserving valid siblings", async () => {
    vi.useFakeTimers();
    const nowSec = 1_798_541_000;
    const cachedAt = nowSec - 1800;
    vi.setSystemTime(nowSec * 1000);

    const nativeArbUsdc = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
    const legacyComet = "0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA";
    const nativeComet = "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf";

    const legacyCandidate: ResolvedYieldCandidate = {
      symbol: "USDC",
      chain: "arbitrum",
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
      ...legacyCandidate,
      yield: {
        ...legacyCandidate.yield,
        currentApy: 4.4,
        apyBase: 4.4,
        sourcePool: nativeComet,
        sourceTvlUsd: 80_000_000,
        sourceKey: `protocol-api:compound-v3-supply:arbitrum:${nativeComet.toLowerCase()}`,
      },
    };
    const healthySiblingCandidate = (family: SupplementalSourceFamilyKey): ResolvedYieldCandidate => ({
      symbol: "USDC",
      chain: "ethereum",
      address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      yield: {
        currentApy: 3.5,
        apyBase: 3.5,
        apyReward: null,
        sourcePool: `pool-${family}`,
        sourceTvlUsd: 50_000_000,
        dataSource: "protocol-api",
        exchangeRate: null,
        sourceKey: `protocol-api:${family}:ethereum:0x1`,
        yieldSource: `${family} fixture`,
        yieldType: "lending-opportunity",
        sourceObservedAt: cachedAt,
        comparisonAnchorObservedAt: null,
      },
    });

    const seedAllFamilies = (
      sqlite: ReturnType<typeof createLatestSchemaSqlite>["sqlite"],
      compoundCandidates: ResolvedYieldCandidate[],
    ) => {
      const upsert = sqlite.prepare(
        "INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)",
      );
      upsert.run(
        "yield-rankings",
        JSON.stringify({ updatedAt: nowSec - 120, rankings: [] }),
        nowSec - 120,
      );
      const familyHashes: Partial<Record<SupplementalSourceFamilyKey, string>> = {};
      const familyCacheResults = {} as Record<SupplementalSourceFamilyKey, SupplementalFamilyCacheResult>;
      for (const family of REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS) {
        const data = family === "compoundV3" ? compoundCandidates : [healthySiblingCandidate(family)];
        const value = JSON.stringify({
          version: 1,
          updatedAt: cachedAt,
          source: "sync-yield-supplemental",
          sourceCount: data.length,
          data,
        });
        upsert.run(getYieldSupplementalFamilyCacheKey(family), value, cachedAt);
        familyHashes[family] = supplementalFamilySnapshotHash({ value, updatedAt: cachedAt });
        familyCacheResults[family] = "published";
      }
      upsert.run(
        getYieldSupplementalRunOutcomeCacheKey(),
        buildYieldSupplementalRunOutcome(familyCacheResults, [], cachedAt, {}, familyHashes),
        cachedAt,
      );
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      // 1. Retired-only 0xA5ED snapshot -> 0 admissible Compound rows => unavailable across all 3 consumers.
      seedAllFamilies(sqlite, [legacyCandidate]);

      const syncState = await loadYieldSyncState({ db, startSec: nowSec });
      expect(syncState.supplementalCandidates.some((c) => c.yield.sourceKey.includes("compound-v3-supply"))).toBe(false);
      expect(syncState.supplementalMeta.fallbackMode).toBe("partial-family-cache");
      expect(syncState.supplementalMeta.unavailableRequiredFamilies).toEqual(["compoundV3"]);

      const healthSummary = await loadYieldHealthSummary(db, nowSec, {});
      expect(healthSummary.supplemental.families?.compoundV3).toMatchObject({
        status: "unknown",
        sourceCount: null,
        unavailableReason: "supplemental-malformed",
        retained: false,
      });
      expect(healthSummary.supplemental.freshFamilyCount).toBe(REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS.length - 1);
      expect(healthSummary.supplemental.missingFamilyCount).toBe(1);
      expect(healthSummary.supplemental.status).toBe("degraded");

      const auditResult = await runNonDlYieldCoverageAudit({
        db,
        poolMeta: { mode: "unavailable", updatedAt: null, ageSeconds: null, poolCount: 0, fallbackMode: null },
        unavailablePoolIds: new Set(),
      });
      expect(auditResult.status).toBe("ok");
      const auditRow = sqlite
        .prepare("SELECT value FROM cache WHERE key = 'yield-coverage-audit'")
        .get() as { value: string };
      const auditReport = JSON.parse(auditRow.value) as {
        supplementalHealthyFamilyCount: number;
        supplementalInventory: {
          healthyCount: number;
          findings: Array<{ family: string; reasons: string[]; candidateCount: number | null }>;
        };
      };
      expect(auditReport.supplementalHealthyFamilyCount).toBe(REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS.length - 1);
      expect(auditReport.supplementalInventory.healthyCount).toBe(REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS.length - 1);
      expect(auditReport.supplementalInventory.findings).toEqual([
        expect.objectContaining({
          family: "compoundV3",
          reasons: ["missing-snapshot"],
          candidateCount: null,
        }),
      ]);

      // 2. Mixed retired 0xA5ED + valid native 0x9c4e -> preserves valid sibling across all 3 consumers.
      seedAllFamilies(sqlite, [legacyCandidate, nativeCandidate]);

      const mixedState = await loadYieldSyncState({ db, startSec: nowSec });
      expect(
        mixedState.supplementalCandidates
          .filter((c) => c.yield.sourceKey.includes("compound-v3-supply"))
          .map((c) => c.yield.sourceKey),
      ).toEqual([nativeCandidate.yield.sourceKey]);
      expect(mixedState.supplementalMeta.fallbackMode).toBeNull();
      expect(mixedState.supplementalMeta.unavailableRequiredFamilies).toEqual([]);

      const mixedHealth = await loadYieldHealthSummary(db, nowSec, {});
      expect(mixedHealth.supplemental.families?.compoundV3).toMatchObject({
        status: "healthy",
        sourceCount: 1,
        unavailableReason: null,
        retained: false,
      });
      expect(mixedHealth.supplemental.freshFamilyCount).toBe(REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS.length);
      expect(mixedHealth.supplemental.missingFamilyCount).toBe(0);
      expect(mixedHealth.supplemental.status).toBe("healthy");

      const mixedAuditResult = await runNonDlYieldCoverageAudit({
        db,
        poolMeta: { mode: "unavailable", updatedAt: null, ageSeconds: null, poolCount: 0, fallbackMode: null },
        unavailablePoolIds: new Set(),
      });
      expect(mixedAuditResult.status).toBe("ok");
      const mixedAuditRow = sqlite
        .prepare("SELECT value FROM cache WHERE key = 'yield-coverage-audit'")
        .get() as { value: string };
      const mixedAuditReport = JSON.parse(mixedAuditRow.value) as {
        supplementalHealthyFamilyCount: number;
        supplementalInventory: { healthyCount: number; findings: unknown[] };
      };
      expect(mixedAuditReport.supplementalHealthyFamilyCount).toBe(REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS.length);
      expect(mixedAuditReport.supplementalInventory.healthyCount).toBe(REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS.length);
      expect(mixedAuditReport.supplementalInventory.findings).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      vi.useRealTimers();
      sqlite.close();
    }
  });
});
