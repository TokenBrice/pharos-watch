# Scripts

> **Agent navigation** — [Routing index](#routing-index) · [CLI contract](#operator-cli-contract) · [Generated artifacts](#build-and-generated-artifacts) · [Remote operations](#operational-notes) · [Landing](#reviewed-lane-landing)

## Overview

Run npm commands at the repository root. Use `npm run --silent agent:scripts -- --json` for a machine-readable inventory, or add `--filter <text>` to search names and commands and `--effect remote-write` to inspect remote mutation capabilities. The [package scripts](../package.json) own executable commands. Worker-bound tools live in `worker/scripts/`.

## Safety Score Map Refresh

`npm run build:safety-score-map` renders one validated generation of report cards, supply and Stability Index data. Keep every graded coin, legible marker floors and provenance. Fail on invalid grades, duplicates or impossible layout. Read [publication](./safety-score-map.md#publication) before running the main-only workflow.

`publish-safety-score-map.ts` requires a phase. Use `plan --mode=ensure --dry-run` to inspect KV without writing state. A normal plan saves local state. Ensure skips a live same-day map and force permits replacement. Render from the reviewed plan token. Only explicit `publish` writes KV, images first and manifest last. A failed acknowledgement requires inspecting live keys before retry. Summary cannot certify incomplete publication.

## Daily Social Posters

Capture fresh data with `npm run publish:daily-social -- capture --out-dir agents/daily-social/local`. Render offline with `build:daily-social`. Keep the PNG, alt text, snapshot and pairing digest together. Topic overrides are preview-only.

Use [Daily Social](./daily-social.md) for the calendar, freshness rules and immutable publication protocol. `publish:daily-social` requires a phase. Plan reads KV in the preparation window and may set a workflow output. Capture writes local evidence. Only `publish` can write KV. Rehearse with `publish --dry-run` during 13:00–14:00 Europe/Belgrade. Both paths validate today's edition, capture time and poster pairing. The PNG precedes its dated manifest. Posting to X is manual.

## HyperCore USDC Cross-check

The six-hourly [HyperCore workflow](../.github/workflows/hypercore-usdc-cross-check.yml) compares published USDC supply with chain evidence. Its read-only collector sends `PHAROS_API_KEY` only to the fixed API origin and rejects redirects.

Absolute divergence must exceed 2%. Use the older published and per-asset supply clock (one-hour budget), five-minute block budget and 60-second future skew. Reject failed, restored, malformed or non-upstream reads. Bracket latest calls with block clocks, verify chain IDs, decimals and response types and restart the whole chain read on fallback.

Only the workflow reconciles its bot-owned divergence issue. Update it on divergence, record recovery before closure and leave issues untouched on unavailable evidence. Keep API credentials confined to collection and GitHub credentials to reconciliation.

## Operator CLI Contract

Use `parseStrictCliArgs`, effect-free `--help` and `runDirectCli` from [cli-args.mjs](../scripts/lib/cli-args.mjs). Reject unknown options, missing values, duplicate singletons, unexpected positionals and conflicts before effects. Help exits 0, invalid usage 2 and runtime errors 1. Cancellation returns 130 unless a real command failure takes precedence. Dry runs may read but never mutate. `sync:digests -- --check` is a narrower offline wiring check and conflicts with `--dry-run`.

Every discovered `process.argv` reader defaults to strict parsing in its own file. Register only shared parser paths and exemptions in [cli-argv-policy.mjs](../scripts/lib/cli-argv-policy.mjs). Exemptions need a category and specific reason. Lower the ceiling when migrating an exemption. `check:cli-args-policy` also rejects missing and orphan script records. Update the [manifest](../scripts/lib/script-catalog-manifest.mjs) when adding or changing commands.

`verify:failure-scenarios` requires matching record and registry IDs. Each RPC provider must confirm the chain and pinned block hash before joining the fallback list.

`offload:public-snapshots` covers bodies older than 30 complete UTC days. Copy requires a permanent lifecycle receipt and create-only R2 writes. Verify object and manifest, compressed and raw lengths, bounded inflate, hashes and inline parity before publishing pointers. Restore runs the Worker day, coin and paginated index readers against isolated inline and archive copies in scratch SQLite. Delete requires a v2 restore receipt, reader-floor and lifecycle receipts, Time Travel bookmark and all three confirmations. Each batch rechecks all pointers and inline metadata atomically. Limit batches to five rows or 8 MiB, at least 15 seconds apart and 50 rows per window. Stop on drift or acknowledgement failure. See [archive bindings](./worker-infrastructure.md#env-interface).

Archive sync validates both incoming data and stored projections before publication. Preserve legacy optional fields and digest provenance. Reject malformed JSON, invalid chronology or incomplete evidence. For `sync-depeg-events.ts` a missing initial manifest permits unverified traversal. Once proof arrives all continuations must match. Retain permanent URL membership and reviewed rows. Retained-data fallback ends when publication begins. Shard, index, capture or cleanup failures are fatal. The release wrapper promotes only complete output. Direct runs may leave partial files.

[One-shot backfills](./runbooks/one-shot-backfills.md#transport-safety) use remote `stablecoin-db` by default. Select a supported preview explicitly. Writes require `--execute` and atomic imports also require `--allow-atomic-import`. Preserve receipts and reconcile interrupted imports before retrying.

For sealed-event input corruption, preview `worker/scripts/record-depeg-input-corruption.ts` offline. Remote recording requires `--apply`, `--remote`, and `--confirm record-depeg-input-corruption`. Never bypass evidence admission. Mint/burn backfills select configuration, sync state and diagnostics with the same `mintBurnConfigKey`.

### Offline validation CLIs

`audit:source-independence` and `backtest:stress-signals` accept saved evidence and optional report destinations. `backtest:stress-signals --clock-mode prior-day-bounded` adds separate pre-0325 diagnostics; rows with a malformed clock are rejected and counted. JSON rows with a `sample_count` need the day's published runs as `day_runs` (query in `shared/lib/backtest-window.ts`), or their window stays partial. Preserve source clocks; keep measured observations apart from unavailable inputs. See [V9 resource lane](./testing.md#v9-resource-lane) for offline measurement and proposal-only calibration.

| Verification CLI | Selection contract |
| --- | --- |
| `lint:changed` | Choose repeated `--file`, `--staged` or a base/head range. File and index selection override PR range environment. |
| `check:focused` | Choose repeated files, staged paths or a range. Inspect `--plan-only` first. |
| `check:pr:static` | Retains the explicit base/head range for child lint; rejects `--staged` rather than silently discarding it. Use `check:focused -- --staged` for index-selected checks. |
| `check:generated-artifacts` | Automatic drift selection excludes `checkable: false` and `ciDriftCheck: false`. Explicit `--only` may check the latter, but any uncheckable ID rejects the entire request before execution. Empty automatic plans skip, not certify freshness. |

### Safety Score movement ledger

[`safety-score-movement-ledger.ts`](../worker/scripts/safety-score-movement-ledger.ts) reads the [publication journal](./report-cards.md#publication-journal-and-movement-attribution) with remote D1 `SELECT`s only, never production writes or file imports. Run its `--help` from the root for UTC half-open window, output and database options. Review weekly while the 120-day window and pre-window baselines remain retained; malformed query envelopes fail, never become empty evidence.
Movement classification and capture-gap limitations are in the [Safety evidence CLI appendix](#safety-evidence-cli-details); retained observations never replace frozen-input replay or certify a complete archive.
Markdown table cells escape backslashes before pipes and flatten newlines; the companion JSON retains the original values.

### Safety Score historical capture archive

[`export-safety-score-capture-archive.ts`](../worker/scripts/export-safety-score-capture-archive.ts) owns `list`, `boundary` and `export` syntax; use its `--help` from the root. All modes read D1 only; export reads signed R2 or supplied local object bytes and writes local artifacts. [Accepted capture archive](./report-cards.md#accepted-capture-archive-and-historical-replay) owns retention and artifact semantics; the [equivalence harness](./process/safety-score-equivalence-harness.md#historical-release-and-data-separation) owns restoration/replay.
Use exact deployment instants for intraday boundaries; [capture details](#safety-evidence-cli-details) own validation, provenance and best-effort gap coverage.

### Pre-cliff validation archive

Run `node --import tsx scripts/maintenance/freeze-validation-archive.ts --help` and follow the [pre-cliff baseline](./process/pre-cliff-baseline.md). Use permanent `pinned/validation/` in R2. Every write requires create-only semantics. Verify identical objects by length and SHA-256. A manifest collision fails. Never seal a partial canonical archive.

Baseline runs after daily-0800. Seal only on the UTC capture day through 2026-12-31 with canonical API origin, all 14 snapshots and three live endpoints admitted and tracked design inputs matching HEAD. Roll waits 15 minutes after day end, respects 30-day D1 retention and forces a preview for local or alternate databases. Preserve live observation dates separately from the D1 day. Verify completeness, object hashes and design at the recorded Git SHA. Partial evidence requires explicit `--allow-partial`.

[Daily roll](../.github/workflows/validation-archive-roll.yml) covers the previous UTC day at 00:30 and 02:30 on main, 2026-12-09 through 2027-04-19. Skip sealed days, verify the manifest and retry missed days. Dispatch defaults to dry-run. Scope D1 credentials to roll, API credentials to baseline and R2 keys to their owning steps.

## Safety Score Capture-Time Replay

The [attribution probes](process/report-cards-appendix.md#supply-attribution-and-in-flight-accounting) take a fresh clock and report partial reads, source identities and blockers. An exit code of zero means the report was produced. Only the scheduled producer can submit a scoring packet. A probe never edits a capture, publishes evidence, or changes circulating supply.

`npm run report-cards:capture-fixed-input -- --exact-cache-export <path> --output <path>`
exports a registry-bound wrapper with normalized `fixedInput` and a verified `registrySnapshot`.

`--require-current` (only with `--exact-cache-export --normalized-only`, used by the scheduled curation sweep) rejects an input whose `clockSec` is older than one `prepare-safety-score-v9-input` cycle or in the future with `capture-stale` / `capture-future` before writing; default and historical modes are unchanged.

`npm run safety-score-v9:replay -- --input <path> --output <path> --published-at <seconds> --registry-ref <git-sha>`
replays against the capture-time registry.

Use `jq '(.fixedInput // .).clockSec'` to read either export shape. The [equivalence harness](./process/safety-score-equivalence-harness.md#capture-time-registry-replay) owns snapshot admission, trusted-Git execution, production-digest limitations, and the `--registry-ref`, `--normalized-only`, and `--allow-registry-mismatch` mode contracts.

Live attribution probes use a new clock and retain source identities and blockers. Inspect partial evidence even on successful exit. Receipts, movers and diffs require admitted capture inputs. Never use them to publish a grade.

## HTTP Route Telemetry

`npm run ops:http-telemetry` prints JSON for edge HTTP requests across the API, site-API and ops-API hosts, including platform responses. Use `CLOUDFLARE_ZONE_ANALYTICS_READ` for Zone Analytics Read and optionally `CLOUDFLARE_ZONE_ID`. The collector uses fixed Cloudflare endpoints with redirects rejected. No local or remote writes. The default 15-minute window ends five minutes behind now. Supply paired, timezone-qualified increasing bounds spanning at most 24 hours with the same ingestion lag.

Discovery above 1,000 paths fails closed. Unknown paths share one bucket. Never emit raw paths, identifiers, query strings or credentials. Preserve sampling intervals. Only observed status groups contribute to estimated rates. Missing traffic stays unavailable. Pooled route p95 measures edge TTFB only. Missing entitlement preserves counts with null latency and a partial reason. Capped, failed or partial evidence exits 1.

## D1 Insights Capture

Use `npm run ops:d1-insights -- --dry-run` to preview the default read-only Wrangler calls. Without `--dry-run`, the helper captures `7d` reads, `30d` reads, and `30d` time for `stablecoin-db`, then writes `agents/d1-insights-<timestamp>.json`.

Supported selection options and the report schema are owned by [`capture-d1-insights.mjs`](../scripts/maintenance/capture-d1-insights.mjs); use its help instead of copying output JSON into this page.

Compare captures before and after an infrastructure change by `period`, `sortBy`, `_pharos.sqlFingerprint`, and `_pharos.sourcePaths`. Keep generated reports under `agents/` unless a durable methodology or source change requires documentation.

## GEO Citation Benchmark

`npm run geo:benchmark` ([`run-geo-citation-benchmark.ts`](../scripts/maintenance/run-geo-citation-benchmark.ts)) validates [`geo-citation-benchmark-queries.json`](../scripts/maintenance/geo-citation-benchmark-queries.json) (75 queries) offline against routes, `public/llms.txt`, and `out/` (HTML, `index.md`, JSON-LD). `--measure-referrals` (GA4) and `--measure-crawlers` (Cloudflare GraphQL) fail closed when env credentials are absent.

## Routing Index

Effect and network describe capabilities across modes. Default identifies the starting mode. Commands requiring a phase can reject a missing phase. JSON includes credential names (some are mode-specific), selected supported flags and the guide anchor. Confirm requirements in command help. Regenerate with `npm run agent:scripts -- --write-doc` and verify with `--check-doc`.

<!-- GENERATED-START: scripts-routing-index -->

| Guide | Effect | Network | Default | npm scripts |
| --- | --- | --- | --- | --- |
| [local workspace preparation](#local-workspace-preparation) | read-only | none | check | `agent:closure-check`, `agent:doctor` |
| [local workspace preparation](#local-workspace-preparation) | local-write | none | dry-run | `agent:gc` |
| [validation command index](#validation-command-index) | read-only | none | check | `agent:route`, `check:agent-guides`, `check:agent-skills`, `check:architecture-boundaries`, `check:build-size`, `check:calendar-horizon`, `check:cli-args-policy`, `check:critical-coverage-completeness`, `check:cron-connections` |
| [validation command index](#validation-command-index) | read-only | none | check | `check:cron-sync`, `check:cross-model-review`, `check:d1-write-fencing`, `check:dependency-review-gaps`, `check:design-docs`, `check:dex-census-provider-drift`, `check:doc-sync`, `check:editorial-content`, `check:entity-registry` |
| [validation command index](#validation-command-index) | read-only | none | check | `check:env-contract`, `check:failure-scenarios`, `check:feature-flag-inlining`, `check:fetch-body-timeouts`, `check:frozen-invariants`, `check:homepage-health-copy`, `check:html-fixture-age`, `check:html-fixture-metadata`, `check:incident-review-keys` |
| [validation command index](#validation-command-index) | read-only | none | check | `check:inline-escape-comments`, `check:migrations`, `check:new-asset-evidence-packet`, `check:pages-artifact`, `check:phishing-signatures`, `check:provider-resilience`, `check:review-registry-wiring`, `check:runtime-reachability`, `check:safety-score-v9-data` |
| [validation command index](#validation-command-index) | read-only | none | check | `check:script-entrypoints`, `check:sensitive-page-copy`, `check:sql-safety`, `check:stablecoin-data`, `check:structural`, `check:test-corpus-budget`, `check:test-tier`, `check:unused-code`, `check:verified-doc-links` |
| [validation command index](#validation-command-index) | read-only | none | check | `check:worker-config`, `lint:typed`, `seo:check`, `typecheck:guards`, `validate:worker-scheduled-smoke` |
| [routing index](#routing-index) | local-write | none | check | `agent:scripts` |
| [local workspace preparation](#local-workspace-preparation) | local-write | none | write | `agent:setup`, `prepare` |
| [verified worktree bootstrap](#verified-worktree-bootstrap) | local-write | remote | dry-run | `agent:worktree` |
| [web vitals analysis](#web-vitals-analysis) | read-only | none | check | `analyze:gsc-coverage`, `analyze:gsc-performance` |
| [web vitals analysis](#web-vitals-analysis) | local-write | remote | write | `analyze:web-vitals`, `fetch:gsc-search-analytics` |
| [curation audits](#curation-audits) | read-only | none | check | `audit:bridge-route-coverage`, `audit:live-reserve-config-changes`, `audit:mint-bridge-ownership`, `audit:redemption-registry-parity` |
| [curation audits](#curation-audits) | local-write | remote | check | `audit:coverage`, `audit:dependency-reconcile`, `audit:price-source-depth`, `calibrate:ddrr`, `check:registry-drift`, `research:dwellir-rpc`, `verify:detail-snapshot-sources`, `verify:failure-scenarios` |
| [validation command index](#validation-command-index) | read-only | remote | check | `audit:deps`, `check:dependency-audit`, `check:remote-d1-baseline-ledger`, `ci:failures`, `verify:coingecko-ids` |
| [curation audits](#curation-audits) | local-write | none | check | `audit:dex-pricing-source-gaps`, `audit:mint-authority-review`, `audit:source-independence`, `backtest:stress-signals`, `check:addition`, `curation:impact`, `digest:curation` |
| [curation audits](#curation-audits) | local-write | remote | write | `audit:mint-burn-conservation-admission`, `candidates:ai-summaries`, `candidates:annotations`, `candidates:l2beat-bridge-routes`, `ci:census`, `measure:protocol-api-mechanism-metrics`, `pulse:fetch` |
| [curation audits](#curation-audits) | read-only | remote | check | `audit:pricing-providers`, `calibrate:yield-venue-risk`, `check:assurance-freshness`, `freeze-stablecoin`, `gate:runtime`, `ops:due-sweep`, `ops:dwellir-audit`, `verify:coin-live` |
| [web vitals analysis](#web-vitals-analysis) | read-only | remote | check | `audit:seo-render-budget` |
| [build and generated artifacts](#build-and-generated-artifacts) | local-write | none | write | `bootstrap:generated`, `bootstrap:generated:all`, `bootstrap:generated:history`, `bootstrap:generated:worker`, `build:daily-social`, `build:og-cemetery`, `build:og-evergreen`, `build:world-map`, `generate:design-docs` |
| [build and generated artifacts](#build-and-generated-artifacts) | local-write | none | write | `generate:safety-score-v9-evaluation-build`, `generate:wrangler-crons`, `generated:compile-input`, `logos:cemetery-atlas`, `logos:compact`, `postbuild`, `subset:fonts` |
| [build and generated artifacts](#build-and-generated-artifacts) | local-write | remote | write | `build`, `dependency-scenarios:compute`, `generate:public-datasets`, `generated:post-refresh`, `generated:write`, `prebuild`, `refresh:html-fixtures`, `sync:digests` |
| [safety score map refresh](#safety-score-map-refresh) | local-write | remote | write | `build:safety-score-map`, `build:safety-score-map:monthly` |
| [pr and release gates](#pr-and-release-gates) | local-write | none | write | `calibrate:v9-resource`, `coverage:critical:update-baseline`, `measure:v9-resource`, `qualify:worker-memory`, `test-corpus:update`, `test-timings:build` |
| [curation audits](#curation-audits) | local-write | none | dry-run | `changelog:collect`, `scaffold:pre-launch-stub`, `v9:evidence` |
| [smoke and operations](#smoke-and-operations) | read-only | remote | check | `check:cloudflare-account-state`, `check:safe-browsing`, `seo:live-smoke`, `test:smoke-api`, `test:smoke-ops`, `test:smoke-pages-assets`, `test:smoke-transport`, `test:smoke-ui`, `test:smoke-ui:mobile` |
| [worker incident evidence and status profile](#worker-incident-evidence-and-status-profile) | read-only | remote | check | `check:cron-liveness`, `check:remote-d1-schema`, `ops:cron-delivery`, `ops:d1`, `ops:watch-worker-cron`, `ops:worker-status-profile` |
| [validation command index](#validation-command-index) | local-write | none | check | `check:doc-corpus-budget`, `check:route-context-budgets`, `check:site-csp-sync` |
| [pr and release gates](#pr-and-release-gates) | local-write | remote | check | `check:focused`, `check:pages-release`, `check:pr`, `check:pr:static`, `check:release`, `check:worker-package`, `validate:pages-smoke` |
| [build and generated artifacts](#build-and-generated-artifacts) | local-write | remote | check | `check:generated-artifacts` |
| [pr and release gates](#pr-and-release-gates) | local-write | none | check | `check:test-plan-parity`, `coverage:critical`, `lint`, `lint:changed`, `lint:typed:changed`, `test`, `test:critical-contracts`, `test:pr`, `test:profile` |
| [pr and release gates](#pr-and-release-gates) | local-write | none | check | `test:v9-resource`, `test:watch`, `typecheck`, `typecheck:tests`, `typecheck:worker` |
| [one time and operator tools](#one-time-and-operator-tools) | remote-write | remote | dry-run | `ci:upsert-red-issue` |
| [smoke and operations](#smoke-and-operations) | local-write | remote | execute | `dev`, `preview:agent` |
| [smoke and operations](#smoke-and-operations) | local-write | local | execute | `dev:next`, `qa:a11y`, `qa:visual` |
| [smoke and operations](#smoke-and-operations) | read-only | remote | execute | `dev:proxy`, `serve:static-export`, `start` |
| [operator cli contract](#operator-cli-contract) | local-write | none | dry-run | `doc-ownership:edit`, `tests:retire` |
| [operator cli contract](#operator-cli-contract) | read-only | none | check | `editorial:prompt`, `editorial:scan`, `validate:sidecar-candidate` |
| [curation audits](#curation-audits) | local-write | remote | dry-run | `funding:reconcile`, `refresh:assurance-reports`, `refresh:bridge-outsider-reach` |
| [geo citation benchmark](#geo-citation-benchmark) | local-write | remote | check | `geo:benchmark` |
| [smoke and operations](#smoke-and-operations) | local-write | local | check | `lighthouse:static`, `smoke:static-export-ui`, `validate:worker-heavy-runtime-smoke`, `validate:worker-smoke` |
| [one time and operator tools](#one-time-and-operator-tools) | local-write | none | write | `migrate:stablecoin-sidecar` |
| [mutation safety](#mutation-safety) | remote-write | remote | dry-run | `offload:public-snapshots`, `publish:dataset-editions`, `publish:social-previews`, `register:telegram` |
| [worker incident evidence and status profile](#worker-incident-evidence-and-status-profile) | local-write | local | write | `ops:benchmark-worker-compatibility` |
| [worker incident evidence and status profile](#worker-incident-evidence-and-status-profile) | local-write | remote | write | `ops:d1-insights`, `ops:night-watch-worker`, `ops:worker-incidents`, `ops:worker-memory` |
| [http route telemetry](#http-route-telemetry) | read-only | remote | check | `ops:http-telemetry` |
| [worker incident evidence and status profile](#worker-incident-evidence-and-status-profile) | read-only | none | check | `ops:worker-evidence-report` |
| [daily social posters](#daily-social-posters) | remote-write | remote | check | `publish:daily-social` |
| [curation audits](#curation-audits) | local-write | none | write | `pulse:build`, `safety-score-v9:mint-posture-queue`, `scenarios:approve` |
| [safety score capture time replay](#safety-score-capture-time-replay) | local-write | none | write | `report-cards:capture-fixed-input`, `safety-score-v9:admit-receipt`, `safety-score-v9:curation-worklist`, `safety-score-v9:diff`, `safety-score-v9:expiry-queue`, `safety-score-v9:missing-data-registry`, `safety-score-v9:movers`, `safety-score-v9:replay` |
| [safety score capture time replay](#safety-score-capture-time-replay) | read-only | none | check | `safety-score-v9:anchor-gate`, `safety-score-v9:check-monotonicity` |
| [safety score capture time replay](#safety-score-capture-time-replay) | read-only | remote | check | `safety-score-v9:attribution-evidence` |
| [safety score capture time replay](#safety-score-capture-time-replay) | local-write | remote | write | `safety-score-v9:live-withheld` |
| [validation command index](#validation-command-index) | remote-write | remote | check | `verify:mechanism-refresh-diff` |

<!-- GENERATED-END: scripts-routing-index -->

## Validation Command Index

See [testing commands](./testing.md#commands) and [focused selection](./testing.md#smallest-adequate-check-per-area). Use `agent:route` for required reading and `check:focused -- --plan-only` for checks. Resolve unmapped production paths before relying on a plan.

### Build And Generated Artifacts

[The registry](../scripts/lib/automation-registry.mjs) owns sources, outputs, dependencies, phases, lifecycle, browsers and check eligibility. Bootstrap offline with `bootstrap:generated`, add Git history with `bootstrap:generated:all` or refresh only history with `bootstrap:generated:history`. Worker bootstrap selects only its required closures. Setup rejects tracked drift. Commit tracked repairs with sources. History-derived projections require full history. Sitemap dates reflect owned published changes. Use `Sitemap-Date: unchanged` for refactors that leave page meaning unchanged.

`prebuild` runs compile-input and post-refresh. Production acquires live details once after the Worker gate. Maintenance runs are explicit. At most four artifacts run together. Dependency edges select prerequisites. Overlapping reads and writes preserve plan order. `--skip-existing-deps` skips only eligible materialized dependencies in write mode. Checks always verify freshness.

```sh
npm run --silent check:generated-artifacts -- --changed --json
npm run check:generated-artifacts -- --staged --fix
npm run generated:write -- --only=runbook-index
npm run check:generated-artifacts -- --only=runbook-index
```

Choose one of `--changed` (staged, unstaged and untracked paths), `--staged` (index), `--base <ref>` (merge base through HEAD) or `--only` (comma-separated IDs). Path selectors include downstream consumers. Empty selections run nothing. Use `--dry-run` to inspect the plan. `--json` captures child logs and reports drift, paths and per-ID check and repair commands. Legacy validators that only report aggregate failures retain their diagnostics. `--fix` diagnoses first, regenerates confirmed drift with dependencies and verifies again. Investigate runtime failures before retrying.

`--integrity-only` requires check mode and waives only the public dataset age limit. Keep schema, calendar, alias, byte and cross-format checks. Never present integrity as freshness. Treat dated files, redirect aliases and frontend imports as one bundle. Current Safety aliases require accepted current publication before writing. Only the release wrapper restores the prior bundle on failure. A failed restore blocks release.

`postbuild` runs Markdown exports and critical CSS concurrently (failure cancels sibling), then `mark-export-scripts.ts` externalizes executable inline scripts in all HTML to `/_next/static/inline/<hash>.js` and writes `__pharos_csp.json` (`releaseSalt`) for [CSP/edge cache](./security-governance.md#csp-posture). Invalid encoding, nonces, types or leftover scripts fail it. Critical CSS keeps dark variants and metadata order; restricted gates scope is PR-only.

Before fixing drift, inspect source changes and preview the write plan. Repairs can fetch live inputs. Use offline bootstrap for compile inputs. A failed prerequisite normally stops scheduling. Diagnostic continuation marks downstream results as tainted. Preserve the original failure and recheck the complete selection after repair. Never stage generated files automatically.

`generate:safety-score-v9-evaluation-build` runs prerequisites before hashing. Include the final integration tree when producing the release manifest. `doc-contracts` reports stale blocks by document and ID. Repair missing or duplicate markers before regeneration. Keep explanations and owner approvals outside managed regions. `lane-freshness-matrix` owns its own generated view.

### PR And Release Gates

[CI pipeline](./testing.md#ci-pipeline) owns hosted selection and readiness. [Deployment](./deployment-process.md#ci-deploy-sequence) owns build and release order. Diagnose drift through the [failure playbook](./testing.md#generated-artifact-failure-playbook). Run the owning tests, both type checks and changed lint. Respect test tier, coverage and corpus guards.

`check:script-entrypoints` checks command paths in scripts, Worker tools, skills, docs, workflows and package scripts. Use `node --import tsx` for TypeScript. Tests, ordinary documentation and CLI policy entries cannot establish executable reachability. Reverse references are textual. `check:phishing-signatures` scans offline. `check:safe-browsing` makes a separate live lookup.

### Web Vitals Analysis

Use `analyze:web-vitals` with a numeric GA4 property and read-only service account or OAuth token. Verify event dimension registration before interpreting rating or p75. Keep CrUX rolling phone evidence separate. Live SEO render audits block analytics collection and require explicit `--api-failure-replay` for failure scenarios. Retain incomplete captures as incomplete.

### Smoke And Operations

Use [runbooks](./README.md#runbook-index) before remediation. Local export smoke uses `NEXT_PUBLIC_FORCE_SITE_DATA_PROXY=true` and `smoke:static-export-ui -- --out-dir out --data-status degraded-data` for offline snapshots. Preserve status and endpoint coverage. Do not infer live health from local fixtures. `ops:cron-delivery` compares scheduled invocation analytics against D1 starts.

### Worker Incident Evidence And Status Profile

`ops:watch-worker-cron` and `ops:night-watch-worker` preserve literal `ok`, `degraded`, `error`, `skipped_neutral` and `skipped_locked` counts; `synthetic` counts only the orthogonal `stale-slot-reconciled` subset. Unknown stored statuses retain their own bucket. Productive and publication counts use explicit columns, with unknown counts separate; terminal success is never substituted for publication. Synthetic children group by invocation and slot as “1 started + N not-started”, with execution-unknown children separate; grouping never changes their stored error status. Generation-ledger states are a separate table/count, not extra publications inferred from a terminal.

`ops:worker-evidence-report -- --fixture <path>` renders a saved watcher snapshot. `ops:worker-status-profile` runs the source status handler with trusted operator authorization and read-only D1 credentials. Use `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID` and `CLOUDFLARE_API_TOKEN`. Profile results describe current source against live data.

`ops:worker-incidents` captures the previous UTC day and rolls forward at most 21 days. Retain missing days and quarantine reasons. Require matching invocation and deployment identities for every child. `ops:worker-memory` reads Cloudflare telemetry for both Workers. Keep unavailable samples distinct from measured zero and preserve partial receipts.

For memory collection export `CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` explicitly. Supply paired, increasing, non-future bounds of at most 48 hours. Preserve sampled metrics, query manifests, errors and coverage in local evidence. See [deployment inputs](./deployment-process.md#github-deploy-inputs) for permissions.

Night Watch checkpoints bind database, environment, normalized origins, lanes, sampling and window. Keep credentials outside checkpoints. Preserve mismatched or identity-less checkpoints and use a fresh path even with `--no-resume`. Offline fixtures retain their original scope, clock and collection identity.

### Curation Audits

Annotation replays retain the newest input generation and resolve repeated observations by source time, breaking ties by content. Structured evidence takes precedence over rendered queue rows. Weekly queue freshness is bounded by each source’s latest collection window.

Reports, drafts and candidate queues supply evidence for review only. Retain input identity, source clocks, completeness, replay registry and nullable supply. Coverage proposals do not establish independent trust. Separate unrated cards from technical gaps. Count unknown data separately. Admission, approved scenario changes and publication require their respective owners. Use explicit live modes only when current evidence is required. Review mint/burn conservation evidence before any explicit sidecar merge.

`research:dwellir-rpc` ([dwellir-rpc.mjs](../scripts/maintenance/dwellir-rpc.mjs)) supports pinned `debug_traceTransaction` (`callTracer`, optional `onlyTopCall: true`) on debug-enabled Dwellir archives (receipt + closing-header checks) and splits logs only on explicit range/result caps. `ops:dwellir-audit` ([check-dwellir-catalog-drift.ts](../scripts/maintenance/check-dwellir-catalog-drift.ts)) audits public v3 catalog drift (`--catalog-file`, `--fail-on-drift`) and `--mode reconcile-usage` queries the [Platform API](https://www.dwellir.com/docs/cli/platform-api) (`DWELLIR_TOKEN` / `--use-cli-token`) for cycle totals, 7-day usage and error facets without retaining secrets or bodies.

`verify:coin-live` allows price and supply twice the stablecoins sync interval and accepts one warned response: the `detail-history-fallback` detail body that a coin without provider ids always gets.

### One-Time And Operator Tools

[Blacklist recovery](./process/blacklist-sync-architecture.md#config-scoped-historical-topic-recovery) previews by default. Pin config and inclusive block range at or below the cursor. Verify chain, writer pause and no active lease. Require `--execute --confirm worker/scripts/replay-blacklist-config-history.ts` and a fresh Time Travel bookmark before atomic import. Preserve evidence and audit. Never move cursors or replace events.

`audit-dex-pricing-source-gaps.ts` joins saved price depth or stablecoin snapshots with DEX prices for research only.

## Operational Notes

### Credential Handling

Check the ignored root `.env.local` and the command's documented environment source before treating a local credential as absent. Report only the variable name's presence or absence; never print, copy, or log its value. Production Worker secrets remain Cloudflare/Wrangler-managed and must not be copied into local files.

Forward credentials only to the origin the command documents and that you have verified. In particular, API-backed curation commands may use `PHAROS_API_KEY` and an explicit `PHAROS_API_BASE`; do not send the key to an untrusted override URL. Credential names and bindings are checked against the environment contract, while each command's `--help` owns its accepted variables.

`ops:worker-memory` forwards its dedicated token only to the fixed `https://api.cloudflare.com` origin: `/client/v4/graphql` and `/client/v4/accounts/{account_id}/workers/observability/telemetry/query` (redirects rejected), never to Worker/D1/admin endpoints. Provider error payloads and authorization headers are not retained in query manifests. Its explicit local writes are evidence capture, not a production mutation or a dry-run mode.

[Site sessions](../scripts/lib/site-session.ts) use `SITE_SESSION_SIGNING_KEY` for short-lived automation tokens. Limit headers and browser cookies to verified HTTPS site, ops, site-API and Pages hosts or local HTTP loopback. Preserve origin and referrer. Send the proxy secret only to the trusted direct API. Keep credentials out of logs, fixtures and fetch errors. Cancel failed response bodies before retrying and bound body consumption as well as connection setup.

### Mutation Safety

Treat backfills, remote D1 commands, registrations, uploads, and cleanup scripts as admin operations. Start with `--dry-run` or the command's read-only/check mode, inspect the exact target and planned changes, and use staging or development first when available. A dry run may read local or remote state, but it must not write files or call a mutating API.

Destructive Worker CLIs use `parseDestructiveOperationArgs` from `worker/scripts/lib/destructive-operation-guard.ts`; its `.mode` supplies the guarded dry-run and D1 target alongside parsed arguments.

For live mutation, use the script-specific execute and confirmation guards and follow the relevant runbook. Do not bypass a guard with ad hoc SQL or a raw deploy command. Abort when prerequisites such as a backup/export, writer pause, target identity, or rollback path cannot be proven.

`ci:upsert-red-issue` can change GitHub issues. Use `--dry-run` for inspection. Check workflow ownership and issue identity before any live action.

Use `node --import tsx scripts/maintenance/register-telegram.ts --action all` to preview redacted payloads offline. `--check` and `--dry-run` are aliases. Only `--execute` calls the Bot API. Supply `TELEGRAM_BOT_TOKEN` and, for webhook or all, `TELEGRAM_WEBHOOK_SECRET` via environment. Automatic Worker reconciliation remains primary.

`publish:social-previews` validates local assets offline by default. Only `--execute` checks production binding and lifecycle, renders missing images and creates absent permanent R2 objects. `publish:dataset-editions` does the same for dated dataset files. Partial dates and racing creates require matching stored bytes before publication continues. Follow [storage prerequisites](./deployment-process.md#social-preview-storage-prerequisites). For snapshot offload, copy, pointer publication and inline deletion preview by default and require `--execute` plus their [receipt gates](#operator-cli-contract). Verify is read-only. Restore writes scratch SQLite.

### Artifact Destinations

Scratch reports, evidence captures, calibration output, and operator handoffs belong under the ignored `agents/` tree. Promote only durable policy or reviewed source changes into `docs/` or the owning data source.

Generated-artifact destinations and version-control policy are owned by `scripts/lib/automation-registry.mjs`. Do not redirect or manually normalize registered outputs. Regenerate affected tracked artifacts explicitly and commit them with their sources; `npm run check:generated-artifacts` checks convergence.

D1 Insights captures are the specific exception documented above: they write `agents/d1-insights-<timestamp>.json`. Other commands' `--help`, registry entry, or runbook owns the exact destination.

Attribute D1 rows only to matching `schedule_key`. Keep unmatched rows separate. Status evidence cannot prove shared-job path execution.

### Local Workspace Preparation

`dev` supervises Next and the optional API proxy. A spawn failure terminates siblings. An unavailable optional proxy can exit cleanly.

Local `prepare` bootstraps compile inputs and history. GitHub Actions uses explicit workspace setup. Preserve the transitive heading slugger dependency.

Regenerate explicitly and review tracked changes. [Hosted checks](./testing.md#pre-push-readiness) own readiness.

### Reviewed Lane Landing

Retired in favor of isolated git worktree branches (`npm run agent:worktree` or Hobotnica `isolation: "worktree"`) merged cleanly onto an integration branch and published via protected-main PRs. Follow [deployment policy](./deployment-process.md#optional-worktree-flow).

### Verified Worktree Bootstrap

`npm run agent:worktree -- --path P --base REF` previews a detached checkout. Apply with `--apply` and the printed immutable SHA. No fetch. Require complete history, a supported revision and absent destination including symlinks.

Verify root, common directory, HEAD, detached state and target runtime pins before isolated `npm ci` with lifecycle scripts. Never borrow dependencies. Pass only allowlisted runtime, path, home, temp and locale variables. Omit CI and bootstrap overrides so target prepare runs once. Never copy credentials. Lifecycle code retains filesystem access.

Recheck identity, install isolation and tracked cleanliness. Preserve failures and inspect logs under the destination’s ignored `agents/`. Keep drift as evidence. Retry at a fresh absent path unless cleanup is authorized. Verify tests and integration separately.

### Release Ownership

The [release snapshot state machine](./deployment-process.md#release-snapshot-state-machine) owns the authoritative gate and production mutation, [Operational Acceptance](./deployment-process.md#operational-acceptance) owns release-marker proof and first-execution observation, and [Failure Policy](./deployment-process.md#failure-policy) owns rollback semantics.

## Safe Usage Guidelines

Verify the checkout, credentials, target and recovery plan before execution. Keep raw receipts private. Stop on incomplete prerequisites. Record the accepted generation and actual source before claiming success.

## Tool Implementation Appendix

Admit complete D1 envelopes before projecting rows. Reject malformed or failed nested results even when a sibling succeeded. Preserve valid empty arrays.

`check:dex-census-provider-drift` also accepts raw row arrays. Validate identity, outcome and reason on every row.

### AI summary candidates

`candidates:ai-summaries` reports numeric matches, contradictions and unadjudicated claims, respecting directional bounds (`above`, `below`, `no more than`) and hyphenated fractions. The JSON `coverage` rows retain reasons, including absent cards and fewer than two reserve slices. Reserve drift uses 20% of the current share, bounded to 1–10 percentage points. A reserve or basket that “holds mostly” one named asset is checked against the largest holding. Combined claims stay out of this check. Only resolved tokens auto-close. Invalid registrations and unavailable values need review. `--sidecars-only` leaves live tokens unchecked.

### Catalog and static export checks

`check:stablecoin-data` verifies active and frozen logo files and warns on unknown controller chains. Review changes to the chain, address or decimals of any deployment in a supply plan before accepting the new per-coin digest in `scripts/lib/reviewed-supply-deployments.json`. External-validator mint/burn legs require a token-bound matcher, dedicated spoke handling or a documented lock/release review. Existing unmatched legs warn individually until resolved.

`seo:check` shares one validated coin inventory across workers and requires the pilot History panels.

### Safety evidence CLI details

`check:safety-score-v9-data` replays the offline golden scenarios and checks unique IDs and pair references. Historical grades and pairwise gaps do not gate current scores.

Count only score or grade changes. First sight without a retained baseline stays separate. Identify generation gaps and identity changes before interpreting movement. Preserve source clocks and original JSON evidence.

Use exact deployment instants with `boundary --before-time`. Date-only means UTC midnight. Inspect `list --gaps` for missing indexes including unchanged publications.

Use the [historical separation procedure](./process/safety-score-equivalence-harness.md#historical-release-and-data-separation) for archived transitions. Missing captures cannot certify continuity.
