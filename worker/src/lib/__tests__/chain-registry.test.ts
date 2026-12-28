import { describe, expect, it, vi } from "vitest";
import { CHAIN_META } from "@shared/types/chain-identity";
import { TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { selectCuratedAggregateOnchainSupplyProbeContracts } from "@shared/lib/onchain-supply-probe";
import { DWELLIR_CHAINS, dwellirRpcUrl } from "@shared/lib/dwellir-chains";
import { getPublicFallbackRpcUrls } from "../public-rpc-registry";
import { makePorCoin } from "../../cron/reserve-adapters/__tests__/reserve-adapter.test-support";
import { aggregateMultichainErc20Supply } from "../../cron/reserve-adapters/multichain-supply";
import {
  buildAlchemyRpcUrl,
  buildChainRpcs,
  DWELLIR_ONLY_PUBLIC_FALLBACKS,
  DWELLIR_ONLY_REGISTRY_CHAINS,
  getRpcAuthHeaders,
  hasRegistryRpc,
  logScanRpcEndpoints,
  primaryRpcUrl,
  registerRpcAuth,
  registryRpcEndpoints,
  registryRpcUrls,
  resetChainRegistryStateForTests,
} from "../chain-registry";

const ALCHEMY_KEY = "alchemy-test-key";
const DRPC_KEY = "drpc-test-key";
const DWELLIR_KEY = "dwellir-test-key";

describe("public supply RPC provider exclusions", () => {
  it("never routes Polygon supply through the known zero-valued eth_call provider", () => {
    const chainRpcs = buildChainRpcs();
    expect(getPublicFallbackRpcUrls("polygon")).toEqual([
      "https://polygon-bor-rpc.publicnode.com",
      "https://polygon.drpc.org",
    ]);
    for (const meta of TRACKED_STABLECOINS) {
      for (const { config, contract } of selectCuratedAggregateOnchainSupplyProbeContracts(meta) ?? []) {
        const defaults = registryRpcUrls(chainRpcs.get(contract.chain));
        const urls = [config.rpcUrl ?? defaults[0], config.fallbackRpcUrl ?? defaults[1]];
        for (const url of urls) {
          if (url) expect(new URL(url).hostname, `${meta.id}:${contract.chain}`).not.toBe("polygon-rpc.com");
        }
      }
    }
  });
});

const KEY_COMBINATIONS = [
  {
    label: "no key",
    alchemyApiKey: undefined,
    drpcApiKey: undefined,
  },
  {
    label: "alchemy only",
    alchemyApiKey: ALCHEMY_KEY,
    drpcApiKey: undefined,
  },
  {
    label: "drpc only",
    alchemyApiKey: undefined,
    drpcApiKey: DRPC_KEY,
  },
  {
    label: "both keys",
    alchemyApiKey: ALCHEMY_KEY,
    drpcApiKey: DRPC_KEY,
  },
] satisfies readonly {
  label: string;
  alchemyApiKey: string | undefined;
  drpcApiKey: string | undefined;
}[];

function dwellirEntry(chainId: string) {
  const entry = DWELLIR_CHAINS.find((candidate) => candidate.chainId === chainId);
  if (!entry) throw new Error(`No DWELLIR_CHAINS entry for ${chainId}`);
  return entry;
}

describe("buildChainRpcs", () => {
  it("does not label unverified Monad public endpoints as archive evidence", () => {
    const rpcs = buildChainRpcs(undefined, undefined);
    const endpoints = registryRpcEndpoints(rpcs.get("monad"));
    expect(endpoints.length).toBeGreaterThan(0);
    expect(endpoints.every(endpoint => !endpoint.keyed && endpoint.verifiedAt === undefined)).toBe(true);
  });
  it("emits no Dwellir endpoint at all without a Dwellir key", () => {
    for (const { alchemyApiKey, drpcApiKey } of KEY_COMBINATIONS) {
      const chainRpcs = buildChainRpcs(alchemyApiKey, drpcApiKey);
      expect(chainRpcs.size).toBeGreaterThan(0);

      for (const config of chainRpcs.values()) {
        expect(config.endpoints.some((endpoint) => endpoint.operator === "dwellir")).toBe(false);
        expect(config.endpoints.some((endpoint) => endpoint.url.includes(".n.dwellir.com"))).toBe(false);
        const fallbackUrl = (DWELLIR_ONLY_PUBLIC_FALLBACKS as Record<string, string>)[config.chainId];
        for (const endpoint of config.endpoints.filter(({ position }) => position === "supplemental")) {
          expect(endpoint).toMatchObject({
            operator: fallbackUrl || ["pharos", "ink", "celo", "elysium"].includes(config.chainId) ? "public" : "alchemy",
            stateHistory: fallbackUrl ? "recent" : ["ink", "celo", "elysium"].includes(config.chainId) ? "unknown" : "archive",
            logsHistory: "none",
          });
        }
        if (fallbackUrl) expect([config.endpoints.map(({ url }) => url), logScanRpcEndpoints(config)]).toEqual([[fallbackUrl], []]);
      }
    }
  });

  it.each(KEY_COMBINATIONS)("adds Celo PublicNode after the incumbent state routes ($label)", ({ alchemyApiKey, drpcApiKey }) => {
    const celo = buildChainRpcs(alchemyApiKey, drpcApiKey).get("celo")!;
    expect(celo.endpoints.map(({ operator }) => operator)).toEqual(drpcApiKey
      ? ["drpc", "public", "public"] : ["public", "public"]);
    expect(celo.endpoints[celo.endpoints.length - 2]?.url).toBe("https://forno.celo.org");
    expect((celo?.endpoints.filter((endpoint) => endpoint.position === "supplemental") ?? [])).toMatchObject([{
      url: "https://celo-rpc.publicnode.com", position: "supplemental", stateHistory: "unknown", logsHistory: "none",
    }]);
    expect(logScanRpcEndpoints(celo)).toEqual(registryRpcEndpoints(celo));
  });

  it.each(KEY_COMBINATIONS)("keeps Ink and Elysium public state reads outside archive/log inventory ($label)", ({ alchemyApiKey, drpcApiKey }) => {
    const ink = buildChainRpcs(alchemyApiKey, drpcApiKey).get("ink")!;
    expect((ink?.endpoints.filter((endpoint) => endpoint.position === "supplemental") ?? [])).toEqual([
      "https://rpc-gel.inkonchain.com", "https://rpc-qnd.inkonchain.com",
    ].map(url => ({
      url, operator: "public", keyed: false, position: "supplemental",
      stateHistory: "unknown", logsHistory: "none", verifiedAt: "2026-11-04",
    })));
    expect(hasRegistryRpc(ink)).toBe(Boolean(alchemyApiKey));
    expect(logScanRpcEndpoints(ink).map(endpoint => endpoint.operator)).toEqual(alchemyApiKey ? ["alchemy"] : []);
    const elysium = buildChainRpcs(alchemyApiKey, drpcApiKey).get("elysium")!;
    expect((elysium?.endpoints.filter((endpoint) => endpoint.position === "supplemental") ?? [])).toEqual([{
      url: "https://elysium-rpc.publicnode.com", operator: "public", keyed: false, position: "supplemental",
      stateHistory: "unknown", logsHistory: "none", verifiedAt: "2026-12-12",
    }]);
    // Reviewed membership is static; without a Dwellir key it exposes no registry or log route.
    expect(hasRegistryRpc(elysium)).toBe(true);
    expect([registryRpcUrls(elysium), logScanRpcEndpoints(elysium)]).toEqual([[], []]);
  });

  it("keeps Pharos public state readers available without credentials and outside log inventories", () => {
    const pharos = buildChainRpcs().get("pharos")!;
    expect(registryRpcUrls(pharos)).toEqual([]);
    expect(logScanRpcEndpoints(pharos)).toEqual([]);
    expect((pharos?.endpoints.filter((endpoint) => endpoint.position === "supplemental") ?? [])).toEqual([
      { url: "https://rpc.pharos.xyz", operator: "public", keyed: false, position: "supplemental", stateHistory: "archive", logsHistory: "none", verifiedAt: "2026-10-05", maxLogBlockSpan: 1000, noBatch: true },
      { url: "https://api.zan.top/public/pharos-mainnet", operator: "public", keyed: false, position: "supplemental", stateHistory: "archive", logsHistory: "none", verifiedAt: "2026-10-05", maxLogBlockSpan: 1000, noBatch: true },
    ]);
  });

  it.each([["monad", 100_000], ["ink", 1000], ["berachain", 1000], ["xlayer", 10_000, "2026-11-27"]] as const)("admits reviewed %s archive logs only with the keyed provider", (chainId, span, verifiedAt: string = "2026-10-05") => {
    const unkeyed = buildChainRpcs().get(chainId);
    expect(logScanRpcEndpoints(unkeyed).some(endpoint => endpoint.operator === "alchemy")).toBe(false);
    const keyed = buildChainRpcs(ALCHEMY_KEY).get(chainId)!;
    expect(primaryRpcUrl(keyed)).toBe(`https://${chainId}-mainnet.g.alchemy.com/v2/`);
    expect(logScanRpcEndpoints(keyed)[0]).toMatchObject({
      operator: "alchemy", position: "registry", stateHistory: "archive",
      logsHistory: "full", maxLogBlockSpan: span, verifiedAt,
    });
    expect(keyed.endpoints.filter(endpoint => endpoint.operator === "alchemy")).toHaveLength(1);
    expect(getRpcAuthHeaders(primaryRpcUrl(keyed)!)).toBeDefined();
  });

  it("keeps keyed Berachain state primary and admits its probed wider public archive fallback", () => {
    const config = buildChainRpcs(ALCHEMY_KEY).get("berachain")!;
    expect(primaryRpcUrl(config)).toBe("https://berachain-mainnet.g.alchemy.com/v2/");
    expect(logScanRpcEndpoints(config)[1]).toMatchObject({
      url: "https://rpc.berachain.com", operator: "public", keyed: false,
      stateHistory: "archive", logsHistory: "full", maxLogBlockSpan: 10_000, verifiedAt: "2026-10-06",
    });
  });

  it("retains the reviewed keyless Berachain archive route when the Alchemy key is absent", () => {
    const keyless = buildChainRpcs().get("berachain");
    expect(registryRpcUrls(keyless)).toEqual(["https://rpc.berachain.com"]);
    expect(hasRegistryRpc(keyless)).toBe(true);

    const admittedDwellir = buildChainRpcs(undefined, undefined, { dwellirApiKey: DWELLIR_KEY }).get("berachain")!;
    expect(hasRegistryRpc(admittedDwellir)).toBe(true);
    expect(primaryRpcUrl(admittedDwellir)).toMatch(/dwellir\.com/);
    expect(registryRpcUrls(admittedDwellir)).toContain("https://rpc.berachain.com");
  });

  it("does not omit a Berachain reserve-supply leg as noRpc in a keyless Dwellir build", async () => {
    const chainRpcs = buildChainRpcs(undefined, undefined, { dwellirApiKey: DWELLIR_KEY });
    const coin = makePorCoin({
      contracts: [
        { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 6 },
        { chain: "berachain", address: "0x0000000000000000000000000000000000000002", decimals: 18 },
      ],
    });
    const supply = await aggregateMultichainErc20Supply({
      coin, adapterKey: "keyless-berachain", signal: new AbortController().signal,
      ctx: { chainRpcs }, readEvmSupply: vi.fn(async () => 1_000_000n),
    });

    expect(supply.omittedNoRpcChains).toEqual([]);
    expect(supply.contributions.map((row) => row.chain)).toEqual(["ethereum", "berachain"]);
  });



  it("maps registry operators to alchemy/drpc keyed and public unkeyed", () => {
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY);

    expect(chainRpcs.get("ethereum")!.endpoints).toEqual([
      {
        url: "https://eth-mainnet.g.alchemy.com/v2/",
        operator: "alchemy",
        keyed: true,
        position: "registry",
        stateHistory: "unknown",
        logsHistory: "unknown",
        maxLogBlockSpan: 10_000,
      },
      {
        url: "https://ethereum-rpc.publicnode.com",
        operator: "public",
        keyed: false,
        position: "registry",
        stateHistory: "unknown",
        logsHistory: "unknown",
      },
    ]);
    expect(chainRpcs.get("gnosis")!.endpoints[0]).toMatchObject({ operator: "drpc", keyed: true });
    // The public fantom endpoint is served by dRPC but is keyless, so it stays public/unkeyed.
    expect(buildChainRpcs().get("fantom")!.endpoints[0]).toMatchObject({
      url: "https://fantom.drpc.org",
      operator: "public",
      keyed: false,
    });
  });

  it.each([["ethereum", 10_000], ["arbitrum", 2_000_000], ["base", 100_000], ["optimism", 2_000_000]] as const)(
    "declares only the live-probed keyed %s log range", (chain, span) => {
      expect(buildChainRpcs(ALCHEMY_KEY).get(chain)!.endpoints[0]).toMatchObject({
        operator: "alchemy", maxLogBlockSpan: span,
      });
      expect(buildChainRpcs().get(chain)!.endpoints.every(endpoint => endpoint.maxLogBlockSpan === undefined)).toBe(true);
    },
  );

  it.each(KEY_COMBINATIONS)("attaches exactly one Dwellir endpoint without changing membership ($label)", ({ alchemyApiKey, drpcApiKey }) => {
    const withKey = buildChainRpcs(alchemyApiKey, drpcApiKey, { dwellirApiKey: DWELLIR_KEY });
    const withoutKey = buildChainRpcs(alchemyApiKey, drpcApiKey);
    for (const entry of DWELLIR_CHAINS) {
      const config = withKey.get(entry.chainId)!;
      const previous = withoutKey.get(entry.chainId);
      expect(hasRegistryRpc(config), entry.chainId).toBe(hasRegistryRpc(previous));
      expect(Boolean(primaryRpcUrl(config)), entry.chainId).toBe(hasRegistryRpc(previous));
      expect(config.endpoints.filter((endpoint) => endpoint.operator !== "dwellir"))
        .toEqual(previous?.endpoints ?? []);
      const dwellir = config.endpoints.filter((endpoint) => endpoint.operator === "dwellir");
      expect(dwellir).toHaveLength(1);
      expect(config.endpoints[0]).toBe(dwellir[0]);
      expect(dwellir[0]).toMatchObject({
        url: dwellirRpcUrl(entry), maxLogBlockSpan: entry.maxLogBlockSpan,
        position: hasRegistryRpc(previous) ? "registry" : "supplemental",
      });
    }
  });

  it("prefers Ethereum's archive host for state and full-history logs", () => {
    const baseline = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY).get("ethereum")!;
    const admitted = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY, { dwellirApiKey: DWELLIR_KEY }).get("ethereum")!;
    expect(primaryRpcUrl(admitted)).toBe("https://api-ethereum-mainnet.n.dwellir.com");
    expect(registryRpcUrls(admitted).slice(1)).toEqual(registryRpcUrls(baseline));
    expect(admitted.endpoints[0]).toMatchObject({
      url: "https://api-ethereum-mainnet.n.dwellir.com", operator: "dwellir", position: "registry",
      stateHistory: "archive", logsHistory: "full", maxLogBlockSpan: 10_000, verifiedAt: "2026-10-13",
    });
    expect(logScanRpcEndpoints(admitted).slice(1)).toEqual(logScanRpcEndpoints(baseline));
  });

  it.each(["linea", "scroll", "unichain", "worldchain", "megaeth", "stable"])(
    "promotes %s Dwellir while leaving census Alchemy supplemental", (chainId) => {
      const baseline = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY).get(chainId);
      const admitted = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY, { dwellirApiKey: DWELLIR_KEY }).get(chainId);
      expect((admitted?.endpoints.filter((endpoint) => endpoint.position === "supplemental") ?? []).map((endpoint) => endpoint.operator)).toEqual(["alchemy"]);
      expect(registryRpcUrls(baseline)).toEqual([]);
      expect(primaryRpcUrl(admitted)).toBe(dwellirRpcUrl(dwellirEntry(chainId)));
      expect(hasRegistryRpc(admitted)).toBe(true);
      expect(logScanRpcEndpoints(admitted)).toEqual([expect.objectContaining({ operator: "dwellir" })]);
    },
  );

  it.each(["ethereum", "mantle", "sonic", "gnosis", "tempo", "plasma", "base", "arbitrum", "optimism", "avalanche", "polygon"])(
    "promotes %s state before keyed and keyless incumbents", (chainId) => {
      for (const { alchemyApiKey, drpcApiKey } of KEY_COMBINATIONS) {
        const baseline = buildChainRpcs(alchemyApiKey, drpcApiKey).get(chainId);
        const admitted = buildChainRpcs(alchemyApiKey, drpcApiKey, { dwellirApiKey: DWELLIR_KEY }).get(chainId);
        expect(registryRpcEndpoints(admitted)[0]).toMatchObject({ operator: "dwellir", position: "registry" });
        expect(registryRpcUrls(admitted).slice(1)).toEqual(registryRpcUrls(baseline));
      }
    },
  );

  it.each(["gnosis", "base", "arbitrum", "optimism", "avalanche"])(
    "puts %s Dwellir logs first independent of state placement and retains incumbents", (chainId) => {
      const baseline = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY).get(chainId);
      const admitted = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY, { dwellirApiKey: DWELLIR_KEY }).get(chainId)!;
      const dwellir = admitted.endpoints.find((endpoint) => endpoint.operator === "dwellir")!;
      const reordered = { ...admitted, endpoints: [...admitted.endpoints.filter((endpoint) => endpoint !== dwellir),
        { ...dwellir, position: "supplemental" as const }] };
      expect(logScanRpcEndpoints(reordered)[0]).toMatchObject({ operator: "dwellir" });
      expect(logScanRpcEndpoints(reordered).slice(1)).toEqual(logScanRpcEndpoints(baseline));
      expect(logScanRpcEndpoints({ ...reordered, endpoints: reordered.endpoints.map((endpoint) => endpoint.operator === "dwellir"
        ? { ...endpoint, logsHistory: "none" as const } : endpoint) })).toEqual(logScanRpcEndpoints(baseline));
    },
  );

  it("routes BSC archive state and full-history logs first", () => {
    const baseline = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY).get("bsc");
    const admitted = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY, { dwellirApiKey: DWELLIR_KEY }).get("bsc");
    expect(registryRpcUrls(admitted).slice(1)).toEqual(registryRpcUrls(baseline));
    expect(logScanRpcEndpoints(admitted)[0]).toMatchObject({
      operator: "dwellir", stateHistory: "archive", logsHistory: "full", maxLogBlockSpan: 10_000, verifiedAt: "2026-12-21",
    });
    expect(logScanRpcEndpoints(admitted).slice(1)).toEqual(logScanRpcEndpoints(baseline));
  });

  it("excludes disabled routes without dropping reviewed registry membership", () => {
    const disabled = new Set(DWELLIR_CHAINS.map(entry => entry.chainId));
    const rpcs = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY, {
      dwellirApiKey: DWELLIR_KEY, dwellirRoutingDisabledChains: disabled,
    });
    const baseline = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY);
    for (const chainId of disabled) {
      const config = rpcs.get(chainId)!;
      expect(registryRpcUrls(config)).toEqual(registryRpcUrls(baseline.get(chainId)));
      expect(config.endpoints[config.endpoints.length - 1]).toMatchObject({
        operator: "dwellir", position: DWELLIR_ONLY_REGISTRY_CHAINS.has(chainId) ? "registry" : "supplemental",
      });
      expect(logScanRpcEndpoints(config).some((endpoint) => endpoint.operator === "dwellir")).toBe(false);
    }
  });

  it("does not treat census-only endpoints as available registry routes", () => {
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY);
    for (const chainId of ["hyperevm", "linea", "scroll", "zksync", "abstract", "unichain", "worldchain", "megaeth", "stable"]) {
      const config = chainRpcs.get(chainId);
      expect(config, chainId).toBeDefined();
      expect(hasRegistryRpc(config), chainId).toBe(DWELLIR_ONLY_REGISTRY_CHAINS.has(chainId));
      expect(primaryRpcUrl(config), chainId).toBeUndefined();
      expect(registryRpcUrls(config), chainId).toEqual([]);
      expect(logScanRpcEndpoints(config), chainId).toEqual([]);
      expect((config?.endpoints.filter((endpoint) => endpoint.position === "supplemental") ?? []), chainId).toEqual([
        expect.objectContaining({ operator: "alchemy", stateHistory: "archive", logsHistory: "none" }),
      ]);
    }
  });

  it("keeps every excluded chain supplemental", () => {
    const chainRpcs = buildChainRpcs(undefined, undefined, { dwellirApiKey: DWELLIR_KEY });

    for (const chainId of ["hyperevm", "xdc"]) {
      const config = chainRpcs.get(chainId);
      expect(config, chainId).toBeDefined();
      expect(hasRegistryRpc(config), chainId).toBe(false);
      expect(primaryRpcUrl(config), chainId).toBeUndefined();
      expect(registryRpcUrls(config), chainId).toEqual([]);
      expect(logScanRpcEndpoints(config), chainId).toEqual([]);
      expect((config?.endpoints.filter((endpoint) => endpoint.position === "supplemental") ?? []), chainId).toHaveLength(1);
      expect(config, chainId).toMatchObject({
        chainName: CHAIN_META[chainId]!.name,
        explorerUrl: CHAIN_META[chainId]!.explorerUrl,
        type: "evm",
      });
    }
  });

  it("promotes exactly the reviewed Dwellir-only scope and retains it without admission", () => {
    expect([...DWELLIR_ONLY_REGISTRY_CHAINS]).toEqual([
      "linea", "zksync", "stable", "megaeth", "worldchain", "scroll", "unichain",
      "flow", "manta", "cronos", "pulsechain", "immutable-zkevm", "boba", "astar", "taiko",
      "chiliz", "viction", "elysium",
    ]);
    for (const { alchemyApiKey, drpcApiKey } of KEY_COMBINATIONS) {
      const admitted = buildChainRpcs(alchemyApiKey, drpcApiKey, { dwellirApiKey: DWELLIR_KEY });
      const unadmitted = buildChainRpcs(alchemyApiKey, drpcApiKey);
      const disabled = buildChainRpcs(alchemyApiKey, drpcApiKey, {
        dwellirApiKey: DWELLIR_KEY, dwellirRoutingDisabledChains: DWELLIR_ONLY_REGISTRY_CHAINS,
      });
      for (const chainId of DWELLIR_ONLY_REGISTRY_CHAINS) {
        expect(registryRpcEndpoints(admitted.get(chainId))).toEqual([
          expect.objectContaining({ operator: "dwellir", position: "registry" }),
        ]);
        for (const map of [admitted, unadmitted, disabled]) expect(hasRegistryRpc(map.get(chainId)), chainId).toBe(true);
        for (const map of [unadmitted, disabled]) {
          expect(registryRpcUrls(map.get(chainId)), chainId).toEqual([]);
          expect(primaryRpcUrl(map.get(chainId)), chainId).toBeUndefined();
          expect(logScanRpcEndpoints(map.get(chainId)), chainId).toEqual([]);
        }
      }
    }
  });

  it("prefers Arc Dwellir while preserving its public fallback order", () => {
    const arc = buildChainRpcs(undefined, undefined, { dwellirApiKey: DWELLIR_KEY }).get("arc");
    expect(registryRpcUrls(arc)).toEqual([
      "https://api-arc-mainnet.n.dwellir.com", "https://rpc.mainnet.arc.io", "https://arc.drpc.org",
    ]);
    expect(hasRegistryRpc(arc)).toBe(true);
    expect(logScanRpcEndpoints(arc)[0]).toMatchObject({
      operator: "dwellir", stateHistory: "archive", logsHistory: "full", maxLogBlockSpan: 10_000,
    });
  });

  it("never puts the Dwellir key in a URL and serves it as an X-Api-Key header", () => {
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY, { dwellirApiKey: DWELLIR_KEY });

    for (const config of chainRpcs.values()) {
      for (const endpoint of config.endpoints) {
        expect(endpoint.url, config.chainId).not.toContain(DWELLIR_KEY);
      }
    }

    const ethereumUrl = dwellirRpcUrl(dwellirEntry("ethereum"));
    expect(getRpcAuthHeaders(ethereumUrl)).toEqual({ "X-Api-Key": DWELLIR_KEY });
    // Auth is keyed by origin, so every path on the Dwellir host resolves it.
    const avalancheUrl = new URL(dwellirRpcUrl(dwellirEntry("avalanche")));
    expect(avalancheUrl.pathname).toBe("/ext/bc/C/rpc");
    expect(getRpcAuthHeaders(`${avalancheUrl.origin}/ext/bc/C/rpc`)).toEqual({ "X-Api-Key": DWELLIR_KEY });
    expect(getRpcAuthHeaders(`${avalancheUrl.origin}/other/path`)).toEqual({ "X-Api-Key": DWELLIR_KEY });
    expect(getRpcAuthHeaders("https://ethereum-rpc.publicnode.com")).toBeUndefined();
  });

  it("rejects a second provider claiming an already-registered origin", () => {
    registerRpcAuth("alchemy", "https://auth-collision.test/v2/", { Authorization: "Bearer first" });
    expect(() =>
      registerRpcAuth("dwellir", "https://auth-collision.test/ext/bc/C/rpc", { "X-Api-Key": "other" }),
    ).toThrow(/already registered for provider alchemy/);

    // The same provider re-registers (key rotation) and keeps its origin.
    registerRpcAuth("alchemy", "https://auth-collision.test/v2/other", { Authorization: "Bearer second" });
    expect(getRpcAuthHeaders("https://auth-collision.test/anything")).toEqual({
      Authorization: "Bearer second",
    });
  });

  it("derives full-history log eligibility without expanding inventory membership", () => {
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY, { dwellirApiKey: DWELLIR_KEY });
    const baseline = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY);
    for (const entry of DWELLIR_CHAINS) {
      expect(logScanRpcEndpoints(chainRpcs.get(entry.chainId)).some(endpoint => endpoint.operator === "dwellir"), entry.chainId)
        .toBe(hasRegistryRpc(baseline.get(entry.chainId)) && entry.logsHistory === "full");
    }
  });

  it("does not relabel Monad or zkSync as archive after promotion", () => {
    const chainRpcs = buildChainRpcs(undefined, undefined, { dwellirApiKey: DWELLIR_KEY });
    for (const chain of ["monad", "zksync"]) {
      expect(chainRpcs.get(chain)?.endpoints.find(endpoint => endpoint.operator === "dwellir")?.stateHistory).toBe("recent");
    }
  });

  it("never clears Dwellir auth when a later build omits the key", () => {
    const ethereumUrl = dwellirRpcUrl(dwellirEntry("ethereum"));
    buildChainRpcs(undefined, undefined, { dwellirApiKey: DWELLIR_KEY });
    expect(getRpcAuthHeaders(ethereumUrl)).toEqual({ "X-Api-Key": DWELLIR_KEY });

    buildChainRpcs(undefined, undefined);
    buildAlchemyRpcUrl("eth-mainnet");

    expect(getRpcAuthHeaders(ethereumUrl)).toEqual({ "X-Api-Key": DWELLIR_KEY });
  });

  it("includes public-only Tempo RPC resolution", () => {
    const tempo = buildChainRpcs().get("tempo");

    expect(tempo).toMatchObject({
      chainId: "tempo",
      chainName: "Tempo",
      type: "evm",
      explorerUrl: "https://explorer.tempo.xyz",
    });
    expect(registryRpcUrls(tempo)).toEqual(["https://rpc.tempo.xyz"]);
    expect(registryRpcEndpoints(tempo).every((endpoint) => endpoint.operator === "public")).toBe(true);
  });

  it.each([
    ["plume", "Plume", "https://rpc.plume.org", "https://explorer.plumenetwork.xyz"],
    ["monad", "Monad", "https://rpc.monad.xyz", "https://explorer.monad.xyz", "https://monad-mainnet.drpc.org"],
    ["mantle", "Mantle", "https://rpc.mantle.xyz", "https://mantlescan.xyz"],
    ["morph-l2", "Morph", "https://rpc.morphl2.io", "https://explorer.morphl2.io"],
    ["abcore", "AB Core", "https://rpc.core.ab.org", "https://explorer.core.ab.org"],
    ["xlayer", "X Layer", "https://rpc.xlayer.tech", "https://www.oklink.com/xlayer", "https://xlayer.drpc.org"],
  ])("includes public-only %s RPC resolution for usd1 supply aggregation", (chainId, chainName, rpcUrl, explorerUrl, ...fallbackUrls) => {
    const config = buildChainRpcs().get(chainId);

    expect(config).toMatchObject({ chainId, chainName, type: "evm", explorerUrl });
    expect(registryRpcUrls(config)).toEqual([rpcUrl, ...fallbackUrls]);
    expect(primaryRpcUrl(config)).toBe(rpcUrl);
    expect(registryRpcEndpoints(config).every((endpoint) => endpoint.operator === "public")).toBe(true);
  });

  it("uses the public Fantom endpoint without a key and as the keyed fallback", () => {
    expect(primaryRpcUrl(buildChainRpcs().get("fantom"))).toBe("https://fantom.drpc.org");
    expect(registryRpcUrls(buildChainRpcs(undefined, DRPC_KEY).get("fantom"))).toEqual([
      `https://lb.drpc.org/ogrpc?network=fantom&dkey=${DRPC_KEY}`,
      "https://fantom.drpc.org",
    ]);
  });

  it("keeps Alchemy API keys out of RPC URLs and serves them as a bearer header", () => {
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY);
    const ethereum = chainRpcs.get("ethereum")!;

    expect(primaryRpcUrl(ethereum)).toBe("https://eth-mainnet.g.alchemy.com/v2/");
    expect(getRpcAuthHeaders(primaryRpcUrl(ethereum)!)).toEqual({ Authorization: `Bearer ${ALCHEMY_KEY}` });
  });

  it("clears a stale Alchemy bearer when its URL is built without a key", () => {
    const url = buildAlchemyRpcUrl("eth-mainnet", ALCHEMY_KEY);
    expect(getRpcAuthHeaders(url)).toEqual({ Authorization: `Bearer ${ALCHEMY_KEY}` });

    expect(buildAlchemyRpcUrl("eth-mainnet")).toBe(url);
    expect(getRpcAuthHeaders(url)).toBeUndefined();
  });

  it("clears registered provider auth through the shared-process reset hook", () => {
    const url = buildAlchemyRpcUrl("eth-mainnet", ALCHEMY_KEY);
    expect(getRpcAuthHeaders(url)).toEqual({ Authorization: `Bearer ${ALCHEMY_KEY}` });

    resetChainRegistryStateForTests();
    expect(getRpcAuthHeaders(url)).toBeUndefined();
  });

  it("prepends keyed Solana RPCs in Alchemy then dRPC order", () => {
    const solana = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY).get("solana");

    expect(solana).toMatchObject({
      chainId: "solana",
      chainName: "Solana",
      type: "other",
      explorerUrl: "https://solscan.io",
    });
    expect(registryRpcUrls(solana)).toEqual([
      "https://solana-mainnet.g.alchemy.com/v2/",
      `https://lb.drpc.org/ogrpc?network=solana&dkey=${DRPC_KEY}`,
    ]);
  });

  it("keeps the Alchemy key out of the Solana RPC URL and serves it as an auth header", () => {
    const solana = buildChainRpcs(ALCHEMY_KEY, DRPC_KEY).get("solana");
    const alchemyUrl = primaryRpcUrl(solana)!;

    expect(alchemyUrl).not.toContain(ALCHEMY_KEY);
    expect(getRpcAuthHeaders(alchemyUrl)).toEqual({ Authorization: `Bearer ${ALCHEMY_KEY}` });
  });
});
