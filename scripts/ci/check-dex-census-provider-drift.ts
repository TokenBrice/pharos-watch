#!/usr/bin/env node

/**
 * Flag persisted `dex_deployment_outcomes` rows whose provider set contradicts
 * the live discovery registry.
 *
 * A census row's `provider_set_json` is a snapshot of a registry fact. An empty
 * set means "no registered token-pool provider supported this chain when the row
 * was written"; a non-empty set names providers that were registered for that
 * identity then. Once discovery coverage for that chain ships (or the registry
 * stops resolving a named provider for the identity), the row keeps asserting
 * the old scope until the windowed crawl rotates back to that deployment — days
 * for a many-chain footprint. `classifyDexPlaceholderCoverage` no longer
 * publishes such a row as current evidence (it is superseded), but the
 * contradicted row itself is still a stale artifact worth surfacing: it is the
 * signal that a registry change has not yet been exercised against a deployment.
 *
 * The census lives in production D1, so this check reads a dump instead of the
 * database:
 *
 *   cd worker && npx wrangler d1 execute stablecoin-db --remote --json \
 *     --command "SELECT stablecoin_id, chain, contract_address, outcome, \
 *       provider_set_json, reason, observed_at FROM dex_deployment_outcomes" \
 *     > /tmp/dex-census.json
 *   npm run check:dex-census-provider-drift -- --rows=/tmp/dex-census.json
 */

import { readFileSync } from "node:fs";
import {
  getDexDiscoveryProviders,
  isCensusProviderSetSupersededByRegistry,
} from "@shared/lib/dex-deployment-coverage";
import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isRecord } from "@shared/lib/type-guards";
import {
  parseStrictCliArgs,
  requireCliString,
  runCliEntrypoint,
  writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";
import { reportViolations } from "../lib/report-violations.mts";
import { decodeD1Envelopes } from "../lib/remote-d1";
import { isDirectRun } from "../lib/smoke-runtime.mjs";

const USAGE: string = `Usage: npm run check:dex-census-provider-drift -- --rows=<dump.json>

Flags dex_deployment_outcomes rows whose persisted provider set the live
getDexDiscoveryProviders() registry no longer resolves for the deployment.

Options:
      --rows   Path to a wrangler "d1 execute --json" dump (or a bare JSON array)
      --json   Print the findings as JSON instead of a report
  -h, --help   Show this help`;

export interface DexCensusProviderRow {
  stablecoinId: string;
  chain: string;
  address: string;
  outcome: string;
  reason: string;
  observedAt: number | null;
  persistedProviders: readonly string[] | null;
}

export interface DexCensusProviderDrift {
  stablecoinId: string;
  chain: string;
  address: string;
  outcome: string;
  reason: string;
  observedAt: number | null;
  persistedProviders: readonly string[];
  liveProviders: readonly string[];
}

export interface DexCensusProviderDriftReport {
  scannedRowCount: number;
  trackedRowCount: number;
  drift: DexCensusProviderDrift[];
  /** Rows a reviewed provider addition superseded, inside its rotation allowance. */
  pending: DexCensusProviderDrift[];
}

/**
 * Reviewed provider additions the rotation is still working through. A row
 * observed before `addedAt` that lacks only this provider is pending until
 * `allowedUntil`; from that date it fails again. A row observed later always
 * fails: the registry already named the provider when it was written. This
 * changes only what fails here. Readers still classify the row themselves.
 */
const REVIEWED_PROVIDER_ADDITIONS = [
  // Live D1 check on 2026-12-31 found 15 tracked rows still awaiting rotation across all four chains (#2945).
  { chain: "ton", provider: "geckoterminal", addedAt: "2026-12-29T11:37:14Z", allowedUntil: "2027-01-25T00:00:00Z" },
  { chain: "fraxtal", provider: "coingecko", addedAt: "2026-12-29T11:37:14Z", allowedUntil: "2027-01-25T00:00:00Z" },
  { chain: "fraxtal", provider: "geckoterminal", addedAt: "2026-12-29T11:37:14Z", allowedUntil: "2027-01-25T00:00:00Z" },
  { chain: "monad", provider: "curve", addedAt: "2026-11-28T10:35:07Z", allowedUntil: "2027-01-25T00:00:00Z" },
  { chain: "plasma", provider: "curve", addedAt: "2026-12-21T23:01:18Z", allowedUntil: "2027-01-25T00:00:00Z" },
] as const;

function awaitsRotation({ chain, address, observedAt }: DexCensusProviderRow, persisted: readonly string[], nowMs: number): boolean {
  if (observedAt === null || !Number.isInteger(observedAt) || observedAt <= 0) return false;
  const additions = REVIEWED_PROVIDER_ADDITIONS.filter((addition) =>
    chain === addition.chain && observedAt * 1000 < Date.parse(addition.addedAt) &&
    nowMs < Date.parse(addition.allowedUntil) && !persisted.includes(addition.provider));
  const completed = [...persisted, ...additions.map((addition) => addition.provider)];
  return additions.length > 0 && new Set(completed).size === completed.length &&
    !isCensusProviderSetSupersededByRegistry(chain, address, completed);
}

/** Accept both a wrangler `--json` envelope and a bare row array. */
export function extractCensusRows(payload: unknown): DexCensusProviderRow[] {
  const rawRows = Array.isArray(payload) && payload.every((entry) =>
    !isRecord(entry) || !["success", "results", "result", "error", "errors"].some((key) => key in entry));
  const candidates = rawRows ? payload : decodeD1Envelopes(payload).flatMap((envelope) => envelope.results);

  const rows: DexCensusProviderRow[] = [];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) throw new Error("dex-census-row-invalid");
    const { stablecoin_id: stablecoinId, chain, contract_address: address, outcome, reason, observed_at: observedAt } = candidate;
    if (typeof stablecoinId !== "string" || !stablecoinId.trim() ||
        typeof chain !== "string" || !chain.trim() || typeof address !== "string" || !address.trim() ||
        typeof outcome !== "string" || typeof reason !== "string" ||
        (observedAt !== null && (typeof observedAt !== "number" || !Number.isFinite(observedAt)))) {
      throw new Error("dex-census-row-invalid");
    }
    let persistedProviders: unknown;
    try {
      if (typeof candidate.provider_set_json !== "string") throw new Error("provider-set-unavailable");
      persistedProviders = JSON.parse(candidate.provider_set_json);
    } catch {
      throw new Error("dex-census-provider-set-invalid");
    }
    if (!Array.isArray(persistedProviders) || !persistedProviders.every((entry) => typeof entry === "string")) {
      throw new Error("dex-census-provider-set-invalid");
    }
    rows.push({
      stablecoinId,
      chain,
      address,
      outcome,
      reason,
      observedAt,
      persistedProviders,
    });
  }
  return rows;
}

function trackedDeploymentKeys(): Set<string> {
  const keys = new Set<string>();
  for (const meta of ACTIVE_STABLECOINS) {
    for (const deployment of [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])]) {
      keys.add(`${meta.id}|${canonicalExitRouteAssetKey(deployment.chain, deployment.address)}`);
    }
  }
  return keys;
}

/**
 * A row drifts when it persists a provider set the live registry no longer
 * resolves for the deployment. Rows for deployments that are no longer tracked
 * are orphans that never reach a published census, so they are counted but
 * never reported.
 */
export function findDexCensusProviderDrift(
  rows: readonly DexCensusProviderRow[],
  trackedKeys: ReadonlySet<string> = trackedDeploymentKeys(),
  nowMs = Date.now(),
): DexCensusProviderDriftReport {
  const drift: DexCensusProviderDrift[] = [];
  const pending: DexCensusProviderDrift[] = [];
  let trackedRowCount = 0;
  for (const row of rows) {
    const key = `${row.stablecoinId}|${canonicalExitRouteAssetKey(row.chain, row.address)}`;
    if (!trackedKeys.has(key)) continue;
    trackedRowCount++;
    if (row.persistedProviders == null) continue;
    if (!isCensusProviderSetSupersededByRegistry(row.chain, row.address, row.persistedProviders)) continue;
    (awaitsRotation(row, row.persistedProviders, nowMs) ? pending : drift).push({
      stablecoinId: row.stablecoinId,
      chain: row.chain,
      address: row.address,
      outcome: row.outcome,
      reason: row.reason,
      observedAt: row.observedAt,
      persistedProviders: row.persistedProviders,
      liveProviders: getDexDiscoveryProviders(row.chain, row.address),
    });
  }
  drift.sort(
    (left, right) =>
      left.stablecoinId.localeCompare(right.stablecoinId) || left.chain.localeCompare(right.chain),
  );
  return { scannedRowCount: rows.length, trackedRowCount, drift, pending };
}

export function formatDrift(entry: DexCensusProviderDrift): string {
  const observed = entry.observedAt == null ? "unknown" : new Date(entry.observedAt * 1000).toISOString();
  return `${entry.stablecoinId} ${entry.chain}:${entry.address} persists [${entry.persistedProviders.join(", ")}] while the registry resolves [${entry.liveProviders.join(", ")}] (outcome=${entry.outcome}, observedAt=${observed})`;
}

export function runDexCensusProviderDriftCheck(
  argv: readonly string[] = process.argv.slice(2),
): number {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      rows: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return 0;

  const rowsPath = requireCliString(values.rows, "--rows");
  const report = findDexCensusProviderDrift(
    extractCensusRows(JSON.parse(readFileSync(rowsPath, "utf8")) as unknown),
  );

  if (values.json === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.drift.length > 0 ? 1 : 0;
  }

  process.stdout.write(`Census coverage: ${report.scannedRowCount} rows, ${report.trackedRowCount} tracked deployments.\n`);
  for (const entry of report.pending) process.stdout.write(`Pending rotation: ${formatDrift(entry)}\n`);
  return reportViolations({
    label: "dex census provider drift",
    heading: "Census rows contradicted by the live discovery registry",
    violations: report.drift.map((entry) => formatDrift(entry)),
    hint: "The registry resolves a different provider set than each row names. The windowed crawl overwrites it on its next rotation; delete the row to force an immediate re-census.",
    scannedCount: report.trackedRowCount,
  });
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  void runCliEntrypoint(
    () => {
      process.exitCode = runDexCensusProviderDriftCheck();
    },
    { label: "dex-census-provider-drift", usage: USAGE },
  );
}
