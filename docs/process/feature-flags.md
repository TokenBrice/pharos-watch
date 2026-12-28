# Feature Flags

Feature flags gate selected frontend changes. Defaults and lifecycle dates live in `src/lib/feature-flags.ts`: default-off flags enable only on literal `true`, while default-on flags roll back only on literal `false`.

To enable a default-off flag locally: `NEXT_PUBLIC_PHAROS_<NAME>=true npm run dev`.

To disable a default-on flag locally, set that flag to the literal string `false`, for example `NEXT_PUBLIC_PHAROS_HERO_VERDICT=false npm run dev`, `NEXT_PUBLIC_PHAROS_DEPEG_RESOLVER=false npm run dev`, or `NEXT_PUBLIC_PHAROS_DEPEG_RESOLVER_REVIEWER=false npm run dev`.

To enable in prod: set the env var as a GitHub repository Variable. The Pages build runs in GitHub Actions, so Cloudflare Pages dashboard variables are runtime-only for this app and are not inlined into the static bundle.

Implementation lives in `src/lib/feature-flags.ts`. The flags are read at usage sites by name. Their names are declared with empty values in the generated `.env.example` from `shared/lib/env-contract/registry.ts`; no `.env` value sets a default. Next config supplies an explicit `"false"` build value for an unset session flag so the bundler can eliminate its disabled branches.

The site-session widget and request manager load through flag-guarded dynamic imports. With the flag off, the eager API bridge has no session-manager, notice UI, query recovery, or token-crypto dependency; shared session constants live separately from the signing helper.

## Flags

Each flag's default and `expiresAt` are owned by `src/lib/feature-flags.ts`; read them there rather than from this page.

The flag source owns the active inventory; the table below describes its user-facing surfaces. Removal of a no-longer-consumed GitHub Variable is a separately authorized operator action, not an automatic consequence of a code change.

| Flag                                         | Gates                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK`      | Turnstile browser-session widget, bounded live-data wait and single session retry; also requires `NEXT_PUBLIC_TURNSTILE_SITE_KEY` |
| `NEXT_PUBLIC_PHAROS_QUIET_DEVIATIONS`        | Idea 19 (quiet calm deviations + magnitude-aware mcap delta)                        |
| `NEXT_PUBLIC_PHAROS_HERO_VERDICT`            | Idea 1 (hero archetype verdict chip; the `oneLiner` and AI summary are not gated)   |
| `NEXT_PUBLIC_PHAROS_DEPEG_RESOLVER`          | DDR module on `/depeg/` and its inputs to the depeg outlook hero; live Now strip on open `/depeg/[event]/` pages, homepage DDR overview; detail DDR card and DDR track-record section; master-gates DDRR (rollback) |
| `NEXT_PUBLIC_PHAROS_DEPEG_RESOLVER_REVIEWER` | DDRR module below DDR on `/depeg/`, homepage reviewer panel and detail DDR track-record section (emergency rollback) |

Dated flags carry an `// expiresAt:` comment immediately above the flag key in `src/lib/feature-flags.ts`; undated flags have no expiry. By the deadline, either retire the flag after acceptance or extend its date with a documented retention rationale. Documentation alone does not waive expiry; flag lifecycle dates are reviewed manually.

## Flip readiness gates

What must be true before turning each flag on in production:

### `NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK`

- [ ] Pages session endpoint, signing key and Turnstile keys are deployed; the public site key and flag reach the Pages build as GitHub Variables.
- [ ] Worker remains in `observe`; a rebuilt Pages release and automation canaries are green.
- [ ] Cold/returning visits pass in Chrome, Firefox, Safari and the Telegram Mini App webview on the canonical site and ops hosts, without CSP or Safe Browsing regressions; blocked checks show the reload notice.
- [ ] Measure cold-visit script/token/session milestones using the `pharos-session-script`, `pharos-session-token` and `pharos-session-ready` User Timing marks against the accepted 1–2 second first-visit delay; returning visits reuse the 7-day session and load no challenge script until less than 24 hours remain; visible-tab renewal never delays valid-session reads, and slow challenges preserve the three-second read-wait bound.
- [ ] Before separately enabling Worker enforcement, five days of observation meet the approved session-coverage, rate-budget and first-visit-delay gates. Enforcement still needs the owner's go; flag enablement alone does not authorize it.

Enable the flag only after the first three gates pass; the observation gate governs the later enforcement flip. Review its lifecycle deadline after rollout acceptance; an empty public site key always disables the browser gate.

### `NEXT_PUBLIC_PHAROS_QUIET_DEVIATIONS`

- [x] Magnitude-aware `getTrendClass` lands behind the flag (`src/lib/stablecoin-detail-hero-view-model.ts`).
- [x] WCAG AA contrast spot-check on calm/warn/severe tokens in light and dark themes: [immutable CLI review](https://github.com/TokenBrice/pharos-watch/blob/e4e09b34e3b43baadd656471b973c686b34c1c27/docs/process/feature-flags.md#2026-07-29-lifecycle-review). This does not close human visual acceptance.
- [ ] Visual review on USDC + USDe + a coin with an active depeg.

### Retired mobile sticky summary flag

`MobileStickySummary` is permanently enabled below `lg` on `/stablecoin/[id]/`, anchored via `--sticky-header-bottom`, and the expired `NEXT_PUBLIC_PHAROS_MOBILE_STICKY_SUMMARY` flag/getter/build inputs have been removed.

## 2026-07-29 lifecycle review

Historical review: [immutable record](https://github.com/TokenBrice/pharos-watch/blob/e4e09b34e3b43baadd656471b973c686b34c1c27/docs/process/feature-flags.md#2026-07-29-lifecycle-review). Current acceptance is governed by [approved retirement gates](#2026-10-08-approved-retirement-gates), not that review's inventory or dates.

### `NEXT_PUBLIC_PHAROS_HERO_VERDICT`

- [x] `isHeroVerdictEnabled()` gates the archetype verdict chip in `HeroChipRail`. The heading’s `aria-describedby` points to the exceptional state chip when present, even with the flag off, or to the visible verdict chip otherwise. The flag does not control `<AiSummary>`.
- [x] Default-on W3 launch completed; emergency rollback is `NEXT_PUBLIC_PHAROS_HERO_VERDICT=false`.
- [ ] Top-60 coins by mcap have both `oneLiner` AND a TL;DR-first AI summary. **`src/lib/__tests__/term-markup.test.ts` owns summary term wiring: known glossary slugs and no raw opening/closing markers. One-liner coverage and TL;DR-first top-60 editorial QA require editorial review; the retained curation-digest tests do not enforce authored-catalog coverage.**

### Retired chart annotation overlay

The overlay, its flag/getter, chart legends and exclusive browser Tape reads have been removed. The curated annotation corpus, corpus-integrity tests, review dispositions, deferrals and permanent intake tooling remain. No editor appointment or curation cadence blocks the approved retirement, and candidates never publish automatically. The former GitHub repository Variable is no longer consumed; deleting it is a separately authorized operator action after release.

### 2026-10-08 approved retirement gates

| Temporary controls | Retention / acceptance contract |
| --- | --- |
| Quiet deviations | Keep gated until tokenbrice or a named reviewer accepts the exact build by **2026-11-15**. Quiet review covers USDC, USDe and a real incident in light/dark and narrow/wide home, table, depeg and hero views, including severity/trend boundaries. |
| DDR + DDRR rollback | Keep both until **30 consecutive deployed rollback-free days** on an accepted semantic baseline, a current DDR snapshot and at least one stored DDRR assessment are evidenced. The [approved historical gate](https://github.com/TokenBrice/pharos-watch/blob/e4e09b34e3b43baadd656471b973c686b34c1c27/docs/process/feature-flags.md#2026-10-08-approved-retirement-gates) sets October 28 as the earliest conditional closure only if September 28 deployment is proven; later deployment, semantic changes or rollback restart the window. Missing, empty, stale and failed reads remain distinct. |

Lifecycle expiry dates are review deadlines, not automatic evidence or removal authority.

After acceptance, remove each flag, getter, alternate branch and matching Pages build input in the same change. Retain permanent `heroVerdict`, shared query infrastructure and backend chronology. The generic inlining guard covers every remaining temporary flag read; the stale-flags guard was retired, so dates and the final retirement stay manual reviews, and an empty temporary inventory must not skip missing-source or lifecycle validation.

### `NEXT_PUBLIC_PHAROS_DEPEG_RESOLVER`

- [x] The default-on flag gates frontend DDR snapshot reads and the `/depeg/` module. The Worker API remains available when the flag is off.
- [x] Emergency rollback path is `NEXT_PUBLIC_PHAROS_DEPEG_RESOLVER=false`.
- [ ] Keep at least one current production snapshot available after launch; when absent or stale, the module should degrade to its documented empty/stale state rather than blocking the page.

### `NEXT_PUBLIC_PHAROS_DEPEG_RESOLVER_REVIEWER`

- [x] Runtime-neutral DDRR review logic and schemas validate stored DDR assessments against later `depeg_events`.
- [x] `/api/depeg-resolver-review` is cache-backed, freshness-aware, and returns degraded empty rows before the first snapshot.
- [x] `/depeg/` renders DDRR below DDR, inside the always-displayed `#forecast-grading` section, with Recovery-calls and Duration-calls headline tiles. The DEWS alert feed is embedded in the `DepegOutlookHero` above both.
- [x] Production snapshot has at least one stored DDR assessment after launch; verified on 2026-12-16 (178 stored assessments; see [2026-12-16 lifecycle review](#2026-12-16-lifecycle-review)). The separate 30-day rollback-free retirement gate remains open.

## Production Rollout

`NEXT_PUBLIC_PHAROS_*` values are non-sensitive GitHub repository Variables.
The `pages-release` job in `.github/workflows/deploy-cloudflare.yml`
passes them to the Next.js build; changing a Cloudflare Pages runtime variable
does not change the static bundle.

The `pages-release` job in `.github/workflows/deploy-cloudflare.yml` also passes non-flag `NEXT_PUBLIC_*`
build inputs that this inventory does not govern. One of them,
`NEXT_PUBLIC_FORCE_SITE_DATA_PROXY`, is hardcoded to `true` in that
workflow rather than read from a Variable, so `gh variable set` cannot
flip it; see [Frontend Runtime And SEO](../frontend-runtime-and-seo.md#runtime-host-and-env-rules) for what it switches.

Set or roll back one flag at a time, then trigger a manual Pages-only
`Deploy to Cloudflare` run so the new value is built, checked, and published:

```bash
gh variable set NEXT_PUBLIC_PHAROS_<NAME> --body true
gh workflow run "Deploy to Cloudflare" --ref main -f surface=pages
gh run watch
```

Default-off flags return off when the variable is deleted or set to the exact
lowercase value `false`. Default-on flags require an explicit `false`; deleting
their variable enables them again. A variable change alone does not start a
build.

After release, verify the relevant UI and the `Deploy to Cloudflare` result. The
release path runs `check:feature-flag-inlining` against the built bundle.
Adding, renaming, or removing a flag also requires updating
`src/lib/feature-flags.ts`, `shared/lib/env-contract/registry.ts` (which
generates `.env.example`), the `pages-release` env block in
`.github/workflows/deploy-cloudflare.yml`, this inventory, and the
inlining check as applicable.

## Spec source

`src/lib/feature-flags.ts` is the source of truth for flag names, defaults, and `expiresAt`. This page is the durable reference for what each flag gates, its flip-readiness gate, the rollout procedure, and the retention rationale. Build-workflow propagation lives in the `pages-release` job of `.github/workflows/deploy-cloudflare.yml`.

## 2026-08-23 lifecycle review

Historical deferral: [immutable record](https://github.com/TokenBrice/pharos-watch/blob/e4e09b34e3b43baadd656471b973c686b34c1c27/docs/process/feature-flags.md#2026-08-23-lifecycle-review). Current defaults and review deadlines come from `FEATURE_FLAGS` in `src/lib/feature-flags.ts`; unresolved acceptance stays in [approved retirement gates](#2026-10-08-approved-retirement-gates).

## 2026-12-16 lifecycle review

Owner ruling D9b verified both overdue gates; neither passed, so both flags stay and their source `expiresAt` moved to 2027-01-15.

- `depegResolver`: authenticated `GET /api/depeg-resolver` (17:04Z) returned a current DDR snapshot (14 rows, methodology v5.3), and `GET /api/depeg-resolver-review` returned 178 stored assessments, not degraded. The 30-day window fails: DDR v5.3 (`effectiveAt` 2026-12-04) first shipped in the 2026-12-04T14:40Z `deploy-cloudflare.yml` run, so the accepted baseline had 12 days. Earliest closure is 2027-01-03, if no semantic change or rollback restarts the window.
- `quietDeviations`: production builds enable it (`NEXT_PUBLIC_PHAROS_QUIET_DEVIATIONS=true`), and live `/stablecoin/usdc-circle/`, `/stablecoin/usde-ethena/` and active-depeg `/stablecoin/apxusd-apyx/` returned HTTP 200. That HTML check is not the named human exact-build acceptance the gate requires, so the visual-review item stays open.
