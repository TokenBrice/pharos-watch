import { isRecord } from "@shared/lib/type-guards";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { z } from "zod";
import { escapeCsvField } from "@shared/lib/csv";

export type DatasetVariant = "csv" | "json" | "ndjson";

const EDITION_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Resolve the permanent dated archive URL (`/<editionDate>.<ext>`) for dated
 * snapshot artifacts so historical editions never point back to moving
 * `/latest.<ext>` aliases. Falls back to `latest.<ext>` only when undated.
 */
export function buildPublicDatasetSourceUrl(
  origin: string,
  topic: string,
  variant: DatasetVariant,
  editionDate?: string,
): string {
  const filename = editionDate && EDITION_DATE_PATTERN.test(editionDate)
    ? `${editionDate}.${variant}`
    : `latest.${variant}`;
  return `${origin}/datasets/${topic}/${filename}`;
}

/** Object values stay structured in JSON/NDJSON and are serialized as one JSON field in CSV; booleans stay native in JSON and render as `true`/`false` in CSV. */
type DatasetValue = string | number | boolean | null | Readonly<Record<string, unknown>>;

export interface DatasetColumn<T> {
  header: string;
  accessor: (row: T, index: number) => DatasetValue;
}

export interface PublicDatasetMetadata {
  endpoint: string;
  asOfISO: string;
  sourceUrl: (variant: DatasetVariant) => string;
  methodologyLabel: string;
  freshnessContract?: string;
  sourceGeneration?: string;
  sourceCoverage?: { coveredFromSec: number; coveredThroughSec: number };
  sourceObservationStartedAtISO?: string;
  windowSnapshotAsOfISO?: string;
  metadataStatus?: "approximated";
  metadataNote?: string;
  /**
   * Optional versioned display projection; JSON in `_meta` and the NDJSON
   * preamble only. The CSV keeps its pre-wave single `#` preamble so Sheets
   * `IMPORTDATA` users still read a table, not a comment block.
   */
  displayProjection?: Readonly<Record<string, unknown>>;
}

const FRESHNESS_CONTRACT = "point-in-time sample; not guaranteed to track production freshness";

function metadataFields(metadata: PublicDatasetMetadata, variant: DatasetVariant) {
  return {
    endpoint: metadata.endpoint,
    asOfISO: metadata.asOfISO,
    sourceUrl: metadata.sourceUrl(variant),
    methodologyLabel: metadata.methodologyLabel,
    freshnessContract: metadata.freshnessContract ?? FRESHNESS_CONTRACT,
    ...(metadata.sourceCoverage ? { sourceCoverage: metadata.sourceCoverage } : {}),
    ...(metadata.sourceGeneration ? { sourceGeneration: metadata.sourceGeneration } : {}),
    ...(metadata.sourceObservationStartedAtISO ? { sourceObservationStartedAtISO: metadata.sourceObservationStartedAtISO } : {}),
    ...(metadata.windowSnapshotAsOfISO ? { windowSnapshotAsOfISO: metadata.windowSnapshotAsOfISO } : {}),
    ...(metadata.metadataStatus ? { metadataStatus: metadata.metadataStatus, metadataNote: metadata.metadataNote } : {}),
    ...(metadata.displayProjection ? { displayProjection: metadata.displayProjection } : {}),
  };
}

function preambleLine(metadata: PublicDatasetMetadata, variant: DatasetVariant): string {
  const suffix = metadata.metadataStatus ? ` | Metadata: ${metadata.metadataStatus}${metadata.metadataNote ? ` (${metadata.metadataNote})` : ""}` : "";
  const provenance = metadata.sourceGeneration
    ? ` | Source generation: ${metadata.sourceGeneration} | Source observation started: ${metadata.sourceObservationStartedAtISO} | Window snapshot as of: ${metadata.windowSnapshotAsOfISO}`
    : "";
  return `Pharos pharos.watch | Endpoint: ${metadata.endpoint} | As of: ${metadata.asOfISO} | URL: ${metadata.sourceUrl(variant)} | Methodology: ${metadata.methodologyLabel} | Freshness: ${metadata.freshnessContract ?? FRESHNESS_CONTRACT}${provenance}${metadata.sourceCoverage ? ` | Source coverage (Unix seconds): [${metadata.sourceCoverage.coveredFromSec}, ${metadata.sourceCoverage.coveredThroughSec})` : ""}${suffix}`;
}

export function buildPublicDatasetArtifacts<T>({
  rows,
  columns,
  metadata,
}: {
  rows: T[];
  columns: DatasetColumn<T>[];
  metadata: PublicDatasetMetadata;
}): { csv: string; json: string; ndjson: string } {
  const projectedRows: Array<Record<string, DatasetValue>> = rows.map((row, rowIndex) =>
    Object.fromEntries(columns.map((column) => [column.header, column.accessor(row, rowIndex)])),
  );
  return renderDatasetRows(projectedRows, columns.map(({ header }) => header), metadata);
}

/** Reuse the exact wire encoding when checking sibling formats against the JSON projection. */
export function renderDatasetRows(
  projectedRows: Record<string, DatasetValue>[], headers: string[], metadata: PublicDatasetMetadata,
) {
  const csvRows = projectedRows.map((row) => headers.map((header) => {
    const value = row[header];
    return escapeCsvField(value !== null && typeof value === "object" ? JSON.stringify(value) : value);
  }).join(","));

  return {
    csv: [
      `# ${preambleLine(metadata, "csv")}`,
      headers.join(","),
      ...csvRows,
    ].join("\n") + "\n",
    json: JSON.stringify(
      {
        _meta: { ...metadataFields(metadata, "json"), rowCount: projectedRows.length },
        rows: projectedRows,
      },
      null,
      2,
    ) + "\n",
    ndjson: [
      JSON.stringify({ _meta: metadataFields(metadata, "ndjson") }),
      ...projectedRows.map((row) => JSON.stringify(row)),
    ].join("\n") + "\n",
  };
}

export interface JsonArtifact {
  _meta: Omit<PublicDatasetMetadata, "sourceUrl"> & { rowCount: number; sourceUrl: string };
  rows: Parameters<typeof renderDatasetRows>[0];
}

/** Compare deployment bytes against a canonical rendering without rewriting historical editions. */
export function validateDatasetEditionParity(topic: string, artifactDate: string, artifact: JsonArtifact,
  files: Record<DatasetVariant, string | Buffer>): { ok: true } | { ok: false; reason: string } {
  const { _meta: jsonMetadata, rows } = artifact;
  if (jsonMetadata?.endpoint !== topic || !Array.isArray(rows) || !rows.every(isRecord) || jsonMetadata.rowCount !== rows.length) {
    return { ok: false, reason: `${topic} invalid dataset metadata or rows` };
  }
  // Older committed exports used latest.* for provenance. Preserve that
  // contract only when the embedded snapshot clock still dates the edition.
  const clock = jsonMetadata.windowSnapshotAsOfISO ?? jsonMetadata.asOfISO;
  const legacy = jsonMetadata.sourceUrl === buildPublicDatasetSourceUrl(SITE_ORIGIN, topic, "json");
  const timestamp = z.iso.datetime();
  if (!timestamp.safeParse(jsonMetadata.asOfISO).success || !timestamp.safeParse(clock).success
    || (jsonMetadata.sourceObservationStartedAtISO !== undefined && !timestamp.safeParse(jsonMetadata.sourceObservationStartedAtISO).success)) {
    return { ok: false, reason: `${topic} invalid ISO timestamp; expected a valid non-future snapshot date` };
  }
  if (clock.slice(0, 10) !== artifactDate || typeof jsonMetadata.methodologyLabel !== "string") {
    return { ok: false, reason: `${topic} metadata does not match ${artifactDate}` };
  }
  const headers = rows.length ? Object.keys(rows[0]!) : files.csv.toString().split("\n", 2)[1]?.split(",") ?? [];
  if (!headers.length || headers.some((header) => !header)) return { ok: false, reason: `${topic} missing CSV columns` };
  if (rows.some((row) => Object.keys(row).length !== headers.length || headers.some((name) => !Object.hasOwn(row, name)))) {
    return { ok: false, reason: `${topic} inconsistent JSON columns` };
  }
  const expected = renderDatasetRows(rows, headers, {
    ...jsonMetadata, sourceUrl: (variant) => buildPublicDatasetSourceUrl(SITE_ORIGIN, topic, variant, legacy ? undefined : artifactDate),
  });
  for (const variant of ["json", "ndjson", "csv"] as const) {
    const bytes = files[variant];
    if (typeof bytes === "string" ? bytes !== expected[variant] : !bytes.equals(Buffer.from(expected[variant]))) return { ok: false, reason: `${topic} ${variant} format parity failed` };
  }
  return { ok: true };
}
