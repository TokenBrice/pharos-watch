#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isRecord } from "../../shared/lib/type-guards.ts";
import { assertCliUsage, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

const USAGE = `Usage: node --import tsx scripts/ci/diff-pages-dom-manifest.ts --candidate <path>
  [--baseline <path>] [--out <path>] [--json]
Compare a hydrated Pages DOM manifest against the latest main baseline manifest.`;

export const PAGES_DOM_MANIFEST_SCHEMA_VERSION = 1 as const;
export const TEXT_SWING_SIZEABLE_RATIO = 0.25;
export const TEXT_SWING_NOTIFY_RATIO = 0.15;
export const TEXT_SWING_MIN_CHARS = 40;
export const TEXT_SWING_NOTIFY_MIN_CHARS = 120;

export interface PagesDomManifestRoute {
  route: string;
  landmarkIds: string[];
  routeLayoutCount: number;
  chartCount: number;
  tableCount: number;
  hasKeyFigures: boolean;
  landmarkTextLengths: Record<string, number>;
}

export interface PagesDomManifest {
  schemaVersion: 1;
  dataStatus: "release-snapshot" | "degraded-data";
  routes: Record<string, PagesDomManifestRoute>;
}

export type DomDiffSeverity = "notify" | "sizeable-public-change";
export type VisualChangeTier = "none" | "notify" | "sizeable-public-change" | "baseline-unavailable";
export type DomainChangeTier = "none" | "notify" | "sizeable-public-change";
export type BaselineUnavailableReason = "baseline-manifest-missing" | "baseline-manifest-invalid";

export type DomDiffFindingKind =
  | "route-removed"
  | "route-added"
  | "landmark-removed"
  | "landmark-added"
  | "route-layout-removed"
  | "route-layout-added"
  | "key-figures-removed"
  | "key-figures-added"
  | "chart-removed"
  | "chart-added"
  | "table-removed"
  | "landmark-text-swing";

export interface DomDiffFinding {
  route: string;
  kind: DomDiffFindingKind;
  severity: DomDiffSeverity;
  landmarkId?: string;
  before?: number | boolean | string;
  after?: number | boolean | string;
  deltaPct?: number;
  message: string;
}

export interface PagesDomDiffReport {
  schemaVersion: 1;
  status: "ok" | "baseline-unavailable";
  reason?: BaselineUnavailableReason;
  visualTier: VisualChangeTier;
  comparedRoutes: number;
  findings: DomDiffFinding[];
}

export interface OperatorVisibilityVisualQaSummary {
  status: "ok" | "visual-qa-unavailable" | "skipped";
  captured?: number;
  total?: number;
  issueCount?: number;
  routes?: readonly string[];
  reason?: string;
  artifactName?: string;
}

export interface OperatorVisibilityInput {
  domDiff: PagesDomDiffReport;
  domainTier: DomainChangeTier;
  domainReasons: readonly string[];
  visualQa: OperatorVisibilityVisualQaSummary;
  commitSha?: string;
}

function isValidNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parseManifestRoute(routeKey: string, raw: unknown): PagesDomManifestRoute | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.route !== "string" || raw.route !== routeKey) return null;
  if (!Array.isArray(raw.landmarkIds) || !raw.landmarkIds.every((id) => typeof id === "string")) return null;
  if (!isValidNonNegativeInteger(raw.routeLayoutCount)) return null;
  if (!isValidNonNegativeInteger(raw.chartCount)) return null;
  if (!isValidNonNegativeInteger(raw.tableCount)) return null;
  if (typeof raw.hasKeyFigures !== "boolean") return null;
  if (!isRecord(raw.landmarkTextLengths)) return null;
  const landmarkTextLengths: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw.landmarkTextLengths)) {
    if (!isValidNonNegativeInteger(value)) return null;
    landmarkTextLengths[key] = value;
  }
  return {
    route: raw.route,
    landmarkIds: [...new Set(raw.landmarkIds)].sort(),
    routeLayoutCount: raw.routeLayoutCount,
    chartCount: raw.chartCount,
    tableCount: raw.tableCount,
    hasKeyFigures: raw.hasKeyFigures,
    landmarkTextLengths,
  };
}

export function parsePagesDomManifest(raw: unknown): PagesDomManifest | null {
  if (!isRecord(raw) || raw.schemaVersion !== PAGES_DOM_MANIFEST_SCHEMA_VERSION) return null;
  if (raw.dataStatus !== "release-snapshot" && raw.dataStatus !== "degraded-data") return null;
  if (!isRecord(raw.routes)) return null;
  const routes: Record<string, PagesDomManifestRoute> = {};
  for (const [routeKey, entry] of Object.entries(raw.routes)) {
    const parsed = parseManifestRoute(routeKey, entry);
    if (!parsed) return null;
    routes[routeKey] = parsed;
  }
  return {
    schemaVersion: 1,
    dataStatus: raw.dataStatus,
    routes,
  };
}

function readManifestFile(filePath: string): { manifest: PagesDomManifest | null; error: BaselineUnavailableReason | null } {
  if (!existsSync(filePath)) return { manifest: null, error: "baseline-manifest-missing" };
  try {
    const parsed = parsePagesDomManifest(JSON.parse(readFileSync(filePath, "utf8")));
    if (!parsed) return { manifest: null, error: "baseline-manifest-invalid" };
    return { manifest: parsed, error: null };
  } catch {
    return { manifest: null, error: "baseline-manifest-invalid" };
  }
}

export function diffPagesDomManifests(
  baseline: PagesDomManifest | null,
  candidate: PagesDomManifest,
  unavailableReason: BaselineUnavailableReason = "baseline-manifest-missing",
): PagesDomDiffReport {
  if (!baseline) {
    return {
      schemaVersion: 1,
      status: "baseline-unavailable",
      reason: unavailableReason,
      visualTier: "baseline-unavailable",
      comparedRoutes: 0,
      findings: [],
    };
  }

  const findings: DomDiffFinding[] = [];
  const allRoutes = [...new Set([...Object.keys(baseline.routes), ...Object.keys(candidate.routes)])].sort();
  let comparedRoutes = 0;

  for (const route of allRoutes) {
    const before = baseline.routes[route];
    const after = candidate.routes[route];
    if (before && !after) {
      findings.push({
        route,
        kind: "route-removed",
        severity: "sizeable-public-change",
        message: `${route}: flagship page disappeared from the hydrated manifest`,
      });
      continue;
    }
    if (!before && after) {
      findings.push({
        route,
        kind: "route-added",
        severity: "notify",
        message: `${route}: flagship page added to the hydrated manifest`,
      });
      continue;
    }
    if (!before || !after) continue;
    comparedRoutes++;

    const beforeLandmarks = new Set(before.landmarkIds);
    const afterLandmarks = new Set(after.landmarkIds);
    for (const id of before.landmarkIds) {
      if (!afterLandmarks.has(id)) {
        findings.push({
          route,
          kind: "landmark-removed",
          severity: "sizeable-public-change",
          landmarkId: id,
          before: id,
          message: `${route}: section #${id} disappeared`,
        });
      }
    }
    for (const id of after.landmarkIds) {
      if (!beforeLandmarks.has(id)) {
        findings.push({
          route,
          kind: "landmark-added",
          severity: "sizeable-public-change",
          landmarkId: id,
          after: id,
          message: `${route}: section #${id} appeared`,
        });
      }
    }

    if (before.routeLayoutCount > 0 && after.routeLayoutCount < before.routeLayoutCount) {
      findings.push({
        route,
        kind: "route-layout-removed",
        severity: "sizeable-public-change",
        before: before.routeLayoutCount,
        after: after.routeLayoutCount,
        message: `${route}: failure-path route diagram layouts dropped (${before.routeLayoutCount} -> ${after.routeLayoutCount})`,
      });
    } else if (before.routeLayoutCount === 0 && after.routeLayoutCount > 0) {
      findings.push({
        route,
        kind: "route-layout-added",
        severity: "sizeable-public-change",
        before: before.routeLayoutCount,
        after: after.routeLayoutCount,
        message: `${route}: failure-path route diagram layouts added (${before.routeLayoutCount} -> ${after.routeLayoutCount})`,
      });
    }

    if (before.hasKeyFigures && !after.hasKeyFigures) {
      findings.push({
        route,
        kind: "key-figures-removed",
        severity: "sizeable-public-change",
        before: true,
        after: false,
        message: `${route}: Key figures block disappeared`,
      });
    } else if (!before.hasKeyFigures && after.hasKeyFigures) {
      findings.push({
        route,
        kind: "key-figures-added",
        severity: "sizeable-public-change",
        before: false,
        after: true,
        message: `${route}: Key figures block appeared`,
      });
    }

    if (before.chartCount > 0 && after.chartCount < before.chartCount) {
      findings.push({
        route,
        kind: "chart-removed",
        severity: "sizeable-public-change",
        before: before.chartCount,
        after: after.chartCount,
        message: `${route}: visible chart count dropped (${before.chartCount} -> ${after.chartCount})`,
      });
    } else if (before.chartCount === 0 && after.chartCount > 0) {
      findings.push({
        route,
        kind: "chart-added",
        severity: "notify",
        before: before.chartCount,
        after: after.chartCount,
        message: `${route}: visible charts added (${before.chartCount} -> ${after.chartCount})`,
      });
    }

    if (before.tableCount > 0 && after.tableCount === 0) {
      findings.push({
        route,
        kind: "table-removed",
        severity: "sizeable-public-change",
        before: before.tableCount,
        after: after.tableCount,
        message: `${route}: visible table disappeared (${before.tableCount} -> 0)`,
      });
    }

    const sharedTextKeys = Object.keys(before.landmarkTextLengths)
      .filter((key) => Object.hasOwn(after.landmarkTextLengths, key))
      .sort();
    for (const landmarkId of sharedTextKeys) {
      const prevLen = before.landmarkTextLengths[landmarkId]!;
      const nextLen = after.landmarkTextLengths[landmarkId]!;
      const maxLen = Math.max(prevLen, nextLen);
      if (maxLen < TEXT_SWING_MIN_CHARS) continue;
      if (prevLen === 0) {
        findings.push({
          route,
          kind: "landmark-text-swing",
          severity: "sizeable-public-change",
          landmarkId,
          before: prevLen,
          after: nextLen,
          deltaPct: 100,
          message: `${route}: #${landmarkId} visible text expanded from 0 to ${nextLen} chars`,
        });
        continue;
      }
      const ratio = (nextLen - prevLen) / prevLen;
      const absRatio = Math.abs(ratio);
      const deltaPct = Math.round(ratio * 1000) / 10;
      const signed = `${deltaPct >= 0 ? "+" : ""}${deltaPct}%`;
      if (absRatio > TEXT_SWING_SIZEABLE_RATIO) {
        findings.push({
          route,
          kind: "landmark-text-swing",
          severity: "sizeable-public-change",
          landmarkId,
          before: prevLen,
          after: nextLen,
          deltaPct,
          message: `${route}: #${landmarkId} visible text changed by ${signed} (${prevLen} -> ${nextLen} chars)`,
        });
      } else if (absRatio > TEXT_SWING_NOTIFY_RATIO && maxLen >= TEXT_SWING_NOTIFY_MIN_CHARS) {
        findings.push({
          route,
          kind: "landmark-text-swing",
          severity: "notify",
          landmarkId,
          before: prevLen,
          after: nextLen,
          deltaPct,
          message: `${route}: #${landmarkId} visible text shifted by ${signed} (${prevLen} -> ${nextLen} chars)`,
        });
      }
    }
  }

  let visualTier: VisualChangeTier = "none";
  if (findings.some((finding) => finding.severity === "sizeable-public-change")) {
    visualTier = "sizeable-public-change";
  } else if (findings.some((finding) => finding.severity === "notify")) {
    visualTier = "notify";
  }

  return {
    schemaVersion: 1,
    status: "ok",
    visualTier,
    comparedRoutes,
    findings,
  };
}

export function diffPagesDomManifestFiles({
  baselinePath,
  candidatePath,
}: {
  baselinePath?: string;
  candidatePath: string;
}): PagesDomDiffReport {
  const candidate = readManifestFile(candidatePath);
  if (!candidate.manifest) {
    throw new Error(`Invalid or missing candidate DOM manifest at ${candidatePath}`);
  }
  if (!baselinePath) {
    return diffPagesDomManifests(null, candidate.manifest, "baseline-manifest-missing");
  }
  const baseline = readManifestFile(baselinePath);
  return diffPagesDomManifests(baseline.manifest, candidate.manifest, baseline.error ?? "baseline-manifest-missing");
}

export function shouldEmitLoudOperatorVisibilityReport({
  domDiff,
  domainTier,
  visualQa,
}: Pick<OperatorVisibilityInput, "domDiff" | "domainTier" | "visualQa">): boolean {
  return domDiff.visualTier === "notify"
    || domDiff.visualTier === "sizeable-public-change"
    || domainTier === "notify"
    || domainTier === "sizeable-public-change"
    || visualQa.status === "visual-qa-unavailable";
}

export function formatOperatorVisibilityReport(input: OperatorVisibilityInput): string {
  const { domDiff, domainTier, domainReasons, visualQa, commitSha } = input;
  const artifactLabel = visualQa.artifactName ?? (commitSha ? `visual-qa-${commitSha}` : "visual-qa-<sha>");
  const isSizeable = domDiff.visualTier === "sizeable-public-change" || domainTier === "sizeable-public-change";
  const loud = shouldEmitLoudOperatorVisibilityReport(input);

  const visualQaLine = visualQa.status === "ok"
    ? `${visualQa.captured ?? 0}/${visualQa.total ?? visualQa.captured ?? 0} full-page captures, ${visualQa.issueCount ?? 0} issues (artifact \`${artifactLabel}\`)`
    : visualQa.status === "visual-qa-unavailable"
      ? `\`visual-qa-unavailable\` (${visualQa.reason ?? "capture failed — do not treat visual evidence as green"})`
      : `skipped (${visualQa.reason ?? "no visual routes changed"})`;

  const baselineLine = domDiff.status === "ok"
    ? `compared ${domDiff.comparedRoutes} flagship route(s)`
    : `\`baseline-unavailable\` (${domDiff.reason ?? "baseline-manifest-missing"})`;

  if (!loud) {
    return [
      "### Operator Visibility Check",
      `- Visual / DOM tier: \`${domDiff.visualTier}\` (${baselineLine})`,
      `- Domain tier: \`${domainTier}\``,
      `- Visual QA screenshots: ${visualQaLine}`,
    ].join("\n");
  }

  const headline = isSizeable
    ? "Sizeable public-facing change detected"
    : visualQa.status === "visual-qa-unavailable" && domDiff.visualTier !== "notify" && domainTier !== "notify"
      ? "Visual QA evidence unavailable"
      : "Public-facing change notification";

  const lines: string[] = [
    `## Operator Visibility Report — ${headline}`,
    "",
    `> **Pause before merging:** Show the plain-language summary and Before/After screenshots from \`${artifactLabel}\` to the Operator and wait for explicit approval before merging.`,
    "",
    `- **Visual / DOM tier:** \`${domDiff.visualTier}\` (${baselineLine})`,
    `- **Domain tier:** \`${domainTier}\``,
    `- **Visual QA screenshots:** ${visualQaLine}`,
  ];

  const readerChanges: string[] = [
    ...domainReasons.map((reason) => `Domain: ${reason}`),
    ...domDiff.findings.map((finding) => `Page DOM (${finding.severity}): ${finding.message}`),
  ];
  if (visualQa.status === "visual-qa-unavailable") {
    readerChanges.push(`Visual capture unavailable: ${visualQa.reason ?? "unknown capture error"}`);
  }

  if (readerChanges.length > 0) {
    lines.push("", "### Detected public-facing changes");
    for (const item of readerChanges.slice(0, 25)) {
      lines.push(`- ${item}`);
    }
    if (readerChanges.length > 25) {
      lines.push(`- ... and ${readerChanges.length - 25} more finding(s) in \`dom-diff-report.json\``);
    }
  }

  return lines.join("\n");
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: {
      candidate: { type: "string" },
      baseline: { type: "string" },
      out: { type: "string" },
      json: { type: "boolean" },
    },
  });
  if (values.help) return console.log(USAGE);
  assertCliUsage(typeof values.candidate === "string" && values.candidate.trim().length > 0, "--candidate <path> is required");
  const candidatePath = resolve(String(values.candidate));
  const baselinePath = typeof values.baseline === "string" && values.baseline.trim().length > 0
    ? resolve(String(values.baseline))
    : undefined;
  const report = diffPagesDomManifestFiles({ baselinePath, candidatePath });
  if (typeof values.out === "string" && values.out.trim().length > 0) {
    const outPath = resolve(String(values.out));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[diff-pages-dom-manifest] status=${report.status} visualTier=${report.visualTier} comparedRoutes=${report.comparedRoutes} findings=${report.findings.length}`,
    );
  }
}, { label: "diff-pages-dom-manifest", usage: USAGE });
