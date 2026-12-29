import { describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import * as sqlSource from "../lib/sql-safety/source.ts";

import {
  DEFAULT_SQL_SAFETY_ROOTS,
  findInsertArityMismatches,
  scanSqlInterpolationSafety,
  scanSqlSafetySource,
  sqlArityMismatches,
} from "../ci/check-sql-interpolation-safety.ts";

import { parseD1WriteFencingRules, runD1WriteFencingCli, scanD1WriteFencing, scanD1WriteFencingSource } from "../ci/check-d1-write-fencing.ts";
import {
  applyFailOpenBaselineToFindings, applyGuardBaselineToViolations, compareBaselineRatchet, failOpenSiteFingerprint, guardSiteFingerprint, loadStaticGuardBaselines,
  STATIC_GUARD_IDS, STATIC_GUARD_BASELINE_PATH, validateStaticGuardBaselineDocument, verifyStaticGuardBaselineRatchet,
} from "../lib/static-guard-baseline.mjs";
import { withTempRepo } from "./helpers/test-state";
const FIXTURE_ROOT = new URL("./fixtures/sql-safety/", import.meta.url);

describe("DEFAULT_SQL_SAFETY_ROOTS", () => {
  it("covers worker runtime, worker scripts, root scripts, Pages Functions, and shared libraries", () => {
    expect(DEFAULT_SQL_SAFETY_ROOTS).toEqual(["worker/src", "worker/scripts", "scripts", "functions", "shared/lib"]);
  });
});

describe("INSERT arity", () => {
  it("ignores quoted punctuation while counting a tuple", () => {
    expect(sqlArityMismatches("INSERT INTO t(a) VALUES ('x,y'), ('it''s ) fine')")).toEqual([]);
  });

  it("checks later tuples while ignoring SQL comments and nested expressions", () => {
    expect(sqlArityMismatches("INSERT INTO t(a) VALUES (coalesce(1, 2)), /* , ) */ (2,3)"))
      .toEqual([{ columns: 1, values: 2 }]);
  });

  it("ignores TypeScript comments but checks executable literals", () => {
    expect(findInsertArityMismatches(
      '// INSERT INTO t(a) VALUES (1,2)\nconst sql = `INSERT INTO t(a) VALUES (1), (2,3)`;',
      "fixture.ts",
    )).toEqual([{ line: 2, columns: 1, values: 2 }]);
  });

  it("routes static INSERT arity mismatches through the scan report", () => {
    withTempRepo("pharos-sql-safety", {
      "worker/src/insert.ts": "const good = `INSERT INTO t(a, b) VALUES (1, 2)`;\nconst bad = `INSERT INTO t(a) VALUES (1, 2)`;",
    }, (cwd) => {
      expect(scanSqlInterpolationSafety(["worker/src"], cwd).violations).toEqual([
        expect.objectContaining({ file: "worker/src/insert.ts", line: 2, rule: "insert-arity" }),
      ]);
    });
  });
});

describe("scanSqlInterpolationSafety", () => {
  function queryViolations(source: string) {
    return withTempRepo("pharos-sql-safety", { "worker/src/query.ts": source }, (cwd) =>
      scanSqlInterpolationSafety(["worker/src"], cwd).violations);
  }

  it.each([
    "if (!allowedKinds.has(kind)) throw new Error('bad kind');\nreturn `SELECT id FROM records WHERE id = '${requestValue}'`;",
    "const query = `SELECT id FROM records WHERE id = '${requestValue}'`;\nif (!allowedKinds.has(kind)) throw new Error('bad kind');\nreturn query;",
    "throw new Error('unrelated');\nreturn `SELECT id FROM records WHERE id = '${requestValue}'`;",
    "const query = `SELECT id FROM records WHERE id = '${requestValue}'`;\nthrow new Error('unrelated');",
    "if (!allowedValues.has(requestValue)) { console.log('bad value'); }\nreturn `SELECT id FROM records WHERE id = '${requestValue}'`;",
    "if (!allowedValues.has(requestValue)) throw new Error('bad value');\nrequestValue = replacement;\nreturn `SELECT id FROM records WHERE id = '${requestValue}'`;",
    "if (!allowedValues.has(requestValue)) throw new Error('bad value');\nconst callback = (requestValue) => `SELECT id FROM records WHERE id = '${requestValue}'`;",
  ])("does not exempt SQL because of unrelated or non-guarding validation: %s", (body) => {
    expect(queryViolations(`function query(requestValue, kind) {\n${body}\n}`)).toHaveLength(1);
  });

  it.each([
    "db.prepare(`/* route */ SELECT * FROM -- source\n ${table}`)",
    "db.prepare(`SELECT ${flag ? `a` : b} FROM records WHERE id = /* value */ ${id}`)",
  ])("checks SQL across comments and nested templates: %s", (src) => {
    expect(queryViolations(src)).toHaveLength(1);
  });

  it("accepts a directly guarded value interpolation", () => {
    expect(queryViolations([
      "function query(requestValue) {",
      "  if (!allowedValues.has(requestValue)) throw new Error('bad value');",
      "  return `SELECT id FROM records WHERE id = '${requestValue}'`;",
      "}",
    ].join("\n"))).toEqual([]);
  });

  it.each([
    "// SAFETY: 1234567   \nconst q = `SELECT * FROM ${table}`;",
    "// SAFETY:   \nconst q = db.prepare(`UPDATE ${table} SET a=?`).first();",
    "// SAFETY:\nconst q = db.prepare(`SELECT * FROM ${table}`).raw();",
    "// SAFETY: fixed table only.\nconst safe = `SELECT * FROM ${fixedTable}`;\nconst unsafe = `SELECT * FROM ${requestTable}`;",
    "const unsafe = `SELECT * FROM ${requestTable}`;\n// SAFETY: fixed table only.\nconst safe = `SELECT * FROM ${fixedTable}`;",
    "const note = '// SAFETY: not a review comment';\nconst unsafe = `SELECT * FROM ${requestTable}`;",
    "// SAFETY: reviews the outer statement, not a statement inside the callback.\nconst query = () => { return `SELECT * FROM ${requestTable}`; };",
    "const queries = {\n// SAFETY: fixed table only.\nsafe: `SELECT * FROM ${fixedTable}`,\nunsafe: `SELECT * FROM ${requestTable}`,\n};",
  ])("rejects empty or unrelated SAFETY reviews: %s", (source) => {
    expect(queryViolations(source)).toHaveLength(1);
  });

  it.each([
    "// SAFETY: fixed table only.\nconst query = `SELECT * FROM ${fixedTable}`;",
    "const query = (\n// SAFETY: fixed table only.\n`SELECT * FROM ${fixedTable}`);",
    "const queries = {\n// SAFETY: fixed table only.\nsafe: { sql: `SELECT * FROM ${fixedTable}` },\n};",
    "// SAFETY: fixed table in this concise callback.\nconst query = () => `SELECT * FROM ${fixedTable}`;",
    "const query = db\n// SAFETY: fixed table only.\n.prepare(`SELECT * FROM ${fixedTable}`);",
  ])("accepts a review attached to the SQL template or its own statement: %s", (source) => {
    expect(queryViolations(source)).toEqual([]);
  });

  it("accepts safe fixtures and flags unsafe worker and root script interpolation", () => {
    const report = scanSqlInterpolationSafety([fileURLToPath(FIXTURE_ROOT)], process.cwd());

    expect(report.scannedFiles).toHaveLength(6);
    expect(report.violations).toHaveLength(3);
    expect(report.violations.map((violation) => violation.file)).toEqual([
      "scripts/__tests__/fixtures/sql-safety/scripts/unsafe-root-script.ts",
      "scripts/__tests__/fixtures/sql-safety/worker/scripts/unsafe-worker-scripts.ts",
      "scripts/__tests__/fixtures/sql-safety/worker/src/unsafe-worker-src.ts",
    ]);
    expect(report.violations.map((violation) => violation.line)).toEqual([2, 2, 2]);
    expect(report.violations.map((violation) => violation.text)).toEqual([
      "return `SELECT id FROM depeg_events WHERE peg_type = '${pegType}'`;",
      "return `DELETE FROM ${tableName} WHERE archived = 0`;",
      "return `SELECT * FROM ${tableName} WHERE deleted_at IS NULL`;",
    ]);
  });

  it.each(["WHERE id !=", "WHERE id <>", "WHERE id <", "WHERE id >", "WHERE id LIKE", "WHERE id IN (",
    "ORDER BY", "LIMIT", "WHERE id BETWEEN", "VALUES ("])("requires a review for %s interpolation", (clause) => {
    const sql = 'const q = `SELECT id FROM sample ' + clause + ' ${value}`;';
    const scan = (source: string) => scanSqlSafetySource("worker/src/api/f.ts", source, { orPredicateNames: new Set() });
    expect(scan(sql).map((v) => v.rule)).toEqual(["interpolation"]);
    expect(scan("// SAFETY: reviewed query fixture\n" + sql)).toEqual([]);
  });

  it.each([
    ["a", "worker/src/cron/mint-burn/f.ts", 'await db.prepare("SELECT 1").all(); await runWithOverloadRetry(() => db.prepare("SELECT 1").all());', ["d1-overload-unguarded"]],
    ["b/c/d", "worker/src/api/f.ts", 'const SQL="a=1 OR b=2",p=`SELECT id FROM t WHERE ${SQL} AND c=3`,ok=`SELECT id FROM t WHERE (${SQL}) AND c=3`,u="SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6",a="DELETE FROM cron_runs WHERE started_at<?",b="SELECT * FROM depeg_events WHERE s=1",c="SELECT j FROM cron_runs WHERE COALESCE(slot_started_at,started_at)>=?",d="SELECT key FROM cache WHERE key LIKE \'p:%\'",ok1="SELECT j FROM cron_runs WHERE started_at>=? AND COALESCE(slot_started_at,started_at)>=?";', ["sql-unparenthesized-or", "sql-compound-select-limit", ...Array(3).fill("d1-heavy-table-scan")]],
    ["raw", "worker/src/cron/mint-burn/f.ts", 'while(x) db.prepare("REPLACE INTO t VALUES (?)").bind(x).raw();', ["d1-overload-unguarded", "d1-unbatched-loop-write"]],
    ["e", "worker/src/lib/f.ts", 'for (const x of xs) await db.prepare("INSERT INTO t(a) VALUES (?)").bind(x).run(); while (true) await db.prepare("DELETE FROM t WHERE rowid IN (SELECT rowid FROM t LIMIT ?)").bind(10).run();', ["d1-unbatched-loop-write"]],
  ] as const)("G3 %s", (_n, file, src, expected) => {
    expect(scanSqlSafetySource(file, src, { orPredicateNames: new Set() }).map((v) => v.rule)).toEqual(expected);
  });

  it.each(["first", "all", "raw"])("checks loop writes via %s", (method) => {
    const src = `const q=db.prepare("UPDATE t SET a=? RETURNING a");
      for(const x of xs) { q.bind(x).${method}(); db.prepare("SELECT 'DELETE'").${method}(); }`;
    expect(scanSqlSafetySource("worker/src/lib/f.ts", src, { orPredicateNames: new Set() }))
      .toMatchObject([{ rule: "d1-unbatched-loop-write", text: expect.stringContaining(`.${method}()`) }]);
  });

  it("enforces upper-bound baseline without failing when debt shrinks", () => {
    const b = '{"schemaVersion":1,"guards":{"g1-fail-open-reads":{},"eslint-hard-rules":{},"g5-d1-write-fencing":{},"g3-sql-d1-safety":{"worker/src/a.ts":{"d1-heavy-table-scan":1}}}}';
    for (const [pred, exp] of [["LIKE 'x:%'", []], ["GLOB 'x:*'", []]] as const) {
      withTempRepo("sql-b", { ".ci/static-guard-baselines.json": b, "worker/src/a.ts": `const q = "SELECT key FROM cache WHERE key ${pred}";` }, (cwd) => {
        expect(scanSqlInterpolationSafety(["worker/src"], cwd, { checkRatchet: false }).violations.map((v) => v.rule)).toEqual(exp);
      });
    }
  });
});

describe("static guard site ratchet", () => {
  const guard = "g3-sql-d1-safety";
  const site = { file: "a.ts", rule: "scan", line: 1, text: "alpha" };
  const entry = (fingerprints: string[]) => ({ count: fingerprints.length, reason: "legacy scan", fingerprints });
  const doc = (fingerprints: string[]) => ({
    schemaVersion: 2 as const, guards: { [guard]: { "a.ts": { scan: entry(fingerprints) } } },
  });

  it("matches a multiset, including reordered duplicates, and rejects replacement or downgrade", () => {
    const other = { ...site, text: "beta" };
    const [a, b] = [site, other].map(guardSiteFingerprint);
    const base = doc([a, a, b]);
    const baseline = base.guards[guard];
    expect(compareBaselineRatchet(base, doc([b, a]))).toEqual([]);
    expect(compareBaselineRatchet(base, doc([b, b]))).toHaveLength(1);
    expect(compareBaselineRatchet(base, { schemaVersion: 2, guards: { [guard]: { "a.ts": { scan: 3 } } } })).toHaveLength(1);
    expect(applyGuardBaselineToViolations(guard, [other, site, other], { baseline }).violations).toEqual([other]);
    expect(applyGuardBaselineToViolations(guard, [other, site], { baseline }).violations).toEqual([]);
    expect(applyGuardBaselineToViolations(guard, [site, site, site, other], { baseline }).violations).toEqual([site]);
  });

  it("allows removing fixed G1 sites while still rejecting replaced fail-open sites", () => {
    const rule = "catchFailOpenReturn";
    const src = ["try { read(); } catch {", "  return [];", "}"];
    const replaced = ["try { other(); } catch {", "  return [];", "}"];
    const guards = Object.fromEntries(STATIC_GUARD_IDS.map((id) => [id, {}]));
    guards["g1-fail-open-reads"] = { "a.ts": { [rule]: entry([failOpenSiteFingerprint(rule, src, 1)]) } };
    withTempRepo("g1", {
      "a.ts": "export const clean = 1;\n", [STATIC_GUARD_BASELINE_PATH]: JSON.stringify({ schemaVersion: 2, guards }),
    }, (cwd) => {
      // Fixing the site without pruning the baseline must not fail the ratchet.
      expect(verifyStaticGuardBaselineRatchet({ cwd, baseRef: "" })).toEqual([]);
      // Existing baselined site matches (even when shifted down a line); a replaced site is flagged.
      expect(applyFailOpenBaselineToFindings("a.ts", rule, [{ line: 3 }], ["", ...src], { cwd })).toEqual([]);
      expect(applyFailOpenBaselineToFindings("a.ts", rule, [{ line: 2 }], replaced, { cwd })).toEqual([{ line: 2 }]);
    });
  });

  it("tolerates retired guard keys on PR_BASE_SHA while rejecting unknown keys and bad fingerprints in head", () => {
    const guards = Object.fromEntries(STATIC_GUARD_IDS.map((id) => [id, {}]));
    const current = { schemaVersion: 3 as const, guards };
    const baseWithRetired = { schemaVersion: 3 as const, guards: { ...guards, "inline-escape-comments": { "shared/a.ts": { safety: entry(["abc"]) } } } };
    const result = withTempRepo("retired-base", {
      "a.ts": "",
      [STATIC_GUARD_BASELINE_PATH]: JSON.stringify(current),
    }, (cwd) => {
      const document = loadStaticGuardBaselines(cwd);
      expect(Object.keys(document.guards)).toEqual(STATIC_GUARD_IDS);
      return verifyStaticGuardBaselineRatchet({
        cwd,
        baseRef: "deadbeef",
        execGit: (args) => (args[0] === "show" ? JSON.stringify(baseWithRetired) : ""),
      });
    });
    expect(result).toEqual([]);
    expect(() => validateStaticGuardBaselineDocument(baseWithRetired)).toThrow(/unknown guard key/);
    const withEntry = { schemaVersion: 3, guards: { ...guards, [guard]: { "a.ts": { scan: entry(["f1"]) } } } };
    expect(() => validateStaticGuardBaselineDocument(JSON.parse(JSON.stringify(withEntry).replace('"count":1', '"count":2')))).toThrow(/fingerprints/);
  });

  it("seeds new guard sections once and consumes one allowance per raw batch", () => {
    const file = "worker/src/a.ts";
    const rule = "raw-multi-write-batch";
    const raw = "await db.batch(statements);";
    const { fingerprint } = scanD1WriteFencingSource(raw, file).sites[0];
    const old = { schemaVersion: 3 as const, guards: { "g1-fail-open-reads": {}, [guard]: {} } };
    const guards = { ...old.guards, "eslint-hard-rules": {}, "g5-d1-write-fencing": { [file]: { [rule]: entry([fingerprint]) } } };
    const current = { ...old, guards };
    expect(compareBaselineRatchet(old, current)).toEqual([]);
    expect(compareBaselineRatchet(current, { ...old, guards: {
      ...guards, "g5-d1-write-fencing": { [file]: { [rule]: entry(["other"]) } },
    } })).toHaveLength(1);
    for (const [source, code] of [[raw, 0], [raw + raw, 1], ["await db.batch(other);", 1]] as const) {
      withTempRepo("batch", { [file]: source, [STATIC_GUARD_BASELINE_PATH]: JSON.stringify(current) }, cwd => {
        expect(runD1WriteFencingCli([`--rule=${rule}`], { cwd, roots: ["worker/src"], stdout: { write: () => true } })).toBe(code);
      });
    }
  });

  it("rejects unfetched base commits and allows one-time v2->v3 interpolation seeding only", () => {
    const guards = Object.fromEntries(STATIC_GUARD_IDS.map((id) => [id, {}]));
    const v2 = { schemaVersion: 2 as const, guards };
    const v3Seeded = { schemaVersion: 3 as const, guards: { ...guards, [guard]: { "a.ts": { interpolation: entry(["f1"]) } } } };
    const v3Grown = { schemaVersion: 3 as const, guards: { ...guards, [guard]: { "a.ts": { interpolation: entry(["f1", "f2"]) } } } };
    expect(compareBaselineRatchet(v2, v3Seeded)).toEqual([]);
    expect(compareBaselineRatchet(v3Seeded, v3Grown)).toHaveLength(1);
    const missingBase = withTempRepo("shallow", { "a.ts": "", [STATIC_GUARD_BASELINE_PATH]: JSON.stringify(v3Seeded) }, (cwd) =>
      verifyStaticGuardBaselineRatchet({
        cwd,
        baseRef: "deadbeef",
        execGit: () => { throw new Error("fatal: Not a valid object name"); },
      }));
    expect(missingBase).toEqual([expect.stringContaining("not available locally")]);
  });

  it("admits safe buildInClause placeholders and IS NOT NULL partial delete indexes while rejecting unsafe IN interpolation", () => {
    const safe = `import { buildInClause } from "./lib/d1-primitives"; const c = buildInClause(ids); const q = \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; const d = "DELETE FROM telegram_change_log WHERE chat_id = ?";`;
    const unsafe = "const q = `SELECT 1 FROM t WHERE id IN (${rawIds})`;";
    expect(scanSqlSafetySource("worker/src/a.ts", safe)).toEqual([]);
    expect(scanSqlSafetySource("worker/src/a.ts", unsafe).map((v) => v.rule)).toEqual(["interpolation"]);
  });

  it("rejects dynamic join separators, custom map receivers, aliased/mutated helpers, and clause-extent interpolations", () => {
    const cases = [
      // Major 1: dynamic or non-comma join separators and non-array custom .map() receivers
      `function f(ids: string[], sep: string) { const p = ids.map(() => "?").join(sep); return \`SELECT 1 FROM t WHERE id IN (\${p})\`; }`,
      `function f(n: number, sep: string) { return \`INSERT INTO t(a,b) VALUES (\${Array(n).fill("?").join(sep)})\`; }`,
      `function f(ids: string[]) { return \`SELECT 1 FROM t WHERE id IN (\${ids.map(() => "?").join(" OR ")})\`; }`,
      `function f(Array: any, n: number) { return \`INSERT INTO t(a) VALUES (\${Array(n).fill("?").join(",")})\`; }`,
      `const fake = { map: () => ["1 OR 1=1"] }; function f() { return \`SELECT 1 FROM t WHERE id IN (\${fake.map(() => "?").join(",")})\`; }`,
      `const [elem] = [{ map: () => ["1 OR 1=1"] }]; function f() { return \`SELECT 1 FROM t WHERE id IN (\${elem.map(() => "?").join(",")})\`; }`,
      `function f([elem]: [{ map: () => string[] }]) { return \`SELECT 1 FROM t WHERE id IN (\${elem.map(() => "?").join(",")})\`; }`,
      `import { chunkArray } from "./lib/db"; function f(xs: { map: () => string[] }[]) { for (const [elem] of chunkArray(xs, 1)) { return \`SELECT 1 FROM t WHERE id IN (\${elem.map(() => "?").join(",")})\`; } }`,
      `import { chunkArray } from "./lib/db"; function f(xs: { map: () => string[] }[]) { return chunkArray(xs, 1).map(([elem]) => \`SELECT 1 FROM t WHERE id IN (\${elem.map(() => "?").join(",")})\`); }`,
      `function f(fake: { map: (fn: () => string) => string[] }) { return \`SELECT 1 FROM t WHERE id IN (\${fake.map(() => "?").join(",")})\`; }`,
      // Major 2: shadowed literal const, aliased/foreign/unimported helper, or shadowed callback parameter
      `const dir = "ASC"; function f(dir: string) { return \`SELECT id FROM t ORDER BY \${dir}\`; }`,
      `const dir = "ASC"; function f({ dir }: { dir: string }) { return \`SELECT id FROM t ORDER BY \${dir}\`; }`,
      `import { evil as buildInClause } from "./lib/d1-primitives"; function f(x: string[]) { const c = buildInClause(x); return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { buildInClause } from "./lib/other"; function f(x: string[]) { const c = buildInClause(x); return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `const buildInClause = (x: string) => ({ sql: x }); function f(x: string) { const c = buildInClause(x); return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `function f(x: string[]) { const c = buildInClause(x); return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { runChunkedInFilter } from "./lib/other"; function f(ids: string[]) { return runChunkedInFilter(ids, (sql: string) => \`SELECT 1 FROM t WHERE id IN (\${sql})\`, async () => {}); }`,
      `import { runChunkedInFilter } from "./lib/db"; function f(ids: string[], inner: string) { return runChunkedInFilter(ids, (sql: string) => { const g = (sql: string) => \`SELECT 1 FROM t WHERE id IN (\${sql})\`; return g(inner); }, async () => {}); }`,
      // Major 3 & 4: dot/computed/destructuring/Object.assign property mutation and chunk callback param reassignment
      `import { buildInClause } from "./lib/d1-primitives"; function f(ids: string[]) { const c = buildInClause(ids); c.sql = "1 OR 1=1"; return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { buildInClause } from "./lib/d1-primitives"; function f(ids: string[]) { const c = buildInClause(ids); c["sql"] = "1 OR 1=1"; return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { buildInClause } from "./lib/d1-primitives"; function f(ids: string[]) { const c = buildInClause(ids); [c.sql] = ["1 OR 1=1"]; return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { buildInClause } from "./lib/d1-primitives"; function f(ids: string[]) { const c = buildInClause(ids); [(c).sql] = ["1 OR 1=1"]; return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { buildInClause } from "./lib/d1-primitives"; function f(ids: string[]) { const c = buildInClause(ids); ({ x: (c)["sql"] } = { x: "1 OR 1=1" }); return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { buildInClause } from "./lib/d1-primitives"; function f(ids: string[]) { const c = buildInClause(ids); ({ x: c["sql"] } = { x: "1 OR 1=1" }); return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { buildInClause } from "./lib/d1-primitives"; function f(ids: string[], k: string) { const c = buildInClause(ids); c[k] = "1 OR 1=1"; return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { buildInClause } from "./lib/d1-primitives"; function f(ids: string[]) { const c = buildInClause(ids); Object.assign(c, { sql: "1 OR 1=1" }); return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { runChunkedInFilter } from "./lib/db"; function f(ids: string[], evil: string) { return runChunkedInFilter(ids, (sql: string) => { sql = evil; return \`SELECT 1 FROM t WHERE id IN (\${sql})\`; }, async () => {}); }`,
      // Major 5: quoted comment delimiters, later VALUES/IN, grouped/parenthesized BETWEEN bounds, later ORDER BY directions, LIMIT/OFFSET
      `function f(x: string) { return \`INSERT INTO t(a, b) VALUES (?, \${x})\`; }`,
      `function f(x: string) { return \`INSERT INTO t(a, b) VALUES (?, '\${x}')\`; }`,
      `function f(x: string) { return \`INSERT INTO t(a, b) VALUES ('/*', \${x})\`; }`,
      `function f(x: string) { return \`INSERT INTO t(a, b) VALUES ('--x', \${x})\`; }`,
      `function f(x: string) { return \`INSERT INTO t(a) VALUES (?), (\${x})\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t WHERE id IN (?, \${x})\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t WHERE id IN ('a', '\${x}')\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t WHERE created_at BETWEEN ? AND \${x}\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t WHERE created_at BETWEEN ? AND (\${x})\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t WHERE (created_at BETWEEN ? AND \${x})\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t WHERE (created_at BETWEEN ? AND (\${x}))\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t WHERE created_at BETWEEN 'a' AND '\${x}'\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t ORDER BY id ASC, \${x}\`; }`,
      `function f(dir: string) { return \`SELECT 1 FROM t ORDER BY id ASC, name \${dir}\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t LIMIT ?, \${x}\`; }`,
      `function f(x: string) { return \`SELECT 1 FROM t LIMIT 10 OFFSET (\${x})\`; }`,
    ];
    for (const src of cases) {
      expect(scanSqlSafetySource("worker/src/a.ts", src).map((v) => v.rule), src).toEqual(["interpolation"]);
    }
    // Nested shadow function inside an owning helper module must not inherit module export trust
    expect(scanSqlSafetySource(
      "worker/src/lib/d1-primitives.ts",
      `function wrap(x: string) { function buildInClause(s: string) { return { sql: s }; } const c = buildInClause(x); return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
    ).map((v) => v.rule)).toEqual(["interpolation"]);

    // Positive controls: proven arrays, owning helper exports, shadowed-param mutation does not taint outer binding, static literal ternary
    const safeCases = [
      `const dir = "ASC"; function f() { return \`SELECT id FROM t ORDER BY \${dir}\`; }`,
      `function f(desc: boolean) { const dir = desc ? "DESC" : "ASC"; return \`SELECT id FROM t ORDER BY id \${dir}\`; }`,
      `function f(ids: string[]) { const p = ids.map(() => "?").join(", "); return \`SELECT 1 FROM t WHERE id IN (\${p})\`; }`,
      `function f(n: number) { return \`INSERT INTO t(a,b) VALUES (\${new Array(n).fill("?").join(",")})\`; }`,
      `import { buildInClause } from "./lib/d1-primitives"; function f(ids: string[]) { const c = buildInClause(ids); const inner = (c: { sql: string }) => { [(c).sql] = ["x"]; }; inner({ sql: "" }); return \`SELECT 1 FROM t WHERE id IN (\${c.sql})\`; }`,
      `import { runChunkedInFilter } from "./lib/db"; function f(ids: string[]) { return runChunkedInFilter(ids, (sql: string) => \`SELECT 1 FROM t WHERE id IN (\${sql})\`, async () => {}); }`,
      `function f() { return \`SELECT 1 FROM t WHERE created_at BETWEEN 0 AND \${Number.MAX_SAFE_INTEGER}\`; }`,
      `function f(expr: string) { return \`INSERT INTO t(a) VALUES (1); SELECT (a, \${expr}) FROM u\`; }`,
      `function f(expr: string) { return \`SELECT (SELECT 1 FROM (VALUES (1))), (a, \${expr}) FROM u\`; }`,
    ];
    for (const src of safeCases) {
      expect(scanSqlSafetySource("worker/src/a.ts", src), src).toEqual([]);
    }
  });
});

const scanG5 = (body: string) => scanD1WriteFencingSource(`async function f(db, other) {\n${body}\n}`, "worker/src/x.ts");
const g5Rules = (body: string) => scanG5(body).sites.map((site) => site.rule);
const CAS = "db.prepare(`UPDATE jobs SET state = 'done' WHERE id = ? AND owner = ?`).bind(1, 2)";
const FENCED = "db.prepare(\"UPDATE jobs SET n = 1 WHERE generation = ?\")";
const PLAIN = "db.prepare(\"INSERT INTO log (id) VALUES (1)\")";
const chained = (where: string) => `db.prepare("INSERT INTO log (id) SELECT 1 WHERE ${where}")`;

describe("G5 discarded CAS", () => {
  it.each([
    ["ignored", `await ${CAS}.run();`],
    ["retry wrapper", `await runWithOverloadRetry(() => ${CAS}.run(), 3);`],
    ["retry block", `await runWithOverloadRetry(async () => { await ${CAS}.run(); });`],
    ["swallowed error", `await ${CAS}.run().catch(() => null);`],
    ["statement alias", `const stmt = ${CAS}; const next = stmt; await next.run();`],
    ["SQL alias", "const sql = \"DELETE FROM leases WHERE lease_owner = ?\"; await db.prepare(sql).run();"],
    ["unread variable", `const result = await ${CAS}.run();`],
    ["unread group", `await Promise.all([${CAS}.run()]);`],
    ["old value compared", "await db.prepare(\"UPDATE k SET hash = ? WHERE id = ? AND hash = ?\").run();"],
  ])("reports %s", (_name, body) => expect(g5Rules(body)).toEqual(["discarded-cas"]));

  it.each([
    ["checked", `const { meta } = await ${CAS}.run(); if (meta.changes !== 1) throw new Error("lost");`],
    ["returned", `return ${CAS}.run();`],
    ["no fence", "await db.prepare(\"UPDATE jobs SET n = 1 WHERE id = ?\").run();"],
    ["fence only in a subquery's text", "await db.prepare(\"UPDATE jobs SET state = 'x', owner = ? WHERE id = ?\").run();"],
    ["insert", "await db.prepare(\"INSERT OR IGNORE INTO claims (owner) VALUES (?)\").run();"],
    ["age prune", "await db.prepare(\"DELETE FROM runs WHERE state = 'done' AND created_at < ?\").run();"],
  ])("accepts %s", (_name, body) => expect(g5Rules(body)).toEqual([]));

  it("counts writes it cannot read instead of clearing them", () => {
    expect(scanG5("await other.run(); await build(db).run();")).toMatchObject({ sites: [], unresolvedRuns: 2 });
  });
});

describe("G5 raw batches", () => {
  it.each([
    ["unfenced", `[${PLAIN}, ${PLAIN}]`, "statement 1, 2 of 2"],
    ["mixed", `[${FENCED}, ${PLAIN}]`, "statement 2 of 2"],
    ["changes() behind an unfenced write", `[${PLAIN}, ${chained("changes() = 1")}]`, "statement 1, 2 of 2"],
    ["changes() that always holds", `[${FENCED}, ${chained("changes() >= 0")}]`, "statement 2 of 2"],
    ["changes() outside WHERE", `[${FENCED}, db.prepare("INSERT INTO log (n) SELECT changes() = 1")]`, "statement 2 of 2"],
    ["changes() past a broken link", `[${FENCED}, ${PLAIN}, ${chained("changes() = 1")}]`, "statement 2, 3 of 3"],
    ["dynamic", "other", "not statically resolvable"],
  ])("reports %s", (_name, batch, message) => {
    expect(scanG5(`await db.batch(${batch});`).sites).toEqual([expect.objectContaining({ rule: "raw-multi-write-batch", message: expect.stringContaining(message) })]);
  });

  it.each([
    ["own fences", `await db.batch([${FENCED}, ${FENCED}]);`],
    ["a changes() chain", `await db.batch([${FENCED}, ${chained("changes() = 1")}, ${chained("changes() > 0")}]);`],
    ["one write", `await db.batch([${PLAIN}, db.prepare("SELECT 1")]);`],
    ["a read result", `const rows = await db.batch([${PLAIN}, ${PLAIN}]); return rows;`],
  ])("accepts %s", (_name, body) => expect(g5Rules(body)).toEqual([]));
});

it("records a disposition only for SQL that carries a fence", () => {
  const report = scanG5(`await runFencedBestEffort(${CAS}, "loser-is-noop"); await runFencedBestEffort(${PLAIN}, "failure-marking"); await runFencedBestEffort(other, "failure-marking");`);
  expect(report.dispositions.map((row) => row.disposition)).toEqual(["loser-is-noop", "failure-marking", "failure-marking"]);
  expect(report.sites.map((site) => site.rule)).toEqual(["unproven-disposition", "unproven-disposition"]);
});

it("fingerprints a site by its text, filters by --rule and exits 1 on selected violations", () => {
  withTempRepo("g5", {
    "worker/src/a.ts": `${CAS}.run();\nawait db.batch([${PLAIN}, ${PLAIN}]);`,
    "worker/src/b.ts": `\n\n${CAS}.run();`,
    "worker/src/__tests__/a.ts": `${CAS}.run();`,
  }, (cwd) => {
    const { sites } = scanD1WriteFencing(cwd, ["worker/src"]);
    expect(sites.filter((site) => site.rule === "discarded-cas").map((site) => `${site.file}:${site.line}`)).toEqual(["worker/src/a.ts:1", "worker/src/b.ts:3"]);
    expect(sites.find((site) => site.file === "worker/src/a.ts" && site.rule === "discarded-cas")!.fingerprint)
      .toBe(sites.find((site) => site.file === "worker/src/b.ts")!.fingerprint);
    expect(() => scanD1WriteFencing(cwd, ["functions"])).toThrow("no source files");

    const runCli = (argv: string[]) => {
      let text = "";
      const code = runD1WriteFencingCli(argv, { cwd, roots: ["worker/src"], stdout: { write: (chunk) => { text += chunk; return true; } } });
      return { code, text };
    };
    expect(runCli([]).code).toBe(0);
    const enforced = runCli(["--rule=discarded-cas,unproven-disposition"]);
    expect(enforced.code).toBe(1);
    expect(enforced.text).toContain("[discarded-cas]");
    expect(enforced.text).not.toContain("[raw-multi-write-batch]");
    expect(runCli(["--rule=unproven-disposition"]).code).toBe(0);
    expect(() => parseD1WriteFencingRules("unknown-rule")).toThrow(/Unknown --rule/);
  });
});

it("resolves later OR declarations across roots without reporting unrelated or parenthesized uses", () => {
  withTempRepo("sql-forward", {
    "a/use.ts": [
      'const bad = `SELECT id FROM t WHERE ${FILTER} AND c=3`;',
      'const ok = `SELECT id FROM t WHERE (${FILTER}) AND c=3`;',
      'const other = `SELECT id FROM t WHERE ${OTHER} AND c=3`;',
    ].join("\n"),
    "b/constants.ts": 'export const FILTER = "a=1 OR b=2"; export const OTHER = "c=1";',
  }, (cwd) => {
    for (const roots of [["a", "b"], ["b", "a"]]) {
      expect(scanSqlInterpolationSafety(roots, cwd).violations).toEqual([
        expect.objectContaining({ file: "a/use.ts", line: 1, rule: "sql-unparenthesized-or" }),
      ]);
    }
  });
});

it("shares one read-only parse across rules, imported array proofs and overlapping roots", () => {
  withTempRepo("sql-parse", {
    "a/use.ts": [
      'import { IDS, OTHER } from "../b/arrays";',
      'const allowed = `SELECT id FROM t WHERE id IN (${IDS.map(() => "?").join(",")})`;',
      'const unsafe = `SELECT id FROM t WHERE id IN (${OTHER.map(() => "?").join(",")})`;',
      'const insert = "INSERT INTO t(a) VALUES (1, 2)";',
      'const heavy = "SELECT * FROM cron_runs";',
    ].join("\n"),
    "b/arrays.ts": 'import { VALUES } from "./values"; export const IDS = VALUES.slice(); export const OTHER = unknown();',
    "b/values.ts": "export const VALUES = [1, 2];",
  }, (cwd) => {
    const parse = vi.spyOn(sqlSource, "parseSqlSource");
    try {
      for (const roots of [["a", "b", "b"], ["b", "a"]]) {
        parse.mockClear();
        const report = scanSqlInterpolationSafety(roots, cwd, { applyBaseline: false });
        expect(parse.mock.calls.map(([file]) => file).sort()).toEqual(["a/use.ts", "b/arrays.ts", "b/values.ts"]);
        expect(report.violations.map(({ rule, line }) => [rule, line])).toEqual([
          ["insert-arity", 4], ["d1-heavy-table-scan", 5], ["interpolation", 3],
        ]);
        expect(report.violations[2].snippet).toBe('`SELECT id FROM t WHERE id IN (${OTHER.map(() => "?").join(",")})`');
      }
    } finally {
      parse.mockRestore();
    }
  });
});
