import { expect, it, vi } from "vitest";
import { observeConfiguredErc4626Capacity } from "../erc4626/redemption-capacity";

const loads = vi.hoisted(() => vi.fn());
vi.mock("../erc4626/morpho", () => { loads("morpho"); return {}; });
vi.mock("../erc4626/capacity-fraxtal", () => { loads("fraxtal"); return {}; });
vi.mock("../erc4626/capacity-yearn", () => {
  loads("yearn");
  return { fetchYearnV3WithdrawableCapacity: async () => ({ capacityRaw: 1n, warnings: [] }) };
});

it("leaves specialized probes unloaded for idle cash and loads only the selected source", async () => {
  const input = {
    coinId: "test", chain: "ethereum", rpcMode: "public-rpc" as const,
    contractAddress: "vault", assetAddress: "token", idleCapacityRaw: 0n,
    underlyingDecimalsRaw: 6n, supplyAssetsRaw: 10n, call: async () => null,
    signal: new AbortController().signal, timeoutMs: 100,
  };
  expect(await observeConfiguredErc4626Capacity(input)).toMatchObject({ source: "erc4626-idle-underlying" });
  expect(loads).not.toHaveBeenCalled();
  await observeConfiguredErc4626Capacity({
    ...input, configured: { source: "yearn-v3-withdrawable", settlementDelaySec: 0 },
  });
  expect(loads.mock.calls).toEqual([["yearn"]]);
});
