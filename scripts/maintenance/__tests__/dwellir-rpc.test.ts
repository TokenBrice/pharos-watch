import { readFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { main } from "../dwellir-rpc.mjs";
import { main as catalogAuditMain } from "../check-dwellir-catalog-drift";

// Never resolve provider credentials from the operator's main checkout during tests.
vi.mock("../../lib/env-local.ts", () => ({ readEnvKey: (name: string) => process.env[name]?.trim() }));
vi.mock("tsx/esm/api", () => ({ register: vi.fn() }));
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));
vi.mock("node:fs/promises", () => ({ readFile: vi.fn(async () => "") }));

const KEY = "test-header-only-key";
const HASH = `0x${"a".repeat(64)}`;
const ADDR = "0x1111111111111111111111111111111111111111";
const SOL_KEY = "11111111111111111111111111111111";
const SOL_BLOCK = { blockhash: "1".repeat(32), blockTime: 1700000000 };
const originalExitCode = process.exitCode;
let stdout: string[];
let fetchMock: Mock<(url: string | URL, init: RequestInit) => Promise<Response>>;

const jsonRes = (body: unknown, status?: number) => new Response(JSON.stringify(body), status ? { status } : undefined);
const rpcResponse = (id: number, result: unknown) => jsonRes({ jsonrpc: "2.0", id, result });
const rpcError = (id: number, code: number, message: string, status?: number) =>
  jsonRes({ jsonrpc: "2.0", id, error: { code, message } }, status);
const header = (number: string) => ({ number, hash: HASH, timestamp: "0x6553f100" });
const hederaBlock = (hash = HASH) => ({ number: 1000, hash, timestamp: { to: "1700000000.123456789" } });

async function invoke(extra: string[], chain = "ethereum", method = "eth_call", params = `[{"to":"${ADDR}","data":"0x18160ddd"}]`) {
  await main(["--chain", chain, "--method", method, "--params", params, ...extra]);
  return JSON.parse(stdout.join(""));
}

const transactionBlock = (identityField: string, hash: string, blockNumber: string | null, blockHash: string) =>
  ({ [identityField]: hash, blockNumber, blockHash });
const PIN = "1000";
const invokeAt = (block: string, method?: string, params?: string) => invoke(["--block", block], "ethereum", method, params);
const alchemyBlock = (params: string) => invoke(["--provider", "alchemy", "--block", PIN], "solana", "getBlock", params);
const hedera = (extra: string[] = ["--provider", "public", "--block", PIN], method?: string, params?: string) =>
  invoke(extra, "hedera", method, params);
const logsThrough = (toBlock: string) => invokeAt(toBlock, "eth_getLogs", JSON.stringify([{ fromBlock: PIN, toBlock }]));

beforeEach(() => {
  stdout = [];
  process.exitCode = undefined;
  vi.stubEnv("DWELLIR_API_KEY", KEY);
  vi.stubEnv("ALCHEMY_API_KEY", "alchemy-test-key");
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout.push(String(chunk)); return true; });
  fetchMock = vi.fn(async (_url: string | URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    return rpcResponse(body.id, body.method === "eth_getBlockByNumber" || body.method === "eth_getBlockByHash"
      ? header(body.method === "eth_getBlockByHash" ? "0x3e8" : body.params[0]) : "0x1");
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function onRpc(respond: (body: ReturnType<typeof JSON.parse>) => Promise<Response>): void {
  fetchMock.mockImplementation(async (_url: string | URL, init: RequestInit) => respond(JSON.parse(String(init.body))));
}

const requestedMethods = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).method);
const expectRpcError = (record: unknown, reason: string, details: object = {}) =>
  expect(record).toMatchObject({ state: "error", reason, result: null, ...details });

function mockCappedLogs(onOverCap: (start: bigint) => string, okResult: (fromBlock: string) => unknown[], code = -32602) {
  const ranges: string[][] = [];
  onRpc(async (body) => {
    if (body.method !== "eth_getLogs") return rpcResponse(body.id, header(body.params[0]));
    const { fromBlock, toBlock } = body.params[0];
    const [start, end] = [BigInt(fromBlock), BigInt(toBlock)];
    ranges.push([start.toString(), end.toString()]);
    if (end - start > 1n) return rpcError(body.id, code, onOverCap(start));
    return rpcResponse(body.id, okResult(fromBlock));
  });
  return ranges;
}

describe("pinned supplemental research RPC", () => {
  it.each([
    { name: "missing", extra: [] },
    { name: "latest", extra: ["--block", "latest"] },
    { name: "pending", extra: ["--block", "pending"] },
  ])("rejects an absent or symbolic state pin before fetching: $name", async ({ extra }) => {
    expectRpcError(await invoke(extra), "invalid-arguments", { block: null });
    expect(process.exitCode).toBe(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports output-write failure in stdout and exit status without publishing the result", async () => {
    const directory = mkdtempSync(join(tmpdir(), "dwellir-rpc-output-"));
    try {
      expectRpcError(await invoke(["--block", PIN, "--out", directory]), "output-write-failed", { error: { message: "Cannot write --out provenance file" } });
      expect(process.exitCode).toBe(1);
      expect(stdout.join("")).not.toContain(KEY);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("names the canonical key and .env.example when credentials are missing", async () => {
    vi.stubEnv("DWELLIR_API_KEY", "");
    const record = await invokeAt(PIN);
    expectRpcError(record, "missing-api-key");
    expect(record.error.message).toContain("DWELLIR_API_KEY");
    expect(record.error.message).toContain(".env.example");
    expect(process.exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses latest in state parameters rather than silently replacing it", async () => {
    expectRpcError(await invokeAt(PIN, "eth_call", `[{"to":"${ADDR}"},"latest"]`), "invalid-arguments");
    expect(requestedMethods()).not.toContain("eth_call");
  });

  it.each(["eth_call", "batch"])("preserves a pinned %s state override and labels simulation evidence", async (method) => {
    const params = [{ to: ADDR }, PIN, { [ADDR]: { balance: "0x25" } }];
    onRpc(async (body) => {
      if (Array.isArray(body)) {
        expect(body[0].params).toEqual([params[0], "0x3e8", params[2]]);
        return jsonRes(body.map((item) => ({ jsonrpc: "2.0", id: item.id, result: "0x25" })));
      }
      if (body.method === "eth_call") expect(body.params).toEqual([params[0], "0x3e8", params[2]]);
      return rpcResponse(body.id, body.method === "eth_call" ? "0x25" : header(body.params[0]));
    });
    const record = await invokeAt(PIN, method, JSON.stringify(method === "batch" ? [{ method: "eth_call", params }] : params));
    expect(record).toMatchObject({ state: "ok", simulation: true, block: { number: PIN } });
    if (method === "batch") expect(record.result[0]).toMatchObject({ result: "0x25", simulation: true });
    else expect(record.result).toBe("0x25");
  });

  it.each([
    [{}, "latest", {}], [{}, "1001", {}], [{}, PIN, []], [{}, PIN, null],
  ])("rejects unpinned or malformed overrides without an execution request: %j", async (...params) => {
    expectRpcError(await invokeAt(PIN, "eth_call", JSON.stringify(params)), "invalid-arguments");
    expect(requestedMethods()).not.toContain("eth_call");
  });

  it("withholds simulation results when a provider rejects state overrides", async () => {
    onRpc(async (body) => body.method === "eth_call" ? rpcError(body.id, -32602, "state override unsupported") : rpcResponse(body.id, header(body.params[0])));
    expectRpcError(await invokeAt(PIN, "eth_call", '[{},"1000",{}]'), "rpc-error", { simulation: true });
  });

  it("captures block provenance and scopes the secret to the header, including provider echoes", async () => {
    onRpc(async (body) => rpcResponse(body.id, body.method === "eth_call" ? { echo: KEY } : header(body.params[0])));
    const record = await invokeAt(PIN);
    expect(record).toMatchObject({
      chain: "ethereum", state: "ok", reason: null, endpoint: "https://api-ethereum-mainnet.n.dwellir.com",
      block: { number: PIN, hash: HASH, timestamp: "2023-11-14T22:13:20.000Z" }, result: { echo: "[REDACTED]" },
    });
    expect(record.params[1]).toBe("0x3e8");
    expect(record.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(stdout.join("")).not.toContain(KEY);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).not.toContain(KEY);
      expect(init.headers).toMatchObject({ "X-Api-Key": KEY });
      expect(init.redirect).toBe("error");
      expect(String(init.body)).not.toContain(KEY);
    }
  });

  it("resolves a hash pin to numeric state params with the recorded header hash", async () => {
    const record = await invokeAt(HASH);
    expect(record).toMatchObject({ state: "ok", requestedBlock: HASH, block: { number: PIN, hash: HASH } });
    expect(record.params[1]).toBe("0x3e8");
  });

  describe.each(["eth_getBlockByNumber", "eth_getBlockByHash"])("%s block-result admission", (method) => {
    it.each([PIN, HASH])("accepts matching standalone and batch headers at pin %s", async (block) => {
      const result = header("0x3e8");
      onRpc(async (body) => Array.isArray(body) ? jsonRes(body.map((item) => ({ jsonrpc: "2.0", id: item.id, result }))) : rpcResponse(body.id, result));
      expect(await invokeAt(block, method, "[]")).toMatchObject({ state: "ok", result });
      stdout = [];
      expect(await invokeAt(block, "batch", JSON.stringify([{ method, params: [] }]))).toMatchObject({ state: "ok", result: [{ method, result, state: "ok" }] });
      expect(process.exitCode).toBeUndefined();
    });

    describe.each(["standalone", "batch"])("%s", (mode) => {
      it.each([
        { name: "wrong number", result: header("0x3e9"), reason: "block-pin-mismatch" },
        { name: "wrong hash", result: { ...header("0x3e8"), hash: `0x${"c".repeat(64)}` }, reason: "block-changed" },
        { name: "wrong timestamp", result: { ...header("0x3e8"), timestamp: "0x6553f101" }, reason: "block-changed" },
        { name: "null header", result: null, reason: "missing-block-header" },
        { name: "malformed hash", result: { ...header("0x3e8"), hash: "0x1234" }, reason: "missing-block-header" },
        { name: "missing number", result: { hash: HASH, timestamp: "0x6553f100" }, reason: "invalid-block-header" },
        { name: "malformed timestamp", result: { ...header("0x3e8"), timestamp: "invalid" }, reason: "invalid-block-header" },
      ])("withholds the whole result for a $name", async ({ result, reason }) => {
        let headerReads = 0;
        onRpc(async (body) => Array.isArray(body)
          ? jsonRes(body.map((item) => ({ jsonrpc: "2.0", id: item.id, result: item.method === method ? result : "0x25" })))
          : rpcResponse(body.id, mode === "standalone" && ++headerReads === 2 ? result : header("0x3e8")));
        const record = await invokeAt(HASH, mode === "batch" ? "batch" : method,
          mode === "batch" ? JSON.stringify([{ method: "eth_getBalance", params: [ADDR] }, { method, params: [] }]) : "[]");
        expectRpcError(record, reason);
        expect(process.exitCode).toBe(1);
      });
    });
  });

  describe.each(["eth_getTransactionReceipt", "eth_getTransactionByHash"])("%s", (method) => {
    const transactionHash = `0x${"b".repeat(64)}`;
    const params = JSON.stringify([transactionHash]);
    const identityField = method === "eth_getTransactionReceipt" ? "transactionHash" : "hash";

    it.each([PIN, HASH])("accepts execution evidence matching the numeric and canonical hash pin %s", async (block) => {
      const result = transactionBlock(identityField, transactionHash, "0x3e8", HASH);
      onRpc(async (body) => {
        if (body.method === method) expect(body.params).toEqual([transactionHash]);
        return rpcResponse(body.id, body.method === method ? result : header("0x3e8"));
      });
      expect(await invokeAt(block, method, params)).toMatchObject({ state: "ok", reason: null, result, block: { number: PIN, hash: HASH } });
      expect(requestedMethods()).toEqual([block === HASH ? "eth_getBlockByHash" : "eth_getBlockByNumber", method, "eth_getBlockByNumber"]);
    });

    it.each([
      { block: PIN, blockNumber: "0x3e9", blockHash: HASH },
      { block: PIN, blockNumber: "0x3e8", blockHash: `0x${"c".repeat(64)}` },
      { block: HASH, blockNumber: "0x3e8", blockHash: `0x${"c".repeat(64)}` },
    ])("withholds execution evidence with a mismatched block: %j", async ({ block, blockNumber, blockHash }) => {
      onRpc(async (body) => rpcResponse(body.id, body.method === method ? { [identityField]: transactionHash, blockNumber, blockHash } : header("0x3e8")));
      expectRpcError(await invokeAt(block, method, params), "block-pin-mismatch");
      expect(process.exitCode).toBe(1);
    });

    it("withholds execution evidence if the canonical header changes after the read", async () => {
      let headerReads = 0;
      onRpc(async (body) => body.method === method
        ? rpcResponse(body.id, transactionBlock(identityField, transactionHash, "0x3e8", HASH))
        : rpcResponse(body.id, { ...header("0x3e8"), hash: ++headerReads === 1 ? HASH : `0x${"c".repeat(64)}` }));
      expectRpcError(await invokeAt(HASH, method, params), "block-changed");
      expect(process.exitCode).toBe(1);
    });

    it("records a null result as empty, never proof of absence", async () => {
      onRpc(async (body) => rpcResponse(body.id, body.method === method ? null : header("0x3e8")));
      expect(await invokeAt(PIN, method, params)).toMatchObject({ state: "empty", reason: "empty-result-not-proof-of-absence", result: null });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it.each([
      { name: "wrong", identity: `0x${"c".repeat(64)}` }, { name: "missing", identity: undefined },
      { name: "null", identity: null }, { name: "short", identity: "0x1234" },
      { name: "nonhex", identity: `0x${"g".repeat(64)}` }, { name: "nonstring", identity: 42 },
    ])("withholds a $name transaction identity even with the correct block and alternate field", async ({ identity }) => {
      onRpc(async (body) => rpcResponse(body.id, body.method === method
        ? { hash: transactionHash, transactionHash, [identityField]: identity, blockNumber: "0x3e8", blockHash: HASH }
        : header("0x3e8")));
      expectRpcError(await invokeAt(PIN, method, params), "transaction-pin-mismatch");
      expect(process.exitCode).toBe(1);
    });

    it.each([false, true])("compares transaction identity case-insensitively without rewriting it: uppercase request %s", async (uppercaseRequest) => {
      const requestHash = uppercaseRequest ? transactionHash.toUpperCase() : transactionHash;
      const identity = uppercaseRequest ? transactionHash : transactionHash.toUpperCase();
      onRpc(async (body) => rpcResponse(body.id, body.method === method ? transactionBlock(identityField, identity, "0x3e8", HASH) : header("0x3e8")));
      expect(await invokeAt(PIN, method, JSON.stringify([requestHash]))).toMatchObject({ state: "ok", reason: null, result: { [identityField]: identity } });
      expect(process.exitCode).toBeUndefined();
    });

    it.each([[], ["0x1234"], [`0x${"g".repeat(64)}`], [42], [transactionHash, transactionHash]])(
      "rejects malformed transaction hash parameters without requesting execution evidence: %j", async (...hashes) => {
        expectRpcError(await invokeAt(PIN, method, JSON.stringify(hashes)), "invalid-arguments");
        expect(process.exitCode).toBe(2);
        expect(requestedMethods()).not.toContain(method);
      },
    );

    it("requires --block before fetching", async () => {
      expectRpcError(await invoke([], "ethereum", method, params), "invalid-arguments");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects transaction reads inside a batch", async () => {
      expectRpcError(await invokeAt(PIN, "batch", JSON.stringify([{ method, params: [transactionHash] }])), "invalid-arguments");
      expect(fetchMock.mock.calls.every(([, init]) => !Array.isArray(JSON.parse(String(init.body))))).toBe(true);
    });
  });

  it.each([
    { chain: "ethereum", span: 10_000, provider: "dwellir" }, { chain: "monad", span: 10_000, provider: "dwellir" },
    { chain: "astar", span: 1_024, provider: "dwellir" }, { chain: "base", span: 10_000, provider: "dwellir" },
    { chain: "arc", span: 10_000, provider: "dwellir" }, { chain: "ethereum", span: 500, provider: "public" },
    { chain: "zksync", span: 500, provider: "dwellir" },
  ])("splits $provider $chain log ranges at its inclusive $span-block span", async ({ chain, span, provider }) => {
    onRpc(async (body) => rpcResponse(body.id, body.method === "eth_getLogs" ? [] : header(body.params[0])));
    const end = 1_000 + span;
    const record = await invoke(["--provider", provider, "--block", String(end)], chain, "eth_getLogs", JSON.stringify([{ fromBlock: PIN, toBlock: String(end) }]));
    const calls = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body))).filter((b) => b.method === "eth_getLogs");
    expect(calls.map((b) => b.params[0])).toEqual([
      { fromBlock: "0x3e8", toBlock: `0x${(end - 1).toString(16)}` },
      { fromBlock: `0x${end.toString(16)}`, toBlock: `0x${end.toString(16)}` },
    ]);
    expect(record).toMatchObject({ state: "empty", reason: "empty-result-not-proof-of-absence", result: [], range: { fromBlock: PIN, toBlock: String(end) } });
    expect(record.chunks).toHaveLength(2);
  });

  it("withholds completed chunks when any later log chunk fails", async () => {
    let logCalls = 0;
    onRpc(async (body) => {
      if (body.method !== "eth_getLogs") return rpcResponse(body.id, header(body.params[0]));
      return ++logCalls === 2 ? rpcError(body.id, -32005, `Rate limit exceeded ${KEY}`) : rpcResponse(body.id, [{ blockNumber: "0x3e8", blockHash: HASH, logIndex: "0x0" }]);
    });
    const record = await logsThrough("11000");
    expectRpcError(record, "rpc-error", { error: { rpcCode: -32005 } });
    expect(record.chunks).toHaveLength(1);
    expect(stdout.join("")).not.toContain(KEY);
    expect(process.exitCode).toBe(1);
  });

  it.each([["bsc", "api-bsc-mainnet-archive"], ["xlayer", "api-xlayer-mainnet"], ["elysium", "api-elysium-mainnet-archive"]])(
    "resolves %s archive", async (chain, host) => {
      expect((await invoke(["--block", PIN], chain)).endpoint).toBe(`https://${host}.n.dwellir.com`);
    });

  it("splits explicit -32005 range errors only on non-429 and guards callTracer pins", async () => {
    const ranges = mockCappedLogs(() => "eth_getLogs range of 10001 blocks exceeds the 10000-block limit", () => [], -32005);
    expect((await logsThrough("1003")).chunks[0].reason).toBe("range-cap");
    expect(ranges).toEqual([[PIN, "1003"], [PIN, "1001"], ["1002", "1003"]]);
    for (const [status, msg] of [[429, "eth_getLogs range of 10001 blocks exceeds the 10000-block limit"],
      [200, "upstream connection timed out fetching block range"], [200, "invalid block range"], [200, "pruned block range unavailable"]] as const) {
      stdout = []; fetchMock.mockClear();
      onRpc(async ({ id, method, params }) => method === "eth_getLogs" ? rpcError(id, -32000, msg, status) : rpcResponse(id, header(params[0])));
      expectRpcError(await logsThrough("1003"), "rpc-error");
      expect(requestedMethods().filter((m) => m === "eth_getLogs")).toHaveLength(1);
    }
    fetchMock.mockClear();
    for (const chain of ["monad", "arc", "tron"]) {
      stdout = [];
      expect((await invoke(["--block", PIN], chain, "debug_traceTransaction", `["${HASH}"]`)).state).toBe("unsupported");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    stdout = [];
    expectRpcError(await invokeAt(PIN, "debug_traceTransaction", JSON.stringify([HASH, { tracer: "callTracer", timeout: "1s" }])), "invalid-arguments");
    expect(requestedMethods()).not.toContain("debug_traceTransaction");
  });

  it.each(["ok", "wrong-block", "null-block", "reorg", "malformed-trace", "opcode-trace"])("pins callTracer (%s)", async mode => {
    const tracePayload = mode === "malformed-trace" ? {} : mode === "opcode-trace" ? { structLogs: [] } : { type: "CALL", from: ADDR };
    onRpc(async ({ id, method, params }) => {
      if (method === "eth_getTransactionReceipt") return rpcResponse(id, transactionBlock("transactionHash", HASH, mode === "wrong-block" ? "999" : mode === "null-block" ? null : PIN, HASH));
      if (method === "debug_traceTransaction") { expect(params).toEqual([HASH, { tracer: "callTracer" }]); return rpcResponse(id, tracePayload); }
      return rpcResponse(id, { ...header(params[0]), hash: mode === "reorg" && id > 1 ? HASH.replace("a", "b") : HASH });
    });
    const record = await invokeAt(PIN, "debug_traceTransaction", `["${HASH}"]`);
    if (mode === "ok") expect(record.result).toEqual(tracePayload);
    else expectRpcError(record, mode === "reorg" ? "block-changed" : mode.endsWith("trace") ? "invalid-trace-result" : "block-pin-mismatch");
    if (mode === "null-block") expect(process.exitCode).toBe(1);
    expect(requestedMethods().includes("debug_traceTransaction")).toBe(mode !== "wrong-block" && mode !== "null-block");
  });

  it("splits result-capped log chunks at the provider's suggested bound and preserves order", async () => {
    const ranges = mockCappedLogs((start) => `query exceeds max results 10000, retry with the range ${start}-${start}`, (fromBlock) => [{ blockNumber: fromBlock, blockHash: HASH }]);
    const record = await logsThrough("1003");
    expect(ranges).toEqual([[PIN, "1003"], [PIN, PIN], ["1001", "1003"], ["1001", "1001"], ["1002", "1003"]]);
    expect(record).toMatchObject({ state: "ok", reason: null });
    expect(record.result.map((log: { blockNumber: string }) => log.blockNumber)).toEqual(["0x3e8", "0x3e9", "0x3ea"]);
    expect(record.chunks.filter((chunk: { state: string }) => chunk.state === "split")).toHaveLength(2);
    expect(record.chunks[0].error.rpcMessage).toContain("retry with the range 1000-1000");
  });

  it.each([
    { name: "no suggested range", suffix: "" },
    { name: "out-of-range suggestion", suffix: ", retry with the range 1000-9999999" },
  ])("bisects capped log chunks with $name", async ({ suffix }) => {
    const ranges = mockCappedLogs(() => `query exceeds max results 10000${suffix}`, () => []);
    const record = await logsThrough("1003");
    expect(ranges).toEqual([[PIN, "1003"], [PIN, "1001"], ["1002", "1003"]]);
    expect(record).toMatchObject({ state: "empty", reason: "empty-result-not-proof-of-absence", result: [] });
  });

  it("withholds earlier split results when a single block exceeds the result cap", async () => {
    onRpc(async (body) => {
      if (body.method !== "eth_getLogs") return rpcResponse(body.id, header(body.params[0]));
      const { fromBlock, toBlock } = body.params[0];
      return fromBlock === "0x3e8" && toBlock === "0x3e8"
        ? rpcResponse(body.id, [{ blockNumber: fromBlock, blockHash: HASH }])
        : rpcError(body.id, -32602, `query exceeds max results 10000 ${KEY}`);
    });
    const record = await logsThrough("1001");
    expectRpcError(record, "result-cap", { error: { rpcCode: -32602, message: "query exceeds max results 10000 [REDACTED]", rpcMessage: "query exceeds max results 10000 [REDACTED]" } });
    expect(record.chunks.map((c: { state: string }) => c.state)).toEqual(["split", "ok", "error"]);
    expect(stdout.join("")).not.toContain(KEY);
    expect(process.exitCode).toBe(1);
  });

  it("withholds results when the pinned block changes during the read", async () => {
    let headers = 0;
    onRpc(async (body) => body.method === "eth_call" ? rpcResponse(body.id, "0x1")
      : rpcResponse(body.id, { ...header(body.params[0]), hash: ++headers === 1 ? HASH : `0x${"b".repeat(64)}` }));
    expectRpcError(await invokeAt(PIN), "block-changed");
  });

  it("matches batch responses by ID and records member-level empty states", async () => {
    onRpc(async (body) => !Array.isArray(body) ? rpcResponse(body.id, header(body.params[0]))
      : jsonRes(body.map((item, i) => ({ jsonrpc: "2.0", id: item.id, result: i === 0 ? "0x" : "0x1" })).reverse()));
    const record = await invokeAt(PIN, "batch", JSON.stringify([{ method: "eth_getCode", params: [ADDR] }, { method: "eth_getBalance", params: [ADDR] }]));
    expect(record.result.map((item: { result: unknown; state: string }) => [item.result, item.state])).toEqual([["0x", "empty"], ["0x1", "ok"]]);
  });

  it("rejects a batch exceeding 100 members", async () => {
    const params = JSON.stringify(Array.from({ length: 101 }, () => ({ method: "eth_getCode", params: [ADDR] })));
    expectRpcError(await invokeAt(PIN, "batch", params), "invalid-arguments");
  });

  it.each(["aptos", "movement"])("pins %s account reads by ledger version and records containing block provenance", async (chain) => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (String(url).includes("blocks/by_version/1000")) {
        return jsonRes({ block_height: "123", block_hash: HASH, block_timestamp: "1700000000000000", first_version: "990", last_version: "1010" });
      }
      expect(String(url)).toContain("ledger_version=1000");
      return jsonRes({ type: "0x1::fungible_asset::Metadata", data: { decimals: 6 } });
    });
    const record = await invoke(["--block", PIN], chain, "GET /accounts/0x1/resource/0x1::fungible_asset::Metadata", "{}");
    expect(record).toMatchObject({ state: "ok", ledgerVersion: PIN, block: { number: "123", hash: HASH, timestamp: "2023-11-14T22:13:20.000Z" } });
    expect(record.requestUrl).toContain("/v1/accounts/");
  });

  it("sends Starknet numeric block_id and captures its header", async () => {
    onRpc(async (body) => {
      expect(body.params.block_id).toEqual({ block_number: 1000 });
      return rpcResponse(body.id, body.method === "starknet_call" ? ["0x1"] : { block_number: 1000, block_hash: "0x123", timestamp: 1700000000 });
    });
    const record = await invoke(["--block", PIN], "starknet", "starknet_call", '{"request":{"contract_address":"0x1","entry_point_selector":"0x2","calldata":[]}}');
    expect(record).toMatchObject({ state: "ok", block: { number: PIN, hash: "0x123", timestamp: "2023-11-14T22:13:20.000Z" }, result: ["0x1"] });
  });

  it("refuses to fabricate TRON historical provenance without sending a read", async () => {
    expect(await invoke(["--block", PIN], "tron", "triggerconstantcontract", "{}")).toMatchObject({ state: "unsupported", reason: "unsupported-pinned-state", result: null, block: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("pins transaction-count reads for BSC nonce evidence", async () => {
    expect(await invoke(["--block", PIN], "bsc", "eth_getTransactionCount", `["${ADDR}"]`)).toMatchObject({ state: "ok", params: [ADDR, "0x3e8"], result: "0x1" });
  });

  it("returns unsupported for an unregistered network without sending a read", async () => {
    expect(await invoke(["--block", PIN], "not-a-network")).toMatchObject({ state: "unsupported", reason: "unsupported-chain-provider", result: null });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ["solana", "getAccountInfo", `["${SOL_KEY}",{"minContextSlot":1000}]`],
    ["solana", "getTokenSupply", `["${SOL_KEY}"]`],
    ["solana", "getProgramAccounts", `["${SOL_KEY}"]`],
  ])("refuses fabricated %s state provenance for %s before any fetch", async (chain, method, params) => {
    expect(await invoke(["--provider", "drpc", "--block", PIN], chain, method, params)).toMatchObject({ state: "unsupported", reason: "unsupported-pinned-state", block: null, result: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("records finalized Solana block provenance and full execution data", async () => {
    onRpc(async (body) => {
      expect(body.params[0]).toBe(1000);
      expect(body.params[1].commitment).toBe("finalized");
      return rpcResponse(body.id, { ...SOL_BLOCK, transactions: [] });
    });
    expect(await alchemyBlock('[1000,{"transactionDetails":"full","maxSupportedTransactionVersion":0}]')).toMatchObject({
      state: "ok", slot: PIN, block: { number: PIN, hash: SOL_BLOCK.blockhash, timestamp: "2023-11-14T22:13:20.000Z" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("preserves dRPC's HTTP-400 entitlement diagnosis on its documented Solana route", async () => {
    vi.stubEnv("DRPC_API_KEY", "drpc-secret");
    fetchMock.mockImplementation(async (url: string | URL, init: RequestInit) => {
      expect(String(url)).toBe("https://lb.drpc.live/solana");
      expect(init.headers).toMatchObject({ "Drpc-Key": "drpc-secret" });
      return rpcError(JSON.parse(String(init.body)).id, 35, "chain is not available on free plan drpc-secret", 400);
    });
    expectRpcError(await invoke(["--provider", "drpc", "--block", PIN], "solana", "getBlock", "[1000]"), "rpc-error", {
      block: null, endpoint: "https://lb.drpc.live/solana", error: { httpStatus: 400, rpcCode: 35, rpcMessage: "chain is not available on free plan [REDACTED]" },
    });
    expect(process.exitCode).toBe(1);
    expect(stdout.join("")).not.toContain("drpc-secret");
  });

  it.each([
    { jsonrpc: "2.0", id: 1, result: "0x1" },
    { jsonrpc: "2.0", id: 99, error: { code: 35, message: "wrong response" } },
  ])("never accepts a non-error or mismatched envelope on HTTP 400: %j", async (payload) => {
    fetchMock.mockResolvedValue(jsonRes(payload, 400));
    expectRpcError(await invokeAt(PIN), "http-error", { block: null, error: { httpStatus: 400 } });
  });

  it("withholds a Solana transaction from another slot", async () => {
    onRpc(async (body) => rpcResponse(body.id, body.method === "getTransaction" ? { slot: 999 } : SOL_BLOCK));
    expectRpcError(await invoke(["--provider", "alchemy", "--block", PIN], "solana", "getTransaction", '["signature"]'), "block-pin-mismatch");
  });

  it("retains Solana produced-slot range chunks, not an invented account census", async () => {
    onRpc(async (body) => rpcResponse(body.id, body.method === "getBlocks" ? [body.params[0], body.params[1]] : SOL_BLOCK));
    const record = await invoke(["--provider", "alchemy", "--block", "1001"], "solana", "getBlocks", "[500,1001]");
    expect(record).toMatchObject({ state: "ok", range: { fromSlot: "500", toSlot: "1001" }, result: [500, 999, 1000, 1001] });
    expect(record.chunks).toHaveLength(2);
  });

  it.each([
    ["sui_getCheckpoint", '["1000"]'],
    ["sui_getTransactionBlock", '["transaction-digest",{"showEffects":true}]'],
    ["suix_getBalance", '["0x1","0x2::sui::SUI"]'],
    ["sui_tryGetPastObject", '["0x1","1000"]'],
  ])("reports retired Dwellir Sui %s unsupported before any fetch", async (method, params) => {
    vi.stubEnv("DWELLIR_API_KEY", "");
    expect(await invoke(["--block", PIN], "sui", method, params)).toMatchObject({ state: "unsupported", reason: "unsupported-chain-provider", endpoint: null, block: null, result: null });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each(["public", "drpc"])("keeps missing Filecoin MsgMeta on %s unavailable without archive fallback", async (provider) => {
    onRpc(async (body) => rpcError(body.id, 1, "failed to create Ethereum block from Filecoin tipset: failed to load msgmeta: ipld: could not find"));
    expectRpcError(await invoke(["--provider", provider, "--block", "6429411"], "filecoin", "eth_getBlockByNumber", '["0x621ae3",false]'), "rpc-error", {
      block: null, error: { rpcCode: 1, rpcMessage: expect.stringContaining("failed to load msgmeta") },
    });
    expect(process.exitCode).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["corn", "https://maizenet-rpc.usecorn.com"], ["abstract", "https://api.mainnet.abs.xyz"],
    ["aurora", "https://mainnet.aurora.dev"], ["citrea", "https://rpc.mainnet.citrea.xyz"],
    ["soneium", "https://rpc.soneium.org"], ["mezo", "https://mezo-mainnet.boar.network"],
    ["redbelly", "https://governors.mainnet.redbelly.network"], ["flare", "https://flare-api.flare.network/ext/C/rpc"],
    ["exsat", "https://evm.exsat.network"], ["lisk", "https://rpc.api.lisk.com"], ["assetchain", "https://mainnet-rpc.assetchain.org"],
  ])("registers %s without keyed headers", async (chain, endpoint) => {
    expect(await invoke(["--provider", "public", "--block", "1711897"], chain)).toMatchObject({ state: "ok", endpoint, block: { number: "1711897" } });
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toBe(endpoint);
      for (const h of ["Authorization", "X-Api-Key", "Drpc-Key"]) expect(init.headers).not.toHaveProperty(h);
    }
  });

  it("leaves failed Corn transport unavailable rather than zero or unsupported", async () => {
    fetchMock.mockRejectedValue(new TypeError("DNS unavailable"));
    expectRpcError(await invoke(["--provider", "public", "--block", "1711897"], "corn"), "transport-error", { block: null, endpoint: "https://maizenet-rpc.usecorn.com" });
  });

  it.each([["bsc", "bnb-mainnet"], ["xlayer", "xlayer-mainnet"]])("uses Alchemy bearer auth for %s without recording key", async (chain, slug) => {
    vi.stubEnv("ALCHEMY_API_KEY", "alchemy-secret");
    expect(await invoke(["--provider", "alchemy", "--block", PIN], chain)).toMatchObject({ provider: "alchemy", endpoint: `https://${slug}.g.alchemy.com/v2/`, state: "ok" });
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).not.toContain("alchemy-secret");
      expect(init.headers).toMatchObject({ Authorization: "Bearer alchemy-secret" });
      expect(init.headers).not.toHaveProperty("X-Api-Key");
    }
    expect(stdout.join("")).not.toContain("alchemy-secret");
  });

  it("uses dRPC header auth on keyless URL and redacts echoes", async () => {
    vi.stubEnv("DRPC_API_KEY", "drpc-secret");
    onRpc(async (body) => rpcResponse(body.id, body.method === "eth_call" ? { echo: "drpc-secret" } : header(body.params[0])));
    expect(await invoke(["--provider", "drpc", "--block", PIN], "bsc")).toMatchObject({ provider: "drpc", endpoint: "https://lb.drpc.org/ogrpc?network=bsc", state: "ok", result: { echo: "[REDACTED]" } });
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).not.toContain("drpc-secret");
      expect(init.headers).toMatchObject({ "Drpc-Key": "drpc-secret" });
      expect(init.headers).not.toHaveProperty("X-Api-Key");
    }
    expect(stdout.join("")).not.toContain("drpc-secret");
  });

  it("pins Hedera mirror contract reads and validates hashes/errors", async () => {
    fetchMock.mockImplementation(async (url, init) => String(url).includes("/blocks/1000") ? jsonRes(hederaBlock()) : (
      expect(String(url)).toMatch(/\/contracts\/call$/), expect(JSON.parse(String(init.body))).toMatchObject({ block: "0x3e8", estimate: false }), jsonRes({ result: "0x1" })
    ));
    expect(await hedera()).toMatchObject({ state: "ok", consensusTimestamp: "1700000000.123456789", result: "0x1", block: { number: PIN, hash: HASH } });
    for (const len of [64, 96]) {
      stdout = [];
      const h = `0x${"A".repeat(len)}`;
      fetchMock.mockImplementation(async (url) => jsonRes(String(url).includes("/blocks/") ? hederaBlock(h) : { result: "0x1" }));
      expect(await hedera()).toMatchObject({ state: "ok", result: "0x1", block: { hash: h.toLowerCase() } });
    }
    for (const bad of [...[63, 65, 95, 97, 128].map((n) => `0x${"a".repeat(n)}`), `0x${"a".repeat(63)}g`]) {
      stdout = []; fetchMock.mockClear(); fetchMock.mockResolvedValue(jsonRes(hederaBlock(bad)));
      expectRpcError(await hedera(), "missing-block-header", { block: null });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    stdout = [];
    fetchMock.mockImplementation(async (url) => jsonRes(String(url).includes("/blocks/") ? hederaBlock() : { _status: { messages: [{ message: "historical state unavailable" }] } }));
    expectRpcError(await hedera(), "native-api-error");
  });

  it("scopes public Sui object state through Checkpoint.query, never current root state", async () => {
    onRpc(async (body) => {
      expect(body.variables.cp).toBe(1000);
      const checkpoint = { sequenceNumber: PIN, digest: "1".repeat(32), timestamp: "2023-11-14T22:13:20Z" };
      if (body.variables.address) {
        expect(body.query).toContain("query { object(address: $address)");
        return jsonRes({ data: { checkpoint: { ...checkpoint, query: { object: { address: "0x1", version: "99", digest: "2".repeat(32) } } } } });
      }
      return jsonRes({ data: { checkpoint } });
    });
    expect(await invoke(["--provider", "public", "--block", PIN], "sui", "sui_getObject", '["0x1"]')).toMatchObject({ state: "ok", checkpoint: PIN, result: { address: "0x1", version: "99" } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("withholds partial GraphQL data when the historical checkpoint is outside retention", async () => {
    fetchMock.mockResolvedValue(jsonRes({ data: { checkpoint: null }, errors: [{ message: "outside retention" }] }));
    expectRpcError(await invoke(["--provider", "public", "--block", PIN], "sui", "suix_getBalance", '["0x1","0x2::sui::SUI"]'), "graphql-error");
  });

  it.each([1000, 1001])("requires Alchemy account-archive context to equal the requested slot (returned %s)", async (contextSlot) => {
    onRpc(async (body) => {
      if (body.method === "getAccountInfo") {
        expect(body.params[1]).toMatchObject({ slot: 1000, commitment: "finalized" });
        return rpcResponse(body.id, { context: { slot: contextSlot }, value: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: ["AA==", "base64"] } });
      }
      return rpcResponse(body.id, SOL_BLOCK);
    });
    const record = await invoke(["--provider", "alchemy", "--block", PIN], "solana", "getAccountInfo", `["${SOL_KEY}",{"encoding":"base64"}]`);
    expect(record.state).toBe(contextSlot === 1000 ? "ok" : "error");
    expect(record.endpoint).toBe("https://solana-mainnet.g.alchemy.com/v2/");
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toBe(record.endpoint);
      expect(init.headers).toMatchObject({ Authorization: "Bearer alchemy-test-key" });
    }
    if (contextSlot !== 1000) expect(record).toMatchObject({ reason: "block-pin-mismatch", result: null });
  });

  it("rejects minContextSlot instead of treating it as an Alchemy archive pin", async () => {
    onRpc(async (body) => rpcResponse(body.id, SOL_BLOCK));
    expectRpcError(await invoke(["--provider", "alchemy", "--block", PIN], "solana", "getAccountInfo", `["${SOL_KEY}",{"minContextSlot":1000}]`), "invalid-arguments");
    expect(requestedMethods()).not.toContain("getAccountInfo");
  });

  it("explicitly reports unsupported for the retained Hedera bytecode read before fetching", async () => {
    expect(await hedera(["--provider", "public", "--block", "100919357"], "eth_getCode", '["0xf07781182b47e728b040f9e35321260e359ff9f7"]'))
      .toMatchObject({ state: "unsupported", reason: "unsupported-pinned-state", result: null, block: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("audits Dwellir catalog drift offline and reconciles Platform usage safely", async () => {
    const row = (slug: string, chain_id: number | null, fqdn = `api-${slug}-mainnet-archive.n.dwellir.com`) => ({ slug, chain_id, endpoints: [{ fqdn }] });
    vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify([
      row("aptos", 1, "api-aptos-mainnet.n.dwellir.com"), row("renamed", 143), row("renamed", 143), row("polkadot", null), row("fantom", 250),
    ]));
    await catalogAuditMain(["--catalog-file", "fixture.json", "--fail-on-drift"]);
    const drift = JSON.parse(stdout.join(""));
    expect(drift).toMatchObject({
      archiveUpgrades: [{ chainId: "monad" }], namingDrift: [{ chainId: "monad" }],
      newlySupported: [{ chainId: "polkadot" }, { chainId: "fantom" }],
      missingHosts: expect.arrayContaining(["api-monad-mainnet-full.n.dwellir.com"]),
    });
    expect(drift.missingHosts).not.toContain("api-aptos-mainnet.n.dwellir.com");
    expect(process.exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();

    stdout = [];
    vi.stubEnv("DWELLIR_TOKEN", "private-token");
    const u1 = { domain: "x-shortk.n.dwellir.com", method: "eth_call", api_key: "private-key", requests: 2, responses: 1 };
    const u2 = { domain: "example.n.dwellir.com", method: "eth_call", api_key: "shortk", requests: 2, responses: 1 };
    const replies = [{ total_requests: 4, total_responses: 2 }, [u1, u2], { fqdns: [], rpc_methods: [{ rpc_method: "private-token", count: 1 }] }];
    fetchMock.mockImplementation(async () => jsonRes(replies.shift()));
    await catalogAuditMain(["--mode", "reconcile-usage"]);
    const json = stdout.join("");
    expect(json).not.toContain("private-");
    expect(json).not.toContain("shortk");
    expect(JSON.parse(json).usage).toMatchObject([{ domain: "[redacted]", requests: 2 }, { domain: "example.n.dwellir.com", requests: 2 }]);

    // Full 10,000-row page without X-Analytics-Has-More fails closed.
    const fullReplies = [{ total_requests: 10000, total_responses: 10000 }, Array(10_000).fill(u2)];
    fetchMock.mockImplementation(async () => jsonRes(fullReplies.shift()));
    await expect(catalogAuditMain(["--mode", "reconcile-usage"])).rejects.toThrow("Dwellir usage unavailable");
  });
});
