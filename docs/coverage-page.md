# Coverage Page Contract

Public `/coverage/` explains per-active-asset feature availability and count/market-cap reach, not admin cron health. `src/app/coverage/` owns the static shell/client/error boundary. `src/hooks/use-coverage-page-model.ts` composes `src/lib/coverage-matrix-model.ts`; resolvers under `src/lib/coverage/` own status labels and meanings, exported by `src/lib/coverage.ts`. Do not duplicate their inventories.

## Source Of Truth Per Column

The base is `CLIENT_ACTIVE_STABLECOINS`. Static classification is joined to canonical-ID live datasets, not guessed from metadata presence:

- Peg summary owns observed pricing/depeg coverage; NAV assets intentionally have price-only semantics. Headline reach measures distinct observed sources. Agreement is separate.
- Report-card publication owns overall rating, live-reserve use, dependency graph/coverage and mint score components. Static mint summaries independently own curation breadth.
- DEX, redemption, yield and mint/burn resolvers use their respective published snapshots. Yield means current ranking inclusion, not theoretical eligibility. Mature flow windows may be proved by completed scan span even when event retention empties.
  Mint/burn `lagging` is an operator-only sync advisory: public coverage presents it as **Tracked**, which proves the published 24-hour scan window without claiming full 30-day history. The API status remains unchanged; `/status` owns the Lagging chip.
- Reviewed freeze status owns exposure; event-tracker membership only upgrades directly freezable assets to Live. All reviewed exposure states count as assessed, including No, not just direct controls.
- The build projects only MiCA status, token type, authority and GENIUS authorization status by ID from the generated compliance sidecar. Reviewed Unknown/out-of-scope/noncompliant states count as assessed; absent metadata is Not Assessed and implies no legal verdict.
- Supply weights come from `/api/stablecoins` with `getCirculatingRawOrNull()`. Missing assets/buckets are unavailable, never a valid zero. Labels derive from shared classification.

### Dependency Map Coverage

Compact `hasAuthoredDependencyEvidence` records variant parent, authored dependencies or reserve `coinId` evidence without shipping full evidence. Published graph roles take precedence, filtering edges to live report-card IDs. Without an edge, authored evidence or published dependency-coverage rows means Gap; missing per-coin report-card row is also a gap. Published reasons remain visible.

No deps (`resolved-none`) requires a report-card row, no graph role, no authored evidence and no coverage rows. It means no tracked dependency identified by those inputs, not absence of external dependencies. Whole-publication failure is Data n/a, never static-graph fallback or No deps.

Row builders and dependency resolvers consume explicit dependency facts, not boolean coverage flags. An absent fact defaults to Gap; feed availability independently distinguishes Data n/a.

### Reserve And Mint Distinctions

Reserve Score-grade means accepted live reserves actually entered report-card collateral scoring. Configured, Checking, Curated-Validated, Proof, Curated and Estimated describe different reader/detail states, not headline score coverage. Missing publication makes the reserve dimension Data n/a even with curated fallback. Only non-suspended configs project reader bindings; disabled sources fall back to curated/estimated/None, never Proof/Configured solely because a reader remains in an audit catalog. `shared/lib/live-reserve-display.ts` owns detail badge presentation.

Mint headline measures curated review breadth. Published posture bands are a separate detail dimension, never headline/risk/default-sort buckets. Unknown means no compact review, not an adverse score. Missing report-card dataset preserves curation but makes score Data n/a rather than NR. Missing individual score after a loaded publication is NR; stablecoin detail still shows its explicit unreviewed/NR section.

## Feature Snapshot

Count and market-cap denominators name the full active or feature-eligible population, not paginated rows. Headline and breakdown intentionally differ:

- Reserve headline counts score-grade live inputs, not every detail reserve view.
- Redemption headline counts strong modeled coverage; heuristic, resolved-unscored, configured-unrated and impaired rows remain in breakdowns without being counted as strong.
- Price targets at least three observed sources. Coverage, Compare and detail count each source once across `consensusSources` and the same quote’s `priceChecks`, even on disagreement. The badge tooltip shows candidate roles and each market check’s published `agrees` verdict against the primary price separately. Omitted candidates leave depth unknown. Masked, missing, nominal, replayed and superseded quotes supply no checks. Market checks never vote or change confidence. The Source target tile and reach for at least two sources share the count and observed-cap population. Include Tracked rows with a reported depth and Missing rows (absent peg row or no observed price). Exclude NAV price-only, unknown depth and Data n/a. The bar separates explicit zero, one, two, three to four and five or more sources from Missing and retains the Data n/a segment. Empty buckets are omitted.
- Family agreement uses only depth-observed rows with reported `agreeSources`. Two distinct registry `depegSourceFamily` values among agreeing `consensusSources` candidates establish agreement. Unrecognized, noncandidate, cached replay and nominal entries supply no vote. An unresolved entry leaves agreement unknown unless two valid families already agree. The ratio uses only known results and makes no independence claim.
- Freezable coverage includes every reviewed exposure state across the active universe, not just live event tracking.

Secondary lenses use the same full-row summary and observed supply rules as the headlines. They do not enter the snapshot averages, insight tiles, headline counts or matrix filter definitions.

- Reserve reader reach combines score-grade live, configured, curated-validated and proof rows. Checking is pending and sits outside both the reader denominator and the `Score-grade` and `No Reserves` matrix filters while remaining in the reserves headline denominator.
- Certified Safety Exit highlights unimpaired assets without a backstop score that have a positive, score-eligible `executionCertificate` observation under `capacityProfile.exitRouteObservations`. Multiple requests or deployments count once per asset. The dollar amount is the assets’ market cap. Each certificate applies only to its observed request size.
- Scored eventual-only counts resolved, unimpaired eventual routes with a non-null score, including low-confidence models. The heuristic badge keeps precedence. The Resolved badge announces “Resolved, eventual-only” for the scored subset and “Resolved, unscored” otherwise.
- Yield eligibility retains every ranked asset plus unranked assets with the client registry’s `flags.yieldBearing`, excluding reviewed gaps among the latter. The public yield adapter manifest identifies explicit intentional gaps and assets with every strategy quarantined. A missing strategy alone cannot prove a reviewed gap. An unavailable or empty manifest leaves this lens n/a independently of the ranking headline.

The `price-1-source` and `price-2-sources` URL filters match exact observed source counts. The provider chart counts each source once per coin. Weak price still matches observed counts below three, including explicit zero. Market-source/authoritative-override categories remain distinct. Override-only data does not create a market-source card. Input-coverage explanations name the actual missing-data owner (issuer reporting cadence, for example), not a generic Pharos delay; a held publication replaces counts with hold context.

Score-input coverage calls the complete mixed-status cohort assets assessed, not assets scored. Its expanded breakdown separately reconciles rated (including partial), not-rated and pipeline-gap counts; held-publication context still takes precedence.

### Open-evidence counting

The build passes documentation reason labels from the validated policy. The client loads the canonical validator only for a present open-evidence block and withholds counts until validation succeeds.

The score-input headline is not re-derived from card summaries: `openEvidence` from the published report-card response is the only source, computed once by `shared/lib/safety-score-v9/open-questions.ts` in the publication build, and `src/lib/safety-score-data-coverage.ts` only formats it. Questions count once at their root asset, not once per card, and the three published buckets — Open questions, Not disclosed by issuers, Documentation gaps, with labels owned by `shared/lib/classification.ts` — partition every question under documentation > issuer > open precedence, so they sum to the published question total. The owner rail partitions the open bucket only (`Σ owners.questions = totals.open`; `mixed` is the multi-owner remainder), each reason row carries its server-assigned bucket, and `totals.obligations` stays the per-card evidence-obligation total with `documentation.datums` shown as an "of which documentation" split. Measured-adverse (cause D) facts open no question and are excluded from that obligation total.

A question is keyed `<rootAssetId>|<scopeKind>|<scopeIdentity>` from `gap.causeScope`, taking the root from the source gap id's `:gap:` prefix, else the carrying card, so aliases, inherited restatements and duplicate facts collapse into one question and the result is independent of evaluation order. A question whose every obligation is documentation-classed is a documentation gap; otherwise any non-documentation cause-C obligation makes it not disclosed by issuers, including mixed C/U questions; everything else is open. `totals.obligations` reconciles to the replay total through the same deduplication as `countV9EvidenceObligations`. The block is derived at build time (`createV9OpenEvidenceCounter` in the publication build, `countV9OpenEvidence` as its batch wrapper) and never stored as a separate D1 figure. It changes counting and presentation only: no policy digest, score, grade, evidence level, premium, cap or binding moves, so no methodology version is bumped ([ADR-3](./architecture.md#adr-3)). The carrier contract lives in `shared/lib/safety-score-v9/open-questions.ts` and [Safety Scores](./report-cards.md).

A null `openEvidence` (a report9 envelope sourced from a pre-cutover schema-7 publication) renders "Open-question counts are unavailable for this publication" and an unavailable obligation row. It never renders three zeros and never reconstructs counts from `summaries[].factCount`. The technical rating tile says "unrated pipeline gap(s)", distinct from cause-A copy, which reads "data pipeline unavailable" and never describes an unrated pipeline gap.

### Unavailable versus uncovered

Data n/a is neither covered nor uncovered: exclude it from feature count/cap denominators and ordinary gap filters, except intentionally inclusive No Dependency (Gap or Data n/a, not no upstream dependencies). All-unavailable features have null reach and cannot win insight tiles.

Safety membership comes from each published card's `ratingStatus`, not score presence: a rated zero remains Rated and ordinary not-rated cards remain NR in the known population. Intentionally ungraded tokenized funds show Not graded and stay outside Safety count and market-cap denominators and the No Safety filter. Per-card pipeline gaps retain published machine reasons and use Data n/a, as do absent cards/publications; they have their own unavailable breakdown and leave known count/cap reach and the No Safety gap filter. Stacked bars retain those unavailable rows as visible segments without treating them as known coverage.

Omitted source arrays/counts mean unknown; explicit empty arrays measure zero. Cap aggregation carries observation count/completeness; only a complete supply amount (`classifySupplyAmountCoverage`) is an observed cap, so a partial-chain remainder leaves its row out of cap numerators, denominators and the source-depth tile. Any excluded in-scope row makes the cap share partial. Bounded percentages reserve 0% and 100% for exact endpoints. Partial subtotals/ratios say known market cap; no observations is n/a; measured zero stays $0 while zero-denominator ratios remain n/a. A feature denominator that its filter narrows to zero while known rows exist is a zero-denominator n/a, not Data n/a. Cap skew requires measured count and cap shares; no valid candidate means n/a. An observed uncovered denominator cannot manufacture a zero covered numerator when no covered row has observed cap.

Shared mobile/table coin identities use market-cap availability, not positivity: an observed zero displays $0, while an unavailable placeholder displays Mcap -.

## UX Contract

Search/filter/sort/page use URL state; defaults are omitted and lens changes reset page one. Default sorting is descending live cap. The strict Reserves lens matches score-grade live only, not proof/curated validation. The FreezeWatch chip keeps the `blacklist` filter key and its live event-tracker predicate. Matrix filters and sorts include MiCA, GENIUS and Mint Authority parity (`mica`, `genius`, `mint-authority` plus missing-gap filters and weakest-dimension sorts). Clicking a sortable feature header activates its weakest-first sort (a second click returns to descending live cap); Feature Snapshot rows include an inspect action button that applies the matching canonical matrix filter and scrolls to `#coverage-matrix` using the app's reduced-motion setting. Below `1360px` wide, the matrix scrolls horizontally with a sticky opaque `Stablecoin` column; column-level prose lives in an `aria-describedby` column guide rather than inside `<th>` cells. Shared paginated table/cards must show the same eligible set and full filtered count; cards expose remaining statuses through accessible expansion. The active lens and cap share describe that set, not visible page rows.

Shared freshness notices cover every contributing live family without discarding structural coverage when optional queries fail. Retained liquidity distinguishes producer-refresh failure from source/quality warnings; older snapshot notices take precedence. Advisory detail may explain reasons without dumping machine flags into banner text. Stablecoins-source unavailability shows the error card and withholds the matrix rather than inventing cap weights.

## Removed From Coverage

After the client matrix and ahead of the FAQ, a static `Removed from coverage` section (`src/app/coverage/removed-stablecoins-section.tsx`) lists every coin removed from the registry: name, symbol, peg, removal date and a reason category, one row per coin anchored by its retired ID. `src/lib/removed-stablecoins.ts` is the list's single source. Each retired `/stablecoin/<id>` URL and subpath 301s to its `/cemetery/#<cemeteryId>` record when the row names one (`cemeteryId`, an existing `shared/data/dead-stablecoins.json` id), else to its peg hub when the build exports that hub, otherwise to `/coverage/` (decision D8 of the 2026-10-25 SEO plan). `npm run check:stablecoin-data` keeps the list and `public/_redirects` in step, and `check-seo-static` fails a redirect into an unexported `/stablecoins/` page. Removing a coin adds its row and both redirect rules; numeric and provider aliases in `shared/data/stablecoins/legacy-route-redirects.json` follow the same destination.

## Structured Data Contract

The static indexable shell uses `createClientFeaturePage()`. Dataset JSON-LD is conservative/methodological: organization creator/publisher, license, `urn:pharos:dataset:coverage`, public page/API links and coverage fields. No live metrics, DataDownload, dateModified or private `/_site-data/*` URLs. The static `FaqSection includeJsonLd`, rendered after the removed-coins section, owns FAQ schema.

## Update Rules

Change resolver, export and this contract together when status meaning, provenance, headline/denominator or feature coverage changes. Canonical source modules own label rosters and column order; do not copy them here. Route changes also update sitemap/metadata and owning architecture references.

Single-kind legend entries project preset labels and details in an explicit selected order, using visual labels rather than spoken labels. NR/Gap entries already explained by General stay omitted. Independently worded entries (including the Safety pipeline-gap explanation) and grouped/multi-kind legends remain authored.
