#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { assertCliUsage, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested, writeFileResolved } from "../lib/cli-args.mjs";
import { scriptCatalogErrors, scriptCatalogManifest } from "../lib/script-catalog-manifest.mjs";

const USAGE = "Usage: node --import tsx scripts/maintenance/agent-scripts.ts [--json] [--filter <text>] [--effect read-only|local-write|remote-write] [--write-doc|--check-doc]";
const DOC = "docs/scripts.md";
const START = "<!-- GENERATED-START: scripts-routing-index -->";
const END = "<!-- GENERATED-END: scripts-routing-index -->";

interface Script {
  name: string;
  command: string;
  effect: string;
  network: string;
  defaultMode: string;
  docAnchor: string;
  supports: string[];
  credentials: string[];
}

function routingIndex(scripts: Script[]): string {
  const rows = new Map<string, string[]>();
  for (const { name, effect, network, defaultMode, docAnchor } of scripts) {
    const key = `| [${docAnchor.replaceAll("-", " ")}](#${docAnchor}) | ${effect} | ${network} | ${defaultMode} |`;
    const names = rows.get(key) ?? [];
    names.push(`\`${name}\``);
    rows.set(key, names);
  }
  return [
    "| Guide | Effect | Network | Default | npm scripts |",
    "| --- | --- | --- | --- | --- |",
    ...[...rows].flatMap(([key, names]) => {
      const lines: string[] = [];
      for (let i = 0; i < names.length; i += 9) lines.push(`${key} ${names.slice(i, i + 9).join(", ")} |`);
      return lines;
    }),
  ].join("\n");
}

function main(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      json: { type: "boolean" }, filter: { type: "string" }, effect: { type: "string" },
      "write-doc": { type: "boolean" }, "check-doc": { type: "boolean" },
    },
    conflicts: [["write-doc", "check-doc"], ["filter", "write-doc"], ["filter", "check-doc"],
      ["effect", "write-doc"], ["effect", "check-doc"]],
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  assertCliUsage(!values.effect || ["read-only", "local-write", "remote-write"].includes(String(values.effect)), "Invalid --effect");
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const manifest = scriptCatalogManifest(scripts);
  const errors = scriptCatalogErrors(scripts, manifest);
  if (errors.length) throw new Error(errors.join("\n"));
  const filter = String(values.filter ?? "").toLowerCase();
  const selected: Script[] = Object.keys(scripts).sort()
    .map((name) => ({ name, command: scripts[name], ...manifest[name] }))
    .filter(({ name, command, effect }) => (!values.effect || values.effect === effect)
      && `${name} ${command}`.toLowerCase().includes(filter));
  const table = routingIndex(selected);
  if (values["write-doc"] || values["check-doc"]) {
    const doc = readFileSync(DOC, "utf8");
    const start = doc.indexOf(START), end = doc.indexOf(END);
    if (start < 0 || end <= start || start !== doc.lastIndexOf(START) || end !== doc.lastIndexOf(END)) {
      throw new Error(`Expected one ordered scripts-routing-index block in ${DOC}`);
    }
    const next = `${doc.slice(0, start + START.length)}\n\n${table}\n\n${doc.slice(end)}`;
    if (values["write-doc"]) writeFileResolved(DOC, next, { ifChanged: true });
    else if (doc !== next) throw new Error(`Stale ${DOC}. Run npm run agent:scripts -- --write-doc`);
    if (!values.json) return;
  }
  console.log(values.json ? JSON.stringify(selected, null, 2) : table);
}

runDirectCli(import.meta.url, () => main(process.argv.slice(2)), { label: "agent:scripts", usage: USAGE });
