# Depeg & Recovery Page

Route contract for `/depeg/` (nav label "Depeg & Recovery") and its `/depeg/archive/` companion.

> **Agent navigation** — Grep the heading you need: Purpose · Route Shape · Section Order · Hero Contract · Resolver Worklist · Control Board · Forecast Grading · Event History And Crawlability (ledger, static and indexable event sets) · Data Sources · Module Header Grammar · Update Rules.

---

## Purpose

One live incident board answering four questions in order:

1. **What is off peg right now?** — the hero's headline count, worst live move, and early-warning radar.
2. **Will it recover, and when?** — the Depeg Duration Resolver worklist.
3. **How does the rest of the universe look?** — the peg control board.
4. **What has happened before?** — the recent-event handoff, the permanent archive, and the Timeline.

The route is an **Analytics**-tier surface (`design-language.md#context`). Density is the default; the
softening rules for discovery surfaces do not apply here.

---

## Route Shape

- **Server shell:** `src/app/depeg/page.tsx` via `createClientFeaturePage` with the instrument
  header (`header: "instrument"` on `FeaturePageShell`), which owns the `h1`, the one-line deck, the
  meta row (methodology version link plus the compact `AlertsHeaderLink` Telegram action and Share),
  and the Depeg History Dataset JSON-LD. The Share menu also opens the [dated depeg briefing](./og-images.md#8-dynamic-worker-cards-apiog).
- **Client:** `src/app/depeg/client.tsx` (`DepegClient`). The live outlook and control board load with
  the client. Recovery forecasts, forecast grading and recent history load separately when their
  feature and data gates allow them. Their jump targets remain available during loading and on failure. A failed section offers a page reload.
- **After the client, as server content:** `DepegEventArchivePreview`, then `FaqSection`.
- **Archive route:** `src/app/depeg/archive/page.tsx` renders the complete `DepegEventArchive`.
- **Per-event pages:** `src/app/depeg/[event]/page.tsx`.
  `buildDepegEventTitle` renders `{SYMBOL} Depeg, {Month D, YYYY}: {deviation} Below|Above Peg`
  with no clause dash. Open curated events can use their annotation as the H1.
  For a closed curated event, the H1, Article headline and breadcrumb label use the recorded
  title and closure outcome. The primary-source link labels the coverage by event date and source host.
  The annotation appears as a dated historical note with any superseded unresolved status removed.
  An unavailable deviation is omitted, never printed
  as a placeholder. A ledger audit whose verdict is `disputed` or `false_positive`
  (the reviewed-dispute set) appends the existing `Disputed` label in
  parentheses to the title, description and synopsis, keeping the measured figure, and
  prepends the shared `Disputed` badge to the provenance line in place of the raw
  `audit: …` token; other verdicts keep that token. The
  description leads with `{name} ({SYMBOL}) fell|rose {deviation} below|above its peg on {date}`.
  Metadata, `NewsArticle` description, synopsis and event summary use the canonical
  `classifyDepegClosure` result: only recovered and legacy-recovered records claim
  recovery. Coverage loss, superseded direction, removed tracking and unknown
  closure remain tracking closures; an end timestamp alone is not recovery.
  `DEPEG_CLOSURE_LABELS` in `shared/lib/classification/depeg.ts` is the single
  recorded-outcome vocabulary for event pages and history tables;
  `getDepegClosureSnapshotLabel()` time-qualifies only the clock-dependent
  `Open at capture` and `Legacy recovery`, and presentation never infers recovery
  from an end date.
  Authored editorial entries add the briefing lede, timeline and watchpoints and
  state recorded figures (deviation, low, start, recovery) only from the event
  record; sourced context such as an announcement date stays separate and never
  replaces them. Unauthored pages retain the structural event record. Editorial presence does
  not change the 500 bps route-admission threshold.
  An event the build snapshot records as open (`endedAt: null`) leads with the client `DepegEventNowStrip` (`src/app/depeg/[event]/now-strip.tsx`): it reads `useDepegResolver()` for the same incident (`eventId` or `live.currentEventId`), states live deviation, DDR verdict and age so far for an active row, names the state of a closed, missing (“No live resolver row for this incident”) or unreadable row instead, and links to the dossier's `#depeg-resolver`. With the depeg-resolver flag off it renders nothing, so that link cannot dangle.
  The static title, record and metadata are unchanged; resolved events carry no strip.

---

## Section Order

With the default-on DDR/DDRR feature flags enabled, the order is deliberate:

1. `QueryFreshnessNotices`
2. **`DepegOutlookHero`** (`src/components/depeg/depeg-outlook-hero.tsx`) — the signature hero
3. `DepegResolverModule` — bounded recovery-forecast worklist
4. `DepegControlBoard` — the universe workbench
5. Forecast-grading section (`#forecast-grading`) wrapping `DepegResolverReviewerModule`
6. `DepegFeed` + Timeline link — recent resolved events
7. `DepegEventArchivePreview` (server) — latest month of permanent event pages
8. `FaqSection` (server) — the depeg-event answer interpolates `DEPEG_THRESHOLD_BPS`, `DEPEG_THRESHOLD_BPS_NON_USD` and `DEPEG_PENDING_MIN_AGE_SEC`: every new event is pending first (universal minimum, not a publication SLA), and opposite-direction evidence never confirms. Visible copy and FAQPage JSON-LD share `FAQ_ITEMS`; `activeDepegs.detail` states the same minimum.

The route reads answer → table to act on → evidence/audit: the board follows the forecast worklist
so incident readers see the live verdict before scanning every tracked asset, and grading follows
the board so audit evidence never separates the forecasts from the table a reader acts on. Grading
is always rendered before the history handoff; the resolver header's track-record block links to
`#forecast-grading`. See [Forecast Grading](#forecast-grading).

---

## Hero Contract

`DepegOutlookHero` is the route's single signature hero, in the "one full-width hero, one answer
KPI" shape required by `design-language.md#feature-page-heroes`.

- **Left command rail**, top to bottom, hairline-separated: the headline count =
  `PegSummaryStats.activeDepegCount` in neutral ink (`.pharos-hero-kpi`) paired with the inline recent (`<=30d` or confirmed re-escalated within `7d`) vs. long-running (`>30d`) split derived from `openIncidents` on a single clock, with the clickable signed worst live move across the peg catalog beside it as the one semantic-coloured element and a `Peg catalog` `UniverseChip` under it (catalog size = rows in the live peg summary, omitted while unread);
  **Open incidents** — the census the headline counts (peg-summary `activeDepeg` rows) partitioned into `Recent` and `>30d` via a compact `.pharos-segmented` toggle (with latched auto-fallback to `>30d` when `recent === 0 && longRunning > 0`) and ranked by `compareOpenIncidentRows()` (two-tier materiality placing confirmed `outside` and unconfirmed off-peg/unpriced rows ahead of `inside` and measured near-par rows, then holder exposure, then `outside` tie-break, then widest deviation), naming the top five of the active segment as `Top 5 of N` with live deviation in basis points, incident age on the live clock, an `Escalating` badge for re-escalations, and market cap, each linking to the dossier's `#depeg-resolver`. Rows show the recovery evidence only after reading the open-incident sidecar or the legacy active-events fallback. Inconclusive evidence reads `Recovery unconfirmed`, with `Near par` added only for a measured near-par deviation. The separate `Outlook` label identifies the DDR forecast or its publication state. The `No break signals` outlook describes evidence at forecast lock. The incident remains open until the detector records a closure.
  A four-cell figure grid follows (awaiting confirmation, meaning the `pending[]` threshold crossings; DEWS ALERT-or-worse; holding peg; median deviation). **Recovery outlook · DDR** and **Forecast track record · DDRR** summaries live in `DepegResolverModule` below the hero (with dense DDRR grading tables collapsed behind a 1-row `Track Record` disclosure linked to `#forecast-grading`). Supporting
  figures stay neutral. `DEPEG_PENDING_STATE_LABELS` (`shared/lib/classification/depeg.ts`) keeps the two pending states apart: crossings read “Awaiting confirmation” (board pill `awaiting`) and DDR `pending_lock` rows “Forecast not locked yet”, never a bare “pending”.
- **Right field:** `DEWSRadarPanel` (`src/components/dews/dews-summary.tsx`) paired beside the left command rail so both halves balance in height on desktop. Radial ring encodes DEWS band, mark size encodes market cap, mark colour encodes
  band, and a **single `+4px` ring marks an elevated coin that also has an open confirmed incident**
  (`PegSummaryCoin.activeDepeg` intersected with the radar's elevated set — see
  [Universe scope](#universe-scope)). Every shape carries a field.
  Unavailable supply retains a neutral, band-based size rather than the measured-small tier.
  Tooltip and keyboard announcements name missing supply; an explicit observed zero remains a
  measured-zero cap, and unavailable caps sort after observations within each severity band.
- **Full-width alert queue band:** `DEWSAlertFeed embedded` spans the full hero width under the two-part rail/radar split (`3` horizontal cards per page on desktop, stacked below `lg`), eliminating empty space under the command rail while keeping the precursor queue inside the hero shell.
- **Footer band:** unused on this route. DEWS age reaches readers only through the route's shared
  `stressSignals` notice, aged by the oldest retained generation (`oldestComputedAt`) (ADR-42);
  malformed-row and coverage counts stay in the API and operator diagnostics.
- **Open-incident wording:** the headline counts coins with open confirmed incidents
  (`endedAt=null`), not coins observed off peg now; recovery may be observed but not yet
  confirmed. At zero it reads `0 coins with open confirmed incidents` and no halos are
  drawn, but the radar still plots precursor WATCH/ALERT coins. Zero confirmed incidents is not the
  same claim as zero stress, nor that every peg holds.
- **Independent availability:** missing peg summary, DEWS snapshot/catalog or first event page yields `—` and a source-specific reason for its headline figures. After the first-result deadline, unanswered sources say “Loading…”; reservation participation is latched once from the sources still pending at the hero’s first show. Already-settled sources use their compact natural layout; already-empty or unscored resolver groups stay omitted. Only first-show pending sources retain responsive slots through later data, empty and failed reads, including their headline/stat cells, open-incident list, queue and radar dependencies. A DEWS count waiting on a readable snapshot’s missing catalog says “Loading peg catalog…”. Settled unreadable sources retain their unavailable presentation. Successful empty responses retain observed zeroes; a query error never manufactures an empty observation.

### Metric ownership

The `Now`-only hero owns live route-level headline figures: active depegs, worst live
move, awaiting confirmations, catalog DEWS alerts, at-peg split, and median deviation.
`DepegResolverModule` owns the **Recovery outlook · DDR** verdict split and **Forecast
track record · DDRR** headline accuracy alongside book size, new-worst count, and
calibration lineage; lower modules must not repeat those headlines, and the embedded
alert queue suppresses its own count.

The control board's attention count is scoped to its filtered rows: confirmed active
or pending incidents, plus validated DEWS bands at `THREAT_BAND_ORDER.ALERT` or above.
It shares the hero's canonical band ladder, not a separate numeric score threshold;
missing signals alone do not establish attention or a measured calm score.

### Universe scope

Reader-visible universes must be distinguished; `summary.*` is not one cohort:

| Universe | Source | Where it appears |
| --- | --- | --- |
| Live-peg-status assets | `usePegSummary()` live aggregates, only where `currentBps !== null` | hero holding-peg split, median deviation, worst live move |
| Peg-catalog assets | `usePegSummary()` `coins[]`, every returned row | control board rows and pagination, `trackedIds`, alert-queue scope, tracked ALERT+ count |
| Confirmed active detections | `usePegSummary()` `summary.activeDepegCount`, non-NAV active-registry rows regardless of `currentBps` | hero active count |
| DEWS-covered assets | `useStressSignals()` | radar marks, radar centre caption, legend band counts |
| Resolver incidents / valid frozen forecasts | `useDepegResolver()` | worklist includes all explicit states; tier summary counts only valid frozen predictions |

These cohorts differ whenever observations or coverage are missing. Label live
deviation aggregates "with live peg status" and catalog metrics "of the peg catalog";
do not imply the active count requires a current price.

The alert queue and headline admit recognized bands within the peg catalog. A zero requires at least one such row and no unrecognized band in scope. The radar applies the same check across the full feed, counting only plotted observations and disclosing excluded bands.

Two eligibility caveats:

- Because calm radar marks are anonymous positions, a coin in a confirmed depeg that is still CALM on
  DEWS receives no halo. The legend counts halos actually drawn, not every active depeg.
- `summary.activeDepegCount` excludes NAV tokens; the halo candidate set uses
  every returned `coin.activeDepeg`. If NAV incidents are admitted, align this
  eligibility; actual halo count also depends on DEWS elevation.

---

## Resolver Worklist

`DepegResolverModule` renders the `DEFAULT_VISIBLE_ROWS` most urgent forecasts and keeps the rest
behind an explicit toggle that mounts them only when opened.

- **Urgency order:** active `recent`/`escalating` incidents (matched by `eventId` against `openIncidents`) rank ahead of quiet `>30d` long-running rows so fresh breaks lead the default 4-card slice while matched rows carry `Escalating` / `>30d` pills and `ResolverHeader` retains whole-book totals. Within each horizon group, verdict severity leads — terminal evidence / no recovery expected, then stress signals / at risk, then an active incident without a current verdict (forecast not locked yet, no-call, insufficient signal), then no break signals / recovery likely; an incident no longer active ranks last.
  Then incidents at a new worst — **live** deviation beyond the **live** event peak (`row.live.peakDeviationBps`) — then holder exposure (circulating supply × |live deviation|, unavailable exposure after every observation), then the widest live deviation, then `stablecoinId`/`eventId` so equally urgent rows cannot reshuffle between refreshes.
  Each card shows the coin's market cap under its name (“Market cap unavailable” without an observed supply). The new-worst comparisons use live fields, never `getCurrentDeviationBps()`/`getPeakDeviationBps()` — those
  return lock-time evidence for frozen predictions, and a frozen lock peak can be far shallower
  than the live event. A null or zero live peak cannot establish a new worst. The test carries an
  absolute noise floor (`max(25 bps, 2%)`) so jitter cannot satisfy it. Hero and header caption it
  `{N} at a new worst`. DDR rows are not control-board
  rows, so the board's `__attention` comparator does not apply; this is the route's own policy.
- **Shared derivation:** `summarizeResolverBook()` in
  `src/components/depeg/depeg-resolver-book-summary.ts` owns the valid frozen prediction tier split,
  new-worst count and forecast total; `rowCount` separately counts incident browsing rows.
  The hero's recovery posture excludes pending, no-call and invalidated outcomes.
- **Tier vocabulary:** rows predicted under DDR 5.0+ read as evidence classes (No break
  signals / Stress signals / Terminal evidence); earlier locks keep Recovery likely / At risk /
  No recovery expected. The tier split counts each vocabulary separately and never relabels an
  earlier lock. Labels live in `shared/lib/classification/depeg.ts`.
- **Availability:** the hero's recovery totals and the worklist's whole-book/visible-slice
  claims use the same availability gate as forecast cards. Non-staleness degraded responses
  withhold all three even if retained rows exist. Explicit `stale-cache` responses with rows
  retain frozen forecasts without refreshing any clock; age admission belongs only to the route's
  shared DDR/DDRR freshness notice (ADR-42), and live-fact captions omit serving-path reasons.
- **Header scope:** this header owns the DDR recovery-outlook verdict split and DDRR
  headline accuracy alongside forecast and incident-row counts, the visible slice,
  new-worst count, and calibration lineage/coin count. A four-card slice is not the
  whole book.
  Lineage reads `_meta.lineage.incidentCount` as "historical incidents": the full
  calibration corpus (recovered, terminal and censored open incidents), not the recovered
  subset or a forecast's matched duration support.
  The retired standalone "Outlook Posture" surface must not return.
- **Review totals:** forecast grading uses the published reviewer summary, not a
  verdict or IQR breakdown recalculated from bounded browsing rows.

---

## Control Board

`DepegControlBoard` is the exact-value workbench: URL-backed filters, sort modes, ranked rows,
pagination. It owns per-coin values only; page-level aggregates belong to the hero.

An open confirmed incident's lifecycle pill reads `open`, paired with a sibling `Escalating` or `>30d` tier pill (`OPEN_INCIDENT_TIER_BADGES` in `shared/lib/classification/depeg.ts`) when `openIncidents` establishes its horizon and canonical onset age. The board shows a recovery evidence label only after reading the peg-summary `openIncidents` sidecar or, when the sidecar is absent, the legacy active-events payload.
`classifyOpenIncidentCoverage()` / `classifyOpenIncidentEvidence()` (`shared/lib/active-depegs.ts`, labels in
`shared/lib/classification/depeg.ts`) checks the latest trusted observation of the coin's
unique open event. A gap-free off-peg observation within
`DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC` reads "Observed outside recovery band". A trusted
at-par observation within that limit reads "Inside recovery band, awaiting confirmation".
A readable payload with missing, ambiguous, blind, expired or future evidence reads "Recovery unconfirmed", including when the payload is empty. Spot
bps never classify the band, the page minute clock expires the readings, and the census
stays `summary.activeDepegCount`, never the capped event detail. A threshold crossing awaiting confirmation reads `awaiting`. Default `__attention` ordering uses the lexicographic comparator in `src/lib/depeg-sort.ts` (active incident → two-tier materiality → recent/escalating before quiet `>30d` → pending crossing → DEWS band → `|deviationBps|` → id), and CSV/NDJSON/Markdown exports include an `Incident Horizon` column (`recent` | `escalating` | `long_running` | `null`).
Each row's meta line adds the coin's market cap (`cap unavailable` without an observed supply), a label rather than a sort key.
The Deviation cell pairs current bps with the same peg-summary row’s observed USD price in parentheses, including for non-USD pegs. The price is omitted when the deviation is withheld or the quote is missing or nominal. Sorting and exports still use bps.

An absent live deviation or DEWS reading yields a neutral `unknown` status, never green `clear`;
the status pill and the export `Status` column read the board's assessment clock, so a reference
that expired by then is `unknown` too. The `At peg` filter compares the unrounded deviation with
the trigger threshold. Known live, pending, floor, warning and danger states retain precedence. Nullable peg-health,
DEWS and deviation metrics sort last in both directions, separately from observed zero.

The hero and homepage rank confirmed incidents by circulating USD multiplied by the absolute admitted deviation as a fraction of peg. A missing operand leaves exposure unavailable. The incident stays in the confirmed count. The board, hero and homepage read the published reference decision with the matching quote clock. A held or stale reference withholds current deviation from ranking, peg-status buckets and native-currency conversion. The row shows “Reference market closed” or “Reference not yet updated”. A legacy payload without the admission fields uses the fixed UTC calendar, with a weekend closure from Friday 21:00 to Sunday 23:00 UTC. Raw moves at the severe threshold or beyond remain visible. Clocked DDR overlays carry the resolver’s admitted deviation. Older overlays use `live.updatedAt` for the legacy closure check.

The multi-column grid starts at `lg`; below it, stacked cards preserve every field.

Peg Health text and gauge share one tier from `getPegScoreTier` (90/70). A null PegScore
reads `NR` on a neutral gauge; when the row's `currentPriceUnavailable` is set, the `NR`
names its reason ("No usable price") in its title and accessible text.

Peg occupancy beside Peg Health is a **recorded-window peg occupancy estimate**, as its
visible caption says. The Peg health column help and the row's accessible description, not
visible per-row copy, disclose that terminal tracking closure can leave unobserved time: the
percentage proves neither recovery nor continuous observation. Board rows do not infer a closure reason from live status
or an event count; this qualification also applies to legacy/unknown provenance.
The presentation does not change PegScore or producer percentages.

### URL filter contract

Managed through `useUrlFilters()` in `src/app/depeg/client.tsx`:

- `peg` — one peg-currency filter, validated against `PEG_LABELS_SHORT`, invalid values normalize to `all`
- `type` — one governance filter, validated against `GOVERNANCE_LABELS`, invalid values normalize to `all`
- `status` — one board status filter (`all` | `recent_pending` | `long_running` | `dews_alert` | `at_peg`, plus legacy `active_pending` accepted as an inclusive alias matching all open and pending rows); invalid values normalize to `all`
- `q` — free-text symbol/name search

Unrelated query parameters are preserved by the shared hook.

---

## Forecast Grading

`DepegResolverReviewerModule` sits in `#forecast-grading` directly after the control
board and renders as a collapsed 1-row `Track Record` disclosure by default (showing the
DDRR summary badge and stored-readout count beside the `Track Record · View full grading
audit` toggle); dense calibration ledgers, the track-record timeline, and reviewed
readout rows mount only when expanded. A cold `#forecast-grading` URL re-aligns the
anchor once the disclosure mounts after the bounded hero loading state.

The reviewer query runs with the page whenever the DDRR flag is on. Before its first read, the resolver header's track-record block says “Loading DDRR…” after the gate releases, without
claiming an empty or safe ledger. Retained review evidence keeps its original clock
and freshness notice. DDR/DDRR feature flags still gate the section and query.

Reviewer v5 metrics (always-recover baseline, terminal-call precision, duration as a
log-ratio multiplier with the within-2× share, open-past-band count, horizon Brier skill and
per-major Wilson intervals) render only when the snapshot carries them; older snapshots show
them unavailable, never zero. `terminal_at_lock` rows are labelled "Terminal at lock" and are
curation debt, not scored calls.

The hero and homepage DDR card promote that headline as the accuracy percentage through
`describePromotedAccuracy()` (`src/lib/ddr-promoted-accuracy.ts`), with
`Recovery calls correct: c/s` as its call-fraction caption; its baseline and version-scope
lines are not rendered (owner rule: no explanatory sub-text under headline figures).

Once at least five recovery calls are scored, the ledger leads with the aggregate accuracy percentage (the homepage DDR card's track-record figure) over the `correct / scored` fraction; a thinner sample shows only the fraction.

Recovery-call progress reads `summary.headline.pendingRecoveryLikelihoodCount`:
published prediction reviews with a pending verdict, in exactly the headline
accuracy policy scope. Pending locks remain coverage debt, not maturing forecasts.
Neither capped browse rows nor all-policy per-coin totals supply this count.
Retained bodies without the additive field show “maturing unavailable,” not zero.

---

## Event History And Crawlability

Event pages distinguish the recorded detector timestamp from first admitted evidence and use each observation's own quote domain and reference. Peer-relative starts and peaks retain their USD prices and identify the lower-confidence comparison against the peer median. Explicitly unknown recovery appears as an unverified detector close. A legacy USD peak or recovery stays in USD when conversion evidence is unavailable. Reviewed restorations preserve the original IDs and durable links.

Related incident links name the peer median for a peer-relative peak. They show “Peak unverified” in place of the magnitude for events with an unverified peak and carry the archive's “Disputed” label when the target has a disputed or false-positive audit verdict.

The permanent record and recent feed use the admitted recovery time for a verified duration and the detector close for legacy durations. Where the evidence calls for showing the detector interval separately, it is labelled “Recorded duration”.

- `DepegFeed` shows a responsive slice of loaded resolved detections, with a
  local **Load more** control that reveals more loaded rows without fetching another
  API page. `/timeline/?type=depeg.*` is the unbounded operational handoff.
- `DepegEventArchivePreview` on `/depeg/` shows the latest month of permanent event pages and links to
  `/depeg/archive/`.
- `/depeg/archive/` is the complete server-rendered internal link hub for every permanent event page.
  A row whose ledger provenance `auditVerdict` is `disputed` or `false_positive` carries a small
  `Disputed` badge with no sub-text; every other verdict, and a legacy null provenance, stays unbadged.
  `DISPUTED_AUDIT_VERDICTS` in `shared/types/depeg-audit.ts` owns that set. Public event counts — the archive
  preview's month total, the route description's recorded-event total, the retained-ledger preview count, the
  detail-history Incidents figure and its threshold-crossing total — exclude those disputed rows while keeping
  them listed; a null or unknown verdict keeps counting (R2).
  A row whose coin is absent from the tracked catalog carries a small `Retired` badge with no sub-text;
  such rows stay listed as history (`DEPEG_ARCHIVE_RETIRED_BADGE` in `shared/lib/classification/depeg.ts`).

Indexability does not depend on the inline archive: `generateStaticParams()` in
`src/app/depeg/[event]/page.tsx`, the per-event entries in `src/app/sitemap.ts`, and the archive
route's own sitemap entry each stand alone. Keep the archive server-rendered — a client-fetched or
JS-only list would silently drop the link hub.

Permanent `/depeg/<event>/` pages cover confirmed events starting at or after
2026-01-01 (`DEPEG_ARCHIVE_EPOCH_SECONDS`) with absolute peak deviation ≥5.0%,
plus pinned authored pre-epoch incidents such as USDC 2023. The archive is grow-only:
`sync-depeg-events.ts` carries previously published rows forward after below-threshold
reclassification or consolidation verified by `/api/depeg-resolver` incident identity
and its current representative in the fetched event ledger (same coin/direction,
multiple constituents). The historical row keeps its reserved URL even when the
representative is sub-threshold. The index keeps the reserved URL even when a review
lowers the page's peak below the admission threshold. A same-ID ledger row with an
audit verdict backed by evidence updates the page. A later verified consolidation
retains those reviewed values and verdict at the reserved URL.
Unexplained missing IDs still fail the shrink guard without the reviewed
`--allow-archive-shrink` override. Rejection logs name the slug, event/representative
IDs, incident state and failed lineage checks; lookup logs identify the resolved
API lane or explain why no lookup ran. The release SEO gate also compares the deployed
sitemap, including refresh-only routes absent from the checked-in snapshot. Every
published URL must remain submitted or receive a direct 301 to its surviving
submitted incident when DDR consolidates fragments. Reviewed artifact removals use
the shrink override plus one-hop redirects in `public/_redirects`; follow
[artifact removal](./runbooks/depeg-artifact-removal.md#removal-sequence).

Permanent is not the same as indexed. `src/lib/depeg-event-page-data.ts` keeps three
distinct sets: the recorded ledger (`DEPEG_EVENT_ENTRIES`, which owns incident numbering, the
archive and `feed/depeg.xml`), the static dossiers (`STATIC_DEPEG_EVENT_ENTRIES`, every ledger
entry, open or closed, so no published or archive-linked URL disappears) and the indexable set
(`INDEXABLE_DEPEG_EVENT_ENTRIES`, the sitemap and route inventory). An event is search-eligible
only when `isSearchEligibleDepegEvent()` holds: an absolute peak of at least
`MIN_INDEXABLE_DEPEG_DEVIATION_BPS` (200 bps, either direction), a linked case study, or the
search-demand allowlist below; because page admission already needs 500 bps, this floor removes
no current page. Unverified peaks and ineligible events are always noindexed. Within the
eligible set, `buildNoindexDepegEventSlugs()` in `src/lib/depeg-event-noindex.ts` serves two
thin-page tiers `noindex, follow` and drops them from the sitemap and
`public-route-inventory.ts`: events whose opening was held on a
low-confidence price input (`pendingReason` includes `low-confidence`) and that are still
open (`endedAt` is null; a closed low-confidence event is indexed), and secondary
events in a rolling 7-day same-coin episode window (`DEPEG_EPISODE_WINDOW_SECONDS`), where
an open event (`endedAt` is null) overlaps subsequent same-coin events rather than closing
the horizon at `startedAt`. Each episode keeps one indexed lead event: case-study and
editorial-backed events stay protected, and lead selection prefers verified, search-eligible,
undisputed events ahead of disputed ones (backed, then trusted, then closed low-confidence,
ranked by deepest absolute peak). Pages with at least one click or at least 10 impressions
in the 16 months to 2026-10-25 sit in a checked-in allowlist and, alongside verified
case-study/editorial pages, are never noindexed by these thin-page rules. Noindexed pages
stay live, keep their URL and stay listed in the archive, so the continuity gate needs no
redirect. Events are never merged; the producer owns the event vocabulary.

Published slugs and slug-keyed editorial entries are reserved by event ID before naming
new rows. Adding or reordering same-day events, including cross-coin duplicate symbols,
cannot rename existing URLs. An identity-rewriting repair must explicitly review the
old-to-surviving event/slug mapping and redirects; the sync never infers it from symbols.

Events sharing a coin, UTC date and direction include UTC start time in metadata, H1, metrics and navigation. Each emits a factual synopsis and `#article` `NewsArticle.@id`, shares as OG `article` omitting inferred `article:published_time`/`datePublished` (ADR-33), and dates `dateModified` from the event/collision-revision clock matching sitemap and Markdown. `NewsArticle.about` links `#stablecoin`; the last breadcrumb is `{SYM} Depeg, {date}` (+ UTC time on collisions). Sub-threshold rows link to the stablecoin
history anchor; the API, tracker, detail history and feeds retain the full event table.

---

## Data Sources

| Hook | Endpoint | Feeds |
| --- | --- | --- |
| `usePegSummary()` | `/api/peg-summary` | hero figures, board rows |
| `useStressSignals()` | `/api/stress-signals` | radar, alert queue, board DEWS column |
| `useInfiniteDepegEvents({ includePending: true })` | `/api/depeg-events` | crossings awaiting confirmation, recent feed |
| `useDepegResolver()` | `/api/depeg-resolver` | forecast worklist, the resolver header's recovery outlook and open-incident verdicts |
| `useDepegResolverReview()` | `/api/depeg-resolver-review` | resolver header's forecast track record; full ledger behind the 1-row `Track Record` disclosure |

`DEWSRadarPanel` additionally reads `useStablecoins()` for market-cap mark sizing through the shared
query cache; the route's own read of that list supplies circulating supply (`getCirculatingRawOrNull()`) to the hero's exposure ranking, the worklist order and the cap labels on cards and board rows.
A refresh error keeps a retained radar; its load-error notice appears only with no data,
and the route's shared DEWS notice owns retained age.
The route starts that stablecoin read independently before the hero loading return, avoiding a
peg-summary → radar-sizing request waterfall. The hero waits for a first result (data or error)
from peg summary, DEWS, the first event page, and enabled DDR/DDRR queries, bounded from mounted
waiting by `DEFAULT_REQUEST_TIMEOUT_MS` in `src/lib/request-lifecycle.ts`. Stablecoins sizing is
excluded from this gate. The mounted deadline never restarts, and the first complete result set
latches release before a no-data retry can clear an error. No later read restores the initial
skeleton. Exceptionally long wrapped content may outgrow a slot rather than being clipped.

---

## Module Header Grammar

DDR/DDRR use a system mark, section title, version/status badge, and metadata.
The feed uses a title only; the control board pairs kicker/title with attention
counts; the archive pairs its title with permanent-page/latest-month metadata.

Titles use `pharos-section-title`, never a hand-copied size/weight recipe. Labels use
`pharos-label`; metadata uses `pharos-meta`; figures keep `pharos-numeric`.

---

## Update Rules

Update this document when any of these move:

- visible section order or the hero's composition
- which surface owns a headline metric, or the universe a figure is scoped to
- the resolver worklist's default size or urgency policy
- the board's breakpoint behavior or URL filter contract
- archive routing, the crawlable link hub, or the disclosure gating of the reviewer query

Methodology changes (DEWS, DDR, depeg detection semantics) belong to
[depeg-detection.md](./depeg-detection.md), [dews.md](./dews.md), and
[depeg-resolver.md](./depeg-resolver.md), and follow the ADR-3 targets in
[architecture.md](./architecture.md). A presentation change to this route does not bump any
methodology version.
