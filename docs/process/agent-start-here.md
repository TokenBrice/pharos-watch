# Agent Start Here

Use this page for routing and handoff; root [`AGENTS.md`](../../AGENTS.md) owns repository rules in every harness.

## 1. Before Touching Files

Follow [Do this first](../../AGENTS.md#do-this-first). Route source and docs together with `npm run agent:route -- --file <source> --file <doc>`. Keep shared rules in root `AGENTS.md` and directory-specific rules in the nearest scoped guide. `CLAUDE.md` imports the root. Route a guide alongside a representative source file to check what agents will actually read.

## 2. Route A Task

Use `npm run agent:route` to select reading and `npm run check:focused -- --plan-only` to preview checks. Both accept repeated `--file`, `--staged`, or a Git range (`--base`/`--base-ref`, `--head`/`--head-ref`). Without a selection they use the working tree, including untracked files. Git selections keep deletions and both rename sides.

- `agent:route` prefers explicit files, then staged files, then a range. Each range endpoint comes from its flag or `PHAROS_CHANGE_CONTRACT_BASE_REF` / `PHAROS_CHANGE_CONTRACT_HEAD_REF`. With only one endpoint set, the other defaults to `origin/main` or `HEAD`.
- `check:focused` ignores those environment variables. Choose one of explicit files, staged files or a range. It rejects conflicting file, staged and base selectors.
- Paths may be repo-relative, `./`-relative or absolute within the repo or linked worktree. Separators normalize. Missing paths route as planned files. Only `agent:route` accepts `--new-file`, a repeatable flag that suppresses existence warnings for all explicit paths.

Read the exact `Read first` sections and all scoped guides, most specific taking precedence. Check the skill's trigger before using a `Relevant skills` hint. Apply every rule, check and warning. `SessionStart` gives a bounded hint and reports unavailable Git evidence. Use the CLI for the full contract. Invalid selectors, modes and failed Git reads fail explicitly.

### How the router selects reading

[`doc-ownership.json`](../doc-ownership.json) `mappings` owns source globs, default `docs`, conditional `background`, scoped guides, rules, exceptional checks and `testOwnership` for suites invisible to import analysis. Use paths or `{ path, anchor }` references with optional `runbook` metadata. `skills` maps paths to advisory skill hints independently.

In [`change-contract-routing.ts`](../../scripts/lib/change-contract-routing.ts), `--context=auto` selects contract mode for non-test implementation files spanning at least two of `src`, `functions`, `worker` and `shared`, or any match in `CONTRACT_SENSITIVE_GLOBS`. Use `--context=contract` to upgrade. `local` is internal only. JSON reports the effective mode and reasons.

Each matching `reading` selector contributes `local` and `required` refs in both modes, plus `contract` refs in contract mode. Unmatched files retain family defaults even in mixed batches. Mapping `required` refs apply to all matches. All required refs, including applicable integrity and methodology ADRs, bypass the single-file limit of six ordinary refs. Overflow moves to `Also relevant`. Reading selection never changes check order. `selectPrBaselineChecks` supplies baseline checks before mapping-specific additions.

### Reading budgets

Text and JSON report merged UTF-8 bytes, lines and approximate tokens (JavaScript string length divided by four, rounded up). The router counts root guidance once, scoped guides and primary sections, merging overlaps and retaining newlines. It excludes conditional reads, source, tests, skills, framework guides and output formatting. Follow conditional instructions separately.

Only explicit routes measure budgets. Each single-file class has an advisory ceiling. Batches share 160,000 bytes. Overruns warn and list contributions without dropping obligations. Split large reading batches, keeping shared obligations and the full check plan. Narrow oversized sections or seek a reviewed ceiling change.

After editing routed docs or guides, run `npx vitest run scripts/__tests__/pharos-change-contract.test.ts --maxWorkers=3 --reporter=default` to see warnings. Lower exact fixtures manually when reading shrinks. Never regenerate them automatically. Missing documents and anchors fail. Hosted PR checks include the router suite for docs, guides and registry edits.

Coverage, anchor and runbook checks enumerate every reference, including background. Each verified doc needs an owner beyond the `docs/**` glob. Widen existing families. Primary sections (through the next same or higher heading, or the whole file without an anchor) have an advisory 25 KB budget. Stay below the advisory 40 KB ceiling in live reserves, DEX liquidity, Worker infrastructure, Safety Score and pricing guides. Keep implementation and history in linked process appendices. Move anchors, routing references and generated consumers together.

### When Routing Misses

`Missing documentation owner` also applies to planned files. Generic-only runtime/docs matches do not establish domain ownership: inspect source and find its contract, then fix the existing mapping and change-contract tests. Any unmapped path makes `check:focused` fail with `routing-incomplete`, even plan-only. A mapped `intentional-no-check` differs from a zero-plan; neither proves readiness. Missing declared `testOwnership` suites fail PR executable-test validation. Use the [documentation index](../README.md) for discovery and [stale-output selector](../README.md#stale-output-diagnosis) for producer incidents, not scheduling guidance as remediation.

## 3. Core Repository Rules

See root [Working rules](../../AGENTS.md#working-rules) and [Hard rules](../../AGENTS.md#hard-rules).

## 4. Scratch Work

Use ignored `agents/<YYYY-MM-DD>-<slug>/` only when useful. [Artifact placement](./agent-artifacts.md#source-of-truth) separates scratch evidence from durable docs; [campaign handoff](./agent-artifacts.md#campaign-index-and-handoff) requires outcomes/retention, not boilerplate ledgers for bounded work. Ignored or old does not mean disposable.

## 5. Scope Safety

See root [Working rules](../../AGENTS.md#working-rules) and [Verify and ship](../../AGENTS.md#verify-and-ship) for concurrent-tree, credential and release authority.

For authorized separate checkouts, use [verified worktree bootstrap](../scripts.md#verified-worktree-bootstrap); for reviewed uncommitted lane deltas, use [lane landing and recovery](../scripts.md#reviewed-lane-landing). The [optional worktree flow](../deployment-process.md#optional-worktree-flow) keeps detached lanes separate from protected-main publishing.

## 6. Verification

[Testing](../testing.md#smallest-adequate-check-per-area) owns check selection; [Pre-push readiness](../testing.md#pre-push-readiness) owns authoring feedback versus hosted readiness. [Workflow incidents](../runbooks/workflow-incidents.md) owns failed-leaf diagnosis and replacement-push evidence.

## 7. Handoff and Finish

Report changed files/findings, exercised checks and operational acceptance when applicable. File only loops that meet the bar in [follow-up issues](./agent-artifacts.md#follow-up-issues) per root [Do this last](../../AGENTS.md#do-this-last) (otherwise report `Follow-ups: none`). For cross-session/coordinated campaigns, reconcile task outcomes and retain evidence under the [campaign closeout contract](./agent-artifacts.md#campaign-index-and-handoff).

## 8. Commit And Release

Root [Verify and ship](../../AGENTS.md#verify-and-ship) owns commit and protected-main policy; [Scripts: Operational notes](../scripts.md#operational-notes) owns workspace automation. For substantial campaigns only, include the existing scratch plan path and task IDs in the commit body; bounded changes need neither. A refactor commit that edits a sitemap date source (a route `page.tsx` or one of the content roots in [`sitemap-source-paths.mts`](../../scripts/lib/sitemap-source-paths.mts)) without changing what the page says carries the message line `Sitemap-Date: unchanged`, so [published dates](../scripts.md#build-and-generated-artifacts) do not move.

## 9. Methodology Changes

[ADR-3](../architecture.md#adr-3) owns required co-updates and version policy. Structured history under `shared/data/methodology-changelogs/` renders public changelog routes; do not create a second Markdown timeline.
