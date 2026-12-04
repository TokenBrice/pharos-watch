-- rollout-safety: backward-compatible
-- Chain-level coverage evidence for daily chain supply rows. 'partial' rows
-- carry an observed subtotal that excludes the asset IDs named in
-- missing_contributors_json; NULL coverage_status is a legacy complete row.
-- Older Workers ignore both nullable columns.
ALTER TABLE chain_supply_history ADD COLUMN coverage_status TEXT;
ALTER TABLE chain_supply_history ADD COLUMN missing_contributors_json TEXT;
