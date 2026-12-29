import { beforeEach, describe, expect, it, vi } from "vitest";
import { FetchRequestNotStartedError } from "../../abort";
import { CONTRACT_CONFIGS } from "../../blacklist-contracts";
import type { EtherscanLogEntry } from "../../evm-logs";
import { buildChainRpcs, type ChainRpcConfig, type RpcEndpoint } from "../../chain-registry";
import { fetchJsonWithRetry } from "../../fetch-retry";
import { enrichRowBalances, recoverBlacklistAmountForRow } from "../amount-recovery";
import { reconcileEvmEventBalance, type EvmBracketRow } from "../evm-amount-recovery";
import { createBlacklistRunBudget } from "../run-budget";
import { buildBlacklistRow, shouldSuppressAsMirrorZero, type BlacklistRow } from "../shared";

vi.mock("../../fetch-retry", () => {
  const fetchJsonWithRetry = vi.fn();
  // evm-rpc reads bodies as text first; delegate to the same fixture and
  // stringify its parsed body so the existing Etherscan fixtures keep working.
  const fetchTextWithRetry = vi.fn(async (...args: unknown[]) => {
    const options = args[3] as { onAttemptStart?: () => boolean | void } | undefined;
    if (options?.onAttemptStart?.() === false) {
      throw new FetchRequestNotStartedError("admission-denied", 0);
    }
    const result = await fetchJsonWithRetry(...args) as { body?: unknown } | null;
    if (result && typeof result === "object" && "body" in result) {
      return { ...result, body: typeof result.body === "string" ? result.body : JSON.stringify(result.body) };
    }
    return result;
  });
  return { fetchJsonWithRetry, fetchTextWithRetry };
});

const config = CONTRACT_CONFIGS.find((candidate) =>
  candidate.stablecoin === "USDC" && candidate.chain.chainId === "ethereum")!;
const address = "0x1111111111111111111111111111111111111111";
const other = "0x2222222222222222222222222222222222222222";
const txHash = "0x" + "ab".repeat(32);
const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const word = (value: string) => "0x" + value.slice(2).padStart(64, "0");
const rawWord = (value: bigint) => "0x" + value.toString(16).padStart(64, "0");
const row: EvmBracketRow = {
  id: `ethereum-${txHash}-0x5`, address, block_number: 100, tx_hash: txHash,
};

const served = (body: unknown) => ({ response: new Response(null), body });
const unavailable = () => ({ response: new Response(null, { status: 503 }), body: null });
const recoverFreeze = (options: Parameters<typeof recoverBlacklistAmountForRow>[2]) =>
  recoverBlacklistAmountForRow({ ...row, event_type: "blacklist" }, config, options);

function pendingRow(overrides: Partial<BlacklistRow> = {}): BlacklistRow {
  return { ...buildBlacklistRow({
    id: row.id, stablecoin: config.stablecoin, chain: config.chain, eventType: "blacklist",
    address, amount: null, txHash, blockNumber: row.block_number, timestamp: 1_700_000_000,
    contractAddress: config.contractAddress, configKey: config.configKey, eventSignature: null, eventTopic0: null,
  }), ...overrides };
}

function transfer(index: number, raw: bigint, from = other, to = address): EtherscanLogEntry {
  return {
    address: config.contractAddress, blockNumber: "0x64", transactionHash: txHash,
    logIndex: "0x" + index.toString(16), topics: [transferTopic, word(from), word(to)],
    data: rawWord(raw), timeStamp: "0x65000000",
  };
}

const rpcTransfer = (log: EtherscanLogEntry) => ({
  ...log, blockHash: "0x" + "cd".repeat(32), transactionIndex: "0x0", removed: false,
});

function mockBracket(before: bigint, after: bigint, logs: EtherscanLogEntry[] = []) {
  vi.mocked(fetchJsonWithRetry).mockImplementation(async (url, _init, _retries, options) => {
    if (options?.beforeRequest?.() === false) throw new Error("unexpected admission denial");
    const params = new URL(String(url)).searchParams;
    const result = params.get("action") === "eth_call"
      ? rawWord(params.get("tag") === "0x63" ? before : after)
      : logs.filter((log) => params.has("topic1")
        ? log.topics[1] === params.get("topic1") : log.topics[2] === params.get("topic2"));
    return served({ status: "1", message: "OK", result });
  });
}

function recoveryOptions(subrequestLimit = 20) {
  return {
    etherscanApiKey: "test-key", etherscanLimiter: async <T>(fn: () => Promise<T>) => fn(),
    runBudget: createBlacklistRunBudget({ subrequestLimit, runtimeBudgetMs: 10_000 }),
  };
}

beforeEach(() => { vi.mocked(fetchJsonWithRetry).mockReset(); });

it.each([
  ["PAXG", 26493452, "0xbe3e3a8fbec3162a845e8e7a1fb6f672a3e0e67a30a74c4b077440a1548e8c65",
    "0x5227f603c1ee34ce3c06efe6477003bdfccb2f8c", 663, 0x675c5485493d56b239n, "1906.667728691225080377"],
  ["USDP", 26493457, "0xf91906491aa698d391c072c1de5685272b6553015fdfa296e1fc46f5cb7a8f97",
    "0xa97bf7836f8a08f9ed91d41453d371493fae8d10", 127, 0x2daad328d24346090859n, "215657.653864192109250649"],
] as const)("recovers the %s Paxos wipe from its exact receipt triplet", async (symbol, block, hash, account, index, raw, amount) => {
  const paxos = CONTRACT_CONFIGS.find((entry) => entry.stablecoin === symbol && entry.chain.chainId === "ethereum")!;
  const wipe = paxos.events.find((event) => event.eventType === "destroy")!.topicHash;
  const logs = [
    { topics: [wipe, word(account)], data: "0x" },
    { topics: ["0x1b7e18241beced0d7f41fbab1ea8ed468732edbcb74ec4420151654ca71c8a63", word(account)], data: rawWord(raw) },
    { topics: [transferTopic, word(account), rawWord(0n)], data: rawWord(raw) },
  ].map((log, offset) => ({ ...log, address: paxos.contractAddress, transactionHash: hash,
    blockNumber: `0x${block.toString(16)}`, logIndex: `0x${(index + offset).toString(16)}` }));
  const destroy = { id: `ethereum-${hash}-${logs[0].logIndex}`, tx_hash: hash, block_number: block, address: account, event_type: "destroy" };
  for (const receiptLogs of [logs, [...logs, { ...logs[0], logIndex: "0x999" }],
    [...logs.slice(0, 2), { ...logs[2], data: rawWord(raw + 1n) }]]) {
    vi.mocked(fetchJsonWithRetry).mockResolvedValueOnce(served({ result: { logs: receiptLogs } }));
    const result = await recoverBlacklistAmountForRow(destroy, paxos, recoveryOptions());
    expect(result.amount).toBe(receiptLogs === logs ? Number(amount) : null);
    expect(result.amountSource).toBe(receiptLogs === logs ? "event" : "unavailable");
  }
  if (symbol === "USDP") {
    vi.mocked(fetchJsonWithRetry).mockResolvedValueOnce(served({ result: { logs } }));
    expect((await recoverBlacklistAmountForRow(destroy, { ...paxos, decimals: 6 }, recoveryOptions())).amount).toBeCloseTo(Number(raw) / 1e6, 6);
    vi.mocked(fetchJsonWithRetry).mockResolvedValueOnce(served({ result: { logs } }));
    expect((await recoverBlacklistAmountForRow(destroy, { ...paxos, contractAddress: other }, recoveryOptions())).amount).toBeNull();
  }
});

describe("reconcileEvmEventBalance", () => {
  it("reconciles balances, nets self-transfers, handles bigints, and rejects negative/ambiguous/conflicting/malformed evidence", () => {
    expect([reconcileEvmEventBalance(row, config, 12n, 12n, []), reconcileEvmEventBalance(row, config, 0n, 0n, []), reconcileEvmEventBalance({ ...row, id: row.id + "-12" }, config, 10n, 10n, [])]).toEqual([12n, 0n, 10n]);
    expect(reconcileEvmEventBalance(row, config, 100n, 67n, [transfer(8, 7n), transfer(2, 20n, address, other), transfer(7, 30n, address, other), transfer(1, 10n)])).toBe(90n);
    const in1 = transfer(1, 10n), self = transfer(2, 999n, address, address), raw = 2n ** 100n;
    expect([reconcileEvmEventBalance(row, config, 20n, 30n, [in1, self, in1, self]), reconcileEvmEventBalance(row, config, raw, raw + 1n, []), reconcileEvmEventBalance(row, config, raw, raw + 1n, [transfer(1, 1n)]), reconcileEvmEventBalance(row, config, 10n, 19n, [transfer(1, 11n, address, other), transfer(8, 20n)])]).toEqual([30n, null, raw + 1n, null]);
    for (const id of [`ethereum-${txHash}-0x05`, `ethereum-${txHash}-0xA`, `ethereum-${txHash}-5`, `ethereum-${txHash}-0x5-01`, `ethereum-${txHash}-0x5-extra`, `ethereum-${txHash}-0x20000000000000`, `ethereum-0x${"cd".repeat(32)}-0x5`, `arbitrum-${txHash}-0x5`]) {
      expect(reconcileEvmEventBalance({ ...row, id }, config, 10n, 10n, [])).toBeNull();
    }
    expect([
      reconcileEvmEventBalance(row, config, 10n, 11n, [transfer(1, 1n), transfer(1, 2n)]),
      reconcileEvmEventBalance(row, config, 10n, 12n, [transfer(1, 1n), { ...transfer(1, 1n), transactionHash: "0x" + "cd".repeat(32) }]),
      reconcileEvmEventBalance(row, config, 10n, 11n, [transfer(5, 1n)]),
      reconcileEvmEventBalance(row, config, 10n, 12n, [{ ...transfer(1, 1n), blockHash: "0x" + "11".repeat(32) }, { ...transfer(2, 1n), blockHash: "0x" + "22".repeat(32) }]),
    ]).toEqual([null, null, null, null]);
    for (const o of [{ address: other }, { blockNumber: "0x65" }, { data: "0x1" }, { removed: true }, { topics: [transferTopic, "0x" + "f".repeat(64), word(address)] }]) {
      expect(reconcileEvmEventBalance(row, config, 10n, 11n, [{ ...transfer(1, 1n), ...o }])).toBeNull();
    }
  });
});

describe("EVM bracket recovery", () => {
  const endpoint = (url: string, overrides: Partial<RpcEndpoint> = {}): RpcEndpoint => ({
    url, operator: "public", keyed: false, position: "registry", stateHistory: "archive", logsHistory: "full", ...overrides,
  });
  const rpcsFor = (...endpoints: RpcEndpoint[]) => new Map<string, ChainRpcConfig>([["ethereum", {
    chainId: "ethereum", chainName: "Ethereum", type: "evm", explorerUrl: "https://etherscan.io", endpoints,
  }]]);
  const sharedRpc = rpcsFor(endpoint("https://shared.test"));

  function mockRpcBracket(batchResults: unknown[], corrupt?: (rows: Array<{ id: number; jsonrpc?: string; result?: unknown; error?: unknown }>) => void, code?: string, envelope = {}) {
    mockBracket(100_000000n, 67_000000n, [transfer(1, 10_000000n), transfer(2, 20_000000n, address, other),
      transfer(7, 30_000000n, address, other), transfer(8, 7_000000n)]);
    const mock = vi.mocked(fetchJsonWithRetry);
    const etherscan = mock.getMockImplementation()!;
    mock.mockImplementation(async (...args) => {
      if (new URL(String(args[0])).hostname === "api.etherscan.io") return etherscan(...args);
      args[3]?.beforeRequest?.();
      const payload = JSON.parse(String(args[1]?.body));
      if (payload.method === "eth_getCode" && code != null) {
        expect(payload.params).toEqual([config.contractAddress, "0x63"]);
        return served({ jsonrpc: "2.0", id: payload.id, result: code, ...envelope });
      }
      if (!Array.isArray(payload)) return unavailable();
      const body = batchResults.map((result, index) => ({ jsonrpc: "2.0", id: index + 1, result }));
      corrupt?.(body);
      return served(body);
    });
  }

  const bracketResults = (): unknown[] => [rawWord(100_000000n), rawWord(67_000000n),
    [rpcTransfer(transfer(2, 20_000000n, address, other)), rpcTransfer(transfer(7, 30_000000n, address, other))],
    [rpcTransfer(transfer(1, 10_000000n)), rpcTransfer(transfer(8, 7_000000n))]];

  it("requires explorer transfers before Celo L2 even when the block's opening and closing balances match", async () => {
    const celo = CONTRACT_CONFIGS.find(c => c.stablecoin === "USDC" && c.chain.chainId === "celo")!;
    const chainRpcs = new Map([["celo", { ...sharedRpc.get("ethereum")!, chainId: "celo" }]]);
    const block = 31_056_499, balance = rawWord(100_000000n);
    const read = (height: number, etherscanApiKey: string | null) => recoverBlacklistAmountForRow({
      ...row, id: `celo-${txHash}-0x5`, block_number: height, event_type: "blacklist",
    }, celo, { ...recoveryOptions(), chainRpcs, etherscanApiKey });
    const transfers = [transfer(1, 10_000000n), transfer(7, 10_000000n, address, other)]
      .map(log => ({ ...log, address: celo.contractAddress, blockNumber: "0x" + block.toString(16) }));
    mockBracket(100_000000n, 100_000000n, transfers);
    const mock = vi.mocked(fetchJsonWithRetry), explorer = mock.getMockImplementation()!;
    mock.mockImplementation(async (...args) => {
      if (!args[1]?.body) return explorer(...args);
      args[3]?.beforeRequest?.();
      const rpc = JSON.parse(String(args[1].body));
      const answer = (call: { id: number; method: string }) =>
        ({ jsonrpc: "2.0", id: call.id, result: call.method === "eth_call" ? balance : [] });
      return served(Array.isArray(rpc) ? rpc.map(answer) : answer(rpc));
    });
    expect(await read(block, "test")).toMatchObject({ amount: 110, lastProvider: "etherscan" });
    mock.mockClear();
    expect(await read(block, null)).toMatchObject({ amount: null, amountStatus: "provider_failed" });
    expect(mock).not.toHaveBeenCalled();
    expect(await read(block + 1, null)).toMatchObject({ amount: 100, lastProvider: "chain_rpc" });
    expect(mock).toHaveBeenCalledOnce();
  });

  it("batches the same event-position proof into one metered request", async () => {
    mockRpcBracket(bracketResults());
    const options = { ...recoveryOptions(), chainRpcs: sharedRpc };
    expect(await recoverFreeze(options))
      .toMatchObject({ amount: 90, amountStatus: "resolved", lastProvider: "chain_rpc" });
    expect(options.runBudget.subrequestBudget.count).toBe(1);
    expect(fetchJsonWithRetry).toHaveBeenCalledTimes(1);
    const [, init, retries, transport] = vi.mocked(fetchJsonWithRetry).mock.calls[0];
    const calls = JSON.parse(String(init?.body));
    expect(calls.map((call: { method: string }) => call.method)).toEqual(["eth_call", "eth_call", "eth_getLogs", "eth_getLogs"]);
    expect(calls.slice(0, 2).map((call: { params: unknown[] }) => call.params[1])).toEqual(["0x63", "0x64"]);
    expect(calls.slice(2).map((call: { params: unknown[] }) => call.params[0])).toEqual([
      { address: config.contractAddress, fromBlock: "0x64", toBlock: "0x64", topics: [transferTopic, word(address)] },
      { address: config.contractAddress, fromBlock: "0x64", toBlock: "0x64", topics: [transferTopic, null, word(address)] },
    ]);
    expect(retries).toBe(0);
    expect(transport?.deadlineMs).toBe(options.runBudget.deadlineMs);
  });

  it.each([["absent", "0x", 10, 2, {}], ["present", "0x6080", null, 3, {}], ["unreadable", undefined, null, 3, {}],
    ["claimed by a 1.0 envelope", "0x", null, 3, { jsonrpc: "1.0" }], ["beside a falsy error", "0x", null, 3, { error: 0 }]] as const)(
    "reads an empty pre-deployment balance as zero only when code is %s", async (_state, code, amount, calls, envelope) => {
      mockRpcBracket(["0x", rawWord(10_000000n), [], [rpcTransfer(transfer(1, 10_000000n))]], undefined, code, envelope);
      const options = { ...recoveryOptions(), etherscanApiKey: null, chainRpcs: sharedRpc };
      expect(await recoverFreeze(options)).toMatchObject(amount == null
        ? { amount, amountStatus: "provider_failed", lastErrorClass: "provider_null" } : { amount, amountStatus: "resolved" });
      expect(options.runBudget.subrequestBudget.count).toBe(calls);
    },
  );

  it("reaches the registered Dwellir endpoint for the batch and its code proof when public RPC fails", async () => {
    mockRpcBracket(["0x", rawWord(10_000000n), [], [rpcTransfer(transfer(1, 10_000000n))]], undefined, "0x");
    const mock = vi.mocked(fetchJsonWithRetry), inner = mock.getMockImplementation()!, dwellir: unknown[] = [];
    mock.mockImplementation(async (...args) => {
      if (!String(args[0]).includes(".n.dwellir.com")) return unavailable();
      const payload = JSON.parse(String(args[1]?.body));
      dwellir.push(payload.length ?? payload.method);
      return inner(...args);
    });
    const chainRpcs = buildChainRpcs(undefined, undefined, { dwellirApiKey: "k" });
    expect(await recoverFreeze({ ...recoveryOptions(), etherscanApiKey: null, chainRpcs }))
      .toMatchObject({ amount: 10, amountStatus: "resolved", lastProvider: "chain_rpc" });
    expect(dwellir).toEqual([4, "eth_getCode"]);
  });

  it.each(["error", "falsy-error", "1.0-envelope", "missing-id", "duplicate-id", "empty-balance", "odd-before-balance", "odd-after-balance", "overflow", "non-array", "malformed", "missing-rpc-fields", "wrong-block", "removed", "unfiltered"])(
    "rejects the whole %s batch and uses fresh sequential Etherscan evidence", async (fault) => {
      const results = bracketResults();
      // Poison valid sibling balances too: a fallback must not retain any batch evidence.
      results[0] = rawWord(999n);
      if (fault === "empty-balance") results[1] = "0x";
      if (fault === "odd-before-balance") results[0] = "0x1";
      if (fault === "odd-after-balance") results[1] = "0x1";
      if (fault === "overflow") results[1] = "0x1" + "0".repeat(64);
      // Invalid logs settle the batch before an empty balance spends a code read.
      if (fault === "non-array") [results[0], results[2]] = ["0x", {}];
      if (fault === "malformed") results[2] = [{ topics: null }];
      if (fault === "missing-rpc-fields") results[2] = [transfer(1, 1n, address, other)];
      if (fault === "wrong-block") results[2] = [{ ...rpcTransfer(transfer(1, 1n, address, other)), blockNumber: "0x65" }];
      if (fault === "removed") results[2] = [{ ...rpcTransfer(transfer(1, 1n, address, other)), removed: true }];
      if (fault === "unfiltered") results[2] = [rpcTransfer(transfer(1, 1n))];
      mockRpcBracket(results, (rows) => {
        if (fault === "error") rows[2] = { id: 3, error: { code: -1 } };
        if (fault === "falsy-error") rows[1].error = 0;
        if (fault === "1.0-envelope") rows[1].jsonrpc = "1.0";
        if (fault === "missing-id") rows.pop();
        if (fault === "duplicate-id") rows[3].id = 3;
      });
      const options = { ...recoveryOptions(), chainRpcs: sharedRpc };
      expect(await recoverFreeze(options))
        .toMatchObject({ amount: 90, amountStatus: "resolved", lastProvider: "etherscan" });
      expect(options.runBudget.subrequestBudget.count).toBe(9); // rejected batch, four rejected RPC reads, four Etherscan reads
    },
  );

  it.each([false, true])("batches shared balance/log endpoints but never dRPC, past a rejected batch (%s)", async (rejectFirst) => {
    let batches = 0;
    mockRpcBracket(bracketResults(), (rows) => { if (rejectFirst && batches++ === 0) rows.pop(); });
    const chainRpcs = rpcsFor(endpoint("https://dwellir.test", { operator: "dwellir" }),
      endpoint("https://disabled.test", { routingDisabled: true }),
      endpoint("https://supplemental.test", { position: "supplemental" }),
      endpoint("https://lb.drpc.org/ogrpc?network=ethereum&dkey=registry", { operator: "drpc" }), endpoint("https://eth.drpc.org"),
      endpoint("https://proxied.test", { operator: "drpc" }),
      endpoint("https://no-batch.test", { noBatch: true }), endpoint("https://shared.test"), endpoint("https://next.test"));
    const options = { ...recoveryOptions(), chainRpcs, drpcApiKey: "test-drpc" };
    expect(await recoverFreeze(options))
      .toMatchObject({ amount: 90, lastProvider: "chain_rpc" });
    expect(vi.mocked(fetchJsonWithRetry).mock.calls.map(([url]) => String(url))).toEqual([
      "https://shared.test", ...(rejectFirst ? ["https://next.test"] : []),
    ]);
    expect(options.runBudget.subrequestBudget.count).toBe(rejectFirst ? 2 : 1);
  });

  it("falls back to Dwellir archive+full-logs batch while rejecting recent/noBatch/disabled", async () => {
    mockRpcBracket(bracketResults());
    const ep = (url: string, o: Partial<RpcEndpoint> = {}) => endpoint(url, { operator: "dwellir", keyed: true, ...o });
    const chainRpcs = rpcsFor(ep("https://r.t", { stateHistory: "recent" }), ep("https://nb.t", { noBatch: true }), ep("https://d.t", { routingDisabled: true }), ep("https://ok.t"));
    expect(await recoverFreeze({ ...recoveryOptions(), chainRpcs, drpcApiKey: null })).toMatchObject({ amount: 90, lastProvider: "chain_rpc" });
    expect(vi.mocked(fetchJsonWithRetry).mock.calls.map(([u]) => String(u))).toEqual(["https://ok.t"]);
  });

  it.each([false, true])("rejects Dwellir batch at maxLogResults cap with balanced omitted transfers (etherscan=%s)", async (hasEtherscan) => {
    const out = [transfer(4, 10_000000n, address, other), transfer(6, 10_000000n, address, other)];
    const inc = [transfer(1, 10_000000n), transfer(2, 10_000000n)];
    const allLogs = [...inc, transfer(3, 50_000000n), ...out, transfer(7, 50_000000n, address, other)];
    mockBracket(100_000000n, 100_000000n, allLogs);
    const etherscan = vi.mocked(fetchJsonWithRetry).getMockImplementation()!;
    vi.mocked(fetchJsonWithRetry).mockImplementation(async (...args) => {
      if (new URL(String(args[0])).hostname === "api.etherscan.io") return etherscan(...args);
      args[3]?.beforeRequest?.();
      const body = JSON.parse(String(args[1]?.body));
      if (Array.isArray(body)) {
        return served([rawWord(100_000000n), rawWord(100_000000n), out.map(rpcTransfer), inc.map(rpcTransfer)].map((result, i) => ({ jsonrpc: "2.0", id: i + 1, result })));
      }
      const res = body.method === "eth_call" ? rawWord(100_000000n) : (body.params[0].topics[1] ? out : inc).map(rpcTransfer);
      return served({ jsonrpc: "2.0", id: 1, result: res });
    });
    const chainRpcs = rpcsFor(endpoint("https://cap.t", { operator: "dwellir", keyed: true, maxLogResults: 2 }));
    expect(await recoverFreeze({ ...recoveryOptions(), etherscanApiKey: hasEtherscan ? "k" : null, chainRpcs, drpcApiKey: null }))
      .toMatchObject(hasEtherscan ? { amount: 160, amountStatus: "resolved", lastProvider: "etherscan" } : { amount: null, amountStatus: "provider_failed" });
  });

  it.each(["blacklist", "unblacklist"])("resolves a no-transfer %s with four sequential numbered reads", async (event_type) => {
    mockBracket(12_500000n, 12_500000n);
    const mock = vi.mocked(fetchJsonWithRetry);
    const respond = mock.getMockImplementation()!;
    let active = 0;
    let peak = 0;
    mock.mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      try { return await respond(...args); } finally { active--; }
    });
    const options = recoveryOptions();
    expect(await recoverBlacklistAmountForRow({ ...row, event_type }, config, options)).toEqual({
      amount: 12.5, amountUsd: 12.5, amountSource: "historical_balance", amountStatus: "resolved",
      lastErrorClass: null, lastProvider: "etherscan",
    });
    const queries = vi.mocked(fetchJsonWithRetry).mock.calls.map(([url]) => new URL(String(url)).searchParams);
    expect(queries.map((query) => query.get("action"))).toEqual(["eth_call", "eth_call", "getLogs", "getLogs"]);
    expect(queries.slice(0, 2).map((query) => query.get("tag"))).toEqual(["0x63", "0x64"]);
    expect(queries.slice(2).map((query) => [query.get("fromBlock"), query.get("toBlock")]))
      .toEqual([["100", "100"], ["100", "100"]]);
    expect(queries[2].get("topic1")).toBe(word(address));
    expect(queries[3].get("topic2")).toBe(word(address));
    expect(options.runBudget.subrequestBudget.count).toBe(4);
    expect(peak).toBe(1);
    expect(mock.mock.calls.map(([, , retries]) => retries)).toEqual([0, 0, 0, 0]);
  });

  it("reconciles an explorer zero-index Transfer", async () => {
    mockBracket(100_000000n, 67_000000n, [{ ...transfer(0, 10_000000n), logIndex: "0x" }, transfer(2, 20_000000n, address, other),
      transfer(7, 30_000000n, address, other), transfer(8, 7_000000n)]);
    expect(await recoverFreeze(recoveryOptions()))
      .toMatchObject({ amount: 90, amountUsd: 90, amountSource: "historical_balance", amountStatus: "resolved" });
  });

  it.each(["mismatch", "negative", "identity"])("makes %s proof failure terminal", async (reason) => {
    mockBracket(10n, reason === "mismatch" ? 11n : 10n,
      reason === "negative" ? [transfer(1, 11n, address, other), transfer(8, 11n)] : []);
    const candidate = { ...row, event_type: "blacklist", ...(reason === "identity" ? { id: "ambiguous" } : {}) };
    expect(await recoverBlacklistAmountForRow(candidate, config, recoveryOptions())).toMatchObject({
      amount: null, amountUsd: null, amountSource: "unavailable", amountStatus: "permanently_unavailable",
      lastErrorClass: "event_time_unreconciled",
    });
    if (reason === "identity") expect(fetchJsonWithRetry).not.toHaveBeenCalled();
  });

  const noRecords = (result: unknown) => ({ status: "0", message: "No records found", result });
  it.each([
    ["keeps a provider failure retryable", 503, null, false],
    ["retries a provider that ignored the address filter", 200, { status: "1", message: "OK",
      result: [transfer(1, 1n, other, "0x3333333333333333333333333333333333333333")] }, false],
    ["rejects an empty-log claim that carries an error string", 200, noRecords("rate limit exceeded"), false],
    ["rejects an empty-log claim that carries logs", 200, noRecords([transfer(1, 1n)]), false],
    ["admits a coherent empty-log claim", 200, noRecords([]), true],
  ])("%s", async (_label, status, body, resolved) => {
    mockBracket(10n, 10n);
    const mock = vi.mocked(fetchJsonWithRetry);
    const success = mock.getMockImplementation()!;
    mock.mockImplementation(async (...args) => new URL(String(args[0])).searchParams.get("action") === "getLogs"
      ? { response: new Response(null, { status }), body } : success(...args));
    expect(await recoverFreeze(recoveryOptions()))
      .toMatchObject(resolved
        ? { amountStatus: "resolved", amount: 0.00001, lastErrorClass: null }
        : { amountStatus: "provider_failed", amount: null, lastErrorClass: "provider_null" });
  });

  it("preserves EURC zero, enforces subrequest/10-row/partial/deadline caps, and skips post-deadline logs", async () => {
    const eurc = CONTRACT_CONFIGS.find((c) => c.stablecoin === "EURC" && c.chain.chainId === "ethereum")!;
    mockBracket(0n, 0n);
    const eRow = pendingRow({ stablecoin: "EURC", amount_native: null, amount_usd_at_event: null, amount_status: "recoverable_pending", amount_source: "unavailable", suppression_reason: null });
    expect(await enrichRowBalances({ rows: [eRow], config: eurc, ...recoveryOptions() })).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect([eRow, shouldSuppressAsMirrorZero("EURC", eRow.event_type, eRow.amount_native, eRow.amount_source)]).toEqual([expect.objectContaining({ amount_native: 0, amount_usd_at_event: null, amount_status: "resolved", amount_source: "historical_balance", suppression_reason: null }), false]);

    mockBracket(10_000000n, 10_000000n);
    const two = [0, 1].map((i) => pendingRow({ id: row.id + `-${i}`, amount_native: null, amount_status: "recoverable_pending", amount_source: "unavailable", amount_attempt_count: 0 }));
    const o4 = recoveryOptions(4);
    expect([await enrichRowBalances({ rows: two, config, ...o4 }), o4.runBudget.subrequestBudget.count, two[1]]).toEqual([{ attempted: 1, succeeded: 1, failed: 0 }, 4, expect.objectContaining({ amount_native: null, amount_status: "recoverable_pending", amount_attempt_count: 0 })]);

    mockRpcBracket(bracketResults());
    const twelve = Array.from({ length: 12 }, (_, i) => pendingRow({ id: row.id + `-${i}`, timestamp: 1_700_000_000 + i, amount_attempt_count: 0, amount_last_attempted_at: null }));
    const o100 = { ...recoveryOptions(100), chainRpcs: sharedRpc };
    expect([await enrichRowBalances({ rows: twelve, config, ...o100 }), o100.runBudget.subrequestBudget.count, twelve.slice(2).every((c) => c.amount_status === "resolved" && c.amount_attempt_count === 1)]).toEqual([{ attempted: 10, succeeded: 10, failed: 0 }, 10, true]);
    expect(twelve.slice(0, 2).every((c) => c.amount_native === null && c.amount_status === "recoverable_pending" && c.amount_attempt_count === 0 && c.amount_last_attempted_at === null)).toBe(true);

    vi.mocked(fetchJsonWithRetry).mockClear();
    mockBracket(10n, 10n);
    const o3 = recoveryOptions(3);
    expect([await recoverFreeze(o3), o3.runBudget.subrequestBudget.count, vi.mocked(fetchJsonWithRetry).mock.calls.length]).toEqual([expect.objectContaining({ amount: null, amountStatus: "provider_failed", lastErrorClass: "budget_exhausted" }), 3, 3]);

    vi.mocked(fetchJsonWithRetry).mockClear();
    mockBracket(10n, 10n);
    const oD = recoveryOptions();
    let now = Date.now(), adm = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    oD.etherscanLimiter = async <T>(fn: () => Promise<T>) => { if (++adm === 3) now = oD.runBudget.deadlineMs; return fn(); };
    try {
      expect([await recoverFreeze(oD), vi.mocked(fetchJsonWithRetry).mock.calls.length, oD.runBudget.subrequestBudget.count]).toEqual([expect.objectContaining({ amount: null, amountStatus: "provider_failed", lastErrorClass: "runtime_budget" }), 2, 2]);
    } finally { clock.mockRestore(); }
  });
});
