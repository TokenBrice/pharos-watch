import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  buildAlchemyUrl,
  getAlchemyBlockNumber,
  getAlchemyTransactionContextBatchMany as fetchContexts,
  fetchAlchemyLogs,
  fetchAlchemyLogsMultiAddress,
  isLocalScanStop,
  resolveBlockTimestamps,
  blockHashesForLogs,
} from "../alchemy-logs";
import { createBudget } from "../evm-logs";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { fetchEvmBlockNumber, fetchEvmRpcBatch, requestJsonRpcAtUrl, usableCcipRpcEndpoints } from "../evm-rpc";
import { registerRpcAuth, type ChainRpcConfig, type RpcEndpoint } from "../chain-registry";
import * as rpcCredits from "../rpc-provider-budget";
import * as evmRpc from "../evm-rpc";
import { withRpcRequestObserver } from "../rpc-request-observer";

const jsonResp = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const rpcRes = (result: unknown, status = 200) => jsonResp({ jsonrpc: "2.0", id: 1, result }, status);
const rpcErr = (code: number, message: string, status = 200) => jsonResp({ jsonrpc: "2.0", id: 1, error: { code, message } }, status);
const wideRangeResp = () => rpcErr(-32005, "block range is too wide", 400);
const batchNotExecuted = (n: number, message = "batch not executed") =>
  jsonResp(Array.from({ length: n }, (_, id) => ({ id, error: { code: -32000, message } })));

let fetchMock: ReturnType<typeof mockFetch>;
const url = "https://eth-mainnet.g.alchemy.com/v2/key";
const USDC_ADDR = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function makeLog(txHash: string, blockNumber = 0x176f050) {
  return {
    address: USDC_ADDR,
    topics: ["0xddf252ad...", "0x0000..."],
    data: "0x00000000000000000000000000000000000000000000000000000002540be400",
    blockNumber: "0x" + blockNumber.toString(16),
    transactionHash: txHash, transactionIndex: "0x0", blockHash: "0xdef456", logIndex: "0x0", removed: false,
  };
}

function stallOnce(matchBody: string) {
  const controller = new AbortController();
  let markStarted!: () => void;
  const fetchStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  fetchMock = mockFetch([{ match: url, matchBody, respond: async () => { markStarted(); return { stall: true }; } }], { requireMatch: true });
  return { controller, fetchStarted };
}

const fetchLogs = (
  opts: {
    contract?: string;
    topics?: Parameters<typeof fetchAlchemyLogs>[2];
    from?: number;
    to?: number;
    budget?: ReturnType<typeof createBudget>;
    signal?: AbortSignal;
    extra?: Parameters<typeof fetchAlchemyLogs>[7];
  } = {},
) => fetchAlchemyLogs(
  url, opts.contract ?? USDC_ADDR, opts.topics ?? [{ index: 0, value: "0xtopic" }],
  opts.from ?? 100, opts.to ?? 200, opts.budget ?? createBudget(100), opts.signal, opts.extra,
);

const timestampFixtures = createLatestSchemaFixtureTracker();

afterEach(() => {
  timestampFixtures.closeAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeDbForTimestampCache(
  opts: {
    cachedRows?: Array<{ block_number: number; timestamp: number; chain_id?: string; updated_at?: number; block_hash?: string | null }>;
    onCacheReadBindCount?: (count: number) => void;
    onCacheWrite?: () => void;
  } = {},
): D1Database {
  const { sqlite } = timestampFixtures.open();
  const insert = sqlite.prepare(`INSERT INTO block_timestamp_cache
    (chain_id, block_number, timestamp, updated_at, block_hash) VALUES (?, ?, ?, ?, ?)`);
  for (const row of opts.cachedRows ?? []) {
    insert.run(row.chain_id ?? "ethereum", row.block_number, row.timestamp, row.updated_at ?? Math.floor(Date.now() / 1000), row.block_hash ?? null);
  }
  return createSqliteD1(sqlite, {
    onAll: (sql) => opts.onCacheReadBindCount?.((sql.match(/\?/g) ?? []).length),
    onRun: (sql) => { if (sql.includes("INTO block_timestamp_cache")) opts.onCacheWrite?.(); },
  });
}


describe("buildAlchemyUrl", () => {
  it("returns null for unknown chains", () => {
    expect([buildAlchemyUrl("tron", "k"), buildAlchemyUrl("solana", "k")]).toEqual([null, null]);
  });
});

describe("getAlchemyBlockNumber", () => {
  beforeEach(() => { fetchMock = mockFetch([], { requireMatch: true }); });

  it("attaches bearer token outside URL", async () => {
    const u = "https://eth-mainnet.g.alchemy.com/v2/";
    fetchMock = mockFetch([{ match: u, matchHeaders: { Authorization: "Bearer test-key" }, body: { jsonrpc: "2.0", id: 1, result: "0x176f12d" } }], { requireMatch: true, strictUrl: true });
    expect(buildAlchemyUrl("ethereum", "test-key")).toBe(u);
    expect(await getAlchemyBlockNumber(u, createBudget(100))).toBe(0x176f12d);
    expect(fetchMock.getHistory()[0]).toMatchObject({ url: u, headers: { authorization: "Bearer test-key" } });
  });

  it.each(["", "0x", "0x1z", "0x20000000000000"])("rejects invalid block %s", async (v) => {
    fetchMock.mockResolvedValueOnce(rpcRes(v));
    expect(await getAlchemyBlockNumber(url, createBudget(1))).toBeNull();
  });

  it("handles 5xx, structured RPC errors, exhausted budget, and abort", async () => {
    const b = createBudget(100);
    fetchMock.mockResolvedValueOnce(new Response("error", { status: 500 }));
    expect([await getAlchemyBlockNumber(url, b), b.count]).toEqual([null, 1]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce(rpcErr(-32005, "request limit exceeded", 429));
    expect(await getAlchemyBlockNumber(url, createBudget(100))).toBeNull();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({ scope: "lib", level: "warn", event: "alchemy_json_rpc_error", provider: "alchemy", status: 429, metadata: { method: "eth_blockNumber", rpcErrorCode: -32005, rpcErrorMessage: "request limit exceeded" } });
    expect([await getAlchemyBlockNumber(url, createBudget(0)), await getAlchemyBlockNumber(url, createBudget(1), undefined, Date.now())]).toEqual([null, null]);
    const { controller, fetchStarted } = stallOnce("eth_blockNumber");
    const head = getAlchemyBlockNumber(url, createBudget(100), controller.signal);
    await fetchStarted; controller.abort(new Error("cron slot abandoned"));
    await expect(head).rejects.toThrow("cron slot abandoned");
  });
});

describe("single-URL JSON-RPC transport contracts", () => {
  beforeEach(() => { fetchMock = mockFetch([], { requireMatch: true }); });

  it("retains auth headers, rejects wrong ids, and distinguishes HTTP/RPC/parse/control outcomes", async () => {
    const u = buildAlchemyUrl("ethereum", "contract-key")!;
    for (const consumer of ["generic", "alchemy"] as const) {
      const net = vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer contract-key");
        expect(JSON.parse(String(init?.body))).toEqual({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] });
        return Response.json({ id: 2, result: "0x10" });
      });
      const read = () => consumer === "generic" ? fetchEvmBlockNumber("ethereum", { extraRpcUrls: [u], maxRetries: 0 }) : getAlchemyBlockNumber(u, createBudget(1));
      expect(await read()).toBeNull();
      net.mockResolvedValueOnce(Response.json({ id: 1, result: "0x10" }));
      expect([await read(), net.mock.calls.length]).toEqual([16, 2]);
      net.mockRestore();
    }
    const net = vi.spyOn(globalThis, "fetch"), p = { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }, inv = "https://rpc.invalid";
    net.mockResolvedValueOnce(Response.json({ id: 1, error: { code: -32000, message: "busy" } }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ id: 1, error: { code: -32000, message: "busy" } }))
      .mockResolvedValueOnce(new Response("not JSON", { status: 503 })).mockResolvedValueOnce(new Response("not JSON", { status: 200 }));
    expect(await requestJsonRpcAtUrl(inv, p, {})).toMatchObject({ status: "http-error", response: { status: 403 } });
    expect(await requestJsonRpcAtUrl(inv, p, {})).toMatchObject({ status: "rpc-error" });
    expect(await requestJsonRpcAtUrl(inv, p, { responseMode: "text" })).toMatchObject({ status: "http-error", response: { status: 503 } });
    expect(await requestJsonRpcAtUrl(inv, p, {})).toMatchObject({ status: "parse-error", response: { status: 200 } });
    expect(await requestJsonRpcAtUrl(inv, p, { beforeRequest: () => false })).toMatchObject({ status: "control-error" });
    expect(net).toHaveBeenCalledTimes(4);
  });

  it("meters zero Dwellir credits when the RPC request observer denies admission in alchemy-logs helpers", async () => {
    const dwellirUrl = "https://observer-denied.n.dwellir.com";
    registerRpcAuth("dwellir", dwellirUrl, { "X-Api-Key": "dwellir-key" });
    const meterSpy = vi.spyOn(rpcCredits, "recordDwellirCredits").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const onOutcome = vi.fn();

    await withRpcRequestObserver({ beforeRequest: () => false, onOutcome }, async () => {
      expect(await getAlchemyBlockNumber(dwellirUrl, createBudget(5))).toBeNull();
      const contexts = await fetchContexts(dwellirUrl, ["0xaaa"], createBudget(5));
      expect(contexts.get("0xaaa")).toEqual({ tx: null, receipt: null, unavailableReason: "rpc-request-not-started" });
      const timestamps = await resolveBlockTimestamps(dwellirUrl, [100], createBudget(5));
      expect(timestamps.size).toBe(0);
    });

    expect(meterSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onOutcome).not.toHaveBeenCalled();
  });

  it.each(["single", "batch", "noBatch"].flatMap((m) => (["network", "body", "timeout"] as const).map((f) => [m, f] as const)))(
    "preserves ordered admission/meter/network/demotion traces for %s with %s failure", async (mode, terminalFailure) => {
    vi.useFakeTimers();
    const primary = "https://trace.dwellir.invalid", fallback = "https://trace-public.invalid", trace: string[] = [];
    registerRpcAuth("dwellir", primary, { "X-Api-Key": "trace-key" });
    const chainRpcs = new Map<string, ChainRpcConfig>([["trace", { chainId: "trace", chainName: "Trace", type: "evm", explorerUrl: "https://explorer.invalid",
      endpoints: [
        { url: primary, operator: "dwellir", keyed: true, position: "supplemental", stateHistory: "archive", logsHistory: "full", noBatch: mode === "noBatch" },
        { url: fallback, operator: "public", keyed: false, position: "registry", stateHistory: "archive", logsHistory: "full" },
      ], onRpcRequest: ({ rpcCalls }) => trace.push(`admitted:${rpcCalls}`) }]]);
    vi.spyOn(rpcCredits, "recordDwellirCredits").mockImplementation((n) => { trace.push(`meter:${n}`); });
    let failure: "none" | "http" | "network" | "body" | "timeout" = "none", denyRetry = false, attempts = 0;
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (u, init) => {
      const payload = JSON.parse(String(init?.body));
      trace.push(`network:${u === primary ? "primary" : "fallback"}:${Array.isArray(payload) ? "batch" : payload.id}`);
      if (u === primary) expect(new Headers(init?.headers).get("X-Api-Key")).toBe("trace-key");
      if (u === primary && failure === "network") throw new TypeError("network failure");
      if (u === primary && failure === "http") return Response.json({ error: "busy" }, { status: 503 });
      if (u === primary && failure === "body") return new Response("x".repeat(129));
      if (u === primary && failure === "timeout") return new Response(new ReadableStream());
      const row = (r: { id: number }) => ({ id: r.id, result: "0x10" });
      return Response.json(Array.isArray(payload) ? payload.map(row) : row(payload));
    });
    const invoke = () => {
      const opts = { chainRpcs, maxRetries: 1, maxResponseBytes: 128, beforeRequest: (u: string) => {
        trace.push(`before:${u === primary ? "primary" : "fallback"}`,
          `demoted:${!usableCcipRpcEndpoints("trace", chainRpcs, { kind: "logs", fromBlock: 1, toBlock: 1 }).some((r) => r.url === primary)}`);
        return !denyRetry || attempts++ === 0;
      } };
      return mode === "single" ? fetchEvmBlockNumber("trace", opts) : fetchEvmRpcBatch("trace", [{ method: "eth_blockNumber", params: [] }, { method: "eth_chainId", params: [] }], opts);
    };
    const ok = mode === "single" ? 16 : ["0x10", "0x10"];
    const adm = (id: number) => ["before:primary", "demoted:false", `meter:${mode === "batch" ? 2 : 1}`, `admitted:${mode === "batch" ? 2 : 1}`, `network:primary:${mode === "batch" ? "batch" : id}`];
    const fb = (dem: boolean) => ["before:fallback", `demoted:${dem}`, `admitted:${mode === "single" ? 1 : 2}`, `network:fallback:${mode === "single" ? 1 : "batch"}`];
    denyRetry = true; attempts = 1;
    expect([await invoke(), trace, network.mock.calls.length]).toEqual([null, ["before:primary", "demoted:false"], 0]);
    trace.length = 0; denyRetry = false; attempts = 0;
    expect([await invoke(), trace]).toEqual([ok, mode === "noBatch" ? [...adm(1), ...adm(2)] : adm(1)]);
    trace.length = 0; failure = "http";
    expect([await invoke(), trace]).toEqual([ok, [...adm(1), ...fb(false)]]);
    trace.length = 0; failure = terminalFailure; denyRetry = failure === "network";
    const demoted = failure === "network", pending = invoke();
    await vi.runAllTimersAsync();
    expect([await pending, trace]).toEqual(demoted ? [null, [...adm(1), "before:primary", "demoted:false"]] : [ok, [...adm(1), ...fb(false)]]);
    trace.length = 0; denyRetry = false; failure = "none";
    expect([await invoke(), trace, network.mock.calls.length]).toEqual([
      ok, demoted ? fb(true) : mode === "noBatch" ? [...adm(1), ...adm(2)] : adm(1),
      mode === "noBatch" ? (demoted ? 6 : 8) : (demoted ? 5 : 6),
    ]);
  });
});

describe("getAlchemyTransactionContextBatchMany", () => {
  beforeEach(() => { fetchMock = mockFetch([], { requireMatch: true }); });
  const txCtx = (hashes: string[], budget = createBudget(10), u = "https://rpc.invalid", sig?: AbortSignal) =>
    fetchContexts(u, hashes, budget, sig);

  it("handles circuit denial, abort, transport errors, malformed items, duplicates, batching, and empty budget", async () => {
    const onOutcome = vi.fn();
    expect((await withRpcRequestObserver({ beforeRequest: () => false, onOutcome }, () => txCtx(["0xaaa"]))).get("0xaaa"))
      .toEqual({ tx: null, receipt: null, unavailableReason: "rpc-request-not-started" });
    expect([fetchMock.mock.calls.length, onOutcome.mock.calls.length]).toEqual([0, 0]);
    const ctl = new AbortController();
    await expect(withRpcRequestObserver({ beforeRequest: () => (ctl.abort(new Error("caller stopped")), false), onOutcome: vi.fn() },
      () => txCtx(["0xaaa"], createBudget(10), "https://rpc.invalid", ctl.signal))).rejects.toThrow("caller stopped");
    const spy1 = vi.spyOn(evmRpc, "requestJsonRpcAtUrl").mockResolvedValueOnce({ status: "transport-error", error: new Error("socket closed") });
    expect((await txCtx(["0xaaa"])).get("0xaaa")).toEqual({ tx: null, receipt: null });
    spy1.mockRestore();
    const orig = evmRpc.requestJsonRpcAtUrl;
    const req = vi.spyOn(evmRpc, "requestJsonRpcAtUrl").mockImplementationOnce(orig).mockResolvedValueOnce({ status: "transport-error", error: new Error("socket closed") });
    const rcpt = { transactionHash: "0xaaa", to: null, logs: [] };
    fetchMock.mockResolvedValueOnce(Response.json([{ id: 0, error: { code: -32000, message: "batch was rejected" } }, { id: 1, result: rcpt }]));
    expect([(await txCtx(["0xaaa"])).get("0xaaa"), req.mock.calls.length]).toEqual([{ tx: null, receipt: rcpt }, 2]);
    req.mockRestore();
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, error: { code: -32000, message: 2 } }, { id: 1, result: rcpt }]));
    expect((await txCtx(["0xaaa"], createBudget(10), url)).get("0xaaa")).toEqual({ tx: null, receipt: rcpt });
    const b = createBudget(100);
    fetchMock.mockResolvedValueOnce(jsonResp([
      { id: 0, result: { hash: "0xaaa", to: "0xrouter", input: "0x12345678" } }, { id: 1, result: { transactionHash: "0xaaa", to: "0xrouter", logs: [] } },
      { id: 2, result: { hash: "0xbbb", to: "0xrouter", input: "0x87654321" } }, { id: 3, result: { transactionHash: "0xbbb", to: "0xrouter", logs: [] } },
    ]));
    const batched = await txCtx(["0xaaa", "0xbbb"], b, url);
    expect([b.count, batched.get("0xaaa")?.tx?.hash, batched.get("0xbbb")?.receipt?.transactionHash]).toEqual([1, "0xaaa", "0xbbb"]);
    const tx = { hash: "0xaaa", to: null, input: "0x" };
    fetchMock.mockResolvedValueOnce(Response.json([{ id: 0, result: tx }, { id: 0, result: tx }, { id: 1, result: rcpt }]));
    expect((await txCtx(["0xaaa"], createBudget(1))).get("0xaaa")).toEqual({ tx: null, receipt: rcpt });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(jsonResp([
      { id: 0, result: { hash: "0xaaa", to: "0xrouter", input: 42 } }, { id: 1, result: { transactionHash: "0xaaa", to: "0xrouter", logs: {} } },
      { id: 2, result: { hash: "0xbbb", to: "0xrouter", input: "0x87654321" } }, { id: 3, result: { transactionHash: "0xbbb", to: "0xrouter", logs: [] } },
    ]));
    const mal = await txCtx(["0xaaa", "0xbbb"], createBudget(100), url);
    expect([mal.get("0xaaa"), mal.get("0xbbb")?.tx?.hash, warn.mock.calls.length]).toEqual([{ tx: null, receipt: null }, "0xbbb", 2]);
    expect((await txCtx(["0xaaa"], createBudget(0), url)).get("0xaaa")).toEqual({ tx: null, receipt: null });
  });
});

describe("fetchAlchemyLogs", () => {
  beforeEach(() => { fetchMock = mockFetch([], { requireMatch: true }); });

  it("reports local deadlines before and during a multi-address read without charging unstarted calls", async () => {
    vi.useFakeTimers();
    const addresses = [USDC_ADDR, "0xabc"];
    const budget = createBudget(10);
    for (const calls of [0, 1]) {
      const deadlineMs = Date.now() + calls * 100;
      fetchMock.mockImplementation(async () => {
        vi.setSystemTime(deadlineMs);
        throw new Error("timeout");
      });
      const page = await fetchAlchemyLogsMultiAddress(url, addresses, [], 10, 20, budget, undefined, { deadlineMs });
      expect(page).toMatchObject({ complete: false, failureReason: "runtime-budget", calls });
      expect(budget.count).toBe(calls);
      for (const address of addresses) {
        expect(page.resultsByAddress.get(address)).toMatchObject({ scannedToBlock: 9, failureReason: "runtime-budget", calls });
      }
    }
    expect(isLocalScanStop("runtime-budget")).toBe(true);
    expect(isLocalScanStop("provider-error")).toBe(false);
    expect(isLocalScanStop("log-history-unavailable")).toBe(true);
    expect(isLocalScanStop("log-history-unavailable", "budget")).toBe(false);
  });

  it("handles exhausted budget, split caps, OR/sparse topics, partial splits, sequential splits, deadline, and abort", async () => {
    expect(await fetchLogs({ budget: createBudget(0) })).toEqual({ logs: [], complete: false, scannedToBlock: 99, calls: 0, maxDepth: 0, failureReason: "subrequest-budget-exhausted" });
    expect(await fetchLogs({ contract: USDC_ADDR, topics: [{ index: 0, value: TRANSFER_TOPIC }], from: 22_000_000, to: 22_000_100, budget: createBudget(10), extra: { deadlineMs: Date.now() - 1 } })).toMatchObject({ logs: [], complete: false, scannedToBlock: 21_999_999, calls: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation(async () => wideRangeResp());
    const capBudget = createBudget(100);
    expect(await fetchLogs({ topics: [{ index: 0, value: ["0xtopic-a", "0xtopic-b"] }], to: 10_000, budget: capBudget, extra: { maxSplitCalls: 2 } })).toMatchObject({ complete: false, scannedToBlock: 99, calls: 2, failureReason: "split-call-cap" });
    expect([fetchMock.mock.calls.length, capBudget.count]).toEqual([2, 2]);
    fetchMock.mockReset().mockResolvedValueOnce(rpcRes([]));
    await fetchLogs({ topics: [{ index: 0, value: ["0xtopic-a", "0xtopic-b"] }], budget: createBudget(10) });
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)).params[0]?.topics[0]).toEqual(["0xtopic-a", "0xtopic-b"]);
    fetchMock.mockResolvedValueOnce(wideRangeResp()).mockResolvedValueOnce(rpcRes([makeLog("0xleft", 120)])).mockResolvedValueOnce(rpcErr(-32602, "invalid filter", 400));
    expect(await fetchLogs()).toMatchObject({ complete: false, scannedToBlock: 150, logs: [expect.objectContaining({ transactionHash: "0xleft" })] });
    let release!: () => void, started!: () => void;
    const leftStarted = new Promise<void>((r) => { started = r; });
    fetchMock.mockResolvedValueOnce(wideRangeResp()).mockImplementationOnce(async () => { started(); await new Promise<void>((r) => { release = r; }); return rpcRes([makeLog("0xleft", 120)]); }).mockResolvedValueOnce(rpcRes([makeLog("0xright", 175)]));
    const pending = fetchLogs();
    await leftStarted; const midCalls = fetchMock.mock.calls.length; release();
    const seq = await pending;
    expect([fetchMock.mock.calls.length - midCalls, seq?.complete, seq?.scannedToBlock, seq?.logs.length]).toEqual([1, true, 200, 2]);
    fetchMock = mockFetch([{ match: () => true, body: { jsonrpc: "2.0", id: 1, result: [] } }]);
    await fetchLogs({ topics: [{ index: 0, value: "0xddf252ad..." }, { index: 2, value: `0x${"0".repeat(64)}` }] });
    expect(JSON.parse(fetchMock.getHistory()[0]?.body ?? "").params[0].topics).toEqual(["0xddf252ad...", null, `0x${"0".repeat(64)}`]);
    const { controller, fetchStarted } = stallOnce("eth_getLogs");
    const run = fetchLogs({ contract: USDC_ADDR, topics: [{ index: 0, value: TRANSFER_TOPIC }], from: 22_000_000, to: 22_000_100, budget: createBudget(10), signal: controller.signal });
    await fetchStarted; controller.abort(new Error("cron slot abandoned"));
    await expect(run).rejects.toThrow("cron slot abandoned");
  });
});

describe("resolveBlockTimestamps", () => {
  beforeEach(() => { fetchMock = mockFetch([], { requireMatch: true }); });

  const hash = `0x${"a".repeat(64)}`;
  const header = (number: number, timestamp: string) => ({ number: `0x${number.toString(16)}`, timestamp, hash });

  it.each([
    ["duplicate", [{ id: 0, result: { number: "0x64", timestamp: "0xc8", hash } }]],
    ["duplicate without hash", [{ id: 0, result: { number: "0x64", timestamp: "0xc8" } }]],
    ["out-of-range", [{ id: 1, result: { number: "0x64", timestamp: "0xc8", hash } }]],
  ])("never caches ambiguous %s timestamp evidence", async (_label, extra) => {
    const db = makeDbForTimestampCache();
    const localCache = new Map<string, number>();
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, result: header(100, "0x64") }, ...extra]));
    const options = { localCache, blockHashes: new Map([[100, hash]]), persistentCache: { db, chainId: "ethereum" } };
    const result = await resolveBlockTimestamps("https://rpc.invalid", [100], createBudget(1), options);
    const expected = _label === "out-of-range" ? [[100, 100]] : [];
    expect([...result]).toEqual(expected);
    expect([...await resolveBlockTimestamps("https://rpc.invalid", [100], createBudget(0), { ...options, localCache: new Map() })]).toEqual(expected);
    expect([...localCache.values()]).toEqual(_label === "out-of-range" ? [100] : []);
  });

  it.each([
    { number: "0x65", timestamp: "0x64", hash },
    { number: "0x64", timestamp: "0x64" },
    { number: "0x64", timestamp: "0x0", hash },
    { number: "0x64", timestamp: "0x20000000000000", hash },
    { number: "0x64", timestamp: "0x64", hash: "0x1234" },
  ])("retries malformed complete headers without caching their timestamp: %j", async result => {
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, result }]))
      .mockResolvedValueOnce(jsonResp([{ id: 0, result: header(100, "0xc8") }]));
    const db = makeDbForTimestampCache();
    const options = { blockHashes: new Map([[100, hash]]), persistentCache: { db, chainId: "ethereum" } };
    expect([...await resolveBlockTimestamps("https://rpc.invalid", [100], createBudget(2), options)]).toEqual([[100, 200]]);
    expect([...await resolveBlockTimestamps("https://rpc.invalid", [100], createBudget(0), options)]).toEqual([[100, 200]]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("batches, retries missing/duplicate items, caches locally & persistently, validates hashes, handles budget/chunks", async () => {
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, result: header(100, "0x64") }, { id: 0, result: { number: "0x64", timestamp: "0xc8" } }, { id: 1, result: header(101, "0x65") }]))
      .mockResolvedValueOnce(jsonResp([{ id: 0, result: header(100, "0x12c") }]));
    expect([...await resolveBlockTimestamps("https://rpc.invalid", [100, 101], createBudget(2))]).toEqual([[101, 101], [100, 300]]);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))[0].params).toEqual(["0x64", false]);
    const b1 = createBudget(100);
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, result: header(0x176f050, "0x6651a2c0") }, { id: 1, result: header(0x176f051, "0x6651a2cc") }]));
    const r1 = await resolveBlockTimestamps(url, [0x176f050, 0x176f051], b1);
    expect([r1.get(0x176f050), r1.get(0x176f051), b1.count]).toEqual([0x6651a2c0, 0x6651a2cc, 1]);
    const b2 = createBudget(100);
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, result: header(0x176f050, "0x6651a2c0") }, { id: 2, result: header(0x176f052, "0x6651a2e4") }]))
      .mockResolvedValueOnce(jsonResp([{ id: 0, result: header(0x176f051, "0x6651a2cc") }]));
    const r2 = await resolveBlockTimestamps(url, [0x176f050, 0x176f051, 0x176f052], b2);
    expect([r2.get(0x176f050), r2.get(0x176f051), r2.get(0x176f052), b2.count]).toEqual([0x6651a2c0, 0x6651a2cc, 0x6651a2e4, 2]);
    const b3 = createBudget(100);
    expect((await resolveBlockTimestamps(url, [0x176f050], b3, { localCache: new Map([[`${0x176f050}:unverified`, 0x6651a2c0]]) })).get(0x176f050)).toBe(0x6651a2c0);
    expect(b3.count).toBe(0);
    const dbExcl = makeDbForTimestampCache({ cachedRows: [{ block_number: 100, timestamp: 1700000100 }, { block_number: 100, timestamp: 999, chain_id: "base" }, { block_number: 101, timestamp: 1700000101, updated_at: 1 }, { block_number: 102, timestamp: 1700000102 }] });
    expect([...await resolveBlockTimestamps(url, [100, 101], createBudget(0), { persistentCache: { db: dbExcl, chainId: "ethereum" } })]).toEqual([[100, 1700000100]]);
    const dbWr = makeDbForTimestampCache(), pc = { db: dbWr, chainId: "ethereum" };
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, result: header(0x176f050, "0x6651a2c0") }]));
    expect((await resolveBlockTimestamps(url, [0x176f050], createBudget(100), { persistentCache: pc })).get(0x176f050)).toBe(0x6651a2c0);
    expect([...await resolveBlockTimestamps(url, [0x176f050], createBudget(0), { persistentCache: pc })]).toEqual([[0x176f050, 0x6651a2c0]]);
    const repl = `0x${"b".repeat(64)}`, dbRep = makeDbForTimestampCache({ cachedRows: [{ block_number: 100, timestamp: 1, block_hash: hash }, { block_number: 101, timestamp: 2 }] });
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, result: { ...header(100, "0x64"), hash: repl } }, { id: 1, result: { ...header(101, "0x65"), hash: repl } }]));
    const repOpts = { localCache: new Map([[`100:${hash}`, 1]]), blockHashes: new Map([[100, repl], [101, repl]]), persistentCache: { db: dbRep, chainId: "ethereum" } };
    expect([...await resolveBlockTimestamps("https://rpc.invalid", [100, 101], createBudget(1), repOpts)]).toEqual([[100, 100], [101, 101]]);
    expect([...await resolveBlockTimestamps("https://rpc.invalid", [100, 101], createBudget(0), { ...repOpts, localCache: new Map() })]).toEqual([[100, 100], [101, 101]]);
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, result: { ...header(100, "0x64"), hash: repl } }])).mockResolvedValueOnce(jsonResp([{ id: 0, result: { ...header(100, "0x64"), hash: repl } }]));
    expect(await resolveBlockTimestamps("https://rpc.invalid", [100], createBudget(1), { blockHashes: new Map([[100, hash]]) })).toEqual(new Map());
    expect(await resolveBlockTimestamps("https://rpc.invalid", [100], createBudget(1), { blockHashes: blockHashesForLogs([{ blockNumber: "0x64", blockHash: hash }, { blockNumber: "0x64", blockHash: repl }]) })).toEqual(new Map());
    const blocks60 = Array.from({ length: 60 }, (_, i) => 1000 + i);
    fetchMock.mockResolvedValueOnce(jsonResp(Array.from({ length: 50 }, (_, i) => ({ id: i, result: header(1000 + i, `0x${(1700000000 + i).toString(16)}`) }))));
    expect((await resolveBlockTimestamps(url, blocks60, createBudget(1))).size).toBe(50);
    const blocks220 = Array.from({ length: 220 }, (_, i) => 2000 + i);
    let queries = 0, maxBinds = 0;
    const dbChunk = makeDbForTimestampCache({ cachedRows: blocks220.map((b) => ({ block_number: b, timestamp: 1700000000 + b })), onCacheReadBindCount: (n) => { queries++; maxBinds = Math.max(maxBinds, n); } });
    expect([...await resolveBlockTimestamps(url, blocks220, createBudget(100), { persistentCache: { db: dbChunk, chainId: "ethereum" } })]).toEqual(blocks220.map((b) => [b, 1700000000 + b]));
    expect(queries).toBeGreaterThan(1); expect(maxBinds).toBeLessThanOrEqual(100);
  });

  it.each(["ok", "recover", "abort", "deadline"])("persistent timestamp cache %s holds progress on failed reads", async (mode) => {
    vi.useFakeTimers();
    let reads = 0;
    const error = new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
    const db = makeDbForTimestampCache({ cachedRows: [{ block_number: 100, timestamp: 200 }], onCacheReadBindCount: () => { if (++reads === 1 && mode !== "ok") throw error; } });
    const controller = new AbortController(), budget = createBudget(100), localCache = new Map<string, number>();
    const pending = resolveBlockTimestamps("https://rpc.invalid", [100], budget, { persistentCache: { db, chainId: "ethereum" }, localCache, signal: controller.signal, deadlineMs: Date.now() + (mode === "deadline" ? 500 : 20_000) });
    const success = mode === "ok" || mode === "recover";
    const checked = success ? pending : expect(pending).rejects.toThrow(mode === "deadline" ? "deadline exceeded" : error.message);
    await vi.advanceTimersByTimeAsync(mode === "deadline" ? 500 : 9_999);
    expect(reads).toBe(1);
    if (mode === "abort") controller.abort(error);
    await vi.runAllTimersAsync();
    if (success) expect([...await pending]).toEqual([[100, 200]]);
    else { await checked; expect(localCache.size).toBe(0); }
    expect([reads, budget.count]).toEqual([mode === "recover" ? 2 : 1, 0]);
  });

  it.each([["read", "D1 DB is overloaded. Too many resources consumed within a 10 second window"], ["write", "D1 DB is overloaded"]])("returns RPC timestamps when the cache %s stays overloaded", async (side, msg) => {
    vi.useFakeTimers();
    const fail = () => { throw new Error(msg); };
    const db = makeDbForTimestampCache(side === "read" ? { onCacheReadBindCount: fail } : { onCacheWrite: fail });
    fetchMock.mockResolvedValueOnce(jsonResp([{ id: 0, result: header(100, "0x12c") }]));
    const pending = resolveBlockTimestamps(url, [100], createBudget(1), { persistentCache: { db, chainId: "ethereum" } });
    await vi.runAllTimersAsync();
    expect([...await pending]).toEqual([[100, 300]]);
  });
});

const endpoint: RpcEndpoint = { url: "https://logs-test.dwellir.com", operator: "dwellir", keyed: true, position: "registry", stateHistory: "archive", logsHistory: "full", maxLogBlockSpan: 10_000 };
const dwellirLogs = (from: number, to: number, extra: Parameters<typeof fetchAlchemyLogs>[7] = { endpoint }) =>
  fetchAlchemyLogs(endpoint.url, "0xabc", [], from, to, createBudget(20), undefined, extra);

describe("Dwellir raw log transport", () => {
  beforeEach(() => { registerRpcAuth("dwellir", endpoint.url, { "X-Api-Key": "test-key" }); });

  it("clamps inclusive pages, holds frontiers on failures, enforces retention floor, and meters credits", async () => {
    const meter = vi.spyOn(rpcCredits, "recordDwellirCredits"), fetcher = vi.fn().mockImplementation(() => Promise.resolve(rpcRes([])));
    vi.stubGlobal("fetch", fetcher);
    expect(await dwellirLogs(1, 20_001)).toMatchObject({ complete: true, scannedToBlock: 20_001, calls: 3 });
    expect(fetcher.mock.calls.map((c) => JSON.parse(c[1].body).params[0])).toEqual([
      { address: "0xabc", topics: [], fromBlock: "0x1", toBlock: "0x2710" },
      { address: "0xabc", topics: [], fromBlock: "0x2711", toBlock: "0x4e20" },
      { address: "0xabc", topics: [], fromBlock: "0x4e21", toBlock: "0x4e21" },
    ]);
    expect([meter.mock.calls, new Headers(fetcher.mock.calls[0][1].headers).get("X-Api-Key")]).toEqual([[[1], [1], [1]], "test-key"]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(rpcRes([])).mockResolvedValueOnce(rpcErr(-32602, "invalid filter")));
    expect(await dwellirLogs(1, 20_000)).toMatchObject({ complete: false, scannedToBlock: 10_000 });
    for (const blockHash of [undefined, null, ""]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(rpcRes([])).mockResolvedValueOnce(rpcRes([{ address: "0xabc", topics: [], data: "0x", blockNumber: "0x2711", transactionHash: "0xa", transactionIndex: "0x0", logIndex: "0x0", removed: false, blockHash }])));
      expect(await dwellirLogs(1, 20_000)).toMatchObject({ complete: false, scannedToBlock: 10_000, logs: [], failureReason: "invalid-log-payload" });
    }
    const retained = { ...endpoint, logsHistory: { retainedBlocks: 100 } }, rf = vi.fn().mockResolvedValue(rpcRes([]));
    vi.stubGlobal("fetch", rf);
    expect(await dwellirLogs(899, 950, { endpoint: retained, headBlock: 1000 })).toMatchObject({ complete: false, scannedToBlock: 898, calls: 0 });
    expect(await dwellirLogs(900, 950, { endpoint: retained, headBlock: 1000 })).toMatchObject({ complete: false, scannedToBlock: 899, calls: 0, failureReason: "log-history-unavailable" });
    expect(rf).not.toHaveBeenCalled();
    expect(await dwellirLogs(901, 950, { endpoint: retained, headBlock: 1000 })).toMatchObject({ complete: true, scannedToBlock: 950 });
  });

  it.each([[-32005, "block range limit exceeded"], [-32000, "block range limit exceeded"],
    [-32005, "eth_getLogs range of 10001 blocks exceeds the 10000-block limit"]])("splits HTTP-200 %s range (%s)", async (code, msg) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(rpcErr(code, msg)).mockResolvedValueOnce(rpcRes([])).mockResolvedValueOnce(rpcRes([])));
    expect(await dwellirLogs(1, 100)).toMatchObject({ complete: true, scannedToBlock: 100, calls: 3 });
  });

  it.each([["429", () => new Response("Too Many Requests", { status: 429 })], ["503", () => rpcErr(-32000, "upstream unavailable", 503)],
    ["-32005 rate", () => rpcErr(-32005, "Rate limit exceeded")]])("fails over %s without splitting", async (_l, respond) => {
    const f = vi.fn(async () => respond());
    vi.stubGlobal("fetch", f);
    expect(await dwellirLogs(1, 100)).toMatchObject({ complete: false, scannedToBlock: 0, calls: 1, failureReason: "provider-error" });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("skips credit when observer denies and labels Dwellir diagnostics", async () => {
    const meter = vi.spyOn(rpcCredits, "recordDwellirCredits"), f = vi.fn().mockResolvedValue(rpcErr(-32602, "invalid filter"));
    vi.stubGlobal("fetch", f);
    await withRpcRequestObserver({ beforeRequest: () => false, onOutcome: vi.fn() }, () => dwellirLogs(1, 100));
    expect([f.mock.calls.length, meter.mock.calls.length]).toEqual([0, 0]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await dwellirLogs(1, 100);
    expect(meter.mock.calls).toEqual([[1]]);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({ event: "alchemy_json_rpc_error", provider: "dwellir", message: "Dwellir JSON-RPC returned an error" });
  });

  it("meters receipt batches and retries unexecuted members with cap, deadline, abort, and error checks", async () => {
    const meter = vi.spyOn(rpcCredits, "recordDwellirCredits");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("[]")));
    await fetchContexts(endpoint.url, ["0xa", "0xb"], createBudget(20));
    expect(meter).toHaveBeenCalledWith(4);
    meter.mockClear();
    const tx = { hash: "0xa", to: null, input: "0x" }, receipt = { transactionHash: "0xa", to: null, logs: [] };
    const f1 = vi.fn().mockResolvedValueOnce(batchNotExecuted(2, "batch not executed: member 1")).mockResolvedValueOnce(rpcRes(tx)).mockResolvedValueOnce(rpcRes(receipt));
    vi.stubGlobal("fetch", f1);
    const b1 = createBudget(20);
    expect([(await fetchContexts(endpoint.url, ["0xa"], b1)).get("0xa"), b1.count, meter.mock.calls]).toEqual([{ tx, receipt }, 3, [[2], [1], [1]]]);
    expect(f1.mock.calls.slice(1).every((c) => !Array.isArray(JSON.parse(c[1].body)))).toBe(true);
    const hashes = Array.from({ length: 6 }, (_, i) => `0x${i}`), f2 = vi.fn().mockResolvedValueOnce(batchNotExecuted(12)).mockImplementation(() => Promise.resolve(rpcRes(null)));
    vi.stubGlobal("fetch", f2);
    const b2 = createBudget(100);
    expect([[...(await fetchContexts(endpoint.url, hashes, b2)).values()], f2.mock.calls.length, b2.count]).toEqual([hashes.map(() => ({ tx: null, receipt: null })), 9, 9]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000), f3 = vi.fn().mockResolvedValueOnce(batchNotExecuted(2)).mockImplementation(() => { clock.mockReturnValue(2000); return Promise.resolve(rpcRes(tx)); });
    vi.stubGlobal("fetch", f3);
    expect([(await fetchContexts(endpoint.url, ["0xa"], createBudget(100), undefined, 30_000, 2000)).get("0xa")?.receipt, f3.mock.calls.length]).toEqual([null, 2]);
    clock.mockRestore();
    const ctl = new AbortController(), f4 = vi.fn().mockResolvedValueOnce(batchNotExecuted(2)).mockImplementation(() => { ctl.abort(); return Promise.resolve(rpcRes(null)); });
    vi.stubGlobal("fetch", f4);
    await expect(fetchContexts(endpoint.url, ["0xa"], createBudget(100), ctl.signal)).rejects.toThrow();
    expect(f4).toHaveBeenCalledTimes(2);
  });

  it("fails closed on an error without a message", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResp([{ id: 0, error: { code: -32000 } }]));
    vi.stubGlobal("fetch", fetcher);
    expect((await fetchContexts(endpoint.url, ["0xa"], createBudget(20))).get("0xa")).toEqual({ tx: null, receipt: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("retries unexecuted timestamp batch members rather than accepting error rows", async () => {
    const meter = vi.spyOn(rpcCredits, "recordDwellirCredits");
    const fetcher = vi.fn()
      .mockResolvedValueOnce(batchNotExecuted(1, "batch not executed: member 1 (eth_getLogs) violated the log range policy"))
      .mockResolvedValueOnce(jsonResp([{ id: 0, result: { number: "0xa", timestamp: "0x64", hash: `0x${"a".repeat(64)}` } }]));
    vi.stubGlobal("fetch", fetcher);
    expect((await resolveBlockTimestamps(endpoint.url, [10], createBudget(20))).get(10)).toBe(100);
    expect(meter.mock.calls).toEqual([[1], [1]]);
  });
});

describe("fetchAlchemyLogsMultiAddress", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => `0x${x.padStart(40, "0")}`);
  const mk = (address: string, n: number, i = 0) => ({ address, topics: [TRANSFER_TOPIC], data: "0x".padEnd(65, "0") + "1",
    blockNumber: `0x${n.toString(16)}`, transactionHash: `0x${(n * 10 + i).toString(16).padStart(64, "0")}`,
    transactionIndex: "0x0", blockHash: `0x${n.toString(16).padStart(64, "0")}`, logIndex: `0x${i}`, removed: false });
  const stub = (fn: (f: { address: string | string[]; fromBlock: string; toBlock: string }) => Response) =>
    vi.stubGlobal("fetch", vi.fn(async (_u, o: RequestInit) => fn(JSON.parse(String(o.body)).params[0])));
  const run = (addrs: string[], to = 20, extra?: Parameters<typeof fetchAlchemyLogsMultiAddress>[7]) =>
    fetchAlchemyLogsMultiAddress(url, addrs, [], 1, to, createBudget(10), undefined, extra);

  it("demuxes, rejects bad emitter, splits block-range vs result-size, and enforces maxLogResults", async () => {
    stub(() => rpcRes([mk(a, 10, 0), mk(b, 10, 1)]));
    const ok = await run([a, b, c]);
    expect([ok.complete, ok.calls, ok.resultsByAddress.get(a)?.logs.length, ok.resultsByAddress.get(c)?.logs.length]).toEqual([true, 1, 1, 0]);
    stub(() => rpcRes([mk(a, 10, 0), mk(d, 10, 1)]));
    expect(await run([a, b])).toMatchObject({ complete: false, failureReason: "invalid-raw-log" });
    const seen: unknown[] = [];
    stub((f) => (seen.push([f.address, Number(f.fromBlock), Number(f.toBlock)]), Number(f.toBlock) - Number(f.fromBlock) + 1 > 50 ? rpcErr(-32005, "block range limit exceeded") : rpcRes([])));
    expect([(await run([a, b, c, d], 100)).complete, seen]).toEqual([true, [[[a, b, c, d], 1, 100], [[a, b, c, d], 1, 50], [[a, b, c, d], 51, 100]]]);
    seen.length = 0;
    stub((f) => (seen.push(f.address), Array.isArray(f.address) && f.address.length > 2 ? rpcErr(-32005, "too many logs") : Array.isArray(f.address) && f.address.includes(c) ? rpcErr(-32000, "err", 503) : rpcRes([mk(a, 10, 0)])));
    const s = await run([a, b, c, d], 100);
    expect([seen, s.complete, s.resultsByAddress.get(a)?.complete, s.resultsByAddress.get(c)?.complete]).toEqual([[[a, b, c, d], [a, b], [c, d]], false, true, false]);
    const cap: RpcEndpoint = { ...endpoint, maxLogResults: 2 };
    stub((f) => Array.isArray(f.address) ? rpcRes([mk(a, 10, 0), mk(b, 10, 1)]) : rpcRes([mk(f.address, 10, 0)]));
    expect(await run([a, b], 20, { endpoint: cap })).toMatchObject({ complete: true, calls: 3 });
    stub(() => rpcRes([mk(a, 10, 0), mk(a, 10, 1)]));
    expect(await fetchAlchemyLogs(url, a, [], 10, 10, createBudget(10), undefined, { endpoint: cap })).toMatchObject({ complete: false, failureReason: "log-result-cap-exceeded" });
  });

  it.each([
    ["single-paged", "single", "paged", 5],
    ["single-split", "single", "split", 21],
    ["multi-paged", "multi", "paged", 5],
    ["multi-split", "multi", "split", 21],
  ] as const)("rejects out-of-range leaf page and keeps verified prefix (%s)", async (_l, path, mode, badBlock) => {
    const pagedEp: RpcEndpoint = { ...endpoint, maxLogBlockSpan: 10 };
    stub((f) => {
      const lo = Number(f.fromBlock), hi = Number(f.toBlock);
      if (mode === "split" && lo === 1 && hi === 20) return wideRangeResp();
      if (hi === 10) return rpcRes([mk(a, 5, 0)]);
      return rpcRes([mk(a, 15, 1), mk(a, badBlock, 2)]);
    });
    const extra = mode === "paged" ? { endpoint: pagedEp, respectEndpointLogSpan: true } : undefined;
    if (path === "single") {
      expect(await fetchAlchemyLogs(url, a, [], 1, 20, createBudget(10), undefined, extra))
        .toMatchObject({ complete: false, scannedToBlock: 10, failureReason: "invalid-raw-log", logs: [expect.objectContaining({ blockNumber: "0x5" })] });
    } else {
      const res = await run([a, b], 20, extra);
      expect(res).toMatchObject({ complete: false, failureReason: "invalid-raw-log" });
      expect(res.resultsByAddress.get(a)).toMatchObject({ complete: false, scannedToBlock: 10, failureReason: "invalid-raw-log", logs: [expect.objectContaining({ blockNumber: "0x5" })] });
      expect(res.resultsByAddress.get(b)).toMatchObject({ complete: false, scannedToBlock: 10, logs: [] });
    }
  });
});
