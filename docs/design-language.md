# Design Language Reference

Durable UI rules for Pharos. This document records reusable invariants and ownership boundaries, not a snapshot of every route's current class list.

Use these sources together:

- [Context](#context) below defines audience, brand personality, surface tiers, and design principles.
- [design-tokens.md](./design-tokens.md) defines the primitive, semantic, component, and JavaScript token layers.
- `src/app/globals.css` owns shared application utilities and the shadcn-to-semantic-token bridge.
- `src/components/ui/` owns low-level primitives; do not edit those primitives for route-local styling.
- Route docs own intentional page-specific compositions and exceptions.

## Context

> [DESIGN.md](../DESIGN.md) combines authored guidance with token frontmatter and tables generated from `src/styles/tokens/primitives.css` and `src/styles/tokens/semantic.css`. Update the CSS first, then run `node --import tsx scripts/maintenance/generate-design-docs.ts --execute`. Use `--check` to verify both projections.

This document owns product posture and visual or brand adjectives. [Pharos Editorial Style](./editorial-style.md) owns sentences. On mechanics, the style authority wins.

### Users

Crypto-native DeFi participants who actively monitor stablecoin health — checking market conditions, peg stability, and risk signals regularly to inform financial decisions. The core audience is power-user-leaning: they value density, precision, and speed-to-insight over softness or consumer-app hand-holding.

Discovery and onboarding surfaces (first-run callouts, `/about/`, `/api/` public landing, `/learn/mechanisms/`) deliberately soften their layout and use warmer framing to welcome newcomers. The data surfaces they hand off to remain practitioner-grade, so the softer treatment belongs to the _funnel_.

### Brand Personality

**Vigilant, precise, distinctive.** Pharos is a lighthouse. It watches every peg so you do not have to. The product is practitioner-built, not corporate, and should feel unmistakable rather than merely competent. It earns trust through completeness and specificity, but it should also carry a unique vibe that separates it from generic analytics dashboards.

### Emotional Design

**Calm by default, urgent when needed.** The steady state is composed and analytical, so the user feels informed and in control. When risk signals fire (depeg events, DEWS alerts, PSI band shifts), the interface shifts presentation to communicate urgency without panic.

### Surface Tiers

Pharos calibrates density and posture to surface intent across three explicit tiers. Use this table to place new work; do not blend tiers within a single surface.

| Tier           | Routes / Surfaces                                                                                                                                                     | Density | Posture                                               | Layout signal                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **Discovery**  | `/about/`, `/api/` public landing, `/learn/mechanisms/`, marketing-adjacent shells                                                                         | Lowest  | Softer framing permitted; inviting presentation       | Larger rounded shells, generous whitespace, fewer controls, step explainers, route boards |
| **Analytics**  | Homepage dashboard, `/depeg/`, `/chains/`, `/liquidity/`, `/freezewatch/`, `/yield/`, `/coverage/`, `/alt-pegs/`, `/safety-scores/`, `/upcoming/`, `/digest/` archive | Default | Composed, analytical, information-rich                | `pharos-card-shell`, KPI grids, charts, sortable tables, control pills                    |
| **Power-user** | `/stablecoin/[id]/`, `/compare/`, `/screener/`, `/timeline/`, `/portfolio/`, ops admin                                                                                | Highest | Maximum information per pixel; assumes domain fluency | Dense tables, minimal chrome, hairline dividers, mono-heavy, multi-pane composition       |

The gradient runs Discovery → Analytics → Power-user. Drift between adjacent tiers is acceptable when justified by the surface's actual user intent; jumps across tiers (warm presentation on `/timeline/`, marketing-style soft chrome on `/screener/`, or dense multi-pane composition inside `/about/`) are not.

### Aesthetic Direction

- **Theme**: Light theme by default, with the same dense financial-dashboard hierarchy preserved in dark mode
- **References**: DeFi-native research products with strong data density and practical crypto analytics, but Pharos should not collapse into looking like another interchangeable dashboard
- **Brand accent**: Frost-blue (`--brand-accent`), sampled from the Figma Market Pulse frame — used sparingly for brand and interactive emphasis and the drawn beam; hero and headline figures render in neutral ink, and color on a figure comes only from a semantic scale
- **Fonts**: the system UI stack for core UI, JetBrains Mono for data figures, and the tracked Bricolage Grotesque face for display. The retained `--font-geist-*` variable names are legacy tokens, not loaded Geist webfonts. Intentional non-core carve-outs include Newsreader serif for editorial surfaces (Digest headlines and upright body copy, plus the Cemetery's `h1`, below-fold section and chart-card titles, epitaphs and record cards), Georgia serif for `AiSummary` and route error treatments, Courier New for depeg editorial copy and Digest datelines/meta strips, and the Tape `/timeline/` mono-token wire-service stream.
- **Color use**: Semantic first — color communicates state (health, risk, trend direction), not empty decoration
- **Design bar**: Avoid generic SaaS sameness; every major surface should feel authored and recognizably Pharos

### Anti-References (what Pharos must NOT look like)

- **Web3 marketing pages**: Purple gradients, glassmorphism, buzzword-heavy, style over substance
- **Corporate fintech**: Sterile, over-polished, feels like a bank app — no personality
- **Generic SaaS dashboards**: Cookie-cutter admin panels with big empty cards, interchangeable KPI tiles, and safe pastel gradients
- **Derivative crypto analytics clones**: Anything that feels like a reskinned DefiLlama or generic trading terminal without its own point of view
- **Consumer-app over-softening**: Discovery surfaces soften their _layout and framing_, not their _data_. Charts, tables, and numbers stay analytical on every tier. No chunky illustrations or onboarding mascots belong inside data surfaces.

### Design Principles

1. **Data density over decoration** — every pixel earns its place by communicating information
2. **Calibrate density to surface intent**: Discovery surfaces breathe and lead with warmer framing; Analytics surfaces hold the default; Power-user surfaces compress. Do not apply a single density everywhere.
3. **Calm authority, not loud urgency** — steady state is composed; risk signals shift the tone
4. **Precision as personality** — monospace numbers, exact percentages, named bands — trust through specificity
5. **Semantic color only** — color communicates state (health, risk, trend), never decoration
6. **Soften the funnel, not the product**: Onboarding and discovery can welcome with warmer framing and roomier layouts; data surfaces remain crypto-native and practitioner-grade.
7. **Distinctive, not generic** — Pharos should feel authored and memorable, never like a template or a clone. When a page introduces a metaphor, _draw it_ (the Cemetery plot map, Alt-Peg Atlas, Chains Harbor) — but every shape must encode a data field: on the plot map, section is cause of death, plinth steps are peak market cap, weathering is age and a bronze plaque is an archived data page
8. **Consistency is polish** — premium feel comes from repeated precision in spacing, shell treatment, controls, and empty/error states, not from adding decorative novelty

### Social discovery surfaces

Social previews are discovery surfaces even when their destination is a dense power-user dossier. Lead with subject and an honest reason to open, one relevant visual and bounded supporting information; never shrink a dashboard into unreadable cells. One signature ties them together: the lens, hairline rings with frost ticks, frames the subject (a coin or chain logo, a registry-selected cluster, the grade shield or a peg ruler of real closed lows) on an ink ground, in the site's own Bricolage Grotesque and JetBrains Mono; editorial records sit on paper under a Newsreader title. Every mark encodes a registry field or fixed history (principle 7). Keep the identity mark inside the center square, essential text legible at feed size and clear of the bottom-left corner, and fit actual copy instead of clipping it. Active dossiers share the current scorecard when a rated publication is available, with available pillar scores and grades beside a readable **As of {date}**. The evergreen dossier image covers unavailable assessments and reflects the applicable historical, listing-review, held or upcoming lifecycle. Other canonical previews use evergreen images. Authored blog covers and the Cemetery scene remain exceptions, not generic replacements. [OG Images](./og-images.md) owns rendering, privacy, permanent image identity and small-preview acceptance.


### Coin exceptional state

One authority decides what is wrong with a coin right now: `resolveCoinStates` (`shared/lib/coin-state.ts`). Its precedence is lifecycle (frozen, delisted, quarantined, pre-launch) > critical (a curated danger notice) > depeg (an open confirmed incident, with its published DDR verdict) > paused (a `paused` notice, which may also carry an optional closing `deadline`) > DEWS ALERT or worse > the nearest upcoming qualifying holder deadline within 30 days (falling back to the most recent deadline passed within 30 days). Inputs it is not given are unknown, never calm. Curated inputs come from the client list's `alerts` projection (danger, `paused`, `deadline`, and non-history chain-scoped notices, including optional `chains` scope); live inputs come from the peg summary, stress signals and DDR, composed per page by `useCoinStates`.

Chain-scoped notices (`chains[]`) cannot be `danger`, `paused`, or `depeg`. Asset-wide callers omit `chainId` in `resolveCoinStates`/`useCoinStates`, so chain-scoped deadlines never trigger global chips, hero alarms, AI summary folding, yield banners, or Selector exclusions; `/chains/[chain]/` passes `chainId` and renders chain-scoped alerts under the hero (including `chainPagesOnly: true` notices hidden from dossiers). Single-authority staleness budgets (`NOTICE_STALE_DAYS`: 14d paused, 30d danger, 90d warning, 180d info) live in `shared/lib/coin-state.ts`.

Every surface that leads with, ranks or lists coins reads that ladder rather than re-deriving state: a decision surface (dossier first fold, yield, portfolio, compare, screener and tables, search, maps) shows the highest state with `CoinStateChip` (`src/components/coin-state-chip.tsx`), whose label is always text and whose tone comes from `COIN_STATE_TONES` (DEWS states use the band ladder). A calm or green figure must never sit above or beside an unacknowledged state: mute it or name the state first.

### Stablecoin Detail Module Contract

Shared evidence-shell grammar lives here; [Stablecoin Detail: Section Order](./stablecoin-detail-layout-and-hero.md#section-order) owns route ordering, pillar placement, rail twins, phone accordions and Control roles. [Data Visualization: Stablecoin Detail Primitives](./data-visualization.md#stablecoin-detail-primitives) owns visual encodings, scale geometry and degenerate states.

- **Shells:** `EvidenceModule` (`src/components/module-shell/evidence-module.tsx`) is a labelled `<section>` using `DETAIL_MODULE_*` density constants. `module` spans the main column, `tile` occupies a board grid track, and `strip` spans a row or replaces a degraded visual. Main modules require one visual summary of a published field; otherwise use a strip, rail card or chip. Body order is visual → verdict → chips → facts → full-width folds → footer. A strip splits visual from text at its 48rem container threshold; full modules opt into the 64rem split with `bodyLayout="split"`. Without a visual or companion content, stack. `visualFold` moves the visual to the first, initially open `#<id>-visual` fold.
- **Plain cards:** `DetailModuleCard` (`src/components/module-shell/module-title.tsx`) shares the main-column density constants without introducing folding or query-state policy. It preserves Card element semantics, the identity-aware title, header-right slot and body classes; caller-owned section wrappers and anchors remain outside it. It never replaces the compact rail shell or custom Safety Score composition.
- **Rail density:** `RailMetricCard` on `RailCard` (`src/components/module-shell/rail-card.tsx`) has a title/status, one 2rem mono headline with its basis named, optional gauge, at most two sub-metric rows, one `Details & sources (N)` fold and a freshness stamp. It is the compact 22rem-rail grammar, not a second main-column module. Route-specific anchor/twin ownership belongs to the route contract.
- **Explicit absence:** `EvidenceStateStrip` retains an archetype-supported module's usual slot with `Not reviewed`; a module that does not apply to the coin mounts nothing, and placeholder tiles ("—", "Withheld", "Not published") are hidden rather than framed. Dashed neutral absence is unknown, not failure. Unavailable is dashed, hatched or “–”, never “0 %”, a cross, empty bar or green. A one-point/all-unknown visual degrades to strip/rail rather than an empty shell. A pre-launch dossier names its live surfaces once with the `pending-launch` state (`Activates at launch`), never as empty cards.
- **Headers:** `StablecoinModuleTitle` reads coin icon → ticker → module title (the icon · ticker tag from `md`; a phone shows the title alone, the symbol staying in the accessible heading); help follows the title outside its heading/accordion button. Nest board `h2` → module `h3` → inner `h4`. The right slot is one score pill **or** status chip, optional ops chip, and where applicable `ControlRoleTag`, passed as one fragment with the primary chip first. Chips sit beside the title whenever they fit and wrap below it at any width without shrinking or ellipsizing. A folded phone tile shows only the primary chip. A tile folds only when its folded header still states its key figure (the primary chip, or `foldedSummary` when it has no chip). Help keeps a 24px disc and an invisible 44px phone target. Freshness/review dates go in the footer. Cross-coin/recommendation modules keep ordinary `DetailSectionTitle`.
- **Summary:** at most one primary visual, one verdict, three chips (confidence · inheritance · scope; confidence only here) and four bounded-vocabulary `FactGrid` facts, four across at a 35rem container. Only current-state callouts stay visible. Summaries never fold from `md`; whole-module phone behavior and never-fold primary modules are route-owned.
- **Word/identifier budget:** `shared/lib/summary-budget.ts` owns the 25-word verdict / 40-word other always-visible prose limits. Raw addresses, block heights, seconds arithmetic, gate codes, evaluator keys and version pins stay in disclosures; the failure-scenario footer's evidence-pin stamp (`<chain> block <N>`) is the sole block-height exception. Generate verdicts from structured fields (`buildMintAuthorityVerdict`); use `deriveVerdictLine` for authored prose, whose over-budget `null` requires a structured fallback. Reviewer narrative goes in the provenance fold. Schema validation checks authored overrides; the catalog test checks generated mint verdicts.
- **Ops state:** a reader-visible ops state ([ADR-42](./architecture.md#adr-42); not Safety Score partial evidence or reserve source age, which are operator signal) uses an amber header status chip whose tooltip/disclosure names the freshness budget and machine-readable reason (ADR-30/ADR-31). Never body callouts or raw error strings. Red/amber body callouts are for active state; resolved incidents are calm folded history.
- **Folds:** `ModuleDisclosure` is the sole detail-toggle grammar, collapsed by default at every breakpoint, including desktop. No bare native-details triangles, `matchMedia` auto-open, “Read more” links or link-styled “Show inputs”; Safety Score pillars fold too. The explicit `visualFold` is the visual-slot exception, not permission to auto-open detail. Order Scoring breakdown → domain detail → provenance, then one footer. Pass domain disclosures through `folds`, `EvidenceFooter` through `footer`, summary through `children`. Inside `EvidenceModule` the closed folds of the run (domain folds and the provenance fold) sit on one wrapping line as a details bar (`MODULE_FOLD_BAR_CLASS`): "Scoring breakdown ⌄ · Capacity, fees & confidence ⌄ · Sources (5) ⌄"; an opened fold takes the full width, and only folds that are direct children of the body or of a fold wrapper join the bar. Direct `ModuleDisclosure`/`EvidenceFooter` children are collected into the fold run; disclosures wrapped in another component must use `folds`. `MODULE_FOLD_RHYTHM_CLASS` makes consecutive folds one zero-gap run.
- **Provenance:** one fold merges reviewer notes and sources and stays in the DOM for crawlers. With notes, label `Review notes & sources (N)` even with no citations; sources alone use `Sources (N)`. Count both in its accessible name. The footer has live freshness/module-specific facts left and one right-aligned `Reviewed YYYY-MM-DD`, normalizing source dates to ISO. Methodology belongs at the title's help glyph, not another footer link, and score inputs in Scoring breakdown. Price Transparency's retained `View methodology` footer link puts its methodology version only in the tooltip.
- **Figure register:** `resolveFactValueStyle` (`src/components/module-shell/fact-grid.tsx`) controls `FactGrid` values and rail headlines. Mono uppercase is for numbers, one-word enums, short figures plus units, or sub-labels of at most three words beside a number. Names, verdicts, prose and multi-word values are sentence-case sans, not capitals such as “PATHWAY UNRESOLVED”.


## Product Character

Pharos is a dense monitoring product: calm by default, explicit when risk rises, and precise enough for repeated professional use. Discovery pages may use more space and warmer framing, but analytics and power-user routes keep information density high.

The lighthouse metaphor is useful only when it communicates data. Decorative novelty, generic SaaS card grids, glass effects, and color without semantic meaning do not belong in the product.

## Typography

- Core UI and analytics prose use the sans token.
- Numeric values, tickers, timestamps, and compact data labels use `.pharos-numeric` or the mono token.
- Page titles use `.pharos-page-title`, with the 16px `.pharos-page-deck` description under them on every `FeaturePageShell` route (Learn and methodology keep the larger `.pharos-page-lead`). The rail pages other than the homepage, the Markets pages and the `/stablecoins/**` cohort pages use `header: "instrument"`: a one-line deck (about 105 characters, the rest folded behind a styled chevron disclosure — never a raw browser `<details>` triangle), the same action set (`AlertsHeaderLink` where a Telegram alert family exists, then `ShareButton`, inlined beside the H1 when `methodology` is absent), and one hero figure face (`.pharos-hero-kpi`); compact panel headings use `.pharos-section-title` rather than hero-scale type. A page with a public explainer sets `methodology.docsPath`, and the methodology meta row adds a "How this is computed" link after Version history (Liquidity, Yield, Stability and Depeg to their `/docs/` page; FreezeWatch to `/docs/blacklist-tracker/`), with non-breaking arrows so mobile lines never orphan `→`.
- Core analytics surfaces use three registers only: Bricolage display for page and section titles, the system sans for UI text and labels, and JetBrains Mono for figures, tickers, addresses and codes.
- Labels are sentence-case sans: `.pharos-label` (legacy name `.pharos-kicker`) introduces a short category, section or field label. It is supporting hierarchy, not body copy. `.pharos-eyebrow` is the single uppercase variant, for at most one short route or hero eyebrow above a title. Do not hand-roll `uppercase tracking-[…] font-mono` labels; the [type scale](./design-tokens.md#type-scale) owns sizes and the one tracking step. Card, section, metric and table-column titles are sentence case too ("Unfreezable market share"); page H1s and metadata titles, product and proper names, acronyms and tickers keep their casing. Proper names are products and tools (Market Pulse, Safety Scores, FreezeWatch, Daily Digest, Stability Index, Dependency Map, Peg Tracker, Stablecoin Picker, Depeg Duration Resolver, Depeg Early Warning, Telegram Mini App), named scores (Safety Score, Peg Score, Liquidity Score, Mint Score, Chain Health Score), and the methodology's named pillars, factors and signals (Mint Authority, Price Transparency, Economic Control, Custody Model, Dependency Risk, Peg Stability, Backing Diversity, Pressure Shift). Generic descriptions are sentence case: "Market cap", "Key links", "Live reserve sync", "Liquidity by protocol".
- The editorial serif resolves through `font-serif`: Newsreader inside a subtree that mounts `digestDisplay.variable`, Georgia elsewhere (not-found and error boundaries stay on Georgia so the Newsreader files never load app-wide).
- Serif and unusually mono-heavy treatments are route-owned exceptions for editorial surfaces, Cemetery, error treatments, AI narrative, and `/timeline/`. Do not spread them into general analytics UI.
- The Cemetery's Newsreader scope is the route `h1`, below-fold section and chart-card titles, epitaphs and the plot-map record card (name, editorial title, epitaph); the register's autopsy epitaph shares it. Below-fold section kickers mirror the plan's sans small-caps signpost plates. The drawn plan itself stays sans: signposts and colossus chips use sans small caps, and figures and footstone glyphs use mono.
- Letter spacing remains neutral for ordinary text. Do not scale font size continuously with viewport width.

## Color And State

- Use semantic tokens and shared classification/status helpers. Classification labels and colors belong in `shared/lib/classification.ts`.
- Freeze-event badges, overview seismograph, and per-asset charts share the event descriptor in `shared/lib/classification/badges.ts`, exposed through the classification facade: Freeze/red, Release/emerald, Wipe/amber. Legends and tooltips use `EVENT_LABELS`; chart fills use `EVENT_CHART_COLORS` in both themes. API event keys and chart stacking order are not display labels.
- Frost blue is the brand accent and a selective point of emphasis, not the default color for every metric.
- Frost never paints a gradient or a background, with one exception: the Cemetery plot map's drawn beam is a frost gradient from the lantern. On that page frost appears only on the One Beam figure and that beam, which rests on the figure and moves only on interaction.
- Health, warning, error, freshness, and score colors must represent state consistently in both themes.
- Never rely on color alone. Pair it with text, position, shape, iconography, or another redundant channel.
- JavaScript chart colors come from the runtime maps in [design-tokens.md](./design-tokens.md#js-token-maps); do not hardcode chart hues locally.

## Page Shells

- Standard route hierarchy and metadata should flow through the established page-shell helpers where they fit.
- Visible slash-separated breadcrumb trails are not part of current page headers. Emit breadcrumb JSON-LD when a route needs crawlable hierarchy.
- Data-dense routes use the available page width with a sensible ultrawide ceiling. Longform prose supplies its own readable measure.
- The [homepage](./homepage.md#route-shape) places Live Tape above the Market Pulse Hero and Grid. Stablecoin detail, Digest, Cemetery, Tape, and other special surfaces own their composition in their route contracts; do not generalize their local layout into a global rule.
- A page hero supplements the route heading. It must not duplicate or replace the semantic `h1` unless the owning shell explicitly does so.

### Feature-page heroes

On analytics pages with long overviews, a labeled action before the chart jumps to the results and associated filters. Safety Scores, Yield and Liquidity use “Find a coin” when search is available. The dated Safety preview targets its grades. FreezeWatch uses “View events” for ledger search. Name the population beside the figure and keep its definition aligned with its membership, including the distinction between active stablecoins and active assets including funds.

Feature and reference routes use one signature full-width hero with one **One Beam** answer metric in neutral ink; it and the supporting figures take color only when they encode semantic state. `FeatureHeroSplit` is the shared shell: a `split` layout (beam left, visual right) or a `stacked` layout (beam row, then a full-width visual) for scenes wider than the split column. Partial, stale or warning state goes in its `status` slot as an `OpsStatusChip` (`src/components/ops-status-chip.tsx`) with a machine-readable reason, never a body callout or a degraded-state headline; when the beam itself is computed on partial inputs, its label says so. Supporting figures use `HeroMetricRow`, and each figure appears once per page. The route owner defines the drawn metaphor and any explicit exception. Learn routes use the light-editorial treatment; Coverage and Funding use the reference treatment. Their route docs own only those route-specific calls.

Homepage exception: the homepage never renders data-health UI (no `StaleDataBanner`, `QueryFreshnessNotices`, `QueryStateNotice`, `OpsStatusChip`, amber/red health tones or retry). Present data renders as-is with at most a neutral "as of" stamp, and absent data is a neutral placeholder. Ops state lives in the admin and operator alerts. See [Homepage: Data Health](./homepage.md#data-health); `check:architecture-boundaries` enforces it.

The Cemetery is the drawn-hero exception. Its hero is the full-width plot map under one sky that runs full-bleed through the page padding; the route head, including the Newsreader `h1`, sits over the plan's empty sky rather than in a separate band, and the One Beam metric is the count of recorded deaths, which the drawn beam rests on. [Cemetery and Compare](./cemetery-and-compare.md#ui-behavior) owns the details.

## Shared Utility Classes

Prefer the utilities loaded by `src/app/globals.css` from `src/styles/`.

| Utility | Contract |
| --- | --- |
| `.pharos-card-shell` | Default framed analytics surface using shared background, border, and elevation tokens. |
| `.pharos-interactive-card` | Clickable card hover and press motion; pair it with `.pharos-focus-ring` for the focus treatment. |
| `.pharos-control-pill` | Multi-select filter or binary toggle chip; active state uses `.pharos-control-pill-active` or `[aria-pressed="true"]`. |
| `.pharos-segmented` / `.pharos-segmented-item` | Single bordered track for mutually exclusive mode, time-range, or tab switches (`aria-pressed`, `aria-selected`, or `aria-current="page"`). |
| `.pharos-hero-kpi` | Canonical rail-page hero KPI figure (`tabular-nums slashed-zero`, neutral ink). |
| `.pharos-focus-ring` | Shared keyboard focus treatment for custom interactive elements. |
| `.pharos-table-shell` / `.pharos-table-toolbar` | Shared framing (`overflow-clip` for page-level sticky headers) and controls for tabular workspaces. |
| `.pharos-chart-stage` | Inner chart surface distinct from its surrounding section. |
| `.pharos-chart-legend-chip` | Borderless non-interactive `swatch + label` legend item (no button-pill chrome). |
| `.pharos-subtle-band` | Low-emphasis grouped information without introducing another card. |
| `.pharos-inset` | Nested tile inside a card or panel (stat tiles, metric boxes, grouped facts): `rounded-lg`, hairline border, one background wash. Notes and empty states keep `bg-muted/*`; code blocks keep their own surface. |
| `.pharos-label` / `.pharos-eyebrow` / `.pharos-numeric` | Sentence-case label, the single uppercase eyebrow, and mono tabular figures; see [Label and figure utilities](./design-tokens.md#label-and-figure-utilities). |
| `.pharos-empty-note` | Bounded `rounded-lg` empty-state treatment inside a data surface. |
| `.pharos-meta` | Compact secondary metadata. |
| `.pharos-prose-link` | Inline link treatment in explanatory copy. |
| `.pharos-disclosure-summary` / `.pharos-disclosure-row` / `.pharos-disclosure-chevron` | Styling behind `DisclosurePanel`; use the component, not the classes. |
| `.pharos-source-list` | External source list rendered by `SourceLinkList`: CSS-masked external-link glyph, focus ring and underline on bare `<li><a>` rows. |

Check the current declarations before depending on exact padding, radius, shadow, or responsive behavior. The global entrypoint imports feature stylesheets alongside the token files.

## Cards And Sections

- `src/components/ui/card.tsx` is a structural primitive. It currently has no resting `shadow-sm`; do not document or depend on one.
- Use cards for genuinely framed tools, repeated items, and modals. Do not place cards inside cards or turn every page section into a floating card.
- Cards rest flat. Hover uses `--card-shadow-hover` (`--elevation-rest`), while overlays use `--elevation-raised`.
- Keep headings, actions, and content within stable responsive constraints so dynamic labels do not resize the surrounding layout.
- Use hairline dividers and unframed bands when a card would add hierarchy without adding meaning.

## Controls And Navigation

- Use icons for familiar actions, with tooltips for unfamiliar icon-only controls.
- Use pills or segmented controls for compact mutually exclusive modes, checkboxes/toggles for binary settings, and menus for larger option sets.
- Interactive controls need a visible focus state, an accessible name, and a stable hit area. Touch targets should remain usable even when desktop controls are visually compact.
- URL-backed filters must preserve unrelated query parameters and normalize deprecated aliases at the route boundary.
- Sticky UI must account for global navigation and must not obscure anchored content.
- Native `<details>` disclosures outside the stablecoin detail module fold bar compose `DisclosurePanel` (or `DisclosureChevron` + `DISCLOSURE_SUMMARY_RESET_CLASS`) from `src/components/disclosure-panel.tsx` so expanded copy stays in static HTML without raw browser disclosure triangles.

### Control Pills

Interactive controls standardize on three families: `.pharos-control-pill` (multi-select filter/action/sort chips), `.pharos-segmented` (mutually exclusive mode, time-range, and section-tab switches), and flat `Button` (outline without resting shadow). `.pharos-toggle-pill` and solid-ink active sort pills are retired. Use `.pharos-control-pill-active` (or `[aria-pressed="true"]`) for selected chips, keep labels short enough to wrap safely, and expose group/pressed semantics appropriate to the interaction. The current visual values live in `src/app/globals.css`.

Use `ControlPillToggle` in `src/components/control-pill-toggle.tsx` (`variant="pill"` or `variant="segmented"`) for plain controlled, pressed-option groups. Callers retain labels, layout, responsive density, and state ownership. Keep radio controls, directional sort buttons, and bespoke icon/count/action or focus treatments local rather than adding modes to the primitive.

### Tape (Special)

`/timeline/` deliberately uses a wire-service treatment rather than the standard analytics card language. [tape-page.md](./tape-page.md) owns that route's aesthetic lock and exact implementation.

## Tables And Charts

- Tables are the authoritative comparison surface when users must scan, sort, or export exact values.
- Product tables compose the shared primitives in `src/components/table/`, plus `src/components/data-table-shell.tsx` for sortable workspaces. Keep raw `<table>` markup under `src/` inside `src/components/table/`, the screen-reader data table in `src/components/chart-primitives/data-table.tsx`, and test fixtures; direct shadcn table imports belong only inside `src/components/table/`. Reach for a primitive before hand-rolling a grid.
- Sortable headers expose `aria-sort`. Comparison tables retain native rows, column headers and cells; navigation belongs to a named identity-cell anchor with a real destination and `pharos-focus-ring`, without a link/button role or static row tab stop. Virtual row cursors retain their roving tabindex. Enter, modifier/middle clicks and context menus keep native link behavior. `isRowActivation` in `src/lib/row-activation.ts` guards pointer-row shortcuts: it ignores prevented events, non-primary or modifier clicks, interactive descendants (including SVG targets inside controls), portal events outside the row, and non-collapsed text selections intersecting it. A passive `tabIndex={-1}` wrapper alone does not block pointer-row activation; native controls and interactive roles still do. Bubbling focus and hover retain prefetch and scene synchronization. Row-cursor keys use a separate guard that ignores prevented events, Ctrl/Meta/Alt and interactive descendants while leaving Shift, text selections and window-targeted keyboard intent alone.
- Stablecoin table supply values preserve unavailable observations: market cap and dependent changes display `—`, unavailable sort values remain last in either direction, and CSV exports leave those cells empty. A carried/restored observation (`supplyRestored`) yields no change figure: its clock is not this window's. Historical supply gaps break the mini-sparkline instead of inventing zero samples; explicit observed zero still displays `$0` and can yield a real `-100%` contraction from a positive prior observation.
- In the stablecoin directory table, grade sorting follows the published letter, with the raw score only breaking ties inside one letter; NR and unrated rows remain last in either direction.
- Preserve horizontal access on narrow screens rather than hiding important columns without an equivalent surface. The shared table viewport renders a mobile swipe hint above the viewport; disable it with `mobileScrollHint={false}` when the surface cannot overflow, and do not duplicate the default hint.
- Charts need explicit loading, empty, stale, and error states. Freshness and methodology context belong near the data when misreading is plausible.
- Follow [data-visualization.md](./data-visualization.md) for SVG roles, equivalent accessible data, reduced motion, view-model separation, and test invariants.

## Responsive Behavior

- Use stable grids, aspect ratios, min/max constraints, and overflow rules for fixed-format tools.
- Reflow before shrinking text. Long labels and localized text must wrap without covering adjacent controls.
- Mobile may change interaction order or density, but it must preserve the workflow and the underlying facts.
- CSS can own purely visual breakpoint changes. Use runtime viewport logic only when behavior or data fetching genuinely differs.
- Verify dense and fixed-format surfaces at common mobile widths and at 200 percent zoom.

## Accessibility And Motion

- Use semantic HTML before adding ARIA.
- Every interactive element is keyboard reachable and visibly focused.
- Loading and mutation states use the appropriate `aria-busy`, status, or alert semantics without noisy duplicate announcements.
- Respect `prefers-reduced-motion`; no information may depend on animation playing.
- Filter chips retain entry motion; toasts use the standard animation utilities in `toast-container.tsx`. Base skeleton shimmer and the banner's active-pill beam remain distinct live treatments, not alternate loading or progress recipes.
- Theme swaps run inside `document.startViewTransition` (`useThemeToggle`) so charts and chrome cross-fade together; the toggle falls back to an instant swap without the API or under reduced motion.
- Decorative graphics are hidden from assistive technology. Data graphics expose a concise name and an equivalent accessible data surface as described in [data-visualization.md](./data-visualization.md).
- Text and controls must meet the contrast baseline in both themes.

## Maintenance

When a reusable rule changes, update the owning layer rather than copying the new implementation into several docs:

1. Brand, audience, or density model: [Context](#context).
2. Token value or token architecture: [design-tokens.md](./design-tokens.md) and `src/styles/tokens/`.
3. Shared utility behavior: `src/app/globals.css` and this primitive index when its contract changes.
4. Route-specific composition: the route doc.
5. Visualization behavior: [data-visualization.md](./data-visualization.md).

Use source as truth. Avoid dated redesign history, copied route rosters, and exact class snapshots in this file.
