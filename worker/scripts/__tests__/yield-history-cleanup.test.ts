import { runOperatorCli } from "./operator-cli.test-support";
import type * as ChildProcessModule from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { LEGACY_BEST_YIELD_SOURCE_KEY } from "../../src/lib/yield-history-ownership-handoffs";
import {
  createYieldHistoryCleanupArtifact,
  deleteCleanupRowsFromSqlite,
  loadCleanupRowsFromSqlite,
  parseYieldHistoryCleanupCliOptions,
  parseYieldHistoryCleanupArtifact,
  restoreCleanupRowsToSqlite,
  runYieldHistoryCleanupCli,
} from "../yield-history-cleanup";
import { createD1Client } from "../../../scripts/lib/remote-d1";
import { createWorkerD1Client } from "../lib/remote-d1";
import type * as RemoteD1Module from "../lib/remote-d1";
import type { RemoteD1Client } from "../lib/remote-d1";

vi.mock("../lib/remote-d1", async (importOriginal) => ({
  ...(await importOriginal<typeof RemoteD1Module>()),
  createWorkerD1Client: vi.fn(),
}));

const execFileSyncMock = vi.hoisted(() => vi.fn<(file: string, args: readonly string[]) => string>());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcessModule>()),
  execFileSync: execFileSyncMock,
}));

function createSeededDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "yield-history-cleanup-test-"));
  const path = join(dir, "test.sqlite");
  tempPaths.push(path);
  seedDb(path);
  return path;
}

function seedDb(path: string): void {
  // The drill runs against the real migrated schema: a column that leaves the
  // migration (or the export list) breaks the round-trip instead of silently
  // losing data. Every exported column is non-NULL in at least one targeted row.
  const db = createLatestSchemaSqlite().sqlite;
  try {
    const insert = db.prepare(`
      INSERT INTO yield_history (
        stablecoin_id, source_key, recorded_at, is_best, apy, apy_base, apy_reward,
        exchange_rate, source_tvl_usd, data_source, warning_signals, yield_source, yield_type,
        publication_generation_id, publication_state, pys_at_publish, safety_at_publish,
        variance_at_publish, pys_inputs_at_publish
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insert.run("usde-ethena", "66985a81-9c51-46ca-9977-42b4fe7bc6df", 1_700_000_360, 0, 5.2, null, null, 1.0001, 10_100_000, "defillama", null, "Ethena staking (sUSDe)", "nav-appreciation", "gen-usde-2", "published", 55.3, 90.2, 0.013, '{"apy30d":5.2}');
    insert.run("usde-ethena", LEGACY_BEST_YIELD_SOURCE_KEY, 1_700_000_000, 1, 5.1, 4.9, 0.2, 1.0, 10_000_000, "defillama", '["reward-heavy"]', "Ethena staking (sUSDe)", "nav-appreciation", "gen-usde-1", "published", 55.2, 90.1, 0.012, '{"apy30d":5.1}');
    insert.run("usds-sky", "d8c4eff5-c8a9-46fc-a888-057c4c668e72", 1_700_000_720, 0, 4.0, null, null, null, 8_000_000, "defillama", null, "Sky Savings Rate (sUSDS)", "lending-vault", "gen-usds-1", "published", 41.5, 88.4, 0.014, '{"apy30d":4.0}');
    insert.run("susde-ethena", "onchain:susde-ethena", 1_700_001_080, 1, 5.3, null, null, null, 10_200_000, "onchain", null, "Ethena staking (sUSDe)", "nav-appreciation", "gen-susde-1", "published", 56.1, 91.0, 0.015, '{"apy30d":5.3}');
    insert.run("usde-ethena", "unrelated-pool", 1_700_001_440, 0, 2.0, null, null, null, 100, "defillama", null, "Unrelated lending", "lending", "gen-usde-3", "failed", 12.3, 70.0, 0.02, '{"apy30d":2.0}');

    const insertDaily = db.prepare(`
      INSERT INTO yield_history_daily (
        stablecoin_id, source_key, snapshot_date, recorded_at, is_best, apy, apy_base, apy_reward,
        exchange_rate, source_tvl_usd, data_source, warning_signals, yield_source, yield_type,
        publication_generation_id, publication_state, pys_at_publish, safety_at_publish,
        variance_at_publish, pys_inputs_at_publish
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertDaily.run("usde-ethena", "66985a81-9c51-46ca-9977-42b4fe7bc6df", 1_699_968_000, 1_700_000_000, 1, 5.1, 4.9, 0.2, 1.0, 10_000_000, "defillama", null, "Ethena staking (sUSDe)", "nav-appreciation", "gen-usde-1", "published", 55.2, 90.1, 0.012, '{"apy30d":5.1}');
    insertDaily.run("susde-ethena", "onchain:susde-ethena", 1_699_968_000, 1_700_001_080, 1, 5.3, null, null, null, 10_200_000, "onchain", null, "Ethena staking (sUSDe)", "nav-appreciation", "gen-susde-1", "published", 56.1, 91.0, 0.015, '{"apy30d":5.3}');
    // This daily-only observation outlived the hourly retention window.
    insertDaily.run("usds-sky", "d8c4eff5-c8a9-46fc-a888-057c4c668e72", 1_680_048_000, 1_680_080_000, 0, 3.8, 3.5, 0.3, 1.02, 7_000_000, "defillama", '["reward-heavy"]', "Sky Savings Rate (sUSDS)", "lending-vault", "gen-usds-old", "published", 40.1, 87.2, 0.016, '{"apy30d":3.8}');

    db.exec("UPDATE yield_history SET source_observed_at = recorded_at - 1800 WHERE stablecoin_id = 'usde-ethena'");
    db.exec("UPDATE yield_history_daily SET source_observed_at = recorded_at - 3600 WHERE stablecoin_id = 'usde-ethena'");

    writeFileSync(path, db.serialize());
  } finally {
    db.close();
  }
}

function readAllRows(path: string, table: "yield_history" | "yield_history_daily" = "yield_history") {
  const db = new DatabaseSync(path);
  try {
    const lastOrderingColumn = table === "yield_history" ? "recorded_at" : "snapshot_date";
    return db.prepare(`SELECT * FROM ${table} ORDER BY stablecoin_id, source_key, ${lastOrderingColumn}`).all();
  } finally {
    db.close();
  }
}

function readHistory(path: string) {
  return { hourly: readAllRows(path), daily: readAllRows(path, "yield_history_daily") };
}

function cleanupArtifact(path: string) {
  return createYieldHistoryCleanupArtifact(loadCleanupRowsFromSqlite(path), "ops");
}

function armWriterPause(sqlite: DatabaseSync, now: number): void {
  sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(
    "yield-history-cleanup:writer-pause", JSON.stringify({ reason: "cleanup", pausedAt: now, operator: "ops" }), now,
  );
}

const executeArgs = ["--execute", "--confirm", "yield-history-cleanup"];
const tempPaths: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  for (const path of tempPaths.splice(0)) {
    rmSync(path.replace(/\/test\.sqlite$/, ""), { recursive: true, force: true });
  }
});

describe("yield-history-cleanup", () => {
  it.each([
    { pause: false, leaseDelta: -1 },
    { pause: true, leaseDelta: 0 },
    { pause: true, leaseDelta: 1 },
    { pause: true, leaseDelta: -1 },
  ])("enforces Wrangler pause=$pause and lease delta=$leaseDelta for cleanup and restore", async ({ pause, leaseDelta }) => {
    const now = 1_800_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    const path = createSeededDb();
    const before = readHistory(path);
    const artifact = cleanupArtifact(path);
    const restorePath = path.replace("test.sqlite", "restore.json");
    writeFileSync(restorePath, JSON.stringify(artifact));
    const sqlite = new DatabaseSync(path);
    try {
      // cache and cron_leases already exist with the migrated schemas; the
      // test only needs the columns the script's guarded queries touch.
      if (pause) armWriterPause(sqlite, now);
      sqlite
        .prepare("INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at) VALUES ('sync-yield-data', 'test', ?, ?, ?)")
        .run(now + leaseDelta, now, now);
      vi.mocked(createWorkerD1Client).mockReturnValue({
        query: (sql: string) => sqlite.prepare(sql).all(),
        executeStatements: (statements: string[]) => { for (const sql of statements) sqlite.exec(sql); },
        queryRaw: () => '[{"success":true,"results":[]}]',
      } as RemoteD1Client);
      const dependencies = { printJson: vi.fn() };
      if (!pause || leaseDelta >= 0) {
        const reason = pause ? /lease is active/ : /pause guard is not armed/;
        await expect(runYieldHistoryCleanupCli([...executeArgs, "--export", restorePath], dependencies)).rejects.toThrow(reason);
        expect(readAllRows(path)).toEqual(before.hourly);
        await expect(runYieldHistoryCleanupCli([...executeArgs, "--restore", restorePath], dependencies)).rejects.toThrow(reason);
        expect(readHistory(path)).toEqual(before);
      } else {
        await runYieldHistoryCleanupCli(["--export", restorePath], dependencies);
        const exported = parseYieldHistoryCleanupArtifact(JSON.parse(readFileSync(restorePath, "utf8")));
        expect(exported.hourlyRows).toEqual(artifact.hourlyRows);
        expect(exported.dailyRows).toEqual(artifact.dailyRows);
        await runYieldHistoryCleanupCli([...executeArgs, "--export", restorePath], dependencies);
        expect(readAllRows(path)).toEqual(before.hourly.filter((row) =>
          row.stablecoin_id === "susde-ethena" || row.source_key === "unrelated-pool"));
        await runYieldHistoryCleanupCli([...executeArgs, "--restore", restorePath], dependencies);
        expect(readHistory(path)).toEqual(before);
        expect(dependencies.printJson).toHaveBeenLastCalledWith(expect.objectContaining({
          restored: { hourly: 3, daily: 2 },
        }));
      }
    } finally {
      sqlite.close();
    }
  });

  it("aborts cleanup and restore without mutation when the lease query returns a failed D1 envelope", async () => {
    const path = createSeededDb();
    const before = readHistory(path);
    const restorePath = path.replace("test.sqlite", "restore.json");
    writeFileSync(restorePath, JSON.stringify(cleanupArtifact(path)));
    const sqlite = new DatabaseSync(path);
    const executeStatements = vi.fn();
    try {
      const now = Math.floor(Date.now() / 1000);
      armWriterPause(sqlite, now);
      execFileSyncMock.mockImplementation((_file, args) => {
        const sql = args[args.indexOf("--command") + 1]!;
        return JSON.stringify([sql.includes("FROM cron_leases")
          ? { success: false, results: [], error: "lease read unavailable" }
          : { success: true, results: sqlite.prepare(sql).all() }]);
      });
      vi.mocked(createWorkerD1Client).mockReturnValue({ ...createD1Client("stablecoin-db"), executeStatements });
      for (const operation of [[...executeArgs, "--export", restorePath], [...executeArgs, "--restore", restorePath]]) {
        await expect(runYieldHistoryCleanupCli(operation, { printJson: vi.fn() })).rejects.toThrow("lease read unavailable");
      }
      expect(executeStatements).not.toHaveBeenCalled();
      expect(readHistory(path)).toEqual(before);
    } finally {
      sqlite.close();
    }
  });

  it("refuses remote cleanup without an export artifact before any pause or lease read", async () => {
    const client = { ...createD1Client("stablecoin-db"), query: vi.fn(() => []), executeStatements: vi.fn() };
    vi.mocked(createWorkerD1Client).mockReturnValue(client);
    await expect(runYieldHistoryCleanupCli(executeArgs, { printJson: vi.fn() }))
      .rejects.toThrow("Remote cleanup requires --export <artifact> before --execute");
    expect(client.executeStatements).not.toHaveBeenCalled();
    expect(client.query.mock.calls.some((call) => /cron_leases|writer-pause/.test(String(call)))).toBe(false);
  });

  it("rejects restore artifacts holding unrelated identities or duplicate tier rows before any write", async () => {
    const path = createSeededDb();
    const before = readHistory(path);
    const artifact = cleanupArtifact(path);
    const unrelated = { ...artifact.hourlyRows[0]!, stablecoin_id: "unrelated", source_key: "unrelated" };
    const foreignSource = { ...artifact.hourlyRows[0]!, source_key: "not-handed-off" };
    for (const [hourlyRows, reason] of [
      [[...artifact.hourlyRows, unrelated], /outside the yield-history ownership handoffs/],
      [[...artifact.hourlyRows, foreignSource], /outside the yield-history ownership handoffs/],
      [[...artifact.hourlyRows, artifact.hourlyRows[0]!], /hourly row identity .* is duplicated/],
    ] as const) {
      expect(() => parseYieldHistoryCleanupArtifact({ ...artifact, hourlyRows, hourlyRowCount: hourlyRows.length })).toThrow(reason);
    }
    expect(() => parseYieldHistoryCleanupArtifact({
      ...artifact, dailyRows: [...artifact.dailyRows, artifact.dailyRows[0]!], dailyRowCount: artifact.dailyRowCount + 1,
    })).toThrow(/daily row identity .* is duplicated/);
    const restorePath = path.replace("test.sqlite", "unrelated.json");
    writeFileSync(restorePath, JSON.stringify({ ...artifact, hourlyRows: [...artifact.hourlyRows, unrelated], hourlyRowCount: artifact.hourlyRowCount + 1 }));
    await expect(runYieldHistoryCleanupCli(["--sqlite", path, "--restore", restorePath, "--execute"], { printJson: vi.fn() })).rejects.toThrow(/outside/);
    await expect(runYieldHistoryCleanupCli(["--restore", restorePath, ...executeArgs], { printJson: vi.fn() })).rejects.toThrow(/outside/);
    expect(readHistory(path)).toEqual(before);
    expect(createWorkerD1Client).not.toHaveBeenCalled();
  });

  it("parses destructive mode through the shared guard with remote dry-run as the default", () => {
    const options = parseYieldHistoryCleanupCliOptions(["--export", "cleanup.json", "--operator", "ops"]);

    expect(options).toMatchObject({
      help: false,
      exportPath: "cleanup.json",
      operator: "ops",
      remote: true,
      execute: false,
      armWriterPause: false,
      clearWriterPause: false,
    });
    expect(options.operationMode).toEqual({
      dryRun: true,
      remote: true,
      targetFlag: "--remote",
    });
  });

  it("accepts the yield-history-cleanup confirmation token for live local D1 mode", () => {
    const options = parseYieldHistoryCleanupCliOptions([
      "--local",
      "--execute",
      "--confirm",
      "yield-history-cleanup",
    ]);

    expect(options).toMatchObject({
      remote: false,
      execute: true,
    });
    expect(options.operationMode).toEqual({
      dryRun: false,
      remote: false,
      targetFlag: "--local",
    });
  });

  it("rejects live mode without the cleanup confirmation token", () => {
    expect(() => parseYieldHistoryCleanupCliOptions(["--execute"])).toThrow(
      "live mutation requires --execute --confirm yield-history-cleanup",
    );
  });

  it("keeps writer-pause changes in dry-run mode without live confirmation", async () => {
    const setWriterPause = vi.fn();
    const clearWriterPause = vi.fn();
    const printJson = vi.fn();
    const dependencies = { setWriterPause, clearWriterPause, printJson };

    await runYieldHistoryCleanupCli(["--arm-writer-pause", "--operator", "ops"], dependencies);
    await runYieldHistoryCleanupCli(["--clear-writer-pause"], dependencies);

    expect(setWriterPause).not.toHaveBeenCalled();
    expect(clearWriterPause).not.toHaveBeenCalled();
    expect(printJson).toHaveBeenNthCalledWith(1, expect.objectContaining({
      action: "arm-writer-pause",
      mode: "dry-run",
      operator: "ops",
      remote: true,
    }));
    expect(printJson).toHaveBeenNthCalledWith(2, expect.objectContaining({
      action: "clear-writer-pause",
      mode: "dry-run",
      remote: true,
    }));
  });

  it("executes writer-pause changes only in confirmed live mode", async () => {
    const setWriterPause = vi.fn();
    const clearWriterPause = vi.fn();
    const printJson = vi.fn();
    const dependencies = { setWriterPause, clearWriterPause, printJson };
    const liveArgs = ["--execute", "--confirm", "yield-history-cleanup"];

    await runYieldHistoryCleanupCli(["--arm-writer-pause", "--operator", "ops", ...liveArgs], dependencies);
    await runYieldHistoryCleanupCli(["--clear-writer-pause", ...liveArgs], dependencies);

    expect(setWriterPause).toHaveBeenCalledOnce();
    expect(setWriterPause).toHaveBeenCalledWith(true, "ops");
    expect(clearWriterPause).toHaveBeenCalledOnce();
    expect(clearWriterPause).toHaveBeenCalledWith(true);
    expect(printJson).toHaveBeenNthCalledWith(1, expect.objectContaining({ armed: true, remote: true }));
    expect(printJson).toHaveBeenNthCalledWith(2, expect.objectContaining({ cleared: true, remote: true }));
  });

  it("[entrypoint integration] prints direct-run guard refusals without an unhandled rejection", async () => {
    const result = await runOperatorCli(
      process.execPath,
      ["--import", "tsx", "worker/scripts/yield-history-cleanup.ts", "--execute"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "yield-history-cleanup: Refusing yield-history-cleanup: live mutation requires --execute --confirm yield-history-cleanup",
    );
    expect(result.stderr).toContain("Usage: tsx worker/scripts/yield-history-cleanup.ts");
    expect(result.stderr).not.toMatch(/UnhandledPromiseRejection|unhandled rejection/i);
  });

  it("preserves sqlite restore exemption from live confirmation", () => {
    const options = parseYieldHistoryCleanupCliOptions([
      "--sqlite",
      "test.sqlite",
      "--restore",
      "cleanup.json",
      "--execute",
    ]);

    expect(options).toMatchObject({
      sqlitePath: "test.sqlite",
      restorePath: "cleanup.json",
      remote: true,
      execute: false,
    });
    expect(options.operationMode.dryRun).toBe(true);
  });

  it("rejects value-taking cleanup flags when their value is missing", () => {
    expect(() =>
      parseYieldHistoryCleanupCliOptions([
        "--sqlite",
        "test.sqlite",
        "--restore",
        "--execute",
        "--confirm",
        "yield-history-cleanup",
      ]),
    ).toThrow(/--restore[\s\S]*(?:ambiguous|missing)/);

    expect(() => parseYieldHistoryCleanupCliOptions(["--sqlite", "--export"])).toThrow(
      /--sqlite[\s\S]*(?:ambiguous|missing)/,
    );
    expect(() => parseYieldHistoryCleanupCliOptions(["--export="])).toThrow(
      "--export requires a non-empty value",
    );
  });

  it("rejects unknown, duplicate, conflicting, and positional arguments", () => {
    expect(() => parseYieldHistoryCleanupCliOptions(["--bogus"])).toThrow(/Unknown option/);
    expect(() =>
      parseYieldHistoryCleanupCliOptions(["--operator", "one", "--operator", "two"]),
    ).toThrow(/may only be specified once/);
    expect(() =>
      parseYieldHistoryCleanupCliOptions(["--arm-writer-pause", "--clear-writer-pause"]),
    ).toThrow(/cannot be used together/);
    expect(() =>
      parseYieldHistoryCleanupCliOptions(["--restore", "backup.json", "--export", "new.json"]),
    ).toThrow(/cannot be used together/);
    expect(() =>
      parseYieldHistoryCleanupCliOptions(["--sqlite", "test.sqlite", "--arm-writer-pause"]),
    ).toThrow(/cannot be used together/);
    expect(() => parseYieldHistoryCleanupCliOptions(["unexpected"])).toThrow(/Unexpected argument/);
  });

  it("round-trips complete hourly and daily-only rows including observation clocks through delete and restore", () => {
    const path = createSeededDb();

    const entireTable = readAllRows(path);
    const survivors = entireTable.filter((row) => row.stablecoin_id === "susde-ethena" || row.source_key === "unrelated-pool");
    const entireDailyTable = readAllRows(path, "yield_history_daily");
    const beforeRows = loadCleanupRowsFromSqlite(path);
    const artifact = createYieldHistoryCleanupArtifact(beforeRows, "test-operator");
    expect(artifact.hourlyRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ stablecoin_id: "usde-ethena", recorded_at: 1_700_000_000, source_observed_at: 1_699_998_200 }),
      expect.objectContaining({ stablecoin_id: "usds-sky", source_observed_at: null }),
    ]));
    expect(artifact.dailyRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ stablecoin_id: "usde-ethena", source_observed_at: 1_699_996_400 }),
      expect.objectContaining({ stablecoin_id: "usds-sky", source_observed_at: null }),
    ]));

    deleteCleanupRowsFromSqlite(path);
    expect(readAllRows(path)).toEqual(survivors);
    expect(readAllRows(path, "yield_history_daily")).toEqual(
      entireDailyTable.filter((row) => row.stablecoin_id === "susde-ethena"),
    );

    restoreCleanupRowsToSqlite(path, artifact);
    expect(readAllRows(path)).toEqual(entireTable);
    expect(readAllRows(path, "yield_history_daily")).toEqual(entireDailyTable);
    expect(artifact.version).toBe(3);
    expect(artifact.hourlyRowCount).toBe(beforeRows.hourlyRows.length);
    expect(artifact.dailyRowCount).toBe(beforeRows.dailyRows.length);
    expect(artifact.operator).toBe("test-operator");
  });

  it.each([
    "hourly-field", "daily-field", "hourly-observation-clock", "daily-observation-clock",
    "daily-count", "daily-tier", "legacy-version", "legacy-two-tier-version",
  ])("rejects a malformed %s restore artifact before changing either tier", async (fault) => {
    const path = createSeededDb();
    const before = readHistory(path);
    const artifact = cleanupArtifact(path);
    const truncated = structuredClone(artifact) as unknown as Record<string, unknown> & {
      hourlyRows: Array<Record<string, unknown>>;
      dailyRows: Array<Record<string, unknown>>;
    };
    if (fault === "hourly-field") delete truncated.hourlyRows[0]!.apy;
    if (fault === "daily-field") delete truncated.dailyRows[0]!.snapshot_date;
    if (fault === "hourly-observation-clock") delete truncated.hourlyRows[0]!.source_observed_at;
    if (fault === "daily-observation-clock") delete truncated.dailyRows[0]!.source_observed_at;
    if (fault === "daily-count") truncated.dailyRows.pop();
    if (fault === "daily-tier") delete (truncated as Record<string, unknown>).dailyRows;
    if (fault === "legacy-version") truncated.version = 1;
    if (fault === "legacy-two-tier-version") {
      truncated.version = 2;
      for (const row of [...truncated.hourlyRows, ...truncated.dailyRows]) delete row.source_observed_at;
    }
    const restorePath = path.replace("test.sqlite", "truncated.json");
    writeFileSync(restorePath, JSON.stringify(truncated));

    await expect(runYieldHistoryCleanupCli([
      "--sqlite",
      path,
      "--restore",
      restorePath,
      "--execute",
    ], { printJson: vi.fn() })).rejects.toThrow();
    await expect(runYieldHistoryCleanupCli([
      "--restore", restorePath, ...executeArgs,
    ], { printJson: vi.fn() })).rejects.toThrow();
    expect(readHistory(path)).toEqual(before);
    expect(createWorkerD1Client).not.toHaveBeenCalled();
  });

  it("rejects drifted targets and non-finite restore numbers", () => {
    const artifact = createYieldHistoryCleanupArtifact({ hourlyRows: [], dailyRows: [] }, "ops");
    expect(() => parseYieldHistoryCleanupArtifact({
      ...artifact,
      targets: [{ stablecoinId: "unexpected", sourceKeys: [] }],
    })).toThrow(/targets do not match/);

    const path = createSeededDb();
    const withRows = cleanupArtifact(path);
    expect(() => parseYieldHistoryCleanupArtifact({
      ...withRows,
      hourlyRows: [{ ...withRows.hourlyRows[0]!, apy: Number.POSITIVE_INFINITY }, ...withRows.hourlyRows.slice(1)],
    })).toThrow(/Infinity/);
  });
});
