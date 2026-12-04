# Alt-Pegs Page

Public `/alt-pegs/` (H1 and navigation label **Non-USD Pegs**) explains growth/structure beyond dollar pegs and links crawlable [peg taxonomy](./stablecoin-taxonomy-pages.md) cohorts. It is not a second Screener. `src/app/alt-pegs/` owns shell/client/chart; `shared/lib/alt-peg-snapshot.ts` (`buildNonUsdMarketSnapshot`) is the one current-snapshot reducer, shared by the page (`src/lib/alt-peg-market.ts` adds labels, links and colours) and the compatibility numerical Worker card. Shared tables reuse ordinary peg/liquidity/report-card overlays; no dedicated Worker endpoint is needed while existing joins suffice.

## Route Shape

Canonical remains `/alt-pegs/`. Order: instrument header (deck, Share; no methodology line, as no versioned methodology exists) → static `Non-USD stablecoins by region` summary → hero → atlas → peg ranking → coin table → share and cohort history → footer (source, cadence, MiCA link) → static `Peg directories` section → three-question FAQ (with FAQPage JSON-LD) → site footer. The directory renders from `PEG_HUB_PAGES` through the client feature page's `afterClient` slot, so every non-USD hub link ships in the initial HTML and survives initial loading, hydration and a failed stablecoin read; it is outside the client's own loading/error branches. `?peg=<code>` is the ranking's and table's shared peg filter (unknown or USD values are ignored). Focused `view=focused`, `chart=share|cohorts`, `range=7d|30d|90d|1y|all` are shareable views, not separate canonical pages. Closing focus preserves range even for hydrated deep links. Share all means all currently loaded endpoint-window points, not unlimited history. Both history cards default one year with a one-line caption; unit, denominator, provenance, coverage start and (for share) cadence sit in a "How this series is built" fold.

## Data Contract

The hero beam is the core non-USD market cap (`altMarketCap`); while any non-USD member lacks supply or is absent from the list (counted as unavailable, as the homepage reducer does) its label reads "known subtotal, partial" and an amber `Partial supply` chip carries reason `supply-unavailable`. The universe chip names the computed count ("N non-USD of {UNIVERSES.core.count}" core). Supporting facts are the provider-wide share of all stablecoins (dated by its latest sample, never "current"), its 1-year change, and the peg count. The cohort-mix bar (commodity pegs, then currency/index pegs) is hatched and labelled when shares are withheld, never empty. The ranking, coin table and hero all read the core universe, so counts agree; non-core coins stay reachable through dossiers and the Screener. Ranks print only when every member reports supply. Cohort figures use one rounding (`formatCurrency(…, 1)`; shares through `formatNonUsdShare`, one decimal and `<0.1%` for a nonzero sliver). A `?peg=` code with no core coins is ignored rather than producing an empty table.

The regional summary renders through the `beforeClient` slot from `PEG_HUB_PAGES`: route-local reading groups (with an `Other pegs` catch-all, so an unmapped hub is never dropped) each carry an authored note and link every non-USD hub with its hub-title count of listed active stablecoins, or `Upcoming` for pre-launch-only hubs. Those counts include variants, unlike the core-universe hero and ranking; the summary carries no supply, share or growth figures.

`Peg directories` is complete registry navigation, not a market snapshot: it lists every non-USD hub in `PEG_HUB_PAGES` projection order, including pre-launch-only hubs visibly marked `Upcoming`, with no counts, market caps, growth, grades or other numeric claims. The live ranking and coin table keep the active-only market projection, so the two surfaces may repeat destinations once data loads. An empty projection omits the whole section.

Current aggregation admits each `CLIENT_CORE_AGGREGATE_ACTIVE_IDS` member once and joins active client metadata before non-USD classification. API stablecoin rows do not directly carry pegCurrency. Never aggregate all catalog rows or infer peg from ticker.

Supply uses nullable helpers: absent/empty/invalid is unavailable, finite zero is measured. Snapshot/cohort rows disclose observed/unavailable counts with known subtotals. No observed member means no numeric cap; incomplete denominators withhold shares. A recorded partial-chain remainder (a guard publishing `partialCoverage`) stays in the known subtotal but is not a complete observation, so it withholds shares like an unavailable member; a chain gap below the guard's 2% materiality bound removes nothing from the published aggregate and withholds nothing here (Pricing v6.78). Partial cohorts remain visible with coverage. Atlas unknown markers are neutral, distinct from zero-floor size, with explicit accessible unavailable labels. Atlas cohort counts, subtotals and completeness come from the full core non-USD census, including omitted API rows and members without a plotted logo; ranks require every non-USD census member to report complete supply, and an incomplete cohort withholds coin shares.

The asset table reads scores from the compact DEX table projection (`useDexLiquidityTable`), not the full pool-detail map; missing scores remain unavailable and observed zero stays numeric. Each coin-table row leads with its highest exceptional state (`CoinStateChip` from `useCoinStates`, the shared directory-table slot), so an off-peg or halted coin never ranks unmarked.

### Permanent Series Boundary

Non-USD share uses the date-effective tracked core denominator and requires the associated coverage floors. Independent cohort history has its own source perimeter.

Current core-universe aggregates and historical provider-wide series are different populations. `useStablecoinCharts()` plus selected Worker-reconciled structural supply overlays supplies cohort history. Never append a current core sum to that history; no shadow core-history tail is implied. Latest history is dated provider-wide sample, not current core cap.

Cohort history starts alongside the current stablecoin query, before the page's current-market loading return. Its mounted chart reuses the same canonical query key and producer-cadence options; there is no second history cache or polling policy.

`useNonUsdShare()` non-commodity history includes currency-linked and other non-commodity pegs, not pure fiat only. Numeric cohort/share observations are required; malformed data is unavailable, not zero. Coverage uses `interior-gap-prior-value`: observed value over observed plus prior-value estimates for missing core assets, including trailing holes. This cannot census assets with no history. Existing endpoint publication floors remain producer-owned. Headline/tooltips/tables/annual changes qualify partial or unknown coverage.

A peg joins the series and total from its first bucket in the provider history, valid or not; earlier tooltip and table entries are omitted, and Other appears only once a minor peg starts. From then on, omitted/null/malformed buckets stay chart gaps and Unavailable cells and withhold dependent totals; explicit zero remains zero. Grouping thresholds use each cohort's latest observed value, never fabricated simultaneous readings.

### Clocks And Failure

Share/history hooks independently retain producer metadata and age budgets. Share health reaches the page banner; cohort history owns its notice. The banner also ages the peg-summary, DEX-liquidity and report-card generations behind the table's Peg, Liquidity, Grade and Mint-control columns, at their shared presets. HTTP receipt never renews producer generation. Share headline/accessible name uses latest included sample date, separately from coverage start/receipt, and retained history never says Current share.

Initial stablecoin failure without usable snapshot replaces the page. Failed refresh retains atlas/table/history with saved-data notices and retry. The atlas coin layer keeps retained positions (including partial, unavailable-supply and observed-zero marks) through a failed refresh: its loading overlay is reserved for the first read without assets and its unavailable overlay for settled absence. The fullscreen dialog renders the shared stablecoins `StaleDataBanner` so material staleness is visible there; the default view relies on the page banner. Published peg-summary deviation owns text/severity; raw price refresh does not create a second deviation measurement.

## Atlas And Drill-down

The atlas follows the theme through scene tokens in `peg-hero.css`: light mode draws the map on the page ground; dark mode keeps a night sea with land lifted clear of it. Every mark is a coin: position is its peg's home (`PEG_ANCHORS`; the overlap pass never moves a coin more than `PEG_HOME_RADIUS_PX` from it, so a crowded home stacks smaller emblems on top instead of spilling onto another continent), size is market cap on one sqrt scale (map and shelf only differ in ceiling, stated in the size key), the ring is the peg hue, and a dashed ring marks unavailable supply. The atlas syncs bidirectionally with `?peg=`: clicking an active country territory, off-map shelf label, or currency-region chip toggles the peg filter and highlights matching territories/emblems (and selecting a peg in the ranking highlights the atlas and reveals an active clear chip in the atlas header). Pegs without a territory (gold, silver, CPI, unmapped currencies) stand on a shelf above the map in market-cap order; no core non-USD coin with a logo is left off the atlas. There is no starfield, halo, ray or orbit. Phones get the atlas behind a "Show map" disclosure with horizontally pannable 44px touch targets. Geographic/commodity/index markers use shared peg labels/anchors, never a local Other catch-all for supported currencies. The asset table is the equivalent inspection surface. Expand/fullscreen are progressive presentation and do not rewrite route query state. `public/maps/world-countries.svg` is generated with `npm run build:world-map`. The ranking shows the top eight pegs and folds the rest behind native details ("Show all N pegs"); each row filters the table and links its peg page.

The marker census starts with the core non-USD registry, using registry names, symbols and logos before joining nullable API supply by ID. Omitting a member from a non-empty response is equivalent to an explicit unavailable bucket: its logo remains at the existing unavailable size. Members without logos remain unplotted, but still contribute to cohort counts, known subtotals and completeness; rendering admission never becomes the denominator.

## Share Card

Canonical metadata and the ordinary Share menu use the generated immutable evergreen `/og/v2/` preview, not a live total or peg-share image ([OG images](./og-images.md#1-route-cards)). The retired `/api/og/page/alt-pegs` card now answers a permanent redirect to that image ([OG images](./og-images.md#8-dynamic-worker-cards-apiog)); legacy `/og-alt-pegs.png` now 301-redirects to its permanent R2 `/og/v2/` identity ([OG images](./og-images.md#orphans-intentional)) and is not this page's selection.

## Crawlability And Discoverability

Keep indexability, sitemap and shared nav/command palette/LLM-index discovery. The H1 matches the navigation label (Non-USD Pegs); the canonical path is unchanged. All cohort hrefs derive from shared taxonomy, not route-local templates or copied route lists.

## Homepage Integration

[Homepage](./homepage.md) may tease non-USD share and link `/?peg=fiat-non-usd-peg#home-alt-rankings`; `/alt-pegs/` remains the snapshot/history/crawlable-drill-down owner. Component order and atlas anatomy belong to source.

## Update Rules

Change nullable populations, history boundaries, producer clocks, focused URL and crawlability contracts with their source/tests. Source/data-owner changes update architecture and affected homepage/taxonomy references. Layout changes do not require a second component inventory here.
