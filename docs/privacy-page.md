# Privacy Page

Public static `/privacy/` describes processing elsewhere in the product; it fetches no private data. `src/app/privacy/page.tsx` owns canonical metadata and visible Last updated date; advance it for substantive policy changes. Keep footer/sitemap discovery and indexability. User-understandable categories, not an exhaustive table inventory, are the policy structure.

## Data Categories

### Browser security session

When the default-off browser-check flag is enabled with a Turnstile site key, Cloudflare Turnstile checks the browser to obtain a site session. One strictly necessary first-party HttpOnly cookie holds a random session ID and expiry, with no personal data, for 7 days. Only the expiry hint (`pharos-site-session-exp`) is stored in localStorage; challenge tokens remain in memory until posted to the same-origin session endpoint. Build-time data stays available if the check fails. Without a valid session, live `/_site-data/` reads can continue in `observe` mode but are blocked under enforcement. [Security governance](./security-governance.md#browser-session-gate) owns the client gate and script-loading rules.

### Website analytics

`src/lib/analytics.ts` owns the host/path/event gate. GA4 requires configured `NEXT_PUBLIC_GA_ID` and production `pharos.watch`; loopback hosts are admitted only after a browser-side opt-in (`localStorage["pharos-ga-loopback"] = "1"`), for local smoke checks. Operator hosts/routes (`/admin/`, `/admin-api/` and descendants), Pages previews, the Telegram Mini App, and `/api/key-pickup/` receive no bootstrap, page views, custom events or Web Vitals. Recheck browser location for delayed custom callbacks after navigation.

The gtag stub queues page views and `fresh_data_ready` immediately after hydration. The external script is scheduled immediately in the effect at idle with a two-second deadline (or a two-second post-paint fallback), without waiting for window `load`. Visits ending before it loads may not be recorded.

Explicitly configured localhost/127.0.0.1/[::1] is a test-only exception; use a test measurement ID. No other suffix/preview is allowed. Visible policy describes cookies, retention, hosting and actual typed event catalog, never hypothetical telemetry.

Search events originate from manual input, not initial URL/history. They send page label/query length, never raw search text; clearing/navigation cancels pending events. Navigation sends bounded chrome/group/internal href without query string; palette selection sends query length and result kind/section/rank, zero-result events length only. Raw palette text is never sent. Page views and referrers carry origin+path only (no query or fragment, so no `?p=` holdings); invalid or non-HTTP(S) referrers are empty. GA4 Enhanced Measurement history pageviews and Site search are disabled in the account so only manual route events fire.

Web Vitals retain document-lifetime meaning and current allowed path attribution; client navigation is not a new document measurement. Callback/debounce implementation belongs to the source, not this policy.

Share-menu `social_share` events carry only bounded action, success/error outcome and broad surface. They contain no share URL, copied content, coin ID or snapshot ID, and cancelled/superseded attempts do not emit completion.

`site_session_ready` is sent at most once per document, through the same gate, when the browser check passed in that document or a stored session is still valid. It has no parameters (no token, session ID or expiry); reports use it to separate checked browsers from automated page loads. The visible Cookies section discloses it.

### Browser-local preferences

There is no website account. Optional supporter-claim wallet interaction is the only wallet connection. Browser state includes shortcuts, portfolio, shared watchlist, Picker dismissal/session recovery, table/show-work/motion/history/Timeline preferences. Feature owners define exact keys: [Homepage](./homepage.md), [Portfolio](./portfolio-page.md#persistence-and-sharing), [Picker](./screener-page.md#browser-storage). Portfolio/shortcut state is not sent to API; shared snapshots are separate server-side storage.

Picker tab-session recovery retains completed answers and their save time, not the generated shortlist. Restoring answers evaluates current data; server-side share snapshots retain frozen output separately.

The homepage retains a bounded IndexedDB envelope of public market/PSI/incident evidence, with whole-envelope schema/methodology version admission and per-lane producer-age admission ([Homepage](./homepage.md#browser-state)). Detail pages separately retain compact public live summaries for at most 20 coin IDs in least-recently-used order, without URLs, visit timestamps or user identifiers. Both restore only after hydration as dated, labelled retained display evidence, never a persisted query cache, and expire under the existing 72-hour fallback ceiling. Neither envelope is sent to the API; browser site-data clearing removes them, and expired evidence is ignored even if its row remains on disk. Detail schema/projection changes rotate its envelope version; market projection changes rotate the homepage envelope version.

### Feedback and API access

Feedback contact handles may be published in GitHub issues; disclose that before submission. Partner/lost-key/removal requests use private Telegram/X constants from `shared/lib/public-api-contract.ts`, with request messages deleted after issuance/rotation. For partner and commercial keys, the key name, an optional contact email (`owner_email`) used only to reach the key holder about their key, and for commercial keys the payment transaction reference are retained while the key is active and for as long as accounting records require after it ends; deletion on request goes through the private channel once no longer needed. No new self-serve email requests or Resend verification are accepted. Existing self-serve credentials expire on their established schedule; legacy email/request metadata remains private until coordinated cleanup. Rate identifiers are hashed, never raw IP.

Operator-initiated partner and commercial key pickup emails use the existing Cloudflare provider’s Email Service from `keys@mail.pharos.watch`. Private pickup grants store the recipient email, key configuration, delivery metadata, and the SHA-256 hash of the pickup code. Plaintext codes and keys never persist in grants or logs. The recipient gets seven days to use a new-key code and 72 hours for a replacement-key code; redemption sends a confirmation email to the same address. The daily prune removes grants 30 days after expiry; permanent admin audit rows keep the delivery ID, key name and recipient domain, never the full address. The reveal uses the same memory-only recovery as supporter keys.

Supporter claims store signing wallet, token prefix and claim time in `api_key_donor_claims`, transaction credits (wallet, chain, transaction hash, credit time) in `api_key_donor_credits` and transfer credits (the same fields plus `transfer_discriminator`) in `api_key_donor_transfer_credits`, plus key row/name and usage metadata. Issuance audit records tier, not address. Wallet-linked credentials are personal data processed for the requested perk. Signature/plaintext token never persist or enter logs. Unsaved token is temporary browser memory across internal navigation, cleared on copy/acknowledgment/unload, never local/session storage. Wallets stay outside request telemetry/structured logs; log outcome codes only.

The claim and both credit ledgers have no automatic expiry and survive key deletion. Usage records follow their own retention schedules. Deactivation alone leaves wallet-bearing key name/usage. Private removal requests follow [admin reference](./api-reference-admin.md) to deactivate and delete key/usage/audit rows. Wallet/prefix/time remain in the claim fence against second issuance; removing that fence requires explicit reissuance decision. This is partial erasure, not all-wallet-record deletion; public donation ledger is independent and unaffected. [API route contract](./api-page.md#supporter-key-claim-contract) owns claim/recovery behavior.

### Stablecoin Picker snapshots

Share artifacts are server-recomputed from allowlisted answers/canonical data. They include normalized input/output, methodology/version binding, dataset hash/provenance, no account/wallet/raw IP/fingerprint. Anyone with URL can read them.

Unread artifacts expire after 90 days. Successful read attempts five-year retention extension; failure does not fail read and later reads can retry. Stored extension metadata prevents sliding expiry. Keyed IP-derived quotas (per IPv4 address or IPv6 /64) and one non-IP global UTC-day counter row exist in short-lived limiter/D1, not artifact body. [Snapshot sharing](./screener-page.md#snapshot-sharing), shared schema and Pages Function own payload/verification/quota details; do not copy a second matrix here.

### Public dated scorecards

Explicit dated-scorecard sharing persists only public assessment metadata and its hash-bound PNG as a sealed object in the dedicated `pharos-social-previews` R2 bucket, not the Picker's KV namespace. Artifacts have no automatic expiry, remain independent of dataset pruning and are readable by anyone with the URL. Holdings, Picker inputs, wallets, raw IP addresses and browser fingerprints never enter the artifact. Durable D1 UTC-day attempt counters use separately keyed IP hashes and a global bucket; they are distinct from the public record and pruned in bounded request-path cleanup. The [OG sharing contract](./og-images.md#dated-scorecards) owns quotas, transport, validation and retention; [deployment prerequisites](./deployment-process.md#social-preview-storage-prerequisites) distinguish required account setup from live acceptance.

### Telegram alerts and Mini App

Telegram processing includes subscriber identity/settings, follows/presets, quiet/snooze state, short-lived command state, delivery queues/outcomes/audit, authenticated diagnostics and identifier-free aggregate usage counters.

The sign-up funnel (landing CTA click beacon, Pages `/pharoswatchbot-adoption` shim, `/api/telegram-adoption`, and the bot-start/setup/first-follow/first-mutation stage counters) is retired: nothing writes `telegram_adoption_*` any more. Landing links stay plain `t.me` deep links whose `pw1_landing_*` token only routes `/start`/`startapp`. Residual aggregate rows and the salted-IP client-quota rows were deleted with their tables in the operated Telegram legacy-table cleanup; visible policy says so. Watchlist token export/import is also retired, so no token is issued or decoded.

[Telegram architecture schema-purpose map](./telegram-architecture.md#d1-schema) owns storage categories; active Worker migrations are DDL authority. Durable follows remain while configured; empty inactive profiles may prune under runtime policy. Personalized recaps are retired and their preference/target records were deleted with their tables in the operated Telegram legacy-table cleanup (owner waived the 90-day evidence window). Alert deliveries keep a per-family queue TTL and a 90-day terminal audit without message bodies; `/forget` removes chat-attributable records immediately. Runtime retention/inactive cleanup owns short-lived and operational category lifecycles.

Mini App validates signed initData and never persists the raw value; signed stale-auth telemetry keys a seven-day per-user command-cooldown cache entry on the first 16 hex characters of the signed `hash`. [Mini App](./telegram-mini-app.md) owns mutation freshness, signed read/session and bulk-preview freshness, cooldown and aggregate telemetry. General Telegram logs use allowlisted low-cardinality fields; chat-specific investigation stays in authenticated D1/admin diagnostics, not raw general-log identifiers.

Inline-query status cards and their query/selection counters are retired. Unsolicited inline updates follow the [unsupported-update ingress contract](./telegram-architecture.md#1-ingress) without new usage telemetry; historical identifier-free aggregates retain their ordinary retention policy.

## Update Rules

Change visible policy and this owner together for processing/storage/retention changes, plus the closest feature owner. Preserve host/path gates, raw-query/token exclusions and erasure limitations. Migrations/store/cleanup modules own implementation, not a second database inventory in policy prose.
