import { PUBLIC_DATASET_TOPICS, type PublicDatasetTopic } from "./api-endpoints/datasets";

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

/** Throw unless the bytes are this topic's own export, not an error page served under its content type. */
export function assertDatasetEdition({ topic, date, extension }: DatasetEditionIdentity, bytes: Uint8Array): void {
  const fail = (reason: string) => new Error(`Invalid dataset edition ${topic}/${date}.${extension}: ${reason}`);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  if (extension === "csv") {
    if (!text.startsWith(`# Pharos pharos.watch | Endpoint: ${topic} |`)) throw fail("missing Pharos preamble");
    return;
  }
  type EditionRecord = { _meta?: { endpoint?: unknown; rowCount?: unknown }; rows?: unknown } | null;
  let records: EditionRecord[];
  try {
    records = (extension === "json" ? [text] : text.trimEnd().split("\n")).map((record) => JSON.parse(record) as EditionRecord);
  } catch {
    throw fail("unparseable");
  }
  const [head] = records;
  if (head?._meta?.endpoint !== topic) throw fail("wrong or missing _meta.endpoint");
  if (extension === "json" && (!Array.isArray(head.rows) || head.rows.length !== head._meta.rowCount)) {
    throw fail("rows disagree with _meta.rowCount");
  }
}
