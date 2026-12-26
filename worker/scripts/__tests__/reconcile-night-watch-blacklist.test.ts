import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import frozenManifestJson from "../data/night-watch-blacklist-manifest-2026-07-09.json";
import {
  fetchTronPage,
  parseReconciliationArgs,
  runNightWatchBlacklistReconciliation,
  validateFrozenManifest,
  type FrozenManifest,
  type FrozenManifestEvent,
} from "../reconcile-night-watch-blacklist";
import type { RemoteD1Client } from "../lib/remote-d1";
import type { BlacklistSummaryResponse } from "@shared/types/blacklist";
import { CONTRACT_CONFIGS } from "../../src/lib/blacklist-contracts";
import { handleBlacklistSummary, materializeBlacklistSummarySnapshot } from "../../src/lib/blacklist-summary-service";
import { derivedCacheRows, seedDerivedCaches, sqliteRemoteD1 } from "./blacklist-current-balance-maintenance.test-support";

const SCRIPT_NAME = "worker/scripts/reconcile-night-watch-blacklist.ts";
const frozenManifest = frozenManifestJson as FrozenManifest;
const bookmark = "00001d80-000109c2-000050a4-9f8ee3f29d2234f14494a399c6769f35";
const nowMs = frozenManifest.cutoffInclusive + 15 * 60_000;
const expectedApplyRunId = `${frozenManifest.manifestId}:apply:${Math.floor(nowMs / 1000)}`;
const databases = createLatestSchemaFixtureTracker();
afterEach(() => databases.closeAll());

describe("TronGrid retry policy", () => {
  it("uses the existing exponential fallback for malformed Retry-After", async () => {
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((
      ((callback: (...args: unknown[]) => void) => {
        callback();
        return 0 as never;
      }) as unknown as typeof setTimeout
    ));
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "later-ish" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: [] }), { status: 200 }));
    try {
      await expect(fetchTronPage(fetchImpl, "https://api.trongrid.io/v1/test", {}, 1_000))
        .resolves.toEqual({ success: true, data: [] });
      expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

function amountNative(event: FrozenManifestEvent): number | null {
  return event.amountRaw == null ? null : Number(BigInt(event.amountRaw)) / 1_000_000;
}

function balanceProjection(events: readonly FrozenManifestEvent[]): Map<string, { amount: number; source: string }> {
  const latest = new Map<string, FrozenManifestEvent>();
  for (const event of events) latest.set(event.address, event);
  const balances = new Map<string, { amount: number; source: string }>();
  for (const event of latest.values()) {
    if (event.eventType === "unblacklist") continue;
    balances.set(event.address, {
      amount: event.eventType === "destroy" ? amountNative(event)! : 1,
      source: event.eventType === "destroy" ? "destroy_event" : "reconciliation_current_balance",
    });
  }
  return balances;
}

function makeD1(initiallyApplied = false, substituteCursor = false): {
  d1: RemoteD1Client;
  executeStatements: ReturnType<typeof vi.fn>;
  setApplied(value: boolean): void;
} {
  let applied = initiallyApplied;
  const balances = balanceProjection(frozenManifest.events);
  const executeStatements = vi.fn(() => {
    applied = true;
  });
  const d1: RemoteD1Client = {
    query: (<T>(sql: string): T[] => {
      if (sql.includes("FROM blacklist_sync_state")) {
        return [
          {
            config_key: frozenManifest.configKey,
            cursor_value: applied ? frozenManifest.cutoffInclusive : frozenManifest.cursorExclusive,
            last_block: applied ? frozenManifest.cutoffInclusive : frozenManifest.cursorExclusive,
            last_observed_safe_head: frozenManifest.cutoffInclusive,
          },
          ...CONTRACT_CONFIGS.filter((item) => item.chain.chainId === "arbitrum").map((config, index) => ({
            config_key: substituteCursor && index === 0 ? "arbitrum-unrelated" : config.configKey,
            cursor_value: 500_000_000 + index,
            last_block: 500_000_000 + index,
            last_observed_safe_head: 500_000_000 + index,
          })),
        ] as T[];
      }
      if (sql.includes("FROM blacklist_current_balances")) {
        if (!applied) return [];
        const requestedAddresses = new Set(
          [...sql.matchAll(/'(0x[a-f0-9]{40})'/gi)].map((match) => match[1]!.toLowerCase()),
        );
        return [...balances]
          .filter(([address]) => requestedAddresses.has(address.toLowerCase()))
          .map(([address, balance]) => ({
            address,
            amount_native: balance.amount,
            amount_usd: balance.amount,
            source: balance.source,
            config_key: frozenManifest.configKey,
            contract_address: frozenManifest.contractAddress,
          })) as T[];
      }
      if (sql.includes("FROM blacklist_events")) {
        if (!applied) return [];
        return frozenManifest.events.map((event) => ({
          id: event.id,
          tx_hash: event.txHash,
          event_type: event.eventType,
          event_signature: event.eventSignature,
          address: event.address,
          block_number: event.blockNumber,
          timestamp: Math.floor(event.blockTimestampMs / 1000),
          amount_native: amountNative(event),
          source_event_index: event.eventIndex,
        })) as T[];
      }
      return [];
    }) as RemoteD1Client["query"],
    queryRaw: () => "[]",
    executeStatements,
  };
  return {
    d1,
    executeStatements,
    setApplied: (value) => {
      applied = value;
    },
  };
}

function options(apply: boolean) {
  return {
    apply,
    help: false,
    database: "stablecoin-db",
    timeoutMs: 1_000,
    timeTravelBookmark: apply ? bookmark : null,
    trongridApiKey: null,
    balanceProviderUrl: null,
  };
}

function dependencies(d1: RemoteD1Client) {
  return {
    d1,
    now: () => nowMs,
    loadFrozenEvents: async () => frozenManifest.events,
    loadTailEvents: async () => frozenManifest.events,
    loadBalanceAmounts: async () => new Map(frozenManifest.events.map((event) => [event.address, 1])),
    verifyBookmark: vi.fn(() => true),
  };
}

describe("Night Watch blacklist reconciliation", () => {
  it.each([
    ["unblacklist", false], ["unblacklist", true], ["destroy", false], ["destroy", true],
  ] as const)("uses numeric transaction-local indexes for blacklist then %s (reversed=%s)", async (eventType, reversed) => {
    const { d1 } = makeD1();
    const txHash = "e".repeat(64);
    const address = "0x" + "ee".repeat(20);
    const base = {
      txHash, address, blockNumber: frozenManifest.events[frozenManifest.events.length - 1]!.blockNumber + 1,
      blockTimestampMs: frozenManifest.cutoffInclusive, eventSignature: "test",
    };
    const pair: FrozenManifestEvent[] = [
      { ...base, id: `tron-${txHash}-2`, eventIndex: 2, eventType: "blacklist", amountRaw: null },
      { ...base, id: `tron-${txHash}-10`, eventIndex: 10, eventType, amountRaw: eventType === "destroy" ? "2000000" : null },
    ];
    const summary = await runNightWatchBlacklistReconciliation(options(false), {
      ...dependencies(d1),
      loadTailEvents: async () => [...frozenManifest.events, ...(reversed ? pair.reverse() : pair)],
    });
    expect(summary.status).toBe("ready");
  });

  it.each([false, true])("refuses conflicting cross-transaction state without confirmed positions (reversed=%s)", async (reversed) => {
    const { d1 } = makeD1();
    const address = "0x" + "ee".repeat(20);
    const pair: FrozenManifestEvent[] = ["blacklist", "unblacklist"].map((eventType, index) => ({
      id: `tron-${String(index).repeat(64)}-${index}`, txHash: String(index).repeat(64),
      eventIndex: index, eventType: eventType as FrozenManifestEvent["eventType"],
      eventSignature: "test", address, amountRaw: null,
      blockNumber: frozenManifest.events[frozenManifest.events.length - 1]!.blockNumber + 1,
      blockTimestampMs: frozenManifest.cutoffInclusive,
    }));
    await expect(runNightWatchBlacklistReconciliation(options(false), {
      ...dependencies(d1),
      loadTailEvents: async () => [...frozenManifest.events, ...(reversed ? pair.reverse() : pair)],
      loadBalanceAmounts: async () => new Map([...frozenManifest.events.map((event) => [event.address, 1] as const), [address, 1]]),
    })).rejects.toThrow(/ambiguous Tron cross-transaction order/);
  });

  it.each([false, true])("folds transaction-local destroy amounts before comparing mixed transactions (reversed=%s)", async (reversed) => {
    const { d1 } = makeD1(true);
    const address = "0x" + "ee".repeat(20);
    const query = d1.query;
    d1.query = <T>(sql: string): T[] => [
      ...query<T>(sql),
      ...(sql.includes("FROM blacklist_current_balances") && sql.includes(address) ? [{
        address, amount_native: 2, amount_usd: 2, source: "destroy_event",
        config_key: frozenManifest.configKey, contract_address: frozenManifest.contractAddress,
      } as T] : []),
    ];
    const events: FrozenManifestEvent[] = [
      ["e", 2, "1000000"], ["a", 5, "2000000"], ["e", 10, "2000000"],
    ].map(([hash, index, amount]) => ({
      id: `tron-${String(hash).repeat(64)}-${index}`, txHash: String(hash).repeat(64),
      eventIndex: Number(index), amountRaw: String(amount), address, eventType: "destroy",
      eventSignature: "test", blockNumber: frozenManifest.events[frozenManifest.events.length - 1]!.blockNumber + 1,
      blockTimestampMs: frozenManifest.cutoffInclusive,
    }));
    const deps = {
      ...dependencies(d1),
      loadTailEvents: async () => [...frozenManifest.events, ...(reversed ? [...events].reverse() : events)],
    };
    const summary = await runNightWatchBlacklistReconciliation(options(false), deps);
    expect(summary.samples.balanceMismatches.some((message) => message.includes(address))).toBe(false);
    events[1]!.amountRaw = "3000000";
    await expect(runNightWatchBlacklistReconciliation(options(false), deps))
      .rejects.toThrow(/ambiguous Tron cross-transaction destroy amounts/);
  });

  it("pins the exact audited manifest contract", () => {
    expect(() => validateFrozenManifest()).not.toThrow();
    expect(frozenManifest.expected).toEqual({
      eventCount: 86,
      byEventType: { blacklist: 72, unblacklist: 3, destroy: 11 },
      destroyedAmountRaw: "8874287612325",
      destroyedAmountNative: "8874287.612325",
    });
    expect(new Set(frozenManifest.events.map((event) => event.id)).size).toBe(86);
  });

  it("defaults to dry-run and requires a bookmark for mutation", () => {
    expect(parseReconciliationArgs([])).toMatchObject({ apply: false, timeTravelBookmark: null });
    expect(() => parseReconciliationArgs(["--execute", "--confirm", SCRIPT_NAME])).toThrow(/time-travel-bookmark/);
    expect(
      parseReconciliationArgs(["--execute", "--confirm", SCRIPT_NAME, "--time-travel-bookmark", bookmark]),
    ).toMatchObject({ apply: true, timeTravelBookmark: bookmark });
  });

  it("performs a read-only manifest, balance, and frontier dry-run", async () => {
    const { d1, executeStatements } = makeD1();
    const summary = await runNightWatchBlacklistReconciliation(options(false), dependencies(d1));

    expect(summary).toMatchObject({
      mode: "dry-run",
      status: "ready",
      expectedEventCount: 86,
      upstreamFrozenEventCount: 86,
      presentEventCount: 0,
      insertedEventCount: 0,
      missingEventCount: 86,
      destroyedAmountExpectedRaw: "8874287612325",
    });
    expect(executeStatements).not.toHaveBeenCalled();
  });

  it.each([false, true])("requires each configured Arbitrum frontier (apply=%s)", async (apply) => {
    const { d1 } = makeD1(true, true);
    expect(await runNightWatchBlacklistReconciliation(options(apply), dependencies(d1))).toMatchObject({
      status: apply ? "failed" : "blocked", unresolvedManifestGapCount: 1,
    });
  });

  it("applies only idempotent targeted writes and verifies exact parity", async () => {
    const { d1, executeStatements } = makeD1();
    const outOfManifestTailEvent: FrozenManifestEvent = {
      id: `tron-${"f".repeat(64)}-0`,
      eventType: "unblacklist",
      eventSignature: "RemovedBlackList(address)",
      txHash: "f".repeat(64),
      eventIndex: 0,
      blockNumber: frozenManifest.events[frozenManifest.events.length - 1]!.blockNumber + 1,
      blockTimestampMs: frozenManifest.cutoffInclusive,
      address: "0x00000000000000000000000000000000000000ff",
      amountRaw: null,
    };
    const deps = {
      ...dependencies(d1),
      loadTailEvents: async () => [...frozenManifest.events, outOfManifestTailEvent],
    };
    const summary = await runNightWatchBlacklistReconciliation(options(true), deps);

    expect(summary).toMatchObject({
      mode: "apply",
      status: "verified",
      bookmarkVerified: true,
      presentEventCount: 86,
      insertedEventCount: 86,
      missingEventCount: 0,
      duplicateIdentityCount: 0,
      identityConflictCount: 0,
      destroyedAmountActualRaw: "8874287612325",
      unresolvedManifestGapCount: 0,
      tron: { atSafeHead: true },
      arbitrum: { configCount: 11, atSafeHeadCount: 11 },
    });
    expect(deps.verifyBookmark).toHaveBeenCalledTimes(2);
    expect(executeStatements).toHaveBeenCalledTimes(2);
    const mutationStatements = executeStatements.mock.calls[0]?.[0] as string[];
    expect(mutationStatements.filter((sql) => sql.includes("INSERT INTO blacklist_events"))).toHaveLength(87);
    expect(mutationStatements.some((sql) => sql.includes("night-watch-reconciliation:trongrid"))).toBe(true);
    expect(mutationStatements.join("\n")).not.toContain("DELETE FROM blacklist_events");
    expect(mutationStatements.join("\n")).not.toContain("DELETE FROM blacklist_current_balances");
    expect(summary.runId).toBe(expectedApplyRunId);
    expect(JSON.stringify(summary)).not.toContain(bookmark);

    const { sqlite } = databases.open();
    sqlite.exec("ALTER TABLE blacklist_events DROP COLUMN amount");
    for (const statement of mutationStatements) sqlite.exec(statement);
    const finalStatements = executeStatements.mock.calls[1]?.[0] as string[];
    for (const statement of finalStatements) sqlite.exec(statement);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'blacklist:derived-generation'").get()).toBeDefined();
    const stored = sqlite
      .prepare("SELECT COUNT(*) AS count FROM blacklist_events WHERE reconciliation_manifest_id = ?")
      .get(frozenManifest.manifestId) as { count: number };
    expect(stored.count).toBe(86);
    for (const event of frozenManifest.events) {
      const native = amountNative(event);
      const tronReleaseUntracked = native == null && event.eventType === "unblacklist";
      expect(
        sqlite.prepare("SELECT amount_native, amount_usd_at_event, amount_source, amount_status, amount_last_error_class FROM blacklist_events WHERE id = ?").get(event.id),
      ).toEqual({
        amount_native: native,
        amount_usd_at_event: native,
        amount_source: native == null ? "unavailable" : "event",
        amount_status: native == null ? (tronReleaseUntracked ? "permanently_unavailable" : "recoverable_pending") : "resolved",
        amount_last_error_class: tronReleaseUntracked ? "tron_release_amount_not_tracked" : null,
      });
    }
    const tail = sqlite
      .prepare("SELECT reconciliation_manifest_id, reconciliation_run_id FROM blacklist_events WHERE id = ?")
      .get(outOfManifestTailEvent.id) as {
      reconciliation_manifest_id: string | null;
      reconciliation_run_id: string | null;
    };
    expect(tail).toEqual({
      reconciliation_manifest_id: null,
      reconciliation_run_id: expectedApplyRunId,
    });
  });

  it.each([false, true])(
    "invalidates producer caches before authoritative writes, including partial import failure=%s",
    async (failSecondImport) => {
      const { sqlite, db } = databases.open();
      const insertCursor = sqlite.prepare(`INSERT INTO blacklist_sync_state
        (config_key, last_block, cursor_value, last_observed_safe_head) VALUES (?, ?, ?, ?)`);
      insertCursor.run(frozenManifest.configKey, frozenManifest.cursorExclusive, frozenManifest.cursorExclusive, frozenManifest.cutoffInclusive);
      for (const config of CONTRACT_CONFIGS.filter((item) => item.chain.chainId === "arbitrum")) {
        insertCursor.run(config.configKey, 500_000_000, 500_000_000, 500_000_000);
      }
      seedDerivedCaches(sqlite);
      const now = Math.floor(nowMs / 1000);
      await materializeBlacklistSummarySnapshot(db, now, now);
      const before = await (await handleBlacklistSummary(db)).json() as BlacklistSummaryResponse;
      expect(before.totalEvents).toBe(0);
      const { d1 } = sqliteRemoteD1(sqlite, failSecondImport ? { failChunk: 2, batchSize: 5 } : {});
      const run = runNightWatchBlacklistReconciliation(options(true), dependencies(d1));
      if (failSecondImport) {
        await expect(run).rejects.toThrow("simulated import failure");
      } else {
        expect((await run).status).toBe("verified");
      }
      expect(derivedCacheRows(sqlite)).toEqual([]);
      const persisted = sqlite.prepare("SELECT COUNT(*) AS count FROM blacklist_events").get() as { count: number };
      expect(persisted.count).toBe(failSecondImport ? 3 : 86);
      const after = await (await handleBlacklistSummary(db)).json() as BlacklistSummaryResponse;
      expect(after.totalEvents).toBe(persisted.count);
      if (!failSecondImport) {
        const balances = sqlite.prepare("SELECT SUM(amount_usd) AS total, COUNT(*) AS count FROM blacklist_current_balances")
          .get() as { total: number; count: number };
        expect(after.stats.trackedFrozenTotal).toBeCloseTo(balances.total);
        expect(after.stats.trackedAddressCount).toBe(balances.count);
      }
    },
  );

  it.each(["amount_native", "observed_at", "last_attempted_at"] as const)(
    "preserves a concurrent change to %s without overwriting it",
    async (field) => {
    const { d1, executeStatements } = makeD1();
    await runNightWatchBlacklistReconciliation(options(true), dependencies(d1));
    const mutationStatements = executeStatements.mock.calls[0]?.[0] as string[];
    const balanceStatement = mutationStatements.find((sql) => sql.includes("INSERT INTO blacklist_current_balances"));
    const { sqlite } = databases.open();
      sqlite.exec(balanceStatement!);
      const inserted = sqlite
        .prepare("SELECT id, observed_at, last_attempted_at FROM blacklist_current_balances LIMIT 1")
        .get() as { id: string; observed_at: number; last_attempted_at: number };
      sqlite.prepare(`UPDATE blacklist_current_balances SET ${field} = ${field} + 1 WHERE id = ?`).run(inserted.id);
      const before = sqlite.prepare("SELECT * FROM blacklist_current_balances WHERE id = ?").get(inserted.id);
      sqlite.exec(balanceStatement!);
      expect(sqlite.prepare("SELECT * FROM blacklist_current_balances WHERE id = ?").get(inserted.id)).toEqual(before);
  });

  it.each([
    ["amount_native", 999], ["amount_usd", 999], ["source", "wrong-source"],
    ["contract_address", "wrong-contract"], ["config_key", "wrong-config"],
  ])("rejects independently corrupted %s replay parity", async (field, value) => {
    const fixture = makeD1();
    const originalQuery = fixture.d1.query;
    fixture.d1.query = (<T>(sql: string): T[] => {
      const rows = originalQuery<T>(sql);
      if (sql.includes("FROM blacklist_current_balances") && fixture.executeStatements.mock.calls.length > 0) {
        const balances = rows as Array<Record<string, unknown>>;
        if (balances[0]) balances[0][field] = value;
      }
      return rows;
    }) as RemoteD1Client["query"];

    const summary = await runNightWatchBlacklistReconciliation(options(true), dependencies(fixture.d1));

    expect(summary.status).toBe("failed");
    expect(summary.balanceReplayMatchingCount).toBeLessThan(summary.balanceReplayExpectedCount);
    expect(summary.unresolvedManifestGapCount).toBeGreaterThan(0);
    expect(summary.samples.balanceMismatches).not.toEqual([]);
  });


  it("is idempotent when every frozen identity already exists", async () => {
    const { d1 } = makeD1(true);
    const summary = await runNightWatchBlacklistReconciliation(options(true), dependencies(d1));

    expect(summary.status).toBe("verified");
    expect(summary.insertedEventCount).toBe(0);
    expect(summary.presentEventCount).toBe(86);
    expect(summary.missingEventCount).toBe(0);
  });

  it("refuses mutation when the supplied bookmark is not current", async () => {
    const { d1, executeStatements } = makeD1();
    const deps = { ...dependencies(d1), verifyBookmark: vi.fn(() => false) };

    await expect(runNightWatchBlacklistReconciliation(options(true), deps)).rejects.toThrow(/bookmark/);
    expect(executeStatements).not.toHaveBeenCalled();
  });

  it("refuses upstream drift before reading or writing D1", async () => {
    const { d1, executeStatements } = makeD1();
    const drifted = frozenManifest.events.slice(1);

    await expect(
      runNightWatchBlacklistReconciliation(options(false), {
        ...dependencies(d1),
        loadFrozenEvents: async () => drifted,
      }),
    ).rejects.toThrow(/no longer match/);
    expect(executeStatements).not.toHaveBeenCalled();
  });
});
