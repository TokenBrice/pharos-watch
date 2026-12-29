import { batchExecute } from "../../lib/db";
import { throwIfAborted } from "../../lib/abort";
import type { BlacklistRow } from "../../lib/blacklist/shared";
import { buildBlacklistEventInsert } from "../../lib/blacklist/event-insert";

export async function insertBlacklistRows(
  db: D1Database,
  rows: BlacklistRow[],
  signal?: AbortSignal,
  windowWaitLimitMs?: number,
): Promise<number> {
  throwIfAborted(signal);
  if (rows.length === 0) return 0;
  const stmts = rows.map((row) => {
    const { sql, bindings } = buildBlacklistEventInsert(row);
    return db.prepare(sql).bind(...bindings);
  });
  return batchExecute(db, stmts, { signal, waitOutResourceWindow: true, windowWaitLimitMs });
}
