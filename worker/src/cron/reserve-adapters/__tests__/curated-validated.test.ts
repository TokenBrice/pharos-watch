import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ReserveSlice } from "@shared/types/reserves";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { makeAdapterCoin, installAdapterNetwork, type AdapterNetwork } from "./reserve-adapter.test-support";

vi.mock("@shared/lib/redemption-backstop-configs", () => ({
  REDEMPTION_BACKSTOP_CONFIGS: {
    "coin-with-open-route": { routeStatus: "open" },
    "coin-with-unknown-route": { routeStatus: "unknown" },
  },
}));

import { fetchCuratedValidatedReserves } from "../curated-validated";

let signal: AbortSignal;

const EVM_CONTRACT = "0x1111111111111111111111111111111111111111";
const SOLANA_RPC = "https://solana-rpc.example";
const SOLANA_MINT = "Mint1111111111111111111111111111111111";

function curatedCoin(
  reserves?: ReserveSlice[],
  contracts?: Array<{ chain: string; address: string }>,
  id = "test-coin",
): StablecoinMeta {
  return makeAdapterCoin({ id, name: "Test", ticker: "TST", reserves, contracts });
}

const BASE_CONFIG: LiveReservesConfig = {
  adapter: "curated-validated",
  version: 1,
  semantics: "collateral-mix",
  inputs: { primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" } },
};

const MULTI_SLICE_RESERVES: ReserveSlice[] = [
  { name: "U.S. Treasury bills", pct: 60, risk: "very-low" },
  { name: "Cash deposits", pct: 25, risk: "very-low" },
  { name: "USDC", pct: 15, risk: "low", coinId: "usdc-circle", depType: "wrapper" },
];

const installedNetworks: AdapterNetwork[] = [];

/** Answer the supply probe at the fetch boundary: EVM `totalSupply()` and Solana `getTokenSupply`. */
function installSupplyNetwork(supply: bigint): AdapterNetwork {
  const network = installAdapterNetwork({
    rpc: { [`${EVM_CONTRACT}:totalSupply()`]: supply },
    chains: { solana: SOLANA_RPC },
    json: {
      [SOLANA_RPC]: async (request: Request) => {
        const body = await request.json() as { method?: string; params?: [string] };
        if (body.method !== "getTokenSupply") return {};
        if (body.params?.[0] !== SOLANA_MINT) return {};
        return { result: { context: { slot: 1 }, value: { amount: supply.toString(), decimals: 6, uiAmount: 1 } } };
      },
    },
  });
  installedNetworks.push(network);
  return network;
}

const scheduledCtx = (network: AdapterNetwork) => ({ chainRpcs: network.chainRpcs });
const runCurated = (coin: StablecoinMeta, supply = 1n, config = BASE_CONFIG) =>
  fetchCuratedValidatedReserves(coin, config, signal, scheduledCtx(installSupplyNetwork(supply)));

beforeEach(() => {
  signal = new AbortController().signal;
  vi.clearAllMocks();
  installedNetworks.length = 0;
});
afterEach(() => {
  // No request may leave the routing table: any unexpected URL is recorded as unmatched.
  expect(installedNetworks.flatMap((network) => network.unmatched)).toEqual([]);
});

describe("fetchCuratedValidatedReserves", () => {
  it("returns coin.reserves as slices when probe succeeds", async () => {
    const result = await runCurated(curatedCoin(MULTI_SLICE_RESERVES, [{ chain: "ethereum", address: EVM_CONTRACT }]), 1000000n);

    expect(result.slices).toEqual(MULTI_SLICE_RESERVES);
    expect(result.metadata?.totalSupplyRaw).toBe("1000000");
    expect(result.metadata?.freshnessMode).toBe("not-applicable");
  });

  it("reads Ondo's router inventory, and withholds capacity when it cannot", async () => {
    const [manager, router, usdc] = ["2", "3", "4"].map((digit) => `0x${digit.repeat(40)}`);
    const run = async (rpc: Record<string, bigint | null>) => {
      const network = installAdapterNetwork({ rpc: {
        "totalSupply()": 30n * 10n ** 18n, "ondoTokenRouter()": BigInt(router), "rwaToken()": BigInt(EVM_CONTRACT),
        "redeemPaused()": 0n, "acceptedRedemptionTokens(address)": 1n, [`${router}:0x6cde714a`]: 23_000000n, ...rpc,
      } });
      installedNetworks.push(network);
      const coin = curatedCoin(MULTI_SLICE_RESERVES);
      coin.contracts = [{ chain: "ethereum", address: EVM_CONTRACT, decimals: 18 }];
      return fetchCuratedValidatedReserves(coin, { ...BASE_CONFIG, params: { redemptionCapacity: {
        kind: "ondo-token-router", managerAddress: manager, routerAddress: router, outputTokenAddress: usdc,
        outputDecimals: 6, outputCoinId: "usdc-circle", sourceUrls: ["https://example.com/router"],
      } } }, signal, scheduledCtx(network));
    };
    expect((await run({})).metadata?.redemption).toMatchObject({
      capacityUsd: 23, routeStatus: "open", routeStatusSource: "onchain", outputAssetKeys: ["usdc-circle"],
    });
    expect((await run({ [`${router}:0x6cde714a`]: 99_000000n })).metadata?.redemption).toMatchObject({ capacityUsd: 30 });
    expect((await run({ "redeemPaused()": 1n })).metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "paused" });
    const unread = await run({ [`${router}:0x6cde714a`]: null });
    expect(unread.redemptionHoldBlocked).toBeFalsy();
    expect((await run({ "redeemPaused()": 1n, [`${router}:0x6cde714a`]: null })).redemptionHoldBlocked).toBe(true);
    expect(unread.slices).toEqual(MULTI_SLICE_RESERVES);
    expect(unread.metadata?.redemption).not.toHaveProperty("capacityUsd");
    expect(unread.warnings).toMatchObject([{ code: "redemption-inventory-unread", effect: "info" }]);
  });

  it.each([
    ["empty reserves", [], "ethereum", 1n, "coin.reserves to be defined and non-empty"],
    ["undefined reserves", undefined, "ethereum", 1n, "coin.reserves to be defined and non-empty"],
    ["a zero supply", MULTI_SLICE_RESERVES, "ethereum", 0n, "totalSupply probe failed"],
    ["no contract on the probed chain", MULTI_SLICE_RESERVES, "arbitrum", 1n, "could not find a ethereum contract"],
  ])("throws on %s", async (_case, reserves, chain, supply, error) => {
    await expect(runCurated(curatedCoin(reserves, [{ chain, address: EVM_CONTRACT }]), supply)).rejects.toThrow(error);
  });

  it("supports non-EVM onchain probe paths when the helper resolves supply", async () => {
    const result = await runCurated(curatedCoin(MULTI_SLICE_RESERVES, [{ chain: "solana", address: SOLANA_MINT }]), 42n, {
      ...BASE_CONFIG, inputs: { primary: { kind: "onchain-solana" } },
    });

    expect(result.slices).toEqual(MULTI_SLICE_RESERVES);
    expect(result.metadata?.totalSupplyRaw).toBe("42");
  });

  it.each([["coin-with-open-route", "open"], ["coin-unmapped", "unknown"]])("reports %s's reviewed route as %s without redemptionCapacity params", async (id, routeStatus) => {
    const result = await runCurated(curatedCoin(MULTI_SLICE_RESERVES, [{ chain: "ethereum", address: EVM_CONTRACT }], id));
    expect(result.metadata?.redemption).toMatchObject({ capacityKind: "documented-eventual", routeStatus, routeStatusSource: "static-config" });
    expect(result.metadata?.redemption).not.toHaveProperty("capacityUsd");
  });
});
