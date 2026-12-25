# Runbook: Partner API Key Issuance

Procedure for issuing and retiring operator-issued partner API keys (internal tier `standard`): free-partner keys (`plan = "free_partner"`), commercial keys (`plan = "commercial"`, at `COMMERCIAL_API_KEY_USD_PER_MONTH` per month), and institutional keys (`plan = "institutional"`). Route contracts live in the [admin reference](../api-reference-admin.md); published limits in [Rate Limits](../api-reference.md#rate-limits); access terms at `/api/terms/`. Supporter (donor) keys are claimed by wallets on `/api/`, not issued here.

## Issue

1. Confirm the request through the private channel (Telegram primary, X secondary; handles in `shared/lib/public-api-contract.ts`). Issue a free partner key only for non-commercial open-source public goods or academic research. Require attribution to Pharos in either case. Agree the term and price in writing before issuing.
2. In the API Management workspace at `https://ops.pharos.watch/admin-api/`, fill the **Create read key** form using the presets: **Free partner** (`plan = "free_partner"`, 60/min, plan-default monthly quota of 500,000), **Commercial** (`plan = "commercial"`, 120/min, plan-default monthly quota of 1,000,000), or **Institutional** (`plan = "institutional"`, 600/min, plan-default monthly quota of 5,000,000); higher limits on explicit request. Leave `monthlyRequestQuota` empty to keep the plan default unless a custom override was agreed. Set `expiresAt` to the paid term end (plus any agreed grace) — not the form's 90-day default, which ends paid terms early; creation rejects an `expiresAt` at or before now. Set `ownerEmail` so the holder is contactable.
3. Select **Create & email pickup**. The holder gets a code valid for up to seven days (capped at the key's expiry when shorter) and picks up the key at `https://pharos.watch/api/key-pickup/`. The key first becomes active at pickup, while the default 90-day expiry counts from delivery creation. Check **Email deliveries** for status. If a send outcome is unknown, inspect the list before starting another intent. Revoke any pending or stale delivery sent to the wrong address. If the send receipt says earlier pickup codes may still work, revoke those too. Each redemption emails the recipient a picked-up notice. To pause sends and pickups without a release, set the Worker flag `API_KEY_EMAIL_DELIVERY_DISABLED=true`. If email is unavailable or declined, choose **Create Key** (or use `POST /api/api-keys`) and share the one-time token through a single-view, expiring Bitwarden Send. Keep raw keys out of chat and email.
4. Record the payment reference (transaction hash, term, price) privately, never in the public ledger, issues or commit messages. At the funding reconciliation, approve the payment as kind `revenue`: revenue rows never count as donations, never appear on the donor wall or community totals, and never grant supporter-key eligibility.

## Plan Backfill And Entitlement Fail-Closed Rule

- `api_keys.plan` (`free_partner`, `commercial`, `institutional`) is the sole authority for paid-endpoint entitlements. A `standard` key with `plan = NULL` fails closed on paid endpoints (`403` with `reason: "plan_upgrade_required"`) regardless of its `rateLimitPerMinute`, while keeping legacy rate-based monthly quota defaults (`>= 120/min` → 1,000,000/month, else 500,000/month).
- Non-standard keys (`tier = "donor"` and retired `tier = "self-serve"`) always carry `plan = NULL` and are rejected if an update attempts to assign a non-null plan; changing a key's `tier` away from `"standard"` clears `plan = NULL` automatically. First-party `trafficClass = "site"` keys bypass plan gating.
- **Required operator backfill after migration `0320` deploys (before paid endpoints ship):** open `/admin-api`, switch **Status** to **All statuses** and **Plan filter** to **Plan unset**, and assign an explicit `plan` on every active `standard` key (`commercial` or `institutional` for paying keys; `free_partner` for grandfathered free partners). Repeat until the **Plan unset** filter shows no active standard keys remaining.

## Renewal

From 14 days before expiry, the operator Telegram alerts name each active non-donor key by id, plan and date. Renewal is a new term at the published price, paid in stablecoins only to the addresses published on `/funding/`, never to an address sent by direct message. Extend `expiresAt` before it lapses; after expiry the key stops authenticating, and a lapsed key is re-issued fresh rather than argued back to life.

## Re-issue on leak

- For in-place rotation, open the active key in `/admin-api`, confirm its saved plan and owner email, and choose **Rotate via email**. The rotation code is valid for up to 72 hours. The current key keeps working until pickup. It stops authenticating within about five seconds after redemption. Inspect **Email deliveries** before repeating any send with an unknown outcome.
- For a handover with overlap, create a second key with **Create & email pickup**. Deactivate the existing key (`POST /api/api-keys/:id/deactivate`) when the holder confirms cutover. Both keys work after pickup until deactivation.
- For immediate cutover or when email is unavailable, use **Rotate** (`POST /api/api-keys/:id/rotate`). The old token stops working on D1-backed reads at commit and within about five seconds on cache hits. Share the one-time replacement through a single-view, expiring Bitwarden Send.
- A leaked key reported through the private channel is re-issued the same day; feedback issues and public channels never carry tokens.

## Revoke

Deactivation is immediate on the D1-backed path; protected cacheable edge-cache hits follow within about five seconds (the isolate auth-cache TTL). It also revokes the key's pending rotation pickups. Pending issuance pickups to the same address still mint a new key: revoke them under **Email deliveries** (the deactivate confirmation warns when the loaded list holds any). Deactivation does not erase the row, name or usage metadata — for full erasure requests follow the donor-style deletion procedure in the [admin reference](../api-reference-admin.md#post-apiapi-keysiddeactivate).

## Onboarding message

Pickup emails include the setup guidance below. When using the manual fallback, send this guidance after issuance and share the single-view secret link separately. The holder should store the copied key in their server-side secret manager.

- expiry date and the renewal path
- their rate and monthly volume, and how limits behave: fixed 60-second windows aligned to the clock, `429` with `Retry-After`, monthly volume counted per UTC calendar month (enforced from 2027-01-01, reset on the 1st)
- a five-call smoke test, all with `X-API-Key`:
  1. `GET /api/health`
  2. `GET /api/stablecoins`
  3. `GET /api/stablecoin/usdc-circle`
  4. `GET /api/depeg-events?active=true&limit=5`
  5. `GET /api/snapshots/index`
- server-side use only: CORS allows just the Pharos origins, so the key never goes into browser code or public repositories
- a human reply within `PARTNER_KEY_REPLY_BUSINESS_DAYS` (2) business days; `/status/` for service health; `/api/terms/` for the terms of use
