import { afterEach, describe, expect, it, vi } from "vitest";
import { runOneShotBackfillCli, ONE_SHOT_BACKFILL_JOBS, ATOMIC_IMPORT_BACKFILL_JOBS } from "../one-shot-backfill";
import { ONE_SHOT_BACKFILL_RETENTION } from "../../../scripts/lib/one-shot-backfill-retention.mts";
import { bindBackfillSql, createBackfillDatabase } from "../lib/backfill-d1";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { getEndpointDefinition } from "@shared/lib/api-endpoints/definitions";
import { getStatusPageActions } from "@shared/lib/api-endpoints/status";
import * as stabilityBackfill from "../backfills/backfill-stability-index";
import * as supplyBackfill from "../backfills/backfill-supply-history";
import * as backfillFx from "../../src/lib/backfill-fx";
import { seedPsiPairedHistory } from "../../src/api/__tests__/psi-replay.test-support";
import { invalidateBlacklistDerivedCaches } from "../../src/lib/blacklist-cache-invalidation";
import { getBlacklistDerivedCacheKeys } from "../../src/lib/blacklist-cache-keys";

const TRON_USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); });

function envelope(results: unknown[] = [], changes = 0): string {
  return JSON.stringify([{ success: true, results, meta: { changes, duration: 0 } }]);
}

function unusedClient() {
  return { queryRaw: vi.fn(), executeStatementsRaw: vi.fn() };
}

function expectNoD1Calls(client: ReturnType<typeof unusedClient>) {
  expect(client.queryRaw).not.toHaveBeenCalled();
  expect(client.executeStatementsRaw).not.toHaveBeenCalled();
}

function commandReceipt(changes: number, duration = 0) {
  return { success: true, results: [{ __pharos_changes: changes }], meta: { duration } };
}

function commandEnvelope(changes: number, duration = 0) {
  return JSON.stringify([{ success: true, results: [], meta: { duration } }, commandReceipt(changes)]);
}

describe("one-shot backfill operator lane", () => {
  it("removes every migrated job from HTTP routing and the admin action catalog", () => {
    expect(ONE_SHOT_BACKFILL_JOBS.length).toBeGreaterThan(0);
    expect([...ONE_SHOT_BACKFILL_JOBS].sort()).toEqual(Object.keys(ONE_SHOT_BACKFILL_RETENTION).sort());
    expect(ONE_SHOT_BACKFILL_JOBS).not.toContain("repair-reference-market-artifacts");
    for (const job of ONE_SHOT_BACKFILL_JOBS) {
      expect(getEndpointDefinition(`/api/${job}`)).toBeUndefined();
      expect(getStatusPageActions().some((action) => action.path.startsWith(`/api/${job}`))).toBe(false);
    }
    for (const job of ["backfill-dews", "remediate-blacklist-amount-gaps", "trigger-digest", "trigger-yield-coverage-audit", "reset-blacklist-sync"]) {
      expect(getEndpointDefinition(`/api/${job}`)).toBeDefined();
    }
  });

  it("prints help and rejects unsafe/unknown invocations before any D1 access", async () => {
    const client = unusedClient();
    const write = vi.fn();
    await runOneShotBackfillCli(["--help"], { client, write });
    expect(write.mock.calls[0]![0]).toContain("default remote");
    for (const args of [[], ["unknown", "--execute"], ["backfill-supply-history"],
      ["backfill-depegs", "--query", "dryRun=true"],
      ["backfill-depegs", "--execute", "--bogus"]]) {
      await expect(runOneShotBackfillCli(args, { client, write })).rejects.toThrow();
    }
    expectNoD1Calls(client);
  });

  it("previews historical freeze prices without a write", async () => {
    const client = unusedClient(), write = vi.fn();
    client.queryRaw.mockReturnValue(envelope());
    const args = ["backfill-blacklist-historical-usd", "--query"];
    await expect(runOneShotBackfillCli([...args, "dryRun=false"], { client })).rejects.toThrow("--execute");
    await runOneShotBackfillCli([...args, "dryRun=true"], { client, write });
    const preview = JSON.parse(write.mock.calls[0][0]);
    expect(preview).toMatchObject({ dryRun: true, updated: 0 });
    const live = [...args, "dryRun=false", "--execute", "--allow-atomic-import"];
    await expect(runOneShotBackfillCli(live, { client })).rejects.toThrow("--plan-digest");
    await runOneShotBackfillCli([...live, "--plan-digest", preview.planDigest], { client, write });
    expect(client.executeStatementsRaw).not.toHaveBeenCalled();
  });

  it("registers the supply preview without execute and passes a read-only intent", async () => {
    const handler = vi.spyOn(supplyBackfill, "handleBackfillSupplyHistoryTrusted").mockImplementationOnce(async ({ url }) =>
      Response.json({ dryRun: url.searchParams.get("dry-run") === "true" }));
    const write = vi.fn();
    const client = unusedClient();
    await runOneShotBackfillCli(["backfill-supply-history", "--query", "dry-run=true"], { client, write, env: {} });
    expect(handler).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith('{"dryRun":true}\n');
    expect(client.executeStatementsRaw).not.toHaveBeenCalled();
  });

  it("replays a retained non-USD slot through the registered, read-only PSI command", async () => {
    const { sqlite } = fixtures.open();
    const day = Date.parse("2026-03-05T00:00:00Z") / 1000;
    const observedAt = day + 12 * 3600;
    seedPsiPairedHistory(sqlite, day, "paxg-paxos", 1e9, 3900);
    sqlite.prepare(`INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps,
      started_at, ended_at, start_price, peg_reference) VALUES (1, 'paxg-paxos', 'PAXG', 'peggedGOLD', 'below', -300, ?, ?, 3900, 3800)`)
      .run(observedAt, observedAt + 3600);
    sqlite.prepare(`INSERT INTO depeg_event_provenance (event_id, source_kind, quote_mode, created_at, updated_at)
      VALUES (1, 'live', 'usd', ?, ?)`).run(observedAt, observedAt);
    sqlite.prepare(`INSERT INTO stability_index_samples (stored_at, score, band, components, input_snapshot)
      VALUES (?, 65, 'TREMOR', '{}', '{}')`).run(observedAt + 60);
    sqlite.prepare(`INSERT INTO stability_index (computed_at, score, band, components, input_snapshot)
      VALUES (?, 100, 'BEDROCK', '{}', '{}')`).run(day);
    const peers = vi.spyOn(backfillFx, "fetchHistoricalCommodityPeers").mockResolvedValue({
      GOLD: ["a", "b", "c"].map((assetId) => ({
        peg: "GOLD", assetId, sourceId: assetId, commodityOunces: 1, prices: [{ timestamp: observedAt - 60, price: 4000 }],
      })),
    });
    const write = vi.fn();
    const client = { queryRaw: (sql: string) => envelope(sqlite.prepare(sql).all()), executeStatementsRaw: vi.fn() };
    await runOneShotBackfillCli([
      "backfill-stability-index", "--query", `dry-run=true&startDay=${day}&endDay=${day}`,
    ], { client, write, env: {} });
    expect(JSON.parse(write.mock.calls[0]![0])).toMatchObject({
      dryRun: true, daysBackfilled: 1, daysChanged: 1, maxAbsoluteScoreDelta: expect.any(Number),
    });
    expect(peers).toHaveBeenCalledWith(expect.objectContaining({ endSec: day + 86400 }), null, ["GOLD"], expect.any(Object));
    expect(client.executeStatementsRaw).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT score FROM stability_index WHERE computed_at = ?").get(day)).toEqual({ score: 100 });
  });

  it("requires explicit availability consent for each atomic job before any D1 access", async () => {
    const client = unusedClient();
    for (const job of ATOMIC_IMPORT_BACKFILL_JOBS) {
      await expect(runOneShotBackfillCli([job, "--execute"], { client })).rejects.toThrow("--allow-atomic-import");
    }
    for (const argv of [
      ["backfill-supply-history", "--execute", "--allow-atomic-import"],
      ["backfill-depegs", "--query", "dry-run=true", "--allow-atomic-import"],
    ]) {
      await expect(runOneShotBackfillCli(argv, { client })).rejects.toThrow("only supported");
    }
    expectNoD1Calls(client);
  });

  it.each(["backfill-supply-history", "backfill-depegs", "backfill-cg-prices"])(
    "preserves the exact existing out-of-range no-op response bytes for %s", async (job) => {
      const client = unusedClient();
      const write = vi.fn();
      await runOneShotBackfillCli([job, "--execute", ...(job === "backfill-depegs" ? ["--allow-atomic-import"] : []),
        "--query", "batch=999999"], { client, write, env: {} });
      expect(write).toHaveBeenCalledWith('{"message":"No coins in this batch"}\n');
      expect(client.queryRaw).not.toHaveBeenCalled();
    },
  );

  it("preserves error response bytes and fails the CLI without swallowing the job status", async () => {
    const write = vi.fn();
    await expect(runOneShotBackfillCli(["backfill-mint-burn", "--execute", "--allow-atomic-import"], {
      client: { queryRaw: vi.fn() }, write, env: {},
    })).rejects.toThrow("failed with status 500");
    expect(write).toHaveBeenCalledWith('{"error":"ALCHEMY_API_KEY is not configured"}\n');
  });

  it("refuses the unsupported Tron ingestion job without provider credentials or D1 access", async () => {
    const write = vi.fn();
    const client = unusedClient();
    await expect(runOneShotBackfillCli([
      "backfill-mint-burn", "--execute", "--allow-atomic-import",
      "--query", `configKey=tron-${TRON_USDT}`,
    ], { client, write, env: {} })).rejects.toThrow("failed with status 400");
    expect(write).toHaveBeenCalledWith('{"error":"mint-burn-operator-chain-unsupported: tron"}\n');
    expectNoD1Calls(client);
  });

  it("surfaces uncertain import receipts even if an algorithm catches the transport error", async () => {
    vi.spyOn(stabilityBackfill, "handleBackfillStabilityIndex").mockImplementationOnce(async ({ db }) => {
      try {
        await db.batch([db.prepare("DELETE FROM cache"), db.prepare("DELETE FROM cache WHERE key='x'")]);
      } catch { /* Historical jobs can return a per-item error instead of throwing. */ }
      return Response.json({ errors: ["write failed"] });
    });
    await expect(runOneShotBackfillCli(["backfill-stability-index", "--execute", "--allow-atomic-import"], {
      client: { queryRaw: vi.fn(), executeStatementsRaw: () => { throw new Error("interrupted"); } },
      write: vi.fn(), env: {},
    })).rejects.toThrow(/Atomic outcome unknown.*_pharos_backfill_[a-f0-9]{32}/);
  });
});

describe("remote D1 backfill statements", () => {
  it("binds positional literals without replacing SQL strings, quoted identifiers or comments", () => {
    expect(bindBackfillSql("SELECT '?', \"?\", [?], `?`, ?1, ?2, ?1 -- ?\n/* ? */", ["O'Hara", null]))
      .toBe("SELECT '?', \"?\", [?], `?`, 'O''Hara', NULL, 'O''Hara' -- ?\n/* ? */");
    expect(() => bindBackfillSql("SELECT ?", [NaN])).toThrow("Unsupported");
    expect(() => bindBackfillSql("SELECT ?", [])).toThrow("Missing");
    expect(() => bindBackfillSql("SELECT 1", [1])).toThrow("Unused");
  });

  it("preserves doubled-backtick identifiers when binding and validating writes", async () => {
    const sql = "UPDATE `has``?;RETURNING` SET `value``?` = ?1 WHERE `key``?` = ?2";
    const rendered = "UPDATE `has``?;RETURNING` SET `value``?` = 'bound' WHERE `key``?` = 7";
    expect(bindBackfillSql(sql, ["bound", 7])).toBe(rendered);
    const client = { queryRaw: vi.fn(() => commandEnvelope(1)) };
    const result = await createBackfillDatabase(client).prepare(sql).bind("bound", 7).run();
    expect(result.meta.changes).toBe(1);
    expect(client.queryRaw).toHaveBeenCalledWith(`${rendered}\n; SELECT changes() AS __pharos_changes;`);
  });

  it("retains result ordering, changes, bound values and transaction rollback on the latest schema", async () => {
    const { sqlite } = fixtures.open();
    const client = {
      queryRaw(sql: string) {
        const statement = sqlite.prepare(sql);
        return statement.columns().length ? envelope(statement.all()) : envelope([], Number(statement.run().changes));
      },
      executeStatementsRaw(statements: string[]) {
        sqlite.exec("BEGIN");
        try {
          for (const sql of statements) this.queryRaw(sql);
          sqlite.exec("COMMIT");
          // Remote Wrangler imports return one aggregate receipt, not a D1 batch.
          return envelope([{ "Total queries executed": statements.length }], 0);
        } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
      },
    };
    const db = createBackfillDatabase(client, { atomicImports: true });
    const results = await db.batch([
      db.prepare("INSERT INTO cache (key,value,updated_at) VALUES (?,?,?)").bind("test", "quote ' ?", 123),
      db.prepare("UPDATE cache SET updated_at = ? WHERE key = ?").bind(124, "test"),
    ]);
    expect(results.map((result) => result.meta.changes)).toEqual([1, 1]);
    const ddl = await db.batch([
      db.prepare("UPDATE cache SET updated_at = 125 WHERE key = 'test'"),
      db.prepare("CREATE TABLE backfill_test_scratch (id INTEGER)"),
      db.prepare("DROP TABLE backfill_test_scratch"),
    ]);
    expect(ddl.map((result) => result.meta.changes)).toEqual([1, 0, 0]);
    expect(results.every((result) => result.results.length === 0)).toBe(true);
    expect(await db.prepare("SELECT value FROM cache WHERE key = ?").bind("test").first("value")).toBe("quote ' ?");
    await expect(db.batch([
      db.prepare("DELETE FROM cache WHERE key = ?").bind("test"),
      db.prepare("INSERT INTO cache (key,value,updated_at) VALUES ('invalid',NULL,123)"),
    ])).rejects.toThrow();
    expect(await db.prepare("SELECT value FROM cache WHERE key = ?").bind("test").first("value")).toBe("quote ' ?");
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name LIKE '_pharos_backfill_%'").all()).toEqual([]);
    await expect(db.batch([db.prepare("SELECT 1"), db.prepare("DELETE FROM cache")])).rejects.toThrow("nonreturning-writes");
    const keys = getBlacklistDerivedCacheKeys();
    for (const key of keys) sqlite.prepare("INSERT INTO cache (key,value,updated_at) VALUES (?,'stale',123)").run(key);
    expect(await invalidateBlacklistDerivedCaches(db)).toEqual({ attempted: 7, deleted: 7, failed: 0 });
    expect(sqlite.prepare("SELECT key FROM cache WHERE value = 'stale'").all()).toEqual([]);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'blacklist:derived-generation'").get()).toBeDefined();
  });

  it("uses command envelopes without imports and retains per-write counts, including local metadata stripping", async () => {
    // Wrangler 4.129.0 execute.ts: remote query API emits ordered envelopes;
    // executeLocally maps meta to duration only. Sanitized source-recorded shapes.
    const remote = {
      success: true, results: [],
      meta: { served_by: "v3-prod", duration: 0.19, changes: 7, last_row_id: 1,
        changed_db: true, size_after: 32768, rows_read: 7, rows_written: 7 },
    };
    const client = {
      queryRaw: vi.fn<(sql: string) => string>()
        .mockReturnValueOnce(JSON.stringify([remote, commandReceipt(7, 0.02)]))
        .mockReturnValueOnce(commandEnvelope(0, 1)),
      executeStatementsRaw: vi.fn(),
    };
    const db = createBackfillDatabase(client);
    const results = await db.batch([
      db.prepare("UPDATE cache SET value = ? WHERE key = ?").bind("RETURNING; SELECT 'read' --", "test"),
      db.prepare("CREATE TABLE scratch (\"RETURNING\" TEXT) -- SELECT RETURNING"),
    ]);
    expect(results.map((result) => result.meta.changes)).toEqual([7, 0]);
    expect(client.queryRaw.mock.calls[0]![0]).toContain("SELECT changes() AS __pharos_changes");
    expect(client.queryRaw.mock.calls[1]![0]).toMatch(/-- SELECT RETURNING\n;\s+SELECT 0 AS __pharos_changes/);
    expect(client.executeStatementsRaw).not.toHaveBeenCalled();
  });

  it("ignores quoted/commented keywords but rejects mixed reads, actual RETURNING and multiple writes before effects", async () => {
    const client = { queryRaw: vi.fn((_sql: string) => commandEnvelope(1)), executeStatementsRaw: vi.fn() };
    const db = createBackfillDatabase(client);
    await db.prepare("/* SELECT RETURNING */ INSERT INTO cache (key,value,updated_at) VALUES ('x','RETURNING',1); -- RETURNING").run();
    expect(client.queryRaw).toHaveBeenCalledTimes(1);
    client.queryRaw.mockClear();
    for (const sql of ["SELECT 1; DELETE FROM cache", "UPDATE cache SET value='x' RETURNING key",
      "DELETE FROM cache; INSERT INTO cache (key,value,updated_at) VALUES ('x','x',1)"]) {
      await expect(db.batch([db.prepare(sql)])).rejects.toThrow("nonreturning-writes");
    }
    expectNoD1Calls(client);
  });

  it("supports TAPE-style read-only batches through ordered command envelopes without importing", async () => {
    const client = { queryRaw: vi.fn<(sql: string) => string>()
      .mockReturnValueOnce(envelope([{ total: 1 }]))
      .mockReturnValueOnce(envelope([{ id: "first" }])), executeStatementsRaw: vi.fn() };
    const db = createBackfillDatabase(client, { atomicImports: true });
    const result = await db.batch([
      db.prepare("/* DELETE RETURNING */ SELECT COUNT(*) AS total FROM tape_events"),
      db.prepare("SELECT id FROM tape_events WHERE class = ?").bind("SELECT RETURNING"),
    ]);
    expect(result.map((row) => row.results)).toEqual([[{ total: 1 }], [{ id: "first" }]]);
    expect(client.queryRaw).toHaveBeenCalledTimes(2);
    expect(client.executeStatementsRaw).not.toHaveBeenCalled();
  });

  it("admits TAPE CTE probes and CTE-leading writes without weakening write admission", async () => {
    const { sqlite } = fixtures.open();
    const client = {
      queryRaw: vi.fn((sql: string) => {
        const statement = sqlite.prepare(sql);
        return statement.columns().length ? envelope(statement.all()) : envelope([], Number(statement.run().changes));
      }),
      executeStatementsRaw(statements: string[]) {
        sqlite.exec("BEGIN");
        try {
          for (const sql of statements) this.queryRaw(sql);
          sqlite.exec("COMMIT");
          return envelope([{ "Total queries executed": statements.length }], 0);
        } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
      },
    };
    const db = createBackfillDatabase(client, { atomicImports: true });
    // The static projectors probe unprojected identities with a CTE SELECT batch.
    const probed = await db.batch([
      db.prepare("WITH requested(ordinal, source_table) AS (VALUES (0, ?), (1, ?)) SELECT requested.ordinal FROM requested WHERE source_table = ?")
        .bind("tape_events", "tape_events", "tape_events"),
    ]);
    expect(probed[0]!.results).toEqual([{ ordinal: 0 }, { ordinal: 1 }]);
    expect(client.queryRaw).toHaveBeenCalledTimes(1);
    // The depeg peak-worsened checkpoint is a CTE-leading upsert committed with its claim batch.
    const results = await db.batch([
      db.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('peaks', '{}', 1)"),
      db.prepare("WITH peaks AS (SELECT json_object('a', 1) AS value) INSERT INTO cache (key, value, updated_at) SELECT 'peaks', value, 2 FROM peaks WHERE value IS NOT NULL ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"),
    ]);
    expect(results.map((result) => result.meta.changes)).toEqual([1, 1]);
    expect(sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = 'peaks'").get()).toEqual({ value: '{"a":1}', updated_at: 2 });
    // Stacked statements and RETURNING behind a CTE are still refused before any D1 call.
    client.queryRaw.mockClear();
    for (const sql of [
      "WITH x AS (SELECT 1 AS v) SELECT v FROM x; DELETE FROM cache",
      "WITH x AS (SELECT 1 AS v) INSERT INTO cache (key, value, updated_at) SELECT 'k', v, 1 FROM x RETURNING key",
    ]) {
      await expect(db.batch([db.prepare(sql)])).rejects.toThrow("nonreturning-writes");
    }
    expect(client.queryRaw).not.toHaveBeenCalled();
  });

  it("decodes the aggregate remote import shape only via ordered receipts and cleans up after confirmed readback", async () => {
    // executeRemotely --file returns this single import envelope, never one per statement.
    const client = {
      executeStatementsRaw: vi.fn((_statements: string[]) => JSON.stringify([{
        success: true, results: [{ "Total queries executed": 5, "Rows read": 3,
          "Rows written": 5, "Database size (MB)": "0.03" }],
        finalBookmark: "00000000-00000001-00000002-00000003",
        meta: { duration: 0.4, changes: 5, rows_read: 3, rows_written: 5, size_after: 32768 },
      }])),
      queryRaw: vi.fn<(sql: string) => string>()
        .mockReturnValueOnce(envelope([{ ordinal: 0, changed: 3 }, { ordinal: 1, changed: 0 }]))
        .mockReturnValueOnce(envelope()),
    };
    const db = createBackfillDatabase(client, { atomicImports: true });
    const results = await db.batch([db.prepare("DELETE FROM cache"), db.prepare("CREATE TABLE scratch (id INTEGER)")]);
    expect(results.map((result) => result.meta.changes)).toEqual([3, 0]);
    expect(client.executeStatementsRaw.mock.calls[0]![0]).toContainEqual(expect.stringContaining("SELECT 1, 0;"));
    expect(client.queryRaw.mock.calls[1]![0]).toMatch(/^DROP TABLE _pharos_backfill_[a-f0-9]{32};$/);
  });

  it("preserves receipt evidence and reports its exact name after uncertain import or readback", async () => {
    for (const failsAtImport of [true, false]) {
      const client = {
        executeStatementsRaw: vi.fn(() => {
          if (failsAtImport) throw new Error("interrupted polling");
          return envelope([{ "Total queries executed": 3 }], 99);
        }),
        queryRaw: vi.fn((_sql: string): string => { throw new Error("readback unavailable"); }),
      };
      const db = createBackfillDatabase(client, { atomicImports: true });
      await expect(db.batch([db.prepare("DELETE FROM cache"), db.prepare("DELETE FROM cache WHERE key='x'")]))
        .rejects.toThrow(/requires-reconciliation: _pharos_backfill_[a-f0-9]{32}/);
      expect(client.queryRaw.mock.calls.some(([sql]) => /^DROP/.test(sql))).toBe(false);
    }
  });

  it("stops command batches on failure without pretending previous writes rolled back", async () => {
    const client = { queryRaw: vi.fn<(sql: string) => string>()
      .mockReturnValueOnce(commandEnvelope(1))
      .mockImplementationOnce(() => { throw new Error("second write failed"); }) };
    const db = createBackfillDatabase(client);
    await expect(db.batch([db.prepare("DELETE FROM cache WHERE key='first'"),
      db.prepare("DELETE FROM cache WHERE key='second'"), db.prepare("DELETE FROM cache WHERE key='third'")]))
      .rejects.toThrow("second write failed");
    expect(client.queryRaw).toHaveBeenCalledTimes(2);
  });

  it("fails closed on malformed, unsuccessful or truncated result envelopes", async () => {
    for (const raw of ["{}", "[]", '[{"success":false,"results":[],"meta":{"changes":0}}]', '[{"success":true,"results":[]}]']) {
      const db = createBackfillDatabase({ queryRaw: () => raw });
      await expect(db.prepare("SELECT 1").all()).rejects.toThrow(/d1-/);
    }
  });

  it("admits nested results without weakening exact statement counts or metadata requirements", async () => {
    const receipt = { success: true, results: [], meta: { changes: 0, duration: 1 } };
    const client = { queryRaw: vi.fn(() => JSON.stringify({ success: true, result: [receipt] })) };
    const db = createBackfillDatabase(client);
    expect((await db.prepare("SELECT 1").all()).results).toEqual([]);
    client.queryRaw.mockReturnValueOnce(JSON.stringify({ result: [receipt, receipt] }));
    await expect(db.prepare("SELECT 1").all()).rejects.toThrow("backfill-d1-envelope-invalid");
    client.queryRaw.mockReturnValueOnce(JSON.stringify({ result: [
      receipt, commandReceipt(-1, 1),
    ] }));
    await expect(db.prepare("DELETE FROM cache").run()).rejects.toThrow("backfill-d1-receipt-invalid");
    client.queryRaw.mockReturnValueOnce(JSON.stringify({ result: [receipt, { success: false, results: [] }] }));
    await expect(db.prepare("SELECT 1").all()).rejects.toThrow("d1-query-failed");
  });
});
