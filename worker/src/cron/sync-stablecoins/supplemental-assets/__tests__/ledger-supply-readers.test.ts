import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { encodeFunctionResult, pad, parseAbi, toHex } from "viem/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as evmRpc from "../../../../lib/evm-rpc";
import * as solana from "../../../../lib/native-token-supply";
import { fetchCuratedAggregateOnChainMcap, fetchListedChainSupplyUsd } from "../onchain-supply";
import * as stellar from "../stellar-supply";
import { fetchXdaiNativeSupply } from "../xdai-native-supply";
import { fetchXprSupply } from "../xpr-supply";

const URLS = ["https://a.test", "https://b.test"];
const info = (age = 1, chain_id = "384da888112027f0321850a169f737c33e53b388aad48b5adace4bab97f437e0") =>
  Response.json({ chain_id, head_block_time: new Date(Date.now() - age * 1000).toISOString().slice(0, -1) });
const stats = (supply: string) => Response.json({ XMD: { supply } });
const read = (fetcher: ReturnType<typeof vi.fn>) => {
  vi.stubGlobal("fetch", fetcher);
  return fetchXprSupply("xmd.token", "XMD", 6, new AbortController().signal, URLS, 300);
};
const word = (value: bigint, size = 32) => pad(toHex(value), { size });
beforeEach(() => { for (const level of ["info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const nowSec = () => Math.floor(Date.now() / 1000);
const E18 = 10n ** 18n;
/** Reads a whole plan: EVM legs return `evmRaw`, the others use `fetcher`. */
const readPlan = (id: string, evmRaw: (address: string, data: string) => bigint, fetcher: ReturnType<typeof vi.fn>) => {
  vi.spyOn(evmRpc, "fetchEvmBlockNumber").mockResolvedValue(100);
  vi.spyOn(evmRpc, "fetchEvmBlockHeader").mockResolvedValue({ number: 100, hash: `0x${"1".repeat(64)}`, timestamp: nowSec() - 20 });
  vi.spyOn(evmRpc, "fetchEvmUint256AtBlock").mockImplementation(async (_chain, address, data) => evmRaw(address, data));
  vi.stubGlobal("fetch", fetcher);
  return fetchCuratedAggregateOnChainMcap(TRACKED_META_BY_ID.get(id)!, 1, undefined, new AbortController().signal);
};

describe("XPR Network supply", () => {
  it("reads the head clock first, then every digit of the supply", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(info()).mockResolvedValueOnce(stats("9007199254740993.000001 XMD"));
    const supply = await read(fetcher);
    expect(supply.rawSupply).toBe(9007199254740993000001n);
    expect(Math.abs(supply.observedAt - nowSec())).toBeLessThan(3);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["https://a.test/v1/chain/get_info", "https://a.test/v1/chain/get_currency_stats"]);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ code: "xmd.token", symbol: "XMD" });
  });

  it("uses the second node when the first fails and accepts an observed zero", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(info()).mockResolvedValueOnce(stats("0.000000 XMD"));
    expect((await read(fetcher)).rawSupply).toBe(0n);
    expect(fetcher.mock.calls[2][0]).toBe("https://b.test/v1/chain/get_currency_stats");
  });

  it.each([
    ["a stale head", () => info(302), "1.000000 XMD"],
    ["another chain", () => info(1, "0".repeat(64)), "1.000000 XMD"],
    ["another precision", () => info(), "1.00 XMD"],
    ["another unit", () => info(), "1.000000 XUSDC"],
  ])("rejects %s on both nodes", async (_label, head, supply) => {
    const fetcher = vi.fn(async (url: string) => (url.endsWith("get_info") ? head() : stats(supply)));
    await expect(read(fetcher)).rejects.toThrow();
  });
});

it("reads no Tron evidence for a coin without a reviewed plan", async () => {
  vi.stubGlobal("fetch", vi.fn());
  expect(await fetchListedChainSupplyUsd(TRACKED_META_BY_ID.get("usdt-tether")!, "tron", 1, new Map(), new AbortController().signal)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

describe("Tron supply", () => {
  const packet = (raw: bigint, decimals: bigint, age = 60) => Response.json({ result: { result: true }, constant_result: [encodeFunctionResult({
    abi: parseAbi(["function aggregate((address target, bytes callData)[] calls) view returns (uint256 blockNumber, bytes[] returnData)"]),
    functionName: "aggregate", result: [89151119n, [word(raw), word(decimals), word(BigInt(nowSec() - age))]],
  }).slice(2)] });
  const kgst = (fetcher: ReturnType<typeof vi.fn>) =>
    readPlan("kgst-kyrgyz-som", (_address, data) => (data.startsWith("0x70a08231") ? 5n : 105n) * E18, fetcher);

  it("adds the solidified Tron stock to BNB Chain and leaves out the issuer's Safe", async () => {
    const fetcher = vi.fn(async (url: string) => (url.startsWith("https://tron-rpc.publicnode.com/walletsolidity/")
      ? Response.json({ result: { result: false } }) : packet(7n * E18, 18n)));
    const supply = await kgst(fetcher);
    expect(supply).toMatchObject({ nativeSupply: 107, supplySource: "onchain-circulating-supply", observedAtKind: "pinned-state",
      chainCirculating: { BSC: { current: 100 }, Tron: { current: 7 } } });
    expect(fetcher.mock.calls.at(-1)![0]).toBe("https://api.trongrid.io/walletsolidity/triggerconstantcontract");
    expect((await kgst(vi.fn(async () => packet(0n, 18n))))?.nativeSupply).toBe(100);
  });

  it.each([["other decimals", () => packet(7n, 6n)], ["a stale state", () => packet(7n, 18n, 301)], ["no result", () => Response.json({})]])(
    "withholds the whole coin on %s", async (_label, response) => {
      expect(await kgst(vi.fn(async () => response()))).toBeNull();
    });
});

describe("Cardano supply", () => {
  const unit = TRACKED_META_BY_ID.get("usdrf-realfi")!.contracts!.find(({ chain }) => chain === "cardano")!.address;
  const usdrf = (total: string, age = 30, asset_name = unit.slice(56)) => readPlan("usdrf-realfi", () => 2_000_000n, vi.fn(async (url: string) =>
    Response.json([url.endsWith("/tip") ? { hash: "a1", block_no: 14371384, block_time: nowSec() - age }
      : { policy_id: unit.slice(0, 56), asset_name, total_supply: total, mint_cnt: 1, burn_cnt: 0 }])));

  it("adds the policy's minted stock, dated by the tip, to Ethereum", async () => {
    expect(await usdrf("5000001")).toMatchObject({ nativeSupply: 7.000001, observedAtKind: "pinned-state",
      chainCirculating: { Cardano: { current: 5.000001 }, Ethereum: { current: 2 } } });
  });

  it.each<[string, Parameters<typeof usdrf>]>([["zero", ["0"]], ["a stale tip", ["5000000", 301]], ["another asset", ["5000000", 30, "00"]]])(
    "withholds the whole coin on %s", async (_label, args) => {
      expect(await usdrf(...args)).toBeNull();
    });
});

describe("Sui supply", () => {
  const xaum = (supply: string | null, decimals = 9, age = 5) => {
    vi.spyOn(solana, "observeSolanaTokenSupply").mockResolvedValue({ rawSupply: 10n ** 9n, slot: 1, observedAt: nowSec() - 30 });
    vi.spyOn(stellar, "observeStellarSupply").mockResolvedValue({ rawSupply: 10n ** 9n, observedAt: nowSec() - 30 });
    // Ten tokens on each EVM chain; the operator holds one.
    return readPlan("xaum-matrixdock", (address, data) => (address === hyperevm ? 10n ** 10n : (data.startsWith("0x70a08231") ? 1n : 10n) * E18),
      vi.fn(async () => Response.json({ data: { coinMetadata: { decimals, supply, symbol: "XAUM" },
        checkpoint: { sequenceNumber: 359498055, timestamp: new Date((nowSec() - age) * 1000).toISOString() } } })));
  };
  const hyperevm = TRACKED_META_BY_ID.get("xaum-matrixdock")!.contracts!.find(({ chain }) => chain === "hyperevm")!.address;

  it("adds XAUm's Sui stock to its seven other chains", async () => {
    expect(await xaum("2633260017595")).toMatchObject({ nativeSupply: 2683.260017595, supplySource: "onchain-circulating-supply",
      observedAtKind: "pinned-state", chainCirculating: { Sui: { current: 2633.260017595 }, Ethereum: { current: 9 }, Arc: { current: 10 } } });
  });

  it.each<[string, Parameters<typeof xaum>]>([
    ["zero", ["0"]], ["no supply", [null]], ["other decimals", ["2633260017595", 6]], ["a stale checkpoint", ["2633260017595", 9, 301]],
  ])("withholds the whole coin on %s", async (_label, args) => {
    expect(await xaum(...args)).toBeNull();
  });
});

describe("native xDAI supply", () => {
  const block: evmRpc.EvmBlockHeader = { number: 49956010, hash: `0x${"1".repeat(64)}`, timestamp: 1_798_128_400 };
  const xdai = async (minted: bigint | null, burnt: bigint, size = 32) => {
    const read = vi.spyOn(evmRpc, "fetchEvmCallHexAtBlock").mockImplementation(async (_chain, _contract, data) =>
      (data.startsWith("0xb4a523e8") ? minted == null ? null : word(minted) : word(burnt, size)));
    return { read, supply: await fetchXdaiNativeSupply(block, {}) };
  };

  it("is what the bridge minted less what it burned, at one pinned block", async () => {
    const { read, supply } = await xdai(1_342n, 1_303n);
    expect(supply).toBe(39n);
    expect(read.mock.calls.map(([chain, , , number, options]) => [chain, number, options?.stateBlockHash]))
      .toEqual(Array(2).fill(["gnosis", block.number, block.hash]));
    expect((await xdai(5n, 5n)).supply).toBe(0n);
  });

  it("has no figure when a counter is missing or cut off, or burns exceed mints", async () => {
    expect([(await xdai(null, 1n)).supply, (await xdai(9n, 1n, 1)).supply, (await xdai(9n, 0n)).supply]).toEqual([null, null, null]);
    await expect(xdai(1n, 2n)).rejects.toThrow("exceeds");
  });
});
