import { encodeAbiParameters } from "viem/utils";
import { describe, expect, it } from "vitest";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { expectWarnings, installAdapterNetwork, runAdapter, type AdapterNetworkSpec } from "./reserve-adapter.test-support";

const ETH_VAULT = "0x1000000000000000000000000000000000000001";
const HYPER_VAULT = "0x2000000000000000000000000000000000000002";
const ETH_USDP = "0x3000000000000000000000000000000000000003";
const HYPER_USDP = "0x4000000000000000000000000000000000000004";
const FRXUSD = "0x5000000000000000000000000000000000000005";
const SUSDE = "0x6000000000000000000000000000000000000006";
const UNKNOWN = "0x7000000000000000000000000000000000000007";
const ETH_RPC = "https://ethereum.example/rpc";
const HYPER_RPC = "https://hyperevm.example/rpc";
const BLOCK_NUMBER = 23_000_000;
const BLOCK_TIMESTAMP = 1_757_000_000;

const config: LiveReservesConfig = {
  adapter: "parallelizer-balances", version: 2, semantics: "collateral-mix",
  inputs: { primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" } },
  params: {
    deployments: [
      { chain: "ethereum", vaultAddress: ETH_VAULT, expectedTokenP: ETH_USDP, rpcUrl: ETH_RPC, assets: [{ address: FRXUSD, decimals: 18, name: "frxUSD (Ethereum branch)", risk: "low", coinId: "frxusd-frax", depType: "collateral" }] },
      { chain: "hyperevm", vaultAddress: HYPER_VAULT, expectedTokenP: HYPER_USDP, rpcUrl: HYPER_RPC, assets: [{ address: SUSDE, decimals: 18, name: "sUSDe (Ethereum + HyperEVM branches)", risk: "medium", coinId: "susde-ethena", depType: "collateral" }] },
    ],
    sourceUrls: ["https://docs.parallel.example/"], holderEligibility: "any-holder", settlementDelaySec: 0,
  },
};
const TEST_DEPLOYMENTS = config.params?.deployments;
const oracleResult = (p: bigint) => encodeAbiParameters(Array.from({ length: 5 }, () => ({ type: "uint256" as const })), [p * 2n, p, 1n, 1n, p]);
const quoteResult = (t: `0x${string}`[], a: bigint[]) => encodeAbiParameters([{ type: "address[]" }, { type: "uint256[]" }], [t, a]);

interface ParallelizerNetworkOptions {
  pausedVaults?: string[];
  decimalsByAddress?: Record<string, bigint>;
  tokenP?: bigint;
  quoteByChain?: Record<string, string | null>;
}

function parallelizerNetwork(options: ParallelizerNetworkOptions = {}): AdapterNetworkSpec {
  const pausedVaults = (options.pausedVaults ?? []).map((v) => v.toLowerCase());
  const decimalsByAddress: Record<string, bigint> = {
    [FRXUSD.toLowerCase()]: 18n, [SUSDE.toLowerCase()]: 18n, [UNKNOWN.toLowerCase()]: 6n, ...options.decimalsByAddress,
  };
  return {
    chains: { ethereum: ETH_RPC, hyperevm: HYPER_RPC },
    block: { number: BLOCK_NUMBER, timestamp: BLOCK_TIMESTAMP },
    rpc: {
      "0x1978a5ed": ({ chain }) => options.tokenP ?? BigInt(chain === "ethereum" ? ETH_USDP : HYPER_USDP),
      "0x0d126627": ({ contract }) => pausedVaults.includes(contract.toLowerCase()) ? 1n : 0n,
      "0xeb7aac5f": ({ data }) => decimalsByAddress[`0x${data.slice(-40)}`.toLowerCase()] ?? 6n,
      "0x70a08231": ({ contract }) => ({ [FRXUSD.toLowerCase()]: 100n * 10n ** 18n, [SUSDE.toLowerCase()]: 300n * 10n ** 18n, [UNKNOWN.toLowerCase()]: 50n * 10n ** 6n }[contract] ?? null),
      "0xb7181361": ({ chain }) => encodeAbiParameters([{ type: "address[]" }], [chain === "ethereum" ? [FRXUSD] : [SUSDE, UNKNOWN]]),
      "0x38c269eb": oracleResult(10n ** 18n),
      "0xd703a0cd": ({ chain }) => chain && options.quoteByChain && chain in options.quoteByChain
        ? options.quoteByChain[chain]!
        : (chain === "ethereum" ? quoteResult([FRXUSD], [995_000n * 10n ** 15n]) : quoteResult([SUSDE, UNKNOWN], [800_000n * 10n ** 15n, 190_000_000n])),
    },
  };
}

function runParallel(network: AdapterNetworkSpec, validate = true) {
  return runAdapter("parallelizer-balances", "usdp-parallel", {
    network: installAdapterNetwork(network), params: { deployments: TEST_DEPLOYMENTS }, nowSec: BLOCK_TIMESTAMP,
    ...(validate ? {} : { validate: false as const }),
  });
}

describe("fetchParallelizerBalancesReserves", () => {
  it("enumerates balances, aggregates reviewed names, and quantifies unlinked residuals", async () => {
    const { result, network } = await runParallel(parallelizerNetwork());
    expect(result.slices).toEqual([
      { sourceKey: `parallelizer-balances:${SUSDE}`, name: "sUSDe (Ethereum + HyperEVM branches)", pct: expect.closeTo(200 / 3, 8), risk: "medium", coinId: "susde-ethena", depType: "collateral" },
      { sourceKey: `parallelizer-balances:${FRXUSD}`, name: "frxUSD (Ethereum branch)", pct: expect.closeTo(200 / 9, 8), risk: "low", coinId: "frxusd-frax", depType: "collateral" },
      { sourceKey: `parallelizer-balances:${UNKNOWN}`, name: `Untracked Parallelizer collateral ${UNKNOWN.toLowerCase()}`, pct: expect.closeTo(100 / 9, 8), risk: "high" },
    ]);
    expectWarnings(result, ["parallelizer-unlinked-collateral"]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable", totalReserveUsd: 450,
      unlinkedCollateralPct: expect.closeTo(100 / 9, 8), unknownExposurePct: expect.closeTo(100 / 9, 8),
      redemption: { capacityUsd: 450, feeBps: 100, routeStatus: "open", routeStatusSource: "onchain" },
    });
    expect(network.rpcCalls.filter((call) => call.viaMulticall)).toHaveLength(17);
    expect(network.rpcCalls.every((call) => call.viaMulticall)).toBe(true);
  });

  it("pins each chain's identity, pause and asset waves to its own advancing head", async () => {
    const heads: Record<string, number> = { ethereum: 100, hyperevm: 200 };
    const spec = parallelizerNetwork();
    spec.rpc!["eth_getBlockByNumber:latest"] = ({ chain }) => ({ number: heads[chain!]++, timestamp: BLOCK_TIMESTAMP });
    spec.rpc!["0x0d126627"] = ({ chain, block }) => block === (chain === "ethereum" ? "0x64" : "0xc8") ? 0n : 1n;
    const { result, network } = await runParallel(spec);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 450, redemption: { capacityUsd: 450, routeStatus: "open" },
      observedBlocks: [{ chain: "ethereum", number: 100, timestamp: BLOCK_TIMESTAMP }, { chain: "hyperevm", number: 200, timestamp: BLOCK_TIMESTAMP }],
    });
    expect(heads).toEqual({ ethereum: 101, hyperevm: 201 });
    expect(network.rpcCalls.every((c) => c.block === (c.chain === "ethereum" ? "0x64" : "0xc8"))).toBe(true);
  });

  it("retains an injected Ethereum pin but establishes a separate HyperEVM pin", async () => {
    const spec = parallelizerNetwork();
    spec.rpc!["eth_getBlockByNumber:latest"] = ({ chain }) => {
      if (chain === "ethereum") throw new Error("must retain the original Ethereum pin");
      return { number: 200, timestamp: BLOCK_TIMESTAMP };
    };
    const { result, network } = await runAdapter("parallelizer-balances", "usdp-parallel", {
      network: spec, params: { deployments: TEST_DEPLOYMENTS }, nowSec: BLOCK_TIMESTAMP,
      ctx: { observedBlock: { chain: "ethereum", number: 77, timestamp: BLOCK_TIMESTAMP - 60 } },
    });
    expect(result.metadata?.observedBlocks).toEqual([
      { chain: "ethereum", number: 77, timestamp: BLOCK_TIMESTAMP - 60 }, { chain: "hyperevm", number: 200, timestamp: BLOCK_TIMESTAMP },
    ]);
    expect(network.rpcCalls.every((c) => c.block === (c.chain === "ethereum" ? "0x4d" : "0xc8"))).toBe(true);
  });

  it("rejects the complete book when one deployment cannot establish a pin", async () => {
    const spec = parallelizerNetwork();
    spec.rpc!["hyperevm:eth_getBlockByNumber:latest"] = null;
    await expect(runParallel(spec)).rejects.toThrow("hyperevm observation block header");
  });

  it("degrades the route and excludes a paused deployment's basket from capacity", async () => {
    const { result } = await runParallel(parallelizerNetwork({ pausedVaults: [HYPER_VAULT] }));
    expect(result.slices.map((s) => s.name)).toContain("sUSDe (Ethereum + HyperEVM branches)");
    expect(result.metadata).toMatchObject({ totalReserveUsd: 450, redemption: { capacityUsd: 100, feeBps: 50, routeStatus: "degraded", routeStatusReason: expect.any(String) } });
  });

  it("pauses the route with zero capacity when every deployment is paused", async () => {
    const { result } = await runParallel(parallelizerNetwork({ pausedVaults: [ETH_VAULT, HYPER_VAULT] }));
    expect(result.metadata).toMatchObject({ totalReserveUsd: 450, redemption: { capacityUsd: 0, routeStatus: "paused" } });
    expect(result.metadata?.redemption?.feeBps).toBeUndefined();
  });

  it("fails closed when quoteRedemptionCurve returns an unlisted token or invalid payout", async () => {
    await expect(runParallel(parallelizerNetwork({ quoteByChain: { ethereum: quoteResult(["0x9000000000000000000000000000000000000009"], [995_000_000_000_000_000n]) } }), false)).rejects.toThrow("unlisted token");
    await expect(runParallel(parallelizerNetwork({ quoteByChain: { ethereum: quoteResult([FRXUSD], [0n]) } }), false)).rejects.toThrow("invalid redemption quote value");
  });

  it("fails closed when configured decimals disagree with the vault's on-chain decimals", async () => {
    await expect(runParallel(parallelizerNetwork({ decimalsByAddress: { [FRXUSD.toLowerCase()]: 6n } }), false)).rejects.toThrow("decimals mismatch (6 != 18)");
  });

  it("fails closed when a deployment identity changes", async () => {
    await expect(runParallel(parallelizerNetwork({ tokenP: BigInt("0xdead") }), false)).rejects.toThrow("tokenP identity mismatch");
  });

  it("rejects a renamed collateral-list field instead of publishing a plausible snapshot", async () => {
    const spec = parallelizerNetwork();
    spec.rpc!["0xb7181361"] = null;
    await expect(runParallel(spec, false)).rejects.toThrow("getCollateralList");
  });
});
