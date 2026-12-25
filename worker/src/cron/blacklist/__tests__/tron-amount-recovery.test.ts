import { jsonResponse } from "@shared/test-utils/mock-fetch";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/blacklist/tron-replay-provider", async (imp) => ({
  ...(await imp<typeof import("../../../lib/blacklist/tron-replay-provider")>()),
  fetchTronHeadBlock: vi.fn(), fetchTronRawTokenBalance: vi.fn(), fetchTronTransactionInfo: vi.fn(),
  fetchTronTransferWindow: vi.fn(), fetchTronDestroyWindowClear: vi.fn(),
}));
vi.mock("../../../lib/circuit-breaker", () => ({ recordOutcomeSafe: vi.fn().mockResolvedValue(null) }));

import { backfillTronBlacklistAmounts, recoverTronFreezeAmountForRow, resolveQueueOutcomeForFailure, sumSignedTransfers, type TronReplayRow } from "../../../lib/blacklist/tron-amount-recovery";
import { TronReplayProviderError, fetchTronHeadBlock, fetchTronRawTokenBalance, fetchTronTransactionInfo, fetchTronTransferWindow, fetchTronDestroyWindowClear, type TronReplayProviderContext, type TronTransferWindow } from "../../../lib/blacklist/tron-replay-provider";
import { recordOutcomeSafe } from "../../../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import { createBudget, createRateLimiter } from "../../../lib/evm-logs";
import { getBlacklistConfigByKey } from "../../../lib/blacklist-contracts";
import { refreshBlacklistAmountRepairQueue } from "../../../lib/blacklist/amount-repair-queue";
import { tronBase58ToHex, tronHexAddressToBase58 } from "../../../lib/tron-address";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createLatestSchemaSqlite, createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type * as TronReplayProvider from "../../../lib/blacklist/tron-replay-provider";
import { makePendingBlacklistRow } from "./balance.test-support";

const mTx = vi.mocked(fetchTronTransactionInfo), mHead = vi.mocked(fetchTronHeadBlock), mWin = vi.mocked(fetchTronTransferWindow);
const mBal = vi.mocked(fetchTronRawTokenBalance), mDst = vi.mocked(fetchTronDestroyWindowClear), mCirc = vi.mocked(recordOutcomeSafe);
const CFG_ID = "tron-tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t", FREEZE_ADDR = "0x6f566c6d608550fb50c9365bdb6665e1c8e53caa";
const FREEZE_TX = "0f5dc79bc6b27530e8bd50f89d256146d3186b13f053cc6fb52791eaac3335e6";
const FREEZE_BLOCK = 86_476_871, FREEZE_SEC = 1_790_102_928, FREEZE_MS = FREEZE_SEC * 1000, ANCHOR_MS = FREEZE_MS + 20 * 60_000, SETTLE_MS = ANCHOR_MS + 3_000;
const config = getBlacklistConfigByKey(CFG_ID)!, freezeTopic = config.events.find((e) => e.eventType === "blacklist" && !e.hasAmount)!.topicHash;
type Flow = { timestampMs: number; value: bigint; direction: "in" | "out" };

const makeRow = async (o: Partial<TronReplayRow> = {}): Promise<TronReplayRow> => ({
  ...makePendingBlacklistRow({ chain_id: "tron", chain_name: "Tron" }), id: `tron-${FREEZE_TX}-1`, stablecoin: "USDT", event_type: "blacklist",
  address: FREEZE_ADDR, tx_hash: FREEZE_TX, block_number: FREEZE_BLOCK, timestamp: FREEZE_SEC, config_key: CFG_ID,
  contract_address: config.contractAddress, provenance_source: null, provenance_observed_at: null, queue_attempt_count: 0, ...o,
});
const provider = () => ({ apiKey: "tron-key", limiter: <T,>(fn: () => Promise<T>) => fn(), budget: createBudget(1000), pagesFetched: { count: 0 } });
const destroyRes = (outcome: "clear" | "evidence_mismatch" | "state_raced" | "runtime_budget", pagesFetched = 1, capExceeded?: true) => ({
  outcome, observation: { urls: [], watermarkMs: SETTLE_MS + 60_000, pagesFetched, outcome }, ...(capExceeded ? { capExceeded } : {}),
});
interface StubOpts {
  settleFlows?: Flow[]; balance?: bigint; ledgerComplete?: boolean; ledgerCompleteForCap?: (m: number) => boolean;
  ledgerStopped?: boolean; ledgerWatermarkMs?: number; settleComplete?: boolean; settleStopped?: boolean;
  settleWatermarkMs?: number; receiptTimestampMs?: number; anchorTimestampMs?: number; settleHeadTimestampMs?: number;
  captureMaxPages?: number[]; consumeLedgerPages?: number;
}
const IN_OUT_3M: Flow[] = [{ timestampMs: FREEZE_MS - 120_000, value: 3_000_000n, direction: "in" }, { timestampMs: FREEZE_MS - 60_000, value: 3_000_000n, direction: "out" }];
const stubInflow = (value: bigint, o?: StubOpts) => stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value, direction: "in" }], o);

async function stubEvidence(flows: Flow[], o: StubOpts = {}) {
  const account = (await tronHexAddressToBase58(FREEZE_ADDR))!, tokenHex = (await tronBase58ToHex(config.contractAddress))!;
  const toTx = (src: Flow[]) => src.map((f) => ({ transactionId: `tx-${f.direction}-${f.timestampMs}-${f.value}`, timestampMs: f.timestampMs, from: f.direction === "in" ? "T-Counterparty" : account, to: f.direction === "in" ? account : "T-Counterparty", value: f.value }));
  const net = (src: Flow[]) => src.reduce((t, f) => t + (f.direction === "in" ? f.value : -f.value), 0n);
  const anchorMs = o.anchorTimestampMs ?? ANCHOR_MS, settleMs = o.settleHeadTimestampMs ?? (anchorMs + 3_000);
  mTx.mockResolvedValue({ blockNumber: FREEZE_BLOCK, timestampMs: o.receiptTimestampMs ?? FREEZE_MS, succeeded: true, logs: [{ address: tokenHex.toLowerCase(), topics: [freezeTopic, `0x${FREEZE_ADDR.slice(2).padStart(64, "0")}`] }] });
  let headCalls = 0, ledgerReads = 0;
  mHead.mockImplementation(async () => headCalls++ % 2 === 0 ? { blockId: "a".repeat(64), blockNumber: FREEZE_BLOCK + 400, timestampMs: anchorMs } : { blockId: "b".repeat(64), blockNumber: FREEZE_BLOCK + 401, timestampMs: settleMs });
  mWin.mockImplementation(async (ctx, _a, _c, minMs, maxMs, maxP): Promise<TronTransferWindow> => {
    o.captureMaxPages?.push(maxP);
    if (minMs === 0 && maxMs === anchorMs) {
      if (++ledgerReads === 1) ctx.pagesFetched.count += o.consumeLedgerPages ?? 0;
      return { transfers: toTx(flows), watermarkMs: o.ledgerWatermarkMs ?? maxMs + 60_000, complete: o.ledgerCompleteForCap?.(maxP) ?? o.ledgerComplete ?? true, stopped: o.ledgerStopped ?? false };
    }
    if (o.settleComplete === false) ctx.pagesFetched.count += maxP;
    return { transfers: toTx(o.settleFlows ?? []), watermarkMs: o.settleWatermarkMs ?? (o.settleComplete === false ? settleMs - 1 : maxMs + 60_000), complete: o.settleComplete ?? true, stopped: o.settleStopped ?? false };
  });
  mBal.mockResolvedValue(o.balance ?? net(flows));
}
const makeRunBudget = (o: { subrequestLimit?: number; deadlineMs?: number } = {}) => ({ subrequestBudget: createBudget(o.subrequestLimit ?? 1000), deadlineMs: o.deadlineMs ?? Date.now() + 60_000, minimumConfigWindowMs: 0 });
const fixtures = createLatestSchemaFixtureTracker();
const insertEvent = (sqlite: DatabaseSync, row: TronReplayRow) => sqlite.prepare(`INSERT INTO blacklist_events (id,stablecoin,chain_id,chain_name,event_type,address,tx_hash,block_number,timestamp,explorer_tx_url,explorer_address_url,contract_address,config_key) VALUES (?,'USDT','tron','Tron','blacklist',?,?,?,?,'','',?,?)`).run(row.id, row.address, row.tx_hash, row.block_number, row.timestamp, config.contractAddress, CFG_ID);
async function pendingDb() { const r = await makeRow(), f = fixtures.open(); insertEvent(f.sqlite, r); return f; }
const Q_TABLES = [
  { match: "blacklist-amount-repair-queue-enqueue", rows: [] }, { match: "blacklist-amount-repair-queue-reconcile-resolved", rows: [] },
  { match: "blacklist-amount-repair-queue-finish", rows: [] }, { match: "price_cache", rows: [], first: null, allowUnused: true },
];
const replayDb = (rows: TronReplayRow[], checkZero = false) => mockD1([
  { match: "blacklist-tron-replay-candidates", rows: rows as unknown as Record<string, unknown>[] }, ...Q_TABLES, ...(checkZero ? [{ match: "amount_native = ?", rows: [] }] : []),
]);

beforeEach(() => { mTx.mockReset(); mHead.mockReset(); mWin.mockReset(); mBal.mockReset(); mDst.mockReset().mockResolvedValue(destroyRes("clear")); mCirc.mockClear().mockResolvedValue(null); });
afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const recoverDefault = async () => recoverTronFreezeAmountForRow(await makeRow(), config, provider());
const expectUnresolved = async (cls: string) => { const r = await recoverDefault(); expect([r.amount, r.lastErrorClass]).toEqual([null, cls]); };

describe("proven-zero repair queue", () => {
  it("closes proved zeroes without re-enqueuing them as legacy derived zeroes", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE blacklist_events(id,event_type,amount_source,amount_native,amount_status,provenance_source,amount_last_error_class,amount_last_attempted_at,suppression_reason,chain_id DEFAULT 'tron');
        CREATE TABLE blacklist_amount_repair_queue(event_id PRIMARY KEY,status,priority,reason,available_at,created_at,updated_at,last_error_class,completed_at);
        INSERT INTO blacklist_events(id,event_type,amount_source,amount_native,amount_status,provenance_source) VALUES ('zero','blacklist','derived',0,'resolved','trongrid-transfer-replay-zero'),('cli-zero','blacklist','derived',0,'resolved','trongrid-transfer-replay-zero:hash'),('legacy','blacklist','derived',0,'resolved',NULL);
        INSERT INTO blacklist_amount_repair_queue(event_id,status) VALUES ('zero','retry');`);
      const db = { prepare: (sql: string) => ({ bind: (...v: number[]) => ({ run: async () => sqlite.prepare(sql).run(...v) }) }) } as unknown as D1Database;
      await refreshBlacklistAmountRepairQueue(db, 1_790_000_000);
      expect(sqlite.prepare("SELECT event_id,status FROM blacklist_amount_repair_queue ORDER BY event_id").all()).toEqual([{ event_id: "legacy", status: "pending" }, { event_id: "zero", status: "resolved" }]);
    } finally { sqlite.close(); }
  });
});

describe("sumSignedTransfers", () => {
  it("nets only transfers at or before the bound and flags boundary ambiguity", () => {
    const sum = sumSignedTransfers([
      { transactionId: "a", timestampMs: 1_000, from: "T1", to: "account", value: 500n },
      { transactionId: "b", timestampMs: 2_000, from: "account", to: "T1", value: 200n },
      { transactionId: "c", timestampMs: 3_000, from: "account", to: "T1", value: 100n },
      { transactionId: "d", timestampMs: 3_000, from: "T1", to: "T2", value: 7n },
    ], "account", 3_000);
    expect([sum.net, sum.atBoundaryTransfers, sum.unrelatedTransfers]).toEqual([200n, 1, 1]);
  });
});

describe("resolveQueueOutcomeForFailure", () => {
  it("classifies deterministic unrecoverable, parked, and retryable error classes by prior attempts", () => {
    for (const [cls, n, exp] of [
      ["provider_unsupported", 0, "unrecoverable"], ["config_missing", 0, "unrecoverable"], ["ambiguous_config", 0, "unrecoverable"],
      ["evidence_mismatch", 0, "retry"], ["evidence_mismatch", 1, "unrecoverable"], ["history_over_cap", 0, "park"],
      ["history_over_cap", 1, "park"], ["history_over_cap", 2, "unrecoverable"], ["ambiguous", 0, "park"], ["ambiguous", 5, "park"], ["provider_http_error", 3, "retry"],
    ] as const) expect(resolveQueueOutcomeForFailure(cls, n)).toBe(exp);
  });
});

describe("recoverTronFreezeAmountForRow", () => {
  it.each(["0x", "41", "base58"])("proves the same historical freeze through the accepted %s address form", async (fmt) => {
    await stubInflow(2_000_000n);
    const addr = fmt === "base58" ? await tronHexAddressToBase58(FREEZE_ADDR) : fmt === "41" ? `41${FREEZE_ADDR.slice(2)}` : FREEZE_ADDR;
    expect(addr).not.toBeNull();
    expect(await recoverTronFreezeAmountForRow(await makeRow({ address: addr! }), config, provider())).toMatchObject({ amount: 2, lastErrorClass: null });
  });

  it("scales an ordinary 18-decimal USD1 balance before enforcing output range", async () => {
    await stubInflow(10n ** 18n);
    expect(await recoverTronFreezeAmountForRow(await makeRow(), { ...config, decimals: 18, stablecoin: "USD1" }, provider())).toMatchObject({ amount: 1, lastErrorClass: null });
  });

  it("matches unindexed and bool-direction Tron receipt freeze logs", async () => {
    const tokenHex = (await tronBase58ToHex(config.contractAddress))!.toLowerCase(), addrWord = `0x${FREEZE_ADDR.slice(2).padStart(64, "0")}`, boolTopic = `0x${"9".repeat(64)}`;
    const boolCfg = { ...config, events: [{ signature: "Blacklisted(address,bool)", topicHash: boolTopic, eventType: "blacklist" as const, hasAmount: false, eventTypeFromDataBoolIndex: 0 }] };
    for (const [cfg, topics, data, exp] of [[config, [freezeTopic], addrWord, 5], [boolCfg, [boolTopic, addrWord], `0x${"0".repeat(63)}1`, 5], [boolCfg, [boolTopic, addrWord], `0x${"0".repeat(64)}`, null]] as const) {
      await stubInflow(5_000_000n);
      mTx.mockResolvedValueOnce({ blockNumber: FREEZE_BLOCK, timestampMs: FREEZE_MS, succeeded: true, logs: [{ address: tokenHex, topics: [...topics], data }] });
      expect(await recoverTronFreezeAmountForRow(await makeRow(), cfg, provider())).toMatchObject(exp == null ? { amount: null, lastErrorClass: "evidence_mismatch" } : { amount: exp, lastErrorClass: null });
    }
  });

  it("rejects excessive decimal-scaled output rather than excessive raw units", async () => {
    await stubInflow((BigInt(Number.MAX_SAFE_INTEGER) + 100n) * 10n ** 18n);
    expect(await recoverTronFreezeAmountForRow(await makeRow(), { ...config, decimals: 18 }, provider())).toMatchObject({ amount: null, lastErrorClass: "evidence_mismatch" });
  });

  it.each([0n, 2_000_000n])("defers stale complete history with reconciled net %s", async (net) => {
    await stubEvidence([
      { timestampMs: FREEZE_MS - 180_000, value: 3_000_000n, direction: "in" }, { timestampMs: FREEZE_MS - 120_000, value: 3_000_000n, direction: "out" },
      ...(net > 0n ? [{ timestampMs: FREEZE_MS - 90_000, value: net, direction: "in" as const }] : []),
    ], { ledgerWatermarkMs: FREEZE_MS - 60_000, consumeLedgerPages: 2 });
    expect(await recoverDefault()).toMatchObject({ amount: null, lastErrorClass: "state_raced", pagesUsed: 2 });
    expect([mBal.mock.calls.length, mDst.mock.calls.length]).toEqual([0, 0]);
  });

  it("accepts history at anchor, defers stale settle, and separates destroy/empty/zero outcomes", async () => {
    await stubInflow(2_000_000n, { ledgerWatermarkMs: ANCHOR_MS });
    expect(await recoverDefault()).toMatchObject({ amount: 2, lastErrorClass: null });
    await stubInflow(2_000_000n, { settleWatermarkMs: SETTLE_MS - 1 });
    expect(await recoverDefault()).toMatchObject({ amount: null, lastErrorClass: "state_raced" });
    await stubEvidence(IN_OUT_3M);
    expect(await recoverDefault()).toMatchObject({ amount: 0, lastErrorClass: null });
    for (const outcome of ["evidence_mismatch", "state_raced"] as const) {
      await stubEvidence(IN_OUT_3M); mDst.mockResolvedValue(destroyRes(outcome)); await expectUnresolved(outcome);
    }
    await stubEvidence([]);
    expect((await recoverDefault()).amount).toBeNull();
  });

  it.each([
    ["treats truncated destroy window as runtime_budget", () => destroyRes("evidence_mismatch", 3, true), "runtime_budget"],
    ["keeps destroy on final budget page deterministic", () => destroyRes("evidence_mismatch", 3), "evidence_mismatch"],
  ] as const)("%s", async (_t, destroy, cls) => {
    await stubEvidence(IN_OUT_3M); mDst.mockResolvedValue(destroy());
    expect(await recoverTronFreezeAmountForRow(await makeRow(), config, provider(), { pagesRemaining: 3 })).toMatchObject({ amount: null, lastErrorClass: cls });
  });

  it.each([
    ["rejects a negative freeze balance even if later inflows reconcile", "evidence_mismatch", 1_000_000n, "out", FREEZE_MS + 60_000, 2_000_000n],
    ["treats a transfer inside the freeze millisecond as ambiguous", "ambiguous", 2_000_000n, "in", FREEZE_MS, 10n],
  ] as const)("%s", async (_t, cls, v1, dir, ts2, v2) => {
    await stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value: v1, direction: dir }, { timestampMs: ts2, value: v2, direction: "in" }]);
    await expectUnresolved(cls);
  });

  it("derives the balance held at freeze and excludes later receipts", async () => {
    await stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value: 3_000_000n, direction: "in" }, { timestampMs: FREEZE_MS + 30_000, value: 1_000_000n, direction: "in" }]);
    expect(await recoverDefault()).toMatchObject({ amount: 3, lastErrorClass: null });
  });

  it.each([
    ["ledger mismatch", "evidence_mismatch", { balance: 2_500_000n }],
    ["receipt timestamp mismatch", "evidence_mismatch", { receiptTimestampMs: FREEZE_MS + 1000 }],
    ["landing transfer race", "state_raced", { settleFlows: [{ timestampMs: ANCHOR_MS + 1_000, value: 5n, direction: "in" as const }] }],
    ["unprovable settle window", "state_raced", { settleComplete: false }],
    ["ledger over cap", "history_over_cap", { ledgerComplete: false }],
    ["ledger runtime stop", "runtime_budget", { ledgerComplete: false, ledgerStopped: true }],
  ])("fails closed on %s", async (_t, cls, ev) => { await stubInflow(2_000_000n, ev); await expectUnresolved(cls); });

  it("rejects duplicated transfer records, immature heads, and provider failures while metering pages", async () => {
    const base = { timestampMs: FREEZE_MS - 120_000, value: 3_000_000n, direction: "in" as const };
    const mIn = { timestampMs: FREEZE_MS - 60_000, value: 2_000_000n, direction: "in" as const };
    const mOut = { timestampMs: FREEZE_MS + 30_000, value: 2_000_000n, direction: "out" as const };
    await stubEvidence([base, mIn, mOut, mIn, mOut]); await expectUnresolved("evidence_mismatch");
    await stubInflow(2_000_000n);
    mHead.mockReset().mockResolvedValue({ blockId: "b".repeat(64), blockNumber: FREEZE_BLOCK + 2, timestampMs: FREEZE_MS + 60_000 });
    await expectUnresolved("state_raced");
    mTx.mockRejectedValue(new TronReplayProviderError("provider_http_error", "HTTP 503"));
    await expectUnresolved("provider_http_error");
    const ctx = provider(); await stubInflow(2_000_000n);
    mWin.mockImplementation(async () => { ctx.pagesFetched.count += 2; throw new TronReplayProviderError("provider_http_error", "HTTP 429"); });
    expect(await recoverTronFreezeAmountForRow(await makeRow(), config, ctx)).toMatchObject({ lastErrorClass: "provider_http_error", pagesUsed: 2 });
    expect(ctx.pagesFetched.count).toBe(2);
  });
});

async function expectNoAttempt(row: TronReplayRow, bf: (db: D1Database) => Promise<unknown>) {
  const db = replayDb([row]);
  expect(await bf(db)).toMatchObject({ attempted: 0, resolved: 0, retried: 0, parked: 0 });
  expect(db.getHistory().some((e) => e.sql.includes("amount_attempt_count = COALESCE"))).toBe(false);
  return db;
}

describe("backfillTronBlacklistAmounts", () => {
  const backfill = (db: D1Database, runBudget = makeRunBudget(), trongridApiKey: string | null = "tron-key") =>
    backfillTronBlacklistAmounts(db, { trongridApiKey, limiter: createRateLimiter(1000), runBudget });

  it.each([
    ["ledger", "full", null], ["settle", "full", null], ["ledger", "wrong-account", null], ["settle", "wrong-account", null], ["ledger", "short", null],
    ["ledger", "full", "resolved"], ["ledger", "short", "resolved"], ["ledger", "full", "suppressed"], ["ledger", "short", "suppressed"],
    ["ledger", "full", "permanently_unavailable"], ["ledger", "short", "permanently_unavailable"],
  ] as const)("admits only complete same-account %s evidence (%s, race=%s)", async (win, shape, race) => {
    const actual = await vi.importActual<typeof TronReplayProvider>("../../../lib/blacklist/tron-replay-provider");
    const prep = async () => { await stubInflow(2_000_000n); mWin.mockImplementation(actual.fetchTronTransferWindow); };
    await prep();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const ledger = url.searchParams.get("min_timestamp") === "0", targeted = ledger === (win === "ledger"), account = url.pathname.split("/")[3]!;
      const data = ledger && !url.searchParams.has("fingerprint") ? [{ transaction_id: "initial-inflow", block_timestamp: FREEZE_MS - 60_000, from: "T-Counterparty", to: account, type: "Transfer", value: "2000000" }] : [];
      if (targeted && shape === "full") while (data.length < 200) data.push({ transaction_id: `approval-${data.length}`, block_timestamp: ledger ? FREEZE_MS - 30_000 : ANCHOR_MS + 1, from: account, to: "T-Counterparty", type: "Approval", value: "0" });
      let next: string | undefined;
      if (targeted && shape === "wrong-account" && !url.searchParams.has("fingerprint")) { url.pathname = `/v1/accounts/${config.contractAddress}/transactions/trc20`; url.searchParams.set("fingerprint", "foreign-empty-terminal"); next = url.toString(); }
      return jsonResponse({ success: true, data, meta: { at: SETTLE_MS + 60_000, ...(next ? { links: { next } } : {}) } });
    }));
    const admitted = shape === "short";
    expect(await recoverDefault()).toMatchObject({ amount: admitted ? 2 : null, lastErrorClass: admitted ? null : "provider_null" });

    await prep();
    const row = await makeRow();
    let evBefore: unknown, qBefore: unknown;
    const { sqlite, db } = createLatestSchemaSqlite({ onAll: (sql) => {
      if (!race || !sql.includes("blacklist-tron-replay-candidates")) return;
      sqlite.prepare("UPDATE blacklist_events SET amount_native=?,amount_status=?,suppression_reason=? WHERE id=?")
        .run(race === "resolved" ? 7 : null, race === "suppressed" ? "recoverable_pending" : race, race === "suppressed" ? "operator-reviewed" : null, row.id);
      evBefore = sqlite.prepare("SELECT * FROM blacklist_events WHERE id=?").get(row.id);
      qBefore = sqlite.prepare("SELECT * FROM blacklist_amount_repair_queue WHERE event_id=?").get(row.id);
    } });
    try {
      insertEvent(sqlite, row);
      const result = await backfillTronBlacklistAmounts(db, { trongridApiKey: "tron-key", limiter: provider().limiter, runBudget: makeRunBudget() });
      if (race) {
        expect([sqlite.prepare("SELECT * FROM blacklist_events WHERE id=?").get(row.id), sqlite.prepare("SELECT * FROM blacklist_amount_repair_queue WHERE event_id=?").get(row.id)]).toEqual([evBefore, qBefore]);
        expect(result).toMatchObject({ attempted: 0, resolved: 0, retried: 0, parked: 0 });
        return;
      }
      expect(result).toMatchObject({ attempted: 1, resolved: admitted ? 1 : 0, retried: admitted ? 0 : 1, parked: 0 });
      expect(sqlite.prepare("SELECT amount_native,amount_status,amount_last_error_class FROM blacklist_events WHERE id=?").get(row.id)).toEqual({
        amount_native: admitted ? 2 : null, amount_status: admitted ? "resolved" : "provider_failed", amount_last_error_class: admitted ? null : "provider_null",
      });
      expect(sqlite.prepare("SELECT status,last_error_class FROM blacklist_amount_repair_queue WHERE event_id=?").get(row.id)).toEqual({ status: admitted ? "resolved" : "retry", last_error_class: admitted ? null : "provider_null" });
    } finally { sqlite.close(); }
  });

  it("keeps stale primary history queued without persisting an amount or an attempt", async () => {
    const row = await makeRow();
    await stubEvidence([{ timestampMs: FREEZE_MS - 120_000, value: 3_000_000n, direction: "in" }, { timestampMs: FREEZE_MS - 90_000, value: 3_000_000n, direction: "out" }], { ledgerWatermarkMs: FREEZE_MS - 60_000, consumeLedgerPages: 2 });
    const db = replayDb([row]);
    expect(await backfill(db)).toMatchObject({ attempted: 0, resolved: 0, retried: 0, parked: 0 });
    expect(db.getHistory().filter((e) => e.sql.includes("UPDATE blacklist_events") || e.sql.includes("amount_attempt_count = COALESCE") || e.sql.includes("blacklist-amount-repair-queue-finish"))).toEqual([]);
    expect(mCirc).not.toHaveBeenCalled();
  });

  it.each([
    ["persists a derived replay with provenance, closes the queue row, and reports the circuit outcome", false],
    ["records attempt bookkeeping, a bounded retry, and a provider failure outcome", true],
  ])("%s", async (_t, mismatch) => {
    vi.spyOn(Date, "now").mockReturnValue(1_790_200_000_000);
    await stubInflow(4_500_000n, mismatch ? { balance: 9_000_000n } : {});
    const { sqlite, db } = await pendingDb();
    const res = await backfillTronBlacklistAmounts(db, { trongridApiKey: "tron-key", limiter: provider().limiter, runBudget: makeRunBudget() });
    expect(res).toMatchObject(mismatch ? { attempted: 1, resolved: 0, retried: 1, parked: 0 } : { attempted: 1, resolved: 1, retried: 0, parked: 0 });
    if (mismatch) {
      expect(sqlite.prepare("SELECT amount_native,amount_status,amount_last_error_class,amount_last_provider,amount_attempt_count FROM blacklist_events").get()).toEqual({ amount_native: null, amount_status: "provider_failed", amount_last_error_class: "evidence_mismatch", amount_last_provider: "trongrid", amount_attempt_count: 1 });
      expect(sqlite.prepare("SELECT status,attempt_count,available_at - amount_last_attempted_at AS delay FROM blacklist_amount_repair_queue JOIN blacklist_events ON id = event_id").get()).toEqual({ status: "retry", attempt_count: 1, delay: 300 });
    } else {
      expect(sqlite.prepare("SELECT amount_native,amount_source,amount_status,provenance_source,provenance_observed_at FROM blacklist_events").get()).toEqual({ amount_native: 4.5, amount_source: "derived", amount_status: "resolved", provenance_source: "trongrid-transfer-replay", provenance_observed_at: 1_790_200_000 });
      expect(sqlite.prepare("SELECT status,attempt_count FROM blacklist_amount_repair_queue").get()).toEqual({ status: "resolved", attempt_count: 1 });
    }
    expect(mCirc).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.TRONGRID, true);
  });

  it("parks history_over_cap (then unrecoverable at 2) and keeps ambiguous rows parked for manual review", async () => {
    for (const [att, parked, unrec, qStatus, errCls, aStatus, ambig] of [
      [1, 1, 0, "retry", "history_over_cap", "provider_failed", false],
      [2, 0, 1, "unrecoverable", "history_over_cap", "permanently_unavailable", false],
      [3, 1, 0, "retry", "ambiguous", "ambiguous", true],
    ] as const) {
      const row = await makeRow({ queue_attempt_count: att });
      if (ambig) await stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value: 2_000_000n, direction: "in" }, { timestampMs: FREEZE_MS, value: 10n, direction: "in" }]);
      else await stubInflow(4_500_000n, { ledgerComplete: false });
      const db = mockD1([{ match: "blacklist-tron-replay-candidates", rows: [row as unknown as Record<string, unknown>] }, ...Q_TABLES, { match: "amount_attempt_count = COALESCE", rows: [] }]);
      expect(await backfill(db)).toMatchObject({ attempted: 1, resolved: 0, retried: 0, parked, unrecoverable: unrec });
      const qFin = db.getHistory().find((e) => e.sql.includes("blacklist-amount-repair-queue-finish")), aUp = db.getHistory().find((e) => e.sql.includes("amount_attempt_count = COALESCE"));
      expect([qFin?.binds[0], aUp?.binds[1], aUp?.binds[3]]).toEqual([qStatus, errCls, aStatus]);
      if (parked && !ambig) expect(Number(qFin?.binds[1])).toBeGreaterThan(Date.now() / 1000 + 6 * 24 * 3600);
    }
  });

  it("skips booking attempts on empty queue, chain race, destroy race, stale primary, and young freeze", async () => {
    const emptyDb = mockD1([{ match: "blacklist-tron-replay-candidates", rows: [] }, ...Q_TABLES]);
    expect(await backfill(emptyDb, makeRunBudget(), null)).toMatchObject({ attempted: 0, resolved: 0, retried: 0, parked: 0 });
    expect([emptyDb.getHistory().some((e) => e.sql.includes("blacklist-amount-repair-queue-enqueue")), mTx.mock.calls.length]).toEqual([true, 0]);

    const row = await makeRow();
    await stubEvidence(IN_OUT_3M, { ledgerWatermarkMs: FREEZE_MS - 60_000, consumeLedgerPages: 2 });
    const staleDb = await expectNoAttempt(row, backfill);
    expect([staleDb.getHistory().filter((e) => e.sql.includes("UPDATE blacklist_events") || e.sql.includes("blacklist-amount-repair-queue-finish")), mCirc.mock.calls.length]).toEqual([[], 0]);

    await stubInflow(4_500_000n, { settleFlows: [{ timestampMs: ANCHOR_MS + 1_000, value: 5n, direction: "in" }] });
    await expectNoAttempt(row, backfill); expect(mCirc).not.toHaveBeenCalled();

    await stubEvidence(IN_OUT_3M); mDst.mockResolvedValue(destroyRes("state_raced"));
    await expectNoAttempt(row, backfill); expect(mCirc).not.toHaveBeenCalled();

    await stubInflow(4_500_000n, { anchorTimestampMs: FREEZE_MS + 10 * 60_000 });
    expect((await expectNoAttempt(row, backfill)).getHistory().some((e) => e.sql.includes("blacklist-amount-repair-queue-finish"))).toBe(false);
  });

  it("counts destroy-window pages and clamps row page caps inside the lane budget", async () => {
    const rows = [await makeRow(), await makeRow({ id: `tron-${FREEZE_TX}-2` })], caps: number[] = [];
    let lane: TronReplayProviderContext | undefined;
    await stubEvidence(IN_OUT_3M, { consumeLedgerPages: 110 });
    mDst.mockImplementation(async (ctx, _c, _a, _e, _f, _t, maxP) => {
      if (maxP === undefined) throw new Error("Expected an explicit destroy-window page cap");
      caps.push(maxP); lane = ctx; ctx.pagesFetched.count += 1; return destroyRes("clear", 1);
    });
    expect(await backfill(replayDb(rows, true))).toMatchObject({ attempted: 2, resolved: 2 });
    expect([caps, lane?.pagesFetched.count]).toEqual([[10, 9], 112]);

    const maxP: number[] = [];
    await stubInflow(4_500_000n, { captureMaxPages: maxP, consumeLedgerPages: 100 });
    await backfill(replayDb(rows, true));
    expect([maxP[0], maxP[2], maxP[3]]).toEqual([40, 20, 20]);
  });

  it.each([false, true])("keeps run-capped rows queued (deadline %s)", async (expired) => {
    const rb = makeRunBudget(), maxP: number[] = [], rows = [await makeRow({ id: "tron-heavy" }), await makeRow({ id: "tron-budget-cut", tx_hash: "2".repeat(64) })];
    await stubInflow(4_500_000n, { captureMaxPages: maxP, consumeLedgerPages: 100, ledgerCompleteForCap: (m) => { if (expired && m < 25) rb.deadlineMs = 0; return m >= 25; } });
    const db = replayDb(rows, true);
    expect(await backfill(db, rb)).toMatchObject({ attempted: 1, resolved: 1, retried: 0, parked: 0, runtimeBudgetReached: expired, pageCapReached: !expired });
    expect([maxP, db.getHistory().filter((e) => e.sql.includes("blacklist-amount-repair-queue-finish")).map((e) => e.binds[6]), db.getHistory().some((e) => e.sql.includes("amount_attempt_count = COALESCE") && e.binds.includes("tron-budget-cut"))])
      .toEqual([[40, 20, 20], ["tron-heavy"], false]);
  });

  it.each([true, false])("caps the final settle read (complete %s)", async (settleComplete) => {
    const maxP: number[] = [];
    await stubInflow(4_500_000n, { captureMaxPages: maxP, consumeLedgerPages: 110, settleComplete });
    expect([maxP, (await backfill(replayDb([await makeRow()], true))).pageCapReached === true]).toEqual([[40, 10], !settleComplete]);
  });
});
