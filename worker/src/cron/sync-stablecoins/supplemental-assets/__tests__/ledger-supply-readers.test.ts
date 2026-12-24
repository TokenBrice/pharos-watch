import { REVIEWED_ONCHAIN_SUPPLY_PLANS } from "@shared/lib/onchain-supply-probe";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { encodeFunctionResult, pad, parseAbi, toHex } from "viem/utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as evmRpc from "../../../../lib/evm-rpc";
import * as solana from "../../../../lib/native-token-supply";
import { fetchCuratedAggregateOnChainMcap, fetchListedChainSupplyUsd } from "../onchain-supply";
import * as stellar from "../stellar-supply";
import { fetchXdaiNativeSupply } from "../xdai-native-supply";
import { fetchXprSupply } from "../xpr-supply";

const nowSec = () => Math.floor(Date.now() / 1000);
const iso = (age: number) => new Date((nowSec() - age) * 1000).toISOString();
const word = (value: bigint, size = 32) => pad(toHex(value), { size });
const contract = (id: string, chain: string) => TRACKED_META_BY_ID.get(id)!.contracts!.find((entry) => entry.chain === chain)!.address;
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); for (const level of ["info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Reads a whole plan: every EVM contract has `supply` tokens and each left-out wallet `held`; other chains use `respond`. */
function readPlan(id: string, supply: bigint, held: bigint, respond: (url: string, body: string) => Response) {
  const meta = TRACKED_META_BY_ID.get(id)!;
  vi.spyOn(evmRpc, "fetchEvmBlockNumber").mockResolvedValue(100);
  vi.spyOn(evmRpc, "fetchEvmBlockHeader").mockResolvedValue({ number: 100, hash: `0x${"1".repeat(64)}`, timestamp: nowSec() - 20 });
  vi.spyOn(evmRpc, "fetchEvmUint256AtBlock").mockImplementation(async (_chain, address, data) =>
    (data.startsWith("0x70a08231") ? held : supply) * 10n ** BigInt(meta.contracts!.find((entry) => entry.address === address)!.decimals!));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => respond(url, String(init?.body))));
  return fetchCuratedAggregateOnChainMcap(meta, 1, undefined, new AbortController().signal);
}

const XPR_ID = "384da888112027f0321850a169f737c33e53b388aad48b5adace4bab97f437e0";
// The first node's head is stale, so the second one answers.
const xmd = ({ chain = XPR_ID, supply = "100.000001 XMD", fees = ["7.000000 XMD"] }) =>
  readPlan("xmd-metal-dollar", 5n, 1n, (url, body) => Response.json(
    url.endsWith("get_info") ? { chain_id: chain, head_block_time: iso(url.startsWith("https://proton.greymass.com") ? 302 : 40).slice(0, -1) }
      : url.endsWith("get_currency_stats") ? { XMD: { supply } } : body.includes('"fee.metal"') ? fees : []));

const TRON_ABI = parseAbi(["function aggregate((address target, bytes callData)[] calls) view returns (uint256 blockNumber, bytes[] returnData)"]);
const kgst = (decimals = 18n) => readPlan("kgst-kyrgyz-som", 105n, 5n, (url) => Response.json(
  url.startsWith("https://tron-rpc.publicnode.com/") ? { result: { result: false } } : { result: { result: true }, constant_result: [encodeFunctionResult({
    abi: TRON_ABI, functionName: "aggregate", result: [89151119n, [word(7n * 10n ** 18n), word(decimals), word(BigInt(nowSec() - 60))]] }).slice(2)] }));

const USDRF = contract("usdrf-realfi", "cardano");
const usdrf = (asset_name = USDRF.slice(56)) => readPlan("usdrf-realfi", 2n, 0n, (url) => Response.json([url.endsWith("/tip")
  ? { hash: "a1", block_no: 14371384, block_time: nowSec() - 30 }
  : { policy_id: USDRF.slice(0, 56), asset_name, total_supply: "5000001", mint_cnt: 1, burn_cnt: 0 }]));

const xaum = (supply: string | null = "2633260017595", decimals = 9) => {
  vi.spyOn(solana, "observeSolanaTokenSupply").mockResolvedValue({ rawSupply: 10n ** 9n, slot: 1, observedAt: nowSec() - 30 });
  vi.spyOn(stellar, "observeStellarSupply").mockResolvedValue({ rawSupply: 10n ** 9n, observedAt: nowSec() - 30 });
  return readPlan("xaum-matrixdock", 10n, 1n, () => Response.json({ data: { coinMetadata: { decimals, supply, symbol: "XAUM" },
    checkpoint: { sequenceNumber: 359498055, timestamp: iso(40) } } }));
};

// The last number is the age in seconds of the oldest leg, whose own chain dates the packet.
it.each<[string, () => ReturnType<typeof readPlan>, string, number, Record<string, number>, number]>([
  ["XMD from the second node, less the fee account and the administrator", () => xmd({}), "circulating", 97.000001, { "XPR Network": 93.000001, Ethereum: 4 }, 40],
  ["KGST from the second node, less the issuer's Safe", () => kgst(), "circulating", 107, { BSC: 100, Tron: 7 }, 60],
  ["USDrf", () => usdrf(), "total", 7.000001, { Cardano: 5.000001, Ethereum: 2 }, 30],
  ["XAUm, less the operator's", () => xaum(), "circulating", 2683.260017595, { Sui: 2633.260017595, Ethereum: 9, HyperEVM: 10 }, 40],
])("counts %s", async (_label, read, source, nativeSupply, chains, age) => {
  expect(await read()).toMatchObject({ nativeSupply, supplySource: `onchain-${source}-supply`, observedAtKind: "pinned-state", observedAt: nowSec() - age,
    chainCirculating: Object.fromEntries(Object.entries(chains).map(([chain, current]) => [chain, { current }])) });
});

it.each<[string, () => ReturnType<typeof readPlan>]>([
  ["another Antelope chain", () => xmd({ chain: "0".repeat(64) })],
  ["another XPR precision", () => xmd({ supply: "100000000.00 XMD" })],
  ["no XPR fee balance", () => xmd({ fees: [] })],
  ["other Tron decimals", () => kgst(6n)],
  ["another Cardano asset", () => usdrf("00")],
  ["no Sui supply", () => xaum(null)],
  ["other Sui decimals", () => xaum(undefined, 6)],
])("withholds the whole coin on %s", async (_label, read) => {
  expect(await read()).toBeNull();
});

it("reads no Tron evidence for a coin without a reviewed plan", async () => {
  vi.stubGlobal("fetch", vi.fn());
  expect(await fetchListedChainSupplyUsd(TRACKED_META_BY_ID.get("usdt-tether")!, "tron", 1, new Map(), new AbortController().signal)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps every digit of an XPR supply and dates it by a head read first", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ chain_id: XPR_ID, head_block_time: iso(9).slice(0, -1) }))
    .mockResolvedValueOnce(Response.json({ XMD: { supply: "9007199254740993.000001 XMD" } })));
  expect(await fetchXprSupply("xmd.token", "XMD", 6, new AbortController().signal, ["https://a.test"], 300))
    .toMatchObject({ rawSupply: 9007199254740993000001n, observedAt: nowSec() - 9 });
});

it.each<[string, number[], bigint | null]>([
  ["a burn between two reads", [100, 5, 95, 5, 95, 5], 90n],
  ["a ledger that never settles", [100, 5, 95, 4, 94, 3], null],
])("counts XPR supply and left-out stock from one ledger state on %s", async (_label, amounts, expected) => {
  const node = vi.fn().mockResolvedValueOnce(Response.json({ chain_id: XPR_ID, head_block_time: iso(9).slice(0, -1) }));
  amounts.forEach((amount, index) => node.mockResolvedValueOnce(Response.json(index % 2 ? [`${amount}.0 XMD`] : { XMD: { supply: `${amount}.0 XMD` } })));
  vi.stubGlobal("fetch", node);
  const read = fetchXprSupply("xmd.token", "XMD", 1, new AbortController().signal, ["https://a.test"], 300, ["fee.metal"]);
  expect(await read.then(({ rawSupply }) => rawSupply / 10n, () => null)).toBe(expected);
});

it("counts native xDAI as bridge mints less burns at one block, with no figure on a missing or cut-off counter", async () => {
  const xdai = (minted: bigint | null, burnt: bigint, size = 32) => {
    vi.spyOn(evmRpc, "fetchEvmCallHexAtBlock").mockImplementation(async (_chain, _contract, data, number, options) =>
      number !== 1 || options?.stateBlockHash !== "0x1" ? null : (data.startsWith("0xb4a523e8") ? minted == null ? null : word(minted) : word(burnt, size)));
    return fetchXdaiNativeSupply({ number: 1, hash: "0x1", timestamp: 1 }, {});
  };
  expect([await xdai(1_342n, 1_303n), await xdai(null, 1n), await xdai(9n, 1n, 1), await xdai(9n, 0n)]).toEqual([39n, null, null, null]);
  await expect(xdai(1n, 2n)).rejects.toThrow("exceeds");
  // Off until the stored history is repaired (DEC-20261224-4).
  expect(REVIEWED_ONCHAIN_SUPPLY_PLANS["xdai-gnosis"]).toBeUndefined();
});
