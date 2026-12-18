#!/usr/bin/env node

/**
 * One entrypoint for the curation coverage-backlog audits.
 *
 * These seven analyses drive real curation queues, but each used to carry its
 * own `check:*` npm alias even though none of them ran in CI. They are manual
 * audits, so they share one manual command:
 *
 *   npm run audit:coverage -- --domain=<domain> [audit args...]
 *   npm run audit:coverage -- --all
 *   npm run audit:coverage -- --domain=yield --replay agents/yield-coverage-audit.json
 *
 * Weekly yield replay uses a saved monthly report. Recheck its published
 * queue against local venue reviews without fetching pools or writing D1.
 *
 * Every argument after the domain selector is forwarded verbatim to the
 * underlying audit (for example `--enforce`, `--check`, `--json`,
 * `--report <path>`), so no analysis behaviour is lost.
 */

import { readFileSync } from "node:fs";
import {
  createExecutionUnit,
  createSpawnCommand,
  runExecutionUnit,
  runSpawnCommand,
  type CommandImplementation,
  type ExecutionResult,
  type SpawnCommand,
} from "../lib/command-runner.mts";
import { localBin } from "../lib/local-bin.mts";
import { parseStrictCliArgs, requireCliString, runDirectCli } from "../lib/cli-args.mjs";

export const DOMAIN_SCRIPTS = {
  "redemption-backstops": "scripts/ci/check-redemption-backstops.ts",
  "redemption-coverage": "scripts/maintenance/generate-redemption-coverage-audit.ts",
  "dependency-coverage": "scripts/maintenance/generate-dependency-coverage-audit.ts",
  "reserve-coverage": "scripts/maintenance/generate-reserve-coverage-audit.ts",
  "oracle-risk": "scripts/ci/check-oracle-risk-coverage.ts",
  "mechanism-archetype": "scripts/ci/check-mechanism-archetype-coverage.ts",
  "l2beat-snapshot": "scripts/maintenance/generate-l2beat-snapshot-coverage-audit.ts",
} as const;

type Domain = keyof typeof DOMAIN_SCRIPTS;
export interface ParsedCoverageAuditArgs {
  help: boolean;
  yieldReplay?: true;
  domains: Domain[];
  forwarded: string[];
}

const DOMAINS = Object.keys(DOMAIN_SCRIPTS) as Domain[];

function isDomain(value: string): value is Domain {
  return Object.hasOwn(DOMAIN_SCRIPTS, value);
}

function usage(): string {
  return [
    "Usage: npm run audit:coverage -- --domain=<domain> [audit args...]",
    "       npm run audit:coverage -- --all",
    "       npm run audit:coverage -- --domain=yield --replay <yield-coverage-audit.json> [--as-of YYYY-MM-DD] [--json]",
    "Weekly offline replay rechecks a saved report against local venue reviews. Excluded from --all.",
    "",
    "Domains:",
    ...DOMAINS.map((domain) => `  ${domain.padEnd(21)} ${DOMAIN_SCRIPTS[domain]}`),
    "",
    "Arguments after the domain selector are forwarded to the audit script.",
  ].join("\n");
}

export function parseCoverageAuditArgs(argv: readonly string[]): ParsedCoverageAuditArgs {
  const domains: string[] = [];
  let all = false;
  const forwarded = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--all") {
      all = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      return { help: true, domains: [], forwarded: [] };
    }
    if (arg === "--domain") {
      const value = argv[index + 1];
      if (!value) throw new Error("--domain requires a domain name");
      domains.push(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--domain=")) {
      domains.push(arg.slice("--domain=".length));
      continue;
    }
    forwarded.push(arg);
  }

  if (all && domains.length > 0) {
    throw new Error("Choose either --all or --domain, not both.");
  }
  if (all && forwarded.length > 0) {
    throw new Error("--all runs every audit with its default arguments; drop the extra arguments.");
  }
  if (!all && domains.length === 0) {
    throw new Error(`Pass --domain=<yield|${DOMAINS.join("|")}> or --all.`);
  }

  const selected = all ? [...DOMAINS] : domains;
  if (selected.includes("yield")) {
    if (selected.length > 1) throw new Error("Run yield replay separately.");
    return { help: false, yieldReplay: true, domains: [], forwarded };
  }
  const unknown = selected.filter((domain) => !isDomain(domain));
  if (unknown.length > 0) {
    throw new Error(`Unknown coverage audit domain(s): ${unknown.join(", ")}. Known: yield, ${DOMAINS.join(", ")}`);
  }

  return { help: false, domains: selected.filter(isDomain), forwarded };
}

export interface RunCoverageAuditOptions {
  runCommandImpl?: CommandImplementation<SpawnCommand>;
  log?: (message: string) => void;
  error?: (message: string) => void;
}

async function replayYieldAudit(argv: readonly string[], log: (message: string) => void): Promise<void> {
  const { values } = parseStrictCliArgs(argv, {
    options: { replay: { type: "string" }, "as-of": { type: "string" }, json: { type: "boolean" } },
  });
  const path = requireCliString(values.replay, "--replay");
  const { z } = await import("zod");
  const { YieldHealthSummarySchema } = await import("@shared/types/status/yield-liquidity");
  const { isValidIsoDateOnly } = await import("@shared/types/date-primitives");
  const { findStaleVenueRiskScores, resolveReviewedYieldRiskConfig } = await import("@shared/lib/yield-source-risk-registry");
  const queue = YieldHealthSummarySchema.shape.coverageAudit;
  const report = z.object({
    reportedAt: z.number().int().positive(),
    operatorQueue: queue.pick({ headlineGaps: true, recommendationCandidates: true }),
    queueTotals: queue.shape.queueTotals,
  }).parse(JSON.parse(readFileSync(path, "utf8")));
  const asOf = values["as-of"] ?? new Date().toISOString().slice(0, 10);
  if (!isValidIsoDateOnly(asOf)) throw new Error("--as-of must be a valid YYYY-MM-DD date");
  const reportedAt = new Date(report.reportedAt * 1000).toISOString();
  if (reportedAt.slice(0, 10) > asOf) throw new Error("Audit report is newer than the replay date");

  // Published rows are samples. Preserve producer totals, including unknown
  // legacy totals, and keep the uncapped registry scan separate.
  const staleVenueRiskScores = findStaleVenueRiskScores(Date.parse(asOf));
  const nowReviewed = report.operatorQueue.recommendationCandidates.flatMap((item) => {
    if (item.kind !== "venue-risk-config-missing" || !item.project) return [];
    const review = resolveReviewedYieldRiskConfig(item.project);
    return review && review.reviewedAt <= asOf ? [item.project] : [];
  });
  const replay = {
    reportedAt, asOf, queueTotals: report.queueTotals ?? null,
    publishedSample: report.operatorQueue, nowReviewed, staleVenueRiskScores,
  };
  if (values.json) return log(JSON.stringify(replay, null, 2));
  log(`Yield audit from ${reportedAt} replayed for ${asOf} UTC`);
  log(`Published sample (full visible total: ${report.queueTotals?.totalItemCount ?? "unknown"})`);
  for (const row of [...report.operatorQueue.headlineGaps, ...report.operatorQueue.recommendationCandidates]) {
    log(`- ${row.id}  ${row.detail}`);
  }
  log(`Previously missing venues now reviewed: ${nowReviewed.join(", ") || "none in sample"}`);
  log(`Overdue registry reviews: ${staleVenueRiskScores.map((row) => row.protocol).join(", ") || "none"}`);
}

async function runDomain(
  domain: Domain,
  forwarded: readonly string[],
  { runCommandImpl = runSpawnCommand, log = console.log, error = console.error }: RunCoverageAuditOptions = {},
): Promise<number> {
  const script = DOMAIN_SCRIPTS[domain];
  log(`\n[audit:coverage] ${domain} -> tsx ${script}${forwarded.length > 0 ? ` ${forwarded.join(" ")}` : ""}`);
  const command = createSpawnCommand(localBin("tsx"), [script, ...forwarded]);
  let result: ExecutionResult;
  try {
    result = await runExecutionUnit(createExecutionUnit([command]), {
      label: "audit:coverage",
      reporter: {},
      runCommandImpl,
    });
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    error(`[audit:coverage] ${domain} failed to start: ${message}`);
    return 1;
  }
  return result.status;
}

export async function runCoverageAudit(
  argv: readonly string[] = process.argv.slice(2),
  options: RunCoverageAuditOptions = {},
): Promise<number> {
  let parsed: ParsedCoverageAuditArgs;
  try {
    parsed = parseCoverageAuditArgs(argv);
    if (parsed.yieldReplay) {
      await replayYieldAudit(parsed.forwarded, options.log ?? console.log);
      return 0;
    }
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    (options.error ?? console.error)(message);
    (options.error ?? console.error)(`\n${usage()}`);
    return 1;
  }

  if (parsed.help) {
    (options.log ?? console.log)(usage());
    return 0;
  }

  let status = 0;
  for (const domain of parsed.domains) {
    const domainStatus = await runDomain(domain, parsed.forwarded, options);
    if (domainStatus !== 0) {
      (options.error ?? console.error)(`[audit:coverage] ${domain} exited with status ${domainStatus}`);
      status = domainStatus;
    }
  }
  return status;
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runCoverageAudit();
});
