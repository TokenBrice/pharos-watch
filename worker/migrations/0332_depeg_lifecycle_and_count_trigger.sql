-- rollout-safety: backward-compatible
-- data-migration: reviewed
-- Recreate the depeg-events count invalidation trigger on depeg_resolver_incidents
-- so alias recency updates (`current_started_at`) invalidate `depeg-events:counts:v1`
-- alongside membership and state transitions (B-27).
DROP TRIGGER IF EXISTS trg_depeg_count_incidents_update;
CREATE TRIGGER trg_depeg_count_incidents_update
AFTER UPDATE OF incident_key, current_event_id, current_started_at, incident_state, superseded_by_incident_key
ON depeg_resolver_incidents
WHEN OLD.incident_key IS NOT NEW.incident_key
  OR OLD.current_event_id IS NOT NEW.current_event_id
  OR OLD.current_started_at IS NOT NEW.current_started_at
  OR OLD.incident_state IS NOT NEW.incident_state
  OR OLD.superseded_by_incident_key IS NOT NEW.superseded_by_incident_key
BEGIN
  DELETE FROM cache WHERE key = 'depeg-events:counts:v1';
END;

-- Add nullable backward-compatible recovery lifecycle columns on depeg_events so
-- primary and DEX/native recovery timers and confirmed recovery onset receipts
-- can be tracked independently without breaking prior Workers (B-23).
ALTER TABLE depeg_events ADD COLUMN recovery_primary_first_seen_at INTEGER;
ALTER TABLE depeg_events ADD COLUMN recovery_primary_last_seen_at INTEGER;
ALTER TABLE depeg_events ADD COLUMN recovery_confirmed_first_in_band_at INTEGER;
ALTER TABLE depeg_events ADD COLUMN recovery_evidence_tier TEXT;
