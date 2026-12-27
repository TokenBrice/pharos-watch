import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAINLINK_MARKET_FEEDS as feeds } from "@shared/lib/chainlink-market-feeds";
import { WORKER_ACTIVE_META_BY_ID as active } from "@shared/lib/stablecoins/worker-runtime-registry";
import { buildChainRpcs } from "../chain-registry";
import { fetchChainlinkMarketPrices as fetchPrices } from "../chainlink-market-feeds";
import { createDeferredPromise } from "./deferred.test-support";

const word = (v: bigint): string => v.toString(16).padStart(64, "0");
const roundHex = (ans: bigint, updAt: number): `0x${string}` => `0x${[word(1n), word(ans >= 0n ? ans : (1n << 256n) + ans), word(0n), word(BigInt(updAt)), word(1n)].join("")}`;

vi.mock("../evm-rpc", async (orig) => {
  const actual = await orig<typeof import("../evm-rpc")>();
  return {
    ...actual,
    fetchEvmBlockHeaderAtTag: vi.fn(),
    fetchEvmCallHexAtBlock: vi.fn(),
    fetchEvmMulticall3Aggregate3AtBlock: vi.fn(),
    fetchEtherscanProxyHex: vi.fn(),
    fetchJsonRpcHexAtUrl: vi.fn(),
  };
});

import { fetchEtherscanProxyHex, fetchEvmBlockHeaderAtTag, fetchEvmCallHexAtBlock, fetchEvmMulticall3Aggregate3AtBlock, fetchJsonRpcHexAtUrl, MULTICALL3_ADDRESS } from "../evm-rpc";
import { CHAINLINK_REFERENCE_FEEDS as FEEDS, fetchChainlinkReferenceQuoteSnapshot as fetchSnap } from "../chainlink-feeds";
import { parseChainlinkLatestRoundData as parseRound, parseSignedInt256Word as parseI256, requireChainlinkLatestRoundData as reqRound } from "../chainlink-round-data";

const mHdr = vi.mocked(fetchEvmBlockHeaderAtTag), mEvm = vi.mocked(fetchEvmCallHexAtBlock), mMc = vi.mocked(fetchEvmMulticall3Aggregate3AtBlock), mEth = vi.mocked(fetchEtherscanProxyHex), mRpc = vi.mocked(fetchJsonRpcHexAtUrl);
const NOW = 1_763_888_000, BLK_NUM = 100, BLK_HASH = `0x${"1".repeat(64)}` as const, DEC8 = `0x${word(8n)}` as const, DEC_SEL = "0x313ce567", RND_SEL = "0xfeaf968c";
const feedOf = (k: string) => FEEDS.find((f) => f.pegKey === k);
const blkMeta = (label: string, ts = NOW, num = BLK_NUM) =>
  label === "multicall3:getBlockNumber" ? { label, success: num > 0, returnData: `0x${word(BigInt(Math.max(0, num)))}` as const }
    : label === "multicall3:getCurrentBlockTimestamp" ? { label, success: ts > 0, returnData: `0x${word(BigInt(Math.max(0, ts)))}` as const } : null;
const encMc = (rows: readonly { ok: boolean; data: `0x${string}` }[]): `0x${string}` => {
  const chunks = rows.map((r) => {
    const body = r.data.slice(2), pad = Math.ceil(body.length / 64) * 64;
    return `${word(r.ok ? 1n : 0n)}${word(64n)}${word(BigInt(body.length / 2))}${body.padEnd(pad, "0")}`;
  });
  let off = rows.length * 32;
  const offs = chunks.map((c) => { const h = word(BigInt(off)); off += c.length / 2; return h; });
  return `0x${word(32n)}${word(BigInt(rows.length))}${offs.join("")}${chunks.join("")}`;
};

beforeEach(() => { mHdr.mockResolvedValue({ number: BLK_NUM, timestamp: NOW, hash: BLK_HASH }); });
afterEach(() => { vi.restoreAllMocks(); mHdr.mockReset(); mEvm.mockReset(); mMc.mockReset(); mEth.mockReset(); mRpc.mockReset(); });

describe("fetchChainlinkReferenceQuoteSnapshot", () => {
  it("batches per chain via Multicall3 without splitting, requires block metadata, and validates exact ABI lengths", async () => {
    const eur = feedOf("peggedEUR")!, gbp = feedOf("peggedGBP")!, xau = feedOf("peggedGOLD")!, xag = feedOf("peggedSILVER")!;
    expect([eur.chainId, gbp.chainId, xau.chainId, xag.chainId]).toEqual(["polygon", "polygon", "polygon", "polygon"]);
    mMc.mockImplementation(async (_c, calls, _b, opts) => {
      expect(opts?.multicallBatchSize).toBe(calls.length);
      return calls.map((c) => blkMeta(c.label) ?? (c.target === eur.proxyAddress
        ? { label: c.label, success: true, returnData: c.callData === DEC_SEL ? DEC8 : roundHex(115_820_000n, NOW - 100) }
        : c.target === gbp.proxyAddress
          ? { label: c.label, success: true, returnData: c.callData === DEC_SEL ? DEC8 : `0x${roundHex(125_000_000n, NOW - 100).slice(2, 2 + 256)}` }
          : { label: c.label, success: false, returnData: "0x" }));
    });
    const snap = await fetchSnap(undefined, undefined, NOW);
    expect([snap.quotes.get("peggedEUR")?.price, snap.quotes.has("peggedGBP")]).toEqual([1.1582, false]);
    expect(snap.summary).toMatchObject({ usableQuotes: 1, roundDataUnavailable: 1, fetchErrors: 0 });
    expect(mEvm).not.toHaveBeenCalled();
    // Missing/failed getCurrentBlockTimestamp or getBlockNumber fails closed instead of admitting unverified rounds.
    for (const [ts, num] of [[0, BLK_NUM], [NOW, 0]] as const) {
      mHdr.mockResolvedValue(null); mRpc.mockResolvedValue(null); mEvm.mockResolvedValue(null);
      mMc.mockImplementation(async (_c, calls) => calls.map((c) => blkMeta(c.label, ts, num) ?? (c.target === eur.proxyAddress
        ? { label: c.label, success: true, returnData: c.callData === DEC_SEL ? DEC8 : roundHex(115_820_000n, NOW - 100) }
        : { label: c.label, success: false, returnData: "0x" })));
      expect((await fetchSnap(undefined, undefined, NOW)).quotes.size).toBe(0);
    }
  });

  it("pins single-feed fallback reads to verified block headers and rejects missing/lagging/future-round headers", async () => {
    mMc.mockResolvedValue(null); mEvm.mockResolvedValue(null); mRpc.mockResolvedValue(null);
    const ids: Record<string, number> = { polygon: 137, celo: 42220, base: 8453 };
    mEth.mockImplementation(async ({ evmChainId, to, data, blockNumberOrTag }) => {
      expect(blockNumberOrTag).toBe(BLK_NUM);
      if (!FEEDS.find((f) => f.proxyAddress === to && ids[f.chainId] === evmChainId)) return null;
      return data === DEC_SEL ? DEC8 : data === RND_SEL ? roundHex(115_820_000n, NOW - 100) : null;
    });
    const snap = await fetchSnap(undefined, undefined, NOW, undefined, "etherscan-key");
    expect([snap.quotes.get("peggedEUR")?.price, snap.summary.fetchErrors, snap.summary.usableQuotes]).toEqual([1.1582, 0, FEEDS.length]);
    expect(mEvm.mock.calls.every(([, , , blk]) => blk === BLK_NUM)).toBe(true);
    expect(mEth.mock.calls.map(([c]) => [c.evmChainId, c.to, c.data]).sort()).toEqual(FEEDS.flatMap((f) => [DEC_SEL, RND_SEL].map((d) => [ids[f.chainId], f.proxyAddress, d])).sort());
    // Missing header, lagging header (>10m), or round > blockTs + 30s all fail closed.
    for (const hdr of [null, { number: BLK_NUM, timestamp: NOW - 601, hash: BLK_HASH }, { number: BLK_NUM, timestamp: NOW - 150, hash: BLK_HASH }]) {
      mHdr.mockResolvedValue(hdr); mEvm.mockClear(); mEth.mockClear();
      const s = await fetchSnap(undefined, undefined, NOW, undefined, "etherscan-key");
      expect(s.quotes.size).toBe(0);
      if (!hdr || hdr.timestamp < NOW - 600) expect(mEvm).not.toHaveBeenCalled();
    }
  });

  it("prefers keyed chainRpcs Multicall3, rejects lagging blocks, and falls back to dRPC", async () => {
    expect([FEEDS.length, feedOf("peggedREAL")?.lineage?.sharedWithProtocols]).toEqual([22, ["mento"]]);
    const chainRpcs = new Map([["polygon", { chainId: "polygon", chainName: "Polygon", type: "evm" as const, explorerUrl: "https://polygonscan.com", endpoints: [{ url: "https://poly.example", operator: "alchemy" as const, keyed: true, position: "registry" as const, stateHistory: "archive" as const, logsHistory: "unknown" as const }] }]]);
    const mockPoly = (blk: number, upd: number) => mMc.mockImplementation(async (ch, calls) => ch !== "polygon" ? null : calls.map((c) => blkMeta(c.label, blk) ?? (c.target === feedOf("peggedEUR")!.proxyAddress ? { label: c.label, success: true, returnData: c.callData === DEC_SEL ? DEC8 : roundHex(115_820_000n, upd) } : { label: c.label, success: false, returnData: "0x" })));
    mockPoly(NOW, NOW + 27);
    expect((await fetchSnap(undefined, chainRpcs, NOW, "drpc-key")).quotes.get("peggedEUR")?.price).toBeCloseTo(1.1582, 4);
    expect(mRpc.mock.calls.some(([u]) => String(u).includes("polygon"))).toBe(false);
    mockPoly(NOW - 601, NOW - 10); mRpc.mockResolvedValue(null); mEvm.mockResolvedValue(null); mHdr.mockResolvedValue(null);
    expect((await fetchSnap(undefined, chainRpcs, NOW)).quotes.has("peggedEUR")).toBe(false);
    mMc.mockReset().mockResolvedValue(null);
    mRpc.mockImplementation(async (u, _m, p) => (p as [{ to: string }])[0].to !== MULTICALL3_ADDRESS || !String(u).includes("polygon") ? null : encMc([...FEEDS.filter((f) => f.chainId === "polygon").flatMap((f) => [{ ok: f.pegKey === "peggedEUR", data: DEC8 }, { ok: f.pegKey === "peggedEUR", data: roundHex(115_820_000n, NOW - 100) }]), { ok: true, data: `0x${word(BigInt(BLK_NUM))}` }, { ok: true, data: `0x${word(BigInt(NOW))}` }]));
    expect((await fetchSnap(undefined, undefined, NOW, "drpc-key")).quotes.get("peggedEUR")?.price).toBeCloseTo(1.1582, 4);
    expect(mEth).not.toHaveBeenCalled();
    mRpc.mockReset().mockResolvedValue(null); mMc.mockResolvedValue(null); mEvm.mockResolvedValue(null);
    await fetchSnap(undefined, undefined, NOW, "drpc-key");
    expect(mRpc.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("polygon"))).toEqual(["https://lb.drpc.live/polygon/drpc-key", "https://polygon.drpc.org"]);
  });

  it("reports summary counts, outcomes, consecutive failures, and numeric/freshness bounds", async () => {
    const eur = feedOf("peggedEUR")!, gbp = feedOf("peggedGBP")!;
    mMc.mockResolvedValue(null);
    mEvm.mockImplementation(async (_c, a, d) => a === eur.proxyAddress ? (d === DEC_SEL ? DEC8 : d === RND_SEL ? roundHex(115_820_000n, 1_763_800_000) : null) : a === gbp.proxyAddress && d === DEC_SEL ? DEC8 : null);
    const snap = await fetchSnap(undefined, undefined, NOW, undefined, undefined, { peggedEUR: 3, peggedGBP: 3 });
    expect([snap.quotes.size, snap.summary.usableQuotes, snap.summary.staleQuotes]).toEqual([0, 0, 1]);
    expect(snap.summary.roundDataUnavailable).toBeGreaterThanOrEqual(1);
    expect(snap.perFeedOutcomes).toMatchObject({ peggedEUR: "out-of-budget", peggedGBP: "failure" });
    expect([snap.outOfBudgetRounds, snap.failingRuns]).toEqual([
      { peggedEUR: { updatedAt: 1_763_800_000, staleAfterSec: 21_600 } }, expect.objectContaining({ peggedEUR: 0, peggedGBP: 4 }),
    ]);
    mEvm.mockImplementation(async (_c, _a, d) => d === DEC_SEL ? (`0x${"g".repeat(64)}` as `0x${string}`) : roundHex(115_820_000n, NOW - 100));
    expect((await fetchSnap(undefined, undefined, NOW)).summary).toMatchObject({ decimalsUnavailable: FEEDS.length, fetchErrors: 0 });
    for (const tc of [{ d: 36n, a: 10n ** 36n, u: NOW, c: null }, { d: 37n, a: 10n ** 37n, u: NOW, c: "invalidDecimals" }, { d: 8n, a: 100_000_000n, u: NOW - 21_600, c: null }, { d: 8n, a: 100_000_000n, u: NOW - 21_601, c: "staleQuotes" }, { d: 8n, a: 100_000_000n, u: NOW + 30, c: null }, { d: 8n, a: 100_000_000n, u: NOW + 31, c: "invalidAnswers" }] as const) {
      mEvm.mockImplementation(async (_c, addr, data) => addr !== eur.proxyAddress ? null : data === DEC_SEL ? `0x${word(tc.d)}` : roundHex(tc.a, tc.u));
      const s = await fetchSnap(undefined, undefined, NOW);
      expect([s.quotes.get("peggedEUR")?.price, s.summary.fetchErrors]).toEqual([tc.c ? undefined : 1, 0]);
      if (tc.c) expect(s.summary[tc.c]).toBe(1);
    }
  });

  it.each([[0n, NOW], [-1n, NOW], [100_000_000n, 0]] as const)("classifies answer %s at %s as invalid evidence", async (ans, updAt) => {
    mMc.mockResolvedValue(null); mEvm.mockImplementation(async (_c, _a, d) => d === DEC_SEL ? DEC8 : roundHex(ans, updAt));
    const snap = await fetchSnap(undefined, undefined, NOW);
    expect([snap.quotes.size, snap.summary.invalidAnswers, snap.summary.fetchErrors]).toEqual([0, FEEDS.length, 0]);
  });

  it("rejects cancellation and bounds parallel fallback fetches", async () => {
    const ctrl = new AbortController(), { promise: pend, resolve: started } = createDeferredPromise();
    mRpc.mockImplementation(async () => { started(); return new Promise<never>((_, rej) => { ctrl.signal.addEventListener("abort", () => rej(ctrl.signal.reason), { once: true }); }); });
    const rej = expect(fetchSnap(ctrl.signal)).rejects.toThrow("cancelled during transport");
    await pend; ctrl.abort(new Error("cancelled during transport")); await rej;
    mRpc.mockReset().mockResolvedValue(null); mMc.mockResolvedValue(null);
    let active = 0, max = 0;
    const { promise: gate, resolve: rel } = createDeferredPromise(), { promise: p2, resolve: s2 } = createDeferredPromise();
    mEvm.mockImplementation(async (_c, a, d) => {
      active++; max = Math.max(max, active); if (active === 3) s2(); await gate; active--;
      return d === DEC_SEL ? DEC8 : d === RND_SEL && FEEDS.some((f) => f.proxyAddress === a) ? roundHex(115_820_000n, NOW - 100) : null;
    });
    const run = fetchSnap(undefined, undefined, NOW);
    await p2; rel();
    expect((await run).summary.usableQuotes).toBe(FEEDS.length);
    expect(max).toBeLessThanOrEqual(3);
  });
});

const LIT_HEX = `0x${"0".repeat(63)}7${"0".repeat(56)}3b9aca00${"0".repeat(56)}65a8f000${"0".repeat(56)}65a8f100${"0".repeat(63)}1`;

describe("parseSignedInt256Word & round-data parsers", () => {
  it("parses signed words, literal/4-word rounds, and rejects invalid payloads", () => {
    expect([parseI256(`${"0".repeat(63)}5`), parseI256("f".repeat(64))]).toEqual([5n, -1n]);
    expect(parseRound(LIT_HEX, "test-feed")).toEqual({ roundId: 7n, answer: 1_000_000_000n, updatedAt: 0x65a8f100, invalidReason: null });
    expect(parseRound(`0x${roundHex(115_820_000n, NOW).slice(2, 2 + 256)}`, "test-feed")).toEqual({ roundId: 1n, answer: 115_820_000n, updatedAt: NOW, invalidReason: null });
    expect(reqRound(LIT_HEX, "test-feed").answer).toBe(1_000_000_000n);
    expect(() => parseRound(`0x${"00".repeat(80)}`, "test-feed")).toThrow("test-feed: latestRoundData response too short (160 hex chars)");
    expect(() => parseRound(`${roundHex(115_820_000n, NOW).slice(0, -1)}g`, "test-feed")).toThrow("test-feed: latestRoundData response contains malformed hex");
    for (const [a, u, r, msg] of [[0n, NOW, "non-positive-answer", "non-positive answer"], [-1n, NOW, "non-positive-answer", "non-positive answer"], [115_820_000n, 0, "non-positive-updated-at", "non-positive updatedAt"]] as const) {
      expect(parseRound(roundHex(a, u), "test-feed")).toEqual({ roundId: 1n, answer: a, updatedAt: u, invalidReason: r });
      expect(() => reqRound(roundHex(a, u), "test-feed")).toThrow(`test-feed: latestRoundData returned ${msg}`);
    }
  });
});

it("checks market rounds and gates the entire batch on block and sequencer health", async () => {
  const rpcs = buildChainRpcs();
  const read = (...rows: number[][]) => {
    mMc.mockResolvedValueOnce(rows.map(row => ({
      label: "", success: true, returnData: `0x${row.map(v => word(BigInt(v))).join("")}`,
    })));
    return fetchPrices(rpcs, undefined, NOW, feeds.slice(0, (rows.length - 2) / 2).map((f, i) => ({
      ...f, chainId: "base", heartbeatSec: i === 7 ? 27 : 3600,
    })));
  };
  const up = [1, 0, NOW - 3601, 0, 0];
  const round = (age: number, id = 1) => [id, 1e8, 0, NOW - age, 0];
  const { quotes, summary } = await read([NOW], up, [8], round(1800), [8], round(3900),
    [8], round(3901), [9], round(1), [8], [1], [8], round(1, 0), [8], round(-31), [8], round(328));
  expect([...quotes.values()].map(q => [q.mode, q.price])).toEqual([["fresh", 1], ["quiet", 1]]);
  expect(summary.rejectedCounts).toEqual({ stale: 2, "decimals-mismatch": 1, "malformed-round": 1,
    "zero-round-id": 1, "future-round": 1 });
  for (const [time, status] of [[[NOW - 301], up], [[NOW - 1], up], [[NOW + 31], up],
    [[NOW], [0, ...up.slice(1)]], [[NOW], [1, 0, NOW + 1, 0, 0]], [[NOW], [1, 1, 1, 0, 0]], [[NOW], [1, 0, NOW - 3600, 0, 0]]]) {
    expect((await read(time, status, [8], round(0))).quotes.size).toBe(0);
  }
  expect(mMc).toHaveBeenCalledTimes(8);
  expect(mMc.mock.calls[0][3]?.multicallBatchSize).toBe(18);
  mMc.mockRejectedValue(new Error());
  expect((await fetchPrices(rpcs)).summary.rejectedCounts["rpc-failure"]).toBe(feeds.length);
  expect((await fetchPrices(new Map())).summary.chainsQueried).toBe(0);
});

it("maps each market proxy to one active non-NAV coin", () => {
  expect(new Set(feeds.map(f => f.stablecoinId)).size).toBe(feeds.length);
  for (const f of feeds) expect(active.get(f.stablecoinId)?.flags.navToken).toBe(false);
});
