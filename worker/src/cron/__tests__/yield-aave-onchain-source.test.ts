import { afterEach, describe, expect, it, vi } from "vitest";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";

vi.mock("../../lib/evm-rpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/evm-rpc")>();
  return {
    ...actual,
    fetchEvmBlockHeaderAtTag: vi.fn(async () => ({ number: 42, timestamp: Math.floor(Date.now() / 1000) - 12 })),
    fetchEvmMulticall3Aggregate3AtBlock: vi.fn(),
  };
});

vi.mock("../../lib/db-cache", () => ({
  getCache: vi.fn(),
  getCaches: vi.fn(async () => new Map()),
  setCache: vi.fn(async () => undefined),
  setCacheIfNewer: vi.fn(async () => ({ written: true, skippedBecauseNewer: false })),
}));

const failSibling = vi.hoisted(() => async () => { throw new Error("family stubbed by the Aave suite"); });
vi.mock("../yield-sync/sources-morpho-vaults", async (load) => ({
  ...await load<typeof import("../yield-sync/sources-morpho-vaults")>(), fetchMorphoVaultSources: failSibling,
}));
vi.mock("../yield-sync/sources-pendle", async (load) => ({
  ...await load<typeof import("../yield-sync/sources-pendle")>(), fetchPendleMarketSources: failSibling,
}));
vi.mock("../yield-sync/sources-yearn-beefy", async (load) => ({
  ...await load<typeof import("../yield-sync/sources-yearn-beefy")>(),
  fetchYearnKongSources: failSibling, fetchBeefySources: failSibling,
}));
vi.mock("../yield-sync/sources-optional-royco", async (load) => ({
  ...await load<typeof import("../yield-sync/sources-optional-royco")>(), fetchRoycoDawnSources: failSibling,
}));
vi.mock("../yield-sync/sources-compound-v3", async (load) => ({
  ...await load<typeof import("../yield-sync/sources-compound-v3")>(), fetchCompoundV3SupplyRates: failSibling,
}));

vi.mock("../sync-stablecoins", () => ({ syncStablecoins: vi.fn() }));
vi.mock("../sync-fx-rates", () => ({ syncFxRates: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("../snapshot-supply", () => ({ snapshotSupply: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("../snapshot-chain-supply", () => ({ snapshotChainSupply: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("../snapshot-psi", () => ({ snapshotPsiDaily: vi.fn() }));
vi.mock("../snapshot-public-dataset", () => ({ snapshotPublicDataset: vi.fn() }));


import {
  fetchEvmBlockHeaderAtTag,
  fetchEvmMulticall3Aggregate3AtBlock,
  type EvmMulticall3Call,
} from "../../lib/evm-rpc";
import { getCache, setCacheIfNewer } from "../../lib/db-cache";
import { fetchAaveV3SupplyRates, type AaveV3RateTarget } from "../yield-sync/sources-aave-v3";
import { loadSupplementalSourceFamilies } from "../yield-sync/sources-supplemental";
import { HYPERLEND_POOL, SPARKLEND_POOL } from "../../lib/yield-config/family-registry";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { makeChainRpcConfig } from "../../test-helpers/chain-rpc-fixtures.test-support";
import { syncStablecoins } from "../sync-stablecoins";
import { runQuarterHourlySlot } from "../../handlers/scheduled/quarter-hourly";
import { makeScheduledRuntime } from "../../test-helpers/scheduled-runtime.test-support";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";

const mockMulticall = vi.mocked(fetchEvmMulticall3Aggregate3AtBlock);

function uintWord(value: bigint): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function mockMulticallReserves(
  resolveReserveHex: (call: EvmMulticall3Call, chain: string) => `0x${string}` | null,
  resolveSupply: (call: EvmMulticall3Call, chain: string) => bigint | null = () => 1_000_000_000_000n,
) {
  mockMulticall.mockImplementation(async (chain, calls) =>
    calls.map((call) => {
      if (call.callData === "0x18160ddd") {
        const supply = resolveSupply(call, chain ?? "");
        return supply == null
          ? { label: call.label, success: false, returnData: "0x" as const }
          : { label: call.label, success: true, returnData: uintWord(supply) };
      }
      const hex = resolveReserveHex(call, chain ?? "");
      return hex == null
        ? { label: call.label, success: false, returnData: "0x" as const }
        : { label: call.label, success: true, returnData: hex };
    }),
  );
}

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

function makeChainRpcs(chains: string[] = ["ethereum", "arbitrum", "base"]): Map<string, ChainRpcConfig> {
  return new Map(chains.map((chain): [string, ChainRpcConfig] => [
    chain,
    makeChainRpcConfig({
      chainId: chain,
      rpcUrls: [`https://rpc.${chain}.example.com`, `https://fallback.${chain}.example.com`],
      explorerUrl: `https://explorer.${chain}.example.com`,
    }),
  ]));
}

function buildGetReserveDataHex(
  currentLiquidityRate: bigint,
  aTokenAddress = "0xBcca60bB61934080951369a648Fb03DF4F96263C",
  config = 1n << 56n,
): `0x${string}` {
  const words = Array<bigint>(14).fill(0n);
  words[0] = config;
  words[2] = currentLiquidityRate;
  words[8] = BigInt(aTokenAddress);
  return `0x${words.map(word => word.toString(16).padStart(64, "0")).join("")}`;
}

const RAY = 10n ** 27n;

function priceEvidence(price = 1): NonNullable<AaveV3RateTarget["usdPriceEvidence"]> {
  const observedAt = Math.floor(Date.now() / 1000);
  return { price, priceSource: "coingecko", priceObservedAt: observedAt, priceUpdatedAt: observedAt, priceObservedAtMode: "upstream" };
}

const USDC_TARGET: AaveV3RateTarget = {
  stablecoinId: "usdc-circle",
  symbol: "USDC",
  chain: "ethereum",
  assetAddress: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  get usdPriceEvidence() { return priceEvidence(); },
};

const USDT_TARGET: AaveV3RateTarget = {
  stablecoinId: "usdt-tether",
  symbol: "USDT",
  chain: "arbitrum",
  assetAddress: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
  get usdPriceEvidence() { return priceEvidence(); },
};

function mockHealthyReserves() {
  mockMulticallReserves(() => buildGetReserveDataHex(RAY / 20n), () => 1_000_000_000_000n);
}

describe("fetchAaveV3SupplyRates", () => {
  it("admits original composite quotes in the producer tail, not the old :25 slot", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const generationAt = Date.parse("2026-10-20T08:16:03Z") / 1000;
    const observedAt = generationAt + 20;
    const producerFinishedAt = generationAt + 77;
    const quote = { id: "usdc-circle", symbol: "USDC", price: 0.98,
      priceSource: "coingecko+redstone", priceObservedAt: observedAt,
      priceUpdatedAt: observedAt, priceObservedAtMode: "upstream" };
    vi.mocked(getCache).mockResolvedValue({
      value: JSON.stringify({ peggedAssets: ACTIVE_STABLECOINS.map((coin) => ({ ...quote, id: coin.id, symbol: coin.symbol })) }),
      updatedAt: generationAt,
    });
    mockHealthyReserves();
    vi.setSystemTime((generationAt + 588) * 1000);
    const delayed = await loadSupplementalSourceFamilies({
      db: {} as D1Database, startSec: generationAt + 588,
      chainRpcs: makeChainRpcs(), families: ["aaveV3"],
    });
    expect(delayed.candidates).toEqual([]);
    expect(delayed.optionalRpcTelemetry.aaveV3.missingReasonCounts["usd-price-unavailable"]).toBeGreaterThan(0);

    vi.setSystemTime(generationAt * 1000);
    vi.mocked(syncStablecoins).mockImplementationOnce(async () => {
      vi.setSystemTime(producerFinishedAt * 1000);
      return { status: "ok", metadata: JSON.stringify({ capabilities: { stablecoinsCache: true } }) };
    });
    const jobs: string[] = [];
    const runtime = makeScheduledRuntime({
      db: {} as D1Database, scheduleKey: "quarterHourly",
      // Before daily snapshot admission: unrelated daily prechecks need no DB.
      slotStartedAt: generationAt - 3600, chainRpcs: makeChainRpcs(),
      runLeasedCron: vi.fn(async (job, fn) => {
        jobs.push(job);
        return fn(new AbortController().signal, vi.fn());
      }),
    });
    await runQuarterHourlySlot(runtime);
    expect(jobs.slice(0, 3)).toEqual(["sync-fx-rates", "sync-stablecoins", "sync-yield-supplemental"]);
    const write = vi.mocked(setCacheIfNewer).mock.calls.find((call) => call[1].endsWith(":aaveV3"));
    expect(write).toBeDefined();
    const snapshot = JSON.parse(write![2]);
    expect(snapshot.data.length).toBeGreaterThan(0);
    expect(snapshot.data.filter((row: { stablecoinId: string }) => row.stablecoinId === "usdc-circle")
      .every((row: { yield: { sourceTvlUsd: number; sourceObservedAt: number } }) =>
        row.yield.sourceTvlUsd === 980_000 && row.yield.sourceObservedAt === producerFinishedAt - 12)).toBe(true);
    expect(quote.priceObservedAt).toBe(observedAt);
    expect(quote.priceUpdatedAt).toBe(observedAt);
  });

  it("converts a RAY-encoded currentLiquidityRate to APY correctly", async () => {
    // 5% nominal annual rate expressed in RAY
    const nominalRate = 0.05; // 5%
    const rayRate = BigInt(Math.round(nominalRate * Number(RAY)));
    const hex = buildGetReserveDataHex(rayRate);
    mockMulticallReserves(() => hex, () => 125_000_000_000_000n);

    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());

    expect(results).toHaveLength(1);
    const apy = results[0]?.apy ?? 0;
    // Continuous compounding of 5%/yr ≈ 5.127%
    expect(apy).toBeCloseTo(5.1271, 2);
    expect(apy).toBeGreaterThan(5);
    expect(apy).toBeLessThan(6);
    expect(telemetry.resolvedTargetCount).toBe(1);
    expect(telemetry.emittedCount).toBe(1);
    expect(telemetry.missingTargetCount).toBe(0);
    expect(results[0]?.sourceTvlUsd).toBe(125_000_000);
  });

  it.each([
    { id: "eurc-circle", symbol: "EURC", quote: 1.2, expected: 1_200_000 },
    { id: "usdc-circle", symbol: "USDC", quote: 0.98, expected: 980_000 },
  ])("values $symbol underlying quantity in USD at its observed quote", async ({ id, symbol, quote, expected }) => {
    mockHealthyReserves();
    const target = { ...USDC_TARGET, stablecoinId: id, symbol, assetDecimals: 6, usdPriceEvidence: priceEvidence(quote) };
    const { results } = await fetchAaveV3SupplyRates([target], undefined, makeChainRpcs());
    expect(results[0]?.sourceTvlUsd).toBe(expected);
  });

  it.each(["coingecko", "redstone", "coingecko+redstone"])("uses the source registry's inclusive quote budget for %s", async (source) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_800_000_000_000);
    mockHealthyReserves();
    const budget = Math.min(...source.split("+").map((part) => getPricingSourceRegistryEntry(part)!.maxTrustedAgeSec!));
    const now = Math.floor(Date.now() / 1000);
    for (const age of [budget, budget + 1]) {
      const target = { ...USDC_TARGET, usdPriceEvidence: {
        ...priceEvidence(1.2), priceSource: source, priceObservedAt: now - age,
      } };
      const { results, telemetry } = await fetchAaveV3SupplyRates([target], undefined, makeChainRpcs());
      expect(results).toHaveLength(age === budget ? 1 : 0);
      if (age === budget) expect(results[0]?.sourceTvlUsd).toBe(1_200_000);
      else expect(telemetry.missingReasonCounts).toMatchObject({ "usd-price-unavailable": 1 });
    }
  });

  it.each([
    undefined,
    { price: null },
    { price: 0 },
    { price: -1 },
    { price: Number.NaN },
    { price: Number.POSITIVE_INFINITY },
    { priceObservedAt: 1, priceUpdatedAt: Math.floor(Date.now() / 1000) },
    { priceObservedAt: Math.floor(Date.now() / 1000) + 3600 },
    { priceObservedAt: null, priceUpdatedAt: null },
    { priceObservedAtMode: "nominal_reference" as const },
    { priceSource: "protocol-par" },
    { priceSource: "missing" },
    { priceSource: "" },
  ])("withholds measured USD TVL when quote evidence is unadmitted: %j", async (fault) => {
    mockHealthyReserves();
    const target = { ...USDC_TARGET, usdPriceEvidence: fault ? { ...priceEvidence(), ...fault } : undefined };
    const { results, telemetry } = await fetchAaveV3SupplyRates([target], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(telemetry.missingReasonCounts).toMatchObject({ "usd-price-unavailable": 1 });
  });

  it.each([
    ["returns empty results when RPC returns null", () => null, "reserve-data-unavailable"],
    // Only 64 chars = 32 bytes = 1 slot; need at least 3 slots (192 hex chars)
    ["returns empty results when hex response is too short to contain currentLiquidityRate", () => "0x" + "ab".repeat(32) as `0x${string}`, "reserve-data-short"],
  ])("%s", async (_title, hex, reason) => {
    const val = hex();
    if (val == null) mockMulticall.mockResolvedValue(null);
    else mockMulticallReserves(() => val);

    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(telemetry.missingReasonCounts[reason]).toBe(1);
  });

  it("accounts same-symbol deployments independently in one Multicall3 request per chain", async () => {
    mockMulticall.mockResolvedValue(null);
    const bridgedUsdcTarget: AaveV3RateTarget = {
      ...USDC_TARGET,
      stablecoinId: "usdc-bridged",
      assetAddress: "0x1111111111111111111111111111111111111111",
    };

    const { telemetry } = await fetchAaveV3SupplyRates(
      [USDC_TARGET, bridgedUsdcTarget],
      undefined,
      makeChainRpcs(),
    );

    expect(fetchEvmBlockHeaderAtTag).toHaveBeenCalledTimes(1);
    expect(telemetry.missingTargetCount).toBe(2);
    expect(telemetry.missingTargets).toHaveLength(2);
    expect(new Set(telemetry.missingTargets).size).toBe(2);
  });

  it.each([
    ["returns empty results when chainRpcs is not provided", () => fetchAaveV3SupplyRates([USDC_TARGET]), "no-chain-rpcs"],
    // chainRpcs only has 'base', not 'ethereum'
    ["skips targets when no RPC config exists for the chain", () => fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs(["base"])), "no-rpc-config"],
  ] as const)("%s", async (_title, fetchRates, reason) => {
    const { results, telemetry } = await fetchRates();
    expect(results).toEqual([]);
    expect(mockMulticall).not.toHaveBeenCalled();
    expect(telemetry.missingReasonCounts[reason]).toBe(1);
  });

  it("returns empty results when targets is empty", async () => {
    const { results } = await fetchAaveV3SupplyRates([], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(mockMulticall).not.toHaveBeenCalled();
  });

  it("skips chains not in the Aave V3 pool address list", async () => {
    const unsupportedTarget: AaveV3RateTarget = {
      stablecoinId: "usdc-circle",
      symbol: "USDC",
      chain: "fantom",
      assetAddress: "0x04068da6c83afcfa0e13ba15a6696662335d5b75",
    };

    const { results, telemetry } = await fetchAaveV3SupplyRates(
      [unsupportedTarget],
      undefined,
      makeChainRpcs(["fantom"]),
    );
    expect(results).toEqual([]);
    expect(mockMulticall).not.toHaveBeenCalled();
    expect(telemetry.missingReasonCounts["unsupported-pool-chain"]).toBe(1);
  });

  const baseTarget = { ...USDC_TARGET, chain: "base", assetAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" };
  it.each([USDT_TARGET, baseTarget])("keeps distinct markets for USDC and $symbol on $chain", async (other) => {
    mockMulticallReserves(
      (_call, chain) => buildGetReserveDataHex(chain === "ethereum" ? RAY / 20n : RAY * 3n / 100n),
      (_call, chain) => chain === "ethereum" ? 125_000_000_000_000n : 75_000_000_000_000n,
    );
    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET, other], undefined, makeChainRpcs());
    expect(results).toHaveLength(2);
    expect(telemetry.emittedCount).toBe(2);
    for (const [target, tvl, rate] of [[USDC_TARGET, 125e6, 5], [other, 75e6, 3]] as const) {
      const { chain, assetAddress, stablecoinId } = target;
      const row = results.find(r => r.chain === chain)!;
      expect(row).toMatchObject({ stablecoinId, assetAddress, sourceTvlUsd: tvl });
      expect(row.apy).toBeGreaterThan(rate);
      if (rate === 3) expect(row.apy).toBeLessThan(5);
    }
  });

  it("batches Aave V3 and SparkLend on Ethereum into one Multicall3 request and supports HyperLend on HyperEVM", async () => {
    const sparkTarget: AaveV3RateTarget = {
      ...USDC_TARGET,
      poolVenue: SPARKLEND_POOL,
    };
    const hyperTarget: AaveV3RateTarget = {
      stablecoinId: "usde-ethena",
      symbol: "USDe",
      chain: "hyperevm",
      assetAddress: "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",
      assetDecimals: 18,
      poolVenue: HYPERLEND_POOL,
      get usdPriceEvidence() { return priceEvidence(); },
    };
    mockMulticallReserves(
      (call) => buildGetReserveDataHex(call.target === SPARKLEND_POOL.poolAddress ? RAY * 4n / 100n : RAY / 20n),
      (_call, chain) => chain === "hyperevm" ? 5_000_000n * 10n ** 18n : 50_000_000_000_000n,
    );

    const { results, telemetry } = await fetchAaveV3SupplyRates(
      [USDC_TARGET, sparkTarget, hyperTarget],
      undefined,
      makeChainRpcs(["ethereum"]),
    );

    expect(results).toHaveLength(3);
    expect(telemetry.emittedCount).toBe(3);
    // Ethereum reserve pass combines both Aave V3 + SparkLend in 1 Multicall3 call!
    const ethReserveCalls = mockMulticall.mock.calls.filter(
      ([chain, calls]) => chain === "ethereum" && calls[0]?.callData.startsWith("0x35ea6a75"),
    );
    expect(ethReserveCalls).toHaveLength(1);
    expect(ethReserveCalls[0]![1].map((c) => c.target)).toEqual([
      "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
      SPARKLEND_POOL.poolAddress,
    ]);
    // HyperLend runs on HyperEVM using its keyless extraRpcUrls without requiring chainRpcs["hyperevm"].
    const hyperRow = results.find((r) => r.chain === "hyperevm");
    expect(hyperRow).toMatchObject({
      stablecoinId: "usde-ethena",
      poolVenue: HYPERLEND_POOL,
      sourceTvlUsd: 5_000_000,
    });
  });

  it.each([0n, 3n << 56n, 0x11n << 56n])("excludes disabled reserves with a positive liquidity rate (%s)", async (config) => {
    mockMulticallReserves(() => buildGetReserveDataHex(RAY / 20n, undefined, config));
    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(telemetry).toMatchObject({ missingTargetCount: 0, resolvedTargetCount: 1 });
    // Only the reserve-data multicall runs; totalSupply multicall is skipped when 0 reserves are active.
    expect(mockMulticall).toHaveBeenCalledTimes(1);
  });

  it("excludes rates where APY is zero (zero liquidity rate)", async () => {
    mockMulticallReserves(() => buildGetReserveDataHex(0n));

    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(telemetry.resolvedTargetCount).toBe(1);
    expect(telemetry.missingTargetCount).toBe(0);
    expect(telemetry.emittedCount).toBe(0);
  });

  it("does not count a truncated zero-rate ABI as a resolved target", async () => {
    mockMulticallReserves(() => `0x${"0".repeat(3 * 64)}`);
    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(telemetry.resolvedTargetCount).toBe(0);
    expect(telemetry.missingReasonCounts).toMatchObject({ "reserve-data-short": 1 });
  });

  it("encodes getReserveData calldata with selector + padded asset address inside Multicall3", async () => {
    mockMulticall.mockResolvedValue(null);

    await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());

    const attemptedCalls = mockMulticall.mock.calls.flatMap((call) => call[1]);
    expect(attemptedCalls.length).toBeGreaterThan(0);
    for (const innerCall of attemptedCalls) {
      expect(innerCall.callData.startsWith("0x35ea6a75")).toBe(true);
      const addressPart = innerCall.callData.slice(10).toLowerCase();
      expect(addressPart).toHaveLength(64);
      expect(addressPart).toContain(USDC_TARGET.assetAddress.replace("0x", "").toLowerCase());
    }
  });

  it("keeps the block time on every published Aave, SparkLend, and HyperLend candidate", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mockHealthyReserves();
    const startSec = Math.floor(Date.now() / 1000);
    vi.mocked(getCache).mockResolvedValue({
      value: JSON.stringify({ peggedAssets: [
        { id: "usdc-circle", symbol: "USDC", ...priceEvidence() },
        { id: "usdt-tether", symbol: "USDT", ...priceEvidence() },
      ] }),
      updatedAt: startSec,
    });
    const { candidates, familyResults } = await loadSupplementalSourceFamilies({
      db: {} as D1Database,
      startSec,
      chainRpcs: makeChainRpcs(),
    });
    expect(familyResults.find((family) => family.key === "aaveV3")?.telemetry?.targetCount).toBeGreaterThan(6);

    const aaveCandidates = candidates.filter((candidate) =>
      candidate.yield.sourceKey.startsWith("aave-v3-onchain:"),
    );
    const sparkCandidates = candidates.filter((candidate) =>
      candidate.yield.sourceKey.startsWith("sparklend-onchain:"),
    );
    const hyperCandidates = candidates.filter((candidate) =>
      candidate.yield.sourceKey.startsWith("hyperlend-onchain:"),
    );
    expect(aaveCandidates.length).toBeGreaterThan(0);
    expect(sparkCandidates.length).toBeGreaterThan(0);
    expect(hyperCandidates.length).toBeGreaterThan(0);
    for (const candidate of [...aaveCandidates, ...sparkCandidates, ...hyperCandidates]) {
      expect(candidate.yield.currentApy).toBeGreaterThan(0);
      expect(Number.isFinite(candidate.yield.sourceObservedAt)).toBe(true);
      expect(candidate.yield.sourceObservedAt).toBe(startSec - 12);
      expect(candidate.yield.comparisonAnchorObservedAt).toBeNull();
    }
  });

  it("calls the correct Aave V3 pool address for each chain inside Multicall3", async () => {
    mockMulticall.mockResolvedValue(null);

    await fetchAaveV3SupplyRates([baseTarget], undefined, makeChainRpcs());

    expect(mockMulticall).toHaveBeenCalledWith(
      "base",
      [expect.objectContaining({ target: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5" })],
      42,
      expect.objectContaining({
        extraRpcUrls: [
          "https://fallback.base.example.com",
          "https://rpc.base.example.com",
        ],
        multicallBatchSize: 64,
        maxRetries: 0,
      }),
    );
  });

  it("isolates partial per-market Multicall3 failures so healthy reserves survive and failed reserves never emit 0%", async () => {
    const usdtEthTarget: AaveV3RateTarget = {
      stablecoinId: "usdt-tether",
      symbol: "USDT",
      chain: "ethereum",
      assetAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7",
      assetDecimals: 6,
      get usdPriceEvidence() { return priceEvidence(); },
    };
    // USDC succeeds in both passes; USDT fails inner getReserveData call (success: false).
    mockMulticallReserves(
      (call) => call.label.includes("USDC") ? buildGetReserveDataHex(RAY / 20n) : null,
      () => 125_000_000_000_000n,
    );

    const { results, telemetry } = await fetchAaveV3SupplyRates(
      [USDC_TARGET, usdtEthTarget],
      undefined,
      makeChainRpcs(["ethereum"]),
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.stablecoinId).toBe("usdc-circle");
    expect(results[0]!.apy).toBeGreaterThan(5);
    expect(results.some((r) => r.stablecoinId === "usdt-tether")).toBe(false);
    expect(telemetry.missingTargetCount).toBe(1);
    expect(telemetry.missingReasonCounts["reserve-data-unavailable"]).toBe(1);
    expect(telemetry.failedChains).toEqual([]);
  });

  it("marks Aave degraded on 100% Pass-2 aToken.totalSupply() failure even when most reserves are inactive", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startSec = Math.floor(Date.now() / 1000);
    vi.mocked(getCache).mockResolvedValue({
      value: JSON.stringify({
        peggedAssets: [
          { id: "usdc-circle", symbol: "USDC", ...priceEvidence() },
          { id: "usdt-tether", symbol: "USDT", ...priceEvidence() },
        ],
      }),
      updatedAt: startSec,
    });
    // Pass 1: only USDC and USDT are active; every other probed stablecoin is inactive (rate=0).
    // Pass 2: wholesale aToken.totalSupply() Multicall3 returns null.
    mockMulticall.mockImplementation(async (_chain, calls) => {
      if (calls[0]?.callData === "0x18160ddd") return null;
      return calls.map((call) => ({
        label: call.label,
        success: true,
        returnData: call.label.includes(":USDC:") || call.label.includes(":USDT:")
          ? buildGetReserveDataHex(RAY / 20n)
          : buildGetReserveDataHex(0n),
      }));
    });

    const { candidates, familyResults } = await loadSupplementalSourceFamilies({
      db: {} as D1Database,
      startSec,
      chainRpcs: makeChainRpcs(),
      families: ["aaveV3"],
    });
    const aave = familyResults.find((family) => family.key === "aaveV3")!;
    expect(candidates).toEqual([]);
    expect(aave.telemetry!.targetCount).toBeGreaterThan(20);
    expect(aave.telemetry!.resolvedTargetCount).toBeGreaterThan(10);
    expect(aave.telemetry!.activeTargetCount).toBeGreaterThan(0);
    expect(aave.telemetry!.activeMissingTargetCount).toBe(aave.telemetry!.activeTargetCount);
    expect(aave.telemetry!.failedChains!.length).toBeGreaterThan(0);
    // Must NEVER return degraded: false and overwrite cache with an empty set!
    expect(aave.degraded).toBe(true);
  });

  it("marks Aave degraded on a whole-chain outage even when sibling chains resolve cleanly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startSec = Math.floor(Date.now() / 1000);
    vi.mocked(getCache).mockResolvedValue({
      value: JSON.stringify({
        peggedAssets: [
          { id: "usdc-circle", symbol: "USDC", ...priceEvidence() },
          { id: "usdt-tether", symbol: "USDT", ...priceEvidence() },
        ],
      }),
      updatedAt: startSec,
    });
    // Arbitrum Pass-1 Multicall3 fails completely while Ethereum & Base succeed.
    mockMulticall.mockImplementation(async (chain, calls) => {
      if (chain === "arbitrum") return null;
      if (calls[0]?.callData === "0x18160ddd") {
        return calls.map((call) => ({ label: call.label, success: true, returnData: uintWord(1_000_000_000_000n) }));
      }
      return calls.map((call) => ({
        label: call.label,
        success: true,
        returnData: call.label.includes(":USDC:") ? buildGetReserveDataHex(RAY / 20n) : buildGetReserveDataHex(0n),
      }));
    });

    const { familyResults } = await loadSupplementalSourceFamilies({
      db: {} as D1Database,
      startSec,
      chainRpcs: makeChainRpcs(),
      families: ["aaveV3"],
    });
    const aave = familyResults.find((family) => family.key === "aaveV3")!;
    expect(aave.telemetry!.failedChains).toContain("arbitrum");
    expect(aave.degraded).toBe(true);
  });

  it("marks Aave degraded when all inner Pass-1 Multicall3 calls fail on Arbitrum with healthy sibling chains", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startSec = Math.floor(Date.now() / 1000);
    vi.mocked(getCache).mockResolvedValue({
      value: JSON.stringify({
        peggedAssets: [
          { id: "usdc-circle", symbol: "USDC", ...priceEvidence() },
          { id: "usdt-tether", symbol: "USDT", ...priceEvidence() },
        ],
      }),
      updatedAt: startSec,
    });
    // Arbitrum returns a full-length array where every inner getReserveData call failed (success: false),
    // while Ethereum and Base succeed cleanly.
    mockMulticall.mockImplementation(async (chain, calls) => {
      if (chain === "arbitrum") {
        return calls.map((call) => ({ label: call.label, success: false, returnData: "0x" as const }));
      }
      if (calls[0]?.callData === "0x18160ddd") {
        return calls.map((call) => ({ label: call.label, success: true, returnData: uintWord(1_000_000_000_000n) }));
      }
      return calls.map((call) => ({
        label: call.label,
        success: true,
        returnData: call.label.includes(":USDC:") ? buildGetReserveDataHex(RAY / 20n) : buildGetReserveDataHex(0n),
      }));
    });

    const { familyResults } = await loadSupplementalSourceFamilies({
      db: {} as D1Database,
      startSec,
      chainRpcs: makeChainRpcs(),
      families: ["aaveV3"],
    });
    const aave = familyResults.find((family) => family.key === "aaveV3")!;
    expect(aave.telemetry!.failedChains).toContain("arbitrum");
    expect(aave.degraded).toBe(true);
  });

  it("marks Aave degraded when all inner Pass-2 aToken.totalSupply() calls fail on Arbitrum with healthy sibling chains", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startSec = Math.floor(Date.now() / 1000);
    vi.mocked(getCache).mockResolvedValue({
      value: JSON.stringify({
        peggedAssets: [
          { id: "usdc-circle", symbol: "USDC", ...priceEvidence() },
          { id: "usdt-tether", symbol: "USDT", ...priceEvidence() },
        ],
      }),
      updatedAt: startSec,
    });
    // Pass 1 succeeds on all chains; Pass 2 on Arbitrum returns a full-length array of failed inner calls
    // while Ethereum and Base succeed cleanly.
    mockMulticall.mockImplementation(async (chain, calls) => {
      if (calls[0]?.callData === "0x18160ddd") {
        if (chain === "arbitrum") {
          return calls.map((call) => ({ label: call.label, success: false, returnData: "0x" as const }));
        }
        return calls.map((call) => ({ label: call.label, success: true, returnData: uintWord(1_000_000_000_000n) }));
      }
      return calls.map((call) => ({
        label: call.label,
        success: true,
        returnData: call.label.includes(":USDC:") || call.label.includes(":USDT:")
          ? buildGetReserveDataHex(RAY / 20n)
          : buildGetReserveDataHex(0n),
      }));
    });

    const { familyResults } = await loadSupplementalSourceFamilies({
      db: {} as D1Database,
      startSec,
      chainRpcs: makeChainRpcs(),
      families: ["aaveV3"],
    });
    const aave = familyResults.find((family) => family.key === "aaveV3")!;
    expect(aave.telemetry!.failedChains).toContain("arbitrum");
    expect(aave.degraded).toBe(true);
  });

  it("still allows an isolated single-market Pass-2 miss on Arbitrum when sibling Arbitrum markets succeed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startSec = Math.floor(Date.now() / 1000);
    vi.mocked(getCache).mockResolvedValue({
      value: JSON.stringify({
        peggedAssets: [
          { id: "usdc-circle", symbol: "USDC", ...priceEvidence() },
          { id: "usdt-tether", symbol: "USDT", ...priceEvidence() },
        ],
      }),
      updatedAt: startSec,
    });
    mockMulticall.mockImplementation(async (chain, calls) => {
      if (calls[0]?.callData === "0x18160ddd") {
        return calls.map((call) => ({
          label: call.label,
          success: !(chain === "arbitrum" && call.label.includes(":USDT:")),
          returnData: chain === "arbitrum" && call.label.includes(":USDT:")
            ? ("0x" as const)
            : uintWord(1_000_000_000_000n),
        }));
      }
      return calls.map((call) => ({
        label: call.label,
        success: true,
        returnData: call.label.includes(":USDC:") || call.label.includes(":USDT:")
          ? buildGetReserveDataHex(RAY / 20n)
          : buildGetReserveDataHex(0n),
      }));
    });

    const { familyResults } = await loadSupplementalSourceFamilies({
      db: {} as D1Database,
      startSec,
      chainRpcs: makeChainRpcs(),
      families: ["aaveV3"],
    });
    const aave = familyResults.find((family) => family.key === "aaveV3")!;
    expect(aave.telemetry!.failedChains).toEqual([]);
    expect(aave.degraded).toBe(false);
  });
});
