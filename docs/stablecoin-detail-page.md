# Stablecoin Detail Page

Route contract for `/stablecoin/[id]/`, the central per-asset analytics surface.

> **Companion guides** — This hub owns route shape, the client view-model contract, section responsibilities, and infrastructure surfacing. Detailed rules live in four focused companions:
> - [SEO, Metadata, FAQ & Lifecycle Variants](./stablecoin-detail-seo-and-variants.md) — profile FAQ & structured data, metadata/title cohort rules, pre-launch variant, and inactive-profile JS split spike.
> - [Section Layout, Hero & Alerts](./stablecoin-detail-layout-and-hero.md) — section order, responsive ownership, scrollspy/anchors, not-reviewed states, desktop/mobile hero, holder alerts, live depeg outlook, view transitions, and hero passport strip.
> - [Pillar Evidence, Charts & History](./stablecoin-detail-evidence-and-charts.md) — Mint Authority, Mechanism, Access posture, Score construction, Backing KPI, Price Transparency, Reserves, other pillar modules, market/activity/history charts, failure scenarios, and Explore Next.
> - [Worker Fallback, Snapshots & Staleness](./stablecoin-detail-data-and-snapshots.md) — Worker detail fallback strategy, build snapshot hydration, reserve presentation, shared stale banner, and retry behavior.

---

## Route Shape

See also [Profile FAQ and structured data](./stablecoin-detail-seo-and-variants.md#profile-faq-and-structured-data), [Inactive-profile JavaScript split spike](./stablecoin-detail-seo-and-variants.md#inactive-profile-javascript-split-spike), [Metadata](./stablecoin-detail-seo-and-variants.md#metadata), [Pre-launch detail variant](./stablecoin-detail-seo-and-variants.md#pre-launch-detail-variant).

- **Client entrypoint / compositor:** `src/app/stablecoin/[id]/client.tsx` delegates to `src/app/stablecoin/[id]/detail-content.tsx`, which composes the adjacent section-group modules under the same route
- **Yield workbench.** `src/app/yield/coin/page.tsx` hosts the shared per-coin workbench at `/yield/coin/?id=<id>`.
- **Primary hook:** `src/app/stablecoin/[id]/use-stablecoin-detail-view-model.ts`
- **Pure view-model facade:** `src/lib/stablecoin-detail-view-model.ts`
- **View-model owners:** `src/lib/stablecoin-detail-query-view-model.ts`, `src/lib/stablecoin-detail-hero-view-model.ts`, and `src/lib/stablecoin-detail-view-model-types.ts`
- **Section components:** `src/components/stablecoin-detail/*` (shared evidence/card shells live in `src/components/module-shell/*`)

`StablecoinModuleTitle` prefixes each module label with the screen-reader-only symbol, so raw and hydrated headings read `{SYM} {module label}` (e.g. `USDT Reserves`). The visible muted `text-xs text-muted-foreground` logo and ticker start at `md`. On phones the page already identifies the coin. The unique label leads in `text-foreground font-semibold`. Outside the identity provider, labels stay generic. `ContractDeployments` looks up `coinId` in `CLIENT_TRACKED_META_BY_ID` to prefix both literal H2s, otherwise keeping `Contracts`. One in-flow card owns `#contracts`. The rail uses `data-anchor-twin="contracts"`.

The Contracts card previews labeled deployments and keeps a closed `Contract addresses (N)` fold with every exact address in registry order in the in-flow card. Above four deployments, the rail and in-flow layouts offer the same on-demand dialog to search by chain or address, inspect the full match, open the explorer or copy the address. Copy outcomes are announced. An unsuccessful copy exposes the address for manual selection. The rail owns no duplicate fold or ID. A recorded deployment does not imply current support or native issuance.

Secondary taxonomy, case-study, mechanism, compare, AI-policy, Explore peer chips and research-context destinations use `IntentLink`: no viewport prefetch, with prefetch enabled only after pointer hover or keyboard focus. Local passport and safety-rail hash jumps never prefetch the current route. Primary parent/chain navigation keeps its existing policy; anchors and static research links remain crawlable.

`detail-lazy-sections.tsx` imports the seven chart-free evidence modules (`BackingMetricsCard`, `BridgingDeploymentsModule`, `FreezeSeizureModule`, `MintAuthoritySection`, `OracleLiquidationSection`, `PegStabilityCard`, `ReservesSection`) synchronously so static export emits zero hidden Suspense `S:` shells; Recharts charts, flows, distribution, yield, blacklist and DEWS history stay lazy at reserved viewport gates with pre-mounted anchors. The yield workbench splits its chart and attribution card; Webpack shares Recharts via `recharts-vendor` and small helpers via `pharosDetailShared`.

The Exit board keeps the no-holder disposition or `#redemption` reserve in export; live redemption and dependency lists wait on viewport gates. Variant profiles keep links in `DependencyContextShell`; frozen archives keep static relationships and skip live peg-summary and annual history (fetching 90-day supply only if absent). Loading keeps the scenario link at `#how-it-breaks`; ready renders synchronous `FailureScenarioPreviewCard` (`projectFailureScenarioPreview`: title, thesis, premise, key figures, `RouteMap` step deep-links, pin/approval, `Read the full failure scenario →` CTA to `/learn/scenarios/<coinId>/`). Feedback loads on demand.

`safety-score-v9-card-readers.ts` reads admitted score fields without pulling whole-publication validators into the initial page. The History tab probe uses `stablecoin-detail-ddr-availability.ts` to check the published count, leaving the incident projection in the live panel.

In-flow Price Transparency and the mobile timeline each reserve space until near the viewport. Avoid nesting Market/Activity/History gates. Zone IDs move from placeholders to their sole mounted owners so hash jumps reach reserved space. Explore next needs no live data and prerenders in both loading and ready dossiers. `buildComparePrefillUrl()` uses `#coins=`. `check:seo-static` rejects `/compare/?coins=` on profiles. Both dossiers link the resolved archetype via `getMechanismExplainerPath()` even without supply history.

`getRelatedStablecoins` interleaves adjacent peg+mechanism ranks, two FNV1a-rotated leaders from the tier's top quarter and rotated tier peers. Exhaust stronger relevance tiers first. Exclude unrelated wrappers. Wrappers lead with their active parent and rotate siblings through remaining neighbor and leader slots. Any `limit` returns a stable prefix. Outside candidates (pre-launch `Active benchmarks`) skip neighbors and use rotated leaders and peers, never the registry tail. `OTHER` never establishes a shared peg or sibling match. Cap each coin at 25 placements across active profiles and pre-launch benchmarks, excluding structural parent links. `getPreLaunchSiblings` adds up to two same-issuer, same-peg pre-launch siblings. Shared rail/pillar projections retain identity through parent navigation and feedback renders, rebuilding on query evidence changes.

On five pilots, `src/components/stablecoin-detail/history-tabs.tsx` prerenders the Grade/Depeg/DDR strip and retained-ledger depeg preview. History owns `#depeg-history` once and reserves 390px for live content until `historyNear` opens. Live modules and availability reads also require an active tab. Keep reads mounted thereafter, even on NAV profiles without visible tabs, so newly available grades appear without remounting. Loading and list errors select Depeg first. The preview survives tab changes until a layout effect hides it before admitted live data paints.

`page.tsx` uses server-only `src/lib/stablecoin-detail-history-snapshot.ts` (one admitted ledger read per build). Only the rendered node crosses `client.tsx` → `detail-content.tsx` → `detail-history-explore-sections.tsx`. Non-pilots, NAV, inactive profiles and empty admitted sets retain lazy History without a preview.

The reserve composition bar, ranked list and the bar's full accessible slice description are synchronous CSS/HTML; the module loads no chart library.

Frozen archived-row projection lives in `src/lib/frozen-snapshot-live-summary.ts`, outside the global query descriptor registry. Descriptors retain lazy schema validation before query-cache admission; a frozen projection is not a newly generated live observation.

`generateStaticParams()` prebuilds one page per tracked stablecoin ID from `TRACKED_STABLECOINS`. The server route also:

- renders a collapsed **Cite this page** disclosure (`CiteThisPage`) on every profile. Plain text and BibTeX use the profile's canonical URL and [coin URN](./pharos-urn.md). The date comes from the cited Safety Score edition, archive snapshot or freeze date, or inactive listing review. Otherwise the citation uses the summary or sitemap update date.
- builds metadata through `buildStablecoinDetailMetadata(...)` (see [Metadata](./stablecoin-detail-seo-and-variants.md#metadata))
- injects static logo data from `data/logos.json`
- injects static AI summaries from `data/ai-summaries.json`
- supplies the sole `h1` in the identity header or loading dossier (`{name} ({SYMBOL})`, name only for `hasRedundantName`). Descriptions belong in metadata and Dataset JSON-LD
- exports `StablecoinDetailClient`'s initial render directly. Skip page-level `Suspense` and keep local boundaries for lazy charts and modals
- places **Embed badge** (`EmbedBadgeButton` in `src/components/share-button.tsx`) beside `ShareButton` in `HeroIdentityHeader` on active graded non-funds. Both offer live keyless SVG embeds in Markdown/HTML. Mobile `SafetyGradeHero` omits `data-nosnippet` for dated grades and keeps it on loading, unavailable and toolbar content (`DEC-20261226-12`)
- keeps `StablecoinDetailSeoContent` and `<FaqSection>` in static HTML below the client through hydration. The closed "About {SYM}" fold retains `#stablecoin-static-profile-title` and labelled facts, omitting missing fields. Proof of reserves links live or reviewed evidence before reporting none. The FAQ renders unfolded without an outer `collapsed` disclosure. Individual answers retain disclosures and share one FAQPage JSON-LD block
- passes `ExploreNextSection` into `StablecoinDetailClient` with the related peers, every `getStaticComparisonPagesForCoin(id)` brief and a **Depeg history** list: the coin's five newest permanent event pages from `DEPEG_EVENT_ENTRIES`, with anchor text `{SYMBOL} depeg {Mon YYYY}`. Entity links keep the recorded name and ticker: sibling variant chips read `{Name} ({SYMBOL})`, the hero parent chip reads `Wraps {Name} ({SYMBOL})`, and the peer-category action reads `All {Peg label} stablecoins`
- adds a USDC-specific March 2023 depeg answer to that FAQ and its matching JSON-LD; the static Answer First fallback also links to the existing event timeline and SVB case study, without changing the hydrated hero's case-study link or creating a new route
- emits N-level `BreadcrumbJsonLd` plus a Dataset JSON-LD payload for active assets

---

## View-Model Contract

`useStablecoinDetailViewModel()` gathers the detail page's shared query state, then delegates all derived formatting and fallback logic to `buildStablecoinDetailViewModel(...)`.

The query contract carries `liveSummary: DetailQueryResource<StablecoinLiveSummary>` directly, not a synthetic one-row stablecoin list. Market metrics consume that admitted summary; presentation receives only its quote/restored-supply fields plus registry-derived peg type and contract chains. Live, retained and frozen-archive selection preserves the original metadata and source clocks. The archive remains outside live health, and annual price history remains independent.

The Safety presentation facade exposes rendered pillar details, evidence summary and primary reasons only. Construction and Access posture call the canonical attribution/access builders directly; they do not depend on duplicate facade payloads or a separate weakest-pillar flag.

The health banner distinguishes an old producer snapshot, a failed refresh using saved data, and a source/quality advisory on otherwise fresh data. Liquidity advisories use the selected coin's nullable `warning` field; an unrelated coin's TVL cliff does not degrade this page. Global source failures and legacy responses without coin-scoped metadata remain visible, and suppressing an unrelated advisory never resets the producer clock.

Mint/Burn health likewise follows the rendered coin lane: a successful aggregate with no matching coin row contributes no nonexistent flow section. Loading/failure and retained coin flow totals remain monitored. The card does not render market-wide flight-to-quality, so its health projection removes only the typed `flightToQuality` Safety Score dependency and its matching advisory; all other warnings, transport failures and original flow clocks/budgets survive. FTQ's independent accepted-publication clock and <!-- GENERATED-START: detail-safety-consumer-budget -->2h consumer budget<!-- GENERATED-END: detail-safety-consumer-budget --> belong to the flows-page FTQ disclosure, not per-coin ingestion health.

The detail endpoint waits for its on-demand refresh when an active coin's cached generation exceeds the shared stablecoins freshness budget. This prevents the first visitor after an idle period from retaining an avoidably stale response until the next poll. Still-fresh expired cache entries retain background refresh; genuine provider failures retain the stale-data warning and original producer clock within the 24-hour fallback ceiling.

Live-summary and supply-history queries use metadata-aware cache envelopes. The HTTP producer timestamp/status and warnings survive the compact projection and stale-query inputs; a successful HTTP-200 stale read or refetch never substitutes its browser receipt time for the source clock. Supply-history header chips, including expanded 1Y/All reads, use that same producer timestamp. Explicitly unavailable clocks remain unknown, not freshly received data; frozen archive fallback remains excluded from the live freshness banner.

Failed summary refreshes keep a matching saved dossier ready with page health and retry; only missing matching data takes the route error. Filtered directories independently disclose peg, liquidity and rating query freshness/errors while retaining saved cells; held-rating publication is a separate notice.

### Query inputs

The hook currently wires these sources:

- `useSupplyHistory(id, 90)` for initial charts; eligible non-USD (excluding `VAR`/`OTHER`), non-NAV assets independently request 380 days for an observed annual price anchor (±14 days). The annual metric populates when that anchor arrives, independently of chart-range selection; it does not block the hero. Ineligible assets do not fetch it.
- Wide chart selections are local, separately keyed reads: `useSupplyHistory(id, 365)` for `1Y`, and `useSupplyHistory(id, "all")` for every retained daily observation via `range=all`. Hover prefetch and build hydration remain 90-day reads; neither warms nor substitutes for the complete-history key.
- the registered `stablecoinLiveSummary(id)` query for the compact coin-detail price/supply projection, including the native token-count `nativeSupply` checkpoints behind the hero Supply trend (never a partial write to the global stablecoins cache). For frozen coins the server page also passes `archivedLiveSummary`, projected by `projectFrozenSnapshotLiveSummary()` from the coin's `shared/data/stablecoins/frozen-snapshots.json` row with supply observed at `capturedAt`. When the archive omits the current native quantity, the projection derives it from the admitted USD cap and observed quote. An explicit null stays unavailable, and historical native checkpoints stay unavailable. A frozen coin selects that archive directly with its original dates and null live metadata: the hook disables the live summary query (and `StablecoinDetailLiveSummaryStart` skips its prefetch, alongside the server page's existing bootstrap guard), and the archive is excluded from the freshness banner because it has no producer clock.
- `usePegSummary()` for peg score and depeg metadata
- `useDexLiquidityCoin(id)` for liquidity score and full coin-scoped DEX context, shared with the liquidity and distribution sections
- `useReportCardsV9Detail(id)` for the main Safety Score card and shared Safety/Context neighborhood (`shared/types/report-cards-v9-projections.ts` owns its completeness and generation contract)
- `useRedemptionBackstopCoin(id)` for the immutable completed-run redemption row and methodology, loaded eagerly alongside hero queries (while `page.tsx` also hydrates static current reviewed redeemability access models into the hero passport strip on first paint)
- `useYieldRankingsCoin(id)` for yield-row availability and embedded detail context, retaining global rank/coverage metadata
- `useStressSignals()` for DEWS detail context
- `useBlacklistSummary()` for blacklist-support and summary badges
- `useMintBurnFlows()` for flow-surface availability checks
- `useStablecoinReserves(id, enabled)` for live reserve presentation, reserve-local retry state, and fetch progress when `coin.liveReservesConfig` exists, loaded eagerly so the first-fold rail Backing KPI never waits on scroll
- `useDepegResolver()`, enabled only while the coin has a live depeg (the same book the first-fold outlook reads), for the open incident's published DDR verdict, and the hydration-safe UTC day clock (`useUtcDayNowMs`) for deadline states

For `coin.status === "frozen"` the hook also disables the current-only liquidity, report-card, redemption, yield, stress, flow-summary and reserve lanes regardless of viewport controls, so they add no health entries and Retry All never refetches them; history lanes (supply history, depeg/flow/grade history) stay available. The compositors omit the current DEX liquidity card, `DistributionSection`'s DEX child and `ContagionSnapshot` (keeping the static variant relationship and chain context). Retained cached flow membership becomes `historyEligible`; `hasFlowHistory = hasFlows || historyEligible` gates the History zone's flow section, and missing membership is never recovered with a live fetch.

These three scoped transports use distinct paths/query keys and retain full-row values, nullable evidence, warnings, producer clocks and methodology identity. Hero liquidity/yield observers do not force full-cohort requests. The separate yield workbench keeps its cohort read because its peer rail compares other assets.

Depeg events are not part of the main view model. The `useInfiniteDepegEvents({ stablecoinId, autoLoadAll: true })` hook is called inside the lazily-imported `DepegHistory` component (History zone), which itself only mounts for non-NAV coins. Once mounted, it automatically loads up to ten pages. If more remain, it labels the history partial, paginates only the loaded rows and withholds threshold crossings and Worst Depeg. The rendered list opens folded to the newest 6 incidents with pagination hidden (`ShowAllToggle`, "Show all N incidents"); expanding restores the 25-per-page client pagination. `FlowEventFeed` (behind `FlowHistorySection`) applies the same fold to its fetched page — 6 events visible, "Show all N events" restores the server-paged view.

Historical Worst Depeg uses every fully loaded eligible incident, never the 90-day chart seed or folded rows. Its boundary combines uncapped producer `observationStartedAt` with the oldest loaded incident; legacy missing clocks fall back to observed incidents. Backend `historyCoverage` and score-window metrics stay separately labelled.

The retained History preview qualifies peer-relative peaks as lower confidence. It uses the analytic recovery timestamp when available. An explicit unknown recovery leaves the recorded tracking duration visible and the recovery status unconfirmed.

### Returned states

The builder returns one of three states (unknown IDs remain the server route's responsibility):

- `loading`
- `list-error`
- `ready`

`ready` contains the derived market, peg, Safety Score, liquidity, redemption, reserve, history, yield, DEWS, Mint Authority and variant payloads, expanded stale-query inputs and section-availability flags, plus `coinStates`: the coin's exceptional states from `resolveCoinStates` (status, its notices without a non-danger `depeg` notice while a live depeg supersedes it, the live depeg with its deviation and DDR verdict, the DEWS band and, after hydration, the day clock), which the hero chip, the Peg/DEWS muting and the Backing KPI badge read. `featureStates` has only two consumed lanes: reserve presentation and redemption read state. Redemption distinguishes deferred, loading, unavailable, retained, successfully empty and ready reads; it feeds one shared evidence projection for the main Exit board and desktop index. Other optional sources retain their availability logic and independent stale/error health inputs rather than unused facade states.

Client variant lookups live in `src/lib/client-variant-registry.ts` and read only the active compact client registry. Parent/relationship lookups require both variant fields and a resolvable active parent; unknown IDs and orphans return no relationship. Child lists match the direct parent ID in registry order, and siblings exclude the selected child without traversing indirect relationships.

The client `loading` state now mirrors the server fallback more closely: it keeps the coin identity, classification line, and dossier framing visible instead of dropping back to anonymous skeleton blocks. Below `xl` it also mounts the in-flow `ContractDeployments` card from the coin's registry `contracts`, so a profile whose build-time snapshot lacks its live lanes still exports a `#contracts` destination for the chain-hub contract tables. The loaded dossier's own in-flow copy replaces it, never alongside it, and a coin with no recorded deployment renders neither the card nor the anchor.

---

## Section Responsibilities

Module display/evidence contracts are owned once in [Section Order](./stablecoin-detail-layout-and-hero.md#section-order); source composition lives in `src/app/stablecoin/[id]/detail-content.tsx` and adjacent section groups. Methodologies remain in their feature owners rather than a second responsibilities table.

Composite-score modules share one contextual methodology entry point. Safety Score keeps methodology/version history in its header; other evidence modules use the title help glyph, while Price Transparency alone keeps its footer methodology link. The shared hint component owns mobile-sheet/desktop-tooltip behavior.

## Infrastructure Surfacing

When `StablecoinMeta` includes one or more supported `infrastructures` entries, the detail experience surfaces that infrastructure in two places:

- `HeroCard` renders a prominent infrastructure badge near the identity block so users can immediately recognize coins that share a common technical foundation
- `ExploreNextSection` adds a cohort link into the matching infrastructure hub (for example Liquity v1, Liquity v2, or M0)
