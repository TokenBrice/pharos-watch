# Architecture — Curated File Tree & Routing Model

> **Agent navigation** — [Routes](#route-definition-model) · [Layers/shared contracts](#file-tree-guide) · [Frontend runtime/SEO](./frontend-runtime-and-seo.md) · [Pages endpoints](./frontend-runtime-and-seo.md#pages-function-endpoints) · [CSS](#css-build-pipeline) · [Coverage](#coverage-subsystem) · [Worker conventions](#worker-coding-conventions) · [TypeScript targets](#typescript-target-constraints) · [ADR quick navigation](#architectural-decision-records) · [Lifecycle phases](#stablecoin-lifecycle-phases).

## API Endpoints

Curated architecture-significant routes. Start with the [Documentation Index](./README.md) for the full docs map, or go straight to the [API Reference](./api-reference.md) for the exhaustive HTTP contract.

## Route Definition Model

Static route metadata is declared once in the folderized `shared/lib/api-endpoints/` module surface (`@shared/lib/api-endpoints`). That shared descriptor list carries path, method, admin/cache/probe/status-action metadata, shared dynamic-admin path matching, plus the worker dependency-hydration hints needed for static routes. Worker route primitives now live in `worker/src/routes/shared.ts`, domain route arrays are split under `worker/src/routes/`, and `worker/src/routes/registry.ts` composes them into the dispatch map that `worker/src/router.ts` consumes for method validation and generic dispatch. Dependency hydration lives in `worker/src/routes/dependency-hydrators.ts` and stays exhaustive/keyed by `EndpointDependency`, so adding a new dependency without wiring hydration still fails at compile time instead of silently defaulting.

Cron trigger metadata follows the same single-source pattern. `shared/lib/cron-jobs.ts` remains the schedule authority, while `shared/lib/scheduled-runner-registry.ts` binds each expression to its symbolic runner and required public/heavy owner. The duplicate-free union of `worker/wrangler.toml` and `worker/wrangler.heavy.toml` stays in lockstep with shared metadata and dispatch.

The architecture doc no longer carries a hand-maintained endpoint inventory. Use the generated OpenAPI artifact (`public/openapi.json`), the generated quick-reference block in [API Reference](./api-reference.md), and the source route registries (`shared/lib/api-endpoints/` plus `worker/src/routes/`) for current route membership. The architecture contract is the routing model above, not the full route list.

## Telegram Subsystem Tables

Schema purposes and relationships are owned by [Telegram Architecture: D1 schema](./telegram-architecture.md#d1-schema); migration SQL is authoritative. Do not maintain a second table inventory here.

## Telegram Alert Cron Job

The shared schedule/runner registries own dispatch placement and budgets; see [Cron Scheduling](./worker-infrastructure.md#cron-scheduling). [Telegram Architecture](./telegram-architecture.md) owns the durable delivery flow.

## File Tree Guide

| Layer | Source owner | Boundary |
| --- | --- | --- |
| Frontend | `src/app/`, `src/components/`, `src/hooks/`, `src/lib/` | Static Next.js export ([ADR-51](#adr-51)); route contracts via [docs index](./README.md). |
| Shared | `shared/contracts/`, `shared/types/`, `shared/lib/`, `shared/data/stablecoins/` | Runtime-neutral schemas, metadata and computation. |
| Worker HTTP | `shared/lib/api-endpoints/`, `worker/src/routes/`, `worker/src/api/` | Descriptors own metadata; route arrays bind handlers ([API Reference](./api-reference.md)). |
| Worker cron | `shared/lib/cron-jobs.ts`, `shared/lib/scheduled-runner-registry.ts`, `worker/src/handlers/scheduled/`, `worker/src/cron/` | Registries own cadence/role/slot; [Worker Infrastructure](./worker-infrastructure.md#cron-scheduling) owns execution. |
| Worker lib | `worker/src/lib/` | Runtime-bound support; reusable cron stages belong in `worker/src/cron/shared/`. No value imports from `worker/src/cron/` ([lib→cron baseline](./process/boundary-waivers.md)). |
| Pages Functions | `functions/` | Same-origin proxies and Pages surfaces ([endpoint map](./frontend-runtime-and-seo.md#pages-function-endpoints)). |
| Artifacts/tools | `data/`, `public/`, `src/generated/`, `scripts/`, `worker/scripts/` | Build inputs, exports and tooling ([Scripts](./scripts.md)). |
| D1 migrations | `worker/migrations/` | Backward-compatible rollout ([ADR-6](#adr-6)); lineage in `worker/migrations/MANIFEST.md`. |

`shared/types/` owns wire schemas, vocabulary and validation; admission stays in `shared/lib/` (`pharos/shared-types-imports`). `@pharos/contracts` follows [ADR-2](#adr-2); origins follow [ADR-48](#adr-48). Domain owners: [shared boundaries](process/architecture-appendix.md#shared-implementation-boundaries).

## Frontend Runtime And SEO Surface
Moved to [Frontend Runtime And SEO](./frontend-runtime-and-seo.md): [chrome/loading](./frontend-runtime-and-seo.md#chrome-and-loading), [runtime host/env](./frontend-runtime-and-seo.md#runtime-host-and-env-rules), [metadata/crawl](./frontend-runtime-and-seo.md#metadata-and-crawl-ownership), [standalone PharosVille](./frontend-runtime-and-seo.md#standalone-pharosville) and [static feeds](./frontend-runtime-and-seo.md#static-feed-route-handlers).

### Pages Function endpoints (not Worker API)
Moved to [Pages Function Endpoints](./frontend-runtime-and-seo.md#pages-function-endpoints).

---

## CSS Build Pipeline

`postcss.config.mjs` uses Tailwind v4's `@tailwindcss/postcss`; `src/app/globals.css` owns tokens, `@theme` and source exclusions. Classes must be static strings, never dynamically constructed. Exclude prose/fixtures/tests, not runtime class maps. `src/lib/utils.ts` owns `cn()`/`tailwind-merge` composition.

---

## Coverage Subsystem

`src/lib/coverage-feature-modules.ts` binds each feature's resolver, breakdown formatter, status kinds and legend; `src/lib/coverage.ts` composes rows/summaries without re-exporting feature internals. `COVERAGE_FEATURES` and the legend derive from those modules, and the coverage legend invariant requires every resolver kind to have a legend entry. Column semantics and inputs are owned by [Source Of Truth Per Column](./coverage-page.md#source-of-truth-per-column).

---

## Worker Coding Conventions

### Loose-equality null guard (`!= null`)

The worker codebase deliberately uses `!= null` (loose equality) as the standard null/undefined guard for D1 query results. D1 can return either `null` or `undefined` for absent column values depending on the query path and column type, and `value != null` catches both in a single check. This is intentional -- do not "fix" these to `!== null` or `!== undefined`.

### Worker import boundary waiver

[ADR-2](#adr-2) owns the alias/direction boundary; [Active Waivers](process/boundary-waivers.md#active-waivers) owns the named exceptions. New cross-layer checks should extract runtime-neutral metadata rather than expand waivers. `scripts/lib/runtime-reachability-policies.mts` owns whole-bundle reachability policies, complementing direct-import lint.

---

## TypeScript Target Constraints

All configs target ES2022; `worker/tsconfig.json` pins `lib: ["ES2022"]` and typechecks every production `shared/lib/` and `shared/contracts/` file, rejecting DOM and ES2023+ APIs (`findLast`, `toSorted`). Shared code stays runtime-neutral (no DOM, Node-only or Cloudflare-only APIs). See [ADR-1](#adr-1).

## Architectural Decision Records

Load-bearing decisions and _why_ they exist. The root `CLAUDE.md` / `AGENTS.md` rules are a selective entry summary, not the complete constraint set: the ADR is the constraint, and its `Enforcement:` segment names the checks. Absence of a check does not make a constraint optional.

Records are a living charter, amended in place; git preserves history. Thresholds, rosters, calendars, telemetry, rollout steps and acceptance evidence live in owning docs; [per-ADR applications](process/architecture-appendix.md) live in the appendix. Format, lifecycle and tombstone rules: [Architectural decisions](process/agent-artifacts.md#architectural-decisions). ADR-11–18 never existed; IDs are never reused. ADR-28 to ADR-35 state the eight data-integrity rules adopted on 2026-09-22.

Read an individual decision rather than the entire record collection: [ADR-1](#adr-1) · [ADR-2](#adr-2) · [ADR-3](#adr-3) · [ADR-4](#adr-4) · [ADR-5](#adr-5) · [ADR-6](#adr-6) · [ADR-7](#adr-7) · [ADR-8](#adr-8) · [ADR-9](#adr-9) · [ADR-10](#adr-10) · [ADR-19](#adr-19) · [ADR-20](#adr-20) · [ADR-21](#adr-21) · [ADR-22](#adr-22) · [ADR-23](#adr-23) · [ADR-24](#adr-24) · [ADR-25](#adr-25) · [ADR-26](#adr-26) · [ADR-27](#adr-27) · [ADR-28](#adr-28) · [ADR-29](#adr-29) · [ADR-30](#adr-30) · [ADR-31](#adr-31) · [ADR-32](#adr-32) · [ADR-33](#adr-33) · [ADR-34](#adr-34) · [ADR-35](#adr-35) · [ADR-36](#adr-36) · [ADR-37](#adr-37) · [ADR-38](#adr-38) · [ADR-39](#adr-39) · [ADR-40](#adr-40) · [ADR-41](#adr-41) · [ADR-42](#adr-42) · [ADR-43](#adr-43) · [ADR-44](#adr-44) · [ADR-45](#adr-45) · [ADR-46](#adr-46) · [ADR-47](#adr-47) · [ADR-48](#adr-48) · [ADR-49](#adr-49) · [ADR-50](#adr-50) · [ADR-51](#adr-51).

### Active Records

#### ADR-1

**Enforcement:** `npm run typecheck`, `npm run typecheck:worker`, `worker/tsconfig.json`

- **ADR-1 — Separate frontend and Worker compilation roots; shared code stays runtime-neutral.** Ambient-type clashes between Cloudflare/Node globals and the frontend DOM library motivated separate configs; that is historical motivation, not a tested claim about a combined build. The root `tsconfig.json` excludes `worker/`; the Worker config compiles Worker `src` and `scripts` plus every production `shared/lib/` and `shared/contracts/` file under the [TypeScript Target Constraints](#typescript-target-constraints). Compiler roots, transitive build-time imports (scripts, generators) and runtime neutrality are distinct: reaching a shared file from one root never licenses runtime-specific APIs, and shared runtime logic belongs in runtime-neutral `shared/lib/`.

#### ADR-2

**Enforcement:** `pharos/require-shared-alias`, `pharos/worker-import-boundaries`, `pharos/frontend-dynamic-import-boundaries`, `pharos/shared-types-imports`, `pharos/contracts-imports`, `npm run check:architecture-boundaries`, `npm run check:runtime-reachability`, `scripts/lib/runtime-reachability-policies.mts`

- **ADR-2 — Shared import boundary.** Frontend, Worker and Pages Functions import unpackaged shared runtime/types through `@shared/*`, never relative cross-boundary paths; `shared/lib/` internals keep relative imports. Worker/frontend direction bans stay separate, reviewed build-time/offline exceptions are listed in [boundary waivers](process/boundary-waivers.md#active-waivers), and the runtime-reachability policy class owns whole-bundle reachability beyond direct-import lint. `@pharos/contracts` is frozen at its three wire-kernel subpaths (`api-meta`, `api-keys`, `request-source`), consumed only through exact exports whose implementations import package-local modules and Zod; the digest Safety Map candidate was declined in favour of `shared/types/`. Every other cross-runtime wire shape lives in `shared/types/`, and growing the package requires amending this record.

#### ADR-3

**Enforcement:** `npm run check:editorial-content`, `npm run check:generated-artifacts`, `shared/lib/methodology-versions/base.ts`

- **ADR-3 — Methodology versions are numeric decimals, not semver.** At most two decimal digits, compared numerically and strictly increasing: after `v9.46` use `v9.47` or `v10.0`, never `v9.461`; after `v5.9`, never `5.10`. [Applications](process/architecture-appendix.md#adr-3-applications).

  **Four-target methodology change checklist:**
  1. The owning runtime version source in `shared/lib/methodology-versions/constants.ts` (Safety: its `current-version.json`).
  2. The structured history entry under `shared/data/methodology-changelogs/`.
  3. The owning methodology document.
  4. The public `/methodology` section when its explanation changes.

  Tooling enforces the grammar, strict growth, targets 1–2 and target 3's label blocks; target 3's narrative and target 4 are review-owned.

#### ADR-4

**Status:** Partially superseded · **Relations:** superseded by [ADR-38](#adr-38) (cron unity); paired with [ADR-29](#adr-29) (untrusted JSON admission) · **Enforcement:** `npm run check:cron-connections`, `npm run check:fetch-body-timeouts`, `npm run check:provider-resilience`, `eslint.config.mjs` (reserve-adapter concurrency and `workerRedirectError` bans)

- **ADR-4 — Bounded outbound transport.** Cloudflare caps each invocation at six outbound requests awaiting headers; Pharos budgets the whole trigger at six and requires body cleanup between phases. `check:cron-connections` enforces a static declared-pressure model, not runtime admission control ([connection-budget contract](./worker-and-api-limits.md#connection-budget-operating-assumption)). Worker and Pages Functions outbound transport helpers compose one deadline through full response-body consumption, apply bounded streaming byte caps (defaults owned by the transport helpers; overridable in Worker fetches, fixed 24 MiB in Pages proxies), enforce `redirect: "manual"` on audited `workerd` fetch paths (`workerRedirectError`) and enroll runtime providers in `PROVIDER_RESILIENCE_REGISTRY` (`scripts/lib/provider-resilience-registry.mjs`). Untrusted JSON is admitted under [ADR-29](#adr-29). [ADR-38](#adr-38) owns the two-script topology.

#### ADR-6

**Enforcement:** `npm run check:migrations`, `npm run check:remote-d1-baseline-ledger`, `npm run check:sql-safety`, `shared/lib/retention-policy.ts`

- **ADR-6 — Backward-compatible D1 rollout, retention and query safety.** Every migration is backward-compatible and applied before the new code activates, for Worker and Pages-only deployments alike ([deployment](./deployment-process.md)); destructive cleanup is a separate reviewed rollout. `worker/migrations/0000_baseline.sql` is a fresh-database schema: before applying the squashed tree to an existing database, verify the exact baseline filename is in its migration ledger, otherwise stop for a separately reviewed adoption plan; `worker/migrations/MANIFEST.md` owns the squash range and lineage. `shared/lib/retention-policy.ts` is the single retention authority, D1 overload retries go through `runWithOverloadRetry`, and the SQL/D1 static guards reject new unsafe query shapes against scoped reviewed baselines. Write fencing follows [ADR-50](#adr-50).

#### ADR-7

**Enforcement:** `npm run check:cron-sync`, `npm run check:cron-connections`, `npm run check:generated-artifacts`, `worker/src/routes/dependency-hydrators.ts`, `scripts/lib/automation-registry.mjs`

- **ADR-7 — Single-source route, cron and derived-artifact metadata.** Shared endpoint descriptors in `shared/lib/api-endpoints/` own static route metadata; `/api/` path literals are linted, `frontend-routes` boundaries are checked and `EndpointDependency` hydrators are exhaustive. Dispatch exceptions outside the static map are the root redirect, `robots.txt`, the retired `/api/report-cards` 410, the `EDGE_CACHE_NAMESPACE` 404 guard and the heavy private fetch. Cron schedules live in `shared/lib/cron-jobs.ts`, bound to runner keys by `shared/lib/scheduled-runner-registry.ts`; `check:cron-sync` compares the exact Wrangler arrays and `check:cron-connections` reruns `evaluateCronScheduleSync` in PR CI. `GENERATED_ARTIFACT_REGISTRY` is the single-authority DAG for derived artifacts; `check:generated-artifacts` rejects stale outputs. See [Route Definition Model](#route-definition-model).

#### ADR-8

**Enforcement:** `pharos/no-zero-coercing-supply-helpers`, `npm run check:stablecoin-data`, `shared/lib/__tests__/supply.test.ts`, `worker/src/cron/sync-stablecoins/__tests__/chain-dropout-guard.test.ts`

- **ADR-8 — DefiLlama list supply keeps its USD basis; supplemental authority is explicit.**
  **(a) USD basis and supplemental authority.** List-endpoint `circulating` values are already USD: never multiply them by price or apply arbitrary manual/on-chain/CMC/DEX overrides. Every supplemental path is named, reviewed, fail-closed and double-count safe. Publication, scoring, filtering and history/delta boundaries use `getCirculatingRawOrNull()` and historical `*OrNull` helpers from `shared/lib/supply.ts`; `admitSupplyBuckets()` distinguishes explicit observed zero from unavailable or invalid buckets. Reviewed `REVIEWED_ONCHAIN_SUPPLY_PLANS[].preferMcap` native-stock preferences, zero-list history repair (the latest validly dated chart point, so an explicit zero cannot resurrect an older positive total) and the independently reviewed curated on-chain fallback are the clause-(a) paths; producer-owned history packets bypass generic D1 hydration ([supply admission](./supply-snapshot.md#supply-admission-and-nullable-helpers), [native-stock preferences](./supply-snapshot.md#reviewed-native-stock-preferences-and-partition-dispositions)).

  **(b) CoinGecko aggregate admission (DEC-01).** Bounded aggregate gap-fill for a tracked missing-chain gap under a reviewed ratio bound, hysteresis, conserving source buckets and per-asset provenance; non-conserving historical buckets are withheld with named reasons, and later hydration never refills them. Owner: [CoinGecko aggregate gap-fill limits](./supply-snapshot.md#coingecko-aggregate-gap-fill-limits-dec-01).

  **(c) Chain-dropout repair and quarantine.** A collapsed or omitted chain observation is guarded against its vetted baseline and repaired only by reviewed issuer-native reads or DefiLlama daily charts with truthful clocks; an immaterial unrepaired deficit marks the chain unavailable without setting `partialCoverage`, while a material unrepaired deficit publishes the observed remainder with `partialCoverage: true` when eligible at most 5% or quarantines with bounded carry; elapsed time never accepts a collapse. Owner: [Chain dropout guard](./supply-snapshot.md#chain-dropout-guard).

  **(d) Share-apportioned CoinGecko partitions (2026-10-25).** A chain split attaches to an admitted CoinGecko-detail cap without changing its total, source, clock or history; it is a CoinGecko-detail partition, not a DefiLlama list override, and out-of-band or unvalued legs fail closed. Owner: [Supply Pipeline](./supply-snapshot.md#supply-pipeline); divergences are operator diagnostics under [ADR-42](#adr-42).

#### ADR-10

**Relations:** consolidates [ADR-20](#adr-20), [ADR-21](#adr-21), [ADR-22](#adr-22), [ADR-23](#adr-23), [ADR-25](#adr-25) (CPU-class placement and staggering) · **Enforcement:** `npm run check:cron-sync`, `npm run check:cron-connections`, `shared/lib/__tests__/cron-jobs.test.ts`

- **ADR-10 — Cron growth is topology-reviewed against a three-unit ceiling model.** `CRON_GROWTH_HEADROOM_POLICY` in `shared/lib/cron-jobs.ts` caps the duplicate-free physical-expression union across both Wrangler configs, deduplicated fetch-capable job identities and headroom-full (`5/6`) slot plans; read current ceilings there. Growth adding logical work, fetch surface or connection pressure requires a measured capacity review and a dated entry in the [growth gate](process/cron-trigger-policy.md#current-growth-gate); a new ADR is required only when changing the ceiling model, execution substrate or Worker role authority. Alias/accounting-only changes get a dated note on the constant (P2-09, `80aa18d0b`). Logical cadence, slot identity and freshness stay separate from physical expressions: heavy sub-hourly lanes use hourly physical aliases declared by `cpuPlacement`, staggering keeps logical clocks and measured-execution-before-DEX ordering, and separate invocations prevent run-scoped heap overlap without guaranteeing isolate separation. Bounded capacity bumps reuse the cron runner; Queues/Workflows require [ADR-26](#adr-26) parity proof. [Incident evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md).

#### ADR-19

**Relations:** supersedes [ADR-5](#adr-5) · **Enforcement:** `eslint.config.mjs` (documentation-class scoring ban), `npm run check:generated-artifacts -- --only=safety-score-v9-evaluation-build`, `npm run test:v9-resource`

- **ADR-19 — Domain-composed Safety Score.** Safety Score V9 owns asset-risk judgment, composed from domain producers rather than competing with them. **(i) One engine per sub-dimension:** other surfaces present views, not competing formulas. **(ii) Anti-double-counting:** a signal enters composition once at its owning layer. **(iii) Downstream consumers re-bin, never re-derive, published judgments:** DDR uses published posture with the curated `authorityPosture` fallback whenever derived posture is absent (a deliberate posture-versus-band asymmetry); Yield uses the same shared resolver for its distinct opportunity judgment; [ADR-36](#adr-36) replay is same-engine validation. Policy constants are bound by the policy digest and reviewed evaluator code coefficients by evaluation-build identity (manifest-pinned input changes regenerate the build manifest in the same commit); offline `contagion.ts` replay binds to the git commit matching that build digest. See [report cards](./report-cards.md) and [mint authority](./mint-authority-scoring.md#historical-purpose).

#### ADR-26

**Status:** Parity gate active · **Relations:** consolidates [ADR-21](#adr-21) (one-shot publication replay safety); paired with [ADR-50](#adr-50); preserves [ADR-35](#adr-35), [ADR-36](#adr-36) · **Enforcement:** `npm run check:worker-config`, `npm run check:cron-connections`, `npm run check:migrations`, `npm run check:cloudflare-account-state`, `npm run test:v9-resource`, `shared/lib/v9-continuation-budget.ts` · **Evidence:** `b386ebfb0`, `29071d480`, [V9 Queue receipts](./deployment-process.md#safety-score-v9-queue-provisioning)

- **ADR-26 — Workflows and Queues are transport substrates behind a parity gate.** A deterministic Workflow instance ID deduplicates only within one Workflow: it neither claims `cron_slot_executions`, takes over leases nor makes restart exactly-once. Slot fences, leases, generation identity and terminal `cron_runs` stay authoritative until an admitted protocol proves an equivalent; a one-shot writer never treats a terminated publication as replay-safe queued work. The V9 Workflow pilot is terminally retired ([sunset record](process/worker-infrastructure-appendix.md#safety-score-v9-workflow-shadow-pilot)); new proposals answer the [six parity questions](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-26-workflows-measurements.md#parity-answers-and-lane-decisions) with current evidence.

  Three Queue authority models are admitted. **Reserve continuation:** public-Worker wakeup hints for the existing reserve suffix and sealed cohort tail. **Missed-slot catch-up:** `WORKER_SLOT_CATCH_UP_MODE` one-shot replays for opt-in public lanes under their original slot fences, public-only with head-of-line isolation ([catch-up](./worker-infrastructure.md#missed-slot-catch-up)). **Safety Score V9 continuations:** heavy-only dependency-chunked evaluation, one atomic commit and decoupled materialization, with the R2 archive-tail handoff reserved in its declared non-cron connection budget. In every model a consumer rereads durable D1 state under the shared lease and ledger before work, delivery IDs and DLQ rows never grant execution, no synthetic cron slot or new cadence is created, and semantic failure falls back to unchanged cron recovery. Parameters, provisioning, rollback and acceptance: [reserve contract](process/live-reserves-appendix.md#queue-continuation-contract), [V9 continuations](./worker-infrastructure.md#safety-score-v9-queue-continuations-adr-26), [provisioning](./deployment-process.md#reserve-queue-provisioning).

#### ADR-27

**Relations:** consolidates [ADR-24](#adr-24) (ambiguous external-effect claims); paired with [ADR-50](#adr-50) · **Enforcement:** `worker/src/routes/__tests__/admin-route-boundary-contract.test.ts`, `worker/src/lib/__tests__/idempotency.test.ts`

- **ADR-27 — A started external effect or keyed mutation with an unconfirmed outcome is at-most-once.** A proven pre-effect failure may release and retry; an expired started attempt becomes a terminal `execution_unknown` or `unknown` tombstone, never a fresh reservation because time passed, and abandonment may mean a missed effect rather than latency. The persistence ledgers are `worker/src/lib/idempotency.ts` (keyed admin mutations, 20-minute unstarted takeover, 24-hour started-attempt expiry to `execution_unknown`, `503` replays), `worker/src/lib/twitter-digest-ledger.ts`, `worker/src/telegram/outbox/digest-outbox.ts`, `worker/src/telegram/delivery/job-sweep.ts` and `worker/src/lib/scheduled-slot-reconciliation.ts`; `worker/src/lib/cron-outcomes.ts` projects their outcomes. There is no generic reopening capability: a reconciler needs an action-specific proof that the effect never committed, and the audit boundary treats an unconfirmed 5xx as `unknown`.

#### ADR-28

**Enforcement:** `pharos/no-zero-coercing-supply-helpers`, `pharos/no-fail-open-reads` · **Evidence:** `27e224a93`

- **ADR-28 — R1: unavailable is not zero.** Missing, unreadable or unvalidated observations stay typed unavailable (null, nullable or omitted per wire contract); no boundary invents optimistic defaults. Views may show placeholders; published numbers, counts, ratios and scores may not. [Applications](process/architecture-appendix.md#adr-28-applications).

#### ADR-29

**Relations:** narrowed by [ADR-42](#adr-42); paired with [ADR-50](#adr-50) · **Enforcement:** `pharos/no-fail-open-reads`, `npm run check:fetch-body-timeouts` · **Evidence:** `27e224a93`

- **ADR-29 — R2: a failed read never becomes a positive claim.** Failed required evidence cannot imply healthy, in-sync, open or covered; a successful empty result is distinct. Only admitted absence bootstraps; malformed or unreadable state is unavailable with a machine reason. Pinned reads never fall back to latest, and untrusted JSON is schema-admitted, never cast. [Applications](process/architecture-appendix.md#adr-29-applications).

#### ADR-30

**Enforcement:** `npm run check:cron-sync`, `worker/src/lib/api-freshness.ts` · **Evidence:** `27e224a93`

- **ADR-30 — R3: a published freshness verdict names its budget and its generation.** Publish the effective threshold with the served generation, never a sibling, last-clean or publication clock; time-driven verdicts derive on read from original clocks. [Applications](process/architecture-appendix.md#adr-30-applications).

#### ADR-31

**Enforcement:** `worker/src/lib/cron-result.ts`, `worker/src/lib/__tests__/cron-logger.test.ts` · **Evidence:** `27e224a93`

- **ADR-31 — R4: non-`ok` implies a machine-readable reason; execution and input quality are separate.** `createCronResult` requires `metadata.reason`, persisted by `resolveCronDegradedReason`. Degraded means a required stage did not complete; completed work with input findings returns ok plus `metadata.quality`. [Applications](process/architecture-appendix.md#adr-31-applications).

#### ADR-32

**Enforcement:** `pharos/no-local-helper-copies`, `npm run check:cron-connections` · **Evidence:** `27e224a93`

- **ADR-32 — R5: one authority per cadence, threshold and vocabulary.** Import schedules from the [ADR-7](#adr-7) registries, availability bands from `STATUS_CACHE_RATIO_OVERRIDES` and labels from `shared/lib/classification.ts`. Registry-shaped maps derive from registries or carry registry-iterating tests; "keep in sync" comments are not guards. [Applications](process/architecture-appendix.md#adr-32-applications).

#### ADR-33

**Enforcement:** `npm run check:dex-census-provider-drift` · **Evidence:** `27e224a93`

- **ADR-33 — R6: provenance names what was read this run.** Route source, freshness kind, census scope and pagination completeness are run evidence, not feed labels. Local collection time is never upstream observation; sources keep original clocks through carry and composition. [Applications](process/architecture-appendix.md#adr-33-applications).

#### ADR-34

**Enforcement:** `src/lib/__tests__/data-health.test.ts`, `shared/lib/__tests__/safety-score-v9-backing.test.ts` · **Evidence:** `27e224a93`

- **ADR-34 — R7: never publish display-capped or clamped values as statistics.** Headlines use authoritative aggregates and disclose shown/total bounds. Inputs are validated before any clamp and reach quarantine unclamped; normalized values carry a marker. [Applications](process/architecture-appendix.md#adr-34-applications).

#### ADR-35

**Enforcement:** `worker/src/cron/sync-stablecoins/__tests__/chain-dropout-guard.test.ts` · **Evidence:** `27e224a93`

- **ADR-35 — R8: per-asset isolation inside an admitted publication.** Quarantine bad assets with named reasons and publish the rest only after the publication-wide floor passes; a failed floor retains the accepted generation. Dependents inherit unavailable results. [Applications](process/architecture-appendix.md#adr-35-applications).

#### ADR-36

**Enforcement:** `.github/workflows/dependency-scenarios-refresh.yml`, `src/app/dependency-map/dependency-scenario-view.test.tsx`, `shared/types/dependency-scenarios.ts`

- **ADR-36 — Offline, generation-bound dependency scenario artifacts.** `worker/scripts/compute-dependency-scenarios.ts` computes the bounded hypothetical cohort in GitHub Actions Node, never in Worker publication or request-time compute; canonical cards, journals and publication identity never consume these artifacts. Canonical publication atomically retains publication-bound replay inputs; offline compute must reproduce the accepted generation's baseline through the same compiler and earns a stamp binding source identities, methodology and exact payload hash, rechecked before publish. Storage is content-addressed in D1 behind a verified commit marker. The API returns validated artifacts with freshness, consumers hide numbers for `stale` or `unavailable` (display-side suppression, not redaction) and the uncached route uses `no-store`. Storage, chunk rollback floor and legacy deletion: [scenario artifact storage](./runbooks/dependency-network.md#scenario-artifact-storage-and-retention).

#### ADR-37

**Relations:** consolidates [ADR-24](#adr-24), [ADR-25](#adr-25) (narrow Worker bundle isolation) · **Enforcement:** `npm run check:worker-config`, `npm run check:worker-package`, `npm run check:runtime-reachability`, `worker/src/lib/__tests__/full-stablecoin-catalog.test.ts`

- **ADR-37 — Lossless Worker catalog transport and runtime catalog isolation.** Heavy packed catalog transport reproduces complete source records, canonical order, indexes and suspended-feed views without dropping evidence, nulls or score-bearing fields, decodes with bounded allocation, and permits a single content-addressed R2 object for the five lazy review fields on Heavy. Admission requires the exact deployment-pinned bytes and hashes before synchronous readers run. Decoder/artifact changes rotate evaluation-build identity while unchanged decoded content keeps the registry fingerprint. `stablecoin-api` runs on the narrow `coins.worker-runtime.generated.json` registry (banned from `#pharos-full-catalog` by `check:worker-package`), while `check:runtime-reachability` policies ban the full catalog on memory-constrained lanes (Telegram, mint/burn, blacklist, DEX discovery, daily housekeeping and depeg resolver) and additionally ban full V9 snapshot decoding on the Telegram and extended mint/burn entrypoints; the core's evidence-rich graph is not blanket-banned. Codec details: [packed catalog transport](process/worker-infrastructure-appendix.md#packed-catalog-transport-mechanics).

#### ADR-38

**Relations:** supersedes [ADR-4](#adr-4) (cron unity); paired with [ADR-50](#adr-50) · **Enforcement:** `npm run check:worker-config`, `npm run check:worker-package`, `npm run check:cron-connections`, `npm run check:runtime-reachability`, `scripts/ci/verify-worker-deployment.ts`

- **ADR-38 — Separate heavy scheduled Worker, shared fenced D1 authority.** `stablecoin-heavy` owns the heavy scheduled plans assigned in `shared/lib/scheduled-runner-registry.ts`; `stablecoin-api` retains HTTP, dynamic OG and the other plans, including reserve sync/recovery. Heavy has no public routing, workers.dev, preview URLs, CORS or rate-limit bindings. Both scripts share D1 and ownership fences, never competing publication authority; offsets alone create no isolate boundary. Wrong-owner deliveries log `scheduled-worker-not-owner` before dynamic runner imports, fences and D1 work; an unknown expression logs `scheduled-trigger-unknown` and claims no slot. Each role needs its own activation proof; public activation never stands in for heavy, and V9 admission joins the current stablecoins publication ledger, not cross-script UUID equality. One private executor may run a public-owned lane's fetch under the public driver's fences ([project-tape canary](./worker-infrastructure.md#project-tape-placed-fetch-canary)). Activation and rollback: [deployment](./deployment-process.md#first-heavy-deployment-prerequisites-adr-38).

#### ADR-42

**Relations:** narrows [ADR-29](#adr-29) (public status-colour projection) · **Enforcement:** `npm run check:architecture-boundaries`, `npm run check:homepage-health-copy`, `src/lib/__tests__/data-health.test.ts`, `shared/lib/__tests__/public-status-components.test.ts`

- **ADR-42 — Readers see material data problems only; operators get the rest.** A public surface warns only when data is past its stale band (`FRESHNESS_RATIOS.DEGRADED` or the producer's `degradedBudgetSec`), missing with nothing retained, or curated as quarantined/delisted; `isPublicWarning` in `src/lib/data-health.ts` is the single visibility authority. Degraded findings (source/quality advisories, failed refreshes over retained data, mild lateness) reach the operator Telegram through the sentinel watchdogs and stay on /status. Approved exception ([#1640](https://github.com/TokenBrice/pharos-watch/pull/1640)): reserve post-sync findings stay on /status and cron-sentinel run metadata and send no Telegram.
- On public projection component state, input quality is a notice and only age, coverage breadth or missing, malformed or future-dated evidence colours a component. A failed read never colours or clears an established status: the component keeps its last confirmed state with a `held` marker when one exists (first publication has no prior colour to hold, and readable evidence can still prove worsening during a hold), while `HealthResponse.status` and `/api/public-status-history` keep their own contracts. R2 binds at the value, and R3/R4 evidence stays in payloads and /status. Rules: [public status projection](./status-dashboard.md#public-status-projection); seeds: [detail page](./stablecoin-detail-page.md).

#### ADR-45

**Relations:** applies [ADR-30](#adr-30), [ADR-33](#adr-33) · **Enforcement:** `shared/lib/__tests__/reference-admission.test.ts`

- **ADR-45 — One reference-session authority and one current-deviation verdict.** `shared/lib/reference-market-hours.ts` owns market-reference sessions. A reviewed source closure only suppresses operator escalation. Consumers use `evaluateReferenceAdmission`: non-admitted verdicts project null, an admitted zero is a measurement, and quantity stays separate from USD. [Applications](process/architecture-appendix.md#adr-45-applications).

#### ADR-48

**Enforcement:** `npm run check:env-contract`, `npm run check:worker-config`, `npm run check:cloudflare-account-state`, `npm run test:smoke-transport`, `npm run test:smoke-ops`, `functions/__tests__/site-data-proxy.test.ts`, `functions/__tests__/ops-admin-proxy.test.ts`

- **ADR-48 — Multi-origin trust, same-origin proxy auth and credential isolation.** Public site, partner API, internal site-data API, operator UI, operator API and Pages origins come from one host registry (`shared/lib/runtime-origins.json`) and one cross-runtime binding registry (`shared/lib/env-contract/registry.ts`). Pages Functions are the sole fail-closed same-origin proxy: the site-data and operator APIs are never direct browser origins, the build-input path and authorized preview gate stay isolated, and canonical non-operator hosts return `404` for `/admin/*`, `/admin-api/*` and `/api/admin/*` (`pages.dev` alias requests canonicalize via `301` first). Site-proxy credentials (proxy secret plus signed or Turnstile browser session) and partner `X-API-Key` credentials never cross lanes. Operator actions require a verified Cloudflare Access JWT bound to the operator API host, strip spoofed identity headers and refuse mutations from read-only service tokens. Partner plans fail closed when absent. Owners: [operator origins](./operator-origin-access.md), [security governance](./security-governance.md), [Worker infrastructure](./worker-infrastructure.md).

#### ADR-49

**Enforcement:** `npm run check:stablecoin-data`, `npm run check:frozen-invariants`, `npm run check:new-asset-evidence-packet`, `shared/lib/stablecoins/__tests__/registry.test.ts`

- **ADR-49 — Five-phase stablecoin lifecycle write and read authority.** Every `TRACKED_STABLECOINS` entry carries one phase: `active`, `pre-launch`, `quarantined`, `delisted` or `frozen`. Only `active` authorizes ordinary Worker collection, live cache publication, alerts and Safety Score recomputation; `READABLE_STABLECOINS` membership authorizes sitemap, search, redirects and preserved historical readback only, never writes, and quarantined reserve-only recovery needs an explicit expiring bootstrap. Core monetary aggregates and public grades additionally require qualifying listing-class admission, preserving dated historical cutovers. Phase transitions are catalog policy, not scoring changes. Frozen entries stay disjoint from `dead-stablecoins.json` and from independent active Worker/frontend registries (`MINT_BURN_CONFIG_SPECS`, `CONTRACT_CONFIGS`, `STATIC_COMPARE_PAIRS`). Owners: [listing policy](./listing-policy.md#lifecycle-policy), [stablecoin data](./stablecoin-data.md#source-files), [freezing](./freezing-stablecoins.md#procedure).

#### ADR-50

**Relations:** paired with [ADR-26](#adr-26), [ADR-27](#adr-27), [ADR-29](#adr-29), [ADR-38](#adr-38) · **Enforcement:** `worker/migrations/0000_baseline.sql`, `shared/test-utils/latest-schema-sqlite.ts`, `src/lib/__tests__/request.test.ts`

- **ADR-50 — Fenced state transitions, atomic generation publication and current-attempt ownership.** Only the current authorized writer or interactive attempt may commit persisted state or replace displayed state. Stateful read→decide→write lifecycles across D1 producers, scheduled slots and queues fence writes inside the write boundary: SQLite CAS predicates proven by `meta.changes === 1`, atomic D1 batches (`executeAtomicBatch`) carrying an explicit generation or owner fence, monotonic `MAX()`, D1 state-transition triggers, or workflow `concurrency` with `cancel-in-progress: false`. Concurrent writers and overlapping deliveries resolve as typed `stale`/`superseded` losers (or converge via monotonic `MAX()` merges preserving the larger value) without partial commits or silent overwrites. Persisted lifecycle types derive from one runtime `as const` tuple. Interactive request lanes enforce current-attempt ownership through `RequestSequence` (`src/lib/request.ts`), turning late successes and rejections into `superseded`. Exemplars and test patterns: [lifecycle applications](process/architecture-appendix.md#adr-50-applications).

#### ADR-51

**Enforcement:** `npm run seo:check`, `npm run check:site-csp-sync`, `npm run check:build-size`, `functions/__tests__/middleware.test.ts`, `next.config.ts`

- **ADR-51 — Static export, single-splat edge middleware and display-only build seeds.** The web application is a deterministic static Next.js export (`output: "export"`, `trailingSlash: true`, content-hashed fail-closed `nextBuildId`, no route `loading.tsx` or page-wide Suspense) within the static-export capacity budget of `scripts/maintenance/report-build-size.mjs`, fronted by one single-splat Pages Functions middleware (`public/_routes.json`). The middleware injects per-request CSP nonces matching the static fallback in `public/_headers` (`shared/lib/site-csp.ts`) and negotiates build-emitted Markdown twins with `Vary: Accept` and CDN `no-store`; static `_redirects` precede dynamic rules. Dataset-projected display seeds (`_meta.displayProjection`) are display-only props outside TanStack Query caches, `localStorage` and IndexedDB, replaced in place by admitted live reads; evergreen `beforeClient`/`afterClient` registry slots persist beside live islands. Owners: [frontend runtime](./frontend-runtime-and-seo.md), [OG images](./og-images.md), [security governance](./security-governance.md).

### Tombstones

#### ADR-5

**Status:** Superseded · **Relations:** superseded by [ADR-19](#adr-19)

- **ADR-5 — Historical penalty-only score blends.** Superseded by [ADR-19](#adr-19); not an active V9 path. Historical V8 rules: `shared/data/methodology-changelogs/safety-score/v8.json`. Exact historical recomputation requires historical source and retained inputs.

#### ADR-9

**Status:** Demoted to [status dashboard](./status-dashboard.md#per-cache-availability-overrides)

- **ADR-9 — Per-cache availability ratio overrides.** `STATUS_CACHE_RATIO_OVERRIDES` and its override propagation are owned by the [status dashboard](./status-dashboard.md#per-cache-availability-overrides); [ADR-30](#adr-30) keeps the budget-naming rule.

#### ADR-20

**Status:** Consolidated into [ADR-10](#adr-10) · **Relations:** consolidated into [ADR-10](#adr-10); falsified by [ADR-24](#adr-24) (Telegram deferral premise)

- **ADR-20 — Cron CPU-class rebalance.** Hourly physical-alias placement and trigger-ceiling governance live in [ADR-10](#adr-10) and `shared/lib/cron-jobs.ts`. Incident evidence: [ADR-20 evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-20).

#### ADR-21

**Status:** Consolidated into [ADR-10](#adr-10) and [ADR-26](#adr-26) · **Relations:** consolidated into [ADR-10](#adr-10), [ADR-26](#adr-26); falsified by [ADR-24](#adr-24) (Telegram deferral premise)

- **ADR-21 — V9 publication CPU-class rebalance.** Placement lives in [ADR-10](#adr-10); one-shot publication replay safety lives in [ADR-26](#adr-26). Incident evidence: [ADR-21 evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-21).

#### ADR-22

**Status:** Consolidated into [ADR-10](#adr-10) · **Relations:** consolidated into [ADR-10](#adr-10)

- **ADR-22 — DDR heap separation and mint/burn CPU class.** Run-scoped heap separation and critical mint/burn placement live in [ADR-10](#adr-10) and `shared/lib/cron-jobs.ts`. Incident evidence: [ADR-22 evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-22).

#### ADR-23

**Status:** Consolidated into [ADR-10](#adr-10) · **Relations:** consolidated into [ADR-10](#adr-10)

- **ADR-23 — Extended mint/burn CPU class.** Hourly physical placement lives in [ADR-10](#adr-10) and `shared/lib/cron-jobs.ts`. Incident evidence: [ADR-23 evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-23).

#### ADR-24

**Status:** Consolidated into [ADR-27](#adr-27) and [ADR-37](#adr-37) · **Relations:** consolidated into [ADR-27](#adr-27), [ADR-37](#adr-37); falsifies [ADR-20](#adr-20), [ADR-21](#adr-21) (Telegram deferral premise)

- **ADR-24 — Narrow Telegram lane runtime.** Narrow-registry reachability lives in [ADR-37](#adr-37); terminal `unknown` for expired `sending` claims lives in [ADR-27](#adr-27). Incident evidence: [ADR-24 evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-24).

#### ADR-25

**Status:** Consolidated into [ADR-10](#adr-10) and [ADR-37](#adr-37) · **Relations:** consolidated into [ADR-10](#adr-10), [ADR-37](#adr-37)

- **ADR-25 — Staggered memory-heavy invocations.** Staggering, logical-clock preservation and measured-execution-before-DEX ordering live in [ADR-10](#adr-10); full-catalog isolation lives in [ADR-37](#adr-37). Evidence: [ADR-25 evidence](https://github.com/TokenBrice/pharos-watch/blob/55d54a8afdbb79b57a2b26c463056a1afd11f70d/docs/process/adr-20-25-cron-incident-evidence.md#adr-25).

#### ADR-39

**Status:** Demoted to [measured-execution capacity](process/worker-infrastructure-appendix.md#measured-execution-capacity-expansion) · **Evidence:** `b386ebfb0`

- **ADR-39 — Supplemental measured-execution capacity.** Owned by the [capacity contract](process/worker-infrastructure-appendix.md#measured-execution-capacity-expansion) and dated in the [growth gate](process/cron-trigger-policy.md#current-growth-gate).

#### ADR-40

**Status:** Demoted to [RPC boundaries](process/worker-infrastructure-appendix.md#initialization-and-rpc-boundaries)

- **ADR-40 — Dwellir capacity preference.** Owned by [RPC boundaries](process/worker-infrastructure-appendix.md#initialization-and-rpc-boundaries); pin semantics live in [ADR-29](#adr-29).

#### ADR-41

**Status:** Demoted to [native Hive order book](process/pricing-pipeline-appendix.md#native-hive-order-book) · **Evidence:** `614bed7d0`

- **ADR-41 — Serialized native Hive pricing.** Owned by the [Hive contract](process/pricing-pipeline-appendix.md#native-hive-order-book) and dated in the [growth gate](process/cron-trigger-policy.md#current-growth-gate).

#### ADR-43

**Status:** Demoted to [active price coverage health](process/pricing-pipeline-appendix.md#active-price-coverage-health) · **Evidence:** `c00b8630f`

- **ADR-43 — Reviewed source market hours.** The Mento calendar is owned by [price coverage health](process/pricing-pipeline-appendix.md#active-price-coverage-health); the escalation-only rule lives in [ADR-45](#adr-45).

#### ADR-44

**Status:** Demoted to [open-evidence counting](./coverage-page.md#open-evidence-counting) · **Evidence:** `0c39c8c6c`

- **ADR-44 — Open questions counted once at their root asset.** Counting is owned by [coverage](./coverage-page.md#open-evidence-counting); the carrier by the [report-cards appendix](process/report-cards-appendix.md#open-evidence-carrier).

#### ADR-46

**Status:** Demoted to [provider-specific normalization](process/pricing-pipeline-appendix.md#provider-specific-normalization) · **Evidence:** `85e769494`

- **ADR-46 — Kraken clocked top-of-book reads.** Owned by [provider normalization](process/pricing-pipeline-appendix.md#provider-specific-normalization) and dated in the [growth gate](process/cron-trigger-policy.md#current-growth-gate).

#### ADR-47

**Status:** Demoted to [Fluid and Monad capacity](process/dex-liquidity-appendix.md#fluid-availability-and-monad-curve-lite-capacity) · **Evidence:** `d04d72341`

- **ADR-47 — Fluid availability and Monad Curve Lite reads.** Owned by the [DEX capacity contract](process/dex-liquidity-appendix.md#fluid-availability-and-monad-curve-lite-capacity) and dated in the [growth gate](process/cron-trigger-policy.md#current-growth-gate).

---

## Stablecoin Lifecycle Phases

[ADR-49](#adr-49) owns lifecycle write and read authority for the five phases (`active`, `pre-launch`, `quarantined`, `delisted`, `frozen`).
Collection and phase policy: [Listing Policy](./listing-policy.md#lifecycle-policy); registry universes: [Stablecoin Data](./stablecoin-data.md#source-files); freeze transition: [procedure](./freezing-stablecoins.md#procedure).
Public treatment per phase (`/upcoming/`, static detail records, `/cemetery/`) is owned by those docs; readable/history membership never authorizes live collection.

## Funding page

The `/funding` route is a static page backed by the hand-maintained cost and donation records under `shared/data/funding/`; it has no cron, D1, or API surface. Use the project `funding-update` skill for the approval-gated research workflow and [Funding Page](./funding-page.md) for the data contract.
