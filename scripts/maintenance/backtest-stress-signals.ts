#!/usr/bin/env tsx

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { DEWS_THREAT_BANDS } from "@shared/lib/dews-config";
import { isRecord } from "@shared/lib/type-guards";
import {
  CliUsageError,
  parseStrictCliArgs,
  runCliEntrypoint,
  writeCliHelpIfRequested,
  writeFileResolved,
} from "../lib/cli-args.mjs";

const USAGE = `Usage: npm run backtest:stress-signals -- [options]

Offline DEWS and depeg-event stress-anchor backtest scaffold. No network or D1 mutation.

Options:
  --list-anchors     Print the locked anchor cohort and calm controls
  --events-json <p>  Exported depeg_events/dews rows (JSON or local read-only SQLite snapshot)
  --json             Emit machine-readable JSON instead of Markdown
  --out <path>       Write the rendered output to a local file
  -h, --help         Show this help`;

const DAY_SECONDS = 86_400;

export const STRESS_LOOKBACK_DAYS = 14;

export interface StressAnchor {
  id: string;
  stablecoinId: string;
  title: string;
  sourcePath: string;
  eventStartISO: string;
  eventEndISO: string;
  onsetAt: number;
  resolvedAt: number;
  peakDeviationBps: number;
  outcome: string;
  verificationNote: string;
}

export interface StressNegativeControl {
  id: string;
  stablecoinId: string;
  title: string;
  sourcePath: string;
  windowStartISO: string;
  windowEndISO: string;
  windowStartAt: number;
  windowEndAt: number;
  peakDeviationBps: number;
  verificationNote: string;
}

function utcDayStartSec(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 1000);
}

function anchor(
  id: string,
  stablecoinId: string,
  title: string,
  sourcePath: string,
  eventStartISO: string,
  eventEndISO: string,
  peakDeviationBps: number,
  outcome: string,
): StressAnchor {
  return Object.freeze({
    id,
    stablecoinId,
    title,
    sourcePath,
    eventStartISO,
    eventEndISO,
    onsetAt: utcDayStartSec(eventStartISO),
    resolvedAt: utcDayStartSec(eventEndISO),
    peakDeviationBps,
    outcome,
    verificationNote:
      "Day-precision anchor derived from the cited case study eventWindow; not an exact intraday depeg onset.",
  });
}

/**
 * Locked historical anchor cohort. Values are copied from the cited
 * `src/lib/case-studies/*.json` files (the actual case-study source in this
 * repository; `shared/data/case-studies/` does not exist here). `data/failure-
 * scenarios.json` contains forward-looking hypothetical scenarios without
 * historical dates, so it is not used to invent timed anchors.
 */
export const STRESS_ANCHORS: readonly StressAnchor[] = Object.freeze([
  anchor(
    "usdc-svb-2023",
    "usdc-circle",
    "USDC and the Silicon Valley Bank weekend",
    "src/lib/case-studies/usdc-svb-2023.json",
    "2023-03-10",
    "2023-03-13",
    1300,
    "survived",
  ),
  anchor(
    "usde-oracle-2025",
    "usde-ethena",
    "USDe and the October 2025 Binance oracle print",
    "src/lib/case-studies/usde-oracle-2025.json",
    "2025-10-10",
    "2025-10-11",
    3500,
    "survived",
  ),
  anchor(
    "fdusd-sun-fdt-2025",
    "fdusd-first-digital",
    "FDUSD and the insolvency tweet",
    "src/lib/case-studies/fdusd-sun-fdt-2025.json",
    "2025-04-02",
    "2025-04-09",
    1300,
    "wounded",
  ),
  anchor(
    "dai-black-thursday",
    "dai-makerdao",
    "Dai: Black Thursday and the PSM dependency (March 2023 pass-through)",
    "src/lib/case-studies/dai-black-thursday.json",
    "2023-03-11",
    "2023-03-13",
    1500,
    "survived",
  ),
  anchor(
    "usr-resolv-2026",
    "usr-resolv",
    "Resolv USD: when one key minted eighty million",
    "src/lib/case-studies/usr-resolv-2026.json",
    "2026-03-22",
    "2026-04-27",
    9025,
    "died",
  ),
  anchor(
    "apxusd-dat-collateral",
    "apxusd-apyx",
    "apxUSD and the Bitcoin-treasury collateral chain",
    "src/lib/case-studies/apxusd-dat-collateral.json",
    "2026-06-02",
    "2026-06-18",
    1352,
    "wounded",
  ),
]);

export const STRESS_NEGATIVE_CONTROLS: readonly StressNegativeControl[] = Object.freeze([
  Object.freeze({
    id: "buidl-calm-window",
    stablecoinId: "buidl-blackrock",
    title: "BUIDL: the tokenized T-bill that held",
    sourcePath: "src/lib/case-studies/buidl-tokenized-tbill-2025.json",
    windowStartISO: "2024-03-20",
    windowEndISO: "2025-03-13",
    windowStartAt: utcDayStartSec("2024-03-20"),
    windowEndAt: utcDayStartSec("2025-03-13"),
    peakDeviationBps: 0,
    verificationNote:
      "Calm negative control from the cited case study (survived, zero peak deviation); daily DEWS history must cover the full window before false-positive days are scored.",
  }),
]);

export interface DepegEventRow {
  stablecoinId: string;
  startedAt: number;
  endedAt: number | null;
  peakDeviationBps: number | null;
}

export interface StressSignalRow {
  stablecoinId: string;
  observedAt: number | null;
  score: number | null;
  band: string | null;
}

export interface StressEventsInput {
  depegEvents?: readonly DepegEventRow[] | null;
  dews?: readonly StressSignalRow[] | null;
}

interface WindowEvaluation {
  availability: "available" | "partial" | "unavailable";
  reasons: string[];
  observedDays: number;
  expectedDays: number;
}

interface AnchorResult {
  id: string;
  stablecoinId: string;
  title: string;
  sourcePath: string;
  onsetAt: number;
  resolvedAt: number;
  peakDeviationBps: number;
  eventMatched: boolean | null;
  dews: {
    detected: boolean | null;
    leadTimeDays: number | null;
    firstAlertBand: string | null;
    alertDays: number;
    evaluation: WindowEvaluation;
  };
}

interface NegativeControlResult {
  id: string;
  stablecoinId: string;
  title: string;
  sourcePath: string;
  windowStartAt: number;
  windowEndAt: number;
  falsePositiveSignalDays: number | null;
  observedAlertDays: number;
  depegEventOverlaps: number | null;
  evaluation: WindowEvaluation;
}

export interface StressBacktestReport {
  anchors: AnchorResult[];
  negativeControls: NegativeControlResult[];
  summary: {
    lookbackDays: number;
    anchorCount: number;
    depegEventInputRows: number | null;
    dewsInputRows: number | null;
    depegEventMatchedAnchors: number | null;
    dewsEvaluableAnchors: number;
    dewsDetectedAnchors: number;
    dewsDetectionRate: number | null;
    falseNegativeIncidents: number;
    leadTimeDaysP50: number | null;
    leadTimeDaysP90: number | null;
    negativeControlCount: number;
    evaluableNegativeControls: number;
    observedNegativeControlDays: number;
    negativeControlFalsePositiveDays: number | null;
    negativeControlFalsePositiveEvents: number | null;
    negativeControlAlertDaysObserved: number;
    skippedMissingClockRows: number;
  };
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function utcSeconds(value: unknown): number | null {
  const numeric = finiteNumber(value);
  if (numeric !== null) return Math.abs(numeric) >= 1e12 ? Math.floor(numeric / 1000) : Math.floor(numeric);
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

function firstValue(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  return undefined;
}

function bandFromScore(score: number | null): string | null {
  if (score === null) return null;
  return DEWS_THREAT_BANDS.find((band) => score <= band.upper)?.band ?? "DANGER";
}

function normalizeDepegEvent(row: Record<string, unknown>): DepegEventRow | null {
  const stablecoinId = firstString(row, ["stablecoinId", "stablecoin_id", "coinId"]);
  const startedAt = utcSeconds(firstValue(row, ["startedAt", "started_at", "start"]));
  if (!stablecoinId || startedAt === null) return null;
  const endedAt = utcSeconds(firstValue(row, ["endedAt", "ended_at", "end"]));
  const peak = finiteNumber(firstValue(row, ["peakDeviationBps", "peak_deviation_bps", "peakBps"]));
  return {
    stablecoinId,
    startedAt,
    endedAt,
    peakDeviationBps: peak === null ? null : Math.abs(peak),
  };
}

function normalizeDewsRow(row: Record<string, unknown>): StressSignalRow | null {
  const stablecoinId = firstString(row, ["stablecoinId", "stablecoin_id", "coinId"]);
  if (!stablecoinId) return null;
  const observedAt = utcSeconds(firstValue(row, [
    "observedAt",
    "observed_at",
    "computedAt",
    "computed_at",
  ]));
  const score = finiteNumber(firstString(row, ["score"]) ?? row.score);
  const band = firstString(row, ["band", "threatBand"]) ?? bandFromScore(score);
  return { stablecoinId, observedAt, score, band };
}

function rowsFromArray(rows: readonly unknown[]): StressEventsInput {
  const depegEvents: DepegEventRow[] = [];
  const dews: StressSignalRow[] = [];
  const visit = (list: readonly unknown[]): void => {
    for (const raw of list) {
      if (!isRecord(raw)) continue;
      if (Array.isArray(raw.results)) {
        visit(raw.results);
        continue;
      }
      const hasEventMarkers = ["startedAt", "started_at", "endedAt", "ended_at", "direction", "peakDeviationBps", "peak_deviation_bps"]
        .some((key) => raw[key] !== undefined);
      const hasDewsMarkers = ["band", "score", "observedAt", "observed_at", "snapshotDate", "snapshot_date", "signals_json"]
        .some((key) => raw[key] !== undefined);
      if (hasEventMarkers && !hasDewsMarkers) {
        const event = normalizeDepegEvent(raw);
        if (event) depegEvents.push(event);
      } else if (hasDewsMarkers) {
        const signal = normalizeDewsRow(raw);
        if (signal) dews.push(signal);
      } else {
        const event = normalizeDepegEvent(raw);
        if (event) depegEvents.push(event);
        else {
          const signal = normalizeDewsRow(raw);
          if (signal) dews.push(signal);
        }
      }
    }
  };
  visit(rows);
  return {
    depegEvents: depegEvents.length > 0 ? depegEvents : null,
    dews: dews.length > 0 ? dews : null,
  };
}

function parseStressEventsInputInner(raw: unknown): StressEventsInput {
  if (Array.isArray(raw)) return rowsFromArray(raw);
  if (!isRecord(raw)) throw new CliUsageError("Stress events input must be a JSON object or array");
  if (isRecord(raw.data)) return parseStressEventsInputInner(raw.data);
  const eventKeys = ["depegEvents", "depeg_events", "events", "depegRows", "depeg_rows"];
  const dewsKeys = ["dews", "dewsRows", "dews_rows", "stressSignals", "stress_signals", "stress_signals_latest", "stress_signal_history"];
  const eventKey = eventKeys.find((key) => Object.hasOwn(raw, key));
  const dewsKey = dewsKeys.find((key) => Object.hasOwn(raw, key));
  const hasResults = Object.hasOwn(raw, "results");
  if (eventKey === undefined && dewsKey === undefined && !hasResults) return rowsFromArray([raw]);
  const absorb = (value: unknown, label: string): StressEventsInput => {
    if (value === null || value === undefined) return {};
    if (Array.isArray(value)) {
      return rowsFromArray(value);
    }
    if (isRecord(value) && Array.isArray(value.results)) {
      return rowsFromArray(value.results);
    }
    throw new CliUsageError(`Stress events ${label} must be a row array or D1 results envelope`);
  };
  if (eventKey !== undefined || dewsKey !== undefined) {
    const eventParsed = eventKey !== undefined ? absorb(raw[eventKey], eventKey) : null;
    const dewsParsed = dewsKey !== undefined ? absorb(raw[dewsKey], dewsKey) : null;
    return {
      depegEvents: eventKey !== undefined ? (eventParsed?.depegEvents ?? []) : null,
      dews: dewsKey !== undefined ? (dewsParsed?.dews ?? []) : null,
    };
  }
  const resultsParsed = absorb(raw.results, "results");
  return {
    depegEvents: resultsParsed.depegEvents ?? null,
    dews: resultsParsed.dews ?? null,
  };
}

export function parseStressEventsInput(raw: unknown): StressEventsInput {
  const parsed = parseStressEventsInputInner(raw);
  const rows = (parsed.depegEvents?.length ?? 0) + (parsed.dews?.length ?? 0);
  if (rows === 0) {
    throw new CliUsageError("Stress events input contains no depeg_events or DEWS rows");
  }
  return parsed;
}

function percentileNearestRank(values: readonly number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.max(0, rank - 1)] ?? null;
}

function isAlertBand(band: string | null): boolean {
  return band === "ALERT" || band === "WARNING" || band === "DANGER";
}

function evaluateWindow(
  rows: readonly StressSignalRow[],
  stablecoinId: string,
  windowStart: number,
  windowEnd: number,
): {
  evaluation: WindowEvaluation;
  alerts: StressSignalRow[];
  observedAtValues: number[];
} {
  const firstDay = Math.ceil(windowStart / DAY_SECONDS) * DAY_SECONDS;
  const cutoffDay = Math.floor(windowEnd / DAY_SECONDS) * DAY_SECONDS;
  const expectedDays = Math.max(0, (cutoffDay - firstDay) / DAY_SECONDS);
  const coinRows = rows.filter((row) => row.stablecoinId === stablecoinId);
  const clocklessRows = coinRows.filter((row) => row.observedAt === null);
  const scoped = coinRows.filter((row) =>
    row.observedAt !== null &&
    row.band !== null &&
    row.observedAt >= windowStart &&
    row.observedAt <= windowEnd,
  );
  const observedDays = new Set(scoped.map((row) => Math.floor(row.observedAt! / DAY_SECONDS) * DAY_SECONDS));
  const priorDayCount = [...observedDays].filter((day) => day < cutoffDay).length;
  const complete = expectedDays > 0 && priorDayCount === expectedDays;
  const reasons = complete
    ? []
    : coinRows.length === 0
      ? ["history-unavailable"]
      : [
          ...(clocklessRows.length > 0 ? ["observation-clock-unavailable"] : []),
          ...(priorDayCount < expectedDays ? ["incomplete-daily-history"] : []),
          ...(scoped.length === 0 && clocklessRows.length === 0 ? ["no-clock-readable-rows"] : []),
        ];
  return {
    evaluation: {
      availability: complete ? "available" : scoped.length > 0 ? "partial" : "unavailable",
      reasons,
      observedDays: observedDays.size,
      expectedDays,
    },
    alerts: scoped
      .filter((row) => isAlertBand(row.band))
      .sort((left, right) => left.observedAt! - right.observedAt!),
    observedAtValues: scoped
      .map((row) => row.observedAt!)
      .sort((left, right) => left - right),
  };
}

export function computeStressBacktest(
  input: StressEventsInput,
  anchors: readonly StressAnchor[] = STRESS_ANCHORS,
  controls: readonly StressNegativeControl[] = STRESS_NEGATIVE_CONTROLS,
): StressBacktestReport {
  const depegEvents = input.depegEvents ?? null;
  const dews = input.dews ?? null;
  const anchorResults: AnchorResult[] = anchors.map((entry) => {
    const windowStart = entry.onsetAt - STRESS_LOOKBACK_DAYS * DAY_SECONDS;
    const eventMatched = depegEvents === null
      ? null
      : depegEvents.some((event) =>
        event.stablecoinId === entry.stablecoinId &&
        event.startedAt <= entry.resolvedAt + DAY_SECONDS - 1 &&
        (event.endedAt ?? Number.POSITIVE_INFINITY) >= entry.onsetAt);
    if (dews === null) {
      return {
        ...entry,
        eventMatched,
        dews: {
          detected: null,
          leadTimeDays: null,
          firstAlertBand: null,
          alertDays: 0,
          evaluation: { availability: "unavailable", reasons: ["no-dews-input"], observedDays: 0, expectedDays: 0 },
        },
      };
    }
    const { evaluation, alerts } = evaluateWindow(dews, entry.stablecoinId, windowStart, entry.onsetAt);
    const firstAlert = alerts[0] ?? null;
    const detected = evaluation.availability === "available" ? firstAlert !== null : null;
    return {
      id: entry.id,
      stablecoinId: entry.stablecoinId,
      title: entry.title,
      sourcePath: entry.sourcePath,
      onsetAt: entry.onsetAt,
      resolvedAt: entry.resolvedAt,
      peakDeviationBps: entry.peakDeviationBps,
      eventMatched,
      dews: {
        detected,
        leadTimeDays: detected === true && firstAlert?.observedAt != null
          ? (entry.onsetAt - firstAlert.observedAt) / DAY_SECONDS
          : null,
        firstAlertBand: firstAlert?.band ?? null,
        alertDays: alerts.length,
        evaluation,
      },
    };
  });

  const negativeControls: NegativeControlResult[] = controls.map((control) => {
    const observedEvents = depegEvents === null
      ? null
      : depegEvents.filter((event) =>
        event.stablecoinId === control.stablecoinId &&
        event.startedAt <= control.windowEndAt &&
        (event.endedAt ?? Number.POSITIVE_INFINITY) >= control.windowStartAt).length;
    if (dews === null) {
      return {
        ...control,
        falsePositiveSignalDays: null,
        observedAlertDays: 0,
        depegEventOverlaps: observedEvents,
        evaluation: { availability: "unavailable", reasons: ["no-dews-input"], observedDays: 0, expectedDays: 0 },
      };
    }
    const { evaluation, alerts, observedAtValues } = evaluateWindow(
      dews,
      control.stablecoinId,
      control.windowStartAt,
      control.windowEndAt,
    );
    const alertDays = new Set(alerts.map((row) => Math.floor(row.observedAt! / DAY_SECONDS) * DAY_SECONDS));
    return {
      id: control.id,
      stablecoinId: control.stablecoinId,
      title: control.title,
      sourcePath: control.sourcePath,
      windowStartAt: control.windowStartAt,
      windowEndAt: control.windowEndAt,
      falsePositiveSignalDays: evaluation.availability === "available" ? alertDays.size : null,
      observedAlertDays: alertDays.size,
      depegEventOverlaps: observedEvents,
      evaluation: {
        ...evaluation,
        observedDays: observedAtValues.length === 0
          ? 0
          : new Set(observedAtValues.map((value) => Math.floor(value / DAY_SECONDS) * DAY_SECONDS)).size,
      },
    };
  });

  const evaluableAnchors = anchorResults.filter((row) => row.dews.detected !== null);
  const detectedAnchors = evaluableAnchors.filter((row) => row.dews.detected === true);
  const leadTimes = detectedAnchors.flatMap((row) => row.dews.leadTimeDays === null ? [] : [row.dews.leadTimeDays]);
  const evaluableControls = negativeControls.filter((row) => row.falsePositiveSignalDays !== null);
  const observedControlDays = evaluableControls.reduce((sum, row) => sum + row.evaluation.observedDays, 0);
  const falsePositiveDays = observedControlDays === 0
    ? null
    : evaluableControls.reduce((sum, row) => sum + row.falsePositiveSignalDays!, 0);
  const falsePositiveEvents = depegEvents === null || evaluableControls.length === 0
    ? null
    : evaluableControls.reduce((sum, row) => sum + (row.depegEventOverlaps ?? 0), 0);

  return {
    anchors: anchorResults,
    negativeControls,
    summary: {
      lookbackDays: STRESS_LOOKBACK_DAYS,
      anchorCount: anchors.length,
      depegEventInputRows: depegEvents?.length ?? null,
      dewsInputRows: dews?.length ?? null,
      depegEventMatchedAnchors: depegEvents === null
        ? null
        : anchorResults.filter((row) => row.eventMatched === true).length,
      dewsEvaluableAnchors: evaluableAnchors.length,
      dewsDetectedAnchors: detectedAnchors.length,
      dewsDetectionRate: evaluableAnchors.length === 0 ? null : detectedAnchors.length / evaluableAnchors.length,
      falseNegativeIncidents: evaluableAnchors.length - detectedAnchors.length,
      leadTimeDaysP50: percentileNearestRank(leadTimes, 50),
      leadTimeDaysP90: percentileNearestRank(leadTimes, 90),
      negativeControlCount: controls.length,
      evaluableNegativeControls: evaluableControls.length,
      observedNegativeControlDays: observedControlDays,
      negativeControlFalsePositiveDays: falsePositiveDays,
      negativeControlFalsePositiveEvents: falsePositiveEvents,
      negativeControlAlertDaysObserved: negativeControls.reduce((sum, row) => sum + row.observedAlertDays, 0),
      skippedMissingClockRows: dews?.filter((row) => row.observedAt === null).length ?? 0,
    },
  };
}

export function renderStressAnchorTable(
  anchors: readonly StressAnchor[] = STRESS_ANCHORS,
  controls: readonly StressNegativeControl[] = STRESS_NEGATIVE_CONTROLS,
): string {
  const lines = [
    "# Locked Stress Anchor Cohort",
    "",
    "All anchors are day-precision derivations of cited case-study `eventWindow` facts. No dates or incidents are invented.",
    "",
    "## Historical Stress Anchors",
    "",
    "| ID | Coin | Window (UTC) | Peak bps | Outcome | Source |",
    "| --- | --- | --- | ---: | --- | --- |",
    ...anchors.map((row) =>
      `| ${row.id} | ${row.stablecoinId} | ${row.eventStartISO}..${row.eventEndISO} | ${row.peakDeviationBps} | ${row.outcome} | ${row.sourcePath} |`),
    "",
    "## Negative-Control Calm Anchors",
    "",
    "| ID | Coin | Window (UTC) | Peak bps | Source |",
    "| --- | --- | --- | ---: | --- |",
    ...controls.map((row) =>
      `| ${row.id} | ${row.stablecoinId} | ${row.windowStartISO}..${row.windowEndISO} | ${row.peakDeviationBps} | ${row.sourcePath} |`),
    "",
  ];
  return lines.join("\n");
}

export function renderStressBacktestMarkdown(report: StressBacktestReport): string {
  const { summary } = report;
  return [
    "# Stress-Signal Backtest Summary",
    "",
    `- Anchors: ${summary.anchorCount}; DEWS evaluable ${summary.dewsEvaluableAnchors}; detected ${summary.dewsDetectedAnchors}; detection rate ${summary.dewsDetectionRate === null ? "n/a" : `${Math.round(summary.dewsDetectionRate * 1000) / 10}%`}`,
    `- Depeg-event input rows: ${summary.depegEventInputRows ?? "unavailable"}; matched anchors: ${summary.depegEventMatchedAnchors ?? "n/a"}`,
    `- DEWS input rows: ${summary.dewsInputRows ?? "unavailable"}; lookback ${summary.lookbackDays}d; lead-time p50/p90: ${summary.leadTimeDaysP50 ?? "n/a"}/${summary.leadTimeDaysP90 ?? "n/a"} days`,
    `- Negative controls: ${summary.negativeControlCount}; evaluable ${summary.evaluableNegativeControls}; false-positive days ${summary.negativeControlFalsePositiveDays ?? "n/a"}; false-positive events ${summary.negativeControlFalsePositiveEvents ?? "n/a"}`,
    "",
    "## Per-Anchor Results",
    "",
    "| Anchor | Coin | Onset | Event matched | DEWS detected | Lead days | Evaluation |",
    "| --- | --- | --- | --- | --- | ---: | --- |",
    ...report.anchors.map((row) =>
      `| ${row.id} | ${row.stablecoinId} | ${new Date(row.onsetAt * 1000).toISOString().slice(0, 10)} | ${row.eventMatched ?? "n/a"} | ${row.dews.detected ?? "n/a"} | ${row.dews.leadTimeDays ?? "n/a"} | ${row.dews.evaluation.availability} (${row.dews.evaluation.reasons.join(",") || "complete"}) |`),
    "",
    "## Negative Controls",
    "",
    "| Control | Coin | False-positive days | Observed alert days | Coverage |",
    "| --- | --- | ---: | ---: | --- |",
    ...report.negativeControls.map((row) =>
      `| ${row.id} | ${row.stablecoinId} | ${row.falsePositiveSignalDays ?? "n/a"} | ${row.observedAlertDays} | ${row.evaluation.availability} ${row.evaluation.observedDays}/${row.evaluation.expectedDays} |`),
    "",
  ].join("\n");
}

function loadSqliteEvents(path: string): StressEventsInput {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const names = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>)
        .map((row) => String(row.name ?? "")),
    );
    const hasDepegEvents = names.has("depeg_events");
    const dewsTable = names.has("stress_signal_history")
      ? "stress_signal_history"
      : names.has("stress_signals")
        ? "stress_signals"
        : null;
    if (!hasDepegEvents && dewsTable === null) {
      throw new CliUsageError(`${path} has no depeg_events, stress_signal_history or stress_signals table`);
    }
    const raw: Record<string, unknown> = {};
    if (hasDepegEvents) {
      raw.depeg_events = db
        .prepare("SELECT stablecoin_id, started_at, ended_at, peak_deviation_bps FROM depeg_events")
        .all() as unknown[];
    }
    if (dewsTable === "stress_signal_history") {
      const cols = new Set(
        (db.prepare("PRAGMA table_info(stress_signal_history)").all() as Array<{ name?: unknown }>)
          .map((col) => String(col.name ?? "")),
      );
      raw.stress_signal_history = db.prepare(
        cols.has("observed_at")
          ? "SELECT stablecoin_id, observed_at, score, band FROM stress_signal_history"
          : "SELECT stablecoin_id, NULL AS observed_at, score, band FROM stress_signal_history",
      ).all() as unknown[];
    } else if (dewsTable === "stress_signals") {
      raw.stress_signal_history = db
        .prepare("SELECT stablecoin_id, computed_at, score, band FROM stress_signals")
        .all() as unknown[];
    }
    return parseStressEventsInput(raw);
  } finally {
    db.close();
  }
}

function loadEvents(path: string): StressEventsInput {
  const raw = readFileSync(path);
  if (raw.subarray(0, 16).toString("utf8").startsWith("SQLite format 3")) {
    return loadSqliteEvents(path);
  }
  return parseStressEventsInput(JSON.parse(raw.toString("utf8")));
}

function renderListAnchors(json: boolean): string {
  const payload = {
    lookbackDays: STRESS_LOOKBACK_DAYS,
    anchors: STRESS_ANCHORS,
    negativeControls: STRESS_NEGATIVE_CONTROLS,
  };
  return json ? `${JSON.stringify(payload, null, 2)}\n` : renderStressAnchorTable();
}

async function main(): Promise<void> {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: {
      "list-anchors": { type: "boolean" },
      "events-json": { type: "string" },
      json: { type: "boolean" },
      out: { type: "string" },
    },
    conflicts: [
      ["list-anchors", "events-json"],
    ],
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const listAnchors = values["list-anchors"] === true;
  const eventsPath = typeof values["events-json"] === "string" ? values["events-json"] : null;
  if (!listAnchors && !eventsPath) {
    throw new CliUsageError("Provide --list-anchors or --events-json <path>");
  }
  const asJson = values.json === true;
  const output = listAnchors
    ? renderListAnchors(asJson)
    : (() => {
        const report = computeStressBacktest(loadEvents(eventsPath!));
        return asJson ? `${JSON.stringify(report, null, 2)}\n` : renderStressBacktestMarkdown(report);
      })();
  if (typeof values.out === "string") {
    const target = writeFileResolved(values.out, output);
    process.stdout.write(`${target}\n`);
    return;
  }
  process.stdout.write(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void runCliEntrypoint(main, { label: "backtest:stress-signals", usage: USAGE });
}
