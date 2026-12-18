-- rollout-safety: backward-compatible
ALTER TABLE blacklist_events ADD COLUMN amount_raw TEXT
  CHECK (amount_raw IS NULL OR (length(amount_raw) > 0 AND amount_raw NOT GLOB '*[^0-9]*'));

CREATE INDEX IF NOT EXISTS idx_depeg_resolved_ended
  ON depeg_events(ended_at, id) WHERE source = 'live' AND ended_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_blacklist_events_type_timestamp
  ON blacklist_events(event_type, timestamp);
CREATE INDEX IF NOT EXISTS idx_telegram_deliveries_created_alert
  ON telegram_deliveries(created_at) WHERE kind NOT IN ('broadcast', 'digest');
CREATE INDEX IF NOT EXISTS idx_mbsp_retention_range_end
  ON mint_burn_supply_proofs(COALESCE(json_extract(CASE WHEN json_valid(evidence_json) THEN evidence_json ELSE '{}' END, '$.closingTimestamp'), checked_at));
