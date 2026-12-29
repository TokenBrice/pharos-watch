import { readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { queryTapeEvents } from "../../tape-event-store";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  fixtures.closeAll();
  vi.restoreAllMocks();
});
import { type MockD1Database, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { mintBurnTapeEligibleSql } from "../../mint-burn-tape-claim";
import { projectMintBurnLargeFlows as projectFlows } from "../mint-burn";
import { mockTapeD1, tapeCacheWriteBinds, tapeInsertBinds, tapeInsertBindsForType } from "./test-support";
import { projectPsiBandShifts } from "../psi";
import {
  projectScoreDowngraded,
  projectScoreGradeTransitions,
  projectScoreUpgraded,
} from "../score";
import { SOURCE_RECONCILIATION_LOOKBACK_SEC } from "../types";
import { MINT_BURN_CONFIGS } from "../../mint-burn-contracts";
import { mintBurnConfigKey } from "../../mint-burn-contract-identity";
import { commitMintBurnMaterializedCoverage, mintBurnScanFingerprint } from "../../mint-burn-pipeline/scan-coverage";
import { collectAffectedHours, recalcAffectedHours } from "../../mint-burn-pipeline/persistence";
import { aggregateFlowCacheKey, finalizeMintBurnFlowResponse } from "../../mint-burn-flows-service";
import { readMintBurnDisabledKeys, syncMintBurnPublicationPolicy } from "../../mint-burn-publication";

type Row = Record<string, unknown>;

const SEC = 1_700_000_000;
beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(SEC * 1000));
const RECONCILIATION_SINCE = SEC - SOURCE_RECONCILIATION_LOOKBACK_SEC;

const MATCH_FETCH_FLOWS = "mint_burn_events.amount_usd >= 10000000";
const NO_CHANGED_CLAIMS: MockTableConfig = { match: "FROM tape_events AS t", rows: [] };

function withRows(rows: Row[]): MockTableConfig[] {
  return [
    NO_CHANGED_CLAIMS,
    { match: "FROM mint_burn_admission", rows: [] },
    { match: "FROM mint_burn_publication_policy", rows: [] },
    { match: "pharos:mint-burn-scan-coverage:read", rows: [] },
    { match: "pharos:mint-burn-legacy-evidence", rows: [] },
    { match: "FROM cache WHERE key", rows: [] },
    { match: MATCH_FETCH_FLOWS, rows },
  ];
}

function makeFlow(overrides: Partial<Row> = {}): Row {
  return {
    id: "ethereum-0xabc-0",
    stablecoin_id: "usdt-tether",
    symbol: "USDT",
    chain_id: "ethereum",
    direction: "mint",
    amount_usd: 15_000_000,
    below_display_threshold: 0,
    counterparty: null,
    timestamp: SEC,
    flow_type: "standard",
    burn_type: null,
    ...overrides,
  };
}

function insertFlow(sqlite: DatabaseSync, overrides: Row) {
  const row = { amount: 15_000_000, tx_hash: "0xtest", block_number: 1,
    explorer_tx_url: "https://example.com", ...makeFlow(overrides) };
  const entries = Object.entries(row);
  sqlite.prepare(`INSERT INTO mint_burn_events (${entries.map(([key]) => key).join(", ")})
    VALUES (${entries.map(() => "?").join(", ")})`).run(...entries.map(([, value]) => value as SQLInputValue));
}

const rollbackProtection = readGzipTextFixture("worker/src/lib/__tests__/fixtures/0315_mint_burn_rollback_protection.sql.gz");

function openBeforeRollbackProtection() {
  const fixture = fixtures.open();
  // Undo just the 0315 schema additions in this private fixture so the original repair runs against legacy rows.
  fixture.sqlite.exec(`
    DROP TRIGGER trg_mint_burn_usdz_receipt_review;
    DROP TRIGGER trg_mint_burn_mezo_spoke_insert;
    DROP TRIGGER trg_mint_burn_mezo_spoke_update;
    DROP TRIGGER trg_mint_burn_mezo_spoke_policy;
    ALTER TABLE mint_burn_events DROP COLUMN usdz_receipt_review;
  `);
  return fixture;
}

describe("mint_burn projector", () => {
  it("retires a prior $12M MUSD spoke claim and blocks legacy writers from counting new spoke rows", async () => {
    const { db, sqlite } = openBeforeRollbackProtection();
    const spoke = { stablecoin_id: "meusd-mezo", symbol: "MUSD", amount: 12_000_000, amount_usd: 12_000_000 };
    insertFlow(sqlite, { ...spoke, id: "old-spoke" });
    insertFlow(sqlite, { ...spoke, id: "issuer", chain_id: "mezo" });
    sqlite.exec(`INSERT INTO mint_burn_hourly (stablecoin_id, chain_id, hour_ts, mint_count, mint_volume_usd, net_flow_usd)
      VALUES ('meusd-mezo', 'ethereum', 1699999200, 1, 12000000, 12000000),
             ('meusd-mezo', 'mezo', 1699999200, 1, 12000000, 12000000);
      INSERT INTO cache (key, value, updated_at) VALUES ('mint-burn-flows:v8:aggregate:24', '{}', 1),
        ('mint-burn-flows:v8:coin:meusd-mezo:24', '{}', 1), ('mint-burn-flows:v8:coin:usdt-tether:24', '{}', 1);
      INSERT INTO tape_events (event_id, type, severity, ts, coin_id, chain, title, summary, payload_json,
        source_table, source_row_id, transition, created_at)
      VALUES ('false-claim', 'mint_burn.large_mint', 'notice', 1700000000000, 'meusd-mezo', 'ethereum',
        'MUSD minted $12.0M', '', '{}', 'mint_burn_events', 'old-spoke', 'updated', 1700000000)`);

    sqlite.exec(rollbackProtection);
    insertFlow(sqlite, { ...spoke, id: "new-legacy-spoke" });
    sqlite.exec("UPDATE mint_burn_events SET flow_type = 'standard' WHERE id = 'old-spoke'");
    expect(sqlite.prepare(`SELECT id FROM mint_burn_events m WHERE ${mintBurnTapeEligibleSql("m")} ORDER BY id`).all())
      .toEqual([{ id: "issuer" }]);
    expect(sqlite.prepare("SELECT chain_id, mint_count, mint_volume_usd FROM mint_burn_hourly ORDER BY chain_id").all())
      .toEqual([{ chain_id: "ethereum", mint_count: 0, mint_volume_usd: 0 }, { chain_id: "mezo", mint_count: 1, mint_volume_usd: 12_000_000 }]);
    expect(sqlite.prepare("SELECT key FROM cache WHERE key LIKE 'mint-burn-flows:%'").all())
      .toEqual([{ key: "mint-burn-flows:v8:coin:usdt-tether:24" }]);
    expect(sqlite.prepare("SELECT suppression_reason FROM tape_events WHERE event_id = 'false-claim'").get())
      .toEqual({ suppression_reason: "flow-claim-retracted" });
    expect((await queryTapeEvents(db, { filters: { coinIds: ["meusd-mezo"] }, limit: 10, cursor: null, includeTotal: true })).total)
      .toBe(0);
  });

  it("fences an in-flight $12M MUSD cache write through migration and legacy policy sync", async () => {
    const { db, sqlite } = openBeforeRollbackProtection();
    const spoke = MINT_BURN_CONFIGS.find((config) => config.stablecoinId === "meusd-mezo" && config.chain.chainId === "ethereum")!;
    const spokeKey = mintBurnConfigKey(spoke);
    const cacheKey = aggregateFlowCacheKey(24);
    const policy = () => String(sqlite.prepare("SELECT disabled_keys FROM mint_burn_publication_policy WHERE id = 1").get()?.disabled_keys);
    const oldPolicy = '["operator-disabled"]';
    sqlite.prepare("INSERT INTO mint_burn_publication_policy (id, disabled_keys, updated_at) VALUES (1, ?, ?)").run(oldPolicy, SEC);
    sqlite.exec(`INSERT INTO mint_burn_hourly (stablecoin_id, chain_id, hour_ts, mint_count, mint_volume_usd, net_flow_usd)
      VALUES ('meusd-mezo', 'ethereum', 1699999200, 1, 12000000, 12000000)`);
    const stale = sqlite.prepare("SELECT mint_count, mint_volume_usd FROM mint_burn_hourly").get()!;
    expect(stale).toEqual({ mint_count: 1, mint_volume_usd: 12_000_000 });

    sqlite.exec(`BEGIN; ${rollbackProtection} COMMIT;`);
    // The rollback Worker's upsert supplies only the env-derived keys.
    sqlite.prepare(`INSERT INTO mint_burn_publication_policy (id, disabled_keys, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET disabled_keys = excluded.disabled_keys, updated_at = excluded.updated_at`)
      .run(oldPolicy, SEC + 1);
    expect(JSON.parse(policy())).toEqual(expect.arrayContaining(["operator-disabled", spokeKey]));
    expect(await readMintBurnDisabledKeys(db)).toEqual(new Set(["operator-disabled"]));
    const response = await finalizeMintBurnFlowResponse(db, cacheKey, SEC,
      { coins: [stale] }, { timestamp: SEC, status: "ok" }, oldPolicy);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ reason: "mint-burn-publication-scope-changed" });
    const readCache = () => sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(cacheKey);
    expect(readCache()).toBeUndefined();

    const corrected = sqlite.prepare("SELECT mint_count, mint_volume_usd FROM mint_burn_hourly").get()!;
    expect(corrected).toEqual({ mint_count: 0, mint_volume_usd: 0 });
    expect((await finalizeMintBurnFlowResponse(db, cacheKey, SEC + 1,
      { coins: [corrected] }, { timestamp: SEC + 1, status: "ok" }, policy())).status).toBe(200);
    const current = readCache();
    expect(current).toBeDefined();
    await syncMintBurnPublicationPolicy(db, ["operator-disabled"], SEC + 2);
    expect(readCache()).toEqual(current);
    await syncMintBurnPublicationPolicy(db, ["operator-disabled", spokeKey], SEC + 3);
    expect(await readMintBurnDisabledKeys(db)).toEqual(new Set(["operator-disabled", spokeKey]));
    expect(readCache()).toBeUndefined();
  });

  it.each(["pending", "accepted", "invalidated"])("withholds unaccepted range-proof Tape claims (%s)", (lifecycle) => {
    const { sqlite } = fixtures.open();
    sqlite.prepare(`INSERT INTO mint_burn_supply_proofs
      (proof_id, config_key, config_fingerprint, from_block, to_block, status, evidence_json, checked_at, lifecycle)
      VALUES ('proof', 'config', 'fingerprint', 1, 1, 'proven', '{}', 1, ?)`).run(lifecycle);
    sqlite.exec(`INSERT INTO mint_burn_events
      (id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd, timestamp,
        flow_type, burn_type, tx_hash, block_number, explorer_tx_url, supply_proof_id)
      VALUES ('event', 'dai-makerdao', 'DAI', 'ethereum', 'burn', 15000000, 15000000, 1700000000,
        'standard', 'effective_burn', 'tx', 1, 'https://example.com', 'proof')`);
    expect(sqlite.prepare(`SELECT id FROM mint_burn_events m WHERE ${mintBurnTapeEligibleSql("m")}`).all())
      .toEqual(lifecycle === "accepted" ? [{ id: "event" }] : []);
  });

  it.each([["ousd-origin-protocol", "protocol_internal"]])(
    "preserves %s claims through a proof gap and retracts a proved %s", async (stablecoinId, excludedClass) => {
      const { db, sqlite } = fixtures.open();
      const config = MINT_BURN_CONFIGS.find((entry) => entry.stablecoinId === stablecoinId)!;
      const hour = Math.floor(SEC / 3600) * 3600 - 3600;
      const key = mintBurnConfigKey(config);
      const insert = (id: string) => insertFlow(sqlite, { id, stablecoin_id: stablecoinId, symbol: config.symbol,
        block_number: 101, timestamp: hour + 10 });
      const hours = collectAffectedHours([{ stablecoin_id: stablecoinId, chain_id: "ethereum", timestamp: hour }]);
      const certify = async (revision: string) => {
        await recalcAffectedHours(db, hours, { materializationRevision: revision });
        await commitMintBurnMaterializedCoverage(db, {
          configKey: key, configFingerprint: mintBurnScanFingerprint(config), chainId: "ethereum",
          fromBlock: 100, toBlock: 102, fromTimestamp: hour, toTimestamp: hour + 3600,
          finalizedBlock: 102, acceptedAt: SEC, materializedStablecoinId: stablecoinId,
          materialization: { hours: [hour], revision },
        }, []);
      };
      insert("ordinary");
      insert("control");
      await certify("initial");
      expect((await projectFlows(db)).projected).toBe(2);
      const claim = (id: string) => sqlite.prepare(
        "SELECT event_id, suppressed_at, suppression_reason FROM tape_events WHERE source_row_id = ?",
      ).get(id);
      const ordinary = claim("ordinary");
      const control = claim("control");

      sqlite.prepare("INSERT INTO mint_burn_dirty_hours VALUES (?, 'ethereum', ?)").run(stablecoinId, hour);
      sqlite.prepare("UPDATE mint_burn_events SET flow_type = ? WHERE id = 'control'").run(excludedClass);
      insert("late-ordinary");
      await projectFlows(db);
      expect(claim("ordinary")).toEqual(ordinary);
      expect(claim("control")).toEqual(control);
      expect(claim("late-ordinary")).toBeUndefined();

      await recalcAffectedHours(db, hours);
      await projectFlows(db);
      expect(claim("control")).toEqual(control);
      expect(claim("late-ordinary")).toBeUndefined();

      await certify("recovered");
      await projectFlows(db);
      expect(claim("ordinary")).toEqual(ordinary);
      expect(claim("late-ordinary")).toMatchObject({ suppressed_at: null });
      expect(claim("control")).toMatchObject({ suppressed_at: SEC, suppression_reason: "flow-claim-retracted" });
    },
  );

  it("projects admitted legs only and honors the operator disable policy before limiting rows", async () => {
    const { db, sqlite } = fixtures.open();
    const configs = MINT_BURN_CONFIGS.filter((config) => config.stablecoinId === "usdt-tether");
    const pending = { ...configs[0], chain: { ...configs[0].chain, chainId: "synthetic-pending" } };
    MINT_BURN_CONFIGS.push(pending);
    try {
      const insert = (id: string, chain_id: string, timestamp: number) =>
      insertFlow(sqlite, { id, chain_id, timestamp });
      insert("pending", pending.chain.chainId, SEC - 1);
      insert("admitted", configs[0].chain.chainId, SEC);
      expect(await projectFlows(db, { maxRows: 1 })).toEqual({ projected: 1, advanced: SEC });
      expect(sqlite.prepare("SELECT source_row_id FROM tape_events").all()).toEqual([{ source_row_id: "admitted" }]);
      insert("disabled", configs[0].chain.chainId, SEC + 1);
      sqlite.prepare("INSERT INTO mint_burn_publication_policy (id, disabled_keys, updated_at) VALUES (1, ?, ?)")
        .run(JSON.stringify(configs.map(mintBurnConfigKey)), SEC);
      expect(await projectFlows(db)).toEqual({ projected: 0, advanced: null });
      expect(sqlite.prepare("SELECT source_row_id FROM tape_events").all()).toEqual([{ source_row_id: "admitted" }]);
      sqlite.prepare(`INSERT INTO mint_burn_admission
        (config_key, config_fingerprint, admitted_at, baseline_from, baseline_to) VALUES (?, ?, ?, ?, ?)`)
        .run(mintBurnConfigKey(pending), mintBurnScanFingerprint(pending), SEC, SEC - 90 * 86400, SEC);
      expect(await projectFlows(db)).toEqual({ projected: 0, advanced: null });
      insert("newly-admitted", pending.chain.chainId, SEC + 1);
      expect(await projectFlows(db)).toEqual({ projected: 1, advanced: SEC + 1 });
      expect(sqlite.prepare("SELECT source_row_id FROM tape_events ORDER BY source_row_id").all())
        .toEqual([{ source_row_id: "admitted" }, { source_row_id: "newly-admitted" }]);
    } finally { MINT_BURN_CONFIGS.splice(MINT_BURN_CONFIGS.indexOf(pending), 1); }
  });

  it.each([
    { timestamp: 1777636800, version: "6.0" },
    { timestamp: 1792497600, version: "6.28" },
    { timestamp: 1792540799, version: "6.28" },
    { timestamp: 1792540800, version: "6.29" },
  ])("persists the flow methodology at source time $timestamp under later replay clocks", async ({ timestamp, version }) => {
    const { db, sqlite } = fixtures.open();
    insertFlow(sqlite, { id: "historical", timestamp });
    for (const clock of [1792497600, 1824033600]) {
      vi.spyOn(Date, "now").mockReturnValue(clock * 1000);
      await projectFlows(db, { since: timestamp - 1, until: timestamp });
      expect(sqlite.prepare("SELECT methodology_version FROM tape_events").get())
        .toEqual({ methodology_version: version });
    }
  });

  it("persists only economic flows at exact severity boundaries and keeps reruns durable", async () => {
    const { db, sqlite } = fixtures.open();
    const rows = [
      makeFlow({ id: "below", amount_usd: 9_999_999 }),
      makeFlow({ id: "notice", amount_usd: 10_000_000 }),
      makeFlow({ id: "warning", amount_usd: 25_000_000 }),
      makeFlow({ id: "severe", amount_usd: 100_000_000, direction: "burn", burn_type: "effective_burn" }),
      makeFlow({ id: "bridge", amount_usd: 100_000_000, flow_type: "bridge_transfer" }),
      makeFlow({ id: "review", amount_usd: 100_000_000, direction: "burn", burn_type: "review_required" }),
      makeFlow({ id: "unpriced", amount_usd: null }),
      makeFlow({ id: "mint-review", burn_type: "review_required" }),
      makeFlow({ id: "burn-null", direction: "burn", burn_type: null }),
      makeFlow({ id: "burn-unknown", direction: "burn", burn_type: "legacy-unknown" }),
      makeFlow({ id: "dust", amount_usd: 1e12, below_display_threshold: 1 }),
    ];
    for (const row of rows) insertFlow(sqlite, { ...row, amount: 1 });
    await projectFlows(db);
    const select = sqlite.prepare("SELECT event_id, source_row_id, type, severity FROM tape_events ORDER BY source_row_id");
    const events = select.all();
    expect(events).toEqual([
      { event_id: expect.any(String), source_row_id: "notice", type: "mint_burn.large_mint", severity: "notice" },
      { event_id: expect.any(String), source_row_id: "severe", type: "mint_burn.large_burn", severity: "severe" },
      { event_id: expect.any(String), source_row_id: "warning", type: "mint_burn.large_mint", severity: "warning" },
    ]);
    const cursor = sqlite.prepare("SELECT value FROM cache WHERE key = 'tape-projector:cursor:mint_burn.large_flow'");
    expect(cursor.get()).toEqual({ value: String(SEC) });
    await projectFlows(db);
    await projectFlows(db, { since: 0 });
    expect(select.all()).toEqual(events);
    expect(cursor.get()).toEqual({ value: String(SEC) });
  });

  it("reconciles recent repairs and reserves year-old repairs for admin backfill", async () => {
    const { db, sqlite } = fixtures.open();
    const prepare = vi.spyOn(db, "prepare");
    const oldTime = SEC - 365 * 86400;
    const recentTime = SEC - 30 * 86400;
    const insert = (id: string, direction: string, amount_usd: number | null, timestamp: number, burn_type: string | null) =>
      insertFlow(sqlite, { id, direction, amount: 20000000, amount_usd, timestamp, burn_type });
    insert("old-unpriced", "mint", null, oldTime, null);
    insert("old-review", "burn", 20_000_000, oldTime + 1, "review_required");
    insert("recent-unpriced", "mint", null, recentTime, null);
    insert("recent-review", "burn", 20_000_000, recentTime + 1, "review_required");
    insert("newer-priced", "mint", 20_000_000, SEC, null);

    expect(await projectFlows(db)).toEqual({ projected: 1, advanced: SEC });
    const sourceSql = prepare.mock.calls.map(([sql]) => sql).find((sql) => sql.includes(MATCH_FETCH_FLOWS));
    expect(sourceSql).toBeDefined();
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sourceSql!}`)
      .all(RECONCILIATION_SINCE, JSON.stringify([["usdt-tether", "ethereum"]]), "[]", 500)
      .map((row) => row.detail).join("\n");
    expect(plan).toContain("idx_mbe2_tape_large_ts");
    expect(plan).toContain("timestamp>?");
    expect(plan).not.toContain("SCAN mint_burn_events");
    const correction = prepare.mock.calls.find(([sql]) => sql.includes("CROSS JOIN mint_burn_events"))![0];
    const correctionPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${correction}`)
      .all(RECONCILIATION_SINCE * 1000, RECONCILIATION_SINCE, 500).map((row) => row.detail).join("\n");
    expect(correctionPlan).toContain("idx_tape_type_ts (type=? AND ts>?)");
    expect(correctionPlan).toContain("sqlite_autoindex_mint_burn_events_1 (id=?)");
    sqlite.prepare("UPDATE mint_burn_events SET amount_usd = ? WHERE amount_usd IS NULL")
      .run(20_000_000);
    sqlite.prepare("UPDATE mint_burn_events SET burn_type = ? WHERE burn_type = 'review_required'")
      .run("effective_burn");

    expect(await projectFlows(db, { since: SEC - 1 })).toEqual({ projected: 0, advanced: null });
    expect((await projectFlows(db, { dryRun: true })).projected).toBe(0);
    expect(await projectFlows(db, { dryRun: true, fullSweep: true })).toEqual({ projected: 2, advanced: null });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM tape_events").get()).toEqual({ n: 1 });
    for (let i = 0; i < 2; i++) {
      expect(await projectFlows(db, { maxRows: 1, fullSweep: true })).toEqual({ projected: 1, advanced: SEC });
    }
    expect(await projectFlows(db)).toEqual({ projected: 0, advanced: null });
    expect(await projectFlows(db, { since: 0, dryRun: true })).toEqual({ projected: 2, advanced: null });
    for (const advanced of [oldTime, oldTime + 1]) {
      expect(await projectFlows(db, { since: 0, maxRows: 1 })).toEqual({ projected: 1, advanced });
    }

    const events = sqlite.prepare("SELECT event_id, source_row_id, ts, type FROM tape_events ORDER BY source_row_id");
    const projected = events.all();
    expect(projected).toEqual([
      { event_id: expect.any(String), source_row_id: "newer-priced", ts: SEC * 1000, type: "mint_burn.large_mint" },
      { event_id: expect.any(String), source_row_id: "old-review", ts: (oldTime + 1) * 1000, type: "mint_burn.large_burn" },
      { event_id: expect.any(String), source_row_id: "old-unpriced", ts: oldTime * 1000, type: "mint_burn.large_mint" },
      { event_id: expect.any(String), source_row_id: "recent-review", ts: (recentTime + 1) * 1000, type: "mint_burn.large_burn" },
      { event_id: expect.any(String), source_row_id: "recent-unpriced", ts: recentTime * 1000, type: "mint_burn.large_mint" },
    ]);
    expect(await projectFlows(db)).toEqual({ projected: 0, advanced: null });
    expect(await projectFlows(db, { since: 0 })).toEqual({ projected: 0, advanced: null });
    expect(events.all()).toEqual(projected);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'tape-projector:cursor:mint_burn.large_flow'").get())
      .toEqual({ value: String(SEC) });
  });

  it("retracts claims after source reinsertion across the cutoff", async () => {
    const { db, sqlite } = fixtures.open();
    insertFlow(sqlite, { amount_usd: 20e6 });
    await projectFlows(db);
    sqlite.exec("DELETE FROM mint_burn_events");
    insertFlow(sqlite, { timestamp: SEC + 60, amount_usd: 5e6 });
    await projectFlows(db, { since: SEC + 30 });
    expect(sqlite.prepare("SELECT suppressed_at, suppression_reason FROM tape_events").get())
      .toEqual({ suppressed_at: SEC, suppression_reason: "flow-claim-retracted" });
  });

  it("retracts claims whose source became ineligible and republishes eligible corrections in place", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = (id: string, direction: string, timestamp: number, burn_type: string | null) =>
      insertFlow(sqlite, { id, direction, amount: 1, amount_usd: 20000000, timestamp, burn_type });
    for (const id of ["internal", "small", "unpriced", "review", "bridge", "amount", "same", "pruned", "dust"]) {
      insert(id, id === "review" ? "burn" : "mint", SEC - 100, id === "review" ? "effective_burn" : null);
    }
    await projectFlows(db);
    const claim = (id: string) => sqlite.prepare(
      "SELECT id, event_id, ts, type, created_at, title, suppressed_at, suppression_reason FROM tape_events WHERE source_row_id = ?",
    ).get(id)!;
    const before = Object.fromEntries(["amount", "same", "pruned", "internal"].map((id) => [id, claim(id)]));

    const update = (set: string, id: string) => sqlite.prepare(`UPDATE mint_burn_events SET ${set} WHERE id = ?`).run(id);
    update("flow_type = 'protocol_internal'", "internal");
    update("amount_usd = 5000000", "small");
    update("amount_usd = NULL", "unpriced");
    update("burn_type = 'review_required'", "review");
    update("flow_type = 'bridge_transfer'", "bridge");
    update("below_display_threshold = 1", "dust");
    update("amount_usd = 30000000", "amount");
    sqlite.prepare("DELETE FROM mint_burn_events WHERE id = 'pruned'").run();

    await projectFlows(db, { dryRun: true });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM tape_events WHERE suppressed_at IS NOT NULL").get()).toEqual({ n: 0 });

    await projectFlows(db);
    for (const id of ["internal", "small", "unpriced", "review", "bridge", "dust"]) {
      expect(claim(id)).toMatchObject({ suppressed_at: SEC, suppression_reason: "flow-claim-retracted" });
    }
    expect(claim("amount")).toMatchObject({
      id: before.amount.id, event_id: before.amount.event_id, created_at: before.amount.created_at,
      ts: before.amount.ts, type: before.amount.type,
      suppressed_at: null, title: expect.stringContaining("$30"),
    });
    expect(JSON.parse((sqlite.prepare("SELECT payload_json FROM tape_events WHERE source_row_id = 'amount'").get() as { payload_json: string }).payload_json).amountUsd)
      .toBe(30_000_000);
    expect(claim("same")).toEqual(before.same);
    expect(claim("pruned")).toEqual(before.pruned);

    update("flow_type = 'standard'", "internal");
    await projectFlows(db);
    await projectFlows(db, { since: 0 });
    expect(claim("internal")).toEqual({ ...before.internal, suppressed_at: SEC, suppression_reason: "flow-claim-retracted" });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM tape_events WHERE source_row_id = 'internal'").get()).toEqual({ n: 1 });
  });

  it("still publishes newly eligible flows when one stored claim payload is not valid JSON", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = (id: string, timestamp: number) =>
      insertFlow(sqlite, { id, amount: 20000000, amount_usd: 20000000, timestamp });
    insert("damaged-claim", SEC - 100);
    expect(await projectFlows(db)).toEqual({ projected: 1, advanced: SEC - 100 });

    sqlite.prepare("UPDATE tape_events SET payload_json = 'not json' WHERE source_row_id = 'damaged-claim'").run();

    insert("fresh-flow", SEC);
    const result = await projectFlows(db);

    expect(result.advanced).toBe(SEC);
    expect(sqlite.prepare(
      "SELECT type, coin_id, severity FROM tape_events WHERE source_row_id = 'fresh-flow'",
    ).get()).toEqual({ type: "mint_burn.large_mint", coin_id: "usdt-tether", severity: "notice" });
  });

  it("derives the same nonempty event identity independently of persistence", async () => {
    const first = mockTapeD1(withRows([makeFlow()])) as MockD1Database;
    const second = mockTapeD1(withRows([makeFlow()])) as MockD1Database;
    await projectFlows(first);
    await projectFlows(second);
    const firstIds = tapeInsertBindsForType(first, "mint_burn.large_mint").map((binds) => binds[0]);
    expect(firstIds).toEqual([expect.stringMatching(/\S+/)]);
    expect(tapeInsertBindsForType(second, "mint_burn.large_mint").map((binds) => binds[0])).toEqual(firstIds);
  });

  it("expands a full batch to include all rows at the cutoff timestamp before advancing", async () => {
    const { db, sqlite } = fixtures.open();
    for (const id of ["ethereum-0xa-0", "ethereum-0xb-0", "ethereum-0xc-0"]) {
      insertFlow(sqlite, { id, chain_id: "ethereum", timestamp: SEC });
    }
    insertFlow(sqlite, { id: "tron-pending", chain_id: "tron", timestamp: SEC });

    const result = await projectFlows(db, { maxRows: 2 });

    expect(result).toEqual({ projected: 3, advanced: SEC });
    expect(sqlite.prepare("SELECT source_row_id FROM tape_events ORDER BY source_row_id").all()).toEqual([
      { source_row_id: "ethereum-0xa-0" }, { source_row_id: "ethereum-0xb-0" }, { source_row_id: "ethereum-0xc-0" },
    ]);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'tape-projector:cursor:mint_burn.large_flow'").get())
      .toEqual({ value: String(SEC) });
  });

  it("emits nothing on an empty source", async () => {
    const db = mockTapeD1(withRows([])) as MockD1Database;
    await projectFlows(db);
    expect(tapeInsertBinds(db)).toHaveLength(0);
  });
});

const psiSample = (stored_at: number, score: number, band: string): Row => ({ stored_at, score, band, methodology_version: "3.3" });
const preparePsiSamples = (sqlite: DatabaseSync) => sqlite.prepare("INSERT INTO stability_index_samples (stored_at, score, band, methodology_version, components, input_snapshot) VALUES (?, ?, ?, '3.3', '{}', '{}')");

const MATCH_FETCH_SAMPLES = "WHERE s.stored_at > ?";
const MATCH_PRIOR_BAND = "WHERE s.stored_at <= ?";

function tables(samples: Row[], priors: Row[] = []): MockTableConfig[] {
  return [
    { match: "FROM cache WHERE key", rows: [] },
    // Prior-band lookup must match BEFORE the samples query (substring tie).
    { match: MATCH_PRIOR_BAND, rows: priors, first: priors[0] ?? null },
    { match: MATCH_FETCH_SAMPLES, rows: samples },
  ];
}

describe("psi projector", () => {
  it("scales severity to critical for MELTDOWN transitions", async () => {
    const db = mockTapeD1(
      tables([
        psiSample(SEC, 96, "BEDROCK"),
        psiSample(SEC + 900, 5, "MELTDOWN"),
      ]),
    ) as MockD1Database;

    await projectPsiBandShifts(db);
    const inserts = tapeInsertBindsForType(db, "psi.shifted_down");
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![2]).toBe("critical");
  });

  it("emits psi.shifted_up at info regardless of magnitude", async () => {
    const db = mockTapeD1(
      tables([
        psiSample(SEC, 50, "CRISIS"),
        psiSample(SEC + 900, 96, "BEDROCK"),
      ]),
    ) as MockD1Database;

    await projectPsiBandShifts(db);
    const ups = tapeInsertBindsForType(db, "psi.shifted_up");
    const downs = tapeInsertBindsForType(db, "psi.shifted_down");
    expect(ups).toHaveLength(1);
    expect(downs).toHaveLength(0);
    expect(ups[0]![2]).toBe("info");
  });

  it("uses the immediately preceding same-band score and keeps payloads identical across split scans", async () => {
    const scan = async (split: boolean) => {
      const { db, sqlite } = fixtures.open();
      const insert = preparePsiSamples(sqlite);
      insert.run(SEC, 99, "BEDROCK");
      insert.run(SEC + 900, 95, "BEDROCK");
      insert.run(SEC + 1800, 90, "STEADY");
      if (split) {
        expect(await projectPsiBandShifts(db, { maxRows: 2 })).toEqual({ projected: 0, advanced: SEC + 900 });
      }
      expect(await projectPsiBandShifts(db)).toEqual({ projected: 1, advanced: SEC + 1800 });
      return sqlite.prepare("SELECT event_id, source_row_id, payload_json FROM tape_events").get()!;
    };

    const oneShot = await scan(false);
    expect(JSON.parse(String(oneShot.payload_json))).toEqual({
      prevBand: "BEDROCK", newBand: "STEADY", prevScore: 95, newScore: 90, sampleAt: SEC + 1800,
    });
    expect(await scan(true)).toEqual(oneShot);
  });

  it("uses prior-batch band when only one sample appears in the new batch", async () => {
    const db = mockTapeD1([
      { match: "FROM cache WHERE key", rows: [{ key: "tape-projector:cursor:psi.band_changed", value: String(SEC - 1) }] },
      { match: MATCH_PRIOR_BAND, rows: [], first: psiSample(SEC - 900, 96, "BEDROCK") },
      { match: MATCH_FETCH_SAMPLES, rows: [psiSample(SEC + 900, 70, "FRACTURE")] },
    ]) as MockD1Database;

    await projectPsiBandShifts(db);
    const inserts = tapeInsertBindsForType(db, "psi.shifted_down");
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![2]).toBe("warning"); // BEDROCK → FRACTURE
  });

  it("persists one shift across cursor reruns and forced source replay", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = preparePsiSamples(sqlite);
    insert.run(SEC, 96, "BEDROCK");
    insert.run(SEC + 900, 70, "FRACTURE");
    await projectPsiBandShifts(db);
    const select = sqlite.prepare("SELECT event_id, source_row_id, type, severity FROM tape_events");
    const events = select.all();
    expect(events).toEqual([{
      event_id: expect.any(String), source_row_id: `${SEC + 900}:FRACTURE`, type: "psi.shifted_down", severity: "warning",
    }]);
    const cursor = sqlite.prepare("SELECT value FROM cache WHERE key = 'tape-projector:cursor:psi.band_changed'");
    expect(cursor.get()).toEqual({ value: String(SEC + 900) });
    await projectPsiBandShifts(db);
    await projectPsiBandShifts(db, { since: 0 });
    expect(select.all()).toEqual(events);
    expect(cursor.get()).toEqual({ value: String(SEC + 900) });
  });

  it.each([
    [false, 92], [true, 70],
  ])("supersedes a PSI transition and retains its permalink after exact sample repair (reversed=%s)", async (reversed, corrected) => {
    const { db, sqlite } = fixtures.open();
    const day = SEC - (SEC % 86400);
    const at = day + 900;
    const insert = preparePsiSamples(sqlite);
    insert.run(day, 92, "BEDROCK");
    insert.run(at, 88.2, "STEADY");
    await projectPsiBandShifts(db);
    const select = sqlite.prepare("SELECT event_id, suppressed_at, suppression_reason FROM tape_events");
    const original = select.get();
    sqlite.prepare("INSERT INTO stability_index (computed_at, score, band, components, input_snapshot) VALUES (?, 92, 'BEDROCK', '{}', ?)")
      .run(day, JSON.stringify({ referenceMarketRepair: { method: "samples",
        sampleScores: { [reversed ? day : at]: corrected } } }));
    await projectPsiBandShifts(db, { since: day, until: at, dryRun: true });
    expect(select.get()).toEqual(original);
    await projectPsiBandShifts(db, { since: day, until: at });
    expect(select.all()).toContainEqual({ ...original, suppressed_at: expect.any(Number), suppression_reason: "psi-sample-corrected" });
    const visible = sqlite.prepare("SELECT type FROM tape_events WHERE suppressed_at IS NULL");
    expect(visible.all()).toEqual(reversed ? [{ type: "psi.shifted_up" }] : []);
    expect(sqlite.prepare("SELECT score FROM stability_index_samples WHERE stored_at = ?").get(at)).toEqual({ score: 88.2 });
    const correctedClaim = select.all().find((row) => row.event_id !== original?.event_id);
    sqlite.prepare("UPDATE stability_index SET input_snapshot = '{}' WHERE computed_at = ?").run(day);
    await projectPsiBandShifts(db, { since: day, until: at });
    expect(visible.all()).toEqual([{ type: "psi.shifted_down" }]);
    expect(select.all()).toContainEqual(original);
    if (reversed) expect(select.all()).toContainEqual({
      ...correctedClaim, suppressed_at: expect.any(Number), suppression_reason: "psi-sample-corrected",
    });
  });

  it("derives the same nonempty shift identity independently of persistence", async () => {
    const samples = [
      psiSample(SEC, 96, "BEDROCK"),
      psiSample(SEC + 900, 70, "FRACTURE"),
    ];
    const first = mockTapeD1(tables(samples)) as MockD1Database;
    const second = mockTapeD1(tables(samples)) as MockD1Database;
    await projectPsiBandShifts(first);
    await projectPsiBandShifts(second);
    const firstIds = tapeInsertBindsForType(first, "psi.shifted_down").map((binds) => binds[0]);
    expect(firstIds).toEqual([expect.stringMatching(/\S+/)]);
    expect(tapeInsertBindsForType(second, "psi.shifted_down").map((binds) => binds[0])).toEqual(firstIds);
  });
});

const MATCH_GRADE_HISTORY = "FROM safety_grade_history";

function gradeRow(overrides: Row = {}): Row {
  return {
    stablecoin_id: "usdt-tether",
    recorded_at: SEC,
    grade: "A",
    score: 90,
    prev_grade: "B",
    prev_score: 75,
    methodology_version: "8.11",
    model: "v8",
    identity_schema_version: 1,
    policy_id: null,
    policy_digest: null,
    evaluation_build_digest: null,
    base_input_generation_id: null,
    model_publication_generation_id: null,
    transition_kind: "organic-grade-change",
    source_table: "safety_grade_history",
    source_row_id: `usdt-tether:${SEC}`,
    row_sort_id: `legacy:usdt-tether:${SEC}`,
    ...overrides,
  };
}

const BUILD_IDENTITY = {
  evaluation_build_digest: "a".repeat(64),
  base_input_generation_id: `report-cards-input:v1:${"b".repeat(64)}`,
};

function scoreTables(rows: Row[], cursor?: number): MockTableConfig[] {
  return [
    {
      match: "FROM cache WHERE key",
      rows: cursor == null ? [] : [{ key: "tape-projector:cursor:score.upgraded", value: String(cursor) }],
    },
    { match: MATCH_GRADE_HISTORY, rows },
  ];
}

const scoreDb = (row: Row) => mockTapeD1(scoreTables([gradeRow(row)])) as MockD1Database;

describe("score projector", () => {
  it("routes grade upgrades to score.upgraded with info severity", async () => {
    const db = scoreDb({});

    const result = await projectScoreUpgraded(db);

    expect(result).toEqual({ projected: 1, advanced: SEC });
    const inserts = tapeInsertBinds(db);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![1]).toBe("score.upgraded");
    expect(inserts[0]![2]).toBe("info");
    expect(inserts[0]![13]).toBe("usdt-tether:1700000000");
  });

  it("routes grade downgrades and scales severity by rank delta", async () => {
    const db = scoreDb({ grade: "B-", score: 65, prev_grade: "A", prev_score: 85 });

    const result = await projectScoreDowngraded(db);

    expect(result).toEqual({ projected: 1, advanced: SEC });
    const inserts = tapeInsertBinds(db);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![1]).toBe("score.downgraded");
    expect(inserts[0]![2]).toBe("severe");
  });

  it("skips equal-rank rows but advances the watermark past them", async () => {
    const db = scoreDb({ grade: "B", prev_grade: "B" });

    const result = await projectScoreUpgraded(db);

    expect(result).toEqual({ projected: 0, advanced: SEC });
    expect(tapeInsertBinds(db)).toHaveLength(0);
    expect(tapeCacheWriteBinds(db, "score.upgraded")[0]?.[1]).toBe(String(SEC));
  });

  it("expands a full batch through same-timestamp grade rows before advancing the watermark", async () => {
    const limitedRows = [
      gradeRow({ stablecoin_id: "usdt-tether", source_row_id: `usdt-tether:${SEC}`, row_sort_id: "1" }),
      gradeRow({ stablecoin_id: "usdc-circle", source_row_id: `usdc-circle:${SEC}`, row_sort_id: "2" }),
    ];
    const expandedRows = [
      ...limitedRows,
      gradeRow({ stablecoin_id: "dai-makerdao", source_row_id: `dai-makerdao:${SEC}`, row_sort_id: "3" }),
    ];
    const db = mockTapeD1([
      { match: "FROM cache WHERE key", rows: [] },
      { match: MATCH_GRADE_HISTORY, matchBinds: [0, 2], rows: limitedRows },
      { match: MATCH_GRADE_HISTORY, matchBinds: [0, SEC], rows: expandedRows },
    ]) as MockD1Database;

    const result = await projectScoreUpgraded(db, { maxRows: 2 });

    expect(result).toEqual({ projected: 3, advanced: SEC });
    expect(tapeInsertBinds(db).map((binds) => binds[13])).toEqual([
      "usdt-tether:1700000000",
      "usdc-circle:1700000000",
      "dai-makerdao:1700000000",
    ]);
    expect(tapeCacheWriteBinds(db, "score.upgraded")[0]?.[1]).toBe(String(SEC));
  });

  it("treats unknown grades as lower than NR for guarded fallback ordering", async () => {
    const db = scoreDb({ grade: "NR", score: null, prev_grade: "UNKNOWN", prev_score: null });

    const result = await projectScoreUpgraded(db);

    expect(result.projected).toBe(1);
    const inserts = tapeInsertBinds(db);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![1]).toBe("score.upgraded");
  });

  it("preserves V2 source identity for organic rows", async () => {
    const db = mockTapeD1(
      scoreTables([
        gradeRow({
          source_table: "safety_score_history_v2",
          source_row_id: "safety-score-history:v2:event:123",
          row_sort_id: "v2:safety-score-history:v2:event:123",
          ...BUILD_IDENTITY,
          model_publication_generation_id: "report-cards:8.11:123",
        }),
      ]),
    ) as MockD1Database;

    const result = await projectScoreUpgraded(db);

    expect(result.projected).toBe(1);
    const inserts = tapeInsertBinds(db);
    expect(inserts[0]?.[12]).toBe("safety_score_history_v2");
    expect(inserts[0]?.[13]).toBe("safety-score-history:v2:event:123");
    expect(JSON.parse(String(inserts[0]?.[11]))).toMatchObject({
      safetyScore: {
        identityStatus: "complete",
        identity: { model: "v8", evaluationBuildDigest: "a".repeat(64) },
      },
    });
  });

  it("retains V8 identity for dual-written legacy rows while marking true legacy rows unidentified", async () => {
    const dualWrittenSourceRowId = `usdt-tether:${SEC}`;
    const trueLegacySourceRowId = `usdc-circle:${SEC}`;
    const db = mockTapeD1(
      scoreTables([
        gradeRow({
          source_table: "safety_grade_history",
          source_row_id: dualWrittenSourceRowId,
          row_sort_id: "v2:safety-score-history:v2:usdt-tether:1700000000",
          ...BUILD_IDENTITY,
          model_publication_generation_id: "report-cards:8.11:1700000000",
        }),
        gradeRow({
          stablecoin_id: "usdc-circle",
          source_table: "safety_grade_history",
          source_row_id: trueLegacySourceRowId,
          row_sort_id: `legacy:${trueLegacySourceRowId}`,
        }),
      ]),
    ) as MockD1Database;

    const result = await projectScoreUpgraded(db);

    expect(result).toEqual({ projected: 2, advanced: SEC });
    const provenanceBySourceRowId = Object.fromEntries(
      tapeInsertBinds(db).map((binds) => [
        String(binds[13]),
        (JSON.parse(String(binds[11])) as { safetyScore: unknown }).safetyScore,
      ]),
    );
    expect(provenanceBySourceRowId[dualWrittenSourceRowId]).toEqual({
      identityStatus: "complete",
      identity: {
        model: "v8",
        schemaVersion: 1,
        methodologyVersion: "8.11",
        evaluationBuildDigest: "a".repeat(64),
        baseInputGenerationId: `report-cards-input:v1:${"b".repeat(64)}`,
        publicationGenerationId: "report-cards:8.11:1700000000",
      },
    });
    expect(provenanceBySourceRowId[trueLegacySourceRowId]).toEqual({
      identityStatus: "legacy-v8-unidentified",
      identity: null,
    });
  });

  it("projects an organic V9 row with complete policy provenance", async () => {
    const db = mockTapeD1(
      scoreTables([
        gradeRow({
          source_table: "safety_score_history_v2",
          source_row_id: "safety-score-history:v2:v9:123",
          row_sort_id: "v2:safety-score-history:v2:v9:123",
          methodology_version: "9.0",
          model: "v9",
          policy_id: "safety-score-v9-policy",
          policy_digest: "c".repeat(64),
          ...BUILD_IDENTITY,
          model_publication_generation_id: "safety-score-v9:123",
        }),
      ]),
    ) as MockD1Database;

    const result = await projectScoreUpgraded(db);

    expect(result).toEqual({ projected: 1, advanced: SEC });
    expect(JSON.parse(String(tapeInsertBinds(db)[0]?.[11]))).toMatchObject({
      safetyScore: {
        identityStatus: "complete",
        identity: {
          model: "v9",
          schemaVersion: 1,
          methodologyVersion: "9.0",
          policyId: "safety-score-v9-policy",
          policyDigest: "c".repeat(64),
          evaluationBuildDigest: "a".repeat(64),
          baseInputGenerationId: `report-cards-input:v1:${"b".repeat(64)}`,
          publicationGenerationId: "safety-score-v9:123",
        },
      },
    });
  });

  it.each([
    {
      name: "skips a V9 row whose policy identity is incomplete",
      overrides: {
        source_table: "safety_score_history_v2",
        source_row_id: "safety-score-history:v2:v9:123",
        row_sort_id: "v2:safety-score-history:v2:v9:123",
        model: "v9",
        policy_id: null,
        policy_digest: null,
        ...BUILD_IDENTITY,
        model_publication_generation_id: "safety-score-v9:123",
      },
    },
    {
      name: "does not project methodology-boundary baselines as organic movements",
      overrides: {
        transition_kind: "methodology-boundary-baseline",
        prev_grade: null,
        prev_score: null,
      },
    },
  ])("$name", async ({ overrides }) => {
    const db = scoreDb(overrides);

    const result = await projectScoreUpgraded(db);

    expect(result).toEqual({ projected: 0, advanced: SEC });
    expect(tapeInsertBinds(db)).toHaveLength(0);
  });

  it("does not insert events or advance the cursor during dry runs", async () => {
    const db = scoreDb({});

    const result = await projectScoreUpgraded(db, { dryRun: true });

    expect(result).toEqual({ projected: 1, advanced: null });
    expect(tapeInsertBinds(db)).toHaveLength(0);
    expect(tapeCacheWriteBinds(db, "score.upgraded")).toHaveLength(0);
  });

  it("does not publish a not-rated coin becoming rated as a grade upgrade", async () => {
    const db = scoreDb({ grade: "F", score: 20, prev_grade: "NR", prev_score: null });

    const result = await projectScoreUpgraded(db);

    expect(result).toEqual({ projected: 0, advanced: SEC });
    expect(tapeInsertBinds(db)).toHaveLength(0);
  });

  it("does not publish a rated coin losing its rating as a severe grade downgrade", async () => {
    const db = scoreDb({ grade: "NR", score: null, prev_grade: "A", prev_score: 85 });

    const result = await projectScoreDowngraded(db);

    expect(result).toEqual({ projected: 0, advanced: SEC });
    expect(tapeInsertBinds(db)).toHaveLength(0);
  });

  it("fuses upgrades and downgrades in one UNION query while gating each variant by its own cursor", async () => {
    const db = mockTapeD1([
      {
        match: "FROM cache WHERE key",
        matchBinds: ["tape-projector:cursor:score.upgraded"],
        rows: [{ key: "tape-projector:cursor:score.upgraded", value: String(SEC) }],
      },
      {
        match: "FROM cache WHERE key",
        matchBinds: ["tape-projector:cursor:score.downgraded"],
        rows: [{ key: "tape-projector:cursor:score.downgraded", value: String(SEC - 100) }],
      },
      {
        match: MATCH_GRADE_HISTORY,
        rows: [
          gradeRow({
            stablecoin_id: "usdt-tether",
            recorded_at: SEC,
            grade: "A",
            prev_grade: "B",
            source_row_id: `usdt-tether:${SEC}`,
            row_sort_id: "1",
          }),
          gradeRow({
            stablecoin_id: "usdc-circle",
            recorded_at: SEC,
            grade: "B-",
            prev_grade: "A",
            source_row_id: `usdc-circle:${SEC}`,
            row_sort_id: "2",
          }),
          gradeRow({
            stablecoin_id: "dai-makerdao",
            recorded_at: SEC + 10,
            grade: "A-",
            prev_grade: "B+",
            source_row_id: `dai-makerdao:${SEC + 10}`,
            row_sort_id: "3",
          }),
        ],
      },
    ]) as MockD1Database;

    const result = await projectScoreGradeTransitions(db);

    expect(result).toEqual({
      projected: 2,
      advanced: SEC + 10,
      perClass: { "score.upgraded": 1, "score.downgraded": 1 },
    });
    expect(db.getHistory().filter((entry) => entry.sql.includes(MATCH_GRADE_HISTORY))).toHaveLength(1);
    const inserts = tapeInsertBinds(db);
    expect(inserts.map((binds) => [binds[1], binds[13]])).toEqual([
      ["score.downgraded", `usdc-circle:${SEC}`],
      ["score.upgraded", `dai-makerdao:${SEC + 10}`],
    ]);
    expect(tapeCacheWriteBinds(db, "score.upgraded")[0]?.[1]).toBe(String(SEC + 10));
    expect(tapeCacheWriteBinds(db, "score.downgraded")[0]?.[1]).toBe(String(SEC + 10));
  });
});
