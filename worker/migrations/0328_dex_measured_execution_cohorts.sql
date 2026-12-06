-- rollout-safety: backward-compatible
-- Additive per-(generation, stablecoin, part) cohort storage for DEX measured
-- execution targets and quotes (#2569). Retains legacy row-format tables and
-- indexes unchanged so older Workers and in-window legacy generations continue
-- reading and writing without disruption until a separate F1b cleanup rollout.
CREATE TABLE IF NOT EXISTS dex_measured_execution_target_cohorts (
  generation_id TEXT NOT NULL,
  stablecoin_id TEXT NOT NULL,
  part INTEGER NOT NULL CHECK (part >= 0),
  payload_json TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL CHECK (payload_bytes > 0 AND payload_bytes <= 196608),
  record_count INTEGER NOT NULL CHECK (record_count > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (generation_id, stablecoin_id, part)
);

CREATE TABLE IF NOT EXISTS dex_measured_execution_quote_cohorts (
  generation_id TEXT NOT NULL,
  stablecoin_id TEXT NOT NULL,
  part INTEGER NOT NULL CHECK (part >= 0),
  payload_json TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL CHECK (payload_bytes > 0 AND payload_bytes <= 196608),
  record_count INTEGER NOT NULL CHECK (record_count > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (generation_id, stablecoin_id, part)
);
