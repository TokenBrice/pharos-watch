-- rollout-safety: backward-compatible
-- data-migration: reviewed
-- Daily DEWS history keeps its sealed (score, band, signals_json, observed_at)
-- row and adds the day's peak envelope (max_*), first ALERT+ reading
-- (first_alert_*) and the count of folded accepted generations (sample_count).
-- Existing rows keep NULL: their intraday summary is unknown, never inferred
-- from the sealed payload.
ALTER TABLE stress_signal_history ADD COLUMN max_score REAL;
ALTER TABLE stress_signal_history ADD COLUMN max_band TEXT;
ALTER TABLE stress_signal_history ADD COLUMN max_observed_at INTEGER;
ALTER TABLE stress_signal_history ADD COLUMN max_signals_json TEXT;
ALTER TABLE stress_signal_history ADD COLUMN first_alert_at INTEGER;
ALTER TABLE stress_signal_history ADD COLUMN first_alert_band TEXT;
ALTER TABLE stress_signal_history ADD COLUMN sample_count INTEGER;

-- Ledger of the accepted generations recorded in one UTC day. Clock and payload
-- digest identify a generation, so a replay is not counted twice. MAX(generation_at)
-- is the day's frontier even while every row summary is NULL. A writer claims the
-- next sequence in the batch that changes the day, so a stale decision collides on
-- the primary key and rolls back. generation_at is NULL for an unknown clock.
CREATE TABLE stress_signal_history_generations (
  snapshot_date INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  generation_at INTEGER,
  digest TEXT NOT NULL,
  PRIMARY KEY (snapshot_date, sequence)
) WITHOUT ROWID;

-- A writer that changes the sealed payload without folding a sample (a pre-0331
-- Worker) leaves the summary unknown. The body writes only columns outside this
-- UPDATE OF list, so the trigger terminates with recursive_triggers on or off.
-- The 0325 guard's own observed_at reset is not a payload change and keeps it.
CREATE TRIGGER trg_stress_signal_history_daily_summary_rollback_guard
AFTER UPDATE OF score, band, signals_json ON stress_signal_history
WHEN OLD.sample_count IS NOT NULL
  AND NEW.sample_count IS OLD.sample_count
  AND (NEW.score IS NOT OLD.score OR NEW.band IS NOT OLD.band OR NEW.signals_json IS NOT OLD.signals_json)
BEGIN
  UPDATE stress_signal_history
  SET max_score = NULL, max_band = NULL, max_observed_at = NULL, max_signals_json = NULL,
      first_alert_at = NULL, first_alert_band = NULL, sample_count = NULL
  WHERE stablecoin_id = NEW.stablecoin_id AND snapshot_date = NEW.snapshot_date;
END;
