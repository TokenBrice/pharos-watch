---
name: stablecoin-pulse-report
description: Produce the monthly 2-page Stablecoin Pulse PDF for a named recipient from Pharos API data plus web and X research. Use at month end. Not for the daily digest or Telegram pulse.
---

Run `npm run editorial:prompt -- --register weekly` for the Weekly synthesis register, applied to a month.

# Stablecoin Pulse Report

A concise, actionable monthly read of the stablecoin market: page 1 is the pulse (KPIs, TL;DR, top movers with their causes, launches, depegs and incidents, market-wide signals, what to watch); page 2 is the evidence annex with linked sources. The value is the **why**: "PYUSD +25%" is noise; "PYUSD +25%, half of it from its Aave/Arc integration" is the product.

Read [editorial-rules.md](references/editorial-rules.md) before writing copy, [research-briefs.md](references/research-briefs.md) before dispatching research, and [layout.md](references/layout.md) before building.

## Inputs

- Window end: the fetch time (UTC), with a rolling 30-day window matching Pharos `circulatingPrevMonth`. The fetcher has no historical-end option; run it on the last days of the month or the 1st of the next, and use `window` in `<dir>/data/market.json` for the actual dates.
- Month label (e.g. `October 2026`) and the recipient name, supplied by the user for each run and passed to the builder as `--partner`. There is no default. The repository is public: the name stays in ignored scratch and never enters a tracked file, commit, issue or PR.
- Work directory `<dir>`: `agents/<YYYY-MM-DD>-pulse-report/` (ignored scratch). Prior months live in sibling `agents/*-pulse-report/` directories; reuse the previous `content.json` as the structural starting point, never its facts.

Prerequisites: `PHAROS_API_KEY` in the process environment or root `.env.local` (environment wins; report the name only if missing); Playwright Chromium or Google Chrome; Poppler (`pdfinfo`, `pdftoppm`) optional. X research needs live X search (see research-briefs.md).

## Workflow

### 1. Pull data

Use the supported repository Node runtime (`>=24.16 <27`) with workspace dependencies installed, including `tsx`; the fetcher imports canonical shared TypeScript supply helpers. The npm shortcut is `npm run pulse:fetch -- --out <dir>`.

```bash
node --import tsx scripts/maintenance/pulse-report/fetch-pulse-data.mjs --out agents/<YYYY-MM-DD>-pulse-report
```

Read `<dir>/data/brief.md` and verify [headline and chart coverage](references/editorial-rules.md#data-authority) against the raw digest archive before using the figures. Before any research, list the candidate stories: the top gainers and losers by USD, material percentage movers, chain shifts, flagged single mints or burns (`large-mints.json`), unit-versus-price splits (`unit-moves.json`), and depegs. Resolve identity collisions and check each candidate against [Data Traps](references/editorial-rules.md#data-traps) before dispatching research.

### 2. Research in one parallel batch

Split the candidate stories into the five clusters in research-briefs.md. When delegation is available, dispatch one web researcher and one X scout per cluster together in a single batch (ten agents), all reading `<dir>/data/brief.md`. For pay-per-post X search tools, tell the user the expected billed call count and get a go-ahead before dispatching scouts (otherwise run web-only); when X search is bundled with an authorized model, still keep scouts to the focused call cap. Preflight X search with a control query first; if unavailable, run web-only and state "X unavailable" in the handoff. Without delegation, perform the research and skeptical review sequentially and disclose that review was not independent. Save every result verbatim to `research/<Agent>.md` (or named sequential-pass notes).

### 3. Write `content.json` and dry-run fit

The orchestrator writes the copy; do not delegate synthesis. Follow the schema and character budgets in layout.md and the evidence ladder in editorial-rules.md. Every number must trace to `data/` or a cited source; every causal claim must match its evidence strength. Run a dry-run [layout build](references/layout.md#build) once `content.json` is drafted so page fit, editorial-style preflight, and URL provenance advisories are resolved before fact-checking.

### 4. Fact-check

Dispatch one independent read-only reviewer when available (prompt in research-briefs.md) over the fit-checked `content.json`, `data/`, and `research/`; otherwise use the disclosed sequential review. Apply every accepted fix yourself; re-verify disputed numbers against `data/` rather than choosing between agents.

### 5. Build and inspect

Run the [layout build command](references/layout.md#build) from the repository root after applying any fact-check edits.

The build fails on hard editorial policy (`weekly` register) violations, layout overflow (printing per-section and per-block height diagnostics), or a page count other than two, and logs style, mechanical, and URL-provenance advisories into `out/build-info.json`. After balancing annex columns, the builder renumbers annex badges row-major so visual order stays sequential. Check stdout for the PNG path: `pdftoppm` output is the rasterized PDF, while the fallback Playwright screenshots are HTML previews and do not prove the PDF. Open `out/page-1.png` and `out/page-2.png` and inspect them visually: no clipping, collisions, split `−$` amounts, or orphaned heading words. Fix fit by trimming copy, never by shrinking type below the documented minimum.

## Completion Report

Report the PDF path, the three to five headline findings, drivers that remain unexplained ("no source names…"), data caveats that shaped the copy, the fact-check verdict and fixes applied, X search spend if known, and which agents or models ran. Do not commit or publish the report unless asked; it lives in ignored scratch.
