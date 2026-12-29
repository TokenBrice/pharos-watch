---
name: stablecoin-pulse-report
description: Build a monthly Stablecoin Pulse PDF. Use for month-end partner reports. Not for daily or Telegram digests.
metadata:
  paths: "scripts/maintenance/pulse-report/*.mjs"
---

# Stablecoin Pulse Report

Explain monthly moves and their causes on page one, with linked evidence on page two. Run `npm run editorial:prompt -- --register weekly` and apply the weekly synthesis register to the month.

## Inputs

Get a month and named recipient for `--partner` each run. Keep their name exclusively in ignored scratch `<dir>` = `agents/<YYYY-MM-DD>-pulse-report/`. Reuse prior `content.json` structure only. Use supported Node, installed dependencies including tsx, Chromium or Chrome and optionally Poppler. Require `PHAROS_API_KEY` from environment then root `.env.local`. Report only its name if absent.

## Workflow

1. Run `npm run pulse:fetch -- --out <dir>` at month end or next month's first day. Use the actual rolling 30 UTC days from `<dir>/data/market.json` (`circulatingPrevMonth`, no historical end). Verify [headline and chart coverage](references/editorial-rules.md#data-authority) against raw digests. From `<dir>/data/brief.md`, list USD and percentage movers, chain shifts, large mints/burns, unit versus price changes and depegs. Resolve identities and [data traps](references/editorial-rules.md#data-traps) first.
2. Follow [research briefs](references/research-briefs.md). Preflight X with a control and cap calls. Get approval for estimated paid calls before dispatch. If unavailable, use web only and report “X unavailable”. Dispatch one web researcher and one X scout per cluster together across five clusters. Save results verbatim in `research/<Agent>.md`. Without delegation, research and review sequentially, keeping named notes and disclosing lack of independence.
3. Write `content.json` yourself using [editorial rules](references/editorial-rules.md) and [layout](references/layout.md). Trace every number to data or cited sources and match causal language to evidence. Dry-run the [build](references/layout.md#build). Resolve fit, style and provenance before review.
4. Dispatch the independent read-only fact-checker over copy, data and research when available. Apply accepted fixes yourself. Recheck disputed numbers against data.
5. Rebuild from root. Require two pages and clean editorial and layout checks. Review `out/build-info.json` and inspect both `out/page-1.png` and `out/page-2.png` for clipping, collisions, split amounts and orphaned headings. Check stdout. Only pdftoppm renders prove PDF fit. Playwright previews show HTML. Trim copy, never shrink below minimum type.

## Completion Report

Give PDF path, 3–5 findings, unexplained drivers, caveats, verdict and fixes, X spend if known and participating agents/models. Keep scratch private. Never commit or publish unless asked.
