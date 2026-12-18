// Content-addressed cold archive contract for public_snapshots gzip bodies.
export const PUBLIC_SNAPSHOT_ARCHIVE_BUCKET = "pharos-public-snapshot-archive";
export const PUBLIC_SNAPSHOT_ARCHIVE_BUCKET_NAME = PUBLIC_SNAPSHOT_ARCHIVE_BUCKET;
export const PUBLIC_SNAPSHOT_ARCHIVE_OBJECT_PREFIX = "pinned/public-snapshots/v1/sha256/";
export const PUBLIC_SNAPSHOT_ARCHIVE_MANIFEST_PREFIX = "manifests/";
export const PUBLIC_SNAPSHOT_ARCHIVE_MAX_COMPRESSED_BYTES = 2_000_000;
export const PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES = 16 * 1024 * 1024;
export const PUBLIC_SNAPSHOT_ARCHIVE_GET_TIMEOUT_MS = 10_000;
/** Inline bodies become eligible only after 30 complete UTC days. */
export const PUBLIC_SNAPSHOT_ARCHIVE_OFFLOAD_AGE_DAYS = 30;
export const PUBLIC_SNAPSHOT_ARCHIVE_DELETE_BATCH_MAX_ROWS = 5;
export const PUBLIC_SNAPSHOT_ARCHIVE_DELETE_BATCH_MAX_BYTES = 8 * 1024 * 1024;
export const PUBLIC_SNAPSHOT_ARCHIVE_DELETE_MIN_SPACING_MS = 15_000;
export const PUBLIC_SNAPSHOT_ARCHIVE_DELETE_MAX_ROWS_PER_WINDOW = 50;

export type PublicSnapshotArchiveFailureReason =
  | "snapshot-archive-missing"
  | "snapshot-archive-timeout"
  | "snapshot-archive-integrity";

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export function publicSnapshotArchiveObjectKey(compressedSha256: string): string {
  return `${PUBLIC_SNAPSHOT_ARCHIVE_OBJECT_PREFIX}${compressedSha256}.json.gz`;
}

export function publicSnapshotArchiveManifestKey(manifestSha256: string): string {
  return `${PUBLIC_SNAPSHOT_ARCHIVE_MANIFEST_PREFIX}${manifestSha256}.json`;
}

export const PUBLIC_SNAPSHOT_ARCHIVE_ACCESS_KEY_ENV = "R2_PUBLIC_SNAPSHOT_ARCHIVE_ACCESS_KEY_ID";
export const PUBLIC_SNAPSHOT_ARCHIVE_SECRET_KEY_ENV = "R2_PUBLIC_SNAPSHOT_ARCHIVE_SECRET_ACCESS_KEY";

export interface PublicSnapshotArchiveRow {
  snapshot_date: string;
  methodology_versions: string;
  content_hash: string;
  byte_size: number;
  created_at: number;
  compressed_sha256: string;
  compressed_byte_size: number;
  object_key: string;
  manifest_sha256: string;
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isValidPublicSnapshotArchiveRow(row: PublicSnapshotArchiveRow): boolean {
  return (
    typeof row.snapshot_date === "string"
    && /^\d{4}-\d{2}-\d{2}$/.test(row.snapshot_date)
    && typeof row.methodology_versions === "string"
    && typeof row.content_hash === "string"
    && SHA256_HEX_PATTERN.test(row.content_hash)
    && isNonNegativeSafeInteger(row.byte_size)
    && row.byte_size > 0
    && row.byte_size <= PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES
    && isNonNegativeSafeInteger(row.created_at)
    && typeof row.compressed_sha256 === "string"
    && SHA256_HEX_PATTERN.test(row.compressed_sha256)
    && isNonNegativeSafeInteger(row.compressed_byte_size)
    && row.compressed_byte_size > 0
    && row.compressed_byte_size <= PUBLIC_SNAPSHOT_ARCHIVE_MAX_COMPRESSED_BYTES
    && row.object_key === publicSnapshotArchiveObjectKey(row.compressed_sha256)
    && typeof row.manifest_sha256 === "string"
    && SHA256_HEX_PATTERN.test(row.manifest_sha256)
  );
}

export interface PublicSnapshotArchiveManifest {
  schemaVersion: 1;
  kind: "public-snapshot-archive";
  snapshotDate: string;
  methodologyVersions: string;
  contentHash: string;
  byteSize: number;
  createdAt: number;
  compressedSha256: string;
  compressedByteSize: number;
  objectKey: string;
}

export function buildPublicSnapshotArchiveManifest(
  row: Omit<PublicSnapshotArchiveRow, "manifest_sha256">,
): { manifest: PublicSnapshotArchiveManifest; manifestJson: string } {
  const manifest: PublicSnapshotArchiveManifest = {
    schemaVersion: 1,
    kind: "public-snapshot-archive",
    snapshotDate: row.snapshot_date,
    methodologyVersions: row.methodology_versions,
    contentHash: row.content_hash,
    byteSize: row.byte_size,
    createdAt: row.created_at,
    compressedSha256: row.compressed_sha256,
    compressedByteSize: row.compressed_byte_size,
    objectKey: row.object_key,
  };
  return { manifest, manifestJson: JSON.stringify(manifest) };
}

export function isValidManifestForArchiveRow(
  manifest: unknown,
  row: PublicSnapshotArchiveRow,
): boolean {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return false;
  const value = manifest as Record<string, unknown>;
  return (
    value.schemaVersion === 1
    && value.kind === "public-snapshot-archive"
    && value.snapshotDate === row.snapshot_date
    && value.methodologyVersions === row.methodology_versions
    && value.contentHash === row.content_hash
    && value.byteSize === row.byte_size
    && value.createdAt === row.created_at
    && value.compressedSha256 === row.compressed_sha256
    && value.compressedByteSize === row.compressed_byte_size
    && value.objectKey === row.object_key
  );
}
