import { describe, it, expect } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { DECIMALS_SELECTOR, LATEST_ROUND_DATA_SELECTOR, TOTAL_SUPPLY_SELECTOR, encodeBalanceOfCallData } from "../../../lib/evm-selectors";
import {
  adaptChainlinkNavResponse,
  type ChainlinkNavParams,
} from "../chainlink-nav-core";
import {
  adapterFixture,
  expectAdapterWarning,
  expectedSlice,
  encodeLatestRoundData,
  installAdapterNetwork,
  runAdapter,
  type AdapterNetwork,
  type AdapterNetworkSpec,
  type AdapterRpcValue,
  expectWarningEffect,
  expectWarnings,
} from "./reserve-adapter.test-support";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { evaluateLiveReserveAdmission } from "../../../lib/live-reserves/store-snapshot-state";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { buildReviewedReserveClassifications } from "../../../lib/safety-score-v9/extension-reserves";
import { decodeCurrentReserveNavPrice } from "../../../lib/reserve-nav-price";
import { adaptChronicleNavResponse, decodeChronicleReadWithAge } from "../chronicle-nav";
import { adaptDgldGoldMapperState } from "../dgld-gold-mapper";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../../../lib/live-reserve-policy";
import { adaptMatrixdockFrsState } from "../matrixdock-frs";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";

const ORACLE_ADDRESS = "0x74f2199AEb743f68f05943e5715A33EaF2b61f53";
const TOKEN_ADDRESS = "0x136471a34f6ef19fE571EFFC1CA711fdb8E49f2b";

function makeChainlinkNavConfig(
  overrides: {
    semantics?: "single-asset" | "collateral-mix";
    params?: Record<string, unknown>;
  } = {},
): LiveReservesConfig {
  return {
    adapter: "chainlink-nav",
    version: 1,
    semantics: overrides.semantics ?? "single-asset",
    inputs: {
      primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" },
    },
    params: {
      navScope: "native-fund-share",
      oracleAddress: ORACLE_ADDRESS,
      tokenAddress: TOKEN_ADDRESS,
      ...overrides.params,
    },
  };
}

const NAV_COIN = {
  id: "chainlink-nav-test",
  name: "Chainlink NAV Test",
  symbol: "NAV",
} as unknown as StablecoinMeta;

function navNetwork(overrides: {
  tokenDecimals?: bigint;
  totalSupply?: bigint;
  oracleDecimals?: bigint;
  latestRoundData?: `0x${string}`;
} = {}): AdapterNetworkSpec {
  const rpc: Record<string, AdapterRpcValue> = {
    [`${TOKEN_ADDRESS}:${DECIMALS_SELECTOR}`]: overrides.tokenDecimals ?? 18n,
    [`${TOKEN_ADDRESS}:${TOTAL_SUPPLY_SELECTOR}`]: overrides.totalSupply ?? 500_000_000_000_000_000_000n,
    [`${ORACLE_ADDRESS}:${DECIMALS_SELECTOR}`]: overrides.oracleDecimals ?? 8n,
    [`${ORACLE_ADDRESS}:${LATEST_ROUND_DATA_SELECTOR}`]: overrides.latestRoundData
      ?? encodeLatestRoundData({
        roundId: 44n,
        answer: 106_766_689n,
        startedAt: 1_781_083_007n,
        updatedAt: 1_781_083_007n,
        answeredInRound: 44n,
      }),
  };
  return { rpc };
}

function runNav(
  config: LiveReservesConfig,
  network: AdapterNetworkSpec | AdapterNetwork,
  nowSec: number,
) {
  return runAdapter("chainlink-nav", { ...NAV_COIN, liveReservesConfig: config }, {
    network,
    nowSec,
  });
}

describe("adaptChainlinkNavResponse", () => {
  it("keeps identical native-share and portfolio NAV evidence apart at real scoring admission", () => {
    const observed = { navPerToken: 1_119_000n, navDecimals: 6, totalSupply: 500_000_000n, tokenDecimals: 6, roundId: 384n, updatedAt: 1773405239 };
    const native = adaptChainlinkNavResponse(observed, params);
    const portfolio = adaptChainlinkNavResponse(observed, { ...params, navScope: "portfolio" });
    expect(portfolio.slices).toEqual(native.slices);
    expect(portfolio.metadata?.sourceTimestamp).toBe(native.metadata?.sourceTimestamp);
    for (const [scope, result, eligible] of [
      ["native-fund-share", native, true], ["portfolio", portfolio, false],
    ] as const) {
      const config = makeChainlinkNavConfig({ params: { navScope: scope } });
      const coin = { ...NAV_COIN, liveReservesConfig: config };
      const snapshot = {
        stablecoinId: coin.id, slices: result.slices, fetchedAt: observed.updatedAt + 120,
        attemptId: "nav-scope-regression", source: "chainlink-nav",
        metadata: result.metadata ?? {}, warnings: result.warnings ?? [],
        warningCount: result.warnings?.length ?? 0,
        adapterSourceModel: "single-bucket" as const, adapterEvidenceClass: "independent" as const,
        configFingerprint: computeLiveReserveConfigFingerprint(config),
      };
      const admission = evaluateLiveReserveAdmission(snapshot, {
        lastSuccessAt: snapshot.fetchedAt, lastSuccessAttemptId: snapshot.attemptId,
      }, coin, snapshot.fetchedAt);
      expect(admission.eligible).toBe(eligible);
      if (!eligible) expect(admission.reasons).toContain("degraded-snapshot");
    }
  });

  const params: ChainlinkNavParams = {
    navScope: "native-fund-share",
    oracleAddress: "0x74f2199AEb743f68f05943e5715A33EaF2b61f53",
    tokenAddress: "0x136471a34f6ef19fE571EFFC1CA711fdb8E49f2b",
    assetLabel: "U.S. Treasury Bills",
    assetRisk: "very-low",
    sourceKey: "chainlink-nav:test",
  };

  // Both active funds project keyed slices onto their reviewed singleton classifications.
  it.each(["vbill-vaneck", "wtgxx-wisdomtree"])("projects %s's native fund-share slice onto its reviewed singleton classification", (id) => {
    const coin = TRACKED_META_BY_ID.get(id)!;
    const config = coin.liveReservesConfig!;
    expect(config.adapter).toBe("chainlink-nav");
    const result = adaptChainlinkNavResponse(
      { navPerToken: 12_061_690_000n, navDecimals: 6, totalSupply: 1_517_660_000n, tokenDecimals: 6, roundId: 10n, updatedAt: 1792000000 },
      config.params as ChainlinkNavParams,
    );
    expect(result.warnings).toBeUndefined();
    expect(result.slices).toEqual([expect.objectContaining({ sourceKey: coin.reserves![0]!.sourceKey, pct: 100 })]);
    const clock = Date.parse(`${coin.reserveReview!.reviewedAt}T12:00:00Z`) / 1000;
    const classifications = buildReviewedReserveClassifications(result.slices, coin, clock);
    expect(classifications).toHaveLength(1);
    expect(classifications[0]).toMatchObject({
      assetClass: "fund-share",
      issuerOrObligorKey: coin.reserves![0]!.issuerOrObligor,
    });
    expect(classifications[0]?.classificationKey).toMatch(/^registry-reviewed:/);
  });

  it.each([{ ...params, navScope: "portfolio" as const }, TRACKED_META_BY_ID.get("mf-one-midas")!.liveReservesConfig!.params as ChainlinkNavParams])("keeps portfolio NAV visible but degrades unverified composition", (portfolio) => {
    const result = adaptChainlinkNavResponse(
      { navPerToken: 1_119_000n, navDecimals: 6, totalSupply: 500_000_000n, tokenDecimals: 6, roundId: 384n, updatedAt: 1773405239 },
      portfolio,
    );
    expect(result.slices[0].pct).toBe(100);
    expect(result.metadata?.freshnessMode).toBe("verified");
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "nav-portfolio-composition-unverified", effect: "degraded" }),
    ]));
  });

  it("reports NAV and observed token supply with timestamped valuation evidence", () => {
    const result = adaptChainlinkNavResponse(
      { navPerToken: 1_119_000n, navDecimals: 6, totalSupply: 500_000_000n, tokenDecimals: 6, roundId: 384n, updatedAt: 1773405239, chain: "ethereum", tokenAddress: params.tokenAddress },
      params,
    );
    expect(result.metadata?.navPerToken).toBe("1.119");
    expect(result.metadata?.totalSupplyFormatted).toBe("500");
    // The supply read is one deployment, never the token's cross-chain total.
    expect(result.metadata?.totalSupplyChain).toBe("ethereum");
    expect(result.metadata?.totalSupplyTokenAddress).toBe(params.tokenAddress);
    expect(result.metadata?.freshnessMode).toBe("verified");
    expect(result.metadata?.sourceTimestamp).toBe(1773405239);
    expect(result.metadata?.redemption).toMatchObject({
      capacityKind: "documented-bound",
      freshnessKind: "verified-source-timestamp",
      sourceTimestamp: 1773405239,
      routeStatus: "unknown",
    });
  });

  it("throws on zero NAV", () => {
    expect(() =>
      adaptChainlinkNavResponse(
        { navPerToken: 0n, navDecimals: 6, totalSupply: 500n, tokenDecimals: 6, roundId: 1n, updatedAt: 0 },
        params,
      ),
    ).toThrow();
  });

  it("marks missing oracle timestamps as explicitly unverified", () => {
    const result = adaptChainlinkNavResponse(
      { navPerToken: 1_119_000_000_000_000_000n, navDecimals: 18, totalSupply: 500_000_000n, tokenDecimals: 6, roundId: 0n, updatedAt: 0 },
      params,
    );

    expect(result.metadata).toMatchObject({
      oracleTimestampSource: "unavailable",
      freshnessMode: "unverified",
      details: {
        freshnessSource: "onchain-oracle-round",
      },
    });
  });
});

describe("fetchChainlinkNavCore", () => {
  it.each(["mf-one-midas", "mglobal-midas-fasanara"])("uses the reviewed %s round window when reading the reserve NAV for pricing", (id) => {
    const liveReservesConfig = TRACKED_META_BY_ID.get(id)!.liveReservesConfig!;
    const fingerprint = computeLiveReserveConfigFingerprint(liveReservesConfig);
    const observedAt = 1_781_083_007;
    const maxAgeSec = liveReservesConfig.params?.maxOracleAgeSec as number;
    const fetchedAt = observedAt + maxAgeSec;
    const row = {
      source: "chainlink-nav", fetched_at: fetchedAt,
      metadata: JSON.stringify({ navPerToken: 1.23, sourceTimestamp: observedAt }),
      attempt_id: "success", last_success_at: fetchedAt, last_success_attempt_id: "success",
      config_fingerprint: fingerprint, state_config_fingerprint: fingerprint,
      last_attempt_id: "success", pending_attempt_id: null,
    };
    expect(maxAgeSec).toBeGreaterThan(4 * 86400);
    expect(decodeCurrentReserveNavPrice(row, { liveReservesConfig }, fetchedAt))
      .toMatchObject({ price: 1.23, observedAt, maxAgeSec });
    expect(decodeCurrentReserveNavPrice(row, { liveReservesConfig }, fetchedAt + 1)).toBeNull();
  });

  it("reads standard latestRoundData in one Multicall3 batch and marks freshness verified", async () => {
    const updatedAt = 1_781_083_007;
    const { result, network: installed } = await runNav(
      makeChainlinkNavConfig({
        params: {
          assetLabel: "Treasury Fund shares",
          assetRisk: "very-low",
          oracleMethod: "latestRoundData",
        },
      }),
      navNetwork(),
      updatedAt + 60,
    );

    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      navPerToken: "1.06766689",
      freshnessMode: "verified",
      oracleTimestampSource: "oracle-round",
      oracleUpdatedAt: updatedAt,
      sourceTimestamp: updatedAt,
      redemption: {
        capacityKind: "documented-bound",
        freshnessKind: "verified-source-timestamp",
        sourceTimestamp: updatedAt,
      },
    });
    expect(installed.rpcCalls.filter((call) => call.viaMulticall)).toHaveLength(4);
  });

  describe("mGLOBAL declared wallets", () => {
    const config = TRACKED_META_BY_ID.get("mglobal-midas-fasanara")!.liveReservesConfig!;
    const { tokenAddress, oracleAddress, declaredHoldings } = config.params as ChainlinkNavParams;
    const updatedAt = 1_798_109_495;
    // Ethereum block 26699850; per wallet, in declaration order.
    const balances = [[32_526_874_056n, 4_860_647_943_615n], [1_568_229_842_351n, 166_785_625n]];
    const run = (override: Record<string, AdapterRpcValue> = {}) => runNav(config, { rpc: {
      [`${tokenAddress}:${DECIMALS_SELECTOR}`]: 18n,
      [`${tokenAddress}:${TOTAL_SUPPLY_SELECTOR}`]: 50_551_399_135_644_018_059_723_186n,
      [`${oracleAddress}:${DECIMALS_SELECTOR}`]: 8n,
      [`${oracleAddress}:${LATEST_ROUND_DATA_SELECTOR}`]: encodeLatestRoundData({ roundId: 10n, answer: 103_839_618n, startedAt: 1_798_106_063n, updatedAt: BigInt(updatedAt), answeredInRound: 10n }),
      ...Object.fromEntries(declaredHoldings!.flatMap(({ tokenAddress: token, wallets }, row) =>
        wallets.map((wallet, index) => [`${token}:${encodeBalanceOfCallData(wallet)}`, balances[row]![index]!]))),
      ...override,
    } }, updatedAt + 60);
    const keys = declaredHoldings!.map(({ tokenAddress: token, wallets }) => `${token}:${encodeBalanceOfCallData(wallets[1]!)}`);

    it("splits the Aave and USDC wallets from the fund shares and matches the curated rows", async () => {
      const { result } = await run();
      const curated = TRACKED_META_BY_ID.get("mglobal-midas-fasanara")!.reserves!;
      expect(result.slices.map(({ sourceKey, coinId }) => [sourceKey, coinId])).toEqual(curated.map(({ sourceKey, coinId }) => [sourceKey, coinId]));
      result.slices.forEach((slice, index) => expect(slice.pct).toBeCloseTo(curated[index]!.pct, 5));
      expect(result.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "nav-portfolio-composition-unverified" })]));
    });

    it("withholds the snapshot when a wallet read fails, but accepts an observed zero", async () => {
      for (const key of keys) await expect(run({ [key]: null })).rejects.toThrow("balance call failed");
      const { result } = await run(Object.fromEntries(declaredHoldings![1]!.wallets.map((wallet) => [`${declaredHoldings![1]!.tokenAddress}:${encodeBalanceOfCallData(wallet)}`, 0n])));
      expect(result.slices.map(({ sourceKey }) => sourceKey)).toEqual(["chainlink-nav:mglobal-midas-fasanara", "chainlink-nav:mglobal-aethusdc"]);
    });

    it("rejects wallets worth more than the token's NAV", async () => {
      await expect(run({ [keys[0]!]: 60_000_000_000_000n })).rejects.toThrow("not below the NAV");
    });
  });

  it("throws when standard Chainlink NAV round data exceeds the configured freshness window", async () => {
    const updatedAt = 1_781_083_007;
    const maxOracleAgeSec = 604_800;
    const network = navNetwork({
      oracleDecimals: 8n,
      tokenDecimals: 18n,
      totalSupply: 1_000_000_000_000_000_000n,
      latestRoundData: encodeLatestRoundData({
        roundId: 44n,
        answer: 106_766_689n,
        startedAt: BigInt(updatedAt),
        updatedAt: BigInt(updatedAt),
        answeredInRound: 44n,
      }),
    });

    const installed = installAdapterNetwork(network);
    await expect(runNav(
      makeChainlinkNavConfig({
        params: {
          assetLabel: "Re7-managed DeFi yield strategy NAV",
          assetRisk: "high",
          maxOracleAgeSec,
        },
      }),
      installed,
      updatedAt + maxOracleAgeSec + 1,
    )).rejects.toThrow(`chainlink-nav: oracle data is stale (${maxOracleAgeSec + 1}s > ${maxOracleAgeSec}s)`);

    expect(installed.rpcCalls.filter((call) => call.viaMulticall).map((call) => ({
      contract: call.contract,
      data: call.data,
    }))).toEqual([
      { contract: TOKEN_ADDRESS.toLowerCase(), data: DECIMALS_SELECTOR },
      { contract: TOKEN_ADDRESS.toLowerCase(), data: TOTAL_SUPPLY_SELECTOR },
      { contract: ORACLE_ADDRESS.toLowerCase(), data: DECIMALS_SELECTOR },
      { contract: ORACLE_ADDRESS.toLowerCase(), data: LATEST_ROUND_DATA_SELECTOR },
    ]);
  });

  it("marks the supply perimeter incomplete when the catalog lists other deployments", async () => {
    const updatedAt = 1_781_083_007;
    const { result } = await runAdapter("chainlink-nav", {
      ...NAV_COIN,
      contracts: [
        { chain: "ethereum", address: TOKEN_ADDRESS, decimals: 18 },
        { chain: "solana", address: "Mint1111111111111111111111111111111111", decimals: 6 },
      ],
      liveReservesConfig: makeChainlinkNavConfig({
        params: { assetLabel: "Treasury Fund shares", assetRisk: "very-low" },
      }),
    } as unknown as StablecoinMeta, {
      network: navNetwork({}),
      nowSec: updatedAt + 60,
    });

    expect(result.metadata).toMatchObject({
      totalSupplyChain: "ethereum",
      supplyReadComplete: true,
      supplyCoverageComplete: false,
    });
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "por-supply-chain-omitted", effect: "info", message: expect.stringContaining("solana") }),
    ]);
  });
});

// Catalog identities (probed live 2026-09-09)

const BUIDL_CONSUMER = "0x2d6db2116ad7a6e203e72c8dccfff23f5315b0dd";
const BUIDL_TOKEN = "0x7712c34205737192402172409a8f7ccef8aa2aec";
const BUIDL_I_TOKEN = "0x6a9da2d710bb9b700acde7cb81f10f1ff8c89041";
const NOW_SEC = 1_786_700_000;

// Chronicle's 2026-09-09 per-chain supply table (dashboard), minus the
// non-EVM Solana/Aptos rows the adapter omits by design. Tempo was added later
// (17,154,815.86 supply read 2026-10-30).
const BUIDL_CHAIN_SUPPLIES: Record<string, bigint> = {
  [`ethereum:${BUIDL_TOKEN}`]: 212_032_317_000000n,
  [`ethereum:${BUIDL_I_TOKEN}`]: 674_037_423_700100n,
  "bsc:0x2d5bdc96d9c8aabbdb38c9a27398513e7e5ef84f": 136_325_814_000000n,
  "optimism:0xa1cdab15bba75a80df4089cafba013e376957cf5": 26_422_103_000000n,
  "arbitrum:0xa6525ae43edcd03dc08e775774dcabd3bb925872": 8_561_075_000000n,
  "avalanche:0x53fc82f14f009009b440a706e31c9021e1196a2f": 564_502_370_000000n,
  "polygon:0x2893ef551b6dd69f661ac00f11d93e5dc5dc0e99": 4_525_095_000000n,
  "tempo:0xb5ff12bd8010baef823d1bfa2ce6bdc0109cbb24": 17_154_815_860_000n,
  "adi:0xe19e59c741ccf63238cb72f260e009e5d49150ce": 299_763_230_000n,
};

const BUIDL_EVM_SUPPLY_RAW = Object.values(BUIDL_CHAIN_SUPPLIES).reduce((sum, value) => sum + value, 0n);

function encodeReadWithAge(value: bigint, age: number): `0x${string}` {
  const word = (wordValue: bigint) => wordValue.toString(16).padStart(64, "0");
  return `0x${word(value)}${word(BigInt(age))}` as `0x${string}`;
}

function buidlNetwork(overrides: {
  value?: bigint;
  age?: number;
  chains?: Record<string, bigint | null>;
} = {}) {
  const rpc: Record<string, bigint | string | null> = {
    [`ethereum:${BUIDL_CONSUMER}:0x393e5ede`]: encodeReadWithAge(
      overrides.value ?? 1_000_000_000_000_000_000n,
      overrides.age ?? NOW_SEC - 60,
    ),
    [`ethereum:${BUIDL_TOKEN}:0x313ce567`]: 6n,
    ...Object.fromEntries(
      Object.entries(overrides.chains ?? BUIDL_CHAIN_SUPPLIES).map(([key, value]) => [`${key}:0x18160ddd`, value]),
    ),
  };
  return { rpc };
}

describe("decodeChronicleReadWithAge", () => {
  it("decodes the uint256 NAV value and uint256 age timestamp", () => {
    expect(decodeChronicleReadWithAge(encodeReadWithAge(1_027_991_334_000_000_000n, NOW_SEC))).toEqual({
      value: 1_027_991_334_000_000_000n,
      age: NOW_SEC,
    });
  });

  it("rejects a payload that is not exactly two ABI words", () => {
    expect(() => decodeChronicleReadWithAge("0xdeadbeef")).toThrow("malformed payload");
  });
});

describe("chronicle-nav BUIDL binding", () => {
  const runBuidl = adapterFixture("chronicle-nav", "buidl-blackrock", NOW_SEC);

  it("reads the VAO NAV and aggregates totalSupply across every EVM deployment", async () => {
    const { result } = await runBuidl(buidlNetwork());

    expect(result.slices).toEqual([
      expectedSlice(`chronicle-nav:token:${BUIDL_TOKEN}`, "BlackRock BUIDL fund shares", 100, "low"),
    ]);
    expect(result.metadata).toMatchObject({
      navPerToken: "1",
      totalSupplyRaw: BUIDL_EVM_SUPPLY_RAW.toString(),
      totalSupplyFormatted: (Number(BUIDL_EVM_SUPPLY_RAW) / 1e6).toString(),
      navDecimals: 18,
      tokenDecimals: 6,
      oracleUpdatedAt: NOW_SEC - 60,
      oracleTimestampSource: "chronicle-readWithAge",
      sourceTimestamp: NOW_SEC - 60,
      freshnessMode: "verified",
      supplyReadComplete: true,
      supplyCoverageComplete: false,
    });
    expect(result.metadata?.supplyContributions).toHaveLength(9);
    // Non-EVM deployments (solana, aptos) are omitted by design and surfaced
    // as an info warning, never as a silent completeness claim.
    expectWarnings(result, ["por-supply-chain-omitted"]);
    expectWarningEffect(result, "por-supply-chain-omitted", "info");
  });

  it("degrades a portfolio-scoped NAV instead of claiming fund-share verification", async () => {
    const { result } = await runBuidl(buidlNetwork(), { params: { navScope: "portfolio" } });

    expectWarningEffect(result, "nav-portfolio-composition-unverified", "degraded");
    expect(result.metadata?.supplyCoverageComplete).toBe(false);
  });

  it("degrades with a partial supply when one chain's totalSupply read fails", async () => {
    const { result } = await runBuidl(buidlNetwork({ chains: { ...BUIDL_CHAIN_SUPPLIES, "bsc:0x2d5bdc96d9c8aabbdb38c9a27398513e7e5ef84f": null } }));

    expect(result.metadata?.supplyReadComplete).toBe(false);
    expect(result.metadata?.totalSupplyRaw).toBe(
      (BUIDL_EVM_SUPPLY_RAW - 136_325_814_000000n).toString(),
    );
    expectWarningEffect(result, "partial-supply-read-failure", "degraded");
  });

  it("rejects a stale VAO age", async () => {
    await expect(runBuidl(buidlNetwork({ age: NOW_SEC - 345_601 }))).rejects.toThrow(/stale/);
  });

  it("fails closed when every chain's totalSupply read fails", async () => {
    await expect(runBuidl(buidlNetwork({ chains: Object.fromEntries(Object.keys(BUIDL_CHAIN_SUPPLIES).map((key) => [key, null])) }))).rejects.toThrow(/failed on all/);
  });
});

describe("adaptChronicleNavResponse", () => {
  it("rejects a zero NAV value", () => {
    expect(() => adaptChronicleNavResponse(
      {
        navPerToken: 0n,
        supply: {
          contributions: [{ chain: "ethereum", tokenAddress: BUIDL_TOKEN, raw: 1_000_000n, decimals: 6 }],
          omittedNonEvmChains: [],
          omittedNoRpcChains: [],
          omittedReadFailureChains: [],
        },
        tokenDecimals: 6,
        updatedAt: NOW_SEC,
      },
      {
        navScope: "native-fund-share",
        consumerAddress: BUIDL_CONSUMER,
        tokenAddress: BUIDL_TOKEN,
        assetLabel: "BlackRock BUIDL fund shares",
        assetRisk: "low",
      },
    )).toThrow("zero or negative NAV");
  });

  it.each([false, true])("withholds mixed-scale aggregate units independently of incomplete reads (%s)", (incomplete) => {
    const result = adaptChronicleNavResponse(
      {
        navPerToken: 1_000_000_000_000_000_000n,
        supply: {
          contributions: [
            { chain: "ethereum", tokenAddress: BUIDL_TOKEN, raw: 1_000_000n, decimals: 6 },
            { chain: "bsc", tokenAddress: BUIDL_TOKEN, raw: 1_000_000_000_000_000_000n, decimals: 18 },
          ],
          omittedNonEvmChains: [],
          omittedNoRpcChains: [],
          omittedReadFailureChains: incomplete ? ["base"] : [],
        },
        tokenDecimals: 6,
        updatedAt: NOW_SEC,
      },
      {
        navScope: "native-fund-share",
        consumerAddress: BUIDL_CONSUMER,
        tokenAddress: BUIDL_TOKEN,
        assetLabel: "BlackRock BUIDL fund shares",
        assetRisk: "low",
      },
    );

    expectWarningEffect(result, "mixed-supply-decimals", "degraded");
    expect(result.metadata).not.toHaveProperty("totalSupplyRaw");
    expect(result.metadata).not.toHaveProperty("totalSupplyFormatted");
    expect(result.metadata).not.toHaveProperty("tokenDecimals");
    expect(result.metadata?.supplyReadComplete).toBe(!incomplete);
    expect(result.metadata?.supplyCoverageComplete).toBe(!incomplete);
    expect(result.metadata?.supplyContributions).toEqual([
      { chain: "ethereum", tokenAddress: BUIDL_TOKEN, supplyRaw: "1000000", decimals: 6 },
      { chain: "bsc", tokenAddress: BUIDL_TOKEN, supplyRaw: "1000000000000000000", decimals: 18 },
    ]);
  });

  it.each([0n, 1_000_000n])("preserves equal-scale aggregates including an observed zero deployment (%s)", (second) => {
    const result = adaptChronicleNavResponse({
      navPerToken: 10n ** 18n, tokenDecimals: 6, updatedAt: NOW_SEC,
      supply: {
        contributions: [
          { chain: "ethereum", tokenAddress: BUIDL_TOKEN, raw: 1_000_000n, decimals: 6 },
          { chain: "bsc", tokenAddress: BUIDL_TOKEN, raw: second, decimals: 6 },
        ],
        omittedNonEvmChains: [], omittedNoRpcChains: [], omittedReadFailureChains: [],
      },
    }, {
      navScope: "native-fund-share", consumerAddress: BUIDL_CONSUMER, tokenAddress: BUIDL_TOKEN,
      assetLabel: "BlackRock BUIDL fund shares", assetRisk: "low",
    });
    expect(result.metadata).toMatchObject({
      totalSupplyRaw: second === 0n ? "1000000" : "2000000",
      totalSupplyFormatted: second === 0n ? "1" : "2", tokenDecimals: 6,
      supplyReadComplete: true, supplyCoverageComplete: true,
    });
  });
});

const NETWORKS = [
  {
    id: "base", reconState: "matched", reconCheckedAt: "2026-09-09T12:00:14.105Z", decimals: 18,
    token: { address: "0xe908475f8Beb7A138B0dc6eb5A05cb27068ffB9A", symbol: "DGLD" },
    supply: { raw: "401159000000000000000", decimal: "401.159" },
    gap: { raw: "0", decimal: "0" },
  },
  {
    id: "ethereum", reconState: "matched", reconCheckedAt: "2026-09-09T12:00:02.493Z", decimals: 18,
    token: { address: "0xA9299C296d7830A99414d1E5546F5171fA01E9c8", symbol: "DGLD" },
    supply: { raw: "1603687000000000000000", decimal: "1603.687" },
    gap: { raw: "0", decimal: "0" },
  },
  {
    id: "solana", reconState: "matched", reconCheckedAt: "2026-09-09T12:01:03.265Z", decimals: 9,
    token: { address: "dg1dmo6NZNagkwB6EAfUeaco6CFXFLRhb1KCrsqXTVz", symbol: "DGLD" },
    supply: { raw: "407109000000000", decimal: "407.109" },
    gap: { raw: "0", decimal: "0" },
  },
];

const BARS = [
  { barId: "PAMP-C030727-2019", network: "ethereum", status: "live", amount: { raw: "405920000000000000000", decimal: "405.92" } },
  { barId: "PAMP-C031037-2019", network: "ethereum", status: "live", amount: { raw: "389142000000000000000", decimal: "389.142" } },
  { barId: "PAMP-C035696-2019", network: "ethereum", status: "live", amount: { raw: "401337000000000000000", decimal: "401.337" } },
  { barId: "PAMP-C035700-2019", network: "ethereum", status: "live", amount: { raw: "407288000000000000000", decimal: "407.288" } },
  { barId: "PAMP-C075714-2026", network: "base", status: "live", amount: { raw: "401159000000000000000", decimal: "401.159" } },
  { barId: "PAMP-C076016-2026", network: "solana", status: "live", amount: { raw: "407109000000000000000", decimal: "407.109" } },
  { barId: "PAMP-C035697-2019", network: "ethereum", status: "redeemed", amount: { raw: "409359000000000000000", decimal: "409.359" } },
];

const PARAMS = { label: "Allocated LBMA Good Delivery PAMP gold (Swiss vaults)", risk: "very-low" as const };

describe("adaptDgldGoldMapperState", () => {
  it("sums live bar fine-oz against supply with a 1.0 ratio and verified freshness", () => {
    const result = adaptDgldGoldMapperState({ networks: NETWORKS, bars: BARS }, PARAMS);

    expect(result.slices).toEqual([
      expectedSlice("dgld-gold-mapper:gold", PARAMS.label, 100, "very-low"),
    ]);
    expect(result.metadata?.totalReserveQuantity).toBeCloseTo(2411.955, 3);
    expect(result.metadata?.supplyTokens).toBeCloseTo(2411.955, 3);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1, 5);
    expect(result.metadata?.freshnessMode).toBe("verified");
    expect(result.metadata?.sourceTimestamp).toBe(Math.floor(Date.parse("2026-09-09T12:00:02.493Z") / 1000));
    expect(result.warnings).toBeUndefined();
  });

  it("degrades with unknown exposure when supply diverges from live-bar oz", () => {
    const drifted = NETWORKS.map((network) => ({
      ...network,
      supply: { raw: network.supply.raw, decimal: String(Number(network.supply.decimal) * 1.05) },
    }));
    const result = adaptDgldGoldMapperState({ networks: drifted, bars: BARS }, PARAMS);
    expect(result.warnings?.some((warning) => warning.effect === "degraded")).toBe(true);
    expect(result.metadata?.unknownExposurePct).toBeGreaterThan(0);
  });

  it.each([
    ["1", "1000000000000000000"], ["0.000000001", "1000000000"],
  ])("degrades a matched network with reported gap %s despite aggregate equality", (gap, raw) => {
    const networks = structuredClone(NETWORKS);
    networks[0].gap = { raw, decimal: gap };
    const result = adaptDgldGoldMapperState({ networks, bars: BARS }, PARAMS);
    expectAdapterWarning(result, "network-recon-gap", "degraded");
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1, 10);
    expect(result.metadata?.totalReserveQuantity).toBeCloseTo(2411.955, 3);
    expect(result.metadata?.supplyTokens).toBeCloseTo(2411.955, 3);
    expect(result.metadata?.sourceTimestamp).toBe(Math.floor(Date.parse(NETWORKS[1].reconCheckedAt) / 1000));
    expect(result.metadata?.details?.networks).toContainEqual(expect.objectContaining({
      id: "base", reconState: "matched", supply: 401.159, gap: Number(gap),
    }));
  });

  it("keeps every local gap degraded when several matched networks share an aggregate match", () => {
    const networks = structuredClone(NETWORKS);
    networks[0].gap = { raw: "1000000000000000000", decimal: "1" };
    networks[1].gap = { raw: "2000000000000000000", decimal: "2" };
    const result = adaptDgldGoldMapperState({ networks, bars: BARS }, PARAMS);
    expect(result.warnings?.filter((warning) => warning.code === "network-recon-gap")).toHaveLength(2);
    expect(result.warnings?.every((warning) => warning.effect === "degraded")).toBe(true);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1, 10);
    expect(result.metadata?.details?.networks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "base", gap: 1 }),
      expect.objectContaining({ id: "ethereum", gap: 2 }),
      expect.objectContaining({ id: "solana", gap: 0 }),
    ]));
  });

  it("preserves the distinct aggregate tolerance when every reported local gap is zero", () => {
    const networks = structuredClone(NETWORKS);
    networks[0].supply.decimal = String(Number(networks[0].supply.decimal) + 1);
    const result = adaptDgldGoldMapperState({ networks, bars: BARS }, PARAMS);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata?.unknownExposurePct).toBeGreaterThan(0);
    expect(result.metadata?.unknownExposurePct).toBeLessThan(0.5);
  });

  it.each(["0", "0.000"])("accepts an explicitly observed zero local gap %s", (gap) => {
    const networks = NETWORKS.map((network) => ({ ...network, gap: { raw: "0", decimal: gap } }));
    const result = adaptDgldGoldMapperState({ networks, bars: BARS }, PARAMS);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1, 10);
    expect(result.metadata?.details?.networks).toEqual(networks.map((network) => expect.objectContaining({
      id: network.id, gap: 0,
    })));
  });

  it("allows an observed zero-supply network without manufacturing additional backing", () => {
    const baseline = adaptDgldGoldMapperState({ networks: NETWORKS, bars: BARS }, PARAMS);
    const inactive = {
      ...NETWORKS[0], id: "inactive", supply: { raw: "0", decimal: "0" }, gap: { raw: "0", decimal: "0" },
    };
    const result = adaptDgldGoldMapperState({ networks: [...NETWORKS, inactive], bars: BARS }, PARAMS);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata?.supplyTokens).toBe(baseline.metadata?.supplyTokens);
    expect(result.metadata?.collateralizationRatio).toBe(baseline.metadata?.collateralizationRatio);
  });

  it.each(["", " ", "NaN", "Infinity", "-1", "0x0"])("rejects unavailable or invalid local gap %j instead of claiming zero", (gap) => {
    const networks = structuredClone(NETWORKS);
    networks[0].gap.decimal = gap;
    expect(() => adaptDgldGoldMapperState({ networks, bars: BARS }, PARAMS)).toThrow();
  });

  it("rejects an absent network gap instead of assuming zero", () => {
    const missing: Partial<(typeof NETWORKS)[number]> = { ...NETWORKS[0] };
    delete missing.gap;
    expect(() => adaptDgldGoldMapperState({
      networks: [missing as (typeof NETWORKS)[number], ...NETWORKS.slice(1)], bars: BARS,
    }, PARAMS)).toThrow();
  });

  it("rejects duplicate bars and future clocks hidden by older networks", () => {
    expect(() => adaptDgldGoldMapperState({ networks: NETWORKS, bars: [...BARS, BARS[0]!] }, PARAMS)).toThrow(/duplicate bar/);
    for (const field of ["mintedAt", "redeemedAt"]) {
      const bars = BARS.map((bar, i) => i ? bar : { ...bar, [field]: "2099-01-01T00:00:00Z" });
      expect(() => adaptDgldGoldMapperState({ networks: NETWORKS, bars }, PARAMS)).toThrow(/future/);
    }
    const networks = NETWORKS.map((row, i) => i ? row : { ...row, reconCheckedAt: "2099-01-01T00:00:00Z" });
    expect(() => adaptDgldGoldMapperState({ networks, bars: BARS }, PARAMS)).toThrow(/future/);
  });

  it.each([false, true])("rejects duplicate network IDs before summing even when the duplicate is inactive=%s", (inactive) => {
    const duplicate = inactive
      ? { ...NETWORKS[0], supply: { raw: "0", decimal: "0" }, gap: { raw: "0", decimal: "0" } }
      : { ...NETWORKS[0] };
    for (const networks of [[...NETWORKS, duplicate], [duplicate, ...NETWORKS]]) {
      expect(() => adaptDgldGoldMapperState({ networks, bars: BARS }, PARAMS)).toThrow(/duplicate network ID/);
    }
  });

  it("retains unmatched-status degradation even when the reported gap is zero", () => {
    const networks = structuredClone(NETWORKS);
    networks[0].reconState = "pending";
    const result = adaptDgldGoldMapperState({ networks, bars: BARS }, PARAMS);
    expectAdapterWarning(result, "network-recon-mismatch", "degraded");
  });

  it("throws on an unreadable reconCheckedAt", () => {
    const broken = NETWORKS.map((network) => ({ ...network, reconCheckedAt: null }));
    expect(() => adaptDgldGoldMapperState({ networks: broken, bars: BARS }, PARAMS)).toThrow("reconCheckedAt");
  });

  it("throws on an empty network list", () => {
    expect(() => adaptDgldGoldMapperState({ networks: [], bars: BARS }, PARAMS)).toThrow("no networks");
  });
});

const MATRIXDOCK_PARAMS = {
  label: "Physical silver bars (LBMA Good Delivery, Asian vault custody)",
  risk: "medium" as const,
  feedAddress: "0x20377b5e38e0e992bbdcf3502ec72ded6a5e28ab",
  tokenAddress: "0x123ffe0a3c62878dcbee2742227dc8990058d9e1",
  suiCoinType: "0x64bddec0f898ccaa022b8a6e0a5f75d80f53177b87a9795dd15aefe9ac12ee6c::xagm::XAGM",
};

const NOW = 1_789_000_000;

const STATE = {
  reserveRaw: 72_927_000_000_000n, // 72,927.000 troy oz
  feedDecimals: 9,
  roundId: 7n,
  feedUpdatedAt: 1_785_813_539,
  ethSupplyRaw: 33_036_714_433_829n,
  ozPerTokenRaw: 998_561_644n, // 0.998561644 oz/token
  tokenDecimals: 9,
  suiSupplyRaw: 39_995_331_647_753n,
  suiDecimals: 9,
  suiCheckpoint: 320_550_547,
  suiCheckpointTimestamp: NOW,
  observedBlock: { chain: "ethereum", number: 12_345, timestamp: NOW },
  nowSec: NOW,
};

describe("adaptMatrixdockFrsState", () => {
  it("pins the feed unit to ozPerToken and publishes the oz-per-token coverage", () => {
    const result = adaptMatrixdockFrsState(STATE, MATRIXDOCK_PARAMS);

    expect(result.slices).toEqual([
      expectedSlice("matrixdock-frs:silver", MATRIXDOCK_PARAMS.label, 100, "medium"),
    ]);
    expect(result.metadata?.totalReserveQuantity).toBeCloseTo(72_927, 6);
    expect(result.metadata?.supplyTokens).toBeCloseTo(73_032.046081582, 6);
    expect(result.metadata?.details?.ozPerToken).toBeCloseTo(0.998561644, 8);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1, 8);
    expect(result.metadata?.freshnessMode).toBe("not-applicable");
    expect(result.metadata?.observedBlock).toEqual({ chain: "ethereum", number: 12_345, timestamp: NOW });
    expect(result.warnings).toBeUndefined();
  });

  it.each([
    ["stale", NOW - LIVE_RESERVE_FRESHNESS_SEC - 1],
    ["future", NOW + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1],
    ["missing", Number.NaN],
  ] as const)("withholds the global observation for a %s Sui clock", (_label, suiCheckpointTimestamp) => {
    expect(() => adaptMatrixdockFrsState({ ...STATE, suiCheckpointTimestamp }, MATRIXDOCK_PARAMS))
      .toThrow("Sui checkpoint timestamp");
  });

  it("uses the tighter coin age budget rather than the reserve-feed ceiling", () => {
    expect(() => adaptMatrixdockFrsState({
      ...STATE, suiCheckpointTimestamp: NOW - 3601,
    }, MATRIXDOCK_PARAMS, 3600)).toThrow("Sui checkpoint timestamp");
    expect(adaptMatrixdockFrsState({
      ...STATE, suiCheckpointTimestamp: NOW - 3600,
    }, MATRIXDOCK_PARAMS, 3600).metadata?.supplyTokens).toBeCloseTo(73_032.046081582, 6);
  });

  it("admits six-hour cross-chain skew and rejects a greater skew", () => {
    const coherent = { ...STATE, suiCheckpointTimestamp: NOW - 6 * 3600 };
    expect(adaptMatrixdockFrsState(coherent, MATRIXDOCK_PARAMS).metadata?.collateralizationRatio)
      .toBeCloseTo(1, 8);
    expect(() => adaptMatrixdockFrsState({
      ...coherent, suiCheckpointTimestamp: coherent.suiCheckpointTimestamp - 1,
    }, MATRIXDOCK_PARAMS)).toThrow("Ethereum/Sui observation skew");
    expect(() => adaptMatrixdockFrsState({
      ...STATE, observedBlock: { ...STATE.observedBlock, timestamp: NOW - 6 * 3600 - 1 },
    }, MATRIXDOCK_PARAMS)).toThrow("Ethereum/Sui observation skew");
  });

  it("admits the latest-state age boundary and keeps reserve-round age separate", () => {
    const boundary = NOW - LIVE_RESERVE_FRESHNESS_SEC;
    const result = adaptMatrixdockFrsState({
      ...STATE, suiCheckpointTimestamp: boundary,
      observedBlock: { ...STATE.observedBlock, timestamp: boundary },
      feedUpdatedAt: NOW - 60 * 86400 - 1,
    }, MATRIXDOCK_PARAMS);
    expect(result.metadata?.supplyTokens).toBeCloseTo(73_032.046081582, 6);
    expect(result.warnings).toEqual([expect.objectContaining({ code: "quiet-reserve-feed", effect: "info" })]);
  });

  it.each([
    ["fresh round, supply moved", 0, 80_000_000_000n, []],
    ["old round, within tolerance", 60 * 86400 + 1, 25_000_000_000n, [{ code: "quiet-reserve-feed", effect: "info" }]],
    ["old round, supply moved", 60 * 86400 + 1, 80_000_000_000n, [{ code: "stale-reserve-feed", effect: "degraded" }]],
  ] as const)("degrades an old reserve round only when it no longer reconciles (%s)", (_label, ageSec, extraEthRaw, expected) => {
    const result = adaptMatrixdockFrsState({
      ...STATE, feedUpdatedAt: NOW - ageSec, ethSupplyRaw: STATE.ethSupplyRaw + extraEthRaw,
    }, MATRIXDOCK_PARAMS);
    expect(result.warnings ?? []).toEqual(expected.map((warning) => expect.objectContaining(warning)));
  });

  it("degrades when the reserve unit diverges from ozPerToken × supply", () => {
    const mismatched = { ...STATE, reserveRaw: 480n * STATE.reserveRaw }; // grains instead of oz
    const result = adaptMatrixdockFrsState(mismatched, MATRIXDOCK_PARAMS);
    expect(result.warnings?.some((warning) => warning.code === "reserve-unit-mismatch")).toBe(true);
  });

  it.each([
    { feedDecimals: 8 },
    { tokenDecimals: 8 },
    { suiDecimals: 8 },
  ])("throws when any observed decimals value is not 9", (override) => {
    expect(() => adaptMatrixdockFrsState({ ...STATE, ...override }, MATRIXDOCK_PARAMS)).toThrow("unexpected decimals");
  });

  it("throws when the feed answer is non-positive", () => {
    expect(() => adaptMatrixdockFrsState({ ...STATE, reserveRaw: 0n }, MATRIXDOCK_PARAMS)).toThrow("finite positive oz");
  });
});
