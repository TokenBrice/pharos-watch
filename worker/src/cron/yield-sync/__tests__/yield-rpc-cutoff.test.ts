import { afterEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { buildChainRpcs, logScanRpcEndpoints, resolveArchiveRpcTargets } from "../../../lib/chain-registry";
import { resolveRpcUrls } from "../optional-source-runtime";
import { ON_CHAIN_RATE_CONFIGS } from "../../../lib/yield-config/yield-config-rate-sources";
import { fetchOnChainRates, orderedRateEndpoints } from "../sources-onchain-rates";
import { fetchHermeticaStakingSource } from "../sources-optional-native-p3";

vi.mock("../../../lib/yield-config/yield-config-variants", () => ({ YIELD_VARIANT_MAP: {} }));
vi.mock("../../../lib/yield-config/yield-config-rate-sources", () => ({
  ON_CHAIN_RATE_CONFIGS: ["base-a", "base-b"].map((stablecoinId) => ({
    stablecoinId, chain: "base", contract: "0x" + "1".repeat(40), selector: "0x07a2d13a", decimals: 0, inputAmount: "1",
  })),
}));

afterEach(() => vi.restoreAllMocks());

describe("independent yield readers", () => {
  it.each([undefined, "dwellir"])("admits Stable public state reads with Dwellir %s", (dwellirApiKey) => {
    const config = buildChainRpcs("key", undefined, { dwellirApiKey }).get("stable");
    expect(resolveRpcUrls(config, { order: "primary-first" })).toEqual(["https://rpc.stable.xyz", "https://stable.drpc.org"]);
    expect(logScanRpcEndpoints(config).some((endpoint) => endpoint.operator === "public")).toBe(false);
  });

  it("uses the same Stable public route to resolve a head and read the pinned rate", async () => {
    const config = { ...ON_CHAIN_RATE_CONFIGS[0]!, stablecoinId: "gpyusdse-galaxy", chain: "stable" };
    vi.spyOn(ON_CHAIN_RATE_CONFIGS, Symbol.iterator).mockReturnValueOnce([config].values());
    const observedAt = Math.floor(Date.now() / 1000) - 1;
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result: {
        number: "0x2a", timestamp: "0x" + observedAt.toString(16), hash: "0x" + "ab".repeat(32),
      } }))
      .mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + "1".padStart(64, "0") }));
    const result = await fetchOnChainRates(undefined, buildChainRpcs());
    expect(result.rates.get("gpyusdse-galaxy")).toMatchObject({ rate: 1, sourceObservedAt: observedAt });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(["https://rpc.stable.xyz", "https://rpc.stable.xyz"]);
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body)).params[1]).toBe("0x2a");
  });

  it.each([undefined, "key"])("limits Base PublicNode preference to Yield rate reads (key %s)", (key) => {
    const config = buildChainRpcs(key).get("base");
    const ordinary = "https://mainnet.base.org";
    const publicNode = "https://base-rpc.publicnode.com";
    const alchemy = expect.stringContaining("alchemy");
    const inventory = key ? [alchemy, ordinary] : [ordinary, publicNode];
    expect(orderedRateEndpoints(config).map(({ url }) => url)).toEqual(key ? [alchemy, publicNode, ordinary] : [publicNode, ordinary]);
    expect(logScanRpcEndpoints(config).map(({ url }) => url)).toEqual(inventory);
    expect(resolveArchiveRpcTargets("base", config).map(({ url }) => url)).toEqual(inventory);
    expect(resolveArchiveRpcTargets("base", config, null, "logs").filter((row) => row.canBatch).map(({ url }) => url)).toEqual(inventory);
  });

  it.each([false, true])("pins Base at Alchemy and retries all-error batches (singles=%s)", async (requireSingles) => {
    const chains = buildChainRpcs("test-key");
    const urls = orderedRateEndpoints(chains.get("base")).map(({ url }) => url);
    expect(urls).toEqual([expect.stringContaining("alchemy"), "https://base-rpc.publicnode.com", "https://mainnet.base.org"]);
    const observedAt = Math.floor(Date.now() / 1000) - 2;
    const calls: string[] = [];
    const blocks: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push(String(url));
      if (body.method === "eth_getBlockByNumber") return Response.json({
        id: body.id, jsonrpc: "2.0", result: { number: "0x2a", timestamp: "0x" + observedAt.toString(16), hash: "0x" + "ab".repeat(32) },
      });
      const answer = (call: { id: number; params: string[] }) => {
        blocks.push(call.params[1]!);
        return Array.isArray(body) && (requireSingles || String(url) === urls[0])
          ? { id: call.id, jsonrpc: "2.0", error: { code: -32000, message: "header not found" } }
          : { id: call.id, jsonrpc: "2.0", result: "0x" + "1".padStart(64, "0") };
      };
      return Response.json(Array.isArray(body) ? body.map(answer) : answer(body));
    });
    const result = await fetchOnChainRates(undefined, chains);
    expect(calls).toEqual(requireSingles ? [urls[0], ...urls, urls[0], urls[0]] : [urls[0], urls[0], urls[1]]);
    expect(new Set(blocks)).toEqual(new Set(["0x2a"]));
    expect([...result.rates.values()]).toEqual(Array(2).fill({ rate: 1, sourceObservedAt: observedAt, sourceTvlUsd: null }));
  });

  it("reads sUSDh without any DefiLlama variant configuration", async () => {
    const now = Math.floor(Date.now() / 1000);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
      canonical: true, height: 9754084, block_time: now, index_block_hash: "0x" + "ab".repeat(32),
    }));
    for (const result of ["0x0703", "0x03", ...["7acac41", "8768258bc0c1", "692a2fd8d03b"].map((s) => "0x0701" + s.padStart(32, "0"))]) {
      fetch.mockResolvedValueOnce(Response.json({ okay: true, result }));
    }
    const source = await fetchHermeticaStakingSource(now, new AbortController().signal, undefined, 50,
      mockD1([{ match: "FROM yield_history", rows: [] }]));
    expect(source).toMatchObject({ chain: "stacks", yieldSource: "Hermetica staking (sUSDh)",
      venueProtocol: "hermetica", yieldType: "lending-opportunity", observationKind: "anchor-only" });
  });
});
