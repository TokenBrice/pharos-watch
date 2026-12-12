# Architecture — ADR Applications Appendix

The [architectural decisions](../architecture.md#architectural-decision-records) remain the authority; this appendix indexes per-ADR domain applications and shared implementation boundaries and grants no exceptions to those decisions.

## ADR-3 applications

A policy-semantic change takes a numeric version even when it is provably score-neutral, because the policy semantic digest rotates and replay/publication identity must name it (the v10.37 documentation class is the precedent); score-neutrality is proven by capture gates, never assumed, and is not a reason to skip the version. A counting- or presentation-only change that leaves the policy digest, scored bytes and evidence fields unchanged takes no version and is recorded in structured history and the weekly changelog instead.

The `5.9`/`5.10` successor case is an explanatory example, not a recorded incident; the repaired ordering case was `6.09` versus `6.1` (`6b5964f5c`). `createMethodologyVersion` rejects changelog versions activated on or after 2026-09-07 with a third decimal digit; earlier entries remain valid history.

Checklist target 1 surfaces through `shared/lib/methodology-versions/registry.ts`; Safety's constant reads its domain-only `shared/lib/methodology-versions/current-version.json`. Skipping it ships a history entry for a version the runtime never adopts. New history shards or lanes are wired into the authored shared registry; regenerate downstream changelog exports, route-parity fixtures and generated documentation, and regenerate the evaluation-build manifest when manifest-pinned scoring inputs change. Release targets live in structured methodology history and owning docs. After `v5.9`, use `v5.91` or `v6.0`, never `5.10`. Further guard: `npm run check:doc-sync`.

## ADR-28 applications

- Reuse domain discriminants rather than inventing defaults: supply's `*OrNull`/`admitSupplyBuckets`, DEWS's tagged unavailable zero, digest `CollectorResult` and Telegram `unavailableFields`. Optimistic defaults (`?? 0`, `?? 1`, `?? false`, defaulted bands, `=== true`) never cross producer/store/view boundaries; views may show placeholders, published numbers may not.
- [DEX](../dex-liquidity.md#pool-quality-formula) preserves unavailable measured-balance and organic TVL weights across normalization, schemas, snapshots and views; ratios cannot supply aggregation weights, and observed zero remains distinct. [Status](../status-dashboard.md#overall-status) schema-admits coverage, retaining zero/false/nullable baselines; malformed telemetry is unavailable, never synthetic coverage.
- [Peg summary](../api-reference.md#get-apipeg-summary) preserves an empty live-deviation median as null, distinct from an observed parity median of zero; independent cohort and historical-event counts remain numeric.
- [Mint/burn](../mint-burn-flows.md#valuation-completeness) requires durable current-fingerprint scan proof per closed window before signed nets, direction, pressure or quiet-zero claims. Observed gross/count subtotals survive separately; missing proof is nullable with a machine reason across Pages, digest, DEWS, DDR and status.

## ADR-29 applications

- Cron-history failure exposes `healthy: null`/`telemetryUnknownReason`; public-health errors remain logged typed outcomes. Fan-outs settle independently, retain failures and fail closed.
- EVM optional probes tolerate only observed execution reverts, not transport/state/admission failure; admit byte/uint/Multicall semantics before endpoints ([RPC boundaries](worker-infrastructure-appendix.md#initialization-and-rpc-boundaries)).
- [DEX guards](../dex-liquidity.md#data-quality-filters) retain the accepted generation when required baseline reads fail; independently settled optional class/drift reads remain diagnostic. Nullable totals/classes and named failures survive metadata, status and rendering; successful empty bootstrap stays distinct. Deploy null-tolerant readers before nullable producers.
- [Tape](../tape-page.md#split-scan-determinism) carries usable warning baselines across corrupt observations; only valid producer-empty states clear them. Decoder reasons/bounded row evidence stay diagnostic.
- [Cron health](../status-dashboard.md#cron-health-model) keeps failed history summaries null with named reasons and independent lease/progress/slot outcomes. Admit progress clocks before establishing liveness or hiding terminal errors; retain rolling-deploy rules.
- Unavailable live peg deviations do not erase independently available historical analytics or imply that the historical event cohort is empty; the nullable median contract is owned by [API Reference](../api-reference.md#get-apipeg-summary).
- [Measured EVM proof admission](dex-liquidity-appendix.md#measured-evm-joining) distinguishes strict aggregate executed-member refusal from unavailable transport; the latter never proves CryptoSwap method absence.
- Lifecycle state: only admitted absence bootstraps; valid retained/legacy state survives; malformed, unreadable or newer-vocabulary state is unavailable with a machine-readable reason.

## ADR-30 applications

- Cache health uses `healthyMaxRatio`/`healthyMaxAge` under `STATUS_CACHE_RATIO_OVERRIDES` ([per-cache overrides](../status-dashboard.md#per-cache-availability-overrides)); input degradation is separate and unreadable streaks remain null.
- Yield's validated sentinel atomically binds `generationId`/`publishedAt` to every applied publication, including degraded input; legacy/table/cron evidence has null identity but may retain a valid fallback timestamp ([yield engineering contract](../yield-intelligence.md#engineering-contract)). Safety retains its own clock and 86,400-second budget.

## ADR-31 applications

- `createCronResult` requires `metadata.reason`, projected by `resolveCronDegradedReason` (`worker/src/lib/cron-logger.ts`) into `cron_runs.degraded_reason`. Legacy reasonless degraded/error results warn and persist `unspecified-<status>`; other non-ok statuses retain their literal. A degraded run needs separate evidence before any publication claim, and compile/schema failures name asset and field ([status](../status-dashboard.md)).

## ADR-32 applications

- Schedules and budgets come from the [ADR-7](../architecture.md#adr-7) registries (`shared/lib/cron-jobs.ts`), labels and colors from `shared/lib/classification.ts`; consumers import the owning schema or vocabulary rather than copying it. Further guards: `npm run check:cron-sync`, `npm run check:architecture-boundaries`, `shared/lib/__tests__/cron-jobs.test.ts`.
- Reserve sync status uses `ReserveSyncStatusSchema` and its derived type from `shared/types/live-reserves.ts` directly across wire schemas, Worker storage/views and the Node coverage audit; scheduler vocabulary remains a separate semantic authority.
- Status reliability consumers import `StatusHealthValue` directly from `shared/types/status/core.ts`; pending-depeg evidence imports `ConfirmationTimestampStatus` from its classifier owner, `worker/src/cron/pending-depeg-confirmation.ts`, rather than copying either vocabulary.
- Safety producer overlays and compiled facts reuse dependency input fields, role consistency, bridge-supply rows and peg reference vocabulary from shared fact schemas; compiled evidence/path/envelope admission remains separate.
- Domain contracts: [addition checklist](adding-a-stablecoin.md), [cron health](../status-dashboard.md#cron-health-model), [reserve review](live-reserves-appendix.md), [DDR polling](../depeg-resolver.md#data-plumbing), [redemption polling](../redemption-backstops.md#frontend-consumers), [URL grades](../screener-page.md#url-contract). [DEWS attention](../depeg-page.md#metric-ownership) compares `THREAT_BAND_ORDER.ALERT`, never copied scores, while retaining active/pending incidents.
- Safety publication validators project peg adversity floors and research-age budgets from the policy JSON, not duplicated literals or another policy parse. Public responsibility summaries sort the canonical enum while fact tuple indices preserve its append-only order.

## ADR-33 applications

- Further guard: `shared/lib/__tests__/supply-provenance.test.ts`.
- [Measured DEX history](dex-liquidity-appendix.md#curve-capture-and-measured-profiles) ages each constituent's original source quote at the consumer assessment clock; complete-cycle publication clocks cannot renew success/maturity evidence.
- [Inherited pricing](../pricing-pipeline.md#timestamp-semantics) retains the admitted parent's source clock; a fresh selection/write clock cannot rescue stale composite provenance, including supply NAV valuation.
- [Measured target valuation](dex-liquidity-appendix.md#measured-evm-joining) reassesses per-peg FX fallback at target capture using original source clocks and cadence; diagnostic stale references never certify score-bearing USD capacity.
- [Safety dependency evidence](report-cards-appendix.md#dependency-coverage) ages each live-derived graph from its asset's reserve fetch under the existing producer budget, not the cohort's newest fetch. Expired graphs retain edges with scoped stale producer proof rather than newly current evidence or an asset-wide build exception.
- Redemption requires typed `routeObserved: true` before claiming an onchain/protocol-api source. A capped or failed scan is incomplete; only an exhaustive census can veto independent staged pools ([DEX census](../dex-liquidity.md)). [GLDT evidence](live-reserves-appendix.md#additional-adapter-evidence-boundaries) keeps unverified signatures diagnostic, and [ADR-8(c)](../architecture.md#adr-8) distinguishes native `local-read` from chart `upstream` supply clocks.
- Historical Tape methodology metadata names the persisted source version when available, otherwise its source-time registry epoch, not today's projector constant. Metadata repair preserves archive identity and never recomputes historical scores. [Tape pipeline](../tape-page.md#backing-pipeline) owns bounded correction.
- Reviewed evidence compares normalized observation and review clocks in every supported representation before hashing or binding; observation must not postdate review. Comparison does not rewrite original date strings or numeric clocks in the hashed envelope.
- [Measured profiles](dex-liquidity-appendix.md#curve-capture-and-measured-profiles) retain a mandatory canonical source hash alongside chain/number, with exact-hash reads and independent public provenance admission; old number-only evidence is not renewed.
- [FX source dates](worker-infrastructure-appendix.md#fx-and-metals-references) identify real observed calendar days, not future dates normalized to a local fetch time. Source-success TTL metadata belongs to the same admitted generation and never substitutes for an observation clock.
- Live reserve dependencies bind the consumed cohort generation and dependency payload while retaining the asset's original source and fetch clock. A sibling fetch can change cohort identity but cannot renew that asset's evidence.

## ADR-34 applications

- Headlines use authoritative aggregates and disclose shown/total bounds: home depegs show up to four rows from the visible cohort and label capped lists by materiality, then holder exposure or deviation; status counts full populations while listing 25 details.
- Without reproducible denominators, reserves publish `reportedCollateralizationRatio`, not the bounded `collateralizationRatio` ([reserves](../live-reserves.md)).
- V9 structural shares normalize only floating tails within 0.0001 percentage point, with a clamp marker; other out-of-range values pass unclamped to asset-quarantine validation. Invalid or NaN inputs are rejected before `clamp()`, preserving its lower-bound behavior.

## ADR-35 applications

- Safety holds publication below 90% unaffected closure, on stale DEX sources or on failed floors, retaining the accepted generation. Admitted technical quarantines publish `pipeline-gap` with null score/grade, not NR, and dependents receive unavailable upstream results ([evaluation appendix](report-cards-appendix.md)).
- [Redemption](redemption-backstops-appendix.md#cron-schedule) validates complete rows, persisted details and final dependency transforms before opening a run; invalid members become named failed placeholders and disclosures revalidate against that census. Global holds write no rows; post-manifest storage failure leaves an unreadable failed run. Supply repair/carry/quarantine remains solely [ADR-8(c)](../architecture.md#adr-8).

## ADR-45 applications

- Source kind and peg select the session policy: FX uses the New York weekly session, bullion the New York metals session with daily maintenance and reviewed holiday hours, and the same module supplies TARGET fixing-day eligibility. Issuer, bank, vault and payout business calendars govern their own deadlines; source-specific breaker calendars (such as Mento's) govern publication coverage and delayed settlement.
- A reference carries the original provider observation clock, source and cadence. A peer median inherits its oldest contributor clock and qualifies inside a closure only with separately proven traded-market contributors; a dated fixing retains its date under carry and republication. Quote and reference clocks are compared with the assessment clock, session boundary and freshness or pairing budget. Raw deviation and calendar checks are admission inputs; fixed USD keeps its $1 identity.
- `evaluateReferenceAdmission` (`shared/lib/reference-admission.ts`, schema in `shared/types/reference-admission.ts`) returns `ReferenceAdmission` and its signed `admittedDeviationBps`. Verdicts are `admitted` (live, qualifying traded median or permitted detection exception), `held-closed-session`, `stale-reference` (before reopen, over budget, unpaired, not repriced or daily-only) and `unavailable` (missing or invalid evidence, insufficient contributors), with machine reason, source, cadence, reference and quote clocks, decision time, session start, budget, generation and policy version as available. Absence of the optional verdict selects legacy behavior; a present verdict is authoritative for its observation.
- A reviewed source market-hours closure never publishes a price, establishes fresh evidence or resets a missing streak ([market-hours calendar](pricing-pipeline-appendix.md#active-price-coverage-health)). Supply moves and quantity-based stress or recovery factors use comparable native units; capitalization uses dated USD snapshots; a dollar expression of a quantity change uses one eligible valuation price; missing quantity, reference or coverage stays unavailable.

- Further guard: `shared/lib/__tests__/reference-market-hours.test.ts`. Completed production readout (observed FX/metals session behavior and reference-admission verdicts): [#2116](https://github.com/TokenBrice/pharos-watch/issues/2116).

## ADR-50 applications

Guidance; enforcement lives in the owning regression tests. Exemplars: generation claim + lease guard (`worker/src/telegram/store/watchlist-import.ts`), owner CAS (`worker/src/lib/cadence-bucket.ts`), monotonic MAX (`worker/src/telegram/delivery/backoff.ts`), generation CAS via atomic batch fence (`worker/src/lib/safety-score-v9/publication-store.ts`), trigger-enforced matrix (`worker/migrations/0000_baseline.sql`) and the ADR-27 ledger (`worker/src/lib/idempotency.ts`). Late fetch/import/timer/clipboard/debounced results require current-attempt ownership: use `RequestSequence` (`src/lib/request.ts`) or `useCopyToClipboard` (`src/hooks/use-copy-to-clipboard.ts`); bind feedback to its payload and settle fan-outs independently. Failed-read bootstrap stays under [ADR-29](../architecture.md#adr-29), clock derivation under [ADR-30](../architecture.md#adr-30) and external-effect ambiguity under [ADR-27](../architecture.md#adr-27). Regression tests reproduce races with two writers on `createLatestSchemaSqlite()`, partial commits with SQLite fault injection, and late results with deferred promises.

## Shared Implementation Boundaries

The [File Tree Guide](../architecture.md#file-tree-guide) owns repository layers and shared import boundaries. The following domain details supplement it; they do not authorize cross-layer imports.

`shared/types/` provider maps use its `chain-identity.ts`, `deployment-id.ts` and `exit-route-identity.ts`, never another registry; custom errors reuse `issue` in `shared/types/safety-schema-primitives.ts`, while guards and ordering stay local.

The private source-only `shared/contracts/` workspace exports only `@pharos/contracts/api-meta`, `@pharos/contracts/api-keys` and `@pharos/contracts/request-source` (API metadata, keys and attribution), with no root/wildcard export. Use exact subpaths, never physical/`@shared/contracts` bypasses (`pharos/contracts-imports`). Package implementations import relatively except root-pinned Zod and cannot import `shared/lib/`; other domain schemas stay in `shared/types/` without compatibility re-exports for moved contracts.

`shared/lib/runtime-origins.json` and `shared/lib/runtime-origins.ts` own shared host/origin defaults for frontend inference, Pages proxies, Worker self/probes and local tooling; never embed production origins independently.

Reserve input/base configuration schemas and inferred shapes live in `shared/types/live-reserve-core.ts`, without the adapter registry graph; `shared/lib/live-reserve-adapters.ts` composes declaration-driven variants and refinements.
Catalog field schemas live in `shared/types/stablecoin-meta-primitives.ts`; `stablecoin-meta-schemas.ts` composes the structural metadata, obituary and listing-review contracts and infers their public types. `core.ts` and the types barrel expose those types through erased links only. Catalog membership, adapter-specific configuration and cross-record admission remain in `shared/lib/stablecoins/schema.ts`. Failure scenarios follow the same split: structural schemas and inferred nested types in `shared/types/failure-scenarios.ts`, semantic admission, hashing and publication in `shared/lib/failure-scenarios.ts`.
Digest producers/archive readers import map-only `shared/types/digest-safety-map-contract.ts` directly, avoiding the digest/V9 graph. Strict, canonical-reader and archive-reader profiles share shapes, not admission/projection rules.

Source-graph checks resolve declared local workspace exports (`@pharos/contracts/*`) to their source modules and traverse them for unused exports, critical-test ownership, architecture boundaries and runtime reachability. Third-party packages remain external leaves; erased type-only edges remain erased in runtime graphs.

Mint/burn flow producer DTOs derive from `shared/types/mint-burn.ts`; the Worker strengthens required live coverage/valuation fields without mirroring the wire shape or declaring private reason extensions.

`shared/types/status/` separates status domains; `shared/types/status.ts` remains the frontend/Worker compatibility barrel; lazy schema loaders import status domain modules directly. Domain modules import lower-level siblings, never the barrel; internal primitives stay private.

Stablecoin base records and whole-domain research sidecars merge through `scripts/lib/stablecoin-catalog-sources.ts` before full schema validation; generated registries consume only the merged projection. [Stablecoin Data](../stablecoin-data.md#source-files) owns authoring and source layout.

Shared transport/identity primitives retain their own contracts: `shared/lib/drpc.ts` owns network slugs (research routes do not authorize runtime capability); `shared/lib/stable-json.ts` rejects undefined/sparse array entries in canonical output. Shared display policy belongs in `shared/lib/format.ts`, not consumer copies.

Generic durations belong to `shared/lib/time-constants.ts`; Worker callers import its named second-based constants directly. Producer cadences and domain freshness or retention policies retain their own authorities.

Numeric admission reuses `shared/lib/type-guards.ts`: `numberValue` accepts only finite numbers; `coerceFiniteNumber` additionally accepts non-blank numeric strings. Both preserve zero and reject booleans/non-finite values. Callers retain domain-specific bounds and throwing policies.

Compact numeric wrappers render non-finite observations as `N/A`, including counts; `abbreviateNumberParts` returns `null` instead of zero parts. Consumers retain their established unavailable glyphs. Observed finite zero and signed-negative formatting remain distinct and unchanged.

The Cemetery dataset and integration artifacts are static Pages exports, not Worker routes; see [Exports](../exports.md). Cron aborts use `worker/src/lib/abort.ts`; a domain needing an abort result builds it beside its stage runner.

Reserve freshness and reviewed suspension admission remain runtime-neutral (`shared/lib/live-reserve-freshness.ts`, `shared/lib/redemption-route-suspension.ts`); schemas/vocabulary remain in `shared/types/`. Malformed nested telemetry is quarantined as a whole claim. Reserve sync seals its full cohort before redemption consumes it; an independent executable observer cannot manufacture reserve composition or `reserveInput`. Owners: [reserve admission](../live-reserves.md#snapshot-admission-gates) and [Redemption Backstops](../redemption-backstops.md).

Dependency diagnostics, look-through exposure and watershed layout share the runtime-neutral iterative SCC traversal in `shared/lib/strongly-connected-components.ts`. Callers retain their cycle policies: sorted multi-node diagnostics with separate self-edges, reachable-cycle unknown exposure propagated downstream, and first-cycle layout refusal with input-order self-loop precedence. Dependency derivation uses `deriveEffectiveDependencySet` (including `rejectionReasons`) or its dependency-only projection `deriveEffectiveDependencies`; mixed reserve/manual rejection is metadata, not a throwing facade.
