import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { isRecord } from "@shared/lib/type-guards";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { z } from "zod";
import { createR2MeasurementsClient } from "../r2-measurements-client";
import type { R2ObjectClient } from "../r2-object-client";
import { ShockCoverageEvidenceV1Schema, type ShockCoverageEvidenceV1 } from "./shock-schema";

export const MECHANISM_MEASUREMENT_ROOT = "shared/data/safety-score-v9/mechanism-measurements";
export const CAPTURE_SUMMARY_SUFFIX = ".summary.json";

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export interface MechanismCaptureSummary {
  mechanism: string;
  date: string;
  sha256: string;
  bytes: number;
  r2Key: string;
  summary: Record<string, unknown>;
}

export const MechanismCaptureSummarySchema = z
  .object({
    mechanism: z.string().min(1),
    date: z.string().min(1),
    sha256: Sha256Schema,
    bytes: z.number().int().positive(),
    r2Key: z.string().regex(/^captures\/[^/]+\/[^/]+\.json\.gz$/),
    summary: z.record(z.string(), z.unknown()),
  })
  .strict();
const DEFAULT_CAPTURE_CACHE_DIR = "agents/.cache/measurements";

export interface ResolveCaptureBodyOptions {
  cacheDir?: string;
  missingCaptureLabel?: string;
  r2Client?: R2ObjectClient;
  rootDir?: string;
}

export function captureHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function decodeCaptureBody(bytes: Uint8Array): Buffer {
  const body = Buffer.from(bytes);
  return body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body;
}

export function pinnedCaptureKey(key: string): string {
  return key.replace(/^captures\//u, "pinned/");
}

export function captureLookupKeys(key: string): string[] {
  return [pinnedCaptureKey(key), key];
}

export function verifyCaptureBody(bytes: Uint8Array, expectedSha256: string): Buffer {
  const body = decodeCaptureBody(bytes);
  if (captureHash(body) !== expectedSha256) throw new Error(`capture ${expectedSha256} integrity mismatch`);
  return body;
}

export async function resolveCaptureBody(
  path: string,
  options: ResolveCaptureBodyOptions = {},
): Promise<Buffer> {
  const rootDir = options.rootDir ?? process.cwd();
  const absolutePath = resolve(rootDir, path);
  if (existsSync(absolutePath)) return readFileSync(absolutePath);
  const summaryPath = absolutePath.endsWith(CAPTURE_SUMMARY_SUFFIX)
    ? absolutePath
    : `${absolutePath.slice(0, -".json".length)}${CAPTURE_SUMMARY_SUFFIX}`;
  if (!existsSync(summaryPath)) {
    throw new Error(`Missing ${options.missingCaptureLabel ?? "mechanism evidence"} capture or summary: ${absolutePath}`);
  }
  const summary = parseMechanismCaptureSummary(JSON.parse(readFileSync(summaryPath, "utf8")), summaryPath);
  const cacheDir = resolve(rootDir, options.cacheDir ?? DEFAULT_CAPTURE_CACHE_DIR);
  const cachePath = resolve(cacheDir, `${summary.sha256}.json`);
  if (existsSync(cachePath)) {
    const cached = readFileSync(cachePath);
    if (captureHash(cached) !== summary.sha256) throw new Error(`capture ${summary.sha256} integrity mismatch`);
    return cached;
  }
  const client = options.r2Client ?? createR2MeasurementsClient();
  for (const key of captureLookupKeys(summary.r2Key)) {
    const compressed = await client.get(key);
    if (!compressed) continue;
    const body = verifyCaptureBody(compressed, summary.sha256);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cachePath, body);
    return body;
  }
  throw new Error(`capture ${summary.sha256} expired: non-replayable`);
}

function captureDate(capturePath: string): string {
  const fileName = basename(capturePath);
  if (!fileName.endsWith(".json")) throw new Error(`Measurement capture must be JSON: ${capturePath}`);
  const date = fileName.slice(0, -".json".length);
  if (!date || date.includes("/") || date.includes("\\")) throw new Error(`Invalid measurement capture date: ${capturePath}`);
  return date;
}

function shockSummary(journal: ShockCoverageEvidenceV1, journalPath: string): Record<string, unknown> {
  return {
    schemaVersion: journal.schemaVersion,
    kind: journal.kind,
    assetId: journal.assetId,
    archetype: journal.archetype,
    family: journal.family,
    applicability: { ...journal.applicability },
    completeness: { ...journal.completeness, blockers: [...journal.completeness.blockers] },
    block: {
      number: journal.block.number,
      hash: journal.block.hash,
      timestampUnix: journal.block.timestampUnix,
      timestampIso: journal.block.timestampIso,
    },
    sourcePin: { ...journal.sourcePin },
    shockPolicy: {
      ...journal.shockPolicy,
      sensitivityShockFractionsPpm: [...journal.shockPolicy.sensitivityShockFractionsPpm],
    },
    measuredFacts: {
      ...journal.measuredFacts,
      branchContributions: journal.measuredFacts.branchContributions.map((contribution) => ({ ...contribution })),
    },
    codePins: journal.codePins.map(({ name, address, role, codeHash }) => ({ name, address, role, codeHash })),
    callsConsumed: journal.calls.length,
    codePinsConsumed: journal.codePins.length,
    journalPath,
  };
}

function genericSummary(value: Record<string, unknown>, journalPath: string, mechanism: string): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    schemaVersion: value.schemaVersion,
    kind: value.kind,
    assetId: typeof value.assetId === "string" ? value.assetId : mechanism,
    archetype: value.archetype,
    journalPath,
  };
  for (const key of ["capturedAt", "snapshotId", "snapshotObservedAt", "chain", "block"]) {
    if (value[key] !== undefined) summary[key] = value[key];
  }
  return summary;
}

export function buildMechanismCaptureSummary(
  rawBytes: Uint8Array,
  capturePath: string,
  root = process.cwd(),
  fallbackMechanism?: string,
): MechanismCaptureSummary {
  const value = JSON.parse(Buffer.from(rawBytes).toString("utf8")) as unknown;
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const mechanism =
    typeof record.assetId === "string" && record.assetId.trim()
      ? record.assetId.trim()
      : typeof fallbackMechanism === "string" && fallbackMechanism.trim()
        ? fallbackMechanism.trim()
        : "";
  if (!mechanism) throw new Error(`Measurement capture has no assetId: ${capturePath}`);
  const journalPath = relative(root, resolve(root, capturePath)).split("\\").join("/");
  const date = captureDate(capturePath);
  const summary = record.kind === "cdp-shock-coverage-measurement"
    ? shockSummary(ShockCoverageEvidenceV1Schema.parse(record), journalPath)
    : genericSummary(record, journalPath, mechanism);
  return {
    mechanism,
    date,
    sha256: captureHash(rawBytes),
    bytes: rawBytes.byteLength,
    r2Key: `captures/${mechanism}/${date}.json.gz`,
    summary,
  };
}

export function summaryPathForCapture(capturePath: string): string {
  if (!capturePath.endsWith(".json")) throw new Error(`Measurement capture must be JSON: ${capturePath}`);
  return `${capturePath.slice(0, -".json".length)}${CAPTURE_SUMMARY_SUFFIX}`;
}

export function capturePathFromSummary(summaryPath: string): string {
  if (!summaryPath.endsWith(CAPTURE_SUMMARY_SUFFIX)) throw new Error(`Not a capture summary: ${summaryPath}`);
  return `${summaryPath.slice(0, -CAPTURE_SUMMARY_SUFFIX.length)}.json`;
}

export function parseMechanismCaptureSummary(value: unknown, path = "capture summary"): MechanismCaptureSummary {
  const parsed = MechanismCaptureSummarySchema.safeParse(value);
  if (!parsed.success) throw new Error(`${path} is invalid: ${parsed.error.message}`);
  return parsed.data;
}

const SHOCK_SUMMARY_DIGEST_KEYS = [
  "schemaVersion",
  "kind",
  "assetId",
  "archetype",
  "family",
  "applicability",
  "completeness",
  "block",
  "sourcePin",
  "shockPolicy",
  "measuredFacts",
  "codePins",
  "callsConsumed",
  "codePinsConsumed",
  "journalPath",
] as const;

export function computeShockSummaryDigest(summary: Record<string, unknown>): string {
  const projected: Record<string, unknown> = {};
  for (const key of SHOCK_SUMMARY_DIGEST_KEYS) {
    if (!(key in summary)) {
      throw new Error(`Shock summary is missing required field for digest: ${key}`);
    }
    projected[key] = summary[key];
  }
  return captureHash(Buffer.from(stableJsonStringifyV1(projected), "utf8"));
}

/**
 * Serialize newly written capture summaries. New CDP shock-coverage summaries
 * are emitted as compact single-line JSON to keep daily refresh PR diffs small
 * (reviewed alongside the old-vs-new Markdown diff table), while leaving all
 * existing historical `.summary.json` files untouched on disk.
 */
export function serializeMechanismCaptureSummary(summary: MechanismCaptureSummary): string {
  if (summary.summary.kind === "cdp-shock-coverage-measurement") {
    return `${JSON.stringify(summary)}\n`;
  }
  return `${JSON.stringify(summary, null, 2)}\n`;
}

function shockBlockTimestamp(summary: MechanismCaptureSummary): number | null {
  const block = summary.summary.block;
  if (block && typeof block === "object" && !Array.isArray(block)) {
    const ts = (block as Record<string, unknown>).timestampUnix;
    if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  }
  return null;
}

/**
 * Locate the latest prior shock `.summary.json` in `assetDir` strictly before
 * `current`'s block timestamp so PR diff tables compare old vs new measurements
 * without reading raw R2 bodies.
 */
export function findPreviousShockSummary(
  assetDir: string,
  current: MechanismCaptureSummary,
  excludePath?: string,
): MechanismCaptureSummary | null {
  if (!existsSync(assetDir)) return null;
  const currentTs = shockBlockTimestamp(current);
  if (currentTs === null) return null;
  const excludedAbs = excludePath ? resolve(excludePath) : null;
  let best: { ts: number; summary: MechanismCaptureSummary } | null = null;
  for (const entry of readdirSync(assetDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(CAPTURE_SUMMARY_SUFFIX)) continue;
    const candidatePath = resolve(assetDir, entry.name);
    if (excludedAbs !== null && candidatePath === excludedAbs) continue;
    let parsed: MechanismCaptureSummary;
    try {
      parsed = parseMechanismCaptureSummary(JSON.parse(readFileSync(candidatePath, "utf8")), candidatePath);
    } catch {
      continue;
    }
    if (parsed.summary.kind !== "cdp-shock-coverage-measurement") continue;
    if (parsed.sha256 === current.sha256 || parsed.date === current.date) continue;
    const ts = shockBlockTimestamp(parsed);
    if (ts === null || ts >= currentTs) continue;
    if (best === null || ts > best.ts || (ts === best.ts && parsed.date > best.summary.date)) {
      best = { ts, summary: parsed };
    }
  }
  return best?.summary ?? null;
}

export interface ShockSummaryDiffPair {
  previous: MechanismCaptureSummary | null;
  next: MechanismCaptureSummary;
}

function formatBlockLabel(summary: MechanismCaptureSummary | null): string {
  if (!summary) return "—";
  const block = isRecord(summary.summary.block) ? summary.summary.block : null;
  const num = block?.number;
  const iso = typeof block?.timestampIso === "string" ? block.timestampIso.slice(0, 10) : "unknown";
  return typeof num === "number" ? `#${num} (${iso})` : "unavailable";
}

function readCoverageRatio(summary: MechanismCaptureSummary | null): number | null {
  if (!summary) return null;
  const facts = isRecord(summary.summary.measuredFacts) ? summary.summary.measuredFacts : null;
  const value = facts?.stressLiquidationCoverageRatio;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function formatRatio(value: number | null): string {
  return value === null ? "unavailable" : value.toFixed(4);
}

function formatDebtField(summary: MechanismCaptureSummary | null, field: string): string {
  if (!summary) return "—";
  const facts = isRecord(summary.summary.measuredFacts) ? summary.summary.measuredFacts : null;
  const value = facts?.[field];
  return typeof value === "string" || typeof value === "number" ? String(value) : "unavailable";
}

/**
 * Render an old-vs-new Markdown PR diff table for newly captured or uploaded
 * CDP shock-coverage summaries so compact `.summary.json` files remain easy to
 * review in automated refresh PRs.
 */
export function formatShockSummaryDiffTable(pairs: readonly ShockSummaryDiffPair[]): string {
  if (pairs.length === 0) return "";
  const sorted = [...pairs].sort((left, right) => left.next.mechanism.localeCompare(right.next.mechanism));
  const lines = [
    "| Asset | Previous block | New block | Coverage (50%) | Delta | Q50 (liquidatable) | O50 (pool offset) | Calls / Pins |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const { previous, next } of sorted) {
    const prevCov = readCoverageRatio(previous);
    const nextCov = readCoverageRatio(next);
    const covCell = previous ? `${formatRatio(prevCov)} -> ${formatRatio(nextCov)}` : formatRatio(nextCov);
    const deltaCell =
      prevCov !== null && nextCov !== null
        ? `${nextCov - prevCov >= 0 ? "+" : ""}${(nextCov - prevCov).toFixed(4)}`
        : "—";
    const q50Cell = previous
      ? `${formatDebtField(previous, "stressLiquidatableDebt")} -> ${formatDebtField(next, "stressLiquidatableDebt")}`
      : formatDebtField(next, "stressLiquidatableDebt");
    const o50Cell = previous
      ? `${formatDebtField(previous, "stressPoolOffsetDebt")} -> ${formatDebtField(next, "stressPoolOffsetDebt")}`
      : formatDebtField(next, "stressPoolOffsetDebt");
    const calls = typeof next.summary.callsConsumed === "number" ? next.summary.callsConsumed : "unavailable";
    const pins = typeof next.summary.codePinsConsumed === "number" ? next.summary.codePinsConsumed : "unavailable";
    lines.push(
      `| ${next.mechanism} | ${formatBlockLabel(previous)} | ${formatBlockLabel(next)} | ${covCell} | ${deltaCell} | ${q50Cell} | ${o50Cell} | ${calls} / ${pins} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}
