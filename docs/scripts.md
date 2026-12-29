# Scripts

[Find a command](#routing-index) · [CLI contract](#operator-cli-contract) · [Generated artifacts](#build-and-generated-artifacts) · [Remote operations](#operational-notes) · [Landing](#reviewed-lane-landing)

## Overview

Run [package scripts](../package.json) at the repository root. Check command help and the owning runbook before live operations.

## Routing Index

Combine task, domain, capability and credential filters.

```sh
npm run --silent agent:scripts -- --filter "retire overlay"
npm run --silent agent:scripts -- --domain reserve
npm run --silent agent:scripts -- --manual --effect remote-write
npm run --silent agent:scripts -- --credential PHAROS_API_KEY --json
npm run --silent agent:scripts -- --all --json
```

Expand the 2 KB preview with `--all`. JSON reports truncation on stderr. Search includes coverage domains and backfills. `--manual` selects standalone tools. Effect and network cover all modes. Check help for phase and credential requirements.

Update [catalog metadata](../scripts/lib/script-catalog-manifest.mjs) with new commands and [static guard manifest](../scripts/lib/static-guard-manifest.mts) for PR or nightly guard triggers, lanes, weights, and structural order. Standalone tools also need a documented path and dated or permanent rationale in [the entrypoint guard](../scripts/ci/check-script-entrypoints.ts). Declare [backfill retention](../scripts/lib/one-shot-backfill-retention.mts) separately.

## Operator CLI Contract

Use `parseStrictCliArgs`, effect-free `--help` and `runDirectCli` from [cli-args.mjs](../scripts/lib/cli-args.mjs). Reject unknown options, missing values, duplicate singletons, unexpected positionals and conflicts before effects. Exit 0 for help, 2 for usage, 1 for runtime errors and 130 for cancellation unless a command failed. Dry runs may read but never mutate. `sync-digests.ts --check` conflicts with `--dry-run`.

### Offline validation CLIs

Preserve source clocks in `audit:source-independence` and `backtest:stress-signals`. See [offline measurement](./testing-harnesses.md#v9-resource-lane). For `verify:failure-scenarios` match record IDs, chain and pinned block hashes before fallback.

### Safety Score movement ledger

Run `worker/scripts/safety-score-movement-ledger.ts` weekly against the [publication journal](./report-cards.md#publication-journal-and-movement-attribution). Use remote SELECTs only, half-open UTC windows up to 120 days and retained baselines. Reject failed envelopes. Keep original JSON.

### Safety Score historical capture archive

`worker/scripts/export-safety-score-capture-archive.ts` reads D1 and signed R2 or local bytes for [historical replay](./process/safety-score-equivalence-harness.md#historical-release-and-data-separation). Check `list --gaps`. Use exact deployment instants for `boundary --before-time`. Dates alone mean UTC midnight.

### Pre-cliff validation archive

Follow [the pre-cliff baseline](./process/pre-cliff-baseline.md) and `scripts/maintenance/freeze-validation-archive.ts --help`. Use permanent create-only R2 objects. Verify length, SHA-256, completeness and design at the recorded SHA. Reject manifest collisions. Never seal partial archives.

Seal on capture day after daily-0800 through 2026-12-31 with canonical origin, all inputs admitted and design matching HEAD. [Daily roll](../.github/workflows/validation-archive-roll.yml) waits 15 minutes, respects 30-day retention and previews local or alternate databases. Separate observation dates from D1 day. Partial evidence requires `--allow-partial`.

## Safety Score Capture-Time Replay

Use `report-cards:capture-fixed-input -- --exact-cache-export <path> --output <path>` before `safety-score-v9:replay`. Preserve verified snapshot and normalized input. Scheduled `--require-current` needs exact normalized-only export and rejects future or stale inputs. Follow [trusted Git and mismatch rules](./process/safety-score-equivalence-harness.md#capture-time-registry-replay).

Inspect partials and blockers from `worker/scripts/check-safety-score-attribution-evidence.ts` even after exit 0. Only the scheduled producer submits packets. Admitted receipts never authorize publication.

## Safety Score Map Refresh

Follow [publication](./safety-score-map.md#publication) on main. Validate one generation and every graded coin. Preview `publish-safety-score-map.ts plan --mode=ensure --dry-run`. Render from the reviewed token. Only publish writes KV, images before manifest. Inspect live keys after failed acknowledgement.

## Daily Social Posters

Follow [Daily Social](./daily-social.md). Capture via `publish:daily-social`, render offline with `build:daily-social` and retain PNG, alt text, snapshot and pairing digest. Overrides are preview-only. Rehearse `publish --dry-run` at 13:00–14:00 Europe/Belgrade. Only publish writes KV, PNG before manifest. Post to X manually.

## HyperCore USDC Cross-check

[Production Canaries](../.github/workflows/production-canaries.yml) compares published USDC with chain evidence. Confine API credentials to fixed-origin collection and GitHub credentials to issue reconciliation. Reject redirects, stale or restored evidence and unverified chain reads. Reconcile above 2% absolute divergence. Record recovery before closure. Leave issues untouched on unavailable evidence.

## HTTP Route Telemetry

`scripts/maintenance/collect-http-telemetry.ts` reads fixed endpoints with `CLOUDFLARE_ZONE_ANALYTICS_READ`. Limit zoned windows to 24 hours with five-minute lag. Stop above 1,000 paths. Never emit raw paths, IDs, queries or secrets. Retain sampling and unavailable states. Pooled p95 measures edge TTFB. Partial, capped or failed evidence exits 1.

## D1 Insights Capture

Preview Wrangler reads with `ops:d1-insights -- --dry-run`. Compare [captures](../scripts/maintenance/capture-d1-insights.mjs) by period, sort, SQL fingerprint and source paths.

## GEO Citation Benchmark

`geo:benchmark` validates exported routes offline. Referral and crawler measurements require GA4 and Cloudflare credentials respectively.

## Validation Command Index

Use `agent:route` for ownership and `check:focused -- --plan-only` for [file, staged or range selection](./testing.md#smallest-adequate-check-per-area). Static PR checks reject staged mode.

### Build And Generated Artifacts

[The registry](../scripts/lib/automation-registry.mjs) owns dependencies, phases and outputs. Bootstrap compile inputs offline with `bootstrap:generated`, history with `bootstrap:generated:history` or both with `bootstrap:generated:all` and full history. Reserve `Sitemap-Date: unchanged` for meaning-preserving refactors.

```sh
npm run --silent check:generated-artifacts -- --changed --json
npm run check:generated-artifacts -- --staged --fix
npm run generated:write -- --only=runbook-index
```

Select changed (including untracked), staged, `--base` through HEAD or comma-separated IDs. Paths include downstream consumers. Automatic checks skip uncheckable and CI-exempt artifacts. Explicit checks may include exemptions but reject uncheckable IDs. Empty plans certify nothing. Inspect `--dry-run` before repairs, which may fetch live data. `--fix` diagnoses, regenerates and verifies. Recheck downstream results after failures. Never auto-stage.

Use `--require-fresh` for age limits. Keep datasets, aliases and imports together. Safety aliases require accepted publication. Only the release wrapper restores bundles. Failed restoration blocks release. Generate the evaluation manifest from the final integration tree.

Prebuild defaults to offline snapshots. Production fetches once after the Worker gate. Postbuild externalizes inline scripts after Markdown and critical CSS for [CSP](./security-governance.md#csp-posture).

### PR And Release Gates

[CI](./testing-ci-pipeline.md#ci-pipeline) owns readiness. Run owning tests, type checks and changed lint. See [drift recovery](./testing.md#generated-artifact-failure-playbook) and [deployment](./deployment-process.md#ci-deploy-sequence). Docs, tests and policy cannot establish reachability for `check:script-entrypoints`.

### Web Vitals Analysis

Verify GA4 dimensions before interpreting `analyze:web-vitals`. Use read-only credentials. Keep CrUX rolling phone evidence separate.

### Smoke And Operations

Use `smoke:static-export-ui` for offline snapshots and `qa:visual -- --ci-matrix` for responsive light/dark captures. Fixtures cannot establish live health. Consult [runbooks](./README.md#runbook-index) before remediation.

### Worker Incident Evidence And Status Profile

Compare scheduled analytics with D1 starts by `schedule_key` via `ops:cron-delivery`. Separate literal statuses, synthetic reconciliations, missing and unknown results. Count productive runs and publications only from explicit evidence. Retain quarantine reasons, deployment and invocation IDs. Preserve mismatched checkpoints and retry on fresh paths.

Use `ops:worker-evidence-report` for saved fixtures and `worker/scripts/worker-status-profile.mjs` for authorized, read-only live D1 profiling. Run `scripts/maintenance/qualify-worker-memory.mjs` offline and `scripts/maintenance/benchmark-worker-compatibility-date.ts` before runtime changes.

For `ops:worker-memory` explicitly export `CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Keep increasing past bounds within 48 hours. Preserve samples, errors, manifests and partials.

### Curation Audits

Preview ordered expanded rows with `npm run v9:evidence -- --collection entries --batch rows.json`. Use a nonempty JSON array or `--input row.json`. For retirement use `--retire <reviewId> --input retirement.json` with reviewedAt, reviewer and reason. Review the plan before `--apply --rebuild`. Apply checks source hashes before publishing shards. Rebuild runs the evaluation dependency closure once. If it fails, keep the applied shards and retry `generate:safety-score-v9-evaluation-build`. Never edit generated aggregates.

Validate a proposed domain with `npm run validate:sidecar-candidate -- --domain risk-review --file candidate.json --merged`. Merged mode replaces one domain in memory with its base and sibling sidecars loaded.

Keep source clocks, nullable supply, generation and replay identity. Distinguish unrated from missing data. Reports and proposals require owner review before admission or publication. Review `worker/scripts/audit-mint-burn-conservation-admission.ts` evidence before explicit merges. Use `scripts/maintenance/measure-protocol-api-mechanism-metrics.ts` for mechanism captures and `scripts/maintenance/refresh-independent-assurance-reports.ts` for assurance PDFs.

### One-Time And Operator Tools

`scripts/maintenance/audit-dex-pricing-source-gaps.ts` joins saved DEX prices with price depth or stablecoin snapshots. `scripts/maintenance/replay-dex-without-dl.ts` runs a read-only in-memory SQLite replay (`--remote`, `--local <sqlite>`, or `--snapshot <dir>`) comparing the accepted published DEX generation with the corresponding consumed stage after DefiLlama removal. The default `stage-filter` mode recovers only removed identities and stripped volume from the registry. The `full-direct` mode also reads live Curve, Uniswap V3/V4, Fluid, TON and Meteora providers. Without `GRAPH_API_KEY`, the report explicitly marks fresh Uniswap inventory unavailable. The remote reader uses the D1 API or an existing Wrangler login when API credentials are absent. It runs only SELECTs. Capture includes the scoring history window and the measured quote generations available at the source slot, including superseded generations and their exact target dependencies. Missing or incompatible evidence stops replay. Use `--save-snapshot <dir>` to repeat a D1 capture and `--json` for machine-readable output. Live captures can move between runs. The Node adapter owns SQLite and report formatting. The Worker replay handler in `worker/src/handlers/dex-replay/` evaluates the pinned snapshot using the production D1 readers and scoring logic. The original stage clock excludes newer readings. Fluid pools retain the original swap checks by exact address. Live direct inventory replaces remembered copies per coin, including rows still at full confidence. A sibling coin can supply an eligible daily reading for the same physical pool without transferring inventory or its dead-pool signature. A stage with `volumeProvenanceVersion: 1` identifies cross-source windows. Replay drops ambiguous untagged legacy windows unless a discovery row independently confirms the same coin, pool, source, value and clock. Treat a partial report as a sensitivity check. A zero TVL baseline has no percentage delta. `worker/scripts/report-live-reserve-config-changes.ts --base <ref>` compares configuration fingerprints offline.

For [blacklist recovery](./process/blacklist-sync-architecture.md#config-scoped-historical-topic-recovery), pin config and inclusive blocks at or below cursor. Verify chain, pause writers, exclude active leases and obtain a fresh Time Travel bookmark before `--execute --confirm worker/scripts/replay-blacklist-config-history.ts`. Never move cursors or replace events. Review `worker/scripts/rebuild-blacklist-current-balances.ts`, `worker/scripts/reconcile-blacklist-current-balances-from-kyc-rip.ts` and `worker/scripts/reconcile-blacklist-events-from-kyc-rip.ts` separately.

## Operational Notes

### Credential Handling

Check ignored root `.env.local` and documented environment by variable name only. Never print or copy values. Wrangler owns Worker secrets. Send credentials only to verified documented origins. Reject untrusted `PHAROS_API_BASE` overrides. Keep site sessions short-lived, preserve origin/referrer, confine proxy secrets to the trusted API, drain failed bodies and bound connections and reads. Worker memory tokens stay on fixed Cloudflare telemetry endpoints with redirects rejected.

### Mutation Safety

Preview first. Verify target, authorization, backups, writer pause and rollback. Use staging when available. Follow runbook confirmation guards and never bypass them with raw SQL or deployment commands. Destructive Worker tools use `parseDestructiveOperationArgs`. Remote execution of `worker/scripts/yield-history-cleanup.ts` requires rollback evidence.

[One-shot backfills](./runbooks/one-shot-backfills.md#transport-safety) default to remote stablecoin-db. Explicitly select supported preview queries. Writes require `--execute` and atomic imports require `--allow-atomic-import`. Preserve receipts and reconcile interruptions before retry. Preview `worker/scripts/record-depeg-input-corruption.ts` offline. Live recording requires `--apply --remote --confirm record-depeg-input-corruption` and evidence admission.

`scripts/maintenance/offload-public-snapshots.ts` handles bodies older than 30 complete UTC days. Require permanent lifecycle receipts and create-only R2 copies. Verify manifests, compressed and raw sizes, bounded inflate, hashes and inline parity. Restore into isolated scratch SQLite. Delete only with v2 restore, reader-floor and lifecycle receipts, Time Travel bookmark and all three confirmations. Recheck inline metadata and pointers atomically. Limit batches to five rows or 8 MiB, 15 seconds apart and 50 rows per window. Stop on drift or acknowledgement failure.

Preview GitHub issue writes with `upsert-red-issue.ts --dry-run`. Telegram registration previews offline by default. Only `--execute` calls the Bot API or publishes dataset editions and social previews. Verify binding, lifecycle and create-only byte equality before publication. See [storage prerequisites](./deployment-process.md#social-preview-storage-prerequisites).

### Artifact Destinations

Keep private evidence under ignored `agents/`. Regenerate tracked artifacts explicitly and commit with sources. Never redirect or normalize outputs by hand.

### Local Workspace Preparation

Local prepare bootstraps compile and history inputs. Actions uses explicit setup. Inspect tracked drift and verify integration separately.

### Reviewed Lane Landing

Use isolated worktree branches and protected-main PRs under [deployment policy](./deployment-process.md#optional-worktree-flow).

### Verified Worktree Bootstrap

Preview `npm run agent:worktree -- --path P --base REF`. Apply with `--apply` and the printed SHA. Require full history and absent destination including symlinks. Verify root, common directory, detached HEAD and runtime before isolated npm ci. Never borrow dependencies or copy credentials. Allowlist runtime, path, home, temp and locale variables. Omit bootstrap and CI overrides. Recheck identity, isolation and cleanliness. Preserve failures and retry at a new path unless cleanup is authorized.

### Release Ownership

Follow [release gates](./deployment-process.md#release-snapshot-state-machine), [first execution acceptance](./deployment-process.md#operational-acceptance) and [rollback policy](./deployment-process.md#failure-policy).

## Safe Usage Guidelines

Stop on incomplete prerequisites. Record accepted generation and actual source before claiming success.

## Tool Implementation Appendix

Reject failed nested D1 results and preserve valid empty arrays. Validate archive inputs and stored projections. Promote only complete output.

### AI summary candidates

`candidates:ai-summaries` preserves directional bounds and uncertainty. Only resolved tokens auto-close. Sidecar-only scans skip live claims.

### Catalog and static export checks

Review chain, address and decimals before accepting supply digests. Verify external-validator legs, active and frozen logos and pilot History panels.

### Safety evidence CLI details

Count score or grade changes only. Separate first sightings. Check generation gaps, identity and clocks. Missing captures cannot certify continuity.
