import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getWorkerMigrationFiles } from "../worker-migration-files.mts";
import { retentionPolicyRegistry, RETENTION_NON_APPEND_TABLES } from "@shared/lib/retention-policy";
import ts from "typescript";
import { normalizeBaselineFilePath } from "../static-guard-baseline.mjs";
import { extractSqlFromExpression, hasTopLevelSqlOr, structuralSql, type SqlSafetyViolation, type SqlSource } from "./source.ts";

// R5 single authority: derive heavy tables from shared/lib/retention-policy.ts,
// supplemented only by high-row non-append tables tracked in RETENTION_NON_APPEND_TABLES.
const HEAVY_NON_APPEND_SUPPLEMENT = [
  "stress_signals",
  "telegram_deliveries",
] as const;

export const HEAVY_D1_TABLES: ReadonlySet<string> = (() => {
  const tables = new Set<string>(
    retentionPolicyRegistry(
      { batchLimit: 1, runLimit: 1, smallBatchLimit: 1, smallRunLimit: 1 },
      { safetyScoreJournalSec: 1 },
    ).map((policy) => policy.table.toLowerCase()),
  );
  for (const table of HEAVY_NON_APPEND_SUPPLEMENT) {
    if (!Object.hasOwn(RETENTION_NON_APPEND_TABLES, table)) {
      throw new Error(`Heavy-table supplement "${table}" missing from RETENTION_NON_APPEND_TABLES`);
    }
    tables.add(table);
  }
  return tables;
})();

const INDEXED_CLOCK_COLUMNS = new Set([
  "started_at",
  "slot_started_at",
  "timestamp",
  "snapshot_date",
  "recorded_at",
  "attempted_at",
  "fetched_at",
  "updated_at",
  "hour_ts",
  "observed_at",
  "created_at",
  "bucket_start",
]);

const OVERLOAD_WRAPPER_NAMES = new Set([
  "runWithOverloadRetry",
  "batchExecute",
  "executeAtomicBatch",
  "runBoundedPrune",
  "runBoundedPruneGroup",
  "deleteCapped",
  "runRetentionPolicies",
  "readOutlastingResourceWindow",
]);

const DB_RECEIVER_NAME_PATTERN = /(?:^db$|^d1$|^database$|Db$|DB$)/;

function isTestHelperFile(relPath: string): boolean {
  const normalized = normalizeBaselineFilePath(relPath);
  return /(?:^|\/)(?:test-helpers|test-utils|__mocks__)\//.test(normalized)
    || /(?:^|\/)[^/]*\.test-support\.[cm]?[jt]sx?$/.test(normalized);
}

function isFocusedD1OverloadFile(relPath: string): boolean {
  const normalized = normalizeBaselineFilePath(relPath);
  if (isTestHelperFile(normalized)) return false;
  return (
    normalized.startsWith("worker/src/cron/mint-burn/")
    || normalized.startsWith("worker/src/cron/blacklist/")
    || normalized === "worker/src/cron/sync-blacklist.ts"
    || normalized.startsWith("worker/src/cron/yield-sync/")
    || normalized === "worker/src/lib/alchemy-logs.ts"
    || normalized === "worker/src/lib/mint-burn-pipeline/sync-state.ts"
    || normalized === "worker/src/lib/mint-burn-pipeline/persistence.ts"
  );
}

function isLoopWriteScopedFile(relPath: string): boolean {
  const normalized = normalizeBaselineFilePath(relPath);
  if (isTestHelperFile(normalized)) return false;
  return normalized.startsWith("worker/src/cron/") || normalized.startsWith("worker/src/lib/");
}

function findPrepareCallInChain(expr: ts.Expression): ts.CallExpression | null {
  let current: ts.Expression = expr;
  while (true) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)
      || ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
      continue;
    }
    if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      if (current.expression.name.text === "prepare") {
        return current;
      }
      current = current.expression.expression;
      continue;
    }
    return null;
  }
}

function isDbBatchReceiver(expr: ts.Expression): boolean {
  let current: ts.Expression = expr;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)
    || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  if (ts.isIdentifier(current)) {
    return DB_RECEIVER_NAME_PATTERN.test(current.text);
  }
  if (ts.isPropertyAccessExpression(current)) {
    return DB_RECEIVER_NAME_PATTERN.test(current.name.text);
  }
  return false;
}

function isInsideOverloadWrapper(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isCallExpression(current)) {
      const callee = current.expression;
      if (ts.isIdentifier(callee) && OVERLOAD_WRAPPER_NAMES.has(callee.text)) {
        return true;
      }
      if (ts.isPropertyAccessExpression(callee) && OVERLOAD_WRAPPER_NAMES.has(callee.name.text)) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}

function isInsideSameFunctionLoop(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isFunctionLike(current)) return false;
    if (
      ts.isForStatement(current)
      || ts.isForOfStatement(current)
      || ts.isForInStatement(current)
      || ts.isWhileStatement(current)
      || ts.isDoStatement(current)
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function indexedDeleteColumns(): { full: Map<string, Set<string>>; notNullEq: Map<string, Set<string>> } {
  const dir = new URL("../../../worker/migrations/", import.meta.url);
  const db = new DatabaseSync(":memory:");
  try {
    for (const file of getWorkerMigrationFiles(fileURLToPath(dir))) db.exec(readFileSync(new URL(file, dir), "utf8"));
    const full = new Map<string, Set<string>>();
    const notNullEq = new Map<string, Set<string>>();
    const primary = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk");
    const indexes = db.prepare("SELECT name, partial FROM pragma_index_list(?)");
    const columns = db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno");
    const indexSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?");
    for (const table of HEAVY_D1_TABLES) {
      const fullCols = new Set<string>();
      const eqCols = new Set<string>();
      const [firstPk] = primary.all(table);
      if (typeof firstPk?.name === "string") fullCols.add(firstPk.name.toLowerCase());
      for (const idx of indexes.all(table)) {
        const [firstCol] = columns.all(idx.name);
        if (typeof firstCol?.name !== "string") continue;
        const col = firstCol.name.toLowerCase();
        if (idx.partial === 0) {
          fullCols.add(col);
        } else {
          const def = indexSql.get(idx.name);
          const sql = typeof def?.sql === "string" ? def.sql : "";
          const whereMatch = /\bWHERE\s+([\s\S]+)$/i.exec(sql);
          if (whereMatch && new RegExp(`^\\(?\\s*${col}\\s+IS\\s+NOT\\s+NULL\\s*\\)?\\s*;?$`, "i").test(whereMatch[1]!.trim())) {
            eqCols.add(col);
          }
        }
      }
      full.set(table, fullCols);
      notNullEq.set(table, eqCols);
    }
    return { full, notNullEq };
  } finally {
    db.close();
  }
}

let deleteIndexes: ReturnType<typeof indexedDeleteColumns> | undefined;
const SELECT_STAR_PK_COLUMNS = new Set(["id", "event_id", "update_id", "snapshot_token", "key"]);

function extractWhereClause(sql: string): string | null {
  const whereMatch = /\bWHERE\b/i.exec(sql);
  if (!whereMatch) return null;
  const rest = sql.slice(whereMatch.index + whereMatch[0].length);
  const tailMatch = /\b(?:GROUP\s+BY|ORDER\s+BY|LIMIT|HAVING)\b/i.exec(rest);
  return tailMatch ? rest.slice(0, tailMatch.index) : rest;
}

export function checkSqlQueryRules(
  node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression,
  sql: string,
  source: SqlSource,
  violations: SqlSafetyViolation[],
): void {
  const { sourceFile, relativePath, root, lines } = source;
  const s = structuralSql(sql);
  if (!/\b(?:SELECT|DELETE|UPDATE|INSERT)\b/i.test(s)) return;
  const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const lineText = lines[line - 1]?.trim() ?? "";

  // G3-c: D1 5-term compound SELECT limit (SQLITE_MAX_COMPOUND_SELECT = 5 => >= 5 operators = >= 6 terms)
  if (/\bSELECT\b/i.test(s)) {
    const compoundOps = s.match(/\b(?:UNION|INTERSECT|EXCEPT)\b/gi);
    if (compoundOps && compoundOps.length >= 5) {
      violations.push({
        file: relativePath,
        line,
        text: `${lineText} (compound SELECT has ${compoundOps.length + 1} terms; Cloudflare D1 limit is 5)`,
        root,
        rule: "sql-compound-select-limit",
      });
    }
  }

  // G3-d: Heavy-table scans, unbounded deletes, unindexed clock COALESCE, and cache prefix LIKE
  if (isTestHelperFile(relativePath)) {
    return;
  }

  const emittedScanReasons = new Set<string>();
  const pushScan = (reason: string): void => {
    if (emittedScanReasons.has(reason)) return;
    emittedScanReasons.add(reason);
    violations.push({
      file: relativePath,
      line,
      text: `${lineText} (${reason})`,
      root,
      rule: "d1-heavy-table-scan",
      snippet: `${reason} ${node.getText(sourceFile)}`,
    });
  };

  // G3-d(1): Unbounded DELETE on heavy table
  for (const match of s.matchAll(/\bDELETE\s+FROM\s+([a-z_][a-z0-9_]*)\b/gi)) {
    const table = match[1]!.toLowerCase();
    if (!HEAVY_D1_TABLES.has(table)) continue;
    if (/\bLIMIT\b/i.test(s)) continue;
    const afterTable = s.slice(match.index + match[0].length);
    const deleteWhere = extractWhereClause(afterTable);
    deleteIndexes ??= indexedDeleteColumns();
    const normalizedWhere = deleteWhere?.trim().replace(/;\s*$/, "") ?? "";
    const firstPredicate = /^([a-z_]\w*)\s*(?:([=<>])\s*\?\d*|IN\s*\(SELECT value FROM json_each\(\?\)\))(?=\s+AND\b|\s*$)/i.exec(normalizedWhere);
    const predCol = firstPredicate?.[1]?.toLowerCase();
    const isEquality = firstPredicate?.[2] === "=";
    const indexed = predCol !== undefined
      && (deleteIndexes.full.get(table)?.has(predCol) || (isEquality && deleteIndexes.notNullEq.get(table)?.has(predCol)));
    if (!firstPredicate || hasTopLevelSqlOr(afterTable) || !indexed) {
      pushScan(`unbounded DELETE on heavy table ${table}`);
    }
  }

  // G3-d(2): Unbounded SELECT * on heavy table
  for (const match of s.matchAll(/\bSELECT\s+([a-z0-9_.*]+)\s+FROM\s+([a-z_][a-z0-9_]*)\b/gi)) {
    const projection = match[1]!;
    if (projection !== "*" && !projection.endsWith(".*")) continue;
    const table = match[2]!.toLowerCase();
    if (!HEAVY_D1_TABLES.has(table)) continue;
    if (/\bLIMIT\b/i.test(s)) continue;
    const selectWhere = extractWhereClause(s);
    if (selectWhere !== null) {
      const leadPred = /^\s*([a-z0-9_.]+)\s*(?:=|IN\s*\()/i.exec(selectWhere);
      if (leadPred && SELECT_STAR_PK_COLUMNS.has(leadPred[1]!.split(".").pop()!.toLowerCase())) continue;
    }
    pushScan(`unbounded SELECT * on heavy table ${table}`);
  }

  // G3-d(3): Unindexed WHERE COALESCE(clockCol, ...) range/equality on heavy table
  const heavyTablesInQuery: string[] = [];
  for (const match of s.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_]*)\b/gi)) {
    const table = match[1]!.toLowerCase();
    if (HEAVY_D1_TABLES.has(table)) heavyTablesInQuery.push(table);
  }
  if (heavyTablesInQuery.length > 0 && /\bWHERE\b/i.test(s) && /\bCOALESCE\s*\(/i.test(s)) {
    const whereClause = extractWhereClause(s) ?? "";
    const strippedCoalesceWhere = whereClause.replace(/\bCOALESCE\s*\([^()]*\)/gi, " ");
    const rawBoundCols = new Set(
      [...strippedCoalesceWhere.matchAll(/([a-z_][a-z0-9_.]*)\s*(?:>=|>|<=|<|BETWEEN\b)/gi)]
        .map((bound) => bound[1]!.split(".").pop()!.toLowerCase()),
    );
    for (const coalesceMatch of whereClause.matchAll(/\bCOALESCE\s*\(([^()]+)\)\s*(?:>=|>|<=|<|=|BETWEEN\b)/gi)) {
      const argIdentifiers = [...coalesceMatch[1]!.matchAll(/[a-z_][a-z0-9_.]*/gi)]
        .map((arg) => arg[0].split(".").pop()!.toLowerCase())
        .filter((col) => INDEXED_CLOCK_COLUMNS.has(col));
      if (argIdentifiers.length === 0) continue;
      if (!argIdentifiers.some((col) => rawBoundCols.has(col))) {
        pushScan(`unindexed WHERE COALESCE(${argIdentifiers.join(", ")}) on heavy table ${heavyTablesInQuery[0]}`);
      }
    }
  }

  // G3-d(4): cache prefix LIKE defeats PK index seek
  if (/\bFROM\s+cache\b/i.test(s)) {
    const cacheWhere = extractWhereClause(s);
    if (cacheWhere && [...cacheWhere.matchAll(/([a-z_][a-z0-9_.]*)\s+LIKE\b/gi)]
      .some((m) => m[1]!.split(".").pop()!.toLowerCase() === "key")) {
      pushScan("cache WHERE key LIKE defeats PK index seek; use key >= ? AND key < ? or GLOB");
    }
  }
}

export function createD1ExecutionCheck(source: SqlSource, violations: SqlSafetyViolation[]) {
  const { sourceFile, relativePath, root, lines } = source;
  const checkOverload = isFocusedD1OverloadFile(relativePath);
  const checkLoopWrite = isLoopWriteScopedFile(relativePath);
  const preparedVarsByScope = new WeakMap<ts.Node, Map<string, string | null>>();

  function enclosingFunctionScope(node: ts.Node): ts.Node {
    let current: ts.Node | undefined = node.parent;
    while (current) {
      if (ts.isFunctionLike(current) || ts.isSourceFile(current)) return current;
      current = current.parent;
    }
    return sourceFile;
  }

  function recordPreparedVar(scope: ts.Node, name: string, sql: string | null): void {
    let map = preparedVarsByScope.get(scope);
    if (!map) {
      map = new Map();
      preparedVarsByScope.set(scope, map);
    }
    map.set(name, sql);
  }

  function lookupPreparedVar(node: ts.Node, name: string): { found: boolean; sql: string | null } {
    let current: ts.Node | undefined = node;
    while (current) {
      if (ts.isFunctionLike(current) || ts.isSourceFile(current)) {
        const map = preparedVarsByScope.get(current);
        if (map?.has(name)) {
          return { found: true, sql: map.get(name) ?? null };
        }
      }
      current = current.parent;
    }
    return { found: false, sql: null };
  }

  return (node: ts.Node): void => {
    if ((checkOverload || checkLoopWrite) && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const prepareCall = findPrepareCallInChain(node.initializer);
      if (prepareCall) {
        const sqlArg = prepareCall.arguments[0];
        const sql = sqlArg ? extractSqlFromExpression(sqlArg) : null;
        recordPreparedVar(enclosingFunctionScope(node), node.name.text, sql);
      }
    }

    if ((checkOverload || checkLoopWrite) && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression;
      const isStmtMethod = method === "first" || method === "all" || method === "raw" || method === "run";
      const isBatchCall = method === "batch" && isDbBatchReceiver(receiver);

      let prepareCall: ts.CallExpression | null = null;
      let preparedVarSql: string | null = null;
      let isPreparedVar = false;

      if (isStmtMethod) {
        prepareCall = findPrepareCallInChain(receiver);
        if (!prepareCall) {
          let baseExpr: ts.Expression = receiver;
          if (ts.isCallExpression(baseExpr) && ts.isPropertyAccessExpression(baseExpr.expression)
            && baseExpr.expression.name.text === "bind") {
            baseExpr = baseExpr.expression.expression;
          }
          if (ts.isIdentifier(baseExpr)) {
            const lookup = lookupPreparedVar(node, baseExpr.text);
            if (lookup.found) {
              isPreparedVar = true;
              preparedVarSql = lookup.sql;
            }
          }
        }
      }

      const isD1Exec = (isStmtMethod && (prepareCall !== null || isPreparedVar)) || isBatchCall;
      if (checkOverload && isD1Exec) {
        if (!isInsideOverloadWrapper(node)) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push({
            file: relativePath,
            line,
            text: `${lines[line - 1]?.trim() ?? ""} (unguarded D1 .${method}() in high-overload lane)`,
            root,
            rule: "d1-overload-unguarded",
          });
        }
      }

      if (checkLoopWrite && isStmtMethod && (prepareCall !== null || isPreparedVar) && isInsideSameFunctionLoop(node)) {
        const sql = prepareCall
          ? (prepareCall.arguments[0] ? extractSqlFromExpression(prepareCall.arguments[0]) : null)
          : preparedVarSql;
        const structure = sql && structuralSql(sql);
        if (structure && /\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(structure)
          && !/\bLIMIT\b/i.test(structure)) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push({
            file: relativePath,
            line,
            text: `${lines[line - 1]?.trim() ?? ""} (unbatched D1 write .${method}() inside loop)`,
            root,
            rule: "d1-unbatched-loop-write",
            snippet: node.getText(sourceFile),
          });
        }
      }
    }
  };
}
