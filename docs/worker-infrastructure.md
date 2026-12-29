# Worker Infrastructure

> **Agent navigation** — Current invariants, generated inventories and runtime interfaces: [Runtime Limits](#runtime-limits-and-observability) · [Env Interface](#env-interface) · [Binding Inventory](#binding-inventory) · [Runtime Feature Contracts](#runtime-feature-contracts) · [Module Initialization](#module-initialization) · [HTTP Request Handling](#http-request-handling) · [Isolate-Local State Registry](#isolate-local-state-registry) · [Scheduled Task Topology](#scheduled-task-topology) · [Cron Scheduling](#cron-scheduling) · [Shared Database Helpers](#shared-database-helpers) · [FX and metals references](#fx-and-metals-references). Read routed sections rather than this file wholesale.

Two Cloudflare scripts share one fenced D1 authority. `stablecoin-api` serves HTTP routing, edge caching, CORS, admin auth and public-owned scheduled work; `stablecoin-heavy` owns heavy scheduled plans and one authenticated private `project-tape` fetch executor, with no public routes. The union of the generated cron arrays in `worker/wrangler.toml` and `worker/wrangler.heavy.toml` is the deployed inventory, `CRON_JOB_DEFINITIONS` owns status-tracked jobs, and `CRON_CONNECTION_BUDGET_ENTRIES` also covers budget-only surfaces. Run the cron sync and connection-budget checks for current topology.

Quarter-hourly [price checks](pricing-pipeline.md#overview) run after recovery in the existing connection budget. The `snapshot-supply` retry path runs on the logical quarter-hour schedule, deployed through the single-minute hourly aliases in `shared/lib/cron-jobs.ts`, only after a downstream-safe `sync-stablecoins` cache write. The `0 8 * * *` daily fallback additionally requires the `stablecoins` cache row to be written at or after that scheduled slot start before it can consume write-once daily artifacts.

**Deployed at:** `api.pharos.watch` (public integration API), `site-api.pharos.watch` (website-internal data lane), and `ops-api.pharos.watch` (operator lane; pair with Cloudflare Access before use)


---

## Runtime Limits and Observability

Worker runtime safety and telemetry controls are declared in both Wrangler configs and managed in git. CI proves both strict bundles before one D1 migration application, then deploys heavy followed by public. Routes, triggers and bindings synchronize through `wrangler deploy --strict`; dashboard-only edits can be overwritten.

`npm run check:worker-config` owns runtime safety and paired Public/Heavy configuration; `npm run check:doc-sync` verifies the shared runtime keys in this TOML snippet against `worker/wrangler.toml`; `check:worker-config` owns `upload_source_maps`, the module rules and the paired Heavy settings.

<!-- GENERATED-START: worker-runtime-limits -->
```toml
compatibility_date = "2026-04-18"
compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]
workers_dev = false
preview_urls = false
minify = true
keep_names = true
upload_source_maps = true

[limits]
cpu_ms = 300000

[observability]
enabled = true
head_sampling_rate = 0.1

[observability.logs]
enabled = true
invocation_logs = true
```
<!-- GENERATED-END: worker-runtime-limits -->
- CPU caps are compute time, independent of wall-clock cron timeouts; Cloudflare still applies trigger-specific ceilings.
- Qualify compatibility changes for both roles at baseline/candidate dates in a dedicated release; Heavy neutral smoke is not producer acceptance. See [runtime experiments](./process/worker-runtime-experiments.md).
- `global_fetch_strictly_public` keeps custom-domain self-fetches on the public edge; production canaries depend on it.
- Public sampling is `0.1`, Heavy `1`; both retain invocation logs. Public preview URLs are diagnostic, outside the release gate; Heavy has no public routing or preview URL.
- Minification preserves diagnostic names. Bundle-size reduction/local workerd success is not Cloudflare peak-memory acceptance.
- Both roles upload private JS/TS source maps (`upload_source_maps = true`) for original file/line stack traces. Heavy ships the packed base catalog and review manifest in a separate Text module. Public declares no Text rule. Cloudflare never serves these maps; dry-run artifacts stay in `.cache/release-check/`. `check:worker-package` proves from the public source map that the public Worker reaches neither `#pharos-full-catalog`, its loaders nor any full-catalog JSON, reports every map's gzip size, enforces a 13,500,000-byte budget, caps each role's Wrangler gzip upload (modules excluding maps) at 13,300,000 bytes, and rejects maps under public Pages assets (`out/`).


Use `logCronRun()` for terminal outcomes, `recordCronFailure()` for non-fatal exceptions, `logCronEvent()` for durable non-terminal events, and `logWorkerEvent()` for structured route logs (bounded metadata, price-corroboration telemetry, Telegram privacy, recursive credential redaction, and retention live in `worker/src/lib/cron-logger.ts` and `worker/src/lib/structured-log.ts`). Provider URLs must be redacted before logging; invocation logs containing Telegram Bot API URLs remain secret.

---

## Env Interface

`Env` (`worker/src/lib/env.ts`) projects the shared binding manifest through a Worker-local platform type map; shared code imports no Worker globals. Wrangler owns deployed bindings and vars, checked against manifest key/type metadata by `npm run check:env-contract`. The same check requires every runtime env read to be declared: `env.X`/`runtime.env.X` in `worker/src` and `functions`, and inlined `process.env.NEXT_PUBLIC_*` in `src`. Operator requirement status is separate from ingress requiredness: `GITHUB_PAT`, `FEEDBACK_IP_SALT`, and `BANXICO_TOKEN` remain optional properties, with missing credentials reported by runtime validation.

`worker/src/lib/env.ts` exports the worker runtime views used by validation:

- `WORKER_RESERVED_ENV_KEYS`
- `WORKER_ACTIVE_ENV_KEYS` (`required + optional`)

Pages inventories are queried directly through `shared/lib/env-contract/registry.ts`, not eager exports from the proxy modules. Validation reports partial Access/admin-D1/Telegram pairs, missing site-proxy/feedback/API-pepper/Banxico credentials, no-op `API_KEY_HASH_PEPPER` rotation, and Telegram `_PREVIOUS` values without their corresponding current token or secret. Ops requires team domain plus UI audience. Site-data requires `DB` for fail-closed selector POST quotas; public reads can continue without attribution. Binding ownership/requirements are in the linked inventory.

`SITE_SESSION_SIGNING_KEY` is an operator-required Worker/Pages secret and script/CI credential; missing Worker keys report `site-session-signing-key-missing`. It and the native `SITE_SESSION_RATE_LIMIT` / `SITE_SOURCE_RATE_LIMIT` bindings remain optional at ingress so the gate can explicitly observe or fail closed. `SITE_SESSION_SIGNING_KEY_PREVIOUS` and Wrangler-managed `SITE_SESSION_ENFORCEMENT` are optional; any value other than exact `observe`, including unset, enables rejection. Pages also requires `TURNSTILE_SECRET_KEY`; the browser flag and Turnstile site key are public build Variables. [Operator Origin Access](./operator-origin-access.md) and `worker/src/handlers/http/gates.ts` own site-data auth decisions and budgets.

`ScheduledEnv` is the narrow shared scheduled-context view; `HeavyEnv` in `worker/src/lib/env.ts` requires no Workflow binding (the V9 Workflow shadow pilot is terminally retired; see [Report Cards Evidence Log](./process/report-cards-evidence-log.md#workflow-experiment--terminal-no-go-2026-10-08)). Heavy shares public's D1, version metadata, compatibility, alias/module and CPU settings, without HTTP/CORS/rate-limit bindings.

Heavy additionally requires `SAFETY_CAPTURE_ARCHIVE`, an R2 binding to the existing `pharos-measurements` bucket, declared only in `worker/wrangler.heavy.toml`. Heavy uses it for accepted-capture archiving and pinned full-catalog admission (`worker/src/lib/full-stablecoin-catalog.ts`) before scheduled and queue readers. Public has no bucket binding. The unified `Env`/`ScheduledEnv` view marks it optional for public compatibility, while `HeavyEnv` requires it and `check:worker-config` enforces the heavy bucket name/ownership. No R2 credentials are required by the Worker binding; offline archive tooling uses the operator's existing `R2_MEASUREMENTS_*` client credentials.

Public's dedicated private `PUBLIC_SNAPSHOT_ARCHIVE` binding targets `pharos-public-snapshot-archive` for content-addressed archived public snapshot gzip bodies (`pinned/public-snapshots/v1/sha256/<gzip-sha256>.json.gz`) and manifests (`manifests/<manifest-sha256>.json`). The binding is optional at ingress so older/rollback deployments and tests still run; an archive pointer without the binding fails closed as `503` `snapshot-archive-missing` with `Cache-Control: no-store`. Archived dated reads perform one bounded R2 GET (10-second timeout/abort budget), verify compressed byte length and SHA-256, inflate under the `2,000,000` B compressed / `16 * 1024 * 1024` B inflated ceilings, verify raw length and `content_hash`, and return `snapshot-archive-timeout` or `snapshot-archive-integrity` when verification fails (transport/read failures map to `snapshot-archive-missing`). During inline/archive overlap, a failed archive read logs a structured warning and falls back only to an independently verified inline copy; otherwise the response is non-cacheable `503`. Dated ETags, `Content-Type`, `404` behavior, and the wire contract are unchanged. `check:worker-config` enforces public-only ownership and bucket identity; Release A ships no live R2 copy or inline deletion. Creating and locking `pharos-public-snapshot-archive` before merge/deploy is a required operator step in the [public snapshot archive storage prerequisites](./deployment-process.md#public-snapshot-archive-storage-prerequisites).

Heavy's operator secret inventory and provisioning are owned by [deployment prerequisites](deployment-process.md#first-heavy-deployment-prerequisites-adr-38) and the generated binding contract, not a second roster here. Dwellir admission remains key + usable shared monthly credit ledger + valid `dwellir-evm` breaker; denied admission preserves incumbent RPC order. Heavy normally consumes ready public-produced D1 stages and has Graph credentials to reconstruct exact missing/terminal DEX stages under the source lease and inherited deadline. A live source producer remains a neutral wait, never a recapture opportunity. Missing credentials still fail preflight (`missing-graph-api-key`). Reserves/recovery stay public; Heavy requires no Telegram/admin/site/Anthropic credentials.

Operational telemetry control: set `REQUEST_SOURCE_ATTRIBUTION_DISABLED=true` on the Worker and/or Pages site-data environment to stop low-value route/source attribution writes. This disables Worker `api_request_source_samples` and Pages `site_data_request_samples` writes (including certainty transport observations), while preserving API-key authentication, D1-backed rate limiting, last-used metadata updates, and per-key public API load telemetry. During keyed public-API spikes, set `API_KEY_REQUEST_ATTRIBUTION_DISABLED=true` on the Worker to pause only `api_key_request_stats` writes; auth, rate limiting, and last-used metadata still run.

Request-source reads require `measurementVersion=2`. `worker/src/lib/request-source-attribution.ts` and `shared/lib/retention-policy.ts` own sampling/estimate semantics and daily bounded retention.

The complete key-by-key contract is in [Binding Inventory](#binding-inventory), generated from the manifest and validated by `check:env-contract`. This reference table does not independently author requirements. Collector, repair, canary, and recovery behavior is separated into [Runtime Feature Contracts](#runtime-feature-contracts); a binding's presence alone does not establish that feature's admission or publication authority.

### Binding Inventory

`shared/lib/env-contract/registry.ts` owns the binding manifest rendered below and the type-only runtime projection used by Worker `Env`. Platform types stay Worker-local; `optionalAtIngress` preserves absent credentials independently of operator requirement status. Query `getRuntimeEnvKeys(runtime, status)` or `getRuntimeActiveEnvKeys(runtime)` for inventories, including Pages.

<!-- ENV-CONTRACT:WORKER-INFRASTRUCTURE:BEGIN -->
Canonical binding ownership now lives in `shared/lib/env-contract/registry.ts`; the worker and Pages env modules derive their `required` / `optional` / `reserved` views from that manifest.

| Binding | Type | Worker | Pages ops | Pages site-data | Description |
| --- | --- | --- | --- | --- | --- |
| `DB` | `D1Database` | required | - | required | Primary D1 binding for worker reads/writes; Pages uses it for optional site-data telemetry and required atomic Picker/dated-scorecard write quotas. |
| `SOCIAL_PREVIEWS` | `R2Bucket` | - | - | required | Pages binding to the permanent pharos-social-previews bucket for immutable discovery images and sealed dated scorecards; no object-expiry lifecycle. |
| `CF_VERSION_METADATA` | `WorkerVersionMetadata` | required | - | - | Cloudflare version metadata binding attached to scheduled attempt and checkpoint telemetry for deployment correlation. |
| `SAFETY_CAPTURE_ARCHIVE` | `R2Bucket` | optional | - | - | Heavy-only R2 binding to existing pharos-measurements bucket for exact accepted Safety replay captures; required on heavy, absent on public. |
| `PUBLIC_SNAPSHOT_ARCHIVE` | `R2Bucket` | optional | - | - | Public Worker R2 binding to private pharos-public-snapshot-archive bucket for content-addressed archived public snapshot gzip bodies and manifests; optional for rollback/tests, required when an archive pointer is served. |
| `HEAVY_EXECUTOR` | `Fetcher` | optional | - | - | Public-only HTTP service binding to stablecoin-heavy's private default fetch handler for the project-tape placement canary. |
| `HEAVY_EXECUTOR_SHARED_SECRET` | `string` | optional | - | - | Matching Wrangler-managed secret on public and heavy authenticating the private placed executor; required when the project-tape canary is on. |
| `PROJECT_TAPE_PLACED_EXECUTOR` | `string` | optional | - | - | Project-tape-only placed-fetch canary, checked-in on; only literal on or off is accepted. Missing/invalid modes warn and use in-process execution for future slots without a transport retry. |
| `SAFETY_V9_DEFERRED_MATERIALIZATION` | `string` | optional | - | - | Heavy-only Safety Score V9 persist split, checked in on since 2026-10-23: literal on commits acceptance before staging public fragments; off or missing stages and selects them inside the acceptance batch. Enable only after every public reader tolerates unselected staged rows. |
| `V9_CONTINUATION_QUEUE` | `Queue<V9ContinuationMessage>` | optional | - | - | Heavy-only bounded Safety Score V9 chunked-evaluation continuation Queue (`pharos-v9-continuation`); D1 `v9_eval_runs`, `v9_eval_queue_executions`, and the shared memory-lane lease remain execution authority. |
| `WORKER_V9_QUEUE_MODE` | `string` | optional | - | - | Heavy-only Safety Score V9 Queue continuation switch: off or missing runs monolithic :22/:52 and consumes Queue hints neutrally; literal on enables ADR-26 chunked Queue continuations over pharos-v9-continuation. |
| `RESERVE_CONTINUATION_QUEUE` | `Queue<ReserveContinuationMessage>` | optional | - | - | Public-only bounded reserve continuation/tail and one-shot slot catch-up wakeup Queue; D1 checkpoint, slot and event fences remain execution authority. |
| `WORKER_RESERVE_QUEUE_MODE` | `string` | optional | - | - | Literal on enables reserve Queue wakeups; off or missing disables sending and consumes hints neutrally while minute cron recovery remains active. |
| `WORKER_SLOT_CATCH_UP_MODE` | `string` | optional | - | - | Literal on lets the five-minute digest poll arm one-shot missed-slot catch-ups on the public Queue; checked in on; off or missing disables arming and consumes catch-up hints neutrally. |
| `TELEGRAM_MINI_APP_SESSION_PREAUTH_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare pre-authentication rate limiter for Telegram Mini App session requests. |
| `TELEGRAM_MINI_APP_MUTATION_PREAUTH_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare pre-authentication rate limiter for Telegram Mini App mutation requests. |
| `TELEGRAM_MINI_APP_SESSION_SOURCE_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare per-source pre-authentication rate limiter for Telegram Mini App session requests. |
| `TELEGRAM_MINI_APP_MUTATION_SOURCE_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare per-source pre-authentication rate limiter for Telegram Mini App mutation requests. |
| `DONOR_KEY_CLAIM_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare per-client-network rate limiter for anonymous supporter (donor) API key claims, checked before the request body is read. |
| `KEY_PICKUP_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare per-client-network rate limiter for API key email pickup, checked before the request body is read. |
| `SEND_EMAIL` | `SendEmail` | required | - | - | Cloudflare Email Service sender for operator-initiated API key pickup emails. |
| `SAFETY_GRADES_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare per-source rate limiter for public safety grades, dependency graph, dependency scenarios, and site-data public status history, checked before reads. |
| `OG_IMAGE_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare per-client-network rate limiter for anonymous GET/HEAD /api/og/* renders and badge cache misses on every non-site-lane host (120 per 60 seconds); a missing or failing binding serves OG images normally and logs once per isolate. |
| `API_KEY_LOOKUP_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare client-network limiter charged after invalid well-formed API credentials (300 per 60 seconds); local rejection memos block uncached prefixes before D1 until the minute ends. Valid credentials are uncharged; missing or failing binding warns and proceeds. |
| `SITE_SESSION_RATE_LIMIT` | `RateLimit` | required | - | - | Browser site-session budget (90 per 60 seconds per verified sid); observe logs, enforce rejects over-budget or unavailable bindings. Automation tokens are exempt. |
| `SITE_SOURCE_RATE_LIMIT` | `RateLimit` | required | - | - | Browser site-session client-network budget (600 per 60 seconds, Pages-forwarded IPv4 or IPv6 /64); observe logs, enforce rejects over-budget or unavailable bindings. |
| `FEEDBACK_PREAUTH_RATE_LIMIT` | `RateLimit` | required | - | - | Cloudflare per-client-network rate limiter for feedback submissions, checked before the request body and idempotency bookkeeping. |
| `CORS_ORIGIN` | `string` | required | - | - | Comma-separated CORS allowlist; repo default is `https://pharos.watch,https://ops.pharos.watch`. |
| `SELF_URL` | `string` | optional | - | - | Status self-check external probe base URL. |
| `SITE_API_SHARED_SECRET` | `string` | optional | - | required | Shared secret for Pages `/_site-data/*` -> Worker `site-api` authentication via `X-Pharos-Site-Proxy-Secret`. |
| `SITE_API_SHARED_SECRET_PREVIOUS` | `string` | optional | - | - | Optional overlap secret accepted alongside `SITE_API_SHARED_SECRET` during the site-data rotation window. |
| `SITE_SESSION_SIGNING_KEY` | `string` | required | - | required | Required Worker and Pages secret signing browser/automation site sessions; also a script/CI repository secret for minting automation tokens. Missing key reports an env issue; observe continues, enforce returns 503. |
| `SITE_SESSION_SIGNING_KEY_PREVIOUS` | `string` | optional | - | optional | Optional Worker and Pages overlap secret for site-session signing-key rotation; retain in both runtimes through the maximum browser token lifetime plus clock leeway after issuers switch to the new current key. |
| `SITE_SESSION_ENFORCEMENT` | `string` | optional | - | optional | Optional Worker and Pages site-session switch that fails closed: only literal `observe` admits invalid site sessions (and Worker browser budget failures) with logging; unset or any other value enforces. Keep both runtimes aligned. |
| `TURNSTILE_SECRET_KEY` | `string` | - | - | required | Required Pages secret used to verify Turnstile site-data challenges before issuing browser sessions. |
| `API_KEY_HASH_PEPPER` | `string` | optional | - | - | HMAC pepper used to hash the secret portion of public API keys. |
| `API_KEY_HASH_PEPPER_PREVIOUS` | `string` | optional | - | - | Optional overlap pepper accepted alongside `API_KEY_HASH_PEPPER` during public API key rotation. |
| `CF_ACCESS_TEAM_DOMAIN` | `string` | optional | required | - | Cloudflare Access team domain used to verify Access JWTs on worker admin requests and the Pages ops proxy. |
| `CF_ACCESS_OPS_API_AUD` | `string` | optional | - | - | Cloudflare Access audience for worker-side `ops-api.pharos.watch` JWT verification. |
| `CF_ACCESS_OPS_UI_PROXY_CLIENT_ID` | `string` | optional | - | - | Access service-token client ID of the Pages ops proxy (the Pages `OPS_API_SERVICE_TOKEN_ID` value). When set, only that token's forwarded operator email becomes the admin audit actor and any other service token is recorded as `service:<client ID>`; when unset, a forwarded email is recorded as `<email> via service:<client ID>`. |
| `CF_ACCESS_OPS_READ_ONLY_CLIENT_IDS` | `string` | optional | - | - | Comma-separated Access service-token client IDs (monitoring or probe tokens that never mutate) refused with `403` on mutating `ops-api.pharos.watch` methods before routing; unset applies no restriction. |
| `ETHERSCAN_API_KEY` | `string` | optional | - | - | Etherscan API credential used by blacklist sync, USDS status reads, and the yield deterministic-read explorer-proxy fallback that keeps Ethereum-family on-chain reads alive during Worker-to-RPC outages. |
| `TRONGRID_API_KEY` | `string` | optional | - | - | TronGrid API credential used by Tron blacklist sync and Tron live-reserve reads. |
| `DRPC_API_KEY` | `string` | optional | - | - | dRPC credential used for L2 archive-node balance lookups. |
| `ALCHEMY_API_KEY` | `string` | optional | - | - | Alchemy credential used for primary chain RPC endpoints. |
| `DWELLIR_API_KEY` | `string` | optional | - | - | Scheduled-only Dwellir credential for method/pin-aware first preference on configured EVM/native operations; sent only as the X-Api-Key header. Inventory membership and capability limits remain independent. |
| `DWELLIR_ROUTING_DISABLED_CHAINS` | `string` | optional | - | - | Optional CSV of EVM chain, native network, or `sui` IDs excluding Dwellir from production routing after scheduled admission. |
| `DWELLIR_MAX_CREDITS_PER_MONTH` | `string` | optional | - | - | Optional positive integer local cap for conservative Dwellir attempt credit units per UTC month (JSON-RPC items and native requests), distinct from vendor successful-response billing; unset or invalid values use the built-in 100,000,000 credit default. |
| `ADDRESS_PRICE_PROVIDERS_ENABLED` | `string` | optional | - | - | Optional exact-address price-provider allowlist for the hourly corroboration step. Only `coingecko-onchain-address` is available, and an unset value enables no provider. |
| `GRAPH_API_KEY` | `string` | optional | - | - | The Graph credential used by DEX liquidity subgraph reads. |
| `ANTHROPIC_API_KEY` | `string` | optional | - | - | Anthropic credential used for daily digest generation. |
| `CMC_API_KEY` | `string` | optional | - | - | CoinMarketCap credential used by the price-fallback pass. |
| `JUPITER_API_KEY` | `string` | optional | - | - | Jupiter credential used by Solana price fallback and shadow Orca exact-route quotes against `api.jup.ag`. |
| `M0_API_KEY` | `string` | optional | - | - | M0 Protocol API credential for the m0 live-reserve adapter (`protocol-api.m0.org/graphql` moved to keyed access on 2026-08-19); issuer-provided, rate-limited, Pharos-use-only. Without it the m0 adapter fails closed and the seven bound coins fall back to curated reserve evidence. |
| `COINGECKO_API_KEY` | `string` | optional | - | - | CoinGecko credential used for price enrichment and depeg confirmation. |
| `PENDLE_API_KEY` | `string` | optional | - | - | Optional Pendle API key (`Authorization: Bearer`) for `sync-yield-supplemental` `/core/v1/markets/all` fetches; unauthenticated runs share Cloudflare egress IP quotas and cap weekly-reset backoffs to 12 hours. |
| `GITHUB_PAT` | `string` | required | - | - | GitHub personal access token used by the feedback -> issue bridge (required to keep `POST /api/feedback` available), by the pre-digest Safety Score map producer kick, which dispatches `safety-map-refresh.yml`, and by the 4-hourly cron-liveness kick, which dispatches `cron-liveness.yml` from both Workers (optional on the heavy Worker: set it with `wrangler secret put GITHUB_PAT --config wrangler.heavy.toml`; absent, its kick reports `token-missing` and the slot continues); use a fine-grained token limited to this repository with only Issues and Actions read and write (Metadata read-only is mandatory); a classic `repo` token is not allowed. |
| `FEEDBACK_IP_SALT` | `string` | required | - | - | Dedicated salt for hashed-IP feedback submission throttling; required to keep `POST /api/feedback` available. |
| `TWITTER_API_KEY` | `string` | optional | - | - | Twitter/X digest delivery credential. |
| `TWITTER_API_SECRET` | `string` | optional | - | - | Twitter/X digest delivery credential. |
| `TWITTER_ACCESS_TOKEN` | `string` | optional | - | - | Twitter/X digest delivery credential. |
| `TWITTER_ACCESS_TOKEN_SECRET` | `string` | optional | - | - | Twitter/X digest delivery credential. |
| `TELEGRAM_BOT_TOKEN` | `string` | optional | - | - | Telegram bot credential used for digest delivery and alert dispatch. |
| `TELEGRAM_BOT_TOKEN_PREVIOUS` | `string` | optional | - | - | Previous Telegram bot token during a planned rotation overlap; it is still accepted as a signing key for Mini App `initData` and undo tokens, so a leaked token must never be kept here. |
| `TELEGRAM_CHAT_ID` | `string` | optional | - | - | Telegram target chat/channel for digest posts and announcements. |
| `TELEGRAM_OPERATOR_CHAT_ID` | `string` | optional | - | - | Private Telegram chat for operator-only alerts (freshness, digest-publication and reserve post-sync watchdogs); operator alerts are suppressed when unset and never fall back to `TELEGRAM_CHAT_ID`. |
| `TELEGRAM_WEBHOOK_SECRET` | `string` | optional | - | - | Telegram webhook secret used to authenticate the webhook lane. |
| `TELEGRAM_WEBHOOK_SECRET_PREVIOUS` | `string` | optional | - | - | Optional overlap Telegram webhook secret accepted during secret rotation. |
| `DL_YIELDS_DISABLED` | `string` | optional | - | - | Set to true or 1 to skip DefiLlama Yields pools and identity requests in DEX, Yield and coverage audits. Protocols stays active. |
| `MINT_BURN_DISABLED_IDS` | `string` | optional | - | - | Mint/burn runtime disable list by stablecoin ID or exact configKey (case-insensitive CSV); excludes ingestion and publication after the scheduled run persists policy. Shared coin/chain buckets disable together. |
| `MINT_BURN_DISABLED_SYMBOLS` | `string` | optional | - | - | Mint/burn runtime disable list by symbol (case-insensitive CSV); excludes ingestion and publication after the scheduled run persists policy. A ticker shared by more than one tracked stablecoin is ignored with a `mint_burn_disabled_symbol_ignored` warning; use `MINT_BURN_DISABLED_IDS` for those. |
| `MINT_BURN_MAJOR_SYMBOLS` | `string` | optional | - | - | Mint/burn health-check major-symbols override (CSV). |
| `MINT_BURN_STALE_WARN_SEC` | `string` | optional | - | - | Mint/burn stale-warning threshold override (seconds). |
| `MINT_BURN_STALE_CRIT_SEC` | `string` | optional | - | - | Mint/burn stale-critical threshold override (seconds). |
| `MINT_BURN_ALERT_COOLDOWN_SEC` | `string` | optional | - | - | Mint/burn stale-alert dedupe cooldown override (seconds). |
| `WEEKLY_DIGEST_MODEL` | `string` | optional | - | - | Optional Worker var overriding the weekly recap generation model. |
| `WEEKLY_DIGEST_EFFORT` | `string` | optional | - | - | Optional Worker var overriding the weekly recap reasoning effort. |
| `WEEKLY_DIGEST_MAX_TOKENS` | `string` | optional | - | - | Optional Worker var overriding the weekly recap output token cap. |
| `OPENEXCHANGERATES_API_KEY` | `string` | optional | - | - | Open Exchange Rates credential used for FX cross-validation. |
| `BANXICO_TOKEN` | `string` | required | - | - | Banxico SIE API token required for official MXN CETES 28-day benchmark rates; when the feed fails, MXN retains the last market benchmark when available or remains unavailable for USD fallback. |
| `CLOUDFLARE_ACCOUNT_ID` | `string` | optional | - | - | Cloudflare account scope used by admin D1 status metrics. |
| `CLOUDFLARE_D1_STATUS_API_TOKEN` | `string` | optional | - | - | Cloudflare API token with D1 status/analytics read access for admin metrics. |
| `CLOUDFLARE_D1_DATABASE_ID` | `string` | optional | - | - | Target D1 database ID used by admin D1 status metrics. |
| `MAINTENANCE_MODE` | `string` | optional | - | - | Global worker kill switch; when `true`, non-`OPTIONS` traffic returns `503` maintenance responses. |
| `REQUEST_SOURCE_ATTRIBUTION_DISABLED` | `string` | optional | - | optional | Operational telemetry kill switch for low-value route/source attribution writes on Worker and Pages site-data lanes. |
| `API_KEY_REQUEST_ATTRIBUTION_DISABLED` | `string` | optional | - | - | Worker-only operational telemetry kill switch for per-key public API attribution writes. |
| `API_KEY_EMAIL_DELIVERY_DISABLED` | `string` | optional | - | - | Runtime pause for API key email delivery: `1`, `true`, `yes` or `on` makes new pickup sends and `POST /api/key-pickup/redeem` return `403 delivery_paused`, alongside the compile-time `API_KEY_EMAIL_DELIVERY_OPEN` switch. |
| `DDR_REPAIR_TASK_RUNNER_ENABLED` | `string` | optional | - | - | DDR repair-task runner control: `1`, `true`, `yes`, `on`, or `enabled` enables execution; `0`, `false`, `no`, `off`, or `disabled` disables it; unset or empty defaults to enabled; invalid non-empty values fail closed by disabling the runner and emitting a structured warning. |
| `WORKER_RESERVE_RECOVERY_MODE` | `string` | optional | - | - | Reserve interruption recovery mode. Unset or `off` skips recovery scans; `recover` claims and replays interrupted or abandoned reserve slots. |
| `WORKER_CANARY_MODE` | `string` | optional | - | - | Permanent data-invariant diagnostics: `off` skips, `status` publishes findings separately from failed execution, with no paging. Pending deployed-override inventory, `shadow` retains hidden collection and `alert` stronger terminal errors (not a sender). |
| `OPS_UI_ORIGIN` | `string` | reserved | optional | optional | Ops UI origin override; reserved on the worker and active on Pages host-gating / same-origin checks. |
| `OPS_API_ORIGIN` | `string` | reserved | optional | - | Ops API origin override; reserved on the worker and active on the Pages admin proxy upstream hop. |
| `CF_ACCESS_OPS_UI_AUD` | `string` | reserved | required | - | Cloudflare Access audience used by the Pages ops proxy to verify the inbound UI JWT. |
| `OPS_API_SERVICE_TOKEN_ID` | `string` | - | required | - | Pages-managed Access service-token client ID used on the server-to-server hop to `ops-api.pharos.watch`. |
| `OPS_API_SERVICE_TOKEN_SECRET` | `string` | - | required | - | Pages-managed Access service-token client secret used on the server-to-server hop to `ops-api.pharos.watch`. |
| `SITE_ORIGIN` | `string` | - | - | optional | Site origin override used by the Pages `/_site-data/*` proxy when classifying production hosts. |
| `SITE_API_ORIGIN` | `string` | - | - | required | Site-data upstream origin; production Pages hosts require `https://site-api.pharos.watch`. |
| `SITE_API` | `Fetcher` | - | - | optional | Optional Pages service binding to stablecoin-api for /_site-data reads, dated scorecards and selector snapshots; retains the canonical site-api URL, secret and public-fetch fallback when absent. |
| `SELECTOR_SNAPSHOTS` | `KVNamespace` | - | - | required | KV namespace binding for the Pages-only Stablecoin Picker snapshot store at `functions/selector-snapshot/[[path]].ts`; new content-addressed `s:{sid}` entries carry server-recomputed trust metadata, while legacy entries remain client-unverified. HMAC-IP write-quota counters live in D1 for atomic reservations. |
| `SELECTOR_SNAPSHOT_IP_HASH_SECRET` | `string` | - | - | required | Dedicated HMAC pepper for selector-snapshot IP rate-limit and daily-quota keys; raw IP addresses are never stored. |
<!-- ENV-CONTRACT:WORKER-INFRASTRUCTURE:END -->

## Runtime Feature Contracts

Measured DEX execution, including current cohorts and historical native-lane removals, is owned by the [DEX liquidity methodology](./dex-liquidity.md). This document retains only the generic cron capacity, scheduling, and retention contracts; operators should not infer removed native collectors or former schedules from this infrastructure overview.

Stablecoins cache reads retain the loader's result union: `missing-cache` requires a successful absent read; D1 rejection returns `cache-read-failed` with no observation clock. Invalid payloads remain separately named failures; only admitted payloads authorize downstream data claims.

[DEX Liquidity](./dex-liquidity.md) and `worker/src/cron/dex-liquidity/` own source-stage cadence/recovery, whole-coin admission/rotation, cohort eligibility, quote/target generations, exact-route evidence and transient retention. Active/shadow evidence stays distinct; registry presence, age, null publication clocks or an unrelated newer invocation never establish score eligibility or safe deletion. Unknown ownership, missing exact terminal/reference evidence and live artifacts remain protected. Domain cleanup cannot weaken the shared fence/publication contract.

Repair debt uses only `worker_repair_tasks`; the obsolete cache is not read/write authority. Preserve task-backed unknown-on-read-error and negative legacy-cache tests. The daily `cron-sentinel` repair-debt source reports due/stale backlog and executes enabled T1.2-safe work. `DDR_REPAIR_TASK_RUNNER_ENABLED` defaults on for unset/empty values; invalid nonempty values disable execution with warning. Reconciliation and terminal retention remain active.

### Data-invariant canaries

The Tape grade-history age check uses grade history membership and the original wait clock. Legacy-only rows use the next UTC midnight for that comparison. The canary degrades only after the wait strictly exceeds 90 minutes.

Data-invariant canaries are permanent operator diagnostics, not an alert or scoring rollout. Unset `WORKER_CANARY_MODE` defaults to `off`; checked-in config uses `status`. `ACTIVE_CANARY_CHECK_IDS` in `worker/src/lib/canary-checks.ts` owns the active-check cohort; scheduled admission rejects missing, duplicate or unexpected IDs and incomplete measurements. The advisory latest-per-check aggregate separately disqualifies stale, materially future-clock (beyond the 60-second skew allowance) or legacy execution-unknown evidence from healthy status. DEX checks count actual current-table publication violations only for rows with a non-null `publication_generation_id` whose `publication_state` is null or not `published`; retained generationless compatibility rows are excluded. The latest published generation's actual published-row count is independently checked against its publication metadata, and the global-row check counts generation-bound `__global__` rows. Legitimate staged candidates in private run tables are not exposed-current violations. Blacklist identity completeness detects rows missing both `config_key` and `contract_address`. Supply history daily coverage compares the persisted rows for the completion marker's date with its written-row proof and bands non-restored active supply unavailable under the same 1%/10% publication-gap bands; a legacy marker without the unavailable-evidence field stays degraded rather than healthy. The two pricing checks read the latest published `sync-stablecoins` generation's cron metadata: an empty priced active cohort or undocumented gaps at the shared [breadth threshold](./status-dashboard.md#missing-price-ratio-bands), and a depeg-observation census that stops observing previously observed assets or reports a held stage. Lease/priority skips, blocked payloads and stale-slot reconciliation rows are attempts, not publications; they cannot outrank the last published generation, and with no published generation inside the two-interval budget the measurement fails closed. The five depeg/DDR checks read persisted detection evidence: `depeg-detection-census` requires a completed census whose unacknowledged (actionable) unavailable gaps stay at or below 5% of eligible assets in two consecutive runs; [Depeg Detection](./depeg-detection.md) and `worker/src/lib/stablecoin-publication-reviews.ts` define which reviews acknowledge unavailable inputs. `depeg-pending-confirmation-stall` rejects an unconfirmed severe expiry or a candidate past every dynamic limit. `depeg-open-coverage` requires no unreviewed trusted-price gap beyond the shared continuous-coverage gap budget for open events of a non-frozen coin (frozen coins' open rows are preserved history); a valid `DEPEG_BLIND_EVENT_REVIEWS` entry for that event and its exact coin acknowledges it. `depeg-dex-suppression-divergence` rejects a USD-pegged DEX recovery-band onset suppression, and `ddr-eligible-unsealed` requires every policy-universe eligible incident that is not health-deferred or quarantined for repair to carry a sealed prediction within one producer run. `mint-burn-publication-coverage` verifies the published aggregate's admission counts, coin scope, gauge, common watermark and quarantined legs, and `blacklist-roster-coverage` verifies the published summary's event population, current-balance rows and supported config roster; both retain a persisted seven-day high-water baseline. `tape-class-liveness` measures the age of the oldest source row each snapshot-backed projector has not yet reached, requiring it to stay within the 90-minute lag budget; an evaluated class fails with `cursor-future` only when its cursor exceeds the clock captured after the cursor read by more than the largest admitted upstream tape-source clock skew (Zephyr yield admission) plus the shared status clock-skew allowance. `public-dataset-snapshot-completeness` checks the latest sealed snapshot's counts/ages. Five archive checks (`worker/src/lib/canary-checks-history.ts`) verify permanent daily continuity/start floors (DEX/DEWS/yield), systemic DEX spikes (degrade-only), and same-day publication parity. In `status`, completed measurements keep severity while cron reports `ok` plus `quality`; failed reads, unusable contracts, incomplete cohorts and persistence errors stay degraded. Each check exposes `executionStatus` and `executionFailureReason` independently. `off` skips canary work without affecting independent probes or the sentinel. The sentinel reads persisted aggregates in `status`/`alert` and raises one Telegram transition per completed `error`, two consecutive `degraded` runs (excluding reserve/redemption), or missing cohort; failed reads hold prior state, and `off`/`shadow` raises nothing. Canaries hold no score or availability authority.

Both benchmark diagnostics use the shared 48-hour fetch budget, per-key record bounds (5d USD, 7d GBP), and a known two-publication fresh streak; they do not change producer admission.

Completed informational `skipped` findings are intentional non-measurements: they retain their skip reason/count but do not alone degrade cron `observedStatus` or add `quality`. A successfully read empty DEX publication skips the row-consistency comparison; the independent global-row check still reports missing current data as degraded. Failed required measurement work remains degraded regardless of finding status. The advisory latest-per-check canary aggregate retains its existing conservative degraded treatment of skipped evidence, rather than claiming every invariant was measured healthy.

**Deployed-override gate (2026-10-08):** status-only/no-paging policy is approved, but the complete inventory of deployed Workers/environments, dashboard/config/secret overrides and private tooling has not been recorded. Until that inventory intentionally migrates every selection to `status` or `off`, `shadow` (hidden collection/unconditional-success policy) and `alert` (stronger terminal-error policy, not an alert sender) remain accepted. After inventory closure, remove those branches and normalize obsolete selections to `off`; never remap retained historical modes into current evidence. No paging activation is planned.

### Reserve recovery

Reserve recovery: `WORKER_RESERVE_RECOVERY_MODE` defaults to `off`; checked-in config uses `recover`. Checkpoints are always written. The five-minute `3/6` lane `fiveMinuteReserveRecovery` (`:01/:06/…/:56`) claims compatible suffixes and, when none is claimed, runs config recovery on the same opportunity under the reserve lease. Redemption's three-worker pool sets the replay peak. [Live Reserves](./live-reserves.md) and `worker/src/cron/sync-live-reserves.ts` own deploy-time configuration recovery targeting, one-opportunity consumption and acceptance.

### Project-tape placed-fetch canary


Only `project-tape` on public's `dewsPsiOffset` may delegate through heavy's private default-fetch service binding; DEWS and PSI remain serial/in-process. `PROJECT_TAPE_PLACED_EXECUTOR` accepts exact `on`/`off`; checked-in `on` requires matching secrets on both Workers. Invalid modes, missing binding or secret, and HTTP 401 or 404 warn and run locally. Ambiguous or post-admission failures never retry within the slot.

The public driver retains the original deadline, generation, lease and terminal accounting. Executor delivery is one-shot and every write is fenced; rollback affects future slots only. Rejected executor work logs its underlying sanitized error with phase `claim`, `projection` or `final-fence` before returning `placed-executor-execution-failed`; timeout and transport reasons remain distinct. Placement is a fetch-only hint, not a pinned location. `worker/src/handlers/scheduled/dews-psi.ts` and `worker/src/index.heavy.ts` own placed-fetch transport and settlement guards; any second lane requires an explicit go/no-go.


### V9 public response materialization

With heavy `SAFETY_V9_DEFERRED_MATERIALIZATION = "on"`, acceptance commits first and a follow-up step stages immutable, generation-bound public fragments and selects them atomically while that generation is still accepted; `"off"` selects them inside the acceptance batch. Within one publication cadence, readers serve the previously selected whole generation with live health re-anchored to its identity/clock; beyond that budget it is held with `v9-public-materialization-pending`. Cold keys return unavailable with that reason. Public reads never repair/decode the canonical cohort. Heavy's `:38` `v9SupplyAttributionOffset` slot opportunistically runs D1-only `recoverSafetyScoreV9PublicMaterialization` under the shared V9 memory lease before attribution (capped to preserve attribution's 60 s floor, skipping generations that already failed recovery, and isolating errors so attribution still runs), cutting deferred-materialization lag from 30 min to 16 min without adding a trigger. Heavy's `:52` second chance recovers pending materialization when this hour is accepted, or when that generation has no recorded failed recovery. After a failed recovery, later holding hours compute normally instead of retrying that generation indefinitely. Recovery retains the existing memory lease and deadline and computes no candidate; `:22` never retries the prior generation. `worker/src/lib/safety-score-v9/publication-materialization.ts` owns admission, integrity and heavy-only recovery.

### Safety Score V9 Queue continuations (ADR-26)

[ADR-26](./architecture.md#adr-26) admits a heavy-only (`stablecoin-heavy`) bounded Queue continuation contract on `pharos-v9-continuation` (with diagnostic-only `pharos-v9-continuation-dlq`, `max_batch_size = 1`, `max_batch_timeout = 0`, `max_concurrency = 1`, `max_retries = 3`, `retry_delay = 60`), gated by `WORKER_V9_QUEUE_MODE = "on" | "off"`. It is strictly scoped to dependency-chunked Safety Score V9 evaluation, single atomic D1 commit, and decoupled streaming public/site materialization; it adds `+0` cron triggers and `0/6` external fetches, and the V9 Workflow pilot remains terminally retired.

**Release 1 / Release 2 split:** Release 1 landed migration `0321_v9_eval_staging.sql`, raised reader materialization caps (`24 MiB` public / `96 MiB` aggregate site representations), and inert `WORKER_V9_QUEUE_MODE = "off"`. Release 2 adds the heavy `V9_CONTINUATION_QUEUE` producer/consumer bindings, heavy `queue()` handler (`worker/src/handlers/v9-continuation.ts`), four-stage chunked pipeline (`worker/src/lib/safety-score-v9/chunked-eval-*`), non-cron `2/6` budget for a Queue send that can overlap an R2 archive `put()` handed to `waitUntil()` (`V9_CONTINUATION_CONNECTION_BUDGET` reported by `check:cron-connections`), Pages `24 MiB` upstream proxy response cap (`functions/lib/upstream-proxy.ts`), CI `wrangler queues info` preflights, and weekly account-state drift checks; heavy `WORKER_V9_QUEUE_MODE = "on"` was activated at the 397-asset cap for the production soak, and supply attribution (`:23`/`:53`) yields while a `v9_eval_runs` row for the current hour's publication slot (including `:22`-seeded chains resumed at `:52`) remains `state = 'active'`. [Safety Score V9 Queue Provisioning](./deployment-process.md#safety-score-v9-queue-provisioning) owns operator provisioning, `wrangler queues info` preflights, rollout, and `WORKER_V9_QUEUE_MODE = "off"` rollback. Release 3 (Owner Decision D2, 2026-12-04) raised the caps to 640 catalog / 450 active in Queue mode while monolithic `"off"` stays at 397 active (Decision A6); the 2026-12-05 `"off"` rollback drill and restoration receipts are in [Safety Score V9 Queue Provisioning](./deployment-process.md#safety-score-v9-queue-provisioning).

**Stage protocol:** Seed pins one immutable run clock (`clockSec`), source/input generations and evaluator/registry identity, streams canonical facts through the digest and retains compact planning metadata. Eval recompiles its dependency-ordered slice of the staged input. Commit verifies the live baseline against the pinned generation and digest, then accepts the complete publication in one batch; every stage uses the run clock and pinned evaluator build.

A handoff validates and sends on separate budgets inside the drain deadline and records `validationDurationMs` and `sendAttempts`.

Heavy validates the queue, batch size, message and mode before fetching the R2 catalog or importing the evaluator. Each consumer takes a fresh event-entry absolute deadline before handler imports, the shared `worker-memory-lane:safety-score-v9` lease with heartbeat, the `v9_eval_queue_executions` delivery ledger and CAS fencing against `v9_eval_runs`; delivery IDs and DLQ rows never authorize execution. Readers see only the single atomic publication commit and atomic materialization pointer swap. Semantic failures and exhausted retries fall back to the unchanged `:52` second-chance and `:38` materialization-piggyback crons; observed post-deploy production runs (`ops:cron-delivery`, `ops:worker-memory`), not local tests, are acceptance evidence.

**Staging retention and pruning:** `v9_eval_chunks` stores bounded run-owned staging blobs (`<=512 KiB` per row) excluded from independent age pruning in `shared/lib/retention-policy.ts`; blobs are pruned conditionally under run-ownership fencing on selection/supersession/failure, swept after `>1h` at Seed/`:52`, cleaned up on `WORKER_V9_QUEUE_MODE = "off"` rollback, and cascade-deleted from `v9_eval_runs`. Interrupted or failed Queue deliveries reclaim their stage across `max_retries = 3` while the run has not advanced, fail closed on `worker_version` or `evaluation_build_digest` drift, and emit machine-readable reasons on stale/off-mode acks. Queue commit writes idempotent `cron_runs`, `worker_producer_history`, `worker_producer_heads`, and `surface_publication_generations` productivity evidence anchored to the publication clock (never `cron_slot_executions`). Terminal `v9_eval_runs` (`completed`, `failed`, `superseded`) and finished `v9_eval_queue_executions` retain 14 days via daily `prune-cron-history` under small-table bounded limits; active rows (`finished_at IS NULL`) are never age-pruned.

## Module Initialization


Escape non-ASCII Worker source (`\uXXXX`), including regex literals: raw code units above U+00FF double retained V8 source, and even Latin-1 UTF-8 can retain two-byte source. `check:worker-package` enforces the Latin-1 guard, not peak-memory acceptance.

Derive Env/credentials per invocation, never during module initialization. Import API-key owner leaves directly, keeping admin mutation code outside eager HTTP gates. Inventory isolate state; redemption joins stay run-local and immutable, never globally clock-keyed.

RPC inventory is static, not capability: an unavailable required route fails its read without shrinking aggregates. Ten former Dwellir-only chains add a public fallback for latest state only (`DWELLIR_ONLY_PUBLIC_FALLBACKS`). Key/ledger/breaker/chain admission and incumbent order remain; live Dwellir traffic owns `circuit:dwellir-evm` recording and half-open recovery (`worker/src/lib/dwellir-circuit.ts`). HTTP has no native capability. `worker/src/lib/chain-registry.ts` and `shared/lib/dwellir-chains.ts` own pins, credentials, history/finality and re-admission.

Single-URL JSON-RPC transport shares authenticated POST/envelope validation, not provider policy: eligibility, failover/demotion, admission, credits and partial log-context recovery remain caller-owned.

Economic-supply leaf readers retain no pin or result cache. The invocation-local orchestrator owns sequential phases, route rejection names and diagnostics; mandatory finalized-header freshness includes the reserved capture deadline before quantity reads, while optional finalized preference retains its reviewed-lag fallback.

`worker/src/lib/chain-registry.ts`, `worker/src/lib/evm-rpc.ts`, and `worker/src/lib/rpc-provider-budget.ts` own RPC implementation names, cache lifetimes, chain exceptions, decoding, recovery, timestamps, ancestry and capped-log completeness; failures cannot manufacture state.



---

## HTTP Request Handling

### HTTP request handling entry

Select the contract affected by the request path rather than reading the entire HTTP chapter:

- Routing, CORS, and edge caching: `worker/src/handlers/http/request-dispatch.ts`, `worker/src/handlers/http/gates.ts`, and [API Endpoint Authoring](./api-endpoint-authoring.md#source-of-truth).
- Public credentials, rate limits, and attribution: [Worker and API Limits](./worker-and-api-limits.md), `worker/src/lib/api-key-core.ts`, and `worker/src/lib/request-source-attribution.ts`.
- Privileged callers (admin and site-data auth): [Operator Origin Access](./operator-origin-access.md), `worker/src/lib/auth.ts`, and `worker/src/lib/idempotency.ts`.
- Stateful reads, retention, and isolate state: [Isolate-Local State Registry](#isolate-local-state-registry), `shared/lib/retention-policy.ts`, and [`worker/migrations/MANIFEST.md`](../worker/migrations/MANIFEST.md).

The [API reference](./api-reference.md) owns endpoint contracts; the [admin reference](./api-reference-admin.md#admin-endpoint-entry) owns operator-only routes.

[API Endpoint Authoring: Source Of Truth](./api-endpoint-authoring.md#source-of-truth) owns the path/method and auth/cache/site-data metadata inventory; handler modules under `worker/src/handlers/http/` own request-order and handler semantics.

### Compact website transports

Site-only projections retain independent query identities and original producer evidence (`shared/lib/api-endpoints/definitions.ts` marks `publicApiAccess: "site-only"`). Build-only `GET /api/stablecoin-detail-snapshot-inputs` requires the trusted site-proxy credential, bypasses edge caching (`Cache-Control: no-store`), and is excluded from public browser proxies and OpenAPI.

### Isolate-Local State Registry

<!-- ISOLATE-LOCAL-STATE:START -->
This generated inventory covers mutable module state that can survive more than one request in a Worker or Pages Functions isolate. The registry is `shared/lib/isolate-local-state-registry.ts`; its completeness test rejects new unregistered state.

| Source | State | Owner | TTL / reset semantics | Durable truth |
| --- | --- | --- | --- | --- |
| `worker/src/api/badge.ts` | `badgeLogoCache` | Safety Score card badge coin logo cache | Up to 256 coin logo data URIs per isolate (1-hour hit TTL, 5-minute miss TTL, oldest-entry eviction); resets on isolate recycle or deploy. | The registered local logo files served from the Pages site (data/logos.json and public/logos/) are authoritative; misses fall back to a monogram. |
| `worker/src/api/compliance.ts` | `complianceIndexPromise` | Compliance API index | Built once per isolate from the bundled compliance JSON; a failed import clears it so the next request retries. Resets on isolate recycle or deploy. | shared/data/stablecoins/coins.compliance.generated.json in the deployed bundle is authoritative. |
| `worker/src/api/resolve.ts` | `cachedIndex` | Contract-address resolver index | Built once per isolate from the bundled worker runtime registry; resets on isolate recycle or deploy. | The deployed stablecoin registry (contracts and tradedContracts) is authoritative. |
| `worker/src/lib/price-publish-policy.ts` | `contractFillLineageById` | DefiLlama contract fill-default lineage grouping | Built once per isolate from the bundled tracked registry and the static inherited, ERC-4626 and preview-redeem parent maps; resets on isolate recycle or deploy. | The deployed stablecoin registry and authoritative price-source configuration are authoritative; the map only memoizes their connected lineage groups. |
| `shared/lib/client-ip-hash.ts` | `cachedSecret`<br>`cachedKey` | Pages and Worker client-IP hashing | Replaced when the supplied secret changes; otherwise resets on isolate recycle or deploy. | The runtime secret is authoritative; the non-extractable imported key is only a derived cache. |
| `functions/lib/document-security.ts` | `cachedReleaseSalt` | Pages edge-cache release salt | One validated salt per isolate, reset on deploy or recycle; failed reads retry. | Export's `__pharos_csp.json` supplies deterministic `releaseSalt`. |
| `functions/lib/request-attribution.ts` | `siteDataRequestRecorder` | Pages site-data attribution | Selected events batch up to 50 entries after a request-owned 10ms delay; all state resets with the isolate. Daily bounded retention owns pruning. | D1 site_data_request_samples rows are authoritative; unselected events are not buffered. |
| `functions/selector-snapshot/[[path]].ts` | `postTimestampsByIpHash` | Selector snapshot POST limiter | 60-second sliding window, 10 requests per IP hash, capped at 5,000 tracked hashes; resets with the isolate. | The D1 daily quota reservation is authoritative; this is a best-effort local throttle. |
| `functions/lib/site-data-rate-limit.ts` | `siteDataRequestTimestampsByIpHash` | Pages site-data read limiter | 60-second sliding window, 600 requests per hashed client network, capped at 5,000 tracked hashes; resets with the isolate. | No durable counter: this is a best-effort local read throttle; Worker edge caching and the lane secret remain authoritative. |
| `functions/lib/social-scorecard.ts` | `createTimestampsByNetworkHash` | Dated-scorecard creation burst limiter | 60-second sliding window, 10 attempts per hashed client network, capped at 5,000 tracked hashes; resets with the isolate. | The D1 daily scorecard quota is authoritative; this is a best-effort throttle before capture. |
| `shared/lib/cloudflare-access-jwt.ts` | `jwksCache` | Cloudflare Access JWT verification | One-hour TTL per Access team domain; resets with the isolate. | The Cloudflare Access JWKS endpoint and each presented JWT remain authoritative. |
| `shared/lib/editorial-style.ts` | `COMPILED` | Editorial style scanner | One compiled RegExp array per policy rule until isolate recycle; the policy is a build-time constant. | The fenced policy in docs/editorial-style.md and its generated module are authoritative; the cache only avoids recompiling fixed patterns. |
| `shared/lib/format.ts` | `decimalFormatterCache` | Shared decimal formatting | One Intl.NumberFormat per requested digit-range pair until isolate recycle. | Formatting inputs and locale options are authoritative; cached formatters carry no business state. |
| `shared/lib/iana-local-time.ts` | `localFormatterCache` | IANA local-time scheduling helpers | At most 256 Intl.DateTimeFormat entries with case-insensitive timezone keys and oldest-entry eviction; unrecognized zones are never cached. | The subscriber timezone in D1 and the runtime timezone database are authoritative; cached formatters carry no business state. |
| `shared/lib/peg-utils.ts` | `closureCache` | Peg reference closure intervals | One interval list per reference market, reused for the same end time when the requested start is covered; resets with the isolate. | The shared reference session calendar and requested time range are authoritative; cached intervals only avoid recomputing closure windows. |
| `shared/lib/safety-score-v9/compile.ts` | `validatedCompiledFactSets`<br>`validatedAssetFacts` | Safety Score V9 fact compilation | Weak object-identity markers for frozen admitted assets and compiled sets; entries are garbage-collectable and disappear on isolate recycle. | Validated fact inputs and their digest are authoritative; markers only prove local admission/compilation and never bypass cohort/reference validation. |
| `shared/lib/safety-score-v9/fact-shard.ts` | `factShardsByView` | Safety Score V9 publication fact shards | Weak immutable-view keys; shard entries disappear with their invocation-owned views. Decoded facts use a separate invocation-local one-asset cache. | Fully admitted immutable asset values and the unchanged canonical fact-set digest remain authoritative; the index only reuses private compressed bytes and cannot retain prior generations. |
| `shared/lib/safety-score-v9/exit-execution.ts` | `bundledReviewIndexes` | Safety Score V9 execution review lookup | WeakMap keyed by the bundled review array, reset on isolate recycle. | Only the bundled execution review registry supplies digest aliases. Each certificate checks policy, identity and clocks independently. |
| `shared/lib/safety-score-v9/formula.ts` | `validatedScoringInputs` | Safety Score V9 immutable scoring-input validation | Weak object-identity markers for frozen validated scoring inputs; entries are garbage-collectable and disappear on isolate recycle. | Each immutable scoring input and validated policy envelope are authoritative; the WeakSet only avoids repeated validation of the same locally admitted object, retains no input data, and cannot transfer admission between distinct requests' objects. |
| `shared/lib/safety-score-v9/policy.ts` | `validatedPolicyEnvelopes`<br>`policyChainMaturityIdentities` | Safety Score V9 policy validation and chain-maturity identity | Weak object-identity markers; entries are garbage-collectable and disappear on isolate recycle. | The validated policy envelope, digest, and captured chain-maturity resolution identity are authoritative; the weak collections only attest local validation and preserve identity lookup. |
| `worker/src/lib/safety-score-v9/fact-set-schema.ts` | `admittedExtensionAssets` | Safety Score V9 immutable extension-asset admission | Weak object-identity brands for strictly admitted frozen extension assets; entries are garbage-collectable and disappear on isolate recycle. | Strictly validated immutable extension assets are authoritative; this per-isolate WeakSet only tags already-validated frozen objects, retains no asset data, and cannot leak cross-request data or transfer admission to a different object. |
| `worker/src/lib/safety-score-v9/fact-set-exit.ts` | `executionPolicies`<br>`executionReviews` | Safety Score V9 exit-route policy and execution-review admission | WeakMaps keyed by immutable fixed-input and policy object identities; capture-scoped entries are garbage-collectable, the default policy retains only its fixed reviewed registry, and all entries reset with the isolate. | The exact fixed input, evidence clock, validated methodology policy and bundled execution reviews are authoritative. Policy reuse also checks the input clock; distinct input/policy objects cannot inherit cached admission, so no cross-request history grows or stale capture is reused. |
| `worker/src/telegram/webhook/telegram-webhook.ts` | `lastMissingBotTokenWarnAtMs` | Telegram webhook missing-token telemetry | Suppresses repeat warnings for 60 seconds; resets with the isolate. | The current TELEGRAM_BOT_TOKEN binding is authoritative; this timestamp only limits duplicate warning logs. |
| `worker/src/lib/og-render.ts` | `wasmInitialization`<br>`scorecardMeasurer` | OG-image WASM initialization and scorecard text measurer | One shared promise each per isolate; cleared after a failure or isolate recycle. | The bundled WASM modules and font files are authoritative; the promises only coalesce initialization work. |
| `worker/src/lib/og-harfbuzz.ts` | `freeRegistered` | OG-image HarfBuzz loader | Set once when hbjs registers its free() callback on this isolate's HarfBuzz instance; resets with the isolate. | The bundled harfbuzzjs module is authoritative; the flag only routes that one registration to HarfBuzz's exported free(). |
| `worker/src/api/stablecoin-detail.ts` | `detailRefreshesInFlight` | Stablecoin-detail refresh | One promise per detail cache key until it settles, then deleted; resets with the isolate. | D1 detail cache rows and circuit-breaker state are authoritative across isolates. |
| `worker/src/api/stablecoin-detail/defillama.ts` | `detailMaterializationBudget` | DefiLlama detail materialization | One active fetch/normalize operation per isolate; waiters expire after 12 seconds, allocations release on settlement, and state resets with the isolate or the detail test reset hook. | D1 detail cache rows and provider circuit state are authoritative; this gate only bounds simultaneous body materialization. |
| `worker/src/cron/dex-discovery/crawl-cosmos-pools.ts` | `cosmosRequestState` | Cosmos DEX discovery pacing | One last-request timestamp enforcing a 400ms pacing floor inside a discovery run; resets with the isolate and via the test-only reset hook. | Upstream Osmosis and Noble rate limits are authoritative; this state only spaces requests within one isolate. |
| `worker/src/cron/dex-discovery/crawl-horizon-pools.ts` | `horizonRequestState` | Stellar Horizon discovery pacing | One last-request timestamp enforcing the ~1s Horizon pacing floor inside a single discovery run; resets with the isolate and via the test-only reset hook. | Horizon's server-side rate limit is authoritative; this state only spaces requests within one isolate to stay under it. |
| `worker/src/telegram/common/quiet-hours.ts` | `quietHoursTzFallbackLastLoggedAt` | Telegram quiet-hours telemetry | One fallback-log timestamp per timezone with a one-hour suppression window; resets with the isolate. | Runtime timezone resolution is authoritative; this state only suppresses duplicate logs. |
| `worker/src/handlers/http/gates.ts` | `LOGGED_ENV_ISSUES` | Worker environment validation | One logged entry per finite environment-contract issue code until isolate recycle. | The current Env bindings and validateWorkerEnvContract() result are authoritative. |
| `worker/src/handlers/http/gates.ts` | `siteSessionLogWindow` | Site-session gate diagnostics | One minute window caps all detail events at 60 per UTC minute per isolate (valid sampled 1 in 16), plus finite outcome counters per mode; the next active minute emits one exact prior-window summary. Resets on rollover or isolate recycle. | Current signed token, Env mode and native rate-limit binding results are authoritative; counters bound detail logs and retain unsampled decision totals for the current isolate minute only. |
| `worker/src/handlers/http/gates.ts` | `OG_IMAGE_RATE_LIMIT_OUTAGE_LOGGED` | OG image and badge rate limiter | One warn log per route and isolate for a missing or failing OG_IMAGE_RATE_LIMIT binding; resets on isolate recycle. | The OG and badge lanes never fail closed: readers are served regardless, and the set only bounds logging, never admission. |
| `worker/src/handlers/http/gates.ts` | `MCP_PLAN_DENIED_RESPONSES` | MCP per-tool plan denial response brand | WeakSet keyed by individual Response objects created during a single request; entries are garbage-collectable once the response finishes and reset with the isolate. | Current authenticated API key plan and MCP tool entitlement metadata are authoritative; the WeakSet only tags a response so request-dispatch skips monthly quota accounting. |
| `worker/src/lib/api-key-rate-limit.ts` | `lastMonthlyQuotaWarnMinute`<br>`monthlyUsageReadsInFlight` | API-key monthly quota fail-open logging and read coalescing | One warn log per UTC minute per isolate for unavailable monthly usage evidence; one shared in-flight usage read per key and UTC month, cleared when it settles; resets on isolate recycle. | D1 api_key_monthly_usage and the per-key quota are authoritative; the flags only bound logging and deduplicate concurrent reads, never admission. |
| `functions/_site-data/session.ts` | `sessionRequestTimestampsByNetworkHash` | Pages site-session issuance limiter | Sliding 60-second windows admit 10 attempts per hashed client network; capped at 5,000 tracked hashes and reset on isolate recycle or test reset. | Current caller admission and Turnstile verification remain authoritative; this isolate-local limiter is best-effort abuse control only. |
| `worker/src/lib/api-cache-read.ts` | `_cacheRead` | Persisted-cache JSON diagnostics | At most 256 LRU parse-failure contexts; resets with the isolate. | The D1 cache payload is authoritative; counters are diagnostic only. |
| `worker/src/lib/cache-json.ts` | `SHARED_JSON_PARSES` | Request-local shared cache-row JSON parse | WeakMap keyed by a cache-row object opted in with shareCachedJsonParse(); entries are garbage-collectable with that request-local row and reset with the isolate. | The D1 cache row is authoritative; each decoder still applies its own normalizer and admission to the shared parsed value. |
| `worker/src/lib/api-key-core.ts` | `_ak` | API-key authentication and fallback limiting | Key lookups are fresh for 5 seconds (2,048 entries); usage, fallback limiter, lookup-block, D1 over-quota, monthly usage and monthly usage read-failure memo maps cap at 4,096 entries. Lookup blocks expire at the minute boundary; over-quota memos apply only to the same minute and a limit below the observed count; monthly usage memos are fresh for 300 seconds within the same UTC month and failed reads block re-reads for up to 60 seconds or until UTC month rollover; all reset with the isolate. | D1 API-key, rate-limit, last-used and api_key_monthly_usage rows are authoritative; lookup blocks reuse native limiter rejection, over-quota memos reuse only D1-confirmed rejection, monthly usage memos only reuse the memoized rollup row, and local fallback limiting is emergency-only. |
| `worker/src/lib/auth.ts` | `timingSafeCompareKeyPromise` | Timing-safe comparison | One non-extractable HMAC key per isolate, regenerated after isolate recycle. | The compared request values remain authoritative; the key is only a local comparison primitive. |
| `worker/src/lib/auth.ts` | `VERIFIED_OPS_API_ACCESS` | Ops-api Access verdict forwarding | WeakMap keyed by the routed Request that applyOpsApiAccessActor() constructs; entries are garbage-collectable with that request and reset with the isolate. | The presented Access JWT and current Access env are authoritative; host, header and env preconditions are rechecked on every read and any other request object is verified from scratch. |
| `worker/src/lib/circuit-breaker.ts` | `circuitRecordCacheByDb` | Provider circuit breaker | Weakly keyed by D1 binding; records have a 5-second memo TTL and reset with the isolate. | D1 cache circuit records are authoritative. |
| `worker/src/lib/cron-logger.ts` | `cronFailureCounts` | Cron failure logging | One in-memory count per job until isolate recycle. | cron_runs and durable cron-event records are authoritative; counts only tune log severity. |
| `worker/src/lib/request-source-attribution.ts` | `workerRequestRecorder`<br>`apiKeyRequestRecorder`<br>`apiKeyMonthlyUsageRecorder` | Worker request attribution | Each recorder batches up to 50 entries after a request-owned 10ms delay; all state resets with the isolate. Daily bounded retention owns source and per-key pruning; the monthly rollup keeps 400 days. | D1 api_request_source_samples, api_key_request_stats and api_key_monthly_usage rows are authoritative. |
| `worker/src/lib/safety-score-v9/fact-set.ts` | `materializedExtensions` | Safety Score V9 extension materialization | Weak object-identity marker; entries are garbage-collectable and disappear on isolate recycle. | Schema-validated extension input is authoritative; the marker only records local materialization. |
| `worker/src/lib/status-reliability-shared.ts` | `LOGGED_STATUS_PERSISTENCE_FAILURES` | Status persistence logging | Capped at 200 code-operation keys and resets with the isolate. | D1 status state, transitions, and probe rows are authoritative; this is log-noise suppression only. |
| `worker/src/telegram/common/log.ts` | `invalidSecretWindowStartedAt`<br>`invalidSecretWindowCount`<br>`missingSecretWindowStartedAt`<br>`missingSecretWindowCount` | Telegram webhook secret telemetry | Two secret-attempt windows reset after SECRET_AUTH_SPIKE_WINDOW_MS or isolate recycle. | Webhook authentication is evaluated from current request and Env secrets; counters only sample logs. |
| `worker/src/cron/reserve-adapters/request.ts` | `requestCacheStates` | Live-reserve adapter request cache | WeakMap keyed by each run's requestCache Map; LRU byte accounting lives only as long as the run's cache object and resets with the isolate. | Issuer endpoints are authoritative; cached bodies are per-run fetch dedup only, bounded to a 16 MiB budget. |
| `worker/src/cron/dex-liquidity/execution-target-factories.ts` | `candidateIndexes` | QuoterV2 execution-target candidate index | WeakMap keyed by each run's completed uniV3ExecutionCandidates map; indexes live only as long as that map object and reset with the isolate. | The run's source-stage candidate map is authoritative; the index only avoids rescanning it per pool. |
| `worker/src/lib/chain-registry.ts` | `RPC_AUTH_BY_ORIGIN` | RPC provider auth routing (Alchemy bearer, Dwellir X-Api-Key) | Repopulated by buildAlchemyRpcUrl/buildChainRpcs calls that supply a key and resets with the isolate; Dwellir entries are never cleared in-isolate, so a build without the key cannot break a concurrent scheduled slot. | Env ALCHEMY_API_KEY and DWELLIR_API_KEY are authoritative; the map only pairs key-free origins with their auth header. |
| `worker/src/lib/rpc-provider-budget.ts` | `pendingDwellirCredits` | Dwellir EVM/native credit accounting | Credits accumulate by usage-observation UTC month until flushDwellirCredits() drains each bucket through a successful month-ledger compare-and-swap; failed drains restore the same bucket alongside concurrent usage. Isolate recycle drops the remainder. | The cache-table row rpc:dwellir:credits:v1:<YYYY-MM> is authoritative; pending month buckets are per-isolate write buffers only. |
| `worker/src/telegram/mini-app/mini-app-auth.ts` | `warnedNovelMiniAppChatTypes` | Telegram Mini App auth telemetry | One warning per novel chat_type until isolate recycle. | Signed Telegram initData and current request fields are authoritative; this only suppresses duplicate logs. |
| `worker/src/lib/evm-rpc.ts` | `demotedSupplementalRpcOriginsByRun` | EVM RPC Dwellir run-local failover | WeakMap keyed by each run's chainRpcs Map; demoted origins live only as long as that map object and are garbage-collectable, then reset with the isolate. | None: Dwellir origins are demoted within a single run at any placement; incumbent endpoints are never demoted, and no read result depends on it. |
| `worker/src/handlers/scheduled/context.ts` | `dwellirEnablementByChainRpcs` | Scheduled-runtime Dwellir EVM/native admission | WeakMap keyed by each scheduled runtime's chainRpcs Map; memoizes one shared EVM/native budget + circuit admission per runtime and dies with that map object or the isolate. | The Dwellir credit ledger row and the dwellir-evm circuit row are authoritative; the memo only prevents repeat reads within one runtime. |
| `worker/src/lib/mint-burn-pipeline/scan-coverage.ts` | `fingerprintCache` | Mint/burn scan-proof fingerprints | WeakMap keyed by config object; serialized source changes invalidate an entry, and entries disappear with the config object or isolate. | Current config source fields determine the fingerprint; durable D1 scan-coverage rows remain authoritative for proof. The cache only avoids hashing unchanged serialized source. |
| `worker/src/lib/live-reserves/store-history-read.ts` | `reliabilityRollups` | Reserve sync reliability rollup | Last computed rollup per window; a newer D1 memo replaces the local one, and everything resets with the isolate. | The D1 cache rows reserve-sync-reliability-rollup:v1 (memo with computedAt) and its refresh-attempt marker are authoritative; the marker's atomic claim, not this state, limits refreshes to one per hour across isolates. |
| `worker/src/lib/redemption-backstops-store.ts` | `admittedRedemptionBackstopRunsByDb` | Redemption backstop run admission cache | WeakMap keyed by D1 binding holding at most 5 positively admitted completed run IDs with oldest-entry eviction; full-scan census failure or row-decode failure evicts the run ID, and all entries reset with the isolate. | Completed immutable rows in redemption_backstop_runs and redemption_backstop_run_rows are authoritative; the cache only skips repeating full-run row censuses for already-admitted completed runs. |
| `worker/src/api/yield-rankings-cache.ts` | `lastRecordedYieldCohortExpiryByDb` | Yield coin cohort expiry breadcrumb | WeakMap keyed by D1 binding storing the last UTC second a yield-cohort expiry breadcrumb was written; throttles duplicate diagnostic writes within one second and resets with the isolate. | D1 cache row yield-rankings-coin-cohort-last-expiry and the fail-closed 503 cohort expiry check are authoritative; this memo only coalesces diagnostic breadcrumb writes. |
| `worker/src/cron/reserve-adapters/erc4626-capacity-morpho.ts` | `morphoRateLimitedRuns`<br>`morphoRateLimitLoadPromises`<br>`morphoDirectoryFailureRuns` | Morpho Read API per-run rate-limit and directory failure memo | WeakMaps keyed by each reserve-sync run's requestCache or AdapterContext; entries live only for that run and reset with the isolate. | D1 cache row morpho:rate-limited and live Morpho Read API responses are authoritative; these WeakMaps only short-circuit repeat Morpho calls within one run. |
| `worker/src/api/mcp.ts` | `mcpToolManifest` | MCP tools/list manifest | Built lazily once per isolate from the static MCP_TOOL_DEFINITIONS JSON Schemas; resets on isolate recycle or deploy. | The deployed MCP_TOOL_DEFINITIONS and their zod argument parsers are authoritative; the manifest only memoizes their JSON Schema rendering. |
| `worker/src/lib/blacklist-summary-service.ts` | `backgroundBlacklistSummaryRebuilds` | Blacklist summary stale-while-rebuild coalescer | WeakMap keyed by D1 binding holding at most one in-flight background stale-generation rebuild; the entry is removed when that rebuild settles and resets with the isolate. | The D1 blacklist summary snapshot and its rebuild claim are authoritative; this map only coalesces duplicate background rebuilds within one isolate. |
| `worker/src/lib/idempotency.ts` | `PRE_EXECUTION_RETRYABLE_RESPONSES` | Admin idempotency pre-execution response tagger | WeakSet keyed by in-flight Response instances returned before action execution starts; entries are garbage-collected when the request ends and never span requests. | The admin_idempotency_keys D1 reservation row is authoritative; this WeakSet only signals runIdempotentAction to release a reservation on pre-execution rejections without adding a public HTTP header. |

All entries are isolate-local: they are not shared across isolates and reset on a cold start, deployment, or isolate recycle. They are optimization, local-coordination, or diagnostic aids only; durable correctness must come from D1, request inputs, configured bindings, or upstream provider responses.
<!-- ISOLATE-LOCAL-STATE:END -->

One of those entries has a durable cross-isolate counterpart. `detailRefreshesInFlight` only deduplicates refreshes inside a single isolate, so concurrent refreshes of the same coin in different isolates are fenced through the `detail_cache_write_generations` table (`worker/src/lib/detail-cache-generation.ts`): each refresh bumps that coin's `generation` and takes a `claim_owner`, and the `detail:<id>` cache upsert only applies while that exact generation and owner are still current. A slower refresh that lost the race writes nothing and logs `stablecoin_detail.cache_write_superseded`; last claim wins, not last finisher, so a detail page that appears not to refresh may be a repeatedly superseded slow path rather than a failed write.


### Completed D1 Schema Cleanup

The canonical operated-cleanup history, current production removals, rollback limits, and deferred queue live in [`worker/migrations/MANIFEST.md`](../worker/migrations/MANIFEST.md#completed-destructive-cleanup-operations). Do not duplicate that inventory here. Destructive cleanup remains outside the normal migration path and requires production backup/Time Travel verification, fresh zero-use evidence, and a dedicated operated rollout after compatible Worker code has soaked.


<!-- GENERATED-START: scheduled-task-topology -->
<!-- Generated by scripts/maintenance/generate-cron-doc-view.ts. Do not edit by hand. -->

## Scheduled Task Topology

For a simple job joining an existing lane, there are at most four authoritative production edits:

1. Implement the job under `worker/src/cron/` using the existing domain family.
2. Bind it in the existing lane handler under `worker/src/handlers/scheduled/`; keep lazy runner imports lazy.
3. Declare the job once with its `slots` and `maxConnections` in `shared/lib/cron-jobs.ts`. Put the primary slot first. Budget-only work uses the same format.
4. Add it to the chain or side stage in `shared/lib/scheduled-runner-registry/slot-plans.ts`. Declare exceptional timeout, lease or due metadata in that slot's `taskPolicies`.

Descriptors supply the default 300-second timeout, TTL-derived lease behavior and every-occurrence due policy. Timeout clipping and lease TTL calculation remain runtime concerns; the timeout column is the configured cap, not extra slot time. Side stages retain their own execution/admission policy and are not automatically leased or timed by the scheduled wrapper.

Add focused tests and owning domain documentation, then regenerate this view with `node --import tsx scripts/maintenance/generate-cron-doc-view.ts`. These evidence/generated edits are not additional production authorities. New lanes, expressions or shared identities require their existing cadence, deployment and capacity review; they are not the simple-job path.

The registry-iterating scheduled-runner contract tests check descriptor coverage, timeout/lease metadata and due policies; `check:cron-sync`, `check:cron-connections` and the `cron-doc-view` generated-artifact check enforce deployment, capacity and documentation parity.

Chain/task positions below are one-based. Separate chains run independently; tasks within each chain are ordered. Lease overrides show heartbeat seconds / consecutive renewal failures; defaults remain in `worker/src/lib/cron-lease-primitives.ts`.

| Logical slot key | Job | Execution position | Producer kind | Connections | Timeout (s) | Lease overrides (s / failures) | Due policy |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `quarterHourly` | `sync-fx-rates` | chain 1, task 1 | scheduled-job | 3 | 300 | TTL-derived defaults | every occurrence |
| `quarterHourly` | `sync-stablecoins` | chain 1, task 2 | scheduled-job | 4 | 480 | 30 / 3 | every occurrence |
| `quarterHourly` | `sync-yield-supplemental` | chain 1, task 3 | scheduled-job | 3 | 720 | 30 / 3 | admission evidence required |
| `quarterHourly` | `snapshot-supply` | chain 1, task 4 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `quarterHourly` | `snapshot-chain-supply` | chain 1, task 5 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `quarterHourly` | `snapshot-psi` | chain 1, task 6 | scheduled-job | 0 | 300 | TTL-derived defaults | admission evidence required |
| `quarterHourly` | `snapshot-public-dataset` | chain 1, task 7 | scheduled-job | 0 | 600 | 30 / 3 | admission evidence required |
| `v9SupplyAttributionOffset` | `sync-v9-supply-attribution` | chain 1, task 1 | scheduled-job | 3 | 300 | 30 / 3 | every occurrence |
| `v9SupplyAttributionOffset` | `cron-liveness-kick` | side stage, task 1 | budget-only | 1 | 300 | not leased by the scheduled wrapper | every occurrence |
| `depegResolverOffset` | `compute-depeg-resolver` | chain 1, task 1 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `v9PublicationOffset` | `compute-safety-score-v9` | chain 1, task 1 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `statusSelfCheckOffset` | `data-invariant-canary` | chain 1, task 1 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `statusSelfCheckOffset` | `cron-sentinel` | chain 1, task 2 | scheduled-job | 1 | 780 | 30 / 3 | every occurrence |
| `statusSelfCheckOffset` | `status-self-check` | chain 1, task 3 | scheduled-job | 2 | 300 | TTL-derived defaults | every occurrence |
| `statusSelfCheckOffset` | `price-corroboration` | side stage, task 1 | budget-only | 4 | 300 | not leased by the scheduled wrapper | every occurrence |
| `sixHourlyBlacklist` | `sync-blacklist` | chain 1, task 1 | scheduled-job | 1 | 720 | 30 / 3 | every occurrence |
| `halfHourlyMintBurnCritical` | `sync-mint-burn` | chain 1, task 1 | scheduled-job | 3 | 600 | 30 / 3 | every occurrence |
| `twoHourlyDexDiscovery` | `sync-dex-discovery` | chain 1, task 1 | scheduled-job | 2 | 780 | 30 / 3 | every occurrence |
| `halfHourlyMintBurnExtended` | `sync-mint-burn-extended` | chain 1, task 1 | scheduled-job | 3 | 600 | 30 / 3 | every occurrence |
| `halfHourlyMeasuredExecution` | `sync-cl-exit-depth` | chain 1, task 1 | scheduled-job | 3 | 540 | 30 / 3 | every occurrence |
| `halfHourlyMeasuredExecutionSupplemental` | `sync-cl-exit-depth` | chain 1, task 1 | scheduled-job | 3 | 540 | 30 / 3 | every occurrence |
| `halfHourlyOffset` | `sync-dex-liquidity-stage` | chain 1, task 1 | scheduled-job | 4 | 780 | 30 / 3 | every occurrence |
| `halfHourlyChartsOffset` | `sync-dex-liquidity` | chain 1, task 1 | scheduled-job | 4 | 780 | 30 / 3 | every occurrence |
| `halfHourlyChartsOffset` | `cron-sentinel` | chain 1, task 2 | scheduled-job | 1 | 780 | 30 / 3 | DEX publication slot |
| `halfHourlyChartsOffset` | `prepare-safety-score-v9-input` | chain 1, task 3 | scheduled-job | 3 | 300 | TTL-derived defaults | DEX publication slot |
| `halfHourlyChartsOffset` | `sync-stablecoin-charts` | chain 1, task 4 | scheduled-job | 1 | 300 | TTL-derived defaults | every occurrence |
| `dewsPsiOffset` | `compute-dews` | chain 1, task 1 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `dewsPsiOffset` | `stability-index` | chain 1, task 2 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `dewsPsiOffset` | `project-tape` | chain 1, task 3 | scheduled-job | 1 | 300 | TTL-derived defaults | every occurrence |
| `fourHourlyReserveSync` | `sync-live-reserves` | chain 1, task 1 | scheduled-job | 2 | 720 | 30 / 3 | every occurrence |
| `fourHourlyReserveSync` | `sync-redemption-backstops` | chain 1, task 2 | scheduled-job | 3 | 300 | TTL-derived defaults | every occurrence |
| `fourHourlyReserveSync` | `cron-sentinel` | chain 1, task 3 | scheduled-job | 1 | 780 | 30 / 3 | every occurrence |
| `fourHourlyReserveSync` | `sync-kinesis-supply` | chain 2, task 1 | scheduled-job | 1 | 300 | TTL-derived defaults | every occurrence |
| `hourlyYieldSync` | `sync-yield-supplemental` | chain 1, task 1 | scheduled-job | 3 | 720 | 30 / 3 | admission evidence required |
| `hourlyYieldSync` | `fetch-tbill-rate` | chain 1, task 2 | scheduled-job | 1 | 300 | TTL-derived defaults | admission evidence required |
| `hourlyYieldSync` | `sync-yield-data` | chain 1, task 3 | scheduled-job | 3 | 600 | 30 / 3 | every occurrence |
| `fourHourlyYieldSupplemental` | `sync-yield-supplemental` | chain 1, task 1 | scheduled-job | 3 | 720 | 30 / 3 | every occurrence |
| `fiveMinuteTelegramAlerts` | `dispatch-telegram-alerts` | chain 1, task 1 | scheduled-job | 4 | 270 | 30 / 3 | every occurrence |
| `fiveMinuteTelegramAlerts` | `telegram-degradation-watchdog` | chain 1, task 2 | scheduled-job | 1 | 300 | TTL-derived defaults | every occurrence |
| `fiveMinuteTelegramAlerts` | `telegram-pulse-snapshot` | chain 1, task 3 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `fiveMinuteTelegramAlerts` | `telegram-registration-reconciliation` | side stage, task 1 | budget-only | 1 | 300 | not leased by the scheduled wrapper | every occurrence |
| `fiveMinuteReserveRecovery` | `reserve-recovery` | chain 1, task 1 | scheduled-job | 3 | 780 | 30 / 3 | every occurrence |
| `digestTriggerPoll` | `daily-digest` | chain 1, task 1 | scheduled-job | 1 | 840 | 30 / 3 | admission evidence required |
| `digestTriggerPoll` | `weekly-recap` | chain 1, task 2 | scheduled-job | 1 | 840 | 30 / 3 | admission evidence required |
| `digestTriggerPoll` | `telegram-digest-outbox-drain` | side stage, task 1 | budget-only | 1 | 300 | not leased by the scheduled wrapper | every occurrence |
| `digestTriggerPoll` | `safety-map-producer-kick` | side stage, task 2 | budget-only | 1 | 300 | not leased by the scheduled wrapper | every occurrence |
| `digestTriggerPoll` | `cron-liveness-kick` | side stage, task 3 | budget-only | 1 | 300 | not leased by the scheduled wrapper | every occurrence |
| `digestTriggerPoll` | `digest-trigger-poll` | side stage, task 4 | budget-only | 1 | 300 | not leased by the scheduled wrapper | every occurrence |
| `daily0300Utc` | `prune-status-probe-runs` | chain 1, task 1 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `daily0300Utc` | `prune-cron-history` | chain 1, task 2 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `daily0300Utc` | `prune-detail-cache` | chain 1, task 3 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `daily0300Utc` | `telegram-inactive-cleanup` | chain 1, task 4 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `daily0300Utc` | `telegram-retention-cleanup` | chain 1, task 5 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `daily0300Utc` | `cron-sentinel` | chain 1, task 6 | scheduled-job | 1 | 780 | 30 / 3 | every occurrence |
| `daily0800Utc` | `snapshot-supply` | chain 1, task 1 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `daily0800Utc` | `snapshot-safety-grade-history` | chain 2, task 1 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `daily0800Utc` | `snapshot-psi` | chain 2, task 2 | scheduled-job | 0 | 300 | TTL-derived defaults | every occurrence |
| `daily0800Utc` | `snapshot-public-dataset` | chain 2, task 3 | scheduled-job | 0 | 600 | 30 / 3 | every occurrence |
| `daily0800Utc` | `fetch-tbill-rate` | chain 3, task 1 | scheduled-job | 1 | 300 | TTL-derived defaults | every occurrence |
| `daily0800Utc` | `sync-usds-status` | chain 3, task 2 | scheduled-job | 1 | 300 | TTL-derived defaults | every occurrence |
| `daily0805Utc` | `daily-digest` | chain 1, task 1 | scheduled-job | 1 | 840 | 30 / 3 | every occurrence |
| `daily0810Utc` | `weekly-recap` | chain 1, task 1 | scheduled-job | 1 | 840 | 30 / 3 | Monday UTC |
| `daily0810Utc` | `sync-cl-exit-depth` | chain 2, task 1 | scheduled-job | 3 | 540 | 30 / 3 | every occurrence |
| `monthlyYieldAudit` | `yield-coverage-audit` | chain 1, task 1 | scheduled-job | 1 | 300 | TTL-derived defaults | every occurrence |

<!-- GENERATED-END: scheduled-task-topology -->

## Cron Scheduling

<!-- GENERATED-START: cron-doc-view -->
<!-- Generated by scripts/maintenance/generate-cron-doc-view.ts. Do not edit by hand. -->

UTC inventory from `shared/lib/cron-jobs.ts`, `shared/lib/cron-cadences.ts`, `shared/lib/scheduled-runner-registry/slot-plans.ts`, `shared/lib/scheduled-runner-registry.ts`, `worker/wrangler.toml` and `worker/wrangler.heavy.toml`. Public = `stablecoin-api`; heavy = private `stablecoin-heavy` (scheduled plans plus the project-tape fetch executor).

Interval / offset are logical-slot seconds, not job freshness or delivery evidence. Aliases can move without changing logical slot identity. The monthly cron owns calendar firing dates.

| Logical slot key | Logical cron | Interval / offset (s) | Physical trigger expression(s) | Worker role |
| --- | --- | --- | --- | --- |
| `quarterHourly` | `*/15 * * * *` | 900 / 0 | `0 * * * *`<br>`15 * * * *`<br>`30 * * * *`<br>`45 * * * *` | public |
| `v9SupplyAttributionOffset` | `8,23,38,53 * * * *` | 900 / 480 | `8 * * * *`<br>`23 * * * *`<br>`38 * * * *`<br>`53 * * * *` | heavy |
| `depegResolverOffset` | `13,28,43,58 * * * *` | 900 / 780 | `13 * * * *`<br>`28 * * * *`<br>`43 * * * *`<br>`58 * * * *` | public |
| `v9PublicationOffset` | `22 * * * *` | 3600 / 1320 | `22 * * * *`<br>`52 * * * *` | heavy |
| `statusSelfCheckOffset` | `9,24,39,54 * * * *` | 900 / 540 | `9 * * * *`<br>`24 * * * *`<br>`39 * * * *`<br>`54 * * * *` | public |
| `sixHourlyBlacklist` | `3 */2 * * *` | 7200 / 180 | `3 */2 * * *` | public |
| `halfHourlyMintBurnCritical` | `4,34 * * * *` | 1800 / 240 | `4 * * * *`<br>`34 * * * *` | public |
| `twoHourlyDexDiscovery` | `6 */6 * * *` | 21600 / 360 | `6 */6 * * *` | public |
| `halfHourlyMintBurnExtended` | `18 * * * *` | 3600 / 1080 | `18 * * * *` | public |
| `halfHourlyMeasuredExecution` | `0,30 * * * *` | 1800 / 0 | `5 * * * *`<br>`35 * * * *` | public |
| `halfHourlyMeasuredExecutionSupplemental` | `15,45 * * * *` | 1800 / 900 | `20 * * * *`<br>`50 * * * *` | public |
| `halfHourlyOffset` | `10 * * * *` | 3600 / 600 | `10 * * * *` | public |
| `halfHourlyChartsOffset` | `16,46 * * * *` | 1800 / 960 | `16 * * * *`<br>`46 * * * *` | heavy |
| `dewsPsiOffset` | `26,56 * * * *` | 1800 / 1560 | `26,56 * * * *` | public |
| `fourHourlyReserveSync` | `11 */4 * * *` | 14400 / 660 | `11 */4 * * *` | public |
| `hourlyYieldSync` | `55 */2 * * *` | 7200 / 3300 | `55 */2 * * *` | public |
| `fourHourlyYieldSupplemental` | `25 */4 * * *` | 14400 / 1500 | `25 */4 * * *` | public |
| `fiveMinuteTelegramAlerts` | `2,7,12,17,22,27,32,37,42,47,52,57 * * * *` | 300 / 120 | `2,7,12,17,22,27,32,37,42,47,52,57 * * * *` | public |
| `fiveMinuteReserveRecovery` | `1,6,11,16,21,26,31,36,41,46,51,56 * * * *` | 300 / 60 | `1,6,11,16,21,26,31,36,41,46,51,56 * * * *` | public |
| `digestTriggerPoll` | `*/5 * * * *` | 300 / 0 | `*/5 * * * *` | public |
| `daily0300Utc` | `0 3 * * *` | 86400 / 10800 | `3 3 * * *` | public |
| `daily0800Utc` | `0 8 * * *` | 86400 / 28800 | `0 8 * * *` | public |
| `daily0805Utc` | `29 8 * * *` | 86400 / 30540 | `29 8 * * *` | public |
| `daily0810Utc` | `33 8 * * *` | 86400 / 30780 | `33 8 * * *` | public |
| `monthlyYieldAudit` | `0 6 1 * *` | 2592000 / 21600 | `0 6 1 * *` | public |

<!-- GENERATED-END: cron-doc-view -->

Cron expressions in both committed Wrangler configs are generated from the shared schedule and role owners with `npm run generate:wrangler-crons`. Only array contents are generated; all other settings stay hand-written. The `wrangler-cron-triggers` artifact check and `check:cron-sync` reject hand-edited cron bytes. Logical schedule keys, physical aliases, status-tracked jobs and connection budgets live in `shared/lib/cron-jobs.ts`; the runner registry builds dispatch chains and Worker ownership from `shared/lib/scheduled-runner-registry/slot-plans.ts`. Hourly aliases preserve logical sub-hourly cadence while using Cloudflare's hourly CPU class. `runScheduledSlotWithFence()` in `worker/src/lib/scheduled-slot-fence.ts` owns claim, heartbeat, takeover and terminal fencing; `scheduled-slot-reconciliation.ts` owns stale child progress/lease cleanup, synthetic run persistence, attempt abandonment and operator event markers (including progress snapshots, child-outcome escalation and owner-aware Worker-version forensics). Each job lists its `slots` once. The first supplies the primary `scheduleKey` and default freshness interval. `SHARED_SCHEDULED_JOB_IDENTITIES` lists the approved multi-slot leases, including the four slots for `cron-sentinel`. The registry rejects missing, duplicate and stale slot budgets.

Under DEC-20261229-3, status displays a shared trigger when any of the job's slots runs multiple tracked jobs across its chains. This includes `daily-digest` through `digestTriggerPoll`. Budget-only work counts toward connection pressure and leaves trigger labels unchanged. Each slot assigns its own connection groups from chain order. The peak is the larger of the sum of parallel chain maxima and the serial side stage, also accounting for any post-settlement Queue send and archive handoff. Run both cron checks after schedule/chain changes.

DEX source construction at `:10` and bounded inline reconstruction at `:16`/`:46` reserve `4/6`: Curve and subgraphs cap chain width at four, direct families run serially with nested peak three, and later quote acquisition uses one connection. The price-only CoinGecko exact-pool pass (`worker/src/cron/dex-liquidity/price-refresh.ts`) selects actual contributors using the publisher's retention/quarantine gates, then refreshes up to 30 addressable priced contributor pools in the merged graph with the stalest pools and networks first, leaving liquidity evidence unchanged. Stage reuse preserves quote clocks.

Slot execution uses ordered stages of serial task chains: chains within a stage run concurrently, and every chain settles before the next stage starts. Canonical bindings derive one stage directly from `plan.jobChains`. Manual reserve stages retain checkpoint filtering and await the reserve head before Kinesis during recovery; Telegram retains its serial critical lane before registration. Chain stop predicates retain not-started terminal records for blocked successors.

Scheduler consumers read producer cadence directly from `CRON_SCHEDULE_CADENCES`: daily snapshot catch-up uses `daily0800Utc.offsetSec`, manual digest retry backoff uses `digestTriggerPoll.intervalSec`, and the two-hourly yield lane's supplemental catch-up uses `fourHourlyYieldSupplemental.intervalSec`. The staleness watchdog uses `CRON_RUNS_RETENTION_SEC` from `shared/lib/retention-policy.ts` to exclude producers whose observation threshold outlives retained history. These authorities do not replace independently reviewed freshness policies such as DEX evidence windows.

Regenerate the schedule inventory and [Scheduled Task Topology](#scheduled-task-topology) with `node --import tsx scripts/maintenance/generate-cron-doc-view.ts`; use `--check` for read-only freshness or select `cron-doc-view` through `check:generated-artifacts`. The generator validates source/Wrangler agreement before writing. `ScheduledTaskDescriptor` in `shared/lib/scheduled-runner-registry.ts` carries configured timeouts, lease overrides and due policies from the existing slot inputs; `worker/src/lib/cron-timeouts.ts` only projects job caps and clips them to the inherited deadline, and the scheduled context consumes descriptor lease options. Implementation names `hourly-dex-source.ts` and `four-hourly-reserves.ts` reflect actual cadence; the durable `halfHourlyOffset` and `fourHourlyReserveSync` schedule keys are unchanged. CPU-class rationale, fencing and incident interpretation remain authored contracts, not inferred from generated tables.

Due Aave-only refreshes follow safe stablecoins publication before snapshots. The full child has a 45-second wall-clock cap and requires 60 seconds of snapshot headroom, within the original slot deadline. Independent-family budgets, triggers and the serial `4/6` peak stay unchanged; [Yield operations](./yield-intelligence-operations.md#slot-context) owns deferral and settlement.

Charts-offset preparation derives the due stablecoins slot from logical time. Its bounded D1 readiness fence (`worker/src/cron/prepare-safety-score-v9-input.ts`) changes no trigger or fetch peak. First-run acceptance: expected-slot publication clock equals captured source, compiler accepts, and mint/burn FTQ stays fresh; a missing/failed source defers without replacing input.

V9 compute returns neutral `v9-capture-already-accepted` before compilation when the capture clock is no newer than `current` publication health's attempt clock, retaining both clocks in metadata. Failed health reads continue through the existing compute path. [Safety Scores](./report-cards.md) and `worker/src/lib/safety-score-v9/publication-store.ts` own this guard; recovery-only `:52` materialization still runs before compute admission.

The critical mint/burn producer also hosts the [daily operator supply invariant](./mint-burn-flows.md#daily-operator-invariant) as a serialized resumable maintenance phase inside its existing request cap; no trigger or concurrent connection is added. The daily `cron-sentinel` reads those durable receipts as source `supply-reconciliation`, sends changed residual/review-suppression findings through operator Telegram, and leaves unsupported/unavailable legs as diagnostics. `prune-cron-history` bounds receipt storage to the shared 95-day horizon.

### Event-entry lifecycle and admission

The shared slot plan determines the required lazy loaders for each Worker and the jobs in each bound chain. `slot-groups.ts` evaluates optional admission checks in chain order. The quarter-hour lane checks snapshot eligibility before cache safety. Telegram, digest polling and reserve sync retain their own state-dependent gates. `lease-wait-policies.ts` bounds waits for sentinel and reserve writers. `observed-budget-task.ts` attaches elapsed time and producer identity to budget-only work.

The manual digest endpoint enqueues an intent through `worker/src/lib/digest-force-run.ts`. The poller claims it inside the job lease through `worker/src/cron/digest/force-run-state.ts`, and each transition compares the stored intent before replacement or deletion. Delivery recovery and scheduled admission stay in the poller.

`runScheduledSlotWithFence()` arms the inherited absolute deadline before the first D1 await, not after claim or child-protocol stamping. Same-key presweeps no longer precede admission; same-slot stale takeover remains CAS-fenced. Mandatory await boundaries recheck expiry before admitting the next stage. Replay keeps the executing event's deadline and its separate producer/source identity.
The default child lease heartbeat is capped at the slot heartbeat interval. Reserve Queue continuations and every sentinel mode use the long-running lease policy.

Decoders must terminate synchronously; ambiguous claim acknowledgements require exact owned-generation readback (`worker/src/lib/scheduled-slot-fence.ts` and `worker/src/lib/scheduled-slot-reconciliation.ts` own mandatory/best-effort await boundaries, bounded settlement, delivery incidents, and the DB-only `digestTriggerPoll` sweep). No continuation grants fresh work time; production reconciliation must meet its two-poll-interval lag requirement outside documented platform/D1 stalls.

### Missed-slot catch-up

Cloudflare delivers cron late, duplicated, cancelled, or not at all. Opt-in lanes in `SLOT_CATCH_UP_POLICIES` (`shared/lib/scheduled-slot-catch-up-policy.ts`; currently `quarterHourly`, `halfHourlyMintBurnCritical`, `dewsPsiOffset`, `hourlyYieldSync` and `twoHourlyDexDiscovery`) get one catch-up per slot. `fourHourlyReserveSync` is excluded: the reserve-recovery lane already sweeps its abandoned slot and replays the checkpoint under the same slot identity, so a catch-up reopen would race that replay. Heavy-Worker lanes (`halfHourlyChartsOffset`, `v9PublicationOffset`) are excluded from public missed-slot catch-up (ADR-26 scopes heavy's Queue consumer strictly to V9 continuations, never missed-slot catch-up).

Instead, the hourly V9 publication's `:52` alias (`V9_PUBLICATION_SECOND_CHANCE`) is a conditional second chance under its own `:52` slot identity: acceptance from the current hour suppresses another compute, independently of materialization. A missing/mismatched generation, checksum or representation version is recovered under the same memory lease if this hour is accepted or no failed recovery is recorded for that generation. A failed recovery never falls through to compute in its invocation; later holding hours compute normally for that same generation. Already-selected bytes from this hour skip neutrally. Otherwise it publishes after a missed, abandoned, skipped, held or failed `:22` (an unreadable health row degrades as `v9-publication-second-chance-unknown`). The `:46` charts tick re-prepares the V9 input when the hour's `:16` capture never committed, so that run gets a fresh capture.

Two hosts check missed slots without fetching. Five-minute `fiveMinuteReserveRecovery` checks first (15 s budget) because `digestTriggerPoll` can itself arrive late. The poll checks after its global sweep. Each considers only the latest slot between grace and the next slot's margin. For cadence I, grace = min(2I/5, 10 min) covers delivery lag and long-runner silence. Margin = min(I/5, 15 min) caps at more than any catch-up task timeout. Both hosts run in every window.

Outside all windows detection reads nothing. Otherwise one batched primary-key query reads due slots and markers (four rows measured for two lanes, about 576 queries/day across both hosts). Armed slots stop there. Only reserve recovery also sweeps a single proven-stale row, including a stalled `reconciling` claim.

Missing `cron_slot_executions` means `never-delivered`. A reconciled `STALE_SLOT_ERROR` means `abandoned`. The forward-only `scheduled-catch-up:<lane>` cache marker permits one hint per slot. Zero-change retries verify the exact claim by readback. Its disposition records `sent`, `send-failed` or `expired`. Late sends cannot overwrite expiry or newer claims. Out-of-window delivery logs a warning.

The hint goes onto the existing public `pharos-reserve-continuation` Queue. The Queue consumer executes each hint in its own invocation under the configured 300 s CPU ceiling. It acknowledges the hint before any work, rechecks the window, and runs the lane's normal runner through `runScheduledSlotWithFence()` under the missed slot's own identity. It inserts a never-delivered row, or CAS-reopens a stale-abandoned terminal exactly once at the next generation. A live or ordinarily finished original always wins, and a late original arriving after the claim sees running/finished and is deduplicated by the ordinary slot fence. The catch-up's controlled deadline is the earlier of the lane's longest task timeout and its next natural slot (`resolveSlotCatchUpDeadlineMs()`). Because the shared consumer has `max_concurrency = 1`, this is also the worst-case latency one catch-up adds to a reserve continuation hint: quarterHourly 9 minutes (cut at its next natural slot), mint/burn critical 10, DEWS/PSI 5 (its default 5-minute task timeout), yield 12 (its supplemental task cap) and DEX discovery 13, each plus the 60-second controlled-error reserve. If every lane misses in overlapping windows, the hints run back to back: at most 49 minutes plus five reserves (54 minutes) of added continuation latency. That delays hints, not reserve progress: the five-minute reserve-recovery cron lane keeps replaying cohort checkpoints throughout. At most one catch-up per lane-slot exists, and the reserve cron fallback stays active.

`check:cron-connections` reports each catch-up lane as a non-cron `slot-catch-up:<lane>` surface carrying that lane's declared peak, because the hint runs as its own single-message invocation. Children keep `producerKind = scheduled-job` on purpose, so a productive catch-up renews producer freshness through the same producer head as the natural run; the `catchUp` metadata, not a producer kind, is what distinguishes it. `catchUp` metadata (trigger, armedAt, armedByInvocationId, claimedAt, `recoveredFrom`) is stamped on the slot row, on every terminal rewrite including stale reconciliation, and on each child's `cron_runs` metadata. The duration watchdog still counts a recovered slot as abandoned. No delivery records worker-version first-seen evidence; that scheduled telemetry is retired. `WORKER_SLOT_CATCH_UP_MODE` is checked in `on`; deploying `off` stops arming and consumes hints neutrally. Cron expressions and cadences are unchanged.

Scheduler measurement semantics and bounded cache pruning are owned by `worker/src/cron/prune-cron-history.ts` and `shared/lib/retention-policy.ts`.

## Shared Database Helpers

**Files:** `worker/src/lib/db.ts` owns generic D1 helpers; `worker/src/lib/db-cache.ts` owns `getCache`, `setCache`, `setCacheIfAbsent` and `setCacheIfNewer`; `worker/src/lib/price-cache.ts` owns `getPriceCache` and `savePriceCache`.

[Inspection](#remote-d1-inspection).

### Cache Table

The baseline migration (`worker/migrations/0000_baseline.sql`) owns the generic `cache` schema; [`worker/migrations/MANIFEST.md`](../worker/migrations/MANIFEST.md) owns lineage. Generic writes use `INSERT ... ON CONFLICT(key) DO UPDATE` (`worker/src/lib/db-cache.ts`). `setCacheIfAbsent()` preserves the first durable clock; `setCacheIfNewer()` admits equal-or-newer timestamps (`existing.updated_at <= runClock`); `getCaches()` deduplicates up to 100 unique keys into one snapshot query and rejects larger calls.

### Multi-key generations

Related cache keys require atomic publication and one-snapshot reads. `persistFxRateState()` (`worker/src/lib/fx-rate-state.ts`) fences `fx-rates` and `fx-rates-meta` together, binding the exact rates payload by SHA-256; `loadFxRateState()` reads both in one `getCaches()` query and verifies matching clocks and digest (`malformed` when unverifiable, never invented provenance).

### FX and metals references

`worker/src/cron/sync-fx-rates.ts` owns FX/metals collection; `worker/src/lib/fx-config.ts` owns currency/provider membership. Quarter-hour triggers claim generation-fenced 30-minute cadence buckets; failed buckets remain retryable while older deliveries skip as `superseded`. References are USD per currency unit (never hardcoded parity).

- **FX sources:** Frankfurter is the ECB/business-daily primary; dated currency-API mirrors cover the secondary/calendar-daily set and full-set recovery (6-hour per-mirror TTL on fresh primary), followed by ExchangeRate-API before eligible carry. Open Exchange Rates reserves one request per open FX hour before breaker admission (`openexchange-rates-observation-rejected` on missing, >2h-old, or >5m-future timestamps). Chainlink overlays batch EUR/GBP/XAU/XAG (Polygon) and JPY (Ethereum) via Multicall3 (freshness + 5% divergence). Full-set fallbacks require every `EXPECTED_FX_PEG_KEYS` fiat peg; partial live fallback degrades with `partial-live-fallback-coverage`.
- **Metals:** Keyless `gold-api.com` (`XAU`/`XAG`) preserves ISO `updatedAt` (rejecting observations newer than run start) with a 20% prior-value delta limit against a fresh incumbent unless confirmed within 5% by a fresh Chainlink round or commodity-peer median (`MIN_PEER_MEDIAN_CONTRIBUTORS = 3`). Failed or divergent spots fall back to fresh commodity-peer medians, then eligible cached metals preserving original observation clocks.
- **Admission & status:** `assessFxPegAdmission()` serves pricing and health. Missing/malformed/mismatched generations, missing source mode/intraday time, or >5-minute-future timestamps never become healthy through cache recency (`fx-metadata-<identity>` or `fx-source-provenance-unknown:<peg>=<reason>`). Cached fallback (`fx_cached_fallback`) is reserved for unavailable live sources with no cadence-valid carry; fresh full-set recovery through OXR/Chainlink exits fallback immediately. Market-closed freezes follow [ADR-45](./architecture.md#adr-45).
- **Historical replay:** Uses `buildCommodityMedianSeriesFromCg()` and monthly `fx-history-secondary:<YYYY-MM>` CAS caches (migrating legacy per-year keys read-only); authoritative historical provider failures preserve existing rows.

## Remote D1 Inspection

From `worker/`, use `npx --no-install wrangler d1 execute stablecoin-db --remote --json --command "SELECT ..."` (or root with global `--config worker/wrangler.toml`). Never `--file`: D1's import API reports `changed_db: true` even for SELECT and locks writes. Reference: `scripts/maintenance/watch-worker-cron.mjs` (`d1Select`).

A 7403 account-unauthorized failure supplies no rows, not evidence of missing/zero state. Successful SELECT is observation-time database evidence, not an on-chain pin or authority to release quarantined values.

---

## Cron Job Ownership

Feature guides own producer-specific algorithms and schemas; this document owns shared scheduling, lease, timeout, circuit-breaker, and observability behavior.

| Producer family      | Source                                         | Feature contract                                  |
| -------------------- | ---------------------------------------------- | ------------------------------------------------- |
| Stablecoin charts    | `worker/src/cron/sync-stablecoin-charts.ts`    | [Supply Pipeline](./supply-snapshot.md#supply-pipeline) |
| USDS state           | `worker/src/cron/sync-usds-status.ts`          | [USDS Status API](./api-reference.md#get-apiusds-status) |
| Live reserves        | `worker/src/cron/sync-live-reserves.ts`        | [Live Reserve Sync](./live-reserves.md)           |
| Redemption backstops | `worker/src/cron/sync-redemption-backstops.ts` | [Redemption Backstops](./redemption-backstops.md) |
| Kinesis supply       | `worker/src/cron/sync-kinesis-supply.ts`       | [On-chain monitoring](./status-dashboard.md#data-quality-status) (monitoring only) |
| Yield benchmarks     | `worker/src/cron/fetch-tbill-rate.ts`          | [Benchmark publication and recovery validation](./runbooks/yield-benchmark-fallback-stale.md#validation) |
