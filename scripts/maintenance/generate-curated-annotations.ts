import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import canonicalOrderAsset from "@shared/data/stablecoins/canonical-order.json";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";
import { isRecord } from "@shared/lib/type-guards";
import { parseIsoDateOrUtcInstantSec } from "@shared/types/date-primitives";
import {
  CHART_ANNOTATION_KINDS,
  type ChartAnnotation,
  type ChartAnnotationKind,
} from "@shared/types/chart-annotation";

const ROOT = resolve(import.meta.dirname, "../../shared/data/annotations");
const OUTPUT = resolve(ROOT, "curated-annotations.generated.json");
const USAGE = "Usage: node --import tsx scripts/maintenance/generate-curated-annotations.ts [--check]";
const KNOWN_STABLECOIN_IDS = new Set(canonicalOrderAsset as readonly string[]);
const ALLOWED_KINDS = new Set<string>(CHART_ANNOTATION_KINDS);
const ALLOWED_SEVERITIES = new Set(["low", "med", "high"]);
const ALLOWED_FIELDS = new Set(["date", "kind", "label", "severity", "href", "note", "quoted"]);

function invalid(coinId: string, index: number, message: string): never {
  throw new Error('Invalid curated annotation ' + coinId + '[' + index + ']: ' + message);
}

function toTimestamp(value: unknown, coinId: string, index: number): number {
  const timestampSec = parseIsoDateOrUtcInstantSec(value);
  if (!Number.isFinite(timestampSec)) {
    invalid(coinId, index, "date must be a valid YYYY-MM-DD or full UTC ISO timestamp");
  }
  return timestampSec * 1_000;
}

export function resolveAnnotation(
  raw: unknown,
  coinId: string,
  index: number,
): ChartAnnotation {
  if (!isRecord(raw)) invalid(coinId, index, "entry must be an object");
  for (const field of Object.keys(raw)) {
    if (!ALLOWED_FIELDS.has(field)) invalid(coinId, index, 'unknown field "' + field + '"');
  }

  const date = toTimestamp(raw.date, coinId, index);
  const kind = raw.kind;
  const label = raw.label;
  const severity = raw.severity;
  const href = raw.href;
  const note = raw.note;
  const quoted = raw.quoted;
  if (typeof kind !== "string" || !ALLOWED_KINDS.has(kind)) {
    invalid(coinId, index, "kind is not in CHART_ANNOTATION_KINDS");
  }
  if (
    typeof label !== "string" ||
    label.length === 0 ||
    label.length > 80
  ) {
    invalid(coinId, index, "label must be a non-empty string of at most 80 characters");
  }
  if (
    severity !== undefined &&
    (typeof severity !== "string" || !ALLOWED_SEVERITIES.has(severity))
  ) {
    invalid(coinId, index, "severity must be low, med, or high");
  }
  if (href !== undefined && (typeof href !== "string" || href.length === 0)) {
    invalid(coinId, index, "href must be a non-empty string when present");
  }
  if (note !== undefined && (typeof note !== "string" || note.length === 0)) {
    invalid(coinId, index, "note must be a non-empty string when present");
  }
  if (quoted !== undefined && typeof quoted !== "boolean") {
    invalid(coinId, index, "quoted must be a boolean when present");
  }

  return {
    ts: date,
    kind: kind as ChartAnnotationKind,
    label,
    ...(severity !== undefined
      ? { severity: severity as ChartAnnotation["severity"] }
      : {}),
    ...(href !== undefined ? { href } : {}),
    ...(quoted !== undefined ? { quoted } : {}),
  };
}

export function buildCuratedAnnotations(dir = resolve(ROOT, "coins")) {
  const result: Record<string, readonly ChartAnnotation[]> = {};
  const files = readdirSync(dir).filter((file) => file.endsWith(".json"));
  for (const file of files) {
    const coinId = file.slice(0, -5);
    if (!KNOWN_STABLECOIN_IDS.has(coinId)) {
      throw new Error("Curated annotations reference unknown stablecoin ID: " + coinId);
    }
  }
  const available = new Set(files);
  for (const coinId of KNOWN_STABLECOIN_IDS) {
    const file = coinId + ".json";
    if (!available.has(file)) continue;
    const source: unknown = JSON.parse(readFileSync(resolve(dir, file), "utf8"));
    if (!Array.isArray(source)) {
      throw new Error("Curated annotation source is not an array: " + coinId);
    }
    result[coinId] = source.map((entry, index) =>
      resolveAnnotation(entry, coinId, index),
    );
  }
  return result;
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { check: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const annotations = buildCuratedAnnotations();
  syncGeneratedArtifacts({
    artifacts: [{ path: OUTPUT, contents: JSON.stringify(annotations) + "\n" }],
    check: values.check === true,
    currentMessage: "Curated annotations are current",
    writtenMessage: `Generated curated annotations for ${Object.keys(annotations).length} coins`,
    staleMessage: "Curated annotations are stale. Run npm run bootstrap:generated",
  });
}, { label: "generate-curated-annotations", usage: USAGE });
