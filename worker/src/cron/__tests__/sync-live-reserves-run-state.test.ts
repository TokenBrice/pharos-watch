import { describe, expect, it } from "vitest";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { computeReserveCompositionOverview } from "../../lib/live-reserves/store";
import { resolveReserveResult } from "../../lib/live-reserves/store-views";
import { selectConfigRecoveryTargets } from "../../lib/live-reserves/config-recovery-targets";
import { beginLiveReserveCheckpoint } from "../../lib/reserve-checkpoint";
import { resolveScheduledSlotPolicy } from "../../lib/scheduled-slot-policy";
import {
  recordDeferredTail,
  selectConfiguredCoinRunQueue,
} from "../sync-live-reserves-run-state";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { breakerKeyForConfig, type ConfiguredCoin, classifyFailure, type ReserveFailureCategory } from "../sync-live-reserves-shared";
import { makeNoopD1 } from "../../test-helpers/noop-d1";

function makeCoin(id: string): ConfiguredCoin {
  return {
    id,
    liveReservesConfig: {
      adapter: "test-adapter",
      version: 1,
      semantics: "dynamic-mix",
      evidence: "independent",
      inputs: {
        primary: { kind: "static-json", value: {} },
      },
    },
  } as unknown as ConfiguredCoin;
}

function createDeferredStateHarness() {
  const sqlite = createLatestSchemaSqlite().sqlite;
  return { sqlite, db: createSqliteD1(sqlite) };
}

function makeBatchRecordingDb(
  batchSizes: number[],
  history: Array<{ sql: string; binds: unknown[] }> = [],
  batchError?: Error,
): D1Database {
  return makeNoopD1({
    prepare: (sql: string) => ({
      bind: (...binds: unknown[]) => ({
        sql,
        binds,
        run: async () => {
          history.push({ sql, binds });
          return { success: true, meta: { changes: 1 } };
        },
        first: async () => {
          history.push({ sql, binds });
          return null;
        },
      }),
    }),
    batch: async (statements: D1PreparedStatement[]) => {
      batchSizes.push(statements.length);
      if (batchError) throw batchError;
      for (const statement of statements as unknown as Array<{ sql: string; binds: unknown[] }>) {
        history.push({ sql: statement.sql, binds: statement.binds });
      }
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    },
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
  });
}


describe("selectConfiguredCoinRunQueue", () => {
  it("starts from the saved cursor when the coin is still configured", () => {
    const coins = [makeCoin("coin-a"), makeCoin("coin-b"), makeCoin("coin-c")];

    expect(selectConfiguredCoinRunQueue(coins, "coin-b").map((coin) => coin.id)).toEqual(["coin-b", "coin-c"]);
  });

  it("falls back to the full queue when the cursor is absent or stale", () => {
    const coins = [makeCoin("coin-a"), makeCoin("coin-b")];

    expect(selectConfiguredCoinRunQueue(coins, null).map((coin) => coin.id)).toEqual(["coin-a", "coin-b"]);
    expect(selectConfiguredCoinRunQueue(coins, "missing-coin").map((coin) => coin.id)).toEqual(["coin-a", "coin-b"]);
  });
});

describe("recordDeferredTail", () => {
  it("surfaces deferred-tail persistence failures", async () => {
    const db = makeBatchRecordingDb([], [], new Error("batch unavailable"));

    await expect(recordDeferredTail(db, [makeCoin("coin-a")], 1_700_000_000))
      .rejects.toThrow("Failed to record deferred reserve tail state: batch unavailable");
  });


  it("keeps a recent authoritative snapshot fresh while recording deferral without inventing bootstrap authority", async () => {
    const { sqlite, db } = createDeferredStateHarness();
    try {
      const authoritativeCoin = ACTIVE_STABLECOINS.find((coin) => coin.id === "iusd-infinifi");
      expect(authoritativeCoin?.liveReservesConfig).toBeDefined();
      const configuredCoin = authoritativeCoin as ConfiguredCoin;
      const config = configuredCoin.liveReservesConfig!;
      const breakerKey = breakerKeyForConfig(config);
      const successAt = 1_700_000_000;
      const deferredAt = successAt + 60 * 60;
      const successAttemptId = "iusd-infinifi:success";

      sqlite.prepare(
        `INSERT INTO reserve_sync_state (
           stablecoin_id, adapter_key, breaker_key, last_attempted_at, last_success_at,
           last_status, warning_count, metadata, last_attempt_id, pending_attempt_id,
           last_success_attempt_id
         ) VALUES (?, ?, ?, ?, ?, 'ok', 0, '{}', ?, NULL, ?)`,
      ).run(
        configuredCoin.id,
        config.adapter,
        breakerKey,
        successAt,
        successAt,
        successAttemptId,
        successAttemptId,
      );
      sqlite.prepare(
        `INSERT INTO reserve_composition (
           stablecoin_id, slices, fetched_at, source, attempt_id, metadata,
           warning_count, adapter_source_model, adapter_evidence_class, config_fingerprint
         ) VALUES (?, ?, ?, ?, ?, ?, 0, 'dynamic-mix', 'independent', ?)`,
      ).run(
        configuredCoin.id,
        JSON.stringify([{ name: "Verified reserves", pct: 100, risk: "low" }]),
        successAt,
        config.adapter,
        successAttemptId,
        JSON.stringify({ freshnessMode: "verified", sourceTimestamp: successAt }),
        computeLiveReserveConfigFingerprint(config),
      );

      const checkpoint = await beginLiveReserveCheckpoint(db, {
        slotStartedAt: deferredAt,
        invocationId: "reserve-run",
        nowSec: deferredAt,
      });
      sqlite.prepare(
        `UPDATE worker_scheduled_checkpoints
            SET next_item_key = ?, items_done = 0, items_total = 2
          WHERE slot_started_at = ? AND attempt_no = 1`,
      ).run(configuredCoin.id, checkpoint.slotStartedAt);

      await recordDeferredTail(
        db,
        [configuredCoin, makeCoin("bootstrap-coin")],
        deferredAt,
      );

      expect(sqlite.prepare(
        `SELECT last_attempted_at, last_success_at, last_status, last_attempt_id,
                pending_attempt_id, last_success_attempt_id
           FROM reserve_sync_state
          WHERE stablecoin_id = ?`,
      ).get(configuredCoin.id)).toEqual({
        last_attempted_at: successAt,
        last_success_at: successAt,
        last_status: "ok",
        last_attempt_id: successAttemptId,
        pending_attempt_id: null,
        last_success_attempt_id: successAttemptId,
      });
      expect(sqlite.prepare(
        `SELECT last_attempted_at, last_success_at, last_status, last_attempt_id,
                pending_attempt_id, last_success_attempt_id
           FROM reserve_sync_state
          WHERE stablecoin_id = 'bootstrap-coin'`,
      ).get()).toEqual({
        last_attempted_at: deferredAt,
        last_success_at: null,
        last_status: "skipped",
        last_attempt_id: null,
        pending_attempt_id: null,
        last_success_attempt_id: null,
      });
      expect(sqlite.prepare(
        "SELECT stablecoin_id, attempted_at, status, last_error FROM reserve_sync_attempt_history ORDER BY rowid",
      ).all()).toEqual([
        {
          stablecoin_id: configuredCoin.id,
          attempted_at: deferredAt,
          status: "skipped",
          last_error: "run-budget-exhausted",
        },
        {
          stablecoin_id: "bootstrap-coin",
          attempted_at: deferredAt,
          status: "skipped",
          last_error: "run-budget-exhausted",
        },
      ]);

      const resolved = await resolveReserveResult(db, configuredCoin.id, deferredAt + 60);
      expect(resolved).toMatchObject({
        mode: "live",
        liveAt: successAt,
        provenance: { scoringEligible: true },
        sync: {
          status: "ok",
          stale: false,
          lastAttemptedAt: successAt,
          lastSuccessAt: successAt,
        },
      });
      const overview = await computeReserveCompositionOverview(db, deferredAt + 60, resolveScheduledSlotPolicy("fourHourlyReserveSync"));
      expect(overview).toMatchObject({
        freshCoins: 1,
        deferredCoins: 2,
        runBudgetTruncated: true,
        nextCursorStablecoinId: configuredCoin.id,
      });
    } finally {
      sqlite.close();
    }
  });

  it("keeps the checkpoint as the only resume pointer", async () => {
    const history: Array<{ sql: string; binds: unknown[] }> = [];
    const db = makeBatchRecordingDb([], history);

    const result = await recordDeferredTail(db, [makeCoin("coin-a")], 1_700_000_000);

    expect(result.deferredTail).toMatchObject({
      nextCursorStablecoinId: "coin-a",
      cursorTailState: "complete",
      runBudgetTruncationCount: 1,
    });
    expect(history.some((entry) => entry.sql.includes("cache"))).toBe(false);
  });
});

interface Case {
  name: string;
  reason: string;
  lastError: string | null;
  expected: ReserveFailureCategory;
}

const CASES: Case[] = [
  { name: "unknown-adapter reason", reason: "unknown-adapter", lastError: null, expected: "adapter-config" },
  {
    name: "zod adapter params invalid",
    reason: "adapter-exception",
    lastError: "infinifi adapter params invalid.cauldrons.0.address: Required",
    expected: "adapter-config",
  },
  {
    name: "adapter requires input",
    reason: "adapter-exception",
    lastError: "single-asset adapter requires rpcUrl",
    expected: "adapter-config",
  },

  { name: "circuit-open reason", reason: "circuit-open", lastError: null, expected: "circuit-open" },

  { name: "storage-write-timeout reason", reason: "storage-write-timeout", lastError: null, expected: "storage-write" },
  {
    name: "success-finalize-rejected reason",
    reason: "success-finalize-rejected",
    lastError: null,
    expected: "storage-write",
  },
  {
    name: "d1 write timeout in message",
    reason: "adapter-exception",
    lastError: "D1 write timeout for iusd-infinifi",
    expected: "storage-write",
  },
  {
    name: "sqlite error",
    reason: "adapter-exception",
    lastError: "SQLITE_BUSY: database is locked",
    expected: "storage-write",
  },
  {
    name: "generic database error",
    reason: "adapter-exception",
    lastError: "Database connection lost",
    expected: "storage-write",
  },

  { name: "validation-failed reason", reason: "validation-failed", lastError: null, expected: "validation" },
  { name: "fatal-warning reason", reason: "fatal-warning", lastError: null, expected: "validation" },
  {
    name: "adapter-exception + source date outside the reviewed bound",
    reason: "adapter-exception",
    lastError: "chainlink-nav: source-date-out-of-bounds: stale-or-future-source",
    expected: "validation",
  },
  {
    name: "adapter-exception + invalid reserve output",
    reason: "adapter-exception",
    lastError: "Invalid reserve output from adapter XYZ",
    expected: "schema-shape",
  },

  {
    name: "layout-changed error",
    reason: "adapter-exception",
    lastError: "layout-changed for https://example.com",
    expected: "parser-drift",
  },

  {
    name: "parse-failed error",
    reason: "adapter-exception",
    lastError: "parse-failed: unexpected token",
    expected: "parse-failure",
  },
  {
    name: "json parse failed error",
    reason: "adapter-exception",
    lastError: "JSON parse failed at position 42",
    expected: "parse-failure",
  },

  {
    name: "http 503",
    reason: "adapter-exception",
    lastError: "HTTP 503 for https://api.example.com",
    expected: "upstream-http",
  },
  {
    name: "http 429",
    reason: "adapter-exception",
    lastError: "HTTP 429 rate limit",
    expected: "upstream-http",
  },
  {
    name: "hyphenated transport status",
    reason: "adapter-exception",
    lastError: "primary:http-json: initia-wrapper-vault: no reviewed Initia LCD endpoint answered (https://rest.initia.xyz: http-502)",
    expected: "upstream-http",
  },

  {
    name: "fetch failed",
    reason: "adapter-exception",
    lastError: "fetch failed: ECONNREFUSED",
    expected: "network",
  },
  {
    name: "adapter-timeout",
    reason: "adapter-exception",
    lastError: "adapter-timeout after 15s",
    expected: "network",
  },
  {
    name: "aborted",
    reason: "adapter-exception",
    lastError: "The operation was aborted",
    expected: "network",
  },
  {
    name: "timed out",
    reason: "adapter-exception",
    lastError: "request timed out",
    expected: "network",
  },
  {
    name: "no-response",
    reason: "adapter-exception",
    lastError: "no-response from upstream",
    expected: "network",
  },
  {
    name: "explicit network keyword",
    reason: "adapter-exception",
    lastError: "network error: connection reset",
    expected: "network",
  },
  {
    // Known limitation: the substring "aborted" branch cannot distinguish a network
    // abort from a parent-signal cancellation mid-run, so such cancellations are
    // currently classified as network. This case pins that behaviour so any future
    // refinement (e.g. a structured error code) is a visible, intentional change.
    name: "parent-signal cancellation is currently classified as network (known limitation)",
    reason: "adapter-exception",
    lastError: "Sync aborted: parent run cancelled",
    expected: "network",
  },

  {
    name: "200 redirect to a /restricted geo-gate page",
    reason: "adapter-exception",
    lastError: "primary:http-json: JSON parse failed for https://app.megausd.money/api/transparency/backing-and-supply/current (HTTP 200, text/html; charset=utf-8; final URL https://megausd-landing.vercel.app/restricted): SyntaxError",
    expected: "geo-restricted-egress",
  },
  {
    name: "restricted segment deeper in the path stays a parse failure",
    reason: "adapter-exception",
    lastError: "JSON parse failed for https://example.com/api (HTTP 200, text/html; final URL https://example.com/docs/restricted-assets): Unexpected token",
    expected: "parse-failure",
  },

  {
    name: "unrecognised error",
    reason: "adapter-exception",
    lastError: "something weird happened",
    expected: "unknown",
  },
  { name: "null lastError with unknown reason", reason: "adapter-exception", lastError: null, expected: "unknown" },
];

describe("classifyFailure", () => {
  it.each(CASES)("$name -> $expected", ({ reason, lastError, expected }) => {
    expect(classifyFailure(reason, lastError)).toBe(expected);
  });
});

describe("live reserve release recovery coverage", () => {
  const config: LiveReservesConfig = {
    adapter: "m0", version: 1, semantics: "collateral-mix",
    inputs: { primary: { kind: "http-json", url: "https://example.com/reserves" } },
  };
  const initial = computeLiveReserveConfigFingerprint(config);

  it("lists a changed semantic configuration as a recovery target", () => {
    const updated = computeLiveReserveConfigFingerprint({ ...config, params: { reviewedScope: "updated" } });
    expect(selectConfigRecoveryTargets(new Map([["changed", initial]]), new Map([["changed", updated]]), () => true))
      .toEqual({ targets: ["changed"], missingFetcherIds: [] });
  });

  it("does not select unchanged semantic inputs or display-only edits", () => {
    const displayed = computeLiveReserveConfigFingerprint({ ...config, display: { label: "New display", url: "https://example.com" } });
    expect(selectConfigRecoveryTargets(new Map([["unchanged", initial]]), new Map([["unchanged", displayed]]), () => true))
      .toEqual({ targets: [], missingFetcherIds: [] });
  });

  it("excludes removed coins and new bindings without retained evidence", () => {
    expect(selectConfigRecoveryTargets(new Map([["removed", initial]]), new Map([["new", initial]]), () => true))
      .toEqual({ targets: [], missingFetcherIds: [] });
  });

  it("does not turn legacy unbound evidence into a proven semantic mismatch", () => {
    expect(selectConfigRecoveryTargets(new Map([["legacy", null]]), new Map([["legacy", initial]]), () => true))
      .toEqual({ targets: [], missingFetcherIds: [] });
  });

  it("quarantines a changed coin without a registered fetcher while keeping covered peers", () => {
    const updated = computeLiveReserveConfigFingerprint({ ...config, version: 2 });
    expect(selectConfigRecoveryTargets(
      new Map([["uncovered", initial], ["covered", initial]]),
      new Map([["uncovered", updated], ["covered", updated]]),
      (id) => id === "covered",
    )).toEqual({ targets: ["covered"], missingFetcherIds: ["uncovered"] });
  });
});
