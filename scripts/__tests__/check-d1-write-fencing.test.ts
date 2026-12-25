import { describe, expect, it } from "vitest";
import { scanD1WriteFencing, scanD1WriteFencingSource } from "../ci/check-d1-write-fencing.ts";
import { withTempRepo } from "./helpers/test-state";

const scan = (body: string) => scanD1WriteFencingSource(`async function f(db, other) {\n${body}\n}`, "worker/src/x.ts");
const rules = (body: string) => scan(body).sites.map((site) => site.rule);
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
  ])("reports %s", (_name, body) => expect(rules(body)).toEqual(["discarded-cas"]));

  it.each([
    ["checked", `const { meta } = await ${CAS}.run(); if (meta.changes !== 1) throw new Error("lost");`],
    ["returned", `return ${CAS}.run();`],
    ["no fence", "await db.prepare(\"UPDATE jobs SET n = 1 WHERE id = ?\").run();"],
    ["fence only in a subquery's text", "await db.prepare(\"UPDATE jobs SET state = 'x', owner = ? WHERE id = ?\").run();"],
    ["insert", "await db.prepare(\"INSERT OR IGNORE INTO claims (owner) VALUES (?)\").run();"],
    ["age prune", "await db.prepare(\"DELETE FROM runs WHERE state = 'done' AND created_at < ?\").run();"],
  ])("accepts %s", (_name, body) => expect(rules(body)).toEqual([]));

  it("counts writes it cannot read instead of clearing them", () => {
    expect(scan("await other.run(); await build(db).run();")).toMatchObject({ sites: [], unresolvedRuns: 2 });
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
    expect(scan(`await db.batch(${batch});`).sites).toEqual([expect.objectContaining({ rule: "raw-multi-write-batch", message: expect.stringContaining(message) })]);
  });

  it.each([
    ["own fences", `await db.batch([${FENCED}, ${FENCED}]);`],
    ["a changes() chain", `await db.batch([${FENCED}, ${chained("changes() = 1")}, ${chained("changes() > 0")}]);`],
    ["one write", `await db.batch([${PLAIN}, db.prepare("SELECT 1")]);`],
    ["a read result", `const rows = await db.batch([${PLAIN}, ${PLAIN}]); return rows;`],
  ])("accepts %s", (_name, body) => expect(rules(body)).toEqual([]));
});

it("records a disposition only for SQL that carries a fence", () => {
  const report = scan(`await runFencedBestEffort(${CAS}, "loser-is-noop"); await runFencedBestEffort(${PLAIN}, "failure-marking"); await runFencedBestEffort(other, "failure-marking");`);
  expect(report.dispositions.map((row) => row.disposition)).toEqual(["loser-is-noop", "failure-marking", "failure-marking"]);
  expect(report.sites.map((site) => site.rule)).toEqual(["unproven-disposition", "unproven-disposition"]);
});

it("fingerprints a site by its text and refuses an empty scan", () => {
  withTempRepo("g5", { "worker/src/a.ts": `${CAS}.run();`, "worker/src/b.ts": `\n\n${CAS}.run();`, "worker/src/__tests__/a.ts": `${CAS}.run();` }, (cwd) => {
    const { sites } = scanD1WriteFencing(cwd, ["worker/src"]);
    expect(sites.map((site) => `${site.file}:${site.line}`)).toEqual(["worker/src/a.ts:1", "worker/src/b.ts:3"]);
    expect(sites[0]!.fingerprint).toBe(sites[1]!.fingerprint);
    expect(() => scanD1WriteFencing(cwd, ["functions"])).toThrow("no source files");
  });
});
