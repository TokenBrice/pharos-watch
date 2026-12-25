import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters } from "viem/utils";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { fetchLeverupLvusdReserves } from "../leverup-lvusd";
import {
  adapterFixture,
  expectedSlice,
  expectAdapterWarning,
  evaluateAdapterSnapshotAdmission,
  installAdapterNetwork,
  type AdapterRpcValue,
  runAdapter,
  type AdapterNetworkSpec,
  expectValidAdapterOutput,
  expectWarningEffect,
  expectWarnings,
} from "./reserve-adapter.test-support";
import { leverupObservation as fixture, leverupOctoberObservation } from "./fixtures/leverup-lvusd";
import { NUMERIC_CORPUS_FIXTURES, saturnField, saturnSlot, legacyM, pyusdx, usdc } from "./fixtures/numeric-corpus-fixtures";
import { adaptThreeJaneUsd3Snapshot } from "../3jane-usd3";

const coin = {
  id: "lvusd-leverup",
  contracts: [{ chain: "monad", address: fixture.lvusd, decimals: 18 }],
} as StablecoinMeta;
const config: LiveReservesConfig = {
  adapter: "leverup-lvusd",
  version: 1,
  semantics: "collateral-mix",
  inputs: { primary: { kind: "onchain-evm", chain: "monad", rpcMode: "public-rpc" } },
};

function observe(overrides: Record<string, AdapterRpcValue> = {}, price: number = fixture.usdcPrice) {
  vi.spyOn(Date, "now").mockReturnValue(fixture.block.timestamp * 1000);
  const network = installAdapterNetwork({
    block: fixture.block,
    chains: { monad: "https://rpc.monad.xyz" },
    rpc: {
      [`${fixture.lvusd}:owner()`]: fixture.issuer,
      [`${fixture.issuer}:transparency()`]: fixture.transparency,
      [`${fixture.transparency}:getAllVaults()`]: fixture.vaultList,
      [`${fixture.vault}:reserveToken()`]: fixture.reserveToken,
      [`${fixture.reserveToken}:decimals()`]: 6n,
      [`${fixture.lvusd}:decimals()`]: 18n,
      [`${fixture.lvusd}:totalSupply()`]: fixture.supplyRaw,
      [`${fixture.reserveToken}:balanceOf(address)`]: fixture.reserveRaw,
      ...overrides,
    },
    json: {
      [`https://coins.llama.fi/prices/current/monad:${fixture.reserveToken}`]: {
        coins: {
          [`monad:${fixture.reserveToken}`]: {
            price, timestamp: fixture.quoteTimestamp, confidence: 0.99,
          },
        },
      },
    },
  });
  return fetchLeverupLvusdReserves(coin, config, new AbortController().signal, { chainRpcs: network.chainRpcs });
}


describe("LeverUp LVUSD reserve census", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["par sensitivity (not a captured quote)", 1, 0.6457391572550353],
    ["historical production market quote, timestamp unknown", leverupOctoberObservation.marketPriceUsd, 0.6455615789865033],
  ])("replays the six October wire observations with %s", async (_basis, price, ratio) => {
    const rpc: Record<string, AdapterRpcValue> = {
      // These scale gates are reviewed deployment identities; the six-state
      // capture does not pretend to include new decimals() observations.
      [`${fixture.reserveToken}:decimals()`]: 6n,
      [`${fixture.lvusd}:decimals()`]: 18n,
    };
    for (const read of leverupOctoberObservation.wire.result) {
      const call = read.params[0] as { to: string; data: string };
      rpc[`${call.to}:${call.data}`] = read.result;
    }
    vi.spyOn(Date, "now").mockReturnValue(leverupOctoberObservation.block.timestamp * 1000);
    const network = installAdapterNetwork({
      block: leverupOctoberObservation.block, rpc,
      chains: { monad: "https://rpc.monad.xyz" },
      json: {
        [`https://coins.llama.fi/prices/current/monad:${fixture.reserveToken}`]: {
          coins: { [`monad:${fixture.reserveToken}`]: { price } },
        },
      },
    });
    const result = await fetchLeverupLvusdReserves(coin, config, new AbortController().signal, { chainRpcs: network.chainRpcs });
    expect(network.unmatched).toEqual([]);
    expect(network.rpcCalls.filter((call) => call.method === "eth_call").every((call) => call.block === "0x6a42f4b")).toBe(true);
    expect(result.metadata?.totalDebtUsd).toBe(1_411_392.227619);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(ratio, 10);
    expect(result.metadata?.details).toMatchObject({
      branchObservations: [expect.objectContaining({
        balanceRaw: "911391227619",
        priceObservation: { sourceKind: "market-api", sourceLookup: `monad:${fixture.reserveToken}`, quoteTimestamp: null, quoteConfidence: null },
      })],
    });
    expectAdapterWarning(result, "undercollateralized", "degraded");
    expect(result.metadata?.redemption).toBeUndefined();
  });

  it.each([
    ["issuer", `${fixture.lvusd}:owner()`],
    ["transparency", `${fixture.issuer}:transparency()`],
  ])("rejects a changed %s identity", async (_label, key) => {
    await expect(observe({ [key]: "0x1111111111111111111111111111111111111111" })).rejects.toThrow(/identity/);
  });

  it("keeps failed reserve balances unavailable rather than treating them as zero", async () => {
    const result = await observe({ [`${fixture.reserveToken}:balanceOf(address)`]: null });
    expect(result.metadata?.valuationComplete).toBe(false);
    expect(result.metadata?.unknownExposurePct).toBe(100);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
  });

  it.each([
    ["exact par coverage", fixture.reserveRaw * 10n ** 12n, false],
    ["just below par coverage", fixture.reserveRaw * 10n ** 12n + 10n ** 12n, false],
    ["coverage below the shared 99.5% threshold", fixture.reserveRaw * 10n ** 12n * 101n / 100n, true],
  ])("applies the shared coverage-shortfall threshold at %s", async (_label, supply, degraded) => {
    const result = await observe({ [`${fixture.lvusd}:totalSupply()`]: supply }, 1);
    expect(result.warnings?.some((warning) => warning.code === "undercollateralized") ?? false).toBe(degraded);
    // The measured ratio stays published unclamped either way.
    if (supply === fixture.reserveRaw * 10n ** 12n) expect(result.metadata?.collateralizationRatio).toBe(1);
    else expect(result.metadata?.collateralizationRatio).toBeLessThan(1);
  });

  it("preserves the measured coverage deficit instead of treating USDC composition as solvency", async () => {
    const result = await observe();
    expect(result.slices).toEqual([expect.objectContaining({ coinId: "usdc-circle", pct: 100 })]);
    expect(result.metadata?.censusComplete).toBe(true);
    expect(result.metadata?.unknownExposurePct).toBe(0);
    // The measured ~$906k reserve covers ~64.427% of ~$1.406m liabilities;
    // do not pin floating-point quote digits beyond shared USD valuation precision.
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(0.64427, 5);
    expectAdapterWarning(result, "undercollateralized", "degraded");
    expect(result.metadata?.redemption).toBeUndefined();
  });

  it.each([
    ["reverted", null],
    ["oversized", `0x${"00".repeat(33)}`],
    ["non-hex", "0xnot-a-uint256"],
  ] as const)("withholds composition when LVUSD totalSupply is %s", async (_label, supply) => {
    await expect(observe({ [`${fixture.lvusd}:totalSupply()`]: supply })).rejects.toThrow(/configured liability read/);
  });

  it("retains observed zero liabilities without claiming a coverage ratio", async () => {
    const result = await observe({ [`${fixture.lvusd}:totalSupply()`]: 0n });
    expect(result.metadata?.totalDebtUsd).toBe(0);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.slices).toEqual([expect.objectContaining({ coinId: "usdc-circle", pct: 100 })]);
    expect(result.warnings?.some((warning) => warning.code === "undercollateralized") ?? false).toBe(false);
  });

  it("withholds composition when the registry adds an unreviewed vault", async () => {
    const expanded = encodeAbiParameters([{ type: "address[]" }], [[fixture.vault, "0x1111111111111111111111111111111111111111"]]);
    await expect(observe({ [`${fixture.transparency}:getAllVaults()`]: expanded })).rejects.toThrow(/census/);
  });

  it("withholds composition when the designated reserve identity changes", async () => {
    await expect(observe({ [`${fixture.vault}:reserveToken()`]: "0x1111111111111111111111111111111111111111" })).rejects.toThrow(/identity/);
  });

  it("withholds the reserve/supply quotient when liability decimals change", async () => {
    await expect(observe({ [`${fixture.lvusd}:decimals()`]: 6n })).rejects.toThrow(/decimals/);
  });
});

describe("saturn-pyusdx adapter", () => {
  const { network, nowSec } = NUMERIC_CORPUS_FIXTURES["saturn-pyusdx"];
  const held = `${usdc}:balanceOf(address)`, base = `${pyusdx}:balanceOf(address)`;
  const book = (amount: bigint) => ({ "totalAssets()": amount, [saturnField("0x06b3efd6")]: amount, [held]: amount });
  const run = (changes: Record<string, AdapterRpcValue> = {}, age = 0) =>
    runAdapter("saturn-pyusdx", "usdat-saturn", {
      network: { ...network, rpc: { ...network.rpc, ...changes } }, nowSec: nowSec + age, validate: false,
    });

  it("tracks the changing book, including observed zero and a raw unit of dust", async () => {
    const zero = await run({ ...book(0n), "totalSupply()": 74261066379516n, [base]: 74261066379516n });
    expect(zero.result.slices).toMatchObject([{ coinId: "pyusd-paypal", pct: 100, depType: "collateral" }]);
    const next = await run({ ...book(1808287176928n), [base]: 73614732409879n });
    expect(next.result.slices[1].pct).toBeCloseTo(2.397527, 6);
    const dust = await run({ ...book(1n), [base]: 75423019586806n });
    expect(dust.result.slices[1].pct).toBeGreaterThan(0);
  });

  it("ignores excess and excludes a positive short book from scoring", async () => {
    const extra = await run({ [base]: 73513740172080n, [held]: 1909279414729n, [`${legacyM}:balanceOf(address)`]: 2n });
    expect(extra.result.metadata?.details).toMatchObject({
      unallocatedPyusdxRaw: "1", unallocatedUsdcRaw: "1", unallocatedMRaw: "2", backingRaw: "75423019586807",
    });
    expect(extra.result.warnings).toMatchObject([{ code: "saturn-unallocated-balances", effect: "info" }]);
    expect(evaluateAdapterSnapshotAdmission(extra, nowSec).eligible).toBe(true);
    const missing = await run({ [held]: 0n, [base]: 75423019586807n });
    expect(missing.result.slices).toMatchObject([{ coinId: "pyusd-paypal", pct: 100 }]);
    expect(missing.result.metadata?.details).toMatchObject({ usdcAdmittedRaw: "0", deficitRaw: "1909279414728" });
    expect(evaluateAdapterSnapshotAdmission(missing, nowSec).reasons).toContain("degraded-snapshot");
    const short = await run({ [base]: 1909279414728n });
    expect(short.result.slices.map(s => s.pct)).toEqual([50, 50]);
    expect(short.result.metadata?.details).toMatchObject({ deficitRaw: "71604460757351" });
    expect(short.result.warnings).toMatchObject([{ code: "reserve-undercollateralized", effect: "degraded" }]);
    expect(evaluateAdapterSnapshotAdmission(short, nowSec).reasons).toContain("degraded-snapshot");
    expect((await run({ [base]: 0n })).result.slices).toMatchObject([{ coinId: "usdc-circle", pct: 100 }]);
  });

  it.each([
    [saturnSlot, null, "implementation-mismatch"], [saturnSlot, usdc, "implementation-mismatch"],
    ["pyusdx()", usdc, "token-mismatch"], ["M_TOKEN()", usdc, "token-mismatch"],
    ["totalSupply()", 0n, "zero-supply"], ["totalSupply()", 1n, "unreconciled-alternatives"],
    [held, null, "required-read-unavailable"], ["totalAssets()", `0x${"00".repeat(64)}`, "required-read-unavailable"],
    [saturnField("0x06b3efd6", legacyM), 1n, "legacy-m-drift"],
    [saturnField("0x98abb5ea"), 0n, "usdc-cap-drift"], [saturnField("0x98abb5ea", legacyM), 1n, "legacy-m-drift"],
    [saturnField("0xe366da2c"), 18n, "decimals-mismatch"], [`${usdc}:decimals()`, 18n, "decimals-mismatch"],
  ] as const)("rejects %s drift (%s)", async (field, value, reason) => {
    await expect(run({ [field]: value })).rejects.toThrow(reason);
  });

  it("publishes a verified total loss as degraded, unscored evidence", async () => {
    const { result } = await runAdapter("saturn-pyusdx", "usdat-saturn", {
      network: { ...network, rpc: { ...network.rpc, ...book(0n), [base]: 0n } }, nowSec,
    });
    expect(result.slices).toEqual([expect.objectContaining({ name: "No admitted backing", pct: 100, risk: "very-high" })]);
    expect(result.warnings).toMatchObject([{ code: "reserve-undercollateralized", effect: "degraded" }]);
    expect(result.metadata).toMatchObject({ collateralizationRatio: 0, details: { backingRaw: "0", deficitRaw: "75423019586807" } });
    await expect(run({ ...book(0n), [base]: null })).rejects.toThrow("required-read-unavailable");
  });

  it("rejects out-of-budget headers", async () => {
    await expect(run({}, 601)).rejects.toThrow("invalid-block-pin");
    await expect(run({}, -601)).rejects.toThrow("invalid-block-pin");
    await expect(runAdapter("saturn-pyusdx", "usdat-saturn", { network, nowSec,
      ctx: { observedBlock: { chain: "ethereum", number: network.block.number, timestamp: nowSec - 1 } },
    })).rejects.toThrow("observation block header");
  });

  it("binds the implementation and every state read to the same canonical hash at 600 seconds", async () => {
    const { result, network: { fetchSpy } } = await run({ "paused()": 1n }, 600);
    expect(result.metadata?.redemption).toEqual({ routeStatus: "paused", routeStatusSource: "onchain",
      routeStatusReason: expect.stringContaining("paused()") });
    expect(result.warnings).toMatchObject([{ code: "route-paused", effect: "degraded" }]);
    const reads = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init?.body))).flat()
      .filter(({ method }) => method === "eth_getStorageAt" || method === "eth_call");
    expect(reads.map(r => r.method)).toEqual(["eth_getStorageAt", "eth_call"]);
    for (const read of reads) expect(read.params.at(-1)).toEqual({ blockHash: network.block.hash, requireCanonical: true });
  });

  it.each([null, 2n, `0x${"00".repeat(64)}`])("degrades unreadable pause %s without capacity", async (value) => {
    const { result } = await run({ "paused()": value });
    expect(result.metadata?.redemption).toEqual({ routeStatus: "unknown", routeStatusSource: "static-config",
      routeStatusReason: expect.stringContaining("Could not verify") });
    expect(result.warnings).toMatchObject([{ code: "saturn-pyusdx-route-unverified", effect: "degraded" }]);
  });
});

const ONE = 1_000_000n;

function abiWord(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

function usd3Network(dropSelector?: string, shareDecimals = 6n) {
  const rpc: Record<string, AdapterRpcValue> = {
    "0xc1590cd7": 100n * ONE,
    "0x01e1d114": 100n * ONE,
    "0x18160ddd": 80n * ONE,
    "0x313ce567": shareDecimals,
    "0x4251c354": 5n * ONE,
    "0xa9b89c07": 80n * ONE,
    "0x59ddbab2": `0x${[100n, 100n, 75n, 25n].map((value) => abiWord(value * ONE)).join("")}`,
    "0x04bd4629": 40n * ONE,
    "0xbf86d690": false,
    "balanceOf(address)": 15n * ONE,
    "0x07a2d13a": (call) => call.data.endsWith(abiWord(25n * ONE)) ? 25n * ONE : 60n * ONE,
  };
  if (dropSelector) delete rpc[dropSelector];
  return installAdapterNetwork({ rpc });
}

describe("3jane-usd3 adapter", () => {
  const runUsd3 = adapterFixture("3jane-usd3", "usd3-3jane", 1_757_003_600);

  it("fetches the catalog-bound USD3 accounting through the harness", async () => {
    const { result, network } = await runUsd3(usd3Network());

    expect(result.metadata).toMatchObject({
      details: { proofKind: "3jane-usd3-onchain-accounting" },
      totalReserveUsd: 100,
      totalAssetsUsd: 100,
      collateralizationRatio: 1,
      redemption: { capacityUsd: 40, routeStatus: "open" },
    });
    expect(network.rpcCalls.some((call) => call.selector === "0x59ddbab2" && call.viaMulticall)).toBe(true);
    const multicallBlocks = new Set(network.rpcCalls.filter((call) => call.viaMulticall).map((call) => call.block));
    expect(multicallBlocks.size).toBe(1);
  });

  it("fails closed when the nav() read is dropped from the upstream batch", async () => {
    await expect(runUsd3(usd3Network("0xc1590cd7"))).rejects.toThrow(/nav|unanswered/i);
  });

  it("fails closed when USD3 share decimals drift", async () => {
    await expect(runUsd3(usd3Network(undefined, 18n))).rejects.toThrow(/share token decimals drifted/);
  });
});


describe("adaptThreeJaneUsd3Snapshot", () => {
  const snapshot: Parameters<typeof adaptThreeJaneUsd3Snapshot>[0] = {
    contractAddress: "0x056b269eb1f75477a8666ae8c7fe01b64dd55ecc",
    navRaw: 100n * ONE,
    totalAssetsRaw: 100n * ONE,
    totalSupplyRaw: 80n * ONE,
    idleUsdcRaw: 15n * ONE,
    localWaUsdcRaw: 5n * ONE,
    suppliedWaUsdcRaw: 80n * ONE,
    marketTotalSupplyAssetsRaw: 100n * ONE,
    marketTotalSharesRaw: 100n * ONE,
    marketTotalBorrowAssetsRaw: 75n * ONE,
    marketLiquidityRaw: 25n * ONE,
    marketLiquidPositionRaw: 20n * ONE,
    creditPositionRaw: 60n * ONE,
    liquidPositionAssetsRaw: 25n * ONE,
    creditPositionAssetsRaw: 60n * ONE,
    availableWithdrawRaw: 40n * ONE,
    isShutdown: false,
  };

  it("separates liquid waUSDC from deployed credit and emits direct redemption capacity", () => {
    const result = adaptThreeJaneUsd3Snapshot({ ...snapshot });

    expect(result.slices).toEqual([
      expectedSlice("3jane-usd3:credit-receivables", "Fintech and crypto credit receivables", 60, "high"),
      {
        sourceKey: "3jane-usd3:usdc",
        name: "Aave USDC liquidity buffer",
        pct: 40,
        risk: "medium",
        coinId: "usdc-circle",
        depType: "collateral",
        blacklistable: true,
      },
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      supplyUsd: 100,
      totalReserveUsd: 100,
      totalAssetsUsd: 100,
      collateralizationRatio: 1,
      redemption: {
        capacityUsd: 40,
        capacityRatioOfSupply: 0.4,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        routeStatus: "open",
        routeStatusSource: "onchain",
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        feeBps: 0,
      },
      details: {
        proofKind: "3jane-usd3-onchain-accounting",
        marketLiquidPositionRaw: (20n * ONE).toString(),
        creditPositionRaw: (60n * ONE).toString(),
      },
    });
    expectValidAdapterOutput("3jane-usd3", result);
  });
  it("preserves a 0.04% credit receivable instead of rounding it into the liquid buffer", () => {
    const result = adaptThreeJaneUsd3Snapshot({
      ...snapshot,
      navRaw: 100_000n * ONE,
      totalAssetsRaw: 100_000n * ONE,
      totalSupplyRaw: 80_000n * ONE,
      idleUsdcRaw: 99_940n * ONE,
      suppliedWaUsdcRaw: 60n * ONE,
      marketTotalSupplyAssetsRaw: 100_000n * ONE,
      marketTotalSharesRaw: 100_000n * ONE,
      marketTotalBorrowAssetsRaw: 75_000n * ONE,
      marketLiquidityRaw: 25_000n * ONE,
      creditPositionRaw: 40n * ONE,
      liquidPositionAssetsRaw: 20n * ONE,
      creditPositionAssetsRaw: 40n * ONE,
      availableWithdrawRaw: 40_000n * ONE,
    });

    expect(result.slices).toEqual([
      expect.objectContaining({ sourceKey: "3jane-usd3:usdc", risk: "medium", pct: expect.closeTo(99.96, 10) }),
      expect.objectContaining({ sourceKey: "3jane-usd3:credit-receivables", risk: "high", pct: expect.closeTo(0.04, 10) }),
    ]);
  });

  it("fails closed when reserve accounting diverges materially from nav()", () => {
    expect(() => adaptThreeJaneUsd3Snapshot({
      ...snapshot,
      creditPositionRaw: 100n * ONE,
      creditPositionAssetsRaw: 100n * ONE,
    })).toThrow(/reviewed 2% bound/);
  });

  it("surfaces shutdown state and keeps bounded recoverable liquidity degraded", () => {
    const result = adaptThreeJaneUsd3Snapshot({
      ...snapshot,
      totalSupplyRaw: 100n * ONE,
      idleUsdcRaw: 20n * ONE,
      localWaUsdcRaw: 0n,
      liquidPositionAssetsRaw: 20n * ONE,
      isShutdown: true,
    });

    expect(result.metadata?.redemption).toMatchObject({ routeStatus: "degraded", capacityUsd: 40 });
    expectAdapterWarning(result, "3jane-usd3-shutdown");
  });
});

const WAD = 10n ** 18n;
const now = 1_800_000_000;
const BLOCK_NUMBER = 0x100;
const BLOCK_HASH = `0x${"ab".repeat(32)}`;
const MOC = "0xf773b590af754d597770937fa8ea7abdf2668370";
const STATE = "0xb9c42efc8ec54490a37ca91c423f7285fa01e257";
const CONNECTOR = "0xce2a128cc73e5d98355aafb2595647f2d3171faa";
const DOC = "0xe700691da7b9851f2f35f8b8182c69c53ccad9db";
const MOC_ORACLE = "0xe2927a0620b82a66d67f678fc9b826b0e01b1bfd";
const INRATE = "0xc0f9b54c41e3d0587ce0f7540738d8d649b0a3f3";
const INRATE_IMPLEMENTATION = "0xce231cc7b1cb83d2b46330940cf7d219a13e1a85";
const LEGACY_IMPLEMENTATION_SLOT = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
const MOC_EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

function mocWord(value: bigint | number | string): `0x${string}` {
  return `0x${BigInt(value).toString(16).padStart(64, "0")}`;
}

function accounting(collateral = 200n * WAD): string[] {
  const price = 50_000n * WAD;
  const supply = 2_000_000n * WAD;
  const locked = supply * WAD / price;
  return [
    "0xfaf8b802c934af857b58471b6daa66dc5d8a7d07", "0xe348149646f721ff5e5eb47692299b3796d0b7ed",
    "0x437221b50b0066186e58412b0ba940441a7b7df5", "0xa7e86af8eb19e3dab8e7353cb27d286372aac87d",
    "0xce2a128cc73e5d98355aafb2595647f2d3171faa", "0xf773b590af754d597770937fa8ea7abdf2668370",
    "0xb9c42efc8ec54490a37ca91c423f7285fa01e257", "0xe700691da7b9851f2f35f8b8182c69c53ccad9db",
    "0xe2927a0620b82a66d67f678fc9b826b0e01b1bfd",
    collateral, collateral, collateral, supply, supply, price, 0n, locked,
    collateral > locked ? collateral - locked : 0n, collateral * WAD / locked,
    3, 0, supply, 104n * WAD / 100n, 1, WAD, WAD, 0, 15n * WAD / 10n,
    INRATE, INRATE_IMPLEMENTATION, 4, 10, 15n * 10n ** 14n, 10n ** 15n,
  ].map((value, i) => i === 15 ? `${mocWord(price)}${mocWord(1).slice(2)}${mocWord(250).slice(2)}` : mocWord(value));
}

function mocNetwork(
  values = accounting(),
  blockOverrides: Partial<{ number: number; timestamp: number; hash: string }> = {},
): AdapterNetworkSpec {
  const rpc: Record<string, string | null> = {};
  const key = (method: string, contract: string, data = "") => `${method}:rootstock:${contract}:${data}`;
  ([
    [MOC, LEGACY_IMPLEMENTATION_SLOT], [STATE, LEGACY_IMPLEMENTATION_SLOT],
    [CONNECTOR, LEGACY_IMPLEMENTATION_SLOT], [MOC_ORACLE, MOC_EIP1967_IMPLEMENTATION_SLOT],
  ] as const).forEach(([c, s], i) => { rpc[key("eth_getStorageAt", c, s)] = values[i]!; });
  const calls: Array<[string, string, number]> = [
    [STATE, "0x83f3084f", 4], [CONNECTOR, "0x53428253", 5], [CONNECTOR, "0x12529f1f", 6], [CONNECTOR, "0x99c6fe73", 7],
    [STATE, "0xd298d9c9", 8], [STATE, "0x96e4a037", 9], [STATE, "0x8bd11355", 10], [STATE, "0xdf3d90b3", 12],
    [DOC, "0x18160ddd", 13], [STATE, "0x8300df49", 14], [MOC_ORACLE, "0x330227bf", 15], [STATE, "0x118fe752", 16],
    [STATE, "0xc94750a8", 17], [STATE, "0xc4ee19ea", 18], [STATE, "0xc19d93fb", 19], [MOC, "0x5c975abb", 20],
    [STATE, "0xa8ba1d18", 21], [STATE, "0x7f19c56f", 22], [STATE, "0x9214fa4d", 23], [STATE, "0x06bdce8c", 24],
    [STATE, "0xf715e293", 25], [STATE, `0x04bda17f${"5832".padEnd(64, "0")}`, 26], [STATE, "0xe480e5b9", 27],
    [CONNECTOR, "0xffb69130", 28], [INRATE, "0xbfac83c2", 30], [INRATE, "0x72690459", 31],
    [INRATE, `0xd795d141${(4n).toString(16).padStart(64, "0")}`, 32], [INRATE, `0xd795d141${(10n).toString(16).padStart(64, "0")}`, 33],
  ];
  for (const [c, d, i] of calls) rpc[key("eth_call", c, d)] = values[i]!;
  rpc[key("eth_getStorageAt", INRATE, LEGACY_IMPLEMENTATION_SLOT)] = values[29]!;
  rpc[key("eth_getBalance", MOC)] = values[11]!;
  return {
    chains: { rootstock: "https://public-node.rsk.co" },
    block: { number: blockOverrides.number ?? BLOCK_NUMBER, timestamp: blockOverrides.timestamp ?? now - 30, hash: blockOverrides.hash ?? BLOCK_HASH },
    rpc,
  };
}

const runMoc = (values = accounting(), blockOverrides: Partial<{ number: number; timestamp: number; hash: string }> = {}) =>
  runAdapter("moc-doc", "doc-money-on-chain", { network: mocNetwork(values, blockOverrides), nowSec: now });

const rpcRequest = (v: unknown): { method?: unknown; params?: unknown[] } | null =>
  typeof v === "object" && v !== null && "method" in v
    ? { method: v.method, params: "params" in v && Array.isArray(v.params) ? v.params : undefined }
    : null;

const mutateClosingBlock = (v: unknown): unknown =>
  typeof v === "object" && v !== null && "result" in v && typeof v.result === "object" && v.result !== null
    ? { ...v, result: { ...v.result, hash: `0x${"cd".repeat(32)}` } }
    : v;

describe("MoC DOC accounted rBTC", () => {
  it("proves complete canonical collateral and preserves senior DOC/junior BPRO accounting", async () => {
    const { result, network } = await runMoc();
    expect(result.slices).toEqual([expectedSlice("moc-doc:rbtc", "Rootstock BTC (rBTC) collateral", 100, "medium")]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable", totalReserveUsd: 10_000_000, supplyUsd: 2_000_000, collateralizationRatio: 5,
      details: { docLockedRbtcRaw: (40n * WAD).toString(), juniorBproResidualRbtcRaw: (160n * WAD).toString() },
      redemption: { capacityUsd: 2_000_000, feeBps: 15, routeStatus: "open" },
    });
    expectWarnings(result, []);
    expect(network.rpcCalls.every((call) => call.block === "0x100")).toBe(true);
  });

  it("does not count unaccounted rBTC donations as backing", async () => {
    const values = accounting();
    values[11] = mocWord(250n * WAD);
    expect((await runMoc(values)).result.metadata?.totalReserveUsd).toBe(10_000_000);
  });

  it("caps missing custody collateral and degrades rather than hiding insolvency", async () => {
    const values = accounting();
    values[11] = mocWord(20n * WAD);
    const { result } = await runMoc(values);
    expect(result.metadata?.collateralizationRatio).toBe(0.5);
    expectWarnings(result, ["moc-doc-custody-deficit", "reserve-undercollateralized"]);
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "degraded" });
  });

  it("retains a valid undercollateralized state as degraded evidence", async () => {
    const { result } = await runMoc(accounting(20n * WAD));
    expect(result.metadata?.collateralizationRatio).toBe(0.5);
    expect(result.metadata?.details).toMatchObject({ juniorBproResidualRbtcRaw: "0" });
    expectWarningEffect(result, "reserve-undercollateralized", "degraded");
  });

  it.each([
    [0, mocWord(1), "implementation"],
    [0, mocWord("0x8cf0035b1d1bcd6821f563b3db0530ef59c5d226"), "implementation"],
    [1, mocWord("0xf65be577b252a41887e2f1a19b576a0925201186"), "implementation"],
    [7, mocWord(1), "identity"],
    [13, mocWord(WAD), "accounting state"],
    [16, mocWord(1), "reconcile"],
    [26, mocWord(1), "accounting state"],
    [15, `${mocWord(50_000n * WAD)}${mocWord(0).slice(2)}${mocWord(250).slice(2)}`, "oracle"],
    [28, mocWord(1), "MoCInrate identity"],
    [29, mocWord(1), "MoCInrate implementation"],
    [30, mocWord(99), "transaction types"],
    [32, mocWord(WAD), "commission rate"],
  ])("fails closed for invalid read %i", async (index, value, error) => {
    const values = accounting();
    values[index as number] = value;
    await expect(runMoc(values)).rejects.toThrow(String(error));
  });

  it("degrades paused state and withholds executable capacity", async () => {
    const values = accounting();
    values[20] = mocWord(1);
    const { result } = await runMoc(values);
    expectWarnings(result, ["moc-doc-protocol-state"]);
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "paused" });
  });

  it.each([48n * WAD, 60n * WAD])("withholds capacity at or below protection even above liquidation coverage", async (collateral) => {
    const { result } = await runMoc(accounting(collateral));
    expectWarnings(result, ["moc-doc-protection-mode"]);
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "degraded" });
  });

  it("permits capacity strictly above protection coverage", async () => {
    const { result } = await runMoc(accounting(60n * WAD + WAD / 100n));
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 2_000_000, routeStatus: "open" });
  });

  it("rejects reorged or stale block evidence", async () => {
    const network = installAdapterNetwork(mocNetwork());
    const baseFetch = network.fetchSpy.getMockImplementation();
    if (!baseFetch) throw new Error("missing harness fetch implementation");
    network.fetchSpy.mockImplementation(async (input, init) => {
      const rawBody = typeof init?.body === "string" ? init.body : null;
      const requestBody = rawBody ? JSON.parse(rawBody) as unknown : null;
      const response = await baseFetch(input, init);
      if (!requestBody) return response;
      const responseBody = await response.clone().json() as unknown;
      const mutate = (entry: unknown, index: number): unknown => {
        const request = rpcRequest(Array.isArray(requestBody) ? requestBody[index] : requestBody);
        if (
          request?.method === "eth_getBlockByNumber"
          && request.params?.[0] === `0x${BLOCK_NUMBER.toString(16)}`
        ) {
          return mutateClosingBlock(entry);
        }
        return entry;
      };
      const mutated = Array.isArray(responseBody)
        ? responseBody.map(mutate)
        : mutate(responseBody, 0);
      return Response.json(mutated);
    });
    await expect(runAdapter("moc-doc", "doc-money-on-chain", { network, nowSec: now }))
      .rejects.toThrow("pinned block changed");
    await expect(runMoc(accounting(), { timestamp: now - 601 })).rejects.toThrow("stale/future");
  });
});

const DEBT = "0x94dc79ce9c515ba4ae4d195da8e6ab86c69bfc38";
const USDC = "0xabbb91c0617090f0028bdc27597cd0d038f3a833";
const ETH = "0x4effb5813271699683c25c734f4dabc45b363709";
const A_USDC = "0x0000000000000000000000000000000000000011";
const A_ETH = "0x0000000000000000000000000000000000000012";
const A_DEBT = "0x0000000000000000000000000000000000000013";
const ORACLE = "0x0000000000000000000000000000000000000021";
const SOURCE = "0x0000000000000000000000000000000000000022";
const VARIABLE = "0x0000000000000000000000000000000000000023";
const ALICE = "0x0000000000000000000000000000000000000031";
const BOB = "0x0000000000000000000000000000000000000032";
const CLOSED = "0x0000000000000000000000000000000000000033";
const NOW = 1_788_981_386;
const URL = `https://api.sodax.com/v1/be/moneymarket/asset/${DEBT}/borrowers?offset=0&limit=128`;
function reserveData(aToken: string, decimals: number): string {
  const words = Array<bigint>(15).fill(0n);
  words[0] = BigInt(decimals) << 48n;
  words[8] = BigInt(aToken);
  words[10] = BigInt(VARIABLE);
  return `0x${words.map((w) => w.toString(16).padStart(64, "0")).join("")}`;
}
function network(overrides: { borrowers?: string[]; scaledTotal?: bigint; ethPrice?: bigint; timestamp?: number; extraReserve?: string; slowSourceReserve?: string; slowSourceTimestamp?: number } = {}): AdapterNetworkSpec {
  const reserves = [DEBT, USDC, ETH, ...(overrides.extraReserve ? [overrides.extraReserve] : [])];
  return {
    block: { number: 78_947_506, timestamp: NOW },
    json: { [URL]: { borrowers: overrides.borrowers ?? [ALICE, BOB, CLOSED], total: (overrides.borrowers ?? [ALICE, BOB, CLOSED]).length } },
    rpc: {
      "getReservesList()": encodeAbiParameters([{ type: "address[]" }], [reserves as `0x${string}`[]]),
      "getPriceOracle()": ORACLE,
      "getReserveData(address)": ({ data }) => {
        const reserve = `0x${data.slice(-40)}`;
        return reserveData(reserve === USDC ? A_USDC : reserve === DEBT ? A_DEBT : A_ETH, reserve === USDC ? 6 : 18);
      },
      "scaledTotalSupply()": overrides.scaledTotal ?? 3n * WAD,
      "scaledBalanceOf(address)": ({ data }) => data.endsWith(ALICE.slice(2)) ? WAD : data.endsWith(BOB.slice(2)) ? 2n * WAD : 0n,
      "BASE_CURRENCY_UNIT()": 100_000_000n,
      "getAssetPrice(address)": ({ data }) => data.endsWith(ETH.slice(2)) ? overrides.ethPrice ?? 2000n * 100_000_000n : 100_000_000n,
      "getSourceOfAsset(address)": ({ data }) => overrides.slowSourceReserve === `0x${data.slice(-40)}`
        ? "0xb4e83e2521c27da46b40d4990ad91157394d7c23"
        : SOURCE,
      "latestTimestamp()": overrides.timestamp ?? NOW,
      ...(overrides.slowSourceTimestamp != null
        ? { ["0xb4e83e2521c27da46b40d4990ad91157394d7c23:latestTimestamp()"]: BigInt(overrides.slowSourceTimestamp) }
        : {}),
      [`${A_USDC}:balanceOf(address)`]: ({ data }) => data.endsWith(ALICE.slice(2)) ? 100_000_000n : 300_000_000n,
      [`${A_ETH}:balanceOf(address)`]: WAD / 10n,
      [`${A_DEBT}:balanceOf(address)`]: 0n,
      "totalSupply()": 10n * WAD,
    },
  };
}
const run = (spec = network()) => runAdapter("sodax-sonic", "bnusd-balanced", { network: installAdapterNetwork(spec), nowSec: NOW });
const FIXED_SOURCE = "0x79fa150c700adeaf618475e8cb17933e7a9c3214";
const FIXED_CODE = "0x6080604052348015600e575f5ffd5b50600436106044575f3560e01c8063313ce56714604857806350d25bcd14605c578063b15b37a514606c578063fcab1819146073575b5f5ffd5b604051600881526020015b60405180910390f35b5f545b6040519081526020016053565b605f5f5481565b6001605f56fea2646970667358221220f08e076d17e100786032c4baefdd8213b917a901e65779644f832b8f795cb2cb64736f6c634300081c0033";

describe("sodax-sonic", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("aggregates active borrowers, preserves tracked identities and withholds an unproven global ratio", async () => {
    const { result, network: observed } = await run();
    expect(result.slices).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: `sodax-sonic:${USDC}`, coinId: "usdc-circle", pct: 50 }),
      expect.objectContaining({ sourceKey: `sodax-sonic:${ETH}`, pct: 50 }),
    ]));
    expect(result.metadata).toMatchObject({ totalReserveUsd: 800, unknownExposurePct: 0, supplyCoverageComplete: false, observedBlock: { number: 78_947_506 }, details: { activeBorrowerCount: 2, borrowerCensusComplete: true } });
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expectWarningEffect(result, "supply-inventory-unverified", "info");
    expect(result.metadata?.details?.omittedSupplyChains).toEqual(expect.arrayContaining(["icon", "archway", "havah", "injective"]));
    expect(observed.rpcCalls.filter((c) => c.selector === "0x70a08231").every((c) => !c.data.endsWith(CLOSED.slice(2)) && c.block === `0x${(78_947_506).toString(16)}`)).toBe(true);
  });

  it("rejects a missing positive borrower even when the indexer calls its page complete", async () => {
    await expect(run(network({ borrowers: [ALICE, CLOSED] }))).rejects.toThrow("scaled debt does not reconcile");
  });

  it("rejects duplicate candidates instead of letting duplicated debt mask a missing borrower", async () => {
    await expect(run(network({ borrowers: [ALICE, ALICE, ALICE] }))).rejects.toThrow("duplicate borrower");
  });

  it("fails closed on an unpriced positive reserve rather than normalize away missing value", async () => {
    await expect(run(network({ ethPrice: 0n }))).rejects.toThrow("unpriced positive reserve");
  });

  it("retains the measured composition but degrades stale nonzero oracle observations", async () => {
    const { result } = await run(network({ timestamp: NOW - 3601 }));
    expect(result.metadata?.totalReserveUsd).toBe(800);
    expectWarningEffect(result, "sodax-oracle-stale", "degraded");
  });

  it("quantifies a newly discovered unreviewed reserve rather than omit it", async () => {
    const extra = "0x0000000000000000000000000000000000000041";
    const { result } = await run(network({ extraReserve: extra }));
    expect(result.slices.find((s) => s.sourceKey === `sodax-sonic:${extra}`)?.coinId).toBeUndefined();
    expect(result.metadata?.unknownExposurePct).toBeCloseTo(0.2 / 800.2 * 100);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(800.2);
  });

  it("applies the calibrated multi-hour budget to the slow SODA/USD oracle source while fast feeds keep the one-hour ceiling", async () => {
    const extra = "0x0000000000000000000000000000000000000042";
    const withinSlowBudget = await run(network({
      extraReserve: extra,
      slowSourceReserve: extra,
      slowSourceTimestamp: NOW - 5 * 3600,
      timestamp: NOW - 3601,
    }));
    // Only the fast feed (SOURCE, one-hour budget) degrades for USDC and ETH;
    // the slow SODA/USD source at five hours old is inside its calibrated
    // ceiling, so no stale warning names the slow-sourced reserve.
    const staleWarnings = withinSlowBudget.result.warnings?.filter((warning) => warning.code === "sodax-oracle-stale") ?? [];
    expect(staleWarnings).toHaveLength(2);
    expect(staleWarnings.every((warning) => !warning.message.includes(extra))).toBe(true);

    const stuckSlowFeed = await run(network({ extraReserve: extra, slowSourceReserve: extra, slowSourceTimestamp: NOW - 25 * 3600 }));
    expect(stuckSlowFeed.result.warnings?.filter((warning) => warning.code === "sodax-oracle-stale")).toHaveLength(1);
    expectWarningEffect(stuckSlowFeed.result, "sodax-oracle-stale", "degraded");
  });

  it("accepts the reviewed immutable oracle without inventing an update timestamp", async () => {
    const spec = network();
    spec.rpc!["getSourceOfAsset(address)"] = FIXED_SOURCE;
    spec.code = { [FIXED_SOURCE]: FIXED_CODE };
    spec.json!["https://coins.llama.fi/prices/current/coingecko:usd-coin"] = {
      coins: { "coingecko:usd-coin": { price: 1, timestamp: NOW, confidence: 0.99 } },
    };
    const { result } = await run(spec);
    expect(result.metadata?.totalReserveUsd).toBe(800);
    expect(result.warnings?.some((w) => w.code === "sodax-oracle-stale")).toBe(false);
  });

  it("rejects code drift instead of extending the immutable-oracle exception to another implementation", async () => {
    const spec = network();
    spec.rpc!["getSourceOfAsset(address)"] = FIXED_SOURCE;
    spec.code = { [FIXED_SOURCE]: "0x6000" };
    await expect(run(spec)).rejects.toThrow("reviewed oracle code drift");
  });

  it("prices the fixed-constant USDT oracle leg with the live DefiLlama quote", async () => {
    const spec = network();
    spec.rpc!["getSourceOfAsset(address)"] = ({ data }) => data.endsWith(USDC.slice(2)) ? FIXED_SOURCE : SOURCE;
    spec.code = { [FIXED_SOURCE]: FIXED_CODE };
    spec.json!["https://coins.llama.fi/prices/current/coingecko:usd-coin"] = {
      coins: { "coingecko:usd-coin": { price: 1.05, timestamp: NOW, confidence: 0.99 } },
    };
    const { result } = await run(spec);

    // USDC valued at the DefiLlama 1.05 quote (420) instead of the immutable $1
    // constant (400); ETH keeps its normal oracle price (400).
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(820);
    expect(result.metadata?.details).toMatchObject({
      priceSources: expect.arrayContaining([
        expect.objectContaining({ reserve: USDC, kind: "defillama", priceInsensitive: false }),
      ]),
    });
  });

  it("keeps the reviewed constant as a flagged price-insensitive fallback when no DefiLlama quote is available", async () => {
    const spec = network();
    spec.rpc!["getSourceOfAsset(address)"] = ({ data }) => data.endsWith(USDC.slice(2)) ? FIXED_SOURCE : SOURCE;
    spec.code = { [FIXED_SOURCE]: FIXED_CODE };
    spec.json!["https://coins.llama.fi/prices/current/coingecko:usd-coin"] = { coins: {} };
    const { result } = await run(spec);

    expect(result.metadata?.totalReserveUsd).toBe(800);
    expect(result.metadata?.details).toMatchObject({
      priceSources: expect.arrayContaining([
        expect.objectContaining({ reserve: USDC, kind: "oracle", priceInsensitive: true }),
      ]),
    });
  });
});

const USDAI_ADDRESSES = {
  hub: "0x0A1a1A107E45b7Ced86833863f482BC5f4ed82EF",
  baseToken: "0x46850aD61C2B7d64d08c9C754F45254596696984",
  implementation: "0xe6ee2cd3e4f2b3844689aa1be176e4dff744a6f9",
  otherToken: "0x00000000000000000000000000000000000000ab",
} as const;

const TOTAL_SUPPLY = 200_750_740_926_947_878_099_813_249n;
const BRIDGED_SUPPLY = 2_135_653_492_985_000_000_000_000n;
const PYUSD_BALANCE = 202_886_394_432_337n;
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const BALANCE_CALL = `0x70a08231${USDAI_ADDRESSES.hub.slice(2).toLowerCase().padStart(64, "0")}`;
const MALFORMED_BOOL = `0x${"12".repeat(33)}`;


function usdaiNetwork(overrides: {
  baseToken?: string;
  balance?: bigint;
  totalSupply?: bigint;
  bridgedSupply?: bigint;
  paused?: bigint | string;
  implementation?: string;
} = {}): AdapterNetworkSpec {
  return {
    rpc: {
      [`${USDAI_ADDRESSES.hub}:0xc55dae63`]: overrides.baseToken ?? USDAI_ADDRESSES.baseToken,
      [`${USDAI_ADDRESSES.baseToken}:${BALANCE_CALL}`]: overrides.balance ?? PYUSD_BALANCE,
      [`${USDAI_ADDRESSES.hub}:0x18160ddd`]: overrides.totalSupply ?? TOTAL_SUPPLY,
      [`${USDAI_ADDRESSES.hub}:0x11c301e0`]: overrides.bridgedSupply ?? BRIDGED_SUPPLY,
      [`${USDAI_ADDRESSES.hub}:0x5c975abb`]: overrides.paused ?? 0n,
      [`${USDAI_ADDRESSES.hub}:${IMPLEMENTATION_SLOT}`]: overrides.implementation ?? USDAI_ADDRESSES.implementation,
    },
  };
}

const runUsdai = adapterFixture("usdai-hub", "usdai-usd-ai", 1_757_000_000);

async function fetchUsdaiFixture(overrides: Parameters<typeof usdaiNetwork>[0] = {}) {
  return runUsdai(usdaiNetwork(overrides));
}

describe("usdai-hub adapter", () => {
  it("emits the measured 100% PYUSD slice and complete bridge-safe liability", async () => {
    const { result } = await fetchUsdaiFixture();

    expect(result.slices).toEqual([
      {
        name: "PYUSD held by the canonical USDai hub",
        pct: 100,
        risk: "low",
        coinId: "pyusd-paypal",
        depType: "collateral",
      },
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      totalSupplyRaw: TOTAL_SUPPLY.toString(),
      supplyUsd: 202_886_394.41993288,
      totalReserveUsd: 202_886_394.432337,
      collateralizationRatio: expect.closeTo(1.000000000061126, 12),
      details: {
        bridgedSupplyRaw: BRIDGED_SUPPLY.toString(),
        bridgeSafeLiabilityRaw: (TOTAL_SUPPLY + BRIDGED_SUPPLY).toString(),
        paused: false,
      },
      redemption: {
        capacityUsd: 202_886_394.432337,
        capacityKind: "live-direct",
        freshnessKind: "same-run-onchain",
        routeStatus: "open",
        routeStatusSource: "onchain",
        holderEligibility: "any-holder",
      },
    });
  });

  it("keeps bridge-safe coverage at one while a transfer advances the head", async () => {
    let head = 100;
    const spec = usdaiNetwork({ balance: 100_000000n, totalSupply: 100n * 10n ** 18n, bridgedSupply: 0n });
    spec.block = { number: 100, timestamp: 1_757_000_000 };
    spec.rpc!["eth_getBlockByNumber:latest"] = () => ({ number: head++, timestamp: 1_757_000_000 });
    spec.rpc![`${USDAI_ADDRESSES.hub}:0x18160ddd`] = ({ block }) => {
      const tag = typeof block === "string" ? block : "blockNumber" in block ? block.blockNumber : null;
      const number = tag === "latest" ? head : tag ? Number.parseInt(tag.slice(2), 16) : Number.NaN;
      head += 1;
      return (number === 100 ? 100n : 80n) * 10n ** 18n;
    };
    spec.rpc![`${USDAI_ADDRESSES.hub}:0x11c301e0`] = ({ block }) =>
      (block === "0x64" ? 0n : 20n) * 10n ** 18n;
    const { result, network } = await runUsdai(spec);
    expect(head).toBeGreaterThan(100);
    expect(result.metadata).toMatchObject({
      collateralizationRatio: 1,
      supplyUsd: 100,
      observedBlock: { chain: "arbitrum", number: 100, timestamp: 1_757_000_000 },
    });
    expect(network.rpcCalls.some((call) => call.method === "eth_getStorageAt")).toBe(true);
    expect(new Set(network.rpcCalls.map((call) => call.block))).toEqual(new Set(["0x64"]));
  });

  it("retains the original implementation and adverse pause when latest crosses an upgrade", async () => {
    const spec = usdaiNetwork();
    spec.block = { number: 100, timestamp: 1_757_000_000 };
    spec.rpc![`${USDAI_ADDRESSES.hub}:${IMPLEMENTATION_SLOT}`] = ({ block }) =>
      block === "0x64" ? USDAI_ADDRESSES.implementation : USDAI_ADDRESSES.otherToken;
    spec.rpc![`${USDAI_ADDRESSES.hub}:0x5c975abb`] = ({ block }) => block === "0x64" ? 1n : 0n;
    const { result } = await runUsdai(spec);
    expect(result.metadata?.details).toMatchObject({ implementationAddress: USDAI_ADDRESSES.implementation, paused: true });
    expect(result.metadata?.redemption?.routeStatus).toBe("paused");
    expectAdapterWarning(result, "route-paused", "degraded");
  });

  it("withholds the observation when its numeric supply read is unavailable", async () => {
    const spec = usdaiNetwork();
    spec.block = { number: 100, timestamp: 1_757_000_000 };
    spec.rpc![`${USDAI_ADDRESSES.hub}:0x18160ddd`] = ({ block }) => block === "latest" ? TOTAL_SUPPLY : null;
    await expect(runUsdai(spec))
      .rejects.toThrow("totalSupply() returned malformed");
  });

  it("fails closed when baseToken() does not resolve to the pinned PYUSD", async () => {
    await expect(fetchUsdaiFixture({ baseToken: USDAI_ADDRESSES.otherToken })).rejects.toThrow("baseToken() identity mismatch");
  });

  it("fails closed when the implementation slot drifts", async () => {
    await expect(fetchUsdaiFixture({ implementation: USDAI_ADDRESSES.otherToken })).rejects.toThrow("EIP-1967 implementation identity mismatch");
  });

  it("publishes PYUSD below bridge-safe liabilities as degraded", async () => {
    const { result } = await fetchUsdaiFixture({ balance: PYUSD_BALANCE - 20_000n });
    expect(result.slices[0].pct).toBe(100);
    expect(result.metadata?.collateralizationRatio).toBeLessThan(1);
    expectAdapterWarning(result, "reserve-undercollateralized", "degraded");
  });

  it("preserves redemption telemetry and marks a paused hub as paused", async () => {
    const { result } = await fetchUsdaiFixture({ paused: 1n });

    expect(result.slices).toHaveLength(1);
    expect(result.metadata?.redemption).toMatchObject({
      routeStatus: "paused",
      routeStatusSource: "onchain",
      routeStatusReason: "USDai hub paused() returned true on-chain",
      capacityUsd: 202_886_394.432337,
    });
    expect(result.metadata?.details).toMatchObject({ paused: true });
    expectAdapterWarning(result, "route-paused", "degraded");
  });

  it("rejects malformed ABI payloads instead of publishing a partial snapshot", async () => {
    await expect(fetchUsdaiFixture({ paused: MALFORMED_BOOL })).rejects.toThrow("paused() returned malformed bool payload");
  });

  it("retains bridged liabilities when canonical supply is zero", async () => {
    const { result } = await fetchUsdaiFixture({ totalSupply: 0n });
    expect(result.metadata?.supplyUsd).toBe(Number(BRIDGED_SUPPLY) / 1e18);
  });

  it("publishes zero total liabilities without inventing a ratio", async () => {
    const { result } = await fetchUsdaiFixture({ totalSupply: 0n, bridgedSupply: 0n });
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.warnings).toContainEqual(expect.objectContaining({ effect: "degraded" }));
  });
});
