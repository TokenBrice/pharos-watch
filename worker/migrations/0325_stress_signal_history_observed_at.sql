-- rollout-safety: backward-compatible
-- data-migration: reviewed
-- Daily DEWS history records the generation clock (`observed_at`, Unix seconds)
-- that sealed each row's score, band and signals. Existing rows keep NULL: their
-- clock is unknown, never inferred from snapshot_date.
ALTER TABLE stress_signal_history ADD COLUMN observed_at INTEGER;

-- A writer that changes the payload without advancing the clock (a pre-0325
-- Worker, or a new Worker rewriting at the exact same second) leaves the clock
-- unknown instead of attributing the new payload to the earlier generation.
CREATE TRIGGER trg_stress_signal_history_observed_at_rollback_guard
AFTER UPDATE OF score, band, signals_json ON stress_signal_history
WHEN NEW.observed_at IS OLD.observed_at
  AND OLD.observed_at IS NOT NULL
  AND (NEW.score IS NOT OLD.score OR NEW.band IS NOT OLD.band OR NEW.signals_json IS NOT OLD.signals_json)
BEGIN
  UPDATE stress_signal_history SET observed_at = NULL
  WHERE stablecoin_id = NEW.stablecoin_id AND snapshot_date = NEW.snapshot_date;
END;
