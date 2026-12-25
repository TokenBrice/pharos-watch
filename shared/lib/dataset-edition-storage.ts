import { PUBLIC_DATASET_TOPICS, type PublicDatasetTopic } from "./api-endpoints/datasets";
import { csvRecordWidths } from "./csv";

/** Dated dataset editions live in the permanent social-preview bucket, beside its other immutable records. */
export const DATASET_EDITION_OBJECT_PREFIX = "datasets/v1/";
/** Every edition from this date on must stay readable; the live canary enforces it. */
export const DATASET_EDITION_RETENTION_START = "2027-01-01";
export const DATASET_EDITION_CACHE_CONTROL = "public, max-age=3600";
export const DATASET_EDITION_CONTENT_TYPES = {
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
  ndjson: "application/x-ndjson; charset=utf-8",
} as const;

export type DatasetEditionExtension = keyof typeof DATASET_EDITION_CONTENT_TYPES;
export interface DatasetEditionIdentity {
  topic: PublicDatasetTopic;
  date: string;
  extension: DatasetEditionExtension;
  key: string;
}

/** Resolve `/datasets/<topic>/<YYYY-MM-DD>.<ext>`; aliases and unknown topics are not editions. */
export function datasetEditionIdentity(pathname: string): DatasetEditionIdentity | null {
  const [, topicName, date, extension] = /^\/datasets\/([a-z-]+)\/(\d{4}-\d{2}-\d{2})\.(csv|json|ndjson)$/.exec(pathname) ?? [];
  const topic = PUBLIC_DATASET_TOPICS.find((candidate) => candidate === topicName);
  if (!topic || !date || !extension) return null;
  const time = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) return null;
  return {
    topic, date, extension: extension as DatasetEditionExtension,
    key: `${DATASET_EDITION_OBJECT_PREFIX}${topic}/${date}.${extension}`,
  };
}

type EditionMeta = {
  endpoint?: unknown; rowCount?: unknown; asOfISO?: unknown; windowSnapshotAsOfISO?: unknown;
  displayProjection?: { snapshotDate?: unknown } | null;
};

/**
 * Throw unless the bytes are this topic's own export for this date, not an error page or
 * another day's edition served under its name. Returns the number of data records.
 */
export function assertDatasetEdition({ topic, date, extension }: DatasetEditionIdentity, bytes: Uint8Array): number {
  const fail = (reason: string) => new Error(`Invalid dataset edition ${topic}/${date}.${extension}: ${reason}`);
  // Depeg history is observed after its window, so the window's snapshot dates that edition.
  const assertDate = (snapshotAsOf: unknown) => {
    if (typeof snapshotAsOf !== "string" || snapshotAsOf.slice(0, 10) !== date) throw fail(`dated ${String(snapshotAsOf)}`);
  };
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  if (extension === "csv") {
    const preambleEnd = text.indexOf("\n");
    const preamble = text.slice(0, preambleEnd);
    if (!preamble.startsWith(`# Pharos pharos.watch | Endpoint: ${topic} |`)) throw fail("missing Pharos preamble");
    assertDate((/ \| Window snapshot as of: (\S+)/.exec(preamble) ?? / \| As of: (\S+)/.exec(preamble))?.[1]);
    const widths = text.endsWith("\n") ? csvRecordWidths(text.slice(preambleEnd + 1)) : null;
    if (!widths?.length || widths.some((width) => width !== widths[0])) throw fail("truncated or uneven CSV records");
    return widths.length - 1;
  }
  let records: ({ _meta?: EditionMeta; rows?: unknown } | null)[];
  try {
    records = (extension === "json" ? [text] : text.trimEnd().split("\n")).map((record) => JSON.parse(record) as typeof records[number]);
  } catch {
    throw fail("unparseable");
  }
  const [head] = records;
  const meta = head?._meta;
  if (meta?.endpoint !== topic) throw fail("wrong or missing _meta.endpoint");
  assertDate(meta.windowSnapshotAsOfISO ?? meta.asOfISO);
  if (meta.displayProjection) assertDate(meta.displayProjection.snapshotDate);
  if (extension === "ndjson") return records.length - 1;
  if (!Array.isArray(head?.rows) || head.rows.length !== meta.rowCount) throw fail("rows disagree with _meta.rowCount");
  return head.rows.length;
}

/** Throw unless every topic and date carries one valid file per format, and its formats hold the same number of records. */
export function assertDatasetEditionSets(editions: readonly (DatasetEditionIdentity & { bytes: Uint8Array })[]): void {
  const sets = new Map<string, Map<DatasetEditionExtension, number>>();
  for (const { bytes, ...identity } of editions) {
    const name = `${identity.topic}/${identity.date}`;
    const counts = sets.get(name) ?? new Map<DatasetEditionExtension, number>();
    sets.set(name, counts.set(identity.extension, assertDatasetEdition(identity, bytes)));
  }
  for (const [name, counts] of sets) {
    if (counts.size !== Object.keys(DATASET_EDITION_CONTENT_TYPES).length) {
      throw new Error(`Incomplete dataset edition ${name}: only ${[...counts.keys()].join(", ")}`);
    }
    if (new Set(counts.values()).size !== 1) {
      throw new Error(`Inconsistent dataset edition ${name}: ${[...counts].map(([extension, count]) => `${extension} ${count}`).join(", ")} records`);
    }
  }
}
