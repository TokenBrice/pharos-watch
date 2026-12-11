# Portfolio Page

`/portfolio/` is a noindex/follow personal risk workspace, canonical to itself. `src/app/portfolio/page.tsx` provides the static `FeaturePageShell`; route client/model compose shared scoring and `usePortfolio`. Holdings remain client-side; there is no `/api/portfolio` endpoint.

## Data Contract

`useReportCardsV9Table()` supplies accepted grades/pillars/dependencies from the site-only compact representation, never the full report. `buildV9PortfolioProjection()` is the V9-named consumer of current Safety Score outputs, not another asset score. It computes amount-weighted informational aggregate, visual pillar bars (`Backing`, `Exit`, `Economic Control`), and grouped upstream collateral exposure (`dependencyExposure[]` grouped by upstream coin with known USD exposure, `% of book`, contributing holdings, and `Trace on Dependency Map` links to `/dependency-map/?mode=exposure&root=<upstreamId>`). Held publication, missing cards or NR positive holdings make the aggregate unavailable. Pipeline gaps/unavailable pillars leave known-only subtotals with separate USD coverage denominators and dashed unavailable meter tracks, never zero scores; `coverageUsd.excludedIds` names the positive holdings each subtotal leaves out, and the score and pillar labels list them. Portfolio dependency exposure is unavailable, not $0, when a basket link's share is unknown. Observed zero shares stay $0, and unknown-share links still count as routes and carry an explicit unmeasured-route note.

Client-computed Freeze, Governance, Custody, and Peg concentration strips weight holdings by entered USD amounts; unreviewed freeze status or `"unknown"` custody remain disclosed separately as unreviewed shares rather than being coerced to zero or folded into known buckets.

When empty, `/portfolio/` omits the empty hero KPI and surfaces 1-click starter mixes and `Import my Watchlist (N)` (via `useWatchlist()`) above the fold. Adding a holding auto-focuses its USD input, debounces edits smoothly, and displays live `%` weights per row. Loaded portfolios expose outbound `Compare holdings` (`/compare/?coins=...`), `Trace upstream risks` (`/dependency-map/?mode=exposure&root=...`), a compact neutral failure-scenarios callout (after the holdings grade grid and before the Telegram block, fed by build-time `scenarioCoinIds` from `src/lib/failure-scenario-index.ts`, listing only held coins with a published scenario linking to `/stablecoin/<id>/#how-it-breaks` plus an `All scenarios` link to `/learn/scenarios/`, omitted when no holdings match), and `Follow book in Telegram` (reusing `TelegramSubscribeCommand`). Share fallback renders an inline selectable copy input rather than `window.prompt`.

Holdings read the coin exceptional-state ladder through `useCoinStates`, enabled with the report cards ([design rule](./design-language.md#coin-exceptional-state)). Each editor row and grade card shows its top `CoinStateChip`. When any holding has a state, a callout directly below the hero lists those holdings by entered USD amount with each state's specifics, and the hero total says it sums entered amounts at face value, not live prices; amounts are never repriced. Live inputs not yet loaded claim no state.

The holdings editor waits only for URL/local-storage initialization, not report cards. Report cards are enabled only when initialized holdings exist. Pending enrichment has an explicit loading state beside the still-editable holdings; it never implies a zero-risk portfolio.

The first-visit hero, editor and empty state prerender directly after the page header, outside Suspense. The client is imported directly: a dynamic island would move the LCP note into a hidden document-tail segment awaiting a reveal script. One workspace DOM tree survives hydration without a static duplicate or handoff. Before the workspace is parsed, synchronous same-origin `public/portfolio-bootstrap.js` sets `data-portfolio-empty` only when neither a shared URL nor a nonempty stored array exists. CSS defaults to the reserved loading areas until initialization or an explicit first-visit selection, so a blocked or failed script cannot flash an empty workspace for returning/shared visits.

The external script is allowed by the static CSP's `script-src 'self'` and bypasses Pages Functions. It only selects presentation; holdings validation and writeback remain owned by `usePortfolio`. Initialized content no longer depends on the selector.

Critical-CSS extraction temporarily matches `data-portfolio-empty` only on documents containing this bootstrap, then restores the original HTML root. Both first-visit visibility rules must be inline; otherwise the workspace still waits for the asynchronous full stylesheet despite being in the first flush.

Coin options derive from `CLIENT_ACTIVE_STABLECOINS`, excluding every other lifecycle state, not by subtracting cemetery rows. Static logos and local holdings introduce no new server data source.

## Persistence And Sharing

Shared `?p=<encoded-holdings>` takes priority over the local `pharos:portfolio` JSON array. Both discard unknown or noncanonical IDs, reject invalid amounts and merge duplicate holdings. Only deliberate local edits write to storage. A missing key or explicit `[]` starts empty. Failed reads, malformed JSON, non-arrays and nonempty arrays with no usable holdings block writes. Initialization and storage events never write back normalized holdings.

`src/lib/portfolio-storage.ts` applies each edit to the latest stored holdings. Web Locks serialize cooperating writers where available. The fallback rechecks the raw value and retries a changed revision, but localStorage has no atomic compare-and-swap. Same-document notifications and cross-tab storage events make subscribers reread the saved value, so a failed write cannot publish unsaved holdings.

URL edits keep their normalized `?p=` current and consume the `?coins=` handoff without changing localStorage. Local portfolios stay on plain `/portfolio/` and Share builds `?p=` on demand via `shareUrl()`. A mounted `popstate` listener in `usePortfolio` switches ownership on back/forward between a shared entry and the latest local portfolio. Amount inputs reject invalid numeric text on debounce and blur, keeping the last accepted amount. Empty input clears to 0.

The temporary query-free hydration snapshot cannot erase an incoming link. Bootstrap uses actual browser URL until shared URL readiness; rendered holdings and all persistence/writeback wait for initialization. Preserve this barrier when refactoring state ownership. Shared `?p=` holdings stay in the browser URL but are never sent to analytics: GA page-view URLs and referrers are origin+path only ([Privacy](./privacy-page.md#website-analytics)).

## Update Rules

Cover persistence and URL ownership in `src/hooks/__tests__/use-watchlist.test.ts` and codec changes in `src/lib/__tests__/portfolio-codec.test.ts`. Projection changes update `src/lib/safety-score-v9-consumers.ts` and [report-card methodology](./report-cards.md). Shell changes preserve noindex/canonical behavior; route-local module responsibilities and layout order remain source-owned.
