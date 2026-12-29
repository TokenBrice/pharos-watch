#!/usr/bin/env tsx
import {
  BCB_SELIC_RELAY_CACHE_KEY,
  buildBcbSelicRelayPayload,
  classifyBcbSelicObservation,
  tryBcbSelic,
  tryBcbSelicAnnualized,
  type BcbSelicRelayPayload,
} from "../src/lib/tbill-sources/bcb";
import type { BenchmarkResponseDiagnostic } from "../src/lib/tbill-sources/benchmark";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../../scripts/lib/cli-args.mjs";
import { createWorkerD1Client, sqlString } from "./lib/remote-d1";

const USAGE = `Usage: npx tsx worker/scripts/relay-bcb-selic.ts [--dry-run] [--workflow-run-id <id>] [--database <name>] [--local]
Reads official BCB SGS11 (then SGS1178) with the Worker's own parsers and admission gate, then
upserts the ${BCB_SELIC_RELAY_CACHE_KEY} D1 cache row and verifies it by readback.
--dry-run fetches, parses and validates only; it never touches D1.
`;

export const BCB_SELIC_RELAY_RETRY_DELAYS_MS: readonly number[] = [3_000, 10_000];

type SelicFetcher = typeof tryBcbSelic;
type Dependencies = {
  client?: { query<T>(sql: string): T[] };
  fetchers?: ReadonlyArray<readonly [BcbSelicRelayPayload["upstreamSeries"], SelicFetcher]>;
  nowSec?: () => number;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  stdout?: { write(text: string): unknown };
};

const DEFAULT_FETCHERS = [["bcb-selic", tryBcbSelic], ["bcb-selic-1178", tryBcbSelicAnnualized]] as const;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runBcbSelicRelay(argv: readonly string[], dependencies: Dependencies = {}): Promise<void> {
  const { values } = parseStrictCliArgs(argv, { options: {
    "dry-run": { type: "boolean" }, "workflow-run-id": { type: "string" },
    database: { type: "string" }, local: { type: "boolean" },
  } });
  const stdout = dependencies.stdout ?? process.stdout;
  if (writeCliHelpIfRequested(values, USAGE, stdout)) return;
  const workflowRunId = typeof values["workflow-run-id"] === "string" ? values["workflow-run-id"] : undefined;
  if (workflowRunId !== undefined && !/^[1-9]\d{0,19}$/.test(workflowRunId)) {
    throw new CliUsageError("--workflow-run-id must be a positive integer");
  }

  const retryDelaysMs = dependencies.retryDelaysMs ?? BCB_SELIC_RELAY_RETRY_DELAYS_MS;
  const sleep = dependencies.sleep ?? defaultSleep;
  const attempts: Array<BenchmarkResponseDiagnostic & { provider: string }> = [];
  let payload: BcbSelicRelayPayload | null = null;
  for (const [upstreamSeries, fetchSeries] of dependencies.fetchers ?? DEFAULT_FETCHERS) {
    let parsed: Awaited<ReturnType<SelicFetcher>> = null;
    for (let attemptIndex = 0; attemptIndex <= retryDelaysMs.length; attemptIndex += 1) {
      parsed = await fetchSeries(undefined, diagnostic => attempts.push({ provider: upstreamSeries, ...diagnostic }));
      if (parsed) break;
      const delayMs = retryDelaysMs[attemptIndex];
      if (delayMs !== undefined) {
        await sleep(delayMs);
      }
    }
    if (!parsed) continue;
    const fetchedAtSec = Math.floor(dependencies.nowSec?.() ?? Date.now() / 1000);
    const failure = classifyBcbSelicObservation(parsed.recordDate, fetchedAtSec);
    if (failure) {
      const last = attempts[attempts.length - 1];
      if (last?.provider === upstreamSeries) last.failure = failure;
      else attempts.push({ provider: upstreamSeries, status: null, contentType: null, bodyBytes: 0, parsed: true, recordDate: parsed.recordDate, failure });
      continue;
    }
    payload = buildBcbSelicRelayPayload({ upstreamSeries, ...parsed, fetchedAtSec, workflowRunId });
    break;
  }
  if (!payload) {
    // Writing nothing leaves the Worker on its retained fallback; never publish a partial or substitute rate.
    throw new Error(`bcb-selic-relay-no-admissible-observation ${JSON.stringify(attempts)}`);
  }

  const value = JSON.stringify(payload);
  if (values["dry-run"] === true) {
    stdout.write(`${JSON.stringify({ dryRun: true, key: BCB_SELIC_RELAY_CACHE_KEY, payload, attempts })}\n`);
    return;
  }
  const client = dependencies.client ?? createWorkerD1Client(
    typeof values.database === "string" ? values.database : "stablecoin-db",
    values.local === true ? "local" : "remote",
  );
  const key = sqlString(BCB_SELIC_RELAY_CACHE_KEY);
  // SAFETY: the key is a module constant and the value is schema-validated JSON, both quoted by sqlString; fetchedAtSec is a validated integer.
  client.query(`INSERT INTO cache (key, value, updated_at) VALUES (${key}, ${sqlString(value)}, ${payload.fetchedAtSec}) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  // SAFETY: the key is a module constant quoted by sqlString.
  const [row] = client.query<{ value: string; updated_at: number }>(`SELECT value, updated_at FROM cache WHERE key = ${key}`);
  if (row?.value !== value || Number(row.updated_at) !== payload.fetchedAtSec) {
    throw new Error(`bcb-selic-relay-readback-mismatch ${BCB_SELIC_RELAY_CACHE_KEY}`);
  }
  stdout.write(`${JSON.stringify({ written: true, key: BCB_SELIC_RELAY_CACHE_KEY, payload, attempts })}\n`);
}

runDirectCli(import.meta.url, () => runBcbSelicRelay(process.argv.slice(2)), { label: "relay-bcb-selic", usage: USAGE });
