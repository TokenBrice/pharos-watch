import { afterEach, describe, expect, it, vi } from "vitest";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";

vi.mock("../../lib/evm-rpc", () => ({
  fetchEvmBlockHeaderAtTag: vi.fn(async () => ({ number: 42, timestamp: Math.floor(Date.now() / 1000) - 12 })),
  fetchEvmCallHexAtBlock: vi.fn(),
  fetchEvmUint256AtBlock: vi.fn(),
}));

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


import { fetchEvmBlockHeaderAtTag, fetchEvmCallHexAtBlock, fetchEvmUint256AtBlock } from "../../lib/evm-rpc";
import { getCache, setCacheIfNewer } from "../../lib/db-cache";
import { fetchAaveV3SupplyRates, type AaveV3RateTarget } from "../yield-sync/sources-aave-v3";
import { loadSupplementalSourceFamilies } from "../yield-sync/sources-supplemental";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { makeChainRpcConfig } from "../../test-helpers/chain-rpc-fixtures.test-support";
import { syncStablecoins } from "../sync-stablecoins";
import { runQuarterHourlySlot } from "../../handlers/scheduled/quarter-hourly";
import { makeScheduledRuntime } from "../../test-helpers/scheduled-runtime.test-support";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";

const mockFetchEvmCallHexAtBlock = vi.mocked(fetchEvmCallHexAtBlock);
const mockFetchEvmUint256AtBlock = vi.mocked(fetchEvmUint256AtBlock);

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
  mockFetchEvmCallHexAtBlock.mockResolvedValue(buildGetReserveDataHex(RAY / 20n));
  mockFetchEvmUint256AtBlock.mockResolvedValue(1_000_000_000_000n);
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
    mockFetchEvmCallHexAtBlock.mockResolvedValue(hex);
    mockFetchEvmUint256AtBlock.mockResolvedValue(125_000_000_000_000n);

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
    mockFetchEvmCallHexAtBlock.mockResolvedValue(hex());

    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(telemetry.missingReasonCounts[reason]).toBe(1);
  });

  it("accounts same-symbol deployments independently", async () => {
    mockFetchEvmCallHexAtBlock.mockResolvedValue(null);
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
    expect(mockFetchEvmCallHexAtBlock).not.toHaveBeenCalled();
    expect(telemetry.missingReasonCounts[reason]).toBe(1);
  });

  it("returns empty results when targets is empty", async () => {
    const { results } = await fetchAaveV3SupplyRates([], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(mockFetchEvmCallHexAtBlock).not.toHaveBeenCalled();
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
    expect(mockFetchEvmCallHexAtBlock).not.toHaveBeenCalled();
    expect(telemetry.missingReasonCounts["unsupported-pool-chain"]).toBe(1);
  });

  const baseTarget = { ...USDC_TARGET, chain: "base", assetAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" };
  it.each([USDT_TARGET, baseTarget])("keeps distinct markets for USDC and $symbol on $chain", async (other) => {
    mockFetchEvmCallHexAtBlock
      .mockResolvedValueOnce(buildGetReserveDataHex(RAY / 20n))
      .mockResolvedValueOnce(buildGetReserveDataHex(RAY * 3n / 100n));
    mockFetchEvmUint256AtBlock.mockResolvedValueOnce(125_000_000_000_000n).mockResolvedValueOnce(75_000_000_000_000n);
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

  it.each([0n, 3n << 56n, 0x11n << 56n])("excludes disabled reserves with a positive liquidity rate (%s)", async (config) => {
    mockFetchEvmCallHexAtBlock.mockResolvedValue(buildGetReserveDataHex(RAY / 20n, undefined, config));
    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(telemetry).toMatchObject({ missingTargetCount: 0, resolvedTargetCount: 1 });
    expect(mockFetchEvmUint256AtBlock).not.toHaveBeenCalled();
  });

  it("excludes rates where APY is zero (zero liquidity rate)", async () => {
    mockFetchEvmCallHexAtBlock.mockResolvedValue(buildGetReserveDataHex(0n));

    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(telemetry.resolvedTargetCount).toBe(1);
    expect(telemetry.missingTargetCount).toBe(0);
    expect(telemetry.emittedCount).toBe(0);
  });

  it("does not count a truncated zero-rate ABI as a resolved target", async () => {
    mockFetchEvmCallHexAtBlock.mockResolvedValue(`0x${"0".repeat(3 * 64)}`);
    const { results, telemetry } = await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());
    expect(results).toEqual([]);
    expect(telemetry.resolvedTargetCount).toBe(0);
    expect(telemetry.missingReasonCounts).toMatchObject({ "reserve-data-short": 1 });
  });

  it("encodes getReserveData calldata with selector + padded asset address", async () => {
    mockFetchEvmCallHexAtBlock.mockResolvedValue(null);

    await fetchAaveV3SupplyRates([USDC_TARGET], undefined, makeChainRpcs());

    // B-lane pacing retries a failed target across its endpoints, so every
    // attempt must carry the same getReserveData calldata.
    const attemptedCallData = mockFetchEvmCallHexAtBlock.mock.calls.map((call) => call[2] as string);
    expect(attemptedCallData.length).toBeGreaterThan(0);
    for (const callData of attemptedCallData) {
      // Must start with getReserveData selector
      expect(callData.startsWith("0x35ea6a75")).toBe(true);
      // The asset address must appear padded to 32 bytes (64 hex chars)
      const addressPart = callData.slice(10).toLowerCase(); // after selector
      expect(addressPart).toHaveLength(64);
      expect(addressPart).toContain(USDC_TARGET.assetAddress.replace("0x", "").toLowerCase());
    }
  });

  it("keeps the block time on every published Aave candidate", async () => {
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
    expect(familyResults.find((family) => family.key === "aaveV3")?.telemetry?.targetCount).toBeLessThanOrEqual(6);

    const aaveCandidates = candidates.filter((candidate) =>
      candidate.yield.sourceKey.startsWith("aave-v3-onchain:"),
    );
    expect(aaveCandidates.length).toBeGreaterThan(0);
    for (const candidate of aaveCandidates) {
      expect(candidate.yield.currentApy).toBeGreaterThan(0);
      expect(Number.isFinite(candidate.yield.sourceObservedAt)).toBe(true);
      expect(candidate.yield.sourceObservedAt).toBe(startSec - 12);
      expect(candidate.yield.comparisonAnchorObservedAt).toBeNull();
    }
  });

  it("calls the correct Aave V3 pool address for each chain", async () => {
    mockFetchEvmCallHexAtBlock.mockResolvedValue(null);

    await fetchAaveV3SupplyRates([baseTarget], undefined, makeChainRpcs());

    expect(mockFetchEvmCallHexAtBlock).toHaveBeenCalledWith(
      "base",
      "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5", // Aave V3 Base pool
      expect.any(String),
      42,
      expect.objectContaining({
        extraRpcUrls: [
          "https://fallback.base.example.com",
          "https://rpc.base.example.com",
        ],
        // B-lane pacing: transport retries stay off so a stalled URL fails over
        // to the alternate endpoint before either one is retried.
        maxRetries: 0,
      }),
    );
  });
});
