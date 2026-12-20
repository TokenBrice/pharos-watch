#!/usr/bin/env tsx

import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { readSourceText } from "../lib/ts-ast.mts";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildStaticContentSecurityPolicy } from "@shared/lib/site-csp";

const HEADERS_PATH = resolve(process.cwd(), "public/_headers");
const CSP_HEADER_NAME = "Content-Security-Policy:";
const MANAGED_CSP_BY_SECTION = new Map([
  ["/*", buildStaticContentSecurityPolicy()],
  ["/pharoswatchbot/app", buildStaticContentSecurityPolicy({ telegramMiniApp: true })],
  ["/pharoswatchbot/app/*", buildStaticContentSecurityPolicy({ telegramMiniApp: true })],
]);

function replaceManagedCspLines(contents: string): { next: string; errors: string[]; changed: boolean } {
  const lines = contents.split("\n");
  const errors: string[] = [];
  let currentSection: string | null = null;
  let changed = false;
  const seen = new Set<string>();

  const nextLines = lines.map((line) => {
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("\t")) {
      currentSection = line.trim();
      return line;
    }

    if (!currentSection || !MANAGED_CSP_BY_SECTION.has(currentSection)) {
      return line;
    }

    const trimmed = line.trimStart();
    if (!trimmed.startsWith(CSP_HEADER_NAME)) {
      return line;
    }

    seen.add(currentSection);
    const indent = line.slice(0, line.length - trimmed.length);
    const expected = `${indent}${CSP_HEADER_NAME} ${MANAGED_CSP_BY_SECTION.get(currentSection)}`;
    if (line !== expected) {
      errors.push(`${currentSection}: CSP does not match shared site-csp policy`);
      changed = true;
    }
    return expected;
  });

  for (const [section, policy] of MANAGED_CSP_BY_SECTION) {
    const scripts = policy.split("; ").find((part) => part.startsWith("script-src "))?.split(" ").slice(1);
    if (!scripts?.length || scripts.some((source) => source !== "'self'" && !/^https:\/\/[a-z0-9.-]+\/[\w./-]*[\w.-]$/i.test(source))) {
      errors.push(`${section}: script-src must pin each third-party script to an exact path`);
    }
    if (!seen.has(section)) {
      errors.push(`${section}: missing managed Content-Security-Policy header`);
    }
  }

  return { next: nextLines.join("\n"), errors, changed };
}

export function runSiteCspSyncCheck(argv = process.argv.slice(2)): void {
  const { values } = parseStrictCliArgs(argv, { options: { write: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, "Usage: tsx scripts/ci/check-site-csp-sync.ts [--write]")) return;
  const contents = readSourceText(HEADERS_PATH);
  let result = replaceManagedCspLines(contents);

  if (values.write && result.changed) {
    writeFileSync(HEADERS_PATH, result.next);
    console.log("Updated public/_headers CSP lines from shared site-csp policy.");
    result = replaceManagedCspLines(result.next);
  }

  if (result.errors.length > 0) {
    console.error("Site CSP/static header drift detected:");
    for (const error of result.errors) {
      console.error(`  ${error}`);
    }
    console.error("");
    console.error("Regenerate the managed CSP lines with:");
    console.error("  npx --no-install tsx scripts/ci/check-site-csp-sync.ts --write");
    process.exitCode = 1;
    return;
  }

  console.log("Site CSP/static header sync check passed.");
}

runDirectCli(import.meta.url, () => runSiteCspSyncCheck());
