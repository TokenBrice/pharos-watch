# Stablecoin Taxonomy Pages

Static `/stablecoins/**` is the crawlable cohort family: directory plus peg, backing, governance and infrastructure axes. Membership/count/order are checked-in metadata facts; current measurements come from embedded live tables. This is not another Screener.

## Route Shape

`src/lib/stablecoin-taxonomy.ts` owns models, axis hub config and `ALL_STABLECOIN_TAXONOMY_PAGES`; `src/lib/peg-taxonomy.ts` owns peg pages. Routes under `src/app/stablecoins/` use shared taxonomy hub/static-slug factories. Generate exact params from models and `notFound()` unknown slugs, never empty fallback cohorts.

Peg has no `/stablecoins/peg/` hub. Peg slugs directly share `/stablecoins/` with backing/governance/infrastructure axis segments, so collisions are forbidden. Slug/href helpers in `stablecoin-taxonomy-urls.ts` and `peg-landing.ts` are authority; callers must not hand-build URLs or copy a generated route matrix.

## Cohort Membership

Cohorts derive from active registry (peg uses its client mirror). Peg cohorts apply the listing-class predicate (listing policy 2.0): tokenized funds are not peg members, so they never set a peg hub's count, title, top coins, live table rows or Cohort Summary denominators. The server cohort (`PEG_TAXONOMY_PAGES`), the hydrated table (`PegLandingClient` passes `CLIENT_ACTIVE_ALL_STABLECOIN_IDS` as `StablecoinFilteredTable` `eligibleIds`, which bounds rows, the cohort count and the Global Share denominator) and the peg hub social card read the same predicate. Active funds on the peg move to `trackedFunds`, listed after the at-a-glance table in a labelled "Tracked tokenized funds … excluded from this stablecoin cohort" footnote that keeps their dossier links (`CETES` on `/stablecoins/mxn/`). Backing, governance and infrastructure cohorts keep the full active registry. The homepage peg chips read the same split: the generated `ACTIVE_PEG_CURRENCY_COUNTS` (`pegCoinCount()`) excludes tokenized funds, so each chip matches the hub it links to. `StablecoinFilteredTable` judges Market Cap and Global Share completeness against the eligible registry IDs, so a row the API response omits leaves the subtotal incomplete exactly like an unavailable supply; an explicit zero counts as observed. Any pre-launch/quarantine/delist/freeze transition can rewrite membership/count/title without a route edit. The A–Z directory deliberately uses tracked client registry so non-active profiles remain discoverable. On `/stablecoins/` the peg axis lists `PRE_LAUNCH_PEG_TAXONOMY_PAGES` after the active pegs, each badged `upcoming` with its pre-launch count; those hubs join the taxonomy ItemList but never the axis's active universe line.

Empty handling is asymmetric: backing filters empty cohorts out of static params/hub/sitemap; governance and infrastructure retain empty indexed pages. Removing their last member is therefore a content decision. Peg routes require active members, with one exception: a peg whose tracked coins are all pre-launch gets a pre-launch-only hub once it has `PRE_LAUNCH_HUB_MIN_COINS` (2) of them (owner decision D3; `OTHER` never qualifies). The client-projection generator owns that list (`PRE_LAUNCH_HUB_PEG_CURRENCIES`); `peg-landing.ts` exposes `PEG_HUB_PEGS`/`PEG_HUB_SLUGS` for the route, sitemap, inventory and `buildPegLandingUrl()`, while `ACTIVE_PEGS`/`PEG_SLUGS` and `PEG_TAXONOMY_PAGES` stay active-only for market, chain and search consumers. A pre-launch-only hub renders its upcoming list in place of the live table, omits Compare/Alerts actions, the chip directory and the live-risk "How to use this directory" guide (its upcoming cards link every member), and never claims a risk ranking; it gains the live table when a member becomes active. Axis hubs sort by descending membership, not authored release order.

The embedded table's `page.filterTag` must match `shared/lib/filter-tags.ts` for exactly those members. A nonzero static cohort with an empty live table is not acceptable drift.

## Titles And Authored Copy

Discuss VAR using the asset's variable reference. Apply NAV terminology to NAV assets.

`buildCohortTitle()` owns count interpolation and 61-character budget; its only compaction fallback drops Infrastructure. Backing/governance overflow has no broad automatic fallback: choose fitting base titles. Currency peg titles (and so the h1) carry the ISO code, `{Name} ({CODE}) Stablecoins: {N} Tracked, Ranked by Risk`, dropping `, Ranked by Risk` when the 61-character budget requires it; Gold, Silver and CPI keep their uncoded titles, and pre-launch-only hubs use `{N} Upcoming Launches Tracked`. Counts must not become literals in docs/fixtures.

Description serves metadata/hub blurb and the one-line instrument-header deck; intro (plus the peg risk summary) is visible explanation folded under "About … stablecoins" but still server-rendered. Peg intro/context is authored in `peg-landing.ts`, while top coins/risk composition derive from registry; each authored sentence renders once per page. Edit authored halves rather than generated sentences. Shared classification owns labels, tags and symbols.

The `/stablecoins/` hub leads with the four browse axes (peg currency, backing, governance and infrastructure) above the A–Z `Stablecoin list` (`#stablecoin-profile-directory-heading`), which lists every tracked profile, non-active lifecycle records included, so it is directory navigation rather than an active-only market-cap ranking. Each axis states the universe its counts add up to, derived from its members, in the visible text and the ItemList JSON-LD description: peg hubs cover the active stablecoins only, while backing and governance hubs cover the active stablecoins and tokenized funds; infrastructure members can sit in several cohorts.

Governance scope lives in `GOVERNANCE_CONTENT`: the `decentralized` cohort's base title is `Decentralized Stablecoins`, its description names Pharos's DeFi governance cohort, and its folded intro states that this classification does not imply every control, reserve, or redemption route is decentralized. The count interpolation, filter tag and member projection stay as computed.

Cohort pages lead with data: header (title, deck, Compare leaders/Alerts actions, folded intro), then the live Cohort Summary KPI strip (`Market Cap`, `Global Share`, `Median Grade`, `Top-3 Concentration`, derived from the full unfiltered cohort with null-safe unavailable handling) plus inline coin search and the live table, then the static directory, linked directories and axis-aware related hubs. The live table opens in Safety grade order, best first, so the "Ranked by Risk" title is true; phones keep that order through each row's risk summary. The market-cap directory keeps its own default. Each row leads with its highest exceptional state (`CoinStateChip`). Related-hub cards show only the hub title, which already carries the count. Keep the table in the first desktop viewport; crawlable context belongs below it or in the fold, not above it.

Peg hubs add four static, registry-only sections between the live table and the directory (`src/lib/peg-hub-content.ts`, `src/components/taxonomy/peg-hub-sections.tsx`, mounted through the shell's `staticSections`):

- **At a glance:** name, symbol, backing, governance, reviewed freeze capability, launch year, registry chain count and, on EUR/GBP/CHF, MiCA status from the compliance sidecar. No live number, so it carries no freshness claim; a missing launch date or chain list reads "Not recorded", never 0. It shows the first 24 members in registry order and states that bound; the chip directory then lists only the members past that bound, so it appears only on hubs with more than 24 members. It and the physical-delivery table show the table viewport's mobile swipe hint.
- **Head-to-head comparisons:** every `STATIC_COMPARISON_PAGES` brief whose two coins are both cohort members, anchored by its `{A} vs {B}` short title in registry pair order, plus a `/compare/` link; past 12 pairs the rest fold behind a disclosure (still in the HTML). Omitted when no pair qualifies.
- **Upcoming {peg} stablecoins:** same-peg pre-launch profiles with phase and current target ("no target date set" when the registry has none), plus a link to `/upcoming/`. Coins already launched but awaiting admissible data (`isLaunchedAwaitingData`) render below that grid under the existing `Launched – not yet tracked` heading, without its `/upcoming/` description paragraph; when no truly upcoming coin remains, that heading is the section heading.
- **Former {peg} stablecoins:** the merged cemetery for the peg, newest death first. Frozen coins link their archived profile; curated records link their `/cemetery/#<id>` anchor. Beyond 24 entries the rest fold behind a disclosure.

The gold and silver peg pages add a static "Physical delivery terms" table directly under the live table (`src/components/liquidity/physical-delivery-terms-table.tsx`). Rows come from cohort members whose reviewed `REDEMPTION_BACKSTOP_CONFIGS` route has metal-matched `physicalCommodityDelivery`: metal per token, minimum delivery, bar class, vaults, eligibility and review date, with `physicalToUsd` supplying the lot, bar and vault terms. A route past its `physicalToUsd.reviewExpiresAt`, or whose route review is older than the shared reviewed-evidence budget, is omitted; terms a route does not record read "Not recorded".

## Crawlability

`src/lib/public-route-inventory.ts` projects hubs/cohorts into sitemap; exact-inventory tests are the gate. Shared shell emits member ItemList and DefinedTerm (cohort tag, or peg currency, with parent axis defined-term set); hubs emit cohort-link ItemLists.

Keep legacy protocol-lineage redirects to infrastructure and out of sitemap. Directory/cohort discovery flows through footer hub, command palette and in-page links including homepage/Alt-Pegs, not individual primary-nav entries. Route lists belong to model projection, not a second doc index.

`public/_redirects` sends `/stablecoins/dola-inverse-finance/` to its singular profile and the retired `/stablecoins/backing/algorithmic/` cohort to the backing hub with 301s, including slashless aliases before dynamic rules.

## Adding A Cohort Or Peg Slug

This adds indexed content, not just enum data:

1. Extend the owning enum; generated active peg currencies still derive from active registry during bootstrap.
2. Add the canonical slug map and confirm no peg/axis collision.
3. Author the matching taxonomy content or peg intro/context and check rendered title budget.
4. Verify shared filter-tag assignment matches members, including lifecycle/empty-cohort effects.
5. Run taxonomy hub and exact sitemap suites and regenerate sitemap dates for new routes. `src/app/stablecoins/__tests__/taxonomy-hub-pages.test.tsx` and `src/app/__tests__/sitemap-frozen.test.ts` own those checks.

## Update Rules

Update this contract for membership asymmetry, slug/title/authoring boundaries or indexing/schema changes. Generated route/coin rosters and currency-addition diaries stay out. Related owners: [Alt-Pegs](./alt-pegs-page.md), [Classification](./classification.md), [Architecture](./architecture.md).
