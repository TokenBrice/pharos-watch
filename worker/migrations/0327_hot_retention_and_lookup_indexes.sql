-- rollout-safety: backward-compatible
-- Non-unique access paths for bounded retention drains that otherwise scan
-- their whole table. No rows, uniqueness authorities or existing indexes change;
-- older Workers ignore all four indexes.

-- Epoch-hour retention orders by hour_ts across every (stablecoin, chain) key.
CREATE INDEX IF NOT EXISTS idx_mint_burn_writer_epoch_hours_hour
  ON mint_burn_writer_epoch_hours(hour_ts);

-- Monthly usage retention filters on month_start alone; the PK leads with api_key_id.
CREATE INDEX IF NOT EXISTS idx_api_key_monthly_usage_month
  ON api_key_monthly_usage(month_start);

-- Calendar producer-history retention has no equality constraint on calendar_period.
CREATE INDEX IF NOT EXISTS idx_worker_producer_history_calendar_completed
  ON worker_producer_history(completed_at)
  WHERE calendar_period IS NOT NULL;

-- Reserve composition retention filters on fetched_at across every coin.
CREATE INDEX IF NOT EXISTS idx_reserve_composition_history_fetched
  ON reserve_composition_history(fetched_at);
