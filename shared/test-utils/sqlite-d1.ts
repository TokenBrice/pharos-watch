import type { D1Database, D1PreparedStatement, D1Result } from "@shared/types/cloudflare-runtime";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { D1_MAX_BOUND_PARAMETERS, D1_MAX_SQL_BYTES } from "../lib/d1-capacity";

const TOO_MANY_VARIABLES = "D1_ERROR: too many SQL variables";

export interface SqliteD1Options {
  onAll?: (sql: string) => void;
  onRun?: (sql: string) => void;
  rowsWritten?: (sql: string, changes: number) => number | null;
}

export function createSqliteD1(
  sqlite: DatabaseSync,
  options: SqliteD1Options = {},
): D1Database {
  // Batch execution uses private synchronous statements so it cannot enqueue
  // behind itself.
  let queue: Promise<unknown> = Promise.resolve();
  const schedule = <T>(operation: () => T): Promise<T> => {
    const pending = queue.then(operation);
    queue = pending.catch(() => undefined);
    return pending;
  };
  const batchExecutors = new WeakMap<D1PreparedStatement, () => unknown>();
  // Hot suites repeat tens of thousands of statements; StatementSync objects
  // are stateless between calls, so caching them avoids repeated parsing.
  const preparedStatements = new Map<string, StatementSync>();
  const prepareCached = (sql: string): StatementSync => {
    const cached = preparedStatements.get(sql);
    if (cached) return cached;
    const prepared = sqlite.prepare(sql);
    preparedStatements.set(sql, prepared);
    return prepared;
  };
  const totalChangesStatement = prepareCached("SELECT total_changes() AS count");
  const changesStatement = prepareCached("SELECT changes() AS count");
  const makeStatement = (sql: string, boundValues: unknown[] = []): D1PreparedStatement => {
    const execute = () => {
      options.onRun?.(sql);
      const prepared = prepareCached(sql);
      let results: unknown[] = [];
      let changes: number;
      if (prepared.columns().length > 0) {
        const before = totalChangesStatement.get()!.count;
        results = prepared.all(...(boundValues as never[]));
        const after = totalChangesStatement.get()!.count;
        changes = before === after ? 0 : Number(changesStatement.get()!.count);
      } else {
        changes = Number(prepared.run(...(boundValues as never[])).changes);
      }
      return {
        results,
        success: true,
        meta: { changes, rows_written: options.rowsWritten ? options.rowsWritten(sql, changes) : changes },
      };
    };
    const statement = {
      bind: (...args: unknown[]) => {
        if (args.length > D1_MAX_BOUND_PARAMETERS) throw new Error(TOO_MANY_VARIABLES);
        return makeStatement(sql, args);
      },
      all: <T>() => schedule(() => {
        const results = prepareCached(sql).all(...(boundValues as never[])) as T[];
        options.onAll?.(sql);
        return {
          results,
          success: true,
          meta: { rows_written: options.rowsWritten ? options.rowsWritten(sql, 0) : 0 },
        };
      }),
      first: <T>(columnName?: string) => schedule(() => {
        const row = prepareCached(sql).get(...(boundValues as never[]));
        if (!row) return null;
        if (columnName === undefined) return row as T;
        if (!Object.prototype.hasOwnProperty.call(row, columnName)) {
          throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${columnName})`);
        }
        return row[columnName] as T;
      }),
      run: () => schedule(execute),
    } as unknown as D1PreparedStatement;
    batchExecutors.set(statement, execute);
    return statement;
  };
  return {
    // D1 platform limits. Raw `sqlite` and exec() stay free for seeds and migrations.
    prepare: (sql: string) => {
      if (Buffer.byteLength(sql) > D1_MAX_SQL_BYTES) throw new Error("D1_ERROR: statement too long");
      for (const [, index] of sql.matchAll(/\?(\d{3,})/g)) {
        if (Number(index) > D1_MAX_BOUND_PARAMETERS) throw new Error(TOO_MANY_VARIABLES);
      }
      return makeStatement(sql);
    },
    batch: <T = unknown>(statements: D1PreparedStatement[]) => schedule(() => {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((statement) => {
          const execute = batchExecutors.get(statement);
          if (!execute) throw new Error("SQLite D1 batch requires statements prepared by this database");
          return execute() as D1Result<T>;
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }),
    exec: (sql: string) => schedule(() => {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    }),
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;
}
