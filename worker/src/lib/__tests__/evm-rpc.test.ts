import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChainRpcs, registerRpcAuth, type ChainRpcConfig, type RpcEndpoint } from "../chain-registry";
import { word, encodeBytes, encodeAggregate3Return } from "../../test-helpers/__shared/evm-multicall.test-support";
import { FetchRequestNotStartedError } from "../abort";

const fetchWithRetryMock = vi.fn();
const { recordDwellirCreditsMock } = vi.hoisted(() => ({ recordDwellirCreditsMock: vi.fn() }));

vi.mock("../fetch-retry", () => ({
  fetchJsonWithRetry: async (...args: unknown[]) => {
    const options = args[3] as { beforeRequest?: () => boolean; deadlineMs?: number } | undefined;
    if (options?.beforeRequest?.() === false) {
      throw new FetchRequestNotStartedError("admission-denied", 0);
    }
    const result = await fetchWithRetryMock(...args);
    if (result instanceof Response) {
      return { response: result, body: await result.clone().json() };
    }
    return result;
  },
  fetchTextWithRetry: async (...args: unknown[]) => {
    const options = args[3] as { beforeRequest?: () => boolean; deadlineMs?: number } | undefined;
    if (options?.beforeRequest?.() === false) {
      throw new FetchRequestNotStartedError("admission-denied", 0);
    }
    const result = await fetchWithRetryMock(...args);
    if (result instanceof Response) {
      return { response: result, body: await result.clone().text() };
    }
    return result;
  },
}));

vi.mock("../rpc-provider-budget", () => ({
  recordDwellirCredits: recordDwellirCreditsMock,
}));

const {
  MULTICALL3_ADDRESS,
  encodeMulticall3Aggregate3CallData,
  fetchEvmRpcBatch,
  usableCcipRpcEndpoints,
  fetchEvmRpcBatchDetailed,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmBlockHeader,
  fetchEvmBlockHeaderAtTag,
  fetchEtherscanProxyHex,
  fetchEtherscanProxyOutcome,
  fetchEtherscanUint256AtBlock,
  fetchEvmBlockNumber,
  fetchEvmBlockTimestamp,
  fetchEvmCallHexAtBlock,
  fetchEvmCodeAtBlock,
  fetchEvmCodeStatusAtBlock,
  fetchEvmStorageAtBlock,
  fetchEvmUint256AtBlock,
  fetchJsonRpcHexAtUrl,
  parseUint256Hex,
  resolveClosestBlockAtOrBeforeTimestamp,
} = await import("../evm-rpc");

function rpcResponse(body: unknown): Response {
  // Single-response fixtures must carry the same identity as the real request.
  if (body && typeof body === "object" && !Array.isArray(body) && !("id" in body)) body = { id: 1, ...body };
  return new Response(JSON.stringify(body), { status: 200 });
}

function blockResult(number: number, timestamp: string) {
  return { number: `0x${number.toString(16)}`, timestamp, hash: `0x${"a".repeat(64)}` };
}

const dwellirChainRpcs = () => buildChainRpcs("alchemy-key", undefined, { dwellirApiKey: "dwellir-key" });

describe("evm-rpc helpers", () => {
  function registryEndpoint(url: string, operator: "alchemy" | "public" = "public"): RpcEndpoint {
    return {
      url,
      operator,
      keyed: operator !== "public",
      position: "registry",
      stateHistory: "archive",
      logsHistory: "full",
    };
  }

  function dwellirEndpoint(url: string, stateHistory: RpcEndpoint["stateHistory"] = "archive"): RpcEndpoint {
    registerRpcAuth("dwellir", url, { "X-Api-Key": "dwellir-key" });
    return {
      url,
      operator: "dwellir",
      keyed: true,
      position: "supplemental",
      stateHistory,
      logsHistory: "full",
    };
  }

  function chainRpcsWith(chainId: string, endpoints: RpcEndpoint[]): Map<string, ChainRpcConfig> {
    return new Map([
      [chainId, { chainId, chainName: chainId, type: "evm", endpoints, explorerUrl: "https://explorer.example" }],
    ]);
  }

  function attemptedUrls(): string[] {
    return fetchWithRetryMock.mock.calls.map(([url]) => url as string);
  }

  function httpFailure(status: number): Response {
    return new Response(JSON.stringify({ error: "nope" }), { status });
  }

  afterEach(() => {
    fetchWithRetryMock.mockReset();
    recordDwellirCreditsMock.mockReset();
    vi.restoreAllMocks();
  });

  it.each(["https://rpc.hyperliquid.xyz/evm/", "https://rpc.hypurrscan.io/?test=1"])("excludes latest-only %s before pinned failover", async url => {
    const dwellir = dwellirEndpoint("https://hyper-test.dwellir.com");
    const history = "https://hyperliquid.drpc.org";
    const options = { chainRpcs: chainRpcsWith("hyperevm", [dwellir, registryEndpoint(url)]), extraRpcUrls: [url, history], maxRetries: 0 };
    fetchWithRetryMock.mockImplementation(async (rpcUrl, init) => {
      const request = JSON.parse(init.body);
      const rows = (Array.isArray(request) ? request : [request]).map(({ id, method }: { id: number; method: string }) => ({ id,
        ...(method === "eth_getBlockByNumber" ? { result: blockResult(100, "0x64") }
          : rpcUrl === dwellir.url ? { error: { code: -32000, message: "HeaderNotFound: unsupported block selector" } }
          : { result: rpcUrl === history ? "0x01" : "0xdead" }),
      }));
      return rpcResponse(Array.isArray(request) ? rows : rows[0]);
    });
    expect(await fetchEvmBlockHeader("hyperevm", 100, { extraRpcUrls: [url] })).toMatchObject({ number: 100 });
    fetchWithRetryMock.mockClear();
    for (const stateBlockHash of [undefined, `0x${"a".repeat(64)}` as `0x${string}`]) {
      expect(await fetchEvmCallHexAtBlock("hyperevm", "0xabc", "0x1234", 100, { ...options, stateBlockHash })).toBe("0x01");
      expect(await fetchEvmRpcBatch("hyperevm", [{ method: "eth_call", params: [{}, stateBlockHash ? { blockHash: stateBlockHash } : "0x64"] }], {
        ...options, chainRpcs: chainRpcsWith("hyperevm", [dwellir]),
      })).toEqual(["0x01"]);
    }
    expect(attemptedUrls()).not.toContain(url);
    expect(await fetchJsonRpcHexAtUrl(url, "eth_call", [{}, "0x64"])).toBeNull();
    expect(await fetchEvmCallHexAtBlock("hyperevm", "0xabc", "0x1234", "latest", { extraRpcUrls: [url] })).toBe("0xdead");
  });

  it.each([false, true])("fails over on null receipt evidence only when required=%s", async required => {
    const dwellir = dwellirEndpoint("https://receipt-dwellir.example");
    const fallback = registryEndpoint("https://receipt-alchemy.example", "alchemy");
    const chainRpcs = chainRpcsWith("ethereum", [fallback, dwellir]);
    const receipt = { transactionHash: `0x${"a".repeat(64)}`, blockNumber: "0x64", status: "0x1", logs: [] };
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse([{ id: 1, result: null }]))
      .mockResolvedValueOnce(rpcResponse([{ id: 1, result: receipt }]));
    expect(await fetchEvmRpcBatch("ethereum", [
      { method: "eth_getTransactionReceipt", params: [receipt.transactionHash] },
    ], { chainRpcs, requireNonNullResults: required })).toEqual([required ? receipt : null]);
    expect(attemptedUrls()).toEqual(required ? [dwellir.url, fallback.url] : [dwellir.url]);
  });

  it("keeps required receipt evidence unavailable when every endpoint returns null", async () => {
    const chainRpcs = chainRpcsWith("ethereum", [
      registryEndpoint("https://receipt-a.example"), registryEndpoint("https://receipt-b.example"),
    ]);
    fetchWithRetryMock.mockResolvedValue(rpcResponse([{ id: 1, result: null }]));
    expect(await fetchEvmRpcBatch("ethereum", [
      { method: "eth_getTransactionReceipt", params: [`0x${"a".repeat(64)}`] },
    ], { chainRpcs, requireNonNullResults: true })).toBeNull();
    expect(attemptedUrls()).toHaveLength(2);
  });

  it("reports admitted physical requests and batch sizes without URL paths or credentials", async () => {
    const chainRpcs = chainRpcsWith("ethereum", [registryEndpoint("https://rpc.example/private?secret=hidden")]);
    const onRpcRequest = vi.fn();
    chainRpcs.get("ethereum")!.onRpcRequest = onRpcRequest;
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: "0x64" }));
    expect(await fetchEvmBlockNumber("ethereum", { chainRpcs })).toBe(100);
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse([
      { id: 1, result: "0x6000" }, { id: 2, result: "0x6001" },
    ]));
    expect(await fetchEvmRpcBatch("ethereum", [
      { method: "eth_getCode", params: ["0xA", "latest"] },
      { method: "eth_getCode", params: ["0xB", "latest"] },
    ], { chainRpcs })).toEqual(["0x6000", "0x6001"]);
    expect(onRpcRequest.mock.calls.map(([request]) => request)).toEqual([
      { providerOrigin: "https://rpc.example", method: "eth_blockNumber", rpcCalls: 1, signal: undefined },
      { providerOrigin: "https://rpc.example", method: "batch", rpcCalls: 2, signal: undefined },
    ]);
    await fetchEvmBlockNumber("ethereum", { chainRpcs, beforeRequest: () => false });
    expect(onRpcRequest).toHaveBeenCalledTimes(2);
  });

  it.each(["ink", "berachain", "mantle", "ethereum", "base", "optimism", "arbitrum"])("routes CCIP hash-pinned state and historical logs through authenticated, metered Dwellir first on %s", async (chain) => {
    const chainRpcs = dwellirChainRpcs();
    const dwellir = chainRpcs.get(chain)!.endpoints.find(endpoint => endpoint.operator === "dwellir")!;
    const block = { blockHash: `0x${"a".repeat(64)}`, requireCanonical: true };
    const state = [
      { method: "eth_getCode", params: ["0xContract", block] },
      { method: "eth_call", params: [{ to: "0xContract", data: "0x12345678" }, block] },
    ];
    fetchWithRetryMock.mockImplementation(async (_url, init) => rpcResponse(
      JSON.parse(String(init.body)).map((request: { id: number; method: string }) => ({
        jsonrpc: "2.0", id: request.id, result: request.method === "eth_getLogs" ? [] : "0x6000",
      })),
    ));
    const options = { chainRpcs, maxRetries: 0 };
    expect(await fetchEvmRpcBatch(chain, state, options)).toEqual(["0x6000", "0x6000"]);
    expect(await fetchEvmRpcBatch(chain, [{ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x2710" }] }], options)).toEqual([[]]);
    expect(attemptedUrls()).toEqual([dwellir.url, dwellir.url]);
    expect(JSON.parse(String(fetchWithRetryMock.mock.calls[0]![1].body))).toEqual(state.map((request, i) => ({ jsonrpc: "2.0", id: i + 1, ...request })));
    for (const [, init] of fetchWithRetryMock.mock.calls) expect(init.headers).toMatchObject({ "X-Api-Key": "dwellir-key" });
    expect(recordDwellirCreditsMock.mock.calls).toEqual([[2], [1]]);
  });

  it.each([["latest", "alchemy"], [100, "dwellir"]] as const)("routes HyperEVM %s state via %s", async (block, operator) => {
    const chainRpcs = dwellirChainRpcs();
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: "0x2a" }));
    await fetchEvmCallHexAtBlock("hyperevm", "0xToken", "0x1234", block, { chainRpcs });
    expect(attemptedUrls()[0]).toBe(chainRpcs.get("hyperevm")!.endpoints.find(e => e.operator === operator)!.url);
  });

  it.each(["ink", "berachain"])("falls back from CCIP Dwellir to Alchemy then public on %s without exceeding endpoint log spans", async (chain) => {
    const dwellir = { ...dwellirEndpoint(`https://${chain}.ccip-dwellir.example`), maxLogBlockSpan: 10_000 };
    const alchemy = { ...registryEndpoint(`https://${chain}.ccip-alchemy.example`, "alchemy"), maxLogBlockSpan: 1_000 };
    const publicRpc = { ...registryEndpoint(`https://${chain}.ccip-public.example`), maxLogBlockSpan: 10_000 };
    const chainRpcs = chainRpcsWith(chain, [alchemy, publicRpc, dwellir]);
    const options = { chainRpcs, maxRetries: 0 };
    const logs = (toBlock: string) => [{ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock }] }];
    fetchWithRetryMock.mockResolvedValueOnce(httpFailure(503)).mockResolvedValueOnce(httpFailure(503))
      .mockResolvedValueOnce(rpcResponse([{ jsonrpc: "2.0", id: 1, result: [] }]));
    expect(await fetchEvmRpcBatch(chain, logs("0x3e8"), options)).toEqual([[]]);
    expect(attemptedUrls()).toEqual([dwellir.url, alchemy.url, publicRpc.url]);
    fetchWithRetryMock.mockClear();
    fetchWithRetryMock.mockResolvedValueOnce(httpFailure(503))
      .mockResolvedValueOnce(rpcResponse([{ jsonrpc: "2.0", id: 1, result: [] }]));
    expect(await fetchEvmRpcBatch(chain, logs("0x2710"), options)).toEqual([[]]);
    expect(attemptedUrls()).toEqual([dwellir.url, publicRpc.url]);
  });

  it.each([
    ["ink", "unadmitted"], ["ink", "disabled"], ["berachain", "unadmitted"],
    ["berachain", "disabled"], ["monad", "admitted"],
  ])("preserves CCIP primary requests with reviewed state fallbacks on %s when %s", async (chain, admission) => {
    const chainRpcs = buildChainRpcs("alchemy-key", undefined, admission === "unadmitted" ? undefined : {
      dwellirApiKey: "dwellir-key", dwellirRoutingDisabledChains: admission === "disabled" ? new Set([chain]) : undefined,
    });
    const requests = [
      [{ method: "eth_getCode", params: ["0xContract", { blockHash: `0x${"a".repeat(64)}`, requireCanonical: true }] }],
      [{ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x3e8" }] }],
    ];
    fetchWithRetryMock.mockResolvedValue(httpFailure(503));
    for (const calls of requests) await fetchEvmRpcBatch(chain, calls, { chainRpcs, excludeSupplementalRpc: true, maxRetries: 0 });
    const previous = fetchWithRetryMock.mock.calls.map(([url, init]) => [url, init.headers, init.body]);
    fetchWithRetryMock.mockClear();
    for (const calls of requests) await fetchEvmRpcBatch(chain, calls, { chainRpcs, maxRetries: 0 });
    // Ink's reviewed public routes add state fallback only, without Alchemy auth.
    const expected = previous.flatMap((request, index) => chain === "ink" && index === 0 ? [
      request,
      ...["https://rpc-gel.inkonchain.com", "https://rpc-qnd.inkonchain.com"].map(url => [
        url, { "Content-Type": "application/json" }, request[2],
      ]),
    ] : [request]);
    expect(fetchWithRetryMock.mock.calls.map(([url, init]) => [url, init.headers, init.body])).toEqual(expected);
    expect(previous.length).toBeGreaterThan(0);
    expect(recordDwellirCreditsMock).not.toHaveBeenCalled();
  });

  it("retains run-local Dwellir demotion for the CCIP archive profile", async () => {
    const dwellir = dwellirEndpoint("https://ink.ccip-demotion.example");
    const alchemy = registryEndpoint("https://ink.ccip-fallback.example", "alchemy");
    const chainRpcs = chainRpcsWith("ink", [alchemy, dwellir]);
    const calls = [{ method: "eth_getCode", params: ["0xContract", { blockHash: `0x${"a".repeat(64)}`, requireCanonical: true }] }];
    const logs = { kind: "logs" as const, fromBlock: 1, toBlock: 1 };
    expect(usableCcipRpcEndpoints("ink", chainRpcs, logs)).toEqual([dwellir, alchemy]);
    fetchWithRetryMock.mockRejectedValueOnce(new Error("network failure"))
      .mockResolvedValue(rpcResponse([{ jsonrpc: "2.0", id: 1, result: "0x6000" }]));
    for (let i = 0; i < 2; i++) expect(await fetchEvmRpcBatch("ink", calls, { chainRpcs, maxRetries: 0 })).toEqual(["0x6000"]);
    expect(attemptedUrls()).toEqual([dwellir.url, alchemy.url, alchemy.url]);
    expect(usableCcipRpcEndpoints("ink", chainRpcs, logs)).toEqual([alchemy]);
  });

  it.each(["bsc", "monad", "zksync"])("admits exact recent finalized state on %s but intersects mixed batch requirements", async chain => {
    const chainRpcs = dwellirChainRpcs();
    const header = { number: 100, hash: `0x${"a".repeat(64)}` as `0x${string}`, timestamp: Math.floor(Date.now() / 1000) - 10 };
    const recentStatePin = { chainId: chain, header, finalized: header, observedAtSec: header.timestamp + 1, maxAgeSec: 1800 };
    const selector = { blockHash: header.hash, requireCanonical: true };
    fetchWithRetryMock.mockImplementation(async (_url, init) => rpcResponse(
      JSON.parse(String(init.body)).map((request: { id: number }) => ({ id: request.id, result: "0x6000" })),
    ));
    const current = { method: "eth_getCode", params: ["0xContract", selector] };
    expect(await fetchEvmRpcBatch(chain, [current], { chainRpcs, recentStatePin })).toEqual(["0x6000"]);
    expect(attemptedUrls()[0]).toContain(".n.dwellir.com");
    fetchWithRetryMock.mockClear();
    await fetchEvmRpcBatch(chain, [current, { method: "eth_getCode", params: ["0xContract", "0x1"] }], { chainRpcs, recentStatePin });
    expect(attemptedUrls().every(url => !url.includes(".n.dwellir.com"))).toBe(true);
    fetchWithRetryMock.mockClear();
    await fetchEvmCallHexAtBlock(chain, "0xContract", "0x1234", header.number, {
      chainRpcs, recentStatePin: { ...recentStatePin, chainId: "wrong" }, stateBlockHash: header.hash,
    });
    expect(attemptedUrls()).toEqual([]);
  });

  it("rejects expired, nonfinalized and below-floor recent pins without physical requests", async () => {
    const chainRpcs = dwellirChainRpcs();
    const header = { number: 100, hash: `0x${"a".repeat(64)}` as `0x${string}`, timestamp: Math.floor(Date.now() / 1000) - 10 };
    const base = { chainId: "bsc", header, finalized: header, observedAtSec: header.timestamp + 1, maxAgeSec: 1800 };
    for (const pin of [
      { ...base, maxAgeSec: 1 }, { ...base, finalized: { ...header, number: 99 } },
      { ...base, retainedFromBlock: 101 }, { ...base, observedAtSec: header.timestamp - 1 },
    ]) {
      expect(await fetchEvmCodeAtBlock("bsc", "0xContract", 100, { chainRpcs, recentStatePin: pin, stateBlockHash: header.hash })).toBeNull();
    }
    expect(attemptedUrls()).toEqual([]);
    expect(recordDwellirCreditsMock).not.toHaveBeenCalled();
  });

  it("separates BSC historical logs from recent state and bounds Monad retained log pages", async () => {
    const chainRpcs = dwellirChainRpcs();
    expect(usableCcipRpcEndpoints("bsc", chainRpcs, { kind: "logs", fromBlock: 1, toBlock: 10 })[0]?.operator).toBe("dwellir");
    expect(usableCcipRpcEndpoints("monad", chainRpcs, { kind: "logs", fromBlock: 1, toBlock: 10, observedHeadBlock: 2_000_000 })[0]?.operator).toBe("alchemy");
    expect(usableCcipRpcEndpoints("monad", chainRpcs, { kind: "logs", fromBlock: 1_990_001, toBlock: 2_000_000, observedHeadBlock: 2_000_000 })[0]?.operator).toBe("dwellir");
    expect(usableCcipRpcEndpoints("monad", chainRpcs, { kind: "logs", fromBlock: 1_990_000, toBlock: 2_000_000, observedHeadBlock: 2_000_000 })[0]?.operator).not.toBe("dwellir");
    expect(usableCcipRpcEndpoints("zksync", chainRpcs, { kind: "logs", fromBlock: 1, toBlock: 10 }).some(endpoint => endpoint.operator === "dwellir")).toBe(false);
  });

  it("keeps historical headers independent of state and rejects unsupported finalized tags", async () => {
    const chainRpcs = dwellirChainRpcs();
    const header = { number: "0x1", timestamp: "0x64", hash: `0x${"a".repeat(64)}` };
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: header }));
    expect(await fetchEvmBlockHeader("bsc", 1, { chainRpcs })).toMatchObject({ number: 1 });
    expect(attemptedUrls()[0]).toContain("api-bsc-mainnet-full.n.dwellir.com");
    fetchWithRetryMock.mockClear();
    expect(await fetchEvmBlockHeader("immutable-zkevm", "finalized", { chainRpcs })).toBeNull();
    expect(await fetchEvmRpcBatch("immutable-zkevm", [
      { method: "eth_getCode", params: ["0xContract", "finalized"] },
    ], { chainRpcs })).toBeNull();
    expect(attemptedUrls()).toEqual([]);
    expect(await fetchEvmBlockHeader("immutable-zkevm", 1, { chainRpcs })).toMatchObject({ number: 1 });
    expect(attemptedUrls()[0]).toContain("api-immutable-zkevm-mainnet.n.dwellir.com");
  });

  it("meters one latest-header read through Dwellir without granting historical state capability", async () => {
    const chainRpcs = dwellirChainRpcs();
    const dwellir = chainRpcs.get("bsc")!.endpoints.find(endpoint => endpoint.operator === "dwellir")!;
    const onRpcRequest = vi.fn();
    chainRpcs.get("bsc")!.onRpcRequest = onRpcRequest;
    const hash = `0x${"a".repeat(64)}`;
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: { number: "0x64", timestamp: "0x64", hash } }));
    expect(await fetchEvmBlockHeaderAtTag("bsc", "latest", { chainRpcs })).toEqual({ number: 100, timestamp: 100, hash });
    expect(attemptedUrls()).toEqual([dwellir.url]);
    expect(JSON.parse(String(fetchWithRetryMock.mock.calls[0][1].body)).params).toEqual(["latest", false]);
    expect(recordDwellirCreditsMock.mock.calls).toEqual([[1]]);
    expect(onRpcRequest.mock.calls.map(([request]) => request)).toEqual([
      { providerOrigin: new URL(dwellir.url).origin, method: "eth_getBlockByNumber", rpcCalls: 1, signal: undefined },
    ]);
    fetchWithRetryMock.mockClear();
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: "0x6000" }));
    await fetchEvmCodeAtBlock("bsc", "0xContract", 100, { chainRpcs });
    expect(attemptedUrls().length).toBeGreaterThan(0);
    expect(attemptedUrls()).not.toContain(dwellir.url);
    expect(recordDwellirCreditsMock.mock.calls).toEqual([[1]]);
  });

  it("parses uint256 hex values safely", () => {
    expect(parseUint256Hex("0x64")).toBe(100n);
    expect(parseUint256Hex("0x")).toBeNull();
    expect(parseUint256Hex("not-hex")).toBeNull();
  });

  it.each(["0xgg", "0x1", `0x${"ff".repeat(33)}`, "0x"])(
    "fails over before selecting malformed uint output %s", async result => {
      fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result }))
        .mockResolvedValueOnce(rpcResponse({ result: `0x${word(42)}` }));
      expect(await fetchEvmUint256AtBlock(undefined, "0xToken", "0x18160ddd", "latest", {
        extraRpcUrls: ["https://primary.example", "https://secondary.example"],
      })).toBe(42n);
      expect(attemptedUrls()).toEqual(["https://primary.example", "https://secondary.example"]);
    },
  );

  it("keeps arbitrary-length valid byte returns in the raw API", async () => {
    const result = `0x${"ab".repeat(33)}`;
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result }));
    expect(await fetchEvmCallHexAtBlock(undefined, "0xToken", "0x1234", "latest", {
      extraRpcUrls: ["https://primary.example"],
    })).toBe(result);
  });

  it.each(["0xgg", "0x1", "0x", "not-hex"])("fails over malformed raw bytes %s", async result => {
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result }))
      .mockResolvedValueOnce(rpcResponse({ result: "0x123456" }));
    expect(await fetchEvmCallHexAtBlock(undefined, "0xToken", "0x1234", "latest", {
      extraRpcUrls: ["https://primary.example", "https://secondary.example"],
    })).toBe("0x123456");
  });


  it.each([undefined, 131072])("forwards only an explicit body ceiling to single and batch RPCs (%s)", async maxResponseBytes => {
    const options = { extraRpcUrls: ["https://rpc.example"], maxResponseBytes };
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: "0x64" }))
      .mockResolvedValueOnce(rpcResponse([{ jsonrpc: "2.0", id: 1, result: "0x64" }]));
    expect(await fetchEvmUint256AtBlock(undefined, "0xToken", "0x18160ddd", "latest", options)).toBe(100n);
    expect(await fetchEvmRpcBatch(undefined, [{ method: "eth_blockNumber", params: [] }], options)).toEqual(["0x64"]);
    for (const call of fetchWithRetryMock.mock.calls) {
      if (maxResponseBytes === undefined) expect(call[3]).not.toHaveProperty("maxResponseBytes");
      else expect(call[3].maxResponseBytes).toBe(maxResponseBytes);
    }
  });

  it("falls back to a later RPC URL when the first one fails", async () => {
    fetchWithRetryMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Not found" }), { status: 404 }))
      .mockResolvedValueOnce(rpcResponse({ result: "0xc8" }));

    const result = await fetchEvmUint256AtBlock(undefined, "0xToken", "0x18160ddd", "latest", {
      extraRpcUrls: ["https://rpc.primary", "https://rpc.fallback"],
    });

    expect(result).toBe(200n);
    expect(fetchWithRetryMock).toHaveBeenCalledTimes(2);
    expect(fetchWithRetryMock.mock.calls[0]?.[3]).toEqual(expect.objectContaining({ retryMode: "network-only" }));
  });

  it("starts batches at the preferred RPC and promotes the endpoint that passes admission", async () => {
    const primary = "https://primary.example", preferred = "https://preferred.example";
    const rpcAffinity = { url: preferred };
    const options = { extraRpcUrls: [primary, preferred], rpcAffinity, maxRetries: 0 };
    const calls = [{ method: "eth_blockNumber", params: [] }];
    fetchWithRetryMock
      .mockResolvedValueOnce(rpcResponse([{ id: 1, error: { code: -32001 } }]))
      .mockResolvedValueOnce(rpcResponse([{ id: 1, result: "0x64" }]))
      .mockResolvedValueOnce(rpcResponse([{ id: 1, result: "0x65" }]));

    expect(await fetchEvmRpcBatch(undefined, calls, options)).toEqual(["0x64"]);
    expect(rpcAffinity.url).toBe(primary);
    expect(await fetchEvmRpcBatch(undefined, calls, options)).toEqual(["0x65"]);
    expect(attemptedUrls()).toEqual([preferred, primary, primary]);
  });



  it.each(["single", "batch"] as const)("bounds %s fallback deadlines and request admission", async kind => {
    const request = (options: Parameters<typeof fetchEvmRpcBatch>[2]) => kind === "batch"
      ? fetchEvmRpcBatch(undefined, [{ method: "eth_blockNumber", params: [] }], options)
      : fetchEvmUint256AtBlock(undefined, "0xToken", "0x18160ddd", "latest", options);
    let nowMs = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const options = { extraRpcUrls: ["https://rpc.primary", "https://rpc.fallback"],
      timeoutMs: 10_000, deadlineMs: 2000, maxRetries: 0 };
    fetchWithRetryMock.mockImplementation(async () => { nowMs += kind === "batch" ? 600 : 400; return null; });
    await request(options);
    expect(fetchWithRetryMock.mock.calls.map(call => call[3])).toEqual([
      expect.objectContaining({ timeoutMs: 1000, retryMode: "network-only", deadlineMs: 2000 }),
      expect.objectContaining({ timeoutMs: kind === "batch" ? 400 : 600, retryMode: "network-only", deadlineMs: 2000 }),
    ]);
    fetchWithRetryMock.mockClear(); nowMs = 1000;
    fetchWithRetryMock.mockImplementation(async () => { nowMs = 3500; return null; });
    await request(options);
    expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);
    fetchWithRetryMock.mockClear(); nowMs = 1000;
    fetchWithRetryMock.mockResolvedValue(null);
    const beforeRequest = vi.fn((url: string) => url === "https://rpc.primary");
    await request({ ...options, beforeRequest });
    expect(beforeRequest.mock.calls).toEqual([["https://rpc.primary"], ["https://rpc.fallback"]]);
    expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);
  });

  it("encodes Multicall3 aggregate3 calldata", () => {
    expect(
      encodeMulticall3Aggregate3CallData([
        {
          label: "balance",
          target: "0x1111111111111111111111111111111111111111",
          callData: "0x12345678",
        },
      ]),
    ).toBe(
      "0x82ad56cb" +
        "0000000000000000000000000000000000000000000000000000000000000020" +
        "0000000000000000000000000000000000000000000000000000000000000001" +
        "0000000000000000000000000000000000000000000000000000000000000020" +
        "0000000000000000000000001111111111111111111111111111111111111111" +
        "0000000000000000000000000000000000000000000000000000000000000001" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000004" +
        "1234567800000000000000000000000000000000000000000000000000000000",
    );
  });

  it("returns JSON-RPC batch results in request order", async () => {
    const controller = new AbortController();
    fetchWithRetryMock.mockResolvedValueOnce(
      rpcResponse([
        { jsonrpc: "2.0", id: 2, result: "second" },
        { jsonrpc: "2.0", id: 1, result: "first" },
      ]),
    );
    const calls = [
      { method: "eth_blockNumber", params: [] },
      { method: "eth_getCode", params: ["0xToken", "safe"] },
    ];

    await expect(
      fetchEvmRpcBatch("gnosis", calls, {
        extraRpcUrls: ["https://rpc.example"],
        signal: controller.signal,
        timeoutMs: 1_234,
        maxRetries: 0,
      }),
    ).resolves.toEqual(["first", "second"]);

    expect(fetchWithRetryMock).toHaveBeenCalledWith(
      "https://rpc.example",
      expect.objectContaining({ method: "POST", signal: controller.signal }),
      0,
      expect.objectContaining({ timeoutMs: 1_234, retryMode: "network-only", beforeRequest: expect.any(Function) }),
    );
    const body = JSON.parse(String(fetchWithRetryMock.mock.calls[0]?.[1]?.body));
    expect(body).toEqual([
      { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] },
      { jsonrpc: "2.0", id: 2, method: "eth_getCode", params: ["0xToken", "safe"] },
    ]);
  });

  it("fails closed when JSON-RPC batch responses are malformed or error", async () => {
    fetchWithRetryMock
      .mockResolvedValueOnce(
        rpcResponse([null, { jsonrpc: "2.0", id: 2, result: "second" }]),
      )
      .mockResolvedValueOnce(
        rpcResponse([
          { jsonrpc: "2.0", id: 1, result: "first" },
          { jsonrpc: "2.0", id: 2, error: { code: -32_000, message: "failure" } },
        ]),
      )
      .mockRejectedValueOnce(new Error("RPC unavailable"));

    await expect(
      fetchEvmRpcBatch(
        "gnosis",
        [{ method: "eth_blockNumber", params: [] }, { method: "eth_chainId", params: [] }],
        {
          extraRpcUrls: [
            "https://rpc.malformed",
            "https://rpc.error-envelope",
            "https://rpc.unavailable",
          ],
          maxRetries: 0,
        },
      ),
    ).resolves.toBeNull();
    expect(fetchWithRetryMock.mock.calls.map(([url]) => url)).toEqual([
      "https://rpc.malformed", "https://rpc.error-envelope", "https://rpc.unavailable",
    ]);
  });

  it.each([false, true])("preserves per-call errors in detailed batches (noBatch=%s)", async noBatch => {
    const responses = [{ jsonrpc: "2.0", id: 1, result: "0x2a" },
      { jsonrpc: "2.0", id: 2, error: { code: 3, message: "execution reverted" } }];
    if (noBatch) for (const response of responses) fetchWithRetryMock.mockResolvedValueOnce(rpcResponse(response));
    else fetchWithRetryMock.mockResolvedValueOnce(rpcResponse([...responses].reverse()));
    const chainRpcs = chainRpcsWith("rootstock", [{ ...registryEndpoint("https://rpc.example"), noBatch }]);
    expect(await fetchEvmRpcBatchDetailed("rootstock", [
      { method: "eth_call", params: ["first"] }, { method: "eth_call", params: ["second"] },
    ], { chainRpcs, maxRetries: 0 })).toEqual({
      results: ["0x2a", undefined], errors: [{ index: 1, code: 3, message: "execution reverted" }],
    });
  });

  it.each([
    ["null entry", [null, { jsonrpc: "2.0", id: 2, result: "second" }]],
    ["duplicate identity", [{ jsonrpc: "2.0", id: 1, result: "first" }, { jsonrpc: "2.0", id: 1, result: "duplicate" }]],
    ["missing result", [{ jsonrpc: "2.0", id: 1, result: "first" }, { jsonrpc: "2.0", id: 2 }]],
  ])("rejects a detailed batch with %s", async (_label, payload) => {
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse(payload));
    await expect(fetchEvmRpcBatchDetailed(
      "rootstock",
      [{ method: "eth_call", params: ["first"] }, { method: "eth_call", params: ["second"] }],
      { extraRpcUrls: ["https://rpc.example"], maxRetries: 0 },
    )).resolves.toBeNull();
  });

  it("decodes Multicall3 aggregate3 partial failures from the canonical contract", async () => {
    const calls = [
      {
        label: "supply",
        target: "0x1111111111111111111111111111111111111111",
        callData: "0x18160ddd",
      },
      {
        label: "optional-paused",
        target: "0x2222222222222222222222222222222222222222",
        callData: "0x5c975abb",
        allowFailure: true,
      },
    ];
    const successReturnData = `0x${word(42)}`;
    fetchWithRetryMock.mockResolvedValue(
      rpcResponse({
        result: encodeAggregate3Return([
          { success: true, returnData: successReturnData },
          { success: false, returnData: "0x" },
        ]),
      }),
    );
    const controller = new AbortController();

    const result = await fetchEvmMulticall3Aggregate3AtBlock("ethereum", calls, "latest", {
      extraRpcUrls: ["https://rpc.example"],
      signal: controller.signal,
      timeoutMs: 1234,
    });

    expect(result).toEqual([
      { label: "supply", success: true, returnData: successReturnData },
      { label: "optional-paused", success: false, returnData: "0x" },
    ]);
    expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);
    expect(fetchWithRetryMock.mock.calls[0][0]).toBe("https://rpc.example");
    expect(fetchWithRetryMock.mock.calls[0][1]?.signal).toBe(controller.signal);
    expect(fetchWithRetryMock.mock.calls[0][3]).toEqual(expect.objectContaining({ timeoutMs: 1234, retryMode: "network-only", beforeRequest: expect.any(Function) }));

    const body = JSON.parse(fetchWithRetryMock.mock.calls[0][1]?.body) as {
      method: string;
      params: Array<{ to: string; data: string } | string>;
    };
    expect(body.method).toBe("eth_call");
    expect(body.params[0]).toMatchObject({
      to: MULTICALL3_ADDRESS,
      data: encodeMulticall3Aggregate3CallData(calls),
    });
    expect(body.params[1]).toBe("latest");
  });

  it.each([
    "0x", "0x1234",
    encodeAggregate3Return([]),
    `0x${word(32)}${word(1)}${word(32)}${word(2)}${word(64)}${encodeBytes("0x")}`,
  ])("fails over before selecting malformed Multicall output %s", async result => {
    const valid = encodeAggregate3Return([{ success: true, returnData: "0x123456" }]);
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result }))
      .mockResolvedValueOnce(rpcResponse({ result: valid }));
    expect(await fetchEvmMulticall3Aggregate3AtBlock(undefined, [{
      label: "probe", target: `0x${"1".repeat(40)}`, callData: "0x12345678",
    }], "latest", { extraRpcUrls: ["https://primary.example", "https://secondary.example"] }))
      .toEqual([{ label: "probe", success: true, returnData: "0x123456" }]);
    expect(attemptedUrls()).toEqual(["https://primary.example", "https://secondary.example"]);
  });

  it("chunks Multicall3 aggregate3 requests when a batch size is configured", async () => {
    const calls = ["first", "second", "third"].map((label, i) => ({
      label, target: `0x${String(i + 1).repeat(40)}`, callData: `0x${String(i + 1).repeat(8)}`,
    }));
    const returns = [1, 2, 3].map(value => ({ success: true, returnData: `0x${word(value)}` }));
    for (const chunk of [returns.slice(0, 2), returns.slice(2)]) {
      fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: encodeAggregate3Return(chunk) }));
    }

    const result = await fetchEvmMulticall3Aggregate3AtBlock("ethereum", calls, "latest", {
      extraRpcUrls: ["https://rpc.example"],
      multicallBatchSize: 2,
    });

    expect(result).toEqual(calls.map(({ label }, i) => ({ label, ...returns[i] })));
    expect(fetchWithRetryMock).toHaveBeenCalledTimes(2);

    const firstBody = JSON.parse(fetchWithRetryMock.mock.calls[0][1]?.body) as {
      params: Array<{ data: string } | string>;
    };
    const secondBody = JSON.parse(fetchWithRetryMock.mock.calls[1][1]?.body) as {
      params: Array<{ data: string } | string>;
    };
    expect(firstBody.params[0]).toMatchObject({
      data: encodeMulticall3Aggregate3CallData(calls.slice(0, 2)),
    });
    expect(secondBody.params[0]).toMatchObject({
      data: encodeMulticall3Aggregate3CallData(calls.slice(2)),
    });
  });

  it("preserves successful empty direct returns and the default allowed failure", async () => {
    const hash = `0x${"a".repeat(64)}` as `0x${string}`;
    fetchWithRetryMock
      .mockResolvedValueOnce(rpcResponse({ result: "0x" }))
      .mockResolvedValueOnce(rpcResponse({ result: "0x" }))
      .mockResolvedValueOnce(rpcResponse({ error: { code: 3, message: "execution reverted" } }))
      .mockResolvedValueOnce(rpcResponse({ result: { number: "0x10", timestamp: "0x64", hash } }));

    expect(await fetchEvmMulticall3Aggregate3AtBlock("ethereum", [
      { label: "empty-success", target: "0x1111111111111111111111111111111111111111",
        callData: "0x11111111", allowFailure: false },
      { label: "optional-revert", target: "0x1111111111111111111111111111111111111111",
        callData: "0x22222222" },
    ], 16, {
      extraRpcUrls: ["https://rpc.example"], multicallFallbackBlockHash: hash,
    })).toEqual([
      { label: "empty-success", success: true, returnData: "0x" },
      { label: "optional-revert", success: false, returnData: "0x" },
    ]);
  });
  it.each(["rate-limit", "http-rate-limit", "http", "missing-state", "transport", "budget", "execution-budget"])(
    "does not turn optional direct %s unavailability into interface absence", async failure => {
      const hash = `0x${"a".repeat(64)}` as `0x${string}`;
      fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: "0x" }));
      if (failure === "transport") fetchWithRetryMock.mockResolvedValue(null);
      else if (failure === "http" || failure === "http-rate-limit") {
        fetchWithRetryMock.mockResolvedValue(httpFailure(failure === "http" ? 503 : 429));
      }
      else fetchWithRetryMock.mockResolvedValue(rpcResponse({ error: {
        code: failure === "rate-limit" ? -32005 : -32000,
        message: failure === "rate-limit" ? "rate limit exceeded" :
          failure === "execution-budget" ? "out of gas" : "missing trie node",
      } }));
      let admitted = 0;
      const beforeRequest = vi.fn(() => failure !== "budget" || admitted++ === 0);
      expect(await fetchEvmMulticall3Aggregate3AtBlock("ethereum", [{
        label: "optional", target: `0x${"1".repeat(40)}`, callData: "0x12345678",
      }], 16, {
        extraRpcUrls: ["https://primary.example", "https://secondary.example"],
        multicallFallbackBlockHash: hash, beforeRequest, maxRetries: 0,
        stopOnExecutionBudgetError: failure === "execution-budget",
      })).toBeNull();
      expect(fetchWithRetryMock.mock.calls.every(([, init]) =>
        JSON.parse(String(init.body)).method !== "eth_getBlockByNumber")).toBe(true);
      expect(fetchWithRetryMock).toHaveBeenCalledTimes(
        failure === "budget" ? 1 : failure === "execution-budget" ? 2 : 3,
      );
    },
  );

  it.each([
    { code: -32000, message: "out of gas", stops: true },
    { code: -32003, message: "out of gas: gas required exceeds: 30000000", stops: true },
    { code: -32005, message: "out of gas", stops: false },
  ])("stops aggregate failover on deterministic OOG $code only when it is an execution budget error", async ({ code, message, stops }) => {
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ error: { code, message } }));
    expect(await fetchEvmMulticall3Aggregate3AtBlock("ethereum", [
      { label: "first", target: `0x${"1".repeat(40)}`, callData: "0x12345678" },
      { label: "second", target: `0x${"1".repeat(40)}`, callData: "0x12345678" },
    ], 16, {
      extraRpcUrls: ["https://primary.example", "https://secondary.example"],
      maxRetries: 0, stopOnExecutionBudgetError: true,
    })).toBeNull();
    expect(attemptedUrls()).toEqual(stops
      ? ["https://primary.example"]
      : ["https://primary.example", "https://secondary.example"]);
  });

  it.each([true, false])("only permits an observed direct revert when allowFailure is %s", async allowFailure => {
    const hash = `0x${"a".repeat(64)}` as `0x${string}`;
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: "0x" }))
      .mockResolvedValueOnce(rpcResponse({ error: { code: 3, message: "execution reverted" } }))
      .mockResolvedValueOnce(rpcResponse({ result: blockResult(16, "0x64") }));
    expect(await fetchEvmMulticall3Aggregate3AtBlock("ethereum", [{
      label: "optional", target: `0x${"1".repeat(40)}`, callData: "0x12345678", allowFailure,
    }], 16, {
      extraRpcUrls: ["https://primary.example", "https://secondary.example"], multicallFallbackBlockHash: hash,
    })).toEqual(allowFailure ? [{ label: "optional", success: false, returnData: "0x" }] : null);
    expect(attemptedUrls()).toEqual(Array(allowFailure ? 3 : 2).fill("https://primary.example"));
  });

  it("rejects another RPC fork when the primary lacks fallback call state", async () => {
    const hash = `0x${"a".repeat(64)}` as `0x${string}`;
    fetchWithRetryMock.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === "eth_getCode") return rpcResponse({ result: "0x" });
      if (body.method === "eth_getBlockByNumber") return rpcResponse({ result: { number: "0x10", timestamp: "0x64", hash } });
      if (String(url).includes("primary") || body.params[1]?.blockHash === hash) return rpcResponse({ error: { code: -32000, message: "canonical snapshot unavailable" } });
      return rpcResponse({ result: `0x${"f".repeat(64)}` });
    });
    expect(await fetchEvmMulticall3Aggregate3AtBlock("ethereum", [{
      label: "supply", target: `0x${"1".repeat(40)}`, callData: "0x18160ddd", allowFailure: false,
    }], 16, { extraRpcUrls: ["https://primary.example", "https://secondary.example"], multicallFallbackBlockHash: hash })).toBeNull();
  });
  it.each(["code", "storage"])("rejects unbound %s from a fallback fork", async kind => {
    const hash = `0x${"a".repeat(64)}` as `0x${string}`;
    fetchWithRetryMock.mockImplementation(async (url, init) => {
      const request = JSON.parse(String(init?.body)), block = request.params.at(-1);
      return String(url).includes("primary") || block?.blockHash === hash
        ? rpcResponse({ error: { code: -32000, message: "snapshot unavailable" } })
        : rpcResponse({ result: `0x${"f".repeat(64)}` });
    });
    const options = { extraRpcUrls: ["https://primary.example", "https://secondary.example"], stateBlockHash: hash };
    const address = `0x${"1".repeat(40)}`;
    expect(await (kind === "code" ? fetchEvmCodeAtBlock("ethereum", address, 16, options) :
      fetchEvmStorageAtBlock("ethereum", address, `0x${"0".repeat(64)}`, 16, options))).toBeNull();
  });




  it("normalizes gas as a JSON-RPC quantity before sending eth_call", async () => {
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: "0x2a" }));

    await fetchEvmCallHexAtBlock(undefined, "0xToken", "0x1234", "latest", {
      extraRpcUrls: ["https://rpc.example"],
      gas: "0x0F4240",
    });

    const body = JSON.parse(fetchWithRetryMock.mock.calls[0][1]?.body) as {
      params: Array<{ gas?: string }>;
    };
    expect(body.params[0]?.gas).toBe("0xF4240");
  });

  it.each([
    ["invalid bytes", { result: "not-hex" }, false, 1],
    ["RPC errors", { error: { code: -32000, message: "nope" } }, false, 2],
    ["transport throws", null, true, 1],
    ["null uint", { result: null }, true, 1],
  ] as const)("logs exhausted %s without admitting data", async (label, payload, uint, count) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    if (label === "transport throws") fetchWithRetryMock.mockRejectedValue(new Error("network error"));
    else fetchWithRetryMock.mockResolvedValue(rpcResponse(payload));
    const options = { extraRpcUrls: ["https://rpc.a", "https://rpc.b"].slice(0, count) };
    expect(await (uint ? fetchEvmUint256AtBlock(undefined, "0xToken", "0x18160ddd", "latest", options)
      : fetchEvmCallHexAtBlock(undefined, "0xToken", "0x1234", "latest", options))).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`[evm-rpc] eth_call failed across ${count} RPCs`));
    if (label === "null uint") expect(warn).toHaveBeenCalledWith(expect.stringContaining("null result"));
  });

  it.each([
    ["0x", { status: "absent" }], [null, { status: "unavailable" }], ["0x6000", { status: "available", code: "0x6000" }],
  ] as const)("distinguishes code status for %s and projects the code-only API", async (result, expected) => {
    fetchWithRetryMock.mockImplementation(async () => result === null ? null : rpcResponse({ result }));
    const options = { extraRpcUrls: ["https://rpc.example"] };
    expect(await fetchEvmCodeStatusAtBlock(undefined, "0xPool", "latest", options)).toEqual(expected);
    expect(await fetchEvmCodeAtBlock(undefined, "0xPool", "latest", options)).toBe(result === "0x6000" ? result : null);
  });

  it("reads contract storage at a block and rejects empty storage results", async () => {
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: `0x${word(7)}` }));

    await expect(
      fetchEvmStorageAtBlock(undefined, "0xContract", "0x0", 1_234, {
        extraRpcUrls: ["https://rpc.example"],
      }),
    ).resolves.toBe(`0x${word(7)}`);

    const body = JSON.parse(String(fetchWithRetryMock.mock.calls[0]?.[1]?.body)) as {
      method: string;
      params: unknown[];
    };
    expect(body.method).toBe("eth_getStorageAt");
    expect(body.params).toEqual(["0xContract", "0x0", "0x4d2"]);

    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: "0x" }));
    await expect(
      fetchEvmStorageAtBlock(undefined, "0xContract", "0x0", "latest", {
        extraRpcUrls: ["https://rpc.example"],
      }),
    ).resolves.toBeNull();
  });

  it("reads a raw JSON-RPC hex result from a specific URL", async () => {
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: "0xdeadbeef" }));

    await expect(
      fetchJsonRpcHexAtUrl("https://rpc.example", "eth_chainId", []),
    ).resolves.toBe("0xdeadbeef");
    expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);

    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: "0x" }));
    await expect(
      fetchJsonRpcHexAtUrl("https://rpc.example", "eth_chainId", []),
    ).resolves.toBeNull();
  });

  it.each([undefined, "1", 2, 1.5])("rejects an unmatched single response identity %s before admitting data", async id => {
    fetchWithRetryMock.mockResolvedValueOnce(new Response(JSON.stringify({ id, result: "0x10" })));
    expect(await fetchJsonRpcHexAtUrl("https://rpc.example", "eth_chainId", [])).toBeNull();
    expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);
  });



  it("withholds the timestamp when every provider returns an unusable block", async () => {
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: {} }));
    await expect(fetchEvmBlockTimestamp("fantom", 16, {
      extraRpcUrls: ["https://primary.example", "https://fallback.example"],
    })).resolves.toBeNull();
    expect(fetchWithRetryMock).toHaveBeenCalledTimes(2);
  });

  const header = { ...blockResult(16, "0x64"), hash: `0x${"A".repeat(64)}` };
  const admittedHeader = { number: 16, timestamp: 100, hash: `0x${"a".repeat(64)}` };
  it.each([
    null, {}, { ...header, number: "0x11" }, { ...header, number: undefined },
    { ...header, number: "not-hex" }, { ...header, hash: undefined },
    { ...header, hash: "0x1234" }, { ...header, hash: 123 },
    { ...header, hash: `0x${"g".repeat(64)}` },
    { ...header, timestamp: undefined }, { ...header, timestamp: "invalid" },
    { ...header, timestamp: "0x0" }, { ...header, timestamp: 100 },
    { ...header, timestamp: "0x20000000000000" },
  ])("rejects the entire invalid header before fallback and withholds exhausted evidence: %j", async result => {
    const options = { extraRpcUrls: ["https://primary.example", "https://fallback.example"], maxRetries: 0 };
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result })).mockResolvedValueOnce(rpcResponse({ result: header }));
    expect(await fetchEvmBlockHeader("rootstock", 16, options)).toEqual(admittedHeader);
    expect(attemptedUrls()).toEqual(options.extraRpcUrls);
    fetchWithRetryMock.mockReset().mockResolvedValueOnce(rpcResponse({ result })).mockResolvedValueOnce(rpcResponse({ result: header }));
    expect(await fetchEvmBlockTimestamp("rootstock", 16, options)).toBe(100);
    expect(attemptedUrls()).toEqual(options.extraRpcUrls);
    for (const [, init] of fetchWithRetryMock.mock.calls) {
      expect(JSON.parse(init.body).params).toEqual(["0x10", false]);
    }
    fetchWithRetryMock.mockReset().mockResolvedValue(rpcResponse({ result }));
    expect(await fetchEvmBlockHeader("rootstock", 16, options)).toBeNull();
    expect(attemptedUrls()).toEqual(options.extraRpcUrls);
  });

  it.each(["minTimestampSec", "minBlockNumber"] as const)("requires finalized %s coverage across providers", async guard => {
    const lagging = guard === "minTimestampSec" ? { ...header, timestamp: "0x63" } : header;
    const fresh = { ...blockResult(17, "0x64"), hash: `0x${"b".repeat(64)}` };
    const options = { extraRpcUrls: ["https://primary.example", "https://fallback.example"],
      [guard]: guard === "minTimestampSec" ? 100 : 17 };
    for (const covers of [true, false]) {
      fetchWithRetryMock.mockReset().mockResolvedValueOnce(rpcResponse({ result: lagging }))
        .mockResolvedValueOnce(rpcResponse({ result: covers ? fresh : lagging }));
      expect(await fetchEvmBlockHeader("rootstock", "finalized", options))
        .toEqual(covers ? { number: 17, timestamp: 100, hash: fresh.hash } : null);
      expect(attemptedUrls()).toEqual(options.extraRpcUrls);
      for (const [, init] of fetchWithRetryMock.mock.calls) {
        expect(JSON.parse(init.body).params).toEqual(["finalized", false]);
      }
    }
  });

  it.each(["0x20000000000000", "not-hex"])("rejects an unsafe or malformed numbered finalized header: %s", async number => {
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: { ...header, number } }));
    expect(await fetchEvmBlockHeader("rootstock", "finalized", { extraRpcUrls: ["https://primary.example"] })).toBeNull();
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid requested block numbers without issuing a header request: %s",
    async (number) => {
      await expect(fetchEvmBlockHeader("rootstock", number, {
        extraRpcUrls: ["https://primary.example"],
      })).resolves.toBeNull();
      expect(fetchWithRetryMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["latest", 16, "0x64", "c"], ["finalized", 16, "0x64", "c"], ["safe", 32, "0x80", "D"],
  ] as const)("resolves a canonical header at the requested %s tag", async (tag, number, timestamp, hash) => {
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: { ...blockResult(number, timestamp), hash: `0x${hash.repeat(64)}` } }));
    expect(await fetchEvmBlockHeaderAtTag("ethereum", tag, { extraRpcUrls: ["https://rpc.example"] }))
      .toEqual({ number, timestamp: tag === "safe" ? 128 : 100, hash: `0x${hash.toLowerCase().repeat(64)}` });
    expect(JSON.parse(fetchWithRetryMock.mock.calls[0]![1].body).params).toEqual([tag, false]);
  });

  it("returns null when the safe block header request errors", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchWithRetryMock.mockRejectedValueOnce(new Error("RPC unavailable"));
    expect(await fetchEvmBlockHeaderAtTag("gnosis", "safe", { extraRpcUrls: ["https://rpc.example"], maxRetries: 0 })).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[evm-rpc] eth_getBlockByNumber failed across 1 RPCs"));
  });

  it.each([
    ["resolves the closest block at or before a target timestamp", 900, [[100, 1000], [90, 900]], [[95, "0x3b6"], [92, "0x398"], [91, "0x38e"]], 90],
    ["interpolates between known anchors before the exact search", 975, [[10, 100], [100, 1000]], [[97, "0x3ca"], [98, "0x3d6"]], 97],
  ] as const)("%s", async (_, target, anchors, probes, block) => {
    for (const [n, t] of probes) fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: blockResult(n, t) }));
    expect(await resolveClosestBlockAtOrBeforeTimestamp("ethereum", target, {
      latestBlockNumber: 100, blockTimestampByNumber: new Map(anchors),
    }, { extraRpcUrls: ["https://rpc.example"] })).toBe(block);
  });

  it("brackets a near-tip scoring clock without probing pruned deep history", async () => {
    fetchWithRetryMock
      .mockResolvedValueOnce(rpcResponse({ result: blockResult(99, "0x3e3") }))
      .mockResolvedValueOnce(rpcResponse({ result: blockResult(98, "0x3de") }));

    const block = await resolveClosestBlockAtOrBeforeTimestamp(
      "sei",
      990,
      {
        latestBlockNumber: 100,
        blockTimestampByNumber: new Map([[100, 1000]]),
      },
      { extraRpcUrls: ["https://rpc.example"] },
    );

    expect(block).toBe(98);
    const requestedBlockTags = fetchWithRetryMock.mock.calls.map((call) => {
      const body = JSON.parse(String(call[1]?.body)) as { params: unknown[] };
      return body.params[0];
    });
    expect(requestedBlockTags).toEqual(["0x63", "0x62"]);
    expect(requestedBlockTags).not.toContain("0x32");
  });

  it("sends near-head timestamp probes through a retained-window Dwellir endpoint", async () => {
    const retained = { ...dwellirEndpoint("https://monad-retained.n.dwellir.com", "recent"), logsHistory: { retainedBlocks: 1_400_000 } };
    const alchemy = registryEndpoint("https://monad-alchemy.example", "alchemy");
    const chainRpcs = chainRpcsWith("monad", [alchemy, retained]);
    fetchWithRetryMock
      .mockResolvedValueOnce(rpcResponse({ result: blockResult(1_999_999, "0x3e3") }))
      .mockResolvedValueOnce(rpcResponse({ result: blockResult(1_999_998, "0x3de") }));

    const block = await resolveClosestBlockAtOrBeforeTimestamp(
      "monad",
      990,
      {
        latestBlockNumber: 2_000_000,
        blockTimestampByNumber: new Map([[2_000_000, 1000]]),
      },
      { chainRpcs, maxRetries: 0 },
    );

    expect(block).toBe(1_999_998);
    expect(attemptedUrls()).toEqual([retained.url, retained.url]);
  });

  // "cache" seeds the reference from cached timestamps; "slow" brackets inside the first sample;
  // "accelerating" (blocks faster before the last 100k) makes the first guess land above target.
  it.each([false, true, "cache", "slow", "accelerating"] as const)("extrapolates cold history within <=14 RPC calls (calibrationBlock=%s)", async (seeded) => {
    const head = 400_000_000;
    const headTs = 1_795_305_600;
    const target = headTs - (seeded === "slow" ? 4_000 : 4 * 86_400); // 4 days behind head on a ~0.25s/block L2
    const tsAt = (n: number) => seeded === "slow" ? headTs - (head - n) * 12
      : seeded === "accelerating" ? headTs - Math.min(head - n, 100_000) - Math.floor(Math.max(0, head - n - 100_000) / 10)
      : Math.floor(headTs - (head - n) * 0.25 + Math.sin(n / 50_000) * 15);
    fetchWithRetryMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { params: [string, boolean] };
      const blockNum = Number.parseInt(body.params[0], 16);
      return rpcResponse({ result: blockResult(blockNum, `0x${tsAt(blockNum).toString(16)}`) });
    });

    const block = await resolveClosestBlockAtOrBeforeTimestamp(
      "arbitrum",
      target,
      { latestBlockNumber: head, blockTimestampByNumber: new Map([[head, headTs], ...(seeded === "cache" ? [[head - 50_000, tsAt(head - 50_000)] as const] : [])]) },
      {
        extraRpcUrls: ["https://arb.example"],
        maxRetries: 0,
        ...(seeded === true ? { calibrationBlock: { blockNumber: head - 50_000, timestamp: tsAt(head - 50_000) } } : {}),
      },
    );

    expect(block).not.toBeNull();
    expect(tsAt(block!)).toBeLessThanOrEqual(target);
    expect(tsAt(block! + 1)).toBeGreaterThan(target);
    if (seeded !== "accelerating") expect(fetchWithRetryMock.mock.calls.length).toBeLessThanOrEqual(14);
  });

  it("fetches proxy hex results from Etherscan", async () => {
    fetchWithRetryMock.mockResolvedValue(
      rpcResponse({ result: "0x000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
    );

    const result = await fetchEtherscanProxyHex({
      evmChainId: 1,
      action: "eth_getStorageAt",
      address: "0xProxy",
      position: "0xSlot",
      apiKey: "etherscan-key",
    });

    expect(result).toBe("0x000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  });

  it("converts Etherscan proxy hex results to uint256", async () => {
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: "0x12c" }));

    const result = await fetchEtherscanUint256AtBlock(1, "0xToken", "0x18160ddd", "latest", {
      apiKey: "etherscan-key",
    });

    expect(result).toBe(300n);
  });



  it("separates Etherscan eth_call reverts from provider and local failures", async () => {
    const call = { evmChainId: 1, action: "eth_call" as const, to: "0xToken", data: "0x18160ddd", apiKey: "etherscan-key" };
    for (const [data, revertData] of [["0x", "0x"], ["0x08c379a0", "0x08c379a0"], [undefined, null], ["0xzz", null]] as const) {
      fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ error: { code: 3, message: "execution reverted", data } }));
      await expect(fetchEtherscanProxyOutcome(call)).resolves.toEqual({ status: "reverted", revertData });
    }
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ error: { code: -32000, message: "header not found" } }));
    await expect(fetchEtherscanProxyOutcome(call)).resolves.toEqual({ status: "unavailable", reason: "rpc-error" });
    fetchWithRetryMock.mockResolvedValueOnce(new Response("{}", { status: 502 }));
    await expect(fetchEtherscanProxyOutcome(call)).resolves.toEqual({ status: "unavailable", reason: "http" });
    fetchWithRetryMock.mockResolvedValueOnce(null);
    await expect(fetchEtherscanProxyOutcome(call)).resolves.toEqual({ status: "unavailable", reason: "transport" });
    fetchWithRetryMock.mockClear();
    await expect(fetchEtherscanProxyOutcome({ ...call, apiKey: null })).resolves.toEqual({ status: "unavailable", reason: "missing-api-key" });
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
  });

  it("returns null on malformed Etherscan payloads", async () => {
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: "not-hex" }));

    const result = await fetchEtherscanProxyHex({
      evmChainId: 1,
      action: "eth_call",
      to: "0xToken",
      data: "0x18160ddd",
      apiKey: "etherscan-key",
    });

    expect(result).toBeNull();
  });

  it("tries Dwellir first then preserves registry and adapter fallback order", async () => {
    const chainRpcs = chainRpcsWith("ethereum", [
      registryEndpoint("https://eth-mainnet.g.alchemy.com/v2/", "alchemy"),
      registryEndpoint("https://ethereum-public-a.example"),
      dwellirEndpoint("https://api-ethereum-mainnet.n.dwellir.com"),
    ]);
    fetchWithRetryMock.mockResolvedValue(null);

    await expect(
      fetchEvmUint256AtBlock("ethereum", "0xToken", "0x18160ddd", "latest", {
        chainRpcs,
        extraRpcUrls: ["https://pinned.example"],
        maxRetries: 0,
      }),
    ).resolves.toBeNull();

    expect(attemptedUrls()).toEqual([
      "https://api-ethereum-mainnet.n.dwellir.com",
      "https://eth-mainnet.g.alchemy.com/v2/",
      "https://ethereum-public-a.example",
      "https://pinned.example",
    ]);
  });

  it("sends the Dwellir X-Api-Key and the Alchemy bearer from origin-keyed auth", async () => {
    registerRpcAuth("alchemy", "https://arb-mainnet.g.alchemy.com/v2/", { Authorization: "Bearer alchemy-key" });
    const chainRpcs = chainRpcsWith("arbitrum", [
      registryEndpoint("https://arb-mainnet.g.alchemy.com/v2/", "alchemy"),
      dwellirEndpoint("https://api-arbitrum-mainnet-archive.n.dwellir.com"),
    ]);
    fetchWithRetryMock.mockResolvedValue(null);

    await fetchEvmUint256AtBlock("arbitrum", "0xToken", "0x18160ddd", "latest", { chainRpcs, maxRetries: 0 });

    const headersByUrl = new Map(
      fetchWithRetryMock.mock.calls.map(([url, init]) => [url as string, (init as RequestInit).headers]),
    );
    expect(headersByUrl.get("https://arb-mainnet.g.alchemy.com/v2/")).toEqual(
      expect.objectContaining({ Authorization: "Bearer alchemy-key" }),
    );
    expect(headersByUrl.get("https://api-arbitrum-mainnet-archive.n.dwellir.com")).toEqual(
      expect.objectContaining({ "X-Api-Key": "dwellir-key" }),
    );
  });

  it.each(["registry", "supplemental"] as const)("applies Dwellir guards at %s position", async (position) => {
    const url = "https://api-routing-test.n.dwellir.com";
    const endpoint = { ...dwellirEndpoint(url, "recent"), position };
    const publicUrl = "https://routing-public.example";
    const chainRpcs = chainRpcsWith("base", [endpoint, registryEndpoint(publicUrl)]);
    fetchWithRetryMock.mockResolvedValue(null);
    await fetchEvmStorageAtBlock("base", "0xContract", "0x0", 1234, { chainRpcs, maxRetries: 0 });
    expect(attemptedUrls()).toEqual([publicUrl]);
    fetchWithRetryMock.mockClear();
    await fetchEvmRpcBatch("base", [{ method: "eth_call", params: [{}, "0x123"] }], { chainRpcs, maxRetries: 0 });
    expect(attemptedUrls()).toEqual([publicUrl]);
    fetchWithRetryMock.mockClear();
    await fetchEvmStorageAtBlock("base", "0xContract", "0x0", "latest", {
      chainRpcs, maxRetries: 0, excludeSupplementalRpc: true, extraRpcUrls: [url],
    });
    expect(attemptedUrls()).toEqual([publicUrl]);
    fetchWithRetryMock.mockClear();
    await fetchEvmStorageAtBlock("base", "0xContract", "0x0", "latest", { chainRpcs, maxRetries: 0 });
    expect(attemptedUrls()).toContain(url);
    fetchWithRetryMock.mockClear();
    await fetchEvmStorageAtBlock("base", "0xContract", "0x0", "latest", { chainRpcs, maxRetries: 0 });
    expect(attemptedUrls()).toEqual([publicUrl]);
  });

  it.each(["ethereum", "arbitrum"])(
    "admits full-history logs independently from state on %s", async (chainId) => {
      const dwellirUrl = `https://api-${chainId}-log-test.n.dwellir.com`;
      const publicUrl = `https://${chainId}-log-public.example`;
      const chainRpcs = chainRpcsWith(chainId, [
        { ...dwellirEndpoint(dwellirUrl), position: "registry", maxLogBlockSpan: 10_000 },
        registryEndpoint(publicUrl),
      ]);
      fetchWithRetryMock.mockResolvedValue(null);
      await fetchEvmRpcBatch(chainId, [{ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x2" }] }],
        { chainRpcs, maxRetries: 0 });
      expect(attemptedUrls()).toEqual([dwellirUrl, publicUrl]);
    },
  );

  it("skips Arbitrum Dwellir before sending a log batch over its inclusive 10k span", async () => {
    const publicUrl = "https://arbitrum-log-public.example";
    const chainRpcs = chainRpcsWith("arbitrum", [
      { ...dwellirEndpoint("https://api-arbitrum-log-test.n.dwellir.com"), position: "registry", maxLogBlockSpan: 10_000 },
      registryEndpoint(publicUrl),
    ]);
    fetchWithRetryMock.mockResolvedValue(null);
    await fetchEvmRpcBatch("arbitrum", [{ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x2711" }] }],
      { chainRpcs, maxRetries: 0 });
    expect(attemptedUrls()).toEqual([publicUrl]);
  });

  it("keeps log lanes on registry endpoints when supplemental RPC is excluded", async () => {
    const chainRpcs = chainRpcsWith("base", [
      registryEndpoint("https://base-public-a.example"),
      dwellirEndpoint("https://api-base-mainnet-archive.n.dwellir.com"),
    ]);
    fetchWithRetryMock.mockResolvedValue(null);

    await fetchEvmUint256AtBlock("base", "0xToken", "0x18160ddd", "latest", {
      chainRpcs,
      extraRpcUrls: ["https://pinned.example"],
      excludeSupplementalRpc: true,
      maxRetries: 0,
    });

    expect(attemptedUrls()).toEqual(["https://base-public-a.example", "https://pinned.example"]);
  });

  it("skips near-head-only supplemental endpoints for a historical block", async () => {
    // Synthetic capabilities: production Polygon now supports archive state.
    const recentUrl = "https://recent-state.dwellir-fixture.example";
    const archiveUrl = "https://archive-state.dwellir-fixture.example";
    const endpoints = [
      registryEndpoint("https://polygon-public-a.example"),
      dwellirEndpoint(recentUrl, "recent"),
      dwellirEndpoint(archiveUrl),
    ];
    fetchWithRetryMock.mockResolvedValue(null);

    await fetchEvmStorageAtBlock("polygon", "0xContract", "0x0", 1_234, {
      chainRpcs: chainRpcsWith("polygon", endpoints),
      maxRetries: 0,
    });
    expect(attemptedUrls()).toEqual([archiveUrl, "https://polygon-public-a.example"]);

    fetchWithRetryMock.mockClear();
    await fetchEvmStorageAtBlock("polygon", "0xContract", "0x0", "latest", {
      chainRpcs: chainRpcsWith("polygon", endpoints),
      maxRetries: 0,
    });
    expect(attemptedUrls()).toEqual([recentUrl, archiveUrl, "https://polygon-public-a.example"]);
  });


  it("fails closed without throwing or metering a malformed RPC URL", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(fetchEvmUint256AtBlock(undefined, "0xToken", "0x18160ddd", "latest", {
      extraRpcUrls: ["::malformed"], maxRetries: 0,
    })).resolves.toBeNull();
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
    expect(recordDwellirCreditsMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[evm-rpc] eth_call failed across 1 RPCs"));
    warnSpy.mockRestore();
  });

  it("bounds header reads on retained-history Dwellir nodes by the observed head", async () => {
    const retained = { ...dwellirEndpoint("https://api-header-retention.n.dwellir.com"), logsHistory: { retainedBlocks: 100 } };
    const chainRpcs = chainRpcsWith("bsc", [retained]);
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ result: blockResult(950, "0x64") }));
    expect(await fetchEvmBlockHeader("bsc", 950, { chainRpcs, observedHeadBlock: 1000, maxRetries: 0 }))
      .toMatchObject({ number: 950 });
    expect(attemptedUrls()).toEqual([retained.url]);

    fetchWithRetryMock.mockClear();
    expect(await fetchEvmBlockHeader("bsc", 900, { chainRpcs, observedHeadBlock: 1000, maxRetries: 0 })).toBeNull();
    expect(await fetchEvmBlockHeader("bsc", 950, { chainRpcs, maxRetries: 0 })).toBeNull();
    expect(attemptedUrls()).toEqual([]);
  });

  it("meters one credit per Dwellir attempt and none for registry operators", async () => {
    const chainRpcs = chainRpcsWith("celo", [
      registryEndpoint("https://celo-public-a.example"),
      dwellirEndpoint("https://api-celo-mainnet-archive.n.dwellir.com"),
    ]);
    fetchWithRetryMock.mockResolvedValueOnce(httpFailure(500)).mockResolvedValueOnce(rpcResponse({ result: "0x64" }));

    await expect(
      fetchEvmUint256AtBlock("celo", "0xToken", "0x18160ddd", "latest", { chainRpcs, maxRetries: 0 }),
    ).resolves.toBe(100n);

    expect(recordDwellirCreditsMock.mock.calls).toEqual([[1]]);

    // The raw-URL helper reaches the provider through the same metered path.
    recordDwellirCreditsMock.mockClear();
    fetchWithRetryMock.mockReset();
    fetchWithRetryMock.mockResolvedValue(rpcResponse({ result: "0xdeadbeef" }));
    await expect(
      fetchJsonRpcHexAtUrl("https://api-celo-mainnet-archive.n.dwellir.com", "eth_chainId", []),
    ).resolves.toBe("0xdeadbeef");
    expect(recordDwellirCreditsMock.mock.calls).toEqual([[1]]);
  });

  it("meters one credit per batch item on the Dwellir attempt", async () => {
    const chainRpcs = chainRpcsWith("gnosis", [
      registryEndpoint("https://gnosis-public-a.example"),
      dwellirEndpoint("https://api-gnosis-mainnet.n.dwellir.com"),
    ]);
    fetchWithRetryMock
      .mockResolvedValueOnce(httpFailure(500))
      .mockResolvedValueOnce(
        rpcResponse([
          { jsonrpc: "2.0", id: 1, result: "first" },
          { jsonrpc: "2.0", id: 2, result: "second" },
        ]),
      );

    await expect(
      fetchEvmRpcBatch(
        "gnosis",
        [{ method: "eth_blockNumber", params: [] }, { method: "eth_chainId", params: [] }],
        { chainRpcs, maxRetries: 0 },
      ),
    ).resolves.toEqual(["first", "second"]);

    expect(recordDwellirCreditsMock.mock.calls).toEqual([[2]]);
  });

  it("demotes a failed Dwellir origin only for the run that observed the failure", async () => {
    const publicUrl = "https://optimism-public-a.example";
    const dwellirUrl = "https://api-optimism-mainnet-archive.n.dwellir.com";
    const endpoints = [registryEndpoint(publicUrl), dwellirEndpoint(dwellirUrl)];
    const failedTransportRun = chainRpcsWith("optimism", endpoints);
    const thrownTransportRun = chainRpcsWith("optimism", endpoints);
    const healthyRun = chainRpcsWith("optimism", endpoints);

    fetchWithRetryMock.mockResolvedValueOnce(null).mockResolvedValueOnce(httpFailure(500));
    await expect(
      fetchEvmUint256AtBlock("optimism", "0xToken", "0x18160ddd", "latest", {
        chainRpcs: failedTransportRun,
        maxRetries: 0,
      }),
    ).resolves.toBeNull();
    expect(attemptedUrls()).toEqual([dwellirUrl, publicUrl]);

    // The same run no longer retries the demoted origin...
    fetchWithRetryMock.mockClear();
    fetchWithRetryMock.mockResolvedValueOnce(httpFailure(500));
    await expect(
      fetchEvmUint256AtBlock("optimism", "0xToken", "0x18160ddd", "latest", {
        chainRpcs: failedTransportRun,
        maxRetries: 0,
      }),
    ).resolves.toBeNull();
    expect(attemptedUrls()).toEqual([publicUrl]);

    // ...while a fresh run keeps it.
    fetchWithRetryMock.mockClear();
    fetchWithRetryMock.mockResolvedValueOnce(httpFailure(500)).mockResolvedValueOnce(rpcResponse({ result: "0x64" }));
    await expect(
      fetchEvmUint256AtBlock("optimism", "0xToken", "0x18160ddd", "latest", {
        chainRpcs: healthyRun,
        maxRetries: 0,
      }),
    ).resolves.toBe(100n);
    expect(attemptedUrls()).toEqual([dwellirUrl, publicUrl]);

    // A thrown transport failure demotes the same way.
    fetchWithRetryMock.mockClear();
    fetchWithRetryMock.mockRejectedValueOnce(new Error("network error")).mockResolvedValueOnce(httpFailure(500));
    await expect(
      fetchEvmUint256AtBlock("optimism", "0xToken", "0x18160ddd", "latest", {
        chainRpcs: thrownTransportRun,
        maxRetries: 0,
      }),
    ).resolves.toBeNull();
    expect(attemptedUrls()).toEqual([dwellirUrl, publicUrl]);
  });

  it("reports a Dwellir 403 as a capability failure without retrying the url", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const chainRpcs = chainRpcsWith("bsc", [
      registryEndpoint("https://bsc-public-a.example"),
      dwellirEndpoint("https://api-bsc-mainnet-full.n.dwellir.com"),
    ]);
    fetchWithRetryMock.mockImplementation(async (url: string) =>
      url === "https://api-bsc-mainnet-full.n.dwellir.com"
        ? new Response(JSON.stringify({ error: { message: "plan does not include this method" } }), { status: 403 })
        : httpFailure(500),
    );

    await expect(
      fetchEvmUint256AtBlock("bsc", "0xToken", "0x18160ddd", "latest", { chainRpcs, maxRetries: 1 }),
    ).resolves.toBeNull();

    expect(attemptedUrls()).toEqual(["https://api-bsc-mainnet-full.n.dwellir.com", "https://bsc-public-a.example"]);
    expect(fetchWithRetryMock.mock.calls[0]?.[2]).toBe(1);
    expect(fetchWithRetryMock.mock.calls[0]?.[3]).toEqual(expect.objectContaining({ retryMode: "network-only" }));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("provider-capability"));
    warnSpy.mockRestore();
  });

  it("preserves call order through sequential single-object requests on no-batch endpoints", async () => {
    const url = "https://single-rpc.example";
    const chainRpcs = chainRpcsWith("pharos", [{ ...registryEndpoint(url), noBatch: true }]);
    fetchWithRetryMock
      .mockResolvedValueOnce(rpcResponse({ jsonrpc: "2.0", id: 1, result: "0x64" }))
      .mockResolvedValueOnce(rpcResponse({ jsonrpc: "2.0", id: 2, result: "0x6" }));
    const calls = [
      { method: "eth_getCode", params: ["0xToken", { blockHash: "0xPinned", requireCanonical: true }] },
      { method: "eth_call", params: [{ to: "0xToken", data: "0x313ce567" }, { blockHash: "0xPinned", requireCanonical: true }] },
    ];
    const beforeRequest = vi.fn(() => true);

    await expect(fetchEvmRpcBatch("pharos", calls, { chainRpcs, beforeRequest, maxRetries: 0 }))
      .resolves.toEqual(["0x64", "0x6"]);
    expect(fetchWithRetryMock.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
      { jsonrpc: "2.0", id: 1, ...calls[0] },
      { jsonrpc: "2.0", id: 2, ...calls[1] },
    ]);
    expect(beforeRequest.mock.calls).toEqual([[url], [url]]);
  });



  it.each([
    { jsonrpc: "2.0", id: 1, result: "duplicate" },
    { jsonrpc: "2.0", id: 3, result: "wrong" },
    [{ jsonrpc: "2.0", id: 2, result: "array" }],
  ])("rejects a mismatched single response without exposing a partial group: %j", async body => {
    const chainRpcs = chainRpcsWith("pharos", [{ ...registryEndpoint("https://single-rpc.example"), noBatch: true }]);
    fetchWithRetryMock
      .mockResolvedValueOnce(rpcResponse({ jsonrpc: "2.0", id: 1, result: "first" }))
      .mockResolvedValueOnce(rpcResponse(body));
    await expect(fetchEvmRpcBatch("pharos", [
      { method: "eth_blockNumber", params: [] }, { method: "eth_chainId", params: [] },
    ], { chainRpcs, maxRetries: 0 })).resolves.toBeNull();
  });

  it("restarts the entire call group on fallback after a partial single-call transport failure", async () => {
    const first = "https://single-rpc.example", fallback = "https://batch-rpc.example";
    const chainRpcs = chainRpcsWith("pharos", [
      { ...registryEndpoint(first), noBatch: true }, registryEndpoint(fallback),
    ]);
    fetchWithRetryMock
      .mockResolvedValueOnce(rpcResponse({ jsonrpc: "2.0", id: 1, result: "discarded" }))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(rpcResponse([
        { jsonrpc: "2.0", id: 2, result: "second" }, { jsonrpc: "2.0", id: 1, result: "first" },
      ]));
    await expect(fetchEvmRpcBatch("pharos", [
      { method: "eth_blockNumber", params: [] }, { method: "eth_chainId", params: [] },
    ], { chainRpcs, maxRetries: 0 })).resolves.toEqual(["first", "second"]);
    expect(attemptedUrls()).toEqual([first, first, fallback]);
    expect(Array.isArray(JSON.parse(fetchWithRetryMock.mock.calls[2]![1].body))).toBe(true);
  });

  it("checks the request guard before every single call and discards an incomplete group", async () => {
    const chainRpcs = chainRpcsWith("pharos", [{ ...registryEndpoint("https://single-rpc.example"), noBatch: true }]);
    const beforeRequest = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    fetchWithRetryMock.mockResolvedValueOnce(rpcResponse({ jsonrpc: "2.0", id: 1, result: "first" }));
    await expect(fetchEvmRpcBatch("pharos", [
      { method: "eth_blockNumber", params: [] }, { method: "eth_chainId", params: [] },
    ], { chainRpcs, beforeRequest, maxRetries: 0 })).resolves.toBeNull();
    expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);
    expect(beforeRequest).toHaveBeenCalledTimes(2);
  });

  it("bounds every single call by the absolute deadline and discards a timed-out group", async () => {
    let nowMs = 1000, id = 0;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const chainRpcs = chainRpcsWith("pharos", [{ ...registryEndpoint("https://single-rpc.example"), noBatch: true }]);
    fetchWithRetryMock.mockImplementation(async () => {
      nowMs += 600;
      return rpcResponse({ jsonrpc: "2.0", id: ++id, result: "0x64" });
    });
    await expect(fetchEvmRpcBatch("pharos", [
      { method: "eth_blockNumber", params: [] }, { method: "eth_chainId", params: [] }, { method: "eth_gasPrice", params: [] },
    ], { chainRpcs, maxRetries: 0, deadlineMs: 2000, timeoutMs: 10_000 })).resolves.toBeNull();
    expect(fetchWithRetryMock.mock.calls.map(call => call[3])).toEqual([
      expect.objectContaining({ timeoutMs: 1000, retryMode: "network-only" }),
      expect.objectContaining({ timeoutMs: 400, retryMode: "network-only" }),
    ]);
  });

  it("meters each physical single call rather than charging for an unsent group", async () => {
    const endpoint = { ...dwellirEndpoint("https://api-pharos-mainnet.n.dwellir.com"), noBatch: true };
    const chainRpcs = chainRpcsWith("pharos", [endpoint]);
    fetchWithRetryMock
      .mockResolvedValueOnce(rpcResponse({ jsonrpc: "2.0", id: 1, result: "first" }))
      .mockResolvedValueOnce(rpcResponse({ jsonrpc: "2.0", id: 2, result: "second" }));
    await expect(fetchEvmRpcBatch("pharos", [
      { method: "eth_blockNumber", params: [] }, { method: "eth_chainId", params: [] },
    ], { chainRpcs, maxRetries: 0 })).resolves.toEqual(["first", "second"]);
    expect(recordDwellirCreditsMock.mock.calls).toEqual([[1], [1]]);
  });

  it.each([1000, 1001])("honors inclusive endpoint log spans at %i blocks without changing other providers", async span => {
    const limited = "https://limited-rpc.example", fallback = "https://unlimited-rpc.example";
    const chainRpcs = chainRpcsWith("pharos", [
      { ...registryEndpoint(limited), maxLogBlockSpan: 1000 }, registryEndpoint(fallback),
    ]);
    fetchWithRetryMock.mockResolvedValue(rpcResponse([{ jsonrpc: "2.0", id: 1, result: [] }]));
    await expect(fetchEvmRpcBatch("pharos", [{
      method: "eth_getLogs", params: [{ fromBlock: "0x64", toBlock: `0x${(100 + span - 1).toString(16)}` }],
    }], { chainRpcs, maxRetries: 0 })).resolves.toEqual([[]]);
    expect(attemptedUrls()).toEqual([span === 1000 ? limited : fallback]);
    expect(Array.isArray(JSON.parse(fetchWithRetryMock.mock.calls[0]![1].body))).toBe(true);
  });


});
