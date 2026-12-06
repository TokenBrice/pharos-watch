import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adaptRiverProtocolInfo } from "../river-protocol-info";
import { validateAdapterOutput } from "../validate";
import { getReserveAdapter } from "../index";
import type { AdapterContext } from "../types";
import {
  expectValidAdapterOutput,
  runAdapter,
  type AdapterNetworkSpec,
  type AdapterRpcValue,
  expectWarningEffect,
  installAdapterNetwork,
} from "./reserve-adapter.test-support";
import { LIVE_RESERVE_ADAPTER_DEFINITIONS } from "@shared/lib/live-reserve-adapters";
import { adaptBtcfi, fetchBtcfiReserves } from "../btcfi";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { BTCFI_HANDLER_ROWS, BTCFI_MARKET_ROWS } from "./reserve-adapter-payloads.test-support";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { adaptAxisIssuerClasses } from "../axis-issuer-classes";
import { adaptAvantReserves, type AvantPayload } from "../avant-reserves-api";
import { adaptFalconTransparency, type FalconTransparencyResponse } from "../falcon";
import { resolveRedemptionCapacity } from "../../../lib/redemption-backstop/capacity";
import { liveSnapshot } from "../../../lib/__tests__/redemption-backstop-sources.test-support";

const capture = readGzipJsonFixture<{ payload: AvantPayload }>(new URL("./fixtures/avant-metrics-2026-09-30.json.gz", import.meta.url));

// The real catalog endpoint for satusd-river.
const RIVER_ENDPOINT = "https://api.riverai.inc/protocol-info";
const SATOSHI_APP_BY_CHAIN: Record<string, string> = {
  ethereum: "0xb8374e4dff99202292da2fe34425e1de665b67e6",
  base: "0x9a3c724ee9603a7550499be73dc743b371811dd3",
};
const SATUSD_BY_CHAIN: Record<string, string> = {
  ethereum: "0x1958853a8be062dc4f401750eb233f5850f0d0d2",
  base: "0x70654aad8b7734dc319d0c3608ec7b32e03fa162",
};
const BOB_SATUSD = "0xecf21b335b41f9d5a89f6186a99c19a3c467871f";
const TROVE_MANAGER_BY_CHAIN: Record<string, string[]> = {
  ethereum: ["0xb97e6219b0836e21ae671358e746f03dcdbcb6d8", "0xc03403dd8f27cefa314fc109d26777c81b0de895"],
  base: ["0xddac7d4e228c205197fe9961865ffe20173de56b"],
};
const ONE = 10n ** 18n;
const REDEMPTION_FEE_FLOOR = ONE / 200n; // 0.5%
const NOW_SEC = 1_776_290_400 + 3_600;

const DEBT_TOKEN_SELECTOR = "0xf8d89898";
const GLOBAL_SYSTEM_BALANCES_SELECTOR = "0x716c53c2";
const GET_TCR_SELECTOR = "0xb620115d";
const TROVE_MANAGER_COUNT_SELECTOR = "0x679df0d9";
const TROVE_MANAGERS_SELECTOR = "0x3b707478";
const REDEMPTION_RATE_WITH_DECAY_SELECTOR = "0xc52861f2";
const MCR_SELECTOR = "0x794e5724";
const SUNSETTING_SELECTOR = "0x9484fb8e";

const abiWord = (value: bigint) => value.toString(16).padStart(64, "0");

const RIVER_PAYLOAD = {
  tvl: 250_000_000,
  circulatingSupply: 159_000_000,
  tvlData: [{ timestamp: 1_776_290_400, value: 250_000_000 }],
  circulatingData: [{ timestamp: 1_776_290_400, value: 159_000_000 }],
};

interface RiverChainState {
  debtToken?: string;
  totalDebt: bigint;
  tcr: bigint;
  troveManagers: string[];
  branchDebtToken?: string;
  rates: bigint[];
  mcrs: bigint[];
  sunsetting: boolean[];
  fail?: boolean;
}

function defaultChainState(chain: string): RiverChainState {
  const troveManagers = TROVE_MANAGER_BY_CHAIN[chain] ?? [];
  return {
    totalDebt: chain === "ethereum" ? 100_000n * ONE : 9_000_000n * ONE,
    tcr: 3n * ONE,
    troveManagers,
    rates: troveManagers.map(() => REDEMPTION_FEE_FLOOR),
    mcrs: troveManagers.map(() => (11n * ONE) / 10n),
    sunsetting: troveManagers.map(() => false),
  };
}

/**
 * Wire the protocol-info JSON payload plus the same-run Satoshi app and branch
 * reads per chain. `fail` reverts the chain's app `debtToken()` so the whole
 * chain drops, exactly like an unreachable RPC would.
 */
function riverNetwork(
  chains: Record<string, Partial<RiverChainState>>,
  payload: object = RIVER_PAYLOAD,
): AdapterNetworkSpec {
  const rpc: Record<string, AdapterRpcValue> = {};
  // Both pinned chains are primed with defaults; per-test entries override.
  const chainStates: Record<string, Partial<RiverChainState>> = { ethereum: {}, base: {}, ...chains };
  for (const [chain, overrides] of Object.entries(chainStates)) {
    const state: RiverChainState = { ...defaultChainState(chain), ...overrides };
    const app = SATOSHI_APP_BY_CHAIN[chain];
    const satUsd = SATUSD_BY_CHAIN[chain];
    rpc[`${app}:${DEBT_TOKEN_SELECTOR}`] = state.fail ? null : state.debtToken ?? satUsd;
    rpc[`${app}:${GLOBAL_SYSTEM_BALANCES_SELECTOR}`] = `0x${abiWord(ONE)}${abiWord(state.totalDebt)}`;
    rpc[`${app}:${GET_TCR_SELECTOR}`] = state.tcr;
    rpc[`${app}:${TROVE_MANAGER_COUNT_SELECTOR}`] = BigInt(state.troveManagers.length);
    // troveManagers(uint256): unused slots above the reported count revert as
    // failed optional members; anything past the speculative window is a tripwire.
    rpc[`${app}:${TROVE_MANAGERS_SELECTOR}`] = ({ data }) => {
      const index = Number(BigInt(`0x${data.slice(10)}`));
      if (index >= 12) throw new Error(`Unexpected manager slot ${index}`);
      return state.troveManagers[index] ?? null;
    };
    state.troveManagers.forEach((manager, index) => {
      rpc[`${manager}:${DEBT_TOKEN_SELECTOR}`] = state.branchDebtToken ?? satUsd;
      rpc[`${manager}:${REDEMPTION_RATE_WITH_DECAY_SELECTOR}`] = state.rates[index];
      rpc[`${manager}:${MCR_SELECTOR}`] = state.mcrs[index];
      rpc[`${manager}:${SUNSETTING_SELECTOR}`] = state.sunsetting[index];
    });
  }
  return { json: { [RIVER_ENDPOINT]: payload }, rpc };
}

/** Real catalog coin, restricted to the ethereum/base/bob contracts under test. */
function runRiver(network: AdapterNetworkSpec, options: { signal?: AbortSignal; ctx?: AdapterContext } = {}) {
  return runAdapter("river-protocol-info", "satusd-river", {
    network,
    nowSec: NOW_SEC,
    coin: {
      contracts: [
        { chain: "ethereum", address: SATUSD_BY_CHAIN.ethereum, decimals: 18 },
        { chain: "base", address: SATUSD_BY_CHAIN.base, decimals: 18 },
        // Not in the pinned Satoshi app registry — must never be probed.
        { chain: "bob", address: BOB_SATUSD, decimals: 18 },
      ],
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.ctx ? { ctx: options.ctx } : {}),
  });
}

describe("adaptRiverProtocolInfo", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("maps aggregate River TVL telemetry as proof-class collateral context", () => {
    const result = adaptRiverProtocolInfo({
      tvl: 300_000_000,
      circulatingSupply: 150_000_000,
      chainCirculating: [{ chain: "Base", circulating: 100_000_000 }],
      tvlData: [{ chainId: 8453, timestamp: "1776290400", value: 120_000_000 }],
      circulatingData: [{ chainId: 8453, timestamp: "1776290400", value: 30_000_000 }],
    });

    expect(result.slices).toEqual([
      { name: "Aggregate River protocol collateral TVL", pct: 100, risk: "medium" },
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: 1776290400,
      totalReserveUsd: 300_000_000,
      supplyUsd: 150_000_000,
      chainCirculatingCount: 1,
      tvlPointCount: 1,
      circulatingPointCount: 1,
      details: {
        protocolTvlToSupplyRatio: 2,
      },
    });
  });

  it("uses the oldest material point for snapshot timestamp and keeps spread provenance", () => {
    const result = adaptRiverProtocolInfo({
      tvl: 300_000_000,
      circulatingSupply: 150_000_000,
      tvlData: [
        { timestamp: 1_775_000_000, value: 1000 },
        { timestamp: 1_776_000_000, value: 2000 },
      ],
      circulatingData: [
        { timestamp: 1_775_500_000, value: 500 },
        { timestamp: 1_776_500_000, value: 1500 },
      ],
    });

    expect(result.metadata?.sourceTimestamp).toBe(1_775_000_000);
    expect(result.metadata?.freshnessMode).toBe("verified");
    expect(result.metadata?.latestSourceTimestamp).toBe(1_776_500_000);
    expect(result.metadata?.sourceTimestampSpreadSec).toBe(1_500_000);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "source-timestamp-spread",
        effect: "degraded",
      }),
    ]));
  });

  it("publishes a sub-1 TVL-to-supply diagnostic without a coverage shortfall warning", () => {
    const result = adaptRiverProtocolInfo({
      tvl: 640,
      circulatingSupply: 1000,
    });

    expect(result.metadata?.details).toMatchObject({ protocolTvlToSupplyRatio: 0.64 });
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    // Protocol-wide TVL is not satUSD backing, so a sub-1 ratio must not be
    // presented as a reserve-undercollateralized state (R1).
    expect(result.warnings ?? []).toEqual([]);
  });

  it("throws when TVL or circulatingSupply is missing (parse-failure path)", () => {
    expect(() => adaptRiverProtocolInfo({ circulatingSupply: 100 })).toThrow(
      "river-protocol-info missing TVL or circulating supply",
    );
    expect(() => adaptRiverProtocolInfo({ tvl: 100 })).toThrow(
      "river-protocol-info missing TVL or circulating supply",
    );
    expect(() => adaptRiverProtocolInfo({ tvl: 0, circulatingSupply: 100 })).toThrow();
  });

  it("is rejected by validateAdapterOutput when the latest source timestamp is in the future", () => {
    const futureSec = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
    const result = adaptRiverProtocolInfo({
      tvl: 1000,
      circulatingSupply: 500,
      tvlData: [{ timestamp: futureSec, value: 1000 }],
      circulatingData: [{ timestamp: futureSec, value: 500 }],
    });
    const adapter = getReserveAdapter("river-protocol-info") ?? undefined;
    const report = validateAdapterOutput(result, { adapter });
    expect(report.valid).toBe(false);
  });
});

describe("fetchRiverProtocolInfoReserves branch redemption telemetry", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("rejects a string-typed tvl at the payload schema", async () => {
    const network = riverNetwork({ ethereum: {}, base: {} }, { ...RIVER_PAYLOAD, tvl: String(RIVER_PAYLOAD.tvl) });
    await expect(runRiver(network)).rejects.toThrow("river-protocol-info payload invalid.tvl: Invalid input: expected number, received string");
  });

  it("ignores reverting unused manager slots while summing debt and bounding branch fees", async () => {
    const { result } = await runRiver(riverNetwork({ ethereum: {}, base: {} }));

    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 9_100_000,
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
      holderEligibility: "any-holder",
      routeStatus: "open",
      routeStatusSource: "onchain",
      feeBps: 50,
    });
    expect(result.metadata?.details).toMatchObject({
      redeemRoute: {
        proofKind: "satoshi-protocol-branch-trove-debt",
        probedChains: ["ethereum", "base"],
      },
    });
    // Aggregate protocol TVL stays a separate, unrelated reserve figure.
    expect(result.metadata?.totalReserveUsd).toBe(250_000_000);
    expectValidAdapterOutput("river-protocol-info", result);
  });

  it("keeps an original Ethereum pin and a separate Base pin across manager changes", async () => {
    let baseHead = 200;
    const spec = riverNetwork({});
    spec.rpc!["eth_getBlockByNumber:latest"] = ({ chain }) => {
      if (chain === "ethereum") throw new Error("must retain the original Ethereum pin");
      return { number: baseHead++, timestamp: NOW_SEC };
    };
    for (const chain of ["ethereum", "base"]) {
      for (const manager of TROVE_MANAGER_BY_CHAIN[chain]) {
        spec.rpc![`${manager}:${DEBT_TOKEN_SELECTOR}`] = ({ block }) =>
          block === (chain === "ethereum" ? "0x4d" : "0xc8")
            ? SATUSD_BY_CHAIN[chain]
            : "0x1111111111111111111111111111111111111111";
      }
    }
    const { result, network } = await runRiver(spec, {
      ctx: { observedBlock: { chain: "ethereum", number: 77, timestamp: NOW_SEC - 60 } },
    });
    expect(baseHead).toBe(201);
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 9_100_000, feeBps: 50, routeStatus: "open" });
    expect(result.metadata?.observedBlocks).toEqual([
      { chain: "ethereum", number: 77, timestamp: NOW_SEC - 60 },
      { chain: "base", number: 200, timestamp: NOW_SEC },
    ]);
    expect(result.metadata?.details).toMatchObject({ redeemRoute: { chains: [
      { chain: "ethereum", observedBlock: { number: 77, timestamp: NOW_SEC - 60 } },
      { chain: "base", observedBlock: { number: 200, timestamp: NOW_SEC } },
    ] } });
    expect(network.rpcCalls.every((call) =>
      call.block === (call.chain === "ethereum" ? "0x4d" : "0xc8"))).toBe(true);
  });

  it("drops only the chain whose observation pin is unavailable", async () => {
    const spec = riverNetwork({});
    spec.rpc!["base:eth_getBlockByNumber:latest"] = null;
    const { result, network } = await runRiver(spec);
    expect(result.metadata?.redemption?.capacityUsd).toBe(100_000);
    expect(result.metadata?.details).toMatchObject({ redeemRoute: { droppedChains: ["base"] } });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "river-redemption-partial-chain-coverage" }));
    expect(network.rpcCalls.every((call) => call.chain === "ethereum")).toBe(true);
    expect(result.metadata?.observedBlocks).toEqual([
      { chain: "ethereum", number: 23_000_000, timestamp: 1_757_000_000 },
    ]);
  });

  it.each([
    { sourceTimestamp: NOW_SEC - 60, freshnessMode: "verified" },
    { sourceTimestamp: NOW_SEC - 7 * 24 * 60 * 60, freshnessMode: "verified" },
    { sourceTimestamp: undefined, freshnessMode: "unverified" },
  ])("keeps source clocks and bounded debt separate from repaired docs ($sourceTimestamp)", async ({
    sourceTimestamp,
    freshnessMode,
  }) => {
    const points = sourceTimestamp == null ? [] : [{ timestamp: sourceTimestamp }];
    const { result } = await runRiver(riverNetwork({}, {
      tvl: 640,
      circulatingSupply: 1000,
      tvlData: points,
      circulatingData: points,
    }));

    expect(result.metadata?.freshnessMode).toBe(freshnessMode);
    expect(result.metadata?.sourceTimestamp).toBe(sourceTimestamp);
    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 9_100_000,
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
      feeBps: 50,
    });
    expect(result.metadata?.redemption).not.toHaveProperty("sourceTimestamp");
    expect(result.metadata?.details?.protocolTvlToSupplyRatio).toBe(0.64);
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.warnings ?? []).toEqual([]);
  });

  it("never probes a chain without a pinned Satoshi app", async () => {
    const { network } = await runRiver(riverNetwork({ ethereum: {}, base: {} }));

    const probed = [...new Set(network.rpcCalls.map((call) => call.contract))].sort();
    expect(probed).not.toContain(BOB_SATUSD);
    expect(probed).toEqual([
      SATOSHI_APP_BY_CHAIN.base,
      SATOSHI_APP_BY_CHAIN.ethereum,
      ...TROVE_MANAGER_BY_CHAIN.base,
      ...TROVE_MANAGER_BY_CHAIN.ethereum,
    ].sort());
  });

  it("drops a chain whose debtToken() no longer round-trips to the tracked satUSD", async () => {
    const { result } = await runRiver(riverNetwork({
      base: { debtToken: "0x1111111111111111111111111111111111111111" },
    }));

    expect(result.metadata?.redemption?.capacityUsd).toBe(100_000);
    expect(result.metadata?.details).toMatchObject({ redeemRoute: { droppedChains: ["base"] } });
    expect(result.warnings ?? []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "river-redemption-partial-chain-coverage", effect: "info" }),
      ]),
    );
  });

  it("drops a chain with a mismatched branch debt token", async () => {
    const { result } = await runRiver(riverNetwork({
      base: { branchDebtToken: "0x1111111111111111111111111111111111111111" },
    }));

    expect(result.metadata?.redemption?.capacityUsd).toBe(100_000);
    expect(result.metadata?.details).toMatchObject({ redeemRoute: { droppedChains: ["base"] } });
  });

  it("drops a chain whose global TCR sits below its deepest branch MCR", async () => {
    // redeemCollateral() reverts with "Cannot redeem when TCR < MCR".
    const { result } = await runRiver(riverNetwork({
      base: { tcr: (12n * ONE) / 10n, mcrs: [(15n * ONE) / 10n] },
    }));

    expect(result.metadata?.redemption?.capacityUsd).toBe(100_000);
    expect(result.metadata?.details).toMatchObject({ redeemRoute: { droppedChains: ["base"] } });
  });

  it("drops a chain whose branch count outgrows the speculative enumeration window", async () => {
    const { result } = await runRiver(riverNetwork({
      base: { troveManagers: new Array(13).fill(TROVE_MANAGER_BY_CHAIN.base[0]) },
    }));

    expect(result.metadata?.details).toMatchObject({ redeemRoute: { droppedChains: ["base"] } });
  });

  it("keeps verified capacity but omits fees if any chain reports a rate above 100%", async () => {
    const { result } = await runRiver(riverNetwork({
      base: { rates: [ONE + 1n] },
    }));

    expect(result.metadata?.redemption?.capacityUsd).toBe(9_100_000);
    expect(result.metadata?.redemption?.feeBps).toBeUndefined();
  });

  it("accepts TCR exactly equal to the deepest MCR", async () => {
    const { result } = await runRiver(riverNetwork({
      base: { tcr: 3n * ONE, mcrs: [3n * ONE] },
    }));

    expect(result.metadata?.redemption?.capacityUsd).toBe(9_100_000);
  });

  it("carries the highest branch rate across chains rather than the floor", async () => {
    const { result } = await runRiver(riverNetwork({
      base: { rates: [ONE / 20n] }, // 5%
    }));

    expect(result.metadata?.redemption?.feeBps).toBe(500);
  });

  it("publishes the measured zero capacity without claiming the route is open", async () => {
    const { result } = await runRiver(riverNetwork({
      ethereum: { totalDebt: 0n },
      base: { totalDebt: 0n },
    }));

    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 0, feeBps: 50 });
    expect(result.metadata?.redemption?.routeStatus).toBeUndefined();
    expectValidAdapterOutput("river-protocol-info", result);
  });

  it("withholds the whole redemption block when no chain verifies", async () => {
    const { result } = await runRiver(riverNetwork({
      ethereum: { fail: true },
      base: { fail: true },
    }));

    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.metadata?.details?.redeemRoute).toBeUndefined();
    expect(result.warnings ?? []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "river-redemption-unreadable", effect: "info" }),
      ]),
    );
    expectValidAdapterOutput("river-protocol-info", result);
  });

  it("propagates RPC cancellation instead of emitting unreadable telemetry", async () => {
    const controller = new AbortController();
    const error = new DOMException("Cancelled", "AbortError");
    const spec = riverNetwork({ ethereum: {}, base: {} });
    spec.rpc![`${SATOSHI_APP_BY_CHAIN.ethereum}:${DEBT_TOKEN_SELECTOR}`] = () => {
      controller.abort(error);
      throw error;
    };

    await expect(runRiver(spec, { signal: controller.signal })).rejects.toBe(error);
  });
});

describe("adaptBtcfi", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("emits per-symbol BTC slices with canonical risk mapping", () => {
    const result = adaptBtcfi(BTCFI_MARKET_ROWS, BTCFI_HANDLER_ROWS);

    const sliceNames = result.slices.map((s) => s.name).sort();
    expect(sliceNames).toEqual(["BTCB", "CBBTC", "WBTC"]);
    expect(result.slices.every((s) => s.risk === "medium")).toBe(true);
    expect(result.metadata).toMatchObject({
      handlerCount: 4,
      freshnessMode: "not-applicable",
      details: {
        freshnessSource: "protocol-market-and-handler-apis",
      },
    });
  });

  it("does not promote stable borrow value into redemption telemetry without route evidence", () => {
    const result = adaptBtcfi(
      [
        { token_handler_id: 0, deposit_value: "5000" },
        { token_handler_id: 1, deposit_value: "0", borrow_value: "7709211.347405107" },
      ],
      [
        { id: 0, symbol: "WBTC", isStable: false },
        { id: 1, symbol: "BtcUSD", isStable: true },
      ],
    );

    // Stable-row debt is not enough to prove current holder redemption capacity or route availability.
    expect(result.metadata).not.toHaveProperty("redemption");
    expect(LIVE_RESERVE_ADAPTER_DEFINITIONS.btcfi.redemptionTelemetry).toEqual({
      capacity: "none",
      fee: "none",
    });
  });

  it("emits distinct slices per BTC variant with per-symbol attribution", () => {
    const result = adaptBtcfi(
      [
        { token_handler_id: 0, deposit_value: "4000" },
        { token_handler_id: 1, deposit_value: "3000" },
        { token_handler_id: 2, deposit_value: "3000" },
      ],
      [
        { id: 0, symbol: "WBTC", isStable: false },
        { id: 1, symbol: "TBTC", isStable: false },
        { id: 2, symbol: "CBBTC", isStable: false },
      ],
    );
    const sliceNames = result.slices.map((s) => s.name).sort();
    expect(sliceNames).toContain("WBTC");
    expect(sliceNames).toContain("TBTC");
    expect(sliceNames).toContain("CBBTC");
    expect(result.slices.find((s) => s.name === "WBTC")!.sourceKey).toBe("btcfi:wbtc");
    // Today all canonical BTC wrappers sit at medium; promotion to per-symbol
    // risk tiers is a separate methodology task.
    expect(result.slices.every((s) => s.risk === "medium")).toBe(true);
  });

  it("buckets unmapped BTC variants into a high-risk unmapped slice", () => {
    const result = adaptBtcfi(
      [
        { token_handler_id: 0, deposit_value: "4000" },
      ],
      [
        { id: 0, symbol: "FBTC", isStable: false },
      ],
    );

    expect(result.slices).toEqual([{
      sourceKey: "btcfi:unknown",
      name: "Unmapped BTC variants",
      pct: 100,
      risk: "high",
    }]);
    expect(result.metadata).toMatchObject({
      handlerCount: 1,
      unknownExposurePct: 100,
      freshnessMode: "not-applicable",
    });
    expectWarningEffect(result, "unknown-btc-wrapper", "degraded");
  });

  it("aggregates normalized duplicate symbols with known and unknown weights", () => {
    const result = adaptBtcfi(
      [
        { token_handler_id: 0, deposit_value: "20" },
        { token_handler_id: 1, deposit_value: "40" },
        { token_handler_id: 2, deposit_value: "30" },
        { token_handler_id: 3, deposit_value: "10" },
      ],
      [
        { id: 0, symbol: " wbtc ", isStable: false },
        { id: 1, symbol: "WBTC", isStable: false },
        { id: 2, symbol: "TBTC", isStable: false },
        { id: 3, symbol: "UNKNOWN", isStable: false },
      ],
    );
    expect(result.slices).toEqual([
      { sourceKey: "btcfi:wbtc", name: "WBTC", pct: 60, risk: "medium" },
      { sourceKey: "btcfi:tbtc", name: "TBTC", pct: 30, risk: "medium" },
      { sourceKey: "btcfi:unknown", name: "Unmapped BTC variants", pct: 10, risk: "high" },
    ]);
    expect(result.metadata?.unknownExposurePct).toBe(10);
  });

  it("retains unmatched positive deposits as explicitly unknown exposure", () => {
    const handlers = [{ id: 0, symbol: "WBTC", isStable: false }, { id: 1, symbol: "USD", isStable: true }];
    const result = adaptBtcfi(
      [
        { token_handler_id: 7, deposit_value: "20" },
        { token_handler_id: 1, deposit_value: "999" },
        { token_handler_id: 0, deposit_value: "80" },
      ],
      handlers,
    );
    expect(result.slices).toEqual([
      { sourceKey: "btcfi:wbtc", name: "WBTC", pct: 80, risk: "medium" },
      { sourceKey: "btcfi:unknown", name: "Unmapped BTC variants", pct: 20, risk: "high" },
    ]);
    expect(result.metadata?.unknownExposurePct).toBe(20);
    expectWarningEffect(result, "unknown-handler", "degraded");
  });

  it("attributes the registry-lagged JPYC handler to its reviewed pin", () => {
    // Mirrors the live September 2026 payloads: the market endpoint reports
    // handler 5 (Bifrost's Unified JPYC collateral) while
    // getAvailableBtcfiHandlers still stops at id 4.
    const result = adaptBtcfi(
      [
        { token_handler_id: 0, deposit_value: "80" },
        { token_handler_id: 2, deposit_value: "0", borrow_value: "70" },
        { token_handler_id: 5, deposit_value: "20" },
      ],
      [
        { id: 0, symbol: "WBTC", isStable: false },
        { id: 2, symbol: "BtcUSD", isStable: true },
      ],
    );

    expect(result.slices).toEqual([
      { sourceKey: "btcfi:wbtc", name: "WBTC", pct: 80, risk: "medium" },
      { sourceKey: "btcfi:jpyc", name: "JPYC", pct: 20, risk: "medium" },
    ]);
    expect(result.metadata).toMatchObject({
      handlerCount: 2,
      details: { pinnedHandlerIds: [5] },
    });
    expect(result.metadata).not.toHaveProperty("unknownExposurePct");
    expect(result.warnings).toBeUndefined();
  });

  it("prefers the published registry identity over the reviewed pin", () => {
    const result = adaptBtcfi(
      [
        { token_handler_id: 0, deposit_value: "60" },
        { token_handler_id: 5, deposit_value: "40" },
      ],
      [
        { id: 0, symbol: "WBTC", isStable: false },
        { id: 5, symbol: "JPYC", isStable: false },
      ],
    );

    expect(result.slices).toEqual([
      { sourceKey: "btcfi:wbtc", name: "WBTC", pct: 60, risk: "medium" },
      { sourceKey: "btcfi:jpyc", name: "JPYC", pct: 40, risk: "medium" },
    ]);
    expect(result.metadata?.details).not.toHaveProperty("pinnedHandlerIds");
    expect(result.warnings).toBeUndefined();
  });

  it("keeps sub-material registry-lagged exposure informational", () => {
    const result = adaptBtcfi(
      [
        { token_handler_id: 0, deposit_value: "98" },
        { token_handler_id: 6, deposit_value: "2" },
      ],
      [{ id: 0, symbol: "WBTC", isStable: false }],
    );

    expect(result.slices).toEqual([
      { sourceKey: "btcfi:wbtc", name: "WBTC", pct: 98, risk: "medium" },
      { sourceKey: "btcfi:unknown", name: "Unmapped BTC variants", pct: 2, risk: "high" },
    ]);
    expect(result.metadata?.unknownExposurePct).toBe(2);
    expectWarningEffect(result, "unknown-handler", "info");
  });

  it.each([undefined, "", "NaN", "Infinity", "-1"])("rejects invalid collateral deposit %s", (deposit_value) => {
    expect(() => adaptBtcfi(
      [{ token_handler_id: 0, deposit_value }, { token_handler_id: 0, deposit_value: "1" }],
      [{ id: 0, symbol: "WBTC", isStable: false }],
    )).toThrow(/deposit_value/);
  });

  it("fetches distinct market and handler payloads and rejects either endpoint failure", async () => {
    const marketUrl = "https://btcfi.example/market";
    const handlersUrl = "https://btcfi.example/handlers";
    const config = {
      adapter: "btcfi", version: 1, semantics: "collateral-mix",
      inputs: { primary: { kind: "http-json", url: marketUrl } },
      params: { handlersUrl },
    } as LiveReservesConfig;
    for (const failing of [null, marketUrl, handlersUrl]) {
      const network = installAdapterNetwork({
        json: {
          [marketUrl]: {
            status: failing === marketUrl ? 400 : 200,
            json: [{ token_handler_id: 7, deposit_value: "25" }],
          },
          [handlersUrl]: {
            status: failing === handlersUrl ? 400 : 200,
            json: [{ id: 7, symbol: "WBTC", isStable: false }],
          },
        },
      });
      const result = fetchBtcfiReserves(
        { id: "btcfi" } as StablecoinMeta,
        config,
        new AbortController().signal,
        { chainRpcs: network.chainRpcs, requestCache: new Map() },
      );
      if (failing) {
        await expect(result).rejects.toThrow();
      } else {
        const output = await result;
        expect(output.slices).toEqual([{ sourceKey: "btcfi:wbtc", name: "WBTC", pct: 100, risk: "medium" }]);
        expectValidAdapterOutput("btcfi", output);
      }
    }
  });
});

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
/**
 * Captured 2026-11-03 from
 * https://transparency-api.axis.to/dashboard?reserves_period=max&performance_period=max
 * (the issuer's `NEXT_PUBLIC_TRANSPARENCY_API_URL`, the exact payload the
 * transparency page embeds). Trimmed to the fields the adapter reads: `overview`,
 * `dashboard_details.asset_classes` and `reserves_history`; venue inventories and
 * performance series are dropped.
 */
const FIXTURE: unknown = JSON.parse(
  readFileSync(join(FIXTURES_DIR, "axis-transparency-api-2026-11-02.json"), "utf8"),
);
const SOURCE_TIMESTAMP = Math.floor(Date.parse("2026-11-02T08:46:44.936Z") / 1000);
const NOW = Math.floor(Date.parse("2026-11-02T09:00:00Z") / 1000);

interface FixtureClass {
  id: string;
  value: number;
  percent: number;
  unclassified: { gross_usd: number; asset_count: number; percent_of_class: number };
}
interface FixtureDashboard {
  overview: { last_updated?: string; usdx_total_supply: number };
  dashboard_details: {
    asset_classes: {
      total: number;
      breakdown: FixtureClass[];
      unclassified: { percent: number; gross_usd: number; asset_count: number };
    };
  };
  reserves_history: { data: Array<{ value: number; timestamp: string }> };
}

/** Clone the captured dashboard and apply one mutation, so every fail-closed case is
 *  exercised against the real wire shape. */
function mutateDashboard(mutate: (dashboard: FixtureDashboard) => void): unknown {
  const dashboard = structuredClone(FIXTURE) as FixtureDashboard;
  mutate(dashboard);
  return dashboard;
}

function liquidHedge(dashboard: FixtureDashboard): FixtureClass {
  const row = dashboard.dashboard_details.asset_classes.breakdown.find((candidate) => candidate.id === "liquid_hedge");
  if (!row) throw new Error("fixture liquid_hedge class is missing");
  return row;
}

const RESIDUAL_PCT = 36_611_766.62222735 / 67_515_210.22623903 * 100;

describe("adaptAxisIssuerClasses", () => {
  it("publishes exactly the five reviewed class keys plus one unclassified residual", () => {
    const result = adaptAxisIssuerClasses(FIXTURE, NOW);

    expect(result.slices.map((slice) => slice.sourceKey)).toEqual([
      "axis:transparency:asset-class:cash_fiat",
      "axis:transparency:asset-class:stablecoins",
      "axis:transparency:asset-class:liquid_hedge",
      "axis:transparency:asset-class:staked_lst",
      "axis:transparency:asset-class:tbill_rwa",
      "axis:transparency:unclassified-residual",
    ]);
    expect(result.slices.filter((slice) => slice.unclassifiedResidual !== true)
      .every((slice) => slice.liquidityHorizon === "unknown")).toBe(true);
    expect(result.slices.find((slice) => slice.unclassifiedResidual === true)?.liquidityHorizon).toBeUndefined();
    expect(result.slices.every((slice) => slice.coinId == null && slice.depType == null)).toBe(true);
    expect(result.slices.find((slice) => slice.sourceKey === "axis:transparency:asset-class:cash_fiat")).toMatchObject({
      name: "Fiat cash and FX balances",
      assetClass: "cash",
      issuerOrObligor: expect.stringContaining("Axis bank"),
    });
    expect(result.slices.find((slice) => slice.sourceKey === "axis:transparency:asset-class:staked_lst")).toMatchObject({
      assetClass: "protocol-position",
    });
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100, 10);
  });

  it("charges the unclassified share to exactly one residual row", () => {
    const result = adaptAxisIssuerClasses(FIXTURE, NOW);
    const residuals = result.slices.filter((slice) => slice.unclassifiedResidual === true);

    expect(residuals).toHaveLength(1);
    expect(residuals[0]).toMatchObject({
      sourceKey: "axis:transparency:unclassified-residual",
      name: "Unclassified liquid hedge inventory",
      risk: "high",
      assetClass: "other",
      residualReason: "insufficient-evidence",
    });
    expect(residuals[0]!.coinId).toBeUndefined();
    expect(residuals[0]!.depType).toBeUndefined();
    expect(residuals[0]!.issuerOrObligor).toBeUndefined();
    expect(residuals[0]!.pct).toBeCloseTo(RESIDUAL_PCT, 8);
    expect(result.metadata?.unknownExposurePct).toBeCloseTo(RESIDUAL_PCT, 8);
    expect(result.slices.find((slice) => slice.sourceKey === "axis:transparency:asset-class:liquid_hedge")?.pct)
      .toBeCloseTo(73.52456054127218 - RESIDUAL_PCT, 8);
  });

  it("records the payload clock, reserve/supply totals and reconciled ratio", () => {
    const result = adaptAxisIssuerClasses(FIXTURE, NOW);

    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: SOURCE_TIMESTAMP,
      supplyUsd: 67_150_862.74296746,
    });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(67_515_210.22623903, 6);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(67_515_210.22623903 / 67_150_862.74296746, 10);
    expect(result.metadata?.details).toMatchObject({
      lastUpdated: "2026-11-02T08:46:44.936Z",
      accountingPointTimestamp: "2026-11-02T00:00:00Z",
      classCount: 5,
      unclassifiedAssetCount: 462,
    });
    const report = validateAdapterOutput(result, { now: NOW, maxSourceAgeSec: 3 * 86_400 });
    expect(report.valid).toBe(true);
    expect(report.warnings).toEqual([]);
  });

  it("fails closed when the class values do not sum to the published total", () => {
    const payload = mutateDashboard((dashboard) => {
      dashboard.dashboard_details.asset_classes.breakdown[0]!.value += 10_000;
    });
    expect(() => adaptAxisIssuerClasses(payload, NOW)).toThrow(/do not sum to the published total/);
  });

  it("fails closed when last_updated is missing", () => {
    const payload = mutateDashboard((dashboard) => {
      delete dashboard.overview.last_updated;
    });
    expect(() => adaptAxisIssuerClasses(payload, NOW)).toThrow(/last_updated|reviewed shape/);
  });

  it("fails closed on an unreviewed class identity", () => {
    const payload = mutateDashboard((dashboard) => {
      dashboard.dashboard_details.asset_classes.breakdown[0]!.id = "cash";
    });
    expect(() => adaptAxisIssuerClasses(payload, NOW)).toThrow(/unreviewed or duplicate asset-class identity/);
  });

  it("fails closed when an unclassified amount exceeds its class or appears outside liquid hedge", () => {
    const exceedsClass = mutateDashboard((dashboard) => {
      const row = liquidHedge(dashboard);
      row.unclassified.gross_usd = row.value + 1;
    });
    expect(() => adaptAxisIssuerClasses(exceedsClass, NOW)).toThrow(/unclassified amount exceeds/);

    const outsideLiquidHedge = mutateDashboard((dashboard) => {
      dashboard.dashboard_details.asset_classes.breakdown[0]!.unclassified.gross_usd = 1;
    });
    expect(() => adaptAxisIssuerClasses(outsideLiquidHedge, NOW)).toThrow(/unreviewed unclassified portion/);
  });

  it("fails closed when the same-day timeline point contradicts the class total", () => {
    const payload = mutateDashboard((dashboard) => {
      const point = dashboard.reserves_history.data.find((entry) => entry.timestamp.startsWith("2026-11-02"));
      if (!point) throw new Error("fixture timeline point is missing");
      point.value += 10_000;
    });
    expect(() => adaptAxisIssuerClasses(payload, NOW)).toThrow(/timeline point does not match/);
  });

  it("ages a lagged overview from the newest exactly matching accounting point", () => {
    const payload = mutateDashboard((dashboard) => {
      dashboard.overview.last_updated = "2026-11-04T06:14:10.314Z";
      dashboard.reserves_history.data.reverse();
    });
    const accountingTimestamp = Date.parse("2026-11-02T00:00:00Z") / 1000;
    const result = adaptAxisIssuerClasses(payload, accountingTimestamp + 3 * 86_400);
    expect(result.metadata).toMatchObject({
      sourceTimestamp: accountingTimestamp,
      details: { lastUpdated: "2026-11-04T06:14:10.314Z", accountingPointTimestamp: "2026-11-02T00:00:00Z" },
    });
    expect(() => adaptAxisIssuerClasses(payload, accountingTimestamp + 3 * 86_400 + 1))
      .toThrow(/exceeds the 259200-second lag budget/);
  });

  it("rejects a lagged book when only an older point matches, even if the latest misses by just one cent", () => {
    const payload = mutateDashboard((dashboard) => {
      dashboard.overview.last_updated = "2026-11-04T06:14:10.314Z";
      dashboard.reserves_history.data.push({
        timestamp: "2026-11-03T00:00:00Z",
        value: dashboard.dashboard_details.asset_classes.total + 0.01,
      });
    });
    expect(() => adaptAxisIssuerClasses(payload, Date.parse("2026-11-04T07:00:00Z") / 1000))
      .toThrow(/2026-11-03 timeline point does not match/);
  });

  it.each(["2026-11-02T23:59:59Z", "2026-11-03T00:00:00Z"])("rejects future accounting point %s", (timestamp) => {
    const payload = mutateDashboard((dashboard) => {
      dashboard.overview.last_updated = "2026-11-02T08:46:45Z";
      dashboard.reserves_history.data.unshift({ timestamp, value: dashboard.dashboard_details.asset_classes.total });
    });
    expect(() => adaptAxisIssuerClasses(payload, NOW)).toThrow(/accounting point is ahead/);
  });

  it("allows the 10-minute future skew and rejects a clock one second beyond it", () => {
    expect(() => adaptAxisIssuerClasses(FIXTURE, SOURCE_TIMESTAMP - 600)).not.toThrow();
    expect(() => adaptAxisIssuerClasses(FIXTURE, SOURCE_TIMESTAMP - 601)).toThrow(/source-clock skew allowance/);
  });

  it("rejects an accounting point that stacks its future skew on the overview's skew", () => {
    const payload = mutateDashboard((dashboard) => {
      dashboard.overview.last_updated = "2026-11-02T09:10:00Z";
      dashboard.reserves_history.data.unshift({
        timestamp: "2026-11-02T09:20:00Z", value: dashboard.dashboard_details.asset_classes.total,
      });
    });
    expect(() => adaptAxisIssuerClasses(payload, NOW)).toThrow(/accounting point is ahead of the run clock/);
  });
});

const ENDPOINT = "https://app.avantprotocol.com/api/metrics/avusd";
const AVANT_NOW_SEC = 1_788_307_200;

const PAYLOAD = {"transparency": {"breakdown": {"updatedAtIso": "2026-09-01T23:59:59+00:00", "rows": [{"label": "Stablecoins", "valueUsd": 132734424.0812597}, {"label": "Other", "valueUsd": 19921859.53068356}, {"label": "ETH & Derivatives", "valueUsd": 4780.329286416491}, {"label": "AVAX & Derivatives", "valueUsd": 2676.974373216567}, {"label": "BTC & Derivatives", "valueUsd": 3.89663227662098}, {"label": "Perpetuals", "valueUsd": -19914992.49378}], "detailedData": [{"category": "Stablecoins", "totalValue": 132734424.08126, "grossValue": 1876838424.966687, "entries": [{"name": "usde", "label": "USDe", "value": 771038814.285026, "chains": [{"name": "Plasma", "value": 289128614.0565288}, {"name": "Ethereum", "value": 217423818.7771775}, {"name": "Base", "value": 123651033.6227255}, {"name": "Solana", "value": 90148082.37786332}, {"name": "Robinhood", "value": 50678632.11747582}, {"name": "Ink", "value": 8592.382007375365}, {"name": "Berachain", "value": 40.9512477389238}], "isDebt": false}, {"name": "syrupusdt", "label": "syrupUSDT", "value": 101293040.4781583, "chains": [{"name": "Ethereum", "value": 101293040.4781583}], "isDebt": false}, {"name": "syrupusdc", "label": "syrupUSDC", "value": 55367297.08160035, "chains": [{"name": "Ethereum", "value": 55367297.08160035}], "isDebt": false}, {"name": "amonusde", "label": "aMonUSDe", "value": 37541594.71079822, "chains": [{"name": "Monad", "value": 37541594.71079822}], "isDebt": false}, {"name": "usdc", "label": "USDC", "value": 33413517.40175128, "chains": [{"name": "Unknown", "value": 18269272.43903807}, {"name": "Solana", "value": 14026464.32689989}, {"name": "Avalanche", "value": 1116658.455961684}, {"name": "Arbitrum", "value": 998.749652355971}, {"name": "Bsc", "value": 109.751784540514}, {"name": "Ink", "value": 13.678414743733}], "isDebt": false}, {"name": "causd", "label": "cAUSD", "value": 6105690.669635527, "chains": [{"name": "Monad", "value": 6105690.669635527}], "isDebt": false}, {"name": "hyausd", "label": "hyAUSD", "value": 23264.31982058796, "chains": [{"name": "Monad", "value": 23264.31982058796}], "isDebt": false}, {"name": "usdt", "label": "USDT", "value": 1808.54499443746, "chains": [{"name": "Ethereum", "value": 1808.54499443746}], "isDebt": false}, {"name": "usdtb", "label": "USDtb", "value": 996.499008245512, "chains": [{"name": "Ethereum", "value": 996.499008245512}], "isDebt": false}, {"name": "usdat pt 8/27/26", "label": "USDat PT 8/27/26", "value": 101.87029792584, "chains": [{"name": "Ethereum", "value": 101.87029792584}], "isDebt": false}, {"name": "usdat", "label": "USDat", "value": 99.782464270992, "chains": [{"name": "Ethereum", "value": 50.027470208208}, {"name": "Bsc", "value": 49.754994062784}], "isDebt": false}, {"name": "usdt0", "label": "USDT0", "value": 94.72474494048001, "chains": [{"name": "Plasma", "value": 68.996870466675}, {"name": "Mantle", "value": 25.727874473805}], "isDebt": false}, {"name": "dai", "label": "DAI", "value": 35.42740113498284, "chains": [{"name": "Ethereum", "value": 35.42740113498284}], "isDebt": false}, {"name": "susde", "label": "sUSDe", "value": 22.3880209959499, "chains": [{"name": "Mantle", "value": 22.3880209959499}], "isDebt": false}, {"name": "usds", "label": "USDS", "value": 17.60311031935347, "chains": [{"name": "Ethereum", "value": 17.60311031935347}], "isDebt": false}, {"name": "wsrusd", "label": "wsrUSD", "value": 12.7370232, "chains": [{"name": "Sei", "value": 12.7370232}], "isDebt": false}, {"name": "savusd", "label": "savUSD", "value": 9.219951828091752, "chains": [{"name": "Ethereum", "value": 9.219951828091752}], "isDebt": false}, {"name": "usdf", "label": "USDf", "value": 3.956178920843181, "chains": [{"name": "Ethereum", "value": 3.956178920843181}], "isDebt": false}, {"name": "eusde", "label": "eUSDe", "value": 1.804899931231399, "chains": [{"name": "Ethereum", "value": 1.804899931231399}], "isDebt": true}, {"name": "re_pend_pt_susde_25sep2025_eth", "label": "RE_PEND_PT_SUSDE_25SEP2025_ETH", "value": 1.0190871, "chains": [{"name": "Ethereum", "value": 1.0190871}], "isDebt": false}, {"name": "usde", "label": "USDe", "value": -192.3826536391204, "chains": [{"name": "Unknown", "value": -192.3826536391204}], "isDebt": true}, {"name": "monusdc", "label": "MonUSDC", "value": -13705763.21795332, "chains": [{"name": "Monad", "value": -13705763.21795332}], "isDebt": true}, {"name": "monusdt0", "label": "MonUSDT0", "value": -20026715.67780122, "chains": [{"name": "Monad", "value": -20026715.67780122}], "isDebt": true}, {"name": "usdg", "label": "USDG", "value": -68446264.35064742, "chains": [{"name": "Robinhood", "value": -45321596.28219085}, {"name": "Solana", "value": -23124668.06845657}], "isDebt": true}, {"name": "pyusd", "label": "PYUSD", "value": -118634303.3680392, "chains": [{"name": "Solana", "value": -70441668.7023224}, {"name": "Ethereum", "value": -48192634.66571676}], "isDebt": true}, {"name": "usdt", "label": "USDT", "value": -160455843.4652604, "chains": [{"name": "Ethereum", "value": -160447895.3062679}, {"name": "Ink", "value": -7948.15899259638}], "isDebt": true}, {"name": "usdc", "label": "USDC", "value": -227782291.5400122, "chains": [{"name": "Ethereum", "value": -119470950.7899597}, {"name": "Base", "value": -108311320.3496478}, {"name": "Mantle", "value": -20.400404748207}], "isDebt": true}, {"name": "usdt0", "label": "USDT0", "value": -263000626.4403462, "chains": [{"name": "Plasma", "value": -263000626.4403462}], "isDebt": true}]}, {"category": "Other", "totalValue": 19921859.53068355, "grossValue": 19921859.53068355, "entries": [{"name": "hype", "label": "HYPE", "value": 18964014.97935343, "chains": [{"name": "Unknown", "value": 18964013.41413828}, {"name": "Hyperevm", "value": 1.56521515711475}], "isDebt": false}, {"name": "sena", "label": "sENA", "value": 638021.9964172553, "chains": [{"name": "Ethereum", "value": 638021.9964172553}], "isDebt": false}, {"name": "ena", "label": "ENA", "value": 311741.6158627449, "chains": [{"name": "Ethereum", "value": 311741.6158627449}], "isDebt": false}, {"name": "zest", "label": "ZEST", "value": 3417.118803553455, "chains": [{"name": "Stacks", "value": 3417.118803553455}], "isDebt": false}, {"name": "silo", "label": "SILO", "value": 1728.599457161936, "chains": [{"name": "Sonic", "value": 1728.599457161936}], "isDebt": false}, {"name": "mega", "label": "MEGA", "value": 1220.800223809153, "chains": [{"name": "Megaeth", "value": 1220.800223809153}], "isDebt": false}, {"name": "plume", "label": "PLUME", "value": 842.9426824545116, "chains": [{"name": "Plume", "value": 842.9426824545116}], "isDebt": false}, {"name": "reul", "label": "rEUL", "value": 226.8791252315341, "chains": [{"name": "Ethereum", "value": 226.8791252315341}], "isDebt": false}, {"name": "morpho", "label": "MORPHO", "value": 201.2593667378121, "chains": [{"name": "Ethereum", "value": 201.2593667378121}], "isDebt": false}, {"name": "mnt", "label": "MNT", "value": 168.1501618455256, "chains": [{"name": "Mantle", "value": 168.1501618455256}], "isDebt": false}, {"name": "mon", "label": "MON", "value": 78.27466209642802, "chains": [{"name": "Monad", "value": 78.27466209642802}], "isDebt": false}, {"name": "xpl", "label": "XPL", "value": 40.04900732909724, "chains": [{"name": "Plasma", "value": 40.04900732909724}], "isDebt": false}, {"name": "wxpl", "label": "WXPL", "value": 28.68366774254682, "chains": [{"name": "Plasma", "value": 28.68366774254682}], "isDebt": false}, {"name": "bera", "label": "BERA", "value": 27.1979516948835, "chains": [{"name": "Berachain", "value": 27.1979516948835}], "isDebt": false}, {"name": "xsilo", "label": "xSILO", "value": 24.6266278312143, "chains": [{"name": "Ethereum", "value": 24.6266278312143}], "isDebt": false}, {"name": "opasf", "label": "opASF", "value": 23.73350633010161, "chains": [{"name": "Ethereum", "value": 23.73350633010161}], "isDebt": false}, {"name": "sol", "label": "SOL", "value": 17.37459977495, "chains": [{"name": "Solana", "value": 17.37459977495}], "isDebt": false}, {"name": "sei", "label": "SEI", "value": 8.3904105589693, "chains": [{"name": "Sei", "value": 8.3904105589693}], "isDebt": false}, {"name": "cvx", "label": "CVX", "value": 7.169574874007828, "chains": [{"name": "Ethereum", "value": 7.169574874007828}], "isDebt": false}, {"name": "bnb", "label": "BNB", "value": 5.848393340293134, "chains": [{"name": "Bsc", "value": 5.848393340293134}], "isDebt": false}, {"name": "stx", "label": "STX", "value": 5.072811939048, "chains": [{"name": "Stacks", "value": 5.072811939048}], "isDebt": false}, {"name": "s", "label": "S", "value": 4.774729663344589, "chains": [{"name": "Sonic", "value": 4.774729663344589}], "isDebt": false}, {"name": "nect", "label": "NECT", "value": 2.110817535094866, "chains": [{"name": "Berachain", "value": 2.110817535094866}], "isDebt": false}, {"name": "gho", "label": "GHO", "value": 1.882468619115645, "chains": [{"name": "Monad", "value": 1.882468619115645}], "isDebt": false}]}, {"category": "ETH & Derivatives", "totalValue": 4780.329286416491, "grossValue": 4780.3292864164905, "entries": [{"name": "eth", "label": "ETH", "value": 4771.792752720765, "chains": [{"name": "Base", "value": 2185.988396595465}, {"name": "Ethereum", "value": 1402.866407823744}, {"name": "Arbitrum", "value": 791.9588728961673}, {"name": "Optimism", "value": 241.6489579005594}, {"name": "Ink", "value": 110.9533251537618}, {"name": "Megaeth", "value": 25.75957623614972}, {"name": "Robinhood", "value": 12.61721611491796}], "isDebt": false}, {"name": "weth", "label": "WETH", "value": 8.536533695725286, "chains": [{"name": "Ink", "value": 6.120757746442052}, {"name": "Ethereum", "value": 2.415775949283233}], "isDebt": false}]}, {"category": "AVAX & Derivatives", "totalValue": 2676.974373216567, "grossValue": 2676.9743732165675, "entries": [{"name": "avax", "label": "AVAX", "value": 2266.87054907762, "chains": [{"name": "Avalanche", "value": 2266.87054907762}], "isDebt": false}, {"name": "wavax", "label": "WAVAX", "value": 410.1038241389474, "chains": [{"name": "Avalanche", "value": 410.1038241389474}], "isDebt": false}]}, {"category": "BTC & Derivatives", "totalValue": 3.89663227662098, "grossValue": 3.89663227662098, "entries": [{"name": "xsolvbtc", "label": "xSolvBTC", "value": 3.89663227662098, "chains": [{"name": "Bsc", "value": 3.89663227662098}], "isDebt": false}]}, {"category": "Perpetuals", "totalValue": -19914992.49378, "grossValue": 19914992.49378, "entries": [{"name": "ena perp (hyperliquid)", "label": "ENA Perp (Hyperliquid)", "value": -949763.61228, "chains": [{"name": "Unknown", "value": -949763.61228}], "isDebt": true}, {"name": "hype perp (hyperliquid)", "label": "HYPE Perp (Hyperliquid)", "value": -18965228.8815, "chains": [{"name": "Unknown", "value": -18965228.8815}], "isDebt": true}]}]}, "location": {"updatedAtIso": "2026-09-01T23:59:59+00:00", "rows": [{"label": "Protocol Deployments", "valueUsd": 114294416.4188598}, {"label": "Pending Deployment", "valueUsd": 1136242.117045007}, {"label": "Bridges", "valueUsd": 17318101.26750012}]}, "leverage": {"updatedAtIso": "2026-09-01T23:59:59+00:00", "assetsUsd": 1024715743.450049, "liabilitiesUsd": 891966994.7413934, "coveragePercent": 114.8826973970201}, "nav": {"netNav": 132748763.3728162, "periodEnd": "2026-09-01T23:59:59+00:00"}}} as unknown as AvantPayload;


function withPerpLong() {
  const payload = structuredClone(capture.payload);
  const { breakdown, leverage, nav } = payload.transparency;
  const perps = breakdown.detailedData.find(({ category }) => category === "Perpetuals")!;
  const value = 100_000;
  perps.entries.push({ ...perps.entries[0], value, isDebt: false, chains: [{ name: "Unknown", value }] });
  perps.totalValue += value;
  perps.grossValue += value;
  breakdown.rows.find(({ label }) => label === "Perpetuals")!.valueUsd += value;
  leverage.assetsUsd += value;
  nav.netNav += value;
  return payload;
}

describe("adaptAvantReserves", () => {
  it.each([capture.payload, withPerpLong()])("keeps whole-token backing unresolved for book %#", (payload) => {
    const result = adaptAvantReserves(payload);
    expect(result.slices).toEqual([{
      name: "Unresolved whole-token reserve composition",
      pct: 100,
      risk: "high",
    }]);
    expect(result.metadata?.unknownExposurePct).toBe(100);
    expect(result.metadata?.details).toMatchObject({
      compositionBasis: "unresolved-whole-token",
      contextualObservationsOnly: true,
    });
  });

  it("keeps gross longs and debts contextual", () => {
    const { metadata, warnings } = adaptAvantReserves(PAYLOAD);
    const clock = "2026-09-01T23:59:59+00:00";
    expect(metadata).toMatchObject({
      referenceNavUsd: expect.closeTo(132_748_763.3728162, 4),
      freshnessMode: "verified",
      sourceTimestamp: Date.parse(clock) / 1000,
    });
    for (const key of ["collateralizationRatio", "totalAssetsUsd", "totalLiabilitiesUsd"]) {
      expect(metadata).not.toHaveProperty(key);
    }
    expect(metadata?.details).toMatchObject({
      freshnessSource: "avant-reserve-snapshot",
      grossLongUsd: expect.closeTo(1_024_715_743.450049, 4),
      grossFinancingDebtUsd: expect.closeTo(891_966_994.7413934, 4),
      grossLeverageCoverageRatio: expect.closeTo(1_024_715_743.450049 / 891_966_994.7413934, 9),
      perpShortsUsd: expect.closeTo(949_763.61228 + 18_965_228.8815, 4),
      bridgesUsd: expect.closeTo(17_318_101.26750012, 4),
      unknownChainLongUsd: expect.closeTo(18_269_272.44 + 18_964_013.413176355, 6),
      navPeriodEnd: clock,
    });
    expect(warnings!.every(({ effect }) => effect === "info")).toBe(true);
  });

  it("keeps holdings and debt labels contextual", () => {
    const result = adaptAvantReserves(capture.payload);
    expect(result.metadata?.details?.entries).toContainEqual({
      category: "Stablecoins",
      name: "usde",
      valueUsd: 749_916_919.3870683,
      isDebt: false,
    });
    expect(result.metadata?.referenceNavUsd).toBeCloseTo(125_674_691.9077302, 6);
    expect(result.slices.every((slice) => !slice.coinId && !slice.depType)).toBe(true);
  });

  it("keeps missing locations unavailable", () => {
    const payload = structuredClone(capture.payload);
    payload.transparency.location.rows = [];
    const result = adaptAvantReserves(payload);
    expect(result.metadata?.details).toMatchObject({ bridgesUsd: null, pendingDeploymentUsd: null });
    expect(result.metadata?.unknownExposurePct).toBe(100);
  });

  it.each<[string, (book: AvantPayload["transparency"]) => void]>([
    ["timestamps disagree", (book) => { book.leverage.updatedAtIso = "2026-09-09T00:00:00+00:00"; }],
    ["disagrees with category totalValue", (book) => { book.breakdown.detailedData[0].entries[0].value += 1_000_000; }],
    ["gross long sum", (book) => { book.breakdown.detailedData[0].entries[0].isDebt = true; }],
    ["disagrees with net NAV", (book) => { book.nav.netNav += 500_000; }],
  ])("fails closed when Avant %s", (error, corrupt) => {
    const payload = structuredClone(PAYLOAD);
    corrupt(payload.transparency);
    expect(() => adaptAvantReserves(payload)).toThrow(error);
  });

  it("rejects an unreconciled perpetual long", () => {
    const payload = withPerpLong();
    payload.transparency.breakdown.detailedData.find(({ category }) => category === "Perpetuals")!.grossValue += 500_000;
    expect(() => adaptAvantReserves(payload)).toThrow("disagrees with category grossValue");
  });

  it("propagates fetch failures", async () => {
    await expect(runAdapter("avant-reserves-api", "avusd-avant", {
      network: { json: { [ENDPOINT]: { status: 503, json: {} } } },
      nowSec: AVANT_NOW_SEC,
    })).rejects.toThrow();
  });
});

function falconPayload(
  assets: Array<{ label: string; [venue: string]: string | number }>,
  { timestamp = 1773316982, supply = "100", insurance = "5", tvl }: {
    timestamp?: number;
    supply?: string;
    insurance?: string;
    tvl?: string | number;
  } = {},
): FalconTransparencyResponse {
  const assetTotal = assets.reduce(
    (sum, asset) => sum + Object.entries(asset)
      .filter(([key]) => key !== "label")
      .reduce((assetSum, [, value]) => assetSum + Number(value), 0),
    0,
  );
  return {
    snapshot_date: timestamp,
    tvl: tvl ?? assetTotal,
    usdf: { supply, insurance_fund: insurance, breakdown: { assets } },
  };
}
const FALCON_URL = "https://api.falcon.finance/api/v1/transparency";
/** Publication instant of the compact fixture payloads, used as their replay clock. */
const FIXTURE_TIMESTAMP = 1773316982;

/** Wire capture of the transparency API: 140 assets, 96 of them unmapped
 *  altcoin dust worth 0.90% of reserves at the 2026-09-10 snapshot. */
const LIVE_CAPTURE = readGzipJsonFixture<FalconTransparencyResponse>(new URL("./fixtures/falcon-transparency.json.gz", import.meta.url));

describe("adaptFalconTransparency", () => {
  it("publishes the seven-day buffer only as delayed capacity", async () => {
    const result = adaptFalconTransparency(falconPayload(
      [{ label: "USDC", fireblocks: "10000000" }, { label: "BTC", multisig: "90000000" }],
      { supply: "100000000", insurance: "0" },
    ));
    const capacity = await resolveRedemptionCapacity(
      {} as D1Database, "usdf-falcon", { kind: "reserve-sync-metadata" }, 100_000_000, FIXTURE_TIMESTAMP,
      { reserveSnapshotMetadata: liveSnapshot("usdf-falcon", result.metadata, {
        fetchedAt: FIXTURE_TIMESTAMP, source: "falcon",
      }) },
    );
    expect(capacity).toMatchObject({
      capacitySemantics: "eventual-only", immediateCapacityUsd: null, immediateCapacityRatio: null,
      settlementDelaySec: 604800,
      capacityProfile: { immediateUsd: null, eventualUsd: 10_000_000, scoringHorizon: "eventual" },
    });
  });

  it("groups Falcon asset-level reserves into reserve buckets", () => {
    const payload = falconPayload([
      { label: "USDC", ceffu: "20", fireblocks: "10" },
      { label: "BTC", multisig: "25" },
      { label: "ETH", multisig: "10" },
      { label: "USTB", fireblocks: "15" },
      { label: "AVAX", fireblocks: "15" },
    ]);

    const result = adaptFalconTransparency(payload);

    expect(result.slices).toEqual([
      { name: "USDC cash-equivalent assets", pct: 30, risk: "low", coinId: "usdc-circle", depType: "collateral" },
      { name: "BTC collateral", pct: 25, risk: "medium" },
      { name: "USTB tokenized Treasury assets", pct: 15, risk: "low", coinId: "ustb-superstate", depType: "collateral" },
      { name: "Other crypto / tokenized assets", pct: 15, risk: "high" },
      { name: "ETH / liquid staking collateral", pct: 10, risk: "medium" },
      { name: "Insurance fund", pct: 5, risk: "medium" },
    ]);
    expect(result.metadata).toMatchObject({
      snapshotDate: 1773316982,
      supply: "100",
      supplyUsd: 100,
      insuranceFund: "5",
      assetCount: 5,
      sourceTimestamp: 1773316982,
      freshnessMode: "verified",
      redemption: {
        capacityUsd: 30,
        capacityRatioOfSupply: 0.3,
        settlementDelaySec: 604800,
      },
    });
    expect(result.metadata?.redemption).not.toHaveProperty("routeStatus");
    expect(result.metadata?.redemption).not.toHaveProperty("routeStatusSource");
    // AVAX stays in the high-risk "other" bucket and the unknown-exposure
    // total; discovery is one info warning, and the shared cap decides whether
    // the snapshot degrades.
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "unknown-asset", effect: "info", message: expect.stringContaining("AVAX") }),
    ]);
    expect(() => adaptFalconTransparency(falconPayload([
      { label: "USDC", ceffu: "malformed", fireblocks: "100" },
    ]))).toThrow(/Falcon USDC venue values row 1 has invalid value: NaN/);
  });

  it("fails closed when the breakdown does not reconcile with the issuer tvl", () => {
    const payload = falconPayload([{ label: "USDC", ceffu: "100" }], { tvl: "100.5" });
    expect(() => adaptFalconTransparency(payload))
      .toThrow(/does not reconcile with tvl/);
    const missing = falconPayload([{ label: "USDC", ceffu: "100" }]);
    delete missing.tvl;
    expect(() => adaptFalconTransparency(missing)).toThrow(/missing or invalid tvl/);
  });

  it("degrades through the shared 5% unknown-exposure cap", () => {
    const result = adaptFalconTransparency(falconPayload([
      { label: "BTC", multisig: "94" },
      { label: "FLOKI", ceffu: "6" },
    ], { insurance: "0" }));

    expect(result.metadata?.unknownExposurePct).toBeCloseTo(6);
    expect(result.warnings).toEqual([expect.objectContaining({ code: "unknown-asset", effect: "info" })]);
    const report = expectValidAdapterOutput("falcon", result, { now: FIXTURE_TIMESTAMP });
    expect(report.warnings).toEqual([
      expect.objectContaining({ code: "material-unknown-exposure", effect: "degraded" }),
    ]);
  });

  it.each([
    ["0", 6, true],
    ["20", 5, false],
    ["100", 3, false],
  ])("uses insurance %s in the same unknown-exposure book as slices", (insurance, pct, degraded) => {
    const result = adaptFalconTransparency(falconPayload([
      { label: "USDC", ceffu: "94" }, { label: "FLOKI", ceffu: "6" },
    ], { insurance }));
    expect(result.metadata?.unknownExposurePct).toBe(pct);
    expect(result.slices.find((slice) => slice.name === "Other crypto / tokenized assets")?.pct).toBe(pct);
    expect(result.warnings?.[0].message).toContain(`${pct.toFixed(2)}% of reserves`);
    const report = expectValidAdapterOutput("falcon", result, { now: FIXTURE_TIMESTAMP });
    expect(report.warnings.some((warning) => warning.code === "material-unknown-exposure")).toBe(degraded);
  });

  it("keeps the live capture's unmapped long tail informational", () => {
    const result = adaptFalconTransparency(LIVE_CAPTURE);

    expect(result.metadata).toMatchObject({ assetCount: 140, freshnessMode: "verified" });
    expect(result.metadata?.unknownExposurePct).toBeCloseTo(0.891546, 6);
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "unknown-asset", effect: "info", message: expect.stringContaining("FLOKI") }),
    ]);

    const report = expectValidAdapterOutput("falcon", result, { now: LIVE_CAPTURE.snapshot_date });
    // Sync status is derived from adapter and validation warnings together, so
    // the capture must carry no degraded effect on either side.
    expect([...(result.warnings ?? []), ...report.warnings].filter((warning) => warning.effect === "degraded"))
      .toEqual([]);
  });

  it("normalizes a millisecond snapshot_date to unix seconds", () => {
    const payload = falconPayload(
      [{ label: "USDC", ceffu: "100" }],
      { timestamp: 1776067200000, insurance: "0" },
    );
    const result = adaptFalconTransparency(payload);
    expect(result.metadata).toMatchObject({
      sourceTimestamp: 1776067200,
      freshnessMode: "verified",
    });
  });
});

describe("falcon fetch boundary", () => {
  it("rejects an omitted insurance measurement instead of normalizing the remaining book", async () => {
    const payload = falconPayload([{ label: "USDC", ceffu: "100" }], { insurance: "100" });
    Reflect.deleteProperty(payload.usdf!, "insurance_fund");
    await expect(runAdapter("falcon", "usdf-falcon", {
      network: { json: { [FALCON_URL]: payload } },
      nowSec: FIXTURE_TIMESTAMP,
    })).rejects.toThrow(/insurance_fund/);
  });

  it.each(["0", 0])("accepts explicit measured zero insurance (%s)", async (insurance) => {
    const payload = falconPayload([{ label: "USDC", ceffu: "100" }]);
    payload.usdf!.insurance_fund = insurance;
    const { result } = await runAdapter("falcon", "usdf-falcon", {
      network: { json: { [FALCON_URL]: payload } },
      nowSec: FIXTURE_TIMESTAMP,
    });
    expect(result.slices).toEqual([
      { name: "USDC cash-equivalent assets", pct: 100, risk: "low", coinId: "usdc-circle", depType: "collateral" },
    ]);
    expect(result.metadata?.insuranceFund).toBe(insurance);
  });

});
