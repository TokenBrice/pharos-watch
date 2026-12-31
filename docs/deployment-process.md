# Deployment Process

Production deploy flow, GitHub Actions release gate, credential boundaries, and rollback runbook. Local commands live in [Testing](./testing.md#commands) and [Scripts](./scripts.md#pr-and-release-gates).

## Core Rules

1. Protected `main` requires PRs and `PR gate`. Merges and the daily `50 8 * * *` Pages rebuild run [`deploy-cloudflare.yml`](../.github/workflows/deploy-cloudflare.yml). Manual dispatches and credentialed refresh workflows require `refs/heads/main`.
2. Never push directly to `main`; push/publish/release requests authorize a protected-main PR branch.
3. Merge release PRs with `gh pr merge --merge` (never squash/rebase); confirm a two-parent `main` commit containing the PR head SHA.
4. Run focused checks locally; GitHub Actions owns readiness. `npm run check:release` is an explicit offline rehearsal.

## Release Snapshot State Machine

1. **Classify** — inspect git state and Pages/Worker impact; preserve unrelated work.
2. **Prepare** — logical commits, regenerate/commit tracked artifacts (`npm run check:generated-artifacts`), run focused checks.
3. **Publish** — push branch, wait for `PR gate`, merge with `--merge`, map PR head SHA to `main` and deploy run.
4. **Prove deployment and operation separately** — verify Worker 100% SHA activation and/or Pages `/__pharos_release.json`; cron/scheduler/ingestion/memory/migration changes also require first-execution proof under [Operational Acceptance](#operational-acceptance).

## Optional Worktree Flow

Use only when requested (`npm run agent:worktree -- --path P --base REF`, then `--apply` with printed SHA, or `git worktree add ".worktrees/$FEATURE" -b "$BRANCH" origin/main`). Disposable only when clean and merged to `main`; exclude `.worktrees/` and `.claude/worktrees/` from repo-wide searches.

## CI Deploy Sequence

Graph: `plan → (deploy-worker ∥ pages-prepare) → pages-release → (worker-acceptance ∥ pages-acceptance) → incident (schedule only)`. Unselected surfaces skip cleanly under the non-canceling `production-deploy` lock.

1. **Plan:** full-history diff selects Pages and/or Worker on `push` (comparing active production Workers against `HEAD`). Lockfile and non-`"scripts"` `package.json` diffs select both; verified `"scripts"`-only diffs skip deploy. On `schedule` (`50 8 * * *`), `plan` never deploys Workers, fails closed (`worker_parity_failed=true`, triggering `incident` `key: rebuild-pages`) if active Workers lag with Worker-impacting changes (or if an out-of-band `wrangler` rollback omitted the deploy SHA message), and skips Pages only when live `/__pharos_release.json` is fresh for `HEAD`, yesterday's dataset edition, today's daily digest, and (on UTC Mondays) today's weekly recap. Scheduled `pages-release` also verifies `plan_attempt == github.run_attempt` and `github.sha == refs/heads/main` before mutating production, so "Re-run failed jobs" cannot reuse stale Worker parity (if `main` advances mid-run on a non-Pages commit, dispatch `surface=auto` on `main` to recover that day's refresh). Manual dispatches support `surface=auto|both|worker|pages` (default `auto`) and `force_pages_rebuild`. Recovery from `worker_parity_failed`: fix and redeploy Workers with `surface=auto` or `both`, or publish Pages alone with `surface=pages` while Workers are intentionally rolled back.
2. **Worker preflights & D1 (`production`):** uncached `npm ci`, `bootstrap:generated:worker`, concurrent read-only preflights (scrubbing Cloudflare creds from local subprocesses): `check:migrations`, `check:worker-package` (both roles), Cloudflare Queues REST preflight (reserve + V9), `check:remote-d1-baseline-ledger`. Upload pinned catalog (`If-None-Match: *` + readback), then apply unapplied D1 migrations once before Worker deploy.
3. **Strict paired Worker deploy:** deploy heavy (`worker/wrangler.heavy.toml`) with `--strict` + SHA message, prove 100% traffic via [`verify-worker-deployment.ts`](../scripts/ci/verify-worker-deployment.ts) (10 s poll, 60 s cap), then deploy and prove public (`worker/wrangler.toml`). Batch both `worker-version-activated:<uuid>` and `worker-active-version:{heavy,public}` markers in one D1 execute call after both proofs pass.
4. **Pages prepare (no creds, parallel):** uncached `npm ci` + `generated:compile-input`, packing `node_modules` and compile inputs into a 1-day zstd artifact (separate secret-free `pages-prepare` job inside `deploy-cloudflare.yml`).
5. **Pages release (after Worker succeeds/skips):** shallow checkout + restore workspace (no `.next/cache`), refresh digests/depegs/datasets against `https://site-api.pharos.watch` (`SITE_API_SHARED_SECRET` + `SITE_SESSION_SIGNING_KEY`, rolling back datasets/redirects on failure), run `generated:post-refresh` + bulk detail snapshots (`PHAROS_DETAIL_SNAPSHOT_SOURCE=bulk`), scrub secrets before `next build --webpack` (`PHAROS_OG_EVERGREEN_MAP_ONLY=1`, `PHAROS_RELEASE_PR_TYPECHECKED=1`) and `postbuild`, scan `out/` and the 14-day `pages-release-data-<sha>` archive for leaked secrets, run `check:pages-release`, write extended `out/__pharos_release.json` (`refreshedAt`, `refreshComplete`, `datasetEditionDate`, `latestDailyDigestDate`, `latestWeeklyDigestDate`), run `publish:social-previews --execute` and `publish:dataset-editions --execute` in parallel, deploy `out/`, and verify SHA + CSP/inline-script checks on immutable `pages.dev`.
6. **Parallel acceptance:** dependency-free Node 24 (`--experimental-strip-types`) `worker-acceptance` (canaries + route sweep) and `pages-acceptance` (matching exact `commit`, `runId`, `runAttempt`, and scheduled `refreshComplete`) emit per-surface verdicts. On `schedule`, the serialized `incident` job reconciles `key: rebuild-pages` via `.github/actions/upsert-incident-issue`, standing down (`unavailable`) on superseded/pending acceptance or obsolete reruns. Post-deploy first-execution grading is owned by `cron-liveness.yml`'s 4-hour schedule and manual dispatch (`mode=post-deploy`), rather than a per-deploy kick (so a Worker version superseded inside the 4-hour window is graded as superseded unless dispatched manually).

Manual dispatches (`main` only):

```bash
gh workflow run "Deploy to Cloudflare" --repo TokenBrice/pharos-watch --ref main -f surface=auto # or both | worker | pages
gh workflow run "Deploy to Cloudflare" --repo TokenBrice/pharos-watch --ref main -f surface=pages
```

## Reserve Queue Provisioning

Create both public queues once (`pharos-reserve-continuation` 1d, `pharos-reserve-continuation-dlq` 14d):

```bash
npx --no-install wrangler queues create pharos-reserve-continuation --delivery-delay-secs 0 --message-retention-period-secs 86400
npx --no-install wrangler queues create pharos-reserve-continuation-dlq --delivery-delay-secs 0 --message-retention-period-secs 1209600
```

CI checks both via the Cloudflare Queues REST preflight against `worker/wrangler.toml` queue bindings. Rollback: `WORKER_RESERVE_QUEUE_MODE=off` with `WORKER_RESERVE_RECOVERY_MODE=recover` ([reserve queue recovery](./runbooks/lease-and-breaker-recovery.md#reserve-queue-recovery)).

## Safety Score V9 Queue Provisioning

Heavy-only V9 evaluation ([ADR-26](./architecture.md#adr-26)) uses `pharos-v9-continuation` (1d) and `pharos-v9-continuation-dlq` (14d):

```bash
npx --no-install wrangler queues create pharos-v9-continuation --delivery-delay-secs 0 --message-retention-period-secs 86400
npx --no-install wrangler queues create pharos-v9-continuation-dlq --delivery-delay-secs 0 --message-retention-period-secs 1209600
```

CI checks both via the Cloudflare Queues REST preflight against `worker/wrangler.heavy.toml` queue bindings. Caps: 640 catalog / 450 active in Queue mode (`WORKER_V9_QUEUE_MODE=on`); monolithic `"off"` caps at 397 active (retaining accepted publication on `resource-budget-exceeded`). Rollback: heavy `WORKER_V9_QUEUE_MODE=off`.

## Social Preview Storage Prerequisites

1. Create permanent R2 bucket `pharos-social-previews` and bind Pages `SOCIAL_PREVIEWS` (`evergreen/v2/`, `scorecards/v1/`, `datasets/v1/`).
2. No object-expiry lifecycle; maintain indefinite locks (`evergreen-v2-permanent`, `scorecards-v1-permanent`, `datasets-v1-permanent`).
3. Ensure D1 has `social_scorecard_daily_quota` before Pages creator activation (`DB`, `SELECTOR_SNAPSHOT_IP_HASH_SECRET`, aligned `SITE_SESSION_ENFORCEMENT`/`SITE_SESSION_SIGNING_KEY`).
4. Pass `production` secrets `R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID` / `R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY` + `CLOUDFLARE_API_TOKEN` (Pages Read + R2 Read) to the `pages-release` job in `deploy-cloudflare.yml`.
5. Pre-activation publisher runs create-only `publish:social-previews --execute` and `publish:dataset-editions --execute` (`If-None-Match: *`). On byte mismatch, stop and backfill locally via `npm run publish:dataset-editions -- --backfill-from <YYYY-MM-DD> --release-data-dir <dir> --execute` (dry-run first, with local `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, and `R2_SOCIAL_PREVIEWS_*` keys); never overwrite permanent objects.

## Public Snapshot Archive Storage Prerequisites

Before deploying public `PUBLIC_SNAPSHOT_ARCHIVE` (`worker/wrangler.toml`), create private R2 bucket `pharos-public-snapshot-archive` with no expiry lifecycle and indefinite locks on `pinned/public-snapshots/v1/` and `manifests/`. `offload-public-snapshots.ts --execute` requires the lifecycle receipt and Time Travel bookmark.

## GitHub Deploy Inputs

- **`production` secrets:** `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SITE_API_SHARED_SECRET`, `SITE_SESSION_SIGNING_KEY`, `R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID`, `R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY`, `CLOUDFLARE_D1_WRITE_API_TOKEN`. Attach per-step only.
- **Monitor/tool secrets:** `CLOUDFLARE_MONITOR_API_TOKEN` (Workers Scripts + D1 Read), `CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN` (Analytics Read + Observability Write), `CLOUDFLARE_ACCOUNT_STATE_DRIFT_API_TOKEN` + `CLOUDFLARE_ZONE_ANALYTICS_READ`, `R2_MEASUREMENTS_ACCESS_KEY_ID` / `R2_MEASUREMENTS_SECRET_ACCESS_KEY`, `PHAROS_API_KEY` (`SMOKE_API_KEY`), `OG_REFRESH_GITHUB_TOKEN`.
- **Site-session & build vars:** `NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `NEXT_PUBLIC_GA_ID`; release-marker overrides `PHAROS_RELEASE_MARKER_*`. Align `SITE_SESSION_SIGNING_KEY` (`_PREVIOUS` for 7d+60s rotation) and `SITE_SESSION_ENFORCEMENT` across Worker and Pages.

### First heavy deployment prerequisites (ADR-38)

1. Share D1 `8f3f54ca-e035-4cdf-9ec5-a4fbbe48b27a`; never create a second authority.
2. Provision heavy secrets (`COINGECKO_API_KEY`, `ALCHEMY_API_KEY`, `DRPC_API_KEY`, `TRONGRID_API_KEY`, `DWELLIR_API_KEY`, `GRAPH_API_KEY`, `HEAVY_EXECUTOR_SHARED_SECRET`) via `wrangler secret bulk --config wrangler.heavy.toml`; keep `ETHERSCAN_API_KEY` and `M0_API_KEY` public-only.
3. Provision identical `HEAVY_EXECUTOR_SHARED_SECRET` on both Workers before `PROJECT_TAPE_PLACED_EXECUTOR = "on"`; roll back via `"off"` on public.
4. Heavy `SAFETY_CAPTURE_ARCHIVE` binds `pharos-measurements` (`180d-capture-cleanup` on `captures/`; `pinned/worker-catalog/v1/` permanent). Never recreate the retired V9 Workflow pilot.

## Reference and supply rollout

Schemas `0315`–`0318` live in `worker/migrations/0000_baseline.sql`. Rollback floor: `55d89c34f` (public `0e4a4717`, heavy `67448132`; [#2117](https://github.com/TokenBrice/pharos-watch/issues/2117)). Keep OUSD receipt-aware (`MINT_BURN_DISABLED_IDS` before any legacy writer). Dormant switches ([#2118](https://github.com/TokenBrice/pharos-watch/issues/2118)): `PUBLISH_FX_REFERENCE_EVIDENCE = false`, Kinesis wrapper cutover (`shared/lib/supply-perimeter-changes.ts`), USDT holder pressure (`worker/src/lib/mint-burn-scoring.ts`).

## Independent production monitors

Read-only monitors outside `production-deploy`: [`production-canaries.yml`](../.github/workflows/production-canaries.yml) (daily API/OG/Pages/HTTPS/SEO/performance + `signals` for HyperCore USDC and DEX liquidity drift; monthly Safe Browsing; manual opt-in `include_dwell`), [`worker-memory-monitor.yml`](../.github/workflows/worker-memory-monitor.yml) ([cron-slot-abandonment](./runbooks/cron-slot-abandonment.md#first-checks)), and [`cron-liveness.yml`](../.github/workflows/cron-liveness.yml) (`43 */4 * * *`, 4-hourly Worker kick and `post-deploy` first-execution grading).

[`check-post-deploy-first-execution.ts`](../scripts/ci/check-post-deploy-first-execution.ts) grades critical/changed jobs, queues, `sync-dex-liquidity`, and `compute-safety-score-v9` per Worker version, fetching 3 pre-deploy runs to classify chronic upstream degradations as `pre-existing` while failing closed on new degradations/errors. Active failures update `Post-deploy first-execution failure` (`Due:` + `<!-- post-deploy-failed-jobs: ... -->`); unreadable inputs fail closed as `unavailable`.

## Operational Acceptance

Activation and runtime health are separate (`scripts/ci/run-post-deploy-acceptance.ts`: `passed|failed|superseded|pending`, `failureKind: "deployment" | "operational"`). Prefer nonurgent Worker activations after `:22` V9 publication (avoid `:16`–`:22`, and `:08`–`:17` for Liquidity/Pricing releases).

| Change risk | Deployment proof | Operational acceptance |
| --- | --- | --- |
| Pages/static | Immutable URL + `/__pharos_release.json` SHA | Narrow route / SEO smoke |
| Worker HTTP | Sole 100% SHA-tagged deployment | Public route sweep (`getProbePaths("public")`) + `/api/health` diff |
| Cron/memory | Paired heavy→public activation | First matching scheduled run passes status, duration, memory & publication |
| D1 migration | Migration + paired Worker activation | First affected read/write succeeds; Worker rollback never reverts D1 |

If only acceptance fails, fix the condition and **Re-run failed jobs** while that SHA is still production (`superseded` once replaced). Saved-evidence check: `node --import tsx scripts/lib/first-execution-acceptance.mts --status <file> --job <job> --worker-version <uuid> --not-before <sec>`.

### Monitoring Without Model Polling

Record target SHA/run ID, affected jobs, activation time, expected contract, and deadline. Use one deadline-bounded watcher redirected to ignored `agents/`, never status-polling loops:

```bash
python3 -c 'import subprocess, sys; subprocess.run(sys.argv[1:], timeout=1800, check=True)' \
  gh run watch "$release_run_id" --repo TokenBrice/pharos-watch --exit-status --compact --interval 30 > "$watch_log" 2>&1
```

Worker evidence: `npm run ops:watch-worker-cron -- --json` or `npm run ops:night-watch-worker -- --start <iso> --end <iso> --interval-minutes 15 --include-d1 --output <md> --evidence-json <json>`. Exit 0 alone does not certify health.

## Dependency Refresh Cadence

Monthly (first full week): bounded patch/minor lockfile tranche separating root and Worker cohorts. Weekly: [`weekly-validation.yml`](../.github/workflows/weekly-validation.yml) full-lockfile audit (`scripts/ci/dependency-audit-exceptions.json`); high/critical advisories block. Quarterly: major spikes (`eslint@10`, `typescript@6`, `vitest@5` deferred for 2027-01-15 review; `satori>=0.34` gated on `og-worker-runtime.test.ts`; keep `fflate@0.8.4` and `ws@8.23.4` overrides aligned). Verify with `npm run audit:deps` and `npm run check:dependency-audit`.

## Concurrency and Rollback Scope

- D1 migrations apply before Worker activation and stay backward-compatible; destructive cleanup needs a separate operated rollout ([D1 Baseline Squash Policy](./process/d1-baseline-squash-plan.md), [MANIFEST](../worker/migrations/MANIFEST.md)).
- No automatic rollback on broad/non-causal signals.
- **Worker rollback:** Cloudflare history or `wrangler rollback [VERSION-ID] --yes` (never reverses D1/KV/R2/secrets/bindings). ADR-38 topology rollback restores plans/triggers to public first, then deploys heavy with `[triggers] crons = []`.
- **Pages rollback:** Cloudflare Pages history (`__pharos_release.json`); purge edge HTML (`pharos.watch`) if stale.
- **Maintenance:** [Yield writer-pause](./runbooks/yield-history-cleanup-writer-pause.md#remediation), [Blacklist balance rebuild](./runbooks/blacklist-sync.md#blacklist-current-balance-rebuild).

## Self-Serve Key Incident Rollback

Retired (`tier="self-serve"` expired ~2026-11-06; routes unregistered). Rotate/revoke partner/commercial keys via [Partner API key issuance](./runbooks/partner-key-issuance.md). Original drain SQL is in git (`e4e09b34e3`); tables await class (i) drop in [deferred cleanup queue](../worker/migrations/MANIFEST.md#deferred-destructive-cleanup-queue).

## Failure Policy

Collect every failed CI leaf via [Workflow Incidents](./runbooks/workflow-incidents.md), fix all causes together, verify locally, and push once. For post-mutation production failures: preserve run/Wrangler/health evidence, confirm causality, roll back only the regressed surface via Cloudflare history, and run narrow smoke. Never clear leases/checkpoints or loosen gates for a green row; retry the same SHA only for a proven transient.
