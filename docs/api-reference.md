# Pharos API Reference

The Pharos API is a REST API served by a Cloudflare Worker backed by a D1 database. It powers the [pharos.watch](https://pharos.watch) stablecoin analytics dashboard through a split website-data lane plus an external integration API. On `https://api.pharos.watch`, all public routes are API-key protected unless this reference explicitly marks them as exempt.

**Base URL:** `https://api.pharos.watch`

Unless noted otherwise, responses are `Content-Type: application/json`. Exceptions: CORS preflights are bodyless without `Content-Type`; `GET /api/og/*` returns a bodyless `301` for retired image families, a bodyless `302` for dossier fallbacks and `image/png` for dated scorecards and depeg briefings, and can return `text/plain` on errors; `GET /api/badge/:id.svg` returns `image/svg+xml; charset=utf-8` with `Cross-Origin-Resource-Policy: cross-origin`, `Access-Control-Allow-Origin: *`, no `Vary: Origin`, and strict `Content-Security-Policy: default-src 'none'; img-src data:; frame-ancestors 'none'` (pure presentation attributes, no `<style>`, inline `data:` coin logo on `style=card`); and `POST /api/telegram-webhook` returns a plain-text `ok` body. CORS headers are added to every response, but outside the `/api/badge/` embed carveout `Access-Control-Allow-Origin` is restricted by the Worker `CORS_ORIGIN` allowlist (production repo config: `https://pharos.watch,https://ops.pharos.watch`). When the request `Origin` matches an allowlisted entry, the Worker echoes that origin and sets `Vary: Origin`; when a request includes a foreign `Origin`, the worker omits `Access-Control-Allow-Origin`, and `OPTIONS` preflights from foreign origins receive `403` (except `/api/badge/`, which answers `204`). Requests without an `Origin` header keep the existing first-allowlisted-origin fallback. Non-exempt `/api/*` requests on `api.pharos.watch` require a valid `X-API-Key`; missing or invalid keys return `401 Unauthorized`. Per-key rate-limit overages return `429`, and cold auth/limiter dependency failures can still return `503`.

> **Agent navigation** — Grep the heading you need: Surface Split · Public API Auth (includes API Key Pickup) · Stablecoin IDs · Response Headers · Response Body Freshness (`_meta`) · Cache-Control Profiles · Polling Guidance · Rate Limits · First Call · Conditional Requests · Versioning And Deprecation · Error Response Conventions · Method Gating Policy · Safety Score Availability · Reserve Availability · Public Endpoints (generated from OpenAPI and the endpoint registry) · Reference, Valuation And Coverage Fields · Pages Function endpoints. For one route, grep its path (for example, `/api/stablecoins`). Operator routes live in the internal [admin reference](./api-reference-admin.md).

## Surface Split

The dated depeg dataset selects event starts over 90 UTC dates (exclusive end); capture v1 marks incomplete coverage, separates capture and market clocks, and Top Stablecoins separates nominal par from observed quotes (keeping unavailable null and observed zero numeric, mapping CNHT to offshore CNH, and attaching chain evidence and captured membership when available). Malformed or unsupported price observation modes project as `unsupported` with a null observed price (legacy rows may omit mode; nominal fallback requires a finite positive price). Explicit market-price refusals clear the exported price and observation clock; reference-only refusals keep the observed quote.

`top-stablecoins` and `scores-latest` append `listingClass` as their trailing CSV column (`ListingClass | null` in JSON/NDJSON; empty CSV cell for `null`) under Listing Policy 2.0. Untracked DefiLlama rows emit `null` (never fabricated), and pre-`2026-11-25` or unrecorded historical snapshots emit `null` without restating past exports; post-`2026-11-25` snapshots preserve their recorded `listingClass`.

The runtime now uses three HTTP lanes:

- `https://api.pharos.watch` is the external integration API. Protected public routes require `X-API-Key`. Its plain-text `/robots.txt` lets all crawlers fetch `/api/og/` and `/api/badge/` resources and disallows the rest of the host. The bare host redirects to `https://pharos.watch/api/`.
- `https://site-api.pharos.watch` requires `X-Pharos-Site-Proxy-Secret` for allowlisted `GET` reads and internal `GET /api/stablecoin-detail-snapshot-inputs`. The build-input read is denied through browser `/_site-data/*` and the public API host. After those checks the Worker verifies `X-Pharos-Site-Session` using the current or previous signing key. `SITE_SESSION_ENFORCEMENT` enforces unless it is exactly `observe` (unset or any other value enforces): invalid sessions get `401` (`X-Pharos-Session: required`, `Cache-Control: no-store`) and a missing signing key `503`. Valid browser sessions have native per-session (`90/min`) and client-network (`600/min`) budgets; enforce returns `429` with `Retry-After: 60` over budget or `503` on binding failure, while observe logs and continues. Automation tokens skip these budgets.
- `/_site-data/*` is the same-origin Pages Functions proxy used by browsers on `pharos.watch`, `ops.pharos.watch`, and subdomains of `stablecoin-dashboard.pages.dev`. Document requests to the bare `stablecoin-dashboard.pages.dev` host answer `301` to the same path and query on `pharos.watch`, except `/__pharos_release.json`; `/_site-data/*`, `/_next/*` and Functions-excluded assets such as `/sitemap.xml` are not redirected by the middleware. Its `Origin` / `Referer` gate is a caller-shape signal, not authentication, so admitted reads also carry a per-isolate, per-client-IP ceiling of `600` requests per `60` seconds (`429` with `Retry-After: 60`); see [Worker & API Limits](./worker-and-api-limits.md#worker-runtime).

Static dataset exports are served from the public website, not from the Worker API, and do not require `X-API-Key`. The Stablecoin Cemetery export is JSON at `https://pharos.watch/datasets/stablecoin-cemetery.json` and CSV at `https://pharos.watch/datasets/stablecoin-cemetery.csv`.

The same static lane serves `https://pharos.watch/datasets/<topic>/latest.{csv,json,ndjson}` and dated `/datasets/<topic>/<YYYY-MM-DD>.{csv,json,ndjson}` artifacts, retained for 90 days. Topic IDs are a never-break external contract owned by `PUBLIC_DATASET_TOPICS` in `shared/lib/api-endpoints/datasets.ts`. Each `latest` URL is a Pages `200` rewrite to the same-extension dated file; `https://pharos.watch/sheets/<topic>.csv` rewrites directly to dated CSV. Missing dated URLs mean no published artifact, including retention pruning—not an observed empty dataset or proof no refresh ran. Shared current-snapshot freshness gates reject dates beyond two UTC dates; per-topic alias checks do not age-check each topic. These JSON-LD `DataDownload` URLs have extension-compatible content types, `Access-Control-Allow-Origin: *`, and cache policies from `public/_headers`. Generator/backdating mechanics belong to `scripts/maintenance/generate-public-datasets.ts`.

The `depeg-history` topic is **retrospective windowed history**, not a historical point-in-time event-state sample. The dated filename selects the 90-day UTC event-start window ending on that date; peaks, recovery and closure fields come unchanged from the captured event ledger and may describe observations after the market snapshot. Its JSON/NDJSON metadata and CSV preamble report the ledger observation-end clock as `asOfISO`, the verified source digest (or the local shard hash for an unverified capture) as `sourceGeneration`, the observation-start clock as `sourceObservationStartedAtISO`, and the separate market snapshot clock as `windowSnapshotAsOfISO`. Other topics retain the immutable market-envelope clock. A historical regeneration may change retrospective event rows and their capture provenance; it must not relabel later state as information known at the older market clock. Missing or mismatched ledger-capture provenance fails generation rather than inventing historical peaks or masking later recoveries.

`scores-latest` additionally publishes an additive `_meta.displayProjection` contract and six appended row columns (`ratingStatus`, `safetyDisplay`, `dewsComputedAt`, `liquidityUpdatedAt`, `liquidityUnavailableReason`, `liquidityMethodologyVersion`). Existing columns and `_meta.asOfISO` keep their contract; `asOfISO` remains the collection clock, while the Safety publication clock is `displayProjection.safety.publishedAtSec` and each DEWS/liquidity source keeps its own `*At` field. Legacy exports omit the Safety object and set `safetyUnavailableReason: "legacy-source-metadata-unavailable"`; consumers must not infer held, current or quarantine state from the score. `displayProjection.version` is now 2: every v1 field keeps its bytes and the projection adds `openEvidence` (`{ semantics: "open-question-v1", totals: { questions, open, issuer, documentation, obligations } } | null`) copied from the accepted publication, plus `openEvidenceUnavailableReason` (`"safety-publication-unavailable" | "open-evidence-unavailable" | null`, null exactly when the counts are present). A missing Safety publication or a pre-cutover publication without the block publishes `openEvidence: null` with the matching reason, never three zero counts; the CSV preamble is unchanged.

The static `depeg-history` dataset publishes each event `id` as a string in JSON/NDJSON (text in CSV), unlike numeric runtime/archive IDs, and appends `auditVerdict` (`null` when none; disputes never unmarked), `retired` (`true` when untracked), `onsetQuoteFromLaterFragment` (`true` when `startPrice`/`pegReference` come from a fragment after `startedAtISO`), and `onsetQuoteDomain` (`usd` or `native-peg`); absent ledger fields emit `null` (empty CSV cells).

Pharos code, data and data exports are [MIT-licensed](https://github.com/TokenBrice/pharos-watch/blob/main/LICENSE). Editorial content, including profile prose, methodology and case studies, is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Third-party material retains its original terms. Editorial prose retains its license when included in a Markdown export. Dataset cards state the MIT license, the export's `_meta.asOfISO` and methodology label, and copy a citation that names the canonical Reference card and the dated JSON edition. The filename reflects publication; `asOfISO` preserves the observation clock; neither promises perpetual byte preservation.

Public onboarding artifacts are served at `https://pharos.watch/openapi.json`, `https://pharos.watch/postman/pharos-api.postman_collection.json`, and `https://pharos.watch/postman/pharos-api.postman_environment.json`. Import both files and replace the `apiKey` placeholder with a real `X-API-Key`. OpenAPI includes named Yield Intelligence ranking/history schemas; Postman includes best-source and source-key history examples. Both Postman variable lists declare `snapshotDate`: call `/api/snapshots/index` (API key required), then set `snapshotDate` to a returned `snapshots[].snapshotDate` before running either snapshot request. The integration/read catalogue is owned by `scripts/lib/public-api-artifact-catalog.ts`, not an inventory of every no-key route: it excludes admin routes, supporter-key claims, feedback, Telegram webhook/Mini App endpoints, and dynamic OG images. Request keys through `https://pharos.watch/api/`.

Browser consumers use same-origin `/_site-data/*` via `src/lib/api.ts`; production Pages targets `https://site-api.pharos.watch` through `SITE_API_ORIGIN`. Direct integrations and CI smoke target `https://api.pharos.watch` with `X-API-Key` for protected reads, including `/api/telegram-pulse`. Production Pages build-input syncs read `GET` endpoints directly from `https://site-api.pharos.watch` with `X-Pharos-Site-Proxy-Secret` and an automation token in `X-Pharos-Site-Session`, and reject missing or invalid input. A release can retain failed producers' committed snapshots, but fails before build if all three fail or a public-dataset refresh cannot roll back.

Production Pages does not proxy public `/api/*` POST requests. `https://pharos.watch/api/` is the API access page: it presents the free grades feed, the supporter-key claim, and the partner-key contact. Its browser POST is the supporter-key claim, which goes cross-origin to `https://api.pharos.watch/api/donor-key-claims` with a normal CORS preflight for the JSON `POST` request.

The direct Worker cache profiles below describe responses from `api.pharos.watch` / `site-api.pharos.watch`. Pages `/_site-data/*` forwards the upstream cache policy, `Age`, and `Date` without adding a second Cache API lifetime, so it cannot make a nearly expired Worker response fresh again.

## Public API Auth

The website site-session gate is separate from public API keys and Access-authenticated admin traffic. It covers both credentialed site-api and preview reads; observe logs without rejecting, while enforce requires a valid browser (7 days) or automation (15 minutes) token and applies browser budgets. The shared `SITE_SESSION_BROWSER_TTL_SEC` owns the browser lifetime across issuance, verification, cookie age and client expiry. See [Surface Split](#surface-split).

Unless a route is explicitly called out below as exempt, requests to `https://api.pharos.watch` must send:

- header: `X-API-Key: ph_live_<16 hex prefix>_<32 char base64url secret>`
- example shape: `ph_live_0123456789abcdef_abcdefghijklmnopqrstuvwxyzABCDEF`
- only that header is read: a key sent as `Authorization: Bearer <key>` or in the query string is ignored, so the request gets `401`

Public, non-admin routes on `https://api.pharos.watch` that do not require `X-API-Key` are limited to:

- `GET /api/safety-grades` (the free lane: one Safety Score and grade per tracked stablecoin)
- `GET /api/dependency-graph/v1`
- `GET /api/dependency-scenarios/v1`
- `GET /api/health`
- `GET /api/badge/:id.svg` (embeddable SVG Safety Score badge; warm edge-cache hits bypass the rate limiter, misses use fail-open `OG_IMAGE_RATE_LIMIT` and return a neutral Unavailable SVG on refusal)
- `/api/og/*` accepts `GET` and `HEAD`. `HEAD` returns the status and representation headers, including any redirect `Location`, with an empty body. A fresh cached `GET` representation can answer a matching `HEAD If-None-Match` with `304`. A cold `HEAD` leaves the cache untouched.
- `POST /api/feedback`
- `POST /api/mcp` (optional `X-API-Key`: requests without `X-API-Key` are throttled per client network via `SAFETY_GRADES_RATE_LIMIT` and can run `initialize`, `ping`, `tools/list`, and `get_safety_grades`; supplying a non-empty invalid key still returns `401`)
- `POST /api/donor-key-claims` (the supporter-key claim: a Sign-In-With-Ethereum signature from an eligible donor wallet, rate-limited per IP before the body is read)
- [`POST /api/key-pickup/redeem`](#api-key-pickup) (requires a one-time pickup code from an operator-initiated email)
- `POST /api/telegram-webhook`
- `POST /api/telegram-mini-app/session`
- `POST /api/telegram-mini-app/mutate`

`POST /api/telegram-webhook` is externally reachable but not anonymous: it requires `X-Telegram-Bot-Api-Secret-Token` instead of `X-API-Key`.

`POST /api/telegram-mini-app/session` and `POST /api/telegram-mini-app/mutate` are also externally reachable but not anonymous. They require Telegram Mini App `initData` signed for `@PharosWatchBot`; the worker validates the HMAC, `auth_date`, and user payload before any D1-backed state write. These endpoints are denied on the website-internal site-data lane and are intended only for the Mini App at `https://pharos.watch/pharoswatchbot/app/`.

Admin/operator routes are also outside the public API-key gate, but remain Cloudflare-Access-gated through `ops-api.pharos.watch` or the `ops.pharos.watch/api/admin/*` Pages proxy. The public API host rejects registered admin paths and their configured child families before API-key auth, including `/api/api-keys` and `/api/api-keys/...`; a public API key cannot reach them.

Self-serve key issuance is retired: the lane was removed on 2026-09-29, so `POST /api/api-key-requests` and `POST /api/api-key-requests/verify` are unregistered and respond like any unknown API path on the public host (`401` without a valid `X-API-Key`, `404` with one), while existing `tier="self-serve"` keys authenticated until their `60`-day expiry lapsed (about 2026-11-06), so self-serve keys no longer authenticate. The retired issuance tables (`api_key_requests`, `api_key_request_rate_limit_v2`, `api_key_self_serve_email_claims`, `api_key_self_serve_issuance_limits`) have been dropped from production D1. The operator may delete the lane's now-unused Worker secrets with Wrangler (names only, never values): `API_KEY_SELF_SERVE_IP_SALT`, `API_KEY_SELF_SERVE_EMAIL_HASH_PEPPER`, `API_KEY_SELF_SERVE_REQUEST_PEPPER`, `API_KEY_SELF_SERVE_EMAIL_FROM`, `API_KEY_SELF_SERVE_EMAIL_REPLY_TO`, `API_KEY_SELF_SERVE_PUBLIC_BASE_URL`, `RESEND_API_KEY`. Keyed access is a supporter key, claimed by donors on the access page at `https://pharos.watch/api/` through `POST /api/donor-key-claims`, or an operator-issued partner key (internal tier `standard`) requested through the private channel on that page: Telegram DM to `@TokenBrice`, with X DM to `@PharosWatch` as secondary, and a human reply within `PARTNER_KEY_REPLY_BUSINESS_DAYS` (`2`) business days. The reply window and the freshness stamped on every response are service commitments, not a contractual SLA.

`POST /api/donor-key-claims` issues the supporter key and is exempt from `X-API-Key`. An externally-owned wallet signs an EIP-4361 message with `personal_sign` for domain `pharos.watch` and URI `https://pharos.watch/api/`, valid for 5 minutes, then posts `{ "message", "signature" }`. Eligibility requires at least `$10` in receipt-date USD from qualifying-stablecoin donations whose current grades are A+, A, A-, B+, B, or B-. Qualifying stablecoins are the reviewed `(chain, token contract)` pairs in `DONOR_KEY_QUALIFYING_STABLECOINS` (`shared/lib/funding/donor-eligibility.ts`): each coin counts only on its reviewed contract deployments, so bridged or same-ticker tokens never qualify, and non-USD fiat coins (EURC, EURCV, EUROP, ZCHF, XSGD, CADD, AUDM, MYRC) are valued at the ECB reference rate for their peg currency on the receipt date, never 1:1. The threshold is inclusive with floating-point tolerance, addresses are matched case-insensitively, founder rows count, and pool payouts and partner-key revenue rows (`kind: "revenue"`) do not. The donor list is updated every Sunday. Smart-contract wallets, Giveth streams, and exchange withdrawals cannot claim.

All claim responses use `Cache-Control: no-store`. `201` returns the plaintext token once, with tier `donor`, `10` requests per minute, and `expiresAt`: each `$10` of counted donations buys `30` days, pro rata from the claim, and each donation is credited once (`api_key_donor_credits`, `api_key_donor_transfer_credits`). `expiresAt` is `null` on a first claim when counted donations made before the terms changed reach `$10`. Re-signing with an active expiring donor-tier key credits newly counted donations pro rata from the later of server claim-processing time and the current expiry, so a lapsed key restarts when the server processes the claim, and returns `200` with `status: "extended"` and the updated `key` metadata; it never clears an expiry, even for a wallet that meets the no-expiry terms. With nothing new to credit it returns `409 claim_exists`, or `503 grade_unavailable` while an uncredited donation's grade is unavailable. Supporter keys are for personal, non-commercial use; commercial products use a partner key. Every failure returns `{ "error": "message", "reason": "code" }`; codes are defined once by `DONOR_KEY_CLAIM_FAILURE_REASONS` in `shared/contracts/api-keys.ts`:

| Status | Reasons |
| --- | --- |
| 400 | `body_invalid`, `siwe_invalid`, `signature_invalid` |
| 413 | `body_invalid` (body exceeds 4096 bytes) |
| 403 | `claims_closed`, `claim_revoked`, `ineligible` |
| 409 | `claim_exists`, `claim_orphaned` |
| 429 | `rate_limited` (`Retry-After: 60`) |
| 503 | `rate_limiter_missing`, `rate_limit_unavailable`, `donations_ledger_invalid`, `safety_scores_unavailable`, `grade_unavailable`, `pepper_missing`, `issue_failed` |

The `403 ineligible` body additionally returns `ledgerUpdatedAt` (Unix seconds), `qualifyingUsd` (number), and `countedAssets` (string array of counted stablecoin labels). A missing coin grade is unavailable, not a zero observation: if counted donations plus donations with unavailable grades could reach the threshold, the route returns `503 grade_unavailable` with `Retry-After: 60` instead of `403`. Published grades outside A/B do not count. New claims and extensions require a current accepted Safety publication. Missing, held, invalid, future-dated or older-than-7,200-second publications return `503 safety_scores_unavailable`. At exactly 7,200 seconds the publication still qualifies. A retained letter on a current card remains authoritative.

One key is issued per wallet, atomically with its `api_key_donor_claims` row. Existing claim lookup precedes grading: revoked, orphaned, no-expiry and non-donor-tier claims (for example a key an operator moved to a partner plan) answer before grades are read, and only an active expiring donor-tier key is graded for extension. Later grade changes never shorten an issued key, and re-signing never rotates it. For a lost key or record removal, message [@TokenBrice on Telegram](https://t.me/TokenBrice), with [@PharosWatch on X](https://x.com/PharosWatch) as secondary. An operator verifies the donating wallet before rotating a lost key. Claim outcome logs contain codes only, not signed messages, signatures, or wallet addresses.

Claims are enabled by `DONOR_KEY_CLAIMS_OPEN` in `shared/lib/public-api-contract.ts`. The `DONOR_KEY_CLAIM_RATE_LIMIT` binding admits `10` attempts per `60` seconds per client network (IPv4 address or canonical IPv6 /64) before reading the body. Donor keys always use D1-backed auth and quotas, not the isolate fast-cache path. Migrations `0238_api_key_donor_claims.sql`, `0305_api_key_donor_credits.sql` and `0308_api_key_donor_transfer_credits.sql` must precede deployment; `docs/api-page.md` owns the live claim, quota, replay, and access-gate acceptance sequence.

Invalid well-formed API credentials charge a native ceiling of `300` per `60` seconds per client network (`429`, `Retry-After: 60`). Rejection blocks uncached prefixes from that network locally until the minute ends without D1; fresh cached wrong secrets also skip D1. Valid credentials are uncharged. A missing or failing binding logs a warning and authentication proceeds. D1-confirmed per-key over-quota verdicts are memoized for the same minute without further counter writes, and a raised quota is rechecked against D1.

`POST /api/feedback` admits `3` submissions per rolling `10` minutes per salted client-network hash and `30` per rolling hour across all sources. Its native pre-auth limiter uses the same network subject (`20` per `60` seconds). IPv4-mapped IPv6 uses the IPv4 address; unusable or missing addresses share the existing `unknown` bucket. Durable quota rejection returns `429` before GitHub issue creation; known GitHub rejection releases the reservation, while an uncertain outcome retains it.

The worker stores only the key prefix plus a peppered HMAC of the secret portion. Admin callers create, rotate, and deactivate keys through the operator lane (`ops.pharos.watch` / `ops-api.pharos.watch`); plaintext tokens are returned only once at creation/rotation time.

Self-serve authentication also consults durable revocation tombstones in the D1 table `api_key_self_serve_revocations` (`worker/src/lib/api-key-auth.ts`). The tombstone is keyed on the key prefix, not on the `api_keys` row id, so it survives deactivating, rotating, or deleting that row: a revoked prefix stays refused until the tombstone itself is removed. The writer was the retired self-serve admin route, so no new tombstones are written, but existing ones keep blocking their prefixes. Because that check is only answerable from D1, self-serve keys are never served from the isolate-local verified-key cache and fail closed whenever the D1 lookup is unavailable.

For protected cacheable `GET` routes, the worker keeps a bounded isolate-local verified-key cache and a bounded isolate-local limiter. A recently verified standard key can use that local path for hot edge-cache hits, and can continue to read cached routes during a brief D1 auth/limiter outage. Donor, self-serve, unknown, stale-cache, or not-yet-verified keys still fail closed.

---

### API Key Pickup

`POST /api/key-pickup/redeem` accepts a JSON object with exactly one field, `{ "code": string }`, up to 1,024 bytes. The pickup code comes from an operator-initiated email and expires after seven days, or 72 hours for a rotation. The Worker strips spaces and hyphens, ignores case, and accepts `I`/`L` for `1` and `O` for `0` in the 16-character Crockford Base32 code. The browser flow is at `https://pharos.watch/api/key-pickup/`. This endpoint is exempt from `X-API-Key`, denied on the website-internal site-data lane, and excluded from OpenAPI and Postman.

Successful redemption returns `201` for issuance or `200` for rotation with `{ status: "issued" | "rotated", key, token }`. `key` contains `keyPrefix`, `maskedToken`, `name`, `tier: "standard"`, `plan`, `rateLimitPerMinute`, `monthlyRequestQuota` (effective plan/override quota or `null` for unlimited), and `expiresAt` (epoch seconds or `null`). `token` is the plaintext key, returned once. Every response uses `Cache-Control: no-store`. After a successful redemption the Worker sends one best-effort plain-text notice, "Your Pharos API key was picked up", to the code's recipient with the key name, masked key and UTC time, never the token or code; a missing email binding or failed send does not change the response.

The native `KEY_PICKUP_RATE_LIMIT` binding admits 10 attempts per 60 seconds per client network (IPv4 address or canonical IPv6 /64, with a shared bucket when the address is unavailable). The pause switch and the limiter are checked before reading the body.

| HTTP | Body reason | Behavior |
| --- | --- | --- |
| 400 | `pickup_invalid` | Malformed codes and codes that are unknown, expired, revoked, redeemed, or stale all return `{ "error": "Invalid or expired pickup code.", "reason": "pickup_invalid" }`. |
| 400 / 413 | `body_invalid` | Invalid JSON or schema returns 400. A body over 1,024 bytes returns 413. |
| 403 | `delivery_paused` | `API_KEY_EMAIL_DELIVERY_OPEN` is disabled or the Worker `API_KEY_EMAIL_DELIVERY_DISABLED` flag is set. |
| 429 | `rate_limited` | Retry after 60 seconds (`Retry-After: 60`). |
| 503 | `rate_limiter_missing`, `rate_limit_unavailable`, `pickup_unavailable` | The limiter or a required pickup dependency is unavailable. Retry later. |
| 503 | `pickup_outcome_unknown` | Redemption failed and recovery could not prove whether the key write committed. Retry once; if the code then reports `pickup_invalid`, contact Pharos for a replacement key. |

## Stablecoin IDs

Most endpoints use the Pharos stablecoin ID in `ticker-issuer` format (e.g. `usdt-tether`). IDs are checked through the shared stablecoin-ID registry (`shared/lib/stablecoin-id-registry.ts`). Unknown or non-canonical IDs return `404`.

Canonical IDs use `ticker-issuer` format — lowercase ticker symbol hyphenated with the issuer/protocol name:

| Example             | Asset           |
| ------------------- | --------------- |
| `"usdt-tether"`     | Tether (USDT)   |
| `"usdc-circle"`     | USD Coin (USDC) |
| `"paxg-paxos"`      | PAX Gold (PAXG) |
| `"ustb-superstate"` | Superstate USTB |
| `"gyen-gyen"`       | GYEN            |

The full list is exported from `shared/lib/stablecoins/registry.ts`, with editable per-coin metadata stored in `shared/data/stablecoins/coins/*.json`, the checked-in generated aggregate at `shared/data/stablecoins/coins.generated.json`, and validation in `shared/lib/stablecoins/schema.ts`. The API accepts canonical IDs only. Non-canonical stablecoin detail URLs and legacy frontend route aliases are retired and unsupported.

---

## Response Headers

Endpoints backed by the cron cache include these additional headers:

| Header       | Description                                                                                                                                                             |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `X-Data-Age` | Seconds elapsed since the authoritative producer observation; `unavailable` when that clock cannot be established |
| `X-Data-Updated-At` | Absolute source update time in Unix seconds, when known; `unknown` when authority is unavailable. Unaffected by edge residence or rewritten HTTP `Date`. Detail enrichment retains the older detail/publication clock. |
| `Warning`    | Freshness warning (`110`) when cached data is older than the generic freshness runway, plus endpoint-specific advisory warnings (`199`) on a few compute-on-read routes |
| `X-Data-Freshness` | Header verdict against `X-Data-Freshness-Budget`: `fresh` inside it, `degraded` past it (or for a generation clock beyond the future-skew allowance), `stale` past the degraded band or when retained confirmed producer history is absent, `unknown` when its lookup or timestamp admission failed. A route's own non-fresh verdict is never upgraded |
| `X-Data-Freshness-Budget` | Fresh budget in seconds the verdict was judged against; with `X-Data-Updated-At` it bounds every edge/browser lifetime |
| `X-Data-Freshness-Reason` | Machine-readable reason, including `producer-history-missing`, `freshness-lookup-failed`, timestamp-admission reasons, and `degraded-generation` / `stale-generation` for an aged generation |

Producer-clock responses are finalized after route warnings and before validators, conditional GET and edge-cache admission (including MCP tool calls). A cacheable `200` naming a producer budget without a valid `X-Data-Updated-At`, or whose runway is spent, becomes `Cache-Control: no-store`; otherwise `s-maxage`, `max-age` and `stale-while-revalidate` stay inside the floored remaining runway. A cacheable `200` carrying a `199` advisory keeps at most `s-maxage=15`. Clock-free composite and immutable lifetimes and explicit `no-store`/`private` policies are unchanged.

Detail snapshot acquisition preserves body or absolute-header source clocks. Its legacy reconstruction requires a valid `Date` plus explicit nonnegative decimal `X-Data-Age` and `Age`; missing or malformed evidence stays unknown, never zero-age freshness from HTTP receipt or artifact creation. Missing provenance does not discard an otherwise valid per-coin lane payload.

Generic freshness status is `fresh` through `8x maxAge`, `degraded` through `12x maxAge`, then `stale`. Generic freshness headers emit `Warning` and downgrade `Cache-Control` to `no-store` after `age > 8x maxAge` so edge/browser caches do not keep serving an old payload after the underlying cron data recovers. Some routes also use `Warning` for dependency or quality advisories even when the age is still inside that runway; clients should treat body `_meta.status` as authoritative when it exists.

DEX liquidity keeps its dataset-wide advisory in `Warning` and also emits a nullable `warning` on each coin row. Coin-specific TVL cliffs or pool-count drops produce affected-coin advisories and do not trigger a global advisory on successful runs when they are the only findings. Mixed global advisories can include those flags in their raw flag list; provider failures, near-guard proximity, and unscoped findings remain global. The advisory comes from the latest liquidity producer outcome, excluding neutral or locked skips. Coin detail consumers use the row advisory while retaining the producer timestamp for independent freshness checks; older responses without the field retain their global warning.

DEX full and website table responses assess cohort freshness from the newest published row's `updated_at`, the producer generation clock. Dormant rows do not age the whole dataset: each retains its own `updatedAt`, freshness warning, and unavailable reasons. The website coin projection instead assesses headers and cache lifetime from that selected row's own clock; a fresh sibling cannot refresh it.

A failed liquidity producer-status read is not an empty advisory: each row carries `advisoryUnavailableReason: "dex-advisory-read-failed"` and a non-null warning, the response emits a `199` advisory, and cache policy is `no-store`. Successful zero-row status reads retain a nullable advisory with no failure reason.

DDR secondary errata/lock-deferral read failures retain immutable forecasts with `_meta.degradedReason: "secondary-overlay-unavailable"` and `errata-overlay-read-failed` / `lock-deferral-overlay-read-failed` details; responses are `no-store`. Canonical projection failures return `503` for `/api/depeg-events`, naming `incident-projection-read-failed`, `incident-projection-invalid`, or `incident-projection-dangling-reference` (missing active first/current events, membership, or constituent link targets, including single-event incidents); see [projection admission](./depeg-detection.md#api). A stored event whose direction, source or close reason cannot be classified returns `503` with `reason` (`invalid-direction`, `invalid-source`, or `invalid-close-reason`) and the offending `eventId`; readable peers are not published as a partial ledger, and another refused row uses `reason: "unreadable-row"`. These failures never return raw history or successful empty cohorts; genuinely empty cohorts remain successful. `/api/peg-summary` retains accepted history as degraded/no-store with that reason (body `degradedReason`) and its original clock, or returns `503`. Non-NAV assets with missing/nominal primary prices expose `currentPriceUnavailable: true` and null deviation, excluded from observed at-peg counts. Since depeg/DEWS v6.49, such an asset with no observed price on the current or previous UTC daily snapshot also publishes null `pegScore`, `pegPct` and `recent90d` (`currentPriceUnavailable` is the reason; a shorter miss keeps them).

`/api/peg-summary` publishes `summary.medianDeviationBps: null` when no admitted live deviations exist, even if historical coin analytics remain available. Readers render null as `—`, independently of valid numeric cohort and historical-event counts; an observed parity price yields `0 bps`. External clients must accept `number | null`. Deploy and verify null-tolerant Pages readers before enabling the Worker producer; retain those readers on producer rollback.

`/api/depeg-events` orders and paginates by public effective `startedAt` descending, then numeric event `id` descending, including DDR-projected incident onsets. Exact `total` counts every pageable row under the same stablecoin and active filters, including reviewed disputed/false-positive rows; separate event statistics exclude reviewed disputes. The first returned event's effective onset supplies methodology `asOf`; the raw current-fragment clock is not the public pagination key. Opaque cursors are version 2; older raw-onset tokens return `400` and require restarting pagination. Projection admission, event selection and any exact count share one transactional D1 snapshot even when `includeTotal=false`; a concurrent incident-pointer advance cannot silently turn a projected incident into raw history.

---

## Response Body Freshness (`_meta`)

Endpoints that emit `_meta` into plain-object (non-array) response bodies do so through `createCacheHandler()` or route-specific manual injection, alongside the HTTP freshness headers above. This provides inline freshness metadata for consumers that prefer not to parse response headers.

**Shape:**

```json
{
  "_meta": {
    "updatedAt": 1710500000,
    "ageSeconds": 42,
    "status": "fresh",
    "assessedAt": 1710500042,
    "freshBudgetSec": 4800,
    "degradedBudgetSec": 7200
  }
}
```

| Field        | Type     | Description                                                                                 |
| ------------ | -------- | ------------------------------------------------------------------------------------------- |
| `updatedAt` | `number` | Authoritative source observation/publication time in Unix seconds, not request time or a later cache materialization clock |
| `ageSeconds` | `number` | Nonnegative age of the generation at `assessedAt` |
| `assessedAt` | `number` | Unix seconds at which the verdict was assessed; not a replacement generation clock |
| `freshBudgetSec` | `number` | Inclusive maximum generation age for an age-based `fresh` verdict |
| `degradedBudgetSec` | `number` | Inclusive maximum generation age for an age-based `degraded` verdict; older is `stale` |
| `status` | `string` | `"fresh"`, `"degraded"`, or `"stale"`; generic bands remain 8x/12x the endpoint max age |

Route-specific manual `_meta` injectors can be stricter. `GET /api/chains` uses its 1800-second budget directly (`fresh <= 1x`, `degraded <= 2x`, then `stale`) and switches its response to `no-store` whenever the chain snapshot is not fresh. Its `_meta.dependencies.reportCards` always names the independent Safety Score consumer budget in `freshBudgetSec`, including fresh, stale, held (`status: "degraded"`), and unavailable states. That budget comes from `SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC`, not the chain market-snapshot budget. A future-dated accepted publication is `stale` with `reason: "future-timestamp"` at any skew and `ageSeconds: null` (never clamped to zero), so its ratings do not enter Chain Health. Dependency `generationId` identifies the accepted Safety publication (`safetyScoreIdentity.publicationGenerationId`), including retained stale or held publications; unavailable evidence reports `generationId: null`.

Generic, chains, and yield producers publish assessment time and effective budgets, including response-ready cache injection. Readers accept legacy cached metadata without these fields but must treat its assessment/budget as unknown, not infer that it used the current policy. Chains can also be degraded by its named `dependencies.reportCards` verdict even when snapshot age is fresh. Timestamps over the public 60-second future allowance are degraded and not cacheable; this is timestamp validity, not an age-band change.

For DEWS flow signals with measured volume, a zero mint volume omits `flow.burnToMintRatio` and sets `flow.burnToMintRatioUnavailableReason` to `zero-mint-volume`.

`GET /api/stress-signals` publishes `assessedAt`, `freshBudgetSec`, `degradedBudgetSec`, and `newestReturnedComputedAt` beside each row's `computedAt` and `ageClassification`. The newest-returned clock is the aggregate comparison basis for `retainedLastValid`; single-coin responses have no peer-generation comparison (`null`). These are row-generation verdicts, not a claim that every source used by DEWS was observed at that time.

Event feeds (`events`, `depeg-events`, `blacklist`, `mint-burn-events`) derive freshness from confirmed producer output through `cron-output.ts`, never request time, the newest matching event, or an `ok` attempt without output. Productive degraded runs may advance the output clock; explicit `outputPublishedAt: null` cannot. A feed whose rows are written by several cron lanes is dated from the oldest lane's confirmed output. An empty filtered page is fresh only with a fresh confirmed observation, including a persisted quiet scan. No confirmed output in retained cron history means stale/no authoritative recent output; a failed lookup means unknown. Both use `Cache-Control: no-store`, `Warning: 199`, and `X-Data-Age: unavailable`, with the reason headers above. `/api/events` also publishes null `updatedAt` / `ageSeconds` and `status: "stale" | "unknown"` plus `reason` in `_meta`; admitted observed clocks omit the optional `reason`, even when their age is stale. Safety-score history uses the same producer-authority headers. Blacklist-summary retains the producing snapshot's clock and lookup state, not its materialization/request time. `GET /api/blacklist` dates `methodology.asOf` from its newest returned event, else from that confirmed producer output; with neither clock the envelope is omitted rather than dated from the request.

For uncounted offset pages, `total` is a conservative observed lower bound and `totalExact` is false. A nonempty offset page establishes the offset plus its observed rows (and any lookahead row); an empty page establishes only zero, even at offset 50,000. Uncounted cursor continuations report only their observed page/lookahead bound. Blacklist defaults to uncounted pages; use `includeTotal=true` for an exact filtered count.

Yield routes override the generic 8x/12x runway: `GET /api/yield-rankings` (full and summary) and `GET /api/yield-history` use the shared `yield-data` bands: `fresh` through 21,600 seconds (3x the two-hour producer interval), `degraded` through 43,200 seconds (6x), then `stale`. Both non-fresh states return `Cache-Control: no-store`; age-based verdicts emit HTTP `Warning: 110`, while yield-history timestamps beyond the future allowance emit `199`. Their `_meta` includes required `assessedAt` (response-time Unix seconds), `freshBudgetSec`, `degradedBudgetSec`, and nullable `reason` alongside `updatedAt`, `ageSeconds`, and `status`. Non-fresh publication age names `yield-publication-age`. History freshness measures the authoritative publication cutoff, not the last point in a requested historical window; unavailable authority is stale with `publication-cutoff-unavailable`. With neither a ranking cache clock nor confirmed producer output, history publishes null `updatedAt`/`ageSeconds` and `methodology.asOf`, plus `X-Data-Age: unavailable` and `X-Data-Updated-At: unknown`, instead of deriving an age from zero.

**Yield wire contract:** Full and summary rankings and history publish the expanded evidence directly.

- Summary rows expose `benchmarkSelectionMode` and `provenance.sourceMaxAgeSeconds`. Summary `benchmarkIsFallback` describes feed fallback independently of currency-selection policy; readers use explicit selection mode rather than inferring it from the fallback flag.
- Detailed ranking provenance retains nullable `sourceObservedAt` and `sourceAgeSeconds` without dropping the remaining evidence. Unavailable rankings `medianApy` is null. `sourceRisk.rewardShare` is nonnegative with no upper bound, preserving raw ratios above 1 in rankings, alternatives, and history.

Yield source freshness is separate from publication freshness. Unknown observation evidence must not be replaced with publication time or treated as refreshed merely because the snapshot was newly served. Source and comparison-anchor ages advance at read time; selected `sourceRisk.sourceAgeSeconds` follows authoritative provenance, while alternate ages advance from the publication clock and preserve unavailable ages.

Since yield v8.58, DeFiLlama `/pools` rows can carry PYS through the six-hour batch delivery budget while preserving null observation clocks and the `data-freshness-unknown` warning. Rankings recheck the original batch clock at serve time. Browser and edge cache lifetimes for delivery-based scores end by the batch deadline. Coin responses also expire by the full cohort's next evidence deadline.

Full, summary, and coin rankings also recompute `provenance.dlPools.ageSeconds` from the pool input's original `updatedAt` at serve time, independently of yield publication age. A null pool clock remains a null age, even if the stored age was numeric. The reference-rates strip warns only past the pool input's public stale band (twelve times the hourly producer cadence, currently 43,200 seconds); its tooltip names the pool input mode. Neither serving nor republishing yield data renews that input clock.

Yield history may include a top-level `warning` explaining publication-cutoff fallback. A point with unreadable stored warnings returns `warningSignals: []` with `warningSignalsStatus: "unreadable"`; that marker is not a clean warning assessment. Each point's `pysReproducibility` is `exact`, `not-scored`, `legacy-partial`, or `invalid`: only `exact` affirms reproduction from the publish-time input snapshot, while legacy/absent evidence and invalid snapshots remain explicit.

**Selected endpoints with generic freshness `_meta`:**

| Endpoint                         | Max Age (sec) | Source                                       |
| -------------------------------- | ------------- | -------------------------------------------- |
| `GET /api/stablecoins`           | <!-- GENERATED-START: api-meta-stablecoins-max-age -->600<!-- GENERATED-END: api-meta-stablecoins-max-age -->           | `createCacheHandler`                         |
| `GET /api/chains`                | <!-- GENERATED-START: api-meta-chains-max-age -->1800<!-- GENERATED-END: api-meta-chains-max-age -->          | `worker/src/api/chains.ts`                   |
| `GET /api/events`                | 600           | `worker/src/api/events.ts`                   |
| `GET /api/usds-status`           | <!-- GENERATED-START: api-meta-usds-status-max-age -->86400<!-- GENERATED-END: api-meta-usds-status-max-age -->         | `createCacheHandler`                         |
| `GET /api/yield-rankings`        | <!-- GENERATED-START: api-meta-yield-rankings-max-age -->7200<!-- GENERATED-END: api-meta-yield-rankings-max-age -->          | Manual injection after live safety hydration |

The resolver and resolver-review routes instead use domain `_meta` (`computedAt`, `expiresAt`, `degraded`, and diagnostics), not the generic shape above. Their HTTP freshness headers are assessed from the served snapshot's `computedAt`.

Array-typed responses (e.g., endpoints returning a JSON array at the top level) do not include `_meta`. They receive `X-Data-Age` / `Warning` only when their handler wires freshness metadata explicitly. Supply history, safety score history, DEX liquidity history (dated by confirmed `sync-dex-liquidity` output) and non-USD share are explicit history-endpoint exceptions that emit freshness headers.

The frontend `apiFetchWithMeta()` helper (`src/lib/api.ts`) reads generic `_meta` when present. For header-only responses it prefers `X-Data-Updated-At`, then falls back to `X-Data-Age`; unavailable or invalid clocks remain explicit.

---

[Yield rankings](#get-apiyield-rankings) apply reviewed asset/source holds to selected and alternate rates in cached responses, including summary and coin projections. Removing a selected row clears the cached `medianApy` and cached rank-change attribution before hydration. [Yield history](#get-apiyield-history) returns `current: null` when the latest observation is held, including linked variants and their reviewed legacy parent keys. The dated observation remains in `history`. [Dated opportunity exclusions](./yield-intelligence-operations.md#dated-opportunity-exclusions).

## Cache-Control Profiles

Active `GET /api/stablecoin/{stablecoinId}` reads refresh expired detail caches in the background only while `buildFreshnessMeta` classifies the generation as fresh using `API_FRESHNESS_MAX_AGE_SEC.stablecoins`. Older generations refresh synchronously so the first visitor receives the refreshed detail; provider failures may retain the original stale generation below the 24-hour cache ceiling, with its original clock and warning.

These profiles are ceilings, not a fresh lifetime renewed on each read. Freshness-aware responses clamp browser `max-age`, shared `s-maxage`, and the combined TTL plus `stale-while-revalidate` window to the remaining fresh runway. At the boundary (no whole second remains), or for a non-fresh/invalid timestamp, the response is `no-store`. Generic responses retain 8x/12x bands, chains 1x/2x, and yield its own publication bands; no cadence or SLO is changed. Edge cache reads reject entries whose HTTP `Age`/`Date` has exhausted that bounded lifetime. Proxies preserve `Age` and `Date`; clients interpreting cached `_meta` must distinguish its `assessedAt` from the current wall clock.

Profile strings below come from `API_CACHE_PROFILES` (`shared/lib/api-cache-profiles.ts`), except route-local immutable snapshots (`IMMUTABLE_CACHE_CONTROL` in `worker/src/api/snapshot.ts`) and telegram-pulse's equivalent custom policy.

| Profile            | `Cache-Control`                                                | Used by                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------ | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| realtime           | `public, s-maxage=60, max-age=10`                              | health, events                                                                                                                                                                                                                                                                                                                                                                                      |
| producer-backed    | `public, s-maxage=300, max-age=60, stale-while-revalidate=300` | stablecoins, stablecoin-summary, blacklist, blacklist-summary, depeg-events, peg-summary, mint-burn-events, chains, risk-check (when all D1 dependencies are fresh and Safety Score is current; otherwise `no-store`) |
| standard           | `public, s-maxage=300, max-age=60`                             | stablecoin-charts, depeg-resolver, depeg-resolver-review, redemption-backstops, usds-status, daily-digest, digest-archive, stability-index, yield-rankings, yield-adapter-manifest, mint-burn-flows, stress-signals. `/api/report-cards/v9` uses this profile only for a current handler response, uses `no-store` while held, and always bypasses the edge cache. |
| custom             | `public, s-maxage=300, max-age=300`                            | dex-liquidity (browser-side max-age extended to match CDN TTL); telegram-pulse uses route-local `public, max-age=300, s-maxage=300`                                                                                                                                                                                                                                                                 |
| per-coin           | `public, s-maxage=300, max-age=10`                             | stablecoin/:id (cache-aside with 5-min per-coin TTL in D1)                                                                                                                                                                                                                                                                                                                                          |
| slow               | `public, s-maxage=3600, max-age=300`                           | supply-history, dex-liquidity-history, yield-history, safety-score-history, non-usd-share, safety-score-history-v2, compliance, compliance-coin, resolve |
| archive            | `public, s-maxage=86400, max-age=3600`                         | digest-snapshot (elapsed UTC days), snapshots-index                                                                                                                                                                                                                                                                                                                                                                    |
| immutable-snapshot | `public, s-maxage=31536000, max-age=31536000, immutable`       | snapshots/:date.json, snapshot/:date/stablecoin/:id                                                                                                                                                                                                                                                                                                                                                 |
| public-status      | `public, max-age=60`                                           | public-status-history                                                                                                                                                                                                                                                                                                                                                                               |
| reserve-live | `public, s-maxage=3600, max-age=300` | stablecoin-reserves live mode with healthy, certain sync |
| reserve-live-stale | `public, s-maxage=1800, max-age=120`                           | stablecoin-reserves live-stale mode before freshness: live modes are dated by the fetch clock against the route fetch budget (bounded by any source-age deadline), so a stale live generation is served `no-store` with `X-Data-Freshness: stale` and its `staleReasons[0]` reason |
| reserve-fallback | `public, s-maxage=300, max-age=60` | stablecoin-reserves curated/template/unavailable modes and live mode with non-`ok` or uncertain sync |
| no-store           | `no-store`                                                     | admin GET routes via the router override or admin route wrapper (`status`, `status-history`, `request-source-stats`, API key inventory/audit routes, `admin-action-log`, `debug-sync-state`, `rpc-provider-trial`, `backfill-dews`, `backfill-dews?repair=...&dry-run=true`) |

`POST /api/feedback`, `POST /api/donor-key-claims`, `POST /api/key-pickup/redeem`, `POST /api/mcp`, `POST /api/telegram-webhook`, `POST /api/telegram-mini-app/session`, `POST /api/telegram-mini-app/mutate`, and admin POST endpoints bypass edge caching because they are non-GET request paths. The donor key claim, key pickup, MCP, and Telegram Mini App endpoints explicitly return `no-store` responses so plaintext API keys, tool envelopes, and per-chat alert state are never cacheable.

`/api/og/v2/scorecard/:id` has a five-minute ceiling bounded by observation/publication runway and re-admits the accepted identity and health after rendering. The dated depeg briefing also bounds its PNG lifetime by the remaining observation budget and checks expiry after rendering. These origin bounds do not prove an account-wide browser-cache floor respects them; production acceptance must inspect uncached and cached scorecard headers. Retired `/api/og/*` image families answer `301` with `public, max-age=31536000, immutable`. These Worker policies are distinct from canonical immutable `/og/v2/` assets and retained Pages scorecard reads: retained PNGs are immutable, while retained HTML revalidates using a body-derived ETag ([OG Images](./og-images.md#dated-scorecards)).

---

## Polling Guidance

Recommended minimum polling cadence for external integrations:

| Cache profile      | Minimum poll interval | Notes                                                                  |
| ------------------ | --------------------- | ---------------------------------------------------------------------- |
| realtime           | 60 seconds            | Polling faster usually re-fetches the same edge-cached payload         |
| producer-backed    | 300 seconds           | Backing crons publish every 15-30 min; faster polls hit the edge cache |
| standard           | 300 seconds           | Preferred baseline for most dashboards                                 |
| per-coin           | 300 seconds           | `GET /api/stablecoin/:id` is history-heavy; avoid short loops          |
| slow               | 3600 seconds          | Historical/timeline endpoints should generally be polled hourly        |
| archive            | 86400 seconds         | Historical digest snapshots and public snapshot index listings         |
| immutable-snapshot | On-demand only | Dated Worker snapshots use immutable caching; static topic exports can be regenerated |
| no-store           | On-demand only        | Admin/control diagnostics; avoid high-frequency polling                |

Client best practices:

- Add interval jitter (`±10%`) to avoid synchronized bursts.
- Read `X-Data-Age` + `Warning` for freshness/stale decisions when those optional headers are present.
- Back off exponentially on `429` and `5xx` responses.

---

## Rate Limits

Protected public API traffic is limited per key, both per minute and per calendar month; exemptions are listed in [Public API Auth](#public-api-auth) and owned by `publicApiAccess` in `shared/lib/api-endpoints/`. The free Safety Score grades, dependency graph, and dependency scenarios routes also use `SAFETY_GRADES_RATE_LIMIT`: `60` requests per `60` seconds per client network (IPv4 address or IPv6 /64), with `429` / `Retry-After: 60` on exhaustion and `503` if the limiter is unavailable. Anonymous `GET` and `HEAD` requests to `/api/og/*` use `OG_IMAGE_RATE_LIMIT` on every host that routes them (`120` per `60` seconds per client network); that lane never fails closed, so a missing or failing binding serves OG images normally. Anonymous `GET`/`HEAD` `/api/badge/:id.svg` reads serve warm edge-cache hits before the limiter so image proxies are not throttled on cached embeds; cache misses share fail-open `OG_IMAGE_RATE_LIMIT` and return a neutral `Unavailable` SVG (`200`, `Cache-Control: no-store`, `Retry-After: 60`, `X-Badge-Reason: rate-limited`) instead of a JSON `429`. Telegram ingress and supporter claims use separate limiters and authentication.

Missing or invalid keys receive `401` with `Unauthorized: valid X-API-Key required. Safety grades are free at /api/safety-grades; see https://pharos.watch/api/ for supporter and partner keys.` Supporter claim throttling is separate from the issued key's quota; see [Public API Auth](#public-api-auth).

### First call

```bash
curl -sS "https://api.pharos.watch/api/stablecoins" -H "X-API-Key: ph_live_<your key>"
```

- `200` returns the JSON payload, with the `_meta` freshness block on object responses ([Response Body Freshness](#response-body-freshness-_meta)).
- `401` means the key was missing, malformed or rejected; the key travels only in the `X-API-Key` header, never `Authorization` or the query string.
- `403` with `reason: "plan_upgrade_required"` means the key is valid, but its plan does not cover a paid-plan endpoint (`requiredPlans`, `upgradeUrl`).
- `429` means a per-minute rate or monthly volume limit was hit; honor `Retry-After` (and add jitter) before retrying.
- `503` means an auth/limiter dependency or the service is temporarily unavailable; back off and retry later.

### Per-key limit

| Scope       | Limit                | Window     |
| ----------- | -------------------- | ---------- |
| Per API key | Varies (tier default) | 60 seconds |
| Per API key | Tier monthly volume | UTC calendar month |

Per-minute overrides are stored in `api_keys.rate_limit_per_minute`; monthly overrides in `api_keys.monthly_request_quota` (`NULL` keeps the tier/plan default); standard-key plans in `api_keys.plan` (`free_partner`, `commercial`, `institutional`; `NULL` fails closed on paid-endpoint entitlements while keeping legacy rate-based monthly quota defaults). Tier defaults live in `shared/lib/ops-limits.ts`:

| Tier / Plan | Per minute | Monthly volume |
| --- | --- | --- |
| Supporter (donor) | `10` | `100,000` |
| Free partner (`plan: "free_partner"`) | `60` | `500,000` |
| Commercial (`plan: "commercial"`) | `120` (higher on request) | `1,000,000` |
| Institutional (`plan: "institutional"`) | `600` (higher on request) | `5,000,000` |

Monthly volume is the month-to-date count of admitted requests, kept as a single rollup row per key per month in `api_key_monthly_usage` (migration `0319`; maintained by the attribution flush that writes `api_key_request_stats`, with throttled `429` and plan-entitlement `403` responses excluded). It resets on the 1st (UTC) and is enforced from January 1, 2027 (`API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC`). The count is read through a per-isolate memo refreshed at most every five minutes, so enforcement can overshoot by a few minutes of traffic; if usage cannot be measured (attribution disabled, a failed read, or the limiter-dependency circuit open), the monthly check fails open and the key keeps serving. First-party site-lane keys (`trafficClass: "site"`) carry no monthly cap and bypass plan entitlement checks.

For endpoints that declare `requiredKeyPlans`, the access gate checks plan entitlement after the per-minute limiter so refused calls remain rate-limited without burning monthly quota; on the cache-hit fast path, non-entitled keys fall through to the slow path before reading edge cache. Refused keys receive `403 Forbidden` with `Cache-Control: no-store`, `reason: "plan_upgrade_required"`, `requiredPlans`, and `upgradeUrl`.

The per-minute window is a fixed 60 seconds aligned to the clock, not a rolling window: a request at `:59` and its retry at `:01` fall in different windows. `304` responses count toward the per-minute limit like any other admitted request.

Existing self-serve keys (retired lane; see Public API Auth) kept their fixed default of `30` requests per minute and `60` day expiry; the last ones expired around 2026-11-06, and the request and verification abuse limiters were removed with the route.

When the per-minute limiter is exceeded, the API returns `429 Too Many Requests`:

```json
{
  "error": "Rate limit exceeded"
}
```

Exceeding the monthly volume returns `429` with `{ "error": "Monthly request quota exceeded", "reason": "monthly_quota_exceeded" }` and a `Retry-After` counting down to the next UTC month start.

Every authenticated response — `200`, `304` and the key's own `429`s — carries `X-RateLimit-Limit` with the key's per-minute limit. No `Remaining`/`Reset` value is published: cache-hit fast paths count per isolate, so a remaining figure would be wrong. It is listed in the CORS `Access-Control-Expose-Headers` set, although keys belong in server-side code only. Gate error responses `401`, `429` and `503` are always `Cache-Control: no-store`.

Rate-limited responses include the retry delay in the HTTP `Retry-After` header (integer seconds, minimum 1) when the worker can compute one; the same header is sent with some `503` responses. The free Safety Score grades, dependency graph, and dependency scenarios routes return the same `429` shape to anonymous clients.

`POST /api/feedback` also has a form-specific limiter. Its `429` body is `{ "error": "Too many submissions. Please wait a few minutes." }`, and it should be handled as a local submission throttle rather than as a public API quota response. A native per-IP pre-authentication allowance rejects floods before the body or idempotency storage is touched and uses the same `429` body. If the feedback limiter's D1 dependency or native binding is unavailable, the endpoint returns `503 Service Unavailable` with `{ "error": "Feedback service temporarily unavailable. Please try again." }` and `Retry-After: 60`.

API-key auth and quotas normally rely on D1. Protected cacheable `GET` edge-cache hits can use a recently verified standard key and an isolate-local limiter without D1; this counts hot hits per isolate, not globally. A cache miss still requires D1 authentication. If only limiter storage is unavailable after successful auth, cacheable standard-key reads can use the isolate fallback at the key's own per-minute rate (floor `1`/min) via `resolveIsolateFallbackApiKeyRateLimit()` (`worker/src/lib/api-key-rate-limit.ts`). Donor keys (and the retired self-serve tier) never degrade to that fallback and fail closed instead. Unavailable auth or a disallowed limiter fallback returns `503`, `{ "error": "Public API temporarily unavailable" }`, and `Retry-After: 60`. Best-effort usage updates do not fail successful reads.

### Conditional requests

Cacheable `GET` JSON responses carry a weak `ETag` (`W/"…"`) scoped to the exact route and query representation. Echo the last received tag in `If-None-Match`; when the representation is unchanged and still within its freshness lifetime, the API answers `304` with the same validators and no body. Comparison is weak, so the `W/` prefix is optional in the request. Responses without a freshness lifetime (including `no-store`) never carry validators, and a non-fresh generation is returned in full rather than as `304`. A `304` counts toward rate limits like a `200`.

### Versioning and deprecation

Breaking changes to keyed routes get at least 30 days’ notice here and in the changelog (`API_BREAKING_CHANGE_NOTICE_DAYS`). Retired routes return `410` with `reason: "endpoint_retired"` and a `replacement` path, as with [unversioned report cards](#full-cards). [Surface Split](#surface-split) covers free-lane and dataset compatibility. Keyed access terms: `https://pharos.watch/api/terms/`.

Active 30-day notices issued 2026-12-22, with changes planned for 2027-01-22:

- `GET /api/safety-score-history` will return `410 Gone`. Migrate to `/api/safety-score-history-v2`.
- `GET /api/health` will drop five fields from `mintBurn`: `latestEventTs`, `latestHourlyTs`, `freshnessAgeSec`, `majorStaleCount` and `staleMajorSymbols`. Use `mintBurn.sync` and `mintBurn.totalEvents`.

### Retry Guidance

- Respect the `Retry-After` header when present
- Add random jitter (0–2 seconds) to avoid thundering-herd retries
- Use exponential backoff for sustained 429 responses
- Combine with the polling cadences in the section above to stay well under limits

## Error Response Conventions

JSON API handlers use `{ "error": "message" }` JSON format; some errors add `reason`, `message` or domain diagnostics (the generated OpenAPI `ApiError` schema requires only a string `error` and allows additional properties). Unknown OG route patterns return the normal JSON error body. Invalid dated-route ID encodings and explicit scorecard or briefing failures return `text/plain`. Unavailable dossier scorecards return an evergreen fallback redirect. [OG routes](#get-apiog)

| Status | Meaning               | When                                                                                                                                                                                                                                                                                                                                           |
| ------ | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | Bad Request           | Missing required parameters, invalid enum values, malformed numeric input, or out-of-range numeric/filter values on handlers that opt into rejection (`rangePolicy: "reject"`). Some endpoints intentionally clamp or default selected numeric params; endpoint sections call this out where it is part of the contract.                       |
| 401    | Unauthorized          | Public `/api/*` endpoint called without a valid `X-API-Key`, or admin endpoint called without a valid `ops-api` Access JWT (typically obtained through Cloudflare Access user login or service-token auth)                                                                                                                                     |
| 403    | Forbidden             | Authenticated API key whose `plan` is not entitled to a paid-plan endpoint (`reason: "plan_upgrade_required"`, `requiredPlans`, `upgradeUrl`, `Cache-Control: no-store`), disallowed CORS preflight from a foreign `Origin`, Pages ops proxy request with a non-same-origin `Sec-Fetch-Site`, Pages ops proxy mutating request without a matching same-origin `Origin`, or mutating admin request missing `X-Pharos-Admin: 1` |
| 404    | Not Found             | Unknown stablecoin ID or missing resource                                                                                                                                                                                                                                                                                                      |
| 410    | Gone                  | Authenticated `GET https://api.pharos.watch/api/report-cards`, the retired unversioned Safety Score route (see [Full cards](#full-cards)) |
| 413    | Payload Too Large     | Public JSON `POST` body exceeds that endpoint's defensive byte cap before parsing or side effects                                                                                                                                                                                                                                              |
| 429    | Too Many Requests     | Rate limit exceeded (per-key per-minute limiter or monthly quota, anonymous Safety Score/OG feed limiter, or feedback-specific limiter; feedback uses its own message body)                                                                                                                                                                                                                              |
| 500 | Internal Server Error | Unhandled handler exception caught by `withErrorHandler` or the router error boundary |
| 502    | Bad Gateway           | Upstream fetch failed (external data provider or Pages proxy upstream), or the ops proxy received a Cloudflare Access login redirect from `ops-api`                                                                                                                                                                                            |
| 503    | Service Unavailable   | Cache-passthrough endpoint where cache has never been populated, cached payload is corrupt / rejected by validation, a protected public API request cannot be authenticated from D1 or the recent verified-key cache, the feedback limiter/storage dependency fails, or `MAINTENANCE_MODE=true` (global kill switch via `wrangler secret put`) |
| 504 | Gateway Timeout | Pages `/_site-data/*` (before response headers; a later deadline truncates the streamed body) or `/api/admin/*` upstream timeout: 10 s default, with ops overrides from `opsProxyTimeoutMs` in `shared/lib/api-endpoints/definitions.ts` (including status reads and the longer yield-coverage audit) |

**Rule:** Cache-passthrough handlers return **503** when data hasn't been populated yet or when the stored cache payload is malformed and rejected at read time. Query handlers that find no matching rows return **200** with empty results (e.g., `{ events: [], total: 0 }`). When `MAINTENANCE_MODE` is set to `"true"`, all non-`OPTIONS` requests immediately return `503` with `{ "error": "maintenance", "message": "..." }` — used during DB migrations. `OPTIONS` CORS preflights are handled before the maintenance gate. The gate is on the Worker `fetch` path only (`worker/src/handlers/http/gates.ts`, called from `worker/src/handlers/http/request-dispatch.ts`); the `scheduled()` entrypoint in `worker/src/index.ts` never consults it, so cron jobs keep executing and keep writing D1 while maintenance mode is armed. Arming it sheds HTTP traffic, not scheduled writes: a migration or D1-pressure incident that needs quiet writes must disable the affected cron triggers as a separate step.

**Public health:** `GET /api/health` returns `503` with `{ "error": "Health check unavailable" }` and `Cache-Control: no-store` when no fresh status snapshot exists and the database health check fails: an unread database yields no verdict, never a `200` outage payload. Input quality (`caches.*.degraded`, `cache-quality-degraded:` warnings) is a notice and does not change `status`.

**Public status history:** `GET /api/public-status-history` returns `503` with `{ "error": "Public status history unavailable" }` and `Cache-Control: no-store` when its transition-ledger query or the database health check fails, even when current public health is healthy. Rows are served under the current public status rule (see [Public status projection](./status-dashboard.md#public-status-projection)). Only a successful query may return an empty `transitions` array and `lastChangedAt: null`; successful responses retain `public, max-age=60`. The public status page presents missing or failed runway history as unavailable, not as an empty incident observation.

---

## Method Gating Policy

HTTP method allowance is defined centrally in `shared/lib/api-endpoints/` and enforced by `worker/src/router.ts` via `validateRouteMatchMethod()` and `validateAllowedEndpointMethods()`.

- `GET` is accepted for read endpoints (plus admin debug/status endpoints, `GET /api/backfill-dews`, and dry-run repair previews for `GET /api/backfill-dews?repair=...&dry-run=true`).
- `HEAD` is explicitly available on `/api/og/*` and `/api/badge/:id.svg`. Other known routes return `405` with their supported methods in `Allow`.
- `POST` is accepted for mutating admin endpoints, `POST /api/feedback`, `POST /api/mcp`, `POST /api/donor-key-claims`, `POST /api/key-pickup/redeem`, `POST /api/telegram-webhook`, `POST /api/telegram-mini-app/session`, and `POST /api/telegram-mini-app/mutate`.
- `GET, POST` is accepted on `/api/api-keys` for listing and creating keys and on `/api/api-keys/email-deliveries` for listing and sending pickup deliveries.
- `GET` is accepted on `/api/api-keys/lifecycle-summary` for counts-only Triage credential monitoring.
- `POST` is accepted on `/api/api-keys/:id/update`, `/api/api-keys/:id/deactivate`, and `/api/api-keys/:id/rotate`.
- `/api/backfill-dews` allows `GET` for the historical backtest and for `repair=...&dry-run=true` previews; mutating repair runs are `POST`-only.
- Unknown public `/api/*` requests can return `401` first when the API key is missing or invalid. After lane auth succeeds, unregistered paths return `404`, except authenticated `GET /api/report-cards` on the public API host, which returns `410` (see [Full cards](#full-cards)). Known paths with disallowed methods, including unsupported verbs, return `405` with the route's allowed methods in `Allow`, not a generic `GET, POST` fallback.

The same shared endpoint descriptors now also carry static worker dependency-hydration hints consumed by `worker/src/routes/registry.ts`, where the worker binds shared endpoint keys directly to handlers through a single static route-definition list. That keeps endpoint metadata, router behavior, method guards, admin status-page actions, and worker-side static route wiring aligned from one source of truth plus one worker binding table.

## Safety Score Availability

### Full cards

The retired unversioned `GET /api/report-cards` is not a redirect and not an active endpoint. With a valid `X-API-Key` on `https://api.pharos.watch` it returns `410` with `no-store` and `{ "error": "Endpoint retired", "reason": "endpoint_retired", "replacement": "/api/report-cards/v9", "documentation": "https://pharos.watch/api/reference/#safety-score-availability" }`. This is the migration pointer, not a compatible target: the v9 response schema is different, so update your client before switching. Missing or invalid keys still receive `401`, and dependency or quota failures keep their `503` / `429`.

[Safety Score contract](./report-cards.md#api). The route remains `/api/report-cards/v9`; current body `schemaVersion` is 9, wrapping public breakdown/publication schema 8 with score trace 4. Model-family/route naming, methodology decimal and body schema are distinct identities. Persisted public v6 is unavailable until a compatible accepted publication; no legacy route-key inference or fabricated cause defaults is allowed. The envelope's `openEvidence` block is computed once by `shared/lib/safety-score-v9/open-questions.ts` and is required but nullable: a report9 envelope sourced from a schema-7 publication publishes `openEvidence: null` with `openEvidenceUnavailableReason: "publication-predates-open-evidence"`, and consumers render the counts unavailable, never zero. Publication schema 8 always carries a present block; report8 and publication 7 are archive-only and require explicit historical dispatch. `openEvidenceUnavailableReason` is `null` whenever that block is present.

Each `cards[]` row publishes `ratingStatus: "rated" | "not-rated" | "pipeline-gap"`. Rated means numeric score and letter grade; not-rated means null score and `grade: "NR"` with causal withholding reasons (`nrReasons[]`). Active `tokenized-fund` assets retained as reserve-dependency nodes are never given a letter grade: they publish `ratingStatus: "not-rated"`, `grade: "NR"`, `score: null`, and an `nrReasons` entry with `code: "tokenized-fund-not-graded"`. Pipeline-gap means null score and null grade, never NR, zero or F. At least two included pillars are needed for a Safety Score. Exactly one A/B-only excluded pillar permits a two-pillar rating; two or three give technical pipeline-gap. Pipeline-gap keeps diagnostic breakdowns and null aggregate/stages/weakest pillar, with no binding cap. Since methodology 10.26 a rated card may carry optional `gradeHold: { rawGrade, heldFromGenerationId }`: its letter grade is the previously published one, retained until two consecutive publications compute the new band `rawGrade`; `score` is always raw. Compact `/api/safety-grades` rows carry the published grade.

`partialEvidence` is null or `{ reasonCode: "partial-evidence-pipeline-gap", excludedPillars, excludedComponentKeys, causeGapRefs, causes }`. Pillars are `backing | exit | control`; causes are A/B only. It is non-null when an A/B gap is promoted from a pillar's exclusion inventory or from a peg/methodology constraint, wrapper-local fact or inherited parent partial exclusion. Subcomponent exclusions can leave no whole pillar excluded. `excludedComponentKeys` is an inventory, not a mandatory key set: an A/B datum that excluded no priced component (a mixed-cause status on a component that remains scored, a pillar-level status gap, an unscored Exit admission or confidence factor, or a component already excluded as unknown rather than A/B) publishes its `causes` and `causeGapRefs` with an empty list, because a component key is never manufactured. A non-empty `causes` always carries at least one `causeGapRefs` entry. The Exit inventory does not promote route-exclusive A/B facts from an unscored optional alternative: the alternative is neither primary nor diversification, has no admitted score or scored components, and excludes no route or factor component. If no primary is admitted, this exception additionally requires an independent barrier on the same route: explicitly rejected same-notional output eligibility (for a non-output gap), or diagnostic coverage with a distinct unresolved capacity/settlement factor carrying C/U proof. An A/B datum that is itself the only admission blocker remains a partial-evidence trigger. Those filtered gaps remain diagnostic in the route evidence and gap tables. A/B facts on the primary, admitted alternatives with excluded components, whole-pillar exclusions and non-route inventory gaps retain their triggers. `causeGapRefs` are sorted unique numeric indexes into the card's local-then-foreign gap table; resolve IDs with `resolveCauseGapId()` (`shared/types/safety-score-v9-public-cause-gaps.ts`). Partial does not itself mean NR; mixed components retain known/C/U/D contributions.

Pillars carry `aggregationDisposition: "included" | "excluded-a-b"`, `causeGapRefs`, `limitedEvidenceCauses` and `supportedComponentKeys`. Excluded scores are null; aggregation renormalizes `effectiveScoringWeights` across included pillars, with zero weight for exclusions. Contributions retain `cause`, `causeGapRefs`, `scoringDisposition` and `effectiveScoringWeight`: A/B is diagnostic null/zero weight, C/U is bounded uncertainty, admitted D is measured adverse. A requires captured pipeline proof; B requires current scoped public-data research; C is researched non-disclosure; U is unresolved. Responsibility alone is not proof.

Exit breakdowns add `confidenceDimensions: { observation, model, capacityMethod }`; dimensions have `factor` plus optional `cause` and numeric `causeGapRefs`. A/B-missing dimensions are neutral (factor 1); known weaker models and C/U retain their factors. `confidenceFactor` is their minimum. `capacityEvidenceTier` distinguishes `live-direct`, `live-queue-proxy`, `documented`, `heuristic` and `unknown`; verified live queue/proxy uses method factor 0.75. Diagnostic routes may have null dimensions. Neutral confidence never admits stale capacity or an invalid certificate, nor implies eligibility, zero fee or executable output.

Primary and alternative Exit breakdown rows require `routeId` and `lane` (`dex` or `redemption`) alongside opaque `key`. Reconciliation uses the exact configured redemption ID and redemption lane, never key prefix/suffix guessing. These fields identify the observed rail; they do not imply admitted capacity, cost, settlement or independent liquidity.

`completeness` adds `pipelineGapCount` and sorted unique `pipelineGapIds`. `expectedCount = ratedCount + notRatedCount + pipelineGapCount`; not-rated and pipeline-gap membership is disjoint and matches the cards. Do not derive NR count from every null score. Reserve breakdowns preserve `wholeAssetWeight` independently of `effectiveScoringWeight`; A/B tail exclusion never rescales dependency or materiality exposure.

On `/api/report-cards/v9` and the keyed per-coin `/api/report-cards/v9-detail`, query `reserveAdmission=diagnostics` to receive optional `reserveCompositionAdmission: { reasons, age? }` on cards with a local missing-composition gap (`missing-reserve-composition`, or `expired-reviewed-reserve-composition` since v10.48). This opt-in is independent of `freshness=operands`. Publications whose fixed scoring clock is at or after 2026-11-20T08:00:00Z (1795161600) carry it; earlier cards omit the field.

Review reasons include `no-review`, `no-composition`, `scope-missing`, `selected-slices`, `classification-only`, `dependency-relationships`, `unverified`, `undated`, `future-dated`, `review-sources-missing`, `invalid-review-chronology`, and `report-date-mismatch`. `no-review` means Pharos has no reserve review on file. `report-confidence-unverified` identifies unknown confidence in the named report itself. `report-publication-date-missing` identifies a named report with no `publishedAt` date on file. `report-publication-future-dated` identifies a report whose `publishedAt` falls after `asOfSec`. `report-assurance-method-unsupported` identifies a method outside the corroborating assurance methods. Other gate reasons include `invalid-composition`, `named-report-ineligible`, `variant-standalone-ineligible`, `observation-obligations-unresolved`, and `report-scope-not-whole-book`. `beyond-age-budget` carries `age: { compositionAsOfSec, maxAgeSec }` from the rejecting path, measured at the response's `asOfSec`. The composition timestamp can precede the Unix epoch. Since v10.48, an age-only rejection publishes the fallback gap as `expired-reviewed-reserve-composition` (owned by the `published-evidence-expired` responsibility like `stale-audited-reserve-composition`; cause U, and the responsibility summaries stay cause-derived). The reserve component prices at the lower of the U-bound fallback and what the same rows score when compiled exactly as admission would compile them inside the age budget; that admitted score is published as `admittedScoreCeiling` on the unclassified-residual Backing breakdown component (present whether or not it binds) and on every reserve component the ceiling rewrote when it binds. It caps the reserve component only. When it cannot be computed exactly (for example a row naming a tracked asset, a composition dated by a reserve observation, report coverage that would narrow a fresh review below the whole book, or a compile failure), v10.48 does not apply: the card keeps its original `missing-reserve-composition` gap, cause and bound (C/35 for most assets, U/50 where that gap's cause was already U), and the diagnostic still names `beyond-age-budget`. Any other gate or combination keeps the original gap, cause and score.

Retained old schema publications require explicit historical dispatch or refusal, never invented A/B defaults. Current consumers preserve status and partial metadata rather than treating a null score as a downgrade. Existing publication health/held headers remain a separate availability contract.

`openEvidence` is `{ semantics: "open-question-v1", totals, owners, reasons, documentation, issuer, byCard }`, part of the digest-covered publication payload projected into the report9 envelope; the field is required but nullable, and `openEvidenceUnavailableReason` names `"publication-predates-open-evidence"` when a schema-7 source leaves it null. `totals` carries `questions` (the headline), its disjoint partition `open` / `issuer` / `documentation` (summing to `questions` under documentation > issuer > open precedence), and `obligations`, the per-card evidence-obligation total with measured-adverse (cause D) facts excluded. `owners[]` partitions the open bucket only (`Σ questions = totals.open`; `responsibility: "mixed"` is the multi-owner remainder) and carries `{ responsibility, questions, obligations }`. `reasons[]` carries `{ code, bucket, questions, obligations }`; `documentation` carries `{ questions, datums, facts, reasons[] }`; `issuer` carries `questions`, `assets`, and the paired review window `oldestReviewedAtSec` / `newestReviewedAtSec` (both null when no review is dated). `byCard[]` carries `{ id, openBucketQuestionsCarried, inheritedOpenBucketQuestionsCarried, openBucketObligationsCarried, documentationObligationsCarried }`, optional `issuerNondisclosureReviewedAtSec`, and optional `documentationOnlyLimited`: the sorted unique pillars (`backing`, `control`, `exit`) limited only by documentation gaps, omitted (never `[]`) when no pillar qualifies. The `openBucket*` counters cover the headline open bucket only, with `inheritedOpenBucketQuestionsCarried` its other-root subset; `documentationObligationsCarried` counts documentation-classed obligations from any bucket, and issuer obligations are not published per card. A card absent from `byCard` while `openEvidence` is present carried zero obligations; a present card is measured. The site detail projection mirrors `documentationOnlyLimited` as an optional top-level field. Counting changes no `evidenceLevel`, cause, cap or score input. Consumers must render a null block as unavailable, never zero, and public copy maps cause A to "data pipeline unavailable", keeping the technical `pipeline-gap` status distinct.

The standalone redemption contract is described in [Redemption Backstops](./redemption-backstops.md#api-endpoint). Its optional `capacityRejectionReason` names canonical reserve or route admission failures, including missing/malformed/stale evidence, payout mismatch and unproven completion. `output-valuation-unobserved` and `all-in-cost-unobserved` distinguish missing valuation or execution cost from an unobserved native amount. Output-cache valuation keeps the original cache-generation clock, never the publication clock. Null capacity is unavailable, not measured zero. Only complete valid immutable runs are served; malformed or missing required details reject a whole run, with atomic earlier-run fallback retaining that run's clock/methodology, or `503` when none survives. Named row-drop reasons remain operator diagnostics, not partial public-row salvage.

### Free grades

`/api/safety-grades` returns compact Safety Score availability rows from the same accepted publication, without an API key. The changed response adds `schemaVersion: 1`; each `grades[]` row carries `id`, nullable `score`, nullable `grade`, `ratingStatus`, optional `notRatedReason`, and nullable compact `partialEvidence`. `notRatedReason` carries the primary `V9ReasonCode` (for example `"tokenized-fund-not-graded"` on active tokenized funds) and is emitted only when `ratingStatus === "not-rated"` (rejected on non-NR rows by the strict schema). Compact partial metadata contains only `reasonCode`, `excludedPillars` and A/B `causes`, not full component/gap lists. Rated rows have a numeric score and letter grade; not-rated rows have null score and `"NR"`; pipeline-gap rows have null score and null grade. A partial rated result can omit one pillar. Technical availability is not an NR grade, a zero score or a historical downgrade. `methodologyVersion`, `asOfSec`, `updatedAt` and `publicationStatus` describe the same snapshot as the full cards. `X-Safety-Score-Status` is `current`, `held`, or `stale` once the publication exceeds `X-Safety-Score-Freshness-Budget` (7,200 seconds); see [Safety Score contract](./report-cards.md#api).

Use the published `grade` for band-based decisions. A rated asset changes letter after two consecutive publications in the same new band. For example, an asset previously graded B that scores 59 displays **59 / B** on the first C reading. If it scores 58 next, it displays **58 / C**. Each score belongs to the publication served. A retained letter can occur in a current publication and is independent of a publication-wide hold. Changes into or out of NR or a pipeline gap take effect immediately. Schema 1 omits hold provenance. Read `cards[].gradeHold` on `/api/report-cards/v9` for the computed band and prior generation.

### Dependency graph

[Graph contract](./dependency-map.md). Current response body `schemaVersion` is 2; path and operation ID remain `/api/dependency-graph/v1` and `dependencyGraphV1`. Nodes preserve published `ratingStatus`, nullable grade/score and compact partial metadata. Pipeline-gap is technical unavailability, not NR; null parent scores do not become zero or perfect support. Graph exposure still uses original admitted whole-asset weights. No alternate scoring authority or on-demand evaluator is introduced.

### Dependency scenarios

[Modeled results](./dependency-map.md). The response uses `no-store` because each request compares the artifact with the active Safety Score generation. Reusing a cached freshness verdict could present a superseded generation as current. Current response/artifact body `schemaVersion` is 2 and scenario cache generation is v2; the route remains `/api/dependency-scenarios/v1` with operation ID `dependencyScenariosV1`. Published and modeled technical pipeline-gap scores/grades stay null and distinct from NR; deltas involving unavailable numeric values remain null, never zero or a fabricated downgrade. Status and partial metadata survive parent propagation. These generation-bound offline artifacts remain noncanonical modeled scenarios, not forecasts or changes to accepted Safety Scores. Old artifacts require explicit historical version dispatch or refusal, never relabelling a v1 artifact under a v2 cache key.

## DEX liquidity availability

On `/api/dex-liquidity`, `totalTvlUsd` includes retained pools with paused swaps. For nonempty inventories published under v7.57, `effectiveDepth` reports the admitted `amountUsd`, `coverage`, `pausedPoolCount` and `unknownPoolCount`. Complete coverage can include a confirmed zero. Partial coverage gives a lower bound. Unavailable swap coverage has a null amount and the reason `swap-availability-unverified`. The existing nullable NR reason field keeps its legacy vocabulary. Concentration is null with no usable swaps, and durability is null when swap availability cannot be established. The legacy numeric `effectiveTvlUsd` remains the sum of admitted contributions. Older rows omit the coverage record.

**Upcoming wire change (notice 2026-12-04, effective no earlier than 2027-01-03):** `totalTvlUsd`, `effectiveTvlUsd` and `/api/dex-liquidity-history` point `tvl` are typed `number | null`. Producers still publish numbers today; from the effective date an asset or point whose TVL evidence fails validation publishes null with `unavailableReason: "invalid-coverage-evidence"` instead of a fabricated zero. Null means unavailable, never zero liquidity; clients that sum or compare TVL must skip null values.

In current and historical DEWS signals, optional `signals.liq.liquidityScore`, `liquidityScore7dAgo` and `tvlDelta7dUnavailableReason` explain which weekly comparison contributed. The retained method and timestamps determine comparability.

The site-only `/api/dex-liquidity-coin` detail projection adds `weeklyExitRouteBaselines` for comparable external sales. The historical and current capacities refer to the same pool, payout, request size, cost limit and model. The keyed `/api/report-cards/v9-detail?stablecoin=<id>&payout=assets` carries `payoutAssets` and `costEvidence` in the accepted primary Exit capacity. The score uses the credited `executableUsd` against the requested stress size. When a frozen route proves its sell input, `inputCapacityUsd` and `testedNotionalUsd` give that input and its tested order size. Diagnostic conversions identify their own payout and tested size. Older publications can lack those fields.

## Reserve Availability

For `GET /api/stablecoin-reserves/{stablecoinId}`, optional `sync.collectionEligibility` is `{ scheduled, reason }` with successful-response reasons `active`, `quarantined`, `frozen`, or `delisted`; only active is scheduled. Suspended, unconfigured and pre-launch assets return `404`, not additional eligibility values. Readable inactive configurations may serve retained historical evidence without refreshing its clocks or admitting it to active collection. Live and live-stale responses carry `X-Data-Updated-At` (the admitted fetch clock) and `X-Data-Freshness-Budget` (the route fetch budget); a live mode without a fetch clock is `no-store` with `X-Data-Freshness-Reason: invalid-fetch-clock`. Curated and template fallbacks carry no producer clock. See the [reserve API contract](./live-reserves.md#api-contract).

## Blacklist Valuation Availability

For the reviewed Ethereum USDT contract, active blocked balances after a wipe can use a separate finalized observation within 12 hours. Its value belongs to the active estimate. Historical destruction amounts and latest freeze-action counts remain ledger-derived.

`GET /api/blacklist-summary` publishes `stats.destroyedTotal`, `recentFreezeAmount24hUsd`, `recentFreezeAmount7dUsd`, and values in `perCoinFrozenTotal` / `perCoinDestroyedTotal` as `number | null`. Null means valuation unavailable, not zero. Mixed cohorts publish only the known subtotal: optional `stats.valuationCoverage` qualifies `destroyed`, `recent24h`, `recent7d`, `perCoinFrozen`, and `perCoinDestroyed` with `{ knownCount, unavailableCount }`. A positive unavailable count makes that subtotal partial; absent coverage means unknown completeness. Fully priced cohorts and observed zero remain numeric, including zero for an empty cohort.

Compatibility `activeFrozenTotal` and `activeAmountGapCount` use the last successful ledger value, including observed zero, for net-active addresses even after a provider refresh fails. Failure and original-observation freshness remain visible in `freezeLedgerMeta`; a failed first read is not evidence of zero. Released/destroyed records do not enter the active frozen total, while their retained snapshots still contribute to the distinct historical `trackedFrozenTotal`.

Producer-written `blacklist-summary` snapshots also publish optional `refresh: { observedAt, behindConfigs[] }`: when the scheduled producer rebuilt the observed totals, and each config (`configKey`, `symbol`, `chainName`, nullable `lastSucceededAt`) that did not reach its safe head that run. The freshness headers keep the oldest full-coverage clock; `refresh` lets clients say which sources hold it back rather than calling the whole tracker stalled. Absent `refresh` (request-path materialization) means no producer catch-up detail.

Blacklist summary publication checks the evidence generation captured before construction. Cold request builders also compare their exact, unexpired 120-second claim and the captured snapshot value atomically, so they cannot overwrite a concurrent producer publication. A superseded request serves the winning snapshot if one exists; otherwise it returns `503`, `Cache-Control: no-store`, and `error: "blacklist-summary-superseded"`. Post-wipe balance evidence is judged on the clock at serve time: a snapshot whose `postWipeValidThrough` passes while the request is in flight is never served, and an expired rebuilt snapshot returns the same retryable `503` with `error: "blacklist-summary-post-wipe-expired"`. Summary construction reads gap evidence directly rather than reusing diagnostic gap caches.

## Mint-Burn Scan Availability

`GET /api/mint-burn-flows` accepts `hours` from 1 through 720. Per-coin requests persist only the 24-hour cache row, at most once per 60 seconds; aggregate requests persist only the cron-published 24- and 168-hour windows. Other windows are computed and returned without a cache write. Persisted rows retain publication-policy fencing and cached fallback behavior.

Mint/Burn v6.41 includes positive sub-threshold events in counted hourly/window event counts, volumes and activity flags, subject to the same pricing and classification gates as larger rows. Unresolved dust is still unresolved. The event feed excludes flagged rows in every `scope`, as do Tape and `largestEvent24h`; their visible population therefore differs from the accounting counts. Native display thresholds remain additional to any USD `minAmount` filter. Hours materialized before the v6.41 writer retain the old cutoff; windows spanning activation mix accounting scopes. See [dust accounting and its historical boundary](./mint-burn-flows.md#dust-in-accounting).

Since Mint/Burn v6.41, an atomic roundtrip requires exactly equal raw token-unit mint and burn sums among resolved standard legs for the complete transaction, coin and chain. Unequal groups retain their signed residual in counted flow; excluded or unproven legs cannot establish neutrality. Legacy groups without recorded raw amounts keep their existing classification until a separately evidenced repair.

`GET /api/mint-burn-flows` publishes exact signed 24h/7d/30d/90d windows only with continuous current-fingerprint finalized scan proof on every required config and chain. Window boundaries use closed UTC hours. Each coin's `coverage.windows` records independent `window24h`, `window7d`, `window30d` and `window90d` admission as `{ complete, unavailableReason }`; incomplete evidence has reason `scan-coverage-incomplete`, with direction and pressure withheld. Since Mint/Burn v6.35, when an established admitted or grandfathered leg leaves publication while other legs remain, the coin retains admitted-leg signed net and gross subtotals with every window incomplete, `coverage.isPartial: true` and `status: "partial-history"`. Since v6.49 the per-coin response withholds that coin's total `netFlowUsd` (`null`) alongside its incomplete total `scanCoverage`; admitted chain rows keep their scan-gated nets. Never-admitted additions do not make an incumbent partial. Missing scan proof on the admitted legs and partial USD valuation retain their null-net gates; valuation remains an independent qualifier. For deployed-reader compatibility, `has24hActivity` is null for every incomplete 24h scan, true for proved activity, and false only for proved quiet. Additive `observed24hActivity` preserves whether events were observed even without complete scan proof; false is not a quiet-window claim.

Counts and gross volumes are observed subtotals (`totalsSemantics: "observed-subtotals"`), not proof of full history. Per-coin requested totals, chains and hourly signed nets carry their own `scanCoverage`. Partial coins leave the gauge score, which re-weights over scored coins; otherwise eligible withheld admitted-chain weights are disclosed through `partialValuationInputs` / `partialValuationMcapUsd`, with `scoredMcapUsd` naming the scored denominator. A score/band is unavailable when no weighted inputs score. Partial classified coins stay unbounded in their FTQ cohort, so only a provably inactive verdict survives; otherwise the reason is `flow-window-unavailable`. Versioned v7 aggregate/per-coin caches reject pre-cutover exact-zero claims; old sparse events and cursors never synthesize historical proof. See [scan and valuation admission](./mint-burn-flows.md#valuation-completeness). The shared schema owns coverage reasons and producer DTOs. Incomplete scans keep the legacy null `has24hActivity` gate rather than enabling subtotal-derived bounds.

Since Mint/Burn v6.38, classification completeness is a separate axis. Coin `classification` contains full `window24h`, `baseline`, `netFlow7d`, `netFlow30d` and `netFlow90d` verdicts; hourly, chain and per-coin totals carry a matching `classification` verdict. Each has `completeness`, `mintCompleteness`, `burnCompleteness` (`complete`, `partial`, `unknown`), observed `unresolvedMintEventCount` / `unresolvedBurnEventCount`, and nullable `unavailableReason` (`classification-unresolved` or `classification-unknown`). Unresolved events withhold exact signed nets, direction, bounds, baseline and pressure; gross sides stay observed subtotals and the affected side is incomplete. Legacy unrecorded hours are unknown when the current configuration can emit unresolved classifications, and structurally complete otherwise. Whole-coin long-window bounds are withheld for partial scope; unknown baseline valuation does not score or display as an exact average. Existing `partialValuationInputs` / `partialValuationMcapUsd` also disclose classification-withheld weight. `largestEvent24h.scope: "valued-counted-admitted-scope"` limits ranking to valued counted events; scan or classification uncertainty withholds the ranking. Pending-leg baseline classification also requires completeness, with admission reason `classification-incomplete`. Withheld FTQ verdicts name `classification-unresolved` or `classification-unknown` when classification evidence can change the result. See [classification completeness](./mint-burn-flows.md#classification-completeness).

Mint/Burn v6.42 adds reviewed conditional range supply proof and retained range repair without changing this response shape. Accepted exact-range proof can resolve internal burns while retaining independent bridge/atomic/internal exclusions; missing proof or negative source-only residual leaves affected events unresolved. USYC requires a complete mint-free range, and proxy/delegate identities require implementation-era guards. Any window containing unresolved events or legacy unknown classification still publishes null net and withheld derived signals. Repaired recent windows can recover before longer windows; pruned hours require separately audited replay or must age out. Config/law changes withdraw scan coverage independently of expired raw/proof records. See [conditional range supply proof](./mint-burn-flows.md#conditional-range-supply-proof-v642).

## Chain Supply Availability

`GET /api/chains` reports missing core members for the supply generation in `supplyCoverage.missingAssetIds`. They count toward exclusions without assigning supply to a chain. Reuse ends when the earliest underlying supply, quote, reference, session or Safety evidence changes state. A non-cacheable 503 carries a `reason` distinguishing an absent cache (`missing-cache`), a failed read (`cache-read-failed`) and a malformed payload.

`GET /api/chains` readers must accept `null` for `globalTotalUsd`, `chainAttributedTotalUsd`, `unattributedTotalUsd`, `attributionDiscrepancyUsd`, `dominanceGeometryTotalUsd` and each chain's `dominanceShare`. Null means unavailable, not observed zero: global supply is null only when neither aggregate nor chain supply was observed, attribution is null without an observed chain current, residual/discrepancy/geometry are null unless both totals exist, and shares are null unless global supply is positive. Derived ratios and conservation claims require their observed totals. Published chain rows and optional `chainDetail` retain numeric observed totals. The shared PharosVille chains contract uses the same schema: external consumers must deploy null guards before a producer introduces null values.

## Supply Provenance

`GET /api/stablecoins` exposes optional per-asset supply provenance on `peggedAssets[]`. The owning schemas are in `shared/types/market.ts`; [Supply Snapshot](./supply-snapshot.md#supply-pipeline) owns admission and carry limits.

| Optional field | Type | Meaning |
|---|---|---|
| `chainPartition` | object | Banded on-chain shares attached to a CoinGecko-detail cap, with `basis: "onchain-share"`, `observedAt` (Unix seconds of the original complete on-chain read), `onchainUsd` (that read's units × admitted supply price), `ratio` (on-chain USD / CoinGecko total at admission), and `admission: "entered" \| "retained" \| "carried"`. CoinGecko aggregate buckets, source and clock are unchanged. Unreadable legs or deadline-skipped reads may carry shares onto the fresh cap within the shared restore ceiling; whole-row supply restoration also labels valid partition evidence `carried`. Original observation fields remain unchanged, so no fresh read is claimed. Only prior `entered`/`retained` admission grants retain hysteresis; a fresh read after `carried` must pass entry. Canonical/escrow residuals remain unattributed. |
| `nativeChainPartition` | object | Optional proof of a complete native census for `onchain-total-supply` or `onchain-circulating-supply`. Mutually exclusive with `chainPartition`. Its `basis` is `onchain-native`, `observedAt` equals `supplyObservedAt`, `onchainUsd` equals the aggregate, `ratio` is 1 and `chainRowsSha256` binds current amounts by chain label. Admission is `entered` on a fresh read or `carried` on whole-row restoration. Older readers can ignore this field. Neither field present means no split proof. |
| `supplyGapFill` | object | Bounded CoinGecko raise for one missing metadata chain identity. Carries `method: "coingecko-single-missing-chain"`, `admission: "entered" \| "retained"`, `missingChainId`, `canonicalSource: "defillama"`, `canonicalCurrentUsd`, `supplementalSource: "coingecko"`, `supplementalCurrentUsd`, `ratio`, `maxRatio`, and `observedAt`. Optional `carryForwardRuns` counts bounded no-decision carries. |
| `supplyGapFill.withheldHistoricalBuckets` | `("day" \| "week" \| "month")[]` | Non-empty when present; omitted when no historical bucket is withheld. Names the missing chain's historical buckets published as `null` because existing chain observations are incomplete or do not conserve the corresponding DefiLlama aggregate within `max($0.01, DL bucket × 1e-6)`, or because DefiLlama did not observe that aggregate bucket. Existing chain values are never scaled; an admitted aggregate bucket retains its CoinGecko series value, while an unobserved DefiLlama aggregate bucket stays unavailable. |
| `supplyGapFill.withheldHistoricalBucketReasons` | `Partial<Record<"day" \| "week" \| "month", "history-unobserved" \| "nonconserving">>` | Present exactly when `withheldHistoricalBuckets` is present; its keys equal those withheld buckets. `"history-unobserved"` means the DefiLlama aggregate bucket or any existing chain's bucket value is unobserved. `"nonconserving"` means all values were observed but the existing chains' sum differs from the DefiLlama aggregate beyond the conservation tolerance above. |
| `supplyObservedAtKind` | `"pinned-state"` | Present only with `supplyObservedAt`, on a reviewed `requireStateClock` plan's native packet whose every leg was dated at its own pinned chain state (EIP-1898 block hash with a closing header recheck, finalized Solana slot, or Stellar/XRPL/Aptos ledger close), never the run clock (Pricing v7.2). Restored packets keep it with their original clock. Detail and live summary admit a preferred state-clocked plan's supply only with it, except BUIDL, EURC, EURCV, BRLA and wM, whose pre-v7.2 reader was already pinned. Absent is not proof of a run clock on other assets. |
| `supplyChainGuard` | object | Chain-dropout evidence with `reason: "supply-chain-dropout"`, `status: "repaired" \| "quarantined" \| "unavailable" \| "chains-unavailable"`, optional `quarantinedSince` / `concurrentGainUsd`, optional `matchedComparisonWindows` (Pricing v6.90: the `day`/`week`/`month` windows whose prior buckets exclude the guard's unavailable chains, so those changes compare a matched perimeter), optional `partialCoverage: true` (a bounded minority-share quarantine, reviewed exclusion, or fill-default native remainder publishing without its unavailable chains; fill-default remainders use only native repairs and bound missing supply by both frozen baseline and current list share at 5%), and `chains[]`. Each chain includes `chainLabel`, optional `chainId`, nullable `listCurrentUsd`, `baselineUsd`, `baselineObservedAt`, `baselineSource: "state" \| "seed" \| "list-prev-day"` (`seed` is legacy-read-only, retained for pairs persisted before the 2026-11-09 seed lapse), and `resolution: "onchain-total-supply" \| "defillama-chain-history" \| "carried-baseline" \| "unavailable"`, with optional `repairedCurrentUsd` / `observedAt`. |
| `supplyChainGuard.chains[].reviewedExclusion` | object | Optional dated omitted-chain release: `reason: "reviewed-excluded"`, Unix-second `reviewedAt`, `expiresAt` and original per-chain `quarantinedSince`, plus `evidenceUrl`. The chain retains `resolution: "unavailable"` and null current; its baseline contributes neither carry nor the partial-coverage missing share. The observed provider remainder publishes until review expiry or provider restoration. See [Chain Dropout Guard](./supply-snapshot.md#chain-dropout-guard). |
| `supplyChainGuard.chains[].observedAtKind` | `"upstream" \| "local-read"` | Optional clock kind for chain repair evidence. Native issuer `onchain-total-supply` repairs use `"local-read"` with the sync-start run clock; DefiLlama chart repairs use `"upstream"` with the point date. Without quarantine, aggregate `supplyObservedAt` uses the oldest admitted repair clock — native local reads included — and, when the provider row names one, the incoming list clock; a repair without a usable clock leaves the aggregate clock missing, never borrowing another component's clock. Withheld repairs discard the repair clock/kind before any carried-baseline or unavailable outcome. An absent kind on older provenance is unknown, not proof of an upstream clock. |

The website-only `GET /api/stablecoin-live-summary/{stablecoinId}` projection and internal detail-snapshot inputs retain unavailable USD checkpoints as `{}` across `circulating`, `circulatingPrevDay`, `circulatingPrevWeek`, and `circulatingPrevMonth`. Numeric buckets are finite and nonnegative; explicit zero stays observed. Native `current`/`prevWeek`/`prevMonth` checkpoints are likewise finite and nonnegative or `null`. Its generic freshness headers name one verdict. An inherited verdict keeps its upstream reason, including `detail-history-fallback`. When the summary computes a non-fresh verdict, it reports `outside-freshness-budget`, `future-timestamp`, or `producer-timestamp-unavailable`. An inherited non-fresh verdict uses `unspecified-<status>` when no other reason applies. See [checkpoint admission](./supply-snapshot.md#supply-admission-and-nullable-helpers) for selection and malformed-history handling.

## Literal Event Search

`GET /api/events?q=...` matches a literal substring of the title, summary, or coin ID; `GET /api/blacklist?q=...` matches a literal address substring. Both trim and lowercase `q` before matching against SQLite-lowercased columns. Percent (`%`), underscore (`_`), and backslash are ordinary characters, not search wildcards. SQLite's existing ASCII case-folding behavior is retained; this is not Unicode case-insensitive search.

Tape accepts up to 200 characters and blacklist accepts up to 128 after trimming `q`. Longer searches return `400`. Neither search is truncated to work around D1's `LIKE` pattern ceiling.

Tape `type=freeze.*` and `class=freeze` select the literal dot-delimited prefix `freeze.` case-insensitively: they include `freeze.blacklisted`, not bare `freeze` or `freezeframe.blacklisted`. Underscores in admitted lowercase slug segments remain literal. Prefix matching does not impose a new length cap or use SQL pattern wildcards.

## Exact Event Lookup And Retractions

`GET /api/events?event=<id>` resolves one permalink independently of listing filters or pagination. Success keeps the normal events response with exactly one event, `nextCursor: null`, `total: 1` and `totalExact: true`; the ordinary listing mode is unchanged. The ID must contain 1–200 characters. Missing or invalid stored events return `404` with `{ "error": "Event not found", "reason": "event-not-found" }`.

Source-retracted freeze and large mint/burn claims are absent from lists, search and counts. Exact lookup returns `404`, `Cache-Control: no-store` and `{ "error": "Event not found", "reason": "freeze-claim-retracted" }` (or `"flow-claim-retracted"` for a large mint/burn claim), without an event body. There is no public tombstone representation.

### Compliance review clocks

For compliance lists and dossiers, `_meta.updatedAt` is the newest non-future MiCA or GENIUS assessment date among returned coins, at midnight UTC. Risk check uses the same rule across resolved IDs for its compliance dependency. This is a latest update, not the oldest review or a guarantee of coverage. An empty or undated scope reports an unknown clock with reason `missing-review-date`. The GENIUS regime has its own review date and does not refresh assessments. Inspect each profile’s `reviewedAt` for individual age. MiCA dates are optional. Risk check retains `compliance.reviewedAt` for GENIUS and adds optional `compliance.micaReviewedAt`.

## Hosted MCP Server (`POST /api/mcp`)

`POST https://api.pharos.watch/api/mcp` exposes a stateless Streamable HTTP Model Context Protocol (JSON-RPC 2.0) server with optional `X-API-Key` authentication (`GET /api/mcp` answers `405` with `Allow: POST`). Requests without an `X-API-Key` header are rate-limited per client network via `SAFETY_GRADES_RATE_LIMIT` (failing closed with `503` on binding failure and `429` over limit) and expose only the free `get_safety_grades` tool (matching `GET /api/safety-grades`, with optional `stablecoin` filtering). Passing a non-empty invalid `X-API-Key` returns HTTP `401` rather than falling back to anonymous mode. Any active API key (including `free_partner` and donor keys) unlocks six core tools, and `commercial` / `institutional` keys unlock all eight tools. Tool entitlements follow the backing REST endpoints (`shared/lib/api-endpoints/definitions.ts`): anonymous calls to keyed core tools fail before edge-cache reads with `isError: true`, `reason: "api_key_required"`, and `_meta.httpStatus: 401`; non-entitled calls to `get_risk_check` or `get_compliance` fail before edge-cache reads with `isError: true`, `reason: "plan_upgrade_required"`, and `_meta.httpStatus: 403` (non-billable against monthly quota), and unauthorized tools are omitted from `tools/list`. Bodies are bounded to `16 KiB` (`413` on overflow), JSON-RPC batch arrays are rejected with `-32600`, and all responses use `Cache-Control: no-store`. Supported `MCP-Protocol-Version` revisions are `2026-07-28`, `2025-11-25`, `2025-06-18`, and `2025-03-26` (missing header defaults to `2025-03-26`; unsupported values return HTTP `400`).

For REST-backed tool results, the first text block summarizes the response. The second contains the full `structuredContent` as JSON for text-only clients. Read `_transport` for HTTP metadata, including `dataFreshnessBudget` and `dataFreshnessReason` when supplied. Combining `get_compliance`’s `id` with any list filter returns a tool result with `isError: true`. Unexpected tool failures return `-32603`.

Supported methods: `initialize`, `notifications/initialized` (`202`), `ping`, `tools/list`, and `tools/call`. Eight read-only tools are exposed (`get_safety_grades`, `resolve_stablecoin`, `get_risk_check`, `get_compliance`, `get_safety_report_card`, `get_depeg_events`, `get_stress_signals`, `get_stablecoin_reserves`). Each tool's `inputSchema` is generated from the Zod argument schema that admits its calls, and `initialize` `instructions` plus per-tool access notes derive from the backing routes' `publicApiAccess` and `requiredKeyPlans`; `get_safety_report_card` mirrors the keyed `/api/report-cards/v9-detail` opt-ins (`freshness`, `payout`, `reserveAdmission`). Each tool call checks the Worker edge cache under its equivalent REST GET URL before lazily invoking the internal handler, preserving `_meta` and transport freshness headers (`X-Safety-Score-Status`, `X-Data-Updated-At`, `Warning`). Machine-readable MCP discovery metadata lives in root `server.json` (Official MCP Registry schema `2025-12-11`), `https://pharos.watch/.well-known/mcp/server-card.json`, and `https://pharos.watch/.well-known/ai-catalog.json`.

## Embeddable Safety Score Badge (`GET /api/badge/:id.svg`)

`GET https://api.pharos.watch/api/badge/{stablecoinId}.svg` (also `HEAD`) serves an anonymous embeddable SVG Safety Score badge for active tracked stablecoins (`404` for unknown or inactive IDs). Query parameters: `style=flat|card` (default `flat`) and `theme=dark|light` (default `dark`). `style=card` renders the Pharos lens card with the coin's inlined logo (fetched from its registered compact WebP/SVG asset on cache miss, falling back to a monogram disc) and UTC publication date; `style=flat` stays zero-fetch. Current fresh publications return `200 image/svg+xml; charset=utf-8` with `Cache-Control` bounded to the remaining Safety Score freshness runway (capped at `s-maxage=300, max-age=60`), `X-Safety-Score-Status: current`, and `X-Safety-Score-Generation`. Active `tokenized-fund` assets are never given a letter grade: they return `200 image/svg+xml; charset=utf-8` with a neutral `Not graded` / `Tokenized fund` SVG, `X-Badge-Reason: tokenized-fund-not-graded`, and `Cache-Control: public, s-maxage=3600, max-age=300` (including when the publication is unavailable). Other unrated coins render explicit `NR`; `held`, `stale`, `pipeline-gap`, read-error, or rate-limited responses return `200 image/svg+xml; charset=utf-8` with `Cache-Control: no-store`, `X-Badge-Reason`, and a neutral `Unavailable` badge instead of stale grades or broken images.

## Public Endpoints

On `https://api.pharos.watch`, these routes require `X-API-Key` unless marked `Authentication: exempt`. [OpenAPI schemas](https://pharos.watch/openapi.json) describe bodies; `shared/lib/api-endpoints/definitions.ts` owns auth/cache flags.

`GET /api/stablecoin/{stablecoinId}` supply-history/stablecoins-cache fallbacks publish `_meta`: newest served token source time, response assessment time, 72-hour history budgets and stale floor `detail-history-fallback`. They emit `Warning: 110`, `Cache-Control: no-store`, and neither enqueue detail-cache publication nor renew old rows. Invalid/missing history clocks stay null/unknown with the timestamp-admission reason. Stale external history without fresher D1 rescue uses this same contract. The site-only live-summary projection forwards that machine reason in `X-Data-Freshness-Reason`; the stale floor means "not a live detail snapshot", so readers age the served row against the published 72-hour budget instead of reading every fallback as past it.

DefiLlama detail history is admitted only with a required `tokens` array, valid observation dates within the shared 60-second future-skew allowance, and at least one finite nonnegative observed supply bucket per checkpoint. Either USD or native observations suffice; both are not required. Malformed/missing history tries admitted D1 supply history and retained detail cache before returning an unavailable error. Empty or obsolete upstream history also uses the shared fallback path; it never becomes a newly fresh detail-cache publication. Legitimate provider passthrough fields survive admitted responses.

`tokensSource` names the series in `tokens[]`:

| Value | Rows |
| --- | --- |
| `defillama` | DefiLlama stablecoin history |
| `defillama-protocol-tvl` | DefiLlama protocol TVL, for dedicated single-token gold protocols. XAUT rows with `nativeSupplySource` carry a Pharos native checkpoint beside the TVL |
| `coingecko-market-cap` | CoinGecko market cap divided by its price for native units |
| `supply-history` | Daily supply accepted by Pharos |
| `stablecoins-cache` | Day, week and month checkpoints from the current list |

A provider series can count another quantity than `currentCirculatingUSD` in the same response. On 2026-12-23 JPYC's CoinGecko history ended at $80.3M, including issuer-held tokens, beside a $14.3M headline. Do not compute a change between the two. `GET /api/supply-history` serves the supply Pharos accepted each day, with each row's source in `supplyProvenance`. The field is absent when `tokens[]` is empty and on responses cached before Pricing v7.67.

For all peg currencies, including USD, native `circulating` aliases normalize to `totalCirculating`, while observed `totalCirculatingUSD` and native buckets remain independent. Missing unit representations stay unavailable: today's detail price and nominal peg parity never revalue historical observations or fill their gaps. Canonical current-list supply enrichment is unchanged.

`GET /api/mint-burn-flows` aggregate/per-coin `_meta` preserves the confirmed-output lookup verdict through cached fallbacks. Missing/failed lookup cannot substitute attempt/event-hour clocks for `sync.lastSuccessfulSyncAt`; unavailable metadata and headers retain their machine-readable reason.

Since Mint/Burn v6.40, a chain-based `gaugeWeightUsd` requires observed supply for every admitted tracked chain: an absent chain entry and explicit null both make the whole weight unavailable, while explicit zero counts. Such coins leave the gauge and tracked market-cap denominator and count in `gauge.mcapUnavailableCoins`. The existing observed global-supply fallback applies only to full configured publication scope with no tracked-chain entries; it cannot patch a partially observed chain breakdown. Aggregate `coins[]` also expose optional `windowStartSupplyUsd` (`{ window24h, window7d, window30d, window90d }`): observed tracked-chain circulating supply (USD) at the start of each flow window across the same admitted chains, with no global all-chain fallback. Any admitted chain missing its `circulatingPrev{Day,Week,Month}` entry yields `null` for that window (explicit zero remains `0`), and `window90d` is `null` because no 90-day per-chain supply series is stored.

Aggregate FTQ also publishes `gauge.classificationReason` and independent `_meta.dependencies.flightToQuality` Safety Score evidence (`generationId`, original `updatedAt`, `ageSeconds`, `status`, `reason`, `freshBudgetSec`). Unavailable classification yields `flightToQuality: null` / `flightIntensity: null`, never inactive/zero. A withheld verdict names its cause in `gauge.flightToQualityReason` (`valuation-incomplete`, `flow-window-unavailable`, `cohort-member-unpublished`) and lists the classified coins excluded because their whole flow is pending mint/burn admission in `gauge.flightToQualityExcludedIds`; both fields are absent on payloads produced before they existed. Fresh, cached and fallback paths re-admit the canonical index and expose the same advisory without renewing the flow clock; per-coin responses have no market-wide FTQ dependency. See [FTQ classification](./process/mint-burn-flows-appendix.md#registry-ownership) for the separate consumer budget and recovery semantics.

`GET /api/stablecoin-summary/{stablecoinId}` returns nullable USD values in `supplyUsd.current`, `prevDay`, `prevWeek`, `prevMonth`, `change1d`, `change7d` and `change30d`. Absent, empty or wholly invalid current peg buckets yield null `current` and `currentUnavailableReason: "supply-buckets-missing"`. Observed supply, including `0`, clears that reason to null. Each historical value uses its dated `circulatingUsd` when available. An omitted baseline map or window uses its legacy USD bucket. An explicit empty map or null window leaves the comparison unavailable. If both are missing, the historical value and change are null. Changes require both current and historical values. `supplyByPegUsd` contains the finite buckets and can be empty. One malformed sibling row is filtered independently. An asset absent from the admitted publication returns `404`.

The summary's `priceObservedAt` gives the source quote time. An explicit null survives, and only a legacy row with the field absent can use `priceUpdatedAt` as the observation time. For a dated quote `X-Data-Age` measures the older of quote time and publication time. When the quote time is unknown the header reports publication age and the quote clock remains null.

`GET /api/dex-liquidity` and history publish nullable `totalVolume24hUsd`, `totalVolume7dUsd`, history `volume24h`, pool `volumeUsd1d` and `scoreComponents.volumeActivity`. [Measured volume availability (v6.9)](./dex-liquidity.md#measured-volume-availability) owns 72h admission, complete-only totals, availability-record fields, measured zero, global/legacy rows and the 50% activity/score coverage gate. Each `/api/dex-liquidity` row also carries optional `liquidityScoreUnavailableReason`: `null` when rated, otherwise the machine code of whoever nulled the score — `activity-coverage-below-floor`, `activity-missing`, `activity-stale`, `activity-completeness-unknown`, `no-retained-pools`, or `invalid-coverage-evidence` (publisher quarantine). Rows scored before the field existed publish `null`; consumers must not infer a cause. See [DEX Liquidity Score](./dex-liquidity.md#dex-liquidity-score).
`GET /api/dex-liquidity` also publishes `balanceMeasuredTvlUsd` and `organicMeasuredTvlUsd` as `number | null`. Null is unavailable measurement weight, including legacy rows, not measured zero; numeric `0` remains valid. Consumers must require both a ratio/fraction and its independently observed weight before weighted aggregation, and must not render missing coverage as 0%.
`GET /api/dex-liquidity` pools may carry optional `extra.permanentLiquidity` `{ lpShare, chain, lpToken, holder, proof, verifiedAtBlock }`: a reviewed LP lock on that exact pool, where `lpShare` (0 to 1) is the part of the LP supply that can never be withdrawn. Absent means not assessed, never zero. `proof` is an open string (`no-call-bytecode`, `burn-address` today). [Permanent liquidity](./dex-liquidity.md#permanent-liquidity) owns the proof classes, sizing and fail-closed rules. The row-level `lockedLiquidityPct` is CoinGecko's unverified figure, unrelated to this field.
DEX [price publication](./dex-liquidity.md#dex-price-cross-validation). Malformed coverage is quarantined per asset/point, retaining independent measurements. Price admission, nullable fields and the separate 24h clock do not alter liquidity `X-Data-Age`.
`GET /api/mint-burn-flows` valuation-gated nullable fields: aggregate `coins[]`: `netFlow24hUsd`, `netFlow7dUsd`, `netFlow30dUsd`, `netFlow90dUsd`, `netFlowDirection24h`; `chains[].netFlow24hUsd`, `hourly[].netFlowUsd`, `gauge.flightToQuality`, `gauge.flightIntensity`; per-coin `netFlowUsd`, `chains[].netFlowUsd`. [Valuation completeness (v6.23)](./mint-burn-flows.md#valuation-completeness) owns gates, exact/partial/legacy semantics and gauge reweighting. `valuation` shapes: coin `{ window24h, baseline, netFlow7d, netFlow30d, netFlow90d, netFlow7dBound?, netFlow30dBound?, netFlow90dBound? }` (v6.25 bounds: `{ kind: "lower" | "upper", valueUsd }` or `null`; a proven one-sided bound on a withheld net); aggregate chain/hourly completeness labels; per-coin totals/chains `{ completeness, mintCompleteness, burnCompleteness, unpricedMintEventCount, unpricedBurnEventCount }`. Absent records are `unknown`, never complete.
`GET /api/stablecoin-charts` retains invalid/omitted buckets as null, explicit zero as zero, and tags each point with `aggregateUniverse` (`"legacy-provider-all-stablecoins-v1" | "core-stablecoins-v1" | "core-stablecoins-v2"`; pre-tagging cached points default to `"legacy-provider-all-stablecoins-v1"`); see [chart publication](./supply-snapshot.md#supply-pipeline). `GET /api/stability-index` carries optional `current.aggregateUniverse` (`"core-stablecoins-v1" | "core-stablecoins-v2"`), and `GET /api/digest-snapshot` carries optional `inputData.aggregateUniverse` / `prevInputData.aggregateUniverse` (`"core-stablecoins-v1" | "core-stablecoins-v2"`) where `comparison.supplyComparable` requires equal non-null universes alongside matching `memberFingerprint` so pre-cutover and post-cutover Policy 2.0 aggregates are never diffed as outflows.

`GET /api/supply-history?stablecoin=<id>&range=all` returns every retained daily row for one admitted coin in chronological order, with no sliding day cutoff. It uses the same inclusive completed-snapshot fence and producer freshness headers as bounded history, preserving nullable observations and observed zero. Omit `days` in this mode: supplying both is rejected. Missing `range` keeps the existing `days` contract (default 365, bounds 1–5000); empty or non-`all` range values return `400`. The website's `1Y` requests `days=365`, while `All` uses a distinct `range=all` query/cache identity. Every row also carries `supplyProvenance` (Pricing v6.59, migration 0287): the daily writer's validated `{ supplySource, supplyObservedAt, supplyChainGuard }`, or `null` when coverage was not recorded (legacy, prior-Worker or backfill rows, malformed metadata). Null is unknown coverage, never complete; a guard with `partialCoverage` marks a numeric remainder that excludes its unavailable chains. `chains-unavailable` without it is a gap below the guard's 2% materiality bound: the gap removes nothing from the published amount (the provider aggregate plus any admitted repair), and only changes measured across the row are withheld (Pricing v6.78). A stored row stays partial even when the live row compared a matched perimeter (Pricing v6.90).

<!-- GENERATED-START: public-endpoints -->
<!-- Generated by scripts/maintenance/generate-api-reference.ts from public/openapi.json and shared/lib/api-endpoints/definitions.ts. -->
<!-- Endpoint narratives are authored in scripts/lib/public-api-artifact-catalog.ts and emitted through OpenAPI. Supplemental notes and source-backed examples live in the generator. Do not edit this block by hand. -->

### Public Endpoints Quick Reference

Generated from `public/openapi.json` (`Pharos API` v2026-11). REST catalogue operations: **46**.

| Method | Path | Summary | Tags | Auth | Parameters | Status codes |
| ------ | ---- | ------- | ---- | ---- | ---------- | ------------ |
| GET | `/api/events` | Tape events | Risk | `X-API-Key` required | `event` (query, optional, string); `type` (query, optional, string); `class` (query, optional, string); `coin` (query, optional, string); `pegCurrency` (query, optional, string); `chain` (query, optional, string); `q` (query, optional, string); `severityFloor` (query, optional, string); `since` (query, optional, integer); `until` (query, optional, integer); `cursor` (query, optional, string); `limit` (query, optional, integer); `includeTotal` (query, optional, boolean); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/stablecoins` | List stablecoins | Stablecoins | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/stablecoin/{stablecoinId}` | Stablecoin detail | Stablecoins | `X-API-Key` required | `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/stablecoin-summary/{stablecoinId}` | Stablecoin summary | Stablecoins | `X-API-Key` required | `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/non-usd-share` | Non-USD share | Market Structure, History | `X-API-Key` required | `days` (query, optional, integer); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/chains` | Chains | Chains | `X-API-Key` required | `chain` (query, optional, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/stablecoin-reserves/{stablecoinId}` | Stablecoin reserves | Stablecoins, Reserves | `X-API-Key` required | `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/stablecoin-charts` | Stablecoin charts | Stablecoins, History | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/blacklist` | Blacklist events | Blacklist | `X-API-Key` required | `stablecoin` (query, optional, string); `chain` (query, optional, string); `chainId` (query, optional, string); `eventType` (query, optional, string); `q` (query, optional, string); `sortBy` (query, optional, string); `sortDirection` (query, optional, string); `limit` (query, optional, integer); `offset` (query, optional, integer); `cursor` (query, optional, string); `includeTotal` (query, optional, boolean); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/blacklist-summary` | Blacklist summary | Blacklist | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/depeg-events` | Depeg incidents | Peg Monitoring | `X-API-Key` required | `stablecoin` (query, optional, string); `limit` (query, optional, integer); `offset` (query, optional, integer); `cursor` (query, optional, string); `active` (query, optional, boolean); `includeTotal` (query, optional, boolean); `ledgerGeneration` (query, optional, string); `includePending` (query, optional, boolean); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 409, 429, 503 |
| GET | `/api/depeg-resolver` | Depeg Duration Resolver | Risk, Peg Monitoring | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/depeg-resolver-review` | Depeg Duration Resolver Reviewer | Risk, Peg Monitoring | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/peg-summary` | Peg summary | Peg Monitoring | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/usds-status` | USDS freeze status | Risk | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/dex-liquidity` | DEX liquidity | Liquidity | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/dex-liquidity-history` | DEX liquidity history | Liquidity, History | `X-API-Key` required | `stablecoin` (query, required, string); `days` (query, optional, integer); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/supply-history` | Supply history | History | `X-API-Key` required | `stablecoin` (query, required, string); `days` (query, optional, integer); `range` (query, optional, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/daily-digest` | Daily digest | Digest | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/digest-archive` | Digest archive | Digest | `X-API-Key` required | `history` (query, optional, string); `cursor` (query, optional, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 409, 429, 503 |
| GET | `/api/digest-snapshot` | Digest snapshot | Digest | `X-API-Key` required | `date` (query, required, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/snapshots/index` | Public snapshot index | Digest | `X-API-Key` required | `limit` (query, optional, integer); `cursor` (query, optional, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/snapshots/{date}.json` | Public snapshot for a single day | Digest, History | `X-API-Key` required | `date` (path, required, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/snapshot/{date}/stablecoin/{stablecoinId}` | Public snapshot projection for a single coin | Digest, Stablecoins, History | `X-API-Key` required | `date` (path, required, string); `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/health` | Health check | Health | exempt | `If-None-Match` (header, optional, string) | 200, 304, 400, 503 |
| GET | `/api/public-status-history` | Public status history | Status | `X-API-Key` required | `limit` (query, optional, integer); `window` (query, optional, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/telegram-pulse` | Telegram pulse | Status | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/stability-index` | Pharos Stability Index | Risk | `X-API-Key` required | `detail` (query, optional, boolean); `days` (query, optional, integer); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/report-cards/v9` | Safety Score V9 report cards | Risk | `X-API-Key` required | `freshness` (query, optional, string); `reserveAdmission` (query, optional, string) | 200, 400, 401, 429, 503 |
| GET | `/api/report-cards/v9-detail` | Safety Score V9 report card detail | Risk | `X-API-Key` required | `stablecoin` (query, required, string); `freshness` (query, optional, string); `payout` (query, optional, string); `reserveAdmission` (query, optional, string) | 200, 400, 401, 429, 503 |
| GET | `/api/safety-grades` | Safety Score grades (no key) | Risk | exempt | `If-None-Match` (header, optional, string) | 200, 304, 400, 429, 503 |
| GET | `/api/dependency-graph/v1` | Dependency graph (no key) | Risk | exempt | `If-None-Match` (header, optional, string) | 200, 304, 400, 429, 503 |
| GET | `/api/dependency-scenarios/v1` | Modeled dependency scenarios (no key) | Risk | exempt | — | 200, 400, 429, 503 |
| GET | `/api/redemption-backstops` | Redemption backstops | Risk, Reserves | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/safety-score-history` | Safety score history | Risk, History | `X-API-Key` required | `stablecoin` (query, required, string); `days` (query, optional, integer); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/safety-score-history-v2` | Safety score history (identity-aware) | Risk, History | `X-API-Key` required | `stablecoin` (query, required, string); `days` (query, optional, integer); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/yield-rankings` | Yield rankings | Yield | `X-API-Key` required | `projection` (query, optional, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/yield-adapter-manifest` | Yield adapter manifest | Yield | `X-API-Key` required | `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/yield-history` | Yield history | Yield, History | `X-API-Key` required | `stablecoin` (query, required, string); `days` (query, optional, integer); `mode` (query, optional, string); `sourceKey` (query, optional, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 429, 503 |
| GET | `/api/mint-burn-flows` | Mint and burn flows | Flows | `X-API-Key` required | `stablecoin` (query, optional, string); `hours` (query, optional, integer); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/mint-burn-events` | Mint and burn events | Flows | `X-API-Key` required | `stablecoin` (query, required, string); `direction` (query, optional, string); `chain` (query, optional, string); `burnType` (query, optional, string); `scope` (query, optional, string); `minAmount` (query, optional, number); `limit` (query, optional, integer); `offset` (query, optional, integer); `cursor` (query, optional, string); `includeTotal` (query, optional, boolean); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/stress-signals` | Stress signals | Risk, Peg Monitoring | `X-API-Key` required | `stablecoin` (query, optional, string); `days` (query, optional, integer); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/risk-check` | Unified risk check | Risk | `X-API-Key` required | `ids` (query, optional, string); `contracts` (query, optional, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 403, 404, 429, 503 |
| GET | `/api/resolve` | Resolve contract address or ID | Stablecoins | `X-API-Key` required | `chain` (query, optional, string); `address` (query, optional, string); `id` (query, optional, string); `geckoId` (query, optional, string); `contracts` (query, optional, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 404, 429, 503 |
| GET | `/api/compliance` | Compliance registry (MiCA & GENIUS) | Compliance | `X-API-Key` required | `regime` (query, optional, string); `micaStatus` (query, optional, string); `geniusStatus` (query, optional, string); `tokenType` (query, optional, string); `peg` (query, optional, string); `includePreLaunch` (query, optional, boolean); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 403, 429, 503 |
| GET | `/api/compliance/{stablecoinId}` | Compliance profile for one stablecoin | Compliance | `X-API-Key` required | `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string) | 200, 304, 400, 401, 403, 404, 429, 503 |

### `GET /api/events`

Materialized chronological feed of typed events (depeg, freeze, score) backed by the tape_events table. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1events/get).

- **Operation ID:** `events`
- **Path:** `/api/events`
- **Parameters:** `event` (query, optional, string); `type` (query, optional, string); `class` (query, optional, string); `coin` (query, optional, string); `pegCurrency` (query, optional, string); `chain` (query, optional, string); `q` (query, optional, string); `severityFloor` (query, optional, string); `since` (query, optional, integer); `until` (query, optional, integer); `cursor` (query, optional, string); `limit` (query, optional, integer); `includeTotal` (query, optional, boolean); `If-None-Match` (header, optional, string)
- **Success response schema:** [`TapeEventsResponse`](https://pharos.watch/openapi.json#/components/schemas/TapeEventsResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/stablecoins`

Current stablecoin list with supply, price, same-observation current peg deviation/trust, chain distribution, FX context, and freshness headers. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1stablecoins/get).

- **Operation ID:** `stablecoins`
- **Path:** `/api/stablecoins`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`StablecoinListResponse`](https://pharos.watch/openapi.json#/components/schemas/StablecoinListResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Compatibility response fields**

| Field | Type | Description |
| ----- | ---- | ----------- |
| `geckoId` | `string \| null` | CoinGecko ID (normalized output key; upstream DefiLlama uses `gecko_id`) |
| `listingClass` | `ListingClass \| null` | Listing Policy 2.0 classification (`core-stablecoin`, `stablecoin-variant`, `tokenized-fund`, `review-hold`, or `excluded`); `null` for untracked DefiLlama rows. Stamped at `sync-stablecoins` write time (`<= 15 min` propagation after a reclassification deploy), with read-time backfill during cache rollover |
| `currentPeg` | `object` (optional) | Same-row `currentDeviationBps`, `pegReference`, `pegReferenceUnavailable`, `currentPriceUnavailable`, `primaryTrust` and nullable `dexPriceCheck` with optional exclusive Unix-second `dexPriceCheckExpiresAt`; expired/unclocked DEX checks are unavailable while price/deviation remain; agreement/provenance/observation identity use the row's existing price source, confidence, clocks, `consensusSources` and `agreeSources`, without joining peg-summary |
| `currentPeg.currentDeviationBps` | `number \| null` | Null for unavailable admitted price/reference, NAV tokens or nominal par; null never means zero or fallback. An absent `currentPeg` on legacy/cached rows falls back to existing peg-summary behavior, allowing Worker/Pages deployment in either order |

### `GET /api/stablecoin/:id`

Full current/historical per-coin analytics dossier for a canonical Pharos stablecoin ID. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1stablecoin~1{stablecoinId}/get).

- **Operation ID:** `stablecoinStablecoinId`
- **Path:** `/api/stablecoin/{stablecoinId}`
- **Parameters:** `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`StablecoinDetailResponse`](https://pharos.watch/openapi.json#/components/schemas/StablecoinDetailResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/stablecoin-summary/:id`

Lightweight per-coin price and aggregate supply snapshot. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1stablecoin-summary~1{stablecoinId}/get).

- **Operation ID:** `stablecoinSummaryStablecoinId`
- **Path:** `/api/stablecoin-summary/{stablecoinId}`
- **Parameters:** `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`StablecoinSummaryResponse`](https://pharos.watch/openapi.json#/components/schemas/StablecoinSummaryResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/non-usd-share`

Current and historical market share of tracked non-USD peg groups for market-structure views. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1non-usd-share/get).

- **Operation ID:** `nonUsdShare`
- **Path:** `/api/non-usd-share`
- **Parameters:** `days` (query, optional, integer); `If-None-Match` (header, optional, string)
- **Success response schema:** [`NonUsdShareResponse`](https://pharos.watch/openapi.json#/components/schemas/NonUsdShareResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/chains`

Chain-level stablecoin aggregates with Chain Health Scores; pass `chain` for full per-chain coin detail rows. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1chains/get).

- **Operation ID:** `chains`
- **Path:** `/api/chains`
- **Parameters:** `chain` (query, optional, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`ChainsResponse`](https://pharos.watch/openapi.json#/components/schemas/ChainsResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Source-backed chain methodology example**

```json
{
  "healthMethodologyVersion": "1.92"
}
```

### `GET /api/stablecoin-reserves/:id`

Live or fallback reserve composition and reviewed provenance for live-reserve-enabled assets. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1stablecoin-reserves~1{stablecoinId}/get).

- **Operation ID:** `stablecoinReservesStablecoinId`
- **Path:** `/api/stablecoin-reserves/{stablecoinId}`
- **Parameters:** `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`StablecoinReservesResponse`](https://pharos.watch/openapi.json#/components/schemas/StablecoinReservesResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/stablecoin-charts`

Historical total supply chart data with per-point `aggregateUniverse` (`legacy-provider-all-stablecoins-v1`, `core-stablecoins-v1`, or `core-stablecoins-v2`). [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1stablecoin-charts/get).

- **Operation ID:** `stablecoinCharts`
- **Path:** `/api/stablecoin-charts`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`StablecoinChartResponse`](https://pharos.watch/openapi.json#/components/schemas/StablecoinChartResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/blacklist`

Normalized issuer freeze, unfreeze, blacklist, and destruction events with optional uppercase symbol, chain display-name or chain ID, event type, search, sort, exact-count, and pagination filters. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1blacklist/get).

- **Operation ID:** `blacklist`
- **Path:** `/api/blacklist`
- **Parameters:** `stablecoin` (query, optional, string); `chain` (query, optional, string); `chainId` (query, optional, string); `eventType` (query, optional, string); `q` (query, optional, string); `sortBy` (query, optional, string); `sortDirection` (query, optional, string); `limit` (query, optional, integer); `offset` (query, optional, integer); `cursor` (query, optional, string); `includeTotal` (query, optional, boolean); `If-None-Match` (header, optional, string)
- **Success response schema:** [`BlacklistResponse`](https://pharos.watch/openapi.json#/components/schemas/BlacklistResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Current methodology example**

```json
{
  "currentVersion": "4.7",
  "currentVersionLabel": "v4.7"
}
```

### `GET /api/blacklist-summary`

Blacklist summary statistics, chart data, chain options, manifest-derived coverage metadata, and freeze-ledger data-quality context. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1blacklist-summary/get).

- **Operation ID:** `blacklistSummary`
- **Path:** `/api/blacklist-summary`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`BlacklistSummaryResponse`](https://pharos.watch/openapi.json#/components/schemas/BlacklistSummaryResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/depeg-events`

Historical and active depeg incidents with constituent threshold-crossing counts, filterable by asset, state, and review verdict. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1depeg-events/get).

- **Operation ID:** `depegEvents`
- **Path:** `/api/depeg-events`
- **Parameters:** `stablecoin` (query, optional, string); `limit` (query, optional, integer); `offset` (query, optional, integer); `cursor` (query, optional, string); `active` (query, optional, boolean); `includeTotal` (query, optional, boolean); `ledgerGeneration` (query, optional, string); `includePending` (query, optional, boolean); `If-None-Match` (header, optional, string)
- **Success response schema:** [`DepegEventsResponse`](https://pharos.watch/openapi.json#/components/schemas/DepegEventsResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Current methodology example**

```json
{
  "currentVersion": "6.62"
}
```

### `GET /api/depeg-resolver`

Per active confirmed depeg: a mechanistic resolution outlook (terminal vs recoverable) and a stratified empirical duration estimate with per-horizon resolution likelihood. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1depeg-resolver/get).

- **Operation ID:** `depegResolver`
- **Path:** `/api/depeg-resolver`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`DdrResponse`](https://pharos.watch/openapi.json#/components/schemas/DdrResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/depeg-resolver-review`

Review of stored DDR predictions against later depeg-event outcomes, including recovery-likelihood accuracy and observed-minus-predicted recovery duration error. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1depeg-resolver-review/get).

- **Operation ID:** `depegResolverReview`
- **Path:** `/api/depeg-resolver-review`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`DdrrResponse`](https://pharos.watch/openapi.json#/components/schemas/DdrrResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/peg-summary`

Per-coin peg scores, reference evidence, coverage-aware recent metrics, and aggregate peg-monitoring summary. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1peg-summary/get).

- **Operation ID:** `pegSummary`
- **Path:** `/api/peg-summary`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`PegSummaryResponse`](https://pharos.watch/openapi.json#/components/schemas/PegSummaryResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Current methodology example**

```json
{
  "currentVersion": "6.62"
}
```

### `GET /api/usds-status`

Sky/USDS protocol status, including whether the freeze module is currently active. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1usds-status/get).

- **Operation ID:** `usdsStatus`
- **Path:** `/api/usds-status`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`UsdsStatusResponse`](https://pharos.watch/openapi.json#/components/schemas/UsdsStatusResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/dex-liquidity`

DEX liquidity scores, top pools, chain/protocol breakdowns, and quality metadata. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1dex-liquidity/get).

- **Operation ID:** `dexLiquidity`
- **Path:** `/api/dex-liquidity`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`DexLiquidityResponse`](https://pharos.watch/openapi.json#/components/schemas/DexLiquidityResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/dex-liquidity-history`

Bounded historical liquidity-score data for a stablecoin. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1dex-liquidity-history/get).

- **Operation ID:** `dexLiquidityHistory`
- **Path:** `/api/dex-liquidity-history`
- **Parameters:** `stablecoin` (query, required, string); `days` (query, optional, integer); `If-None-Match` (header, optional, string)
- **Success response schema:** [`DexLiquidityHistoryResponse`](https://pharos.watch/openapi.json#/components/schemas/DexLiquidityHistoryResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/supply-history`

Historical supply series for a stablecoin. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1supply-history/get).

- **Operation ID:** `supplyHistory`
- **Path:** `/api/supply-history`
- **Parameters:** `stablecoin` (query, required, string); `days` (query, optional, integer); `range` (query, optional, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`SupplyHistoryResponse`](https://pharos.watch/openapi.json#/components/schemas/SupplyHistoryResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/daily-digest`

Latest AI-generated stablecoin market digest. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1daily-digest/get).

- **Operation ID:** `dailyDigest`
- **Path:** `/api/daily-digest`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`DailyDigestResponse`](https://pharos.watch/openapi.json#/components/schemas/DailyDigestResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/digest-archive`

Daily and weekly digest archive. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1digest-archive/get).

- **Operation ID:** `digestArchive`
- **Path:** `/api/digest-archive`
- **Parameters:** `history` (query, optional, string); `cursor` (query, optional, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`DigestArchiveResponse`](https://pharos.watch/openapi.json#/components/schemas/DigestArchiveResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/digest-snapshot`

Build-time digest context snapshot for a specific digest date, carrying optional `inputData.aggregateUniverse` and `prevInputData.aggregateUniverse` (`core-stablecoins-v1` or `core-stablecoins-v2`; equal universes are required for `comparison.supplyComparable`). [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1digest-snapshot/get).

- **Operation ID:** `digestSnapshot`
- **Path:** `/api/digest-snapshot`
- **Parameters:** `date` (query, required, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`DigestSnapshotResponse`](https://pharos.watch/openapi.json#/components/schemas/DigestSnapshotResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/snapshots/index`

Listing of available daily public snapshots with content hashes and methodology versions, newest first. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1snapshots~1index/get).

- **Operation ID:** `snapshotsIndex`
- **Path:** `/api/snapshots/index`
- **Parameters:** `limit` (query, optional, integer); `cursor` (query, optional, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`SnapshotsIndexResponse`](https://pharos.watch/openapi.json#/components/schemas/SnapshotsIndexResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/snapshots/:date.json`

Full per-day public dataset snapshot (camelCase). [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1snapshots~1{date}.json/get).

- **Operation ID:** `snapshotsDateJson`
- **Path:** `/api/snapshots/{date}.json`
- **Parameters:** `date` (path, required, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`JsonValue`](https://pharos.watch/openapi.json#/components/schemas/JsonValue)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/snapshot/:date/stablecoin/:id`

Per-coin slice of a daily snapshot (camelCase). [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1snapshot~1{date}~1stablecoin~1{stablecoinId}/get).

- **Operation ID:** `snapshotDateStablecoinStablecoinId`
- **Path:** `/api/snapshot/{date}/stablecoin/{stablecoinId}`
- **Parameters:** `date` (path, required, string); `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`SnapshotCoinResponse`](https://pharos.watch/openapi.json#/components/schemas/SnapshotCoinResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/health`

No-key availability canary for the public API host; it is not the operator status dashboard. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1health/get).

- **Operation ID:** `health`
- **Path:** `/api/health`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`HealthResponse`](https://pharos.watch/openapi.json#/components/schemas/HealthResponse)
- **Policy:** authentication exempt; shared endpoint caching allowed (`cacheBypass: false`).

**Held components.** On a partial read, `held.sections` lists unreadable evidence and `since` marks the first held evaluation. `confirmedAt` is the last complete read, or `null`; `expired` means it is unknown or over 1,800 seconds old. Readable evidence can still prove worsening. A failed read preserves the published colour, or supplies it on first publication, and floors the compatibility `status`. A complete read omits `held` even if a write delays state confirmation. If the served evaluation is over 1,200 seconds old (self-check cadence plus timeout), every component carries `held` with `sections: ["database"]`.

The 30-day notice (2026-12-22 to 2027-01-22) deprecates `latestEventTs`, `latestHourlyTs`, `freshnessAgeSec`, `majorStaleCount` and `staleMajorSymbols` under `mintBurn` in favor of `mintBurn.sync` and `mintBurn.totalEvents`.

**Source-backed health freshness example**

```json
{
  "caches": {
    "stablecoins": {
      "maxAge": 600,
      "endpointMaxAge": 600,
      "producerIntervalSec": 900
    },
    "stablecoin-charts": {
      "maxAge": 3600,
      "endpointMaxAge": 3600,
      "producerIntervalSec": 3600
    },
    "usds-status": {
      "maxAge": 86400,
      "endpointMaxAge": 86400,
      "producerIntervalSec": 86400
    },
    "fx-rates": {
      "maxAge": 1800,
      "endpointMaxAge": 1800,
      "producerIntervalSec": 1800
    },
    "dex-liquidity": {
      "maxAge": 43200,
      "endpointMaxAge": 14400,
      "producerIntervalSec": 3600
    },
    "yield-data": {
      "maxAge": 7200,
      "endpointMaxAge": 7200,
      "producerIntervalSec": 7200
    },
    "dews": {
      "maxAge": 3600,
      "endpointMaxAge": 3600,
      "producerIntervalSec": 1800
    }
  }
}
```

### `GET /api/public-status-history`

Bounded, public-safe status timeline for the Pharos system. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1public-status-history/get).

- **Operation ID:** `publicStatusHistory`
- **Path:** `/api/public-status-history`
- **Parameters:** `limit` (query, optional, integer); `window` (query, optional, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`PublicStatusHistoryResponse`](https://pharos.watch/openapi.json#/components/schemas/PublicStatusHistoryResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/telegram-pulse`

Lightweight public Telegram adoption and delivery-health aggregates. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1telegram-pulse/get).

- **Operation ID:** `telegramPulse`
- **Path:** `/api/telegram-pulse`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`TelegramPulseResponse`](https://pharos.watch/openapi.json#/components/schemas/TelegramPulseResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/stability-index`

PSI and history, with optional `current.aggregateUniverse` (`core-stablecoins-v1` or `core-stablecoins-v2`). [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1stability-index/get).

- **Operation ID:** `stabilityIndex`
- **Path:** `/api/stability-index`
- **Parameters:** `detail` (query, optional, boolean); `days` (query, optional, integer); `If-None-Match` (header, optional, string)
- **Success response schema:** [`StabilityIndexResponse`](https://pharos.watch/openapi.json#/components/schemas/StabilityIndexResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Current methodology example**

```json
{
  "currentVersion": "3.72",
  "methodologyVersion": "3.72"
}
```

### `GET /api/og/*`

Image routes omitted from OpenAPI. Active stablecoin dossiers use a current dated scorecard with a destination-specific evergreen fallback. Other canonical previews use the generated evergreen map.

The retired numerical families (`stablecoin/:id`, `chain/:id`, `page/:slug`, `depeg`, `safety-scores` and `stability-index`, with or without the `v2/` prefix) answer `301` to the absolute evergreen image of their former destination from a table frozen at retirement; an unknown id redirects to the home image ([OG Images](./og-images.md#8-dynamic-worker-cards-apiog)).

`/api/og/v2/scorecard/:id` returns an admitted PNG and `X-Pharos-Scorecard` evidence for the Pages dated-sharing creator. `POST /_site-data/scorecard` admits the browser session under the configured Pages rollout policy and seals the resulting metadata and pixels in permanent R2 storage; retained public Pages HTML and PNG are not latest-rating aliases.

`/api/og/v2/dossier/:id?fallback=<hash>` serves the same admitted PNG and metadata for a rated active coin. If a current scorecard is unavailable, it sends a short-lived `302` to the evergreen PNG identified by the 64-character lowercase hex hash. An absent or invalid fallback selects the home evergreen PNG.

`/api/og/v2/depeg/briefing` renders the dated depeg tracker briefing from the open incident ledger and published market and native evidence. Failed ledger reads or rendering return an uncached `503`. Individual unavailable observations retain their status on the image.

- **Path:** `/api/og/*` and `/api/og/v2/*`
- **Parameters:** Path segments select the family and subject. The dossier route accepts the evergreen image hash as `fallback`.
- **Success response:** a bodyless `301` or `302` redirect, or dated PNG image bytes.
- **Policy:** API-key authentication exempt and unavailable on the site-data lane. Legacy redirects cache for one year, dossier fallbacks for three minutes, and dated PNGs for up to 60 seconds within the source freshness budget.

### `GET /api/report-cards/v9`

Canonical API schema-9 Safety Score report cards from the accepted internal schema-8 publication. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1report-cards~1v9/get).

- **Operation ID:** `reportCardsV9`
- **Path:** `/api/report-cards/v9`
- **Parameters:** `freshness` (query, optional, string); `reserveAdmission` (query, optional, string)
- **Success response schema:** [`ReportCardsV9Response`](https://pharos.watch/openapi.json#/components/schemas/ReportCardsV9Response)
- **Policy:** authentication `X-API-Key` required; bypass shared endpoint caching (`cacheBypass: true`).

### `GET /api/report-cards/v9-detail`

Projection-1 detail for one canonical stablecoin from the accepted V9 publication: the selected full resolved card, compact neighborhood cards for its incident and dependent-input dependency closure and common-mode groups, the matching dependency edges, and the original foreign-gap context. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1report-cards~1v9-detail/get).

- **Operation ID:** `reportCardsV9Detail`
- **Path:** `/api/report-cards/v9-detail`
- **Parameters:** `stablecoin` (query, required, string); `freshness` (query, optional, string); `payout` (query, optional, string); `reserveAdmission` (query, optional, string)
- **Success response schema:** [`ReportCardsV9DetailResponse`](https://pharos.watch/openapi.json#/components/schemas/ReportCardsV9DetailResponse)
- **Policy:** authentication `X-API-Key` required; bypass shared endpoint caching (`cacheBypass: true`).

### `GET /api/safety-grades`

Free schema-1, no-key projection of the accepted V9 publication: nullable score/grade, ratingStatus, optional notRatedReason (present only on not-rated rows, such as `tokenized-fund-not-graded`), and compact partialEvidence per tracked stablecoin, plus methodology version and publication status. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1safety-grades/get).

- **Operation ID:** `safetyGrades`
- **Path:** `/api/safety-grades`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`SafetyGradesResponse`](https://pharos.watch/openapi.json#/components/schemas/SafetyGradesResponse)
- **Policy:** authentication exempt; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/dependency-graph/v1`

Free schema-2 projection of the accepted V9 publication: publication-bound node supply, nullable grades, ratingStatus, compact partialEvidence, role summaries and coverage counts, with the published dependency edges unchanged. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1dependency-graph~1v1/get).

- **Operation ID:** `dependencyGraphV1`
- **Path:** `/api/dependency-graph/v1`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`DependencyGraphResponse`](https://pharos.watch/openapi.json#/components/schemas/DependencyGraphResponse)
- **Policy:** authentication exempt; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/dependency-scenarios/v1`

Offline schema-2 production-evaluator scenarios from a V9 publication, refreshed daily. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1dependency-scenarios~1v1/get).

- **Operation ID:** `dependencyScenariosV1`
- **Path:** `/api/dependency-scenarios/v1`
- **Parameters:** None.
- **Success response schema:** [`DependencyScenariosResponse`](https://pharos.watch/openapi.json#/components/schemas/DependencyScenariosResponse)
- **Policy:** authentication exempt; bypass shared endpoint caching (`cacheBypass: true`).

### `GET /api/redemption-backstops`

Modeled issuer/protocol redemption routes and effective-exit scoring for configured assets. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1redemption-backstops/get).

- **Operation ID:** `redemptionBackstops`
- **Path:** `/api/redemption-backstops`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`RedemptionBackstopsResponse`](https://pharos.watch/openapi.json#/components/schemas/RedemptionBackstopsResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Minimal response example**

```json
{
  "coins": {},
  "methodology": {
    "version": "4.70",
    "versionLabel": "v4.70",
    "currentVersion": "4.70",
    "currentVersionLabel": "v4.70",
    "changelogPath": "/methodology/redemption-backstop-changelog/",
    "asOf": 0,
    "isCurrent": true,
    "componentWeights": {
      "access": 0.2,
      "settlement": 0.15,
      "executionCertainty": 0.15,
      "capacity": 0.25,
      "outputAssetQuality": 0.15,
      "cost": 0.1
    },
    "routeFamilyCaps": {
      "queueRedeem": 70,
      "offchainIssuer": 65
    }
  },
  "updatedAt": 0,
  "snapshotSource": "run-rows"
}
```

**Capacity-confidence vocabulary:** `live-direct`, `live-proxy`, `dynamic`, `documented-bound`, `heuristic`.

### `GET /api/safety-score-history`

Deprecated (30-day notice started 2026-12-22; planned retirement 2027-01-22, when this route will return 410 Gone pointing to /api/safety-score-history-v2). [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1safety-score-history/get).

- **Operation ID:** `safetyScoreHistory`
- **Path:** `/api/safety-score-history`
- **Parameters:** `stablecoin` (query, required, string); `days` (query, optional, integer); `If-None-Match` (header, optional, string)
- **Success response schema:** [`SafetyScoreHistoryResponse`](https://pharos.watch/openapi.json#/components/schemas/SafetyScoreHistoryResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/safety-score-history-v2`

Boundary-aware safety-score history with full score-model identity and transition kinds, plus optional `legacyHistory`: pre-V2 rows that no V2 row supersedes, in the legacy point shape. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1safety-score-history-v2/get).

- **Operation ID:** `safetyScoreHistoryV2`
- **Path:** `/api/safety-score-history-v2`
- **Parameters:** `stablecoin` (query, required, string); `days` (query, optional, integer); `If-None-Match` (header, optional, string)
- **Success response schema:** [`SafetyScoreHistoryV2Response`](https://pharos.watch/openapi.json#/components/schemas/SafetyScoreHistoryV2Response)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/yield-rankings`

Yield-bearing stablecoin rankings with safety, benchmark-aware context, and optional publication/source-risk metadata fields. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1yield-rankings/get).

- **Operation ID:** `yieldRankings`
- **Path:** `/api/yield-rankings`
- **Parameters:** `projection` (query, optional, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`YieldRankingsResponse`](https://pharos.watch/openapi.json#/components/schemas/YieldRankingsResponse), [`YieldRankingsSummaryResponse`](https://pharos.watch/openapi.json#/components/schemas/YieldRankingsSummaryResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Current methodology example**

```json
{
  "currentVersion": "8.73",
  "methodologyVersion": "10.70"
}
```

### `GET /api/yield-adapter-manifest`

Machine-readable source-list manifest for every yield-bearing asset, including adapter family, exact runtime source key when known, source-key pattern for runtime-resolved or disabled strategies, label, chain/project hints, lifecycle state (with the quarantine reason for reviewed source holds), and methodology version. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1yield-adapter-manifest/get).

- **Operation ID:** `yieldAdapterManifest`
- **Path:** `/api/yield-adapter-manifest`
- **Parameters:** `If-None-Match` (header, optional, string)
- **Success response schema:** [`YieldAdapterManifestResponse`](https://pharos.watch/openapi.json#/components/schemas/YieldAdapterManifestResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Current methodology example**

```json
{
  "methodologyVersion": "8.73"
}
```

### `GET /api/yield-history`

Historical yield observations for a stablecoin, with optional publication/source-risk metadata fields. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1yield-history/get).

- **Operation ID:** `yieldHistory`
- **Path:** `/api/yield-history`
- **Parameters:** `stablecoin` (query, required, string); `days` (query, optional, integer); `mode` (query, optional, string); `sourceKey` (query, optional, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`YieldHistoryResponse`](https://pharos.watch/openapi.json#/components/schemas/YieldHistoryResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

**Current methodology example**

```json
{
  "currentVersion": "8.73",
  "methodologyVersion": "8.73"
}
```

### `GET /api/mint-burn-flows`

Mint/burn flow aggregates and pressure for closed UTC hours, with token-bound bridge exclusions and a dense `hourly` series: proven quiet hours are zero, while unproved gaps carry `netFlowUsd: null` and incomplete `scanCoverage`. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1mint-burn-flows/get).

- **Operation ID:** `mintBurnFlows`
- **Path:** `/api/mint-burn-flows`
- **Parameters:** `stablecoin` (query, optional, string); `hours` (query, optional, integer); `If-None-Match` (header, optional, string)
- **Success response schema:** [`MintBurnFlowsResponse`](https://pharos.watch/openapi.json#/components/schemas/MintBurnFlowsResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/mint-burn-events`

Normalized issuance event stream for supported stablecoins with cursor or offset pagination. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1mint-burn-events/get).

- **Operation ID:** `mintBurnEvents`
- **Path:** `/api/mint-burn-events`
- **Parameters:** `stablecoin` (query, required, string); `direction` (query, optional, string); `chain` (query, optional, string); `burnType` (query, optional, string); `scope` (query, optional, string); `minAmount` (query, optional, number); `limit` (query, optional, integer); `offset` (query, optional, integer); `cursor` (query, optional, string); `includeTotal` (query, optional, boolean); `If-None-Match` (header, optional, string)
- **Success response schema:** [`MintBurnEventsResponse`](https://pharos.watch/openapi.json#/components/schemas/MintBurnEventsResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/stress-signals`

DEWS-style stress signals for the stablecoin universe or one selected asset. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1stress-signals/get).

- **Operation ID:** `stressSignals`
- **Path:** `/api/stress-signals`
- **Parameters:** `stablecoin` (query, optional, string); `days` (query, optional, integer); `If-None-Match` (header, optional, string)
- **Success response schema:** [`StressSignalsResponse`](https://pharos.watch/openapi.json#/components/schemas/StressSignalsResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

Freshness threshold: 3600 s.

**Current methodology example**

```json
{
  "currentVersion": "6.62",
  "methodologyVersion": "6.62"
}
```

### `GET /api/risk-check`

Single-call risk-gate snapshot for up to 25 stablecoins by canonical ID or chain:address contract. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1risk-check/get).

- **Operation ID:** `riskCheck`
- **Path:** `/api/risk-check`
- **Parameters:** `ids` (query, optional, string); `contracts` (query, optional, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`RiskCheckResponse`](https://pharos.watch/openapi.json#/components/schemas/RiskCheckResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/resolve`

Resolve on-chain contract addresses, chain:address batches (up to 50), canonical IDs, or CoinGecko IDs to Pharos stablecoin identities and deployments. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1resolve/get).

- **Operation ID:** `resolve`
- **Path:** `/api/resolve`
- **Parameters:** `chain` (query, optional, string); `address` (query, optional, string); `id` (query, optional, string); `geckoId` (query, optional, string); `contracts` (query, optional, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`ResolveResponse`](https://pharos.watch/openapi.json#/components/schemas/ResolveResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/compliance`

Structured EU MiCA and US GENIUS Act compliance assessments across tracked stablecoins, with statutory regime-state context and explicit not-reviewed provenance. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1compliance/get).

- **Operation ID:** `compliance`
- **Path:** `/api/compliance`
- **Parameters:** `regime` (query, optional, string); `micaStatus` (query, optional, string); `geniusStatus` (query, optional, string); `tokenType` (query, optional, string); `peg` (query, optional, string); `includePreLaunch` (query, optional, boolean); `If-None-Match` (header, optional, string)
- **Success response schema:** [`ComplianceListResponse`](https://pharos.watch/openapi.json#/components/schemas/ComplianceListResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `GET /api/compliance/:id`

EU MiCA and US GENIUS Act assessment for one canonical stablecoin ID, preserving unreviewed nulls and tri-state disclosure flags. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1compliance~1{stablecoinId}/get).

- **Operation ID:** `complianceStablecoinId`
- **Path:** `/api/compliance/{stablecoinId}`
- **Parameters:** `stablecoinId` (path, required, string); `If-None-Match` (header, optional, string)
- **Success response schema:** [`ComplianceCoinResponse`](https://pharos.watch/openapi.json#/components/schemas/ComplianceCoinResponse)
- **Policy:** authentication `X-API-Key` required; shared endpoint caching allowed (`cacheBypass: false`).

### `POST /api/key-pickup/redeem`

Redeems a one-time pickup code from an operator-initiated email and returns the issued or rotated API key once.

- **Registry key:** `key-pickup-redeem`
- **Path:** `/api/key-pickup/redeem`
- **Parameters:** See the website client contract; this route is intentionally excluded from the public OpenAPI integration surface.
- **Success response schema:** Not published in `openapi.json`.
- **Policy:** authentication exempt; bypass shared endpoint caching (`cacheBypass: true`).

### `POST /api/donor-key-claims`

Issues or extends one supporter API key, valid for days of access bought by donations, to a donor wallet that signs a Sign-In-With-Ethereum claim message.

- **Registry key:** `donor-key-claim`
- **Path:** `/api/donor-key-claims`
- **Parameters:** See the website client contract; this route is intentionally excluded from the public OpenAPI integration surface.
- **Success response schema:** Not published in `openapi.json`.
- **Policy:** authentication exempt; bypass shared endpoint caching (`cacheBypass: true`).

### `POST /api/feedback`

Accepts the bounded feedback form payload used by the website.

- **Registry key:** `feedback`
- **Path:** `/api/feedback`
- **Parameters:** See the website client contract; this route is intentionally excluded from the public OpenAPI integration surface.
- **Success response schema:** Not published in `openapi.json`.
- **Policy:** authentication exempt; bypass shared endpoint caching (`cacheBypass: true`).

### `POST /api/telegram-mini-app/session`

Creates or refreshes a Telegram Mini App session after Telegram init-data validation.

- **Registry key:** `telegram-mini-app-session`
- **Path:** `/api/telegram-mini-app/session`
- **Parameters:** See the website client contract; this route is intentionally excluded from the public OpenAPI integration surface.
- **Success response schema:** Not published in `openapi.json`.
- **Policy:** authentication exempt; bypass shared endpoint caching (`cacheBypass: true`).

### `POST /api/telegram-mini-app/mutate`

Applies an authenticated Telegram Mini App preference mutation.

- **Registry key:** `telegram-mini-app-mutation`
- **Path:** `/api/telegram-mini-app/mutate`
- **Parameters:** See the website client contract; this route is intentionally excluded from the public OpenAPI integration surface.
- **Success response schema:** Not published in `openapi.json`.
- **Policy:** authentication exempt; bypass shared endpoint caching (`cacheBypass: true`).

### `POST /api/telegram-webhook`

Receives Telegram Bot API updates; callers outside Telegram should not use it.

- **Registry key:** `telegram-webhook`
- **Path:** `/api/telegram-webhook`
- **Parameters:** See the website client contract; this route is intentionally excluded from the public OpenAPI integration surface.
- **Success response schema:** Not published in `openapi.json`.
- **Policy:** authentication exempt; bypass shared endpoint caching (`cacheBypass: true`).

<!-- GENERATED-END: public-endpoints -->

## Reference, Valuation And Coverage Fields

### Stablecoins

Optional `circulatingNative` is a token count. Optional `valuationPriceUsd` is the paired USD value per token and optional `valuationObservedAtSec` dates that valuation in Unix seconds. Null or absent means unavailable for that field. An explicit quantity of 0 is observed. `circulating` remains a dated USD value.

Optional `fxReferenceObservations` and `selectedPegReferences` are objects keyed by peg type. Each FX observation records the USD per unit, source, cadence and observation time. Each selected reference identifies its kind and generation and carries either a dated provider observation or the median's USD value and contributors. A present empty map records that no entries were admitted. Legacy publications can omit the maps.

In a mixed generation, `currentPeg.legacyFxReference: true` identifies a comparison backed by a verified carried rate that passed legacy freshness checks for that peg. For bullion it accompanies the selected legacy median or fallback, and peg-summary checks it against the same publication’s denominator. XAGm uses `pegType: "entitlement-priced"` on the list to withhold static-ounce comparisons on rollback. Its `price` remains in USD per token and `commodityEntitlement` is present when the issuer's receipt matches the quote.

Read the [peg-summary admission verdict](#peg-summary-admission) for the same quoted observation when available. The legacy list `currentPeg` projection can omit admission fields. A peg-summary verdict from a different quote does not replace the list observation's value or clock. Native market lineage, where recorded on a native quote, uses optional `derivation` with `kind` (`traded-pair`, `conversion`, `unknown`) and `lineage` with optional members `venue`, `pair`, `fxSource` and `fxObservedAtSec`. Omitted derivation is equivalent to unknown for independent voting. See [pricing lineage](./pricing-pipeline.md#primary-consensus).

### Stablecoin detail

When the canonical list supplies dated `supplyChangeBaselines`, detail forwards the map alongside `currentSupplySource` with its admitted current supply. Detail and the compact live summary use the list publisher's previous-day bucket projection. It keeps the published attribution when the buckets match the dated total and uses `unattributed` when a dated total cannot be apportioned. An omitted map or day key falls back to the admitted legacy buckets. An empty map or explicit null day returns an empty previous-day bucket. For Pharos native-supply sources (`onchain-total-supply`, `onchain-circulating-supply`, `zephyr-scanner`), the compact live summary also reads 7D/30D `nativeSupply` anchors from `supplyChangeBaselines[window].circulatingNative` (or `null` when unavailable) instead of provider token history.

Commodity detail history overlays canonical native quantities on compatible completed checkpoints. Each wrapper checkpoint retains its own observation clock. Market-price admission requires the dated same-day quote, while a separately dated valuation can support its supply valuation. For native quantities derived from protocol TVL, use the latest eligible quote from the same UTC day at or before the TVL timestamp. If no quote qualifies, the row keeps its USD TVL and omits the native bucket. During a wrapper history gap the endpoint can serve current wrapper stock with the historical trend unavailable. The quantity fields are optional and have the same legacy semantics as [supply history](#get-apisupply-history).

CoinGecko commodity history applies the historical outlier screen (rejecting quotes outside 0.5x to 2x the median of up to three neighbouring observations on each side, requiring at least three quotes) to both the raw positive quote series and the latest quote per UTC day. Any rejected quote withholds that UTC day's history points because CoinGecko market caps scale with bad quotes; a missing or non-positive quote leaves the observed USD market cap in place and withholds the quote-derived native quantity. Cached commodity history must match the current admission version; an inactive record whose cache predates it returns 404.

### Depeg events

For a grouped incident, `peakDeviationBps` reports the largest same-direction deviation across its eligible constituents, including after the effective fragment closes. An unrecognized audit verdict or duplicate `auditVerdict` keys in stored provenance disqualify a constituent peak, as does any constituent-level reviewed-dispute condition (repaired with empty admitted coverage, a disputed audit verdict, or an input-corruption erratum). A borrowed peak includes `peakPrice` when it is positive and its quote domain is known. Otherwise the deviation remains available and the price is null. The effective fragment supplies its own peak fields when it ties or is itself under a reviewed dispute; a disputed family's other reviewed-dispute treatment is unchanged.

The incident contract includes these optional fields when the ledger and its projections carry the corresponding evidence.

| Optional incident field | Semantics |
| --- | --- |
| `onsetQuoteDomain` | Resolved display unit for a projected `startPrice` and `pegReference`, either `usd` or `native-peg`. `provenance.quoteMode` retains the effective fragment's stored evidence. |
| `onsetQuoteFromLaterFragment` | Present as `true` when opening quote fields use effective-fragment evidence from after the incident's `startedAt`. |
| `onsetFragmentPeakBps` | Stored peak of the opening fragment when it differs from the effective fragment's peak. Explicit null withholds legacy onset admission when the opening fails the peak ranking audit check or its severity is unreadable or outside JavaScript's safe integer range. |
| `currentFragmentPeakBps` | Stored peak of the effective fragment when it differs from `peakDeviationBps`. Used for legacy observation admission. |
| `peakConfidenceTier` | Confidence tier of the constituent that set a borrowed peak, or null if unavailable. PegScore uses it for severity and spread. Event `provenance` still describes the effective fragment. |
| `peakPegReference` | Contemporaneous reference in the units of the recorded peak price. |
| `peakQuoteDomain` | `usd` or `native-peg` for the peak. If the unit of a borrowed peak is uncertain, the API omits the domain and sets `peakPrice` to null. |
| `onsetBasis` | `peer-relative` identifies a lower-confidence comparison against same-peg tokens. The opening `startPrice` and `pegReference` are USD prices for this comparison. The opening price, reference and basis come from the first fragment when its quote domain is known and matches the effective fragment's opening domain. Otherwise they come from the effective fragment. |
| `peakBasis`, `peakPeerMedianUsd` | A `peer-relative` peak compares the USD peak price against the recorded peer median when available. Use `peakPeerMedianUsd` for that median. |
| `peakReview` | `unverified` qualifies a reviewed peak that remains in the archive. |
| `recoveryPegReference` | Contemporaneous reference for the recovery price. |
| `analyticRecoveryAt` | Unix-second timestamp of admitted recovery. Explicit null means recovery is unverified. Absence allows legacy interpretation from the closure evidence. |
| `admittedCoverage` | Ordered, non-overlapping half-open `{fromSec,toSec}` intervals in Unix seconds. An empty array records zero admitted intervals. Omission leaves coverage unrecorded. |
| `disposition` | `restored-evidenced`, `admitted-coverage` or `repaired`. Omission means no disposition was recorded. The audited verdict remains independent. |
| `referenceHold` | The detector's recorded reference-market closure hold for an open event, with the declaration time, optional refresh time and last trusted peak and observation time. |

`startedAt` identifies the recorded onset (the projected canonical onset for a grouped incident). The first admitted interval, when present, identifies the start of counted evidence. A legacy peak or recovery with no proven observation reference stays in its recorded quote unit where known. Analytic recovery and duration use admitted evidence and can differ from the stored lifecycle timestamps.

For a verified whole-ledger capture, request `?limit=1000&ledgerGeneration=latest` with exact totals enabled and no filters, cursor or nonzero offset. The Worker preflights the stored ledger manifest before querying D1; an unavailable or invalid manifest returns `503` immediately. A successful page includes `ledgerProof` with a lowercase SHA-256 `generation` and the attested half-open interval `[coveredFromSec, coveredThroughSec)`. Send that generation and the returned `nextCursor` on each subsequent page. A changed manifest or an unattested or altered page returns `409`. Pages retries without a pin only when the first page reports `ledger-manifest-unavailable`; direct authenticated `site-api` callers (without the browser proxy's client-IP header) may paginate unverified cursor reads up to `limit=5000` with `offset=0`, while public and browser-proxied callers remain capped at `limit=1000`. Pages above `limit=1000` return `Cache-Control: no-store`, because the shared edge-cache key carries no caller lane. These captures have unverified coverage. Dedicated page retention is recorded in the static page index, and the dataset reads the fetched ledger shards.

### Peg summary admission

| Optional per-coin field | Semantics |
| --- | --- |
| `referenceAdmission` | Verdict for this quote with status, reason, source, cadence, observation clocks, decision clock, budget, session start, generation and policy version. Kinds are `fx`, `median`, `fallback` and `none`. Legacy rows can omit the block. Fixed USD uses its $1 identity and needs no market-reference verdict. |
| `admittedDeviationBps` | Signed number when the comparison is admitted, including zero. Null means unavailable for the current census. Omission selects legacy behavior. |

The older `currentDeviationBps` remains a compatibility field. When the new projection is present, use it for census and current comparisons, including a null projection. The verdict status identifies market closure, stale reference or unavailable evidence. Reference `asOf` reflects the original observation on clocked scheduled pegs. [Status and reason contract](./architecture.md#adr-45)

Current comparisons with an admission verdict require a token quote no more than six hours old. If the comparison would otherwise be admitted, an older quote yields `quote-over-budget` and a null deviation, including when the reference has its own fresh clock.

A verified carried legacy FX peg can use `currentDeviationBps` in a mixed generation. That row uses its legacy census rules and omits the clocked admission fields.

For legacy FX publications, an explicit per-asset `currentPeg.pegReferenceUnavailable` withholds the peg reference and deviation from peg summary and excludes that asset from the assessed cohort. The observed quote can still be available.

An explicit `currentPeg.currentPriceUnavailable` clears the price, observation clock and deviation and excludes the asset from the assessed census. A fixed-USD asset can still carry a fresh DEX comparison against $1 when only the primary price is unavailable. A refused clocked primary comparison can still carry a separately admitted DEX comparison with its dated reference. The legacy census uses the fixed UTC closure calendar and the unrounded deviation for the severe-move exception. A valid market quote in daily supply provenance counts as a recent observation during a live quote outage.

`GET /api/peg-summary` also publishes optional response-level `openIncidents` (keyed by stablecoin ID with `eventId`, canonical onset `startedAt`, confirmed `>30d` re-escalation timestamp `escalatedAt`, and live `coverage`), `openIncidentsAsOfSec`, and additive `summary.recentActiveDepegCount` / `summary.longRunningActiveDepegCount` totals summing to `summary.activeDepegCount`. `activeDepeg` and `activeDepegCount` remain the full open-confirmed census from `peg-analytics`; the live coverage overlay reads open rows solely to keep `coverage` within the 20-minute observation-gap budget without altering census membership or degrading availability when unreadable.

### DEX liquidity

DEX price age uses the oldest actual constituent observation. Publication age and price mismatch are separate evidence. TVL trend comparisons require two clocked, comparable endpoint observations and can be null. Headline aggregate TVL deducts reviewed Curve LP overlap while individual inventories retain gross amounts.

### Supply history

Optional `circulatingNative` is a token count. Optional `valuationPriceUsd` is the paired USD value per token and optional `valuationObservedAtSec` dates that valuation in Unix seconds. Null or absent means unavailable for that field. An explicit quantity of 0 is observed. `circulatingUsd` remains a dated USD value.

The row is a dated checkpoint. Optional valuation evidence can date to an earlier day than the market-price field. A legacy row without quantity fields remains usable as USD supply history.

### Stability index

Historical rows may include optional `referenceMarketRepair` with the repair method and reason, including outside the detailed provenance window. Legacy rows without it carry no recorded repair verdict. Rolling averages include the reviewed sample corrections.

### Redemption backstops

Delayed settlement can expose `capacityProfile.eventualUsd` with unavailable immediate fields. An older row without a horizon profile identifies no eventual bound. Circle's ordinary bank payouts are multi-day. A reviewed Mento closure may retain delayed evidence on its original observation clock.

### Safety score history v2

Operational restoration baselines preserve comparison continuity after an interruption. Consumers omit those baseline rows from organic upgrade and downgrade counts. Legacy rows without the transition kind carry no such classification.

### Yield rankings

Optional selected-row provenance includes `sourceObservedAt`, `sourceMaxAgeSeconds`, `sourceFreshness`, `benchmarkFreshness` and benchmark selection metadata. Legacy rows without the fields have no corresponding cadence verdict. The headline `riskFreeRate` and per-row comparisons use annualized APY. Benchmark provenance retains the source rate, so Treasury's quoted investment-basis rate can differ from the comparison APY. Gold-unit yield can have null USD excess and null PYS.

### Mint/burn flows

USDT issuance and redemption amounts remain available in proven scope. USDT holder pressure is null and the composite excludes its weight while treasury-boundary evidence is unresolved. The aggregate producer can emit optional `pressureUnavailableReason: "treasury-boundary-unverified"`. Legacy rows without a reason supply no explanation for an unavailable score.

### Stress signals

Optional signal diagnostics retain the input evidence. Divergence can include per-leg `referenceAdmission` (primary and DEX), `referenceDivergence`, `referenceCarried`, `currentDivergenceValue` and `venueSpreadBps`. Carried reference evidence keeps its original observation time. Flow can include `mintVolume24hUsd`, `burnVolume24hUsd`, `burnSurgeUnavailableReason`, `burnMaterialityUsd`, `flowScope` and `flowChainIds`. These can describe observed subtotals while holder pressure or full-coin net is unavailable. Absence on legacy rows leaves the corresponding diagnostics unknown.

## Pages Function endpoints

These website-host routes are outside the public Worker API and OpenAPI catalogue. Their caller gate checks an allowlisted UI hostname from `Origin`, falling back to `Referer`, not strict same-origin equality; external integrations should use the Worker endpoints above.

After host redirects, document middleware serves `/404`, `/404/`, `/_not-found` and `/_not-found/` as HTML `404` with nonce CSP and `Cache-Control: no-store`. These aliases return headers only on `HEAD`. Markdown negotiation gives specific media ranges priority over wildcards when determining the quality of HTML and Markdown. Direct generated Markdown assets retain `X-Robots-Tag: noindex, follow` and the canonical HTML `Link` on `304` revalidation. Negotiated Markdown echoes a twin's `robots` front matter as `X-Robots-Tag`, so `noindex` routes such as non-indexable chain profiles stay `noindex, follow`. `/safety-scores/map.json` serves uncached readiness metadata with `X-Robots-Tag: noindex, follow`.

### `GET /selector-snapshot/:sid`

Reads a Picker share artifact by its 32-character identifier after UI-caller-host, shape, and content-identifier checks. Trusted KV metadata admits server-verified snapshots; retained legacy snapshots can also be returned but are not upgraded to verified. First-read retention extension is best effort and never withholds an otherwise valid artifact.

### `POST /selector-snapshot`

Recomputes a Picker result from canonical source data and stores the share artifact under a server-computed identifier. The route applies the UI-caller-host gate and rejects oversized or invalid inputs. Durable daily quotas reserve in one transactional D1 batch before recompute: `100` accepted posts per hashed client IP and `2,000` across all callers per UTC day, with a `10`/minute isolate-local per-IP burst throttle. Exhaustion returns `429` with `Retry-After: 86400`; a rejected reservation refunds whichever bucket succeeded, and a failed canonical recompute refunds both. A missing `DB` binding returns `503` for identified clients (identified by `CF-Connecting-IP`); unidentified clients stay unmetered.
