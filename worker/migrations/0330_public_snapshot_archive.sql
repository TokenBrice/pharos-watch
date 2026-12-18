-- rollout-safety: backward-compatible
-- Additive cold-archive pointer metadata for public_snapshots gzip bodies
-- older than 30 complete UTC days (#2409). D1 keeps the small immutable
-- metadata row; the gzip bytes and content-addressed manifest live in private
-- R2 bucket pharos-public-snapshot-archive. No existing rows are mutated.
CREATE TABLE IF NOT EXISTS public_snapshot_archive (
  snapshot_date TEXT PRIMARY KEY,
  methodology_versions TEXT NOT NULL,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 16777216),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  compressed_sha256 TEXT NOT NULL CHECK (length(compressed_sha256) = 64),
  compressed_byte_size INTEGER NOT NULL CHECK (compressed_byte_size > 0 AND compressed_byte_size <= 2000000),
  object_key TEXT NOT NULL CHECK (object_key = 'pinned/public-snapshots/v1/sha256/' || compressed_sha256 || '.json.gz'),
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
  archived_at INTEGER NOT NULL CHECK (archived_at >= 0)
);
