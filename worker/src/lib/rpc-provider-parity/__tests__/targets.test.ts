import { describe, expect, it } from "vitest";
import usdcCircleCoin from "@shared/data/stablecoins/coins/usdc-circle.json";
import usdtTetherCoin from "@shared/data/stablecoins/coins/usdt-tether.json";
import usdeEthenaCoin from "@shared/data/stablecoins/coins/usde-ethena.json";
import brzTransferoCoin from "@shared/data/stablecoins/coins/brz-transfero.json";
import { DWELLIR_CHAINS, dwellirRpcUrl } from "@shared/lib/dwellir-chains";
import { getNominalBlockIntervalSec } from "@shared/types/chain-identity";
import { buildAlchemyRpcUrl, buildChainRpcs } from "../../chain-registry";
import { getPublicRpcUrl } from "../../public-rpc-registry";
import {
  RPC_PARITY_TARGETS,
  dwellirHostForChain,
  plannedRpcParityComparator,
  resolveRpcParityComparator,
  type RpcParityTarget,
} from "../targets";

const COIN_BY_ID: Record<string, { contracts?: readonly { chain?: string; address?: string }[] }> = {
  "usdc-circle": usdcCircleCoin,
  "usdt-tether": usdtTetherCoin,
  "usde-ethena": usdeEthenaCoin,
  "brz-transfero": brzTransferoCoin,
};

function target(chainId: string): RpcParityTarget {
  const found = RPC_PARITY_TARGETS.find((candidate) => candidate.chainId === chainId);
  if (!found) throw new Error(`missing parity target for ${chainId}`);
  return found;
}

describe("rpc parity targets", () => {
  it("reads reviewed nominal block intervals from CHAIN_META", () => {
    expect(target("bsc").blockTimeSec).toBe(0.45);
    // First/last headBefore headers from the 2026-12-27 parity window. Review drift over 10%.
    for (const [id, from, start, to, end] of [
      ["polygon", 99434821, 1797857756, 99780416, 1798376156],
      ["avalanche", 103711561, 1797857758, 104213980, 1798376157],
      ["bsc", 140644596, 1797857762, 141796038, 1798376161],
    ] as const) {
      expect(Math.abs((end - start) / (to - from) / target(id).blockTimeSec - 1), id).toBeLessThan(0.1);
    }
    for (const entry of RPC_PARITY_TARGETS) {
      const reviewed = getNominalBlockIntervalSec(entry.chainId);
      if (reviewed != null) expect(entry.blockTimeSec).toBe(reviewed);
      expect(entry.blockTimeSec).toBeGreaterThan(0);
    }
  });

  it("covers every Dwellir chain exactly once, in the registry's own order", () => {
    const targetChains = RPC_PARITY_TARGETS.map((entry) => entry.chainId);
    expect(targetChains).toEqual(DWELLIR_CHAINS.map((entry) => entry.chainId));
    expect(new Set(targetChains).size).toBe(targetChains.length);
    for (const entry of DWELLIR_CHAINS) {
      // The stored host label must be the host of the URL the probe actually
      // calls, including avalanche's path suffix.
      expect(dwellirHostForChain(entry.chainId)).toBe(new URL(dwellirRpcUrl(entry)).host);
    }
  });

  it("selects only verified chain-local block-number sentinels", () => {
    expect(RPC_PARITY_TARGETS.filter((entry) => entry.latestStateProbe === "arbsys-block-number")
      .map((entry) => entry.chainId)).toEqual(["arbitrum", "robinhood", "elysium"]);
    expect(RPC_PARITY_TARGETS.filter((entry) => entry.latestStateProbe === "state-bracket")
      .map((entry) => entry.chainId)).toEqual(["xdc"]);
    const multicall3Chains = RPC_PARITY_TARGETS
      .filter((entry) => entry.latestStateProbe === "multicall3-block-number")
      .map((entry) => entry.chainId);
    // multicall3 is the reviewed default, so it must be exactly the complement
    // of the pinned arbsys/state-bracket chains above.
    expect(multicall3Chains).toEqual(
      RPC_PARITY_TARGETS.map((entry) => entry.chainId)
        .filter((chainId) => !["arbitrum", "robinhood", "elysium", "xdc"].includes(chainId)),
    );
    expect(new Set(RPC_PARITY_TARGETS.map((entry) => entry.latestStateProbe))).toEqual(
      new Set(["arbsys-block-number", "state-bracket", "multicall3-block-number"]),
    );
  });

  it("tracks a contract that the named coin lists on that chain", () => {
    for (const entry of RPC_PARITY_TARGETS) {
      const coin = COIN_BY_ID[entry.coinId];
      expect(coin, `${entry.chainId} names a tracked coin`).toBeDefined();
      expect(entry.contract).toBe(entry.contract.toLowerCase());
      const deployment = coin.contracts?.find(
        (contract) => contract.chain === entry.chainId && contract.address?.toLowerCase() === entry.contract,
      );
      expect(deployment, `${entry.chainId} deploys ${entry.contract} in ${entry.coinId}`).toBeDefined();
    }
  });

  it("resolves registry comparators from the chain's first registry endpoint", () => {
    const unkeyed = resolveRpcParityComparator(target("base"), buildChainRpcs());
    expect(unkeyed?.url).toBe(getPublicRpcUrl("base"));
    expect(unkeyed?.ref).toEqual({ operator: "public", host: "mainnet.base.org", source: "registry" });

    const keyed = resolveRpcParityComparator(target("base"), buildChainRpcs("parity-test-alchemy-key"));
    expect(keyed?.ref.operator).toBe("alchemy");
    expect(keyed?.ref.host).toBe("base-mainnet.g.alchemy.com");
    expect(resolveRpcParityComparator(target("xlayer"), buildChainRpcs("key"))?.ref.host).toBe("xlayer-mainnet.g.alchemy.com");
    // The comparator claim never carries the keyed URL's credential.
    expect(keyed?.ref.host).not.toContain("parity-test-alchemy-key");

  });

  it.each([
    ["elysium", "https://elysium-rpc.publicnode.com"],
    ["celo", "https://forno.celo.org"],
    ["xdc", "https://erpc.xinfin.network"],
    ["robinhood", "https://robinhood-rpc.publicnode.com"],
    ["arc", "https://arc-rpc.publicnode.com"],
    ["chiliz", "https://rpc.ankr.com/chiliz"],
    ["viction", "https://rpc.viction.xyz"],
  ])("keeps %s's reviewed comparator keyless and independent of consumer routing", (chainId, url) => {
    const chainRpcs = buildChainRpcs("parity-test-alchemy-key", "parity-test-drpc-key");
    for (const step of ["state", "logs"] as const) {
      expect(resolveRpcParityComparator(target(chainId), chainRpcs, step)).toEqual({
        url, ref: { operator: "public", host: new URL(url).host, source: "pin" },
      });
      expect(resolveRpcParityComparator(target(chainId), new Map(), step)?.url).toBe(url);
    }
  });

  it("falls back to the reviewed public pin for chains with no registry config", () => {
    const pinned = resolveRpcParityComparator(target("megaeth"), buildChainRpcs());
    expect(pinned?.url).toBe("https://mainnet.megaeth.com/rpc");
    expect(pinned?.ref).toEqual({ operator: "public", host: "mainnet.megaeth.com", source: "pin" });
    // A pin comparator does not depend on the registry map at all.
    expect(resolveRpcParityComparator(target("megaeth"), new Map())?.url).toBe(pinned?.url);
  });

  it("keeps HyperEVM state on keyless dRPC and requires configured Alchemy only for logs", () => {
    const entry = target("hyperevm");
    const state = { url: "https://hyperliquid.drpc.org", ref: { operator: "public", host: "hyperliquid.drpc.org", source: "pin" } };
    const keyed = buildChainRpcs("parity-test-alchemy-key");
    expect(resolveRpcParityComparator(entry, keyed)).toEqual(state);
    expect(resolveRpcParityComparator(entry, keyed, "logs")).toEqual({
      url: "https://hyperliquid-mainnet.g.alchemy.com/v2/",
      ref: { operator: "alchemy", host: "hyperliquid-mainnet.g.alchemy.com", source: "pin" },
    });
    // Origin registration alone cannot admit an unconfigured paid log pin.
    expect(resolveRpcParityComparator(entry, buildChainRpcs(), "logs")).toBeNull();
    buildAlchemyRpcUrl("hyperliquid-mainnet");
    expect(resolveRpcParityComparator(entry, keyed, "logs")).toBeNull();
    expect(resolveRpcParityComparator(entry, new Map(), "logs")).toBeNull();
    expect(resolveRpcParityComparator(entry, new Map())).toEqual(state);
    expect(plannedRpcParityComparator(entry)).toEqual(state.ref);
    expect(plannedRpcParityComparator(entry, "logs")).toEqual({
      operator: "alchemy", host: "hyperliquid-mainnet.g.alchemy.com", source: "pin",
    });
  });

  it("keeps every pin keyless and https", () => {
    for (const entry of RPC_PARITY_TARGETS) {
      for (const plan of [entry.comparator, entry.logsComparator]) {
        if (plan?.source !== "pin") continue;
        const url = new URL(plan.url);
        expect(url.protocol, entry.chainId).toBe("https:");
        expect(url.search, entry.chainId).toBe("");
      }
    }
  });


  it("returns no comparator for a registry target the runtime cannot read", () => {
    expect(resolveRpcParityComparator(target("base"), new Map())).toBeNull();
  });
});
