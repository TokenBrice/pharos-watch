# Architecture — Curated File Tree & Routing Model

> **Agent navigation** — [Routes](#route-definition-model) · [Layers/shared contracts](#file-tree-guide) · [Frontend runtime/SEO](./frontend-runtime-and-seo.md) · [Pages endpoints](./frontend-runtime-and-seo.md#pages-function-endpoints) · [CSS](#css-build-pipeline) · [Coverage](#coverage-subsystem) · [Worker conventions](#worker-coding-conventions) · [TypeScript targets](#typescript-target-constraints) · [ADR quick navigation](#architectural-decision-records) · [Lifecycle phases](#stablecoin-lifecycle-phases).

## API Endpoints

Curated architecture-significant routes. Start with the [Documentation Index](./README.md) for the full docs map, or go straight to the [API Reference](./api-reference.md) for the exhaustive HTTP contract.

## Route Definition Model

Static route metadata is declared once in `shared/lib/api-endpoints/` (import `paths`, `definitions`, `dynamic`, `validation`, `selectors` or `status` directly). That descriptor list carries path, method, admin/cache/probe/status-action metadata, shared dynamic-admin path matching, and Worker dependency-hydration hints. Worker route primitives live in `worker/src/routes/shared.ts`, domain route arrays split under `worker/src/routes/`, and `worker/src/routes/registry.ts` composes the dispatch map consumed by `worker/src/router.ts`. `worker/src/routes/dependency-hydrators.ts` stays exhaustive over `EndpointDependency`.

Cron trigger metadata follows the same single-source pattern: `shared/lib/cron-jobs.ts` owns schedules, `shared/lib/scheduled-runner-registry.ts` binds expressions to runners and public/heavy owners, and the duplicate-free union of `worker/wrangler.toml` and `worker/wrangler.heavy.toml` stays in lockstep.

Use `public/openapi.json`, the generated quick-reference block in [API Reference](./api-reference.md), and the source registries (`shared/lib/api-endpoints/`, `worker/src/routes/`) for current route membership.

## Telegram Subsystem Tables

Schema purposes and relationships are owned by [Telegram Architecture: D1 schema](./telegram-architecture.md#d1-schema); migration SQL is authoritative.

## Telegram Alert Cron Job

Shared schedule/runner registries own dispatch placement and budgets; see [Cron Scheduling](./worker-infrastructure.md#cron-scheduling). [Telegram Architecture](./telegram-architecture.md) owns durable delivery.

## File Tree Guide

| Layer | Source owner | Boundary |
| --- | --- | --- |
| Frontend | `src/app/`, `src/components/`, `src/hooks/`, `src/lib/` | Static Next.js export ([ADR-51](#adr-51)); route contracts via [docs index](./README.md). |
| Shared | `shared/contracts/`, `shared/types/`, `shared/lib/`, `shared/data/stablecoins/` | Runtime-neutral schemas, metadata and computation. |
| Worker HTTP | `shared/lib/api-endpoints/`, `worker/src/routes/`, `worker/src/api/` | Descriptors own metadata; route arrays bind handlers ([API Reference](./api-reference.md)). |
| Worker cron | `shared/lib/cron-jobs.ts`, `shared/lib/scheduled-runner-registry.ts`, `worker/src/handlers/scheduled/`, `worker/src/cron/` | Registries own cadence/role/slot; [Worker Infrastructure](./worker-infrastructure.md#cron-scheduling) owns execution. |
| Worker lib | `worker/src/lib/` | Reusable Worker code and contracts, including `dex-market-primitives/` and `tbill-sources/`. Neither production Worker libraries nor Worker scripts may import cron modules, including types ([enforcement](./process/boundary-waivers.md)). |
| Pages Functions | `functions/` | Same-origin proxies and Pages surfaces ([endpoint map](./frontend-runtime-and-seo.md#pages-function-endpoints)). |
| Artifacts/tools | `data/`, `public/`, `src/generated/`, `scripts/`, `worker/scripts/` | Build inputs, exports and tooling ([Scripts](./scripts.md)). |
| D1 migrations | `worker/migrations/` | Backward-compatible rollout ([ADR-6](#adr-6)); lineage in `worker/migrations/MANIFEST.md`. |

`npm run check:architecture-boundaries` checks the [Telegram dependency layers](./telegram-architecture.md#structural-change-policy) and [digest pipeline](./digest-pipeline.md#overview). Daily and weekly jobs consume shared editorial and publication modules independently. Cycles inside these layers also fail the check.

`shared/types/` owns wire schemas, vocabulary and validation; admission stays in `shared/lib/` (`pharos/shared-types-imports`). `@pharos/contracts` follows [ADR-2](#adr-2); origins follow [ADR-48](#adr-48).

## Frontend Runtime And SEO Surface
Moved to [Frontend Runtime And SEO](./frontend-runtime-and-seo.md): [chrome/loading](./frontend-runtime-and-seo.md#chrome-and-loading), [runtime host/env](./frontend-runtime-and-seo.md#runtime-host-and-env-rules), [metadata/crawl](./frontend-runtime-and-seo.md#metadata-and-crawl-ownership), [standalone PharosVille](./frontend-runtime-and-seo.md#standalone-pharosville) and [static feeds](./frontend-runtime-and-seo.md#static-feed-route-handlers).

### Pages Function endpoints (not Worker API)
Moved to [Pages Function Endpoints](./frontend-runtime-and-seo.md#pages-function-endpoints).

---

## CSS Build Pipeline

`postcss.config.mjs` uses Tailwind v4's `@tailwindcss/postcss`; `src/app/globals.css` owns tokens, `@theme` and source exclusions. Classes must be static strings, never dynamically constructed. Exclude prose/fixtures/tests, not runtime class maps. `src/lib/utils.ts` owns `cn()`/`tailwind-merge` composition.

---

## Coverage Subsystem

`src/lib/coverage-feature-modules.ts` binds each feature's resolver, breakdown formatter, status kinds and legend; `src/lib/coverage.ts` composes rows/summaries without re-exporting feature internals. `COVERAGE_FEATURES` and the legend derive from those modules, and every resolver kind must have a legend entry. Column semantics live in [Source Of Truth Per Column](./coverage-page.md#source-of-truth-per-column).

---

## Worker Coding Conventions

### Loose-equality null guard (`!= null`)

The worker codebase deliberately uses `!= null` as the standard null/undefined guard for D1 query results (D1 may return `null` or `undefined` for absent columns). Do not rewrite these to `!== null` or `!== undefined`.

### Worker import boundary waiver

[ADR-2](#adr-2) owns the alias/direction boundary; [Active Waivers](process/boundary-waivers.md#active-waivers) owns named exceptions. Extract runtime-neutral metadata rather than expanding waivers. `scripts/lib/runtime-reachability-policies.mts` owns whole-bundle reachability policies alongside direct-import lint.

---

## TypeScript Target Constraints

All configs target ES2022; `worker/tsconfig.json` pins `lib: ["ES2022"]` and typechecks every production `shared/lib/` and `shared/contracts/` file, rejecting DOM and ES2023+ APIs (`findLast`, `toSorted`). Shared code stays runtime-neutral (no DOM, Node-only or Cloudflare-only APIs). See [ADR-1](#adr-1).

## Architectural Decision Records

Load-bearing decisions and why they exist. Records are amended in place; git preserves history. Thresholds, rosters, calendars, telemetry and rollout steps live in owning docs. ADR-11–18 never existed; IDs are never reused. ADR-28 to ADR-35 state the eight data-integrity rules adopted on 2026-09-22.

Jump to a record: [ADR-1](#adr-1) · [ADR-2](#adr-2) · [ADR-3](#adr-3) · [ADR-4](#adr-4) · [ADR-6](#adr-6) · [ADR-7](#adr-7) · [ADR-8](#adr-8) · [ADR-10](#adr-10) · [ADR-19](#adr-19) · [ADR-26](#adr-26) · [ADR-27](#adr-27) · [ADR-28](#adr-28) · [ADR-29](#adr-29) · [ADR-30](#adr-30) · [ADR-31](#adr-31) · [ADR-32](#adr-32) · [ADR-33](#adr-33) · [ADR-34](#adr-34) · [ADR-35](#adr-35) · [ADR-36](#adr-36) · [ADR-37](#adr-37) · [ADR-38](#adr-38) · [ADR-42](#adr-42) · [ADR-45](#adr-45) · [ADR-48](#adr-48) · [ADR-49](#adr-49) · [ADR-50](#adr-50) · [ADR-51](#adr-51) · [Retired ADRs](#retired-adrs).

### Active Records

#### ADR-1

**Enforcement:** `npm run typecheck`, `npm run typecheck:worker`, `worker/tsconfig.json`

- **Separate frontend and Worker compilation roots; shared code stays runtime-neutral.** Root `tsconfig.json` excludes `worker/`; `worker/tsconfig.json` compiles Worker `src` and `scripts` plus every production `shared/lib/` and `shared/contracts/` file under [TypeScript Target Constraints](#typescript-target-constraints). Reaching a shared file from one build root never licenses runtime-specific APIs.

#### ADR-2

**Enforcement:** `pharos/require-shared-alias`, `pharos/worker-import-boundaries`, `pharos/frontend-dynamic-import-boundaries`, `pharos/shared-types-imports`, `pharos/contracts-imports`, `npm run check:architecture-boundaries`, `npm run check:runtime-reachability`, `scripts/lib/runtime-reachability-policies.mts`

- **Shared import boundary.** Frontend, Worker and Pages Functions import unpackaged shared runtime/types via `@shared/*`, never relative cross-boundary paths; `shared/lib/` internals keep relative imports. Reviewed exceptions live in [boundary waivers](process/boundary-waivers.md#active-waivers). `@pharos/contracts` is frozen at three wire-kernel subpaths (`api-meta`, `api-keys`, `request-source`), depending only on package-local modules and Zod; other cross-runtime wire shapes live in `shared/types/`.

#### ADR-3

**Enforcement:** `npm run check:editorial-content`, `npm run check:generated-artifacts`, `shared/lib/methodology-versions/base.ts`

- **Methodology versions increase as numeric decimals.** Use at most two decimal digits. After `v9.46` use `v9.47` or `v10.0`. After `v5.9`, `v5.10` would be a decrease.
- Declare lanes, routes and document ownership in `shared/lib/methodology-versions/metadata.mts`. Keep policy digest inputs in `LANE_POLICY_INPUTS`.
- For each change, add the release under `shared/data/methodology-changelogs/`, update the owning document and revise the public `/methodology` explanation when affected. Run `npm run methodology:sync` to regenerate lane versions, histories, windows, tape data and documentation blocks, then record bumped versions in the ledger. Commit the generated changes with the release.
- Review unchanged-version digest changes separately. Only for a reviewed non-semantic change, pass `npm run methodology:sync -- --accept-methodology-digest=<lane>` explicitly.

#### ADR-4

**Enforcement:** `npm run check:cron-connections`, `npm run check:fetch-body-timeouts`, `npm run check:provider-resilience`, `eslint.config.mjs`

- **Bounded outbound transport.** Pharos budgets each trigger at six outbound connections awaiting headers and requires body cleanup between phases ([connection-budget contract](./worker-and-api-limits.md#connection-budget-operating-assumption)). Worker and Pages Functions transport helpers compose one deadline through full body consumption, apply bounded streaming byte caps (fixed 24 MiB in Pages proxies), enforce `redirect: "manual"` on audited `workerd` fetch paths (`workerRedirectError`), and register runtime providers in `PROVIDER_RESILIENCE_REGISTRY` (`scripts/lib/provider-resilience-registry.mjs`). Untrusted JSON follows [ADR-29](#adr-29); two-script cron topology follows [ADR-38](#adr-38).

#### ADR-6

**Enforcement:** `npm run check:migrations`, `npm run check:remote-d1-baseline-ledger`, `npm run check:sql-safety`, `shared/lib/retention-policy.ts`

- **Backward-compatible D1 rollout, retention and query safety.** Migrations are backward-compatible and applied before new Worker/Pages code activates ([deployment](./deployment-process.md)); destructive cleanup is a separate reviewed rollout. `worker/migrations/0000_baseline.sql` is fresh-DB schema only (check the remote migration ledger before applying to an existing DB; lineage in `worker/migrations/MANIFEST.md`). `shared/lib/retention-policy.ts` owns retention; overload retries use `runWithOverloadRetry`; ambiguous CAS acknowledgements re-read via `runVerifiedCas`; write fencing follows [ADR-50](#adr-50).

#### ADR-7

**Enforcement:** `npm run check:cron-sync`, `npm run check:cron-connections`, `npm run check:generated-artifacts`, `worker/src/routes/dependency-hydrators.ts`, `scripts/lib/automation-registry.mjs`

- **Single-source route, cron and derived-artifact metadata.** `shared/lib/api-endpoints/` owns static route metadata with exhaustive `EndpointDependency` hydrators (dispatch exceptions outside the static map: root redirect, `robots.txt`, retired `/api/report-cards` 410, `EDGE_CACHE_NAMESPACE` 404 guard, heavy private fetch). `shared/lib/cron-jobs.ts` and `shared/lib/scheduled-runner-registry.ts` own schedules and runner bindings checked against Wrangler configs. `GENERATED_ARTIFACT_REGISTRY` owns the derived-artifact DAG.

#### ADR-8

**Enforcement:** `pharos/no-zero-coercing-supply-helpers`, `npm run check:stablecoin-data`, `shared/lib/__tests__/supply.test.ts`, `worker/src/cron/sync-stablecoins/__tests__/chain-dropout-guard.test.ts`

- **DefiLlama list supply keeps its USD basis; supplemental authority is explicit.**
  - **(a) USD basis.** List-endpoint `circulating` values are already USD: never multiply by price or apply arbitrary overrides. Use `getCirculatingRawOrNull()` / historical `*OrNull` helpers in `shared/lib/supply.ts`; `admitSupplyBuckets()` separates observed zero from unavailable/invalid. Named supplemental paths (`REVIEWED_ONCHAIN_SUPPLY_PLANS[].preferMcap`, zero-list history repair, curated on-chain fallback) are reviewed, fail-closed and double-count safe ([supply admission](./supply-snapshot.md#supply-admission-and-nullable-helpers), [native-stock preferences](./supply-snapshot.md#reviewed-native-stock-preferences-and-partition-dispositions)).
  - **(b) CoinGecko gap-fill (DEC-01).** Reviewed ratio bound, hysteresis, conserving buckets and provenance; non-conserving historical buckets stay withheld ([gap-fill limits](./supply-snapshot.md#coingecko-aggregate-gap-fill-limits-dec-01)).
  - **(c) Chain dropout.** Collapsed/omitted chains are guarded against vetted baselines and repaired only by reviewed issuer-native reads or DefiLlama daily charts with truthful clocks; immaterial unrepaired deficits mark unavailable, material ones publish `partialCoverage` (≤5%) or quarantine with bounded carry ([dropout guard](./supply-snapshot.md#chain-dropout-guard)).
  - **(d) CoinGecko partitions & (e) missing chains.** Partitions attach to admitted CoinGecko-detail caps without altering total/source/clock/history and fail closed when out of band; reviewed `missingLegs` add a natively issued chain from a pinned read only while DefiLlama has no row for it ([Supply Pipeline](./supply-snapshot.md#supply-pipeline)).

#### ADR-10

**Enforcement:** `npm run check:cron-sync`, `npm run check:cron-connections`, `shared/lib/__tests__/cron-jobs.test.ts`

- **Cron growth is topology-reviewed against a three-unit ceiling model.** `CRON_GROWTH_HEADROOM_POLICY` in `shared/lib/cron-jobs.ts` caps duplicate-free physical expressions, deduplicated fetch-capable jobs and headroom-full (`5/6`) slot plans (consolidating retired ADR-20..23, ADR-25). Adding logical work, fetch surface or connection pressure needs a measured capacity review and dated entry in the [growth gate](process/cron-trigger-policy.md#current-growth-gate); alias/accounting-only edits get a dated note on the constant. Logical cadence, slot identity and freshness stay separate from physical expressions; separate invocations prevent run-scoped heap overlap without guaranteeing isolate separation. Queues/Workflows require [ADR-26](#adr-26) parity proof. [Incident evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md).

#### ADR-19

**Enforcement:** `eslint.config.mjs`, `npm run check:generated-artifacts -- --only=safety-score-v9-evaluation-build`, `npm run test:v9-resource`

- **Domain-composed Safety Score.** Safety Score V9 owns asset-risk judgment (superseding retired ADR-5): **(i)** one engine per sub-dimension; **(ii)** anti-double-counting (each signal enters once at its owning layer); **(iii)** downstream consumers re-bin, never re-derive, published judgments (DDR uses published posture with curated `authorityPosture` fallback; Yield uses the shared resolver for opportunity judgment; [ADR-36](#adr-36) replay validates via the same engine). Policy constants bind to the policy digest and reviewed evaluator code binds to evaluation-build identity. See [report cards](./report-cards.md) and [mint authority](./mint-authority-scoring.md#historical-purpose).

#### ADR-26

**Enforcement:** `npm run check:worker-config`, `npm run check:cron-connections`, `npm run check:migrations`, `npm run check:cloudflare-account-state`, `npm run test:v9-resource`, `shared/lib/v9-continuation-budget.ts`

- **Workflows and Queues are transport substrates behind a parity gate.** Deterministic Workflow IDs neither claim `cron_slot_executions` nor replace leases/fences; one-shot writers never replay terminated publications (consolidating retired ADR-21; paired with [ADR-50](#adr-50), preserving [ADR-35](#adr-35)–[ADR-36](#adr-36)). The V9 Workflow pilot is terminally retired; new proposals must answer the [six parity questions](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-26-workflows-measurements.md#parity-answers-and-lane-decisions).
- Three Queue models are admitted: **reserve continuation** (public-Worker wakeup hints for reserve suffix/sealed cohort tail), **missed-slot catch-up** (`WORKER_SLOT_CATCH_UP_MODE` public one-shot replays under original slot fences, [catch-up](./worker-infrastructure.md#missed-slot-catch-up)), and **Safety Score V9 continuations** (heavy-only dependency-chunked evaluation with one atomic commit and decoupled materialization, [V9 continuations](./worker-infrastructure.md#safety-score-v9-queue-continuations-adr-26)). Consumers reread durable D1 state under the shared lease/ledger before work; delivery IDs and DLQ rows never grant execution; semantic failure falls back to unchanged cron recovery. See [reserve recovery](./worker-infrastructure.md#reserve-recovery), [live reserves](./live-reserves.md), [provisioning](./deployment-process.md#reserve-queue-provisioning), and [V9 Queue receipts](./deployment-process.md#safety-score-v9-queue-provisioning).

#### ADR-27

**Enforcement:** `worker/src/routes/__tests__/admin-route-boundary-contract.test.ts`, `worker/src/lib/__tests__/idempotency.test.ts`

- **A started external effect or keyed mutation with an unconfirmed outcome is at-most-once.** Proven pre-effect failures may release and retry; expired started attempts become terminal `execution_unknown`/`unknown` tombstones, never fresh reservations (consolidating retired ADR-24; paired with [ADR-50](#adr-50)). Persistence ledgers: `worker/src/lib/idempotency.ts` (20-min unstarted takeover, 24-h expiry to `execution_unknown`, `503` replays), `worker/src/lib/twitter-digest-ledger.ts`, `worker/src/telegram/digest/digest-outbox.ts`, `worker/src/telegram/delivery/job-sweep.ts`, `worker/src/lib/scheduled-slot-reconciliation.ts`; outcomes project via `worker/src/lib/cron-outcomes.ts`. Reopening requires action-specific proof that the effect never committed.

#### ADR-28

**Enforcement:** `pharos/no-zero-coercing-supply-helpers`, `pharos/no-fail-open-reads`

- **R1 — Unavailable is not zero.** Missing, unreadable or unvalidated observations stay typed unavailable (`null`, nullable or omitted per wire contract); no boundary invents optimistic defaults. Views may show placeholders; published numbers, counts, ratios and scores may not.

#### ADR-29

**Enforcement:** `pharos/no-fail-open-reads`, `npm run check:fetch-body-timeouts`

- **R2 — A failed read never becomes a positive claim.** Failed required evidence cannot imply healthy, in-sync, open or covered; a successful empty result is distinct. Only admitted absence bootstraps; malformed or unreadable state is unavailable with a machine reason. Pinned reads never fall back to `latest`, and untrusted JSON is schema-admitted, never cast. Narrowed for public status colour by [ADR-42](#adr-42); paired with [ADR-50](#adr-50).

#### ADR-30

**Enforcement:** `npm run check:cron-sync`, `worker/src/lib/api-freshness.ts`

- **R3 — A published freshness verdict names its budget and its generation.** Publish the effective threshold with the served generation, never a sibling, last-clean or publication clock; time-driven verdicts derive on read from original clocks.

#### ADR-31

**Enforcement:** `worker/src/lib/cron-result.ts`, `worker/src/lib/__tests__/cron-logger.test.ts`

- **R4 — Non-`ok` implies a machine-readable reason; execution and input quality are separate.** `createCronResult` requires `metadata.reason`, persisted by `resolveCronDegradedReason`. Degraded means a required stage did not complete; completed work with input findings returns `ok` plus `metadata.quality`.

#### ADR-32

**Enforcement:** `pharos/no-local-helper-copies`, `npm run check:cron-connections`

- **R5 — One authority per cadence, threshold and vocabulary.** Import schedules from [ADR-7](#adr-7) registries, availability bands from `STATUS_CACHE_RATIO_OVERRIDES` and labels from `shared/lib/classification.ts`. Registry-shaped maps derive from registries or carry registry-iterating tests; "keep in sync" comments are not guards.

#### ADR-33

**Enforcement:** `npm run check:dex-census-provider-drift`

- **R6 — Provenance names what was read this run.** Route source, freshness kind, census scope and pagination completeness are run evidence, not feed labels. Local collection time is never upstream observation; sources keep original clocks through carry and composition.

#### ADR-34

**Enforcement:** `src/lib/__tests__/data-health.test.ts`, `shared/lib/__tests__/safety-score-v9-backing.test.ts`

- **R7 — Never publish display-capped or clamped values as statistics.** Headlines use authoritative aggregates and disclose shown/total bounds. Inputs are validated before any clamp and reach quarantine unclamped; normalized values carry a marker.

#### ADR-35

**Enforcement:** `worker/src/cron/sync-stablecoins/__tests__/chain-dropout-guard.test.ts`

- **R8 — Per-asset isolation inside an admitted publication.** Quarantine bad assets with named reasons and publish the rest only after the publication-wide floor passes; a failed floor retains the accepted generation. Dependents inherit unavailable results.

#### ADR-36

**Enforcement:** `.github/workflows/data-refresh.yml`, `src/app/dependency-map/dependency-scenario-view.test.tsx`, `shared/types/dependency-scenarios.ts`

- **Offline, generation-bound dependency scenario artifacts.** `worker/scripts/compute-dependency-scenarios.ts` computes the bounded hypothetical cohort in GitHub Actions Node, never in Worker publication or request-time compute; canonical cards and journals never consume these artifacts. Offline compute reproduces the accepted generation's baseline through the same compiler and binds source identities, methodology and payload hash, stored content-addressed in D1 behind a commit marker. Consumers suppress numbers for `stale`/`unavailable` and the uncached route uses `no-store`. See [scenario artifact storage](./runbooks/dependency-network.md#scenario-artifact-storage-and-retention).

#### ADR-37

**Enforcement:** `npm run check:worker-config`, `npm run check:worker-package`, `npm run check:runtime-reachability`, `worker/src/lib/__tests__/full-stablecoin-catalog.test.ts`

- **Lossless Worker catalog transport and runtime catalog isolation.** Heavy packed catalog transport reproduces complete source records, canonical order, indexes and suspended-feed views with bounded allocation (plus one content-addressed R2 object for lazy review fields on Heavy), verified by deployment-pinned hashes before synchronous readers run (consolidating retired ADR-24, ADR-25). `stablecoin-api` runs on narrow `coins.worker-runtime.generated.json` (banned from `#pharos-full-catalog`), while `check:runtime-reachability` bans the full catalog on memory-constrained lanes and full V9 snapshot decoding on Telegram and extended mint/burn entrypoints. See [Worker Infrastructure](./worker-infrastructure.md).

#### ADR-38

**Enforcement:** `npm run check:worker-config`, `npm run check:worker-package`, `npm run check:cron-connections`, `npm run check:runtime-reachability`, `scripts/ci/verify-worker-deployment.ts`

- **Separate heavy scheduled Worker, shared fenced D1 authority.** `stablecoin-heavy` owns heavy scheduled plans in `shared/lib/scheduled-runner-registry.ts`; `stablecoin-api` keeps HTTP, dynamic OG and the other plans (including reserve sync/recovery). Heavy has no public routing, `workers.dev`, preview URLs, CORS or rate-limit bindings. Both share D1 and ownership fences (paired with [ADR-50](#adr-50), superseding [ADR-4](#adr-4) cron unity); wrong-owner deliveries log `scheduled-worker-not-owner` before dynamic imports/D1 work. Each role needs its own activation proof; one private executor may run a public-owned fetch under the public driver's fences ([project-tape canary](./worker-infrastructure.md#project-tape-placed-fetch-canary)). See [heavy deployment prerequisites](./deployment-process.md#first-heavy-deployment-prerequisites-adr-38).

#### ADR-42

**Enforcement:** `npm run check:architecture-boundaries`, `npm run check:homepage-health-copy`, `src/lib/__tests__/data-health.test.ts`, `shared/lib/__tests__/public-status-components.test.ts`

- **Readers see material data problems only; operators get the rest.** Public surfaces warn only when data is past its stale band (`FRESHNESS_RATIOS.DEGRADED` or producer `degradedBudgetSec`), missing with nothing retained, or curated quarantined/delisted (`isPublicWarning` in `src/lib/data-health.ts` is the sole authority). Degraded advisories route to operator Telegram through the sentinel watchdogs and `/status` (Approved exception [#1640](https://github.com/TokenBrice/pharos-watch/pull/1640): reserve post-sync findings send no Telegram and stay on `/status` and cron-sentinel run metadata). On public status projection (narrowing [ADR-29](#adr-29)), failed reads keep the last confirmed state with a `held` marker when one exists while readable evidence can still prove worsening. Rules: [public status projection](./status-dashboard.md#public-status-projection); seeds: [detail page](./stablecoin-detail-page.md).

#### ADR-45

**Enforcement:** `shared/lib/__tests__/reference-admission.test.ts`

- **One reference-session authority and one current-deviation verdict.** `shared/lib/reference-market-hours.ts` owns market-reference sessions (applying [ADR-30](#adr-30), [ADR-33](#adr-33)). Reviewed source closures suppress only operator escalation and price-breadth counting (Operator policy, 2026-12-27). Consumers use `evaluateReferenceAdmission`: non-admitted verdicts project `null`, an admitted zero is a measurement, and quantity stays separate from USD.

#### ADR-48

**Enforcement:** `npm run check:env-contract`, `npm run check:worker-config`, `npm run check:cloudflare-account-state`, `npm run test:smoke-transport`, `npm run test:smoke-ops`, `functions/__tests__/site-data-proxy.test.ts`, `functions/__tests__/ops-admin-proxy.test.ts`

- **Multi-origin trust, same-origin proxy auth and credential isolation.** Public, partner, site-data, operator UI/API and Pages origins come from `shared/lib/runtime-origins.json` and `shared/lib/env-contract/registry.ts`. Pages Functions are the sole fail-closed same-origin proxy (site-data/operator APIs are never direct browser origins; non-operator hosts return `404` for `/admin/*`, `/admin-api/*`, `/api/admin/*`). Site-proxy credentials and partner `X-API-Key` never cross lanes; operator actions require a verified Cloudflare Access JWT bound to the operator API host and reject mutations from read-only tokens; partner plans fail closed. Owners: [operator origins](./operator-origin-access.md), [security governance](./security-governance.md), [Worker infrastructure](./worker-infrastructure.md).

#### ADR-49

**Enforcement:** `npm run check:stablecoin-data`, `npm run check:frozen-invariants`, `npm run check:new-asset-evidence-packet`, `shared/lib/stablecoins/__tests__/registry.test.ts`

- **Five-phase stablecoin lifecycle write and read authority.** Each `TRACKED_STABLECOINS` entry has one phase: `active`, `pre-launch`, `quarantined`, `delisted` or `frozen`. Only `active` authorizes ordinary Worker collection, live cache publication, alerts and Safety Score recomputation; `READABLE_STABLECOINS` authorizes sitemap, search, redirects and historical readback only. Core aggregates and public grades additionally require qualifying listing-class admission. Frozen entries stay disjoint from `dead-stablecoins.json` and active registries (`MINT_BURN_CONFIG_SPECS`, `CONTRACT_CONFIGS`, `STATIC_COMPARE_PAIRS`). Owners: [listing policy](./listing-policy.md#lifecycle-policy), [stablecoin data](./stablecoin-data.md#source-files), [freezing](./freezing-stablecoins.md#procedure).

#### ADR-50

**Enforcement:** `worker/migrations/0000_baseline.sql`, `shared/test-utils/latest-schema-sqlite.ts`, `src/lib/__tests__/request.test.ts`

- **Fenced state transitions, atomic generation publication and current-attempt ownership.** Only the current authorized writer or interactive attempt may commit persisted state or replace displayed state (paired with [ADR-26](#adr-26), [ADR-27](#adr-27), [ADR-29](#adr-29), [ADR-38](#adr-38)). Stateful D1/slot/queue read→decide→write lifecycles fence inside the write boundary via SQLite CAS (`meta.changes === 1`), `executeAtomicBatch` generation/owner fences, monotonic `MAX()`, D1 state-transition triggers, or workflow `concurrency` (`cancel-in-progress: false`). Concurrent losers resolve as typed `stale`/`superseded`. Persisted lifecycle types derive from one runtime `as const` tuple. Interactive UI lanes use `RequestSequence` (`src/lib/request.ts`).

#### ADR-51

**Enforcement:** `npm run seo:check`, `npm run check:site-csp-sync`, `npm run check:build-size`, `functions/__tests__/middleware.test.ts`, `next.config.ts`

- **Static export, single-splat edge middleware and display-only build seeds.** Next.js static export (`output: "export"`, `trailingSlash: true`, content-hashed `nextBuildId`, no route `loading.tsx`/page-wide Suspense) under `scripts/maintenance/report-build-size.mjs`, fronted by single-splat Pages Functions middleware (`public/_routes.json`). Postbuild externalizes inline scripts; middleware validates canonical paths, enforces static nonce-free CSP (`shared/lib/site-csp.ts`, `public/_headers`), and serves HTML/Markdown twins from `releaseSalt`-keyed POP `caches.default` with `Vary: Accept` and outer-CDN `no-store`. Display seeds (`_meta.displayProjection`) stay outside Query/localStorage/IndexedDB and yield to live reads. Owners: [frontend runtime](./frontend-runtime-and-seo.md), [OG images](./og-images.md), [security governance](./security-governance.md).

### Retired ADRs

| ADR | Topic | Disposition | Current owner |
| --- | --- | --- | --- |
| ADR-5 | Historical penalty-only score blends | Superseded | [ADR-19](#adr-19); historical V8 in `shared/data/methodology-changelogs/safety-score/v8.json` |
| ADR-9 | Per-cache availability ratio overrides | Demoted | [Status dashboard](./status-dashboard.md#per-cache-availability-overrides); budget rule in [ADR-30](#adr-30) |
| ADR-20 | Cron CPU-class rebalance | Consolidated | [ADR-10](#adr-10) & `shared/lib/cron-jobs.ts` ([evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-20)) |
| ADR-21 | V9 publication CPU-class rebalance | Consolidated | [ADR-10](#adr-10) & [ADR-26](#adr-26) ([evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-21)) |
| ADR-22 | DDR heap separation & mint/burn CPU class | Consolidated | [ADR-10](#adr-10) & `shared/lib/cron-jobs.ts` ([evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-22)) |
| ADR-23 | Extended mint/burn CPU class | Consolidated | [ADR-10](#adr-10) & `shared/lib/cron-jobs.ts` ([evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-23)) |
| ADR-24 | Narrow Telegram lane runtime | Consolidated | [ADR-27](#adr-27) & [ADR-37](#adr-37) ([evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-24)) |
| ADR-25 | Staggered memory-heavy invocations | Consolidated | [ADR-10](#adr-10) & [ADR-37](#adr-37) ([evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-25)) |
| ADR-39 | Supplemental measured-execution capacity | Demoted | [Worker infrastructure](./worker-infrastructure.md#cron-scheduling) & [growth gate](process/cron-trigger-policy.md#current-growth-gate) |
| ADR-40 | Dwellir capacity preference | Demoted | [Worker module initialization](./worker-infrastructure.md#module-initialization); pin rule in [ADR-29](#adr-29) |
| ADR-41 | Serialized native Hive pricing | Demoted | [Native Hive HBD market](./pricing-pipeline.md#native-hive-hbd-market) & [growth gate](process/cron-trigger-policy.md#current-growth-gate) |
| ADR-43 | Reviewed source market hours | Demoted | [Pricing pipeline](./pricing-pipeline.md#downstream-trust-semantics); suppression rule in [ADR-45](#adr-45) |
| ADR-44 | Open questions counted once at root asset | Demoted | [Coverage open-evidence counting](./coverage-page.md#open-evidence-counting) |
| ADR-46 | Kraken clocked top-of-book reads | Demoted | [Pricing source weights](./pricing-pipeline.md#source-weights) & [growth gate](process/cron-trigger-policy.md#current-growth-gate) |
| ADR-47 | Fluid availability & Monad Curve Lite reads | Demoted | [DEX liquidity](./dex-liquidity.md#shadow-fluid-dex-exact-quote-adapter) & [growth gate](process/cron-trigger-policy.md#current-growth-gate) |

---

## Stablecoin Lifecycle Phases

[ADR-49](#adr-49) owns lifecycle write and read authority for the five phases (`active`, `pre-launch`, `quarantined`, `delisted`, `frozen`).
Collection and phase policy: [Listing Policy](./listing-policy.md#lifecycle-policy); registry universes: [Stablecoin Data](./stablecoin-data.md#source-files); freeze transition: [procedure](./freezing-stablecoins.md#procedure).
Public treatment per phase (`/upcoming/`, static detail records, `/cemetery/`) is owned by those docs; readable/history membership never authorizes live collection.

## Funding page

The `/funding` route is a static page backed by hand-maintained cost and donation records under `shared/data/funding/` (no cron, D1, or API surface). Use the `funding-update` skill for the approval-gated research workflow and [Funding Page](./funding-page.md) for the data contract.
