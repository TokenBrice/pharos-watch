#!/usr/bin/env node
/**
 * Offline operator CLI for the public_snapshots cold R2 archive (#2409).
 * Release A ships the code and dry-run/gated commands only; live R2 copying
 * and inline deletion are Release B operations. Every single-invocation
 * mutation requires --execute, and delete-inline additionally requires the
 * explicit reader-floor, restore-parity, lifecycle and Time Travel gates.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import {
  PUBLIC_SNAPSHOT_ARCHIVE_ACCESS_KEY_ENV,
  PUBLIC_SNAPSHOT_ARCHIVE_BUCKET,
  PUBLIC_SNAPSHOT_ARCHIVE_DELETE_BATCH_MAX_BYTES,
  PUBLIC_SNAPSHOT_ARCHIVE_DELETE_BATCH_MAX_ROWS,
  PUBLIC_SNAPSHOT_ARCHIVE_DELETE_MAX_ROWS_PER_WINDOW,
  PUBLIC_SNAPSHOT_ARCHIVE_DELETE_MIN_SPACING_MS,
  PUBLIC_SNAPSHOT_ARCHIVE_MANIFEST_PREFIX,
  PUBLIC_SNAPSHOT_ARCHIVE_MAX_COMPRESSED_BYTES,
  PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES,
  PUBLIC_SNAPSHOT_ARCHIVE_OFFLOAD_AGE_DAYS,
  PUBLIC_SNAPSHOT_ARCHIVE_OBJECT_PREFIX,
  PUBLIC_SNAPSHOT_ARCHIVE_SECRET_KEY_ENV,
  SHA256_HEX_PATTERN,
  buildPublicSnapshotArchiveManifest,
  isValidManifestForArchiveRow,
  isValidPublicSnapshotArchiveRow,
  publicSnapshotArchiveManifestKey,
  publicSnapshotArchiveObjectKey,
  type PublicSnapshotArchiveRow,
} from "@shared/lib/public-snapshot-archive";
import {
  assertCliUsage,
  parseCliInteger,
  parseStrictCliArgs,
  runDirectCli,
  writeFileResolved,
} from "../lib/cli-args.mjs";
import { createD1Client, decodeD1Envelopes, sqlString, type D1Client } from "../lib/remote-d1";
import { R2ObjectExistsError, SignedR2ObjectClient } from "../lib/r2-object-client";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MODE_OPTIONS: Record<string, readonly string[]> = {
  copy: ["date", "dates", "pilot-limit", "lifecycle-receipt", "receipt", "execute", "database", "local"],
  verify: ["date", "dates", "receipt", "database", "local"],
  restore: ["sqlite", "date", "dates", "receipt", "database", "local"],
  "publish-pointers": ["date", "dates", "pilot-limit", "receipt", "execute", "database", "local"],
  "delete-inline": [
    "date", "dates", "max-rows", "spacing-ms", "reader-floor-receipt", "restore-receipt", "lifecycle-receipt",
    "time-travel-bookmark", "confirm-reader-floor", "confirm-restore-parity", "confirm-time-travel", "execute", "database", "local",
  ],
};
/** `hex()` doubles the stored bytes and D1 rejects any single column value above 2,000,000 bytes (#2409). */
const INLINE_PAYLOAD_CHUNK_BYTES = 500_000;
const RESTORE_RECEIPT_KIND = "public-snapshot-archive-restore";
const RESTORE_RECEIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const USAGE = `Usage: npx tsx scripts/maintenance/offload-public-snapshots.ts <mode> [options]
  copy             [--date YYYY-MM-DD ...] [--dates YYYY-MM-DD,...] [--pilot-limit N] [--lifecycle-receipt <file>] [--receipt <file>] [--execute]
  verify           [--date YYYY-MM-DD ...] [--dates YYYY-MM-DD,...] [--receipt <file>]
  restore          --sqlite <scratch.sqlite> [--date YYYY-MM-DD ...] [--dates YYYY-MM-DD,...] [--receipt <file>]
  publish-pointers [--date YYYY-MM-DD ...] [--dates YYYY-MM-DD,...] [--pilot-limit N] [--receipt <file>] [--execute]
  delete-inline    [--date YYYY-MM-DD ...] [--dates YYYY-MM-DD,...] [--max-rows N] [--spacing-ms N]
                   --reader-floor-receipt <file> --restore-receipt <file> --lifecycle-receipt <file>
                   --time-travel-bookmark <bookmark> --confirm-reader-floor --confirm-restore-parity --confirm-time-travel [--execute]
Common: --database <name> (default stablecoin-db), --local, -h/--help.
Dry-run is the default for copy, publish-pointers and delete-inline; --execute is required for any R2/D1 mutation.
R2 uses ${PUBLIC_SNAPSHOT_ARCHIVE_ACCESS_KEY_ENV}, ${PUBLIC_SNAPSHOT_ARCHIVE_SECRET_KEY_ENV} and CLOUDFLARE_ACCOUNT_ID.
`;

export interface OffloadSnapshotDeps {
  d1?: Pick<D1Client, "queryRaw" | "executeStatements"> & Partial<Pick<D1Client, "query">>;
  r2?: Pick<SignedR2ObjectClient, "get" | "put">;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  stdout?: { write: (text: string) => void };
}

interface InlineCandidate {
  snapshot_date: string;
  methodology_versions: string;
  content_hash: string;
  byte_size: number;
  created_at: number;
  inline_compressed_byte_size?: number;
}

interface DeleteCandidate extends InlineCandidate {
  inline_methodology_versions: string;
  inline_content_hash: string;
  inline_byte_size: number;
  inline_created_at: number;
  inline_stored_bytes: number;
  archive_methodology_versions: string;
  archive_content_hash: string;
  archive_byte_size: number;
  archive_created_at: number;
  compressed_sha256: string;
  compressed_byte_size: number;
  object_key: string;
  manifest_sha256: string;
}

interface InlineSnapshotRow extends InlineCandidate {
  payload_gz_hex: string;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" ? [value] : [];
}

function parseStrictDate(value: string): string {
  assertCliUsage(/^\d{4}-\d{2}-\d{2}$/.test(value), `Invalid date: ${value}`);
  const date = new Date(`${value}T00:00:00.000Z`);
  assertCliUsage(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value, `Invalid date: ${value}`);
  return value;
}

function parseDateSelection(values: Record<string, unknown>): string[] {
  const raw = [...asStringList(values.date), ...asStringList(values.dates).flatMap((value) => value.split(","))];
  // An empty component (e.g. `--dates ","`) would otherwise widen the selection to every row.
  assertCliUsage(raw.every((value) => value.trim().length > 0), "--date/--dates must not contain empty components");
  return [...new Set(raw.map((value) => parseStrictDate(value.trim())))].sort();
}

function parseOptionalLimit(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  return parseCliInteger(value, { name: label, min: 1, max: 10_000 });
}

function cutoffDate(now: Date, ageDays = PUBLIC_SNAPSHOT_ARCHIVE_OFFLOAD_AGE_DAYS): string {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(midnight - ageDays * 86_400_000).toISOString().slice(0, 10);
}

function datePredicate(column: string, dates: readonly string[]): string {
  if (dates.length === 0) return "";
  return ` AND ${column} IN (${dates.map((date) => sqlString(date)).join(", ")})`;
}

function selectRows<T>(d1: Pick<D1Client, "queryRaw">, sql: string): T[] {
  const envelopes = decodeD1Envelopes(JSON.parse(d1.queryRaw(sql)));
  if (envelopes.length !== 1) throw new Error("public-snapshot-query-envelope-invalid");
  const envelope = envelopes[0]!;
  if (envelope.success !== true) throw new Error("public-snapshot-query-failed");
  return envelope.results as T[];
}

function createD1(values: Record<string, unknown>, deps: OffloadSnapshotDeps) {
  if (deps.d1) return deps.d1;
  return createD1Client(asString(values.database) ?? "stablecoin-db", {
    cwd: resolve(REPO_ROOT, "worker"),
    target: asBoolean(values.local) ? "local" : "remote",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function createR2(deps: OffloadSnapshotDeps): Pick<SignedR2ObjectClient, "get" | "put"> {
  return deps.r2 ?? new SignedR2ObjectClient({
    bucket: PUBLIC_SNAPSHOT_ARCHIVE_BUCKET,
    accessKeyEnv: PUBLIC_SNAPSHOT_ARCHIVE_ACCESS_KEY_ENV,
    secretKeyEnv: PUBLIC_SNAPSHOT_ARCHIVE_SECRET_KEY_ENV,
  });
}

function writeOutput(deps: OffloadSnapshotDeps, value: unknown): void {
  (deps.stdout ?? process.stdout).write(`${JSON.stringify(value)}\n`);
}

async function putVerifiedImmutable(
  r2: Pick<SignedR2ObjectClient, "get" | "put">,
  key: string,
  body: Buffer | Uint8Array,
  contentType: string,
): Promise<"written" | "reused"> {
  try {
    await r2.put(key, body, { ifNoneMatch: "*", contentType });
  } catch (error) {
    if (!(error instanceof R2ObjectExistsError)) throw error;
    const existing = await r2.get(key);
    if (!existing || !existing.equals(Buffer.from(body))) {
      throw new Error(`archive-existing-object-mismatch:${key}`);
    }
    return "reused";
  }
  const stored = await r2.get(key);
  if (!stored || !stored.equals(Buffer.from(body))) {
    throw new Error(`archive-readback-mismatch:${key}`);
  }
  return "written";
}

function inflateAndVerifyArchiveRow(row: PublicSnapshotArchiveRow, compressed: Buffer): Buffer {
  const date = row.snapshot_date;
  if (!isValidPublicSnapshotArchiveRow(row)) throw new Error(`archive-row-invalid:${date}`);
  if (compressed.byteLength !== row.compressed_byte_size) throw new Error(`archive-compressed-length-drift:${date}`);
  if (sha256Hex(compressed) !== row.compressed_sha256) throw new Error(`archive-compressed-sha256-drift:${date}`);
  let inflated: Buffer;
  try {
    inflated = gunzipSync(compressed, { maxOutputLength: PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES });
  } catch {
    throw new Error(`archive-gzip-inflate-failed:${date}`);
  }
  if (inflated.byteLength !== row.byte_size) throw new Error(`archive-raw-length-drift:${date}`);
  if (sha256Hex(inflated) !== row.content_hash) throw new Error(`archive-content-hash-drift:${date}`);
  return inflated;
}

async function readVerifiedArchive(
  r2: Pick<SignedR2ObjectClient, "get" | "put">,
  row: PublicSnapshotArchiveRow,
): Promise<{ compressed: Buffer; inflated: Buffer }> {
  const date = row.snapshot_date;
  if (!isValidPublicSnapshotArchiveRow(row)) throw new Error(`archive-row-invalid:${date}`);
  const compressed = await r2.get(row.object_key);
  if (!compressed) throw new Error(`archive-object-missing:${date}:${row.object_key}`);
  const inflated = inflateAndVerifyArchiveRow(row, compressed);
  const manifestBytes = await r2.get(publicSnapshotArchiveManifestKey(row.manifest_sha256));
  if (!manifestBytes) throw new Error(`archive-manifest-missing:${date}:${row.manifest_sha256}`);
  if (sha256Hex(manifestBytes) !== row.manifest_sha256) throw new Error(`archive-manifest-sha256-drift:${date}`);
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error(`archive-manifest-invalid-json:${date}`);
  }
  if (!isValidManifestForArchiveRow(manifest, row)) throw new Error(`archive-manifest-mismatch:${date}`);
  return { compressed, inflated };
}

function buildArchiveRowFromInline(inline: InlineSnapshotRow): { row: PublicSnapshotArchiveRow; compressed: Buffer; inflated: Buffer; manifestJson: string } {
  if (!SHA256_HEX_PATTERN.test(inline.content_hash)) throw new Error(`inline-content-hash-invalid:${inline.snapshot_date}`);
  if (!Number.isSafeInteger(inline.byte_size) || inline.byte_size <= 0 || inline.byte_size > PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES) {
    throw new Error(`inline-byte-size-invalid:${inline.snapshot_date}`);
  }
  if (inline.payload_gz_hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(inline.payload_gz_hex)) {
    throw new Error(`inline-payload-hex-invalid:${inline.snapshot_date}`);
  }
  const compressed = Buffer.from(inline.payload_gz_hex, "hex");
  if (compressed.byteLength <= 0 || compressed.byteLength > PUBLIC_SNAPSHOT_ARCHIVE_MAX_COMPRESSED_BYTES) {
    throw new Error(`inline-compressed-size-invalid:${inline.snapshot_date}`);
  }
  const compressedSha256 = sha256Hex(compressed);
  const base: Omit<PublicSnapshotArchiveRow, "manifest_sha256"> = {
    snapshot_date: inline.snapshot_date,
    methodology_versions: inline.methodology_versions,
    content_hash: inline.content_hash,
    byte_size: inline.byte_size,
    created_at: inline.created_at,
    compressed_sha256: compressedSha256,
    compressed_byte_size: compressed.byteLength,
    object_key: publicSnapshotArchiveObjectKey(compressedSha256),
  };
  const inflated = inflateAndVerifyArchiveRow({ ...base, manifest_sha256: "0".repeat(64) }, compressed);
  let envelope: unknown;
  try {
    envelope = JSON.parse(inflated.toString("utf8"));
  } catch {
    throw new Error(`inline-envelope-invalid-json:${inline.snapshot_date}`);
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)
    || (envelope as { snapshotDate?: unknown }).snapshotDate !== inline.snapshot_date) {
    throw new Error(`inline-envelope-date-mismatch:${inline.snapshot_date}`);
  }
  const { manifestJson } = buildPublicSnapshotArchiveManifest(base);
  const manifestSha256 = sha256Hex(manifestJson);
  return { row: { ...base, manifest_sha256: manifestSha256 }, compressed, inflated, manifestJson };
}

function listInlineCandidates(
  d1: Pick<D1Client, "queryRaw">,
  options: { dates: readonly string[]; cutoff: string; unarchivedOnly: boolean; limit?: number },
): { rows: InlineCandidate[]; truncated: boolean } {
  const limitClause = options.limit !== undefined ? ` LIMIT ${options.limit + 1}` : "";
  // SAFETY: dates/cutoff are validated calendar dates escaped by sqlString; table/column names and ordering are constants.
  const rows = selectRows<InlineCandidate>(d1, `SELECT s.snapshot_date, s.methodology_versions, s.content_hash,
      s.byte_size, s.created_at, length(s.payload_gz) AS inline_compressed_byte_size
    FROM public_snapshots s
    ${options.unarchivedOnly ? "LEFT JOIN public_snapshot_archive a ON a.snapshot_date = s.snapshot_date" : ""}
    WHERE s.snapshot_date < ${sqlString(options.cutoff)}
    ${options.unarchivedOnly ? "AND a.snapshot_date IS NULL" : ""}
    ${datePredicate("s.snapshot_date", options.dates)}
    ORDER BY s.snapshot_date ASC${limitClause}`);
  if (options.limit !== undefined && rows.length > options.limit) {
    return { rows: rows.slice(0, options.limit), truncated: true };
  }
  return { rows, truncated: false };
}

function fetchInlineSnapshot(d1: Pick<D1Client, "queryRaw">, date: string): InlineSnapshotRow | null {
  // SAFETY: date is a validated calendar date escaped by sqlString; table/column names are constants.
  const metadata = selectRows<InlineSnapshotRow>(d1, `SELECT snapshot_date, methodology_versions, content_hash,
      byte_size, created_at, length(payload_gz) AS inline_compressed_byte_size
    FROM public_snapshots WHERE snapshot_date = ${sqlString(date)} LIMIT 1`)[0];
  if (!metadata) return null;
  const byteSize = metadata.inline_compressed_byte_size;
  if (typeof byteSize !== "number" || !Number.isSafeInteger(byteSize) || byteSize <= 0 || byteSize > PUBLIC_SNAPSHOT_ARCHIVE_MAX_COMPRESSED_BYTES) {
    throw new Error(`inline-compressed-size-invalid:${date}`);
  }
  let payloadGzHex = "";
  for (let offset = 1; offset <= byteSize; offset += INLINE_PAYLOAD_CHUNK_BYTES) {
    // SAFETY: offset and INLINE_PAYLOAD_CHUNK_BYTES are bounded integers; date is escaped by sqlString.
    const chunk = selectRows<{ payload_gz_hex: unknown }>(d1, `SELECT hex(substr(payload_gz, ${offset}, ${INLINE_PAYLOAD_CHUNK_BYTES})) AS payload_gz_hex
      FROM public_snapshots WHERE snapshot_date = ${sqlString(date)} LIMIT 1`)[0];
    if (!chunk || typeof chunk.payload_gz_hex !== "string") throw new Error(`inline-payload-chunk-missing:${date}:${offset}`);
    payloadGzHex += chunk.payload_gz_hex;
  }
  if (payloadGzHex.length !== byteSize * 2 || Buffer.from(payloadGzHex, "hex").byteLength !== byteSize) {
    throw new Error(`inline-payload-length-drift:${date}`);
  }
  return { ...metadata, payload_gz_hex: payloadGzHex };
}

function listArchivePointers(
  d1: Pick<D1Client, "queryRaw">,
  dates: readonly string[],
): PublicSnapshotArchiveRow[] {
  // SAFETY: dates are validated calendar dates escaped by sqlString; table/column names and ordering are constants.
  return selectRows<PublicSnapshotArchiveRow>(d1, `SELECT snapshot_date, methodology_versions, content_hash,
      byte_size, created_at, compressed_sha256, compressed_byte_size, object_key, manifest_sha256
    FROM public_snapshot_archive
    WHERE 1 = 1${datePredicate("snapshot_date", dates)}
    ORDER BY snapshot_date ASC`);
}

function listDeleteCandidates(
  d1: Pick<D1Client, "queryRaw">,
  options: { dates: readonly string[]; cutoff: string; maxRows: number },
): { rows: DeleteCandidate[]; truncated: boolean } {
  // SAFETY: dates/cutoff are validated calendar dates escaped by sqlString; table/column names and ordering are constants.
  const rows = selectRows<DeleteCandidate>(d1, `SELECT s.snapshot_date,
      s.methodology_versions AS inline_methodology_versions, s.content_hash AS inline_content_hash,
      s.byte_size AS inline_byte_size, s.created_at AS inline_created_at,
      length(s.payload_gz) AS inline_stored_bytes,
      a.methodology_versions AS archive_methodology_versions, a.content_hash AS archive_content_hash,
      a.byte_size AS archive_byte_size, a.created_at AS archive_created_at,
      a.compressed_sha256, a.compressed_byte_size, a.object_key, a.manifest_sha256
    FROM public_snapshots s
    JOIN public_snapshot_archive a ON a.snapshot_date = s.snapshot_date
    WHERE s.snapshot_date < ${sqlString(options.cutoff)}${datePredicate("s.snapshot_date", options.dates)}
    ORDER BY s.snapshot_date ASC
    LIMIT ${options.maxRows + 1}`);
  return {
    rows: rows.slice(0, options.maxRows),
    truncated: rows.length > options.maxRows,
  };
}

export function planDeleteBatches<T extends { compressed_byte_size: number }>(
  rows: readonly T[],
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const row of rows) {
    if (row.compressed_byte_size > PUBLIC_SNAPSHOT_ARCHIVE_DELETE_BATCH_MAX_BYTES) {
      throw new Error(`delete-row-exceeds-batch-byte-cap:${(row as { snapshot_date?: string }).snapshot_date ?? "unknown"}`);
    }
    if (
      current.length >= PUBLIC_SNAPSHOT_ARCHIVE_DELETE_BATCH_MAX_ROWS
      || currentBytes + row.compressed_byte_size > PUBLIC_SNAPSHOT_ARCHIVE_DELETE_BATCH_MAX_BYTES
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(row);
    currentBytes += row.compressed_byte_size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function readReceipt(path: string, label: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(resolve(process.cwd(), path), "utf8"));
  } catch (error) {
    throw new Error(`${label}-receipt-unreadable:${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}-receipt-invalid`);
  return value as Record<string, unknown>;
}

function validateLifecycleReceipt(receipt: Record<string, unknown>): void {
  if (
    receipt.schemaVersion !== 1
    || receipt.kind !== "public-snapshot-archive-lifecycle"
    || receipt.bucket !== PUBLIC_SNAPSHOT_ARCHIVE_BUCKET
    || isNaN(Date.parse(String(receipt.verifiedAt ?? "")))
    || !Array.isArray(receipt.permanentPrefixes)
    || !receipt.permanentPrefixes.includes(PUBLIC_SNAPSHOT_ARCHIVE_OBJECT_PREFIX.slice(0, PUBLIC_SNAPSHOT_ARCHIVE_OBJECT_PREFIX.lastIndexOf("sha256/")))
    || !receipt.permanentPrefixes.includes(PUBLIC_SNAPSHOT_ARCHIVE_MANIFEST_PREFIX)
  ) {
    throw new Error("lifecycle-receipt-invalid");
  }
}

function validateReaderFloorReceipt(receipt: Record<string, unknown>): void {
  if (
    receipt.schemaVersion !== 1
    || receipt.kind !== "public-snapshot-reader-floor"
    || receipt.workerName !== "stablecoin-api"
    || receipt.archiveReader !== true
    || typeof receipt.versionId !== "string"
    || receipt.versionId.trim().length === 0
    || isNaN(Date.parse(String(receipt.deployedAt ?? "")))
  ) {
    throw new Error("reader-floor-receipt-invalid");
  }
}

interface RestoreReceiptEntry {
  snapshotDate: string;
  compressedSha256: string;
  manifestSha256: string;
}

function validateRestoreReceipt(receipt: Record<string, unknown>, rows: readonly PublicSnapshotArchiveRow[], now: Date): void {
  const restoredDates = Array.isArray(receipt.restoredDates)
    ? receipt.restoredDates.filter((value): value is string => typeof value === "string")
    : [];
  const restored = Array.isArray(receipt.restored) ? receipt.restored : [];
  const verifiedAtMs = Date.parse(String(receipt.verifiedAt ?? ""));
  if (
    receipt.schemaVersion !== 1
    || receipt.kind !== RESTORE_RECEIPT_KIND
    || receipt.parity !== true
    || !Number.isFinite(verifiedAtMs)
    || verifiedAtMs > now.getTime()
    || now.getTime() - verifiedAtMs > RESTORE_RECEIPT_MAX_AGE_MS
  ) {
    throw new Error("restore-receipt-invalid");
  }
  for (const row of rows) {
    if (!restoredDates.includes(row.snapshot_date)) throw new Error(`restore-receipt-missing-date:${row.snapshot_date}`);
    const entry = restored.find((value): value is RestoreReceiptEntry =>
      Boolean(value) && typeof value === "object" && (value as { snapshotDate?: unknown }).snapshotDate === row.snapshot_date);
    if (
      !entry
      || entry.compressedSha256 !== row.compressed_sha256
      || entry.manifestSha256 !== row.manifest_sha256
    ) {
      throw new Error(`restore-receipt-archive-mismatch:${row.snapshot_date}`);
    }
  }
}

function validateTimeTravelBookmark(value: unknown): string {
  assertCliUsage(typeof value === "string" && /^[A-Za-z0-9._:-]{8,256}$/.test(value), "--time-travel-bookmark must be a non-empty bookmark token");
  return value as string;
}

async function runCopy(values: Record<string, unknown>, deps: OffloadSnapshotDeps): Promise<void> {
  const dates = parseDateSelection(values);
  const cutoff = cutoffDate((deps.now ?? (() => new Date()))());
  const limit = parseOptionalLimit(values["pilot-limit"], "--pilot-limit");
  const execute = asBoolean(values.execute);
  const d1 = createD1(values, deps);
  const { rows: candidates, truncated } = listInlineCandidates(d1, {
    dates,
    cutoff,
    unarchivedOnly: dates.length === 0,
    limit,
  });
  if (execute) {
    const receiptPath = asString(values["lifecycle-receipt"]);
    assertCliUsage(Boolean(receiptPath), "copy --execute requires --lifecycle-receipt");
    validateLifecycleReceipt(readReceipt(receiptPath!, "lifecycle"));
  }
  if (!execute) {
    writeOutput(deps, {
      mode: "copy",
      dryRun: true,
      candidateCount: candidates.length,
      dates: candidates.map((row) => row.snapshot_date),
      truncated,
    });
    return;
  }
  const r2 = createR2(deps);
  const copied: Array<Record<string, unknown>> = [];
  for (const candidate of candidates) {
    const inline = fetchInlineSnapshot(d1, candidate.snapshot_date);
    if (!inline) throw new Error(`inline-snapshot-missing:${candidate.snapshot_date}`);
    const { row, compressed, manifestJson } = buildArchiveRowFromInline(inline);
    const objectState = await putVerifiedImmutable(r2, row.object_key, compressed, "application/gzip");
    const manifestState = await putVerifiedImmutable(
      r2,
      publicSnapshotArchiveManifestKey(row.manifest_sha256),
      Buffer.from(manifestJson, "utf8"),
      "application/json",
    );
    await readVerifiedArchive(r2, row);
    copied.push({
      snapshotDate: row.snapshot_date,
      objectKey: row.object_key,
      manifestSha256: row.manifest_sha256,
      compressedByteSize: row.compressed_byte_size,
      byteSize: row.byte_size,
      objectState,
      manifestState,
    });
  }
  const result = {
    mode: "copy",
    dryRun: false,
    execute: true,
    copied,
    truncated,
    verifiedAt: (deps.now ?? (() => new Date()))().toISOString(),
  };
  const receiptPath = asString(values.receipt);
  if (receiptPath) writeFileResolved(receiptPath, `${JSON.stringify(result, null, 2)}\n`);
  writeOutput(deps, result);
}

async function runVerify(values: Record<string, unknown>, deps: OffloadSnapshotDeps): Promise<void> {
  const dates = parseDateSelection(values);
  const d1 = createD1(values, deps);
  const pointers = listArchivePointers(d1, dates);
  if (dates.length > 0) {
    const found = new Set(pointers.map((row) => row.snapshot_date));
    for (const date of dates) {
      if (!found.has(date)) throw new Error(`archive-pointer-missing:${date}`);
    }
  }
  const r2 = createR2(deps);
  const verified: Array<{ snapshotDate: string; compressedByteSize: number; byteSize: number }> = [];
  for (const row of pointers) {
    const { compressed, inflated } = await readVerifiedArchive(r2, row);
    const inline = fetchInlineSnapshot(d1, row.snapshot_date);
    if (inline) {
      if (
        inline.methodology_versions !== row.methodology_versions
        || inline.content_hash !== row.content_hash
        || inline.byte_size !== row.byte_size
        || inline.created_at !== row.created_at
      ) {
        throw new Error(`inline-archive-drift:${row.snapshot_date}`);
      }
      const inlineBytes = Buffer.from(inline.payload_gz_hex, "hex");
      if (inlineBytes.byteLength !== row.compressed_byte_size || sha256Hex(inlineBytes) !== row.compressed_sha256) {
        throw new Error(`inline-archive-body-drift:${row.snapshot_date}`);
      }
    }
    const envelope = JSON.parse(inflated.toString("utf8")) as { snapshotDate?: unknown };
    if (envelope.snapshotDate !== row.snapshot_date) throw new Error(`archive-envelope-date-mismatch:${row.snapshot_date}`);
    verified.push({
      snapshotDate: row.snapshot_date,
      compressedByteSize: compressed.byteLength,
      byteSize: inflated.byteLength,
    });
  }
  const result = {
    mode: "verify",
    verified,
    verifiedAt: (deps.now ?? (() => new Date()))().toISOString(),
  };
  const receiptPath = asString(values.receipt);
  if (receiptPath) writeFileResolved(receiptPath, `${JSON.stringify(result, null, 2)}\n`);
  writeOutput(deps, result);
}

function createScratchTables(sqlite: DatabaseSync): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS public_snapshots (
      snapshot_date TEXT PRIMARY KEY,
      payload_gz BLOB NOT NULL,
      methodology_versions TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS public_snapshot_archive (
      snapshot_date TEXT PRIMARY KEY,
      methodology_versions TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      compressed_sha256 TEXT NOT NULL,
      compressed_byte_size INTEGER NOT NULL,
      object_key TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL,
      archived_at INTEGER NOT NULL
    );
  `);
}

function dayResponseDigest(payload: Buffer): { dayEtag: string; coinEtagDigest: string } {
  const envelope = JSON.parse(payload.toString("utf8")) as { stablecoins?: Array<{ id?: unknown }> };
  const ids = Array.isArray(envelope.stablecoins)
    ? envelope.stablecoins.map((coin) => coin?.id).filter((id): id is string => typeof id === "string").sort()
    : [];
  return {
    dayEtag: sha256Hex(payload),
    coinEtagDigest: sha256Hex(JSON.stringify(ids)),
  };
}

async function runRestore(values: Record<string, unknown>, deps: OffloadSnapshotDeps): Promise<void> {
  const sqlitePath = asString(values.sqlite);
  assertCliUsage(Boolean(sqlitePath), "--sqlite <scratch.sqlite> is required for restore");
  const dates = parseDateSelection(values);
  const d1 = createD1(values, deps);
  const pointers = listArchivePointers(d1, dates);
  if (dates.length > 0) {
    const found = new Set(pointers.map((row) => row.snapshot_date));
    for (const date of dates) {
      if (!found.has(date)) throw new Error(`archive-pointer-missing:${date}`);
    }
  }
  const r2 = createR2(deps);
  const sqlite = new DatabaseSync(resolve(process.cwd(), sqlitePath!));
  const restoredDates: string[] = [];
  const restoredEntries: RestoreReceiptEntry[] = [];
  try {
    createScratchTables(sqlite);
    const insertInline = sqlite.prepare(`INSERT OR REPLACE INTO public_snapshots
      (snapshot_date, payload_gz, methodology_versions, content_hash, byte_size, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`);
    const insertArchive = sqlite.prepare(`INSERT OR REPLACE INTO public_snapshot_archive
      (snapshot_date, methodology_versions, content_hash, byte_size, created_at,
       compressed_sha256, compressed_byte_size, object_key, manifest_sha256, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const selectRestored = sqlite.prepare(`SELECT payload_gz, methodology_versions, content_hash, byte_size, created_at
      FROM public_snapshots WHERE snapshot_date = ?`);
    const archivedAt = Math.floor((deps.now ?? (() => new Date()))().getTime() / 1000);
    for (const row of pointers) {
      const { compressed, inflated } = await readVerifiedArchive(r2, row);
      insertInline.run(
        row.snapshot_date,
        compressed,
        row.methodology_versions,
        row.content_hash,
        row.byte_size,
        row.created_at,
      );
      insertArchive.run(
        row.snapshot_date,
        row.methodology_versions,
        row.content_hash,
        row.byte_size,
        row.created_at,
        row.compressed_sha256,
        row.compressed_byte_size,
        row.object_key,
        row.manifest_sha256,
        archivedAt,
      );
      const restored = selectRestored.get(row.snapshot_date) as {
        payload_gz: Uint8Array;
        methodology_versions: string;
        content_hash: string;
        byte_size: number;
        created_at: number;
      } | undefined;
      if (!restored) throw new Error(`restore-row-missing:${row.snapshot_date}`);
      const restoredBytes = Buffer.from(restored.payload_gz);
      if (
        !restoredBytes.equals(compressed)
        || restored.methodology_versions !== row.methodology_versions
        || restored.content_hash !== row.content_hash
        || restored.byte_size !== row.byte_size
        || restored.created_at !== row.created_at
      ) {
        throw new Error(`restore-readback-drift:${row.snapshot_date}`);
      }
      const inline = fetchInlineSnapshot(d1, row.snapshot_date);
      if (inline) {
        const sourceBytes = Buffer.from(inline.payload_gz_hex, "hex");
        if (
          !sourceBytes.equals(restoredBytes)
          || inline.methodology_versions !== row.methodology_versions
          || inline.content_hash !== row.content_hash
          || inline.byte_size !== row.byte_size
          || inline.created_at !== row.created_at
        ) {
          throw new Error(`restore-source-parity-drift:${row.snapshot_date}`);
        }
        const sourceDigest = dayResponseDigest(inflateAndVerifyArchiveRow(row, sourceBytes));
        const restoredDigest = dayResponseDigest(Buffer.from(gunzipSync(restoredBytes, {
          maxOutputLength: PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES,
        })));
        if (sourceDigest.dayEtag !== restoredDigest.dayEtag || sourceDigest.coinEtagDigest !== restoredDigest.coinEtagDigest) {
          throw new Error(`restore-response-parity-drift:${row.snapshot_date}`);
        }
      } else if (sha256Hex(inflated) !== row.content_hash) {
        throw new Error(`restore-content-hash-drift:${row.snapshot_date}`);
      }
      restoredDates.push(row.snapshot_date);
      restoredEntries.push({
        snapshotDate: row.snapshot_date,
        compressedSha256: row.compressed_sha256,
        manifestSha256: row.manifest_sha256,
      });
    }
    const expectedOrder = [...restoredDates].sort().reverse();
    const restoredDatesFromDb = (sqlite.prepare(
      "SELECT snapshot_date FROM public_snapshots ORDER BY snapshot_date DESC",
    ).all() as Array<{ snapshot_date: string }>).map((row) => row.snapshot_date);
    if (JSON.stringify(restoredDatesFromDb) !== JSON.stringify(expectedOrder)) {
      throw new Error("restore-pagination-order-drift");
    }
    const countBoundary = sqlite.prepare(
      "SELECT COUNT(*) AS count FROM public_snapshots WHERE snapshot_date < ?",
    );
    for (const date of expectedOrder) {
      const expectedCount = expectedOrder.filter((candidate) => candidate < date).length;
      const row = countBoundary.get(date) as { count: number };
      if (Number(row.count) !== expectedCount) throw new Error(`restore-pagination-boundary-drift:${date}`);
    }
  } finally {
    sqlite.close();
  }
  const result = {
    schemaVersion: 1,
    kind: RESTORE_RECEIPT_KIND,
    mode: "restore",
    sqlitePath: resolve(process.cwd(), sqlitePath!),
    restored: restoredEntries,
    restoredDates,
    parity: true,
    verifiedAt: (deps.now ?? (() => new Date()))().toISOString(),
  };
  const receiptPath = asString(values.receipt);
  if (receiptPath) writeFileResolved(receiptPath, `${JSON.stringify(result, null, 2)}\n`);
  writeOutput(deps, result);
}

async function runPublishPointers(values: Record<string, unknown>, deps: OffloadSnapshotDeps): Promise<void> {
  const dates = parseDateSelection(values);
  const cutoff = cutoffDate((deps.now ?? (() => new Date()))());
  const limit = parseOptionalLimit(values["pilot-limit"], "--pilot-limit");
  const execute = asBoolean(values.execute);
  const d1 = createD1(values, deps);
  const { rows: candidates, truncated } = listInlineCandidates(d1, {
    dates,
    cutoff,
    unarchivedOnly: true,
    limit,
  });
  const r2 = createR2(deps);
  const published: string[] = [];
  const planned: string[] = [];
  for (const candidate of candidates) {
    const inline = fetchInlineSnapshot(d1, candidate.snapshot_date);
    if (!inline) throw new Error(`inline-snapshot-missing:${candidate.snapshot_date}`);
    const { row } = buildArchiveRowFromInline(inline);
    await readVerifiedArchive(r2, row);
    const existing = listArchivePointers(d1, [row.snapshot_date]).find((pointer) => pointer.snapshot_date === row.snapshot_date);
    if (existing) {
      if (
        existing.object_key !== row.object_key
        || existing.manifest_sha256 !== row.manifest_sha256
        || existing.content_hash !== row.content_hash
      ) {
        throw new Error(`archive-pointer-drift:${row.snapshot_date}`);
      }
      continue;
    }
    if (!execute) {
      planned.push(row.snapshot_date);
      continue;
    }
    const archivedAt = Math.floor((deps.now ?? (() => new Date()))().getTime() / 1000);
    // SAFETY: all string values are SQL-escaped, and validated integer/checksum fields are interpolated numerically.
    const statement = `INSERT OR IGNORE INTO public_snapshot_archive
      (snapshot_date, methodology_versions, content_hash, byte_size, created_at,
       compressed_sha256, compressed_byte_size, object_key, manifest_sha256, archived_at)
      VALUES (${sqlString(row.snapshot_date)}, ${sqlString(row.methodology_versions)}, ${sqlString(row.content_hash)},
              ${row.byte_size}, ${row.created_at}, ${sqlString(row.compressed_sha256)}, ${row.compressed_byte_size},
              ${sqlString(row.object_key)}, ${sqlString(row.manifest_sha256)}, ${archivedAt})`;
    d1.executeStatements([statement], "public-snapshot-archive-pointer");
    const stored = listArchivePointers(d1, [row.snapshot_date]).find((pointer) => pointer.snapshot_date === row.snapshot_date);
    if (!stored || stored.object_key !== row.object_key || stored.manifest_sha256 !== row.manifest_sha256) {
      throw new Error(`archive-pointer-readback-mismatch:${row.snapshot_date}`);
    }
    published.push(row.snapshot_date);
  }
  const result = {
    mode: "publish-pointers",
    dryRun: !execute,
    execute,
    published,
    planned,
    truncated,
    verifiedAt: (deps.now ?? (() => new Date()))().toISOString(),
  };
  const receiptPath = asString(values.receipt);
  if (receiptPath) writeFileResolved(receiptPath, `${JSON.stringify(result, null, 2)}\n`);
  writeOutput(deps, result);
}

async function runDeleteInline(values: Record<string, unknown>, deps: OffloadSnapshotDeps): Promise<void> {
  const dates = parseDateSelection(values);
  const cutoff = cutoffDate((deps.now ?? (() => new Date()))());
  const maxRows = values["max-rows"] === undefined
    ? PUBLIC_SNAPSHOT_ARCHIVE_DELETE_MAX_ROWS_PER_WINDOW
    : parseCliInteger(values["max-rows"], {
      name: "--max-rows",
      min: 1,
      max: PUBLIC_SNAPSHOT_ARCHIVE_DELETE_MAX_ROWS_PER_WINDOW,
    });
  const spacingMs = values["spacing-ms"] === undefined
    ? PUBLIC_SNAPSHOT_ARCHIVE_DELETE_MIN_SPACING_MS
    : parseCliInteger(values["spacing-ms"], {
      name: "--spacing-ms",
      min: PUBLIC_SNAPSHOT_ARCHIVE_DELETE_MIN_SPACING_MS,
      max: 3_600_000,
    });
  const execute = asBoolean(values.execute);
  const d1 = createD1(values, deps);
  const { rows: candidates, truncated } = listDeleteCandidates(d1, { dates, cutoff, maxRows });
  if (candidates.length === 0) {
    writeOutput(deps, { mode: "delete-inline", dryRun: !execute, execute, deleted: [], candidateCount: 0, truncated });
    return;
  }
  const batches = planDeleteBatches(candidates);
  if (!execute) {
    writeOutput(deps, {
      mode: "delete-inline",
      dryRun: true,
      execute: false,
      candidateCount: candidates.length,
      candidateBytes: candidates.reduce((sum, row) => sum + row.compressed_byte_size, 0),
      dates: candidates.map((row) => row.snapshot_date),
      batches: batches.map((batch) => batch.map((row) => row.snapshot_date)),
      truncated,
    });
    return;
  }
  assertCliUsage(asBoolean(values["confirm-reader-floor"]), "delete-inline --execute requires --confirm-reader-floor");
  assertCliUsage(asBoolean(values["confirm-restore-parity"]), "delete-inline --execute requires --confirm-restore-parity");
  assertCliUsage(asBoolean(values["confirm-time-travel"]), "delete-inline --execute requires --confirm-time-travel");
  const readerFloorPath = asString(values["reader-floor-receipt"]);
  const restorePath = asString(values["restore-receipt"]);
  const lifecyclePath = asString(values["lifecycle-receipt"]);
  assertCliUsage(Boolean(readerFloorPath), "delete-inline --execute requires --reader-floor-receipt");
  assertCliUsage(Boolean(restorePath), "delete-inline --execute requires --restore-receipt");
  assertCliUsage(Boolean(lifecyclePath), "delete-inline --execute requires --lifecycle-receipt");
  validateReaderFloorReceipt(readReceipt(readerFloorPath!, "reader-floor"));
  const archiveRows = candidates.map((candidate): PublicSnapshotArchiveRow => ({
    snapshot_date: candidate.snapshot_date,
    methodology_versions: candidate.archive_methodology_versions,
    content_hash: candidate.archive_content_hash,
    byte_size: candidate.archive_byte_size,
    created_at: candidate.archive_created_at,
    compressed_sha256: candidate.compressed_sha256,
    compressed_byte_size: candidate.compressed_byte_size,
    object_key: candidate.object_key,
    manifest_sha256: candidate.manifest_sha256,
  }));
  validateRestoreReceipt(readReceipt(restorePath!, "restore"), archiveRows, (deps.now ?? (() => new Date()))());
  validateLifecycleReceipt(readReceipt(lifecyclePath!, "lifecycle"));
  validateTimeTravelBookmark(values["time-travel-bookmark"]);

  const r2 = createR2(deps);
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const row = archiveRows[index]!;
    if (
      candidate.inline_methodology_versions !== row.methodology_versions
      || candidate.inline_content_hash !== row.content_hash
      || candidate.inline_byte_size !== row.byte_size
      || candidate.inline_created_at !== row.created_at
      || candidate.inline_stored_bytes !== row.compressed_byte_size
    ) {
      throw new Error(`delete-inline-archive-drift:${candidate.snapshot_date}`);
    }
    await readVerifiedArchive(r2, row);
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  const deleted: string[] = [];
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    if (batchIndex > 0) await sleep(spacingMs);
    const batch = batches[batchIndex]!;
    for (const candidate of batch) {
      const inline = fetchInlineSnapshot(d1, candidate.snapshot_date);
      if (!inline) throw new Error(`delete-inline-missing:${candidate.snapshot_date}`);
      const inlineBytes = Buffer.from(inline.payload_gz_hex, "hex");
      if (
        inlineBytes.byteLength !== candidate.compressed_byte_size
        || sha256Hex(inlineBytes) !== candidate.compressed_sha256
      ) {
        throw new Error(`delete-inline-body-drift:${candidate.snapshot_date}`);
      }
    }
    const batchDates = batch.map((row) => row.snapshot_date);
    // Operator-gated batch delete of 1..5 validated snapshot_date primary keys (8 MiB cap, 50 rows/window).
    // SAFETY: batchDates are validated calendar dates escaped by sqlString and batchDates.length is a bounded integer (1..5); table/column names are constants.
    const dateList = batchDates.map((date) => sqlString(date)).join(", ");
    const deleteSql = `DELETE FROM public_snapshots WHERE snapshot_date IN (SELECT snapshot_date FROM public_snapshots WHERE snapshot_date IN (${dateList}) ORDER BY snapshot_date LIMIT ${batchDates.length})`;
    await Promise.resolve(d1.executeStatements([deleteSql], "public-snapshot-delete-inline"));
    const remaining = selectRows<{ snapshot_date: string }>(d1, `SELECT snapshot_date FROM public_snapshots
      WHERE snapshot_date IN (${batchDates.map((date) => sqlString(date)).join(", ")})`);
    if (remaining.length > 0) throw new Error(`delete-inline-ack-drift:${batchDates.join(",")}`);
    deleted.push(...batchDates);
  }
  writeOutput(deps, {
    mode: "delete-inline",
    dryRun: false,
    execute: true,
    deleted,
    batches: batches.length,
    spacingMs,
    truncated,
    verifiedAt: (deps.now ?? (() => new Date()))().toISOString(),
  });
}

export async function runPublicSnapshotOffloadCli(
  argv: readonly string[],
  deps: OffloadSnapshotDeps = {},
): Promise<void> {
  const { values, positionals } = parseStrictCliArgs(argv, {
    allowPositionals: true,
    options: {
      date: { type: "string", multiple: true },
      dates: { type: "string" },
      "pilot-limit": { type: "string" },
      sqlite: { type: "string" },
      receipt: { type: "string" },
      "lifecycle-receipt": { type: "string" },
      "reader-floor-receipt": { type: "string" },
      "restore-receipt": { type: "string" },
      "time-travel-bookmark": { type: "string" },
      "confirm-reader-floor": { type: "boolean" },
      "confirm-restore-parity": { type: "boolean" },
      "confirm-time-travel": { type: "boolean" },
      execute: { type: "boolean" },
      database: { type: "string" },
      local: { type: "boolean" },
      "max-rows": { type: "string" },
      "spacing-ms": { type: "string" },
    },
  });
  if (values.help === true) {
    (deps.stdout ?? process.stdout).write(USAGE);
    return;
  }
  const mode = positionals[0];
  const modes = ["copy", "verify", "restore", "publish-pointers", "delete-inline"];
  assertCliUsage(positionals.length === 1 && Boolean(mode) && modes.includes(mode!), "Exactly one mode is required: copy, verify, restore, publish-pointers, delete-inline");
  const typedValues = values as Record<string, unknown>;
  for (const key of Object.keys(typedValues)) {
    assertCliUsage(key === "help" || MODE_OPTIONS[mode!]!.includes(key), `--${key} is not valid for ${mode}`);
  }
  if (mode === "copy") await runCopy(typedValues, deps);
  else if (mode === "verify") await runVerify(typedValues, deps);
  else if (mode === "restore") await runRestore(typedValues, deps);
  else if (mode === "publish-pointers") await runPublishPointers(typedValues, deps);
  else await runDeleteInline(typedValues, deps);
}

runDirectCli(import.meta.url, () => runPublicSnapshotOffloadCli(process.argv.slice(2)), {
  label: "offload-public-snapshots",
  usage: USAGE,
});
