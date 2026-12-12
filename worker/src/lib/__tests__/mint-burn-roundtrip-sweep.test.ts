import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { sweepRecentRoundtrips } from "../mint-burn-pipeline/roundtrip-sweep";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { rebuildMintBurnMaterializationHours } from "../mint-burn-pipeline/materialization-debt";
import { insertMintBurnRows } from "../mint-burn-pipeline/persistence";
import { reconcileAtomicRoundtripGroups } from "../mint-burn-pipeline/roundtrip-detection";
import { makeMintBurnRow } from "../../test-helpers/__shared/fixtures";
import type { MintBurnRow } from "../mint-burn-pipeline/types";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => fixtures.closeAll());

function seedPair(sqlite: DatabaseSync, tx: string, burnAmount = 1000, timestamp = 1700000000, coin = "usdc-circle") {
  const insert = sqlite.prepare(`INSERT INTO mint_burn_events
    (id, stablecoin_id, symbol, chain_id, direction, amount, amount_raw, amount_usd, burn_type, tx_hash, block_number, timestamp, explorer_tx_url, flow_type)
    VALUES (?, ?, 'USDC', 'ethereum', ?, ?, ?, ?, ?, ?, 1, ?, '', 'standard')`);
  insert.run(`${tx}-mint`, coin, "mint", 1000, "1000000", 1000, null, tx, timestamp);
  insert.run(`${tx}-burn`, coin, "burn", burnAmount, String(Math.round(burnAmount * 1000)), burnAmount, "effective_burn", tx, timestamp);
}

describe("sweepRecentRoundtrips", () => {
  it("returns no affected hours when no roundtrips exist", async () => {
    const { db } = fixtures.open();
    expect(await sweepRecentRoundtrips(db, 1700001000)).toEqual({ reclassified: 0, affectedHours: new Map(), saturated: false });
  });

  it("reclassifies persisted cross-run rows and recomputes the exact affected bucket", async () => {
    const { db, sqlite } = fixtures.open();
    seedPair(sqlite, "0xaaa");
    const result = await sweepRecentRoundtrips(db, 1700001000);
    expect(result.reclassified).toBe(2);
    expect([...result.affectedHours]).toEqual([["usdc-circle-ethereum-1699999200", {
      stablecoinId: "usdc-circle", chainId: "ethereum", hourTs: 1699999200,
    }]]);
    expect(sqlite.prepare("SELECT flow_type FROM mint_burn_events ORDER BY id").all()).toEqual([
      { flow_type: "atomic_roundtrip" }, { flow_type: "atomic_roundtrip" },
    ]);
    expect(sqlite.prepare("SELECT * FROM mint_burn_hourly").get()).toEqual({
      stablecoin_id: "usdc-circle", chain_id: "ethereum", hour_ts: 1699999200,
      mint_count: 0, burn_count: 0, mint_unpriced_event_count: 0, burn_unpriced_event_count: 0,
      mint_unresolved_event_count: 0, burn_unresolved_event_count: 0,
      mint_volume_usd: 0, burn_volume_usd: 0, net_flow_usd: 0,
    });
  });

  it("keeps classification and debt atomic when the source update fails", async () => {
    const { sqlite } = fixtures.open();
    seedPair(sqlite, "failed");
    const db = createSqliteD1(sqlite, { onRun(sql) {
      if (sql.includes("UPDATE mint_burn_events")) throw new Error("injected classification failure");
    } });
    await expect(sweepRecentRoundtrips(db, 1700001000)).rejects.toThrow("injected classification failure");
    expect(sqlite.prepare("SELECT flow_type FROM mint_burn_events").all())
      .toEqual([{ flow_type: "standard" }, { flow_type: "standard" }]);
    expect(sqlite.prepare("SELECT * FROM mint_burn_dirty_hours").all()).toEqual([]);
  });

  it("keeps every mutated hour dirty after rebuild failure without recovering unpriced classifications", async () => {
    const { db, sqlite } = fixtures.open();
    seedPair(sqlite, "multi-hour");
    sqlite.prepare(`UPDATE mint_burn_events SET timestamp = 1700003600, amount_usd = NULL,
      price_repair_status = 'pending_aggregate' WHERE direction = 'burn'`).run();
    const failingDb = createSqliteD1(sqlite, { onRun(sql) {
      if (sql.includes("INSERT INTO mint_burn_hourly")) throw new Error("injected rebuild failure");
    } });
    await expect(sweepRecentRoundtrips(failingDb, 1700005000)).rejects.toThrow("injected rebuild failure");
    expect(sqlite.prepare("SELECT flow_type FROM mint_burn_events").all())
      .toEqual([{ flow_type: "atomic_roundtrip" }, { flow_type: "atomic_roundtrip" }]);
    expect(sqlite.prepare("SELECT hour_ts FROM mint_burn_dirty_hours ORDER BY hour_ts").all())
      .toEqual([{ hour_ts: 1699999200 }, { hour_ts: 1700002800 }]);
    await rebuildMintBurnMaterializationHours(db, new Map([
      ["first", { stablecoinId: "usdc-circle", chainId: "ethereum", hourTs: 1699999200 }],
      ["second", { stablecoinId: "usdc-circle", chainId: "ethereum", hourTs: 1700002800 }],
    ]));
    expect(sqlite.prepare("SELECT price_repair_status, amount_usd FROM mint_burn_events WHERE direction = 'burn'").get())
      .toEqual({ price_repair_status: "pending_aggregate", amount_usd: null });
    expect(sqlite.prepare("SELECT mint_count, burn_count, net_flow_usd FROM mint_burn_hourly ORDER BY hour_ts").all())
      .toEqual([{ mint_count: 0, burn_count: 0, net_flow_usd: 0 }, { mint_count: 0, burn_count: 0, net_flow_usd: 0 }]);
    expect(sqlite.prepare("SELECT * FROM mint_burn_dirty_hours").all()).toEqual([]);
  });

  it("preserves every unequal raw residual, including the old tolerance boundary", async () => {
    const { db, sqlite } = fixtures.open();
    seedPair(sqlite, "boundary", 995);
    seedPair(sqlite, "outside", 994.999);
    expect((await sweepRecentRoundtrips(db, 1700001000)).reclassified).toBe(0);
    expect(sqlite.prepare("SELECT tx_hash, flow_type FROM mint_burn_events WHERE direction = 'burn' ORDER BY tx_hash").all()).toEqual([
      { tx_hash: "boundary", flow_type: "standard" }, { tx_hash: "outside", flow_type: "standard" },
    ]);
  });

  it("bounds oldest-first selection and resolves tied timestamps by coin then transaction", async () => {
    const { db, sqlite } = fixtures.open();
    seedPair(sqlite, "newest", 1000, 1700000001);
    seedPair(sqlite, "aaa", 1000, 1700000000, "usdt-tether");
    for (let index = 200; index >= 0; index--) seedPair(sqlite, `tx-${String(index).padStart(3, "0")}`);
    const result = await sweepRecentRoundtrips(db, 1700001000);
    expect(result).toMatchObject({ reclassified: 400, saturated: true });
    expect(sqlite.prepare("SELECT tx_hash FROM mint_burn_events WHERE direction = 'mint' AND flow_type = 'standard' ORDER BY tx_hash").all())
      .toEqual([{ tx_hash: "aaa" }, { tx_hash: "newest" }, { tx_hash: "tx-200" }]);
  });

  it("does not let the first page of unequal groups starve a later exact group", async () => {
    const { db, sqlite } = fixtures.open();
    for (let index = 0; index < 200; index++) seedPair(sqlite, `unequal-${index}`, 999);
    seedPair(sqlite, "later-exact", 1000, 1700000001);
    expect(await sweepRecentRoundtrips(db, 1700001000)).toMatchObject({ reclassified: 0, saturated: true });
    expect(await sweepRecentRoundtrips(db, 1700001000)).toMatchObject({ reclassified: 2, saturated: false });
  });

  it.each(["standard", "atomic_roundtrip"])("preserves legacy %s tags without raw evidence", async (flow_type) => {
    const { db, sqlite } = fixtures.open();
    seedPair(sqlite, "legacy");
    sqlite.prepare("UPDATE mint_burn_events SET amount_raw = NULL, flow_type = ?").run(flow_type);
    expect((await sweepRecentRoundtrips(db, 1700001000)).reclassified).toBe(0);
    expect(sqlite.prepare("SELECT flow_type FROM mint_burn_events").all()).toEqual([{ flow_type }, { flow_type }]);
  });

  it("fences the BigInt decision against a concurrent transaction sibling", async () => {
    const { sqlite } = fixtures.open();
    seedPair(sqlite, "concurrent");
    let injected = false;
    const db = createSqliteD1(sqlite, { onAll(sql) {
      if (!injected && sql.includes("FROM mint_burn_events e JOIN json_each")) {
        injected = true;
        sqlite.exec(`INSERT INTO mint_burn_events
          (id, stablecoin_id, symbol, chain_id, direction, amount, amount_raw, tx_hash, block_number, timestamp, explorer_tx_url, flow_type)
          VALUES ('new-sibling', 'usdc-circle', 'USDC', 'ethereum', 'mint', 1, '1000', 'concurrent', 1, 1700000000, '', 'standard')`);
      }
    } });
    expect((await sweepRecentRoundtrips(db, 1700001000)).reclassified).toBe(0);
    expect(sqlite.prepare("SELECT DISTINCT flow_type FROM mint_burn_events").all()).toEqual([{ flow_type: "standard" }]);
    expect(sqlite.prepare("SELECT * FROM mint_burn_dirty_hours").all()).toEqual([]);
  });
});

const row = (direction: "mint" | "burn", overrides: Partial<MintBurnRow> = {}) => makeMintBurnRow({
  id: direction, direction, amount: 100, amount_usd: 100, amount_raw: "100000",
  tx_hash: "tx", block_number: 1, timestamp: 1700000000, ...overrides,
});

describe("reconcileAtomicRoundtripGroups", () => {
  it.each([
    [row("mint"), row("mint", { id: "second" })],
    [row("burn")],
    [row("mint"), row("burn", { tx_hash: "other" })],
    [row("mint"), row("burn", { stablecoin_id: "other" })],
    [row("mint"), row("burn", { chain_id: "arbitrum" })],
    [row("mint", { tx_hash: "" }), row("burn", { tx_hash: "" })],
    [row("mint"), row("burn", { supply_proof_id: "missing" })],
    [row("mint"), row("burn", { flow_type: "bridge_transfer" })],
    [row("mint"), row("burn", { flow_type: "protocol_internal" })],
    [row("mint"), row("burn", { burn_type: "review_required" })],
    [row("mint"), row("burn", { burn_type: "bridge_burn" })],
    [row("mint", { burn_type: "review_required" }), row("burn")],
  ])("preserves one-sided, separately identified or excluded legs (%#)", async (...rows) => {
    const { db, sqlite } = fixtures.open();
    await insertMintBurnRows(db, rows);
    expect((await reconcileAtomicRoundtripGroups(db, rows)).changed).toBe(0);
    expect(sqlite.prepare("SELECT id, flow_type, burn_type FROM mint_burn_events ORDER BY rowid").all())
      .toEqual(rows.map(({ id, flow_type, burn_type }) => ({ id, flow_type, burn_type })));
  });

  it("rejects missing, zero or malformed raw legs alongside an exact pair", async () => {
    const { db, sqlite } = fixtures.open();
    await insertMintBurnRows(db, [row("mint"), row("burn"), row("burn", { id: "extra" })]);
    for (const raw of [null, "0", "", "1.2", "-1", "garbage"]) {
      // Simulate corrupt evidence that the current schema rejects on write.
      sqlite.exec("PRAGMA ignore_check_constraints = ON");
      sqlite.prepare("UPDATE mint_burn_events SET amount_raw = ? WHERE id = 'extra'").run(raw);
      sqlite.exec("PRAGMA ignore_check_constraints = OFF");
      expect((await sweepRecentRoundtrips(db, 1700001000)).reclassified, String(raw)).toBe(0);
    }
  });

  it("requires exact split sums beyond REAL precision and preserves a separate signed residual", async () => {
    const { db, sqlite } = fixtures.open();
    const raw = 10n ** 36n;
    const large = { amount_raw: String(raw), amount: 1e18, amount_usd: 1e18 };
    await insertMintBurnRows(db, [
      row("mint", large), row("burn", large),
      row("mint", { id: "dust", amount_raw: "1", amount: 1e-18, amount_usd: 1e-18 }),
      row("mint", { id: "bridge", flow_type: "bridge_transfer", amount_raw: null }),
      row("mint", { id: "plus", tx_hash: "residual" }),
      row("burn", { id: "minus", tx_hash: "residual", amount: 100.4, amount_usd: 100.4, amount_raw: "100400" }),
    ]);
    expect((await sweepRecentRoundtrips(db, 1700001000)).reclassified).toBe(0);
    sqlite.prepare("UPDATE mint_burn_events SET amount_raw = ? WHERE id = 'burn'").run(String(raw + 1n));
    expect((await sweepRecentRoundtrips(db, 1700001000)).reclassified).toBe(3);
    expect(sqlite.prepare("SELECT id, flow_type FROM mint_burn_events WHERE flow_type != 'atomic_roundtrip' ORDER BY id").all())
      .toEqual([{ id: "bridge", flow_type: "bridge_transfer" }, { id: "minus", flow_type: "standard" }, { id: "plus", flow_type: "standard" }]);
    expect(sqlite.prepare("SELECT net_flow_usd FROM mint_burn_hourly").get()?.net_flow_usd).toBeCloseTo(-0.4);
  });
});
