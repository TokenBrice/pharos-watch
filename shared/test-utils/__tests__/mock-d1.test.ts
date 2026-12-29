import type * as Vitest from "vitest";
import { afterEach, describe, expect, it, vi } from "vitest";

const cleanup = vi.hoisted(() => ({ callbacks: [] as Array<() => void> }));
vi.mock("vitest", async (importOriginal) => ({
  ...await importOriginal<typeof Vitest>(),
  onTestFinished: (callback: () => void) => cleanup.callbacks.push(callback),
}));

import { DatabaseSync } from "node:sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import {
  assertAllD1MatchesUsed,
  matchMarker,
  mockD1,
  mockD1Strict,
  sqlMarker,
  type MockD1Database,
} from "@shared/test-utils/mock-d1";

afterEach(() => {
  cleanup.callbacks.length = 0;
});

describe("mockD1 match accounting", () => {
  it("fails the finished test when a configured match was never selected", async () => {
    const db = mockD1Strict([
      { match: "SELECT stablecoin_id FROM stress_signals_latest", rows: [] },
      { match: "SELECT job FROM cron_runs", rows: [] },
    ]);
    await db.prepare("SELECT stablecoin_id FROM stress_signals_latest").all();
    expect(() => cleanup.callbacks[0]()).toThrow("mockD1: unused table match(es): SELECT job FROM cron_runs");
  });

  it("accepts a fixture set whose every match was selected", async () => {
    const db = mockD1([{ match: "FROM cron_runs", rows: [] }], { assertMatchesUsed: true });
    await db.prepare("SELECT job FROM cron_runs").all();
    expect(() => cleanup.callbacks[0]()).not.toThrow();
  });

  it("registers no automatic assertion for a fixture that did not opt in", () => {
    mockD1([{ match: "FROM cron_runs", rows: [] }]);
    expect(cleanup.callbacks).toHaveLength(0);
  });
});

describe("marker-based match tables", () => {
  const ROWS = [{ stablecoin_id: "usdt-tether" }];

  it("resolves a statement by its marker regardless of the surrounding SQL text", async () => {
    const db = mockD1([matchMarker("stress-signals:latest-all", ROWS)]);
    const reworded = await db
      .prepare(`SELECT ${sqlMarker("stress-signals:latest-all")} score, band, stablecoin_id FROM stress_signals_latest ORDER BY stablecoin_id`)
      .all();
    expect(reworded.results).toEqual(ROWS);
  });

  it("rejects a sibling statement on the same table that carries a different marker", async () => {
    const db = mockD1([matchMarker("stress-signals:latest-all", ROWS)]);
    await expect(
      db.prepare(`SELECT ${sqlMarker("stress-signals:latest-one")} score FROM stress_signals_latest WHERE stablecoin_id = ?`).bind("usdt-tether").all(),
    ).rejects.toThrow(/no match for SQL/);
  });

  it("carries fixture overrides through to the generated match table", async () => {
    const db = mockD1([matchMarker("dews:stress-latest-upsert", ROWS, { runMeta: { changes: 3 } })]);
    const written = await db.prepare(`${sqlMarker("dews:stress-latest-upsert")} INSERT OR REPLACE INTO stress_signals_latest VALUES (?) RETURNING stablecoin_id`).bind("usdt-tether").run();
    expect(written.meta).toEqual({ changes: 3 });
    expect(written.results).toEqual(ROWS);
  });
});

describe("sqlite D1 platform limits", () => {
  const db = createSqliteD1(new DatabaseSync(":memory:"));
  const sqlOf = (bytes: number) => `SELECT 1 /*${"é".repeat((bytes - 13) / 2)}*/`;

  it("caps bound values, numbered placeholders and UTF-8 statement bytes", async () => {
    const all = async (sql: string, count = 0) => db.prepare(sql).bind(...Array(count).fill(1)).all();
    await expect(all(`SELECT ${Array(100).fill("?").join("+")} AS n`, 100)).resolves.toMatchObject({ results: [{ n: 100 }] });
    await expect(all("SELECT ?100 AS n", 100)).resolves.toMatchObject({ results: [{ n: 1 }] });
    await expect(all("SELECT 1", 101)).rejects.toThrow("too many SQL variables");
    await expect(all("SELECT ?101")).rejects.toThrow("too many SQL variables");
    await expect(all(sqlOf(99_999))).resolves.toBeTruthy();
    await expect(all(sqlOf(100_001))).rejects.toThrow("statement too long");
  });
});

describe("mockD1 helper", () => {
  it("supports bind-aware matching and tracks statement history", async () => {
    const db = mockD1([
      { match: "FROM sample", rows: [{ value: "fallback" }] },
      { match: "FROM sample", matchBinds: [1], rows: [{ value: "one" }] },
      { match: "FROM sample", matchBinds: [2], rows: [{ value: "two" }] },
    ]);

    const one = await db
      .prepare("SELECT value FROM sample WHERE id = ?")
      .bind(1)
      .all<{ value: string }>();
    const two = await db
      .prepare("SELECT value FROM sample WHERE id = ?")
      .bind(2)
      .all<{ value: string }>();
    const fallback = await db
      .prepare("SELECT value FROM sample WHERE id = ?")
      .bind(3)
      .all<{ value: string }>();

    expect(one.results[0]?.value).toBe("one");
    expect(two.results[0]?.value).toBe("two");
    expect(fallback.results[0]?.value).toBe("fallback");
    expect(db.getHistory()).toEqual([
      { sql: "SELECT value FROM sample WHERE id = ?", binds: [1] },
      { sql: "SELECT value FROM sample WHERE id = ?", binds: [2] },
      { sql: "SELECT value FROM sample WHERE id = ?", binds: [3] },
    ]);
  });

  it("propagates batch failures after attempting all statements", async () => {
    const db = mockD1([
      { match: "FROM bad_table", rows: [], throwError: new Error("boom") },
      { match: "FROM good_table", rows: [{ ok: true }] },
    ]);

    await expect(
      db.batch([
        db.prepare("SELECT * FROM bad_table WHERE id = ?").bind(1),
        db.prepare("SELECT * FROM good_table WHERE id = ?").bind(2),
      ]),
    ).rejects.toThrow("boom");

    expect(db.getHistory()).toEqual([
      { sql: "SELECT * FROM bad_table WHERE id = ?", binds: [1] },
      { sql: "SELECT * FROM good_table WHERE id = ?", binds: [2] },
    ]);
  });

  it.each([
    ["all", (db: MockD1Database) => db.prepare("SELECT * FROM missing_all").all()],
    ["first", (db: MockD1Database) => db.prepare("SELECT * FROM missing_first").first()],
    ["run", (db: MockD1Database) => db.prepare("UPDATE missing_run SET value = 1").run()],
    ["raw", (db: MockD1Database) => db.prepare("SELECT * FROM missing_raw").raw()],
  ])("fails closed by default for unmatched %s() SQL", async (_method, execute) => {
    const db = mockD1();

    await expect(execute(db)).rejects.toThrow(/mockD1: no match for SQL: .*missing_/);
  });

  it.each([
    ["SELECT value FROM sample", [], null],
    ["SELECT value FROM cache WHERE key = ?", ["key"], null],
    ["SELECT value FROM cache WHERE key = ?", ["key"], { value: "override" }],
  ])("honors explicit first overrides before row inference: %s / %j / %j", async (sql, binds, first) => {
    const db = mockD1([{ match: sql, rows: [{ key: "key", value: "inferred" }], first }]);

    expect(await db.prepare(sql).bind(...binds).first()).toEqual(first);
    expect((await db.prepare(sql).bind(...binds).all()).results).toEqual([{ key: "key", value: "inferred" }]);
  });

  it.each([{ strict: true }, { strictSql: true }])("counts selected fixtures rather than SQL overlaps: %j", async (options) => {
    const db = mockD1([
      { match: "SELECT value FROM sample", rows: [{ value: "selected" }] },
      { match: "SELECT   value FROM sample", rows: [{ value: "shadowed" }] },
      { match: "SELECT value FROM optional", rows: [], allowUnused: true },
    ], options);

    expect((await db.prepare(" SELECT value FROM sample ").all()).results).toEqual([{ value: "selected" }]);
    expect(() => assertAllD1MatchesUsed(db)).toThrow("unused table match(es): SELECT   value FROM sample");
    await expect(db.prepare("SELECT value FROM sample LIMIT 1").all()).rejects.toThrow("no match");
  });

  it("exempts only allowUnused fixtures from selected-hit accounting", async () => {
    const db = mockD1([
      { match: "FROM sample", rows: [], allowUnused: true },
      { match: "FROM sample", matchBinds: [1], rows: [{ value: "specific" }] },
    ]);

    expect(() => db.assertAllMatchesUsed()).toThrow("unused table match(es): FROM sample");
    expect(await db.prepare("SELECT value FROM sample").bind(1).first()).toEqual({ value: "specific" });
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });
});

const connections: DatabaseSync[] = [];

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  connections.push(sqlite);
  sqlite.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)");
  return createSqliteD1(sqlite);
}

describe("SQLite D1 contracts", () => {
  afterEach(() => connections.splice(0).forEach((sqlite) => sqlite.close()));

  it("returns rows, scalar columns, null for no row, and rejects missing columns", async () => {
    const db = fixture();
    await db.prepare("INSERT INTO items VALUES (?, ?)").bind(1, "one").run();
    expect(await db.prepare("SELECT * FROM items").first()).toEqual({ id: 1, value: "one" });
    expect(await db.prepare("SELECT * FROM items").first("value")).toBe("one");
    expect(await db.prepare("SELECT * FROM items WHERE id = 2").first("value")).toBeNull();
    await expect(db.prepare("SELECT * FROM items").first("missing")).rejects.toThrow(/column/i);
  });

  it("preserves mixed batch read and returning rows with write metadata", async () => {
    const db = fixture();
    const results = await db.batch([
      db.prepare("INSERT INTO items VALUES (1, 'one')"),
      db.prepare("INSERT INTO items VALUES (2, 'two') RETURNING id, value"),
      db.prepare("SELECT * FROM items ORDER BY id"),
    ]);
    expect(results[0]).toMatchObject({ results: [], meta: { changes: 1, rows_written: 1 } });
    expect(results[1]).toMatchObject({ results: [{ id: 2, value: "two" }], meta: { changes: 1 } });
    expect(results[2]).toMatchObject({ results: [{ id: 1, value: "one" }, { id: 2, value: "two" }] });
  });

  it("orders standalone operations after an already submitted batch", async () => {
    const db = fixture();
    const batch = db.batch([db.prepare("INSERT INTO items VALUES (?, ?)").bind(1, "initial")]);
    const update = db.prepare("UPDATE items SET value = 'updated' WHERE id = 1").run();
    const first = db.prepare("SELECT value FROM items WHERE id = 1").first("value");
    const rows = db.prepare("SELECT value FROM items WHERE id = 1").all();
    const exec = db.exec("UPDATE items SET value = 'executed' WHERE id = 1");
    await Promise.all([batch, update, exec]);
    expect(await first).toBe("updated");
    expect((await rows).results).toEqual([{ value: "updated" }]);
    expect(await db.prepare("SELECT value FROM items WHERE id = 1").first("value")).toBe("executed");
  });

  it.each(["run", "exec"] as const)("isolates standalone %s and reads from a failed batch, then recovers", async (operation) => {
    const db = fixture();
    const failed = db.batch([
      db.prepare("INSERT INTO items VALUES (1, 'uncommitted')"),
      db.prepare("INSERT INTO items VALUES (1, 'duplicate')"),
    ]);
    const rejected = expect(failed).rejects.toThrow();
    // The old batch yields after its first write, leaving its transaction open.
    await Promise.resolve();
    const rows = db.prepare("SELECT * FROM items").all();
    const first = db.prepare("SELECT * FROM items").first();
    const independent = operation === "run"
      ? db.prepare("INSERT INTO items VALUES (2, 'independent')").run()
      : db.exec("INSERT INTO items VALUES (2, 'independent')");
    await rejected;
    expect((await rows).results).toEqual([]);
    expect(await first).toBeNull();
    await independent;
    await db.batch([db.prepare("INSERT INTO items VALUES (3, 'recovered')")]);
    expect((await db.prepare("SELECT id FROM items ORDER BY id").all()).results).toEqual([{ id: 2 }, { id: 3 }]);
  });
});
