# Compliance Tracker

Route contract for `/compliance/`, the combined public compliance workbench, and its two dedicated regime hubs, `/compliance/mica/` and `/compliance/genius-act/`.

The tracker is informational and source-backed, not legal advice. Missing regime metadata means not assessed; it must not be interpreted as out of scope, authorized, or non-compliant.

## Ownership

- Route shell and metadata: `src/app/compliance/page.tsx`; the title and description count from `buildComplianceSummary()` and `GENIUS_REGIME_STATE`, the same build-time summary the hero renders
- Client filter/search/table behavior (lazily loaded by the page shell): `src/components/compliance/compliance-client.tsx`
- Row projection, sorting, regime state, and summary: `src/lib/compliance-model.ts`
- MiCA labels/presentation: `shared/lib/mica.ts`
- GENIUS labels/presentation: `shared/lib/genius.ts`
- Effective-state owner: `shared/lib/compliance-regime-state.ts`
- Metadata source: `shared/data/stablecoins/domains/compliance/<id>.json`, merged by the catalog loader into generated client/compliance projections
- Regime hubs: `src/app/compliance/mica/page.tsx` and `src/app/compliance/genius-act/page.tsx`, server-only tables from `src/components/compliance/regime-hub-sections.tsx`

All three routes are statically exported, indexable, and included in the sitemap. It uses checked-in editorial metadata and does not require a Worker endpoint, D1 table, cron job, or API hook.

## Page Composition

The page has three URL-backed views:

- **Overview** shows one compact directory row per assessed coin — every active coin with a MiCA or GENIUS assessment, plus pre-launch coins with a GENIUS assessment — with its peg and MiCA and GENIUS status badges. Unassessed, frozen, quarantined, and delisted coins do not appear. A status badge opens the matching regime view with that status filter; a dash means no assessment for that regime.
- **MiCA** groups the full-detail MiCA rows into ordered status bands.
- **GENIUS** groups rows into ordered status bands while preserving the model-owned main-table versus Implementation Watch split and effective-state empty state.

The workbench is client-only (`ssr: false` in `src/app/compliance/client.tsx`): the static export carries the server-owned hero and regime summaries plus a four-row loading skeleton (every placeholder row ships twice, as HTML and RSC, inside the HTML budget), never a prerendered panel. All three tabpanel containers (`compliance-overview-panel`, `compliance-mica-panel`, `compliance-genius-panel`) stay in the DOM as `aria-controls` targets, but only the selected one mounts its rows; Overview is the default. Tabs use stable IDs (`compliance-tab-all`, `compliance-tab-mica`, `compliance-tab-genius`), `aria-controls`/`aria-labelledby` pairs, and roving `tabIndex`; Left/Right wrap and Home/End jump, activating through the same state writer as a click. Regime status filters and MiCA token type apply only to the selected regime and clear on tab switches; peg and search filters apply to every view.

`src/lib/compliance-model.ts` is the authority for view projection, band order, default-collapsed statuses, and which GENIUS rows appear in the main table versus Implementation Watch. Default-collapsed bands render as one disclosure row until expanded. Search results and specific status-filter results automatically expose matching rows in those bands. Mounting a panel never expands a default-collapsed band.

Regime tables keep the scan surface to Coin, Status, Pathway / Type, Authority, and Issuer Entity. Rows with source, review, or (for GENIUS) reserve-disclosure detail expose a button-controlled full-width fold. Each mounted row's fold renders with `hidden` until opened; it carries MiCA source links, and for GENIUS the summary review date plus reserve-disclosure facts. A base-catalog report note alone does not create that section, and the disclosure verdict is the recorded tri-state (`Published` / `Not found` / `Not recorded`), never a bare "Disclosure". Full GENIUS review evidence and source references still load only when the row is expanded. Default-collapsed bands keep their lazy row mounting, so a mounted panel covers the default-expanded bands' summary members only, not every assessed record. The Overview directory has no row folds and does not require horizontal scrolling. It renders through the shared `ReferenceTable` (`src/components/reference-table.tsx`): 25 rows per page with a sticky header and a `Showing a–b of N coins · Page x of y` footer. MiCA/GENIUS sort headers cycle ascending, descending, default.

The unfiltered summary hero surfaces truthful live counts (MiCA Authorized as a share of in-scope MiCA rows alongside total assessed, plus GENIUS Active Signals, approvals plus issuer or filing signals, with quick-filter links), folds "How to read status" and "GENIUS regime state" behind a collapsible disclosure, and includes linked MiCA and GENIUS status-distribution bars. Each bar segment and legend item toggles the corresponding regime/status filter; every GENIUS neutral outcome (`No Public Auth Found`, `Not Applicable`, and hatched/dashed `Unknown`) renders as a visually distinct segment. Below the hero, two server-owned regime summaries (MiCA-authorized active coins; GENIUS approvals and issuer-intent or filing signals) link each coin's profile and the matching hub; each lists at most 12 coins and shows `Showing N of M` when bounded, with the caption naming the full count. The route title is the cross-regime `Stablecoin Compliance Tracker: MiCA & GENIUS Act`; counts live in the description. GENIUS captions, description and FAQ copy branch on `isGeniusEffective` and count reviewed approvals (`ppsi-approved`, `state-qualified`) apart from intent signals (`countGeniusSignals()`), so no pre-effective or no-approval wording is hardcoded.

Peg and search filters apply in all three views. Status filters appear only in regime views, and MiCA token type appears only in the MiCA view.

Do not restate regime eligibility or legal classification logic in this route doc. Canonical modeling and research rules live in:

- [mica-tracker.md](./mica-tracker.md)
- [genius-tracker.md](./genius-tracker.md)

## Regime Hubs

`/compliance/mica/` and `/compliance/genius-act/` render as static HTML with no client island, so each detailed row's status, entity and profile link is visible without JavaScript. Large neutral groups (hundreds of coins) render as a count and a filtered workbench link to keep each hub under its 350 KB HTML budget; every coin's status stays on its profile. Row-header weight and the muted secondary line (`<small>`) are styled once on the table, and MiCA evidence links name their source host, so per-row markup stays small. Both hub titles take the layout's `| Pharos` suffix. Each `Dataset` JSON-LD carries a Pharos URN `identifier` (`urn:pharos:dataset:compliance-mica`, `urn:pharos:dataset:compliance-genius-act`) and its canonical URL as `sameAs`. Both read `buildComplianceLifecyclePartition()` in `src/lib/compliance-model.ts`, the same lifecycle and Implementation Watch partition as the workbench; neither counts raw sidecars.

- **MiCA** (`MiCA-Authorized Stablecoins: EU EMT & ART`): headline counts (authorized, pending, non-compliant, in scope, out of scope, assessed) cover active coins only. One table groups active in-scope rows by status with token type, issuer entity, competent authority, white paper, first other evidence reference (linked by its source host; the full label stays on the coin profile), and the dated release-snapshot Safety Score (`Not rated` when absent, never zero). The white paper is the most recent reference whose label names a white paper and whose URL is not a register listing (ESMA host or `.csv` extract); recency reads the date in the URL or label, and list order breaks ties. Otherwise the cell reads `Not recorded`. Active out-of-scope coins are a count linking to the filtered workbench (`?regime=mica&status=out-of-scope`), not a list. Pre-launch and frozen/delisted coins are separate lifecycle sections listing profile links by status, excluded from the active counts; quarantined coins never appear. MiCA sidecars carry no review date, so the `Dataset` JSON-LD omits `dateModified`.
- **GENIUS Act** (`GENIUS Act Stablecoin Compliance Tracker`): counts for approvals, intent signals, reviewed rows, main table and Implementation Watch; the regime timeline from `GENIUS_REGIME_STATE` (public law, first final rule, the `2027-01-18` statutory fallback, review date); issuer-pathway counts for every statutory pathway, where an empty pathway states that no reviewed issuer is recorded there; and one table of approval, signal and unresolved rows grouped by populated issuer pathway, with status, issuer entity, regulator, reserve disclosure, redemption policy, monthly attestation (`Published` / `Not found` / `Not recorded`) and the summary review date. `No Public Auth Found` and `Not Applicable` are counts linking to the filtered workbench, not lists. The detail table is omitted, with a one-line note, when no row qualifies. The copy keeps implementation signals distinct from legal approval and follows `isGeniusEffective`: reaching the effective date changes no row. The `Dataset` JSON-LD dates from the newest recorded row `reviewedAt`.

`npm run seo:check` asserts that `/compliance/` prerenders no workbench rows and links both hubs, and that each hub table (`compliance-mica-authorization`, `compliance-genius-watch` inside `#implementation-watch`) appears once, outside any `hidden` element, with profile links, regime-scoped representative rows, MiCA source links, and GENIUS review dates.

EUR and USD peg hubs, the regulatory standing rows on stablecoin profiles, the passport GENIUS visa, and the EURT MiCA case study link to the matching hub.

## URL Contract

- `regime=all|mica|genius`
- `status=<regime status>`
- `type=EMT|ART` for MiCA token type
- `peg=<PegCurrency>`
- `q=<search>`

Absent `regime` selects Overview unless canonical `status` or `type` values infer MiCA, or a GENIUS-only status infers GENIUS. `COMPLIANCE_URL_SCHEMA` owns `regime`, `status`, `type`, and `peg`; `useUrlSearchSync` owns `q`. The Overview directory owns `sort` (`mica-asc`, `mica-desc`, `genius-asc`, `genius-desc`; anything else is default order) and `page` (1-based, omitted on page 1); a peg, search, or sort change returns it to page 1. Retired `tokenType` and `pegCurrency` aliases are ignored, losing their filters and regime hints without a shim. Changing views clears regime-specific status/type state. Status badges and hero segments write destination regime and status together. Search follows browser Back/Forward; writes preserve unrelated query parameters and the hash.

The regime headings are ordinary permalinks: `/compliance/?regime=mica#mica` (`h2#mica`, `MiCA authorization`) and `/compliance/?regime=genius#genius` (`h2#genius`, `GENIUS Act status`). The heading text is the link. These are navigational state URLs, not canonical or sitemap entries. Because panels mount lazily, the browser's load-time fragment scroll cannot reach them, so the client owns all four legacy anchors: `#data` (the workbench section, any view), `#mica`, `#genius`, and `#implementation-watch` (GENIUS). Once URL state is ready and the target's panel is mounted and visible, the client scrolls to it once; a fragment on its own never selects a regime and never scrolls a hidden panel. Ordinary tab switches do not move focus to a heading.

## Data Projection

The overview shows the ESMA CASP remediation deadline (2027-01-08) and the statutory effective date from `GENIUS_REGIME_STATE`. Neither date advances the curated regime phase. The server-rendered Regulatory Change Ledger shows the latest eight dated active-coin assessments from the full registry, sorted by review date then coin ID. It links the first recorded reference and flags explicit negative-evidence reviews. Undated MiCA rows stay out of this list. A review can reaffirm a status without changing it.

The global client list carries no compliance profiles; per-coin detail projections carry MiCA and full GENIUS evidence. `/compliance/` bundles the generated summary for posture, regulator, and disclosure columns, including MiCA references. GENIUS omits `references`, `negativeEvidenceReview`, `applicabilityBasis`, and `notes`. The summary includes `reviewedAt`; its `Reviewed YYYY-MM-DD` line in the row fold is the single review-date owner before and after evidence loading. A missing summary date stays unavailable, and no build, latest-report, or effective date substitutes. Opening a GENIUS fold loads full evidence through `loadClientStablecoinDetail(id)`, with session caching and retryable errors; summary columns and the summary date do not wait. Loaded evidence contributes its reviewer credit and narrative without repeating the date. The summary carries the base catalog's `proofOfReserves.latestReport` for GENIUS rows; report-date semantics follow [Stablecoin data](./stablecoin-data.md#registry-editing-entry).

Source links combine top-level and nested references and de-duplicate them before presentation. Schema and projection changes must keep the generated client artifacts aligned.

`src/lib/compliance-model.ts` owns list/overview projections only. The fold's loader and session cache live in `src/lib/compliance-evidence.ts`, so importing overview sorting or row helpers never reaches the per-coin detail import context.

## Legacy Route

`public/_redirects` sends `/mica`, `/mica/` and every `/mica/*` path directly to the `/compliance/mica/` hub (301). `/mica/` is not a sitemap, navigation, or App Router surface.

## Maintenance

For metadata changes, follow [mica-tracker.md](./mica-tracker.md), [genius-tracker.md](./genius-tracker.md), and the relevant research skill, then regenerate stablecoin artifacts and run stablecoin-data checks.

For route changes, verify URL normalization, both regime tables, generated projections, sitemap/metadata behavior, and route-focused tests. Update the canonical regime doc when schema or classification criteria change; keep this file focused on composition.
