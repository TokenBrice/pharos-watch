import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/evm-rpc", () => ({
  fetchEvmUint256AtBlock: vi.fn(),
}));

import type { ChainRpcConfig } from "../../lib/chain-registry";
import { fetchEvmUint256AtBlock } from "../../lib/evm-rpc";
import { makeChainRpcConfig } from "../../test-helpers/chain-rpc-fixtures.test-support";
import { fetchCompoundV3SupplyRates } from "../yield-sync/sources-rpc";

const mockEvmCall = vi.mocked(fetchEvmUint256AtBlock);

function makeChainRpcs(chains: string[] = ["ethereum"]): Map<string, ChainRpcConfig> {
  return new Map(chains.map((chain): [string, ChainRpcConfig] => [
    chain,
    makeChainRpcConfig({
      chainId: chain,
      rpcUrls: [`https://rpc.${chain}.example.com`, `https://fallback.${chain}.example.com`],
      explorerUrl: `https://explorer.${chain}.example.com`,
    }),
  ]));
}

const usdcPrices = () => new Map([["usdc-circle", {
  price: 0.98, priceSource: "coingecko", priceObservedAt: Math.floor(Date.now() / 1000),
  priceObservedAtMode: "upstream" as const, priceUpdatedAt: null,
}]]);

describe("fetchCompoundV3SupplyRates", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("derives APY from per-second supply rate", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockEvmCall
      .mockResolvedValueOnce(687_700_000_000_000_000n)
      .mockResolvedValueOnce(795_585_475n)
      .mockResolvedValueOnce(125_000_000_000_000n);

    const { results, telemetry } = await fetchCompoundV3SupplyRates(
      [
        { stablecoinId: "usdc-circle", chain: "ethereum", comet: "0xc3d688B66703497DAA19211EEdff47f25384cdc3", symbol: "USDC" },
      ],
      undefined,
      makeChainRpcs(),
      usdcPrices(),
    );
    expect(results.length).toBe(1);
    expect(results[0].stablecoinId).toBe("usdc-circle");
    expect(results[0].yield.currentApy).toBeGreaterThan(0);
    expect(results[0].yield.sourcePool).toBe("0xc3d688B66703497DAA19211EEdff47f25384cdc3");
    expect(results[0].yield.sourceTvlUsd).toBe(122_500_000);
    expect(results[0].yield.sourceKey).toContain("protocol-api:compound-v3-supply:");
    // B11/D8: `sourceObservedAt` is what lets the row score at all; a dropped or
    // non-finite stamp silently leaves the coin unscorable.
    expect(Number.isFinite(results[0].yield.sourceObservedAt)).toBe(true);
    expect(results[0].yield.sourceObservedAt).toBeGreaterThan(nowSec - 60);
    expect(results[0].yield.sourceObservedAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(results[0].yield.comparisonAnchorObservedAt).toBeNull();
    expect(telemetry.resolvedTargetCount).toBe(1);
    expect(telemetry.emittedCount).toBe(1);
    expect(telemetry.missingTargetCount).toBe(0);
    expect(mockEvmCall).toHaveBeenCalledWith(
      "ethereum",
      "0xc3d688B66703497DAA19211EEdff47f25384cdc3",
      expect.any(String),
      "latest",
      expect.objectContaining({
        extraRpcUrls: [
          "https://fallback.ethereum.example.com",
          "https://rpc.ethereum.example.com",
        ],
        // B-lane pacing: transport retries stay off so a stalled URL fails over
        // to the alternate endpoint before either one is retried.
        maxRetries: 0,
      }),
    );
  });

  it("returns empty telemetry on RPC failure", async () => {
    mockEvmCall.mockResolvedValue(null);
    const { results, telemetry } = await fetchCompoundV3SupplyRates(
      [{ stablecoinId: "usdc-circle", chain: "ethereum", comet: "0xabc", symbol: "USDC" }],
      undefined,
      makeChainRpcs(),
    );
    expect(results).toEqual([]);
    expect(telemetry.missingTargetCount).toBe(1);
    expect(telemetry.missingReasonCounts["utilization-unavailable"]).toBe(1);
  });

  it("still probes the primary RPC when no fallback URL exists", async () => {
    mockEvmCall
      .mockResolvedValueOnce(687_700_000_000_000_000n)
      .mockResolvedValueOnce(795_585_475n)
      .mockResolvedValueOnce(25_000_000_000_000n);

    const chainRpcs = new Map<string, ChainRpcConfig>([[
      "ethereum",
      makeChainRpcConfig({
        chainId: "ethereum",
        rpcUrls: ["https://rpc.ethereum.example.com"],
        explorerUrl: "https://explorer.ethereum.example.com",
      }),
    ]]);

    const { results } = await fetchCompoundV3SupplyRates(
      [{ stablecoinId: "usdc-circle", chain: "ethereum", comet: "0xabc", symbol: "USDC" }],
      undefined,
      chainRpcs,
      usdcPrices(),
    );

    expect(results).toHaveLength(1);
    expect(mockEvmCall).toHaveBeenCalledWith(
      "ethereum",
      "0xabc",
      expect.any(String),
      "latest",
      expect.objectContaining({
        extraRpcUrls: ["https://rpc.ethereum.example.com"],
      }),
    );
  });
});
