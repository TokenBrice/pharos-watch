import { mapWithConcurrency } from "@shared/lib/concurrency";
import { IndependentAssuranceManifestSchema, independentAssuranceSourceTimestamp } from "@shared/lib/independent-assurance";
import { getLiveReserveAdapterValidationPolicy, parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { resolveLiveReserveSourceAgeBudget } from "@shared/lib/live-reserve-freshness";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { MANIFEST_SOURCES } from "../../shared/data/live-reserves/independent-assurance";
import { CliUsageError, parseCliInteger, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import {
  LIVE_RESERVE_ADAPTER_FETCHERS, LIVE_RESERVE_FRESHNESS_SEC, NEWER_UNREVIEWED_REPORT_WARNING_CODE,
  UNDATED_INDEX_REPORT_CANDIDATE_WARNING_CODE, type ReserveIndexReader,
} from "../lib/reserve-index-probe.mjs";

const DAY_SEC = 86_400;
const DEFAULT_LEAD_DAYS = 21;
const PROBE_CONCURRENCY = 3;
const PROBE_TIMEOUT_MS = 60_000;

/** Most actionable first; the report keeps this order. */
const STATUSES = [
  "newer-report-published", "expired", "period-desync", "undated-candidate", "index-probe-unavailable",
  // Only a read index can say that the issuer has published nothing newer.
  "expiring-soon-awaiting-issuer", "expiring-soon-index-not-read",
] as const;
type AssuranceStatus = (typeof STATUSES)[number];

export type AssuranceCoin = Pick<StablecoinMeta, "id" | "symbol" | "liveReservesConfig" | "proofOfReserves">;
type LiveConfig = NonNullable<AssuranceCoin["liveReservesConfig"]>;
interface BoundReport { product: string; coin: AssuranceCoin; config: LiveConfig; reportDate: string; asOfSec: number }
export interface IndexReading { state: "not-probed" | "reviewed-is-newest" | "newer" | "undated" | "unavailable"; detail?: string }
export interface AssuranceFinding { status: AssuranceStatus; product: string; stablecoinId: string; detail: string }

/** Outside text is untrusted: one bounded line without backticks stays inert inside a Markdown code span. */
const inert = (value: string) => `\`${value.replace(/[`\p{C}\s]+/gu, " ").trim().slice(0, 400)}\``;
const isoMinute = (sec: number) => `${new Date(sec * 1000).toISOString().slice(0, 16)}Z`;

/** Joins each active coin's live feed to the reviewed report it publishes. A manifest without a live feed has no clock to watch. */
export function bindAssuranceReports(coins: readonly AssuranceCoin[], manifests: Readonly<Record<string, unknown>>) {
  const bound: BoundReport[] = [];
  for (const coin of coins) {
    const config = coin.liveReservesConfig;
    if (!config) continue;
    const params: Record<string, unknown> = config.params ?? {};
    const product = typeof params.product === "string" ? params.product : coin.symbol.toUpperCase();
    const manifest = manifests[product] === undefined ? null : IndependentAssuranceManifestSchema.parse(manifests[product]);
    const primary = config.inputs.primary;
    // Tickers repeat across issuers, so an adapter that names no product must read the manifest's own index.
    if (manifest && (params.product !== undefined || ("url" in primary && primary.url === manifest.officialIndexUrl))) {
      bound.push({ product, coin, config, reportDate: manifest.reportDate, asOfSec: independentAssuranceSourceTimestamp(manifest) });
    } else if (config.adapter === "attestation-pdf-index") {
      const balanceDate = parseLiveReserveAdapterParams(config.adapter, config.params).reviewedReport?.balanceDate;
      if (balanceDate) bound.push({ product, coin, config, reportDate: balanceDate, asOfSec: Date.parse(`${balanceDate}T00:00:00Z`) / 1000 });
    }
  }
  const products = new Set(bound.map((row) => row.product));
  return { bound, unbound: Object.keys(manifests).filter((product) => !products.has(product)) };
}

/** Runs the production adapter, so discovery, hosts and date rules cannot drift from what the Worker accepts. */
export async function readOfficialIndex(report: BoundReport, fetchReserves: ReserveIndexReader, retries = 1): Promise<IndexReading> {
  const { coin, config, reportDate } = report;
  try {
    const { warnings = [], metadata } = await fetchReserves(coin as Parameters<ReserveIndexReader>[0], config, AbortSignal.timeout(PROBE_TIMEOUT_MS));
    const warning = (code: string) => warnings.find((row) => row.code === code)?.message;
    const newer = warning(NEWER_UNREVIEWED_REPORT_WARNING_CODE);
    if (newer) return { state: "newer", detail: newer };
    const undated = warning(UNDATED_INDEX_REPORT_CANDIDATE_WARNING_CODE);
    if (undated) return { state: "undated", detail: undated };
    if (metadata?.freshnessMode === "verified") return { state: "reviewed-is-newest" };
    // attestation-pdf-index: the newest link is not the reviewed report.
    const link = `${metadata?.reportDate ?? "undated"} ${metadata?.reportPdfUrl ?? "no report link matched"}`;
    if (!metadata?.reportPdfUrl) return { state: "unavailable", detail: link };
    if (metadata.reportDate == null) return { state: "undated", detail: link };
    return String(metadata.reportDate) > reportDate ? { state: "newer", detail: link }
      : { state: "unavailable", detail: `reviewed report missing from the index; newest is ${link}` };
  } catch (error) {
    if (retries > 0) return readOfficialIndex(report, fetchReserves, retries - 1);
    // Node reports every transport failure as "fetch failed"; the cause says which one.
    const { cause } = error instanceof Error ? error : {};
    return { state: "unavailable", detail: [error, cause].flatMap((row) => row instanceof Error ? [row.message] : []).join(": ") || String(error) };
  }
}

export function assessAssuranceReport(report: BoundReport, index: IndexReading, leadDays: number, nowSec: number) {
  const { coin, config, reportDate } = report;
  const latest = coin.proofOfReserves?.latestReport;
  const { evidence, backing } = V9_CANDIDATE_POLICY_V1.policy.semantic;
  // Each limit runs from the report its own evidence cites; the two can be different issues.
  const limits = [{
    name: "live reserve", reportDate,
    endsAtSec: report.asOfSec + resolveLiveReserveSourceAgeBudget(config.scoring?.maxSourceAgeSec,
      getLiveReserveAdapterValidationPolicy(config.adapter)?.maxSourceAgeSec, LIVE_RESERVE_FRESHNESS_SEC).sourceAgeBudgetSec,
  }];
  // A method without a scoring quality is a weak reading, which has no age limit.
  const methodQuality: Readonly<Record<string, unknown>> = backing.reserveScope.financialMethodQuality;
  if (latest?.periodEnd && methodQuality[latest.assuranceMethod] != null) limits.push({
    name: "Safety Score", reportDate: latest.periodEnd, endsAtSec: Date.parse(`${latest.periodEnd}T00:00:00Z`) / 1000 + evidence.evidenceExpiry.assuranceReportMaxAgeSec,
  });
  const describe = (rows: typeof limits) => rows.map(({ name, reportDate: evidenceDate, endsAtSec }) =>
    `${name} limit of the ${evidenceDate} report ${endsAtSec < nowSec ? "ended" : "ends"} ${isoMinute(endsAtSec)} (${((endsAtSec - nowSec) / DAY_SEC).toFixed(1)}d)`).join(", ");
  const findings: AssuranceFinding[] = [];
  const add = (status: AssuranceStatus, detail: string) => findings.push({ status, product: report.product, stablecoinId: coin.id, detail });

  if (index.state === "newer") add("newer-report-published", `${describe(limits)}. Index: ${inert(index.detail ?? "")}`);
  if (index.state === "undated") add("undated-candidate", inert(index.detail ?? ""));
  if (index.state === "unavailable") add("index-probe-unavailable", inert(index.detail ?? ""));
  if (latest?.periodEnd !== reportDate) add("period-desync", `live feed uses ${reportDate}, coin file cites ${latest?.periodEnd ?? "no dated report"}`);
  const expired = limits.filter(({ endsAtSec }) => endsAtSec < nowSec);
  const expiring = limits.filter(({ endsAtSec }) => endsAtSec >= nowSec && endsAtSec - nowSec <= leadDays * DAY_SEC);
  if (expired.length > 0) add("expired", describe(expired));
  if (expiring.length > 0 && index.state !== "newer") {
    add(index.state === "reviewed-is-newest" ? "expiring-soon-awaiting-issuer" : "expiring-soon-index-not-read", describe(expiring));
  }
  return { product: report.product, stablecoinId: coin.id, reportDate, index: index.state,
    limits: limits.map(({ endsAtSec, ...limit }) => ({ ...limit, endsAt: new Date(endsAtSec * 1000).toISOString() })), findings };
}

export function renderAssuranceReport(report: {
  leadDays: number; products: { index: IndexReading["state"] }[]; unbound: string[]; findings: AssuranceFinding[];
}): string {
  const probed = report.products.filter(({ index }) => index !== "not-probed");
  const unavailable = probed.filter(({ index }) => index === "unavailable").length;
  return [
    `${report.products.length} reviewed assurance reports checked, ${report.leadDays}-day lead. Official indexes: ${probed.length === 0 ? "not probed"
      : `${probed.length - unavailable} of ${probed.length} probes succeeded, ${unavailable} unavailable`}.`
      + (report.unbound.length > 0 ? ` Without a live feed: ${report.unbound.join(", ")}.` : ""),
    ...STATUSES.flatMap((status) => {
      const rows = report.findings.filter((finding) => finding.status === status);
      return rows.length === 0 ? [] : ["", `### ${status}`, "", ...rows.map((row) => `- ${row.product} (${row.stablecoinId}): ${row.detail}`)];
    }),
    "",
  ].join("\n");
}

const USAGE = `Usage: npm run check:assurance-freshness -- [--lead-days <days>] [--probe-indexes] [--product <product>] [--json]
Reports when each reviewed assurance report reaches its live reserve and Safety Score age limits.
  --lead-days <days>  Warn this many days ahead (default ${DEFAULT_LEAD_DAYS})
  --probe-indexes     Run each production adapter once to look for a newer report on the official index
  --product <name>    Check one product, for example RLUSD
  --json              Print the report as JSON
Read-only. Exits 0 when clean or only expiring soon, 1 on any other finding or a failure, 2 on usage errors.`;

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: {
    "lead-days": { type: "string" }, "probe-indexes": { type: "boolean" }, product: { type: "string" }, json: { type: "boolean" },
  } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const leadDays = values["lead-days"] === undefined ? DEFAULT_LEAD_DAYS
    : parseCliInteger(values["lead-days"], { name: "--lead-days", min: 0, max: 365 });
  const { bound, unbound } = bindAssuranceReports(ACTIVE_STABLECOINS, MANIFEST_SOURCES);
  const selected = values.product === undefined ? bound : bound.filter(({ product }) => product === values.product);
  if (selected.length === 0) throw new CliUsageError(`Unknown --product. Use one of: ${bound.map(({ product }) => product).join(", ")}`);
  const products = await mapWithConcurrency(selected, PROBE_CONCURRENCY, async (report) => assessAssuranceReport(report,
    values["probe-indexes"] === true ? await readOfficialIndex(report, LIVE_RESERVE_ADAPTER_FETCHERS[report.config.adapter]) : { state: "not-probed" },
    leadDays, Date.now() / 1000));
  const findings = products.flatMap((row) => row.findings);
  const report = { generatedAt: new Date().toISOString(), leadDays, products, unbound, findings };
  process.stdout.write(values.json === true ? `${JSON.stringify(report, null, 2)}\n` : renderAssuranceReport(report));
  if (findings.some(({ status }) => !status.startsWith("expiring-soon"))) process.exitCode = 1;
}, { label: "check:assurance-freshness", usage: USAGE });
