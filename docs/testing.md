# Testing & Linting

> **Companion guides** — This hub owns day-to-day authoring commands, pre-push readiness, formatting, and test-extension rules. Deep reference sections live in three focused companions:
> - [CI Pipeline & Performance Guardrails](./testing-ci-pipeline.md) — PR lanes, Pages artifact validation, scheduled/nightly validation, nightly test tier, and performance/size/Lighthouse guardrails.
> - [Harnesses, Setup & Fixtures](./testing-harnesses.md) — Vitest runtime profiling, test setup (`worker-shared`, V9 resource lane), and shared harnesses/fixtures.
> - [Structural Guards, Conventions, Coverage & Linting](./testing-guards-and-lint.md) — structural/safety contracts, test inventory and corpus budget, conventions/evidence rules, critical coverage gate, ESLint configuration, and Zod runtime validation.

## Overview

The project uses **Vitest** for unit tests and **ESLint** (via `eslint-config-next`) for linting. The shared validation suite runs on pull requests; the [release snapshot state machine](./deployment-process.md#release-snapshot-state-machine) owns protected-`main` and post-merge behavior.

`npm run lint` enforces the `shared/types/` and `shared/contracts/` dependency boundary through `pharos/shared-types-imports`: schemas and wire contracts must not import `shared/lib/`. `pharos/contracts-imports` additionally enforces exact package exports and package-local implementation dependencies. The source-only `@pharos/contracts` workspace resolves through the root npm install and lockfile, not TypeScript/Vitest/Wrangler aliases; typed lint includes its production sources.

## Pre-push readiness

Start with [focused authoring checks](#smallest-adequate-check-per-area); `npm run check:pr` is optional broader local feedback before pushing. Hosted CI is the readiness authority. The repository installs no pre-commit or pre-push Git hooks and never stages artifacts automatically.

Use the exact `.nvmrc` Node and npm 11.x runtime, not merely an engine-compatible major; nested npm/`npx` commands must inherit it:

```sh
export PATH="${MISE_DATA_DIR:-$HOME/.local/share/mise}/shims:$PATH"
mise settings add idiomatic_version_file_enable_tools node
mise install
npm run check:pr
```

Keep generated artifacts with their owning source changes and use `npm run check:generated-artifacts` to inspect convergence. Runtime and local diagnostics are owned by [`runtime-guard.mts`](../scripts/lib/runtime-guard.mts) and [`run-pr-checks.ts`](../scripts/maintenance/run-pr-checks.ts); generated owners live in [`automation-registry.mjs`](../scripts/lib/automation-registry.mjs).

Use `npm run check:pr -- --json` for local outcomes. Dirty or limited runs report `incomplete` unless a check failed.

The local runner executes the secret, docs, static and selected-test leaves. CI-owned lanes include the classifier-selected `pages-artifact` lane: GitHub runs it on a dedicated runner and keeps it required, while the local summary shows it as `deferred-to-ci`. Add `--with-pages` for local Pages build/size/SEO diagnosis.

When CI fails, collect **every failed leaf**, reproduce narrowly, fix all causal defects in one revision, rerun focused checks, then push once. Use the [workflow incident runbook](./runbooks/workflow-incidents.md) for remote evidence and incident handling.

## Commands

Use the [validation command index](./scripts.md#validation-command-index) for command entrypoints and their canonical owners; this section owns what those validation lanes do.

[`run-pr-checks.ts`](../scripts/maintenance/run-pr-checks.ts) implements adaptive local feedback. It guards the pinned runtime, refreshes `origin/main` by default and freezes base/head; an explicit head must resolve to checked-out HEAD. It rejects `--staged` because execution reads the checkout, not the index. Dirty worktrees remain usable but produce incomplete diagnostics; disabled/failed fetching or stale base evidence weakens the result.

The shared [`pr-lanes.mts`](../scripts/lib/pr-lanes.mts) registry owns commands, selectors, partitions, timeouts and the report-only lane budgets. Local execution first runs the test-corpus budget, incident-review keys and new-asset evidence packet, including for docs-only changes; it also checks the Safety evaluation-build manifest when changed artifact inputs or outputs select it. Range-aware prepare leaves receive the frozen base/head. A stale manifest prints `npm run generate:safety-score-v9-evaluation-build` as the remedy; the check never repairs it. Local execution collects every independent leaf, including thrown failures, and continues after prepare failures. Unsharded tests and selected V9 probes share one serial track; secret/docs/static leaves share another. Opted-in Pages runs alone last because it overlays data and deletes build output. Internal-docs-only selection runs docs checks; mixed/source-owned docs checks appear once in expanded static leaves.

`check:pr -- --plan` prints the selection without executing checks or fetching; discovery may import modules. `--json` emits a machine report with progress on stderr. Plan/skipped/dirty/weakened results are not readiness proof. [`run-gitleaks.ts`](../scripts/ci/run-gitleaks.ts) owns the trusted committed local scan: frozen base scanner/policy runs range and merge-resolution scans before any candidate-policy comparison. It neither scans uncommitted bytes nor constructs GitHub's synthetic PR merge. See [security policy](./security-governance.md#ci-guardrails).

`check:release` is an optional production-build/Worker-bundle rehearsal (requiring local Chrome or Chromium for the offline static-export UI smoke inside `pages-artifact`), not the [protected release path](./deployment-process.md#release-snapshot-state-machine).

`npm run ci:census -- --since=YYYY-MM-DD [--until=YYYY-MM-DD] [--cut=YYYY-MM-DD] [--out=<path.json>]` uses authenticated `gh` for GET-only workflow/run/attempt/job evidence; it writes JSON and `<path.json>.md` when requested, otherwise prints both. It distinguishes latest run-ID conclusions from retained executions, censored branches, and annotation-backed cancellation classes; UTC cohorts are descriptive, not causal attribution. Failure categories require owner classification. Source: [`ci-failure-census.ts`](../scripts/maintenance/ci-failure-census.ts).

Use `package.json` for the full live npm-script list. `scripts/lib/automation-registry.mjs` owns generated artifacts and deploy-impact classification; `scripts/lib/critical-ownership.mts` derives critical source-to-test ownership, while `scripts/lib/critical-test-files.mts` and `scripts/lib/critical-coverage.mjs` consume it for critical-suite membership.

`npm run typecheck:tests` chains `typecheck:tests:root` (`tsconfig.test-typecheck.json`, covering test entrypoints and support files under `functions/`, `scripts/`, `shared/`, and `src/`) and `typecheck:tests:worker` (`worker/tsconfig.tests.json`, covering Worker tests and `worker/src/test-helpers/**`). `npm run typecheck:worker` compiles only production Worker code plus `shared/lib/**` and `shared/contracts/**` via `worker/tsconfig.json`. PR `static-compile` gates `typecheck:tests:root` and `typecheck:tests:worker` independently so root-only PRs skip Worker test compilation while Worker PRs still typecheck Worker tests.

`typecheck`, `typecheck:worker`, `typecheck:tests:root`, and `typecheck:tests:worker` run the native TypeScript 7 compiler through the `typescript-7` npm alias (`node node_modules/typescript-7/bin/tsc`), which checks each program roughly 6–7× faster than 5.9 without a raised Node heap. The `typescript` 5.9 package stays installed and bare `tsc` still resolves to it after `npm ci`: typed lint (`typescript-eslint` supports `<6.1`), Next.js and the repository's TypeScript-API tooling need the 5.x JavaScript API.

Worker test fixtures compile against the Worker's ES2022 library via `typecheck:tests:worker`, not the frontend's DOM/ESNext environment; `typecheck:worker` also compiles every production `shared/lib/**` and `shared/contracts/**` file under that library, so a shared module reaching DOM or ES2023+ APIs fails even when no Worker file imports it. Keep frontend content assertions in frontend suites, use the current production signatures for mocks, and narrow nullable publication identities before passing them to SQL or downstream generation helpers.

`check:verified-doc-links` validates local links, images, anchors **and cited source paths** using renderer-compatible Markdown/heading parsing, across the verified docs and the agent skill tree; `--skills-only` (run by `check:agent-skills`) limits it to skills and their script, artifact-id and symbol-home references. Absolute `https://pharos.watch/docs/<slug>/` links must resolve to a public-docs registry entry, and any fragment must match a heading in the rendered public Markdown; other HTTPS URLs remain external. Verified docs at or above 400 lines or 50 KB need a top `> **Agent navigation**` block with live headings.

Changed-file classification retains deletions and both sides of cross-area renames; ordinary Git selection failures stop the check rather than producing an empty plan. Classification uses frozen base/branch-head refs; CI executes on a tested merge checkout, so import-graph test discovery inspects that tree while ownership selection retains the branch diff. Nonexistent test files are filtered only before execution. Generic parallel commands cancel and settle siblings on failure unless continue-on-error is explicit; the local PR runner instead collects every independent leaf. Sources: [`changed-files.mts`](../scripts/lib/changed-files.mts) and [`run-pr-checks.ts`](../scripts/maintenance/run-pr-checks.ts).

`check:doc-sync` checks managed source-backed contract blocks, including the runtime TOML example and methodology rules, plus the generated lane freshness matrix and its authored sign-off boundaries. Refresh reported blocks with `node --import tsx scripts/maintenance/generate-doc-contracts.ts`; never edit literal marker contents. The separate `lane-freshness-matrix` generator owns the cron-derived matrix and its review notes. `check:worker-config` separately owns configuration safety and Public/Heavy parity.

### Smallest adequate check per area

Use this hierarchy rather than maintaining area-by-area copies of the PR command graph:

1. **Route the change:** `npm run check:focused -- --file <path>`; add `--plan-only` to inspect without running. Repeat `--file`, select `--staged`, or use a frozen `--base` / `--head` range (`--base-ref` / `--head-ref` are aliases shared with `agent:route`).
2. **Prove behavior:** run the owning `npx vitest run <owning-test-or-directory>` when behavior changes or import-related discovery cannot cover runtime-loaded/source-inspecting contracts.
3. **Broaden optionally:** `npm run check:pr` collects adaptive local PR feedback; [hosted readiness](#pre-push-readiness) remains separate.
4. **Diagnose a generated artifact:** `npm run check:generated-artifacts -- --only=<id>` checks its exact owner; it is not a replacement for the preceding behavioral checks.

Focused baseline checks are synthesized from the shared PR selector, `selectPrBaselineChecks`, then combined with exceptional authored checks in [`doc-ownership.json`](./doc-ownership.json). Specific mappings take precedence over fallback mappings per path. Docs paths receive docs checks; generic frontend modules use related tests, while scripts and runtime-loaded contracts retain their explicit suite owners. Declared `testOwnership` adds source-inspecting invariants to PR selection independently of focused-tier precedence and missing declared tests fail closed.

Explicit paths share `agent:route` normalization (repository-relative, `./`, or absolute within this worktree). Outside-root paths fail. Paths without a named family still run baseline checks and import-graph tests; a mapped empty plan reports `intentional-no-check`, not verification. Zero related tests fails rather than certifying runtime-loaded behavior. Source: [`run-focused-checks.ts`](../scripts/maintenance/run-focused-checks.ts).

Focused lint receives the resolved paths as repeatable `--file` arguments. Bare `lint:changed` selects staged, unstaged and untracked worktree files; `--staged` selects index paths but still reads checkout contents. Range flags isolate a branch diff; deleted paths are excluded. Forward extra ESLint options after a second `--`.

### Generated-artifact failure playbook

Automatic drift plans filter both `checkable: false` and `ciDriftCheck: false` registry entries. These properties differ: explicit `--only=<id>` may check a checkable artifact excluded from automatic drift, while any explicitly uncheckable ID rejects the whole request before child execution. Empty automatic plans skip rather than imply freshness. [`automation-registry.mjs`](../scripts/lib/automation-registry.mjs) owns the selector and lifecycle guidance. History-derived build projections need full Git history; missing/shallow history fails rather than using filesystem timestamps.

For ordinary offline bootstrap-safe artifacts (including valid empty detail-snapshot envelopes):

```bash
npm run bootstrap:generated
```

For the history-derived projections, obtain full history first, then:

```bash
npm run bootstrap:generated:history
```

For one checkable artifact:

```bash
npm run check:generated-artifacts -- --only=<id>
```

Do not retry a history-derived check in a shallow checkout; obtain history and run the history bootstrap first.

`generate-public-datasets.ts --check` (and `npm run check:generated-artifacts -- --only=public-datasets`) defaults to integrity-only validation, waiving the 2-day mirror age cap against the tracked baseline on clean `main` without refreshing bytes or making a freshness claim (`--integrity-only` remains accepted as an explicit synonym). Pass `--require-fresh` for production/release freshness checks; strict build-time freshness (`src/lib/safety-grade-snapshot.ts`) and generation-preservation fallbacks still require an eligible fresh bundle, and integrity success cannot authorize stale fallback data. See [dataset check boundaries](./scripts.md#build-and-generated-artifacts).

Common targeted runners:

```bash
npx vitest run scripts/maintenance/__tests__/build-annotation-candidates.test.ts
npm run test:profile -- --output /tmp/pharos-vitest-profile.json
npm run test:critical-contracts
npm run coverage:critical
npm run validate:pages-smoke
npm run validate:worker-scheduled-smoke
npm run validate:worker-smoke
npm run test:smoke-api -- --base-url https://api.pharos.watch
npm run test:smoke-ops
npm run test:smoke-transport
npm run test:smoke-ui -- --url https://pharos.watch --mode live
npm run test:smoke-ui:mobile -- --url http://localhost:3000
npm run test:smoke-pages-assets -- --url https://pharos.watch --mode live
```

`test:smoke-ui:mobile` (`scripts/maintenance/smoke-mobile-ui.mjs`) runs horizontal-overflow, table-geometry (including `table-fixed` cell overflow/clipping without `text-overflow: ellipsis` and colliding inline children), and touch-target checks across mobile viewports; pass `--themes light,dark`, `--include-tablet` (`768x1024`), or `--include-desktop` to expand coverage, and `--strict-touch-targets` enforces the 44px target floor on buttons and interactive controls not explicitly exempted.

Markdown variants are generated for `/methodology/`, methodology changelogs, `/changelog/`, `/digest/[date]/`, stablecoin detail pages, and `/docs/*`. [Fixed renderer examples](./testing-harnesses.md#markdown-export-fixtures-scripts__tests__fixturesmarkdown) are independent of ordinary source curation; the owning suite separately checks live content semantics and current dataset aliases.

`npm run audit:pricing-providers` checks the configured CEX provider contracts against live metadata and is covered by mocked unit tests for success, regional blocking, provider drift, non-OK responses, and malformed metadata shapes. Optional live source-shape probes can be run with `npx tsx scripts/maintenance/audit-pricing-provider-config.ts --live-source-shapes`; this adds Jupiter V3 shape validation and, when `CMC_API_KEY` is set, a CoinMarketCap category shape check. Stablecoins sync metadata also emits `pricingSourceAuditReport`, which summarizes source distribution risks such as missing prices, fallback/cache reliance, low-confidence pricing, assets without an independent hard source, and structured provider rejection counts.

When `SMOKE_UI_EXPECT_GA_ID` is set, `npm run test:smoke-ui` first verifies that the homepage artifact does not preload GA as first-paint work, then the browser smoke requires a successful `gtag.js` load in both modes; local artifact mode sets the loopback opt-in (`localStorage["pharos-ga-loopback"]`) and additionally asserts the runtime initialization state (`window.gtag`, the expected `config` entry, the `page_view` entry), while live mode warns and falls back to the network signals when that runtime global is not observable. Live mode requires a successful `page_view` collect response; after that success, expected-measurement GA collect `net::ERR_ABORTED` reports are treated as browser beacon noise. Local artifact mode also accepts a Playwright `net::ERR_ABORTED` report for a GA4 collect URL with the configured measurement id, without requiring its event name, because Chromium can abort that issued beacon when the local smoke context closes.

Mobile smoke (`test:smoke-ui:mobile`) fails a route on fatal hydration/chunk signals in console errors or uncaught page errors (`isFatalRuntimeMessage`, classified on the complete text before display truncation); ordinary warnings and API 503 messages stay advisory. On `/stablecoin/usdt-tether/` it also clicks the exact-role `Report issue` button, requires the `Send Feedback` dialog, presses Escape and requires closure before geometry capture; a missing or nonresponsive control fails, and nothing is submitted. No-JavaScript SEO smoke is unchanged.

## Source Formatting Policy

Pharos intentionally has no canonical source formatter. The repository is agent-maintained, and its existing source, curated data, generated artifacts, fixtures, and documentation contain multiple deliberate layouts. Applying a formatter to a touched legacy file creates unrelated review and merge churn without improving runtime correctness.

- Preserve existing layout in edited files and match nearby conventions in new code.
- Keep formatting-only changes out of semantic patches unless the task explicitly requests them.
- Treat generated-file layout as generator-owned; regenerate artifacts instead of normalizing their output afterward.
- Use `.editorconfig` and `git diff --check` for whitespace hygiene. Use ESLint, TypeScript, schemas, and focused tests for semantic and structural validation.
- Do not invoke an ad hoc formatter or add a replacement formatter dependency. Reintroducing canonical formatting requires an explicit repository-wide decision with a defined scope, a one-time baseline, exclusions for non-owned formats, and mandatory automated enforcement.

Static OG checks render the current SVG and compare its PNG pixels against the published image, even when checked-in source and PNG hashes match the manifest. Signature-only edits cannot certify an old image; run the owning OG generator to refresh both images and signatures.

## Extending tests

Extend the owning suite before adding anything: a row in an existing `it.each`, then a case in the owning `describe`, then the file. At most one test file per production module, plus its sibling `*.test-support.ts`. A regression repro earns a permanent case only as the cheapest proof of a contract no existing case covers, as a row or case in that suite rather than a per-fix file, adding at most 40 test lines unless the PR body justifies more; session-scoped repros stay in scratch. Never raise the committed corpus budget without an owner-approved record.

Colocate with the owning module or established lane-local test directory. Frontend imports use canonical frontend/shared boundaries; Worker imports stay relative. Shared scaffolding follows the [sibling test-support module convention](./testing-harnesses.md#sibling-test-support-modules).

CLI behaviour is tested in-process through the exported `main()`/`runCli`; spawn a real child process only where the process boundary is the contract (exit code, stdin, environment scrubbing), keep every rejection assertion, and keep those cases separate from successful multi-command round trips, sharing fixture construction rather than execution state. Retry/backoff cases use fake timers or injected zero delays, never real sleeps.

Outside the [V9 resource lane](./testing-harnesses.md#v9-resource-lane) the PR tier does not build the full registry: a slow or registry-wide sweep belongs to the nightly tier and names the PR-tier guard or cohort case that keeps coverage. Assert curated data through derived invariants, never exact rosters, counts or digests, and leave source, documentation and YAML text checks to ESLint, structural guards or `check:doc-sync`. Reserve-adapter evidence is a [corpus replay row](./testing-harnesses.md#corpus-replay-gate-__tests__adapter-corpustestts), not a per-adapter file.

API contracts validate response schemas and use existing typed row fixtures. Cron contracts assert normal/degraded reasons, unavailable inputs, no optimistic publication and retained last-good state. No-throw or defined-return assertions are not degraded-mode evidence; SQL publication tests assert retained rows and absence of new writes in real SQLite.

Use the actual [`blacklist.test.ts`](../worker/src/api/__tests__/blacklist.test.ts) and [`snapshot-psi.test.ts`](../worker/src/cron/__tests__/snapshot-psi.test.ts) behavioral owners as examples, not copied tutorial tests. Run the owning file and [focused feedback](#smallest-adequate-check-per-area) during authoring; [readiness](#pre-push-readiness) remains a separate contract.

A case that provably cannot run inside the PR budget (a registry-wide or full-corpus sweep) goes to the [nightly tier](./testing-ci-pipeline.md#nightly-test-tier) instead of the PR tier, and its file header must name the PR-tier test or guard that still proves the behavior before merge. The tier is not a home for a new test that merely has no PR owner.

## Anti-creep

Keep PR lanes inside [`pr-lanes.mts`](../scripts/lib/pr-lanes.mts) budgets and resolve [`check:test-corpus-budget`](./testing-guards-and-lint.md#test-corpus-budget) per-file timing alerts (> 10 s) by optimizing the test or moving slow sweeps to the [nightly tier](./testing-ci-pipeline.md#nightly-test-tier).
