# Worker Import Boundary Waivers

Pharos enforces a strict layering rule: code under `worker/src/` must not import from `src/` or `@/`, and code under `src/`, `shared/`, `scripts/`, or `functions/` must not import from `worker/src/`.

Enforcement is part of the ESLint configuration and runs on every changed file:

- **frontend→worker** — `no-restricted-imports` handles static imports/re-exports and `pharos/frontend-dynamic-import-boundaries` handles literal dynamic imports, `require()`, `import("…").T` type queries and `import x = require()` in `eslint.config.mjs`; both run through `lint:changed`, even when no Worker file changes.
- **worker→frontend** — the `pharos/worker-import-boundaries` custom rule (defined in `scripts/lib/eslint-architecture-rules.mjs`, configured in `eslint.config.mjs`), which bans frontend specifiers from `worker/src/`.
- **worker lib→cron** — the same rule rejects value imports and re-exports from production `worker/src/lib/**` into `worker/src/cron/**` (type-only imports stay allowed). Remaining legacy sites live in the reviewed shrink-only `WORKER_LIB_TO_CRON_VALUE_IMPORT_BASELINE` per-file counts in `eslint.config.mjs` (31 declarations after the PR 5.2a/5.4 inversion and checkpoint move); a count above its entry fails, and so does an unused allowance, so entries only shrink. Retire a site by moving the helper into `worker/src/lib/` or `shared/`, never by raising the baseline.

Bundle-graph enforcement is owned by `scripts/ci/check-runtime-reachability.ts` and its data table in `scripts/lib/runtime-reachability-policies.mts`. It detects transitive scheduled-runtime, mint/burn and memory-constrained-cron, public-safety-projection, Pages Functions and client-registry boundary violations that direct-import lint cannot see.

The reviewed frontend→worker waivers are listed in `FRONTEND_TO_WORKER_WAIVED_FILES` in `eslint.config.mjs`. Every exempt file MUST have an entry below explaining why retirement is not feasible today.

## Active Waivers

### 1. `scripts/ci/check-frozen-invariants.ts`

- **Waiver ID:** `frozen-invariants-lifecycle-registry-check`
- **Status:** Long-lived. No active retirement plan.
- **Reason:** The freeze runbook requires asserting that frozen stablecoin IDs are absent from independent lifecycle registries. This checker owns the worker-side `MINT_BURN_CONFIG_SPECS` and `CONTRACT_CONFIGS`, and explicitly calls the frontend `assertStaticComparePairs()` assertion for `STATIC_COMPARE_PAIRS` (also called eagerly by production comparison-page construction). Runtime tests separately own yield registries, snapshot membership and lifecycle partitioning. The remaining check is intentionally cross-layer because that is exactly what it validates.
- **What was tried:** Promoting the source registries into `shared/` was evaluated:
  - `MINT_BURN_CONFIG_SPECS` uses `requireChainConfig()` and Worker helpers from `mint-burn-contracts-helpers.ts`; `cctpBridgeDetection()` resolves tracked contracts through `tracked-contract-resolution`. An ID-only mirror would duplicate the source of truth.
  - `CONTRACT_CONFIGS` is constructed from `CONTRACT_CONFIG_SPECS` via `resolveBlacklistContractConfig`, which uses the same worker-resolution path.
  - In each case the refactor expands the change surface dramatically without removing the architectural exception.
- **Mitigations:**
  - The waiver names the validator's exact path. Each addition requires a documented architectural review on this page.
  - The script header comment names the waiver and points to this document.
  - The script is build-time only (it never ships in any deployed bundle), so the cross-layer import has no runtime impact.
- **Retirement plan:** None. The waiver is acceptable as long as it remains a single build-time validator and the registries remain worker-resident.

### 2. `scripts/maintenance/replay-reference-closures.ts`

- **Waiver ID:** `reference-closure-replay`
- **Status:** Active for the closure replay operator tool.
- **Reason:** The receipt exercises the Worker's detector, persistence, pending confirmer, FX publication state, PSI reference admission and DEWS divergence with captured evidence.
- **What was tried:** The script uses shared session, admission and peg-selection contracts wherever they already exist. Moving the remaining implementation to `shared/` would pull in Worker database hydration and lifecycle persistence. A second implementation would allow the receipt to disagree with production.
- **Mitigations:**
  - The waiver names this exact entrypoint and its header points here.
  - The Node CLI runs outside deployed bundles. Lifecycle writes use disposable in-memory SQLite and the confirmation transport uses captured responses.
  - The optional `--d1` mode issues paginated event-ledger SELECTs. Results are written to the CLI's output directory.
- **Retirement plan:** Remove the waiver if the production lifecycle exposes a runtime-neutral replay entrypoint with equivalent evidence and persistence semantics, or when the tool is retired.

### 3. `scripts/maintenance/weekly-curation-digest.mjs`

- **Waiver ID:** `curation-digest-expiry-lookahead`
- **Status:** Active for the offline weekly curation digest.
- **Reason:** The weekly curation digest (`npm run digest:curation`) prints a 14-day expiry lookahead across every dated operational review and disposition registry, reusing each registry's own exported data without re-declaring dates. Several dated registries (`STABLECOIN_PUBLICATION_WAIVERS`, `STABLECOIN_PRICE_GAP_REVIEWS`, `PSI_HISTORICAL_PRICE_GAP_REVIEWS`, `STABLECOIN_MARKET_HOURS_CALENDARS`, `REVIEWED_SUPPLY_VALUE_REBASELINES`, `REVIEWED_SUPPLY_CARRIES`, `REVIEWED_CHAIN_SUPPLY_COLLAPSES`, `DEPEG_NO_PARITY_QUOTE_REVIEWS`, `DEPEG_BLIND_EVENT_REVIEWS`, `RESERVE_FEED_REVIEWS`, `REVIEWED_CHAIN_TVL_DISPOSITIONS`, `YIELD_OPPORTUNITY_EXCLUSIONS`, and `YIELD_ADAPTER_LIFECYCLE`) live in `worker/src/` beside the cron and health evaluators that enforce them.
- **What was tried:** Shared registries (`CHAIN_MATURITY_REVIEWS_V1`, `YIELD_RISK_CONFIG`, `YIELD_DEPENDENCY_CONCENTRATION`, and `DEX_COVERAGE_WAIVERS`) are imported directly from `shared/`. Moving the remaining Worker-resident operational review tables into `shared/` would touch ~10 Worker runtime modules and their reachability graphs without removing the digest's read-only role; duplicating dates in `scripts/` would violate the single-authority rule.
- **Mitigations:**
  - The waiver names this exact entrypoint and its header comment points to this document.
  - The script is an offline maintenance CLI (`npm run digest:curation`) that never ships in any deployed bundle and never runs as a CI gate.
- **Retirement plan:** Drop individual Worker imports if a registry moves to `shared/`, and retire the waiver if all dated operational review registries become shared.

### 4. `scripts/maintenance/freeze-validation-archive.ts`

- **Waiver ID:** `validation-archive-v9-capture-decode`
- **Status:** Active for the offline pre-cliff baseline and rolling validation archive CLI.
- **Reason:** Rolling daily validation archives copy the first accepted Safety Score V9 capture per UTC day from `captures/safety-score-v9-accepted/**` to `pinned/validation/rolling/v9-accepted/<day>.json.gz`. Importing `archiveObjectKey` and `decodeSafetyScoreCaptureArchiveObject` directly from `worker/src/lib/safety-score-v9/capture-archive-contract.ts` preserves a single authority (R5) for canonical key derivation, SHA-256/byte-length verification, schema parsing, and index-to-object identity validation without re-implementing the contract in `scripts/`.
- **What was tried:** Moving `capture-archive-contract.ts` into `shared/lib/` would modify Worker/shared runtime surfaces and trigger unnecessary Worker/V9 resource deployments for a maintenance-only CLI addition.
- **Mitigations:**
  - The waiver names this exact entrypoint and its header points here.
  - `capture-archive-contract.ts` imports only `node:buffer`, `@shared/lib/sha256`, and `@shared/types/safety-score-capture-archive` (no Worker-only bindings or runtime globals).
  - The script is an operator-invoked offline CLI that never ships in any Pages or Worker bundle.
- **Retirement plan:** Retire the waiver if `capture-archive-contract.ts` is promoted into `shared/lib/` during a scheduled Worker/V9 release, or after the post-cliff validation archive window closes.

## Adding a Waiver

1. Confirm the cross-layer import cannot be replaced by promoting metadata into `shared/`.
2. Add the path to `FRONTEND_TO_WORKER_WAIVED_FILES` in `eslint.config.mjs` with a one-line reason in the rule configuration.
3. Add a section to this document explaining the file, reason, what was tried, mitigations, and retirement plan (or "permanent").
4. Update the focused ESLint boundary coverage when the rule behavior changes.
