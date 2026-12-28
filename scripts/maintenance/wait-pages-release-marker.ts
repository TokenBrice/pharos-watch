#!/usr/bin/env node

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import {
  assertCliUsage,
  parseCliInteger,
  parseStrictCliArgs,
  runDirectCli,
  writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";
import { parsePositiveInt, sleep } from "../lib/smoke-runtime.mjs";

const DEFAULT_ATTEMPTS = 24;
const DEFAULT_DELAY_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 8_000;
const USAGE = `Usage: node --import tsx scripts/maintenance/wait-pages-release-marker.ts [options]

Options:
  --url <url>                   Release marker URL to poll (required unless --write is set)
  --marker <path>               Expected local marker (default: out/__pharos_release.json)
  --attempts <count>            Poll attempts (default: 24)
  --delay-ms <ms>               Delay between attempts (default: 5000)
  --timeout-ms <ms>             Per-request timeout (default: 8000)
  --write <path>                Write out/__pharos_release.json with refresh & edition metadata
  --refresh-result <path>       Path to refresh-pages-release-data.ts result JSON (used with --write)
  --dataset-module <path>       Path to public-dataset-current.ts (default: src/lib/datasets/public-dataset-current.ts)
  --digests <path>              Path to data/digests.json (default: data/digests.json)
  -h, --help                    Show this help`;

export interface PagesReleaseMarker {
  commit: string;
  runId: string;
  runAttempt: string;
  createdAt: string;
  refreshedAt: string | null;
  refreshComplete: boolean;
  datasetEditionDate: string | null;
  latestDailyDigestDate: string | null;
  latestWeeklyDigestDate: string | null;
}

export function buildPagesReleaseMarker({
  commit,
  runId,
  runAttempt,
  refreshedAt = null,
  refreshResultPath,
  datasetModulePath = "src/lib/datasets/public-dataset-current.ts",
  digestsPath = "data/digests.json",
  now = new Date(),
}: {
  commit: string;
  runId: string;
  runAttempt: string;
  refreshedAt?: string | null;
  refreshResultPath?: string;
  datasetModulePath?: string;
  digestsPath?: string;
  now?: Date;
}): PagesReleaseMarker {
  let refreshComplete = false;
  if (refreshResultPath && existsSync(refreshResultPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(refreshResultPath, "utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as {
          digests?: { ok?: unknown };
          depegEvents?: { ok?: unknown };
          publicDatasets?: { ok?: unknown };
        };
        refreshComplete =
          record.digests?.ok === true
          && record.depegEvents?.ok === true
          && record.publicDatasets?.ok === true;
      }
    } catch {
      refreshComplete = false;
    }
  }

  let datasetEditionDate: string | null = null;
  if (existsSync(datasetModulePath)) {
    const currentDatasetModule = readFileSync(datasetModulePath, "utf8");
    const datasetMatch = /export const PUBLIC_DATASET_CURRENT_DATE\s*=\s*["']([^"']+)["']/.exec(currentDatasetModule);
    datasetEditionDate = datasetMatch?.[1]?.trim() || null;
  }

  let latestDailyDigestDate: string | null = null;
  let latestWeeklyDigestDate: string | null = null;
  if (existsSync(digestsPath)) {
    try {
      const digests: unknown = JSON.parse(readFileSync(digestsPath, "utf8"));
      if (Array.isArray(digests)) {
        for (const entry of digests) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const record = entry as { date?: unknown; digestType?: unknown };
          const date = typeof record.date === "string" ? record.date.trim() : "";
          if (!date) continue;
          const isWeekly = record.digestType === "weekly" || date.endsWith("-weekly");
          if (isWeekly) {
            if (latestWeeklyDigestDate === null || date > latestWeeklyDigestDate) {
              latestWeeklyDigestDate = date;
            }
          } else if (record.digestType === "daily" || !date.endsWith("-weekly")) {
            if (latestDailyDigestDate === null || date > latestDailyDigestDate) {
              latestDailyDigestDate = date;
            }
          }
        }
      }
    } catch {
      latestDailyDigestDate = null;
      latestWeeklyDigestDate = null;
    }
  }

  const trimmedRefreshedAt = typeof refreshedAt === "string" ? refreshedAt.trim() : "";
  return {
    commit: commit.trim(),
    runId: runId.trim(),
    runAttempt: runAttempt.trim(),
    createdAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    refreshedAt: trimmedRefreshedAt || null,
    refreshComplete,
    datasetEditionDate,
    latestDailyDigestDate,
    latestWeeklyDigestDate,
  };
}

interface ReleaseMarkerArgs {
  attempts: number;
  datasetModulePath: string;
  delayMs: number;
  digestsPath: string;
  help: boolean;
  markerPath: string;
  refreshResultPath: string;
  timeoutMs: number;
  url: string;
  writePath: string;
}

export function parseReleaseMarkerArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ReleaseMarkerArgs {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      attempts: { type: "string" },
      "dataset-module": { type: "string" },
      "delay-ms": { type: "string" },
      digests: { type: "string" },
      marker: { type: "string" },
      "refresh-result": { type: "string" },
      "timeout-ms": { type: "string" },
      url: { type: "string" },
      write: { type: "string" },
    },
  });
  const args = {
    attempts: parsePositiveInt(env.PHAROS_RELEASE_MARKER_ATTEMPTS, DEFAULT_ATTEMPTS),
    datasetModulePath:
      typeof values["dataset-module"] === "string"
        ? values["dataset-module"]
        : "src/lib/datasets/public-dataset-current.ts",
    delayMs: parsePositiveInt(env.PHAROS_RELEASE_MARKER_DELAY_MS, DEFAULT_DELAY_MS),
    digestsPath: typeof values.digests === "string" ? values.digests : "data/digests.json",
    help: values.help === true,
    markerPath:
      typeof values.marker === "string"
        ? values.marker
        : (env.PHAROS_RELEASE_MARKER_PATH ?? "out/__pharos_release.json"),
    refreshResultPath: typeof values["refresh-result"] === "string" ? values["refresh-result"].trim() : "",
    timeoutMs: parsePositiveInt(env.PHAROS_RELEASE_MARKER_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    url: typeof values.url === "string" ? values.url.trim() : "",
    writePath: typeof values.write === "string" ? values.write.trim() : "",
  };
  if (typeof values.attempts === "string") {
    args.attempts = parseCliInteger(values.attempts, { name: "--attempts", min: 1 });
  }
  if (typeof values["delay-ms"] === "string") {
    args.delayMs = parseCliInteger(values["delay-ms"], { name: "--delay-ms", min: 0 });
  }
  if (typeof values["timeout-ms"] === "string") {
    args.timeoutMs = parseCliInteger(values["timeout-ms"], { name: "--timeout-ms", min: 1 });
  }
  return args;
}

interface ExpectedMarkerIdentity {
  commit: string;
  runAttempt: string;
  runId: string;
}

async function loadExpectedMarker(markerPath: string): Promise<ExpectedMarkerIdentity> {
  const marker: unknown = JSON.parse(await readFile(markerPath, "utf8"));
  const record: Record<string, unknown> =
    marker !== null && typeof marker === "object" && !Array.isArray(marker)
      ? (marker as Record<string, unknown>)
      : {};
  const commit = typeof record.commit === "string" ? record.commit.trim() : "";
  if (!commit) {
    throw new Error(`Release marker ${markerPath} is missing a commit field`);
  }
  const runId = typeof record.runId === "string" ? record.runId.trim() : "";
  const runAttempt = typeof record.runAttempt === "string" ? record.runAttempt.trim() : "";
  return { commit, runId, runAttempt };
}

async function fetchMarker(
  rawUrl: string,
  commit: string,
  attempt: number,
  timeoutMs: number,
): Promise<{ body: Record<string, unknown> | null; response: Response; text: string }> {
  const url = new URL(rawUrl);
  url.searchParams.set("expected", commit);
  url.searchParams.set("attempt", String(attempt));
  url.searchParams.set("cache", String(Date.now()));
  const response = await fetch(url, {
    cache: "no-store",
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    // The status and body prefix below are enough to diagnose a non-JSON edge response.
  }
  return { body, response, text };
}

export async function run(argv = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env) {
  const args = parseReleaseMarkerArgs(argv, env);
  if (writeCliHelpIfRequested(args, USAGE)) return;

  if (args.writePath) {
    const commit = env.GITHUB_SHA?.trim() ?? "";
    const runId = env.GITHUB_RUN_ID?.trim() ?? "";
    const runAttempt = env.GITHUB_RUN_ATTEMPT?.trim() ?? "";
    assertCliUsage(commit !== "", "GITHUB_SHA is required for --write");
    const marker = buildPagesReleaseMarker({
      commit,
      runId,
      runAttempt,
      refreshedAt: env.REFRESHED_AT ?? null,
      refreshResultPath: args.refreshResultPath || undefined,
      datasetModulePath: args.datasetModulePath,
      digestsPath: args.digestsPath,
    });
    writeFileSync(args.writePath, `${JSON.stringify(marker)}\n`, "utf8");
    if (env.GITHUB_OUTPUT) {
      appendFileSync(
        env.GITHUB_OUTPUT,
        `run_id=${marker.runId}\nrun_attempt=${marker.runAttempt}\nrefresh_complete=${marker.refreshComplete ? "true" : "false"}\n`,
        "utf8",
      );
    }
    console.log(
      `[release-marker] WROTE ${args.writePath} commit=${marker.commit} run=${marker.runId || "(none)"}#${marker.runAttempt || "(none)"} refreshComplete=${marker.refreshComplete}`,
    );
    return;
  }

  assertCliUsage(args.url !== "", "--url is required");

  const expected = await loadExpectedMarker(args.markerPath);
  let lastDetail = "not attempted";
  for (let attempt = 1; attempt <= args.attempts; attempt += 1) {
    try {
      const result = await fetchMarker(args.url, expected.commit, attempt, args.timeoutMs);
      const liveCommit = typeof result.body?.commit === "string" ? result.body.commit.trim() : "";
      const liveRunId = typeof result.body?.runId === "string" ? result.body.runId.trim() : "";
      const liveRunAttempt = typeof result.body?.runAttempt === "string" ? result.body.runAttempt.trim() : "";
      const commitMatches = liveCommit === expected.commit;
      const runIdMatches = !expected.runId || liveRunId === expected.runId;
      const runAttemptMatches = !expected.runAttempt || liveRunAttempt === expected.runAttempt;
      if (result.response.ok && commitMatches && runIdMatches && runAttemptMatches) {
        console.log(
          `[release-marker] OK ${args.url} commit=${liveCommit}`
          + (expected.runId ? ` run=${liveRunId}#${liveRunAttempt || "(none)"}` : ""),
        );
        return;
      }
      lastDetail = `HTTP ${result.response.status}, commit=${liveCommit || "(missing)"}`
        + (expected.runId ? `, run=${liveRunId || "(missing)"}#${liveRunAttempt || "(missing)"}` : "")
        + `, body=${result.text.slice(0, 120)}`;
    } catch (error) {
      lastDetail = error instanceof Error ? error.message : String(error);
    }

    console.log(`[release-marker] waiting (${attempt}/${args.attempts}): ${lastDetail}`);
    if (attempt < args.attempts) await sleep(args.delayMs);
  }

  const expectedLabel = expected.runId
    ? `${expected.commit} (run ${expected.runId}#${expected.runAttempt || "(any)"})`
    : expected.commit;
  throw new Error(`Timed out waiting for ${args.url} to serve ${expectedLabel}: ${lastDetail}`);
}

runDirectCli(import.meta.url, () => run(), { label: "release-marker", usage: USAGE });
