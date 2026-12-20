#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested, writeFileResolved } from "../lib/cli-args.mjs";
import { buildRouteContext, enumerateReadingSignatures, type RouteContextDocumentCache } from "../lib/change-contract-routing.ts";
import { reportViolations, type GuardViolation } from "../lib/report-violations.mts";
import { readBudgetAtBase } from "./check-doc-corpus-budget.ts";

const PATH = ".ci/route-budgets.lock.json";
const USAGE = `Usage: npm run check:route-context-budgets -- [--base <ref>] [--update-baseline] [--json]
Check all tracked auto and contract signatures against the lock and PR_BASE_SHA or HEAD.
--update-baseline records new routes and reductions. --json emits machine-readable diagnostics.`;
const GROWTH = 2048;
const Lock = z.record(z.string(), z.int().positive());
type Lock = z.infer<typeof Lock>;
interface Route {
  key: string;
  file: string;
  bytes: number;
  ceiling: number;
}

function measureRoutes(): Route[] {
  const documents: RouteContextDocumentCache = new Map();
  const signatures = enumerateReadingSignatures();
  if (!signatures.length) throw new Error("No tracked reading signatures");
  return signatures.map(({ file, mode, contract, signature }) => {
    const context = buildRouteContext(contract, { documents });
    // Match the router's grouping, independent of the first tracked filename in a group.
    const groups = signature.map(({ id, selectors }) => selectors.length ? `${id}[${selectors.join(",")}]` : id);
    const req = contract.requiredDocs
      .map((doc) => (doc.anchor ? `${doc.path}#${doc.anchor}` : doc.path))
      .sort();
    const key = [mode, contract.contextMode.effective, context.class, ...groups, ...contract.scopedContext, ...(req.length ? [`req:${req.join(",")}`] : [])].join(" ");
    return { key, file, bytes: context.total.bytes, ceiling: context.ceiling };
  });
}

export function routeViolations(routes: Route[], lock: Lock, frozen?: Lock): GuardViolation[] {
  const violations: GuardViolation[] = [];
  for (const { file, key, bytes, ceiling } of routes) {
    const locked = lock[key];
    const previous = frozen?.[key];
    if (previous !== undefined && (locked === undefined || locked > previous)) {
      violations.push({ file, rule: "route-lock", message: `${key}: restore the base lock of ${previous} bytes or lower it` });
    }
    if (previous === undefined && locked !== undefined && locked > bytes) {
      violations.push({ file, rule: "route-lock", message: `${key}: new lock of ${locked} bytes exceeds measured ${bytes}` });
    }
    const max = locked === undefined ? ceiling : locked + GROWTH;
    if (bytes > ceiling && (locked === undefined || locked <= ceiling || (frozen && previous === undefined))) {
      violations.push({ file, rule: "class-ceiling", message: `${key}: ${bytes} bytes exceeds class ceiling ${ceiling}` });
    } else if (bytes > max) {
      violations.push({ file, rule: "route-growth", message: `${key}: ${bytes} bytes exceeds lock + ${GROWTH} (${max})` });
    }
  }
  return violations;
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { base: { type: "string" }, "update-baseline": { type: "boolean" }, json: { type: "boolean" } },
  });
  if (writeCliHelpIfRequested({ help: values.help === true }, USAGE)) return;
  const base = typeof values.base === "string" ? values.base : process.env.PR_BASE_SHA || process.env.GITHUB_BASE_SHA || "HEAD";
  const frozen = readBudgetAtBase(PATH, base);
  const update = values["update-baseline"] === true;
  const routesByKey = new Map<string, Route>();
  for (const route of measureRoutes()) {
    const existing = routesByKey.get(route.key);
    if (existing && (existing.bytes !== route.bytes || existing.ceiling !== route.ceiling)) {
      throw new Error(`Ambiguous reading signature: ${route.key} (${existing.file}=${existing.bytes} vs ${route.file}=${route.bytes})`);
    }
    if (!existing) routesByKey.set(route.key, route);
  }
  const routes = [...routesByKey.values()];
  const current: Lock = Object.fromEntries(routes.map(({ key, bytes }) => [key, bytes]));
  const lock = update && !existsSync(PATH) ? current : Lock.parse(JSON.parse(readFileSync(PATH, "utf8")));
  const violations = routeViolations(routes, lock, frozen === undefined ? undefined : Lock.parse(frozen));
  if (update && !violations.length) {
    for (const key of Object.keys(current)) current[key] = Math.min(current[key], lock[key] ?? Infinity);
    writeFileResolved(PATH, JSON.stringify(current, null, 2) + "\n");
  }
  process.exitCode = reportViolations({
    guard: "route-context-budgets", violations, json: values.json === true,
    summary: `Route context: ${routes.length} signatures, ${routes.filter((row) => row.bytes > row.ceiling).length} above class ceilings`,
  });
}, { label: "route-context-budgets", usage: USAGE });
