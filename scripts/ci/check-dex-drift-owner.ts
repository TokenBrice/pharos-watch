#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import { CRON_INTERVALS } from "../../shared/lib/cron-jobs.ts";
import { isRecord } from "../../shared/lib/type-guards.ts";
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { createD1Client } from "../lib/remote-d1.ts";

const JOB = "sync-dex-liquidity";
// The two series that never rebaseline on their own (orchestrator-drift.ts).
const OWNED_FLAG = /^(?:chain-tvl-drop|source-family-drop):/;
const LISTED_ROW = /^\| `((?:chain-tvl-drop|source-family-drop):[\w.:-]+)` \|[^\r\n]*\|/gm;
const UNSETTLED = "no longer compared, not reviewed";
const MAX_AGE_SEC = 3 * CRON_INTERVALS[JOB];

// Every published measurement that cron_runs retention still holds, newest first.
const COVERAGE_KEYS = ["qualityDriftFlags", "qualityDriftCandidates", "qualityDriftAccepted", "qualityDriftRebaselined", "qualityDriftMetrics"];
const MEASURED_RUNS_SQL = `SELECT id, started_at,
    json_object(${COVERAGE_KEYS.map((key) => `'${key}', json_extract(metadata, '$.sourceCoverage.${key}')`).join(", ")}) AS coverage
  FROM cron_runs
  WHERE job = '${JOB}' AND status IN ('ok', 'degraded') AND CASE WHEN json_valid(metadata)
    THEN json_type(metadata, '$.sourceCoverage.qualityDriftFlags') = 'array'
      AND json_type(metadata, '$.persistence.skipped') IS NOT 'true' ELSE 0 END
  ORDER BY started_at DESC, id DESC`;

interface Drop {
  flag: string; baseline: number | null; observed: number | null; runs: number | null;
  expiredReview: string | null; unsettled?: boolean;
}
interface Run { id: number; startedAt: number; restarted: boolean; drops: Drop[] }
export interface DexDriftVerdict {
  status: "standing" | "clear" | "unavailable";
  reason?: string;
  run?: Run;
  /** The latest run that started without a baseline, and the unreviewed drops the run before it still reported. */
  restart?: { startedAt: number; lost: string[] };
  drops: Drop[];
  /** Rows of the open issue whose drop neither stands nor shows a recovery or review on its own baseline. */
  carried: string[];
}

/** The Worker already drops a flag that a current review accepts, so only an acceptance expired at `atSec` is added back. */
function readRun(row: unknown, atSec?: number): Run | string {
  if (!isRecord(row) || typeof row.id !== "number" || typeof row.started_at !== "number") return "run-identity-invalid";
  const reviewedAt = atSec ?? row.started_at;
  let coverage: unknown;
  try { coverage = JSON.parse(String(row.coverage)); } catch { return "coverage-unreadable"; }
  if (!isRecord(coverage)) return "coverage-unreadable";
  const flags = coverage.qualityDriftFlags;
  const [candidates, accepted, rebaselined] = [coverage.qualityDriftCandidates, coverage.qualityDriftAccepted, coverage.qualityDriftRebaselined]
    .map((list) => list ?? []) as Array<Array<Record<string, unknown> & { flag: string }>>;
  if (!Array.isArray(flags) || !flags.every((flag) => typeof flag === "string") ||
      ![candidates, accepted, rebaselined].every((list) => Array.isArray(list) && list.every((entry) => isRecord(entry) && typeof entry.flag === "string"))) {
    return "coverage-unreadable";
  }
  const settled = new Set(rebaselined.map(({ flag }) => flag));
  const expired = new Map(accepted.flatMap(({ flag, expiresAt }) =>
    typeof expiresAt === "string" && !settled.has(flag) && !(Date.parse(expiresAt) / 1000 > reviewedAt) ? [[flag, expiresAt] as const] : []));
  const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  const metrics = coverage.qualityDriftMetrics;
  return {
    id: row.id, startedAt: row.started_at,
    // The Worker writes no previous metrics exactly when it also dropped the earlier candidates (orchestrator-analysis.ts).
    restarted: !isRecord(metrics) || number(metrics.previousPriceObservationCoins) === null,
    drops: [...new Set([...flags as string[], ...expired.keys()])].filter((flag) => OWNED_FLAG.test(flag)).map((flag) => {
      const candidate = candidates.find((entry) => entry.flag === flag);
      return { flag: flag.replace(/[^\w.:-]/g, "_").slice(0, 100), baseline: number(candidate?.baselineValue), observed: number(candidate?.observedValue),
        runs: number(candidate?.consecutiveRuns), expiredReview: expired.get(flag) ?? null };
    }),
  };
}

/** `openIssue` is the body of the open issue, empty when none is open and null when it could not be read. */
export function evaluateDexDriftOwner(rows: unknown, openIssue: string | null, nowSec: number): DexDriftVerdict {
  const unavailable = (reason: string): DexDriftVerdict => ({ status: "unavailable", reason, drops: [], carried: [] });
  if (openIssue === null) return unavailable("issue-read-failed");
  if (!Array.isArray(rows)) return unavailable("d1-read-failed");
  const runs: Run[] = [];
  for (const row of rows as unknown[]) {
    const run = readRun(row, runs.length ? undefined : nowSec);
    if (typeof run === "string") return unavailable(run);
    runs.push(run);
  }
  const [latest] = runs;
  if (!latest) return unavailable("measured-run-missing");
  if (latest.startedAt > nowSec) return unavailable("run-identity-invalid");
  if (nowSec - latest.startedAt > MAX_AGE_SEC) return unavailable("measured-run-stale");
  // A restart discards the baseline, so a drop that stood just before one neither recovered nor was reviewed.
  const cut = new Set(runs.flatMap((run, index) => runs[index - 1]?.restarted ? run.drops.map(({ flag }) => flag) : []));
  const seen = new Set(runs.flatMap((run) => run.drops.map(({ flag }) => flag)));
  const listed = new Map(Array.from(openIssue.matchAll(LISTED_ROW), ([row, flag]) => [flag, row]));
  const unsettled = (flag: string) => listed.has(flag) && (listed.get(flag)!.includes(UNSETTLED) || cut.has(flag) || !seen.has(flag));
  const drops = latest.drops.map((drop) => ({ ...drop, unsettled: unsettled(drop.flag) }));
  const carried = [...listed].flatMap(([flag, row]) => unsettled(flag) && !drops.some((drop) => drop.flag === flag)
    ? [row.replace(/[^|]*\|$/, ` ${UNSETTLED} |`)] : []);
  const restart = runs.findIndex(({ restarted }) => restarted);
  return {
    status: drops.length + carried.length > 0 ? "standing" : "clear", run: latest, drops, carried,
    ...(restart >= 0 ? { restart: { startedAt: runs[restart].startedAt, lost: runs[restart + 1]?.drops.map(({ flag }) => flag) ?? [] } } : {}),
  };
}

export function renderDexDriftOwner(verdict: DexDriftVerdict): string {
  if (!verdict.run) return `DEX liquidity drops without a review: **unavailable** (\`${verdict.reason}\`). The open issue, if any, is left as it is.\n`;
  const utc = (sec: number) => new Date(sec * 1000).toISOString();
  const measured = `Measured ${utc(verdict.run.startedAt)} (${JOB} run ${verdict.run.id}).` + (verdict.restart
    ? ` The comparison last restarted at ${utc(verdict.restart.startedAt)}; new drops are reported once every trailing run uses the current measurement.` : "") +
    (verdict.restart?.lost.length ? ` Without a review just before that restart: ${verdict.restart.lost.map((flag) => `\`${flag}\``).join(", ")}.` : "");
  if (verdict.status === "clear") return `DEX liquidity drops without a review: none stands. ${measured}\n`;
  const amount = (flag: string, value: number | null) => value === null ? "not recorded"
    : flag.startsWith("chain-tvl-drop:") ? `$${Math.round(value).toLocaleString("en-US")}` : `${value} pools`;
  return [
    "The hourly DEX liquidity run reported these drops of more than 10%. A drop leaves this list when its level recovers or a dated review accepts it. " +
      `When the way liquidity is measured changes, the comparison starts again from the current level and an older drop is no longer compared. It then stays here as "${UNSETTLED}" until a person closes this issue.`,
    "",
    "| Drop | Level before | Last level | Runs in a row | Review |",
    "| --- | ---: | ---: | ---: | --- |",
    ...verdict.drops.map(({ flag, baseline, observed, runs, expiredReview, unsettled }) =>
      `| \`${flag}\` | ${amount(flag, baseline)} | ${amount(flag, observed)} | ${runs ?? "not recorded"} | ` +
      `${unsettled ? `earlier drop ${UNSETTLED}` : expiredReview ? `expired ${new Date(expiredReview).toISOString().slice(0, 10)}` : "none"} |`),
    ...verdict.carried,
    "",
    measured,
    "",
    "Check: compare the pools with an independent source and establish whether liquidity left or the reader lost pools. Never accept a drop without that evidence.",
    "Done when: every drop has recovered, its reader is fixed, or a dated review accepts it. The monitor then closes this issue. While a drop is no longer compared, close it by hand after the check.",
    "[Runbook](https://github.com/TokenBrice/pharos-watch/blob/main/docs/runbooks/review-renewal.md#dex-chain-tvl-dispositions)",
    "",
  ].join("\n");
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { "open-issue": { type: "string" }, out: { type: "string" } } });
  if (values.help) return console.log("Usage: node --import tsx scripts/ci/check-dex-drift-owner.ts --open-issue <body.md> --out <issue.md>\nRead-only. Prints standing, clear or unavailable.");
  const { "open-issue": issuePath, out } = values;
  if (typeof out !== "string" || !out || typeof issuePath !== "string" || !issuePath) throw new CliUsageError("Missing --open-issue or --out");
  let openIssue: string | null = null;
  try { openIssue = readFileSync(issuePath, "utf8"); } catch { /* Graded as issue-read-failed. */ }
  let rows: unknown = null;
  try { rows = createD1Client("stablecoin-db").query(MEASURED_RUNS_SQL); } catch { /* Graded as d1-read-failed. */ }
  const verdict = evaluateDexDriftOwner(rows, openIssue, Math.floor(Date.now() / 1000));
  writeFileSync(out, renderDexDriftOwner(verdict));
  console.log(verdict.status);
});
