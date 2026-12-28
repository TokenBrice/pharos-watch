---
name: frontend-visual-qa
description: Verify UI, CSS and layout changes with a local export preview, light/dark 390/768/1280px contact sheets and before/after captures. Use for any visible frontend change. Not for live production smoke or copy review.
---

# Frontend Visual QA

## Trigger And Exclusions

Use after any change that can move pixels: components, CSS and tokens, layout, charts, page shells, responsive behaviour or a route's data presentation. Not for live deployment acceptance ([release runner](../pharos-release-runner/SKILL.md)), a failed `pages-artifact` lane ([CI failure triage](../pharos-ci-failure-triage/SKILL.md)) or wording decisions, which belong to [Pharos Editorial Style](../../../docs/editorial-style.md#registers-by-surface).

## Authority

Root [Operator & Autonomy Contract](../../../AGENTS.md#operator--autonomy-contract) wins.

- **Agent:** builds previews, captures sheets, fixes regressions it introduced (overflow, contrast, touch targets, broken charts) and reruns until clean.
- **Cross-model review:** none by default; a shared design-system or token refactor gets an independent diff review.
- **Operator:** owns UX posture, layout and any reader-visible change; they approve from screenshots, never from a diff.
- **Delegation:** a delegated writer works only in its own confined worktree and briefed write scope, never pushes, merges or comments, and reports in the parent's schema. The parent integrates and owns every remote mutation.

## Mandatory Core

- Read [design context](../../../docs/design-language.md#context) first, then the owning page doc and [usage guidelines](../../../docs/design-tokens.md#usage-guidelines) for tokens. Static Tailwind strings only; classification labels and colors stay in `shared/lib/classification.ts`.
- All captures use the local static export with simulated replay data. They prove layout, not live numbers; never present them as production.
- Cover both themes and three widths locally: phone 390, tablet 768 and desktop 1280 (`390x844,768x1024,1280x900`, the `qa:visual` default; `--ci-matrix` uses `390x844,1280x900` × light/dark across up to 6 routes). Captures are full-page (`fullPage: true`) and `index.html` links them via relative `<img src>` paths. A change scoped to one breakpoint still gets all three locally to prove nothing else moved.
- Keep captures under ignored `agents/visual-qa/`; never commit screenshots.

## Workflow

1. **Plan routes.** List every route the change renders on, plus one representative detail page (`/stablecoin/usdt-tether/`) when a shared component moved. `npm run qa:visual -- --routes <list> --dry-run` prints the capture plan without a browser.
2. **Baseline before editing.** Build the export with `npm run preview:agent` (it builds `out/`, serves it with fixture data and prints local URLs; stop it with Ctrl+C). A stale committed data mirror makes the build use the Pages lane with retained release data, which needs `gh` access; report a failed build instead of substituting `npm run dev`. Then capture `npm run qa:visual -- --routes <list> --out-dir agents/visual-qa/before`. When the edit already exists, build the base in an authorized detached worktree (`npm run agent:worktree`); never stash, reset or check out over someone's work to fake a baseline.
3. **Capture after.** Rebuild with `npm run preview:agent`, then `npm run qa:visual -- --routes <list> --base-dir agents/visual-qa/before --out-dir agents/visual-qa/after`. The contact sheet `agents/visual-qa/after/index.html` pairs Before and After per route, width and theme; `report.json` beside it lists issues by kind (`page`, `console`, `overflow`, `chart`, `touch`, `contrast`, `capture`).
4. **Fix and repeat.** Every new issue on a touched route is yours: fix the cause, not the capture. Pre-existing issues are reported, not silently fixed outside scope. Rerun with `--fail-on-issues` once clean. Inspect interactive states (menus, folds, focus rings, hover-only affordances) in the preview with browser inspection when the session has it.
5. **Lane parity.** Before handoff run `npm run check:pages-artifact -- --visual-qa` (or `PHAROS_VISUAL_QA=auto` for changed visual routes only): the production-profile export and gates, hydrated DOM manifest diff, plus advisory full-page `--ci-matrix` visual QA on up to 6 changed routes (including `src/styles/**` and `data/failure-scenarios.json`), written to `.tmp/pages-artifact/visual-qa/index.html`. PR `pages-artifact` runs with `PHAROS_VISUAL_QA=auto` automatically (never on nightly or `merge_group`), uploads `visual-qa-<sha>`, and posts an Operator Visibility Report whenever the hydrated DOM diff or domain classifier flags a public-facing change. Pause and show Before/After screenshots to the Operator before merging when that report fires.

## Present To The Operator

Use the [Operator review brief](../operator-review-brief/SKILL.md) format. Lead with what a reader will notice in one or two plain sentences, then embed or attach the Before/After pairs that show it: phone and desktop in the theme where the change is clearest, the other theme only when it differs. Name routes as pages ("USDT profile", "Depeg Tracker"), never file paths. State that the data is simulated. List open choices with a recommended default; nothing visible ships without explicit approval.

## Checks Owned By The Verifier

Focused component and page tests named by `npm run agent:route -- --file <path>`, `npm run lint:changed`, `npm run typecheck`, and the `check:pages-artifact` run above. Visual QA is advisory evidence; it never replaces the routed checks.

## Completion Evidence

Report routes, widths and themes captured, the before/after sheet paths, issue counts before and after by kind, pre-existing issues left with reasons, the Operator brief or its pending approval, and checks run. Remove bulky capture directories once the Operator has approved.
