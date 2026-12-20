#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import { z } from "zod";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { reportViolations } from "../lib/report-violations.mts";

const root = resolve(import.meta.dirname, "../..");
const usage = `Usage: node --import tsx scripts/maintenance/doc-ownership-edit.ts --mapping ID (--add|--remove) ENTRY [--write]
Choose one ENTRY, using exact JSON for selectors and declarations:
  --source 'src/example/**'
  --reading '{"sources":["src/example/**"],"local":[{"path":"docs/example.md","anchor":"usage"}]}'
  --test-ownership '{"sources":["src/example/**"],"tests":["src/example/example.test.ts"]}'
Preview by default or with --dry-run. --write atomically replaces the validated registry.`;

const name = z.string().trim().min(1);
const list = z.array(name).min(1);
const ref = z.strictObject({
  path: name, anchor: name.optional(),
  runbook: z.strictObject({ label: name, kind: z.enum(["procedure", "reference", "symptom"]) }).optional(),
});
const refs = z.array(ref).min(1);
const reading = z.strictObject({
  sources: list, local: z.array(ref).optional(), contract: refs.optional(), required: refs.optional(),
}).refine((r) => r.local || r.contract || r.required, "Reading selector needs references");
const declaration = z.strictObject({ sources: list, tests: list });
const rawRefs = z.array(z.union([name, ref]));
const schema = z.strictObject({
  version: z.number(), status: name, purpose: name,
  refSets: z.record(name, refs).optional(),
  mappings: z.array(z.strictObject({
    id: name, label: name, sources: list, docs: rawRefs.min(1),
    risk: z.enum(["low", "medium", "high"]), tier: z.enum(["specific", "fallback"]).optional(),
    background: rawRefs.optional(), checks: list.optional(), rules: list.optional(), alsoRead: list.optional(),
    requiredRefSets: list.optional(), required: refs.optional(), reading: z.array(reading).optional(),
    testOwnership: z.array(declaration).optional(),
  })).min(1),
  skills: z.array(z.strictObject({ skill: name, sources: list })).optional(),
  exclusions: z.array(z.strictObject({ sources: list, reason: name })).optional(),
});

// Use the JSON syntax tree only for spans. Preserve all unrelated formatting.
function properties(node: ts.Node) {
  assertCliUsage(ts.isObjectLiteralExpression(node), "Expected an object");
  return node.properties.filter(ts.isPropertyAssignment);
}

export function editOwnership(text: string, id: string, field: "sources" | "reading" | "testOwnership", item: unknown, add: boolean) {
  const db = schema.parse(JSON.parse(text));
  const index = db.mappings.findIndex((m) => m.id === id);
  assertCliUsage(index >= 0 && new Set(db.mappings.map((m) => m.id)).size === db.mappings.length, "Unknown or duplicate mapping ID");
  const values = db.mappings[index][field] ?? [];
  const at = values.findIndex((value) => isDeepStrictEqual(value, item));
  assertCliUsage(add ? at < 0 : at >= 0, add ? "Entry already exists" : "Entry not found");

  const tree = ts.parseJsonText("doc-ownership.json", text);
  const mappings = properties(tree.statements[0].expression).find((p) => p.name.getText(tree) === '"mappings"')!.initializer;
  assertCliUsage(ts.isArrayLiteralExpression(mappings), "Expected mappings array");
  const fields = properties(mappings.elements[index]);
  const array = fields.find((p) => p.name.getText(tree) === JSON.stringify(field))?.initializer;
  const splice = (start: number, end: number, value = "") => text.slice(0, start) + value + text.slice(end);
  const encoded = JSON.stringify(item);
  let result: string;
  if (!array) {
    const end = fields.at(-1)!.end;
    result = splice(end, end, `,\n      "${field}": [${encoded}]`);
  } else {
    assertCliUsage(ts.isArrayLiteralExpression(array), "Expected array");
    const entries = array.elements;
    if (add) {
      const end = entries.at(-1)?.end ?? array.getStart(tree) + 1;
      const separator = array.getText(tree).includes("\n") ? ",\n        " : ", ";
      result = splice(end, end, (entries.length ? separator : "") + encoded);
    } else {
      const next = entries[at + 1];
      result = next ? splice(entries[at].getStart(tree), next.getStart(tree))
        : splice(entries[at - 1]?.end ?? entries[at].getStart(tree), entries[at].end);
    }
  }
  const updated = schema.parse(JSON.parse(result));
  const expected = [...values];
  if (add) expected.push(item as typeof expected[number]);
  else expected.splice(at, 1);
  Object.assign(db.mappings[index], { [field]: expected });
  assertCliUsage(isDeepStrictEqual(updated, db), "Unexpected registry changes");
  return { result, updated };
}

async function run(argv: readonly string[]) {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["add", "remove"], ["source", "reading", "test-ownership"], ["write", "dry-run"]],
    options: {
      mapping: { type: "string" }, source: { type: "string" }, reading: { type: "string" },
      "test-ownership": { type: "string" }, add: { type: "boolean" }, remove: { type: "boolean" },
      write: { type: "boolean" }, "dry-run": { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, usage)) return;
  const id = requireCliString(values.mapping, "--mapping");
  assertCliUsage(values.add || values.remove, "Choose --add or --remove");
  const field = values.source ? "sources" : values.reading ? "reading" : "testOwnership";
  const item = values.source ?? JSON.parse(requireCliString(values.reading ?? values["test-ownership"], "Entry"));
  const file = resolve(root, "docs/doc-ownership.json");
  const text = readFileSync(file, "utf8");
  const { result, updated } = editOwnership(text, id, field, item, values.add === true);
  const { unmatchedOwnershipGlobs, enumerateDocReferences } = await import("../lib/doc-ownership-registry.mts");
  const { assertExecutableTestFiles } = await import("../lib/critical-ownership.mts");
  const { parseMarkdownSections, resolveMarkdownSectionRange } = await import("../lib/doc-markdown.mts");
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const violations = unmatchedOwnershipGlobs(updated, tracked);
  const mapping = updated.mappings.find((m) => m.id === id)!;
  for (const entry of mapping.testOwnership ?? []) assertExecutableTestFiles(entry.tests, { cwd: root });
  for (const ref of enumerateDocReferences(mapping)) {
    if (!tracked.includes(ref.path)) violations.push("Untracked document " + ref.path);
    else if (ref.anchor) resolveMarkdownSectionRange(parseMarkdownSections(readFileSync(resolve(root, ref.path), "utf8")), ref.anchor);
  }
  if (reportViolations({ label: "doc-ownership", violations })) {
    process.exitCode = 1;
    return;
  }
  if (values.write) {
    const temp = file + "." + process.pid + ".tmp";
    writeFileSync(temp, result, { flag: "wx" });
    try {
      assertCliUsage(readFileSync(file, "utf8") === text, "Registry changed during validation");
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  console.log(`${values.write ? "Updated" : "Dry run"} ${id}.${field} ${values.add ? "+" : "-"} ${JSON.stringify(item)}`);
}

runDirectCli(import.meta.url, () => run(process.argv.slice(2)), { label: "doc-ownership-edit" });
