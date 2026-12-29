import { SITE_API_ORIGIN } from "../runtime-origins";
import type {
  EnvBindingDefinition,
  EnvRuntimeName,
  EnvRuntimeStatus,
} from "./types.ts";

const ENV_BINDING_DEFINITIONS = [
  {
    key: "NEXT_PUBLIC_API_BASE",
    valueType: "string",
    description: "Optional frontend API-base override, mainly for local `next dev` against `wrangler dev`.",
    example: { section: "frontend", value: "" },
    runtimes: {
      frontend: { status: "optional" },
    },
  },
  {
    key: "NEXT_PUBLIC_GA_ID",
    valueType: "string",
    description: "Optional GA4 measurement ID; when unset, the site renders without analytics injection.",
    example: { section: "frontend", value: "" },
    runtimes: {
      frontend: { status: "optional" },
    },
  },
  {
    key: "NEXT_PUBLIC_FORCE_SITE_DATA_PROXY",
    valueType: "string",
    description: "Optional CI/local-smoke frontend override; when `true`, browser reads use same-origin `/_site-data/*` even on local hosts.",
    example: { section: "frontend", value: "" },
    runtimes: {
      frontend: { status: "optional" },
    },
  },
  {
    key: "NEXT_PUBLIC_PHAROS_HERO_VERDICT",
    valueType: "string",
    description: "Default-on homepage hero archetype verdict chip; set to `false` for the emergency rollback.",
    example: { section: "frontend", value: "" },
    runtimes: {
      frontend: { status: "optional" },
    },
  },
  {
    key: "NEXT_PUBLIC_PHAROS_QUIET_DEVIATIONS",
    valueType: "string",
    description: "Default-off quiet calm deviations and magnitude-aware market-cap delta; set to `true` to enable.",
    example: { section: "frontend", value: "" },
    runtimes: {
      frontend: { status: "optional" },
    },
  },
  {
    key: "NEXT_PUBLIC_PHAROS_DEPEG_RESOLVER",
    valueType: "string",
    description: "Default-on Depeg Duration Resolver surfaces and inputs; set to `false` for the emergency rollback.",
    example: { section: "frontend", value: "" },
    runtimes: {
      frontend: { status: "optional" },
    },
  },
  {
    key: "NEXT_PUBLIC_PHAROS_DEPEG_RESOLVER_REVIEWER",
    valueType: "string",
    description: "Default-on reviewer module below the Depeg Duration Resolver; set to `false` for the emergency rollback.",
    example: { section: "frontend", value: "" },
    runtimes: {
      frontend: { status: "optional" },
    },
  },
  {
    key: "NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK",
    valueType: "string",
    description: "Default-off browser site-session check; public Pages build Variable, set to `true` to enable Turnstile session acquisition.",
    example: { section: "frontend", value: "" },
    runtimes: { frontend: { status: "optional" } },
  },
  {
    key: "NEXT_PUBLIC_TURNSTILE_SITE_KEY",
    valueType: "string",
    description: "Public Turnstile site key supplied as a Pages build Variable for the site-session check.",
    example: { section: "frontend", value: "" },
    runtimes: { frontend: { status: "optional" } },
  },
  {
    key: "DB",
    valueType: "D1Database",
    description: "Primary D1 binding for worker reads/writes; Pages uses it for optional site-data telemetry and required atomic Picker/dated-scorecard write quotas.",
    docs: { includeInOperatorOriginAccess: true },
    runtimes: {
      worker: { status: "required" },
      pagesSiteData: { status: "required" },
    },
  },
  {
    key: "SOCIAL_PREVIEWS",
    valueType: "R2Bucket",
    description: "Pages binding to the permanent pharos-social-previews bucket for immutable discovery images and sealed dated scorecards; no object-expiry lifecycle.",
    docs: { includeInOperatorOriginAccess: true },
    runtimes: {
      pagesSiteData: { status: "required" },
    },
  },
  {
    key: "CF_VERSION_METADATA",
    valueType: "WorkerVersionMetadata",
    description: "Cloudflare version metadata binding attached to scheduled attempt and checkpoint telemetry for deployment correlation.",
    runtimes: {
      worker: { status: "required" },
    },
  },
  {
    key: "SAFETY_CAPTURE_ARCHIVE",
    valueType: "R2Bucket",
    description: "Heavy-only R2 binding to existing pharos-measurements bucket for exact accepted Safety replay captures; required on heavy, absent on public.",
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "PUBLIC_SNAPSHOT_ARCHIVE",
    valueType: "R2Bucket",
    description: "Public Worker R2 binding to private pharos-public-snapshot-archive bucket for content-addressed archived public snapshot gzip bodies and manifests; optional for rollback/tests, required when an archive pointer is served.",
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "HEAVY_EXECUTOR",
    valueType: "Fetcher",
    description: "Public-only HTTP service binding to stablecoin-heavy's private default fetch handler for the project-tape placement canary.",
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "HEAVY_EXECUTOR_SHARED_SECRET",
    valueType: "string",
    description: "Matching Wrangler-managed secret on public and heavy authenticating the private placed executor; required when the project-tape canary is on.",
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "PROJECT_TAPE_PLACED_EXECUTOR",
    valueType: "string",
    description: "Project-tape-only placed-fetch canary, checked-in on; only literal on or off is accepted. Missing/invalid modes warn and use in-process execution for future slots without a transport retry.",
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "SAFETY_V9_DEFERRED_MATERIALIZATION",
    valueType: "string",
    description: "Heavy-only Safety Score V9 persist split, checked in on since 2026-10-23: literal on commits acceptance before staging public fragments; off or missing stages and selects them inside the acceptance batch. Enable only after every public reader tolerates unselected staged rows.",
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "V9_CONTINUATION_QUEUE",
    valueType: "Queue<V9ContinuationMessage>",
    description: "Heavy-only bounded Safety Score V9 chunked-evaluation continuation Queue (`pharos-v9-continuation`); D1 `v9_eval_runs`, `v9_eval_queue_executions`, and the shared memory-lane lease remain execution authority.",
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "WORKER_V9_QUEUE_MODE",
    valueType: "string",
    description: "Heavy-only Safety Score V9 Queue continuation switch: off or missing runs monolithic :22/:52 and consumes Queue hints neutrally; literal on enables ADR-26 chunked Queue continuations over pharos-v9-continuation.",
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "RESERVE_CONTINUATION_QUEUE",
    valueType: "Queue<ReserveContinuationMessage>",
    description: "Public-only bounded reserve continuation/tail and one-shot slot catch-up wakeup Queue; D1 checkpoint, slot and event fences remain execution authority.",
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "WORKER_RESERVE_QUEUE_MODE",
    valueType: "string",
    description: "Literal on enables reserve Queue wakeups; off or missing disables sending and consumes hints neutrally while minute cron recovery remains active.",
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "WORKER_SLOT_CATCH_UP_MODE",
    valueType: "string",
    description: "Literal on lets the five-minute digest poll arm one-shot missed-slot catch-ups on the public Queue; checked in on; off or missing disables arming and consumes catch-up hints neutrally.",
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "TELEGRAM_MINI_APP_SESSION_PREAUTH_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare pre-authentication rate limiter for Telegram Mini App session requests.",
    runtimes: {
      worker: { status: "required" },
    },
  },
  {
    key: "TELEGRAM_MINI_APP_MUTATION_PREAUTH_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare pre-authentication rate limiter for Telegram Mini App mutation requests.",
    runtimes: {
      worker: { status: "required" },
    },
  },
  {
    key: "TELEGRAM_MINI_APP_SESSION_SOURCE_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare per-source pre-authentication rate limiter for Telegram Mini App session requests.",
    runtimes: { worker: { status: "required" } },
  },
  {
    key: "TELEGRAM_MINI_APP_MUTATION_SOURCE_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare per-source pre-authentication rate limiter for Telegram Mini App mutation requests.",
    runtimes: { worker: { status: "required" } },
  },
  {
    key: "DONOR_KEY_CLAIM_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare per-client-network rate limiter for anonymous supporter (donor) API key claims, checked before the request body is read.",
    runtimes: { worker: { status: "required" } },
  },
  {
    key: "KEY_PICKUP_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare per-client-network rate limiter for API key email pickup, checked before the request body is read.",
    runtimes: { worker: { status: "required" } },
  },
  {
    key: "SEND_EMAIL",
    valueType: "SendEmail",
    description: "Cloudflare Email Service sender for operator-initiated API key pickup emails.",
    runtimes: { worker: { status: "required", optionalAtIngress: true } },
  },
  {
    key: "SAFETY_GRADES_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare per-source rate limiter for public safety grades, dependency graph, dependency scenarios, and site-data public status history, checked before reads.",
    runtimes: { worker: { status: "required" } },
  },
  {
    key: "OG_IMAGE_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare per-client-network rate limiter for anonymous GET/HEAD /api/og/* renders and badge cache misses on every non-site-lane host (120 per 60 seconds); a missing or failing binding serves OG images normally and logs once per isolate.",
    runtimes: { worker: { status: "required", optionalAtIngress: true } },
  },
  {
    key: "API_KEY_LOOKUP_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare client-network limiter charged after invalid well-formed API credentials (300 per 60 seconds); local rejection memos block uncached prefixes before D1 until the minute ends. Valid credentials are uncharged; missing or failing binding warns and proceeds.",
    runtimes: { worker: { status: "required", optionalAtIngress: true } },
  },
  {
    key: "SITE_SESSION_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Browser site-session budget (90 per 60 seconds per verified sid); observe logs, enforce rejects over-budget or unavailable bindings. Automation tokens are exempt.",
    runtimes: { worker: { status: "required", optionalAtIngress: true } },
  },
  {
    key: "SITE_SOURCE_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Browser site-session client-network budget (600 per 60 seconds, Pages-forwarded IPv4 or IPv6 /64); observe logs, enforce rejects over-budget or unavailable bindings.",
    runtimes: { worker: { status: "required", optionalAtIngress: true } },
  },
  {
    key: "FEEDBACK_PREAUTH_RATE_LIMIT",
    valueType: "RateLimit",
    description: "Cloudflare per-client-network rate limiter for feedback submissions, checked before the request body and idempotency bookkeeping.",
    runtimes: { worker: { status: "required" } },
  },
  {
    key: "CORS_ORIGIN",
    valueType: "string",
    description: "Comma-separated CORS allowlist; repo default is `https://pharos.watch,https://ops.pharos.watch`.",
    example: { section: "workerRequired", value: "https://pharos.watch,https://ops.pharos.watch" },
    runtimes: {
      worker: { status: "required" },
    },
  },
  {
    key: "SELF_URL",
    valueType: "string",
    description: "Status self-check external probe base URL.",
    example: { section: "workerOptional", value: "https://api.pharos.watch" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "SITE_API_SHARED_SECRET",
    valueType: "string",
    description: "Shared secret for Pages `/_site-data/*` -> Worker `site-api` authentication via `X-Pharos-Site-Proxy-Secret`.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "sharedSiteApiSecret", value: "" },
    runtimes: {
      worker: { status: "optional" },
      pagesSiteData: { status: "required" },
    },
  },
  {
    key: "SITE_API_SHARED_SECRET_PREVIOUS",
    valueType: "string",
    description: "Optional overlap secret accepted alongside `SITE_API_SHARED_SECRET` during the site-data rotation window.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "SITE_SESSION_SIGNING_KEY",
    valueType: "string",
    description: "Required Worker and Pages secret signing browser/automation site sessions; also a script/CI repository secret for minting automation tokens. Missing key reports an env issue; observe continues, enforce returns 503.",
    example: { section: "workerRequired", value: "" },
    runtimes: {
      worker: { status: "required", optionalAtIngress: true },
      pagesSiteData: { status: "required", optionalAtIngress: true },
    },
  },
  {
    key: "SITE_SESSION_SIGNING_KEY_PREVIOUS",
    valueType: "string",
    description: "Optional Worker and Pages overlap secret for site-session signing-key rotation; retain in both runtimes through the maximum browser token lifetime plus clock leeway after issuers switch to the new current key.",
    example: { section: "workerOptional", value: "" },
    runtimes: { worker: { status: "optional" }, pagesSiteData: { status: "optional" } },
  },
  {
    key: "SITE_SESSION_ENFORCEMENT",
    valueType: "string",
    description: "Optional Worker and Pages site-session switch that fails closed: only literal `observe` admits invalid site sessions (and Worker browser budget failures) with logging; unset or any other value enforces. Keep both runtimes aligned.",
    example: { section: "workerOptional", value: "" },
    runtimes: { worker: { status: "optional" }, pagesSiteData: { status: "optional" } },
  },
  {
    key: "TURNSTILE_SECRET_KEY",
    valueType: "string",
    description: "Required Pages secret used to verify Turnstile site-data challenges before issuing browser sessions.",
    example: { section: "pagesSiteDataRequired", value: "" },
    runtimes: { pagesSiteData: { status: "required", optionalAtIngress: true } },
  },
  {
    key: "API_KEY_HASH_PEPPER",
    valueType: "string",
    description: "HMAC pepper used to hash the secret portion of public API keys.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "API_KEY_HASH_PEPPER_PREVIOUS",
    valueType: "string",
    description: "Optional overlap pepper accepted alongside `API_KEY_HASH_PEPPER` during public API key rotation.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "CF_ACCESS_TEAM_DOMAIN",
    valueType: "string",
    description: "Cloudflare Access team domain used to verify Access JWTs on worker admin requests and the Pages ops proxy.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
      pagesOps: { status: "required" },
    },
  },
  {
    key: "CF_ACCESS_OPS_API_AUD",
    valueType: "string",
    description: "Cloudflare Access audience for worker-side `ops-api.pharos.watch` JWT verification.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "CF_ACCESS_OPS_UI_PROXY_CLIENT_ID",
    valueType: "string",
    description: "Access service-token client ID of the Pages ops proxy (the Pages `OPS_API_SERVICE_TOKEN_ID` value). When set, only that token's forwarded operator email becomes the admin audit actor and any other service token is recorded as `service:<client ID>`; when unset, a forwarded email is recorded as `<email> via service:<client ID>`.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "CF_ACCESS_OPS_READ_ONLY_CLIENT_IDS",
    valueType: "string",
    description: "Comma-separated Access service-token client IDs (monitoring or probe tokens that never mutate) refused with `403` on mutating `ops-api.pharos.watch` methods before routing; unset applies no restriction.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "ETHERSCAN_API_KEY",
    valueType: "string",
    description: "Etherscan API credential used by blacklist sync, USDS status reads, and the yield deterministic-read explorer-proxy fallback that keeps Ethereum-family on-chain reads alive during Worker-to-RPC outages.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TRONGRID_API_KEY",
    valueType: "string",
    description: "TronGrid API credential used by Tron blacklist sync and Tron live-reserve reads.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "DRPC_API_KEY",
    valueType: "string",
    description: "dRPC credential used for L2 archive-node balance lookups.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "ALCHEMY_API_KEY",
    valueType: "string",
    description: "Alchemy credential used for primary chain RPC endpoints.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "DWELLIR_API_KEY",
    valueType: "string",
    description: "Scheduled-only Dwellir credential for method/pin-aware first preference on configured EVM/native operations; sent only as the X-Api-Key header. Inventory membership and capability limits remain independent.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "DWELLIR_ROUTING_DISABLED_CHAINS",
    valueType: "string",
    description: "Optional CSV of EVM chain, native network, or `sui` IDs excluding Dwellir from production routing after scheduled admission.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "DWELLIR_MAX_CREDITS_PER_MONTH",
    valueType: "string",
    description: "Optional positive integer local cap for conservative Dwellir attempt credit units per UTC month (JSON-RPC items and native requests), distinct from vendor successful-response billing; unset or invalid values use the built-in 100,000,000 credit default.",
    example: { section: "workerOptional", value: "100000000" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "ADDRESS_PRICE_PROVIDERS_ENABLED",
    valueType: "string",
    description: "Optional exact-address price-provider allowlist for the hourly corroboration step. Only `coingecko-onchain-address` is available, and an unset value enables no provider.",
    example: {
      section: "workerOptional",
      value: "coingecko-onchain-address",
    },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "GRAPH_API_KEY",
    valueType: "string",
    description: "The Graph credential used by DEX liquidity subgraph reads.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "ANTHROPIC_API_KEY",
    valueType: "string",
    description: "Anthropic credential used for daily digest generation.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "CMC_API_KEY",
    valueType: "string",
    description: "CoinMarketCap credential used by the price-fallback pass.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "JUPITER_API_KEY",
    valueType: "string",
    description: "Jupiter credential used by Solana price fallback and shadow Orca exact-route quotes against `api.jup.ag`.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "M0_API_KEY",
    valueType: "string",
    description: "M0 Protocol API credential for the m0 live-reserve adapter (`protocol-api.m0.org/graphql` moved to keyed access on 2026-08-19); issuer-provided, rate-limited, Pharos-use-only. Without it the m0 adapter fails closed and the seven bound coins fall back to curated reserve evidence.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "COINGECKO_API_KEY",
    valueType: "string",
    description: "CoinGecko credential used for price enrichment and depeg confirmation.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "PENDLE_API_KEY",
    valueType: "string",
    description: "Optional Pendle API key (`Authorization: Bearer`) for `sync-yield-supplemental` `/core/v1/markets/all` fetches; unauthenticated runs share Cloudflare egress IP quotas and cap weekly-reset backoffs to 12 hours.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "GITHUB_PAT",
    valueType: "string",
    description: "GitHub personal access token used by the feedback -> issue bridge (required to keep `POST /api/feedback` available), by the pre-digest Safety Score map producer kick, which dispatches `safety-map-refresh.yml`, and by the 4-hourly cron-liveness kick, which dispatches `cron-liveness.yml` from both Workers (optional on the heavy Worker: set it with `wrangler secret put GITHUB_PAT --config wrangler.heavy.toml`; absent, its kick reports `token-missing` and the slot continues); use a fine-grained token limited to this repository with only Issues and Actions read and write (Metadata read-only is mandatory); a classic `repo` token is not allowed.",
    example: { section: "workerRequired", value: "" },
    runtimes: {
      worker: { status: "required", optionalAtIngress: true },
    },
  },
  {
    key: "FEEDBACK_IP_SALT",
    valueType: "string",
    description: "Dedicated salt for hashed-IP feedback submission throttling; required to keep `POST /api/feedback` available.",
    example: { section: "workerRequired", value: "" },
    runtimes: {
      worker: { status: "required", optionalAtIngress: true },
    },
  },
  {
    key: "TWITTER_API_KEY",
    valueType: "string",
    description: "Twitter/X digest delivery credential.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TWITTER_API_SECRET",
    valueType: "string",
    description: "Twitter/X digest delivery credential.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TWITTER_ACCESS_TOKEN",
    valueType: "string",
    description: "Twitter/X digest delivery credential.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TWITTER_ACCESS_TOKEN_SECRET",
    valueType: "string",
    description: "Twitter/X digest delivery credential.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TELEGRAM_BOT_TOKEN",
    valueType: "string",
    description: "Telegram bot credential used for digest delivery and alert dispatch.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TELEGRAM_BOT_TOKEN_PREVIOUS",
    valueType: "string",
    description: "Previous Telegram bot token during a planned rotation overlap; it is still accepted as a signing key for Mini App `initData` and undo tokens, so a leaked token must never be kept here.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TELEGRAM_CHAT_ID",
    valueType: "string",
    description: "Telegram target chat/channel for digest posts and announcements.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TELEGRAM_OPERATOR_CHAT_ID",
    valueType: "string",
    description: "Private Telegram chat for operator-only alerts (freshness, digest-publication and reserve post-sync watchdogs); operator alerts are suppressed when unset and never fall back to `TELEGRAM_CHAT_ID`.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TELEGRAM_WEBHOOK_SECRET",
    valueType: "string",
    description: "Telegram webhook secret used to authenticate the webhook lane.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "TELEGRAM_WEBHOOK_SECRET_PREVIOUS",
    valueType: "string",
    description: "Optional overlap Telegram webhook secret accepted during secret rotation.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "DL_YIELDS_DISABLED",
    valueType: "string",
    description: "Set to true or 1 to skip DefiLlama Yields pools and identity requests in DEX, Yield and coverage audits. Protocols stays active.",
    example: { section: "workerOptional", value: "" },
    runtimes: { worker: { status: "optional" } },
  },
  {
    key: "MINT_BURN_DISABLED_IDS",
    valueType: "string",
    description: "Mint/burn runtime disable list by stablecoin ID or exact configKey (case-insensitive CSV); excludes ingestion and publication after the scheduled run persists policy. Shared coin/chain buckets disable together.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "MINT_BURN_DISABLED_SYMBOLS",
    valueType: "string",
    description: "Mint/burn runtime disable list by symbol (case-insensitive CSV); excludes ingestion and publication after the scheduled run persists policy. A ticker shared by more than one tracked stablecoin is ignored with a `mint_burn_disabled_symbol_ignored` warning; use `MINT_BURN_DISABLED_IDS` for those.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "MINT_BURN_MAJOR_SYMBOLS",
    valueType: "string",
    description: "Mint/burn health-check major-symbols override (CSV).",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "MINT_BURN_STALE_WARN_SEC",
    valueType: "string",
    description: "Mint/burn stale-warning threshold override (seconds).",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "MINT_BURN_STALE_CRIT_SEC",
    valueType: "string",
    description: "Mint/burn stale-critical threshold override (seconds).",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "MINT_BURN_ALERT_COOLDOWN_SEC",
    valueType: "string",
    description: "Mint/burn stale-alert dedupe cooldown override (seconds).",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "WEEKLY_DIGEST_MODEL",
    valueType: "string",
    description: "Optional Worker var overriding the weekly recap generation model.",
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "WEEKLY_DIGEST_EFFORT",
    valueType: "string",
    description: "Optional Worker var overriding the weekly recap reasoning effort.",
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "WEEKLY_DIGEST_MAX_TOKENS",
    valueType: "string",
    description: "Optional Worker var overriding the weekly recap output token cap.",
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "OPENEXCHANGERATES_API_KEY",
    valueType: "string",
    description: "Open Exchange Rates credential used for FX cross-validation.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "BANXICO_TOKEN",
    valueType: "string",
    description: "Banxico SIE API token required for official MXN CETES 28-day benchmark rates; when the feed fails, MXN retains the last market benchmark when available or remains unavailable for USD fallback.",
    example: { section: "workerRequired", value: "" },
    runtimes: {
      worker: { status: "required", optionalAtIngress: true },
    },
  },
  {
    key: "CLOUDFLARE_ACCOUNT_ID",
    valueType: "string",
    description: "Cloudflare account scope used by admin D1 status metrics.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "CLOUDFLARE_D1_STATUS_API_TOKEN",
    valueType: "string",
    description: "Cloudflare API token with D1 status/analytics read access for admin metrics.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "CLOUDFLARE_D1_DATABASE_ID",
    valueType: "string",
    description: "Target D1 database ID used by admin D1 status metrics.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "MAINTENANCE_MODE",
    valueType: "string",
    description: "Global worker kill switch; when `true`, non-`OPTIONS` traffic returns `503` maintenance responses.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "REQUEST_SOURCE_ATTRIBUTION_DISABLED",
    valueType: "string",
    description: "Operational telemetry kill switch for low-value route/source attribution writes on Worker and Pages site-data lanes.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
      pagesSiteData: { status: "optional" },
    },
  },
  {
    key: "API_KEY_REQUEST_ATTRIBUTION_DISABLED",
    valueType: "string",
    description: "Worker-only operational telemetry kill switch for per-key public API attribution writes.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "API_KEY_EMAIL_DELIVERY_DISABLED",
    valueType: "string",
    description: "Runtime pause for API key email delivery: `1`, `true`, `yes` or `on` makes new pickup sends and `POST /api/key-pickup/redeem` return `403 delivery_paused`, alongside the compile-time `API_KEY_EMAIL_DELIVERY_OPEN` switch.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "DDR_REPAIR_TASK_RUNNER_ENABLED",
    valueType: "string",
    description: "DDR repair-task runner control: `1`, `true`, `yes`, `on`, or `enabled` enables execution; `0`, `false`, `no`, `off`, or `disabled` disables it; unset or empty defaults to enabled; invalid non-empty values fail closed by disabling the runner and emitting a structured warning.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "WORKER_RESERVE_RECOVERY_MODE",
    valueType: "string",
    description: "Reserve interruption recovery mode. Unset or `off` skips recovery scans; `recover` claims and replays interrupted or abandoned reserve slots.",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "WORKER_CANARY_MODE",
    valueType: "string",
    description: "Permanent data-invariant diagnostics: `off` skips, `status` publishes findings separately from failed execution, with no paging. Pending deployed-override inventory, `shadow` retains hidden collection and `alert` stronger terminal errors (not a sender).",
    example: { section: "workerOptional", value: "" },
    runtimes: {
      worker: { status: "optional" },
    },
  },
  {
    key: "OPS_UI_ORIGIN",
    valueType: "string",
    description: "Ops UI origin override; reserved on the worker and active on Pages host-gating / same-origin checks.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "workerReserved", value: "https://ops.pharos.watch" },
    runtimes: {
      worker: { status: "reserved" },
      pagesOps: { status: "optional" },
      pagesSiteData: { status: "optional" },
    },
  },
  {
    key: "OPS_API_ORIGIN",
    valueType: "string",
    description: "Ops API origin override; reserved on the worker and active on the Pages admin proxy upstream hop.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "workerReserved", value: "https://ops-api.pharos.watch" },
    runtimes: {
      worker: { status: "reserved" },
      pagesOps: { status: "optional" },
    },
  },
  {
    key: "CF_ACCESS_OPS_UI_AUD",
    valueType: "string",
    description: "Cloudflare Access audience used by the Pages ops proxy to verify the inbound UI JWT.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "workerReserved", value: "" },
    runtimes: {
      worker: { status: "reserved" },
      pagesOps: { status: "required" },
    },
  },
  {
    key: "OPS_API_SERVICE_TOKEN_ID",
    valueType: "string",
    description: "Pages-managed Access service-token client ID used on the server-to-server hop to `ops-api.pharos.watch`.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "pagesOpsRequired", value: "" },
    runtimes: {
      pagesOps: { status: "required" },
    },
  },
  {
    key: "OPS_API_SERVICE_TOKEN_SECRET",
    valueType: "string",
    description: "Pages-managed Access service-token client secret used on the server-to-server hop to `ops-api.pharos.watch`.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "pagesOpsRequired", value: "" },
    runtimes: {
      pagesOps: { status: "required" },
    },
  },
  {
    key: "SITE_ORIGIN",
    valueType: "string",
    description: "Site origin override used by the Pages `/_site-data/*` proxy when classifying production hosts.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "pagesOptional", value: "https://pharos.watch" },
    runtimes: {
      pagesSiteData: { status: "optional" },
    },
  },
  {
    key: "SITE_API_ORIGIN",
    valueType: "string",
    description: "Site-data upstream origin; production Pages hosts require `https://site-api.pharos.watch`.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "pagesSiteDataRequired", value: SITE_API_ORIGIN },
    runtimes: {
      pagesSiteData: { status: "required" },
    },
  },
  {
    key: "SITE_API",
    valueType: "Fetcher",
    description: "Optional Pages service binding to stablecoin-api for /_site-data reads, dated scorecards and selector snapshots; retains the canonical site-api URL, secret and public-fetch fallback when absent.",
    docs: { includeInOperatorOriginAccess: true },
    runtimes: {
      pagesSiteData: { status: "optional" },
    },
  },
  {
    key: "SELECTOR_SNAPSHOTS",
    valueType: "KVNamespace",
    description: "KV namespace binding for the Pages-only Stablecoin Picker snapshot store at `functions/selector-snapshot/[[path]].ts`; new content-addressed `s:{sid}` entries carry server-recomputed trust metadata, while legacy entries remain client-unverified. HMAC-IP write-quota counters live in D1 for atomic reservations.",
    example: { section: "pagesSiteDataRequired", value: "" },
    runtimes: {
      pagesSiteData: { status: "required" },
    },
  },
  {
    key: "SELECTOR_SNAPSHOT_IP_HASH_SECRET",
    valueType: "string",
    description: "Dedicated HMAC pepper for selector-snapshot IP rate-limit and daily-quota keys; raw IP addresses are never stored.",
    docs: { includeInOperatorOriginAccess: true },
    example: { section: "pagesSiteDataRequired", value: "" },
    runtimes: {
      pagesSiteData: { status: "required" },
    },
  },
  {
    key: "R2_MEASUREMENTS_ACCESS_KEY_ID",
    valueType: "string",
    description: "CI/local maintenance credential for uploading compressed measurement captures to the pharos-measurements R2 bucket.",
    example: { section: "workerOptional", value: "" },
    runtimes: {},
  },
  {
    key: "R2_MEASUREMENTS_SECRET_ACCESS_KEY",
    valueType: "string",
    description: "CI/local maintenance secret for uploading compressed measurement captures to the pharos-measurements R2 bucket.",
    example: { section: "workerOptional", value: "" },
    runtimes: {},
  },
  {
    key: "R2_PUBLIC_SNAPSHOT_ARCHIVE_ACCESS_KEY_ID",
    valueType: "string",
    description: "Offline operator CLI credential for copying and verifying public snapshot archives in the dedicated pharos-public-snapshot-archive R2 bucket.",
    example: { section: "workerOptional", value: "" },
    runtimes: {},
  },
  {
    key: "R2_PUBLIC_SNAPSHOT_ARCHIVE_SECRET_ACCESS_KEY",
    valueType: "string",
    description: "Offline operator CLI secret paired with R2_PUBLIC_SNAPSHOT_ARCHIVE_ACCESS_KEY_ID for the pharos-public-snapshot-archive bucket.",
    example: { section: "workerOptional", value: "" },
    runtimes: {},
  },
] as const satisfies readonly EnvBindingDefinition[];

// Widen optional metadata for runtime queries without losing the literal type authority.
export const ENV_BINDINGS: readonly EnvBindingDefinition[] = ENV_BINDING_DEFINITIONS;

type RuntimeBinding<Runtime extends EnvRuntimeName> = Extract<
  (typeof ENV_BINDING_DEFINITIONS)[number],
  { runtimes: Record<Runtime, { status: EnvRuntimeStatus }> }
>;

type RequiredRuntimeBinding<Runtime extends EnvRuntimeName> = Exclude<
  Extract<RuntimeBinding<Runtime>, { runtimes: Record<Runtime, { status: "required" }> }>,
  { runtimes: Record<Runtime, { optionalAtIngress: true }> }
>;

/** Platform types are supplied by each runtime; shared code never imports its globals. */
export type RuntimeEnv<
  Runtime extends EnvRuntimeName,
  Values extends Record<RuntimeBinding<Runtime>["valueType"], unknown>,
> = {
  [Binding in RequiredRuntimeBinding<Runtime> as Binding["key"]]: Values[Binding["valueType"] & keyof Values];
} & {
  [Binding in Exclude<RuntimeBinding<Runtime>, RequiredRuntimeBinding<Runtime>> as Binding["key"]]?: Values[Binding["valueType"] & keyof Values];
};

function getBindingsForRuntime(
  runtime: EnvRuntimeName,
  status: EnvRuntimeStatus,
): EnvBindingDefinition[] {
  return ENV_BINDINGS.filter((binding) => binding.runtimes[runtime]?.status === status);
}

export function getRuntimeEnvKeys(
  runtime: EnvRuntimeName,
  status: EnvRuntimeStatus,
): string[] {
  return getBindingsForRuntime(runtime, status).map((binding) => binding.key);
}

export function getRuntimeActiveEnvKeys(runtime: EnvRuntimeName): string[] {
  return [
    ...getRuntimeEnvKeys(runtime, "required"),
    ...getRuntimeEnvKeys(runtime, "optional"),
  ];
}

export function getAllEnvBindingKeys(): string[] {
  return ENV_BINDINGS.map((binding) => binding.key);
}
