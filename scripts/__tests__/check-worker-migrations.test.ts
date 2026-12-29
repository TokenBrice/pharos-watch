import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";

import {
  MAX_ACTIVE_MIGRATION_TAIL,
  REQUIRED_DATA_MIGRATION_MODE,
  REQUIRED_ROLLOUT_SAFETY_MODE,
  ROLLOUT_SAFETY_ENFORCEMENT_PREFIX,
  UNSAFE_ROLLOUT_ADD_COLUMN_LABEL,
  DROP_INDEX_GRANDFATHER_THROUGH_SEQUENCE,
  parseDataMigrationManifestRows,
  validateManifestMigrationParity,
  validateDataMigrationManifestRows,
  validateNoSqliteDotCommands,
  validateDuplicatePrefixes,
  validateRolloutSafetyAnnotation,
  validateRolloutSafetyPolicy,
  validateSchemaObjectManifest,
  validateWorkerMigrations,
  findDataMigrationTargets,
  findDestructiveDataStatements,
  stripSqlComments,
} from "../ci/check-worker-migrations.ts";

vi.hoisted(() => { vi.resetModules(); });
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  return { ...fs, mkdtempSync: vi.fn(fs.mkdtempSync) };
});

const baselineSql = "0000_baseline.sql";
const launchSql = "0072_telegram_launch_alerts.sql";
const provenanceSql = "0073_price_cache_provenance.sql";
const activeFiles = [baselineSql, launchSql, provenanceSql];
const retiredHeader = "## Retired Individual Migrations";
const requiredHeader = `-- rollout-safety: ${REQUIRED_ROLLOUT_SAFETY_MODE}`;
const withSafety = (sql: string) => `${requiredHeader}\n${sql}`;

const manifestText = `
## Individual Migrations (current active files)

| Sequence | Filename | Description |
| --- | --- | --- |
| 0072 | \`0072_telegram_launch_alerts.sql\` | Add launch alerts |
| 0073 | \`0073_price_cache_provenance.sql\` | Add provenance |

## Retired Individual Migrations

| Sequence | Former Filename | Retirement Note |
| --- | --- | --- |
| 0086 | \`0086_treasury_stable_exposure_history.sql\` | Retired |

## Reviewed Data Migrations

| Sequence | Filename | Predicate | Old-Worker compatibility | Rollback / bookmark | Expected row bounds |
| --- | --- | --- | --- | --- | --- |
| 0236 | \`0236_dex_deployment_attempt_attribution.sql\` | all outcome rows | legacy readers ignore the nullable column | Time Travel bookmark before deploy | no more than the existing outcome row count |

## Known Anomalies
`;

describe("validateManifestMigrationParity", () => {
  /** Parity check over `files` against `manifest`, defaulting to the shared manifest text. */
  const parity = (files: string[], manifest = manifestText) => validateManifestMigrationParity(files, manifest);

  it("reserves archived prefixes across files without counting archived DML reviews twice", () => {
    const manifest = manifestText.replace(retiredHeader, "## Squashed Individual Migrations\n" + retiredHeader);
    const row = "| 0071 | `0071_old.sql` | Archived |";
    const history = `## Squashed Individual Migrations\n${row}\n## Completed Destructive Cleanup Operations\n## Archived Reviewed Data Migrations\n${row}`;
    const validate = (archive: string) => validateManifestMigrationParity(activeFiles, manifest, archive);
    expect(validate(history)).toEqual({ activeManifestCount: 2, retiredManifestCount: 1 });
    for (const prefix of ["0071", "0072", "0086"]) {
      expect(() => validate(history.replace(row, `${row}\n| ${prefix} | \`${prefix}_other.sql\` | Other |`)))
        .toThrow(`duplicate manifest sequence prefixes: ${prefix}`);
    }
    expect(() => validate("")).toThrow("Squashed Individual Migrations");
  });

  it("rejects squashed manifest rows whose files are still checked in", () => {
    const squashedManifest = `
## Individual Migrations (current active files)

None. The next migration starts at sequence 0228.

## Squashed Individual Migrations (absorbed into the 0000 baseline on 2026-07-30)

| Sequence | Filename | Description |
| --- | --- | --- |
| 0072 | \`0072_telegram_launch_alerts.sql\` | Add launch alerts |

## Retired Individual Migrations

| Sequence | Former Filename | Retirement Note |
| --- | --- | --- |
| 0086 | \`0086_treasury_stable_exposure_history.sql\` | Retired |

## Known Anomalies
`;
    expect(parity([baselineSql], squashedManifest)).toEqual({ activeManifestCount: 0, retiredManifestCount: 1 });
    expect(() => parity([baselineSql, launchSql], squashedManifest))
      .toThrow(/squashed manifest rows still have checked-in migration files|missing from the active manifest table/);
  });

  it("accepts one active manifest row per checked-in post-baseline migration", () => {
    expect(parity(activeFiles)).toEqual({ activeManifestCount: 2, retiredManifestCount: 1 });
  });

  it("fails when a checked-in migration is missing from the active manifest table", () => {
    expect(() => parity([...activeFiles, "0074_cron_slot_executions.sql"]))
      .toThrow("migration files missing from active manifest table: 0074_cron_slot_executions.sql");
  });

  it("fails when an active manifest row has no checked-in migration file", () => {
    expect(() => parity([baselineSql, launchSql])).toThrow("active manifest rows without migration files: 0073_price_cache_provenance.sql");
  });

  it("fails when a retired migration file remains checked in or its prefix is reused", () => {
    expect(() => parity([...activeFiles, "0086_treasury_stable_exposure_history.sql"])).toThrow("retired manifest rows still have checked-in migration files");
    expect(() => parity(
      [...activeFiles, "0086_reused.sql"],
      manifestText.replace(retiredHeader, `| 0086 | \`0086_reused.sql\` | Reuse |\n\n${retiredHeader}`),
    )).toThrow("active migrations reuse a squashed or retired sequence prefix: 0086_reused.sql");
  });

  it("requires the baseline independently of post-baseline parity", () => {
    expect(() => parity([launchSql, provenanceSql])).toThrow("must include 0000_baseline.sql");
  });

  it("rejects a duplicate active row even when the filename sets match", () => {
    const duplicate = manifestText.replace(
      retiredHeader,
      "| 0072 | `0072_telegram_launch_alerts.sql` | Duplicate |\n\n## Retired Individual Migrations",
    );
    expect(() => parity(activeFiles, duplicate)).toThrow("duplicate active manifest rows: 0072_telegram_launch_alerts.sql");
  });

  it("rejects sequence mismatches independently in every manifest section", () => {
    const withSquashed = manifestText.replace(
      retiredHeader,
      "## Squashed Individual Migrations\n\n| 0060 | `0060_old.sql` | Squashed |\n\n## Retired Individual Migrations",
    );
    expect(parity(activeFiles, withSquashed)).toEqual({ activeManifestCount: 2, retiredManifestCount: 1 });
    for (const [section, sequence, filename] of [
      ["active", "0072", launchSql],
      ["retired", "0086", "0086_treasury_stable_exposure_history.sql"],
      ["squashed", "0060", "0060_old.sql"],
    ]) {
      expect(() => parity(activeFiles, withSquashed.replace(`| ${sequence} |`, "| 0999 |")))
        .toThrow(`${section} manifest sequence/filename mismatches: 0999 -> ${filename}`);
    }
  });

  it("identifies an active migration also listed as retired", () => {
    expect(() => parity(activeFiles, manifestText.replace(
      "## Reviewed Data Migrations",
      "| 0072 | `0072_telegram_launch_alerts.sql` | Retired |\n\n## Reviewed Data Migrations",
    ))).toThrow("migration rows listed as both active and retired: 0072_telegram_launch_alerts.sql");
  });
});

describe("validateDuplicatePrefixes", () => {
  it("rejects duplicate migration prefixes", () => {
    expect(() => validateDuplicatePrefixes(["0070_new_feature.sql", "0070_followup.sql"])).toThrow("Duplicate migration sequence numbers: 0070");
  });
});

describe("parseDataMigrationManifestRows", () => {
  it("rejects placeholder bookmarks and tail growth before replay", async () => {
    const rows = parseDataMigrationManifestRows("## Reviewed Data Migrations\n| 0244 | \`0244_cleanup.sql\` | p | c | TBD | b |\n");
    expect(() => validateDataMigrationManifestRows(rows, ["0244_cleanup.sql"], new Map())).toThrow(/rollbackBookmark/);
    const dir = mkdtempSync(join(tmpdir(), "migration-tail-"));
    try {
      for (let i = 0; i <= MAX_ACTIVE_MIGRATION_TAIL; i++) writeFileSync(join(dir, i + ".sql"), "");
      await expect(validateWorkerMigrations({ migrationsDir: dir })).rejects.toThrow(/baseline squash/);
      expect(readFileSync("docs/process/d1-baseline-squash-plan.md", "utf8")).toContain(`\`MAX_ACTIVE_MIGRATION_TAIL\` (${MAX_ACTIVE_MIGRATION_TAIL})`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it.each(["predicate", "oldWorkerCompatibility", "rollbackBookmark", "expectedRowBounds"] as const)(
    "rejects empty and whitespace-only mandatory %s review cells",
    (field) => {
      const fields = ["predicate", "oldWorkerCompatibility", "rollbackBookmark", "expectedRowBounds"] as const;
      for (const blank of ["", " \t "]) {
        const cells = fields.map((name) => name === field ? blank : "reviewed");
        const text = `## Reviewed Data Migrations\n| 0244 | \`0244_cleanup.sql\` |${cells.join("|")}|\n`;
        const rows = parseDataMigrationManifestRows(text);
        expect(rows).toHaveLength(1);
        expect(() => validateDataMigrationManifestRows(rows, ["0244_cleanup.sql"],
          new Map([["0244_cleanup.sql", "DELETE FROM cache;"]])))
          .toThrow(`0244_cleanup.sql is missing mandatory field: ${field}`);
      }
    },
  );

  it("accepts a 6-column header-only table after a squash but rejects invalid tables, malformed and stale rows", () => {
    const section = "## Reviewed Data Migrations\n";
    const columns = "| Sequence | Filename | Predicate | Compat | Rollback | Bounds |\n";
    const divider = "| --- | --- | --- | --- | --- | --- |\n";
    const head = `${section}See \`0000_baseline.sql\` for absorbed entries.\n${columns}${divider}`;
    const expectParse = (text: string) => expect(() => parseDataMigrationManifestRows(text));
    expect(parseDataMigrationManifestRows(`${head}\n## Known Anomalies\n`)).toEqual([]);
    expectParse(`${section}None.\n`).toThrow("has no review table");
    expectParse(`${section}| Sequence | Filename |\n`).toThrow("has a malformed row");
    expectParse(`${section}| Sequence | Filename | | | | |\n${divider}`).toThrow("has a malformed row");
    expectParse(`${section}${columns}\n${divider}`).toThrow("has no review table");
    expectParse(`${section}${columns}| | | | | | |\n`).toThrow("has a malformed row");
    expectParse(`${head}0244 | \`0244_cleanup.sql\` | p | c | r | b |\n`).toThrow("has a malformed row: 0244 |");
    expectParse(`${head}| 0244 | \`0244_cleanup.sql\` | p | c |\n`).toThrow("has a malformed row: | 0244 |");
    const stale = parseDataMigrationManifestRows(`${head}| 0244 | \`0244_cleanup.sql\` | p | c | Time Travel bookmark before deploy | b |\n`);
    expect(() => validateDataMigrationManifestRows(stale, [baselineSql], new Map()))
      .toThrow("reviewed data-migration row has no active migration file: 0244_cleanup.sql");
  });
});

it("0336 deletes only the four retired cache keys and is safe to replay", () => {
  const sql = readFileSync("worker/migrations/0336_retire_dl_yields_cache_rows.sql", "utf8");
  expect(findDataMigrationTargets(sql)).toEqual(["cache"]);
  using sqlite = createLatestSchemaSqlite().sqlite;
  const retired = [
    "dl-stablecoin-pools", "dex-defillama-pool-identities",
    "dex-defillama-curve-identities", "circuit:defillama-yields",
  ];
  const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, 123)");
  for (const key of ["circuit:defillama-protocols", "yield-rankings", ...retired.map(key => key + ":v2")]) {
    insert.run(key, JSON.stringify({ key }));
  }
  const rows = sqlite.prepare("SELECT key, value, updated_at FROM cache ORDER BY key");
  const retained = rows.all();
  for (const key of retired) insert.run(key, "{}");
  for (const expectedChanges of [4, 0]) {
    sqlite.exec(sql);
    expect(sqlite.prepare("SELECT changes() AS n").get()?.n).toBe(expectedChanges);
    expect(rows.all()).toEqual(retained);
  }
});

it("enforces one PSI row per computed_at on fresh migration replay", () => {
  using sqlite = createLatestSchemaSqlite().sqlite;
  expect(sqlite.prepare("PRAGMA index_list('stability_index')").all()).toContainEqual(
    expect.objectContaining({ name: "idx_stability_index_computed_at", unique: 1, partial: 0 }),
  );
  const insert = `INSERT INTO stability_index (computed_at, score, band, components, input_snapshot)
                  VALUES (?, ?, 'BEDROCK', '{}', '{}')`;
  const write = sqlite.prepare(insert);
  write.run(86_400, 95);
  expect(() => write.run(86_400, 96)).toThrow("UNIQUE constraint failed: stability_index.computed_at");
  const retry = sqlite.prepare(`${insert} ON CONFLICT(computed_at) DO NOTHING`);
  expect(retry.run(86_400, 96).changes).toBe(0);
  expect(retry.run(172_800, 96).changes).toBe(1);
  expect(sqlite.prepare("SELECT score FROM stability_index WHERE computed_at = ?").get(86_400)?.score).toBe(95);
});

describe("schema object manifest", () => {
  it("rejects checked-in manifest drift with both sides of the diff", () => {
    expect(() => validateSchemaObjectManifest("table\tnew_table\n", "table\texpected_table\n")).toThrow(
      "unexpected fresh-replay objects: table\tnew_table\n- expected objects missing from fresh replay: table\texpected_table",
    );
  });
});

describe("validateRolloutSafetyPolicy", () => {
  it("accepts the frozen rollout-safety policy", () => {
    expect(() => validateRolloutSafetyPolicy({ enforcementPrefix: ROLLOUT_SAFETY_ENFORCEMENT_PREFIX, requiredMode: REQUIRED_ROLLOUT_SAFETY_MODE })).not.toThrow();
  });

  it("rejects rollout-safety cutoff drift", () => {
    expect(() => validateRolloutSafetyPolicy({ enforcementPrefix: "0072", requiredMode: REQUIRED_ROLLOUT_SAFETY_MODE })).toThrow("rollout-safety enforcement must stay frozen");
  });
});

describe("validateNoSqliteDotCommands", () => {
  const sql = (...lines: string[]) => lines.join("\n");

  it("rejects sqlite3 shell dot-commands before migration replay", () => {
    expect(() => validateNoSqliteDotCommands("0071_shell_command.sql", sql(
      requiredHeader, "CREATE TABLE example (id INTEGER PRIMARY KEY);", ".shell echo migration-rce",
    ))).toThrow("contains a sqlite3 shell dot-command line");
  });

  it("accepts regular SQL and comments", () => {
    expect(() => validateNoSqliteDotCommands("0071_safe.sql", sql(
      requiredHeader, "-- .shell in a comment is documentation, not a sqlite3 metacommand", "CREATE TABLE example (id INTEGER PRIMARY KEY);",
    ))).not.toThrow();
  });
});

describe("validateRolloutSafetyAnnotation", () => {
  const expectAnnotation = (file: string, sql: string) => expect(() => validateRolloutSafetyAnnotation(file, sql));
  const expectReviewRequired = (file: string, sql: string) => {
    expect(findDestructiveDataStatements(sql)).toEqual(["DELETE FROM"]);
    expect(findDataMigrationTargets(sql)).toEqual(["cache"]);
    expectAnnotation(file, sql).toThrow("requires a Reviewed Data Migrations manifest row");
  };

  it("does not require rollout-safety metadata for historical migrations before the cutoff", () => {
    expectAnnotation("0070_existing.sql", "CREATE TABLE example (id INTEGER);").not.toThrow();
  });

  it("requires the rollout-safety header for new migrations", () => {
    expectAnnotation("0071_new_table.sql", "CREATE TABLE example (id INTEGER);").toThrow(
      'must declare "-- rollout-safety: backward-compatible"',
    );
  });

  it("rejects unsupported rollout-safety modes", () => {
    expectAnnotation("0071_cleanup.sql", "-- rollout-safety: cleanup\nDROP TABLE old_table;\n")
      .toThrow('only allow "backward-compatible" migrations');
  });

  it.each([
    ["DROP TABLE old_table;", "DROP TABLE"],
    ["ALTER TABLE example RENAME TO renamed;", "ALTER TABLE ... RENAME TO"],
    ["ALTER TABLE example RENAME COLUMN old TO renamed;", "ALTER TABLE ... RENAME COLUMN"],
    ["ALTER TABLE example RENAME old TO renamed;", "ALTER TABLE ... RENAME COLUMN"],
    ["ALTER TABLE example DROP old;", "ALTER TABLE ... DROP COLUMN"],
    ["ALTER TABLE example ADD value INTEGER NOT NULL DEFAULT NULL;", "NOT NULL without DEFAULT"],
    ["ALTER TABLE example DROP COLUMN old;", "ALTER TABLE ... DROP COLUMN"],
  ])("rejects the independently destructive operation %s", (statement, operation) => {
    expectAnnotation("0071_replace_table.sql", withSafety(statement)).toThrow(operation);
  });

  it("rejects DROP INDEX in new migrations with the coordinated cleanup path", () => {
    expectAnnotation("0231_drop_index.sql", withSafety("DROP INDEX IF EXISTS idx_old_path;"))
      .toThrow("separate rollout path and coordinated cleanup process");
  });

  it("grandfathers DROP INDEX through the migration that introduced the gate", () => {
    expectAnnotation(
      `${String(DROP_INDEX_GRANDFATHER_THROUGH_SEQUENCE).padStart(4, "0")}_existing_drop_index.sql`,
      withSafety("DROP INDEX IF EXISTS idx_old_path;"),
    ).not.toThrow();
  });

  it("rejects new NOT NULL columns that would break still-live writes without a default", () => {
    for (const addColumnStatement of [
      "ALTER TABLE api_keys ADD COLUMN owner_team TEXT NOT NULL;",
      "ALTER TABLE api_keys ADD owner_team TEXT NOT NULL;",
      ["ALTER TABLE api_keys", "  ADD owner_team TEXT NOT NULL", "  CHECK (length(owner_team) > 0);"].join("\n"),
    ]) {
      expectAnnotation("0071_add_required_column.sql", [requiredHeader, addColumnStatement].join("\n")).toThrow(UNSAFE_ROLLOUT_ADD_COLUMN_LABEL);
    }
  });

  it.each([
    ["DELETE FROM cron_runs WHERE started_at < 1;", "DELETE FROM"],
    ["UPDATE cron_runs SET status = 'ok' WHERE id = 1;", "UPDATE"],
    ["INSERT OR REPLACE INTO cron_runs (id, job, started_at, duration_ms, status) VALUES (1, 'x', 1, 0, 'ok');", "INSERT OR REPLACE"],
    ["REPLACE INTO cron_runs (id, job, started_at, duration_ms, status) VALUES (1, 'x', 1, 0, 'ok');", "INSERT OR REPLACE"],
    [
      ["REPLACE", "  INTO cron_runs (id, job, started_at, duration_ms, status)", "  VALUES (1, 'x', 1, 0, 'ok');"].join("\n"),
      "INSERT OR REPLACE",
    ],
    ["UPDATE cron_runs AS c SET status = 'ok';", "UPDATE"],
    ["INSERT INTO cron_runs(job) VALUES ('a;b') ON CONFLICT DO UPDATE SET job='c';", "INSERT ... ON CONFLICT ... DO UPDATE"],
    ["UPDATE main.cron_runs SET status = 'ok' WHERE id = 1;", "UPDATE"],
    ["UPDATE OR REPLACE cron_runs SET status = 'ok' WHERE id = 1;", "UPDATE"],
    [
      "INSERT INTO cron_runs (id, job, started_at, duration_ms, status) VALUES (1, 'x', 1, 0, 'ok') ON CONFLICT (id) DO UPDATE SET status = excluded.status;",
      "DO UPDATE",
    ],
    ["DELETE FROM main.cron_runs WHERE started_at < 1;", "DELETE FROM"],
  ])("rejects %s without reviewed data-migration metadata", (statement, operation) => {
    expectAnnotation("0244_data_change.sql", withSafety(statement)).toThrow(operation);
  });

  it.each([
    "'--'",
    "'/*'",
    "'*/'",
    "'it''s -- still literal'",
    "'it''s /* still literal */'",
    "\"marker--column\"",
    "`marker/*column`",
    "[marker--column]",
  ])("requires reviewed metadata after the quoted delimiter %s", (literal) => {
    const sql = `-- rollout-safety: backward-compatible\nINSERT INTO cache VALUES (${literal}); DELETE FROM cache;`;
    expectReviewRequired("0244_literal.sql", sql);
  });

  it("keeps actual comments inert without merging executable SQL tokens", () => {
    const sql = [
      "-- rollout-safety: backward-compatible",
      "/* DELETE FROM ignored; UPDATE ignored SET value = 1; */",
      "INSERT INTO cache VALUES ('-- /* */ it''s literal'); -- DELETE FROM ignored;",
      "DELETE/* boundary */FROM cache;",
    ].join("\n");
    expect(stripSqlComments(sql)).toContain("'-- /* */ it''s literal'");
    expectReviewRequired("0244_comments.sql", sql);
    expect(findDestructiveDataStatements("-- DELETE FROM cache;\n/* UPDATE cache SET value = 1; */")).toEqual([]);
  });

  it("requires reviewed metadata for DML between literal block-comment delimiters", () => {
    const sql = [
      "-- rollout-safety: backward-compatible",
      "INSERT INTO cache (key, value, updated_at) VALUES ('start', '/*', 0);",
      "DELETE FROM cache;",
      "INSERT INTO cache (key, value, updated_at) VALUES ('end', '*/', 0);",
    ].join("\n");
    expectReviewRequired("0244_block_literals.sql", sql);
  });

  it("accepts additive migrations with the required rollout-safety header", () => {
    expectAnnotation("0071_new_table.sql", [
      "-- cleanup later: DROP TABLE old_table",
      requiredHeader,
      "CREATE TABLE example (id INTEGER PRIMARY KEY, value TEXT);",
      "ALTER TABLE example ADD COLUMN display_name TEXT NOT NULL DEFAULT '';",
      "CREATE INDEX idx_example_value ON example(value);",
    ].join("\n")).not.toThrow();
  });
});

describe("findDataMigrationTargets", () => {
  it("extracts the bare table from schema-qualified and quoted destructive statements", () => {
    const sql = [
      "DELETE FROM main.cron_runs WHERE started_at < 1;",
      "UPDATE OR REPLACE \"cron_runs\" SET status = 'ok';",
      "REPLACE INTO main.`cron_runs` (id) VALUES (1);",
    ].join("\n");
    expect(findDataMigrationTargets(sql)).toEqual(["cron_runs"]);
  });

  it("extracts the upsert target but leaves insert-only and DO NOTHING statements untracked", () => {
    expect(findDataMigrationTargets(
      "INSERT INTO cron_runs (id, job) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET job = excluded.job;",
    )).toEqual(["cron_runs"]);
    expect(findDataMigrationTargets("INSERT INTO cron_runs (id, job) VALUES (1, 'x') ON CONFLICT (id) DO NOTHING;")).toEqual([]);
  });
});

describe("seeded data-migration replay", () => {
  /** The two cron_runs fixtures share one reviewed manifest row shape. */
  const reviewedFixture = (filename: string, description: string) => ({
    sequence: "0071", filename, description, predicate: "fixture job only",
    compatibility: "old Worker does not require fixture rows", bounds: "zero or one fixture row",
  });
  it.each<[
    name: string, manifest: {
      sequence: string; filename: string; description: string; predicate: string; compatibility: string; bounds: string;
    }, sql: string, additionalSchema?: string,
  ]>([
    [
      "rejects an unannotated DELETE and accepts its reviewed manifest entry against existing rows",
      reviewedFixture("0071_delete_cron_runs.sql", "Reviewed fixture cleanup"),
      "DELETE FROM cron_runs WHERE job = 'migration-gate-fixture';",
    ],
    [
      "gates REPLACE INTO through reviewed metadata and the seeded cron_runs fixture",
      reviewedFixture("0071_replace_cron_runs.sql", "Reviewed fixture replacement"),
      "REPLACE INTO cron_runs (id, job, started_at, duration_ms, status) VALUES (1, 'migration-gate-fixture', 1, 0, 'ok');",
    ],
    [
      "gates INSERT ... ON CONFLICT ... DO UPDATE and skips fixtures for tables the migration creates",
      {
        sequence: "0072",
        filename: "0072_upsert_lifecycle_daily.sql",
        description: "Reviewed self-created upsert target",
        predicate: "no existing rows; the table is created by this migration",
        compatibility: "old Worker ignores the new table",
        bounds: "no pre-existing rows affected",
      },
      [
        "CREATE TABLE watcher_lifecycle_daily (day TEXT PRIMARY KEY, events INTEGER NOT NULL DEFAULT 0);",
        "INSERT INTO watcher_lifecycle_daily (day, events) VALUES ('1970-01-01', 1)",
        "  ON CONFLICT (day) DO UPDATE SET events = events + 1;",
      ].join("\n"),
      "table\twatcher_lifecycle_daily\n",
    ],
  ])("%s", async (_name, manifest, sql, additionalSchema = "") => {
    const { sequence, filename, description, predicate, compatibility, bounds } = manifest;
    const tempDir = mkdtempSync(join(tmpdir(), "pharos-migration-gate-test-"));
    const migrationsDir = join(tempDir, "migrations");
    const manifestPath = join(tempDir, "MANIFEST.md");
    const expectedSchemaPath = join(tempDir, "EXPECTED_SCHEMA.txt");
    mkdirSync(migrationsDir);
    writeFileSync(
      join(migrationsDir, baselineSql),
      "CREATE TABLE cron_runs (id INTEGER PRIMARY KEY, job TEXT NOT NULL, started_at INTEGER NOT NULL, duration_ms INTEGER NOT NULL, status TEXT NOT NULL);",
    );
    writeFileSync(join(tempDir, "HISTORY.md"), "## Squashed Individual Migrations\n| 0085 | `0085_old.sql` | Archived |\n");
    writeFileSync(expectedSchemaPath, `table\tcron_runs\n${additionalSchema}`);
    writeFileSync(
      manifestPath,
      `
## Individual Migrations
| Sequence | Filename | Description |
| --- | --- | --- |
| ${sequence} | \`${filename}\` | ${description} |
## Squashed Individual Migrations
## Retired Individual Migrations
| Sequence | Former Filename | Retirement Note |
| --- | --- | --- |
| 0086 | \`0086_retired.sql\` | Retired |
## Reviewed Data Migrations
| Sequence | Filename | Predicate | Old-Worker compatibility | Rollback / bookmark | Expected row bounds |
| --- | --- | --- | --- | --- | --- |
| ${sequence} | \`${filename}\` | ${predicate} | ${compatibility} | capture a Time Travel bookmark | ${bounds} |
## Known Anomalies
## Rollout Safety
- Rollout-safety enforcement starts at: \`0071\`
- Required rollout-safety header: \`-- rollout-safety: backward-compatible\`
`,
    );
    const migrationPath = join(migrationsDir, filename);

    try {
      writeFileSync(migrationPath, `-- rollout-safety: ${REQUIRED_ROLLOUT_SAFETY_MODE}\n${sql}\n`);
      await expect(validateWorkerMigrations({ migrationsDir, manifestPath, expectedSchemaPath }))
        .rejects.toThrow(`-- data-migration: ${REQUIRED_DATA_MIGRATION_MODE}`);

      writeFileSync(migrationPath, [requiredHeader, `-- data-migration: ${REQUIRED_DATA_MIGRATION_MODE}`, sql, ""].join("\n"));
      await expect(validateWorkerMigrations({ migrationsDir, manifestPath, expectedSchemaPath }))
        .resolves.toMatchObject({ dataMigrationFixtureCheckedCount: 1 });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("native database-open failure", () => {
  it("preserves the native SQLite error and removes the temporary directory", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pharos-migration-open-test-"));
    mkdirSync(join(tempDir, "migrations.db"));
    vi.mocked(mkdtempSync).mockReturnValueOnce(tempDir);
    try {
      await expect(validateWorkerMigrations()).rejects.toMatchObject({
        code: "ERR_SQLITE_ERROR",
        errcode: 14,
        message: "unable to open database file",
      });
      expect(existsSync(tempDir)).toBe(false);
    } finally {
      vi.mocked(mkdtempSync).mockReset();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
