-- rollout-safety: backward-compatible
-- Supply-proof repair reads the few unresolved burns per coin and chain every run.
-- flow_type leads so the planner prefers this to idx_mbe_flow_type_ts without ANALYZE statistics.
CREATE INDEX IF NOT EXISTS idx_mint_burn_events_review_required
  ON mint_burn_events (flow_type, stablecoin_id, chain_id, timestamp, block_number)
  WHERE burn_type = 'review_required';
