-- rollout-safety: backward-compatible
-- Sorted distinct HTTP block statuses across a provider's hosts, as a JSON array.
-- NULL means the per-host statuses are unknown; blocked_status stays the unanimous one.
ALTER TABLE pricing_provider_runtime_state ADD COLUMN blocked_statuses TEXT;
