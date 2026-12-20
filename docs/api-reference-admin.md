# Pharos API Admin Reference

> **Agent navigation** — Read [auth/idempotency](#admin-auth-and-idempotency) and [endpoint entry](#admin-endpoint-entry), then jump from the generated route index at the top of [Admin Endpoints](#admin-endpoints) ~106 KB to the exact route heading. Families: status/history · API keys · DEWS repair · digest/yield triggers · blacklist/RPC diagnostics · action log · Telegram broadcast.

This operator-only companion to [api-reference.md](./api-reference.md) is not published through `/docs/` or listed in `PUBLIC_DOCS`.

## Admin Auth And Idempotency

Admin endpoints are authenticated only on the `ops-api.pharos.watch` host. Cloudflare Access must authenticate the caller first, then inject `Cf-Access-Jwt-Assertion` for the worker. `worker/src/lib/auth.ts` verifies that JWT against the configured Access audience (`CF_ACCESS_OPS_API_AUD`) and team domain (`CF_ACCESS_TEAM_DOMAIN`) via `shared/lib/cloudflare-access-jwt.ts`, including signature, `aud`, `exp`, `iss`, and `type: "app"` checks. The router returns `401` for any admin route without that verified verdict before the handler runs; handler-level checks remain. Browser operators should use `https://ops.pharos.watch/admin/`, which talks to same-origin `/api/admin/*` Pages Functions routes behind Cloudflare Access; the Pages proxy verifies the inbound UI Access token against `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_OPS_UI_AUD`, requires an interactive Access token (`type: "app"`), and accepts the token from `Cf-Access-Jwt-Assertion` when Cloudflare forwards it or from the same-origin `cf-access-token` / `CF_Authorization` carrier when the browser is operating off an existing Access session. Every browser request is also rejected with `403` when `Sec-Fetch-Site` is present and is neither `same-origin` nor `none`; mutating requests still require same-origin `Origin`.

Mutating admin calls also require `X-Pharos-Admin: 1` after Cloudflare Access authentication. Browser proxy calls forward that header from the operator UI and additionally require same-origin `Origin`; direct `ops-api` automation must send the header along with the Access service-token credentials.

Before routing, the Worker overwrites `Cf-Access-Authenticated-User-Email` on every `ops-api` request with the actor derived from the verified JWT, or removes it when no valid JWT is present, so audit writers never record a client-supplied value. A token with an `email` claim yields that email. A service token carries only `common_name` (its client ID): when `CF_ACCESS_OPS_UI_PROXY_CLIENT_ID` is set to the Pages proxy's `OPS_API_SERVICE_TOKEN_ID`, that token yields the proxy-forwarded operator email (shape-validated, lowercased) and any other token yields `service:<client ID>`; when it is unset, a forwarded email is recorded as `<email> via service:<client ID>`, otherwise `service:<client ID>`. Service tokens whose client IDs are listed in `CF_ACCESS_OPS_READ_ONLY_CLIENT_IDS` (comma-separated) get `403` on `POST`, `PUT`, `PATCH` and `DELETE` before any handler runs; do not list the `npm run test:smoke-ops` token, whose full scope sends a `POST` dry run.

Direct `ops-api` admin requests are also refused with `403` when `Sec-Fetch-Site` is present and is neither `same-origin` nor `none`, for every method, so a link clicked on another site (Telegram, GitHub, email) cannot drive an action under the operator's Access session. Paste the URL into the address bar or use the ops UI. The first response after a Cloudflare Access login redirect is cross-site too, so paste the URL again after signing in. Command-line and server-to-server callers do not send the header.

The website-internal read lane is separate from Cloudflare Access. `site-api.pharos.watch` accepts allowlisted `GET` public-read paths and requires `X-Pharos-Site-Proxy-Secret`, which Pages proxies inject server-to-server from `SITE_API_SHARED_SECRET`. All Pages hosts — production and preview — must configure `SITE_API_ORIGIN=https://site-api.pharos.watch`; the Pages proxies fail closed with `500` when that binding is missing or is not the canonical HTTPS origin. The `/_site-data/*` browser lane, its `Origin`/`Referer` caller-shape gate and its `600` request/`60`-second per-client-IP read ceiling are owned by [Surface Split](./api-reference.md#surface-split) and [Worker & API Limits](./worker-and-api-limits.md#worker-runtime); public browser traffic must not call `site-api.pharos.watch` directly.

Many router-dispatched mutating admin endpoints also support optional `Idempotency-Key` handling. Current idempotent routes are:

- `POST /api/backfill-dews`
- `POST /api/trigger-digest`
- `POST /api/trigger-yield-coverage-audit`
- `POST /api/reset-blacklist-sync`
- `POST /api/remediate-blacklist-amount-gaps`
- `POST /api/admin-telegram-broadcast`
- `POST /api/api-keys`
- `POST /api/api-keys/email-deliveries`
- `POST /api/api-keys/email-deliveries/revoke`
- `POST /api/api-keys/:id/update`
- `POST /api/api-keys/:id/deactivate`
- `POST /api/api-keys/:id/rotate`

A nonempty `Idempotency-Key` of at most 128 characters (after trimming) enables request fingerprinting and owner/generation-fenced reservation on those routes; an empty or overlong key is ignored. Terminal responses echo `Idempotency-Key` plus `X-Idempotent-Replay`. Replays do not rerun the action; a different request fingerprint returns `409`. Only an abandoned reservation whose execution never started can be reclaimed after its takeover window.

Once execution has been marked as started, an unconfirmed outcome is never retried automatically. A duplicate during execution returns `503` with `error: "execution_unknown"` and `X-Idempotent-Replay: true`. The original execution can still finish and persist a replayable response. Handler throws, unconfirmed responses (by default `5xx` or `X-Execution-Certainty: unknown`) and unconfirmed persistence also return `503 execution_unknown`. A stored terminal `execution_unknown` always replays that `503` without rerunning the handler. [Email delivery creation](#post-apiapi-keysemail-deliveries) uses the certainty header alone to classify returned responses and releases marked pre-execution failures for retry. `execution_unknown` rows are exempt from the seven-day terminal TTL, so the original key can never age out and reserve a fresh row. Operators must reconcile whether the external effect occurred before deciding whether to submit a new idempotency key.

A stale started reservation stays terminally `execution_unknown`: it is never handed back for automatic re-execution. Operators must reconcile those keys; any future automated reconciliation requires an action-specific design, not a generic reopening callback.

API-key update and rotate use prefix-fenced writes. `POST /api/api-keys/:id/update` sets only the fields present in the validated body and is fenced on the key prefix observed by the request, so a concurrent deactivation is never undone by an unrelated `{name}` update; `POST /api/api-keys/:id/rotate` is fenced on the same prefix in the batch that moves the donor claim. When the fence does not match, both return `409` (`API key changed concurrently; re-read it before updating`/`… before rotating`) instead of a silently lost write, and the caller must re-read the key before retrying.

The worker’s idempotent admin route helpers now authenticate first and only then enter idempotency bookkeeping. That keeps the helper contract aligned with its name and prevents future admin endpoints from accidentally becoming “idempotent but unauthenticated” through wrapper misuse.

The `/admin/` UI now sends an `Idempotency-Key` automatically for supported manual actions so double-submits from the operator surface replay safely.

---

## Admin Endpoints

Route index, generated from the endpoint registry; each admin route must keep a matching `###` heading:
<!-- GENERATED-START: admin-route-index -->
- [GET /api/admin-action-log](#get-apiadmin-action-log)
- [POST /api/admin-telegram-broadcast](#post-apiadmin-telegram-broadcast)
- [GET /api/api-keys](#get-apiapi-keys)
- [POST /api/api-keys](#post-apiapi-keys)
- [POST /api/api-keys/:id/deactivate](#post-apiapi-keysiddeactivate)
- [POST /api/api-keys/:id/rotate](#post-apiapi-keysidrotate)
- [POST /api/api-keys/:id/update](#post-apiapi-keysidupdate)
- [GET /api/api-keys/audit-log](#get-apiapi-keysaudit-log)
- [GET /api/api-keys/email-deliveries](#get-apiapi-keysemail-deliveries)
- [POST /api/api-keys/email-deliveries](#post-apiapi-keysemail-deliveries)
- [POST /api/api-keys/email-deliveries/revoke](#post-apiapi-keysemail-deliveriesrevoke)
- [GET /api/api-keys/lifecycle-summary](#get-apiapi-keyslifecycle-summary)
- [GET /api/backfill-dews](#get-apibackfill-dews) · [GET /api/backfill-dews?mode=backtest-metrics](#get-apibackfill-dewsmodebacktest-metrics) · [GET /api/backfill-dews?repair=refresh-current&dry-run=true](#get-apibackfill-dewsrepairrefresh-currentdry-runtrue) · [GET /api/backfill-dews?repair=prune-history&dry-run=true](#get-apibackfill-dewsrepairprune-historydry-runtrue)
- [POST /api/backfill-dews?repair=refresh-current](#post-apibackfill-dewsrepairrefresh-current) · [POST /api/backfill-dews?repair=prune-history](#post-apibackfill-dewsrepairprune-history)
- [GET /api/debug-sync-state](#get-apidebug-sync-state)
- [POST /api/remediate-blacklist-amount-gaps](#post-apiremediate-blacklist-amount-gaps)
- [GET /api/request-source-stats](#get-apirequest-source-stats)
- [GET /api/reserve-attempt-history](#get-apireserve-attempt-history)
- [POST /api/reset-blacklist-sync](#post-apireset-blacklist-sync)
- [GET /api/rpc-provider-trial](#get-apirpc-provider-trial)
- [GET /api/status](#get-apistatus)
- [GET /api/status-cron-detail](#get-apistatus-cron-detail)
- [GET /api/status-history](#get-apistatus-history)
- [POST /api/trigger-digest](#post-apitrigger-digest)
- [POST /api/trigger-yield-coverage-audit](#post-apitrigger-yield-coverage-audit)
<!-- GENERATED-END: admin-route-index -->

### Admin endpoint entry

Read [Admin Auth And Idempotency](#admin-auth-and-idempotency) before changing an operator handler. Then search the exact method and route heading below and read only that contract; the endpoint sections retain their existing anchors. For dashboard payload changes, use the [status backend contract](./status-dashboard.md#backend-contract-get-apistatus) alongside the `GET /api/status` section. Public endpoint work belongs in the [public API reference](./api-reference.md), not this operator catalog.

Preferred operator access now splits by surface:

- Browser / human operators: use `https://ops.pharos.watch/admin/`, which talks to same-origin `/api/admin/*` Pages Functions routes behind Cloudflare Access.
- CLI / automation: call `https://ops-api.pharos.watch/api/...` with `CF-Access-Client-Id` and `CF-Access-Client-Secret` so Cloudflare Access can mint the request JWT the worker verifies. Direct `ops-api` requests also work with Cloudflare Access user/JWT headers.

Endpoint sections below do not repeat the CLI header pair. Unless an endpoint says otherwise, direct operator examples assume the `ops-api` host plus those two Cloudflare Access service-token headers.

Historical rebuilds and staged captures run through `worker/scripts/one-shot-backfill.ts`, not HTTP or the dashboard; their former routes are unregistered. Recurring `backfill-dews`, blacklist remediation/reset, digest and yield-audit triggers remain here with their existing authentication/idempotency contracts. CLI writes use Wrangler authentication and are not covered by HTTP idempotency reservations. Ordinary jobs use D1 commands; jobs requiring destructive multi-statement atomicity additionally require `--allow-atomic-import`, which acknowledges temporary live D1 unavailability. See [One-shot historical backfills](./runbooks/one-shot-backfills.md#operator-contract), [transport safety](./runbooks/one-shot-backfills.md#transport-safety) and [interruption reconciliation](./runbooks/one-shot-backfills.md#interruption-and-cleanup) for the job registry and contracts.

### `GET /api/status`

Full admin dashboard: cron run history, cache freshness for all keys, data quality metrics, Telegram bot subscriber stats, and operator reconciliation signals.

Dedicated asset-scoped circuit outages do not count as source-wide degradation; the shared `protocol-redeem` circuit does. `shared/types/pricing-source-health.ts` owns distribution buckets; a supported bucket does not imply any current asset uses it.

**Response shape:** `StatusResponseSchema` / `StatusResponse` in `shared/types/status/response.ts`. This illustrative excerpt omits required fields and is not a schema-valid fixture. The schema owns the complete envelope; the [status backend contract](./status-dashboard.md#backend-contract-get-apistatus) owns health evaluation.

The legacy top-level projections `gtProbe`, `priceProviderDiagnostics`, `cacheBlobSizes`, and the duplicate `alertBroker` block are intentionally omitted from `/api/status`. The retired alert-broker summary is also absent from `/api/health`; producer/provider diagnostics remain in the `sync-stablecoins` cron's latest-run metadata for operator inspection. Retained status sections are validated for their required fields and malformed sections fail closed at the admin client boundary.

Cron terminal execution and observed quality are independent: `degradedCrons` counts fresh operational degraded attempts (including inheritance behind neutral skips), not successful-run `metadata.quality.{reason,reasons,sources}` findings. Those findings remain visible in cron summaries and Attention. Observer `ok` does not renew the observed producer's publication clock.

```text
{
  "timestamp": 1771856453,
  "dbHealthy": true,
  "availabilityStatus": "healthy",
  "dataQualityStatus": "healthy",
  "rawOverallStatus": "healthy",
  "overallStatus": "healthy",
  "confidence": 0.94,
  "crons": {
    "sync-stablecoins": {
      "runs": [{ "startedAt": 1771856400, "durationMs": 41200, "status": "ok" }, ...],
      "confirmedOutputAt": 1771856441,
      "inFlight": null,
      "healthy": true,
      ...
    }
  },
  "sectionErrors": {},
  "telegramBot": { "deliverySli": { ... }, ... },
  "priceSourceHealth": { "sourceDepthDistribution": { "0": 3, "1": 15, ... }, ... },
  ...
}
```

The status backend owns [cron health](./status-dashboard.md#cron-health-model), [availability](./status-dashboard.md#availability-status), [data quality](./status-dashboard.md#data-quality-status) and [live-reserve sync health](./status-dashboard.md#live-reserve-sync-health), including monitoring windows, cohort floors, threshold precedence, critical/watch distinctions, degraded-run inheritance and shared public-health floors. `itemCount` is the recorded attempt's count, not a current catalog census; `dataQuality.totalStablecoins` uses known exact active-price expected coverage, falling back to cached active canonical assets.

Reserve deferred-tail fields (`runBudgetTruncated`, `deferredCoins`, `deferredAt`, `nextCursorStablecoinId`) expose the last budget stop; `persistentlyStaleIndependentCoins` identifies independent-source failures and `writeTimeoutUncertain` identifies attempts whose authority readback was inconclusive. Raw diagnostics remain visible even when feed reviews remove coins from the health cohort.


`producerHeads` contains every canonical schedule/job/path/kind identity, including shared producer paths and budget-only surfaces. `observed=false` explicitly represents an identity that has not run since the history schema deployed. Observed rows separate `lastInvokedAt`/`lastCompletedAt` from `lastProductiveAt` and `lastPublicationAt`, and include invocation ID, Worker version, outcome/error, and invocation/productive counters.
`invocationCount` and `productiveCount` count retained producer-history rows, maintained transactionally by source-table triggers in `worker_producer_retained_counts`; they are not lifetime counters or completion-time snapshots. Status reads join one counter per head instead of aggregating invocation history. Retention deletes therefore change counts immediately even without another invocation, while latest productive/publication evidence remains retained in the head.

`crons[*].inFlight` is present when a leased cron is actively reporting `cron_run_progress` and the matching `cron_leases` row is still active for the same owner. It includes `startedAt`, `updatedAt`, `stage`, optional `itemsDone/itemsTotal`, optional `message`, and a `stale` flag when the heartbeat stops updating. Read `cron.inFlight.metadata` from [`GET /api/status-cron-detail?job=<job>`](#get-apistatus-cron-detail) for stage details such as `providerFamily`, `phase`, `countTotals`, `cursor` and `deferredTail` where available.

For hysteresis and DB-sentinel behavior, see [overall status](./status-dashboard.md#overall-status); for unavailable Telegram tables and subscriber metrics, see [Telegram bot metrics](./status-dashboard.md#telegram-bot-metrics).

`telegramBot.deliverySli` is the bounded operational delivery read model over `telegram_jobs` and `telegram_deliveries`. Its envelope is always fail-visible:

- `availability` is `available` only when the complete SLI query succeeds; otherwise it is `unavailable`.
- `quality` is `complete`, `partial`, or `empty` for an available rollup, and `unavailable` on query failure.
- `freshness` is `fresh`, `stale`, or `empty` for an available rollup, and `unknown` on query failure.
- `acceptanceDefinition` is the literal `telegram_bot_api_accepted_not_user_receipt`. Fields such as `planToTelegramAcceptance`, `telegramAccepted`, and `telegramAcceptanceRate` mean Telegram's Bot API accepted a send request. They are not evidence that an end user received, opened, or read the message.
- `rollup` contains the bounded window, evidence age, detection-to-plan and plan-to-acceptance latency, acceptance-before-TTL coverage, authoritative outcomes, preference-change cancellations, unresolved backlog buckets, observed errors, execution-unknown outcomes, and terminal failed/blocked/expired rows. It is `null` on query failure; failure never becomes an all-zero or healthy rollup.

`sectionErrors` is a machine-readable map of subsection loader failures. When an individual status subsection fails (for example Telegram stats, CoinGecko price drift, D1 usage telemetry, liquidity health, reserve drift, or mint/burn reconciliation), `/api/status` still returns `200`, keeps the unaffected sections intact, and records the degraded subsection under `sectionErrors` with a stable `code` plus an operator-facing sanitized `message`. Raw exception text, SQL fragments, and table names stay in logs, not in the response body. A failed or clock-rejected status-state read publishes `state: null` rather than a fallback evaluated at request time; a failed producer-history read omits the optional `producerHeads` rather than publishing an empty population.

**Cron summary contract.** Each `crons[job]` entry is a per-job summary: verdict (`healthy`, `telemetryUnknown`/`telemetryUnknownReason`, `bootstrap`), `confirmedOutputAt` (newest confirmed output clock in the bounded history read; `null` is not proof of no output), `inFlight` without progress metadata, `staleArtifacts`, `latestEvent`, and `runs` — newest first, `runs[0]` is the latest attempt (there is no `lastRun`/`recentRuns`). `runs` holds the ten-row display window plus appended inheritance evidence (latest required attempts, fresh proven-satisfied readback). Each run is a lightweight outcome: `startedAt`, `durationMs`, `status`, `error` bounded to 500 chars, `degradedReason`, `itemCount`, `rawStatus`, `reason`, `skippedReason`, `childDisposition`, `workerVersion`, `qualityReasons`, and abandonment timing (`activeDurationMs`, `progressUpdatedAt`, `reconciledAt`, `reconciliationDelayMs`). Runs carry **no metadata**. `latestRunFacts` carries only the registry-selected keys of the latest attempt's metadata (`CRON_STATUS_LATEST_FACT_KEYS`, `worker/src/lib/status/cron-status-summary.ts`): `onchainPartition` for `sync-stablecoins`, dispatch delivery counters for `dispatch-telegram-alerts`, `synced`/`total`/`nextCursorStablecoinId` for `sync-live-reserves`, `slowestProbes` for `status-self-check`. Full metadata is served per job by [`GET /api/status-cron-detail`](#get-apistatus-cron-detail). Projected on the 2026-10-18 baseline (3,421,068 B), the default response drops to ~555 KB.

In the detail response for `dispatch-telegram-alerts`, `cron.runs[0].metadata.deliveryV2` carries the run's job and delivery counters: job creation (`alertJobId`, `alertJobCreated`, `freezeJobsCreated`, `freezeState`, `freezeBelowRealtimeThreshold`, `freezeSkippedNoAudience`, `freezeRetractedCancelled`), fan-out (`fanoutPages`, `deliveriesPlanned`, `suppressedDuplicate`, `jobsFailedClosed`, `jobsCancelled`, `cappedRows`), roll-up (`rollupState`, `rollupSentChats`, `freezeBatchState`), drain (`claimed`, `sent`, `retried`, `failed`, `blocked`, `unknown`, `cancelled`, `drainStoppedReason`, `heldKinds`), sweep (`sweepSendingToUnknown`, `sweepExpired`, `jobsDone`) and `planningErrors`. Top-level metadata keeps the expanded `eventsDetected` counters (`depegTriggered`, `depegResolved`, `depegWorsening`, `suppressedMethodologyChanges`), `presetFailure`, `presetQueryFailures`, `presetResolutionFailures`, `snapshotSeeded` and `noWorkRun`. Retained raw metadata from retired pipelines may still contain historical fields; absence is not a synthetic zero. Use `telegramBot.deliverySli` for bounded row-authoritative delivery outcomes.

The same cron metadata also exposes the live safety-alert source contract:

- `safetyAlertSourceState`
- `safetyAlertSourceAgeSeconds`
- `safetyAlertsSuppressed`
- `safetyAlertSourceGeneration`

When `safetyAlertsSuppressed=true`, DEWS/depeg/reserve/freeze alerts can still continue, but safety-grade alerts remain paused until `compute-safety-score-v9` accepts a fresh canonical publication and the Telegram lane reseeds its prior snapshot.

For self-check freshness fallbacks, optional split-plane probe evidence and D1 monitoring, see [synthetic self-check](./status-dashboard.md#synthetic-self-check). Dataset coverage is defined by `DatasetFreshnessSchema` in `shared/types/status/core.ts` and `DATASET_FRESHNESS_TARGETS` in `worker/src/lib/status/derived-data.ts`; discovery-backlog timestamps are not dataset freshness.

`dataQuality.repairDebt` summarizes low-priority repair/backfill backlog separately from foreground publication health. It reports `status`, `openCount`, `oldestAgeSec`, `byKind`, `availabilityEscalated`, `nextRunnerDueAt`, and `source` from active `worker_repair_tasks` rows. The legacy DDR-specific `ddrRepairDebt*` fields remain populated for compatibility from active DDR task `subject_id`/`payload_json` details and continue to drive the `ddr_repair_debt_present` data-quality warning.

`priceSourceHealth` is derived from the final `sync-stablecoins` asset payload and summarizes resolved price-source distribution, active canonical source-depth buckets (`sourceDepthDistribution`, keyed by `consensusSources.length` buckets `0`, `1`, `2`, `3`, `4`, `5+`), confidence buckets, total assets, and the timestamp of the latest successful price-health snapshot. CoinGecko-vs-Pharos divergence details live in the separate `coingeckoPriceDiff` block.

The [CoinGecko price-drift card](./status-dashboard.md#coingecko-price-drift-card) owns quote admission, failure/null interpretation and comparison limitations. The [D1 usage card](./status-dashboard.md#d1-usage-card) owns telemetry clocks, reuse/fallback, capacity thresholds and advisory forecasts. Neither browser polling nor a diagnostic query refreshes an upstream producer observation.

API-only D1 `tableGrowth` carries daily reviewed-name/family row counts/deltas, nullable timestamp attribution, top growers and `failedTables` for unreadable/invalid counts. Its serving age is at most 50 hours; rows are not byte sizes and same-day cache reuse is not an independent observation. The D1 card does not render the per-table census.

`liquidityHealth` uses the newest `sync-dex-liquidity` run carrying `metadata.sourceCoverage` within twice the expected interval; newer cadence-reuse runs without coverage are skipped. Missing or older evidence yields `null`. `sourceRunStartedAt` preserves the selected measurement clock. The projection summarizes row/value/major-asset coverage, failed sources, and current/previous coverage classes.

`yieldHealth` is derived only from existing yield cache rows and cron metadata: `yield-rankings`, per-family `yield:supplemental-sources:v1:*`, `yield-coverage-audit`, and `crons["sync-yield-data"]`. `rankingStatus` uses the `yield-data` ratio override (`>3x` degraded, `>6x` stale); missing or stale rankings are public-critical because `/api/yield-rankings` and `/yield/` depend on them. `rankingCountDelta` and `previousRankingCount` come from `sync-yield-data` source-coverage metadata, with a fallback to the top-level severe-coverage-guard metadata when publication is blocked before normal source coverage is assembled. Safety coverage is admin-watch below `0.75`; supplemental age uses producer-owned per-family budgets from `getSupplementalFamilyStaleThresholdSec`, not a uniform 6h cutoff; coverage-audit age is admin-watch above 45d. `yieldHealth.benchmarkRegistry` evaluates every benchmark key used by published rows, including row counts and fallback-selection counts; any used fallback is degraded, while a missing or older-than-48h used benchmark is stale. The legacy `yieldHealth.benchmark` field remains the USD-only compatibility view. `yieldHealth.supplemental` reports `familyCount`, `freshFamilyCount`, `degradedFamilyCount`, `staleFamilyCount`, `missingFamilyCount`, and a `families` map keyed by source family with per-family age/source-count/status; a fresh all-empty family snapshot is valid state, while no valid family rows means the supplemental section is unavailable/stale based on family evidence. `sourceRiskCoverage` reports backend-only coverage/null rates for nested `sourceRisk.*` fields across best and alternate ranking rows; `"unknown"` venue tiers count as null-equivalent coverage gaps. Loader failures return `yieldHealth: null` and `sectionErrors.yieldHealth`.

These are permanent operator diagnostics with no pending promotion. Hydration reads the canonical compact Safety Score index/health, respects held/error branches and both original yield/safety 24-hour clocks; index integrity failures never permit publish-time fallback. `liveSafetyHydration` reports both clocks and the fallback budget. `pysInputs` is publisher metadata, not table reconciliation: both finite nonnegative integer counters and a nonzero denominator are required, otherwise status/rate remain unknown/null with a reason and source run. Comparison-anchor examples retain `maxAgeSeconds` and source run; oldest means oldest overall anchor, not oldest stale anchor.

The monthly yield queue remains permanently DISPLAY-ONLY. `queueTotals.totalItemCount` is the full visible post-disposition cohort, `publishedItemCount` is the producer's capped sample and `truncatedItemCount` is the difference (for example 146 = 40 + 106). `byKindScope="full-visible"` labels pre-cap counts; older reports are explicitly `published-sample`, never full totals. Status renders at most six per side. No disposition UI/API or human-write workflow is introduced.

`publicationHealth` is a permanent read-only diagnostic for six surfaces: DEX liquidity, yield rankings, stablecoins, DEWS, PSI and canonical Safety Score V9. Existing ledgers/accepted V9 artifacts own publication, not this projection. Loaders settle independently; failed surfaces are omitted and named in `failedSurfaces`, with `sectionErrors.publicationHealth` set. A held V9 publication keeps the accepted generation as `lastPublishedGeneration` and publishes the hold attempt as a rejected attempt. Dependency and Pipeline projections share `classifyPublicationDiagnostic`: only a failed/rejected attempt at or after the accepted publication's clock degrades a retained publication, a candidate whose clock fails timestamp admission publishes a null age and a named reason, and a pending candidate degrades above the shared two-hour budget (not at the exact boundary). Missing/read-failed evidence is not a healthy publication.

`dependencyHealth` is a read-only derived matrix over existing status signals. The worker combines `caches`, `crons`, `publicationHealth`, and the static registry in `shared/lib/data-dependency-registry.ts` into per-dependency status rows plus `rootCauseGroups` that group degraded/stale symptoms under the highest upstream dependency. This is operator triage metadata only: it does not perform extra D1 reads, does not change `availabilityStatus` / `dataQualityStatus`, and does not mutate publication ledgers.

`providerCircuitHealth` is a permanent read-only diagnostic. `listActiveCircuitSources` defines its inventory; bounded direct `circuit:<source>` reads own counts, independently of the retired `provider:circuit:index` row, which has no runtime reader or writer. Absent rows are valid initial closed state; malformed stored rows contribute `invalidCount`/family `invalid`, not closed counts, with bounded `invalidProviders` reasons. Full totals are independent of the 25-provider detail cap. Loader failure returns null plus a section error; public raw circuits and runtime breaker decisions are unchanged.

`canaries` is a permanent read-only admin supplement over `worker_canary_runs`, selecting the latest row **per active check ID in the selected mode**, not one atomic generation. The checks are the active roster in `worker/src/lib/canary-checks.ts` (`ACTIVE_CANARY_CHECK_IDS`); their thresholds and budgets are owned by [Data-invariant canaries](./worker-infrastructure.md#data-invariant-canaries). Both benchmark diagnostics use shared 48-hour fetch/five-day record budgets and a known two-publication fresh streak; they do not change producer admission. Retired check IDs and other historical modes are excluded. `executionStatus: completed|failed` and `executionFailureReason` are independent of finding `status`/`severity`; absent legacy execution metadata remains unknown. The summary exposes `completedCount`, `failedCount` and `unknownExecutionCount`; invalid/future observation clocks are nonhealthy. In `status`, measured severe findings stay hard ledger findings but return cron `ok` plus named quality; failed required work remains degraded. Pending deployed-override inventory, `alert` retains stronger terminal errors and `shadow` hidden collection; `off`/`shadow` return empty/unknown status evidence. The approved final policy is `off|status`, with obsolete selections becoming `off` only after that inventory is migrated. Loader failures return `canaries: null` and `sectionErrors.canaries`. No canary finding directly changes availability/scoring; in `status`/`alert` modes the sentinel raises operator Telegram transitions for completed `error` findings and missing cohorts, while a failed measurement holds its prior transition state.

`mintBurnReconciliation` is the permanent native conservation diagnostic, independent of circulating-supply cache availability. Its private config scope uses the publication context's same admission/policy snapshot: current admissions plus enabled previously admitted or grandfathered active-ID members, including automatic pauses; explicit/shared-bucket disables and never-admitted members stay excluded. Public flow consumers retain publication scope. A validated historical mismatch stays critical through quarantine until a covering verified pass replaces it; invalid identity/fingerprint evidence remains unavailable and failed reads retain section errors. `conservationVersion: 1`, per-contract identities/fingerprints, matched blocks/hashes, raw arithmetic, scan/cursor coverage and unresolved mismatches retain their existing authority. Rows expose `conservationIssue`, `coverageStatus` and `conservation`; only `criticalCount` is retained in the summary. The unmatched USD stock/flow comparison, its four metrics/context and unused native `comparedCoins`/`insufficientCount` have been retired with a clean private-client/UI cutover; no response aliases are provided. The duplicate runtime classification-warning list and its error key are also retired; the broader catalog CI custody invariant remains authoritative.

Rows also expose `dailyReconciliation` per contract: `configKey`, chain/address/decimals, latest UTC day and check clock, `status`, machine-readable `reason`, optional `latest` receipt, `windows` (1/7/30/90 days) and `activeFindings`. Receipt checkpoints contain block number/hash/timestamp and exact decimal-string supply. Class totals partition counted, review, bridge, atomic and protocol-internal events into raw mint/burn sums and event counts; `reviewByReason` retains unresolved reasons. `lawTermRaw` and `residualRaw` are exact signed integers or null, and `priceUsd` is an optional valuation observation, not the conservation unit. Window arithmetic is available only for contiguous chained receipts. The five statuses distinguish `ok`, `unexplained-residual`, `review-suppression`, `unavailable` and `unsupported-law`; unavailable arithmetic is null/omitted, never zero. Earlier unresolved findings remain visible through unavailable later observations. Fingerprints are validated internally and omitted from this projection. See [daily receipts](./status-dashboard.md#daily-classified-ledger-receipts) for operator semantics; public flow and health contracts do not change.

### `GET /api/status-cron-detail`

Access-protected per-job cron detail, fetched when an operator opens a job. Query: `job` (required canonical job id; `400` when missing, `404` when unknown). Reads are scoped to that job (history, lease, progress) plus slot-event markers. Response (`no-store`, `StatusCronDetailResponseSchema` in `shared/types/status/cron.ts`): `{ timestamp, job, cron, sectionErrors }`. `cron` has the same verdict fields and run window as the `/api/status` summary, but each `runs[]` entry also carries the full persisted `metadata` and untruncated `error`, and `inFlight.metadata` is included. `sectionErrors` names failed companion reads (`cron_progress_query_failed`, `cron_lease_query_failed`, `scheduled_slot_event_query_failed`); an empty field after a failed read is not evidence of idleness or absence. A failed history read keeps `healthy: null` with `telemetryUnknownReason`.

### `GET /api/status-history`

Machine-readable status timeline endpoint for tooling and incident analysis.

**Query parameters**

| Param   | Type                  | Default | Description                                                                                                          |
| ------- | --------------------- | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `limit` | `integer`             | `50`    | Number of transitions to return (1–200)                                                                              |
| `from`  | `integer \| ISO date` | —       | Optional lower bound for transition `created_at` (Unix seconds/milliseconds or ISO date); invalid values are ignored |
| `to`    | `integer \| ISO date` | —       | Optional upper bound for transition `created_at` (Unix seconds/milliseconds or ISO date); invalid values are ignored |

`limit` is clamped into `1..200` by the shared query parser.

**Response shape:** `StatusHistoryResponse` (defined in `shared/types/status/response.ts`). The response includes the current `reserveComposition` summary when it can be computed, or `null` plus `sectionErrors.reserveComposition` (`reserve_composition_query_failed`) if the reserve overview diagnostic query fails. `hasMore` reports whether another matching transition exists beyond the returned page: `true` means the selected window is truncated, `false` proves the returned page covers the matching window, and `null` means the transition query failed and completeness is unknown. Consumers must not infer that no transition occurred from a `true` or `null` result.

`discrepancy.consecutiveDivergent` is nullable: a failed required streak read returns `null` and additive `sectionErrors.discrepancy`, never fabricated zero. A successful SELECT with no global row may report the initial zero. A failed probe read yields `discrepancyReason: "probe-unreadable"` with a null `severityDelta`; only a successful read with no probe row yields `probe-missing`. The counter remains diagnostic; probe/status comparison does not itself establish an outage or send push notifications. Persistent per-path failures are a separate `persistentProbeFailures` signal that does reach the operator transition machine.

### `GET /api/reserve-attempt-history`

Admin-only per-coin attempt timeline for the live-reserve sync lane, querying `reserve_sync_attempt_history`.

**Query parameters**

| Param  | Type      | Default | Description                                                        |
| ------ | --------- | ------- | ------------------------------------------------------------------ |
| `coin` | `string`  | —       | Required stablecoin id (e.g. `usdc-circle`)                        |
| `limit`| `integer` | `50`    | Number of attempts to return (1–200), newest first                  |

**Response shape:** `{ "coin": string, "attempts": Array<{ stablecoinId, attemptedAt, adapterKey, breakerKey, attemptId, status, failureCategory, warningCodes, lastError, durationMs }> }`. `failureCategory` is the cron-classified failure (`network`, `upstream-http`, `parser-drift`, `validation`, `storage-write`, `circuit-open`, …); `warningCodes` are the attempt-scoped warning codes; `durationMs` reads the producer's current `metadata.durationMs`, with backward-compatible fallback to `metadata.diag.durationMs`. Only finite nonnegative numbers are accepted; absent or invalid timing stays `null`. A missing `coin` returns `400`.

### `GET /api/request-source-stats`

Admin-only, Access-protected, `no-store` operational demand measurement. Worker source events and ordinary Pages upstream responses are sampled independently per eligible request at 1/64; only Pages transport timeout/error observations use certainty capture. Legacy recorded counters remain historical inputs during their 35-day drain. This is not a public scoring methodology change.

The top-line `site` bucket combines:

- same-origin `/_site-data/*` upstream attempts recorded by the Pages Function; the retired outer Cache API path may still appear in historical windows
- `api.pharos.watch` requests attributed to browser evidence (`Origin` / `Referer` / frontend `Accept` marker + same-site fetch metadata)
- `api.pharos.watch` requests authenticated with API keys carrying the legacy `trafficClass="site"` label (no longer writable; see `POST /api/api-keys/:id/update`)

The top-line `external` bucket is `api.pharos.watch` traffic not classified as site. Admin routes and `/api/telegram-webhook` remain excluded. Worker-lane `site-api` work overlaps Pages demand and is never added again to top-line totals.

**Query parameters**

| Param         | Type      | Default | Description                                                             |
| ------------- | --------- | ------- | ----------------------------------------------------------------------- |
| `measurementVersion` | `integer` | required | Must be exactly `2`; absent/unsupported values return `400` with reason `attribution-measurement-version-required`. Old admin tabs must reload. |
| `hours`       | `integer` | `24`    | Window size in hours (`1`–`840`, currently 35 days)                     |
| `bucketSec`   | `integer` | `3600`  | Time-bucket rollup size in seconds (`60`–`86400`)                       |
| `routeLimit`  | `integer` | `20`    | Max per-route rows returned in the route breakdown (`1`-`100`)          |
| `apiKeyLimit` | `integer` | `25`    | Max per-key rows returned in the keyed public-API breakdown (`1`-`100`) |

Malformed numeric params return `400`; out-of-range numeric params are clamped to the documented bounds.

**Response shape:** `ApiRequestAttributionResponse` in `shared/contracts/request-source.ts` (`@pharos/contracts/request-source`). Required `measurementVersion: 2` and `policyId: "request-source-bernoulli-64-v1"` identify operational telemetry, not scoring methodology. Each aggregate/row has a required `measurement` object keyed by its count/share fields:

- `kind`: `observed`, `estimated`, `mixed`, or `unavailable`; sampled contributions can never be labeled observed.
- `recordedCount`: unsampled legacy/per-key observations; `observedSampleCount` and `probabilityStrata[{inverseRate,observedSampleCount}]`: selected observations, not expanded counts. Weighted count = recorded count + `SUM(sample_count * inverse_rate)`; variance estimate = `SUM(sample_count * inverse_rate * (inverse_rate - 1))`.
- `coverage`: `best-effort` or `unknown`, never a capture-completeness guarantee. `reason` is nullable and machine-readable (`low-sample`, `no-observations`, `invalid-key-regime`, `legacy-keyed-exceeds-source`). `standardError` is null for unavailable or fewer than 30 sampled events; otherwise counts use square-root variance and shares use a delta-method percentage-point error.
- Empty sampled observations may have point estimate zero with `estimated/low-sample`, not proof of zero requests. Failed reads return an error, never a populated zero response. Pages transport timeout/error observations and per-key counts remain unsampled; upstream HTTP responses, including non-2xx responses, remain ordinary 1/64 delivery observations.

All queries use the same `[from,to)` observation window and preserve minute resolution. Full-window totals do not depend on route/key limits or the UI's latest-eight-bucket display. Shares are derived after summing weighted inputs, not averaged or clamped.

The seven aggregate dimensions share one bounded SQL source read. Dimension expansion uses a `VALUES` relation rather than a seven-arm compound `SELECT`, because production D1 permits at most five terms in a compound `SELECT`; the four legacy/sample source arms remain within that limit.

`ApiRequestAttributionResponse` includes:

- `generatedAt` — Unix seconds when the response was generated
- `window` — requested `from`/`to`, `durationSec`, `bucketSizeSec`, `routeLimit`, `apiKeyLimit`, and current `retentionDays`
- `totals` — aggregate `siteRequests`, `externalRequests`, `totalRequests`, `siteSharePct`, `externalSharePct`
- `siteDelivery` — `totalSiteRequests` plus Pages delivery counters and `publicApiSiteRequests` (`pagesCacheHits` is historical-only; current Pages traffic records upstream fetch/timeout/error counters)
- `lanes[]` — worker-load split by `lane` (`public-api`, `site-api`) with the same site/external counters
- `routes[]` — normalized per-route breakdown sorted by total demand volume
- `buckets[]` — time-series rollups using the requested `bucketSec`
- `keyedPublicApi` — summary of authenticated protected `public-api` traffic (`keyedRequests`, `unkeyedRequests`, share percentages, total keys in window, and truncation metadata)
- `apiKeys[]` — top API keys by keyed request volume with masked token, traffic class, active/expiry metadata, rate limit, request count, and keyed/public-api share percentages
- `scope` — measurement-inclusion flags for total site demand, worker load, and retired Pages cache-hit telemetry; `includesPagesProxyCacheHits` is always `true`, not evidence that cache-hit rows exist in the window

Key summaries use recorded `api_key_request_stats.request_count`. Each new writer increments `request_count` and `source_v2_request_count` atomically in its existing upsert, even when the independent source sample is rejected; old writers leave the default-zero marker unchanged. Legacy unkeyed demand is legacy public traffic minus `SUM(request_count-source_v2_request_count)`; new unkeyed demand comes directly from sampled `authentication_class='unkeyed'` rows. Their sum plus recorded keyed load owns each key's public share denominator, which can differ from the independently estimated Worker lane total. Impossible legacy subtraction or a marker outside `0..request_count` makes unkeyed/total/share values null with typed unavailable metadata; recorded key counts, keyed shares, omission totals and unrelated demand remain visible. No subtraction-and-clamp fallback exists.

### `GET /api/api-keys`

Admin-only API key inventory. Returns masked tokens plus metadata, but never returns stored secret material. Key summaries carry `plan` (`"free_partner" | "commercial" | "institutional" | null`; `null` fails closed on paid-endpoint entitlements and preserves legacy rate-based monthly quota defaults on pre-`0320` standard keys), `rateLimitPerMinute`, and `monthlyRequestQuota` (`number | null`; `null` keeps the tier/plan default resolved at request time). Expired keys remain listed for operator review; callers should use `isActive` plus `expiresAt` to distinguish `active`, `expired`, and deliberate non-expiring exceptions.

**Response shape:** `ApiKeyListResponse` (defined in `shared/contracts/api-keys.ts`)

### `GET /api/api-keys/lifecycle-summary`

Admin-only counts projection for the Triage workspace. Returns aggregate credential lifecycle counts and the 7-day rotate/deactivate anomaly count without exposing API-key row metadata, owner emails, masked tokens, audit actors, or audit detail payloads.

**Response shape:** `CredentialLifecycleSummaryResponse` (defined in `shared/contracts/api-keys.ts`)

```json
{
  "generatedAt": 1710500000,
  "totalKeys": 12,
  "active": 10,
  "expiringSoon": 2,
  "expired": 1,
  "nonExpiring": 1,
  "auditAnomalies7d": 3
}
```

`nonExpiring` counts every key with `expiresAt = null`. At `POST /api/donor-key-claims`, only first claims whose qualifying donations before `DONOR_API_KEY_TERMS_START_SEC` meet the minimum increase this count. Filter the key list by `tier = "donor"` to separate supporter keys from deliberate operator exceptions.

### `GET /api/api-keys/audit-log`

Admin-only API key lifecycle audit log. Returns recent create/update/deactivate/rotate audit entries from `api_key_audit_log`. An update whose body sets `isActive: false` is audited with the `deactivated` action, the same vocabulary as the dedicated deactivate route; every create/update/deactivate/rotate entry also records `detail.operator` with the Worker-verified actor in `Cf-Access-Authenticated-User-Email` (see [Admin Auth And Idempotency](#admin-auth-and-idempotency)), falling back to `internal`. The credential write is the commit point: a failed audit insert is logged as `api_key_audit_write_failed` and never turns a committed mutation into an unknown outcome.

**Query params:**

| Param      | Type      | Default | Max | Description                        |
| ---------- | --------- | ------- | --- | ---------------------------------- |
| `limit`    | `integer` | `50`    | 200 | Number of audit entries to return  |
| `apiKeyId` | `integer` | n/a     | n/a | Optional filter for one API key ID |

**Response shape:**

```json
{
  "entries": [
    {
      "id": 1,
      "apiKeyId": 7,
      "action": "created",
      "actor": "admin",
      "detail": { "name": "Smoke" },
      "createdAt": 1710500000
    }
  ]
}
```

### `POST /api/api-keys`

Admin-only API key creation route.

**Body shape:** `ApiKeyCreateRequest`

| Field                | Type                   | Required | Description                                                                                                                                 |
| -------------------- | ---------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`               | `string`               | Yes      | Display name for the key                                                                                                                    |
| `ownerEmail`         | `string \| null`       | No       | Optional owner contact; null clears it. |
| `tier`               | `ApiKeyTier \| null`   | No       | Vocabulary in `shared/contracts/api-keys.ts`; omission/null defaults to `"standard"`. |
| `plan`               | `ApiKeyPlan \| null`   | No       | Explicit plan for `"standard"` keys (`"free_partner"`, `"commercial"`, `"institutional"`); omission defaults to `"free_partner"` for `"standard"` keys and `null` otherwise. Non-null values are rejected with `400` when `tier !== "standard"`. |
| `rateLimitPerMinute` | `integer \| null`      | No       | Per-key threshold (`1`–`10000`); omission/null defaults to `60` (free-partner). |
| `monthlyRequestQuota` | `integer \| null`     | No       | Per-key monthly volume override: positive integer up to `100000000` (`API_KEY_MAX_MONTHLY_REQUEST_QUOTA`), or `null` for the tier/plan default (donor `100000`; `free_partner` `500000`; `commercial` `1000000`; `institutional` `5000000`; legacy `plan = null` standard keys keep the rate-based default `>= 120` → `1000000`, else `500000`). Enforced from `API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC` (2027-01-01). |
| `expiresAt`          | `integer \| null`      | No       | Unix timestamp when the key should expire. A value at or before now returns `400 expiresAt must be in the future when creating an API key`. Omit to use the default 90-day expiry. Send `null` only for a deliberate non-expiring exception. |

**Response shape:** `ApiKeyCreateResponse`

**Success status:** `201 Created`

`token` is returned once, never persisted for keyed replay (`tokenUnavailableOnReplay: true`, `recovery`). Save it immediately or rotate the identified key. `key.expiresAt` reflects the stored default or explicit expiry.

### `POST /api/api-keys/:id/update`

Admin-only metadata update for an existing API key.

**Body shape:** `ApiKeyUpdateRequest`

Accepted fields:

- `name`
- `ownerEmail`
- `tier`
- `plan`
- `rateLimitPerMinute`
- `monthlyRequestQuota`
- `isActive`
- `expiresAt`

`trafficClass` is ignored, not writable; a body with no recognized update fields returns `400`. The request lane is derived in `worker/src/handlers/http/gates.ts`, so issuance writes `"external"` and existing rows retain their attribution label.

`tier` uses the canonical `API_KEY_TIER_VALUES` vocabulary and `plan` uses `API_KEY_PLAN_VALUES` (`free_partner`, `commercial`, `institutional`) from `@pharos/contracts/api-keys`. Assigning a non-null `plan` when the effective `tier` is not `"standard"` returns `400`; changing `tier` away from `"standard"` automatically clears `plan = null`. The API Management editor preserves a key's canonical tier and plan during unrelated metadata edits, including donor keys; intentional operator tier/plan changes remain available. Moving a donor-claimed key off the `donor` tier makes its claim terminal: re-signing returns `409 claim_exists` and never extends that key. Only an unknown historical free-form tier defaults to standard in the editor. The editor's create and edit forms offer three partner presets (**Free partner**: `plan = "free_partner"`, 60/min; **Commercial**: `plan = "commercial"`, 120/min; **Institutional**: `plan = "institutional"`, 600/min — each leaving `monthlyRequestQuota` empty to keep the plan default) alongside the free-text monthly-quota input. The inventory table displays a filterable **Plan unset** badge on every `standard` key with `plan = null`. An update whose body sets `isActive: false` is audited as `deactivated`, like the dedicated route.

Setting `isActive: false` or changing `ownerEmail` also revokes the key's pending rotation pickups (reason `stale`) in the same D1 batch as the key write, so a later reactivation or restored address cannot revive an emailed code.

**Response shape:** `ApiKeyMutationResponse`

Send `expiresAt: null` only for a deliberate non-expiring exception. Existing keys created before the expiry migration keep `expiresAt = null` until an operator changes them.

### `POST /api/api-keys/:id/deactivate`

Admin-only deactivation sets `isActive=false` in D1 and clears the current isolate's auth cache. Previously cached standard-key GETs on another isolate may remain authorized for the remaining five-second cache TTL; donor/self-serve keys bypass that cache. The same D1 batch revokes the key's pending rotation pickups (reason `stale`). Pending issuance pickups to the owner's address are separate grants and still mint a new key; the API Management deactivate confirmation warns when the loaded **Email deliveries** list holds any.

Deactivation does not erase the row, wallet-bearing name, or usage metadata. For a donor privacy request, verify control of the wallet and resolve the exact donor key ID and claim prefix through the private operator lane. Deactivate that key first. Then use an operator-reviewed D1 transaction/batch restricted to that ID to delete its rows from `api_key_rate_limit`, `api_key_request_stats`, `api_key_monthly_usage`, and `api_key_audit_log`, followed by its `api_keys` row. Read back that these rows are absent and that the original `api_key_donor_claims` row remains unchanged. Do not put the address or tokens in command output, audit detail, or a public feedback issue. There is no public deletion endpoint.

Keep `api_key_donor_claims` as the one-claim fence: it retains the address, prefix, and claim time even after key deletion, and another claim returns `409` when the key row is missing. Keep both `api_key_donor_credits` (address, chain, transaction hash and credit time) and `api_key_donor_transfer_credits` (the same fields plus `transfer_discriminator`). A reissue after removing the claim row starts fresh and credits every counted donation again. Tell the requester exactly what remains; this is partial erasure. Removing the claim row is a separate, explicitly authorized reissuance decision, because an eligible wallet can then obtain a new key. The public donation ledger and any separately retained provider backups are outside this key-row deletion procedure; do not promise they have been erased.

Keyed create/rotate replay records in `admin_idempotency_keys.response_body` can retain `name` (including the donor address) and `ownerEmail` after the listed rows are deleted. Disclose that retention; do not delete idempotency fences to claim erasure, especially permanent `execution_unknown` records.

**Response shape:** `ApiKeyMutationResponse`

### `POST /api/api-keys/:id/rotate`

Admin-only rotation replaces the D1 secret and clears local auth cache; the standard-key cross-isolate TTL caveat above still applies. Plaintext is returned once; keyed replays return `tokenUnavailableOnReplay` and `recovery` (retaining sanitized key metadata including `plan`), not `token`. No expiry input is accepted; `expiresAt` and `plan` are preserved.

For donor keys, rotation updates the claim prefix and key material in one atomic D1 batch: both writes commit or neither does. Concurrent rotations keep the claim mapped to the surviving key prefix.

Donor eligibility uses Safety Score grades at claim time, not donation time. Later grade changes alone do not revoke or change an issued key; rotation also preserves its tier, quota, and expiry.

**Response shape:** `ApiKeyRotateResponse`

Supporter keys never rotate by self-service. Re-signing an active donor key with an expiry and newly qualifying, uncredited donations can extend it from the later of now and its current expiry (`200`, `status: "extended"`) without revealing or replacing the token. An orphaned or non-renewable active claim returns `409`, as does an extension with no new credit unless a pending grade requires `503`. A deactivated claim returns `403`. A donor who lost a key uses the private channel (Telegram DM to `@TokenBrice`, secondary X DM to `@PharosWatch`; constants in `shared/lib/public-api-contract.ts`); the operator verifies the wallet and rotates it here. The same channel handles removal requests. The key name `donor <full lowercase address>` is searchable in the admin list.

Correcting the ledger is a two-step operator action. When removing or correcting a donation row in `shared/data/funding/donations.json` leaves a wallet with less than $10 in qualifying stablecoin donations, the runtime does not revoke anything on its own, because eligibility is only read at claim time. Find the `donor` key whose name carries that address and deactivate it with `POST /api/api-keys/:id/deactivate`. Leave the `api_key_donor_claims` row in place: it keeps that address from claiming again, and a re-claim attempt against a deactivated key returns `403` rather than issuing a second key. Re-signing never clears an expiry either: when a wallet with an expiring supporter key meets the original no-expiry terms only after its first claim (a pre-terms donation listed, newly reviewed, or graded A/B later), verify it and send `expiresAt: null` with `POST /api/api-keys/:id/update`.

### `GET /api/api-keys/email-deliveries`

Returns `200` with `{ generatedAt, deliveries }` for every redeemable (unredeemed, unrevoked, unexpired) grant plus the latest 100 grants, newest first. `generatedAt` and all delivery timestamps are epoch seconds. Each delivery has the following fields, defined in `ApiKeyEmailDeliverySummarySchema` in `shared/contracts/api-keys.ts`.

- `id` (32 lowercase hexadecimal characters), `purpose` (`issue` or `rotate`), `email`, `keyName`, `plan` (`free_partner`, `commercial`, or `institutional`), and `createdBy`.
- `status` (`pending`, `redeemed`, `expired`, `revoked`, or `stale`). Rotation grants are stale when the live key no longer matches their eligibility checks. Grants explicitly revoked as stale also show `stale`.
- `createdAt`, `expiresAt`, and nullable `apiKeyId`, `expectedKeyPrefix`, `providerMessageId`, `redeemedAt`, `redeemedKeyPrefix`, `revokedAt`, and `revokeReason` (`operator`, `send_failed`, `superseded`, or `stale`).

This Access-gated response is `no-store` and contains neither pickup codes nor plaintext keys.

### `POST /api/api-keys/email-deliveries`

Create a pickup grant (seven days for issuance, 72 hours for rotation) and submit the email to Cloudflare Email Service. Sends originate from `keys@mail.pharos.watch`. Send exactly one of these strict JSON shapes:

- Issue: `{ purpose: "issue", name, plan, ownerEmail, tier?, rateLimitPerMinute?, monthlyRequestQuota?, expiresAt? }`. `name` and `ownerEmail` are strings, `plan` is one of the three explicit plans, and optional `tier` must be `"standard"`. The Worker trims the recipient, preserves local-part case for outbound delivery, and lowercases the domain and stored matching address. An omitted or null rate limit selects the normal create default (60/min). An omitted or null monthly override keeps the plan quota. Omit `expiresAt` for the standard 90-day lifecycle (counted from delivery creation), send a future epoch-second integer for custom expiry, or send `null` for the non-expiring exception. The pickup deadline is capped at the key's expiry when shorter than seven days. The key is created at pickup.
- Rotate: `{ purpose: "rotate", apiKeyId, expectedOwnerEmail?, expectedKeyPrefix? }` with a positive integer ID. The saved key must be active and unexpired, in the standard tier with a plan and valid recipient email, and have no donor claim. Optional `expectedOwnerEmail` and `expectedKeyPrefix` bind the send to the address and key state the operator confirmed (returning `409 key_changed` if another admin edited or rotated the key first). The existing key works until pickup, with about five seconds for other isolates to evict cached authentication afterward.

On acceptance, returns `201` with `{ delivery }` using the list row shape above. After provider acceptance, earlier inserts are identified by SQLite row order even if sends finish out of order. Prior unconsumed, unexpired grants for the same recipient and key name (issue) or key ID (rotate) are superseded; a failed send revokes only the new grant and leaves earlier pending grants intact. If supersession fails after acceptance, the response is still `201` and adds `warning: "supersession_failed"`: earlier grants may remain redeemable, so revoke them from the list. Provider acceptance can be inspected through the nullable `providerMessageId`. Each accepted delivery writes an `admin_action_audit` row (action `api-key-email-delivery-create`, the operator as actor) with `deliveryId`, `purpose`, `apiKeyId`, `keyName`, `plan` and `recipientDomain`; the full address stays only in the pruned grant row. The response is `no-store`.

| HTTP | Reason | Behavior |
| --- | --- | --- |
| 400 / 413 | No route-specific reason for invalid JSON, schema, size, or key configuration | Fix the request. |
| 400 | `owner_email_invalid`, `plan_required`, `tier_invalid` | Fix recipient, plan, or tier. |
| 403 | `delivery_paused` | Delivery is paused (`API_KEY_EMAIL_DELIVERY_OPEN` off or Worker `API_KEY_EMAIL_DELIVERY_DISABLED` set). |
| 404 | `key_not_found` | Rotation target is missing. |
| 409 | `key_changed`, `key_inactive`, `plan_required`, `donor_claimed_key` | Rotation target changed since load or is ineligible. |
| 422 | `email_suppressed`, `email_delivery_rejected` | Provider rejected the send and the grant was revoked. `email_delivery_rejected` can include `providerCode`. |
| 502 | `email_send_failed` | Send failed and the new grant was provably revoked (`X-Execution-Certainty: confirmed`). |
| 503 | `email_delivery_unavailable` | Missing binding/pepper or pre-send grant write failure before execution, or an unconfirmed outcome without an idempotency key. |

Use `Idempotency-Key` to replay the same terminal result without sending another email. A paused route, missing binding/pepper, or pre-send grant insert failure releases the reservation for retry. A failed send whose grant revocation cannot be confirmed returns `X-Execution-Certainty: unknown`. With an idempotency key the wrapper returns `503` with `error: "execution_unknown"`, including on subsequent replays. Inspect **Email deliveries** before starting a new intent. Apply the standard [admin authentication and idempotency rules](#admin-auth-and-idempotency), including the required mutation header.

### `POST /api/api-keys/email-deliveries/revoke`

Send `{ deliveryId }` with a 32-character lowercase hexadecimal ID. Returns `200` with `{ "ok": true }` if an unredeemed, unrevoked delivery was revoked for reason `operator`. Live API keys are unaffected. A successful revoke writes an `admin_action_audit` row (action `api-key-email-delivery-revoke`) with the same detail fields. Returns `409` with `reason: "delivery_not_revocable"` when the ID is absent, redeemed, or already revoked. Invalid JSON or schema returns 400, and bodies over the admin cap return 413. Uses the standard Access gate, mutation header, `Idempotency-Key` replay, and `no-store` response policy.

### `GET /api/backfill-dews`

Backtest targets use effective reviewed-eligible incidents and their admitted onsets. For a peer-confirmed event with a benchmark opening, the backtest checks the receipt against the stored opening price, reference, direction and time. Review exclusion counters before interpreting metrics.

`backfill-dews?mode=backtest-metrics` is the primary calibration path over stored daily history/curated anchors (precision/recall, false-positive days, false negatives, P50/P90 lead time, churn, transition stability and cohort metrics). Default reconstruction is diagnostic, not a complete live-signal/trust-gate replay; unevaluable events retain `predicted=null`, excluded/partial coverage and missing supply anchors rather than false negatives. `repair=refresh-current` republishes current rows under the live $1M DEX trust floor; `repair=prune-history` deletes bounded daily windows whose retained snapshots lack DEX trust metadata. GET allows backtests/read-only `dry-run=true` repair previews; mutations require POST and operator Access service-token authentication.

Default `GET` reconstructs stored-event diagnostics and labels them `summary.reconstruction: "diagnostic"`: they are recomputed, not the scores DEWS published at the time. Liquidity history is read only up to the latest onset, and each pre-event day admits only liquidity rows dated at or before that day's prediction cutoff. Supply velocity compares admitted native counts across comparable perimeters when checkpoints exist. Historical USD stocks provide the legacy fallback for USD pegs. Each non-USD lookback requires dated native counts at both ends, admitted by the evaluation time. Price evidence is never read for historical days, so the price family is scored unavailable rather than as a live null-price maximum. `events[].evaluation` reports availability (`available`, `partial`, `unavailable`), reasons and evaluated/expected pre-event days. Missing anchors stay unavailable. With no scored pre-event day, `predicted=null`; observed misses stay `false`. Summary `evaluableEvents` excludes these cases, `excludedEvents`/`partialEvents` disclose coverage, and `tpRate` uses only evaluable events (`null` if none); lead times cover detected events.

Use `GET /api/backfill-dews?mode=backtest-metrics` for the curated anchor fixture metrics described below. Use `GET /api/backfill-dews?repair=...&dry-run=true` for repair previews; mutating repair runs are `POST`-only.

### `GET /api/backfill-dews?mode=backtest-metrics`

Read-only calibration harness over curated historical depeg onsets (`BACKTEST_ANCHORS`), using retained `stress_signal_history` daily observations rather than rerunning today's live scoring formula.

**Authentication:** admin only (same Cloudflare Access gate as the rest of `/api/backfill-dews`).

**Granularity and coverage:** `"daily"`. The inclusive interval `[onsetAt - 14 days, onsetAt]` requires a valid observation at every UTC midnight inside its bounds that falls on a strictly prior full UTC day (`expectedDays`: 13 for intraday onsets, 14 for midnight onsets). The cutoff's own UTC day is still open at `onsetAt` and later runs reseal its row, so that row is scored (alerts and lead time) only when sealed at or before the cutoff and is otherwise neither scored nor counted as missing; `observedDays` counts every scored row, so it can exceed `expectedDays` by one. A valid observation has a finite score in `[0, 100]`, a recognized threat band, and a recorded generation clock (`observed_at`, since DEWS v6.60) at or after its UTC day and at or before the window's end (`onsetAt`). On a required day, a pre-0325 row keeps an unknown clock and adds `observation-clock-unavailable`, a row sealed after the cutoff adds `observed-after-cutoff`, and a missing day adds `incomplete-daily-history`. Windows that rely on legacy history, including the curated April anchors, therefore stay partial or unavailable until their days carry recorded clocks. Only fully observed windows are scored: `detected=true` means at least one `ALERT` / `WARNING` / `DANGER`, `false` means a fully observed non-alert window, and `null` means missing/partial coverage, even if a partial window contains an alert. Lead time is `onsetAt - observed_at` of the first alert row, in days.

**Denominators:** `evaluableAnchors` excludes all null outcomes; `excludedAnchors` includes absent and partial windows, with `partialAnchors` disclosed separately. Overall and peg-cohort recall use only evaluable anchors and are `null` when none are evaluable. `falseNegativeIncidents` counts only fully observed misses (zero when no anchors are evaluable). Lead-time percentiles and aggregate churn use scored anchors only; churn is `null` without evaluable anchors.

**Negative controls:** the production control registry intentionally remains empty until independently verified calm windows are admitted. Every control uses the same complete-daily-coverage requirement. Its `falsePositiveDays` is `null` for missing/partial coverage, otherwise the observed alert-day count, including measured zero. Aggregate `falsePositiveDays` and `precision` are unavailable (`null`) without fully observed negative-control exposure; `precisionUnavailableReason` is `no-observed-negative-control-exposure`. `cohortMetrics` discloses `negativeControlCount`, `evaluableNegativeControlCount` and `observedNegativeControlDays` (only scored exposure).

With controls, the legacy diagnostic precision ratio is detected incident anchors divided by detected incident anchors plus control alert-days. These are different sampling units, not a statistically validated incident-level precision model. A zero denominator yields `precision=null` with `no-positive-outcomes`; otherwise the unavailable reason is null. No new negative controls or live DEWS methodology changes are implied.

**Response excerpt** (additional metrics/cohorts and negative controls come from `handleBacktestMetrics` in `worker/src/api/backfill-dews.ts`)

```json
{
  "detectionRate": 0.5,
  "precision": null,
  "precisionUnavailableReason": "no-observed-negative-control-exposure",
  "falsePositiveDays": null,
  "evaluableAnchors": 2,
  "excludedAnchors": 0,
  "leadTimeDaysP50": 4,
  "leadTimeDaysP90": 11,
  "granularity": "daily",
  "perAnchor": [
    {
      "stablecoinId": "uty-xsy",
      "onsetAt": 1775963092,
      "detected": true,
      "leadTimeDays": 2,
      "firstAlertBand": "WARNING",
      "evaluation": {
        "availability": "available",
        "reasons": [],
        "observedDays": 14,
        "expectedDays": 13
      }
    }
  ]
}
```

| Field             | Type                         | Description                                                                                     |
| ----------------- | ---------------------------- | ----------------------------------------------------------------------------------------------- |
| `detectionRate`, `recall` | `number \| null` | Fraction of fully observed anchors with at least `ALERT`; `null` without evaluable anchors |
| `leadTimeDaysP50` | `number \| null`             | 50th-percentile lead time in days across detected anchors; `null` when no anchors were detected |
| `leadTimeDaysP90` | `number \| null`             | 90th-percentile lead time in days across detected anchors; `null` when no anchors were detected |
| `granularity`     | `"daily"`                    | Snapshot granularity used to compute lead time                                                  |
| `perAnchor`       | `BacktestMetricsPerAnchor[]` | One entry per anchor in the fixture (see below)                                                 |

**`BacktestMetricsPerAnchor`**

| Field            | Type                                       | Description                                                                       |
| ---------------- | ------------------------------------------ | --------------------------------------------------------------------------------- |
| `stablecoinId`   | `string`                                   | Pharos stablecoin ID of the anchor                                                |
| `onsetAt`        | `number`                                   | Unix seconds of the curated depeg onset                                           |
| `detected`       | `boolean \| null`                          | Scored detection outcome; `null` for all incomplete daily windows |
| `leadTimeDays`   | `number \| null`                           | Days from first elevated snapshot to onset; populated only when `detected=true` |
| `firstAlertBand` | `"ALERT" \| "WARNING" \| "DANGER" \| null` | First observed elevated band, including in partial windows; null if none observed |
| `alertDays`      | `number`                                   | Count of elevated (`ALERT`/`WARNING`/`DANGER`) snapshots inside the 14-day window  |
| `bandTransitions`| `number`                                   | Number of band changes across those elevated snapshots                            |
| `pegType`        | `string \| null`                           | `pegged<PEG_CURRENCY>` for PSI-eligible anchors; `null` otherwise                  |
| `evaluation`     | `object`                                   | `availability` (`available`, `partial`, `unavailable`), `reasons`, `observedDays`, `expectedDays` |

`evaluation.reasons` is empty for complete coverage, `history-unavailable` for no retained rows, or `incomplete-daily-history` when rows exist but do not cover all required midnights with valid observations. Per-anchor `alertDays`, `firstAlertBand` and `bandTransitions` describe retained observations, not a scored outcome for excluded windows.

### `GET /api/backfill-dews?repair=refresh-current&dry-run=true`

Current-state DEWS repair preview under the live `$1M` DEX trust floor, with candidate IDs and source/validation diagnostics. It is not an exact execution plan: execution rereads inputs and excludes malformed-core-input assets that preview can retain.

### `POST /api/backfill-dews?repair=refresh-current`

Immediately republishes current `stress_signals` rows under the live `$1M` DEX trust floor. The response includes the dry-run preview payload plus the executed `computeAndStoreDEWS()` summary.

### `GET /api/backfill-dews?repair=prune-history&dry-run=true`

Bounded DEWS prune preview: returns `totalMatchingRows`, an up-to-50-row `candidateRowsSample`, optional `stablecoin` scope, and the post-window history boundary.

### `POST /api/backfill-dews?repair=prune-history`

Each write accepts at most seven inclusive UTC days. Wider windows, including the default when it spans more than a week, return `400` before reading history. Split these into explicit `startDay` and `endDay` ranges. Dry runs retain the full preview window.

Deletes bounded `stress_signal_history` windows that cannot be deterministically recomputed because historical daily snapshots do not retain the DEX trust metadata required to replay the live `$1M` divergence gate.

**Query parameters**

| Param        | Type                                   | Default             | Description                                                                        |
| ------------ | -------------------------------------- | ------------------- | ---------------------------------------------------------------------------------- |
| `repair`     | `"refresh-current" \| "prune-history"` | required for `POST` | Selects the DEWS repair mode                                                       |
| `dry-run`    | `"true"`                               | —                   | Required for `GET` repair previews; optional on `POST` to preview without writes   |
| `stablecoin` | `string`                               | —                   | Optional tracked stablecoin ID for `repair=prune-history`                          |
| `startDay`   | `string`                               | `2026-03-09`        | Optional prune-window start day (`YYYY-MM-DD`, Unix seconds, or Unix milliseconds) |
| `endDay`     | `string`                               | current UTC day     | Optional prune-window end day (`YYYY-MM-DD`, Unix seconds, or Unix milliseconds)   |

### `POST /api/trigger-digest`

Queues deferred digest generation. An empty body, `{}`, or `{"kind":"daily"}` selects daily regeneration and bypasses its normal 1-hour dedup check. `{"kind":"weekly"}` selects weekly recovery on Monday UTC only; it preserves the weekly edition and channel dedup guards. A weekly intent expires when its requested UTC date ends, so it cannot backfill or generate another day's edition. The HTTP handler writes a bounded retryable intent into the `digest:force-run-request` D1 cache row and returns `202`; the dedicated `*/5 * * * *` digest-trigger poll slot runs due intents under the scheduled-event wall-clock and the selected job's existing lease. Transient failures retry with bounded backoff for up to three attempts, while permanent or exhausted failures remain as retained `dead_letter` state. A deliberate weekly intent has its own bounded attempt budget; it does not erase cron history or raise the automatic weekly recovery cap.

An optional JSON body instead updates exactly one editorial gate: `{"styleGateMode":{"daily":"enforce"}}` or `{"styleGateMode":{"weekly":"shadow"}}`. Only `daily|weekly` and `shadow|enforce` are accepted; unknown fields, malformed/unscoped values, and two-kind updates return `400` without mutation. A scoped update is **mode-only**: it writes only that kind's mode key and does not queue or overwrite `digest:force-run-request`. It returns `202` with `ok`, `accepted`, the full effective `styleGateMode: {daily, weekly}`, and `"Style gate mode updated; no digest generation queued."`, without a force-run `requestId`. An empty body or `{}` remains the explicit separate daily force-run trigger and returns both effective modes alongside the request ID. Weekly changes apply to the next eligible scheduled weekly generation/recovery, never an out-of-slot recap.

A JSON body of `{"llmProfile":{"daily":"heavy"}}` (or `weekly`, or `"standard"`) instead sets exactly one kind's digest generation profile in the D1 `digest:llm-profile:<kind>` key. It is likewise **profile-only**: it does not queue generation, returns `202` with the full effective `llmProfile: {daily, weekly}` and `"Digest LLM profile updated; no digest generation queued."`, and returns `400` without mutation for unscoped, two-kind, unknown-value, or combined (`kind`/`styleGateMode`) payloads. A failed post-write read surfaces as an error rather than a guessed state; reconcile the key as for a mode update. The scheduled jobs read a missing, invalid, or unreadable profile as `standard`. See [digest-pipeline.md](./digest-pipeline.md#llm-call) for what `heavy` runs.

Generation `kind` and `styleGateMode` cannot be combined in one request. Use a unique `Idempotency-Key` for each deliberate action. A scoped mode update can partially commit; the [editorial style gate](./digest-pipeline.md#editorial-style-gate) owns reconciliation under ADR-27. An explicit force-run can likewise have an ambiguous enqueue result; reconcile its original intent rather than manufacturing another generation. See [blocked-digest-edition.md](./runbooks/blocked-digest-edition.md#promote-or-roll-back-enforcement) for readiness and kind-local rollback.

**Response excerpt** (the full response also includes `styleGateMode: {daily, weekly}`)

```json
{
  "ok": true,
  "accepted": true,
  "requestId": "manual-digest-...",
  "message": "Digest trigger queued; will execute on the next polling tick (≤5 min)."
}
```

**Status:** `202 Accepted`

The worker no longer uses HTTP `waitUntil()` for this action. It enqueues the intent in D1 and returns immediately so the Access-gated ops proxy does not need to hold the HTTP request open for the full Anthropic generation window. The scheduled poll logs each run against the selected `daily-digest` or `weekly-recap` cron history and persists a compact `digest:last-trigger-result` cache entry for D1 inspection/future UI surfacing, including retry state, retained dead letters, and manual `skipped_locked` outcomes when another digest run already holds the lease. The current admin panel shows the daily enqueue result from the browser session; it does not yet render the persisted poll outcome or expose weekly recovery.

Unhandled pre-enqueue failures return unkeyed `500` with `{ "error": "Internal Server Error" }`, or keyed `503 execution_unknown`.

### `POST /api/trigger-yield-coverage-audit`

Recomputes the coverage-audit report after reviewed yield configuration is deployed. Uses the same `runYieldCoverageAudit`, `logCronRun`, `runCronWithLease` job identity, timeout policy, and declared connection allocation as the monthly audit. The monthly schedule remains `0 6 1 * *`.

Requires Cloudflare Access authentication and `X-Pharos-Admin: 1`, like `trigger-digest`. An optional `Idempotency-Key` deduplicates retries. No request body is required.

Execution is synchronous: keep the HTTP request open. The route does not launch long-running `waitUntil()` work. The worker applies this job's normal five-minute cron timeout, and the browser ops proxy waits up to 330 seconds so a slow audit still returns its real status. For an audit that runs longer than the client timeout, inspect cron history before retrying and prefer the machine API, which bypasses the browser proxy.

| HTTP status | Meaning |
| --- | --- |
| `200` | Audit finished with cron status `ok`. Inspect `/api/status` for the actual queue-budget verdict; completion alone does not mean the queue is healthy. |
| `409` | Another manual or scheduled audit owns the `yield-coverage-audit` lease. No second audit ran. |
| `503` | Non-healthy audit result. Unkeyed responses carry explanatory metadata; keyed failures become `execution_unknown`. A prior report may remain cached. |
| `500` | Unkeyed throw or persistence failure; keyed requests return `503 execution_unknown`. Check `crons["yield-coverage-audit"]` before retrying. |

`ok` responses include `job`, `status`, `itemCount`, and JSON-encoded `metadata`; keyed `5xx` failures use `execution_unknown`. Publication replaces the audit report and review queue, not hourly yield-source configuration, ranking rows, or yield history. Execution does record cron/producer history.

```bash
curl --fail-with-body --max-time 360 -X POST \
  https://ops-api.pharos.watch/api/trigger-yield-coverage-audit \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "X-Pharos-Admin: 1"
```

See the [yield-health runbook](./runbooks/yield-health.md#recompute-after-a-coverage-drain) for acceptance checks.

### `POST /api/reset-blacklist-sync`

Rolls back blacklist sync state to re-scan missed events. EVM chains are rolled back by 50,000 blocks; Tron is rolled back by 7 days. The action rewinds both typed and compatibility cursor columns, increments the attempt generation to fence late writers, and clears successful-scan freshness. Routed through `worker/src/router.ts`.

This is a global emergency rewind, not the recovery path for a known event manifest. Bounded data recovery must use a reviewed config/event-specific reconciliation so unrelated cursors are not moved.

**Response** (`evmReset` / `tronReset` are row-change counts from the `blacklist_sync_state` UPDATE, not block numbers)

```json
{
  "ok": true,
  "evmReset": 5,
  "tronReset": 2
}
```

### `GET /api/debug-sync-state`

Returns current blacklist sync state for all configured chains. Useful for diagnosing sync issues. Routed through `worker/src/router.ts`.

**Response**

```json
[
  {
    "configKey": "ethereum-usdc",
    "stablecoin": "USDC",
    "stablecoinId": "usdc-circle",
    "chainId": 1,
    "chainName": "Ethereum",
    "contractAddress": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "providerSource": "evm-logs",
    "cursorKind": "evm_block",
    "cursorValue": 19500000,
    "lastBlock": 19500000,
    "cursorAgeSec": null,
    "attemptGeneration": 12,
    "lastAttemptedAt": 1710503000,
    "lastSucceededAt": 1710503000,
    "lastSkippedAt": null,
    "lastFailedAt": null,
    "consecutiveSkips": 0,
    "consecutiveFailures": 0,
    "lastOutcome": "quiet",
    "lastObservedSafeHead": 19500000,
    "lastSafeHeadObservedAt": 1710503000,
    "lastEventAt": 1710500000,
    "lastEventAgeSec": 3600,
    "lastEventBlock": 19499999,
    "eventCount": 42,
    "lastRunStartedAt": 1710503000,
    "lastRunStatus": "ok",
    "lastErrorClass": null,
    "lastErrorMessage": null
  }
]
```

### `GET /api/rpc-provider-trial`

Operator-only report for Dwellir RPC parity and method-scoped routing readiness. It answers three questions from one read:

- credit ledger — this UTC month's local Dwellir credits against the configured cap (`budget`): attempted EVM JSON-RPC members (including retries, errors and no-response attempts) plus received native HTTP responses. This is conservative admission accounting, not the vendor's billed responses, which exclude error members; see [Metered supplemental provider budgets](./worker-and-api-limits.md#metered-supplemental-provider-budgets)
- `dwellir-evm` circuit state, so an operator can see whether the trial is currently demoted or held open (`circuit`)
- per-chain parity against an independent incumbent: retained runs, per-method availability, head lag, pinned state/log parity, first-touch and warm latency per method, latest-tag freshness, diagnostics, and pass/fail gates (`observation.chains[]`)

Diagnostic only: it never feeds scoring, public health, or the public API, and no other lane reads it. The response never contains the Dwellir API key — the report carries key presence (`budget.configured`) and credit accounting only. Registration lives in `worker/src/routes/admin-routes.ts`; the loader is `loadRpcProviderTrialReport` in `worker/src/lib/rpc-provider-parity/report.ts`.

This section owns the live report, freshness, retention and comparison contract. Dated probe captures, comparator reproductions and storage-capacity replays live in [RPC provider trial evidence](./process/worker-infrastructure-appendix.md#rpc-provider-trial-evidence); they are not current availability or rollout acceptance.

**Query parameters:** none.

**Response shape:** `RpcProviderTrialReport`, with per-chain `RpcParityChainSummary`, in `worker/src/lib/rpc-provider-parity/types.ts`. This illustrative excerpt is not a complete fixture; use those types for all per-method, comparator, window and failure fields.

```text
{
  "provider": "dwellir",
  "generatedAtSec": 1780000000,
  "budget": { "configured": true, "usable": true, "reason": "ok", ... },
  "circuit": { "state": "closed", "consecutiveFailures": 0, ... },
  "observation": {
    "runsRetained": 24,
    "chains": [{
      "chainId": "base",
      "routing": { "statePlacement": "preferred", "logScan": true },
      "headLagBlocks": { "p50": 0, "p95": 1, "samples": 24 },
      "stateParity": { "checked": 24, "matched": 24, "mismatched": 0, ... },
      "gate": { "passed": true, "failing": [] },
      ...
    }],
    ...
  },
  "observationError": null
}
```

`gate.failing` separates insufficient evidence from measured failures:

- `runs`: at least 24 retained chain runs.
- `insufficient-<method>-attempts`: at least 24 non-capability attempts for each Dwellir method category (`head`, `state`, `logs`, `latest`). `success-rate:<method>` requires ≥99.5% success for that category, excluding only its own capability refusals. A skipped/unrecorded method is unknown, not a success.
- `insufficient-comparable-samples`: 24 comparable head pairs; `head-lag`: p95 lag ≤ `max(3, ceil(6 / blockTimeSec))`.
- `insufficient-state-checks` / `state-parity`: 24 performed pinned comparisons and zero mismatches.
- `insufficient-log-checks` / `log-parity`: 24 performed comparisons and zero mismatches where log history is declared available; `logs-history-none` reports a deep pruned-window trap probe instead.
- `no-log-comparator`: the newest sample explicitly lacked its reviewed logs comparator. This fails closed even when older retained runs have sufficient log checks; it is not the `logs-history-none` exemption.
- `insufficient-warm-samples`: 24 runs per operator with at least two successful warm calls. `latency` compares p95 of each run's warm median: Dwellir ≤ comparator + 500 ms. First-touch is reported, never gated; neither metric measures TLS or actual connection reuse.
- `insufficient-latest-freshness-checks`: at least 24 discriminating fresh checks or stale verdicts from the configured served-block sentinel. Where no sentinel is deployed (XDC), the token-state proof owns that floor instead. Token proof coverage is opportunistic, not an additional sufficiency requirement where a sentinel exists. `latestFreshness.sentinel` and `.tokenState` keep their separate counts, including discriminating token opportunities. `latest-state-freshness` still fails if either sub-check was stale in any retained run.

`comparator` names the newest primary head/lag/state baseline, or the planned baseline when no samples exist. `logsComparator` names its separate logs baseline (the same reference on ordinary targets); explicit `null` records an unavailable reviewed logs pin. `comparatorsByStep` lists the actual references behind each method's retained observations, including failed calls and legacy recorded comparisons, so a window spanning a comparator change is not attributed solely to the newest host. State `lastMismatch` and `lastComparatorFailure` also carry the reference actually read. A split target's comparator latency is a composite of its step-specific baselines, not a single provider measurement.

`routing.statePlacement` is `preferred` when scheduled key/budget/circuit admission permits Dwellir and the chain is not disabled, otherwise `unavailable`. Preference is method/pin-scoped, not inventory membership or proof of a physical request. `routing.logScan` reports full-history log capability under that admission; retained-only Monad ranges still need an explicit interval/head check at the resolver. `DWELLIR_ROUTING_DISABLED_CHAINS` excludes listed production routes. CCIP state/log selection is independent, and page widths follow the first eligible provider. The read does not advance an open circuit to half-open; the next scheduled run may admit a cooled circuit. [Dwellir capacity preference](./process/worker-infrastructure-appendix.md#initialization-and-rpc-boundaries) records owner-approved capacity preference, not a claim that every trial gate passes or Dwellir is uniformly faster. Parity retains canonical independent incumbents, never compares Dwellir with itself and never automatically promotes providers.

`lastFailures` retains the newest five failed-call diagnostics per chain across both operators, newest first: `operator`, `step`, `method`, `blockParam` (tag/hex quantity/number, `fromBlock-toBlock` for `eth_getLogs`, or null; strings at most 64 characters), `httpStatus`, `rpcCode`, `message`, `errorClass`, and call clock `atSec`. Messages are sanitized with the safe-error helper, redact the actual configured header and URL-query authentication material before truncation, and are at most 160 characters. No URLs, keys, headers or full request/body payloads are retained. Older rows have no fabricated failure detail.

The Dwellir-only latest check keeps an explicit chain-local block-number sentinel on every target with a deployed sentinel: Multicall3's external getBlockNumber view at `0xca11bde05977b3631167028862be2a173976ca11` / selector `0x42cbb15c` on ordinary chains, and ArbSys's external arbBlockNumber view at `0x0000000000000000000000000000000000000064` / selector `0xa3b1b31d` on Nitro/Orbit targets. Nitro/Orbit Multicall3 returns Ethereum's L1 height, not the local L2 height; it is not a valid freshness sentinel on those targets. Each target requires a reviewed `latestStateProbe`; runtime magnitude heuristics and automatic method fallback are not used. XDC returned `0x` for both candidate sentinels, records an unavailable sentinel, and uses discriminating token-state observations for sufficiency instead.

The sentinel sequence is head H1 → `eth_call(latest)` yielding served block R → head H2, with no numeric references. The sole tolerance authority is `headLagThresholdBlocks(blockTimeSec)` in `worker/src/lib/rpc-provider-parity/report.ts`: T = `max(3, ceil(6 / blockTimeSec))`, the same six-second/minimum-three-block policy used by the head-lag gate. It is discriminating and `fresh` / `served-block-in-range` when H1−T ≤ R ≤ H2+T, or `stale` / `served-block-behind` below H1−T. This gives Arbitrum 24 blocks (0.25 seconds/block), Robinhood and HyperEVM six (one second/block), and Base three (two seconds/block). A fixed two-block allowance was insufficient for fast-chain/load-balanced skew: an Arbitrum served block 11 ahead of H2 is now inside its shared 24-block budget, not missing evidence. Ahead-of-budget results, any regressing head (which could be a reorg), or a failed step remain indeterminate; a fast advancing head does not exhaust a numeric bracket. Each sample preserves the `toleranceBlocks` actually used when acquired; summary `blockTolerance` reports the current chain's shared sentinel budget, without rewriting historical verdicts.

Every target also reads its own token contract's `totalSupply(latest)` (selector `0x18160ddd`), because a fresh block-number sentinel does not establish freshness for another `(to,data)` pair. Using the first chain head H1, the post-token-call head H2, and same-probe sentinel block R when available, its numeric Dwellir-only window is `[max(0,H1−T), max(H2,R)]`, with the same shared T as the sentinel. Including R avoids falsely declaring stale a moving HyperEVM value served at H2+2. Before numeric reads, H2 > H1+1 is indeterminate / `bracket-ancestry-gap`: no extra ancestry RPCs are made, and a fresh sentinel cannot turn that token bracket into a positive combined claim. Otherwise, every block in the window must be read, capped at ten (`RPC_PARITY_LATEST_MAX_NUMERIC_CALLS`); wider windows are inconclusive with no partial sampling. A match in a proven same-head hash or adjacent-head parent-hash bracket is `fresh` / `matched-numeric-block`, but unchanged window values are `discriminating: false`: quiet-token matches are inconclusive about a token-specific stale cache, not negative freshness evidence. Discriminating token coverage is opportunistic and not a sufficiency requirement where a sentinel exists; it remains the floor on XDC. A stable-hash H1=H2 miss reads one extra block A=end+1 when below the ten-reference cap: a match is indeterminate / `served-block-ahead` with `matchedBlock` A; a different value proves `stale` / `no-bracket-match`. A is a recorded reference call; the stored window stays `[max(0,H1−T), max(H2,R)]`. An unreadable A, usually the not-yet-produced next block on slower chains, leaves the miss indeterminate, so sentinels remain the stale-`latest` detector; XDC, without one, can prove token staleness only when A is readable. At the cap, the miss is indeterminate / `bracket-too-wide`; advancing-head misses stay indeterminate / `moving-bracket-no-match`. H1 and H2 headers fence the known head bracket, with H2 checked again after numeric reads; references through R do not require a separate future header. Detected reorgs, regressing heads, failed reads, or an unavailable numeric block above H2 remain indeterminate, never stale. Arbitrum, Monad, MegaETH and Cronos already exceed the token cap with stationary heads; their sentinel evidence can still satisfy freshness sufficiency.

Samples retain `sentinelFreshness` and `tokenFreshness`, including both sub-verdicts, the exact contract/selector read, acquired tolerance, heads, latest/numeric values, and token `referenceEndBlock`. The combined `latestFreshness` is stale if either check is stale; otherwise a deployed sentinel must be fresh and the token check matched or was `bracket-too-wide`. On XDC without a deployed sentinel, the combined verdict uses the actual token verdict. A failed token read or regressing/reorg bracket never becomes a positive combined claim. A discriminating fresh sentinel remains discriminating in the combined report when a quiet token matches; token-specific discrimination remains visible separately in `.tokenState`. `lastStale` names the selected failing check's actual method, run clock, budget, heads and value/reference payload.

`latency.<operator>.firstTouch` and `.warm` contain p50/p95 and sample count for every category. The first request to an origin within the run is first-touch; later requests to that origin are warm even across targets. Per-call percentiles include failed calls; `warmRunMedian` uses successful calls only, while availability gates failures separately. `latest` now counts only actual latest-tag calls; numeric near-head state reads are `reference`, block-header reads are `header`, and initial/post-sentinel/post-token heads remain `head`. Pre-v6 mixed calls appear only in `legacy-latest` and cannot satisfy `success-rate:latest` or its attempt floor. Historical pinned state/log checks remain `state` / `logs`; the comparator performs no latest check.

A numeric reference strictly above the served H2 that returns a not-found / `HeaderNotFound` / “No state available” / “header not found” RPC error records `reference-unavailable`. It increments `availability.<operator>.reference.referenceUnavailable`, never successes, and is excluded from the provider-availability denominator and provider failure aggregates. The token bracket and combined freshness stay indeterminate with that reason, even alongside a fresh sentinel. The same error at/below H2 or on an actual latest-tag call remains a provider failure. `served-block-behind` and complete stable-bracket `no-bracket-match` stale detection are unchanged.

The compressed v7 store retains `rpc:provider-parity:dwellir:v1` and reads v1–v6. Exact detailed runs keep dictionary-encoded layouts, lossless millisecond timings, delta-encoded heights and full dual-check values/provenance (20 Dwellir / four comparator calls maximum). Oldest detailed runs are byte-pruned under the unchanged 240 KiB serialized compressed-envelope and 4 MiB raw ceilings; seven days / 168 runs are upper bounds, not a guaranteed detailed window. `observation.windowStartSec` / `windowDurationSec` name that actual retained span; chain `windowStartSec`, `windowEndSec` and `windowDurationSec` name only the current host's actual detailed samples. Latency, head lag, `runs`, `dwellirSuccessRate`, failure diagnostics and error/failed-step aggregates use these details.

V7 additionally retains compact per-run gate counters independently for seven days / 168 runs (84 scheduled two-hourly invocations per seven days); detailed byte pruning never removes them. `gateWindow` names each chain's counter span and sample count. `stateParity`, `logParity`, per-method `availability` and both latest-freshness counters/gates use this window, preserving mismatches, provider failures and stale verdicts after their detailed run is pruned. Sparse state mismatch identities retain their run clock, block and actual comparator; stale identities retain their clock, reason, contract/selector, heads and acquired budget. Exact stale token values remain available only while their detailed proof is retained. Head-lag/warm-latency and minimum-run gates still require 24 actual detailed samples; comparison/attempt/freshness floors remain 24. No synthetic calls, timings, token values or missing historical coverage are inferred.

Legacy rows seed counters only from still-retained evidence: a mismatch already byte-pruned before v7 cannot be recovered. V1's unknown attempts/timings/freshness, v2's unknown discrimination, v3's single comparator and v4's split provenance remain unchanged; mixed pre-v6 calls remain `legacy-latest`. Detailed failure messages keep the newest-five policy. Appended targets preserve history; changed Dwellir hosts reset only that target's detailed and counter windows, including on report reads. Reordering targets resets history. An oversized newest raw run fails persistence with `rpc-parity-raw-row-budget`. **Rollback:** v1–v6 readers reject v7; preserve/export the exact cache row before rolling back. The old reader's next write resets history rather than interpreting v7 counters. An undecodable current-reader payload is replaced by the incoming run and reports `storeReset: true`; a transient store-read failure leaves the retained window untouched and reports `published: false` with `runsRetained: null`. Restoring a saved v6 row loses evidence collected since that backup.

Report reads expire detailed runs, gate counters and latest evidence older than `RPC_PARITY_RETENTION_SEC` at `generatedAtSec`, even without writes; the exact seven-day cutoff is retained. Expired windows fail sufficiency gates.

`errorClasses` and `comparatorErrorClasses` count samples with provider failures (`range-cap`, `result-cap`, `rate-limited`, `capability`, `server-error`, `timeout`, `network`, `rpc-error`, `invalid-response`). `failedSteps` counts failed method categories per operator; `lastComparatorFailure` names its run clock, category, class, HTTP status and actual comparator reference. Invalid method result shapes are failures, not successes. HTTP 5xx stays `server-error` even if its body mentions an unsupported operation; HTTP range/result-cap bodies retain their specific class. Unavailable reads never count as state/log mismatches: both operators must answer for a comparison. Dwellir state/log reads are still attempted when the comparator's corresponding method fails; an unresolved logs pin skips that method without issuing either operator's log read. Reviewed keyless comparator pins, including Astar's, live in `RPC_PARITY_TARGETS` (`worker/src/lib/rpc-provider-parity/targets.ts`); dated comparator reproductions live in [RPC provider trial evidence](./process/worker-infrastructure-appendix.md#rpc-provider-trial-evidence).

Worldchain's reviewed keyless comparator is the dRPC pin in `targets.ts` ([provider listing](https://drpc.org/chainlist/worldchain-mainnet-rpc)). Its distinct origin prevents the configured census Alchemy bearer from reaching public comparator reads.

Chiliz and Viction append BRZ and USDC targets respectively, with reviewed independent public comparator pins in `targets.ts`. Both use deployed Multicall3 sentinels. These parity pins do not add public registry routes; their production Dwellir endpoints are registry routes under the reviewed Dwellir-only admission. `shared/lib/dwellir-chains.ts` owns their state/log capability. Viction refuses `finalized` and Chiliz returns genesis for it, so both carry `finalizedTagUnsupported`.

HyperEVM explicitly separates comparator roles: its reviewed keyless dRPC pin supplies head/lag and numeric state, while the reviewed reth Alchemy logs pin supplies logs with its origin-registered bearer header. Missing Alchemy configuration/auth still permits head/numeric-state checks; logs remain unchecked with `logParity.skippedReason = "no-comparator"`, without substituting native log indices. One Alchemy head read immediately before its log read genuinely warms that separate origin; its reference and first-touch phase are recorded, without changing the primary head/lag/state baseline or the two-warm-call floor.

Log identities remain exact; no normalization or exclusion turns shifted/missing logs into a pass.

The two-hourly lane is strictly serial (`maxConnections: 1`) with a four-minute internal deadline, default five-minute wrapper and eight-second request timeout clipped to remaining time. It selects at most 14 of the reviewed targets at `floor(atSec / 3600) % 3`; the three UTC-hour slices cover the roster within any three consecutive delivered runs, or six hours of normal cadence. Slice boundaries and the cyclic wraparound can observe a target twice per cycle. Selection is not successful observation: deadline, abort, comparator and credit-admission failures remain explicit.

For answered calls without retries/skips, an ordinary sentinel target uses nine baseline calls, two sentinel calls, then two hash-fence calls plus its numeric references when the token window is feasible; a too-wide window costs 11 calls. XDC omits the two sentinel calls, and HyperEVM adds its separate log-origin head. A `logsHistory: none` trap replaces the regular log pair. These per-target costs and the two-hourly three-slice rotation determine the roster's call and credit envelope; re-derive it from `RPC_PARITY_TARGETS` in `worker/src/lib/rpc-provider-parity/targets.ts` and the [capacity appendix](./process/worker-infrastructure-appendix.md#cron-slot-capacity-and-connection-pool-budget) rather than copying roster totals here. The lane's four-minute internal deadline retains partial coverage when it cannot finish; stored/report `skips` names `no-comparator`, `no-dwellir-entry`, `deadline`, and `aborted`, with latest clock/reason and unknown legacy gaps. An unavailable HyperEVM logs pin stays a retained partial sample, not a whole-chain skip.

A transport timeout assigned less than the full eight-second request budget is a lane `deadline` stop on either operator: the incomplete chain is skipped, not counted as a provider failure or method attempt. Full-length timeouts remain provider failures, even at the run-deadline boundary. Parent-signal cancellation remains `aborted`; HTTP/RPC failures that actually answer remain measured failures. Existing failures are not retroactively relabeled.

`budget.reason` is `ok` when the ledger is readable and under cap; otherwise `not-configured`, `provider-budget-exhausted`, or `ledger-unreadable`. `budget.usedCredits` is `null` when the key is unconfigured or the ledger is unreadable. An absent circuit row yields a closed `circuit` object with zero failures and `updatedAtSec: null`; `circuit: null` means its read failed. `observation` is `null` with `observationError` set when stored parity samples cannot be read. Diagnostic failures still return `200`, preserving independently available budget/circuit evidence.

**Error responses:** `401` without a valid admin credential, as for every ops route. Diagnostic failures inside the report are reported in the body rather than as an HTTP error status.

### `POST /api/remediate-blacklist-amount-gaps`

Admin-only bounded remediation endpoint for recoverable **EVM** blacklist rows. Candidate selection excludes Tron before the row limit; explicit `chainId=tron` returns `400` without event reads/writes. Tron amounts use the separate [transfer-replay lane](./process/blacklist-sync-architecture.md#event-and-coverage-rules). Amountless EVM freezes/releases require complete same-block transfers to reconcile exactly with balances bracketing that block, then replay before the target log. Success uses `historical_balance`; proof failures are terminal `event_time_unreconciled`, provider failures retry. Recovered zero cannot trigger EURC mirror suppression. Existing amounts and suppressed history are not blindly rewritten; automatic legacy `event_time_unproven` re-review belongs to scheduled repair, outside this route's gap-only selection.

Event-amount remediation hydrates chain RPC endpoints and uses the existing historical-balance provider stack, with optional dRPC. Emitted destroy amounts retain Etherscan receipt evidence. Independent current-balance snapshots keep their own evidence rules.

**Authentication:** same admin auth as other ops endpoints.

**Idempotency:** supported via optional `Idempotency-Key`.

**Inputs** — Query parameters or JSON body; body overrides follow numeric-query validation.

- `chainId?: string`
- `stablecoin?: BlacklistStablecoin` from the shared `BLACKLIST_STABLECOINS` set
- `limit?: number` default `25`; max `200` in dry-run mode, max `100` in write mode (`dryRun: false`) so updates commit in one atomic D1 batch — a larger write-mode limit returns `400`
- `dryRun?: boolean` default `true`
- `onlyMissingProvenance?: boolean` default `false`; set `true` to restrict the pass to legacy rows missing contract/config provenance
- `maxAttempts?: number` default `25`, clamped to `0`–`10000`; selects rows with attempt count at most this value, or disables that filter at `0`

**Dry-run response excerpt** (also returns `filters`, `truncated`, budget diagnostics, and `sample`)

```json
{
  "ok": true,
  "dryRun": true,
  "candidateCount": 26,
  "resolutionCounts": {
    "resolved": 26,
    "missing_config": 0,
    "ambiguous_config": 0
  }
}
```

**Write-enabled response excerpt** (also returns `filters`, candidate/resolution counts, truncation/budget diagnostics, and `cacheInvalidation`)

```json
{
  "ok": true,
  "dryRun": false,
  "applied": {
    "resolved": 26,
    "resolvedZero": 26,
    "providerFailed": 0,
    "configMissing": 0,
    "configAmbiguous": 0,
    "budgetUsed": 26,
    "budgetLimit": 900
  }
}
```

`applied.*` counts rows whose CAS-guarded write is persisted for this run, including an ambiguous-commit retry whose replayed statements report no changes; a non-zero applied count invalidates the blacklist-derived summary and gap-metric cache rows.

### `GET /api/admin-action-log`

Returns recent audited actions (actor, target, result, HTTP status, details), including dispatched catalog inspections/previews and handler-owned events. Internal probes, payload-conflict replays, and pre-dispatch method/access rejections are excluded.

**Authentication:** admin. **Optional query:** `?limit=<1-200>` (default 50).

Malformed `limit` defaults to `50`; out-of-range `limit` is clamped to `1..200`.

Catalog rows contain only allowlisted operational metadata: canonical path/method, configured scope and target, dry-run/live/inspect mode, result status, HTTP status, execution certainty, result mode, replay state, and an opaque SHA-256 idempotency identity when the request supplied a valid key. Request bodies, arbitrary query parameters, authentication headers, raw handler responses, and plaintext tokens are never stored. Keyed catalog intents are unique by action and opaque intent identity; a same-key replay does not create another row, while a distinct key records a new intent. If the first audit write was transiently missing, a replay can backfill it; the original non-replay outcome remains authoritative over an earlier replay placeholder.

For browser actions, `actor` is the normalized email from the signature-verified operator UI Access JWT, forwarded by the Pages proxy; browser-supplied actor headers are ignored. Direct callers are attributed from their own verified Access JWT: a human token's email, otherwise `service:<client ID>` (see [Admin Auth And Idempotency](#admin-auth-and-idempotency)). If canonical audit persistence fails after an idempotent result exists, the router returns `503 audit_persistence_failed`; retrying with the same key replays the result and retries the audit write without rerunning the effect.

**Response**

```json
{
  "entries": [
    {
      "id": 42,
      "at": 1700000000,
      "actor": "alice@pharos.watch",
      "action": "reset-blacklist-sync",
      "target": "blacklist-sync",
      "result": "ok",
      "httpStatus": 200,
      "details": { "cleared": 1 }
    }
  ]
}
```

### `POST /api/admin-telegram-broadcast`

Sends a pre-rendered maintenance/broadcast message to Telegram subscribers via the pending queue. Live calls submit one message per target chat per chunk; a conflicting (job, chat, chunk) row is ignored, never rewritten, so rows already sending, sent, or execution-unknown keep their state. The dispatch cron delivers them with the same per-chat rate-limit isolation and wall-clock retry semantics as regular alerts. Handler-owned audit writes are best-effort; some early rejections are not logged.

**Authentication:** admin (`X-Pharos-Admin: 1` header required).

**Body**

```json
{
  "messageHtml": "<b>Pharos maintenance</b>\nThe bot will be offline 10:00-10:15 UTC.",
  "scope": "all",
  "dryRun": true,
  "canaryChatId": "123456789"
}
```

`scope` is `all` (every row in `telegram_subscribers`), `deliverable-watchers` (rows with at least one active global, per-coin, or preset alert follow), or `global-subscribers` (rows where at least one `global_alert_*` flag is set). `dryRun` is required and must be a boolean. `messageHtml` must be a non-empty string, is capped at 16,000 characters, and uses Telegram HTML formatting; long bodies are split via the same chunking pipeline as alerts, and a body that cannot be split into Telegram-sized chunks is rejected before any send or enqueue. Dry-run and live requests preflight the supported Telegram HTML subset before target selection or enqueue: `a[href]` (only `https:` and `tg:` links), `b`/`strong`, `i`/`em`, `u`/`ins`, `s`/`strike`/`del`, `code`, `pre`, `tg-spoiler`, and `blockquote` with optional `expandable`, plus simple named/numeric HTML entities. Live requests require `canaryChatId`, an operator-controlled private-chat ID, and exclude that ID from the fleet enqueue after sending every chunk to it silently with link previews disabled. The retired `acknowledgeBacklogRisk` field is ignored like any other unknown key and cannot bypass the TTL-reserve gate.

**Dry-run response (`dryRun: true`)**

```json
{
  "targetChatCount": 1247,
  "chunkCount": 1,
  "targetMessageCount": 1247,
  "pendingCapacity": {
    "total": 0,
    "active": 0,
    "due": 0,
    "deferred": 0,
    "expired": 0,
    "nearTtl": 0,
    "oldestPendingAgeSec": null,
    "oldestDuePendingAgeSec": null,
    "estimatedDrainTimeSec": 0,
    "drainBudgetPerRun": 1800,
    "dispatchIntervalSec": 300
  },
  "deliveryEstimate": {
    "currentPendingActive": 0,
    "projectedPendingMessages": 1247,
    "drainBudgetPerRun": 1800,
    "adminBroadcastTtlSec": 2700,
    "estimatedDrainTimeSec": 300,
    "minimumTtlReserveSec": 900,
    "remainingTtlReserveSec": 2400,
    "hasMaterialTtlReserve": true,
    "fitsWithinMinutes": {
      "5": true,
      "15": true,
      "30": true,
      "60": true
    }
  },
  "htmlPreflight": "ok",
  "canary": {
    "requiredForLive": true,
    "chatId": "private:***789",
    "wouldSendChunkCount": 1
  },
  "sample": ["group:***100", "private:***200", "private:***300", "private:***400", "private:***500"]
}
```

`pendingCapacity` is the full `TelegramPendingCapacitySnapshot` (`worker/src/telegram/outbox/pending-capacity.ts`), including the sending, cleanup and execution-unknown counters omitted from the example above. `sample` shows up to five masked targets in chat ID order. Samples, response `canary.chatId` and audit `canaryChatId` show chat type and only the final three digits of IDs with at least six digits. Shorter IDs show only the type and mask. These labels can collide. `targetMessageCount` covers only the fleet rows; when the supplied canary is also in the selected scope, it is excluded from that count. No Bot API call or queue write occurs during dry-run. Successful dry-runs and HTML preflight failures both attempt admin audit writes.

**Live response (`dryRun: false`)**

```json
{
  "enqueued": 1247,
  "jobId": "broadcast:0123456789abcdef0123456789abcdef",
  "canary": {
    "chatId": "private:***789",
    "chunksSent": 1
  },
  "deliveryEstimate": {
    "projectedPendingMessages": 1247,
    "estimatedDrainTimeSec": 300,
    "minimumTtlReserveSec": 900,
    "remainingTtlReserveSec": 2400,
    "hasMaterialTtlReserve": true
  }
}
```

Before enqueue, live execution requires the generic `telegram-api` circuit to admit sends and sends the exact chunks to the private canary. A rejected, uncertain, or incomplete canary prevents the fleet job. On success the request records one `broadcast:<digest>` job (`jobId`) with the 45-minute admin TTL; the five-minute dispatcher fans it out to the scope, excluding the canary chat, and drains it at broadcast priority behind risk alerts. `enqueued` reports the projected non-canary chat/chunk messages (`fleetChatCount * chunkCount`).

**Error responses:** `400` for invalid JSON, empty or over-16,000-character `messageHtml`, unknown `scope`, non-boolean `dryRun`, malformed `canaryChatId`, or a live request without `canaryChatId`. `422` for malformed/unsupported Telegram HTML, an unsplittable message body (`reason: "message-not-splittable"`), or a canary rejected for formatting/bad-request reasons. `409` when the projected fleet backlog cannot retain the hard 15-minute reserve inside the 45-minute admin TTL, or when the `telegram-api` circuit is open (`reason: "transport-outage"`). `503` covers a non-formatting canary failure; unkeyed `500` covers a missing live bot token or unhandled failures. Keyed `5xx` outcomes return `503 execution_unknown`, without these bodies. Canary rejection bodies report `fleetEnqueued: 0`.
