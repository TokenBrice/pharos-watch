# Safety Score Map

The Safety Score map is a landscape poster of the graded stablecoin universe: every graded coin appears in one of five discrete grade bands, with bubble area tracking circulating supply only above a per-tier minimum and smaller assets shown as fixed-size logo presence markers. Each band is a grade-tinted field with one pattern-redundant outer edge and an in-situ label at top centre (letter, computed score range, census), so the labels read as one A-to-F scale. The chrome sits in the four corners the inscribed ellipse leaves empty: top left, the brand eyebrow with the capture date, the two-line title and the deck `Safer toward the centre`; top right, the computed A-tier share of known supply and its count; bottom left, the exact-width supply-mass bar, per-grade shares and both computed size thresholds; bottom right, the PSI level, band and basis fetched for that render, methodology version, capture time and graded count. A held publication adds a high-contrast `SCORES HELD` pill beside the eyebrow date and its hold start in the provenance corner. Only the PSI marker takes the PSI band colour. It is published at `/safety-scores/map/`, and the image itself is served from KV at `/safety-scores/map.png` on a daily cadence that is deliberately decoupled from Pages deploys.

Grades, scores, and the methodology behind them are owned by [report-cards.md](./report-cards.md). This document owns the map as a *surface*: its two editions, its publication path, its serving contract, and its operational levers.

## Why the Image Is Not a Static Asset

A daily-changing binary cannot ride the site-deploy cadence, because the daily digest cron runs *before* the daily Pages rebuild. Committing the PNG would also add a large binary to git history every day. So the poster is rendered on a GitHub Actions runner, published to the KV namespace already bound to the Pages project, and served by a Pages Function.

The render must happen on a runner: Playwright/Firefox and `sharp` are not Worker-compatible.

## Editions

One generator, one composition, two editions selected by `--edition`.

| | `--edition=daily` (default) | `--edition=monthly` |
| --- | --- | --- |
| Purpose | Living reference, always current | The campaign artifact a human posts |
| Trigger | Unattended, by the refresh workflow | Deliberate, by an operator |
| Date treatment | Capture date in the eyebrow, time in the provenance corner | Month and issue in the eyebrow, full timestamp in the provenance corner |
| Default basename | `safety-score-map-latest` | `safety-score-map-<YYYY-MM>` |
| Published to | KV, and therefore the live route | Not published by any automation |

The monthly edition is never inferred from the data clock. Archive and output naming use the **UTC run date**; visible date provenance uses the report-card capture clock (`asOfSec`). Without that split, a run on the first of a month over the previous month's data would file itself under the wrong month and collide with the existing monthly archive.

`--issue <n>` supplies the monthly issue number; it is a positive integer and applies to the monthly lockup only.

## Generator

`scripts/maintenance/build-safety-score-map.ts`, run through `npm run build:safety-score-map` (daily) or `npm run build:safety-score-map:monthly`.

An explicit `--out` must name a file with a lowercase terminal `.png` extension. Invalid filenames exit with usage code `2` before credential loading, API requests, browser launch or output filesystem work, so the sibling artifacts cannot overwrite each other.

Data comes from the keyed maintenance API — the V9 report cards, stablecoin list, and current Stability Index response — so `PHAROS_API_KEY` is required (env or `.env.local`), with `PHAROS_API_BASE` as an optional origin override. Supply is read through `getCirculatingRawOrNull()` and treated as already USD-denominated. Missing/empty supply retains null and an unavailable reason; observed zero remains an observed join. Tier totals and the mass rail are labelled known-supply subtotals/shares, never complete graded-cohort supply. `mapSummary.supplyCoverage` records completeness, observed/unavailable counts, per-asset reasons and `shareBasis = "known-mapped-supply"`. The PSI footer follows the Stability Index page's display rule: rolling 24-hour level/band labelled `24H AVG` when available, otherwise the raw current sample labelled `RAW`. A missing, malformed, future-dated, or stale PSI reading fails the render.

Beside the PNG, sharing its basename, the run writes `.svg` and `.html` (the rendered scene and its screenshot host), `.alt.json` (alt text plus the per-tier table), and `.manifest.json` (publication provenance, render counts, and the public `mapSummary`). The map keeps no historical score snapshot because comparing score movements is outside the renderer's responsibility.

Supply freshness is transport provenance, separate from the body-only Stablecoin List schema and the report-card capture clock. The generator preserves `X-Data-Updated-At`, `X-Data-Age`, `Date`, `Age` and `Warning`; it prefers a valid absolute source clock, otherwise reconstructs it from origin `Date` minus edge `Age` (zero when absent) minus the required origin `X-Data-Age`. Numeric headers must be finite nonnegative decimal values; missing or malformed provenance never falls back to request time. The SVG metadata and both JSON sidecars carry `supplyFreshness`, including the admitted source clock/basis, original headers, assessment clock, age and the shared `STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC` budget (2x the `sync-stablecoins` interval).

Every figure on the poster is computed from the fetched data. No headline number is a literal — under an unattended daily cadence a hardcoded figure becomes a published falsehood within days.

Bubble area tracks circulating supply above disclosed per-tier thresholds; smaller assets use fixed presence markers, never fake proportional bubbles. Grade boundaries remain discrete: plus/base/minus modifiers use bounded lanes inside a grade, not continuous score-to-radius placement. The adaptive A core and B–F guides preserve every entry exactly once. Capacity grows through guide splits before shrinking bubbles or using the bounded fallback marker floor; one grade's growth does not unnecessarily degrade another.

Geometry, marker dimensions, logo plates and packing parameters are owned by `scripts/maintenance/build-safety-score-map.ts` (`DEFAULT_CORE_ZONE` and its fitter). The generator checks guide closure, empty arcs, annotation clearance and cross-grade overlap. Firefox verifies real text bounds. A layout that cannot fit readably throws `SafetyMapCapacityError` / `layout-capacity-exhausted` with limiting geometry; it never drops coins or bypasses guards.

`publicationAnnotationRequests()` directly builds the three mandatory fixed panels. Their complete placed scene is validated once before SVG rendering; no candidate search or optional degradation is involved. Successful manifests preserve `chipsDrawn: 3` and `chipsDropped: 0`.

The supply-mass rail is exactly proportional to known mapped supply, with no minimum segment width or separator subtraction. The fixture and growth/capacity cases belong to the generator tests, not a frozen census here.

Nightly validation runs the real-browser clock suite's full-render group in Linux Firefox and rejects a missing or skipped case; see [Scheduled validation](./testing-ci-pipeline.md#scheduled-validation) for its summary and retained execution report. Linux is authoritative for this geometry check; macOS text boxes measure about 2 px wider and can fail the same fixture.

### Guards

The generator exits non-zero rather than publishing something wrong. All of these are unconditional:

- **Canonical inputs.** Report cards must satisfy the canonical API schema. Their publication status and capture time are preserved as provenance but do not gate rendering: a valid held or aged Safety Score publication still renders. The PSI sample must remain future-free and within the shared Stability Index endpoint freshness budget because the poster presents it as current context.
- **Supply freshness.** At the same assessment clock used for PSI, list supply must be future-free and strictly younger than the shared stablecoins consumer admission window (2x the `sync-stablecoins` interval, matching the PSI rule); the shorter public endpoint budget would reject ordinary between-write ages and any single missed producer cycle. A stale/degraded `Warning` remains a rejection even if reconstructed age looks fresh. Stale, future or unassessable supply fails before browser launch or output writes, leaving the prior poster intact; recent ratings cannot clear this gate, and held/aged ratings do not make fresh supply stale.
- **Input hygiene.** The canonical API schema enforces unique card IDs, finite in-range scores, grade vocabulary and score/grade agreement before map projection. Pipeline-gap cards are excluded from grade bands. Negative finite supply buckets fail closed before the supply join.
- **Join coverage.** At least 95% of graded cards must join an admitted observed supply (including explicit zero). Unavailable entries retain fixed presence markers and are excluded only from known-supply sums/shares. Count coverage does not bound the missing dollar amount and never certifies complete-cohort value.
- **Grade vocabulary.** An unrecognized grade letter fails; a silently dropped tier is worse than no map.
- **Finite geometry.** A non-finite bubble scale or radius fails, as does an empty graded set.
- **Composition and annotations.** The corner blocks join the annotation scene as reserved regions (headline, supply key, provenance) or obstacles (the stepped title), each inflated toward the map; with that clearance every block lies wholly outside the outer ellipse bounding every mark, so no census can crowd the corner type. In-map slots are obstacles too: nothing may touch a label. The fixed headline, supply key and provenance are all required; any collision or invalid geometry fails the render rather than dropping a panel. Validation retains every scene circle, slot/masthead rectangle, orbit and reserved-region allowlist, with the same frame, gap and collision tolerances. The composition linter rejects an outer band with a bare arc: a run of circumference no mark or label slot occupies, wide enough for the band's median mark and over three times its mean unoccupied run. It measures emptiness between mark edges along true ellipse arc length, not angle between centres, because one dominant asset legitimately spans a wide angle while leaving no space beside it. Firefox `getBBox()` measurements of the corner groups, title lockup and every in-map label are revalidated before the screenshot.
- **Edge clearance.** Every planet edge must stay at least 14px inside the top and bottom canvas edges, or the render fails.
- **Fonts.** Each family is checked explicitly; `document.fonts.ready` resolves even when a face fails, and fallback metrics visibly change the publication typography.
- **Raster size.** The screenshot must come back at exactly 3200x1800 (1600x900 at `deviceScaleFactor: 2`).

There is deliberately no day-over-day score, grade, tier, leader, census, supply-movement, or missing-logo comparison. The Safety Score publication pipeline and its history own movement validation; the map's single responsibility is to render the canonical publication it receives. This prevents legitimate scoring or methodology changes from blocking the presentation surface.

## Publication

`.github/workflows/safety-map-refresh.yml` owns checkout, credentials, scheduling, and artifact upload in one main-only job. Native Node reads the KV REST listing and manifest before installing dependencies and emits `should_render` and a plan token. Only a render installs the workspace and Firefox, bootstraps generated inputs and uses Wrangler for publication. The summary also runs on native Node. `scripts/maintenance/publish-safety-score-map.ts` owns explicit `plan`, `render`, `publish`, and `summary` phases. The token binds render/publish to the saved local plan state; it is not a publish-time live-KV compare-and-swap. One guarded summary covers both no-op and render/publish outcomes after a successful plan.

The workflow reads the live manifest only in the plan-before-browser phase. The plan runs in one of two modes: `ensure` (every `schedule` run and the Worker's pre-digest dispatch) exits early, rendering and writing nothing, whenever the live manifest already carries today's date, whatever that map's data age; `force` (the default for a manual `workflow_dispatch`) always renders, so an operator can supersede a bad same-day poster. `ensure` never re-renders a live same-day date because its dated PNG is the URL the digest has already embedded and CDNs cache as `immutable`. When needed, the conditional render phase installs Playwright/Firefox, renders the daily edition, builds the compact KV manifest from the renderer's manifest sidecar, and publishes. Key order is load-bearing:

| Key | Contents |
| --- | --- |
| `safety-map:alt:latest` | Alt text and the per-tier table |
| `safety-map:YYYY-MM-DD.png` | Dated image — the URL the digest embeds |
| `safety-map:latest.png` | Same bytes, stable URL for the site |
| `safety-map:latest.webp` | 800×450 WebP teaser derived from the same PNG render |
| `safety-map:latest-400.webp` | 400×225 mobile WebP teaser derived from the same PNG render |
| `safety-map:latest.json` | Manifest — **written last, the commit marker** |

Manifest-last prevents a new manifest from advertising before its image writes and dated-PNG hash readback complete. A failed readback leaves the stable latest image untouched, but KV keys are not atomic: a same-day `force` can overwrite the dated image while the prior manifest still references it. The backwards-time guard compares against the manifest saved during planning, not a fresh live read; workflow concurrency serializes this workflow's runs.

An unconfirmed publication is summarized as incomplete or unverified, never as proof that live keys are unchanged or consumers are unaffected. The manifest itself may have been written before a lost acknowledgement or failure saving local state; inspect the publish logs and live KV to verify the served key set.

Keys live under the single-purpose `safety-map:` prefix inside the existing `SELECTOR_SNAPSHOTS` namespace — the same namespace `functions/selector-snapshot/[[path]].ts` uses. Reusing it changes account state not at all, so the weekly Cloudflare account-state drift check needs no manifest update. (R2 was rejected for this reason among others: that check normalizes `d1` and `kv_namespace` bindings only, so an R2 bucket would be unmonitored surface.)

Failure surfaces as a red run and a GitHub notification. Independently, the digest watchdog checks `/safety-scores/map.json` from 07:15 UTC and raises advisory `map-producer-lag` when the manifest is not today's, or when it is dated today but the digest's resolver would reject it (invalid manifest, or its `asOfSec` at or beyond the 72-hour data budget). On the 15-minute status lane its first check lands at 07:24, leaving about an hour before the 08:29 digest. This advisory neither consumes the digest publication alert cooldown nor degrades the sentinel run; digest publication stays unblocked.

The retained render artifact includes `latest.png`, its derived `latest.webp` and `latest-400.webp`,
alt JSON and both manifests, so publication failures retain the exact teaser
bytes alongside the full-size poster.

### Pre-Digest Producer Kick

GitHub scheduled starts are not a timely-publication guarantee. The Worker therefore owns a bounded pre-digest dispatch independent of the schedule queue; scheduled slots remain a fallback, not the digest's sole trigger.

`worker/src/cron/safety-map-producer-kick.ts` runs as the budget-only `safety-map-producer-kick` surface on the five-minute digest trigger poll. Between 06:20 and 08:00 UTC it reads the manifest date; only a manifest dated today suppresses action, so an unreadable manifest is treated as missing rather than as published. Otherwise it dispatches `safety-map-refresh.yml` on `main` in `ensure` mode through the GitHub REST API with the Worker's `GITHUB_PAT`, at most three times per UTC day and at least 15 minutes apart. Each attempt is claimed in the D1 `cache` key `safety-map:producer-kick:v1` before the request is sent, so a lost response costs one bounded attempt and never loops. A render takes about three minutes, so the three attempts (normally 06:20, 06:35, 06:50) finish well before the digest. Outside the window the surface makes no reads and records nothing; its status telemetry therefore uses a one-day interval.

During its window the surface reports `current`, `dispatched`, `awaiting-render` (spacing has not elapsed), `dispatch-failed`, `attempts-exhausted`, or `token-missing`; the last three are `degraded`. Outside the window it returns `outside-window` with no recorded outcome. A persistent render failure consumes all three attempts and is then left to operator alerts: retrying a deterministic generator guard cannot fix it.

### Provisioning

`vars.SAFETY_MAP_KV_NAMESPACE_ID` and `secrets.SAFETY_MAP_KV_TOKEN` are provisioned. The token is scoped to *Workers KV Storage: Edit* on that one namespace and is deliberately **not** `CLOUDFLARE_API_TOKEN`, the broad account token that deploys production Pages. Scoping this writer to one namespace keeps an unattended browser job away from the deploy token, while scheduled read-only workflows (for example `curation-weekly.yml`) use the read-only `CLOUDFLARE_MONITOR_API_TOKEN` and fall back to that account token only until the monitor token is provisioned; those jobs gate on `refs/heads/main` before checkout, so a feature-branch dispatch cannot reach the credential.

The Worker kick reuses the Worker secret `GITHUB_PAT` that the feedback issue bridge already requires. It must be a fine-grained token limited to this repository with only *Issues: Read and write* (feedback issue creation) and *Actions: Read and write* (this workflow dispatch), plus the mandatory *Metadata: Read-only*. A classic `repo` token is not allowed: it grants write access to every repository of the owner. A token without Actions write access surfaces as `dispatch-failed` with `dispatch-http-403` on the kick surface.

The workflow keeps one daily schedule, 07:20 UTC (ahead of the scheduled digest), as a no-cost fallback behind the Worker kick: `schedule` runs plan in `ensure` mode and exit early once today's map is live. It also supports `workflow_dispatch` with a `mode` input (`force` by default for operators, `ensure` for the Worker).

## Serving

The page and its social preview describe the poster's five A-to-F grade bands. **Embed the map** provides copyable Markdown and HTML snippets. Both display the latest PNG at `/safety-scores/map.png` and link back to the poster page at `/safety-scores/map/`.

`functions/safety-scores/map.png.ts` and `map.webp.ts` serve the PNG and latest WebP teasers from KV. Both allow GET/HEAD only; HEAD returns GET headers without a body. `map.webp.ts` accepts an optional `?w=400` query parameter for the mobile `400×225` derivative (`safety-map:latest-400.webp`), gracefully falling back to `safety-map:latest.webp` if the mobile key has not been populated yet, and rejecting any other `w` value with `400 no-store` without touching KV. [Teaser presentation](#teaser-presentation) owns generation and fallback.

`functions/safety-scores/map.json.ts` serves the manifest commit marker at `/safety-scores/map.json` with `no-store`. The daily digest reads this bounded endpoint to validate publication date and data freshness without adding the Pages KV namespace to the API Worker. A same-day manifest is current; when publication is late, the newest manifest up to two whole UTC days old may be carried forward. Missing, malformed, unreachable, or older state makes the map attachment unavailable, but never withholds the digest itself (see the bounded carry-forward pairing below).

`?date=YYYY-MM-DD` selects the dated archive, validated against a strict pattern; anything else is a 400. The Function never lists the namespace and never accepts a caller-supplied key fragment beyond the date. The archive lives on a query parameter rather than a nested path segment so it cannot shadow the static `/safety-scores/map/` page; Cloudflare includes the query string in the default cache key, so the two remain distinct cache entries.

Cache headers differ by resource: `latest.png` and `latest.webp` get the same short edge TTL with a long `stale-while-revalidate` grace window; dated PNG URLs are served as `immutable`, although a same-day `force` rerender can overwrite their KV bytes without changing the URL.

Missing binding/object returns `404 no-store` (the deliberate kill switch, unlike selector-snapshot misconfiguration); thrown KV reads return `503`.

## Teaser Presentation

React emits media-scoped, eager, high-priority image preloads in the document head before framework script chunks (`media="(max-width: 639px)"` for `/safety-scores/map.webp?w=400` and `media="(min-width: 640px)"` for `/safety-scores/map.webp`, with no un-scoped duplicate). The static SEO gate checks that order and excludes eager Recharts vendor scripts on `/safety-scores/`. The page server-renders the hero skeleton, this teaser and the dated preview into the first HTML flush outside any Suspense boundary; their only client modules are the teaser's image fallback (`map-preview.tsx`) and the mount island (`live-island.tsx`). The island imports the live client (ratings, filters, cards) after hydration, so none of its chunks shares the first-load link with the teaser. The server-rendered nodes stay mounted while the initial ratings request is actively fetching and the preview is eligible. When the live view takes over, it keeps the teaser's resolved image state and moves focus to the matching link or the results section when a focused link disappears. Live mini cards inside it still load through a route-local dynamic import only when ratings render; their loading skeleton reserves the existing 274px card estimate. A server-side `dynamic()` island would undo both: it does not code-split, and React outlines its large boundary into a hidden streamed segment. Other routes keep their existing card loading behavior.

`functions/safety-scores/map.webp.ts` serves the latest teaser at `/safety-scores/map.webp` (and the 400×225 mobile derivative at `/safety-scores/map.webp?w=400`, falling back to `latest.webp` before the first mobile-key refresh), with the same GET/HEAD, missing-object and KV-failure semantics as the PNG. The publication render phase resizes the exact rendered PNG to 800×450 (WebP quality 78, effort 6) and 400×225 (WebP quality 74, effort 6) before building the manifest, which records both byte sizes (`webp` and `webpMobile`); both WebP keys are written before the manifest commit marker. `/safety-scores/` renders its hero and this teaser inside a `<picture>` element (`<source media="(max-width: 639px)" srcSet="/safety-scores/map.webp?w=400" type="image/webp" />` beside the desktop `<img src="/safety-scores/map.webp" />`) before data loads (stats show skeletons, never numbers) so high-DPR phones still fetch the 400px teaser rather than the desktop asset, while tablets, whose one-column teaser is wider than 400px, fetch the 800px asset. If the WebP fails (missing derivative, transport or decode error), the `<source>` drops and the same image element switches once to `/safety-scores/map.png`, retaining high priority, decorative alt text, aspect ratio and the named map link. Pre-hydration failures take the same path. Only a failed PNG fallback displays the unavailable preview, so an older publication without a WebP remains visible. A successful WebP never requests the PNG. The map page and download control retain the full-resolution PNG. A same-day `ensure` remains a no-op; `force` or the next day's publication creates the new key.

The page at `src/app/safety-scores/map/page.tsx` embeds the image with a download link and prose on how to read it. `src/app/safety-scores/map/poster.tsx` swaps in an explanatory panel on image error, so both the local-development state (no Pages Function exists under `next dev`) and the post-kill-switch state read as deliberate rather than broken.

## Digest Map Pairing (Bounded Carry-Forward)

The digest attaches a map when all four hold:

1. `safety-map:latest.json` exists,
2. `manifest.date` is the requested UTC date or no more than two whole UTC days older,
3. `manifest.asOfSec` is future-free and under 72 hours old, and
4. a HEAD probe confirms that the dated PNG for `manifest.date` exists and is served as `image/png`.

It embeds the **dated** URL built from `manifest.date`, never `latest.png`. A new date gives Telegram and X a new URL; a same-day `force` retains the URL and cannot guarantee replacement of cached images. A carried-forward attachment and its channel captions name the date the poster actually depicts; only a current attachment is described as today's map.

When available, X downloads the PNG, uploads it through the OAuth 1.0a media endpoint, and references the returned media id on the digest post. Telegram stores the canonical dated URL and the depicted date inside the immutable outbox payload, downloads the dated PNG inside the Worker (validating HTTP 200, `image/png`, and a 5 MiB bound), and uploads the bytes directly via `multipart/form-data` to `sendPhoto`, captioned `Safety Score map · <date>`, immediately before the text chunks. A dedicated `media_state` column (`none` / `pending` / `sent`) advances only on an accepted photo send, so the media step joins the accepted-chunk cursor contract: a pre-connect map fetch failure or retryable photo failure never advances the chunk cursor, and a text retry never resends an accepted photo.

If any condition fails, the digest still generates and delivers without the map attachment or map prose; map unavailability is not a digest precondition. The resolver reports the bounded reason (`manifest-http-<status>`, `manifest-invalid-json`, `manifest-invalid`, `manifest-too-old`, `manifest-data-stale`, `image-http-<status>`, `image-content-type`, or `read-failed:<detail>`) for observability, while a valid carried-forward manifest keeps the dated attachment available. An X media-upload failure after the pairing check remains a channel-local retryable definitive failure; it does not withhold the digest or the other channel.

## Kill Switch

Three levers, in increasing order of what has already escaped:

1. **Stop generating.** `gh workflow disable safety-map-refresh.yml`. Previously published keys stay live and served. A disabled workflow also refuses the Worker's pre-digest dispatches; the kick surface then reports `dispatch-failed` until its daily attempt budget is spent.
2. **Stop serving the image.** Delete `safety-map:latest.png`, `safety-map:latest.webp`, `safety-map:latest-400.webp`, and today's dated key plus any dated keys still eligible for the two-day carry-forward window, then purge the `pharos.watch` zone cache in the Cloudflare dashboard (Caching → Purge Everything). The Functions then return 404 with `no-store` and the pages render their unavailable panels. No Pages release is required.

   The purge is not optional. Both latest image formats are served with `s-maxage=300, stale-while-revalidate=86400`, so a deleted key can keep being served from the edge for up to a day. Dated keys are `immutable` and will not re-validate at all until purged.

   Deleting `safety-map:latest.json` is a **different** lever with a different scope: the image Functions never read the manifest, so the images keep serving. What the manifest controls is whether the digest carries a map (see above); deleting it removes the map attachment but does **not** hold the digest. Delete the manifest to pull the map from social channels; delete the PNG and WebP keys to stop it appearing on the site. To stop both, delete the manifest and all applicable image keys.
3. **A bad image is already live and scraped.** Re-render, overwrite the keys, and purge the `pharos.watch` zone cache in the Cloudflare dashboard. This purges Pages, not social CDNs. A same-day `force` keeps the dated URL and may remain stale there; only a new date gives the next post a new URL.

## Related

- [report-cards.md](./report-cards.md) — the grades and scores the map draws
- [digest-pipeline.md](./digest-pipeline.md) — the intended consumer of the manifest
- [scripts.md](./scripts.md) — the generator's row in the script inventory
- [og-images.md](./og-images.md) — the other rendered-image pipeline, which is deploy-coupled by contrast
