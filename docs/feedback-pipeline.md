# Feedback Pipeline

In-app feedback routes to public GitHub Issues, not a private support inbox. `worker/src/api/feedback/` separates request/env policy, verification and GitHub submission/formatting. The request schema and this page own validation/HTTP details, not copied prop/SQL/title tables here.

## Frontend Components

`FeedbackButton`, `MobileUtilityDock` and `FeedbackModal` are global/contextual entrypoints. Global triggers are absent on `/` and feedback is hidden on `/api/` so key requests cannot enter public Issues. Stablecoin hero and Show Your Work contextual triggers attach a canonical stablecoin for data-correction verification; global feedback does not.

The mobile dock appears only when a control is available: feedback after 24px of scroll on eligible routes, or scroll-to-top when the reader turns upward while more than 400px down the page. Feedback-suppressed routes keep the capsule hidden until scroll-to-top is available; hidden controls stay out of the tab order.

The accessible dialog collects bug, data-correction or feature-request context and displays server errors inline. Optional contact handles are published in the resulting issue; disclose this before submission. A successful write shows thank-you state. Honeypot input is unfocusable/hidden from accessibility; nonempty traps are silently accepted but discarded.

Submit a collision-resistant Idempotency-Key. Retry the same serialized payload with the same key; changed payload gets a new key. HTTP 500 clears it (explicit GitHub rejection or pre-execution reservation failure); network failures and ambiguous 503 retain it. Production/preview uses the public API lane; local/explicit base settings follow `src/lib/api.ts`, not route-specific URL guesses.

## API Endpoint

[POST /api/feedback](./api-reference.md#post-apifeedback) records only the route's one-line description, registry key, path, unpublished-schema note, cache policy and OpenAPI exclusion; this page owns its request schema, Idempotency-Key and execution-certainty semantics. Valid requests require an idempotency key. Conflicting/in-flight reuse can return 409. Unknown GitHub execution returns 503 with `X-Execution-Certainty: unknown`; replaying the same key replays uncertainty without invoking GitHub again. Reconcile that outcome before submitting a new key: never turn timeout ambiguity into duplicate issues.

Feedback becomes a public GitHub issue, so free-text fields (`title`, `description`, `expectedValue`, `stablecoinName`, `pegValue`, `contactHandle`, `pageUrl`) are scanned for Pharos API-key tokens (`ph_live_…`) after the honeypot check and before any idempotency, D1 or GitHub side effect. A match returns `400` with `Do not include Pharos API keys in feedback. Remove the key and resubmit, and contact the maintainer privately if a key was exposed.` — the same token is also redacted by `stripSensitive` if it ever reaches an error message.

### Rate limiting And Privacy

[Worker/API limits](./worker-and-api-limits.md) generated feedback block and `shared/lib/ops-limits.ts` own numeric window/budget/retention. `worker/migrations/0000_baseline.sql` owns D1 schema; do not mirror SQL here.

Use trusted `CF-Connecting-IP`, falling back to unknown, never client-controlled X-Forwarded-For. A native `FEEDBACK_PREAUTH_RATE_LIMIT` (`20 requests / 60 seconds` per client IP, about 66× the durable 3-per-10-minute form budget, so retries stay unaffected) runs before body parsing and idempotency writes; a missing binding is 503. The durable D1 admission remains authoritative: store only the salted truncated SHA-256 bucket, not raw IP. Admission is atomic; exhausted budget returns 429 and old buckets prune nonblocking. Current submissions write directly to GitHub, not a durable per-submission D1 store. Any future persistence needs an explicit privacy/retention contract first.

### Auto-verification

Verification uses the published current peg observation or derives it from the cache when the per-asset block is missing. On older caches without FX admission evidence, a fresh, eligible legacy deviation against the authoritative reference can confirm the report. A present evidence generation, including an empty one, requires an admitted comparison for scheduled pegs. A held comparison supplies its reason and stays pending.

Confirmation and legacy closure checks use the unrounded deviation from the same observed price and reference. The issue snapshot formats the percentage after those checks.

Only a data correction with valid attached stablecoin can verify. Read normalized stablecoins cache, nullable USD supply, price, cached peg type/reference and producer age. `verification.ts` owns arithmetic and shared threshold/reference helpers; DefiLlama list supply is already USD. Missing supply is explicitly unavailable, not zero; a finite observed zero remains measured. Commodity normalization uses reviewed metadata, and rate source is disclosed. NAV tokens have no fixed peg and are never compared to one. A cached peg unit that disagrees with the curated registry currency, or a derived reference that fails the shared peg-reference authority gate, reports `N/A` instead of a deviation.

- `verified: confirmed`: a positive cached price is at/beyond the shared depeg threshold. This confirms observed deviation, not that the user's asserted correction is proven true.
- `verified: unconfirmed`: an eligible deviation below threshold.
- `verified: pending`: verification did not run/complete, including a missing asset, unavailable price or reference, or unreadable cache.

Embed a dated-at-submission snapshot in the issue. Cached rates may include fallbacks; threshold/rate-source lookup may use tracked peg currency only when cached peg normalization fails. Snapshot age/evidence must not be presented as a live independent check.

### GitHub Triage

Bug/feature issues receive their type labels; data corrections also receive the verification label. `format.ts` owns canonical title/body assembly and caps. When a stablecoin ID resolves, the registry name replaces any client-supplied display name so the title cannot name a different asset than the verified ID; ID-less submissions keep their supplied label. Normalize newlines, trim CRLF/NUL, defang mentions and escape long backtick runs before fencing user text; inline fields (asset label, page, current value, contact) render as inline code spans fenced past any backtick run they contain, so links, HTML, comments, issue references and autolinks in them stay literal. User input must not create unsolicited mentions, live links or cross-references, or break issue structure. Preserve asset/page/value/expected-source/contact context where supplied, with public-contact disclosure.

## Environment Variables

`GITHUB_PAT` and `FEEDBACK_IP_SALT` are required secrets; absence of either returns 503, never unsalted storage or fake success. The GitHub token also supports Safety Score map dispatch: [provisioning](./safety-score-map.md#provisioning) owns permissions. Worker config owns nonsecret settings; no secret values belong in docs or logs.
