import { onTestFinished } from "vitest";
import type { D1Database, D1PreparedStatement } from "@shared/types/cloudflare-runtime";

/**
 * Lightweight D1 mock for API contract tests.
 * Returns canned row data based on SQL matching and optional bind matching.
 */

export interface MockTableConfig {
  /** Statement marker (see `sqlMarker`) or substring to match in the SQL query. */
  match: string;
  /** Optional bind array to match in order. */
  matchBinds?: unknown[];
  /** .all() or RETURNING rows */
  rows: Record<string, unknown>[];
  /** Explicit .first() result, including null; otherwise inferred from rows. */
  first?: Record<string, unknown> | null;
  /** Optional metadata for .run() responses */
  runMeta?: Record<string, unknown>;
  /** Optional artificial delay before resolving the statement. */
  delayMs?: number;
  /** Optional error to throw when this statement executes. */
  throwError?: unknown;
  /** Exclude a shared fallback fixture from unused-match assertions. */
  allowUnused?: boolean;
}

export interface MockPreparedStatement extends D1PreparedStatement {
  sql: string;
  boundValues: unknown[];
}

export interface MockD1Database extends D1Database {
  getHistory(): Array<{ sql: string; binds: unknown[] }>;
  assertAllMatchesUsed(): void;
}

export interface MockD1Options {
  /** Match normalized SQL exactly and require every executed statement to match. */
  strict?: boolean;
  /** Match normalized SQL exactly instead of substring search. */
  strictSql?: boolean;
  /** Inject a named failure when a statement contains this SQL fragment. */
  failOn?: { match: string; error: unknown };
  /** Resolve write changes dynamically when a table does not provide runMeta. */
  runChanges?: (sql: string) => number;
  /** Execute every batch entry with run(), matching the legacy scripts preset. */
  batchMode?: "auto" | "run";
  /** Fail the test on a configured match the run never selected. Implied by `strict`. */
  assertMatchesUsed?: boolean;
}

export function mockD1Strict(tables: MockTableConfig[] = []): MockD1Database {
  return mockD1(tables, { strict: true, assertMatchesUsed: true });
}

/** The canonical statement comment production SQL carries for a stable marker. */
export function sqlMarker(marker: string): string {
  return `/* pharos:${marker} */`;
}

/**
 * Marker-based match table: binds the fixture to the statement's stable marker
 * instead of to a substring of its SQL text.
 */
export function matchMarker(
  marker: string,
  rows: Record<string, unknown>[] = [],
  overrides: Omit<MockTableConfig, "match" | "rows"> = {},
): MockTableConfig {
  return { ...overrides, match: sqlMarker(marker), rows };
}

type MatchOptions = Omit<MockTableConfig, "match" | "rows">;

export function matchRows(match: string, rows: MockTableConfig["rows"] = [], options: MatchOptions = {}): MockTableConfig {
  return { ...options, match, rows };
}

export function matchFirst(match: string, first: MockTableConfig["first"], options: Omit<MatchOptions, "first"> = {}): MockTableConfig {
  return { ...options, match, rows: [], first };
}

export function matchCacheLookup(rows: MockTableConfig["rows"] = [], options: MatchOptions = {}): MockTableConfig {
  return matchRows("FROM cache WHERE key = ?", rows, options);
}

export function createMockD1Preset(defaults: readonly MockTableConfig[]) {
  return (overrides: MockTableConfig[] = []): MockD1Database => mockD1([...overrides, ...defaults]);
}

export function filterD1HistoryEntries(
  db: Pick<MockD1Database, "getHistory">,
  sqlIncludes: string,
  bindAt?: readonly [index: number, value: unknown],
): Array<{ sql: string; binds: unknown[] }> {
  return db.getHistory().filter(({ sql, binds }) => (
    sql.includes(sqlIncludes) && (!bindAt || binds[bindAt[0]] === bindAt[1])
  ));
}

export function findD1HistoryEntry(
  db: MockD1Database,
  sqlIncludes: string,
  bindAt?: readonly [index: number, value: unknown],
) {
  return filterD1HistoryEntries(db, sqlIncludes, bindAt)[0];
}

export function assertAllD1MatchesUsed(db: Pick<MockD1Database, "assertAllMatchesUsed">): void {
  db.assertAllMatchesUsed();
}

function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(String(value));
}

function hasBindMatch(expected: unknown[] | undefined, actual: unknown[]): boolean {
  return !expected || JSON.stringify(actual) === JSON.stringify(expected);
}

function isReadSql(sql: string): boolean {
  return /^\s*SELECT\b/i.test(sql);
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

async function maybeDelay(table: MockTableConfig | undefined): Promise<void> {
  if (!table?.delayMs || table.delayMs <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, table.delayMs));
}

function isCacheKeyLookup(sql: string): boolean {
  return /FROM\s+cache\s+WHERE\s+key\s*=\s*\?/i.test(sql);
}

function registerMatchAssertion(db: MockD1Database): void {
  try {
    onTestFinished(() => db.assertAllMatchesUsed());
  } catch {
    // Built outside a running test (module or beforeAll scope): the caller owns the assertion.
  }
}

export function mockD1(tables: MockTableConfig[] = [], options: MockD1Options = {}): MockD1Database {
  const history: Array<{ sql: string; binds: unknown[] }> = [];
  const matchHits = new Map<MockTableConfig, number>();
  const strictSql = options.strict === true || options.strictSql === true;

  function matchesFailure(sql: string): boolean {
    if (!options.failOn) return false;
    const candidate = strictSql ? normalizeSql(options.failOn.match) : options.failOn.match;
    return strictSql ? normalizeSql(sql) === candidate : sql.includes(candidate);
  }

  function findTable(sql: string, boundValues: unknown[]): MockTableConfig | undefined {
    const normalizedSql = normalizeSql(sql);
    const sqlMatches = (table: MockTableConfig) => {
      const candidate = strictSql ? normalizeSql(table.match) : table.match;
      return strictSql ? normalizedSql === candidate : sql.includes(candidate);
    };

    const exactBindMatch = tables.find(
      (t) => t.matchBinds && sqlMatches(t) && hasBindMatch(t.matchBinds, boundValues),
    );
    if (exactBindMatch) {
      matchHits.set(exactBindMatch, (matchHits.get(exactBindMatch) ?? 0) + 1);
      return exactBindMatch;
    }

    const fallbackMatch = tables.find(
      (t) => !t.matchBinds && sqlMatches(t) && hasBindMatch(t.matchBinds, boundValues),
    );
    if (fallbackMatch) {
      matchHits.set(fallbackMatch, (matchHits.get(fallbackMatch) ?? 0) + 1);
    }
    return fallbackMatch;
  }

  function createStatement(sql: string, boundValues: unknown[] = []): MockPreparedStatement {
    const execute = async () => {
      history.push({ sql, binds: [...boundValues] });
      if (matchesFailure(sql)) throw toError(options.failOn?.error);
      const table = findTable(sql, boundValues);
      if (!table) {
        throw new Error(`mockD1: no match for SQL: ${normalizeSql(sql)}`);
      }
      if (table.throwError != null) throw toError(table.throwError);
      await maybeDelay(table);
      return table;
    };

    const result = async (run: boolean) => {
      const table = await execute();
      const results = !run || /\bRETURNING\b/i.test(sql) ? table.rows : undefined;
      return {
        ...(results && { results }),
        success: true,
        meta: run ? table.runMeta ?? { changes: options.runChanges?.(sql) ?? results?.length ?? 1 } : {},
      };
    };

    const executeFirst = async <T>() => {
      const table = await execute();
      if (table.first !== undefined) return table.first as T | null;
      if (isCacheKeyLookup(sql) && typeof boundValues[0] === "string") {
        const keyedRows = table.rows.filter((row) => typeof row.key === "string");
        const matchingRow = keyedRows.find((row) => row.key === boundValues[0]);
        if (matchingRow) return matchingRow as T;
        if (keyedRows.length > 0) return null;
      }
      return (table.rows[0] ?? null) as T | null;
    };

    const executeRaw = async <T extends unknown[]>() => {
      const table = await execute();
      return table.rows.map((row) => Object.values(row)) as T[];
    };

    return {
      sql,
      boundValues: [...boundValues],
      bind: (...args: unknown[]) => createStatement(sql, args),
      all: () => result(false),
      first: executeFirst,
      run: () => result(true),
      raw: executeRaw,
    } as unknown as MockPreparedStatement;
  }

  const db = {
    prepare: (sql: string) => createStatement(sql),
    batch: async (stmts: D1PreparedStatement[]) => {
      const results: unknown[] = [];
      let batchError: unknown = null;

      for (const statement of stmts) {
        const executable = statement as Partial<MockPreparedStatement> & {
          all?: () => Promise<unknown>;
          first?: () => Promise<unknown>;
          run?: () => Promise<unknown>;
        };

        try {
          if (options.batchMode === "run" && typeof executable.run === "function") {
            results.push(await executable.run());
            continue;
          }
          if (isReadSql(executable.sql ?? "") && typeof executable.all === "function") {
            results.push(await executable.all());
            continue;
          }
          if (typeof executable.run === "function") {
            results.push(await executable.run());
            continue;
          }
          if (typeof executable.all === "function") {
            results.push(await executable.all());
            continue;
          }
          if (typeof executable.first === "function") {
            results.push(await executable.first());
            continue;
          }
          throw new Error("Mock D1 batch statement has no executable method");
        } catch (err) {
          batchError ??= err;
        }
      }

      if (batchError) throw batchError;
      return results;
    },
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
    getHistory: () => history.map((entry) => ({ sql: entry.sql, binds: [...entry.binds] })),
    assertAllMatchesUsed: () => {
      const unused = tables.filter((table) => !table.allowUnused && (matchHits.get(table) ?? 0) === 0);
      if (unused.length > 0) {
        throw new Error(`mockD1: unused table match(es): ${unused.map((table) => table.match).join(", ")}`);
      }
    },
  } as unknown as MockD1Database;

  if (options.assertMatchesUsed === true) registerMatchAssertion(db);
  return db;
}

/** Compatibility preset for the Pages site-data attribution fixture. */
export function makeTestD1Database(
  options: { runChanges?: (sql: string) => number } = {},
): MockD1Database {
  return mockD1([{ match: "site_data_request_samples", rows: [], allowUnused: true }], {
    batchMode: "run",
    runChanges: options.runChanges ?? ((sql) => (sql.includes("DELETE") ? 0 : 1)),
  });
}
