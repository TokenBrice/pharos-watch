import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, keccak256, parseAbi, parseAbiParameters } from "viem/utils";

const { recordDwellirCredits } = vi.hoisted(() => ({ recordDwellirCredits: vi.fn() }));
vi.mock("../../../lib/rpc-provider-budget", () => ({ recordDwellirCredits }));

import { buildChainRpcs } from "../../../lib/chain-registry";
import { evmRpcUrlsForCalls, fetchEvmCallHexAtBlock, fetchEvmMulticall3Aggregate3AtBlock } from "../../../lib/evm-rpc";
import * as registry from "../registry";
import { probePriceRoutes } from "../price-probes";
import { quoteAeroPricingRoutes, quoteQuoterV2Requests } from "../quoter-v2";
import { createDexMeasuredExecutionRpcBudget } from "../profiles";
import { aeroTarget, makeV3Target } from "./measured-execution.test-support";

const AGGREGATE_ABI = parseAbi([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
]);
const quoteData = (amount: bigint) =>
  encodeAbiParameters(parseAbiParameters("uint256,uint160,uint32,uint256"), [amount, 2n ** 96n, 0, 100_000n]);
const QUOTE_RESULT = quoteData(999_000_000n);
const HASH = `0x${"ab".repeat(32)}` as const;
const OOG = { code: -32000, message: "out of gas" };
const ENDPOINT = "0x3333333333333333333333333333333333333333" as const;
const BLOCK = 95_558_729;

const rpcResponse = (body: { result?: unknown; error?: { code: number; message: string } }) =>
  Response.json({ jsonrpc: "2.0", id: 1, ...body });
const aggregate = (results: (`0x${string}` | null)[]) => rpcResponse({ result: encodeAbiParameters(
  parseAbiParameters("(bool success,bytes returnData)[]"),
  [results.map(data => ({ success: data !== null, returnData: data ?? "0x" }))],
) });
const aggregateResponse = (count: number) => aggregate(Array(count).fill(QUOTE_RESULT));
const aggregateSize = (init: RequestInit) =>
  decodeFunctionData({ abi: AGGREGATE_ABI, data: JSON.parse(String(init.body)).params[0].data }).args[0].length;

function setup(chain = "polygon") {
  const chainRpcs = buildChainRpcs("alchemy-test-key", undefined, { dwellirApiKey: "dwellir-test-key" });
  const cfg = chainRpcs.get(chain)!, primary = cfg.endpoints.find(e => e.operator === "dwellir")!;
  const fallback = cfg.endpoints.find(e => e.operator === "alchemy")!;
  cfg.endpoints = [primary, fallback].map(e => ({ ...e, position: "registry" as const }));
  const budget = createDexMeasuredExecutionRpcBudget({ maxRequests: 100, deadlineMs: Date.now() + 60_000 });
  const target = makeV3Target({ chain });
  return {
    primary: primary.url, fallback: fallback.url, chainRpcs, budget,
    quote: (count: number) => quoteQuoterV2Requests({
      requests: Array.from({ length: count }, () => ({ target, inputUsd: 1_000, endpointAddress: ENDPOINT })),
      blockNumber: BLOCK, blockHash: HASH, chainRpcs, rpcBudget: budget,
    }),
  };
}

describe("Quoter V2 execution-budget failover", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const requestedUrls = () => fetchMock.mock.calls.map(([url]) => url);

  function expectPinnedQuoteCalls() {
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    for (const [, init] of fetchMock.mock.calls) {
      const req = JSON.parse(String(init?.body));
      expect(req.method).toBe("eth_call");
      expect(req.params[0].gas).toBe("0x1c9c380");
      expect(req.params[1]).toEqual({ blockHash: HASH, requireCanonical: true });
    }
  }

  beforeEach(() => {
    fetchMock.mockReset(); recordDwellirCredits.mockReset();
    vi.stubGlobal("fetch", fetchMock); vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it.each([1, 2])("fails over atomic Aero calls after OOG (%i routes)", async n => {
    const { chainRpcs, primary, fallback, budget } = setup("ethereum"), spot = 1n << 96n;
    const sell = (amt: bigint) => encodeAbiParameters(parseAbiParameters("uint256,uint160,uint32"), [amt, spot - 1n, 1]);
    const rows = [encodeAbiParameters([{ type: "address" }], [ENDPOINT]),
      encodeAbiParameters(parseAbiParameters("uint160,int24,uint16,uint16,uint16,bool"), [spot, -1, 0, 1, 1, true]),
      sell(999000000n), sell(9990000000n)];
    if (n === 2) fetchMock.mockResolvedValueOnce(aggregate([...rows, ...rows.slice(0, 3), null]));
    fetchMock.mockResolvedValueOnce(rpcResponse({ error: n === 1 ? OOG : { ...OOG, code: -32003 } })).mockResolvedValueOnce(aggregate(rows));
    const result = await quoteAeroPricingRoutes(Array(n).fill(aeroTarget()), ENDPOINT, {
      blockNumber: BLOCK, blockHash: HASH, chainRpcs, rpcBudget: budget, signal: new AbortController().signal,
    });
    expect(result).toMatchObject(Array(n).fill({ small: { amountOutRaw: "999000000" } }));
    expect(requestedUrls()).toEqual([...Array(n).fill(primary), fallback]);
    expect(fetchMock.mock.calls.map(c => aggregateSize(c[1]!))).toEqual(n === 1 ? [4, 4] : [8, 4, 4]);
    expect(budget.requestsUsed).toBe(n + 1);
    expectPinnedQuoteCalls();
    if (n === 2) {
      const dead = { ...setup("ethereum").budget, stopReason: null as null | "runtime-deadline-exceeded" }, q = new AbortController();
      fetchMock.mockReset().mockResolvedValueOnce(aggregate([...rows, ...rows.slice(0, 3), null])).mockImplementationOnce(async () => {
        dead.stopReason = "runtime-deadline-exceeded"; q.abort(new DOMException("deadline", "TimeoutError")); throw q.signal.reason;
      });
      expect(await quoteAeroPricingRoutes([aeroTarget(), aeroTarget()], ENDPOINT, {
        blockNumber: BLOCK, blockHash: HASH, chainRpcs, rpcBudget: dead, signal: q.signal,
      })).toMatchObject([{ small: { amountOutRaw: "999000000" } }, "runtime-deadline-exceeded"]);
      vi.useFakeTimers({ now: 1_800_000_000_000 });
      const now = 1_800_000_000, hash = keccak256("0x1234"), hdrs: string[] = [];
      let calls = 0;
      const lookup = registry.resolveAeroPricingDeployment;
      vi.spyOn(registry, "resolveAeroPricingDeployment").mockImplementation(t => ({
        ...lookup(t)!, expectedCodeHash: hash, expectedFactoryCodeHash: hash,
      }));
      fetchMock.mockReset().mockImplementation(async (_u, init) => {
        const { method, params } = JSON.parse(String(init!.body));
        if (method === "eth_getBlockByNumber") { hdrs.push(params[0]); return rpcResponse({ result: { number: "0x42", timestamp: `0x${now.toString(16)}`, hash: HASH } }); }
        if (method === "eth_getCode") return rpcResponse({ result: "0x1234" });
        if (++calls === 1) return rpcResponse({ error: OOG });
        if (calls === 2) return aggregate(rows);
        return new Promise((_, rej) => { init!.signal!.addEventListener("abort", () => rej(init!.signal!.reason)); });
      });
      const pending = probePriceRoutes({ targets: [aeroTarget(), aeroTarget()], allowPricingTargets: true,
        chainRpcs, maxRequests: 12, signal: new AbortController().signal, deadlineMs: Date.now() + 6_000 });
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({ quotes: [{ blockHash: HASH }], rejections: { "runtime-deadline-exceeded": 1 } });
      expect(hdrs).toEqual(["latest", "0x42"]);
    }
  });

  it("charges price probe header failover to the shared cap", async () => {
    const { chainRpcs } = setup();
    fetchMock.mockImplementation(async () => rpcResponse({ error: OOG }));
    const res = await probePriceRoutes({ targets: [makeV3Target({ chain: "polygon" })], chainRpcs,
      signal: new AbortController().signal, deadlineMs: Date.now() + 5000, maxRequests: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ quotes: [], requestsUsed: 1, rejections: { "request-budget-exhausted": 1 } });
  });

  it("propagates caller cancellation during header failover", async () => {
    const caller = new AbortController(), reason = new Error("cancelled");
    fetchMock.mockImplementation(async () => { caller.abort(reason); return rpcResponse({ error: OOG }); });
    await expect(probePriceRoutes({
      targets: [makeV3Target()], chainRpcs: setup("ethereum").chainRpcs, signal: caller.signal,
      deadlineMs: Date.now() + 12_000, maxRequests: 12,
    })).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["hung BSC", 12], ["second group", 6], ["second group", 7],
    ["RPC error", 7], ["stale head", 7], ["future head", 7], ["clock error", 7],
  ] as const)("keeps a verified Ethereum quote despite %s (cap %i)", async (fault, maxRequests) => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const start = Date.now(), { chainRpcs, primary, fallback } = setup("ethereum"), bsc = chainRpcs.get("bsc")!;
    bsc.endpoints = bsc.endpoints.filter(e => e.operator === "dwellir");
    const targets = [makeV3Target()];
    if (fault === "hung BSC" || fault === "second group") targets.push(makeV3Target({
      chain: fault === "hung BSC" ? "bsc" : "ethereum",
      protocol: "pancakeswap", adapterProfileId: "pancakeswap-v3-quoter-v2",
    }));
    const lookup = registry.getDexMeasuredExecutionDeployment, hash = keccak256("0x1234");
    vi.spyOn(registry, "getDexMeasuredExecutionDeployment").mockImplementation((id, chain) => ({
      ...lookup(id, chain)!, expectedCodeHash: hash, expectedFactoryCodeHash: hash,
    }));
    const now = Math.floor(start / 1000), headers: string[] = [];
    const header = (number: string, time: number, hash: string) =>
      rpcResponse({ result: { number, timestamp: `0x${time.toString(16)}`, hash } });
    fetchMock.mockImplementation(async (url, init) => {
      if (url === bsc.endpoints[0]!.url) return new Promise((_, rej) => {
        init!.signal!.addEventListener("abort", () => rej(init!.signal!.reason));
      });
      if (url === primary && fault === "RPC error") return rpcResponse({ error: OOG });
      const { method, params } = JSON.parse(String(init!.body));
      if (method === "eth_getBlockByNumber") {
        headers.push(params[0]);
        if (fault === "future head" && params[0] === "latest") return header("0x43", now + 1, `0x${"cd".repeat(32)}`);
        if (url === primary && fault === "clock error") return header("0x43", now + 6, HASH);
        return header("0x42", url === primary && fault === "stale head" ? now - 301 : now, HASH);
      }
      if (method === "eth_getCode") return rpcResponse({ result: "0x1234" });
      return aggregateSize(init!) === 1
        ? aggregate([encodeAbiParameters([{ type: "address" }], [ENDPOINT])])
        : aggregate([QUOTE_RESULT, quoteData(9_990_000_000n)]);
    });
    const pending = probePriceRoutes({
      targets, chainRpcs, maxRequests, signal: new AbortController().signal, deadlineMs: start + 12_000,
    });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.requestsUsed).toBeLessThanOrEqual(maxRequests);
    expect(fetchMock).toHaveBeenCalledTimes(result.requestsUsed);
    expect(result.quotes).toMatchObject([{ target: targets[0], blockTimestamp: now, blockHash: HASH }]);
    expect(headers.at(-1)).toBe("0x42");
    if (fault === "hung BSC") {
      expect(Date.now() - start).toBeLessThanOrEqual(2_500);
      expect(result.rejections).toEqual({ "block-header-unavailable": 1 });
      expect(evmRpcUrlsForCalls("bsc", [], { chainRpcs })).toEqual([bsc.endpoints[0]!.url]);
    } else if (fault === "future head") expect(headers).toEqual(["latest", "0x42", "0x42"]);
    else if (fault === "second group") expect(result.rejections).toEqual({ "request-budget-exhausted": 1 });
    else expect(requestedUrls()).toEqual([primary, ...Array(6).fill(fallback)]);
  });

  it("splits first-provider OOG immediately with unchanged quote results and exact metering", async () => {
    const baseline = setup();
    fetchMock.mockImplementation(async (_u, init) => aggregateResponse(aggregateSize(init!)));
    const expected = await baseline.quote(8);
    expectPinnedQuoteCalls(); fetchMock.mockClear(); recordDwellirCredits.mockClear();
    const run = setup(), sizes: number[] = [];
    fetchMock.mockImplementation(async (_u, init) => {
      const size = aggregateSize(init!); sizes.push(size);
      return size > 2 ? rpcResponse({ error: OOG }) : aggregateResponse(size);
    });
    expect(await run.quote(8)).toEqual(expected);
    expect(sizes).toEqual([8, 4, 2, 2, 4, 2, 2]);
    expect(requestedUrls()).toEqual(Array(7).fill(run.primary));
    expectPinnedQuoteCalls();
    expect(run.budget.requestsUsed).toBe(7);
    expect(run.budget.openChains).toEqual([]);
    expect(recordDwellirCredits.mock.calls).toEqual(Array.from({ length: 7 }, () => [1]));
  });

  it.each([
    [2, { code: -32000, message: "header not found" }],
    [2, { code: -32005, message: "out of gas" }],
    [2, { code: 3, message: "execution reverted" }],
    [1, OOG],
  ] as const)("fails over %i quotes on %j", async (count, error) => {
    const run = setup();
    fetchMock.mockImplementation(async (url, init) =>
      url === run.primary ? rpcResponse({ error }) : aggregateResponse(aggregateSize(init!)));
    expect((await run.quote(count)).map(r => r.point?.amountOutRaw)).toEqual(Array(count).fill("999000000"));
    expect(requestedUrls()).toEqual([run.primary, run.fallback]);
    expectPinnedQuoteCalls();
    expect(run.budget.requestsUsed).toBe(2);
    expect(recordDwellirCredits.mock.calls).toEqual([[1]]);
  });

  it("retains inner singleton recovery and irrecoverable zero-output semantics", async () => {
    const run = setup();
    fetchMock.mockImplementation(async (url, init) => {
      if (aggregateSize(init!) === 2) return aggregate([QUOTE_RESULT, null]);
      return url === run.primary ? rpcResponse({ error: OOG }) : aggregate([null]);
    });
    const outcomes = await run.quote(2);
    expect(outcomes[0]?.point?.amountOutRaw).toBe("999000000");
    expect(outcomes[1]?.point).toMatchObject({
      amountOutRaw: "0", outputUsd: 0, reverted: true, adapterMetadata: { executionReverted: true },
    });
    expect(requestedUrls()).toEqual([run.primary, run.primary, run.fallback]);
    expectPinnedQuoteCalls();
    expect(run.budget.requestsUsed).toBe(3);
    expect(recordDwellirCredits.mock.calls).toEqual([[1], [1]]);
  });

  it.each(["unsupported hash selector", "noncanonical hash"])("refuses %s without numeric fallback", async message => {
    const run = setup();
    fetchMock.mockImplementation(async (_u, init) => { aggregateSize(init!); return rpcResponse({ error: { code: -32000, message } }); });
    const outcomes = await run.quote(2);
    expect(outcomes).toHaveLength(2);
    expect(outcomes.every(o => o.point == null && o.failureReason === "quoter-rpc-unavailable")).toBe(true);
    expectPinnedQuoteCalls();
    expect(run.budget.requestsUsed).toBe(fetchMock.mock.calls.length);
  });

  it("keeps OOG failover for non-quote aggregates and ordinary eth_call callers", async () => {
    const run = setup();
    fetchMock.mockImplementation(async url => url === run.primary ? rpcResponse({ error: OOG }) : aggregateResponse(2));
    const results = await fetchEvmMulticall3Aggregate3AtBlock("polygon", [
      { label: "a", target: ENDPOINT, callData: "0x1234" },
      { label: "b", target: ENDPOINT, callData: "0x5678" },
    ], BLOCK, { chainRpcs: run.chainRpcs, maxRetries: 0 });
    expect(results?.map(r => r.success)).toEqual([true, true]);
    expect(requestedUrls()).toEqual([run.primary, run.fallback]);
    fetchMock.mockClear();
    fetchMock.mockImplementation(async url => url === run.primary ? rpcResponse({ error: OOG }) : rpcResponse({ result: "0x1234" }));
    expect(await fetchEvmCallHexAtBlock("polygon", ENDPOINT, "0x1234", BLOCK, { chainRpcs: run.chainRpcs, maxRetries: 0 })).toBe("0x1234");
    expect(requestedUrls()).toEqual([run.primary, run.fallback]);
    expect(recordDwellirCredits.mock.calls).toEqual([[1], [1]]);
  });
});
