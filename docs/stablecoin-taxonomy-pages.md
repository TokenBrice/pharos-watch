# Stablecoin Taxonomy Pages

Static `/stablecoins/**` is the crawlable cohort family: directory plus peg, backing, governance, infrastructure and freeze-control axes. Membership/count/order are checked-in metadata facts; current measurements come from embedded live tables. This is not another Screener.

## Route Shape

`src/lib/stablecoin-taxonomy.ts` owns models, axis hub config and `ALL_STABLECOIN_TAXONOMY_PAGES`; `src/lib/peg-taxonomy.ts` owns peg pages. Routes under `src/app/stablecoins/` use shared taxonomy hub/static-slug factories. Generate exact params from models and `notFound()` unknown slugs, never empty fallback cohorts.

Peg has no `/stablecoins/peg/` hub. Peg slugs directly share `/stablecoins/` with backing/governance/infrastructure axis segments, so collisions are forbidden. Slug/href helpers in `stablecoin-taxonomy-urls.ts` and `peg-landing.ts` are authority; callers must not hand-build URLs or copy a generated route matrix.

[`/stablecoins/freeze-free/`](https://pharos.watch/stablecoins/freeze-free/) is a static table of active, non-fund stablecoins with a reviewed No verdict under [the FreezeWatch decision procedure](./blacklist-tracker.md#freezewatch-decision-procedure). Pharos found no direct holder-freeze control and did not establish upstream freeze exposure for more than 50% of reserves. Exposure may be at or below that threshold, or incomplete reserve evidence may leave the share unresolved. [The registry helper](../src/lib/freezewatch-subhubs.ts) flags low-confidence or unresolved reviews in the table. Each row links to the coin’s Safety Score and Reserves sections. Dated grades and their publication date display only from a current publication whose accepted generation matches the served generation. Provisional grades keep their qualifier.

## Cohort Membership

Cohorts derive from active registry (peg uses its client mirror). Peg cohorts apply the listing-class predicate (listing policy 2.0): tokenized funds are not peg members, so they never set a peg hub's count, title, top coins, live table rows or Cohort Summary denominators. The server cohort (`PEG_TAXONOMY_PAGES`), the hydrated table (`PegLandingClient` passes `CLIENT_ACTIVE_ALL_STABLECOIN_IDS` as `StablecoinFilteredTable` `eligibleIds`, which bounds rows, the cohort count and the Global Share denominator) and the peg hub social card read the same predicate. Active funds on the peg move to `trackedFunds`, listed after the at-a-glance table in a labelled "Tracked tokenized funds … excluded from this stablecoin cohort" footnote that keeps their dossier links (`CETES` on `/stablecoins/mxn/`). Backing, governance and infrastructure cohorts keep the full active registry. The homepage peg chips read the same split: the generated `ACTIVE_PEG_CURRENCY_COUNTS` (`pegCoinCount()`) excludes tokenized funds, so each chip matches the hub it links to. `StablecoinFilteredTable` judges Market Cap and Global Share completeness against the eligible registry IDs, so a row the API response omits leaves the subtotal incomplete exactly like an unavailable supply; an explicit zero counts as observed. Any pre-launch/quarantine/delist/freeze transition can rewrite membership/count/title without a route edit. The A–Z directory deliberately uses tracked client registry so non-active profiles remain discoverable. On `/stablecoins/` the peg axis lists `PRE_LAUNCH_PEG_TAXONOMY_PAGES` after the active pegs, each badged `upcoming` with its pre-launch count; those hubs join the taxonomy ItemList but never the axis's active universe line.

Empty handling is asymmetric: backing filters empty cohorts out of static params/hub/sitemap; governance and infrastructure retain empty indexed pages. Removing their last member is therefore a content decision. Peg routes require active members, with one exception: a peg whose tracked coins are all pre-launch gets a pre-launch-only hub once it has `PRE_LAUNCH_HUB_MIN_COINS` (2) of them (owner decision D3; `OTHER` never qualifies). The client-projection generator owns that list (`PRE_LAUNCH_HUB_PEG_CURRENCIES`); `peg-landing.ts` exposes `PEG_HUB_PEGS`/`PEG_HUB_SLUGS` for the route, sitemap, inventory and `buildPegLandingUrl()`, while `ACTIVE_PEGS`/`PEG_SLUGS` and `PEG_TAXONOMY_PAGES` stay active-only for market, chain and search consumers. A pre-launch-only hub renders its upcoming list in place of the live table, omits Compare/Alerts actions, the chip directory and the live-risk "How to use this directory" guide (its upcoming cards link every member), and never claims a risk ranking; it gains the live table when a member becomes active. Axis hubs sort by descending membership, not authored release order.

The embedded table's `page.filterTag` must match `shared/lib/filter-tags.ts` for exactly those members. A nonzero static cohort with an empty live table is not acceptable drift.

## Titles And Authored Copy

Discuss VAR using the asset's variable reference. Apply NAV terminology to NAV assets.

`buildCohortTitle()` owns count interpolation and the 61-character budget for backing, governance and infrastructure titles (compaction drops `Infrastructure`). Peg titles have a 51-character core limit: fiat titles include the ISO code, one-coin hubs lead with the tracked symbol, Variable uses its uncoded label, and Gold/Silver use `{Metal} Stablecoins and Tokenized {Metal}`. Pre-launch-only hubs name upcoming launches—or split `{launched} Launched, {count} Upcoming` when launched-awaiting-tracking coins exist.

Description serves metadata/hub blurb and the one-line instrument-header deck; intro (plus the peg risk summary) is visible explanation folded under "About … stablecoins" but still server-rendered. Peg intro/context is authored in `peg-landing.ts`, while top coins/risk composition derive from registry; each authored sentence renders once per page. Edit authored halves rather than generated sentences. Shared classification owns labels, tags and symbols.

The `/stablecoins/` hub leads with five browse axes (peg currency, backing, governance, shared infrastructure, and freeze control—linking `/freezewatch/` and `/stablecoins/freeze-free/`) above the A–Z `Stablecoin list` (`#stablecoin-profile-directory-heading`), which lists active profiles in A–Z cards plus non-active lifecycle records folded below. Each axis states the universe its counts add up to in visible text and ItemList JSON-LD: peg and freeze-control hubs cover active stablecoins only (freeze-control: reviewed-negative non-funds), backing and governance cover active stablecoins and tokenized funds, and infrastructure members can sit in several cohorts.

Governance scope lives in `GOVERNANCE_CONTENT`: the `decentralized` cohort's base title is `Decentralized Stablecoins`, its description names Pharos's DeFi governance cohort, and its folded intro states that this classification does not imply every control, reserve, or redemption route is decentralized. The count interpolation, filter tag and member projection stay as computed.

Cohort pages lead with data: header (title, deck, Compare leaders/Alerts actions, folded intro), then the live Cohort Summary KPI strip (`Market Cap`, `Global Share`, `Median Grade`, `Top-3 Concentration`, derived from the full unfiltered cohort with null-safe unavailable handling) plus inline coin search and the live table, then the static directory, linked directories and axis-aware related hubs. The live table opens in Safety grade order, best first, so the "Ranked by Risk" title is true; phones keep that order through each row's risk summary. The market-cap directory keeps its own default. Each row leads with its highest exceptional state (`CoinStateChip`). Related-hub cards show only the hub title, which already carries the count. Keep the table in the first desktop viewport; crawlable context belongs below it or in the fold, not above it.

Peg hub descriptions name up to four non-wrapper members in registry order. The Brazilian real description uses four editorial examples drawn from the active cohort. A wrapper-only hub names its tracked asset.

Peg hubs render the following sections below the live table through the shell's `staticSections`. [Peg hub content](../src/lib/peg-hub-content.ts) owns the dated table projection.

- **At a glance.** The table shows registry facts, reviewed reserve engagement and period end, dated Safety Score and dated supply rank. Unrecorded launch years and chain counts read "Not recorded". EUR, GBP and CHF include MiCA status from the compliance sidecar. Reserve engagement labels use `getProofOfReservesStyle()`. Scores pass the Safety Scores preview admission contract and require a current publication whose accepted generation matches the edition identity. The Safety caption uses `displayProjection.safety.publishedAtSec`. On `/stablecoins/brl/`, when `wBRL`, `BRZ` and `BRL1` are all active with cited links, an inline `wBRL vs BRZ vs BRL1` (`#brl-comparison`) block adds per-coin redemption/backing guidance, Polygon overlap, adoption/liquidity pointers, and a live 3-way `/compare/` link.
- **Supply rank.** The table joins `top-stablecoins` by canonical registry ID and orders the full active, non-fund cohort by comparable circulating USD supply before displaying up to 24 members. The supply caption uses `top-stablecoins._meta.asOfISO` and reports comparable observations against the eligible cohort count. Complete observed zero is ranked. Unavailable supply, unknown coverage and partial amounts show a dash and sort after ranked rows. The directory links every cohort member outside the displayed set. The dated and physical-delivery tables show the mobile swipe hint.
- **Head-to-head comparisons:** every `STATIC_COMPARISON_PAGES` brief whose two coins are both cohort members, anchored by its `{A} vs {B}` short title in registry pair order, plus a `/compare/` link; past 12 pairs the rest fold behind a disclosure (still in the HTML). Omitted when no pair qualifies.
- **Upcoming {peg} stablecoins:** same-peg pre-launch profiles with phase and current target ("no target date set" when the registry has none), plus a link to `/upcoming/`. Coins already launched but awaiting admissible data (`isLaunchedAwaitingData`) partition below that grid under `Launched (awaiting tracking)` (`h3`, or `h2` as the section heading when no truly upcoming coin remains, omitting the `/upcoming/` description), showing `Launched · since <launchDate>` (or `launch date not recorded`) and staying excluded from pre-launch hub upcoming counts/badges.
- **Former {peg} stablecoins:** the merged cemetery for the peg, newest death first. Frozen coins link their archived profile; curated records link their `/cemetery/#<id>` anchor. Beyond 24 entries the rest fold behind a disclosure.
- **FAQ.** Prerendered questions share their answers with FAQPage JSON-LD: active peg hubs render three questions explaining their scope, supply rank and evidence, while pre-launch-only hubs render 2–4 conditional launch/tracking questions via `getPegLaunchFaq`.

The gold and silver peg pages add a static "Physical delivery terms" table directly under the live table (`src/components/liquidity/physical-delivery-terms-table.tsx`). Rows come from cohort members whose reviewed `REDEMPTION_BACKSTOP_CONFIGS` route has metal-matched `physicalCommodityDelivery`: metal per token, minimum delivery, bar class, vaults, eligibility and review date, with `physicalToUsd` supplying the lot, bar and vault terms. A route past its `physicalToUsd.reviewExpiresAt`, or whose route review is older than the shared reviewed-evidence budget, is omitted; terms a route does not record read "Not recorded".

## Crawlability

`src/lib/public-route-inventory.ts` projects hubs/cohorts into sitemap; exact-inventory tests are the gate. Shared shell emits member ItemList and DefinedTerm (cohort tag, or peg currency, with parent axis defined-term set); hubs emit cohort-link ItemLists.

Related links connect existing peg hubs within regional or metals peer groups, including eligible pre-launch hubs. Regime and taxonomy links also appear where applicable.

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
