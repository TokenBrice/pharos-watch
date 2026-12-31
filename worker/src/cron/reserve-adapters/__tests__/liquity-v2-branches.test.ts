import { RedemptionReadUnavailableError } from "../types";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { HYPEREVM_HISTORY_RPC_URL } from "@shared/lib/evm-rpc-capabilities";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLiquityV2Warnings,
  buildLiquityV2RedemptionMetadata,
  fetchLiquityV2BranchReserves,
} from "../liquity-v2-branches";
import { defillamaAssetKey } from "../defillama";
import {
  adapterFixture,
  expectValidAdapterOutput,
  expectWarningEffect,
  expectWarnings,
  installAdapterNetwork,
  resolveAdapterCoin,
  runAdapter,
  type AdapterNetworkSpec,
  type AdapterRpcValue,
} from "./reserve-adapter.test-support";

function branchDebt(branch: Parameters<typeof buildLiquityV2RedemptionMetadata>[0]["balances"][number]["branch"], shutDown: boolean | null, redemptionFeeBps: number | null) {
  return { entry: { branch, balanceRaw: 2_000_000_000_000_000_000n }, debtRaw: 1_250_000_000_000_000_000_000n, shutDown, redemptionFeeBps };
}

const NOW = 1_788_991_200;
const WAD = 10n ** 18n;
const BLOCK = { number: 23_456_789, timestamp: NOW };

const DEBT_SELECTOR = "0x45507998"; // getBoldDebt()
const SHUTDOWN_SELECTOR = "0x06ff8dfb"; // hasBeenShutDown()
const BRANCH_PRICE_SELECTOR = "0x0fdb11cf"; // fetchPrice()
const REDEMPTION_RATE_SELECTOR = "0xc52861f2"; // getRedemptionRateWithDecay()
const MECHANISM_PRICE_SELECTOR = "0x4ea15f37"; // getUnbackedPortionPriceAndDecayAndRedeemability
const STABILITY_POOL_DEPOSITS_SELECTOR = "0xf71c6940";
const TOTAL_SUPPLY_SELECTOR = "0x18160ddd";
const DECIMALS_SELECTOR = "0x313ce567";
const ERC4626_ASSET_SELECTOR = "0x38d52e0f";
const ERC4626_TOTAL_ASSETS_SELECTOR = "0x01e1d114";
const AGGREGATE3_SELECTOR = "0x82ad56cb";

const bold = resolveAdapterCoin("liquity-v2-branches", "bold-liquity");
const boldParams = parseLiveReserveAdapterParams("liquity-v2-branches", bold.config.params);
const boldProbe = boldParams.redemptionRateProbe!;
const boldMechanism = boldParams.mechanismMetrics!;

const nect = resolveAdapterCoin("liquity-v2-branches", "nect-beraborrow");
const nectParams = parseLiveReserveAdapterParams("liquity-v2-branches", nect.config.params);
const wberaBranch = nectParams.branches.find((branch) => branch.name === "WBERA")!;
const pumpBtcBranch = nectParams.branches.find((branch) => branch.name === "pumpBTC")!;

afterEach(() => vi.unstubAllGlobals());

function llamaUrl(tokens: ReadonlyArray<{ chain: string; address: string }>): string {
  const keys = tokens.map((token) => `${token.chain}:${token.address.toLowerCase()}`);
  return `https://coins.llama.fi/prices/current/${[...new Set(keys)].sort().join(",")}`;
}

function encodeUint(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

/** Three-word getUnbackedPortionPriceAndDecayAndRedeemability payload: (_, price, redeemable). */
function encodeMechanismPrice(price: bigint, redeemable: boolean): string {
  return `0x${encodeUint(0n).slice(2)}${encodeUint(price).slice(2)}${encodeUint(redeemable ? 1n : 0n).slice(2)}`;
}

function boldCoinQuotes(pricesByName: Record<string, number>) {
  const coins: Record<string, { price: number; timestamp: number; confidence: number }> = {};
  for (const branch of boldParams.branches) {
    const price = pricesByName[branch.name];
    if (price != null) {
      coins[`ethereum:${branch.token.address.toLowerCase()}`] = { price, timestamp: NOW, confidence: 1 };
    }
  }
  return { coins };
}

const BOLD_LLAMA_URL = llamaUrl(boldParams.branches.map((branch) => branch.token));
const BOLD_FULL_QUOTES = boldCoinQuotes({
  "wstETH (Lido)": 2_000,
  WETH: 1_800,
  "rETH (Rocket Pool)": 1_900,
});

function boldBranchRpc(entries: {
  balances: Map<string, bigint>;
  debts: Map<string, bigint | null>;
  feeRaw: bigint | null;
}): Record<string, AdapterRpcValue> {
  const rpc: Record<string, AdapterRpcValue> = {};
  for (const branch of boldParams.branches) {
    rpc[`${branch.token.address}:balanceOf(address)`] = entries.balances.get(branch.name) ?? 0n;
    rpc[`${branch.holder}:${DEBT_SELECTOR}`] = entries.debts.get(branch.name) ?? null;
    rpc[`${branch.holder}:${SHUTDOWN_SELECTOR}`] = false;
    // No branch is an ERC4626 wrapper: the share-adaptation probe must fail.
    rpc[`${branch.token.address}:asset()`] = null;
  }
  rpc[`${boldProbe.contract}:${REDEMPTION_RATE_SELECTOR}`] = entries.feeRaw;
  return rpc;
}

function boldMechanismRpc(entries: {
  totalSupply: bigint | null;
  prices: Map<string, bigint>;
  redeemable: Map<string, boolean>;
  deposits: Map<string, bigint>;
}): Record<string, AdapterRpcValue> {
  const rpc: Record<string, AdapterRpcValue> = {
    [`${boldMechanism.supplyTokenAddress}:totalSupply()`]: entries.totalSupply,
  };
  for (const binding of boldMechanism.branches) {
    rpc[`${binding.troveManagerAddress}:${MECHANISM_PRICE_SELECTOR}`] = encodeMechanismPrice(
      entries.prices.get(binding.name) ?? 0n,
      entries.redeemable.get(binding.name) ?? true,
    );
    rpc[`${binding.stabilityPoolAddress}:${STABILITY_POOL_DEPOSITS_SELECTOR}`] =
      entries.deposits.get(binding.name) ?? 0n;
  }
  return rpc;
}

const uniformBranchDebt = (amount: bigint) => new Map(boldParams.branches.map((branch) => [branch.name, amount * WAD]));

/** Every Liquity read arrives as individual eth_calls: Multicall3 is unavailable. */
function boldFallbackNetwork(debts: Map<string, bigint | null>): AdapterNetworkSpec {
  return {
    multicall: false,
    block: BLOCK,
    rpc: {
      ...boldBranchRpc({
        balances: uniformBranchDebt(1_000n),
        debts,
        feeRaw: null,
      }),
      [AGGREGATE3_SELECTOR]: null,
    },
    json: {
      [BOLD_LLAMA_URL]: BOLD_FULL_QUOTES,
      // WETH is a plain-token branch, so it is priced without a receipt probe.
      [llamaUrl(boldParams.branches.filter((branch) => branch.name === "WETH").map((branch) => branch.token))]:
        boldCoinQuotes({ WETH: 1_800 }),
    },
  };
}

describe("buildLiquityV2RedemptionMetadata", () => {
  const branch = {
    name: "WETH",
    holder: "0x1111111111111111111111111111111111111111",
    token: {
      chain: "ethereum",
      address: "0x2222222222222222222222222222222222222222",
      decimals: 18,
    },
    risk: "very-low" as const,
  };

  it("publishes same-run direct redemption capacity from active-pool debt", () => {
    const metadata = buildLiquityV2RedemptionMetadata({
      balances: [{ branch, balanceRaw: 2_000_000_000_000_000_000n }],
      redemptionFeeBps: 52,
      debts: [
        branchDebt(branch, false, 52),
      ],
    });

    expect(metadata).toMatchObject({
      redemption: {
        capacityUsd: 1250,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        routeStatus: "unknown",
        routeStatusSource: "static-config",
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        sourceUrls: [
          "https://docs.liquity.org/v2-faq/redemptions-and-delegation",
          "https://docs.liquity.org/v2-faq/technical-resources",
        ],
        feeBps: 52,
      },
      details: {
        proofKind: "liquity-v2-active-pool-debt",
      },
    });
  });

  it.each([undefined, new Map([["WETH", true]])])("shutdown vetoes branch capacity (%s)", (gate) => {
    const metadata = buildLiquityV2RedemptionMetadata({
      balances: [{ branch, balanceRaw: 2_000_000_000_000_000_000n }],
      redemptionFeeBps: null,
      debts: [
        branchDebt(branch, true, null),
      ],
    }, undefined, undefined, gate);
    expect(metadata.redemption?.capacityUsd).toBe(0);

    expect(metadata.redemption).toMatchObject({
      routeStatus: "degraded",
    });
  });

  it("excludes protocol-disabled branches from immediate redemption capacity", () => {
    const rEthBranch = {
      ...branch,
      name: "rETH (Rocket Pool)",
      holder: "0x3333333333333333333333333333333333333333",
    };
    const metadata = buildLiquityV2RedemptionMetadata(
      {
        balances: [
          { branch, balanceRaw: 2_000_000_000_000_000_000n },
          { branch: rEthBranch, balanceRaw: 1_000_000_000_000_000_000n },
        ],
        redemptionFeeBps: 50,
        debts: [
          branchDebt(branch, false, null),
          {
            entry: { branch: rEthBranch, balanceRaw: 1_000_000_000_000_000_000n },
            debtRaw: 750_000_000_000_000_000_000n,
            shutDown: false,
            redemptionFeeBps: null,
          },
        ],
      },
      18,
      ["https://example.com/reviewed-source"],
      new Map([
        ["WETH", true],
        ["rETH (Rocket Pool)", false],
      ]),
    );

    expect(metadata).toMatchObject({
      totalDebtUsd: 2_000,
      redemption: {
        capacityUsd: 1_250,
        routeStatus: "degraded",
      },
      details: {
        nonRedeemableBranches: ["rETH (Rocket Pool)"],
        branchDebt: [
          expect.objectContaining({ name: "WETH", redeemable: true }),
          expect.objectContaining({ name: "rETH (Rocket Pool)", redeemable: false }),
        ],
      },
    });
  });

  it("leaves redemption unrated when required branch redeemability is unreadable", () => {
    const metadata = buildLiquityV2RedemptionMetadata(
      {
        balances: [{ branch, balanceRaw: 2_000_000_000_000_000_000n }],
        redemptionFeeBps: 50,
        debts: [
          branchDebt(branch, false, null),
        ],
      },
      18,
      ["https://example.com/reviewed-source"],
      null,
    );

    expect(metadata.totalDebtUsd).toBe(1_250);
    expect(metadata.immediateRedeemableUsd).toBeUndefined();
    expect(metadata.redemption).toBeUndefined();
    expect(metadata.details).toMatchObject({
      unreadableRedeemabilityBranches: ["WETH"],
      branchDebt: [expect.objectContaining({ name: "WETH", redeemable: null })],
    });
  });

  it("marks unreadable shutdown status as unknown and emits a degraded warning", () => {
    const snapshot = {
      balances: [{ branch, balanceRaw: 2_000_000_000_000_000_000n }],
      redemptionFeeBps: null,
      debts: [
        branchDebt(branch, null, null),
      ],
    };
    const metadata = buildLiquityV2RedemptionMetadata(snapshot);
    const warnings = buildLiquityV2Warnings(snapshot);

    expect(metadata.redemption).toMatchObject({
      routeStatus: "unknown",
    });
    expect(metadata.redemption).not.toHaveProperty("capacityUsd");
    expectWarnings({ warnings }, ["redemption-route-status-unreadable"]);
    expectWarningEffect({ warnings }, "redemption-route-status-unreadable", "degraded");
  });

  it("fails closed when active-pool debt is zero", () => {
    expect(() => buildLiquityV2RedemptionMetadata({
      balances: [{ branch, balanceRaw: 2_000_000_000_000_000_000n }],
      redemptionFeeBps: null,
      debts: [
        {
          entry: { branch, balanceRaw: 2_000_000_000_000_000_000n },
          debtRaw: 0n,
          shutDown: false,
          redemptionFeeBps: null,
        },
      ],
    })).toThrow(/active-pool debt/);
  });
});

describe("reviewed plain-token branches", () => {
  it.each([
    ["feusd-felix", "WHYPE"],
  ])("values %s %s without probing WETH-style payable fallbacks", async (coinId, name) => {
    const { config } = resolveAdapterCoin("liquity-v2-branches", coinId);
    const params = parseLiveReserveAdapterParams("liquity-v2-branches", config.params);
    const branch = params.branches.find((entry) => entry.name === name)!;
    expect(branch.kind).toBe("plain-token");
    const assetKey = defillamaAssetKey(branch.token.chain, branch.token.address);
    const { result, network } = await runAdapter("liquity-v2-branches", coinId, {
      // HyperEVM's public registry routes are latest-only, so a pinned read needs a history-capable route.
      params: { mechanismMetrics: undefined, ...(coinId === "feusd-felix" ? { rpcUrl: HYPEREVM_HISTORY_RPC_URL } : {}) },
      nowSec: NOW,
      network: {
        block: BLOCK,
        rpc: {
          "balanceOf(address)": (call) => call.contract === branch.token.address.toLowerCase() ? 2n * WAD : 0n,
          [params.debtSelector ?? DEBT_SELECTOR]: 100n * WAD,
          [params.shutdownSelector ?? SHUTDOWN_SELECTOR]: false,
          [REDEMPTION_RATE_SELECTOR]: 5n * 10n ** 15n,
          // A WETH-style fallback succeeds with empty bytes, not a reverted member.
          "asset()": "0x",
          "totalAssets()": "0x",
        },
        json: {
          [`https://coins.llama.fi/prices/current/${assetKey}`]: {
            coins: { [assetKey]: { price: 2_000, timestamp: NOW, confidence: 1 } },
          },
        },
      },
    });
    expect(result.metadata?.valuationComplete).toBe(true);
    expect(result.metadata?.details).toMatchObject({ knownReserveValueUsd: 4_000, unavailableBranches: [] });
    expect(result.slices).toEqual([expect.objectContaining({ name, pct: 100 })]);
    expectWarnings(result, []);
    expect(network.rpcCalls.some((call) =>
      call.selector === ERC4626_ASSET_SELECTOR || call.selector === ERC4626_TOTAL_ASSETS_SELECTOR
    )).toBe(false);
  });

  it("rejects unreviewed kind values rather than treating them as plain tokens", () => {
    expect(() => parseLiveReserveAdapterParams("liquity-v2-branches", {
      ...boldParams,
      branches: boldParams.branches.map((branch) => ({ ...branch, kind: "unknown" })),
    })).toThrow();
  });
});

it("counts Quill SCR and unredistributed Trove debt as liabilities but excludes SCR from redemption", async () => {
  const id = "usdq-quill";
  const { config } = resolveAdapterCoin("liquity-v2-branches", id);
  const { branches, mechanismMetrics } = parseLiveReserveAdapterParams("liquity-v2-branches", config.params);
  const scr = mechanismMetrics!.branches.find((b) => b.name === "SCR")!;
  const scrPools = branches.filter((b) => b.name === "SCR").flatMap((b) => [b.holder, b.defaultPoolAddress!]);
  const defaultPools = branches.map((b) => b.defaultPoolAddress!);
  const { result } = await runAdapter("liquity-v2-branches", id, {
    nowSec: NOW, network: {
      block: BLOCK,
      rpc: {
        "balanceOf(address)": WAD / 2n, "asset()": null, "totalSupply()": 16n * WAD,
        [DEBT_SELECTOR]: (call) => (defaultPools.includes(call.contract) || !scrPools.includes(call.contract) ? 1n : 9n) * WAD,
        [SHUTDOWN_SELECTOR]: (call) => scrPools.includes(call.contract),
        [MECHANISM_PRICE_SELECTOR]: (call) => encodeMechanismPrice(WAD, call.contract !== scr.troveManagerAddress),
        [STABILITY_POOL_DEPOSITS_SELECTOR]: WAD, [REDEMPTION_RATE_SELECTOR]: 0n,
      },
      json: { [llamaUrl(branches.map((b) => b.token))]: {
        coins: Object.fromEntries(branches.map(({ token }) => [defillamaAssetKey(token.chain, token.address), { price: 1, timestamp: NOW }])),
      } },
    },
  });
  expect(result.metadata).toMatchObject({
    totalDebtUsd: 16, collateralizationRatio: 1 / 4, redemption: { capacityUsd: 6, routeStatus: "degraded" },
    details: { nonRedeemableBranches: ["SCR"] },
  });
  expectWarningEffect(result, "liquity-v2-undercollateralized", "degraded");
});

const branchDebts = (wsteth: bigint, weth: bigint, reth: bigint) => new Map([
  ["wstETH (Lido)", wsteth * WAD],
  ["WETH", weth * WAD],
  ["rETH (Rocket Pool)", reth * WAD],
]);

describe("fetchLiquityV2BranchReserves BOLD mechanism metrics", () => {
  it("binds every configured reserve branch to a TroveManager and Stability Pool", () => {
    expect(bold.config.adapter).toBe("liquity-v2-branches");
    expect(bold.config.version).toBe(2);
    expect(boldMechanism).toMatchObject({
      supplyTokenAddress: "0x6440f144b7e50d6a8439336510312d2f54beb01d",
      branchPriceSelector: MECHANISM_PRICE_SELECTOR,
      stabilityPoolDepositsSelector: STABILITY_POOL_DEPOSITS_SELECTOR,
    });
    expect(boldMechanism.branches.map((entry) => entry.name).sort()).toEqual(
      boldParams.branches.map((entry) => entry.name).sort(),
    );
  });

  const runBold = adapterFixture("liquity-v2-branches", "bold-liquity", NOW);

  it("publishes mechanism metrics and excludes a protocol-disabled branch from redemption capacity", async () => {
    const { result, network } = await runBold({
        block: BLOCK,
        rpc: {
          ...boldBranchRpc({
            balances: branchDebts(20_000n, 8_000n, 5_000n),
            debts: branchDebts(17_000_000n, 8_000_000n, 5_000_000n),
            feeRaw: 5n * 10n ** 15n,
          }),
          ...boldMechanismRpc({
            totalSupply: 30_000_000n * WAD,
            prices: branchDebts(2_000n, 1_800n, 1_900n),
            redeemable: new Map([["rETH (Rocket Pool)", false]]),
            deposits: branchDebts(12_000_000n, 10_000_000n, 3_000_000n),
          }),
        },
        json: { [BOLD_LLAMA_URL]: BOLD_FULL_QUOTES },
      });

    expect(result.slices.map((slice) => slice.name)).toEqual(["wstETH (Lido)", "WETH", "rETH (Rocket Pool)"]);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(63_900_000, 2);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(2.13, 6);
    expect(result.metadata?.liquidationCapacityRatio).toBeCloseTo(25 / 30, 6);
    expect(result.metadata?.totalDebtUsd).toBe(30_000_000);
    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 25_000_000,
      routeStatus: "degraded",
      feeBps: 50,
    });
    expect(result.metadata?.details).toMatchObject({
      proofKind: "liquity-v2-active-pool-debt",
      nonRedeemableBranches: ["rETH (Rocket Pool)"],
      mechanismMetrics: {
        proofKind: "liquity-v2-protocol-priced-system-state",
        totalSupplyRaw: (30_000_000n * WAD).toString(),
        totalDebtRaw: (30_000_000n * WAD).toString(),
        totalStabilityPoolDepositsRaw: (25_000_000n * WAD).toString(),
        branchCappedLiquidationCapacityRatio: 23 / 30,
      },
    });
    expectWarnings(result, []);
    const mechanismContracts = new Set<string>([
      boldMechanism.supplyTokenAddress.toLowerCase(),
      ...boldMechanism.branches.flatMap((binding) => [
        binding.troveManagerAddress.toLowerCase(),
        binding.stabilityPoolAddress.toLowerCase(),
      ]),
    ]);
    const mechanismCalls = network.rpcCalls.filter((call) => mechanismContracts.has(call.contract));
    expect(mechanismCalls.map((call) => call.selector)).toEqual([
      TOTAL_SUPPLY_SELECTOR,
      ...boldMechanism.branches.flatMap((_binding) => [
        MECHANISM_PRICE_SELECTOR,
        STABILITY_POOL_DEPOSITS_SELECTOR,
      ]),
    ]);
    expect(mechanismCalls.every((call) => call.viaMulticall)).toBe(true);
  });

  const boldReads = (totalSupply: bigint | null, redeemable = true) => ({
    ...boldBranchRpc({ balances: uniformBranchDebt(1_000n), debts: uniformBranchDebt(1_000_000n), feeRaw: 5n * 10n ** 15n }),
    ...boldMechanismRpc({
      totalSupply, prices: uniformBranchDebt(2_000n), deposits: uniformBranchDebt(500_000n),
      redeemable: new Map([["rETH (Rocket Pool)", redeemable]]),
    }),
  });

  it.each([null, 0n])("keeps unavailable branch collateral distinct from observed zero (%s)", async (balanceRaw) => {
    const weth = boldParams.branches.find((branch) => branch.name === "WETH")!;
    const { result } = await runBold({
        block: BLOCK,
        rpc: {
          ...boldReads(3_000_000n * WAD),
          [`${weth.token.address}:balanceOf(address)`]: balanceRaw,
        },
        json: {
          [llamaUrl(boldParams.branches.filter((branch) => branch.name !== "WETH").map((branch) => branch.token))]: BOLD_FULL_QUOTES,
        },
      });
    if (balanceRaw == null) {
      expect(result.metadata?.totalReserveUsd).toBeUndefined();
      expect(result.metadata?.collateralizationRatio).toBeUndefined();
      expect(result.metadata?.liquidationCapacityRatio).toBeUndefined();
      expect(result.metadata?.details).not.toHaveProperty("mechanismMetrics");
      expect(result.metadata).toMatchObject({ valuationComplete: false, unknownExposurePct: 100 });
      expectWarnings(result, ["branch-reserve-book-partial", "liquity-v2-mechanism-metrics-unavailable"]);
    } else {
      expect(result.metadata?.totalReserveUsd).toBe(4_000_000);
      expect(result.metadata?.collateralizationRatio).toBeCloseTo(4 / 3, 6);
      expectWarnings(result, []);
    }
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 3_000_000, routeStatus: "open" });
  });

  it("withholds reserves and leaves redemption unrated when fallback receipt identity and redeemability are unreadable", async () => {
    const { result } = await runBold(boldFallbackNetwork(uniformBranchDebt(1_000_000n)));

    expect(result.slices).toEqual([{ name: "Unclassified or unavailable reserve residual", pct: 100, risk: "high" }]);
    expect(result.metadata).toMatchObject({ valuationComplete: false, unknownExposurePct: 100 });
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.liquidationCapacityRatio).toBeUndefined();
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.metadata?.details).toMatchObject({
      unreadableRedeemabilityBranches: ["wstETH (Lido)", "WETH", "rETH (Rocket Pool)"],
    });
    expectWarnings(result, [
      "branch-reserve-book-partial",
      "liquity-v2-mechanism-metrics-unavailable",
      "liquity-v2-redeemability-unavailable",
    ]);
    expectWarningEffect(result, "liquity-v2-mechanism-metrics-unavailable", "info");
    expectWarningEffect(result, "liquity-v2-redeemability-unavailable", "degraded");
  });

  it.each([false, true])("distinguishes missing metrics from mixed gates (%s)", async mixed => {
    const { result } = await runBold({
        block: BLOCK,
        rpc: {
          ...boldReads(null, !mixed),
          ...(mixed && { [`${boldMechanism.branches[0]!.troveManagerAddress}:${MECHANISM_PRICE_SELECTOR}`]: null }),
        },
        json: { [BOLD_LLAMA_URL]: BOLD_FULL_QUOTES },
      });

    if (mixed) {
      expect(result.redemptionHoldBlocked).toBe(true);
      expect(result.metadata?.redemption).toBeUndefined();
      return;
    }
    expect(result.slices).toHaveLength(3);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 3_000_000,
      routeStatus: "open",
      feeBps: 50,
    });
    expectWarnings(result, ["liquity-v2-mechanism-metrics-unavailable"]);
    expectWarningEffect(result, "liquity-v2-mechanism-metrics-unavailable", "info");
  });

  it("rejects shape drift when a branch debt read disappears", async () => {
    const debts = new Map<string, bigint | null>(
      boldParams.branches.map((branch) => [branch.name, branch.name === "WETH" ? null : 1_000_000n * WAD]),
    );
    await expect(
      runBold(boldFallbackNetwork(debts)),
    ).rejects.toThrow(/active-pool debt/);
  });
});

describe("fetchLiquityV2BranchReserves Beraborrow branches", () => {
  const WBERA_VAULT_ASSET = "0x6969696969696969696969696969696969696969";
  const PUMP_BTC_VAULT_ASSET = "0x1fcca65fb6ae3b2758b9b2b394cb227eae404e1e";

  const balanceByToken = new Map<string, bigint>([
    [wberaBranch.token.address.toLowerCase(), 50n * WAD],
    [pumpBtcBranch.token.address.toLowerCase(), 10n * WAD],
  ]);
  const debtByHolder = new Map<string, bigint>([
    [wberaBranch.holder.toLowerCase(), 1_250n * WAD],
    [pumpBtcBranch.holder.toLowerCase(), 50n * WAD],
  ]);
  const feeByHolder = new Map<string, bigint>([[wberaBranch.holder.toLowerCase(), 5n * 10n ** 15n]]);
  const shutdownByHolder = new Set<string>([pumpBtcBranch.holder.toLowerCase()]);
  const assetByToken = new Map<string, string>([
    [wberaBranch.token.address.toLowerCase(), WBERA_VAULT_ASSET],
    [pumpBtcBranch.token.address.toLowerCase(), PUMP_BTC_VAULT_ASSET],
  ]);
  const decimalsByAsset = new Map<string, number>([
    [WBERA_VAULT_ASSET, 18],
    [PUMP_BTC_VAULT_ASSET, 8],
  ]);
  const totalAssetsByToken = new Map<string, bigint>([
    [wberaBranch.token.address.toLowerCase(), 200n * WAD],
    [pumpBtcBranch.token.address.toLowerCase(), 10_000_000n],
  ]);
  const totalSupplyByToken = new Map<string, bigint>([
    [wberaBranch.token.address.toLowerCase(), 100n * WAD],
    [pumpBtcBranch.token.address.toLowerCase(), 100n * WAD],
  ]);

  /**
   * One answer table serves both transports: with Multicall3 enabled the same
   * entries are read inside each aggregate3 batch, with it disabled the
   * adapter re-reads every branch through individual calls.
   */
  function beraborrowNetwork({ multicall = false, pumpBtcProtocolPrice = 80_000n * WAD }: { multicall?: boolean; pumpBtcProtocolPrice?: bigint | null } = {}): AdapterNetworkSpec {
    const spec: AdapterNetworkSpec = {
      block: BLOCK,
      json: {
        // Price lookups use the ERC4626 underlying as the adapted branch's
        // price token while preserving the configured share token identity.
        [llamaUrl([
          { chain: wberaBranch.token.chain, address: WBERA_VAULT_ASSET },
          { chain: pumpBtcBranch.token.chain, address: PUMP_BTC_VAULT_ASSET },
        ])]: {
          coins: {
            [`berachain:${WBERA_VAULT_ASSET}`]: { price: 0.4, timestamp: NOW, confidence: 1 },
          },
        },
        // Unavailable or zero receipt balances are excluded from price reads.
        [llamaUrl([{ chain: wberaBranch.token.chain, address: WBERA_VAULT_ASSET }])]: {
          coins: {
            [`berachain:${WBERA_VAULT_ASSET}`]: { price: 0.4, timestamp: NOW, confidence: 1 },
          },
        },
      },
      rpc: {
        "balanceOf(address)": (call) => balanceByToken.get(call.contract) ?? 0n,
        [nectParams.debtSelector!]: (call) => debtByHolder.get(call.contract) ?? 0n,
        [nectParams.shutdownSelector!]: (call) => shutdownByHolder.has(call.contract),
        [REDEMPTION_RATE_SELECTOR]: (call) => feeByHolder.get(call.contract) ?? 0n,
        "asset()": (call) => assetByToken.get(call.contract) ?? null,
        "decimals()": (call) => decimalsByAsset.get(call.contract) ?? null,
        "totalAssets()": (call) => totalAssetsByToken.get(call.contract) ?? null,
        "totalSupply()": (call) => totalSupplyByToken.get(call.contract) ?? null,
        [BRANCH_PRICE_SELECTOR]: (call) =>
          call.contract === pumpBtcBranch.holder.toLowerCase() ? pumpBtcProtocolPrice : null,
      },
    };
    if (!multicall) {
      spec.multicall = false;
      spec.rpc![AGGREGATE3_SELECTOR] = null;
    }
    return spec;
  }

  it("keeps the reviewed Berachain branch set and selectors in metadata", () => {
    expect(nect.config.adapter).toBe("liquity-v2-branches");
    expect(nect.config.version).toBe(2);
    expect(nect.config.inputs.primary).toMatchObject({
      kind: "onchain-evm",
      chain: "berachain",
      rpcMode: "public-rpc",
    });
    expect(nect.config.params).toMatchObject({
      debtSelector: "0x795d26c3",
      shutdownSelector: "0x9484fb8e",
    });
    expect(nectParams.branches.map((entry) => entry.name)).toEqual([
      "WBERA",
      "pumpBTC",
      "solvBTC",
      "solvBTC.bbn",
      "uniBTC",
      "beraETH",
      "Stakestone ETH",
      "WETH",
      "ylstETH",
      "rsETH",
      "WBTC-HONEY Kodiak Island",
      "WETH-HONEY Kodiak Island",
      "WETH-WBTC Kodiak Island",
    ]);
    const solvBtcBranch = nectParams.branches.find((entry) => entry.name === "solvBTC")!;
    expect(solvBtcBranch).toMatchObject({
      priceToken: {
        chain: "coingecko",
        address: "solv-btc",
      },
    });
  });

  const runNect = adapterFixture("liquity-v2-branches", "nect-beraborrow", NOW);

  it("reads ERC4626 vault shares, DenManager debt, sunsetting status, and branch fee telemetry", async () => {
    const { result, network } = await runNect(beraborrowNetwork());
    const metadata = result.metadata as NonNullable<typeof result.metadata>;

    expect(result.slices.map((slice) => slice.name)).toEqual(["pumpBTC", "WBERA"]);
    expect(metadata).toMatchObject({
      totalDebtUsd: 1300,
      redemption: {
        capacityUsd: 1250,
        routeStatus: "degraded",
        feeBps: 50,
      },
      valuationComplete: true,
      details: { knownReserveValueUsd: 840 },
    });
    expect(metadata.details).toMatchObject({
      branchDebt: expect.arrayContaining([
        expect.objectContaining({
          name: "WBERA",
          debtRaw: "1250000000000000000000",
          shutDown: false,
          redemptionFeeBps: 50,
        }),
        expect.objectContaining({
          name: "pumpBTC",
          debtRaw: "50000000000000000000",
          shutDown: true,
          redemptionFeeBps: 0,
        }),
      ]),
    });
    expectWarnings(result, ["branch-protocol-price-fallback"]);
    expectWarningEffect(result, "branch-protocol-price-fallback", "info");
    expect(network.rpcCalls.some((call) =>
      call.contract === wberaBranch.holder.toLowerCase() && call.selector === nectParams.debtSelector
    )).toBe(true);
    expect(network.rpcCalls.some((call) =>
      call.contract === pumpBtcBranch.holder.toLowerCase() && call.selector === nectParams.shutdownSelector
    )).toBe(true);
  });

  it.each([
    [false, "asset()"],
    [false, "totalAssets()"],
    [true, "totalAssets()"],
    [false, "totalSupply()"],
    [true, "totalSupply()"],
    [false, "decimals()"],
    [true, "decimals()"],
  ] as const)("withholds the whole book when multicall=%s leaves receipt %s unavailable", async (multicall, selector) => {
    const network = beraborrowNetwork({ multicall });
    const contract = selector === "decimals()" ? PUMP_BTC_VAULT_ASSET : pumpBtcBranch.token.address;
    network.rpc![`${contract}:${selector}`] = null;
    const { result } = await runNect(network);

    expect(result.metadata).toMatchObject({ valuationComplete: false, unknownExposurePct: 100 });
    expect(result.metadata?.details).toMatchObject({
      unavailableBranches: [{ name: "pumpBTC", reason: "balance-unavailable" }],
      knownReserveValueUsd: 40,
      contextualObservationsOnly: true,
    });
    expect(result.slices).toEqual([{ name: "Unclassified or unavailable reserve residual", pct: 100, risk: "high" }]);
    expectWarningEffect(result, "branch-reserve-book-partial", "degraded");
  });

  it.each([
    ["asset()", "0x"],
    ["asset()", `0x${"01".repeat(12)}${PUMP_BTC_VAULT_ASSET.slice(2)}`],
    ["totalSupply()", 0n],
    ["decimals()", 256n],
  ] as const)("withholds malformed receipt %s rather than using share units", async (selector, value) => {
    const network = beraborrowNetwork({ multicall: true });
    const contract = selector === "decimals()" ? PUMP_BTC_VAULT_ASSET : pumpBtcBranch.token.address;
    network.rpc![`${contract}:${selector}`] = value;
    const { result } = await runNect(network);

    expect(result.metadata).toMatchObject({ valuationComplete: false, unknownExposurePct: 100 });
    expect(result.slices.some((slice) => slice.name === "pumpBTC")).toBe(false);
    expectWarningEffect(result, "branch-reserve-book-partial", "degraded");
  });

  it.each([false, true])("withholds declared receipt identity on asset() failure with multicall=%s", async (multicall) => {
    const network = beraborrowNetwork({ multicall });
    network.rpc![`${pumpBtcBranch.token.address}:asset()`] = null;
    const { result } = await runNect(network, { params: {
        branches: nectParams.branches.map((branch) =>
          branch.name === "pumpBTC" ? { ...branch, kind: "erc4626" } : branch
        ),
      } });
    expect(result.metadata).toMatchObject({ valuationComplete: false, unknownExposurePct: 100 });
    expect(result.slices.some((slice) => slice.name === "pumpBTC")).toBe(false);
    expectWarningEffect(result, "branch-reserve-book-partial", "degraded");
  });

  it("keeps an observed zero receipt asset balance distinct from unavailable conversion", async () => {
    const network = beraborrowNetwork({ multicall: true });
    network.rpc![`${pumpBtcBranch.token.address}:totalAssets()`] = 0n;
    const { result } = await runNect(network);

    expect(result.metadata?.valuationComplete).toBe(true);
    expect(result.metadata?.details).toMatchObject({ knownReserveValueUsd: 40, unavailableBranches: [] });
    expect(result.slices).toEqual([expect.objectContaining({ name: "WBERA", pct: 100 })]);
  });

  it("keeps the degraded DefiLlama miss only when no reviewed price path resolves it", async () => {
    const oraclePriced = await runNect(beraborrowNetwork());
    expect(oraclePriced.result.warnings?.some((warning) => warning.code === "defillama-quote-missing")).toBe(false);

    // With neither price path available, the unknown share cannot be valued.
    const { result } = await runNect(beraborrowNetwork({ pumpBtcProtocolPrice: null }));
    expect(result.metadata?.unknownExposurePct).toBe(100);
    expectWarningEffect(result, "branch-reserve-book-partial", "degraded");
    expect(result.slices.some((slice) => slice.name === "pumpBTC")).toBe(false);
  });

  it("derives the same branch redemption fee from the individual fallback as from the batch", async () => {
    const batched = await runNect(beraborrowNetwork({ multicall: true }));
    const fallback = await runNect(beraborrowNetwork({ multicall: false }));

    expect(batched.result.metadata?.redemption).toMatchObject({ feeBps: 50 });
    expect(fallback.result.metadata?.redemption).toMatchObject({ feeBps: 50 });
    expect(fallback.result).toEqual(batched.result);
  });
});

describe("fetchLiquityV2BranchReserves Enosys branches", () => {
  const enosys = resolveAdapterCoin("liquity-v2-branches", "cdp-enosys");
  const config = enosys.config;
  const params = config.params as {
    branches: Array<{
      name: string;
      holder: string;
      token: { chain: string; address: string; decimals: number };
      risk: "high";
    }>;
  };

  it("keeps the reviewed Flare branch set and redemption-rate probe", () => {
    expect(config.adapter).toBe("liquity-v2-branches");
    expect(config.version).toBe(2);
    expect(config.inputs.primary).toMatchObject({
      kind: "onchain-evm",
      chain: "flare",
      rpcMode: "public-rpc",
    });
    expect(config.params).toMatchObject({
      rpcUrl: "https://flare-api.flare.network/ext/C/rpc",
      redemptionRateProbe: {
        contract: "0x9474206bc035D03d142264fd9913d1D51246d3AC",
        selector: REDEMPTION_RATE_SELECTOR,
      },
      sourceUrls: [
        "https://www.enosys.global/products/loans",
        "https://flare.network/news/enosys-loans-xrp-backed-stablecoin-flare",
      ],
    });
    expect(params.branches.map((entry) => entry.name)).toEqual(["FXRP", "WFLR", "stXRP", "sFLR"]);
    expect(params.branches.map((entry) => entry.holder)).toEqual([
      "0x65C378Bf4A68491436C84d8Da020b14FEfE03D17",
      "0xE4Fc0543990128612d8112c90cdECc252165D255",
      "0x6988515B4e69Ab8AfA56E6079A1787F5A0a71Be7",
      "0x8fc9996d9B7c88F84e21fCCf46397cE534A2B17b",
    ]);
  });

  it("keeps configured share-token source keys distinct while valuing ERC4626 shares in asset units", async () => {
    const fxrpBranch = params.branches.find((entry) => entry.name === "FXRP")!;
    const stXrpBranch = params.branches.find((entry) => entry.name === "stXRP")!;
    const branches = [fxrpBranch, stXrpBranch];
    const testConfig: LiveReservesConfig = {
      ...config,
      params: {
        ...config.params,
        branches,
      },
    };
    const fxrpAddress = fxrpBranch.token.address.toLowerCase();
    const stXrpAddress = stXrpBranch.token.address.toLowerCase();
    const balances: Record<string, bigint> = {
      [fxrpAddress]: 10n * 10n ** 6n,
      [stXrpAddress]: 5n * 10n ** 6n,
    };
    const network = installAdapterNetwork({
      block: BLOCK,
      json: {
        [llamaUrl([{ chain: "flare", address: fxrpAddress }])]: {
          coins: {
            [`flare:${fxrpAddress}`]: { price: 1, timestamp: NOW, confidence: 1 },
          },
        },
      },
      rpc: {
        "balanceOf(address)": (call) => balances[call.contract] ?? 0n,
        [DEBT_SELECTOR]: 100n * WAD,
        [SHUTDOWN_SELECTOR]: false,
        [REDEMPTION_RATE_SELECTOR]: 50n * 10n ** 14n,
        "asset()": (call) => (call.contract === stXrpAddress ? fxrpAddress : null),
        "totalAssets()": 20n * 10n ** 6n,
        "totalSupply()": 10n * 10n ** 6n,
        "decimals()": 6,
      },
    });
    const signal = new AbortController().signal;
    const result = await fetchLiquityV2BranchReserves(
      { id: "cdp-enosys" } as StablecoinMeta,
      testConfig,
      signal,
      { chainRpcs: network.chainRpcs, requestCache: new Map(), nowSec: NOW, abortSignal: signal },
    );

    expect(result.slices).toEqual([
      expect.objectContaining({
        name: "FXRP",
        sourceKey: "liquity-v2-branches:flare:0xad552a648c74d49e10027ab8a618a3ad4901c5be",
        pct: 50,
      }),
      expect.objectContaining({
        name: "stXRP",
        sourceKey: "liquity-v2-branches:flare:0x4c18ff3c89632c3dd62e796c0afa5c07c4c1b2b3",
        pct: 50,
      }),
    ]);
  });
});

describe("fetchLiquityV2BranchReserves staged branch reads", () => {
  it("preserves N/B/P/M dependencies across three base batches and the optional price batch", async () => {
    const branches = Array.from({ length: 3 }, (_, index) => ({
      name: `branch-${index}`,
      holder: `0x${(0x11 + index).toString(16).padStart(40, "0")}`,
      token: {
        chain: "ethereum",
        address: `0x${(0x21 + index).toString(16).padStart(40, "0")}`,
        decimals: 18,
      },
      risk: "very-low" as const,
    }));
    const underlying = "0x0000000000000000000000000000000000000031";
    const testConfig: LiveReservesConfig = {
      adapter: "liquity-v2-branches",
      version: 1,
      semantics: "collateral-mix",
      inputs: {
        primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" },
      },
      params: {
        branches,
      },
    };

    const balanceByToken = new Map<string, bigint>([
      [branches[0]!.token.address, 10n * WAD],
      [branches[1]!.token.address, 5n * WAD],
    ]);
    const debtByHolder = new Map<string, bigint>([
      [branches[0]!.holder, 100n * WAD],
      [branches[1]!.holder, 50n * WAD],
    ]);
    const feeByHolder = new Map<string, bigint>([
      [branches[0]!.holder, 50n * 10n ** 14n],
      [branches[1]!.holder, 60n * 10n ** 14n],
      [branches[2]!.holder, 70n * 10n ** 14n],
    ]);
    const network = installAdapterNetwork({
      block: BLOCK,
      json: {
        // branch-0 uses the ERC4626 underlying as its price token;
        // branch-1 keeps its configured token and falls back to the branch oracle.
        [llamaUrl([
          { chain: "ethereum", address: underlying },
          { chain: "ethereum", address: branches[1]!.token.address },
        ])]: {
          coins: {
            [`ethereum:${underlying}`]: { price: 1, timestamp: NOW, confidence: 1 },
          },
        },
      },
      rpc: {
        "balanceOf(address)": (call) => balanceByToken.get(call.contract) ?? 0n,
        [DEBT_SELECTOR]: (call) => debtByHolder.get(call.contract) ?? 0n,
        [SHUTDOWN_SELECTOR]: false,
        [REDEMPTION_RATE_SELECTOR]: (call) => feeByHolder.get(call.contract) ?? 0n,
        "asset()": (call) => (call.contract === branches[0]!.token.address ? underlying : null),
        "totalAssets()": 20n * WAD,
        "totalSupply()": 10n * WAD,
        "decimals()": 18,
        [BRANCH_PRICE_SELECTOR]: 2n * WAD,
      },
    });
    const signal = new AbortController().signal;
    const result = await fetchLiquityV2BranchReserves(
      { id: "test-liquity-v2" } as StablecoinMeta,
      testConfig,
      signal,
      { chainRpcs: network.chainRpcs, requestCache: new Map(), nowSec: NOW, abortSignal: signal },
    );

    expectValidAdapterOutput("liquity-v2-branches", result, { now: NOW });
    expect(result.slices.map((slice) => slice.name)).toEqual(["branch-0", "branch-1"]);
    expect(result.metadata).toMatchObject({
      totalDebtUsd: 150,
      redemption: {
        capacityUsd: 150,
        feeBps: 70,
        routeStatus: "unknown",
        routeStatusSource: "static-config",
      },
      observedBlock: { chain: "ethereum", number: 23_456_789 },
    });

    // The waves are pinned end to end: balance/debt/shutdown/fee for every
    // branch, then asset() probes only for funded branches, then vault
    // metadata only for probed wrappers, then branch prices only for
    // unfunded DefiLlama quotes — every read inside a Multicall3 batch.
    const calls = network.rpcCalls;
    expect(calls.every((call) => call.viaMulticall)).toBe(true);
    expect(calls).toHaveLength(18);
    expect(calls.slice(0, 12).map((call) => call.selector)).toEqual(
      branches.flatMap(() => ["0x70a08231", DEBT_SELECTOR, SHUTDOWN_SELECTOR, REDEMPTION_RATE_SELECTOR]),
    );
    expect(calls.slice(12, 14).map((call) => [call.selector, call.contract])).toEqual([
      [ERC4626_ASSET_SELECTOR, branches[0]!.token.address],
      [ERC4626_ASSET_SELECTOR, branches[1]!.token.address],
    ]);
    expect(calls.slice(14, 17).map((call) => call.selector)).toEqual([
      ERC4626_TOTAL_ASSETS_SELECTOR,
      TOTAL_SUPPLY_SELECTOR,
      DECIMALS_SELECTOR,
    ]);
    expect(calls.slice(17, 18).map((call) => [call.selector, call.contract])).toEqual([
      [BRANCH_PRICE_SELECTOR, branches[1]!.holder],
    ]);
  });
});

const { config } = resolveAdapterCoin("liquity-v2-branches", "usdaf-asymmetry");
const params = parseLiveReserveAdapterParams("liquity-v2-branches", config.params);
const assets = [
  "0x9f4330700a36b29952869fac9b33f45eedd8a3d8",
  "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e",
  "0xdc035d45d973e3ec169d2276ddab16f1e407384f",
  "0xcacd6fd266af91b8aed52accc382b4e165586e29",
  null,
  null,
];

// Contract identities are the September 9 live six-branch census. Quantities
// are scaled deterministic observations so each branch contributes $100.
function network(options: { shutdown?: boolean; missingDebt?: boolean } = {}): AdapterNetworkSpec {
  const rpc: NonNullable<AdapterNetworkSpec["rpc"]> = {
    "decimals()": 18n,
    "totalAssets()": 100n * 10n ** 18n,
    "totalSupply()": 100n * 10n ** 18n,
    "getRedemptionRateWithDecay()": 5n * 10n ** 15n,
  };
  const prices: Record<string, { price: number; timestamp: number; confidence: number }> = {};
  params.branches.forEach((branch, index) => {
    rpc[`${branch.token.address}:balanceOf(address)`] = 1_000_000n * 10n ** 18n; // Unsolicited balances are not protocol collateral.
    rpc[`${branch.holder}:getCollBalance()`] = index < 4 ? 100n * 10n ** 18n : 10n ** 16n;
    rpc[`${branch.token.address}:asset()`] = assets[index];
    rpc[`${branch.holder}:getBoldDebt()`] = options.missingDebt && index === 0 ? null : 50n * 10n ** 18n;
    rpc[`${branch.holder}:hasBeenShutDown()`] = options.shutdown === true && index === 0;
    const pricedToken = branch.priceToken?.address ?? assets[index] ?? branch.token.address;
    prices[`ethereum:${pricedToken}`] = { price: index < 4 ? 1 : 10_000, timestamp: NOW, confidence: 1 };
  });
  return {
    rpc,
    block: { number: 25_942_241, timestamp: NOW },
    json: {
      [`https://coins.llama.fi/prices/current/${Object.keys(prices).sort().join(",")}`]: { coins: prices },
      // Individual asset() failures withhold the two unclassified non-receipt
      // branches, so only converted receipts participate in the price request.
      [`https://coins.llama.fi/prices/current/${Object.keys(prices).filter((key) =>
        assets.some((asset) => asset != null && key === `ethereum:${asset}`),
      ).sort().join(",")}`]: { coins: prices },
    },
  };
}

describe("USDaf on-chain rebinding", () => {
  const runUsdaf = adapterFixture("liquity-v2-branches", "usdaf-asymmetry", NOW);

  it("uses accounted collateral despite unsolicited token balances", async () => {
    const { result } = await runUsdaf(network());
    expect(result.slices.map((slice) => slice.name).sort()).toEqual(["sUSDS", "scrvUSD", "sfrxUSD", "tBTC", "wBTC", "ysyBOLD"].sort());
    for (const slice of result.slices) expect(slice.pct).toBeCloseTo(100 / 6, 0);
    expect(result.slices.find((slice) => slice.name === "wBTC")?.sourceKey).toBe("liquity-v2-branches:ethereum:0xe065bc161b90c9c4bba2de7f1e194b70a3267c47");
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 300, routeStatus: "unknown", routeStatusSource: "static-config", freshnessKind: "same-run-onchain", feeBps: 50 });
    expectWarnings(result, []);
  });

  it.each([false, true])("preserves receipt conversion but withholds unclassified fallback members (shutdown=%s)", async (shutdown) => {
    const batched = await runUsdaf({ ...network({ shutdown }), multicall: true });
    const spec = network({ shutdown });
    const fallback = await runUsdaf({
      ...spec, multicall: false, rpc: { ...spec.rpc, [AGGREGATE3_SELECTOR]: null },
    });
    expect(fallback.result.metadata).toMatchObject({ valuationComplete: false, unknownExposurePct: 100 });
    expect(fallback.result.metadata?.details).toMatchObject({
      knownReserveValueUsd: 400,
      unavailableBranches: expect.arrayContaining([
        { name: "tBTC", reason: "balance-unavailable" },
        { name: "wBTC", reason: "balance-unavailable" },
      ]),
    });
    expect(fallback.result.slices).toEqual([{ name: "Unclassified or unavailable reserve residual", pct: 100, risk: "high" }]);
    expect(fallback.result.metadata?.redemption).toEqual(batched.result.metadata?.redemption);
    expect(batched.result.metadata?.valuationComplete).toBe(true);
  });

  it("retains measured collateral while a branch shutdown degrades the route", async () => {
    const { result } = await runUsdaf(network({ shutdown: true }));
    expect(result.metadata?.redemption?.routeStatus).toBe("degraded");
    expect(result.slices.find((slice) => slice.name === "ysyBOLD")?.pct).toBeCloseTo(100 / 6, 0);
  });

  it("rejects shape drift when the required branch debt getter disappears", async () => {
    await expect(runUsdaf(network({ missingDebt: true }))).rejects.toBeInstanceOf(RedemptionReadUnavailableError);
    await expect(runUsdaf(network({ missingDebt: true, shutdown: true }))).rejects.not.toBeInstanceOf(RedemptionReadUnavailableError);
  });
});

describe("Quill USDQ Scroll cutoff resilience", () => {
  const usdq = resolveAdapterCoin("liquity-v2-branches", "usdq-quill");
  const usdqParams = parseLiveReserveAdapterParams("liquity-v2-branches", usdq.config.params);
  const usdqMechanism = usdqParams.mechanismMetrics!;
  const usdqLlamaUrl = llamaUrl(usdqParams.branches.map((branch) => branch.token));
  const runUsdq = adapterFixture("liquity-v2-branches", "usdq-quill", NOW);

  function usdqNetwork(options: { blockTimestamp?: number; llamaEmpty?: boolean } = {}): AdapterNetworkSpec {
    const rpc: Record<string, AdapterRpcValue> = {
      [`${usdqParams.redemptionRateProbe!.contract}:${REDEMPTION_RATE_SELECTOR}`]: 5n * 10n ** 15n,
      [`${usdqMechanism.supplyTokenAddress}:totalSupply()`]: 4_000n * WAD,
    };
    const quotes: Record<string, { price: number; timestamp: number; confidence: number }> = {};
    const pricesByName: Record<string, bigint> = {
      WETH: 1_600n * WAD,
      "wstETH (Lido)": 2_000n * WAD,
      "weETH (Ether.fi)": 1_800n * WAD,
      SCR: 15n * 10n ** 15n,
    };
    for (const branch of usdqParams.branches) {
      rpc[`${branch.token.address}:balanceOf(address)`] = 1n * WAD;
      rpc[`${branch.holder}:${DEBT_SELECTOR}`] = 500n * WAD;
      rpc[`${branch.holder}:${SHUTDOWN_SELECTOR}`] = branch.name === "SCR";
      rpc[`${branch.holder}:${BRANCH_PRICE_SELECTOR}`] = null; // ActivePool reverts on Quill/Scroll
      if (branch.defaultPoolAddress) {
        rpc[`${branch.defaultPoolAddress}:${DEBT_SELECTOR}`] = 500n * WAD;
      }
      rpc[`${branch.token.address}:asset()`] = null;
      if (!options.llamaEmpty) {
        quotes[`scroll:${branch.token.address.toLowerCase()}`] = {
          price: Number(pricesByName[branch.name]! / 10n ** 15n) / 1_000,
          timestamp: NOW,
          confidence: 1,
        };
      }
    }
    for (const binding of usdqMechanism.branches) {
      rpc[`${binding.troveManagerAddress}:${MECHANISM_PRICE_SELECTOR}`] = encodeMechanismPrice(
        pricesByName[binding.name]!,
        binding.name !== "SCR",
      );
      rpc[`${binding.stabilityPoolAddress}:${STABILITY_POOL_DEPOSITS_SELECTOR}`] = 1_000n * WAD;
    }
    return {
      block: { number: 37_454_024, timestamp: options.blockTimestamp ?? NOW },
      rpc,
      json: { [usdqLlamaUrl]: { coins: quotes } },
    };
  }

  it("fails closed when the observed Scroll block head is stale or future-skewed, and accepts exact clock limits", async () => {
    await expect(runUsdq(usdqNetwork({ blockTimestamp: NOW - 601 }))).rejects.toBeInstanceOf(RedemptionReadUnavailableError);
    await expect(runUsdq(usdqNetwork({ blockTimestamp: NOW + 601 }))).rejects.toBeInstanceOf(RedemptionReadUnavailableError);
    for (const blockTimestamp of [NOW - 600, NOW + 600]) {
      const { result } = await runUsdq(usdqNetwork({ blockTimestamp }));
      expect(result.metadata?.valuationComplete).toBe(true);
      expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 3_000, routeStatus: "degraded" });
    }
  });

  it("stays degraded and avoids publishing TroveManager lastGoodPrice as complete when DefiLlama omits Scroll quotes", async () => {
    const { result } = await runUsdq(usdqNetwork({ llamaEmpty: true }));
    expect(result.metadata?.valuationComplete).toBe(false);
    expect(result.slices).toEqual([{ name: "Unclassified or unavailable reserve residual", pct: 100, risk: "high" }]);
    expect(result.warnings?.some((warning) => warning.code === "defillama-quote-missing" && warning.effect === "degraded")).toBe(true);
    expect(result.warnings?.some((warning) => warning.code === "branch-protocol-price-fallback")).toBe(false);
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 3_000, routeStatus: "degraded" });
  });
});
