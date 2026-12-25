import { jsonResponse } from "@shared/test-utils/mock-fetch";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/blacklist/tron-replay-provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/blacklist/tron-replay-provider")>()),
  fetchTronHeadBlock: vi.fn(),
  fetchTronRawTokenBalance: vi.fn(),
  fetchTronTransactionInfo: vi.fn(),
  fetchTronTransferWindow: vi.fn(),
  fetchTronDestroyWindowClear: vi.fn(),
}));
vi.mock("../../../lib/circuit-breaker", () => ({
  recordOutcomeSafe: vi.fn().mockResolvedValue(null),
}));

import {
  backfillTronBlacklistAmounts,
  recoverTronFreezeAmountForRow,
  resolveQueueOutcomeForFailure,
  sumSignedTransfers,
  type TronReplayRow,
} from "../../../lib/blacklist/tron-amount-recovery";
import {
  TronReplayProviderError,
  fetchTronHeadBlock,
  fetchTronRawTokenBalance,
  fetchTronTransactionInfo,
  fetchTronTransferWindow,
  fetchTronDestroyWindowClear,
  type TronReplayProviderContext,
  type TronTransferWindow,
} from "../../../lib/blacklist/tron-replay-provider";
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

const TRON_USDT_CONFIG_ID = "tron-tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t";
const FREEZE_ADDRESS = "0x6f566c6d608550fb50c9365bdb6665e1c8e53caa";
const FREEZE_TX = "0f5dc79bc6b27530e8bd50f89d256146d3186b13f053cc6fb52791eaac3335e6";
const FREEZE_BLOCK = 86_476_871;
const FREEZE_SECONDS = 1_790_102_928;
const FREEZE_MS = FREEZE_SECONDS * 1000;
const ANCHOR_MS = FREEZE_MS + 20 * 60_000;
const SETTLE_HEAD_MS = ANCHOR_MS + 3_000;

const resolvedConfig = getBlacklistConfigByKey(TRON_USDT_CONFIG_ID);
if (!resolvedConfig) throw new Error("Tron USDT config missing from the registry");
const config = resolvedConfig;
const resolvedFreezeTopic = config.events.find((event) => event.eventType === "blacklist" && !event.hasAmount)?.topicHash;
if (!resolvedFreezeTopic) throw new Error("Tron USDT blacklist topic missing from the registry");
const freezeTopic = resolvedFreezeTopic;

type Flow = { timestampMs: number; value: bigint; direction: "in" | "out" };

async function makeRow(overrides: Partial<TronReplayRow> = {}): Promise<TronReplayRow> {
  return {
    ...makePendingBlacklistRow({ chain_id: "tron", chain_name: "Tron" }),
    id: `tron-${FREEZE_TX}-1`,
    stablecoin: "USDT",
    event_type: "blacklist",
    address: FREEZE_ADDRESS,
    tx_hash: FREEZE_TX,
    block_number: FREEZE_BLOCK,
    timestamp: FREEZE_SECONDS,
    config_key: TRON_USDT_CONFIG_ID,
    contract_address: config.contractAddress,
    provenance_source: null,
    provenance_observed_at: null,
    queue_attempt_count: 0,
    ...overrides,
  };
}

function provider() {
  return {
    apiKey: "tron-key",
    limiter: <T,>(fn: () => Promise<T>) => fn(),
    budget: createBudget(1000),
    pagesFetched: { count: 0 },
  };
}

function destroyResult(outcome: "clear" | "evidence_mismatch" | "state_raced" | "runtime_budget", pagesFetched = 1, capExceeded?: true) {
  return {
    outcome,
    observation: { urls: [], watermarkMs: SETTLE_HEAD_MS + 60_000, pagesFetched, outcome },
    ...(capExceeded ? { capExceeded } : {}),
  };
}

interface StubOptions {
  settleFlows?: Flow[];
  balance?: bigint;
  ledgerComplete?: boolean;
  /** Cap-dependent completeness: overrides `ledgerComplete` per read. */
  ledgerCompleteForCap?: (maxPages: number) => boolean;
  ledgerStopped?: boolean;
  ledgerWatermarkMs?: number;
  settleComplete?: boolean;
  settleStopped?: boolean;
  settleWatermarkMs?: number;
  receiptTimestampMs?: number;
  anchorTimestampMs?: number;
  settleHeadTimestampMs?: number;
  captureMaxPages?: number[];
  consumeLedgerPages?: number;
}

/** 3 USDT in, then the same 3 USDT out, both before the freeze. */
const IN_THEN_OUT_3M: Flow[] = [
  { timestampMs: FREEZE_MS - 120_000, value: 3_000_000n, direction: "in" },
  { timestampMs: FREEZE_MS - 60_000, value: 3_000_000n, direction: "out" },
];

function stubPreFreezeInflow(value: bigint, overrides?: StubOptions) {
  return stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value, direction: "in" }], overrides);
}

async function stubEvidence(flows: Flow[], overrides: StubOptions = {}) {
  const account = await tronHexAddressToBase58(FREEZE_ADDRESS);
  const tokenHex = await tronBase58ToHex(config.contractAddress);
  if (!account || !tokenHex) throw new Error("address encoding unavailable");
  const counterparty = "T-Counterparty";
  const toTransfers = (source: Flow[]) =>
    source.map((flow) => ({
      // Identity keyed on flow content, so repeating a flow repeats its identity
      // exactly the way a duplicated provider record does.
      transactionId: `tx-${flow.direction}-${flow.timestampMs}-${flow.value}`,
      timestampMs: flow.timestampMs,
      from: flow.direction === "in" ? counterparty : account,
      to: flow.direction === "in" ? account : counterparty,
      value: flow.value,
    }));
  const net = (source: Flow[]) =>
    source.reduce((total, flow) => total + (flow.direction === "in" ? flow.value : -flow.value), BigInt(0));
  const anchorMs = overrides.anchorTimestampMs ?? ANCHOR_MS;
  const settleHeadMs = overrides.settleHeadTimestampMs ?? (anchorMs + 3_000);

  vi.mocked(fetchTronTransactionInfo).mockResolvedValue({
    blockNumber: FREEZE_BLOCK,
    timestampMs: overrides.receiptTimestampMs ?? FREEZE_MS,
    succeeded: true,
    logs: [{
      address: tokenHex.toLowerCase(),
      topics: [freezeTopic, `0x${FREEZE_ADDRESS.slice(2).padStart(64, "0")}`],
    }],
  });
  let headCalls = 0;
  vi.mocked(fetchTronHeadBlock).mockImplementation(async () => {
    const isAnchor = headCalls++ % 2 === 0;
    return isAnchor
      ? { blockId: "a".repeat(64), blockNumber: FREEZE_BLOCK + 400, timestampMs: anchorMs }
      : { blockId: "b".repeat(64), blockNumber: FREEZE_BLOCK + 401, timestampMs: settleHeadMs };
  });
  let ledgerReads = 0;
  vi.mocked(fetchTronTransferWindow).mockImplementation(
    async (_ctx, _account, _contract, minTimestampMs, maxTimestampMs, maxPages): Promise<TronTransferWindow> => {
      overrides.captureMaxPages?.push(maxPages);
      if (minTimestampMs === 0 && maxTimestampMs === anchorMs) {
        ledgerReads++;
        if (ledgerReads === 1) _ctx.pagesFetched.count += overrides.consumeLedgerPages ?? 0;
        return {
          transfers: toTransfers(flows),
          watermarkMs: overrides.ledgerWatermarkMs ?? maxTimestampMs + 60_000,
          complete: overrides.ledgerCompleteForCap?.(maxPages) ?? overrides.ledgerComplete ?? true,
          stopped: overrides.ledgerStopped ?? false,
        };
      }
      if (overrides.settleComplete === false) _ctx.pagesFetched.count += maxPages;
      const settleFlows = overrides.settleFlows ?? [];
      return {
        transfers: toTransfers(settleFlows),
        watermarkMs: overrides.settleWatermarkMs ?? (overrides.settleComplete === false ? settleHeadMs - 1 : maxTimestampMs + 60_000),
        complete: overrides.settleComplete ?? true,
        stopped: overrides.settleStopped ?? false,
      };
    },
  );
  vi.mocked(fetchTronRawTokenBalance).mockResolvedValue(overrides.balance ?? net(flows));
}

function makeRunBudget(overrides: { subrequestLimit?: number; deadlineMs?: number } = {}) {
  return {
    subrequestBudget: createBudget(overrides.subrequestLimit ?? 1000),
    deadlineMs: overrides.deadlineMs ?? Date.now() + 60_000,
    minimumConfigWindowMs: 0,
  };
}

const fixtures = createLatestSchemaFixtureTracker();
async function pendingDb() {
  const row = await makeRow();
  const fixture = fixtures.open();
  fixture.sqlite.prepare(`INSERT INTO blacklist_events
    (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
     timestamp, explorer_tx_url, explorer_address_url, contract_address, config_key)
    VALUES (?, 'USDT', 'tron', 'Tron', 'blacklist', ?, ?, ?, ?, '', '', ?, ?)`)
    .run(row.id, row.address, row.tx_hash, row.block_number, row.timestamp, config.contractAddress, TRON_USDT_CONFIG_ID);
  return fixture;
}

const QUEUE_TABLES = [
  { match: "blacklist-amount-repair-queue-enqueue", rows: [] },
  { match: "blacklist-amount-repair-queue-reconcile-resolved", rows: [] },
  { match: "blacklist-amount-repair-queue-finish", rows: [] },
  { match: "price_cache", rows: [], first: null, allowUnused: true },
];

function replayQueueDb(rows: TronReplayRow[], checkZeroRows = false) {
  return mockD1([
    { match: "blacklist-tron-replay-candidates", rows: rows as unknown as Record<string, unknown>[] },
    ...QUEUE_TABLES,
    ...(checkZeroRows ? [{ match: "amount_native = ?", rows: [] }] : []),
  ]);
}


beforeEach(() => {
  vi.mocked(fetchTronTransactionInfo).mockReset();
  vi.mocked(fetchTronHeadBlock).mockReset();
  vi.mocked(fetchTronTransferWindow).mockReset();
  vi.mocked(fetchTronRawTokenBalance).mockReset();
  vi.mocked(fetchTronDestroyWindowClear).mockReset().mockResolvedValue(destroyResult("clear"));
  vi.mocked(recordOutcomeSafe).mockClear().mockResolvedValue(null);
});

afterEach(() => {
  fixtures.closeAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Replays the default freeze row through the default config and provider. */
const recoverDefaultRow = async () => recoverTronFreezeAmountForRow(await makeRow(), config, provider());

async function expectUnresolved(errorClass: string) {
  const recovery = await recoverDefaultRow();
  expect(recovery.amount).toBeNull();
  expect(recovery.lastErrorClass).toBe(errorClass);
}

describe("proven-zero repair queue", () => {
  it("closes proved zeroes without re-enqueuing them as legacy derived zeroes", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE blacklist_events(id, event_type, amount_source, amount_native, amount_status, provenance_source,
          amount_last_error_class, amount_last_attempted_at, suppression_reason, chain_id DEFAULT 'tron');
        CREATE TABLE blacklist_amount_repair_queue(event_id PRIMARY KEY, status, priority, reason, available_at, created_at, updated_at, last_error_class, completed_at);
        INSERT INTO blacklist_events(id, event_type, amount_source, amount_native, amount_status, provenance_source) VALUES
          ('zero', 'blacklist', 'derived', 0, 'resolved', 'trongrid-transfer-replay-zero'),
          ('cli-zero', 'blacklist', 'derived', 0, 'resolved', 'trongrid-transfer-replay-zero:hash'),
          ('legacy', 'blacklist', 'derived', 0, 'resolved', NULL);
        INSERT INTO blacklist_amount_repair_queue(event_id,status) VALUES ('zero','retry');`);
      const db = { prepare: (sql: string) => ({
        bind: (...values: number[]) => ({ run: async () => sqlite.prepare(sql).run(...values) }),
      }) } as unknown as D1Database;
      await refreshBlacklistAmountRepairQueue(db, 1_790_000_000);
      expect(sqlite.prepare("SELECT event_id,status FROM blacklist_amount_repair_queue ORDER BY event_id").all())
        .toEqual([{ event_id: "legacy", status: "pending" }, { event_id: "zero", status: "resolved" }]);
    } finally {
      sqlite.close();
    }
  });
});

describe("sumSignedTransfers", () => {
  it("nets only transfers at or before the bound and flags boundary ambiguity", () => {
    const ledger = [
      { transactionId: "a", timestampMs: 1_000, from: "T1", to: "account", value: BigInt(500) },
      { transactionId: "b", timestampMs: 2_000, from: "account", to: "T1", value: BigInt(200) },
      { transactionId: "c", timestampMs: 3_000, from: "account", to: "T1", value: BigInt(100) },
      { transactionId: "d", timestampMs: 3_000, from: "T1", to: "T2", value: BigInt(7) },
    ];
    const sum = sumSignedTransfers(ledger, "account", 3_000);
    expect(sum.net).toBe(BigInt(200));
    expect(sum.atBoundaryTransfers).toBe(1);
    expect(sum.unrelatedTransfers).toBe(1);
  });
});

describe("resolveQueueOutcomeForFailure", () => {
  it("classifies deterministic unrecoverable, parked, and retryable error classes by prior attempts", () => {
    expect(resolveQueueOutcomeForFailure("provider_unsupported", 0)).toBe("unrecoverable");
    expect(resolveQueueOutcomeForFailure("config_missing", 0)).toBe("unrecoverable");
    expect(resolveQueueOutcomeForFailure("ambiguous_config", 0)).toBe("unrecoverable");
    expect(resolveQueueOutcomeForFailure("evidence_mismatch", 0)).toBe("retry");
    expect(resolveQueueOutcomeForFailure("evidence_mismatch", 1)).toBe("unrecoverable");
    expect(resolveQueueOutcomeForFailure("history_over_cap", 0)).toBe("park");
    expect(resolveQueueOutcomeForFailure("history_over_cap", 1)).toBe("park");
    expect(resolveQueueOutcomeForFailure("history_over_cap", 2)).toBe("unrecoverable");
    expect(resolveQueueOutcomeForFailure("ambiguous", 0)).toBe("park");
    expect(resolveQueueOutcomeForFailure("ambiguous", 5)).toBe("park");
    expect(resolveQueueOutcomeForFailure("provider_http_error", 3)).toBe("retry");
  });
});

describe("recoverTronFreezeAmountForRow", () => {
  it.each(["0x", "41", "base58"])("proves the same historical freeze through the accepted %s address form", async (format) => {
    await stubPreFreezeInflow(2_000_000n);
    const address = format === "base58" ? await tronHexAddressToBase58(FREEZE_ADDRESS)
      : format === "41" ? `41${FREEZE_ADDRESS.slice(2)}` : FREEZE_ADDRESS;
    expect(address).not.toBeNull();
    expect(await recoverTronFreezeAmountForRow(await makeRow({ address: address! }), config, provider()))
      .toMatchObject({ amount: 2, lastErrorClass: null });
  });

  it("scales an ordinary 18-decimal USD1 balance before enforcing output range", async () => {
    await stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value: 10n ** 18n, direction: "in" }]);
    expect(await recoverTronFreezeAmountForRow(await makeRow(), { ...config, decimals: 18, stablecoin: "USD1" }, provider()))
      .toMatchObject({ amount: 1, lastErrorClass: null });
  });

  it("matches unindexed and bool-direction Tron receipt freeze logs", async () => {
    const tokenHex = (await tronBase58ToHex(config.contractAddress))!.toLowerCase();
    const addrWord = `0x${FREEZE_ADDRESS.slice(2).padStart(64, "0")}`;
    const boolTopic = `0x${"9".repeat(64)}`;
    const boolCfg = { ...config, events: [{ signature: "Blacklisted(address,bool)", topicHash: boolTopic, eventType: "blacklist" as const, hasAmount: false, eventTypeFromDataBoolIndex: 0 }] };
    for (const [cfg, topics, data, expected] of [
      [config, [freezeTopic], addrWord, 5],
      [boolCfg, [boolTopic, addrWord], `0x${"0".repeat(63)}1`, 5],
      [boolCfg, [boolTopic, addrWord], `0x${"0".repeat(64)}`, null],
    ] as const) {
      await stubPreFreezeInflow(5_000_000n);
      vi.mocked(fetchTronTransactionInfo).mockResolvedValueOnce({ blockNumber: FREEZE_BLOCK, timestampMs: FREEZE_MS, succeeded: true, logs: [{ address: tokenHex, topics: [...topics], data }] });
      expect(await recoverTronFreezeAmountForRow(await makeRow(), cfg, provider()))
        .toMatchObject(expected == null ? { amount: null, lastErrorClass: "evidence_mismatch" } : { amount: expected, lastErrorClass: null });
    }
  });

  it("rejects excessive decimal-scaled output rather than excessive raw units", async () => {
    await stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value: (BigInt(Number.MAX_SAFE_INTEGER) + 100n) * 10n ** 18n, direction: "in" }]);
    expect(await recoverTronFreezeAmountForRow(await makeRow(), { ...config, decimals: 18 }, provider()))
      .toMatchObject({ amount: null, lastErrorClass: "evidence_mismatch" });
  });

  it.each([0n, 2_000_000n])("defers stale complete history with reconciled net %s", async (net) => {
    // Old positive activity returns to zero. A stale index can omit a newer
    // inflow before freeze and equal outflow after unfreeze without changing
    // today's balance, while understating the freeze amount.
    await stubEvidence([
      { timestampMs: FREEZE_MS - 180_000, value: 3_000_000n, direction: "in" },
      { timestampMs: FREEZE_MS - 120_000, value: 3_000_000n, direction: "out" },
      ...(net > 0n ? [{ timestampMs: FREEZE_MS - 90_000, value: net, direction: "in" as const }] : []),
    ], { ledgerWatermarkMs: FREEZE_MS - 60_000, consumeLedgerPages: 2 });
    const recovery = await recoverDefaultRow();
    expect(recovery).toMatchObject({ amount: null, lastErrorClass: "state_raced", pagesUsed: 2 });
    expect(fetchTronRawTokenBalance).not.toHaveBeenCalled();
    expect(fetchTronDestroyWindowClear).not.toHaveBeenCalled();
  });

  it("accepts history at anchor, defers stale settle, and separates destroy/empty/zero outcomes", async () => {
    await stubPreFreezeInflow(2_000_000n, { ledgerWatermarkMs: ANCHOR_MS });
    expect(await recoverDefaultRow()).toMatchObject({ amount: 2, lastErrorClass: null });
    await stubPreFreezeInflow(2_000_000n, { settleWatermarkMs: SETTLE_HEAD_MS - 1 });
    expect(await recoverDefaultRow()).toMatchObject({ amount: null, lastErrorClass: "state_raced" });
    await stubEvidence(IN_THEN_OUT_3M);
    expect(await recoverDefaultRow()).toMatchObject({ amount: 0, lastErrorClass: null });
    for (const outcome of ["evidence_mismatch", "state_raced"] as const) {
      await stubEvidence(IN_THEN_OUT_3M);
      vi.mocked(fetchTronDestroyWindowClear).mockResolvedValue(destroyResult(outcome));
      await expectUnresolved(outcome);
    }
    await stubEvidence([]);
    expect((await recoverDefaultRow()).amount).toBeNull();
  });

  it.each([
    ["treats truncated destroy window as runtime_budget", () => destroyResult("evidence_mismatch", 3, true), "runtime_budget"],
    ["keeps destroy on final budget page deterministic", () => destroyResult("evidence_mismatch", 3), "evidence_mismatch"],
  ] as const)("%s", async (_title, destroy, errorClass) => {
    await stubEvidence(IN_THEN_OUT_3M);
    vi.mocked(fetchTronDestroyWindowClear).mockResolvedValue(destroy());
    expect(await recoverTronFreezeAmountForRow(await makeRow(), config, provider(), { pagesRemaining: 3 }))
      .toMatchObject({ amount: null, lastErrorClass: errorClass });
  });

  it.each([
    ["rejects a negative freeze balance even if later inflows reconcile", "evidence_mismatch", 1_000_000n, "out", FREEZE_MS + 60_000, 2_000_000n],
    ["treats a transfer inside the freeze millisecond as ambiguous", "ambiguous", 2_000_000n, "in", FREEZE_MS, 10n],
  ] as const)("%s", async (_title, errorClass, priorValue, direction, timestampMs, laterValue) => {
    await stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value: priorValue, direction }, { timestampMs, value: laterValue, direction: "in" }]);
    await expectUnresolved(errorClass);
  });

  it("derives the balance held at freeze and excludes later receipts", async () => {
    await stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value: 3_000_000n, direction: "in" }, { timestampMs: FREEZE_MS + 30_000, value: 1_000_000n, direction: "in" }]);
    expect(await recoverDefaultRow()).toMatchObject({ amount: 3, lastErrorClass: null });
  });

  it.each([
    ["ledger mismatch", "evidence_mismatch", { balance: 2_500_000n }],
    ["receipt timestamp mismatch", "evidence_mismatch", { receiptTimestampMs: FREEZE_MS + 1000 }],
    ["landing transfer race", "state_raced", { settleFlows: [{ timestampMs: ANCHOR_MS + 1_000, value: 5n, direction: "in" as const }] }],
    ["unprovable settle window", "state_raced", { settleComplete: false }],
    ["ledger over cap", "history_over_cap", { ledgerComplete: false }],
    ["ledger runtime stop", "runtime_budget", { ledgerComplete: false, ledgerStopped: true }],
  ])("fails closed on %s", async (_title, errorClass, evidence) => {
    await stubPreFreezeInflow(2_000_000n, evidence);
    await expectUnresolved(errorClass);
  });

  it("rejects duplicated transfer records, immature heads, and provider failures while metering pages", async () => {
    const base = { timestampMs: FREEZE_MS - 120_000, value: 3_000_000n, direction: "in" as const };
    const mIn = { timestampMs: FREEZE_MS - 60_000, value: 2_000_000n, direction: "in" as const };
    const mOut = { timestampMs: FREEZE_MS + 30_000, value: 2_000_000n, direction: "out" as const };
    await stubEvidence([base, mIn, mOut, mIn, mOut]);
    await expectUnresolved("evidence_mismatch");
    await stubPreFreezeInflow(2_000_000n);
    vi.mocked(fetchTronHeadBlock).mockReset().mockResolvedValue({ blockId: "b".repeat(64), blockNumber: FREEZE_BLOCK + 2, timestampMs: FREEZE_MS + 60_000 });
    await expectUnresolved("state_raced");
    vi.mocked(fetchTronTransactionInfo).mockRejectedValue(new TronReplayProviderError("provider_http_error", "HTTP 503"));
    await expectUnresolved("provider_http_error");
    const ctx = provider();
    await stubPreFreezeInflow(2_000_000n);
    vi.mocked(fetchTronTransferWindow).mockImplementation(async () => { ctx.pagesFetched.count += 2; throw new TronReplayProviderError("provider_http_error", "HTTP 429"); });
    expect(await recoverTronFreezeAmountForRow(await makeRow(), config, ctx)).toMatchObject({ lastErrorClass: "provider_http_error", pagesUsed: 2 });
    expect(ctx.pagesFetched.count).toBe(2);
  });
});

async function expectNoReplayAttempt(row: TronReplayRow, backfill: (db: D1Database) => Promise<unknown>) {
  const db = replayQueueDb([row]);

  const result = await backfill(db);

  expect(result).toMatchObject({ attempted: 0, resolved: 0, retried: 0, parked: 0 });
  expect(db.getHistory().some((entry) => entry.sql.includes("amount_attempt_count = COALESCE"))).toBe(false);
  return db;
}

describe("backfillTronBlacklistAmounts", () => {
  const backfill = (db: D1Database) => backfillTronBlacklistAmounts(db, {
    trongridApiKey: "tron-key",
    limiter: createRateLimiter(1000),
    runBudget: makeRunBudget(),
  });

  it.each([
    ["ledger", "full", null],
    ["settle", "full", null],
    ["ledger", "wrong-account", null],
    ["settle", "wrong-account", null],
    ["ledger", "short", null],
    ["ledger", "full", "resolved"],
    ["ledger", "short", "resolved"],
    ["ledger", "full", "suppressed"],
    ["ledger", "short", "suppressed"],
    ["ledger", "full", "permanently_unavailable"],
    ["ledger", "short", "permanently_unavailable"],
  ] as const)("admits only complete same-account %s evidence (%s, race=%s)", async (window, shape, race) => {
    const actual = await vi.importActual<typeof TronReplayProvider>(
      "../../../lib/blacklist/tron-replay-provider",
    );
    const prepareEvidence = async () => {
      await stubPreFreezeInflow(2_000_000n);
      vi.mocked(fetchTronTransferWindow).mockImplementation(actual.fetchTronTransferWindow);
    };
    await prepareEvidence();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const ledger = url.searchParams.get("min_timestamp") === "0";
      const targeted = ledger === (window === "ledger");
      const account = url.pathname.split("/")[3]!;
      const data = ledger && !url.searchParams.has("fingerprint") ? [{
        transaction_id: "initial-inflow", block_timestamp: FREEZE_MS - 60_000,
        from: "T-Counterparty", to: account, type: "Transfer", value: "2000000",
      }] : [];
      if (targeted && shape === "full") {
        while (data.length < 200) data.push({
          transaction_id: `approval-${data.length}`, block_timestamp: ledger ? FREEZE_MS - 30_000 : ANCHOR_MS + 1,
          from: account, to: "T-Counterparty", type: "Approval", value: "0",
        });
      }
      let next: string | undefined;
      if (targeted && shape === "wrong-account" && !url.searchParams.has("fingerprint")) {
        url.pathname = `/v1/accounts/${config.contractAddress}/transactions/trc20`;
        url.searchParams.set("fingerprint", "foreign-empty-terminal");
        next = url.toString();
      }
      return jsonResponse({
        success: true, data,
        meta: { at: SETTLE_HEAD_MS + 60_000, ...(next ? { links: { next } } : {}) },
      });
    }));
    const admitted = shape === "short";
    expect(await recoverDefaultRow())
      .toMatchObject({ amount: admitted ? 2 : null, lastErrorClass: admitted ? null : "provider_null" });

    await prepareEvidence();
    const row = await makeRow();
    let eventBefore: unknown;
    let queueBefore: unknown;
    const { sqlite, db } = createLatestSchemaSqlite({ onAll: (sql) => {
      if (!race || !sql.includes("blacklist-tron-replay-candidates")) return;
      sqlite.prepare(`UPDATE blacklist_events SET amount_native = ?, amount_status = ?, suppression_reason = ? WHERE id = ?`)
        .run(race === "resolved" ? 7 : null, race === "suppressed" ? "recoverable_pending" : race,
          race === "suppressed" ? "operator-reviewed" : null, row.id);
      eventBefore = sqlite.prepare("SELECT * FROM blacklist_events WHERE id = ?").get(row.id);
      queueBefore = sqlite.prepare("SELECT * FROM blacklist_amount_repair_queue WHERE event_id = ?").get(row.id);
    } });
    try {
      sqlite.prepare(`INSERT INTO blacklist_events
        (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
         timestamp, explorer_tx_url, explorer_address_url, contract_address, config_key)
        VALUES (?, 'USDT', 'tron', 'Tron', 'blacklist', ?, ?, ?, ?, '', '', ?, ?)`)
        .run(row.id, row.address, row.tx_hash, row.block_number, row.timestamp, config.contractAddress, TRON_USDT_CONFIG_ID);
      const result = await backfillTronBlacklistAmounts(db, {
        trongridApiKey: "tron-key", limiter: provider().limiter, runBudget: makeRunBudget(),
      });
      if (race) {
        expect(sqlite.prepare("SELECT * FROM blacklist_events WHERE id = ?").get(row.id)).toEqual(eventBefore);
        expect(sqlite.prepare("SELECT * FROM blacklist_amount_repair_queue WHERE event_id = ?").get(row.id)).toEqual(queueBefore);
        expect(result).toMatchObject({ attempted: 0, resolved: 0, retried: 0, parked: 0 });
        return;
      }
      expect(result).toMatchObject({ attempted: 1, resolved: admitted ? 1 : 0, retried: admitted ? 0 : 1, parked: 0 });
      expect(sqlite.prepare(`SELECT amount_native, amount_status, amount_last_error_class
        FROM blacklist_events WHERE id = ?`).get(row.id)).toEqual({
        amount_native: admitted ? 2 : null,
        amount_status: admitted ? "resolved" : "provider_failed",
        amount_last_error_class: admitted ? null : "provider_null",
      });
      expect(sqlite.prepare(`SELECT status, last_error_class FROM blacklist_amount_repair_queue
        WHERE event_id = ?`).get(row.id)).toEqual({
        status: admitted ? "resolved" : "retry", last_error_class: admitted ? null : "provider_null",
      });
    } finally {
      sqlite.close();
    }
  });

  it("keeps stale primary history queued without persisting an amount or an attempt", async () => {
    const row = await makeRow();
    await stubEvidence([
      { timestampMs: FREEZE_MS - 120_000, value: 3_000_000n, direction: "in" },
      { timestampMs: FREEZE_MS - 90_000, value: 3_000_000n, direction: "out" },
    ], { ledgerWatermarkMs: FREEZE_MS - 60_000, consumeLedgerPages: 2 });
    const db = replayQueueDb([row]);
    const result = await backfillTronBlacklistAmounts(db, {
      trongridApiKey: "tron-key", limiter: createRateLimiter(1000), runBudget: makeRunBudget(),
    });
    expect(result).toMatchObject({ attempted: 0, resolved: 0, retried: 0, parked: 0 });
    const writes = db.getHistory().filter((entry) => entry.sql.includes("UPDATE blacklist_events") ||
      entry.sql.includes("amount_attempt_count = COALESCE") || entry.sql.includes("blacklist-amount-repair-queue-finish"));
    expect(writes).toEqual([]);
    expect(recordOutcomeSafe).not.toHaveBeenCalled();
  });

  it.each([
    ["persists a derived replay with provenance, closes the queue row, and reports the circuit outcome", false],
    ["records attempt bookkeeping, a bounded retry, and a provider failure outcome", true],
  ])("%s", async (_title, mismatch) => {
    vi.spyOn(Date, "now").mockReturnValue(1_790_200_000_000);
    await stubPreFreezeInflow(4_500_000n,
      mismatch ? { balance: 9_000_000n } : {});
    const { sqlite, db } = await pendingDb();
    const result = await backfillTronBlacklistAmounts(db, {
      trongridApiKey: "tron-key", limiter: provider().limiter, runBudget: makeRunBudget(),
    });
    expect(result).toMatchObject(mismatch
      ? { attempted: 1, resolved: 0, retried: 1, parked: 0 }
      : { attempted: 1, resolved: 1, retried: 0, parked: 0 });
    if (mismatch) {
      expect(sqlite.prepare(`SELECT amount_native, amount_status, amount_last_error_class,
        amount_last_provider, amount_attempt_count FROM blacklist_events`).get()).toEqual({
        amount_native: null, amount_status: "provider_failed", amount_last_error_class: "evidence_mismatch",
        amount_last_provider: "trongrid", amount_attempt_count: 1,
      });
      expect(sqlite.prepare(`SELECT status, attempt_count, available_at - amount_last_attempted_at AS delay
        FROM blacklist_amount_repair_queue JOIN blacklist_events ON id = event_id`).get())
        .toEqual({ status: "retry", attempt_count: 1, delay: 300 });
    } else {
      expect(sqlite.prepare(`SELECT amount_native, amount_source, amount_status, provenance_source,
        provenance_observed_at FROM blacklist_events`).get()).toEqual({
        amount_native: 4.5, amount_source: "derived", amount_status: "resolved",
        provenance_source: "trongrid-transfer-replay", provenance_observed_at: 1_790_200_000,
      });
      expect(sqlite.prepare("SELECT status, attempt_count FROM blacklist_amount_repair_queue").get())
        .toEqual({ status: "resolved", attempt_count: 1 });
    }
    expect(recordOutcomeSafe).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.TRONGRID, true);
  });

  it("parks history_over_cap (then unrecoverable at 2) and keeps ambiguous rows parked for manual review", async () => {
    for (const [attempts, parked, unrecoverable, qStatus, errCls, aStatus, ambig] of [
      [1, 1, 0, "retry", "history_over_cap", "provider_failed", false],
      [2, 0, 1, "unrecoverable", "history_over_cap", "permanently_unavailable", false],
      [3, 1, 0, "retry", "ambiguous", "ambiguous", true],
    ] as const) {
      const row = await makeRow({ queue_attempt_count: attempts });
      if (ambig) await stubEvidence([{ timestampMs: FREEZE_MS - 60_000, value: 2_000_000n, direction: "in" }, { timestampMs: FREEZE_MS, value: 10n, direction: "in" }]);
      else await stubPreFreezeInflow(4_500_000n, { ledgerComplete: false });
      const db = mockD1([{ match: "blacklist-tron-replay-candidates", rows: [row as unknown as Record<string, unknown>] }, ...QUEUE_TABLES, { match: "amount_attempt_count = COALESCE", rows: [] }]);
      expect(await backfill(db)).toMatchObject({ attempted: 1, resolved: 0, retried: 0, parked, unrecoverable });
      const qFinish = db.getHistory().find((e) => e.sql.includes("blacklist-amount-repair-queue-finish"));
      const attempt = db.getHistory().find((e) => e.sql.includes("amount_attempt_count = COALESCE"));
      expect([qFinish?.binds[0], attempt?.binds[1], attempt?.binds[3]]).toEqual([qStatus, errCls, aStatus]);
      if (parked && !ambig) expect(Number(qFinish?.binds[1])).toBeGreaterThan(Date.now() / 1000 + 6 * 24 * 3600);
    }
  });

  it("skips booking attempts on empty queue, chain race, destroy race, stale primary, and young freeze", async () => {
    const emptyDb = mockD1([{ match: "blacklist-tron-replay-candidates", rows: [] }, ...QUEUE_TABLES]);
    expect(await backfillTronBlacklistAmounts(emptyDb, { trongridApiKey: null, limiter: createRateLimiter(1000), runBudget: makeRunBudget() }))
      .toMatchObject({ attempted: 0, resolved: 0, retried: 0, parked: 0 });
    expect(emptyDb.getHistory().some((e) => e.sql.includes("blacklist-amount-repair-queue-enqueue"))).toBe(true);
    expect(vi.mocked(fetchTronTransactionInfo)).not.toHaveBeenCalled();

    const row = await makeRow();
    await stubEvidence(IN_THEN_OUT_3M, { ledgerWatermarkMs: FREEZE_MS - 60_000, consumeLedgerPages: 2 });
    const staleDb = await expectNoReplayAttempt(row, backfill);
    expect(staleDb.getHistory().filter((e) => e.sql.includes("UPDATE blacklist_events") || e.sql.includes("blacklist-amount-repair-queue-finish"))).toEqual([]);
    expect(recordOutcomeSafe).not.toHaveBeenCalled();

    await stubPreFreezeInflow(4_500_000n, { settleFlows: [{ timestampMs: ANCHOR_MS + 1_000, value: 5n, direction: "in" }] });
    await expectNoReplayAttempt(row, backfill);
    expect(recordOutcomeSafe).not.toHaveBeenCalled();

    await stubEvidence(IN_THEN_OUT_3M);
    vi.mocked(fetchTronDestroyWindowClear).mockResolvedValue(destroyResult("state_raced"));
    await expectNoReplayAttempt(row, backfill);
    expect(recordOutcomeSafe).not.toHaveBeenCalled();

    await stubPreFreezeInflow(4_500_000n, { anchorTimestampMs: FREEZE_MS + 10 * 60_000 });
    const youngDb = await expectNoReplayAttempt(row, backfill);
    expect(youngDb.getHistory().some((e) => e.sql.includes("blacklist-amount-repair-queue-finish"))).toBe(false);
  });

  it("counts destroy-window pages and clamps row page caps inside the lane budget", async () => {
    const rows = [await makeRow(), await makeRow({ id: `tron-${FREEZE_TX}-2` })];
    const destroyCaps: number[] = [];
    let lane: TronReplayProviderContext | undefined;
    await stubEvidence(IN_THEN_OUT_3M, { consumeLedgerPages: 110 });
    vi.mocked(fetchTronDestroyWindowClear).mockImplementation(async (ctx, _c, _a, _e, _f, _t, maxPages) => {
      if (maxPages === undefined) throw new Error("Expected an explicit destroy-window page cap");
      destroyCaps.push(maxPages); lane = ctx; ctx.pagesFetched.count += 1;
      return destroyResult("clear", 1);
    });
    expect(await backfill(replayQueueDb(rows, true))).toMatchObject({ attempted: 2, resolved: 2 });
    expect([destroyCaps, lane?.pagesFetched.count]).toEqual([[10, 9], 112]);

    const captureMaxPages: number[] = [];
    await stubPreFreezeInflow(4_500_000n, { captureMaxPages, consumeLedgerPages: 100 });
    await backfill(replayQueueDb(rows, true));
    expect([captureMaxPages[0], captureMaxPages[2], captureMaxPages[3]]).toEqual([40, 20, 20]);
  });

  it.each([false, true])("keeps run-capped rows queued (deadline %s)", async (expired) => {
    const runBudget = makeRunBudget(), captureMaxPages: number[] = [];
    const rows = [await makeRow({ id: "tron-heavy" }), await makeRow({ id: "tron-budget-cut", tx_hash: "2".repeat(64) })];
    await stubPreFreezeInflow(4_500_000n, { captureMaxPages, consumeLedgerPages: 100, ledgerCompleteForCap: (m) => { if (expired && m < 25) runBudget.deadlineMs = 0; return m >= 25; } });
    const db = replayQueueDb(rows, true);
    expect(await backfillTronBlacklistAmounts(db, { trongridApiKey: "tron-key", limiter: createRateLimiter(1000), runBudget }))
      .toMatchObject({ attempted: 1, resolved: 1, retried: 0, parked: 0, runtimeBudgetReached: expired, pageCapReached: !expired });
    expect(captureMaxPages).toEqual([40, 20, 20]);
    expect(db.getHistory().filter((e) => e.sql.includes("blacklist-amount-repair-queue-finish")).map((e) => e.binds[6])).toEqual(["tron-heavy"]);
    expect(db.getHistory().some((e) => e.sql.includes("amount_attempt_count = COALESCE") && e.binds.includes("tron-budget-cut"))).toBe(false);
  });

  it.each([true, false])("caps the final settle read (complete %s)", async (settleComplete) => {
    const captureMaxPages: number[] = [];
    await stubPreFreezeInflow(4_500_000n, { captureMaxPages, consumeLedgerPages: 110, settleComplete });
    const result = await backfill(replayQueueDb([await makeRow()], true));
    expect(captureMaxPages).toEqual([40, 10]);
    expect(result.pageCapReached === true).toBe(!settleComplete);
  });
});
