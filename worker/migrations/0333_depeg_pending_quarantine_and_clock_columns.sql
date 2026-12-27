-- rollout-safety: backward-compatible
-- Keep detector run times distinct from original market observations.
ALTER TABLE depeg_pending ADD COLUMN pending_class TEXT;
ALTER TABLE depeg_pending ADD COLUMN last_observed_at INTEGER;
ALTER TABLE depeg_pending ADD COLUMN confirmation_evidence_json TEXT;
ALTER TABLE depeg_events ADD COLUMN recovery_primary_observed_at INTEGER;
ALTER TABLE depeg_events ADD COLUMN recovery_secondary_observed_at INTEGER;
