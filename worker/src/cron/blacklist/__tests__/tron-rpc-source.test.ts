import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTRACT_CONFIGS } from "../../../lib/blacklist-contracts";
import { createDwellirNativeCapability } from "../../../lib/dwellir-native";
import { TronJsonRpcReader, type TronRpcLog } from "../../../lib/tron-jsonrpc";
import * as providerBudget from "../../../lib/rpc-provider-budget";
import { fetchTronEventsWithRpc, parseTronRpcEvent } from "../tron-rpc-source";
import { parseTronEvent, TRON_INDEXING_SAFETY_MS } from "../tron-source";
import captured from "./fixtures/tron-rpc-events.json";

const usdt = CONTRACT_CONFIGS.find((config) => config.stablecoinId === "usdt-tether" && config.chain.chainId === "tron")!;
const usd1 = CONTRACT_CONFIGS.find((config) => config.stablecoinId === "usd1-world-liberty-financial" && config.chain.chainId === "tron")!;
const quantity = (value: number) => `0x${value.toString(16)}`;
const hash = (value: number) => `0x${value.toString(16).padStart(64, "0")}`;
const BASE_SEC = 1_790_000_000;
const blockTime = (number: number) => BASE_SEC + number * 3;
const affectedAddress = `0x${"ab".repeat(20)}`;
const addressWord = `0x${"0".repeat(24)}${affectedAddress.slice(2)}`;

function normalize(log: (typeof captured)[number]["rpcLog"]): TronRpcLog {
  return { address: log.address, topics: log.topics, data: log.data, blockHash: log.blockHash,
    transactionHash: log.transactionHash, blockNumber: Number(log.blockNumber),
    transactionIndex: Number(log.transactionIndex), logIndex: Number(log.logIndex) };
}

function rawLog(blockNumber: number, eventIndex = 0) {
  return { address: captured[0].rpcLog.address, topics: [usdt.events[eventIndex].topicHash, addressWord],
    data: eventIndex === 2 ? `0x${(25_000_000).toString(16).padStart(64, "0")}` : "0x",
    removed: false, blockNumber: quantity(blockNumber), blockHash: hash(blockNumber),
    transactionHash: hash(1_000 + blockNumber), transactionIndex: "0x1", logIndex: "0x2" };
}

interface RpcRequest { id: number; method: string; params: unknown[] }
interface Filter { fromBlock: string; toBlock: string; address?: string; topics?: string[][] }

const tooLarge = (request: RpcRequest) => Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32005, message: "range too large" } });
const expectNoEventApi = (fetcher: { mock: { calls: unknown[][] } }) =>
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("/v1/contracts/"))).toBe(false);

function harness(options: {
  head?: number;
  nowMs?: number;
  limit?: number;
  expired?: boolean;
  runtimeBudgetMs?: number;
  gridAllowed?: boolean;
  eventApiAllowed?: boolean;
  eventApiData?: object[];
  logs?: ReturnType<typeof rawLog>[];
  respond?: (url: string, request: RpcRequest) => Response | undefined;
} = {}) {
  const safeBlock = options.head ?? 8;
  const head = safeBlock + TRON_INDEXING_SAFETY_MS / 3000;
  const nowMs = options.nowMs ?? blockTime(head) * 1000;
  vi.spyOn(Date, "now").mockReturnValue(nowMs);
  const logs = options.logs ?? [rawLog(2), rawLog(4, 2)];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/v1/contracts/")) {
      const eventName = new URL(url).searchParams.get("event_name");
      return Response.json({ success: true, data: eventName === "AddedBlackList" ? options.eventApiData ?? [] : [] });
    }
    const request: RpcRequest = JSON.parse(String(init?.body));
    const custom = options.respond?.(url, request);
    if (custom) return custom;
    if (url.endsWith("/walletsolidity/getnowblock")) return Response.json({
      blockID: hash(head).slice(2), block_header: { raw_data: { number: head, timestamp: blockTime(head) * 1000 } },
    });
    let result: unknown;
    if (request.method === "eth_blockNumber") result = quantity(head + 20);
    else if (request.method === "eth_getBlockByNumber") {
      const number = Number(request.params[0]);
      result = { number: quantity(number), hash: hash(number), timestamp: quantity(blockTime(number)) };
    } else if (request.method === "eth_getLogs") {
      const filter = request.params[0] as Filter;
      const selected = logs.filter((log) => Number(log.blockNumber) >= Number(filter.fromBlock)
        && Number(log.blockNumber) <= Number(filter.toBlock));
      result = filter.address ? selected : selected.flatMap((log) => [
        { ...log, address: `0x${"12".repeat(20)}`, logIndex: "0x0", transactionIndex: "0x0", transactionHash: hash(99) },
        { ...log, address: `0x${"34".repeat(20)}`, logIndex: "0x1" }, log,
      ]);
    } else throw new Error(`Unexpected RPC ${request.method}`);
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
  vi.stubGlobal("fetch", fetcher);
  vi.spyOn(providerBudget, "recordDwellirCredits").mockImplementation(() => {});
  const signal = new AbortController().signal;
  const runBudget = { subrequestBudget: { count: 0, limit: options.limit ?? 100 },
    deadlineMs: nowMs + (options.expired ? -1 : options.runtimeBudgetMs ?? 60_000), minimumConfigWindowMs: 0 };
  const reader = new TronJsonRpcReader({ dwellirNative: createDwellirNativeCapability("test-dwellir-key"),
    trongridApiKey: "test-trongrid-key", trongridAllowed: options.gridAllowed ?? false,
    budget: runBudget.subrequestBudget, deadlineMs: runBudget.deadlineMs, signal, rateLimit: (fn) => fn() });
  const scan = (lastTimestampMs = blockTime(2) * 1000) => fetchTronEventsWithRpc({
    config: usdt, apiKey: "test-trongrid-key", lastTimestampMs, runBudget,
    rateLimit: (fn) => fn(), signal, reader, eventApiAllowed: options.eventApiAllowed ?? false,
  });
  return { scan, reader, fetcher, runBudget };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Tron freeze JSON-RPC row parity", () => {
  it.each(captured)("preserves the captured $event event-API identity, amount and timestamp", (fixture) => {
    const log = normalize(fixture.rpcLog);
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(fixture.tronGridEvent.result)) {
      if (typeof value !== "string") throw new Error(`Invalid captured result field: ${key}`);
      fields[key] = value;
    }
    const legacy = parseTronEvent(usdt, { ...fixture.tronGridEvent, result: fields });
    const rows = parseTronRpcEvent(usdt, log, Number(fixture.blockHeader.timestamp), fixture.tronGridEvent.event_index);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toEqual({ ...legacy, transaction_index: log.transactionIndex, event_topic0: log.topics[0] });
    expect(row.id).toBe(`tron-${fixture.tronGridEvent.transaction_id}-1`);
    expect(log.logIndex).not.toBe(fixture.tronGridEvent.event_index);
    expect(row.explorer_tx_url).toBe(legacy?.explorer_tx_url);
  });

  it.each(usd1.events)("decodes the USD1 affected account in topics[2] for $signature", (event) => {
    const log: TronRpcLog = { ...normalize(captured[0].rpcLog),
      topics: [event.topicHash, `0x${"0".repeat(24)}${"cd".repeat(20)}`, addressWord],
      data: event.hasAmount ? `0x${"0".repeat(62)}19` : "0x" };
    const legacy = parseTronEvent(usd1, { block_number: log.blockNumber, block_timestamp: BASE_SEC * 1000,
      transaction_id: log.transactionHash.slice(2), event_index: 1,
      event_name: event.signature.split("(")[0], result: { account: affectedAddress, amount: "25" } });
    expect(parseTronRpcEvent(usd1, log, BASE_SEC, 1)).toEqual([{ ...legacy,
      transaction_index: log.transactionIndex, event_topic0: event.topicHash }]);
  });

  it.each([
    { eventName: "FrozenAccountDrained", amountKey: "amount" },
    { eventName: "FrozenAccountDrained", amountKey: "2" },
    { eventName: "FrozenFundsReallocated", amountKey: "amount" },
    { eventName: "FrozenFundsReallocated", amountKey: "3" },
  ])("matches USD1 RPC amounts using event-API $eventName field $amountKey", ({ eventName, amountKey }) => {
    const event = usd1.events.find((event) => event.signature.startsWith(`${eventName}(`))!;
    const log: TronRpcLog = { ...normalize(captured[0].rpcLog),
      topics: [event.topicHash, `0x${"0".repeat(24)}${"cd".repeat(20)}`, addressWord],
      data: `0x${"0".repeat(62)}19` };
    const fields: Record<string, string> = { account: affectedAddress, "0": `0x${"cd".repeat(20)}`,
      "1": affectedAddress, ...(eventName === "FrozenFundsReallocated" ? { "2": `0x${"ef".repeat(20)}` } : {}),
      [amountKey]: "25" };
    const legacy = parseTronEvent(usd1, { block_number: log.blockNumber, block_timestamp: BASE_SEC * 1000,
      transaction_id: log.transactionHash.slice(2), event_index: 1, event_name: eventName, result: fields });
    const [row] = parseTronRpcEvent(usd1, log, BASE_SEC, 1);
    expect(legacy?.amount_status).toBe("resolved");
    expect(row).toEqual({ ...legacy, transaction_index: log.transactionIndex, event_topic0: event.topicHash });
  });

  it.each([
    { _balance: "25", _value: "50", amount: "75", "1": "100" },
    { _balance: "", _value: "25", amount: "50", "1": "75" },
  ])("retains legacy amount-field precedence when amountDataIndex is absent and rejects USD1 conflicts: %j", (fields) => {
    const event = { block_number: 2, block_timestamp: BASE_SEC * 1000, transaction_id: hash(1002).slice(2),
      event_index: 1, event_name: "DestroyedBlackFunds", result: { _blackListedUser: affectedAddress, ...fields } };
    expect(parseTronEvent(usdt, event)?.amount_native).toBe(25 / 10 ** usdt.decimals);
    expect(() => parseTronEvent(usd1, { ...event, event_name: "FrozenAccountDrained",
      result: { account: affectedAddress, amount: "75", "2": "100" } })).toThrow("invalid-event-amount");
  });

  it("keeps amount-less freezes unavailable, terminalizes releases, and accepts only an emitted zero as zero", () => {
    const [freeze] = parseTronRpcEvent(usdt, normalize(captured[0].rpcLog), BASE_SEC, 1);
    expect(freeze).toMatchObject({
      amount_native: null, amount_source: "unavailable", amount_status: "recoverable_pending",
      amount_last_error_class: null,
    });
    const [release] = parseTronRpcEvent(usdt, normalize(captured[2].rpcLog), BASE_SEC, 1);
    expect(release).toMatchObject({
      event_type: "unblacklist", amount_native: null, amount_source: "unavailable",
      amount_status: "permanently_unavailable", amount_last_error_class: "tron_release_amount_not_tracked",
    });
    const destroy = { ...normalize(captured[1].rpcLog), data: `0x${"0".repeat(64)}` };
    expect(parseTronRpcEvent(usdt, destroy, BASE_SEC, 1)[0]).toMatchObject({
      amount_native: 0, amount_source: "event", amount_status: "resolved",
    });
  });

  it("refuses missing destroy amounts and invalid address padding", () => {
    expect(() => parseTronRpcEvent(usdt, { ...normalize(captured[1].rpcLog), data: "0x" }, BASE_SEC, 1))
      .toThrow("tron-rpc-invalid-event-amount");
    const invalid = { ...normalize(captured[0].rpcLog), topics: [usdt.events[0].topicHash, `0x${"f".repeat(64)}`] };
    expect(() => parseTronRpcEvent(usdt, invalid, BASE_SEC, 1)).toThrow("tron-rpc-invalid-event-address");
  });

  it("decodes unindexed, bool-direction, array, and role-filtered Tron logs", () => {
    const b = normalize(captured[0].rpcLog), tx = b.transactionHash.slice(2), h = (c: string) => `0x${c.repeat(64)}`;
    expect(parseTronRpcEvent(usdt, { ...b, topics: [usdt.events[2].topicHash], data: `0x${addressWord.slice(2)}${(42e6).toString(16).padStart(64, "0")}` }, BASE_SEC, 3)[0]).toMatchObject({ id: `tron-${tx}-3`, event_type: "destroy", address: affectedAddress, amount_native: 42 });
    const bCfg = { ...usdt, events: [{ signature: "Blacklisted(address,bool)", topicHash: h("1"), eventType: "blacklist" as const, hasAmount: false, eventTypeFromDataBoolIndex: 0 }] };
    expect(["1", "0"].map((d) => parseTronRpcEvent(bCfg, { ...b, topics: [h("1"), addressWord], data: `0x${"0".repeat(63)}${d}` }, BASE_SEC, 2)[0]?.event_type)).toEqual(["blacklist", "unblacklist"]);
    expect(() => parseTronRpcEvent(bCfg, { ...b, topics: [h("1"), addressWord], data: `0x${"0".repeat(63)}2` }, BASE_SEC, 2)).toThrow("tron-rpc-invalid-direction-bool");
    const aCfg = { ...usdt, events: [{ signature: "AccountsBlocked(address[])", topicHash: h("2"), eventType: "blacklist" as const, hasAmount: false, addressArrayData: true }] };
    const a2 = `0x${"cd".repeat(20)}`;
    expect(parseTronRpcEvent(aCfg, { ...b, topics: [h("2")], data: `0x${"0".repeat(62)}20${"0".repeat(63)}2${addressWord.slice(2)}${"0".repeat(24)}${a2.slice(2)}` }, BASE_SEC, 4).map((x) => [x.id, x.address])).toEqual([[`tron-${tx}-4-0`, affectedAddress], [`tron-${tx}-4-1`, a2]]);
    const rCfg = { ...usdt, events: [{ signature: "RoleGranted(bytes32,address,address)", topicHash: h("3"), eventType: "blacklist" as const, hasAmount: false, addressTopicIndex: 2, indexedTopicFilter: { index: 1 as const, value: h("a") } }] };
    expect(parseTronRpcEvent(rCfg, { ...b, topics: [h("3"), h("a"), addressWord], data: "0x" }, BASE_SEC, 5)).toHaveLength(1);
    expect(parseTronRpcEvent(rCfg, { ...b, topics: [h("3"), h("b"), addressWord], data: "0x" }, BASE_SEC, 5)).toEqual([]);
    expect(() => parseTronRpcEvent(rCfg, { ...b, topics: [h("3")], data: "0x" }, BASE_SEC, 5)).toThrow("tron-rpc-unknown-event");
    const dCfg = { ...usdt, events: [{ signature: "DestroyedBlackFunds(address,uint256)", topicHash: usdt.events[2].topicHash, eventType: "destroy" as const, hasAmount: true, addressDataIndex: 0, amountDataIndex: 1 }] };
    expect(parseTronRpcEvent(dCfg, { ...b, topics: [usdt.events[2].topicHash], data: `0x${addressWord.slice(2)}${(7e6).toString(16).padStart(64, "0")}` }, BASE_SEC, 6)[0]).toMatchObject({ event_type: "destroy", address: affectedAddress, amount_native: 7 });
  });
});

describe("Tron freeze JSON-RPC scan", () => {
  it("proves quiet coverage, catches up missed windows, caps at 3 windows, handles stale/fallback heads, and guards budgets/cursors", async () => {
    expect(await harness({ logs: [] }).scan()).toMatchObject({ rows: [], incomplete: false, apiError: false, scannedToTimestamp: blockTime(8) * 1000, topicCount: 3, coveredTopicCount: 3, tronRpc: { orderRepairSkippedRows: 0, orderRepairSkipReason: null, amountRepairSkippedRows: 0, amountRepairSkipReason: null } });

    const c = harness({ head: 14_402, logs: [] });
    expect(await c.scan()).toMatchObject({ incomplete: false, apiError: false, scannedToTimestamp: blockTime(14_402) * 1000, failureSamples: [] });
    expect(c.fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body))).filter((r) => r.method === "eth_getLogs" && r.params[0].address).map((r) => [Number(r.params[0].fromBlock), Number(r.params[0].toBlock)])).toEqual([[2, 10_001], [10_002, 14_402]]);
    expect(c.runBudget.subrequestBudget.count).toBe(c.fetcher.mock.calls.length);

    const r3 = harness({ head: 40_000, logs: [], eventApiAllowed: true });
    expect(await r3.scan()).toMatchObject({ incomplete: true, apiError: false, scannedToTimestamp: blockTime(30_001) * 1000, safeHead: blockTime(40_000) * 1000, coverageOutcome: "incomplete", failureSamples: ["tron-rpc-range-budget"] });
    expect(r3.fetcher.mock.calls.map(([, i]) => JSON.parse(String(i?.body))).filter((r) => r.method === "eth_getLogs")).toHaveLength(3);
    expectNoEventApi(r3.fetcher);

    for (const { clockOffsetMs, reason } of [{ clockOffsetMs: 600_001, reason: "tron-rpc-stale-solid-head" }, { clockOffsetMs: -30_001, reason: "tron-rpc-future-solid-head" }]) {
      const h = harness({ nowMs: blockTime(308) * 1000 + clockOffsetMs, gridAllowed: true, eventApiAllowed: true });
      for (let a = 0; a < 2; a++) expect(await h.scan()).toMatchObject({ rows: [], incomplete: true, apiError: true, maxBlock: blockTime(2) * 1000, scannedToTimestamp: null, coveredTopicCount: 0, failureSamples: [reason] });
      expectNoEventApi(h.fetcher);
      expect(await h.scan(0)).toMatchObject({ incomplete: false, tronRpc: { source: "trongrid-events" } });
    }

    expect(await harness({ gridAllowed: true, eventApiAllowed: true, respond: (u) => u.includes("dwellir.com/walletsolidity/getnowblock") ? Response.json({ blockID: hash(308).slice(2), block_header: { raw_data: { number: 308, timestamp: blockTime(8) * 1000 } } }) : undefined }).scan())
      .toMatchObject({ incomplete: false, apiError: false, scannedToTimestamp: blockTime(8) * 1000, tronRpc: { source: "trongrid-jsonrpc", fallbackReason: "dwellir:tron-rpc-stale-solid-head", eventApiCalls: 0 } });

    const nowMs = blockTime(308) * 1000 + 9 * 60_000;
    const exp = harness({ nowMs, runtimeBudgetMs: 120_000, logs: [], gridAllowed: true, eventApiAllowed: true, respond: (_u, r) => { if (r.method === "eth_getLogs") vi.mocked(Date.now).mockReturnValue(nowMs + 60_001); return undefined; } });
    expect(await exp.scan()).toMatchObject({ rows: [], incomplete: true, apiError: true, scannedToTimestamp: null, maxBlock: blockTime(2) * 1000, failureSamples: ["tron-rpc-stale-solid-head"], tronRpc: { eventApiCalls: 0 } });
    expectNoEventApi(exp.fetcher);

    for (const opts of [{ limit: 0 }, { expired: true }]) {
      const b = harness({ ...opts, eventApiAllowed: true });
      expect(await b.scan()).toMatchObject({ rows: [], incomplete: true, scannedToTimestamp: null, maxBlock: blockTime(2) * 1000, failureSamples: ["tron-rpc-budget-exhausted"] });
      expect(b.fetcher).not.toHaveBeenCalled();
    }

    const z = harness({ eventApiAllowed: true });
    expect(await z.scan(0)).toMatchObject({ incomplete: false, tronRpc: { source: "trongrid-events", dwellirCalls: 0, trongridRpcCalls: 0, eventApiCalls: 3, fallbackReason: "tron-rpc-bootstrap-event-api" } });
    expect(z.fetcher.mock.calls.every(([u]) => String(u).includes("/v1/contracts/"))).toBe(true);

    const ah = harness({ eventApiAllowed: true }), cursor = blockTime(9) * 1000;
    expect(await ah.scan(cursor)).toMatchObject({ incomplete: true, scannedToTimestamp: null, maxBlock: cursor, safeHead: blockTime(8) * 1000, failureSamples: ["tron-rpc-cursor-ahead"] });
    expectNoEventApi(ah.fetcher);
  });

  it("preserves transport parity, TronGrid RPC and event-API fallbacks, and indivisible split prefixes", async () => {
    const h1 = harness(), r1 = await h1.scan();
    expect(r1).toMatchObject({ safeHead: blockTime(8) * 1000, scannedToTimestamp: blockTime(8) * 1000, incomplete: false, apiError: false, usedRpcLogs: true, topicCount: 3, coveredTopicCount: 3, providerCalls: h1.fetcher.mock.calls.length, tronRpc: { source: "dwellir-jsonrpc", trongridRpcCalls: 0, eventApiCalls: 0, orderRepairSkippedRows: 2, orderRepairSkipReason: "rpc-transaction-index-observed", amountRepairSkippedRows: 1, amountRepairSkipReason: "rpc-event-amount-observed" } });
    expect([r1.rows.map((r) => r.id), r1.rows.map((r) => [r.transaction_index, r.timestamp, r.amount_native]), h1.runBudget.subrequestBudget.count]).toEqual([[`tron-${hash(1002).slice(2)}-1`, `tron-${hash(1004).slice(2)}-1`], [[1, blockTime(2), null], [1, blockTime(4), 25]], h1.fetcher.mock.calls.length]);
    const filters = h1.fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body))).filter((r) => r.method === "eth_getLogs" && r.params[0].address);
    expect([filters.length, filters[0].params[0]]).toEqual([1, { fromBlock: "0x2", toBlock: "0x8", address: captured[0].rpcLog.address, topics: [usdt.events.map((e) => e.topicHash)] }]);

    const h2 = harness({ gridAllowed: true, respond: (u) => u.includes("dwellir.com") ? new Response("unavailable", { status: 503 }) : undefined }), r2 = await h2.scan();
    expect([r2.rows.length, h2.fetcher.mock.calls.filter(([u]) => String(u).includes("trongrid.io")).every(([, i]) => new Headers(i?.headers).get("TRON-PRO-API-KEY") === "test-trongrid-key" && !new Headers(i?.headers).has("X-Api-Key"))]).toEqual([2, true]);
    expect(r2).toMatchObject({ incomplete: false, apiError: false, usedRpcLogs: true, tronRpc: { source: "trongrid-jsonrpc", dwellirCalls: 1, eventApiCalls: 0 } });

    const evt = { block_number: 2, block_timestamp: blockTime(2) * 1000, transaction_id: hash(1002).slice(2), event_index: 1, event_name: "AddedBlackList", result: { _user: affectedAddress } };
    const h3 = harness({ head: 8, nowMs: blockTime(30) * 1000 + TRON_INDEXING_SAFETY_MS, eventApiAllowed: true, eventApiData: [evt], respond: (_u, r) => r.method === "eth_getLogs" ? Response.json({ jsonrpc: "2.0", id: r.id, error: { code: -32603, message: "unavailable" } }) : undefined });
    const r3 = await h3.scan();
    expect(r3).toMatchObject({ incomplete: false, apiError: false, scannedToTimestamp: blockTime(30) * 1000, safeHead: blockTime(30) * 1000, tronRpc: { source: "trongrid-events", eventApiCalls: 3, orderRepairSkippedRows: 0, orderRepairSkipReason: null, amountRepairSkippedRows: 0 } });
    expect(r3.rows).toEqual([parseTronEvent(usdt, evt)]);
    const pages = h3.fetcher.mock.calls.filter(([u]) => String(u).includes("/v1/contracts/"));
    expect([pages.length, pages.every(([u]) => { const p = new URL(String(u)).searchParams; return p.get("min_block_timestamp") === String((blockTime(2) - 86_400) * 1000) && p.get("max_block_timestamp") === String(blockTime(30) * 1000) && p.get("only_confirmed") === "true"; })]).toEqual([3, true]);

    const r4 = await harness({ logs: [rawLog(2)], respond: (_u, r) => r.method === "eth_getLogs" && (r.params[0] as Filter).address && Number((r.params[0] as Filter).toBlock) >= 6 ? tooLarge(r) : undefined }).scan();
    expect(r4).toMatchObject({ incomplete: true, apiError: true, safeHead: blockTime(8) * 1000, scannedToTimestamp: blockTime(5) * 1000, topicCount: 3, coveredTopicCount: 3, maxSplitDepth: 3, failureSamples: ["tron-rpc-provider-error"] });
    expect(r4.rows.map((r) => r.block_number)).toEqual([2]);
  });

  it.each(["context", "amount"])("stops before a block with failed %s evidence", async (failure) => {
    const logs = [rawLog(2), { ...rawLog(4, 2), ...(failure === "amount" ? { data: "0x" } : {}) }];
    const { scan } = harness({ logs, respond: (_url, request) => {
      if (request.method !== "eth_getLogs" || failure !== "context") return undefined;
      const filter = request.params[0] as Filter;
      return !filter.address && Number(filter.fromBlock) === 4
        ? Response.json({ jsonrpc: "2.0", id: request.id, result: [] }) : undefined;
    } });
    const result = await scan();
    expect(result).toMatchObject({ incomplete: true, apiError: true, scannedToTimestamp: blockTime(3) * 1000,
      safeHead: blockTime(8) * 1000, coveredTopicCount: 3 });
    expect(result.rows.map((row) => row.block_number)).toEqual([2]);
    expect(result.failureSamples).toEqual([failure === "context" ? "tron-rpc-block-context-mismatch" : "tron-rpc-invalid-event-amount"]);
  });

  it("spends the reserved last request dating the prefix proven before a TronGrid failure", async () => {
    const { scan, fetcher, reader } = harness({ logs: [], gridAllowed: true, limit: 14, respond: (_u, r) => {
      if (r.method !== "eth_getLogs") return undefined;
      const f = r.params[0] as Filter;
      if (!f.address) return undefined;
      if (Number(f.fromBlock) === 4) return new Response("unavailable", { status: 503 });
      return Number(f.toBlock) > 3 ? tooLarge(r) : undefined;
    } });
    expect(await scan()).toMatchObject({ incomplete: true, apiError: true, scannedToTimestamp: blockTime(3) * 1000, failureSamples: ["tron-rpc-providers-unavailable"], tronRpc: { fallbackReason: "tron-rpc-providers-unavailable", trongridFailureReason: "trongrid:tron-rpc-transport-error" } });
    expect(reader.failures).toContain("trongrid:tron-rpc-transport-error");
    expect(fetcher).toHaveBeenCalledTimes(14);
  });

  it.each([
    ["no proven boundary", 8, [], null],
    ["a cached boundary header", 11, [rawLog(4, 2), rawLog(5)], 4],
  ] as const)("reports exhaustion when a stop with %s leaves the reserved request unspent", async (_case, limit, logs, block) => {
    const options = { limit, logs: [...logs] };
    const h = harness(options);
    expect(await h.scan()).toMatchObject({ incomplete: true, apiError: false, coverageOutcome: "incomplete",
      scannedToTimestamp: block && blockTime(block) * 1000, failureSamples: ["tron-rpc-budget-exhausted"] });
    expect(h.runBudget.subrequestBudget.count).toBe(limit - 1);
    // Exhaustion, unlike a planned stop, may still try the event API with that request.
    expect(await harness({ ...options, eventApiAllowed: true }).scan()).toMatchObject({ tronRpc: { eventApiCalls: 1 } });
  });

  it("supports opt-in tronRpcBootstrap from startBlock and bootstrapWindows without Event API fallback", async () => {
    const { reader, fetcher, runBudget } = harness({ head: 8, eventApiAllowed: true, logs: [rawLog(4, 2)] });
    const boot = (cfg: typeof usdt, ts: number) => fetchTronEventsWithRpc({
      config: cfg, apiKey: "test-trongrid-key", lastTimestampMs: ts, runBudget,
      rateLimit: (fn) => fn(), signal: new AbortController().signal, reader, eventApiAllowed: true,
    });
    const wCfg = { ...usdt, tronRpcBootstrap: true, startBlock: 2, bootstrapWindows: [[2, 5], [6, 8]] as const };
    const s1 = await boot(wCfg, 0);
    expect(s1).toMatchObject({ incomplete: true, apiError: false, scannedToTimestamp: blockTime(5) * 1000, failureSamples: ["tron-rpc-range-budget"] });
    expect(s1.rows.map((r) => [r.block_number, r.amount_native])).toEqual([[4, 25]]);
    expect(await boot(wCfg, s1.scannedToTimestamp!)).toMatchObject({ incomplete: false, apiError: false, scannedToTimestamp: blockTime(8) * 1000 });
    expect(await boot({ ...usdt, tronRpcBootstrap: true }, 0)).toMatchObject({ incomplete: true, apiError: true, scannedToTimestamp: null, failureSamples: ["tron-rpc-missing-bootstrap-block"] });
    expectNoEventApi(fetcher);
  });

  it.each([
    ["pages to the safe head", {}, 40_000, []],
    ["yields to the catch-up reserve after three windows", { runtimeBudgetMs: 60_000 }, 30_001, ["tron-rpc-range-budget"]],
    ["keeps one request to date its last proven window on budget exhaustion", { limit: 8 }, 20_001, ["tron-rpc-budget-exhausted"]],
    ["rejects a boundary header two days past the safe head", { head: 240_000, headerBlock: 200_001, headerSec: blockTime(240_000) + 172_800 }, 100_001, ["tron-rpc-boundary-outside-window"]],
    ["rejects a boundary header that does not advance", { head: 240_000, headerBlock: 200_001, headerSec: blockTime(100_001) }, 100_001, ["tron-rpc-boundary-outside-window"]],
    ["rejects a first boundary header still at its cursor", { head: 240_000, cursor: 10_002, headerBlock: 110_001, headerSec: blockTime(10_002) }, 10_002, ["tron-rpc-boundary-outside-window"]],
    ["keeps the reason of a stop on its cursor's own block", { cursor: 20_000, headerSec: 0, logs: [rawLog(20_001)] }, 20_000, ["tron-rpc-timestamp-outside-window"]],
    ["rejects a zero header on its first block", { startBlock: 20_001, headerSec: 0, logs: [{ ...rawLog(20_002, 2), data: "0x" }] }, 0, ["tron-rpc-boundary-outside-window"]],
  ] as const)("RPC bootstrap %s", async (_case, options, block, failureSamples) => {
    const headerSec = "headerSec" in options ? options.headerSec : null;
    const headerBlock = "headerBlock" in options ? options.headerBlock : 20_001, head = "head" in options ? options.head : 40_000;
    const { reader, runBudget } = harness({ head: 40_000, limit: 1_000, runtimeBudgetMs: 600_000, ...options, logs: "logs" in options ? [...options.logs] : [], respond: (_u, r) => headerSec != null && r.method === "eth_getBlockByNumber" && Number(r.params[0]) === headerBlock
      ? Response.json({ jsonrpc: "2.0", id: r.id, result: { number: quantity(headerBlock), hash: hash(headerBlock), timestamp: quantity(headerSec) } }) : undefined });
    expect(await fetchTronEventsWithRpc({ config: { ...usdt, tronRpcBootstrap: true, startBlock: 2, ...options }, apiKey: null, lastTimestampMs: "cursor" in options ? blockTime(options.cursor) * 1000 : 0,
      runBudget, rateLimit: (fn) => fn(), reader, eventApiAllowed: false,
    })).toMatchObject({ maxBlock: block && blockTime(block) * 1000, apiError: headerSec != null, incomplete: block < head, failureSamples });
  });

  it("dates every tenth bootstrap window and the stop, and resumes at the exact block", async () => {
    const h = harness({ head: 240_000, limit: 1_000, runtimeBudgetMs: 600_000, logs: [], gridAllowed: true });
    const boot = (lastTimestampMs: number) => fetchTronEventsWithRpc({ config: { ...usdt, tronRpcBootstrap: true, startBlock: 2 },
      apiKey: null, lastTimestampMs, runBudget: h.runBudget, rateLimit: (fn) => fn(), reader: h.reader, eventApiAllowed: false });
    const requests = () => h.fetcher.mock.calls.map(([, init]): RpcRequest => JSON.parse(String(init?.body)));
    const respond = h.fetcher.getMockImplementation()!;
    h.fetcher.mockImplementation(async (url, init) => {
      const request: RpcRequest = JSON.parse(String(init?.body));
      return request.method === "eth_getLogs" && Number((request.params[0] as Filter).fromBlock) === 130_002
        ? new Response("unavailable", { status: 503 }) : respond(url, init);
    });
    const stopped = await boot(0);
    expect(stopped).toMatchObject({ incomplete: true, scannedToTimestamp: blockTime(130_001) * 1000 });
    expect(requests().filter((r) => r.method === "eth_getBlockByNumber").map((r) => Number(r.params[0])).filter((block) => block < 240_000 && block % 10_000 === 1))
      .toEqual([100_001, 130_001]);
    h.fetcher.mockClear().mockImplementation(respond);
    expect(await boot(stopped.scannedToTimestamp!)).toMatchObject({ incomplete: false, scannedToTimestamp: blockTime(240_000) * 1000 });
    expect(requests().find((r) => r.method === "eth_getLogs")?.params[0]).toMatchObject({ fromBlock: quantity(130_001) });
  });
});
