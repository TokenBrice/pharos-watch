import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { getWorkerMigrationFiles } from "../lib/worker-migration-files.mts";

interface ManifestMigrationRow {
  sequence: string;
  filename: string;
}

interface ManifestMigrationRowOptions {
  sectionHeading?: string;
  nextHeading?: string;
  allowEmpty?: boolean;
}

interface DataMigrationManifestRow extends ManifestMigrationRow {
  predicate: string;
  oldWorkerCompatibility: string;
  rollbackBookmark: string;
  expectedRowBounds: string;
}

interface ManifestParity {
  activeManifestCount: number;
  retiredManifestCount: number;
}

interface RolloutSafetyPolicy {
  enforcementPrefix: string;
  requiredMode: string;
}

interface SchemaRow {
  type: string;
  name: string;
  tblName: string;
  sql: string;
}

interface ValidateWorkerMigrationsOptions {
  migrationsDir?: string;
  manifestPath?: string;
  expectedSchemaPath?: string;
  writeSchemaManifest?: boolean;
}

interface WorkerMigrationResult {
  backend: "node:sqlite";
  migrationCount: number;
  manifestParity: ManifestParity;
  rolloutSafetyCheckedCount: number;
  dataMigrationFixtureCheckedCount: number;
  schemaObjectCount: number;
  uniqueDuplicates: string[];
}

// Hard stop for unsquashed migrations. docs/process/d1-baseline-squash-plan.md#scheduling-gate starts the next squash earlier.
export const MAX_ACTIVE_MIGRATION_TAIL = 70;
export const ROLLOUT_SAFETY_ENFORCEMENT_PREFIX = "0071";
export const REQUIRED_ROLLOUT_SAFETY_MODE = "backward-compatible";
export const REQUIRED_DATA_MIGRATION_MODE = "reviewed";
export const DATA_MIGRATION_GRANDFATHER_FILES = Object.freeze([
  "0236_dex_deployment_attempt_attribution.sql",
]);
// Migration 0230 was already shipped before DROP INDEX entered the normal-path gate.
// Keep replay of that existing migration valid; newer migrations must use coordinated cleanup.
export const DROP_INDEX_GRANDFATHER_THROUGH_SEQUENCE = 230;
export const UNSAFE_ROLLOUT_SAFETY_PATTERNS = Object.freeze([
  { label: "DROP TABLE", pattern: /\bDROP\s+TABLE\b/i },
  { label: "DROP INDEX", pattern: /\bDROP\s+INDEX\b/i },
  { label: "ALTER TABLE ... RENAME TO", pattern: /\bALTER\s+TABLE\b[^;]*?\bRENAME\s+TO\b/i },
  { label: "ALTER TABLE ... RENAME COLUMN", pattern: /\bALTER\s+TABLE\b[^;]*?\bRENAME\s+(?!TO\b)/i },
  { label: "ALTER TABLE ... DROP COLUMN", pattern: /\bALTER\s+TABLE\b[^;]*?\bDROP\s+/i },
]);
export const UNSAFE_ROLLOUT_ADD_COLUMN_LABEL = "ALTER TABLE ... ADD COLUMN ... NOT NULL without DEFAULT";
const SQL_IDENTIFIER = String.raw`[A-Za-z_][A-Za-z0-9_]*`;
const OPENING_IDENTIFIER_QUOTE = '["`\\[]?';
const CLOSING_IDENTIFIER_QUOTE = '[\\]`"]?';
// SQLite qualified-table-name: an optional `schema.` prefix before the table. The
// capture keeps the bare table name so an extracted seeding target stays usable.
const QUALIFIED_TABLE_NAME = String.raw`(?:${OPENING_IDENTIFIER_QUOTE}${SQL_IDENTIFIER}${CLOSING_IDENTIFIER_QUOTE}\s*\.\s*)?${OPENING_IDENTIFIER_QUOTE}(${SQL_IDENTIFIER})${CLOSING_IDENTIFIER_QUOTE}`;
// SQLite treats `REPLACE INTO` exactly as `INSERT OR REPLACE INTO`: both delete
// the conflicting row before inserting the replacement.
const REPLACE_INTO_TABLE = String.raw`\b(?:INSERT\s+OR\s+)?REPLACE\s+INTO\s+${QUALIFIED_TABLE_NAME}`;
// Upsert conflict updates. `[^;]*?` keeps both clauses within one statement, so
// `ON CONFLICT ... DO NOTHING` stays insert-only and an ON CONFLICT clause in a
// later statement cannot leak across the statement-ending semicolon.
const UPSERT_DO_UPDATE_TABLE = String.raw`\bINSERT\s+(?:OR\s+(?:ROLLBACK|ABORT|REPLACE|FAIL|IGNORE)\s+)?INTO\s+${QUALIFIED_TABLE_NAME}[^;]*?\bON\s+CONFLICT\b[^;]*?\bDO\s+UPDATE\b`;
const DESTRUCTIVE_DATA_MIGRATION_PATTERN_SOURCES = [
  { label: "DELETE FROM", source: String.raw`\bDELETE\s+FROM\s+${QUALIFIED_TABLE_NAME}` },
  {
    label: "UPDATE",
    source: String.raw`\bUPDATE\s+(?:OR\s+(?:ROLLBACK|ABORT|REPLACE|FAIL|IGNORE)\s+)?${QUALIFIED_TABLE_NAME}(?:\s+AS\s+${OPENING_IDENTIFIER_QUOTE}${SQL_IDENTIFIER}${CLOSING_IDENTIFIER_QUOTE})?\s+SET\b`,
  },
  { label: "INSERT OR REPLACE", source: REPLACE_INTO_TABLE },
  { label: "INSERT ... ON CONFLICT ... DO UPDATE", source: UPSERT_DO_UPDATE_TABLE },
];
export const DESTRUCTIVE_DATA_MIGRATION_PATTERNS = Object.freeze(
  DESTRUCTIVE_DATA_MIGRATION_PATTERN_SOURCES.map(({ label, source }) => ({ label, pattern: new RegExp(source, "i") })),
);
const DESTRUCTIVE_DATA_MIGRATION_TARGET_PATTERNS = DESTRUCTIVE_DATA_MIGRATION_PATTERN_SOURCES.map(
  ({ source }) => new RegExp(source, "gi"),
);
const CREATE_TABLE_TARGET_PATTERN = new RegExp(
  String.raw`\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED_TABLE_NAME}`,
  "gi",
);

export function getMigrationSequenceNumber(file: string): number {
  const match = file.match(/^(\d+)/);
  if (!match) {
    throw new Error(`Migration file ${file} is missing a leading numeric sequence.`);
  }
  return Number(match[1]);
}

export function findDuplicatePrefixes(migrationFiles: readonly string[]): string[] {
  const sequenceNumbers = migrationFiles
    .map((file) => file.match(/^(\d+[a-z]?)/)?.[1])
    .filter((value): value is string => Boolean(value));
  const duplicates = sequenceNumbers.filter((num, index) => sequenceNumbers.indexOf(num) !== index);
  return [...new Set(duplicates)];
}

export function parseRolloutSafetyPolicy(manifestText: string): RolloutSafetyPolicy {
  const startMatch = manifestText.match(/Rollout-safety enforcement starts at:\s*`(\d+)`/);
  if (!startMatch) {
    throw new Error("worker/migrations/MANIFEST.md is missing the rollout-safety enforcement line.");
  }

  const headerMatch = manifestText.match(/Required rollout-safety header:\s*`--\s*rollout-safety:\s*([a-z-]+)`/i);
  if (!headerMatch) {
    throw new Error("worker/migrations/MANIFEST.md is missing the required rollout-safety header line.");
  }

  return {
    enforcementPrefix: startMatch[1],
    requiredMode: headerMatch[1].toLowerCase(),
  };
}

export function parseManifestMigrationRows(
  manifestText: string,
  { sectionHeading, nextHeading, allowEmpty = false }: ManifestMigrationRowOptions = {},
): ManifestMigrationRow[] {
  const startIndex = sectionHeading ? manifestText.indexOf(sectionHeading) : 0;
  if (startIndex === -1) {
    throw new Error(`worker/migrations/MANIFEST.md is missing the "${sectionHeading}" section.`);
  }

  const sectionStart = sectionHeading ? startIndex + sectionHeading.length : 0;
  const sectionEnd =
    nextHeading && manifestText.indexOf(nextHeading, sectionStart) !== -1
      ? manifestText.indexOf(nextHeading, sectionStart)
      : manifestText.length;
  const sectionText = manifestText.slice(sectionStart, sectionEnd);
  const rows = [...sectionText.matchAll(/^\|\s*(\d{4})\s*\|\s*`([^`]+\.sql)`\s*\|/gm)].map(
    ([, sequence, filename]) => ({
      sequence,
      filename,
    }),
  );

  if (rows.length === 0) {
    if (!allowEmpty) {
      throw new Error(`worker/migrations/MANIFEST.md section "${sectionHeading}" has no migration rows.`);
    }
  }

  return rows;
}

export function parseDataMigrationManifestRows(manifestText: string): DataMigrationManifestRow[] {
  const sectionHeading = "## Reviewed Data Migrations";
  const startIndex = manifestText.indexOf(sectionHeading);
  if (startIndex === -1) {
    throw new Error(`worker/migrations/MANIFEST.md is missing the "${sectionHeading}" section.`);
  }

  const sectionStart = startIndex + sectionHeading.length;
  const nextHeadingIndex = manifestText.indexOf("\n## ", sectionStart);
  const sectionText = manifestText.slice(
    sectionStart,
    nextHeadingIndex === -1 ? manifestText.length : nextHeadingIndex,
  );
  const rawLines = sectionText.split(/\r?\n/);
  const tableLines = rawLines.filter((line) => line.trimStart().startsWith("|"));
  const isHeader = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return false;
    const cells = trimmed.slice(1, -1).split("|").map((cell) => cell.trim());
    return (
      cells.length === 6 &&
      /^sequence$/i.test(cells[0] ?? "") &&
      /^filename$/i.test(cells[1] ?? "") &&
      cells.every((cell) => cell.length > 0)
    );
  };
  const isSeparator = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return false;
    const cells = trimmed.slice(1, -1).split("|").map((cell) => cell.trim());
    return cells.length === 6 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
  };
  const isMigrationShapedNonPipeLine = (line: string) => {
    const trimmed = line.trim();
    return (
      trimmed.length > 0 &&
      !trimmed.startsWith("|") &&
      (/^\d{4}[ \t]*\|/.test(trimmed) || /\|[ \t]*`[^`]+\.sql`|`[^`]+\.sql`[ \t]*\|/.test(trimmed))
    );
  };
  for (const line of rawLines) {
    if (isMigrationShapedNonPipeLine(line)) {
      throw new Error(`worker/migrations/MANIFEST.md section "${sectionHeading}" has a malformed row: ${line.trim()}`);
    }
  }
  const rows: DataMigrationManifestRow[] = [];
  for (const line of tableLines.filter((candidate) => !isHeader(candidate) && !isSeparator(candidate))) {
    const match = line.match(
      /^\|[ \t]*(\d{4})[ \t]*\|[ \t]*`([^`]+\.sql)`[ \t]*\|([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)\|[ \t]*$/,
    );
    // A malformed review row must fail loudly instead of making the section silently empty.
    if (!match) {
      throw new Error(`worker/migrations/MANIFEST.md section "${sectionHeading}" has a malformed row: ${line.trim()}`);
    }
    const [, sequence, filename, predicate, oldWorkerCompatibility, rollbackBookmark, expectedRowBounds] = match;
    rows.push({
      sequence,
      filename,
      predicate: predicate.trim(),
      oldWorkerCompatibility: oldWorkerCompatibility.trim(),
      rollbackBookmark: rollbackBookmark.trim(),
      expectedRowBounds: expectedRowBounds.trim(),
    });
  }

  // After a squash absorbs every reviewed DML file, a well-formed 6-column table
  // with adjacent header + delimiter is valid; active DML without a row still fails validateRolloutSafetyAnnotation.
  const rawHeaderIndex = rawLines.findIndex(isHeader);
  const hasEmptyReviewTable =
    rawHeaderIndex >= 0 && rawLines[rawHeaderIndex + 1] !== undefined && isSeparator(rawLines[rawHeaderIndex + 1]!);
  if (rows.length === 0 && !hasEmptyReviewTable) {
    throw new Error(`worker/migrations/MANIFEST.md section "${sectionHeading}" has no review table.`);
  }
  return rows;
}

export function validateManifestMigrationParity(
  migrationFiles: readonly string[],
  manifestText: string,
): ManifestParity {
  if (!migrationFiles.includes("0000_baseline.sql")) {
    throw new Error("worker/migrations must include 0000_baseline.sql for fresh D1 setup replay.");
  }

  const activeRows = parseManifestMigrationRows(manifestText, {
    sectionHeading: "## Individual Migrations",
    nextHeading: manifestText.includes("## Squashed Individual Migrations")
      ? "## Squashed Individual Migrations"
      : "## Retired Individual Migrations",
    allowEmpty: true,
  });
  const squashedRows = manifestText.includes("## Squashed Individual Migrations")
    ? parseManifestMigrationRows(manifestText, {
        sectionHeading: "## Squashed Individual Migrations",
        nextHeading: "## Retired Individual Migrations",
      })
    : [];
  const retiredRows = parseManifestMigrationRows(manifestText, {
    sectionHeading: "## Retired Individual Migrations",
    nextHeading: manifestText.includes("## Completed Destructive Cleanup Operations")
      ? "## Completed Destructive Cleanup Operations"
      : manifestText.includes("## Reviewed Data Migrations")
        ? "## Reviewed Data Migrations"
        : "## Known Anomalies",
  });

  const activeFiles = migrationFiles.filter((file) => file !== "0000_baseline.sql");
  const activeManifestFiles = activeRows.map((row) => row.filename);
  const retiredManifestFiles = retiredRows.map((row) => row.filename);
  const activeFileSet = new Set(activeFiles);
  const activeManifestFileSet = new Set(activeManifestFiles);
  const retiredManifestFileSet = new Set(retiredManifestFiles);
  const errors: string[] = [];

  const duplicateActiveRows = activeManifestFiles.filter(
    (filename, index) => activeManifestFiles.indexOf(filename) !== index,
  );
  if (duplicateActiveRows.length > 0) {
    errors.push(`duplicate active manifest rows: ${[...new Set(duplicateActiveRows)].join(", ")}`);
  }

  const filesMissingFromManifest = activeFiles.filter((file) => !activeManifestFileSet.has(file));
  if (filesMissingFromManifest.length > 0) {
    errors.push(`migration files missing from active manifest table: ${filesMissingFromManifest.join(", ")}`);
  }

  const manifestRowsMissingFiles = activeManifestFiles.filter((file) => !activeFileSet.has(file));
  if (manifestRowsMissingFiles.length > 0) {
    errors.push(`active manifest rows without migration files: ${manifestRowsMissingFiles.join(", ")}`);
  }

  const retiredFilesStillPresent = retiredManifestFiles.filter((file) => migrationFiles.includes(file));
  if (retiredFilesStillPresent.length > 0) {
    errors.push(`retired manifest rows still have checked-in migration files: ${retiredFilesStillPresent.join(", ")}`);
  }

  const squashedManifestFiles = squashedRows.map((row) => row.filename);
  const squashedFilesStillPresent = squashedManifestFiles.filter((file) => migrationFiles.includes(file));
  if (squashedFilesStillPresent.length > 0) {
    errors.push(`squashed manifest rows still have checked-in migration files: ${squashedFilesStillPresent.join(", ")}`);
  }
  const squashedRowsWithBadSequence = squashedRows.filter((row) => !row.filename.startsWith(`${row.sequence}_`));
  if (squashedRowsWithBadSequence.length > 0) {
    errors.push(
      `squashed manifest sequence/filename mismatches: ${squashedRowsWithBadSequence
        .map((row) => `${row.sequence} -> ${row.filename}`)
        .join(", ")}`,
    );
  }

  const activeRowsWithBadSequence = activeRows.filter((row) => !row.filename.startsWith(`${row.sequence}_`));
  if (activeRowsWithBadSequence.length > 0) {
    errors.push(
      `active manifest sequence/filename mismatches: ${activeRowsWithBadSequence
        .map((row) => `${row.sequence} -> ${row.filename}`)
        .join(", ")}`,
    );
  }

  const retiredRowsWithBadSequence = retiredRows.filter((row) => !row.filename.startsWith(`${row.sequence}_`));
  if (retiredRowsWithBadSequence.length > 0) {
    errors.push(
      `retired manifest sequence/filename mismatches: ${retiredRowsWithBadSequence
        .map((row) => `${row.sequence} -> ${row.filename}`)
        .join(", ")}`,
    );
  }

  const activeRowsListedAsRetired = activeManifestFiles.filter((file) => retiredManifestFileSet.has(file));
  if (activeRowsListedAsRetired.length > 0) {
    errors.push(`migration rows listed as both active and retired: ${activeRowsListedAsRetired.join(", ")}`);
  }

  // Squashed and retired sequences stay in the production ledger history, so an
  // active file must not reuse one even under a different filename.
  const historicalPrefixes = new Set(
    [...squashedRows, ...retiredRows].flatMap((row) => [row.sequence, row.filename.match(/^(\d{4})/)?.[1] ?? row.sequence]),
  );
  const activeFilesReusingHistoricalPrefix = [...new Set([...activeFiles, ...activeManifestFiles])].filter((file) => {
    const prefix = file.match(/^(\d{4})/)?.[1];
    return prefix !== undefined && historicalPrefixes.has(prefix);
  });
  if (activeFilesReusingHistoricalPrefix.length > 0) {
    errors.push(
      `active migrations reuse a squashed or retired sequence prefix: ${activeFilesReusingHistoricalPrefix.join(", ")}`,
    );
  }

  if (errors.length > 0) {
    throw new Error(`worker/migrations/MANIFEST.md is out of sync with worker/migrations:\n- ${errors.join("\n- ")}`);
  }

  return {
    activeManifestCount: activeRows.length,
    retiredManifestCount: retiredRows.length,
  };
}

export function validateRolloutSafetyPolicy(policy: RolloutSafetyPolicy): void {
  if (policy.enforcementPrefix !== ROLLOUT_SAFETY_ENFORCEMENT_PREFIX) {
    throw new Error(
      `worker/migrations/MANIFEST.md rollout-safety enforcement must stay frozen at: ${ROLLOUT_SAFETY_ENFORCEMENT_PREFIX}`,
    );
  }

  if (policy.requiredMode !== REQUIRED_ROLLOUT_SAFETY_MODE) {
    throw new Error(
      `worker/migrations/MANIFEST.md required rollout-safety mode must stay frozen at: ${REQUIRED_ROLLOUT_SAFETY_MODE}`,
    );
  }
}

export function validateDuplicatePrefixes(migrationFiles: readonly string[]): string[] {
  const uniqueDuplicates = findDuplicatePrefixes(migrationFiles);
  if (uniqueDuplicates.length > 0) {
    throw new Error(`Duplicate migration sequence numbers: ${uniqueDuplicates.join(", ")}`);
  }
  return uniqueDuplicates;
}

export function requiresRolloutSafetyValidation(
  file: string,
  enforcementPrefix = ROLLOUT_SAFETY_ENFORCEMENT_PREFIX,
): boolean {
  return getMigrationSequenceNumber(file) >= Number(enforcementPrefix);
}

export function parseRolloutSafetyMode(sql: string): string | null {
  return sql.match(/^\s*--\s*rollout-safety:\s*([a-z-]+)\s*$/im)?.[1].toLowerCase() ?? null;
}

export function parseDataMigrationMode(sql: string): string | null {
  return sql.match(/^\s*--\s*data-migration:\s*([a-z-]+)\s*$/im)?.[1].toLowerCase() ?? null;
}

export function stripSqlComments(sql: string, maskLiterals = false): string {
  let result = "";
  let quote = "";
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    if (quote) {
      result += maskLiterals && ((quote === "'" && char !== quote) || char === ";") ? "_" : char;
      if (char === quote) {
        // SQL strings and quoted identifiers escape their delimiter by doubling it.
        if (quote !== "]" && sql[index + 1] === quote) {
          result += sql[index + 1];
          index += 1;
        } else {
          quote = "";
        }
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      quote = char === "[" ? "]" : char;
      result += char;
    } else if (char === "-" && sql[index + 1] === "-") {
      result += " ";
      index += 2;
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") index += 1;
      if (index < sql.length) result += sql[index];
    } else if (char === "/" && sql[index + 1] === "*") {
      // Keep token boundaries and newlines; DELETE/* note */FROM is still DML.
      result += " ";
      index += 2;
      while (index < sql.length && !(sql[index] === "*" && sql[index + 1] === "/")) {
        if (sql[index] === "\n" || sql[index] === "\r") result += sql[index];
        index += 1;
      }
      if (index < sql.length) index += 1;
    } else {
      result += char;
    }
  }
  return result;
}

export function findUnsafeRolloutStatements(sql: string): string[] {
  const statements = stripSqlComments(sql, true).split(";");
  const unsafeStatements = UNSAFE_ROLLOUT_SAFETY_PATTERNS.filter(({ pattern }) => statements.some((statement) => pattern.test(statement))).map(
    ({ label }) => label,
  );
  const addColumnStatements = statements
    .filter((statement) => {
      const tokens = statement.toUpperCase().split(/[^A-Z_]+/).filter(Boolean);
      return tokens.includes("ALTER") && tokens.includes("TABLE") && tokens.includes("ADD");
    });
  const hasUnsafeAddColumn = addColumnStatements.some(
    (statement) => /\bNOT\s+NULL\b/i.test(statement) && (!/\bDEFAULT\b/i.test(statement) || /\bDEFAULT\s*\(*\s*NULL\b/i.test(statement)),
  );

  if (hasUnsafeAddColumn) {
    unsafeStatements.push(UNSAFE_ROLLOUT_ADD_COLUMN_LABEL);
  }

  return [...new Set(unsafeStatements)];
}

export function findDestructiveDataStatements(sql: string): string[] {
  const normalizedSql = stripSqlComments(sql, true);
  return DESTRUCTIVE_DATA_MIGRATION_PATTERNS
    .filter(({ pattern }) => pattern.test(normalizedSql))
    .map(({ label }) => label);
}

export function findDataMigrationTargets(sql: string): string[] {
  const normalizedSql = stripSqlComments(sql, true);
  const targets = DESTRUCTIVE_DATA_MIGRATION_TARGET_PATTERNS.flatMap((pattern) =>
    [...normalizedSql.matchAll(pattern)].map((match) => match[1].toLowerCase()),
  );
  return [...new Set(targets)];
}

export function findCreatedTables(sql: string): string[] {
  const normalizedSql = stripSqlComments(sql, true);
  const createdTables = [...normalizedSql.matchAll(CREATE_TABLE_TARGET_PATTERN)].map((match) =>
    match[1].toLowerCase(),
  );
  return [...new Set(createdTables)];
}

export function validateDataMigrationManifestRows(
  rows: readonly DataMigrationManifestRow[],
  migrationFiles: readonly string[],
  migrationSql: ReadonlyMap<string, string>,
): void {
  const duplicateFiles = rows
    .map((row) => row.filename)
    .filter((filename, index, filenames) => filenames.indexOf(filename) !== index);
  if (duplicateFiles.length > 0) {
    throw new Error(`duplicate reviewed data-migration rows: ${[...new Set(duplicateFiles)].join(", ")}`);
  }

  for (const row of rows) {
    for (const field of ["predicate", "oldWorkerCompatibility", "rollbackBookmark", "expectedRowBounds"] as const) {
      if (!row[field].trim()) {
        throw new Error(`reviewed data-migration ${row.filename} is missing mandatory field: ${field}`);
      }
    }
    if (!/\b(?:(?:capture|retain) (?:the |a )?(?:pre-(?:deploy|window|migration) (?:Time Travel )?|Time Travel )bookmark|Time Travel bookmark before deploy)\b/i.test(row.rollbackBookmark)) {
      throw new Error(`Invalid rollbackBookmark for ${row.filename}. Capture the pre-deploy Time Travel bookmark.`);
    }
    if (!migrationFiles.includes(row.filename)) {
      throw new Error(`reviewed data-migration row has no active migration file: ${row.filename}`);
    }
    if (row.sequence !== row.filename.slice(0, 4)) {
      throw new Error(`reviewed data-migration sequence/filename mismatch: ${row.sequence} -> ${row.filename}`);
    }
    const sql = migrationSql.get(row.filename);
    if (!sql || findDestructiveDataStatements(sql).length === 0) {
      throw new Error(`reviewed data-migration row does not name a migration with destructive DML: ${row.filename}`);
    }
  }
}

export function validateNoSqliteDotCommands(file: string, sql: string): void {
  const dotCommandLine = sql.split(/\r?\n/).find((line) => /^\s*\./.test(line));

  if (dotCommandLine) {
    throw new Error(
      `${file} contains a sqlite3 shell dot-command line (${dotCommandLine.trim()}); migrations must contain SQL only.`,
    );
  }
}

export function validateRolloutSafetyAnnotation(
  file: string,
  sql: string,
  enforcementPrefix = ROLLOUT_SAFETY_ENFORCEMENT_PREFIX,
  dataMigrationRows: readonly DataMigrationManifestRow[] = [],
): { checked: false; mode?: never } | { checked: true; mode: string } {
  if (!requiresRolloutSafetyValidation(file, enforcementPrefix)) {
    return { checked: false };
  }

  const mode = parseRolloutSafetyMode(sql);
  if (!mode) {
    throw new Error(
      `${file} must declare "-- rollout-safety: ${REQUIRED_ROLLOUT_SAFETY_MODE}" because standard deploy applies migrations before the new worker is live.`,
    );
  }

  if (mode !== REQUIRED_ROLLOUT_SAFETY_MODE) {
    throw new Error(
      `${file} declares unsupported rollout-safety "${mode}". Standard deploys only allow "${REQUIRED_ROLLOUT_SAFETY_MODE}" migrations.`,
    );
  }

  const unsafeStatements = findUnsafeRolloutStatements(sql).filter(
    (statement) =>
      statement !== "DROP INDEX" || getMigrationSequenceNumber(file) > DROP_INDEX_GRANDFATHER_THROUGH_SEQUENCE,
  );
  if (unsafeStatements.length > 0) {
    if (unsafeStatements.includes("DROP INDEX")) {
      throw new Error(
        `${file} is marked rollout-safety: ${REQUIRED_ROLLOUT_SAFETY_MODE} but contains DROP INDEX, which requires the separate rollout path and coordinated cleanup process.`,
      );
    }
    throw new Error(
      `${file} is marked rollout-safety: ${REQUIRED_ROLLOUT_SAFETY_MODE} but contains statements that can break the still-live worker: ${unsafeStatements.join(", ")}`,
    );
  }

  const destructiveDataStatements = findDestructiveDataStatements(sql);
  const dataMigrationMode = parseDataMigrationMode(sql);
  if (destructiveDataStatements.length === 0) {
    if (dataMigrationMode) {
      throw new Error(`${file} declares data-migration metadata but contains no reviewed destructive DML.`);
    }
    return { checked: true, mode };
  }

  const manifestRow = dataMigrationRows.find((row) => row.filename === file);
  if (!manifestRow) {
    throw new Error(
      `${file} contains ${destructiveDataStatements.join(", ")} and requires a Reviewed Data Migrations manifest row.`,
    );
  }

  if (!DATA_MIGRATION_GRANDFATHER_FILES.includes(file) && dataMigrationMode !== REQUIRED_DATA_MIGRATION_MODE) {
    throw new Error(
      `${file} contains ${destructiveDataStatements.join(", ")} and must declare "-- data-migration: ${REQUIRED_DATA_MIGRATION_MODE}".`,
    );
  }
  if (dataMigrationMode && dataMigrationMode !== REQUIRED_DATA_MIGRATION_MODE) {
    throw new Error(`${file} declares unsupported data-migration mode "${dataMigrationMode}".`);
  }

  return { checked: true, mode };
}

const SCHEMA_OBJECT_QUERY = `
SELECT type, name, tbl_name, sql
FROM sqlite_schema
WHERE sql IS NOT NULL
  AND name NOT LIKE 'sqlite_%'
  AND tbl_name NOT LIKE 'sqlite_%'
ORDER BY type, name, tbl_name
`;

export function createSchemaObjectManifest(schemaRows: readonly SchemaRow[]): string {
  return `${schemaRows
    .map((row) => `${row.type}\t${row.name}`)
    .sort()
    .join("\n")}\n`;
}

export function validateSchemaObjectManifest(actual: string, expected: string): void {
  if (actual === expected) {
    return;
  }

  const actualObjects = new Set(actual.trim().split("\n").filter(Boolean));
  const expectedObjects = new Set(expected.trim().split("\n").filter(Boolean));
  const unexpected = [...actualObjects].filter((object) => !expectedObjects.has(object));
  const missing = [...expectedObjects].filter((object) => !actualObjects.has(object));
  const details = [
    unexpected.length > 0 ? `unexpected fresh-replay objects: ${unexpected.join(", ")}` : null,
    missing.length > 0 ? `expected objects missing from fresh replay: ${missing.join(", ")}` : null,
  ].filter(Boolean);
  if (details.length === 0) {
    details.push("object ordering, duplication, or file formatting differs");
  }

  throw new Error(`Fresh-replay schema object manifest drifted:\n- ${details.join("\n- ")}`);
}

function seedPreMigrationFixture(db: DatabaseSync, targets: readonly string[]): void {
  for (const target of targets) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(target)) {
      throw new Error(`seeded pre-migration fixture target does not exist: ${target}`);
    }
    if (target === "cache") {
      db.exec(`
        INSERT INTO cache (key, value, updated_at)
        VALUES ('depeg-events:counts:v1', '[{"stablecoinId":"usdt-tether","active":1,"total":1}]', 1);
        INSERT INTO cache (key, value, updated_at) VALUES ('mint-burn-flows:v8:coin:meusd-mezo:24', '{}', 1);
        INSERT INTO cache (key, value, updated_at)
        VALUES ('migration-gate-unrelated-cache', '{"retained":true}', 1);
      `);
      continue;
    }
    if (target === "supply_history") {
      db.exec(`INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, price, price_observed_at)
        VALUES ('usdt-tether', 172800, 100000000, 1.05, 172860);`);
      continue;
    }
    if (target === "stress_signal_history") {
      db.exec(`INSERT INTO stress_signal_history (stablecoin_id, snapshot_date, score, band, signals_json)
        VALUES ('usdt-tether', 172800, 12, 'CALM', '{}'), ('usdc-circle', 172800, 12, 'CALM', '{}');`);
      // From 0325 on, one row carries a known clock and the other stays legacy-unknown.
      if (db.prepare("SELECT 1 FROM pragma_table_info('stress_signal_history') WHERE name = 'observed_at'").get()) {
        db.exec("UPDATE stress_signal_history SET observed_at = 172860 WHERE stablecoin_id = 'usdc-circle';");
      }
      continue;
    }
    if (target === "mint_burn_events") {
      db.exec(`
        INSERT INTO mint_burn_events (id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd,
          tx_hash, block_number, timestamp, explorer_tx_url, flow_type)
        VALUES ('legacy-fee', 'ousd-origin-protocol', 'OUSD', 'ethereum', 'mint', 12000000, 12000000,
          '0x1', 100, 3600, 'https://example.org/tx/1', 'protocol_internal'),
          ('legacy-spoke', 'meusd-mezo', 'MUSD', 'ethereum', 'mint', 12000000, 12000000,
          '0x2', 101, 3600, 'https://example.org/tx/2', 'standard');
        INSERT INTO mint_burn_events (id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd,
          tx_hash, block_number, timestamp, explorer_tx_url, flow_type, burn_type, burn_review_reason)
        VALUES ('legacy-review', 'usdz-anzen', 'USDz', 'ethereum', 'burn', 12000000, 12000000,
          '0x3', 102, 3600, 'https://example.org/tx/3', 'standard', 'review_required', 'known-bridge-pool-without-bridge-signal');
      `);
      continue;
    }
    if (target === "mint_burn_hourly") {
      db.exec(`INSERT INTO mint_burn_hourly (stablecoin_id, chain_id, hour_ts, mint_count, mint_volume_usd, net_flow_usd)
        VALUES ('meusd-mezo', 'ethereum', 3600, 1, 12000000, 12000000);`);
      continue;
    }
    if (target === "mint_burn_publication_policy") {
      db.exec(`INSERT INTO mint_burn_publication_policy (id, disabled_keys, paused_keys, updated_at)
        VALUES (1, '["operator-disabled"]', '["operator-paused"]', 1);`);
      continue;
    }
    if (target === "cron_runs") {
      db.exec(
        "INSERT INTO cron_runs (job, started_at, duration_ms, status) VALUES ('migration-gate-fixture', 1, 0, 'ok');",
      );
      continue;
    }
    if (target === "dex_deployment_outcomes") {
      db.exec(`
        INSERT INTO dex_discovery_meta (stablecoin_id, last_crawl_at)
        VALUES ('migration-gate-fixture', 100);
        INSERT INTO dex_deployment_outcomes (
          stablecoin_id, chain, contract_address, outcome, reason, observed_at
        ) VALUES (
          'migration-gate-fixture', 'ethereum', '0x0000000000000000000000000000000000000001',
          'verified_no_pools', 'migration-gate-fixture', 90
        );
      `);
      continue;
    }
    if (target === "telegram_subscribers") {
      db.exec(`
        INSERT INTO telegram_subscribers (
          chat_id, username, created_at, last_active_at, global_alert_dews
        ) VALUES (
          'migration-gate-fixture', 'migration_gate_fixture', 1, 1, 1
        );
      `);
      continue;
    }
    if (target === "telegram_subscriptions") {
      db.exec(`
        INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_dews)
        VALUES ('migration-gate-fixture', 'mnee-mnee', 1), ('migration-gate-fixture', 'usdt-tether', 1);
      `);
      continue;
    }
    if (target === "telegram_watcher_lifecycle_events_daily") {
      db.exec(`
        INSERT INTO telegram_watcher_lifecycle_events_daily (
          day, subscribe_events, unsubscribe_events, reactivate_events, updated_at
        ) VALUES ('2026-01-01', 1, 1, 0, 1);
      `);
      continue;
    }
    if (target === "blacklist_events") {
      db.exec(`
        INSERT OR IGNORE INTO blacklist_events (
          id, stablecoin, chain_id, chain_name, event_type, address, tx_hash,
          block_number, timestamp, explorer_tx_url, explorer_address_url,
          amount_native, amount_usd_at_event, amount_source, amount_status,
          suppression_reason
        ) VALUES
          ('tron-unblacklist-pending', 'USDT', 'tron', 'Tron', 'unblacklist',
            '0x1111111111111111111111111111111111111111', '0x' || hex(zeroblob(32)),
            100, 1776816000, 'https://tronscan.org/#/transaction/1', 'https://tronscan.org/#/address/1',
            NULL, NULL, 'unavailable', 'recoverable_pending', NULL),
          ('tron-blacklist-pending', 'USDT', 'tron', 'Tron', 'blacklist',
            '0x2222222222222222222222222222222222222222', '0x' || hex(zeroblob(32)),
            101, 1776816100, 'https://tronscan.org/#/transaction/2', 'https://tronscan.org/#/address/2',
            NULL, NULL, 'unavailable', 'recoverable_pending', NULL),
          ('eth-unblacklist-pending', 'USDT', 'ethereum', 'Ethereum', 'unblacklist',
            '0x3333333333333333333333333333333333333333', '0x' || hex(zeroblob(32)),
            102, 1776816200, 'https://etherscan.io/tx/3', 'https://etherscan.io/address/3',
            NULL, NULL, 'unavailable', 'recoverable_pending', NULL),
          ('tron-unblacklist-suppressed', 'USDT', 'tron', 'Tron', 'unblacklist',
            '0x4444444444444444444444444444444444444444', '0x' || hex(zeroblob(32)),
            103, 1776816300, 'https://tronscan.org/#/transaction/4', 'https://tronscan.org/#/address/4',
            NULL, NULL, 'unavailable', 'recoverable_pending', 'duplicate_log_identity');
      `);
      continue;
    }
    if (target === "blacklist_amount_repair_queue") {
      db.exec(`
        INSERT OR IGNORE INTO blacklist_events (
          id, stablecoin, chain_id, chain_name, event_type, address, tx_hash,
          block_number, timestamp, explorer_tx_url, explorer_address_url,
          amount_native, amount_usd_at_event, amount_source, amount_status
        ) VALUES
          ('tron-unblacklist-pending', 'USDT', 'tron', 'Tron', 'unblacklist',
            '0x1111111111111111111111111111111111111111', '0x' || hex(zeroblob(32)),
            100, 1776816000, 'https://tronscan.org/#/transaction/1', 'https://tronscan.org/#/address/1',
            NULL, NULL, 'unavailable', 'recoverable_pending'),
          ('tron-blacklist-pending', 'USDT', 'tron', 'Tron', 'blacklist',
            '0x2222222222222222222222222222222222222222', '0x' || hex(zeroblob(32)),
            101, 1776816100, 'https://tronscan.org/#/transaction/2', 'https://tronscan.org/#/address/2',
            NULL, NULL, 'unavailable', 'recoverable_pending');
        INSERT OR IGNORE INTO blacklist_amount_repair_queue (
          event_id, status, priority, reason, attempt_count, available_at, created_at, updated_at
        ) VALUES
          ('tron-unblacklist-pending', 'pending', 20, 'missing-event-amount', 0, 0, 1776816000, 1776816000),
          ('tron-blacklist-pending', 'pending', 20, 'missing-event-amount', 0, 0, 1776816100, 1776816100);
      `);
      continue;
    }
    if (target === "tape_events") {
      db.exec(`
        INSERT INTO tape_events (
          event_id, type, severity, ts, chain, title, summary, payload_json,
          source_table, source_row_id, transition, created_at
        ) VALUES (
          'migration-gate-freeze', 'freeze.blocked', 'notice', 1000, 'Ethereum',
          'USDT freeze · Ethereum', 'Fixture freeze.', '{"chainName":"Ethereum"}',
          'blacklist_events', 'migration-gate-fixture', 'opened', 1
        );
        INSERT INTO tape_events (event_id, type, severity, ts, coin_id, chain, title, summary, payload_json,
          source_table, source_row_id, transition, created_at)
        VALUES ('legacy-spoke-claim', 'mint_burn.large_mint', 'notice', 3600000, 'meusd-mezo', 'ethereum',
          'MUSD minted $12.0M', '', '{}', 'mint_burn_events', 'legacy-spoke', 'updated', 3600);
      `);
      continue;
    }
    throw new Error(
      `No seeded pre-migration fixture is defined for data-migration target "${target}". Add a representative existing row before approving the migration.`,
    );
  }
}

export async function validateWorkerMigrations({
  migrationsDir = resolve("worker/migrations"),
  manifestPath = resolve("worker/migrations/MANIFEST.md"),
  expectedSchemaPath = resolve("worker/migrations/EXPECTED_SCHEMA.txt"),
  writeSchemaManifest = false,
}: ValidateWorkerMigrationsOptions = {}): Promise<WorkerMigrationResult> {
  const migrationFiles = getWorkerMigrationFiles(migrationsDir);
  const tail = migrationFiles.filter(file => file !== "0000_baseline.sql").length;
  if (tail > MAX_ACTIVE_MIGRATION_TAIL) {
    throw new Error(`Active migration tail ${tail} exceeds ${MAX_ACTIVE_MIGRATION_TAIL}. Schedule the operator baseline squash before adding migrations.`);
  }
  if (migrationFiles.length === 0) {
    throw new Error(`No migration files found in ${migrationsDir}`);
  }

  const migrationSql = new Map(
    migrationFiles.map((file) => [file, readFileSync(join(migrationsDir, file), "utf8")]),
  );
  const manifestText = readFileSync(manifestPath, "utf8");
  const rolloutSafetyPolicy = parseRolloutSafetyPolicy(manifestText);
  validateRolloutSafetyPolicy(rolloutSafetyPolicy);
  const manifestParity = validateManifestMigrationParity(migrationFiles, manifestText);
  const dataMigrationRows = parseDataMigrationManifestRows(manifestText);
  validateDataMigrationManifestRows(dataMigrationRows, migrationFiles, migrationSql);
  const uniqueDuplicates = validateDuplicatePrefixes(migrationFiles);
  let rolloutSafetyCheckedCount = 0;
  for (const file of migrationFiles) {
    const sql = migrationSql.get(file)!;
    const rolloutSafety = validateRolloutSafetyAnnotation(
      file,
      sql,
      rolloutSafetyPolicy.enforcementPrefix,
      dataMigrationRows,
    );
    validateNoSqliteDotCommands(file, sql);
    rolloutSafetyCheckedCount += rolloutSafety.checked ? 1 : 0;
  }

  const tempDir = mkdtempSync(join(tmpdir(), "pharos-worker-migrations-"));
  let db: DatabaseSync | undefined;
  let dataMigrationFixtureCheckedCount = 0;
  let schemaObjectCount = 0;

  try {
    db = new DatabaseSync(join(tempDir, "migrations.db"));
    // The replay database is a throwaway verification artifact: skip fsync for
    // the thousands of implicitly committed DDL statements in the baseline.
    db.exec("PRAGMA synchronous = OFF");
    for (const file of migrationFiles) {
      try {
        db.exec(migrationSql.get(file)!);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Migration replay failed for ${join(migrationsDir, file)}\n${message}`);
      }
    }

    const schemaRows = db.prepare(SCHEMA_OBJECT_QUERY).all().map((row) => ({
      type: String(row.type),
      name: String(row.name),
      tblName: String(row.tbl_name),
      sql: String(row.sql),
    }));
    const schemaObjectManifest = createSchemaObjectManifest(schemaRows);
    schemaObjectCount = schemaRows.length;
    if (writeSchemaManifest) {
      mkdirSync(dirname(expectedSchemaPath), { recursive: true });
      writeFileSync(expectedSchemaPath, schemaObjectManifest);
    } else {
      validateSchemaObjectManifest(schemaObjectManifest, readFileSync(expectedSchemaPath, "utf8"));
    }

    for (const row of dataMigrationRows) {
      const migrationIndex = migrationFiles.indexOf(row.filename);
      // Each fixture only needs a private, fresh pre-migration schema; keeping
      // it in memory avoids a file-backed replay per reviewed migration.
      const fixtureDb = new DatabaseSync(":memory:");
      try {
        for (const priorFile of migrationFiles.slice(0, migrationIndex)) {
          fixtureDb.exec(migrationSql.get(priorFile)!);
        }
        const sql = migrationSql.get(row.filename)!;
        // A table created by this same migration cannot hold pre-existing
        // production rows, so the fresh replay already covers it; every earlier
        // table still needs a representative seeded fixture.
        const createdInMigration = new Set(findCreatedTables(sql));
        seedPreMigrationFixture(
          fixtureDb,
          findDataMigrationTargets(sql).filter((target) => !createdInMigration.has(target)),
        );
        fixtureDb.exec(sql);
        dataMigrationFixtureCheckedCount += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Seeded pre-migration fixture failed for ${row.filename}\n${message}`);
      } finally {
        fixtureDb.close();
      }
    }
  } finally {
    db?.close();
    rmSync(tempDir, { force: true, recursive: true });
  }

  return {
    backend: "node:sqlite",
    migrationCount: migrationFiles.length,
    manifestParity,
    rolloutSafetyCheckedCount,
    dataMigrationFixtureCheckedCount,
    schemaObjectCount,
    uniqueDuplicates,
  };
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { "write-schema-manifest": { type: "boolean" }, json: { type: "boolean" } },
  });
  if (values.help) return console.log("Usage: npm run check:migrations -- [--write-schema-manifest] [--json]");
  const writeSchemaManifest = values["write-schema-manifest"] === true;
  const result = await validateWorkerMigrations({ writeSchemaManifest });
  if (values.json) return console.log(JSON.stringify(result));
  console.log(`Validated ${result.migrationCount} worker migrations with ${result.backend} (manifest rows: ${result.manifestParity.activeManifestCount} active, ${result.manifestParity.retiredManifestCount} retired; rollout safety checked: ${result.rolloutSafetyCheckedCount}; seeded data migrations checked: ${result.dataMigrationFixtureCheckedCount}).`);
  console.log(`${writeSchemaManifest ? "Regenerated" : "Validated"} fresh-replay schema manifest (${result.schemaObjectCount} objects).`);
});
