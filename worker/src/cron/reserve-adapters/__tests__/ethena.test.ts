import { DASHBOARD_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import { describe, expect, it } from "vitest";
import {
  fetchEthenaReserves,
  adaptEthenaCollateral,
  buildEthenaRedemptionTelemetry,
  ETHENA_BACKING_TOTAL_RECONCILIATION_TOLERANCE,
  listUnexpectedEthenaAssets,
  reconcileEthenaBackingTotal,
  type EthenaCollateralResponse,
  type EthenaMintRedeemReads,
} from "../ethena";
import { validateAdapterOutput } from "../validate";
import {
  adapterDefinition,
  expectAdapterWarning,
  expectedSlice,
  makeAdapterCoin,
  evaluateAdapterSnapshotAdmission,
  installAdapterNetwork,
  runAdapterFn,
  expectValidAdapterOutput,
  expectWarnings,
  runAdapterWithFakeTimers,
} from "./adapter-network.test-support";
import { fetchFlyingTulipFtUsdReserves, adaptFlyingTulipFtUsd as adaptDashboard } from "../flying-tulip-ftusd";
import dashboardCapture from "./fixtures/flying-tulip-ftusd-dashboard-2026-09-30.json";
import {
  fetchEthenaWhitelabelReserves,
  adaptEthenaWhitelabel,
  type EthenaWhitelabelPayload,
} from "../ethena-whitelabel";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { fetchJupUsdReserves, adaptJupUsdData } from "../jupusd";

function expectWarning(result: ReturnType<typeof adaptEthenaCollateral>, code: string, effect: string) {
  expect(result.warnings).toContainEqual(expect.objectContaining({ code, effect }));
}

const statusTime = "2026-11-01T20:59:58.000000Z";
const statusNow = Date.parse(statusTime) / 1000;

function binanceBook(...rows: [asset: string, usdAmount: number][]): EthenaCollateralResponse {
  return {
    totalBackingAssetsInUsd: 100,
    collateral: rows.map(([asset, usdAmount]) => ({ asset, exchange: "Binance", timestamp: 1, usdAmount })),
  };
}

describe("adaptEthenaCollateral", () => {
  it("keeps reviewed equity basis collateral separate from crypto and cash", () => {
    const payload = binanceBook(["Liquid Cash", 80], ["Equity RWA", 15], ["UNKNOWN", 5]);
    const result = adaptEthenaCollateral(payload);
    expect(result.slices).toContainEqual(expectedSlice("ethena:equity", "Equity RWA basis collateral", 15, "high"));
    expect(result.metadata?.unknownExposurePct).toBe(5);
    expect(listUnexpectedEthenaAssets(payload)).toEqual(["UNKNOWN"]);
  });

  it("applies an inclusive relative tolerance boundary", () => {
    const tolerance = ETHENA_BACKING_TOTAL_RECONCILIATION_TOLERANCE;
    expect(reconcileEthenaBackingTotal(100, 100 * (1 + tolerance)).status).toBe("reconciled");
    expect(reconcileEthenaBackingTotal(100, 100 * (1 + tolerance + 0.0001)).status).toBe("mismatch");
  });

  it("groups Ethena collateral into reserve buckets", () => {
    const payload = binanceBook(["Liquid Cash", 35], ["BTC", 20], ["ETH", 15], ["WBETH", 15], ["SOL", 15]);

    const result = adaptEthenaCollateral(payload);

    expect(result.slices).toEqual([
      expectedSlice("ethena:stable", "Liquid Cash strategy basket", 35, "medium"),
      expectedSlice("ethena:eth", "ETH / liquid staking collateral", 30, "medium"),
      expectedSlice("ethena:btc", "BTC collateral", 20, "medium"),
      expectedSlice("ethena:other", "Other crypto collateral", 15, "high"),
    ]);
    expect(result.metadata).toMatchObject({
      assetCount: 5,
      computedTotalBackingAssetsInUsd: 100,
      lastUpdatedAt: 1,
      sourceTimestamp: 1,
      freshnessMode: "verified",
    });
    expect(result.metadata).not.toHaveProperty("totalBackingAssetsInUsd");
    expect(result.metadata?.immediateRedeemableUsd).toBeUndefined();
    expect(result.metadata?.immediateRedeemableRatio).toBeUndefined();
    expect(result.metadata?.redemption).toBeUndefined();
  });

  it("does not warn for known alt-collateral already bucketed into other", () => {
    const payload = binanceBook(["Liquid Cash", 75], ["SOL", 5], ["XRP", 5], ["BNB", 5], ["HYPE", 5], ["Gold", 5]);

    expect(listUnexpectedEthenaAssets(payload)).toEqual([]);
  });

  it.each([
    [600, true], [601, true], [1200, true], [3700, true], [600, false], [601, false],
  ] as const)("checks 99 percent of collateral at +%ss with dated remainder: %s", (offset, dated) => {
    const latest = statusNow + offset;
    const result = adaptEthenaCollateral({
      totalBackingAssetsInUsd: 100,
      collateral: [
        { asset: "ETH", timestamp: dated ? statusNow : null, usdAmount: 1 },
        { asset: "BTC", timestamp: latest, usdAmount: 99 },
        { asset: "Liquid Cash", timestamp: 100, usdAmount: 0 },
      ],
    }, undefined, { timestamp: statusTime, totalBackingAssetsInUsd: 100 }, statusNow);
    expect(validateAdapterOutput(result, { now: statusNow, adapter: adapterDefinition("ethena") }).valid).toBe(offset === 600);
    expect(result.metadata).toMatchObject({
      newestSourceTimestamp: latest, latestRowUpdatedAt: latest, lastUpdatedAt: latest,
      ...(dated ? { sourceTimestampSpreadSec: offset, sourceTimestampCount: 2 } : { freshnessMode: "unverified" }),
    });
    expect(result.metadata?.sourceTimestamp).toBe(dated ? statusNow : undefined);
    expect(result.warnings?.some((w) => w.code === "source-timestamp-spread") ?? false).toBe(offset === 3700);
  });

  it.each([true, false])("withholds freshness for undated material rows (all missing: %s)", (all) => {
    const result = adaptEthenaCollateral({
      totalBackingAssetsInUsd: 100,
      collateral: [
        { asset: "ETH", timestamp: all ? 0 : 1_000, usdAmount: 1 },
        { asset: "BTC", timestamp: NaN, usdAmount: 99 },
        { asset: "Liquid Cash", timestamp: all ? 1_000 : NaN, usdAmount: 0 },
      ],
    });
    expect(result.metadata).toMatchObject({
      freshnessMode: "unverified",
      details: {
        freshnessSource: "issuer-api",
        freshnessReason: expect.stringContaining(`omitted source timestamps for ${all ? 2 : 1} of 2 material rows`),
      },
    });
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
    expect(result.metadata?.lastUpdatedAt).toBe(all ? undefined : 1_000);
    expectWarning(result, "source-timestamp-coverage", "degraded");
    expect(result.warnings?.some((warning) => warning.code === "source-timestamp-spread")).toBe(false);
  });

  it("rejects a zero-material composition rather than publishing a synthetic clock", () => {
    for (const collateral of [
      [],
      [{ asset: "ETH", exchange: "Binance", timestamp: 1_000, usdAmount: 0 }],
    ]) {
      expect(() => adaptEthenaCollateral({
        totalBackingAssetsInUsd: 100,
        collateral,
      })).toThrow(Error);
    }
  });

});

describe("fetchEthenaReserves backing total reconciliation", () => {
  const POSITIONS_URL = "https://app.ethena.fi/api/positions/current/collateral";
  const STATUS_URL = "https://app.ethena.fi/api/collateralization/status";
  function cashBook(amount = 100) {
    return { totalBackingAssetsInUsd: amount, collateral: [{ asset: "Liquid Cash", timestamp: statusNow, usdAmount: amount }] };
  }

  const minter = "ethereum:0xe3490297a08d6fc8da46edb7b6142e4f461b62d3";
  function runStatus(timestamp: unknown, totalBackingAssetsInUsd = 100, positions: unknown = cashBook(), token: bigint | null = null) {
    return runAdapterFn(fetchEthenaReserves, "ethena", "usde-ethena", {
      network: {
        json: { [POSITIONS_URL]: positions, [STATUS_URL]: { timestamp, totalBackingAssetsInUsd } },
        rpc: {
          "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48:0x70a08231": null,
          "ethereum:0xdac17f958d2ee523a2206206994597c13d831ec7:0x70a08231": null,
          [`${minter}:0x0fd761e0`]: token,
          [`${minter}:0xa7c1abe0`]: null,
          [`${minter}:0xfe136c4e`]: null,
        },
      },
      nowSec: statusNow,
    });
  }

  it("blocks a foreign USDe token", async () => {
    expect((await runStatus(statusTime, 100, cashBook(), 1n)).result.redemptionHoldBlocked).toBe(true);
  });

  it.each([0, 600, -DASHBOARD_SOURCE_MAX_AGE_SEC])("accepts a corroborating status at %ss", async (offset) => {
    const timestamp = offset === 0 ? statusTime : new Date((statusNow + offset) * 1000).toISOString();
    const run = await runStatus(timestamp, 105);
    const { result, network } = run;
    expect(result.metadata).toMatchObject({
      totalBackingAssetsInUsd: 100,
      details: { backingTotalReconciliation: "reconciled", issuerStatusTotalBackingAssetsInUsd: 105, issuerStatusTimestamp: timestamp },
    });
    expect(result.warnings).toBeUndefined();
    expect(evaluateAdapterSnapshotAdmission(run, statusNow).eligible).toBe(true);
    expect(network.requests.some((request) => request.url.includes("/api/collateralization/status"))).toBe(true);
  });

  it.each([undefined, null, "", "bad", "2026-11-01T20:59:58",
    new Date((statusNow + 601) * 1000).toISOString(),
    new Date((statusNow - DASHBOARD_SOURCE_MAX_AGE_SEC - 1) * 1000).toISOString(),
  ])("withholds a matching total without an admissible status clock (%s)", async (timestamp) => {
    const run = await runStatus(timestamp);
    const { result } = run;
    expect(evaluateAdapterSnapshotAdmission(run, statusNow).eligible).toBe(false);
    expect(result.metadata).not.toHaveProperty("totalBackingAssetsInUsd");
    expect(result.metadata?.details?.backingTotalReconciliation).toBe("unavailable");
    expectWarning(result, "source-total-reconciliation-unavailable", "degraded");
    if (timestamp == null) {
      expectAdapterWarning(result, "source-total-reconciliation-fetch-failed");
    }
  });

  it("degrades and withholds the total when the second issuer surface disagrees", async () => {
    const { result } = await runStatus(statusTime, 5_275_300_000, cashBook(4_794_038_442.46));
    expect(result.metadata).not.toHaveProperty("totalBackingAssetsInUsd");
    expect(result.metadata).toMatchObject({
      computedTotalBackingAssetsInUsd: 4_794_038_442.46,
      details: { backingTotalReconciliation: "mismatch", issuerStatusTotalBackingAssetsInUsd: 5_275_300_000 },
    });
    expectWarning(result, "source-total-reconciliation-mismatch", "degraded");
  });

  it("retains composition and emits source-timestamp-coverage when a row omits timestamp and exchange", async () => {
    const { result } = await runStatus(statusTime, 100, { ...cashBook(), collateral: [{ asset: "Liquid Cash", usdAmount: 100 }] });
    expect(result.slices.length).toBeGreaterThan(0);
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expectWarning(result, "source-timestamp-coverage", "degraded");
  });
});

// Fixtures mirror the mainnet reads observed on 2026-08-12:
// usde() = 0x4c9e...68b3, globalMaxRedeemPerBlock = 10,000,000e18, both stables
// active with tokenType STABLE, USDT 21,573,293.566432 and USDC 30,653,831.67358.
const USDE_ADDRESS = "0x4c9edd5852cd905f086c759e8383e09bff1e68b3";
const MAX_MINT_PER_BLOCK = 200_000_000n * 10n ** 18n;
const MAX_REDEEM_PER_BLOCK = 10_000_000n * 10n ** 18n;
const USDT_BALANCE_RAW = 21_573_293_566_432n;
const USDC_BALANCE_RAW = 30_653_831_673_580n;

function word(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

function addressWord(address: string): string {
  return address.replace(/^0x/, "").toLowerCase().padStart(64, "0");
}

function tokenConfigWords(
  options: { tokenType?: bigint; isActive?: boolean; maxRedeemPerBlock?: bigint } = {},
): string {
  return `0x${word(options.tokenType ?? 0n)}${word(options.isActive === false ? 0n : 1n)}${word(MAX_MINT_PER_BLOCK)}${word(options.maxRedeemPerBlock ?? MAX_REDEEM_PER_BLOCK)}`;
}

function mintRedeemReads(overrides: Partial<EthenaMintRedeemReads> = {}): EthenaMintRedeemReads {
  return {
    usde: `0x${addressWord(USDE_ADDRESS)}`,
    globalConfig: `0x${word(MAX_MINT_PER_BLOCK)}${word(MAX_REDEEM_PER_BLOCK)}`,
    "tokenConfig:USDT": tokenConfigWords(),
    "tokenConfig:USDC": tokenConfigWords(),
    "balanceOf:USDT": `0x${word(USDT_BALANCE_RAW)}`,
    "balanceOf:USDC": `0x${word(USDC_BALANCE_RAW)}`,
    ...overrides,
  };
}

function redemption(overrides?: Partial<EthenaMintRedeemReads>) {
  return buildEthenaRedemptionTelemetry(mintRedeemReads(overrides));
}

describe("buildEthenaRedemptionTelemetry", () => {
  it("sums the mint/redeem contract's active stablecoin balances as direct capacity", () => {
    const telemetry = redemption();

    expect(telemetry).not.toBeNull();
    expect(telemetry?.capacityUsd).toBeCloseTo(52_227_125.240012, 5);
    expect(telemetry).toMatchObject({
      capacityKind: "live-direct",
      freshnessKind: "same-run-onchain",
      routeStatus: "open",
      routeStatusSource: "onchain",
      holderEligibility: "whitelisted-primary",
      mintRedeemContract: "0xe3490297a08d6fc8da46edb7b6142e4f461b62d3",
      globalMaxRedeemPerBlockUsde: 10_000_000,
    });
    expect(telemetry?.sourceUrls).toHaveLength(2);
  });

  it("passes adapter output validation with the ethena adapter definition", () => {
    const result = adaptEthenaCollateral(binanceBook(["Liquid Cash", 100]));
    const validation = validateAdapterOutput(
      {
        ...result,
        metadata: { ...result.metadata, redemption: redemption()! },
      },
      { adapter: adapterDefinition("ethena"), now: 1 },
    );

    expect(validation.valid).toBe(true);
    expect(validation.warnings.some((warning) => warning.code.startsWith("redemption-capacity-kind"))).toBe(false);
  });

  it("emits no telemetry when a single read fails", () => {
    expect(redemption({ "balanceOf:USDC": null })).toBeNull();
    expect(redemption({ "tokenConfig:USDT": null })).toBeNull();
    expect(redemption({ globalConfig: null })).toBeNull();
  });

  it("emits no telemetry when the contract is not the tracked USDe minter", () => {
    expect(
      redemption({ usde: `0x${addressWord("0x1111111111111111111111111111111111111111")}` }),
    ).toBeNull();
    expect(redemption({ usde: null })).toBeNull();
  });

  it("emits no telemetry when collateral is not a STABLE token type", () => {
    expect(
      redemption({ "tokenConfig:USDC": tokenConfigWords({ tokenType: 1n }) }),
    ).toBeNull();
  });

  it("reports zero capacity as a degraded route rather than dropping telemetry", () => {
    const telemetry = redemption({ "balanceOf:USDT": `0x${word(0n)}`, "balanceOf:USDC": `0x${word(0n)}` });

    expect(telemetry).toMatchObject({ capacityUsd: 0, routeStatus: "degraded" });
  });

  it("excludes an inactive collateral asset and degrades the route", () => {
    const telemetry = redemption({ "tokenConfig:USDT": tokenConfigWords({ isActive: false }) });

    expect(telemetry?.capacityUsd).toBeCloseTo(30_653_831.67358, 5);
    expect(telemetry?.routeStatus).toBe("degraded");
    expect(telemetry?.routeStatusReason).toContain("USDT");
  });

  it("pauses the route when the gatekeeper zeroes the global redeem cap", () => {
    const telemetry = redemption({ globalConfig: `0x${word(0n)}${word(0n)}` });

    expect(telemetry).toMatchObject({ capacityUsd: 0, routeStatus: "paused" });
    expect(telemetry?.routeStatusReason).toContain("globalMaxRedeemPerBlock");
  });
});

type DashboardChain = NonNullable<Parameters<typeof adaptDashboard>[0]["chains"]>[number];
type DashboardCollateral = Required<NonNullable<DashboardChain["collaterals"]>[number]>;

const BSC_USDC = "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d";
const BSC_USDT = "0x55d398326f99059fF775485246999027B3197955";
const BSC_FDUSD = "0xc5f0f7b66764F6ec8C8Dff7BA683102295E16409";

function strategy(borrow: string, staking: string, leverage: string, health: string, amountUsd: string) {
  return [{
    tokens: { deposit: "USDC", borrow: [borrow], staking: [staking] },
    leverage: { value: leverage }, healthFactor: { value: health }, currentBorrows: { amountUsd },
  }];
}

function payload() {
  return {
    success: true,
    lastUpdated: "2026-08-09T21:22:45Z",
    chains: [
      {
        chainId: 1,
        chainName: "Ethereum",
        tvlUsd: 4_365_346.2765,
        metrics: { totalSupplyUsd: 4_364_617.4648 },
        collaterals: [
          { symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", tvlAmountUsd: 2_907_689.4549 },
          { symbol: "USDT", address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", tvlAmountUsd: 1_457_656.8216 },
        ],
        strategies: strategy("WETH", "wstETH", "1.042x", "31.53", "$182,382.74"),
      },
      {
        chainId: 146,
        chainName: "Sonic",
        tvlUsd: 321_465.6334,
        metrics: { totalSupplyUsd: 320_760.7063 },
        collaterals: [
          { symbol: "USDC", address: "0x29219dd400f2Bf60E5a23d13Be72B486D4038894", tvlAmountUsd: 313_539.0625 },
          { symbol: "USSD", address: "0x000000000eCcFf26B795F73fb0A70d48da657fEf", tvlAmountUsd: 7_926.5709 },
        ],
        strategies: strategy("wS", "stS", "1.568x", "4.33", "$178,112.49"),
      },
      // BNB Smart Chain went live on 2026-09-24, renamed from "Binance Smart
      // Chain" in the same payload change, carrying a ~$94 pilot (production
      // snapshot 2026-09-25T20:10Z). FDUSD is a reviewed slot at zero capital.
      {
        chainId: 56,
        chainName: "BNB Smart Chain",
        tvlUsd: 94.22842593601962,
        metrics: { totalSupplyUsd: 94.222301 },
        collaterals: [
          { symbol: "USDC", address: BSC_USDC, tvlAmountUsd: 44.04782812867962 },
          { symbol: "USDT", address: BSC_USDT, tvlAmountUsd: 50.18059780734 },
          { symbol: "FDUSD", address: BSC_FDUSD, tvlAmountUsd: 0 },
        ],
        strategies: strategy("WBNB", "asBNB", "1.082x", "6.55", "$7.75"),
      },
    ],
  };
}

describe("adaptFlyingTulipFtUsd", () => {
  type Chain = ReturnType<typeof payload>["chains"][number];

  function replaceChain(chainId: number, replace: (chain: Chain) => DashboardChain) {
    const source = payload();
    return { ...source, chains: source.chains.map((chain) => chain.chainId === chainId ? replace(chain) : chain) };
  }

  function inactiveChain({ chainId, chainName }: Chain) {
    return { chainId, chainName, tvlUsd: 0, metrics: { totalSupplyUsd: 0 } };
  }

  function withPolygon(tvlUsd: number, totalSupplyUsd: number) {
    const source = payload();
    return { ...source, chains: [...source.chains, { chainId: 137, chainName: "Polygon", tvlUsd, metrics: { totalSupplyUsd } }] };
  }

  it("aggregates collateral across all three active chains and preserves issuer diagnostics", () => {
    const result = adaptDashboard(payload());
    expect(result.warnings).toEqual([]);
    const total = 4_686_906.138325936;
    expect(result.slices.find((slice) => slice.coinId === "usdc-circle")?.pct)
      .toBeCloseTo((2_907_689.4549 + 313_539.0625 + 44.04782812867962) / total * 100, 10);
    expect(result.slices.find((slice) => slice.coinId === "usdt-tether")?.pct)
      .toBeCloseTo((1_457_656.8216 + 50.18059780734) / total * 100, 10);
    expect(result.slices.find((slice) => slice.coinId === "ussd-sonic-labs")?.pct)
      .toBeCloseTo(7_926.5709 / total * 100, 10);
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: 1786310565,
      totalReserveUsd: expect.closeTo(4_686_906.1383, 4),
      supplyUsd: expect.closeTo(4_685_472.3934, 4),
      unknownExposurePct: 0,
      details: {
        assurance: "first-party index of publicly verifiable on-chain reserve state",
        strategies: [
          expect.objectContaining({ chainName: "Ethereum", borrow: "WETH", stake: "wstETH", leverage: 1.042 }),
          expect.objectContaining({ chainName: "Sonic", borrow: "wS", stake: "stS", leverage: 1.568 }),
          expect.objectContaining({ chainName: "BNB Smart Chain", borrow: "WBNB", stake: "asBNB", leverage: 1.082 }),
        ],
      },
    });
    const adapter = adapterDefinition("flying-tulip-ftusd");
    expectValidAdapterOutput("flying-tulip-ftusd", result, { now: 1786311000 });
    expect(adapter?.evidenceClass).toBe("weak-live-probe");
  });

  it("maps the FDUSD collateral once BNB Smart Chain carries FDUSD capital", () => {
    const three = payload();
    const bnb = three.chains[2];
    bnb.tvlUsd = 100_000;
    bnb.metrics.totalSupplyUsd = 95_000;
    bnb.collaterals[0].tvlAmountUsd = 40_000;
    bnb.collaterals[1].tvlAmountUsd = 40_000;
    bnb.collaterals[2].tvlAmountUsd = 20_000;

    const result = adaptDashboard(three);
    expect(result.warnings).toEqual([]);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(4_786_811.9099, 4);
    expect(result.metadata?.supplyUsd).toBeCloseTo(4_780_378.1711, 4);
    expect(result.slices).toHaveLength(4);
    expect(result.slices).toContainEqual(
      expect.objectContaining({
        name: "FDUSD strategy wrapper (BNB Smart Chain)",
        coinId: "fdusd-first-digital",
        risk: "medium",
        depType: "collateral",
      }),
    );
    // USDC and USDT from BNB Smart Chain aggregate into the cross-chain symbol slices.
    expect(result.slices.find((s) => s.coinId === "usdc-circle")?.pct)
      .toBeCloseTo((2_907_689.4549 + 313_539.0625 + 40_000) / 4_786_811.9099 * 100, 8);
    expect(result.slices.find((s) => s.coinId === "fdusd-first-digital")?.pct)
      .toBeCloseTo(20_000 / 4_786_811.9099 * 100, 8);
    expect(result.metadata?.details).toMatchObject({
      strategies: [
        expect.objectContaining({ chainName: "Ethereum" }),
        expect.objectContaining({ chainName: "Sonic" }),
        expect.objectContaining({ chainName: "BNB Smart Chain" }),
      ],
    });
  });

  it.each([1, 146, 56])("fails when reviewed chain %s is missing from the payload", (chainId) => {
    const missing = payload();
    missing.chains = missing.chains.filter((chain) => chain.chainId !== chainId);
    expect(() => adaptDashboard(missing)).toThrow();
  });

  describe.each([1, 146, 56])("reviewed chain %s census", (chainId) => {
    it.each([
      [false, false], [true, true], [false, true], [true, false],
    ])("rejects duplicates with inactive states %s / %s in either order", (firstInactive, secondInactive) => {
      const source = payload();
      const reviewed = source.chains.find((chain) => chain.chainId === chainId)!;
      const first = firstInactive ? inactiveChain(reviewed) : reviewed;
      const second = secondInactive ? inactiveChain(reviewed) : { ...reviewed };
      const otherChains = source.chains.filter((chain) => chain.chainId !== chainId);
      for (const duplicates of [[first, second], [second, first]]) {
        expect(() => adaptDashboard({
          ...source, chains: [...otherChains, ...duplicates],
        })).toThrow(/duplicate chain ID/);
      }
    });

    it.each([false, true])("allows a genuinely zero reviewed placeholder with collateral rows=%s", (withRows) => {
      const source = payload();
      const reviewed = source.chains.find((chain) => chain.chainId === chainId)!;
      const baseline = adaptDashboard(source);
      const result = adaptDashboard(replaceChain(chainId, (chain) => ({
        ...inactiveChain(chain),
        collaterals: withRows ? chain.collaterals.map((row) => ({ ...row, tvlAmountUsd: 0 })) : [],
      })));
      expect(result.warnings).toEqual([]);
      expect(result.metadata?.totalReserveUsd)
        .toBeCloseTo(baseline.metadata!.totalReserveUsd! - reviewed.tvlUsd, 8);
      expect(result.metadata?.supplyUsd)
        .toBeCloseTo(baseline.metadata!.supplyUsd! - reviewed.metrics.totalSupplyUsd, 8);
    });

    it("rejects positive collateral hidden behind zero headline metrics", () => {
      expect(() => adaptDashboard(replaceChain(chainId, (chain) => ({
        ...chain, tvlUsd: 0, metrics: { totalSupplyUsd: 0 },
      })))).toThrow();
    });

    it.each<DashboardChain>([
      { tvlUsd: 0 },
      { metrics: { totalSupplyUsd: 0 } },
      { tvlUsd: 0, metrics: { totalSupplyUsd: 0 }, collaterals: [{}] },
    ])("rejects unavailable reviewed placeholder quantities: %j", (placeholder) => {
      expect(() => adaptDashboard(replaceChain(chainId, ({ chainName }) => ({
        ...placeholder, chainId, chainName,
      })))).toThrow();
    });
  });

  it("produces the same measured result regardless of reviewed chain order", () => {
    const source = payload();
    expect(adaptDashboard({ ...source, chains: [...source.chains].reverse() }))
      .toEqual(adaptDashboard(source));
  });

  it.each([1, 146, 56])("does not join an undefined identity to reviewed chain %s", (chainId) => {
    expect(() => adaptDashboard(replaceChain(chainId, (chain) => ({ ...chain, chainId: undefined })))).toThrow();
  });

  it("rejects duplicate unreviewed defined identities before dropping inactive rows", () => {
    const source = payload();
    const placeholder = { chainId: 137, tvlUsd: 0, metrics: { totalSupplyUsd: 0 } };
    expect(() => adaptDashboard({
      ...source, chains: [...source.chains, placeholder, { ...placeholder }],
    })).toThrow(/duplicate chain ID/);
  });

  it("fails closed when a reviewed collateral address changes", () => {
    const changed = payload();
    changed.chains[1].collaterals[1].address = "0x0000000000000000000000000000000000000001";
    expect(() => adaptDashboard(changed)).toThrow("Sonic USSD address changed or disappeared");
  });

  it.each([
    ["a live borrow/stake", 0, "Ethereum"],
    ["the BNB Smart Chain carry", 2, "BNB Smart Chain"],
  ] as const)("fails closed when %s leg disappears", (_label, index, chain) => {
    const changed = payload();
    changed.chains[index].strategies = [];
    expect(() => adaptDashboard(changed)).toThrow(`${chain} borrow/stake strategy disappeared`);
  });

  it("fails closed when a reviewed collateral publishes a negative amount", () => {
    const changed = payload();
    changed.chains[2].collaterals[2].tvlAmountUsd = -1;
    expect(() => adaptDashboard(changed)).toThrow(/FDUSD tvlAmountUsd/);
  });

  it("ignores an inactive zero-TVL, zero-supply chain placeholder outside the reviewed set", () => {
    const baseline = adaptDashboard(payload());
    expect(baseline.metadata?.totalReserveUsd).toBeCloseTo(4_686_906.1383, 4);
    const result = adaptDashboard(withPolygon(0, 0));
    expect(result.warnings).toEqual([]);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: baseline.metadata?.totalReserveUsd,
      supplyUsd: 4_685_472.393401,
    });
  });

  it("withholds the whole book when an active chain outside the reviewed set appears", () => {
    expect(() => adaptDashboard(withPolygon(900, 900))).toThrow(/unexpected-chain/);
  });

  it.each<DashboardChain>([
    { chainId: 137, tvlUsd: 0 },
    { chainId: 137, metrics: { totalSupplyUsd: 0 } },
    { chainId: 137, tvlUsd: 0, metrics: { totalSupplyUsd: 0 }, collaterals: [{ tvlAmountUsd: 1 }] },
    { chainId: 137, tvlUsd: 0, metrics: { totalSupplyUsd: 0 }, collaterals: [{}] },
    { tvlUsd: 1, metrics: { totalSupplyUsd: 1 } },
  ])("does not call unavailable or contradictory unreviewed quantities inactive: %j", (chain) => {
    const source = payload();
    expect(() => adaptDashboard({ ...source, chains: [...source.chains, chain] }))
      .toThrow(/unexpected-chain/);
  });

  it("cannot publish a reviewed-only ratio of one for a 1000/1900 whole-book scope", () => {
    const source = payload();
    const ethereum = {
      ...source.chains[0], tvlUsd: 1_000, metrics: { totalSupplyUsd: 1_000 },
      collaterals: [ { ...source.chains[0].collaterals[0], tvlAmountUsd: 1_000 } ],
    };
    const inactive = source.chains.slice(1).map(inactiveChain);
    const reviewed = { ...source, chains: [ethereum, ...inactive] };
    expect(adaptDashboard(reviewed).metadata?.collateralizationRatio).toBe(1);
    expect(() => adaptDashboard({
      ...reviewed,
      chains: [...reviewed.chains, {
        chainId: 137, chainName: "Polygon", tvlUsd: 0, metrics: { totalSupplyUsd: 900 },
      }],
    })).toThrow(/unexpected-chain/);
  });

  it("preserves the complete book with an explicitly zero unreviewed collateral placeholder", () => {
    const source = payload();
    expect(adaptDashboard({
      ...source,
      chains: [...source.chains, {
        chainId: 137, tvlUsd: 0, metrics: { totalSupplyUsd: 0 },
        collaterals: [{ tvlAmountUsd: 0 }],
      }],
    })).toEqual(adaptDashboard(source));
  });

  it("replays the current dashboard with new reviewed tokens and omitted zero FDUSD", () => {
    const result = adaptDashboard(dashboardCapture);
    expectValidAdapterOutput("flying-tulip-ftusd", result, {
      now: Date.parse(dashboardCapture.lastUpdated) / 1000,
    });
    expect(result.warnings).toEqual([]);
    expect(result.metadata?.unknownExposurePct).toBe(0);
    const total = dashboardCapture.chains.reduce((sum, chain) => sum + chain.tvlUsd, 0);
    for (const [symbol, coinId] of [
      ["USDC", "usdc-circle"], ["USDT", "usdt-tether"],
      ["USSD", "ussd-sonic-labs"], ["USDe", "usde-ethena"],
    ]) {
      const value = dashboardCapture.chains.flatMap<DashboardCollateral>((chain) => chain.collaterals)
        .filter((row) => row.symbol === symbol).reduce((sum, row) => sum + row.tvlAmountUsd, 0);
      expect(result.slices.find((slice) => slice.coinId === coinId)).toMatchObject({
        sourceKey: `flying-tulip-ftusd:collateral:${symbol.toLowerCase()}`,
        depType: "collateral",
        pct: expect.closeTo(value / total * 100, 10),
      });
    }
    expect(result.slices.some((slice) => ["crvusd-curve", "usdg-paxos", "fdusd-first-digital"].includes(slice.coinId ?? ""))).toBe(false);
  });

  it("ignores new zero-capital rows without requiring the old zero slots", () => {
    const changed = payload();
    changed.chains[2].collaterals = changed.chains[2].collaterals.filter((row) => row.symbol !== "FDUSD");
    changed.chains[0].collaterals.push({
      symbol: "NEW", address: "0x0000000000000000000000000000000000000001", tvlAmountUsd: 0,
    });
    expect(adaptDashboard(changed).slices).toEqual(adaptDashboard(payload()).slices);
  });

  it("retains unknown positive collateral in the denominator without a dependency link", () => {
    const changed = payload();
    changed.chains[0].collaterals.push({
      symbol: "NEW", address: "0x0000000000000000000000000000000000000001", tvlAmountUsd: 1_000,
    });
    changed.chains[0].tvlUsd += 1_000;
    const result = adaptDashboard(changed);
    const unknown = result.slices.find((slice) => slice.sourceKey?.includes(":unreviewed:"));
    expect(unknown?.coinId).toBeUndefined();
    expect(unknown?.depType).toBeUndefined();
    expect(unknown?.risk).toBe("high");
    expect(unknown?.pct).toBeCloseTo(1_000 / 4_687_906.138325936 * 100, 10);
    expect(result.metadata?.unknownExposurePct).toBe(unknown?.pct);
    expectWarning(result, "flying-tulip-ftusd-unreviewed-collateral", "info");
  });

  it.each([
    ["crvUSD", "crvusd-curve"],
    ["USDG", "usdg-paxos"],
  ])("links reviewed %s capital even when its positive share is below six-decimal rounding", (symbol, coinId) => {
    const changed = structuredClone(dashboardCapture);
    const row = changed.chains[0].collaterals.find((collateral) => collateral.symbol === symbol)!;
    row.tvlAmountUsd = 0.000001;
    changed.chains[0].tvlUsd += row.tvlAmountUsd;
    const result = adaptDashboard(changed);
    const slice = result.slices.find((candidate) => candidate.coinId === coinId);
    expect(slice).toMatchObject({
      sourceKey: `flying-tulip-ftusd:collateral:${symbol.toLowerCase()}`,
      depType: "collateral",
    });
    expect(slice?.pct).toBeGreaterThan(0);
    expect(slice?.pct).toBeLessThan(0.000001);
    expect(result.metadata?.unknownExposurePct).toBe(0);
  });

  it("rejects duplicate collateral rows rather than counting the same claim twice", () => {
    const changed = payload();
    changed.chains[0].collaterals.push({ ...changed.chains[0].collaterals[0] });
    expect(() => adaptDashboard(changed)).toThrow("duplicate collateral address");
  });
});

describe("flying-tulip-ftusd fetch boundary", () => {
  it("fetches the configured dashboard through the shared network harness", async () => {
    const endpoint = "https://api.flyingtulip.com/status/ftusd/dashboard?days=30&include_series=false&include_events=false";
    const { result, network } = await runAdapterFn(fetchFlyingTulipFtUsdReserves, "flying-tulip-ftusd", "ftusd-flying-tulip", {
      network: { json: { [endpoint]: payload() } },
      nowSec: 1_786_311_000,
    });

    expect(network.requests.map((request) => request.url)).toEqual([endpoint]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: 1_786_310_565,
    });
    expect(result.slices).toContainEqual(expect.objectContaining({
      name: "USDC strategy wrappers (Ethereum, Sonic, and BNB Smart Chain)",
      coinId: "usdc-circle",
    }));
  });
});

const ENDPOINT = "https://whitelabel.ethena.fi/api/transparency";
const NOW_SEC = 1_788_912_032;


/** Live suiUSDe entry: `rows` merges USDe+USDC for display and must never
 *  enter custody accounting. The six-decimal wire ratio is reconciled. */
const SUIUSDE_ENTRY = {
  stablecoin: "suiUSDe",
  partnerName: "suiUSDe",
  totalBacking: 13119708.420237,
  totalSupply: 13096209.619346,
  collateralizationRatio: 1.001794,
  lastUpdated: 1788912026758,
  custodians: [
    { custodian: "Anchorage 2", network: "sui", address: "0x1620", asset: "USDC", amount: 449 },
    { custodian: "Anchorage 3", network: "sui", address: "0x4c8f", asset: "USDC", amount: 18208.262082 },
    { custodian: "Coinbase 1", network: "coinbase_prime", address: "78b14526", asset: "USDC", amount: 2901.362187 },
    { custodian: "Coinbase 2", network: "ethereum", address: "0x79f876", asset: "USDe", amount: 11865522.860536 },
    { custodian: "Coinbase 2", network: "ethereum", address: "0x79f876", asset: "USDC", amount: 1005464.50009 },
    { custodian: "Mint/Redeem", network: "sui", address: "0xffcc05", asset: "USDC", amount: 227162.434342 },
  ],
  rows: [
    { custodian: "Coinbase 2", entries: [{ asset: "USDe/USDC", amount: 12870987.360625999 }] },
    { custodian: "Anchorage 2", entries: [{ asset: "USDC", amount: 449 }] },
  ],
};

const JUPUSD_ENTRY = {
  stablecoin: "jupUSD",
  partnerName: "Jupiter",
  totalBacking: 1,
  totalSupply: 1,
  lastUpdated: 1788912031824,
  custodians: [{ custodian: "Anchorage 1", network: "solana", asset: "USDC", amount: 1 }],
};

const SUIUSDE_PAYLOAD: EthenaWhitelabelPayload = {
  data: [SUIUSDE_ENTRY, JUPUSD_ENTRY],
};

const TOTAL_RESERVE_USD = 11865522.860536 + (449 + 18208.262082 + 1005464.50009 + 227162.434342) + 2901.362187;
const SUPPLY_USD = 13096209.619346;


describe("adaptEthenaWhitelabel", () => {
  function suiSlices() {
    return [
      { sourceKey: "ethena-whitelabel:usde", name: "USDe (Ethena synthetic dollar)", pct: expect.closeTo(90.4404463984731, 8), risk: "high", coinId: "usde-ethena", depType: "collateral" },
      { sourceKey: "ethena-whitelabel:usdc", name: "USDC cash-equivalent reserves", pct: expect.closeTo(9.537439068990915, 8), risk: "low", coinId: "usdc-circle", depType: "collateral" },
      { sourceKey: "ethena-whitelabel:off-chain", name: "Coinbase Prime custody (off-chain)", pct: expect.closeTo(0.02211453253599621, 8), risk: "low" },
    ];
  }

  it("maps USDe/USDC custodian rows, keeps Coinbase Prime off-chain custody as an unlinked slice, and computes the honest ratio", () => {
    const result = adaptEthenaWhitelabel(SUIUSDE_PAYLOAD, "suiUSDe");

    expect(result.slices).toEqual(suiSlices());

    // The off-chain Coinbase Prime balance is never described as on-chain verified.
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "off-chain-custody", severity: "info", effect: "info" }),
    ]);
    expect(result.metadata).toMatchObject({
      sourceTimestamp: 1788912026,
      freshnessMode: "verified",
      supplyUsd: SUPPLY_USD,
      details: { lastUpdated: 1788912026758 },
    });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(TOTAL_RESERVE_USD, 3);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(TOTAL_RESERVE_USD / SUPPLY_USD, 9);
    expect(result.metadata?.unknownExposurePct).toBe(0);
  });

  it("is valid under validateAdapterOutput and the off-chain info warning does not degrade the snapshot", () => {
    const result = adaptEthenaWhitelabel(SUIUSDE_PAYLOAD, "suiUSDe");
    const report = expectValidAdapterOutput("ethena-whitelabel", result, { now: NOW_SEC });
    expect(report.warnings).toEqual([]);
  });

  it("sums `custodians`, never the duplicate `rows` projection, and aggregates repeated asset rows", () => {
    const extraRowsEntry = {
      ...SUIUSDE_ENTRY,
      rows: [
        { custodian: "Coinbase 2", entries: [{ asset: "USDe/USDC", amount: 99_000_000 }] },
        { custodian: "Fake", entries: [{ asset: "USDe", amount: 99_000_000 }] },
      ],
    };
    const withExtraRows: EthenaWhitelabelPayload = {
      data: [extraRowsEntry, JUPUSD_ENTRY],
    };

    const result = adaptEthenaWhitelabel(withExtraRows, "suiUSDe");

    // `rows` carries fabricated amounts that must not affect the composition.
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(TOTAL_RESERVE_USD, 3);
    // Multiple custodians holding USDC collapse into one slice, and Coinbase 2's
    // two asset rows are each attributed to their own asset.
    expect(result.slices).toEqual(suiSlices());
  });

  it.each(["ethereum", "coinbase_prime"])("degrades-warns and buckets an unmapped %s custodian asset once instead of failing closed", (network) => {
    const withUnknownAsset: EthenaWhitelabelPayload = {
      data: [
        {
          ...SUIUSDE_ENTRY,
          totalBacking: TOTAL_RESERVE_USD + 1_000_000,
          collateralizationRatio: (TOTAL_RESERVE_USD + 1_000_000) / SUPPLY_USD,
          custodians: [
            ...SUIUSDE_ENTRY.custodians,
            { custodian: "Test Custodian", network, address: "0xaaaa", asset: "DAI", amount: 1_000_000 },
          ],
        },
      ],
    };

    const result = adaptEthenaWhitelabel(withUnknownAsset, "suiUSDe");

    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "unknown-asset", severity: "warning", effect: "degraded" }),
      ]),
    );
    expect(result.slices).toContainEqual(
      expect.objectContaining({ name: "Unmapped suiUSDe backing assets", risk: "high" }),
    );
    expect(result.metadata?.unknownExposurePct).toBeCloseTo((1_000_000 / (TOTAL_RESERVE_USD + 1_000_000)) * 100, 3);
    // Custody never relabels the asset: the off-chain slice keeps only the reviewed USDC row.
    expect(result.slices.find((slice) => slice.sourceKey === "ethena-whitelabel:off-chain")?.pct)
      .toBeCloseTo((2901.362187 / (TOTAL_RESERVE_USD + 1_000_000)) * 100, 8);
  });

  it("throws when the payload has no entry for the requested stablecoin slug", () => {
    expect(() => adaptEthenaWhitelabel(SUIUSDE_PAYLOAD, "nonexistent")).toThrow("no entry for stablecoin nonexistent");
  });

  it("throws when the payload has no data[] or an unreadable lastUpdated", () => {
    expect(() => adaptEthenaWhitelabel({}, "suiUSDe")).toThrow("missing data[]");
    expect(() =>
      adaptEthenaWhitelabel({ data: [{ ...SUIUSDE_ENTRY, lastUpdated: "" }] }, "suiUSDe"),
    ).toThrow("unreadable lastUpdated");
  });
});

describe("fetchEthenaWhitelabelReserves", () => {
  function runWhitelabel(body: unknown) {
    return runAdapterFn(fetchEthenaWhitelabelReserves, "ethena-whitelabel", "suiusde-sui", {
      network: { json: { [ENDPOINT]: structuredClone(body) } },
      nowSec: NOW_SEC,
    });
  }

  function runSui(patch: Record<string, unknown>) {
    return runWhitelabel({ data: [{ ...SUIUSDE_ENTRY, ...patch }] });
  }

  it("fetches the configured endpoint, parses the stablecoin param, and adapts the selected entry", async () => {
    const { result } = await runWhitelabel(SUIUSDE_PAYLOAD);

    expect(result.slices[0]).toMatchObject({ name: "USDe (Ethena synthetic dollar)" });
    expectWarnings(result, ["off-chain-custody"]);
  });

  it.each([
    ["missing positive row", { custodians: SUIUSDE_ENTRY.custodians.slice(1) }],
    ["overstated rows", { totalBacking: TOTAL_RESERVE_USD - 100 }],
    ["understated rows", { totalBacking: TOTAL_RESERVE_USD + 100 }],
    ["null headline", { totalBacking: null }],
    ["missing headline", { totalBacking: undefined }],
    ["negative headline", { totalBacking: -1 }],
    ["malformed headline", { totalBacking: "bad" }],
    ["missing ratio", { collateralizationRatio: undefined }],
    ["null ratio", { collateralizationRatio: null }],
    ["negative ratio", { collateralizationRatio: -1 }],
    ["malformed ratio", { collateralizationRatio: "bad" }],
    ["contradictory ratio", { collateralizationRatio: 2 }],
    ["duplicate custody", {
      custodians: [...SUIUSDE_ENTRY.custodians, SUIUSDE_ENTRY.custodians[0]],
      totalBacking: TOTAL_RESERVE_USD + 449,
      collateralizationRatio: (TOTAL_RESERVE_USD + 449) / SUPPLY_USD,
    }],
    ...[null, undefined, "", "bad", -1].map((amount) => [
      `malformed custody amount ${String(amount)}`,
      { custodians: [{ ...SUIUSDE_ENTRY.custodians[0], amount }, ...SUIUSDE_ENTRY.custodians.slice(1)] },
    ] as const),
    ...["network", "address", "asset"].map((field) => [
      `missing custody ${field}`,
      { custodians: [{ ...SUIUSDE_ENTRY.custodians[0], [field]: "" }, ...SUIUSDE_ENTRY.custodians.slice(1)] },
    ] as const),
  ] as const)("rejects %s through the fetch boundary", async (_label, patch) => {
    await expect(runSui(patch)).rejects.toThrow();
  });

  it.each([0.00000049, -0.00000049, 0.00000051, -0.00000051])("enforces six-decimal wire ratio tolerance at %s", async (delta) => {
    const request = runSui({ collateralizationRatio: TOTAL_RESERVE_USD / SUPPLY_USD + delta });
    if (Math.abs(delta) > 0.0000005) {
      await expect(request).rejects.toThrow();
    } else {
      const { result } = await request;
      expect(result.metadata?.collateralizationRatio).toBeCloseTo(TOTAL_RESERVE_USD / SUPPLY_USD, 12);
      expectValidAdapterOutput("ethena-whitelabel", result, { now: NOW_SEC });
    }
  });

  it.each([0.001, -0.001, 0.009, -0.009])("accepts rounding-only backing delta %s without changing custody values", async (delta) => {
    const totalBacking = TOTAL_RESERVE_USD + delta;
    const { result } = await runSui({
      totalBacking,
      collateralizationRatio: Number((totalBacking / SUPPLY_USD).toFixed(6)),
    });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(TOTAL_RESERVE_USD, 6);
    expect(result.metadata?.details).toMatchObject({ sourceTotalBackingUsd: totalBacking });
    expectValidAdapterOutput("ethena-whitelabel", result, { now: NOW_SEC });
    expectWarnings(result, ["off-chain-custody"]);
  });

  it.each([0.011, -0.011])("rejects backing delta beyond rounding tolerance %s", async (delta) => {
    await expect(runSui({ totalBacking: TOTAL_RESERVE_USD + delta })).rejects.toThrow();
  });

  it("retains a reconciled undercollateralized mix with a degrading warning and observed zero row", async () => {
    const { result } = await runSui({
      totalSupply: TOTAL_RESERVE_USD * 2,
      collateralizationRatio: 0.5,
      custodians: [...SUIUSDE_ENTRY.custodians, {
        custodian: "Empty custody", network: "ethereum", address: "0xbbbb", asset: "USDC", amount: 0,
      }],
    });
    expect(result.metadata?.collateralizationRatio).toBe(0.5);
    expect(result.slices.find((slice) => slice.coinId === "usde-ethena")?.pct).toBeCloseTo(90.4404463984731, 8);
    expectWarning(result, "reserve-undercollateralized", "degraded");
    expectValidAdapterOutput("ethena-whitelabel", result, { now: NOW_SEC });
  });

  it("propagates an error when the endpoint request fails", async () => {
    await expect(runWhitelabel({ status: 500, json: {} })).rejects.toThrow();
  });
});

function expectMissing(value: unknown, ...fields: string[]) {
  for (const field of fields) expect(value).not.toHaveProperty(field);
}

function holding(name: string, amount: string | undefined, decimals = 6) {
  return { name, amount, decimals };
}

function unscaledUsdc() {
  return { name: "USDC", amount: "1000000000" };
}

function jupBook(totalSupply: string, ...holdings: NonNullable<Parameters<typeof adaptJupUsdData>[0]["holdings"]>) {
  return { totalSupply, holdings };
}

function singleUsdcBook() {
  return jupBook("1000000", holding("USDC", "1000000"));
}

describe("adaptJupUsdData", () => {
  const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

  function adaptHoldings(...args: Parameters<typeof jupBook>) {
    return adaptJupUsdData(jupBook(...args));
  }

  function usdcSlice(pct: number) {
    return { sourceKey: "jupusd:usdc", name: "USDC", pct, risk: "low", coinId: "usdc-circle", depType: "collateral" };
  }

  it.each([
    ["100000000000000", 1, false],
    ["120000000000000", 100 / 120, true],
  ] as const)("publishes only the program vault as capacity for supply %s", (totalSupply, ratio, shortfall) => {
    const result = adaptJupUsdData({
      totalSupply,
      holdings: [
        { name: "USDC", amount: "1000000000000", decimals: 6, type: "program", mint: USDC_MINT },
        { name: "USDC", amount: "9000000000000", decimals: 6, type: "anchorage", mint: USDC_MINT },
        { name: "USDtb", amount: "90000000000000", decimals: 6, type: "anchorage" },
      ],
    }, {
      oracle: { ripcord: false },
      freshness: { sourceTimestamp: 1_776_000_000 },
    });

    expect(result.slices).toEqual([
      expectedSlice("jupusd:usdtb", "USDtb", 90, "low", "usdtb-ethena", "collateral"),
      usdcSlice(10),
    ]);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 100_000_000,
      supplyUsd: Number(totalSupply) / 1_000_000,
      collateralizationRatio: ratio,
      unknownExposurePct: 0,
      redemption: {
        routeStatus: "open",
        routeStatusSource: "protocol-api",
        holderEligibility: "whitelisted-primary",
        capacityUsd: 1_000_000,
        capacityRatioOfSupply: 1_000_000 / (Number(totalSupply) / 1_000_000),
        capacityKind: "live-direct-bounded",
        freshnessKind: "verified-source-timestamp",
        sourceTimestamp: 1_776_000_000,
        outputAssetKeys: ["usdc-circle"],
      },
    });
    expect(result.warnings?.some((warning) =>
      warning.code === "reserve-undercollateralized" && warning.effect === "degraded") ?? false).toBe(shortfall);
  });

  it("marks route paused when the oracle reports ripcord mode", () => {
    const result = adaptJupUsdData(singleUsdcBook(), {
      oracle: { ripcord: true, ripcordDetails: "manual stop" },
    });

    expect(result.metadata?.redemption).toMatchObject({
      routeStatus: "paused",
      routeStatusReason: "manual stop",
    });
    // The book names no program vault, so capacity is unobserved, not zero.
    expectMissing(result.metadata?.redemption, "capacityUsd", "capacityKind");
    const vault = { name: "USDC", amount: "1000000", decimals: 6, type: "program", mint: USDC_MINT };
    expect(adaptJupUsdData({ totalSupply: "1000000", holdings: [vault] }, { oracle: { ripcord: true } })
      .metadata?.redemption).toMatchObject({ capacityUsd: 0, freshnessKind: "unverified" });
  });

  it("attributes no live source when the oracle is configured but unread or absent", () => {
    for (const options of [{ oracleUrl: "https://api.jupusd.money/api/oracle", oracle: null }, {}]) {
      const result = adaptJupUsdData(singleUsdcBook(), options);
      expect(result.metadata?.redemption).toMatchObject({
        routeStatus: "unknown",
        routeStatusSource: "static-config",
      });
      expect(result.metadata?.redemption).not.toHaveProperty("routeObserved");
    }
  });

  it("keeps unknown holdings explicit instead of defaulting them to medium risk", () => {
    const result = adaptHoldings("100000000", holding("USDC", "99000000"), holding("MYSTERY", "1000000"));

    expect(result.slices).toEqual([
      usdcSlice(99),
      expectedSlice("jupusd:unknown", "Unmapped JupUSD reserve holdings", 1, "high"),
    ]);
    expect(result.warnings?.[0]).toMatchObject({
      code: "unknown-holding",
      effect: "info",
    });
    expect(result.metadata).toMatchObject({
      unknownExposurePct: 1,
      unknownHoldingNames: ["MYSTERY"],
    });
  });

  it("degrades material unknown holdings", () => {
    const result = adaptHoldings("100000000", holding("USDC", "90000000"), holding("MYSTERY", "10000000"));

    expect(result.warnings?.[0]).toMatchObject({
      code: "unknown-holding",
      effect: "degraded",
    });
    expect(result.metadata?.unknownExposurePct).toBe(10);
  });

  it("converts large raw integer holdings through bounded decimal parsing", () => {
    const result = adaptHoldings("100000000000000000",
      holding("USDC", "100000000000000000000000123456", 18),
    );

    expect(result.metadata?.totalReserveUsd).toBe(100_000_000_000);
    expect(result.slices).toEqual([usdcSlice(100)]);
  });

  it.each([
    ["missing", undefined],
    ["negative", -1],
    ["fractional", 1.5],
    ["out of bounds", 1_000_000_000],
  ] as const)("withholds all replacement evidence when a holding decimal scale is %s", (_label, decimals) => {
    const result = adaptHoldings("1000000000",
      holding("USDtb", "1000000000"),
      { name: "USDC", amount: "1000000000", ...(decimals !== undefined ? { decimals } : {}) },
    );

    expectMissing(result.metadata, "totalReserveUsd", "collateralizationRatio", "unknownExposurePct", "supplyUsd", "redemption");
    expect(result.metadata?.details).toMatchObject({
      measuredHoldingsUsd: 1000, unavailableHoldingNames: ["1:USDC"],
    });
    expectWarning(result, "holdings-incomplete", "fatal");
    expect(result.slices).toEqual([]);
  });

  it.each([0, 6])("preserves an explicitly supplied %s decimal scale", (decimals) => {
    const result = adaptHoldings("1000000000", holding("USDC", decimals === 0 ? "1000" : "1000000000", decimals));

    expect(result.metadata).toMatchObject({
      totalReserveUsd: 1000,
      supplyUsd: 1000,
      collateralizationRatio: 1,
      unknownExposurePct: 0,
    });
    expect(result.warnings).toBeUndefined();
  });

  it("withholds a sole unscaled USDC holding instead of publishing its raw integer as USD", () => {
    const result = adaptHoldings("1000000000", unscaledUsdc());
    expect(result.slices).toEqual([]);
    expect(result.metadata?.details).toMatchObject({ measuredHoldingsUsd: 0, unavailableHoldingNames: ["0:USDC"] });
  });

  it("retains readable unknown holdings only as diagnostics when the whole book is incomplete", () => {
    const result = adaptHoldings("1000000000", unscaledUsdc(), holding("MYSTERY", "1000000000"));

    expectMissing(result.metadata, "unknownExposurePct", "totalReserveUsd");
    expect(result.slices).toEqual([]);
    expect(result.metadata).not.toHaveProperty("redemption");
    expect(result.metadata?.details).toMatchObject({
      measuredHoldingsUsd: 1000,
      measuredHoldings: [{ name: "Unmapped JupUSD reserve holdings", value: 1000, unknown: true }],
    });
    expectWarning(result, "holdings-incomplete", "fatal");
  });

  it("distinguishes measured zero holdings from unavailable amounts", () => {
    const result = adaptHoldings("1000000000", holding("USDC", "1000000000"), holding("USDtb", "0"));
    expect(result.metadata?.totalReserveUsd).toBe(1000);
    expect(result.slices).toEqual([usdcSlice(100)]);
    expect(result.warnings).toBeUndefined();
  });

  it.each([undefined, "-1", "bad"])("withholds unreadable holding amount %s", (amount) => {
    const result = adaptHoldings("1000000000", holding("USDC", "1000000000"), holding("USDtb", amount));
    expect(result.slices).toEqual([]);
    expect(result.metadata?.details).toMatchObject({ unavailableHoldingNames: ["1:USDtb"], measuredHoldingsUsd: 1000 });
    expect(result.metadata).not.toHaveProperty("redemption");
  });

  it("distinguishes an unavailable holdings census from an observed empty book", () => {
    const result = adaptJupUsdData({ totalSupply: "1000000000" });
    expectWarning(result, "holdings-incomplete", "fatal");
    expect(result.metadata?.details).toMatchObject({ unavailableHoldingNames: ["holdings"] });
    expect(() => adaptJupUsdData({ totalSupply: "1000000000", holdings: [] })).toThrow("zero reserve holdings");
  });

});

describe("fetchJupUsdReserves", () => {
  const baseUrl = "https://api.jupusd.money/api/data";
  const snapshotsUrl = "https://api.jupusd.money/api/snapshots";
  const oracleUrl = "https://api.jupusd.money/api/oracle";
  function makeConfig(): LiveReservesConfig {
    return {
      adapter: "jupusd",
      version: 2,
      semantics: "collateral-mix",
      inputs: { primary: { kind: "http-json", url: baseUrl } },
      params: { snapshotsUrl, oracleUrl },
    };
  }

  const jupCoin = () => makeAdapterCoin({ id: "jupusd", liveReservesConfig: makeConfig() });

  function network(
    options: {
      data?: unknown;
      snapshots?: unknown;
      oracle?: unknown;
    } = {},
  ) {
    return {
      json: {
        [baseUrl]: options.data ?? singleUsdcBook(),
        [snapshotsUrl]: options.snapshots ?? { snapshots: [{ timestamp: 1776000000 }] },
        [oracleUrl]: options.oracle ?? { ripcord: false },
      },
    };
  }

  function runJup(input: Parameters<typeof network>[0], options: { validate?: false; signal?: AbortSignal } = {}) {
    return runAdapterFn(fetchJupUsdReserves, "jupusd", jupCoin(), { network: network(input), nowSec: 1_776_003_600, ...options });
  }

  function expectOracleUnavailable(result: ReturnType<typeof adaptJupUsdData>) {
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "jupusd-oracle-unavailable",
        effect: "degraded",
      }),
    ]));
    expect(result.metadata?.redemption).toMatchObject({
      routeStatus: "unknown",
      routeStatusSource: "static-config",
    });
    expect(result.metadata?.redemption).not.toHaveProperty("routeObserved");
  }

  it("rejects replacement at the HTTP boundary for an unscaled holding", async () => {
    const { result, report } = await runJup({
      data: jupBook("1000000000", unscaledUsdc(), holding("USDtb", "1000000000")),
    }, { validate: false });

    expectMissing(result.metadata, "totalReserveUsd", "collateralizationRatio");
    expect(report.valid).toBe(false);
    expectWarning(result, "holdings-incomplete", "fatal");
    expect(result.slices).toEqual([]);
    expect(result.metadata).not.toHaveProperty("redemption");
  });

  it("marks route unknown and degrades when the configured oracle probe fails", async () => {
    const { result } = await runAdapterWithFakeTimers(() =>
      runJup({ oracle: { status: 502, body: "oracle unavailable" } }),
    );
    expectOracleUnavailable(result);
  });

  it.each([
    ["an empty object", {}],
    ["an error object", { error: "maintenance" }],
    ["a null ripcord", { ripcord: null }],
  ])("marks route unknown and degrades for %s oracle response", async (_label, oracle) => {
    const { result } = await runJup({ oracle });
    expectOracleUnavailable(result);
  });

  it.each([
    [false, "open"],
    [true, "paused"],
  ] as const)("publishes route status %s only from a boolean oracle response", async (ripcord, routeStatus) => {
    const { result } = await runJup({ oracle: { ripcord } });

    expect(result.warnings).toBeUndefined();
    expect(result.metadata?.redemption).toMatchObject({
      routeStatus,
      routeStatusSource: "protocol-api",
      sourceUrls: [oracleUrl],
    });
  });

  it.each([
    ["a fresh matching snapshot", {}, null],
    ["duplicate rows", { holdings: Array(2).fill({ name: "USDC", amount: "500000", decimals: 6 }) }, null],
    ["a substitution", { holdings: [{ ...singleUsdcBook().holdings[0], name: "USDtb" }] }, "diverges"],
    ["a different mint", { holdings: [{ ...singleUsdcBook().holdings[0], mint: "other" }] }, "diverges"],
    ["a rescaled row", { holdings: [{ name: "USDC", amount: "1000", decimals: 3 }] }, "diverges"],
    ["a stale snapshot", { timestamp: 1_775_000_000_000 }, "s old"],
    ["a divergent snapshot", { totalSupply: "1100000" }, "diverges"],
    ["a seconds-scale clock", { timestamp: 1_776_000_000 }, "milliseconds"],
    ["a failed snapshots fetch", { status: 502, body: "down" }, "unavailable"],
  ] as const)("dates the book only from %s", async (_label, patch, reason) => {
    const snapshots = "status" in patch ? patch : { snapshots: [{ timestamp: 1_776_000_000_000, ...singleUsdcBook(), ...patch }] };
    const { result } = await runAdapterWithFakeTimers(() => runJup({ snapshots }));
    expect(result.metadata).toMatchObject(reason
      ? { freshnessMode: "unverified", details: { freshnessSource: "jupusd-transparency-api", freshnessReason: expect.stringContaining(reason) } }
      : { freshnessMode: "verified", sourceTimestamp: 1_776_000_000, details: { freshnessSource: "jupusd-snapshot-parity" } });
    if (reason) expect(result.metadata).not.toHaveProperty("sourceTimestamp");
  });

  it("settles both auxiliary reads on a core failure", async () => {
    let cancelled = 0;
    const stall = ({ signal }: Request) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => { cancelled++; reject(signal.reason); });
    });
    installAdapterNetwork(network({ data: { status: 404 }, oracle: stall, snapshots: stall }));
    await expect(fetchJupUsdReserves(jupCoin(), makeConfig(), new AbortController().signal))
      .rejects.toThrow("transparency data fetch failed");
    expect(cancelled).toBe(2);
  });

  it("labels core transparency data fetch failures with the failing fetch", async () => {
    await expect(runAdapterWithFakeTimers(() => runJup({ data: { status: 500, body: "data unavailable" } })))
      .rejects.toThrow(/transparency data fetch failed/);
  });

  it("rethrows the original error untouched when the adapter attempt signal aborted", async () => {
    const abortError = new Error("adapter-timeout");
    const controller = new AbortController();
    controller.abort(abortError);

    await expect(runJup({ data: () => { throw abortError; } }, { signal: controller.signal })).rejects.toBe(abortError);
  });
});
