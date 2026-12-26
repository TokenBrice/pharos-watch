import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferredPromise } from "./deferred.test-support";

const word = (v: bigint): string => v.toString(16).padStart(64, "0");
const roundHex = (ans: bigint, updAt: number): `0x${string}` => `0x${[word(1n), word(ans >= 0n ? ans : (1n << 256n) + ans), word(0n), word(BigInt(updAt)), word(1n)].join("")}`;

vi.mock("../evm-rpc", async (orig) => {
  const actual = await orig<typeof import("../evm-rpc")>();
  return {
    ...actual,
    fetchEvmCallHexAtBlock: vi.fn(),
    fetchEvmMulticall3Aggregate3AtBlock: vi.fn(),
    fetchEtherscanProxyHex: vi.fn(),
    fetchJsonRpcHexAtUrl: vi.fn(),
  };
});

import { fetchEtherscanProxyHex, fetchEvmCallHexAtBlock, fetchEvmMulticall3Aggregate3AtBlock, fetchJsonRpcHexAtUrl, MULTICALL3_ADDRESS } from "../evm-rpc";
import { CHAINLINK_REFERENCE_FEEDS as FEEDS, fetchChainlinkReferenceQuoteSnapshot as fetchSnap } from "../chainlink-feeds";
import { parseChainlinkLatestRoundData as parseRound, parseSignedInt256Word as parseI256, requireChainlinkLatestRoundData as reqRound } from "../chainlink-round-data";

const mEvm = vi.mocked(fetchEvmCallHexAtBlock), mMc = vi.mocked(fetchEvmMulticall3Aggregate3AtBlock), mEth = vi.mocked(fetchEtherscanProxyHex), mRpc = vi.mocked(fetchJsonRpcHexAtUrl);
const NOW = 1_763_888_000, DEC8 = `0x${word(8n)}` as const, DEC_SEL = "0x313ce567", RND_SEL = "0xfeaf968c";
const feedOf = (k: string) => FEEDS.find((f) => f.pegKey === k);
const encMc = (rows: readonly { ok: boolean; data: `0x${string}` }[]): `0x${string}` => {
  const chunks = rows.map((r) => {
    const body = r.data.slice(2), pad = Math.ceil(body.length / 64) * 64;
    return `${word(r.ok ? 1n : 0n)}${word(64n)}${word(BigInt(body.length / 2))}${body.padEnd(pad, "0")}`;
  });
  let off = rows.length * 32;
  const offs = chunks.map((c) => { const h = word(BigInt(off)); off += c.length / 2; return h; });
  return `0x${word(32n)}${word(BigInt(rows.length))}${offs.join("")}${chunks.join("")}`;
};

afterEach(() => { vi.restoreAllMocks(); mEvm.mockReset(); mMc.mockReset(); mEth.mockReset(); mRpc.mockReset(); });

describe("fetchChainlinkReferenceQuoteSnapshot", () => {
  it("batches per chain via Multicall3 without splitting and validates exact ABI lengths", async () => {
    const eur = feedOf("peggedEUR")!, gbp = feedOf("peggedGBP")!, xau = feedOf("peggedGOLD")!, xag = feedOf("peggedSILVER")!;
    expect([eur.chainId, gbp.chainId, xau.chainId, xag.chainId]).toEqual(["polygon", "polygon", "polygon", "polygon"]);
    mMc.mockImplementation(async (_c, calls, _b, opts) => {
      expect(opts?.multicallBatchSize).toBe(calls.length);
      return calls.map((c) => {
        if (c.target === eur.proxyAddress) return { label: c.label, success: true, returnData: c.callData === DEC_SEL ? DEC8 : roundHex(115_820_000n, NOW - 100) };
        if (c.target === gbp.proxyAddress) return { label: c.label, success: true, returnData: c.callData === DEC_SEL ? DEC8 : `0x${roundHex(125_000_000n, NOW - 100).slice(2, 2 + 256)}` };
        return { label: c.label, success: false, returnData: "0x" };
      });
    });
    const snap = await fetchSnap(undefined, undefined, NOW);
    expect(snap.quotes.get("peggedEUR")?.price).toBeCloseTo(1.1582, 4);
    expect(snap.quotes.has("peggedGBP")).toBe(false);
    expect(snap.summary).toMatchObject({ usableQuotes: 1, roundDataUnavailable: 1, fetchErrors: 0 });
    expect(mEvm).not.toHaveBeenCalled();
  });

  it("falls back to single-call RPC and Etherscan when Multicall3 returns null", async () => {
    mMc.mockResolvedValue(null); mEvm.mockResolvedValue(null); mRpc.mockResolvedValue(null);
    const ids: Record<string, number> = { polygon: 137, celo: 42220, base: 8453 };
    mEth.mockImplementation(async ({ evmChainId, to, data }) => {
      if (!FEEDS.find((f) => f.proxyAddress === to && ids[f.chainId] === evmChainId)) return null;
      return data === DEC_SEL ? DEC8 : data === RND_SEL ? roundHex(115_820_000n, NOW - 100) : null;
    });
    const snap = await fetchSnap(undefined, undefined, NOW, undefined, "etherscan-key");
    expect(snap.quotes.get("peggedEUR")?.price).toBeCloseTo(1.1582, 4);
    expect(snap.summary).toMatchObject({ fetchErrors: 0, usableQuotes: FEEDS.length });
    expect(mEth.mock.calls.map(([c]) => [c.evmChainId, c.to, c.data]).sort()).toEqual(FEEDS.flatMap((f) => [DEC_SEL, RND_SEL].map((d) => [ids[f.chainId], f.proxyAddress, d])).sort());
  });

  it("prefers keyed chainRpcs Multicall3, rejects lagging blocks, and falls back to dRPC", async () => {
    expect([FEEDS.length, feedOf("peggedREAL")?.lineage?.sharedWithProtocols]).toEqual([22, ["mento"]]);
    const chainRpcs = new Map([["polygon", { chainId: "polygon", chainName: "Polygon", type: "evm" as const, explorerUrl: "https://polygonscan.com", endpoints: [{ url: "https://poly.example", operator: "alchemy" as const, keyed: true, position: "registry" as const, stateHistory: "archive" as const, logsHistory: "unknown" as const }] }]]);
    const mockPoly = (blk: number, upd: number) => mMc.mockImplementation(async (ch, calls) => ch !== "polygon" ? null : calls.map((c) => c.label === "multicall3:getCurrentBlockTimestamp" ? { label: c.label, success: true, returnData: `0x${word(BigInt(blk))}` } : c.target === feedOf("peggedEUR")!.proxyAddress ? { label: c.label, success: true, returnData: c.callData === DEC_SEL ? DEC8 : roundHex(115_820_000n, upd) } : { label: c.label, success: false, returnData: "0x" }));
    mockPoly(NOW, NOW + 27);
    expect((await fetchSnap(undefined, chainRpcs, NOW, "drpc-key")).quotes.get("peggedEUR")?.price).toBeCloseTo(1.1582, 4);
    expect(mRpc.mock.calls.some(([u]) => String(u).includes("polygon"))).toBe(false);
    mockPoly(NOW - 601, NOW - 10); mRpc.mockResolvedValue(null); mEvm.mockResolvedValue(null);
    expect((await fetchSnap(undefined, chainRpcs, NOW)).quotes.has("peggedEUR")).toBe(false);
    mMc.mockReset().mockResolvedValue(null);
    mRpc.mockImplementation(async (u, _m, p) => (p as [{ to: string }])[0].to !== MULTICALL3_ADDRESS || !String(u).includes("polygon") ? null : encMc([...FEEDS.filter((f) => f.chainId === "polygon").flatMap((f) => [{ ok: f.pegKey === "peggedEUR", data: DEC8 }, { ok: f.pegKey === "peggedEUR", data: roundHex(115_820_000n, NOW - 100) }]), { ok: true, data: `0x${word(BigInt(NOW))}` }]));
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
    expect(snap.quotes.size).toBe(0); expect(snap.summary).toMatchObject({ usableQuotes: 0, staleQuotes: 1 }); expect(snap.summary.roundDataUnavailable).toBeGreaterThanOrEqual(1);
    expect(snap.perFeedOutcomes).toMatchObject({ peggedEUR: "out-of-budget", peggedGBP: "failure" });
    expect(snap.outOfBudgetRounds).toEqual({ peggedEUR: { updatedAt: 1_763_800_000, staleAfterSec: 21_600 } });
    expect(snap.failingRuns).toMatchObject({ peggedEUR: 0, peggedGBP: 4 });

    mEvm.mockImplementation(async (_c, _a, d) => d === DEC_SEL ? (`0x${"g".repeat(64)}` as `0x${string}`) : roundHex(115_820_000n, NOW - 100));
    expect((await fetchSnap(undefined, undefined, NOW)).summary).toMatchObject({ decimalsUnavailable: FEEDS.length, fetchErrors: 0 });

    for (const tc of [{ d: 36n, a: 10n ** 36n, u: NOW, c: null }, { d: 37n, a: 10n ** 37n, u: NOW, c: "invalidDecimals" }, { d: 8n, a: 100_000_000n, u: NOW - 21_600, c: null }, { d: 8n, a: 100_000_000n, u: NOW - 21_601, c: "staleQuotes" }, { d: 8n, a: 100_000_000n, u: NOW + 30, c: null }, { d: 8n, a: 100_000_000n, u: NOW + 31, c: "invalidAnswers" }] as const) {
      mEvm.mockImplementation(async (_c, addr, data) => addr !== eur.proxyAddress ? null : data === DEC_SEL ? `0x${word(tc.d)}` : roundHex(tc.a, tc.u));
      const s = await fetchSnap(undefined, undefined, NOW);
      expect(s.quotes.get("peggedEUR")?.price).toBe(tc.c ? undefined : 1);
      if (tc.c) expect(s.summary[tc.c]).toBe(1);
      expect(s.summary.fetchErrors).toBe(0);
    }
  });

  it.each([[0n, NOW], [-1n, NOW], [100_000_000n, 0]] as const)("classifies answer %s at %s as invalid evidence", async (ans, updAt) => {
    mMc.mockResolvedValue(null);
    mEvm.mockImplementation(async (_c, _a, d) => d === DEC_SEL ? DEC8 : roundHex(ans, updAt));
    const snap = await fetchSnap(undefined, undefined, NOW);
    expect(snap.quotes.size).toBe(0); expect(snap.summary).toMatchObject({ invalidAnswers: FEEDS.length, fetchErrors: 0 });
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

describe("parseSignedInt256Word", () => {
  it("parses positive values", () => { expect(parseI256(`${"0".repeat(63)}5`)).toBe(5n); });
  it("parses negative values via two's complement", () => { expect(parseI256("f".repeat(64))).toBe(-1n); });
});

describe("parseChainlinkLatestRoundData", () => {
  it("decodes the literal five-word response, taking updatedAt from the fourth word", () => {
    expect(parseRound(LIT_HEX, "test-feed")).toEqual({ roundId: 7n, answer: 1_000_000_000n, updatedAt: 0x65a8f100, invalidReason: null });
  });
  it("decodes a response truncated to the four words it reads", () => {
    expect(parseRound(`0x${roundHex(115_820_000n, NOW).slice(2, 2 + 256)}`, "test-feed")).toEqual({ roundId: 1n, answer: 115_820_000n, updatedAt: NOW, invalidReason: null });
  });
  it.each([
    { label: "a response shorter than four words", hex: `0x${"00".repeat(80)}`, msg: "test-feed: latestRoundData response too short (160 hex chars)" },
    { label: "a response with non-hex characters", hex: `${roundHex(115_820_000n, NOW).slice(0, -1)}g`, msg: "test-feed: latestRoundData response contains malformed hex" },
  ])("throws for $label", ({ hex, msg }) => { expect(() => parseRound(hex, "test-feed")).toThrow(msg); });
  it.each([
    { label: "a zero answer", a: 0n, u: NOW, r: "non-positive-answer" },
    { label: "a negative answer", a: -1n, u: NOW, r: "non-positive-answer" },
    { label: "a zero updatedAt", a: 115_820_000n, u: 0, r: "non-positive-updated-at" },
  ])("classifies $label as unusable evidence instead of throwing", ({ a, u, r }) => {
    expect(parseRound(roundHex(a, u), "test-feed")).toEqual({ roundId: 1n, answer: a, updatedAt: u, invalidReason: r });
  });
});

describe("requireChainlinkLatestRoundData", () => {
  it("returns the decoded round when the answer and timestamp are usable", () => { expect(reqRound(LIT_HEX, "test-feed").answer).toBe(1_000_000_000n); });
  it.each([
    { a: 0n, u: NOW, message: "test-feed: latestRoundData returned non-positive answer" },
    { a: -1n, u: NOW, message: "test-feed: latestRoundData returned non-positive answer" },
    { a: 115_820_000n, u: 0, message: "test-feed: latestRoundData returned non-positive updatedAt" },
  ])("fails closed with $message", ({ a, u, message }) => { expect(() => reqRound(roundHex(a, u), "test-feed")).toThrow(message); });
});
