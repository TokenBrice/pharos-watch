import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type * as YieldRateSourcesConfig from "../../lib/yield-config/yield-config-rate-sources";
import { matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import { mockRegistry } from "../../test-helpers/cron";
import { makeChainRpcConfig } from "../../test-helpers/chain-rpc-fixtures.test-support";
import { makeDlYieldPool } from "./yield-resolve.test-support";

vi.mock("@shared/lib/stablecoins/registry", () => {
  const flags = { pegCurrency: "USD", backing: "crypto-backed", yieldBearing: true, navToken: false, governance: "decentralized" };
  const stablecoins = [
    {
      id: "susde-ethena",
      name: "sUSDe",
      symbol: "sUSDe",
      geckoId: "ethena-staked-usde",
      flags,
      yieldConfig: {
        yieldSource: "Ethena staking",
        yieldType: "nav-appreciation",
      },
      contracts: [{ chain: "ethereum", address: "0x9D39A5DE30e57443BfF2A8307A4256c8797A3497", decimals: 18 }],
    },
    {
      id: "stusds-sky",
      name: "stUSDS",
      symbol: "stUSDS",
      geckoId: "staked-usds",
      flags,
      yieldConfig: {
        yieldSource: "Sky stUSDS Rate",
        yieldType: "lending-vault",
      },
      contracts: [{ chain: "ethereum", address: "0x99cd4ec3f88a45940936f469e4bb72a2a701eeb9", decimals: 18 }],
    },
  ];
  return mockRegistry({
    stablecoins,
    trackedMetaById: new Map(stablecoins.map((coin) => [coin.id, coin])),
  });
});

vi.mock("../../lib/yield-config/yield-config-variants", () => ({ YIELD_VARIANT_MAP: {} }));
vi.mock("../../lib/yield-config/yield-config-pools", () => ({
  YIELD_POOL_MAP: { "susde-ethena": "pool-susde-native" },
}));
vi.mock("../../lib/yield-config/yield-config-explicit-pools", () => ({ EXPLICIT_YIELD_SOURCE_POOL_MAP: {} }));
vi.mock("../../lib/yield-config/yield-config-rate-sources", async (importOriginal) => ({
  ...await importOriginal<typeof YieldRateSourcesConfig>(),
  ON_CHAIN_RATE_CONFIGS: [
    ["susde-ethena", "0x9D39A5DE30e57443BfF2A8307A4256c8797A3497"],
    ["stusds-sky", "0x99cd4ec3f88a45940936f469e4bb72a2a701eeb9"],
  ].map(([stablecoinId, contract]) => ({
    stablecoinId, chain: "ethereum", contract, selector: "0x07a2d13a", decimals: 18,
    inputAmount: "0x0000000000000000000000000000000000000000000000000de0b6b3a7640000",
    tvlRead: { kind: "erc4626-total-assets", decimals: 18 },
  })),
  PRICE_DERIVED_FALLBACK_IDS: new Set(),
  RATE_DERIVED_CONFIGS: [],
}));
vi.mock("../../lib/yield-config/yield-config-lending-protocols", () => ({
  LENDING_PROTOCOL_ALLOWLIST: new Set(),
  LAYER3_EXCLUDED_VENUE_PROJECTS: new Set(["project-0"]),
  LENDING_PROTOCOL_LABELS: {},
  AUTO_LENDING_POOL_MAP: {},
  AUTO_LENDING_SAFETY_BYPASS_IDS: new Set(),
  isAutoLendingCollisionBlockedForStablecoin: () => false,
}));

vi.mock("../yield-sync/sources-optional", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/sources-optional")>();

  return {
    ...actual,
    TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID: new Map(),
    STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY: [],
  };
});

vi.mock("../../lib/evm-rpc", () => ({
  fetchEvmBlockHeaderAtTag: vi.fn().mockResolvedValue({ number: 42, timestamp: 1000 }),
  fetchEvmUint256AtBlock: vi.fn(),
  fetchEtherscanUint256AtBlock: vi.fn(),
  fetchEvmCallHexAtBlock: vi.fn(),
}));

import { fetchEtherscanUint256AtBlock, fetchEvmUint256AtBlock } from "../../lib/evm-rpc";
import { evaluateYieldSourcesCooperative } from "../yield-sync/evaluation";
import { buildHistoryKey } from "../yield-sync/history-evidence";
import { buildYieldStorageRows } from "../yield-sync/publication-rows";
import { resolveTrackedYieldSources } from "../yield-sync/resolve-observations";
import { fetchOnChainRates } from "../yield-sync/sources-onchain-rates";
import type { DlPool } from "../yield-sync/types";
import { baseEvaluationInput } from "./yield-evaluation.test-support";

const mockFetchEvmUint256AtBlock = vi.mocked(fetchEvmUint256AtBlock);

function makeDlPool(overrides: Partial<DlPool> & Pick<DlPool, "pool">): DlPool {
  return makeDlYieldPool({
    project: "ethena",
    symbol: "sUSDe",
    tvlUsd: 0,
    stablecoin: false,
    ...overrides,
  });
}

function makeDb(prevExchangeRate = 1.0) {
  const nowSec = Math.floor(Date.now() / 1000);
  // loadTier1PrevRateRows binds recorded_at <= sevenDaysAgoSec.
  const recordedAt = nowSec - 8 * 86_400;
  return mockD1(
    [
      matchRows("yield_history", ["susde-ethena", "stusds-sky"].map((id) => ({
        stablecoin_id: id, source_key: `onchain:${id}`, recorded_at: recordedAt, is_best: 1, apy: 5, source_tvl_usd: null,
        data_source: "onchain", yield_source: null, yield_type: null, exchange_rate: prevExchangeRate,
      }))),
      { match: "supply_history", rows: [] },
    ],
  );
}

describe("on-chain measured TVL enrichment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    // sGHO on 2026-12-22, then sfrxUSD and sUSDS on 2026-12-23.
    ["the vault's own assets over a contradicting pool", 7_770_000, 203_890_000, 203_890_000, 203_890_000, false],
    ["the pinned pool when the vault read failed, without an outflow", 21_325_824, null, 21_325_824, 29_784_350, false],
    ["a vault that reads zero as empty", 3_160_000_000, 0, 0, 3_160_000_000, true],
    ["null when neither is measured", null, null, null, 29_784_350, false],
  ] as const)("publishes %s", async (_label, poolTvlUsd, onChainTvlUsd, expected, lastWeekTvlUsd, outflow) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const result = await resolveTrackedYieldSources({
      db: makeDb(),
      startSec: nowSec,
      sevenDaysAgoSec: nowSec - 7 * 86_400,
      dlPools: [makeDlPool(poolTvlUsd == null
        ? { pool: "unrelated-pool", tvlUsd: 99_000_000 } : { pool: "pool-susde-native", tvlUsd: poolTvlUsd })],
      onChainRates: new Map([["susde-ethena", { rate: 1.001, sourceObservedAt: nowSec - 60, sourceTvlUsd: onChainTvlUsd }]]),
      safetyScores: new Map(),
      riskFreeRates: {} as never,
    });

    const entry = result.resolved.find((row) => row.id === "susde-ethena" && row.yield?.dataSource === "onchain");
    expect(entry?.yield).toMatchObject({
      sourcePool: "pool-susde-native",
      sourceTvlUsd: expected,
      dataSource: "onchain",
      sourceObservedAt: nowSec - 60,
      comparisonAnchorObservedAt: nowSec - 8 * 86_400,
    });
    expect(entry?.yield?.currentApy).toBeGreaterThan(0);

    // The vault's size stays on the parent's deposit row; sUSDe's own row is sized by its supply.
    const sourceKey = "linked-variant:susde-ethena:onchain:susde-ethena";
    const deposit = { ...entry!, id: "usde-ethena", yield: { ...entry!.yield!, sourceKey, yieldType: "lending-opportunity" as const } };
    const { evaluatedSources } = await evaluateYieldSourcesCooperative(baseEvaluationInput({
      resolved: [deposit],
      startSec: nowSec,
      prevTvlBySource: new Map([[buildHistoryKey("usde-ethena", sourceKey), lastWeekTvlUsd]]),
    }));
    expect(evaluatedSources[0]).toMatchObject({ sourceTvlUsd: expected });
    expect(evaluatedSources[0]?.warnings.includes("tvl-outflow")).toBe(outflow);
    const { historyRows } = buildYieldStorageRows({
      evaluatedSources, anchorOnlySources: [{ ...deposit, yield: { ...deposit.yield, observationKind: "anchor-only" } }],
      publicationViews: new Map(), startSec: nowSec, generationId: "test",
    });
    expect(historyRows.map((row) => row.source_tvl_usd)).toEqual([onChainTvlUsd, onChainTvlUsd]);
  });

  it("never adds a symbol-matched third-party pool to a coin whose yield is read on-chain", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const underlyingTokens = ["0x99cd4ec3f88a45940936f469e4bb72a2a701eeb9"];
    const dlPools = [
      makeDlPool({ pool: "collateral", project: "morpho-blue", symbol: "STUSDS", stablecoin: true, tvlUsd: 12_500_000, apy: 0, apyBase: 0, underlyingTokens }),
    ];
    // A failed on-chain read this run must not flip the coin onto the collateral market either.
    for (const [onChainRates, expected] of [
      [new Map([["stusds-sky", { rate: 1.001, sourceObservedAt: nowSec }]]), ["onchain:stusds-sky"]],
      [new Map(), []],
    ] as const) {
      const result = await resolveTrackedYieldSources({
        db: makeDb(),
        startSec: nowSec,
        sevenDaysAgoSec: nowSec - 7 * 86_400,
        dlPools,
        onChainRates,
        safetyScores: new Map(),
        riskFreeRates: {} as never,
      });
      expect(result.resolved.flatMap((row) => row.id === "stusds-sky" && row.yield ? [row.yield.sourceKey] : [])).toEqual(expected);
    }
  });
});

describe("fetchOnChainRates optional ERC-4626 tvlRead", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  const readRates = (etherscanApiKey?: string) => fetchOnChainRates(undefined, makeChainRpcs(), etherscanApiKey, {
    prices: new Map([["usds-sky", {
      price: 0.98, priceSource: "coingecko", priceObservedAt: Math.floor(Date.now() / 1000),
      priceObservedAtMode: "upstream", priceUpdatedAt: null,
    }]]),
  });

  function makeChainRpcs(): Map<string, ChainRpcConfig> {
    return new Map([
      [
        "ethereum",
        makeChainRpcConfig({
          chainId: "ethereum",
          chainName: "Ethereum",
          rpcUrls: ["https://rpc.ethereum.example.com"],
          explorerUrl: "https://etherscan.io",
        }),
      ],
    ]);
  }

  it.each([
    ["null when totalAssets errors", null, null],
    ["zero when the vault is empty", 0n, 0],
    ["250M USDS at its observed price", 250_000_000n * 10n ** 18n, 245_000_000],
  ])("reads %s", async (_label, raw, expected) => {
    mockFetchEvmUint256AtBlock.mockImplementation(async (_chain, _to, data) =>
      data === "0x01e1d114" ? raw : 1_050_000_000_000_000_000n);

    const result = await readRates();
    const stusds = result.rates.get("stusds-sky");
    expect(stusds?.rate).toBeCloseTo(1.05, 6);
    expect(stusds?.sourceTvlUsd).toBe(expected);
    expect(result.failureBreakdown?.["tvl-deadline-exceeded"]).toBeUndefined();

    // The explorer fallback answers the same.
    mockFetchEvmUint256AtBlock.mockResolvedValue(null);
    vi.mocked(fetchEtherscanUint256AtBlock).mockImplementation(async (_chain, _to, data) =>
      data === "0x01e1d114" ? raw : 1_050_000_000_000_000_000n);
    expect((await readRates("key")).rates.get("stusds-sky")?.sourceTvlUsd).toBe(expected);
  });
});
