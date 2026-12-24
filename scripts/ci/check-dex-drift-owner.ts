#!/usr/bin/env node

import { writeFileSync } from "node:fs";
import { CRON_INTERVALS } from "../../shared/lib/cron-jobs.ts";
import { isRecord } from "../../shared/lib/type-guards.ts";
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { createD1Client } from "../lib/remote-d1.ts";

const JOB = "sync-dex-liquidity";
// The two series that never rebaseline on their own (orchestrator-drift.ts).
const OWNED_FLAG = /^(?:chain-tvl-drop|source-family-drop):/;
const MAX_AGE_SEC = 3 * CRON_INTERVALS[JOB];

// Cadence skips carry no source coverage; the latest measured run holds the current flags.
const LATEST_MEASURED_RUN_SQL = `SELECT id, started_at, json_extract(metadata, '$.sourceCoverage') AS coverage FROM cron_runs
  WHERE job = '${JOB}' AND CASE WHEN json_valid(metadata)
    THEN json_type(metadata, '$.sourceCoverage.qualityDriftFlags') = 'array' ELSE 0 END
  ORDER BY started_at DESC, id DESC LIMIT 1`;

interface StandingDrop { flag: string; baseline: number | null; observed: number | null; runs: number | null; expiredReview: string | null }
export interface DexDriftVerdict {
  status: "standing" | "clear" | "unavailable";
  reason?: string;
  run?: { id: number; startedAt: number };
  drops: StandingDrop[];
}

/** The Worker already drops a flag that a current review accepts, so only an expired acceptance is added back. */
export function evaluateDexDriftOwner(rows: unknown, nowSec: number): DexDriftVerdict {
  const unavailable = (reason: string): DexDriftVerdict => ({ status: "unavailable", reason, drops: [] });
  if (!Array.isArray(rows)) return unavailable("d1-read-failed");
  const [row] = rows as unknown[];
  if (!isRecord(row)) return unavailable("measured-run-missing");
  const { id, started_at: startedAt } = row;
  if (typeof id !== "number" || typeof startedAt !== "number" || startedAt > nowSec) return unavailable("run-identity-invalid");
  if (nowSec - startedAt > MAX_AGE_SEC) return unavailable("measured-run-stale");
  let coverage: unknown;
  try { coverage = JSON.parse(String(row.coverage)); } catch { return unavailable("coverage-unreadable"); }
  if (!isRecord(coverage)) return unavailable("coverage-unreadable");
  const { qualityDriftFlags: flags, qualityDriftCandidates: candidates = [], qualityDriftAccepted: accepted = [], qualityDriftRebaselined: rebaselined = [] } = coverage;
  if (!Array.isArray(flags) || !flags.every((flag) => typeof flag === "string") ||
      ![candidates, accepted, rebaselined].every((list) => Array.isArray(list) && list.every((entry) => isRecord(entry) && typeof entry.flag === "string"))) {
    return unavailable("coverage-unreadable");
  }
  const entries = (list: unknown) => list as Array<Record<string, unknown> & { flag: string }>;
  const settled = new Set(entries(rebaselined).map(({ flag }) => flag));
  const expired = new Map(entries(accepted).flatMap(({ flag, expiresAt }) =>
    typeof expiresAt === "string" && !settled.has(flag) && !(Date.parse(expiresAt) / 1000 > nowSec) ? [[flag, expiresAt] as const] : []));
  const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  const drops = [...new Set([...flags as string[], ...expired.keys()])].filter((flag) => OWNED_FLAG.test(flag)).map((flag): StandingDrop => {
    const candidate = entries(candidates).find((entry) => entry.flag === flag);
    return { flag, baseline: number(candidate?.baselineValue), observed: number(candidate?.observedValue),
      runs: number(candidate?.consecutiveRuns), expiredReview: expired.get(flag) ?? null };
  });
  return { status: drops.length > 0 ? "standing" : "clear", run: { id, startedAt }, drops };
}

export function renderDexDriftOwner(verdict: DexDriftVerdict): string {
  if (!verdict.run) return `DEX liquidity drops without a review: **unavailable** (\`${verdict.reason}\`). The open issue, if any, is left as it is.\n`;
  const measured = `Measured ${new Date(verdict.run.startedAt * 1000).toISOString()} (${JOB} run ${verdict.run.id}).`;
  if (verdict.status === "clear") return `DEX liquidity drops without a review: none. ${measured}\n`;
  const amount = (flag: string, value: number | null) => value === null ? "not recorded"
    : flag.startsWith("chain-tvl-drop:") ? `$${Math.round(value).toLocaleString("en-US")}` : `${value} pools`;
  return [
    "The hourly DEX liquidity run reports these drops of more than 10%. They do not clear by themselves: each one stays until the level recovers or a dated review accepts it.",
    "",
    "| Drop | Level before | Level now | Runs in a row | Review |",
    "| --- | ---: | ---: | ---: | --- |",
    ...verdict.drops.map(({ flag, baseline, observed, runs, expiredReview }) =>
      `| \`${flag.replace(/[^\w.:-]/g, "_").slice(0, 100)}\` | ${amount(flag, baseline)} | ${amount(flag, observed)} | ${runs ?? "not recorded"} | ` +
      `${expiredReview ? `expired ${new Date(expiredReview).toISOString().slice(0, 10)}` : "none"} |`),
    "",
    measured,
    "",
    "Check: compare the pools with an independent source and establish whether liquidity left or the reader lost pools. Never accept a drop without that evidence.",
    "Done when: every drop has recovered, its reader is fixed, or a dated review accepts it. The monitor then closes this issue.",
    "[Runbook](https://github.com/TokenBrice/pharos-watch/blob/main/docs/runbooks/review-renewal.md#dex-chain-tvl-dispositions)",
    "",
  ].join("\n");
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { out: { type: "string" } } });
  if (values.help) return console.log("Usage: node --import tsx scripts/ci/check-dex-drift-owner.ts --out <issue.md>\nRead-only. Prints standing, clear or unavailable.");
  if (typeof values.out !== "string" || !values.out) throw new CliUsageError("Missing --out");
  let rows: unknown = null;
  try { rows = createD1Client("stablecoin-db").query(LATEST_MEASURED_RUN_SQL); } catch { /* Graded as d1-read-failed. */ }
  const verdict = evaluateDexDriftOwner(rows, Math.floor(Date.now() / 1000));
  writeFileSync(values.out, renderDexDriftOwner(verdict));
  console.log(verdict.status);
});
