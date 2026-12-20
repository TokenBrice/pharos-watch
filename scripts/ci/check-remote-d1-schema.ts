import { readFileSync } from "node:fs";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { selectD1 } from "../maintenance/ops-d1.ts";

// check:migrations independently verifies this inventory against fresh SQL replay.
// Report strict drift, including operated cleanup pending the next baseline squash.
const sql = `SELECT type, name FROM sqlite_master WHERE type IN ('table','index')
  AND sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'
  AND name != 'd1_migrations' ORDER BY type, name`;

export function compareSchema(expected: string[], rows: Record<string, unknown>[]) {
  const actual = new Set(rows.map(({ type, name }) => {
    if ((type !== "table" && type !== "index") || typeof name !== "string" || !name) throw new Error("Invalid schema evidence");
    return `${type}\t${name}`;
  }));
  const required = new Set(expected);
  const missing = expected.filter(key => !actual.has(key));
  const unexpected = [...actual].filter(key => !required.has(key));
  return { ok: !missing.length && !unexpected.length, missing, unexpected };
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    conflicts: [["execute", "dry-run", "local"]],
    options: { execute: { type: "boolean" }, "dry-run": { type: "boolean" }, local: { type: "string" }, json: { type: "boolean" } },
  });
  if (values.help) return console.log("Usage: node --import tsx scripts/ci/check-remote-d1-schema.ts [--dry-run | --execute | --local <sqlite-path>] [--json]");
  const expected = readFileSync("worker/migrations/EXPECTED_SCHEMA.txt", "utf8").split(/\r?\n/).filter(line => /^(table|index)\t/.test(line));
  if (!expected.length) throw new Error("Empty migration inventory");
  const result = values.execute || values.local
    ? compareSchema(expected, await selectD1(sql, values.local as string | undefined))
    : { dryRun: true, expectedObjects: expected.length, sql };
  console.log(values.json ? JSON.stringify(result) : result);
  if ("ok" in result && !result.ok) process.exitCode = 1;
});
