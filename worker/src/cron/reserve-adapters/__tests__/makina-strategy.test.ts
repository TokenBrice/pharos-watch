import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import { expectWarningEffect, runAdapter, type AdapterRpcValue } from "./reserve-adapter.test-support";
import {
  MAKINA_ASYNC_REDEEMER,
  MAKINA_MACHINE,
  MAKINA_USDC,
  makinaNetworkSpec,
  MAKINA_BEACON,
  MAKINA_BLOCK,
  MAKINA_DUSD,
  MAKINA_LOCKED_SHARES,
  MAKINA_REVIEWED_IMPLEMENTATION,
  MAKINA_REVIEWED_IMPLEMENTATION_CODE_HASH,
} from "./adapter-corpus.test-support";
import { encodeBalanceOfCallData } from "../../../lib/evm-selectors";
import { getReserveAdapter } from "../index";
import { adaptMakinaStrategyReserves, buildMakinaRedemptionMetadata } from "../makina-strategy";
import { validateAdapterOutput } from "../validate";
import { computeLiveReserveConfigFingerprint, LiveReservesConfigSchema } from "@shared/lib/live-reserve-adapters";
import { evaluateLiveReserveAdmission } from "../../../lib/live-reserves/store-snapshot-state";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const STRATEGY_FIXTURE = JSON.parse(readFileSync(join(FIXTURES_DIR, "makina-strategy.json"), "utf8"));
const ALLOCATIONS_FIXTURE = JSON.parse(readFileSync(join(FIXTURES_DIR, "makina-allocations.json"), "utf8"));
const OCTOBER_STRATEGY = JSON.parse(readFileSync(join(FIXTURES_DIR, "makina-strategy-oct7-2026.json"), "utf8"));
const OCTOBER_ALLOCATIONS = readGzipJsonFixture<unknown>(new URL("./fixtures/makina-allocations-oct7-2026.json.gz", import.meta.url));

const PARAMS = {
  allocationsUrl: "https://api.makina.finance/v1/strategies/0x6b006870C83b1Cd49E766Ac9209f8d68763Df721/allocations",
  machineAddress: "0x6b006870C83b1Cd49E766Ac9209f8d68763Df721",
  accountingTokenSymbol: "USDC",
  accountingTokenDecimals: 6,
  otherThresholdPct: 2,
  reconciliationTolerancePct: 0.5,
};
const REVIEWED_IMPLEMENTATION = "0x18a68a9ef93960c27894b5661b510980a6a93baf";
const ASYNC_REDEEMER = "0x1303c26cfe06bac5bfee29907f37919643def75c";
const REVIEWED_IMPLEMENTATION_CODE_HASH =
  "0x16650c691f2c846f529f23c1050d07ceb4919bfacae4f71e83b54f55837fb5e2";
const REDEMPTION_STATE = {
  whitelistEnabled: false,
  sanctionsCheckEnabled: true,
  minimumFinalizationDelaySec: 43_200,
  nextRequestId: 344,
  lastFinalizedRequestId: 342,
  pendingRequestCount: 1,
  lockedShares: 3_000,
  grossIdleCapacityUsd: 120.722783,
  queueDepthUsd: 3_104.889979,
  reservedUnclaimedUsdc: 0.003679,
  minimumRedeemShares: 1,
  capacityUsd: 0,
  blockNumber: 25_646_765,
  asyncRedeemerAddress: ASYNC_REDEEMER,
  implementationAddress: REVIEWED_IMPLEMENTATION,
  implementationRuntimeCodeHash: REVIEWED_IMPLEMENTATION_CODE_HASH,
};

describe("makina-strategy adapter", () => {
  it("rejects a future position even when another position is older", () => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    allocations.data.positions[0].updated_at = 4_000_000_000;
    expect(() => adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS)).toThrow(/future position/);
  });

  it("replays October's stale allocation clocks and contradictory issuer AUM against pinned Machine authority", () => {
    const result = adaptMakinaStrategyReserves(OCTOBER_STRATEGY, OCTOBER_ALLOCATIONS, PARAMS, {
      ...REDEMPTION_STATE,
      machineAccounting: {
        aumUsd: 1_903_917.124582, accountedAt: 1791278999,
        blockNumber: 26143016, blockTimestamp: Date.parse("2026-10-07T20:51:35Z") / 1000,
      },
    });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(1_904_022.538504, 6);
    expect(result.metadata?.details).toMatchObject({
      reconciliationKind: "allocation-net-value-equals-onchain-machine-aum",
      reconciliationAumUsd: 1_903_917.124582,
      oldestPositionUpdatedAt: 1791278963,
    });
    expect(result.metadata?.sourceTimestamp).toBe(1791278963);
    expectWarningEffect(result, "makina-api-aum-disagreement", "degraded");
    const report = validateAdapterOutput(result, {
      adapter: getReserveAdapter("makina-strategy") ?? undefined,
      now: Date.parse("2026-10-07T20:47:43Z") / 1000,
    });
    expectWarningEffect(report, "stale-source-data", "degraded");
  });

  it("groups gross asset buckets, reconciles financing separately, and preserves unlabelled exposure", () => {
    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, ALLOCATIONS_FIXTURE, PARAMS);

    expect(result.slices).toEqual([
      { sourceKey: "makina:protocol:morpho", name: "Morpho lending positions", pct: expect.closeTo((6850 / 11500) * 100, 8), risk: "medium" },
      { sourceKey: "makina:protocol:aave-v4", name: "Aave V4 positions", pct: expect.closeTo((2600 / 11500) * 100, 8), risk: "medium" },
      { sourceKey: "makina:protocol:re", name: "Re Protocol exposure", pct: expect.closeTo((1000 / 11500) * 100, 8), risk: "high" },
      {
        sourceKey: "makina:base-token:usdc",
        name: "Unallocated USDC balances",
        pct: expect.closeTo((700 / 11500) * 100, 8),
        risk: "low",
        coinId: "usdc-circle",
        depType: "collateral",
      },
      { sourceKey: "makina:unknown:unlabelled", name: "Unknown Makina exposure", pct: expect.closeTo((300 / 11500) * 100, 8), risk: "high" },
      { name: "Other identified Makina positions", pct: expect.closeTo((50 / 11500) * 100, 8), risk: "high" },
    ]);
    expect(result.metadata?.totalReserveUsd).toBe(11000);
    expect(result.metadata?.totalDebtUsd).toBe(500);
    expect(result.metadata?.totalAssetsUsd).toBe(11500);
    expect(result.metadata?.referenceNavUsd).toBe(1.035);
    expect(result.metadata?.currentAumUsd).toBe(11000);
    expect(result.metadata?.reportedAumUsd).toBe(11000);
    expect(result.metadata?.lastReportedAumUsd).toBe(11000);
    expect(result.metadata?.details?.reconciliationKind).toBe("allocation-net-value-equals-current-aum");
    expect(result.metadata?.details?.reconciliationAumUsd).toBe(11000);
    expect(result.metadata?.shareSupply).toBeCloseTo(9661835.74879227);
    expect(result.metadata?.unknownExposurePct).toBeCloseTo(300 / 11500 * 100);
    expect(result.metadata?.details?.chainTotalsUsd).toEqual({
      "1": 10700,
      "8453": 300,
    });
    expect(result.metadata?.details?.oldestPositionUpdatedAt).toBe(1785265103);
    expect(result.metadata?.details?.oldestMaterialPositionUpdatedAt).toBe(1785265103);
    expect(result.warnings?.map((warning) => warning.code)).toEqual(["makina-unknown-exposure"]);
  });

  it.each([
    { debts: [["aave-v4", 50]] as Array<[string, number]> },
    { debts: [["aave-v4", 30], ["compound", 20]] as Array<[string, number]> },
  ])("publishes gross composition for a solvent cross-protocol financed book $debts", ({ debts }) => {
    const strategy = structuredClone(STRATEGY_FIXTURE);
    strategy.data.aum = "70000000";
    strategy.data.lastReportedAum = "70000000";
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    allocations.data.base_tokens = [];
    allocations.data.positions = [
      { protocol: "morpho", value: "120000000", is_debt: false, updated_at: 1785310739 },
      ...debts.map(([protocol, value]) => ({
        protocol, value: String(Number(value) * 1e6), is_debt: true, updated_at: 1785310739,
      })),
    ];
    const result = adaptMakinaStrategyReserves(strategy, allocations, PARAMS);
    expect(result.slices).toEqual([
      expect.objectContaining({ sourceKey: "makina:protocol:morpho", pct: 100 }),
    ]);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 70, totalAssetsUsd: 120, totalLiabilitiesUsd: 50, totalDebtUsd: 50,
      details: {
        compositionScope: "gross-assets",
        compositionDenominatorUsd: 120,
        financingScope: "unallocated-protocol-debt",
        netAumUsd: 70,
        reconciliationAumUsd: 70,
      },
    });
    const financing = result.metadata!.details!.financingBuckets as Array<{ liabilityUsd: number }>;
    expect(financing).toHaveLength(debts.length);
    expect(financing.reduce((sum, bucket) => sum + bucket.liabilityUsd, 0)).toBe(50);
    expect(validateAdapterOutput(result, { adapter: getReserveAdapter("makina-strategy") ?? undefined }).valid).toBe(true);
  });

  it.each([undefined, null, "true", "false", 0, 1])(
    "rejects a positive position with is_debt=%s even inside the AUM tolerance",
    (isDebt) => {
      const strategy = structuredClone(STRATEGY_FIXTURE);
      strategy.data.aum = strategy.data.lastReportedAum = "9990000000";
      const allocations = structuredClone(ALLOCATIONS_FIXTURE);
      allocations.data.base_tokens = [{ accounting_token_value: "10000000000" }];
      allocations.data.positions = [{ value: "10000000", is_debt: isDebt, updated_at: 1785310739 }];
      // Misreading the $10 debt as an asset differs by just 0.2002%, so
      // reconciliation cannot substitute for an explicit signed-book contract.
      expect(() => adaptMakinaStrategyReserves(strategy, allocations, PARAMS)).toThrow(/is_debt/);
    },
  );


  it("keeps observed-zero positions outside the positive-row sign contract", () => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    allocations.data.positions.push({ value: "0" });
    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 11000, totalAssetsUsd: 11500, totalDebtUsd: 500 });
    expect(result.metadata?.details?.positionCount).toBe(5);
  });

  it.each(["base_tokens", "positions"])("rejects an omitted %s census", (field) => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    delete allocations.data[field];
    expect(() => adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS)).toThrow(field);
  });

  it.each([
    { symbol: "USDC" },
    { symbol: "USDC", chainId: 1, address: "0x000000000000000000000000000000000000dead" },
    { symbol: "USDC", chainId: 8453, address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
    { symbol: "USDC", chainId: 42161, address: "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8" },
    { symbol: "USDC", chainId: 100, address: "0xddafbb505ad214d7b80b1f830fccc89b60fb7a83" },
  ])("keeps an unproven or bridged USDC holding measured but unlinked: %j", (token) => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    allocations.data.base_tokens[0].token = token;
    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 11000, totalAssetsUsd: 11500, totalDebtUsd: 500 });
    expect(result.slices.some((slice) => slice.coinId === "usdc-circle" || slice.risk === "low")).toBe(false);
    expect(result.metadata?.unknownExposurePct).toBeCloseTo(1000 / 11500 * 100);
    expect(result.slices).toContainEqual(expect.objectContaining({ name: "Unknown Makina exposure", risk: "high" }));
  });

  it.each([
    { symbol: "USDC" },
    { symbol: "USDC", chainId: 1, address: "0x000000000000000000000000000000000000dead" },
    { symbol: "USDC", chainId: 8453, address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
  ])("rejects unproven required accounting-token identity: %j", (token) => {
    const strategy = structuredClone(STRATEGY_FIXTURE);
    strategy.data.accountingToken = token;
    expect(() => adaptMakinaStrategyReserves(strategy, ALLOCATIONS_FIXTURE, PARAMS)).toThrow(/accounting token mismatch/);
  });

  it("recognizes a chain-qualified canonical Base USDC holding without relying on its symbol", () => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    allocations.data.base_tokens[0].token = {
      chainId: "8453", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "not-an-identity",
    };
    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS);
    expect(result.slices).toContainEqual(expect.objectContaining({
      sourceKey: "makina:base-token:usdc", coinId: "usdc-circle", risk: "low", pct: expect.closeTo((700 / 11500) * 100, 8),
    }));
    expect(result.metadata?.sourceTimestamp).toBe(1785265103);
  });

  it("maps only the reviewed Monad PT-AUSD identity to Pendle", () => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    allocations.data.positions = allocations.data.positions.filter((position: { protocol?: string | null }) =>
      position.protocol !== null
    );
    allocations.data.base_tokens.push({
      accounting_token_value: "300000000",
      protocol: null,
      token: {
        chainId: 143,
        address: "0x9FC74f8Ed616B5BaF52a170caa97d6d3898602d1",
        symbol: "PT-AUSD-8OCT2026",
      },
    });

    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS);

    expect(result.slices).toContainEqual({
      sourceKey: "makina:protocol:pendle",
      name: "Pendle positions",
      pct: expect.closeTo((350 / 11500) * 100, 8),
      risk: "high",
    });
    expect(result.slices.some((slice) => slice.name === "Unknown Makina exposure")).toBe(false);
    expect(result.warnings?.map((warning) => warning.code) ?? []).not.toContain("makina-unknown-exposure");
  });

  it("retains submaterial unknown exposure without raising a materiality warning", () => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    const morpho = allocations.data.positions.find((position: { protocol?: string | null }) =>
      position.protocol === "morpho"
    );
    const unknown = allocations.data.positions.find((position: { protocol?: string | null }) =>
      position.protocol === null
    );
    morpho.value = "7149999000";
    unknown.value = "1000";

    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS);

    expect(result.metadata?.unknownExposurePct).toBeCloseTo(0.001 / 11500 * 100);
    expect(result.warnings?.map((warning) => warning.code) ?? []).not.toContain("makina-unknown-exposure");
  });

  it("reconciles allocations to current AUM when last reported AUM lags", () => {
    const strategy = structuredClone(STRATEGY_FIXTURE);
    strategy.data.lastReportedAum = "12000000000";

    const result = adaptMakinaStrategyReserves(strategy, ALLOCATIONS_FIXTURE, PARAMS);

    expect(result.metadata?.totalReserveUsd).toBe(11000);
    expect(result.metadata?.currentAumUsd).toBe(11000);
    expect(result.metadata?.reportedAumUsd).toBe(12000);
    expect(result.metadata?.lastReportedAumUsd).toBe(12000);
    expect(result.metadata?.details?.reconciliationAumUsd).toBe(11000);
    expect(result.metadata?.details?.lastReportedAumDiffPct).toBeCloseTo(8.333333333);
  });

  it("degrades when the allocation book reconciles only to the last reported AUM", () => {
    // Production shape (2026-09-26 04:13Z run): the live AUM had moved 0.68%
    // past the book with deposits while the allocation packet still reconciled
    // to the on-chain reported AUM, erroring for hours until the operator's
    // next accounting batch. The book matching its report anchor now degrades
    // with a lag warning instead of erroring.
    const strategy = structuredClone(STRATEGY_FIXTURE);
    strategy.data.aum = "12000000000";

    const result = adaptMakinaStrategyReserves(strategy, ALLOCATIONS_FIXTURE, PARAMS);

    expectWarningEffect(result, "makina-allocation-aum-lag", "degraded");
    expect(result.metadata?.totalReserveUsd).toBe(11000);
    expect(result.metadata?.details?.reconciliationKind).toBe("allocation-net-value-equals-last-reported-aum");
    expect(result.metadata?.details?.reconciliationAumUsd).toBe(11000);
    expect(result.metadata?.details?.reconciliationDiffPct).toBeCloseTo(8.333333333);
    const validation = validateAdapterOutput(result, { adapter: getReserveAdapter("makina-strategy") ?? undefined });
    expect(validation.valid).toBe(true);
  });

  it("rejects allocation totals that reconcile to neither current nor last reported AUM", () => {
    const strategy = structuredClone(STRATEGY_FIXTURE);
    strategy.data.aum = "12000000000";
    strategy.data.lastReportedAum = "13000000000";

    expect(() => adaptMakinaStrategyReserves(strategy, ALLOCATIONS_FIXTURE, PARAMS)).toThrow(
      /differs from current AUM by 8\.333% and from last reported AUM by 15\.385%/,
    );
  });

  it("rejects allocation drift when no last reported AUM is published", () => {
    const strategy = structuredClone(STRATEGY_FIXTURE);
    strategy.data.aum = "12000000000";
    delete strategy.data.lastReportedAum;

    expect(() => adaptMakinaStrategyReserves(strategy, ALLOCATIONS_FIXTURE, PARAMS)).toThrow(
      /differs from current AUM by 8\.333%$/,
    );
  });

  it("reconciles the captured API disagreement against same-run Machine accounting", () => {
    const strategy = JSON.parse(readFileSync(join(FIXTURES_DIR, "makina-strategy-post-redeem.json"), "utf8"));
    const allocations = readGzipJsonFixture<unknown>(new URL("./fixtures/makina-allocations-post-redeem.json.gz", import.meta.url));
    const result = adaptMakinaStrategyReserves(strategy, allocations, PARAMS, {
      ...REDEMPTION_STATE,
      machineAccounting: { aumUsd: 1895417.733106, accountedAt: 1791278999, blockNumber: 26134765, blockTimestamp: 1791306971 },
    });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(1895179.12611, 6);
    expect(result.metadata?.details?.reconciliationAumUsd).toBe(1895417.733106);
    expect(result.metadata?.details?.reconciliationKind).toBe("allocation-net-value-equals-onchain-machine-aum");
    expectWarningEffect(result, "makina-api-aum-disagreement", "degraded");
    expect(result.metadata?.sourceTimestamp).toBe(1791278963);
  });

  it("adds only a separately proven Machine idle balance to material AUM shortfalls", () => {
    const strategy = structuredClone(STRATEGY_FIXTURE);
    strategy.data.aum = strategy.data.lastReportedAum = "1641902466037";
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    allocations.data.base_tokens = [{ ...allocations.data.base_tokens[0], accounting_token_value: "576515" }];
    allocations.data.positions = [{ ...allocations.data.positions[0], value: "1632007890598" }];
    const machineAccounting = {
      aumUsd: 1_641_902.466037, idleUsdcUsd: 9_894.000001,
      hubCaliberUsdcUsd: 0.576515,
      accountedAt: 1785310740, blockNumber: 26515334, blockTimestamp: 1785311000,
    };
    const state = { ...REDEMPTION_STATE, machineAccounting, grossIdleCapacityUsd: 9_894.000001, capacityUsd: 6_789.110022 };
    const adapt = () => adaptMakinaStrategyReserves(strategy, allocations, PARAMS, state);

    const omitted = adapt();
    expect(omitted.metadata?.totalReserveUsd).toBeCloseTo(1_641_902.467114, 6);
    expect(omitted.metadata?.details).toMatchObject({
      rawAllocationNetUsd: expect.closeTo(1_632_008.467113, 6),
      addedMachineIdleUsdcUsd: 9_894.000001,
    });
    expect(omitted.slices).toContainEqual(expect.objectContaining({
      sourceKey: "makina:machine-idle-usdc", coinId: "usdc-circle", pct: expect.closeTo(0.602593647, 6),
    }));
    expect(omitted.metadata?.sourceTimestamp).toBe(1785310739);
    expect(omitted.metadata?.redemption).toMatchObject({
      capacityUsd: 6_789.110022, routeStatus: "open", settlementBoundUnproven: true,
    });

    allocations.data.base_tokens[0].accounting_token_value = "9894576516";
    const included = adapt();
    expect(included.metadata?.totalReserveUsd).toBeCloseTo(1_641_902.467114, 6);
    expect(included.metadata?.details?.addedMachineIdleUsdcUsd).toBe(0);
    expect(included.slices.some((slice) => slice.sourceKey === "makina:machine-idle-usdc")).toBe(false);

    allocations.data.positions[0].value = "1622113890597"; // Same shortfall, yet the API already has the USDC.
    expect(adapt).toThrow(/differs from onchain Machine AUM/);
    allocations.data.base_tokens[0].accounting_token_value = "576515";
    allocations.data.positions[0].value = "1632006890598"; // Adjusted total would still be $1 short.
    expect(adapt).toThrow(/differs from onchain Machine AUM/);
  });

  it("rejects a $10k Machine idle top-up when $9k of Ethereum USDC may already overlap", () => {
    const strategy = structuredClone(STRATEGY_FIXTURE);
    strategy.data.aum = "100000000000";
    const machineAccounting = {
      aumUsd: 100_000, idleUsdcUsd: 10_000, accountedAt: 1785310740,
      blockNumber: 26515334, blockTimestamp: 1785311000,
    };
    const tokenVariants = [
      ALLOCATIONS_FIXTURE.data.base_tokens[0].token,
      { ...ALLOCATIONS_FIXTURE.data.base_tokens[0].token, address: null },
      { ...ALLOCATIONS_FIXTURE.data.base_tokens[0].token, chainId: null },
    ];
    for (const token of tokenVariants) {
      const allocations = structuredClone(ALLOCATIONS_FIXTURE);
      allocations.data.base_tokens = [{ ...allocations.data.base_tokens[0], accounting_token_value: "9000000000", token }] as typeof allocations.data.base_tokens;
      allocations.data.positions = [{ ...allocations.data.positions[0], value: "81000000000" }];
      expect(() => adaptMakinaStrategyReserves(strategy, allocations, PARAMS, null, undefined, machineAccounting))
        .toThrow("differs from onchain Machine AUM by 10.000%");
    }
  });

  it("reads hub USDC at the pinned Machine block even when redeemer machine() mismatches", async () => {
    const hub = "0xd1a1c248b253f1fc60eacd90777b9a63f8c8c1bc";
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    allocations.data.base_tokens = [{ ...allocations.data.base_tokens[0], accounting_token_value: "576515" }];
    allocations.data.positions = [{ ...allocations.data.positions[0], value: "90000000000" }];
    const blockNumber = 26515334;
    const networkSpec = makinaNetworkSpec({ allocations, rpc: {
      [`${MAKINA_ASYNC_REDEEMER}:0x75c60225`]: hub,
      [`${MAKINA_MACHINE}:hubCaliber()`]: hub,
      [`${MAKINA_MACHINE}:lastTotalAum()`]: 100_000_576_515n,
      [`${MAKINA_MACHINE}:lastGlobalAccountingTime()`]: 1785310740,
      [`${MAKINA_USDC}:${encodeBalanceOfCallData(MAKINA_MACHINE)}`]: 10_000_000_000n,
      [`${MAKINA_USDC}:${encodeBalanceOfCallData(hub)}`]: 576_515n,
    } });
    networkSpec.block = { number: blockNumber, timestamp: 1785317301 };
    const { result, network } = await runAdapter("makina-strategy", "dusd-dialectic", {
      network: networkSpec, nowSec: 1785317301,
    });
    expect(result.metadata?.details).toMatchObject({
      reconciliationKind: "allocation-net-value-equals-onchain-machine-aum",
      onchainMachineAumUsd: 100_000.576515, onchainHubCaliberUsdcUsd: 0.576515, addedMachineIdleUsdcUsd: 10_000,
    });
    expect(result.metadata?.redemption).toBeUndefined();
    expectWarningEffect(result, "makina-redemption-telemetry-unavailable", "info");
    expect(network.rpcCalls).toContainEqual(expect.objectContaining({
      contract: MAKINA_USDC, data: encodeBalanceOfCallData(hub), block: `0x${blockNumber.toString(16)}`,
    }));
  });

  it("rejects onchain disagreement even when an older API AUM matches", () => {
    expect(() => adaptMakinaStrategyReserves(STRATEGY_FIXTURE, ALLOCATIONS_FIXTURE, PARAMS, {
      ...REDEMPTION_STATE,
      machineAccounting: { aumUsd: 12000, accountedAt: 1785310900, blockNumber: 25646765, blockTimestamp: 1785311000 },
    })).toThrow(/differs from onchain Machine AUM/);
  });

  it("preserves the older global-accounting freshness bound after a position refresh and flow", () => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    for (const position of allocations.data.positions) position.updated_at = 1785310775;
    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS, {
      ...REDEMPTION_STATE,
      machineAccounting: { aumUsd: 11000, accountedAt: 1785310700, blockNumber: 25646765, blockTimestamp: 1785311000 },
    });
    expect(result.metadata?.sourceTimestamp).toBe(1785310700);
  });

  it("bounds source freshness by onchain global accounting instead of its read block", () => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    for (const position of allocations.data.positions) position.updated_at = 1785310739;
    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS, {
      ...REDEMPTION_STATE,
      machineAccounting: { aumUsd: 11000, accountedAt: 1785310740, blockNumber: 25646765, blockTimestamp: 1785311000 },
    });
    expect(result.metadata?.sourceTimestamp).toBe(1785310739);
    expect(result.metadata?.details?.onchainMachineAccountingTimestamp).toBe(1785310740);
  });

  it("does not hide stale allocations behind a fresh strategy timestamp", () => {
    const strategy = structuredClone(STRATEGY_FIXTURE);
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    strategy.meta.generated_at = "2026-07-29T09:28:20.429Z";
    allocations.meta.generated_at = "2026-07-19T09:28:20.429Z";

    const result = adaptMakinaStrategyReserves(strategy, allocations, PARAMS);
    const validation = validateAdapterOutput(result, {
      adapter: getReserveAdapter("makina-strategy") ?? undefined,
      now: Math.floor(Date.parse("2026-07-29T09:28:20.429Z") / 1000),
    });

    expect(result.metadata?.sourceTimestamp).toBe(
      Math.floor(Date.parse("2026-07-19T09:28:20.429Z") / 1000),
    );
    expect(validation.valid).toBe(true);
    expect(validation.warnings.map((warning) => warning.code)).toContain("stale-source-data");
  });

  it("does not hide stale on-chain position accounting behind fresh API envelopes", () => {
    const strategy = structuredClone(STRATEGY_FIXTURE);
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    const oldestPositionAccounting = 1785265103;

    const validateAt = (ageSec: number) => {
      const envelope = new Date((oldestPositionAccounting + ageSec) * 1000).toISOString();
      strategy.meta.generated_at = envelope;
      allocations.meta.generated_at = envelope;
      const result = adaptMakinaStrategyReserves(strategy, allocations, PARAMS);
      const validation = validateAdapterOutput(result, {
        adapter: getReserveAdapter("makina-strategy") ?? undefined,
        now: oldestPositionAccounting + ageSec,
      });
      return {
        sourceTimestamp: result.metadata?.sourceTimestamp,
        codes: validation.warnings.map((warning) => warning.code),
      };
    };

    // Fresh envelopes cannot mask position accounting older than the day-long
    // publisher cadence, while accounting inside that cadence stays fresh.
    const insideCadence = validateAt(23 * 60 * 60);
    expect(insideCadence.sourceTimestamp).toBe(oldestPositionAccounting);
    expect(insideCadence.codes).not.toContain("stale-source-data");

    const beyondCadence = validateAt(25 * 60 * 60);
    expect(beyondCadence.sourceTimestamp).toBe(oldestPositionAccounting);
    expect(beyondCadence.codes).toContain("stale-source-data");
  });

  it("degrades when a counted position omits its updated_at timestamp", () => {
    const allocations = structuredClone(ALLOCATIONS_FIXTURE);
    delete allocations.data.positions[0].updated_at;

    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, allocations, PARAMS);

    expect(result.slices.length).toBeGreaterThan(0);
    expectWarningEffect(result, "makina-position-timestamp-missing", "degraded");
  });

  it("publishes backlog-adjusted live queue capacity without score-bearing settlement delay", () => {
    const metadata = buildMakinaRedemptionMetadata(REDEMPTION_STATE);

    expect(metadata).toEqual({
      redemption: {
        capacityUsd: 0,
        settlementBoundUnproven: true,
        capacityKind: "live-queue",
        freshnessKind: "same-run-onchain",
        blockNumber: 25_646_765,
        holderEligibility: "any-holder",
        queueDepthUsd: 3_104.889979,
        routeStatus: "open",
        routeStatusSource: "onchain",
        routeStatusReason: "AsyncRedeemer whitelist is disabled and its sanctions check is enabled",
        sourceUrls: [
          "https://docs.makina.finance/concepts/architecture/machine/redemptions",
          `https://eth.blockscout.com/address/${ASYNC_REDEEMER}?tab=contract`,
          "https://eth.blockscout.com/address/0x18a68a9ef93960c27894b5661b510980a6a93baf?tab=contract",
        ],
      },
      redemptionQueue: {
        nextRequestId: 344,
        lastFinalizedRequestId: 342,
        unfinalizedRequestSpan: 1,
        pendingRequestCount: 1,
        minimumFinalizationDelaySec: 43_200,
        minimumRedeemShares: 1,
        lockedShares: 3_000,
        grossIdleCapacityUsd: 120.722783,
        queueDepthUsd: 3_104.889979,
        reservedUnclaimedUsdc: 0.003679,
        settlementBoundUnproven: true,
        usableCapacityFormula: "max(0, Machine idle Ethereum USDC - convertToAssets(DUSD locked in AsyncRedeemer))",
        capacityBasis: "live-proxy-buffer",
        implementationAddress: REVIEWED_IMPLEMENTATION,
        implementationRuntimeCodeHash: REVIEWED_IMPLEMENTATION_CODE_HASH,
        whitelistEnabled: false,
        sanctionsCheckEnabled: true,
      },
    });
    expect(metadata.redemption).not.toHaveProperty("settlementDelaySec");
  });

  it("keeps route telemetry valid with zero floored queue capacity and no fee", () => {
    const result = adaptMakinaStrategyReserves(STRATEGY_FIXTURE, ALLOCATIONS_FIXTURE, PARAMS, REDEMPTION_STATE);

    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 0,
      settlementBoundUnproven: true,
      capacityKind: "live-queue",
      freshnessKind: "same-run-onchain",
      holderEligibility: "any-holder",
      routeStatus: "open",
      routeStatusSource: "onchain",
      queueDepthUsd: 3_104.889979,
    });
    expect(result.metadata?.redemptionQueue).toMatchObject({
      nextRequestId: 344,
      lastFinalizedRequestId: 342,
      unfinalizedRequestSpan: 1,
      minimumFinalizationDelaySec: 43_200,
      grossIdleCapacityUsd: 120.722783,
      queueDepthUsd: 3_104.889979,
      settlementBoundUnproven: true,
    });
    expect(result.metadata?.redemption).not.toHaveProperty("settlementDelaySec");
    expect(result.metadata?.redemption).not.toHaveProperty("feeBps");
    expect(validateAdapterOutput(result, { adapter: getReserveAdapter("makina-strategy") ?? undefined }).valid)
      .toBe(true);
  });

  it("publishes cohort-limited access when the Risk Manager enables the whitelist", () => {
    const metadata = buildMakinaRedemptionMetadata({
      ...REDEMPTION_STATE,
      whitelistEnabled: true,
    });

    expect(metadata.redemption).toMatchObject({
      holderEligibility: "whitelisted-primary",
      routeStatus: "cohort-limited",
      routeStatusReason: "AsyncRedeemer whitelist is enabled; requests and claims are limited to the active allowlist",
    });
  });
});

const CONVERT_TO_ASSETS_SELECTOR = "0x07a2d13a";
const UNRELATED_ADDRESS = "0x9999999999999999999999999999999999999999";
// Replay clock just after both captured API envelopes.
const NOW_SEC = 1_785_317_301;

function convertToAssetsCalldata(lockedShares: bigint): string {
  return `${CONVERT_TO_ASSETS_SELECTOR}${lockedShares.toString(16).padStart(64, "0")}`;
}

async function runRedemptionReplay(rpcOverrides: Record<string, AdapterRpcValue> = {}, code?: Record<string, string>) {
  return runAdapter("makina-strategy", "dusd-dialectic", {
    network: makinaNetworkSpec({ rpc: rpcOverrides, code }),
    nowSec: NOW_SEC,
  });
}

function capturedPostRedeemNetwork(rpc: Record<string, AdapterRpcValue> = {}) {
  const networkSpec = makinaNetworkSpec({ rpc: {
      [`${MAKINA_MACHINE}:0x74c59381`]: 1895417733106n,
      [`${MAKINA_MACHINE}:0x1182570e`]: 1791278999,
      ...rpc,
    } });
    networkSpec.json!["https://api.makina.finance/v1/strategies/0x6b006870C83b1Cd49E766Ac9209f8d68763Df721"] =
      JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures/makina-strategy-post-redeem.json"), "utf8"));
    networkSpec.json!["https://api.makina.finance/v1/strategies/0x6b006870C83b1Cd49E766Ac9209f8d68763Df721/allocations"] =
      readGzipJsonFixture<unknown>(new URL("./fixtures/makina-allocations-post-redeem.json.gz", import.meta.url));
    networkSpec.block = { number: 26134765, timestamp: 1791306971 };
    return networkSpec;
}

describe("fetchMakinaStrategyReserves redemption telemetry", () => {
  it("rejects retained pre-sign-and-identity bindings without renewing their clocks", async () => {
    const { result, coin, config } = await runRedemptionReplay();
    expect(config.version).toBe(4);
    const warnings = result.warnings ?? [];
    const snapshot = {
      stablecoinId: coin.id, source: config.adapter, slices: result.slices,
      fetchedAt: NOW_SEC, metadata: result.metadata ?? {}, warnings, warningCount: warnings.length,
      adapterSourceModel: "dynamic-mix" as const, adapterEvidenceClass: "independent" as const,
      configFingerprint: computeLiveReserveConfigFingerprint(config),
    };
    const state = { lastSuccessAt: NOW_SEC, lastSuccessAttemptId: null };
    expect(evaluateLiveReserveAdmission(snapshot, state, { liveReservesConfig: config }, NOW_SEC).eligible).toBe(true);
    for (const version of [1, 2, 3]) {
      const legacyConfig = { ...config, version };
      expect(LiveReservesConfigSchema.safeParse(legacyConfig).success).toBe(false);
      const admission = evaluateLiveReserveAdmission({
        ...snapshot, configFingerprint: computeLiveReserveConfigFingerprint(legacyConfig),
      }, state, { liveReservesConfig: config }, NOW_SEC);
      expect(admission.eligible).toBe(false);
      expect(admission.reasons).toContain("config-mismatch");
    }
    expect(result.metadata?.sourceTimestamp).toBe(1785265103);
  });

  it("uses identity-verified pinned Machine AUM when issuer API AUM lags a finalized redeem", async () => {
    const networkSpec = capturedPostRedeemNetwork();
    const { result } = await runAdapter("makina-strategy", "dusd-dialectic", { network: networkSpec, nowSec: 1791307011 });
    expect(result.metadata?.details?.onchainMachineAumUsd).toBe(1895417.733106);
    expect(result.metadata?.details?.onchainMachineAccountingBlock).toBe(26134765);
    expect(result.warnings?.map(({ code }) => code)).toContain("makina-api-aum-disagreement");
    expect(result.metadata?.sourceTimestamp).toBe(1791278963);
  });

  it.each([
    ["AUM getter unavailable", { [`${MAKINA_MACHINE}:0x74c59381`]: null }],
    ["accounting timestamp unavailable", { [`${MAKINA_MACHINE}:0x1182570e`]: null }],
    ["accounting timestamp after pinned block", { [`${MAKINA_MACHINE}:0x1182570e`]: 1791306972 }],
    ["denomination wiring mismatch", { [`${MAKINA_MACHINE}:0xda68cf8b`]: UNRELATED_ADDRESS }],
  ])("fails closed for API-disagreeing books when %s", async (_label, rpc) => {
    await expect(runAdapter("makina-strategy", "dusd-dialectic", {
      network: capturedPostRedeemNetwork(rpc), nowSec: 1791307011,
    })).rejects.toThrow(/differs from current AUM/);
  });

  it.each([
    ["future", 1791307011 + 61, 1791307011 + 60],
    ["stale", 1791307011 - 601, 1791278999],
  ])("withholds the authoritative anchor from a %s pinned header despite older API timestamps", async (_label, blockTimestamp, accountedAt) => {
    const network = capturedPostRedeemNetwork({ [`${MAKINA_MACHINE}:0x1182570e`]: accountedAt });
    network.block = { number: 26134765, timestamp: blockTimestamp };
    await expect(runAdapter("makina-strategy", "dusd-dialectic", {
      network, nowSec: 1791307011,
    })).rejects.toThrow(/differs from current AUM/);
  });

  it("publishes same-block backlog-adjusted DUSD queue capacity after validating the redeemer identity", async () => {
    const { result, network } = await runRedemptionReplay();

    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 0,
      settlementBoundUnproven: true,
      capacityKind: "live-queue",
      freshnessKind: "same-run-onchain",
      blockNumber: MAKINA_BLOCK,
      holderEligibility: "any-holder",
      queueDepthUsd: 3_104.889979,
      routeStatus: "open",
      routeStatusSource: "onchain",
    });
    expect(result.metadata?.redemption).not.toHaveProperty("settlementDelaySec");
    expect(result.metadata?.redemptionQueue).toMatchObject({
      minimumFinalizationDelaySec: 43_200,
      pendingRequestCount: 1,
      lockedShares: 3_000,
      grossIdleCapacityUsd: 120.722783,
      queueDepthUsd: 3_104.889979,
      reservedUnclaimedUsdc: 0.003679,
      settlementBoundUnproven: true,
      capacityBasis: "live-proxy-buffer",
      implementationAddress: MAKINA_REVIEWED_IMPLEMENTATION,
      implementationRuntimeCodeHash: MAKINA_REVIEWED_IMPLEMENTATION_CODE_HASH,
    });

    // The route identity reads share one pinned-block Multicall3 batch, and the
    // queue depth is convertToAssets(lockedShares) at that same block.
    expect(network.rpcCalls).toContainEqual(expect.objectContaining({
      method: "eth_call",
      chain: "ethereum",
      viaMulticall: true,
      contract: MAKINA_ASYNC_REDEEMER,
      data: "0x75c60225",
      block: `0x${MAKINA_BLOCK.toString(16)}`,
    }));
    expect(network.rpcCalls).toContainEqual(expect.objectContaining({
      method: "eth_call",
      contract: MAKINA_MACHINE,
      data: convertToAssetsCalldata(MAKINA_LOCKED_SHARES),
      block: `0x${MAKINA_BLOCK.toString(16)}`,
    }));
  });

  it.each([
    { locked: 0n, converted: 0n, capacity: 120.722783, next: 343 },
    { locked: 100n * 10n ** 18n, converted: 103_496_333n, capacity: 17.22645, next: 344 },
  ])("subtracts converted locked shares from idle USDC: $capacity USD available", async ({ locked, converted, capacity, next }) => {
    const { result, network } = await runRedemptionReplay({
      [`${MAKINA_DUSD}:0x70a08231${BigInt(MAKINA_ASYNC_REDEEMER).toString(16).padStart(64, "0")}`]: locked,
      [`${MAKINA_MACHINE}:${convertToAssetsCalldata(locked)}`]: converted,
      [`${MAKINA_ASYNC_REDEEMER}:0x6a84a985`]: next,
    });

    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: expect.closeTo(capacity, 6) });
    expect(network.rpcCalls).toContainEqual(expect.objectContaining({
      method: "eth_call",
      contract: MAKINA_MACHINE,
      data: convertToAssetsCalldata(locked),
    }));
  });

  it("withholds telemetry when the unchanged implementation serves drifted runtime code", async () => {
    const { result } = await runRedemptionReplay({}, { [`ethereum:${MAKINA_REVIEWED_IMPLEMENTATION}`]: "0x6000" });

    expect(result.metadata?.totalReserveUsd).toBe(11_000);
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.warnings?.map(({ code }) => code)).toContain("makina-redemption-telemetry-unavailable");
  });

  it("withholds telemetry for each mismatched route identity", async () => {
    for (const [label, key] of [
      ["redeemer-machine", `${MAKINA_ASYNC_REDEEMER}:0x75c60225`],
      ["machine-accounting-token", `${MAKINA_MACHINE}:0xda68cf8b`],
      ["machine-share-token", `${MAKINA_MACHINE}:0x6c9fa59e`],
    ] as const) {
      const { result } = await runRedemptionReplay({ [key]: UNRELATED_ADDRESS });
      expect(result.metadata?.totalReserveUsd, label).toBe(11_000);
      expect(result.metadata?.redemption, label).toBeUndefined();
      expect(result.warnings?.map(({ code }) => code), label).toContain("makina-redemption-telemetry-unavailable");
    }
  });

  it("withholds telemetry when finalized request counter reaches or exceeds next request", async () => {
    for (const finalized of [344, 345]) {
      const { result } = await runRedemptionReplay({ [`${MAKINA_ASYNC_REDEEMER}:0x667a739e`]: finalized });
      expect(result.metadata?.totalReserveUsd).toBe(11_000);
      expect(result.metadata?.redemption).toBeUndefined();
      expect(result.warnings?.map(({ code }) => code)).toContain("makina-redemption-telemetry-unavailable");
    }
  });

  it("keeps reserve composition but withholds queue capacity when the redeemer implementation drifts", async () => {
    const { result, network } = await runRedemptionReplay({ [`${MAKINA_BEACON}:0x5c60da1b`]: UNRELATED_ADDRESS });

    expect(result.slices.length).toBeGreaterThan(0);
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.warnings?.map((warning) => warning.code)).toContain("makina-redemption-telemetry-unavailable");
    expect(network.rpcCalls.some((call) => call.data.startsWith(CONVERT_TO_ASSETS_SELECTOR))).toBe(false);
  });

  it("keeps the same-run Machine AUM anchor when the redeemer implementation drifts", async () => {
    const networkSpec = capturedPostRedeemNetwork({
      [`${MAKINA_BEACON}:0x5c60da1b`]: UNRELATED_ADDRESS,
    });
    const { result } = await runAdapter("makina-strategy", "dusd-dialectic", { network: networkSpec, nowSec: 1791307011 });

    expect(result.slices.length).toBeGreaterThan(0);
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.warnings?.map(({ code }) => code)).toContain("makina-redemption-telemetry-unavailable");
    expect(result.metadata?.details).toMatchObject({
      onchainMachineAumUsd: 1895417.733106,
      onchainMachineAumDiffPct: expect.any(Number),
      onchainMachineAccountingTimestamp: 1791278999,
      onchainMachineAccountingBlock: 26134765,
      reconciliationKind: "allocation-net-value-equals-onchain-machine-aum",
      reconciliationAumUsd: 1895417.733106,
    });
    expect(result.metadata?.sourceTimestamp).toBeLessThanOrEqual(1791278999);
  });
});
