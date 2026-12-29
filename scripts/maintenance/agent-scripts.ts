#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { MANUAL_OPERATOR_SCRIPTS } from "../ci/check-script-entrypoints";
import { assertCliUsage, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { ONE_SHOT_BACKFILL_RETENTION } from "../lib/one-shot-backfill-retention.mts";
import { manualScriptMetadata, scriptCatalogErrors, scriptCatalogManifest } from "../lib/script-catalog-manifest.mjs";
import { DOMAIN_SCRIPTS } from "./run-coverage-audit";

const USAGE = `Usage: npm run agent:scripts -- [--filter <text>] [--domain <topic>] [--manual]
  [--credential <name>] [--effect read-only|local-write|remote-write] [--all] [--json]
Results are limited to 2 KB. Use --all to remove the limit. --manual selects standalone operator scripts.`;

interface Script {
  name: string;
  kind: "npm" | "manual" | "coverage" | "backfill";
  command: string;
  effect: string;
  network: string;
  defaultMode: string;
  docAnchor: string;
  supports: string[];
  credentials: string[];
  action: string;
  domain: string;
  aliases: string[];
}

function catalog(): Script[] {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const manifest = scriptCatalogManifest();
  const errors = scriptCatalogErrors(scripts, manifest);
  if (errors.length) throw new Error(errors.join("\n"));
  const rows: Script[] = Object.entries(scripts).map(([name, command]) => ({
    name, command, kind: "npm", ...manifest[name],
  }));
  for (const [name, policy] of Object.entries(MANUAL_OPERATOR_SCRIPTS)) {
    rows.push({ name, command: `node --import tsx ${name}`, kind: "manual", ...manualScriptMetadata(name), ...policy });
  }
  for (const [domain, path] of Object.entries(DOMAIN_SCRIPTS)) {
    rows.push({ ...manifest["audit:coverage"], kind: "coverage", name: `audit:coverage -- --domain=${domain}`,
      command: `npm run audit:coverage -- --domain=${domain}`, domain, aliases: ["coverage", path] });
  }
  for (const [name, policy] of Object.entries(ONE_SHOT_BACKFILL_RETENTION)) {
    rows.push({ name, kind: "backfill", command: `node --import tsx worker/scripts/one-shot-backfill.ts ${name}`,
      effect: "remote-write", network: "remote", defaultMode: "explicit", docAnchor: "mutation-safety",
      credentials: ["Wrangler", "COINGECKO_API_KEY", "ALCHEMY_API_KEY", "DRPC_API_KEY"], supports: ["--execute"],
      action: name.split("-")[0]!, domain: name.slice(name.indexOf("-") + 1), aliases: ["backfill", policy.rationale], ...policy });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

const normalize = (value: unknown) => String(value ?? "").toLowerCase().replace(/[-_:/]+/g, " ");

function main(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      json: { type: "boolean" }, filter: { type: "string" }, effect: { type: "string" },
      domain: { type: "string" }, credential: { type: "string" }, manual: { type: "boolean" }, all: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  assertCliUsage(!values.effect || ["read-only", "local-write", "remote-write"].includes(String(values.effect)), "Invalid --effect");
  const domain = normalize(values.domain);
  const credential = normalize(values.credential);
  const terms = normalize(values.filter).split(/\s+/);
  const selected = catalog().filter((row) => {
    const topics = [row.domain, ...row.aliases].map(normalize);
    const searchable = [...topics, row.action, normalize(row.name), normalize(row.command), ...row.supports.map(normalize)].join(" ");
    return (!values.manual || row.kind === "manual") && (!values.effect || values.effect === row.effect)
      && (!domain || topics.some((topic) => topic.includes(domain)))
      && (!credential || row.credentials.some((name) => normalize(name).includes(credential)))
      && terms.every((term) => searchable.includes(term));
  });

  const lines: string[] = [];
  const header = values.json ? "" : "Command | Domain | Effect / network / default | Credentials\n";
  // Reserve room for the truncation notice, JSON delimiters and final newline.
  const previewLimit = 2000 - 60;
  let bytes = Buffer.byteLength(header) + 3;
  for (const row of selected) {
    const line = values.json ? JSON.stringify(row) :
      `${row.name} | ${row.domain} | ${row.effect} / ${row.network} / ${row.defaultMode} | ${row.credentials.join(", ") || "-"}`;
    bytes += Buffer.byteLength(line) + 1;
    if (!values.all && bytes > previewLimit) break;
    lines.push(line);
  }
  const more = lines.length < selected.length ? `Showing ${lines.length} of ${selected.length}. Narrow the search or use --all.` : "";
  if (values.json) {
    console.log("[" + lines.join(",") + "]");
    if (more) console.error(more);
  } else console.log(header + [...lines, ...(more ? [more] : [])].join("\n"));
}

runDirectCli(import.meta.url, () => main(process.argv.slice(2)), { label: "agent:scripts", usage: USAGE });
