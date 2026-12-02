-- rollout-safety: backward-compatible
-- One-time email pickup grants for operator-initiated standard-tier API key
-- issuance and rotation. Plaintext pickup codes and API keys are never stored.
CREATE TABLE IF NOT EXISTS api_key_email_grants (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('issue', 'rotate')),
  email_norm TEXT NOT NULL,
  key_name TEXT NOT NULL,
  plan TEXT NOT NULL CHECK (plan IN ('free_partner', 'commercial', 'institutional')),
  spec_json TEXT,
  api_key_id INTEGER,
  expected_key_prefix TEXT,
  code_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  provider_message_id TEXT,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  redeemed_key_prefix TEXT,
  revoked_at INTEGER,
  revoke_reason TEXT CHECK (revoke_reason IS NULL OR revoke_reason IN ('operator', 'send_failed', 'superseded', 'stale')),
  created_at INTEGER NOT NULL,
  CHECK (
    (purpose = 'issue' AND spec_json IS NOT NULL AND api_key_id IS NULL AND expected_key_prefix IS NULL)
    OR (purpose = 'rotate' AND spec_json IS NULL AND api_key_id IS NOT NULL AND expected_key_prefix IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_api_key_email_grants_created
  ON api_key_email_grants(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_key_email_grants_expires
  ON api_key_email_grants(expires_at);
