# PharosWatchBot Mini App

Runtime contract for PharosWatchBot Mini App launch, payloads, signed auth and confirmed client controls. [Telegram alerts](./telegram-alerts.md) owns bot commands/dispatch/delivery; [architecture](./telegram-architecture.md#9-mini-app-surface) owns the sole implementation roster and seam prohibitions; [BotFather runbook](./runbooks/telegram-mini-app-operations.md#botfather-configuration) owns external configuration.

> **Agent navigation** — Start with the [Telegram architecture seam map](./telegram-architecture.md). Client/auth/state sections: [overview](#overview) · [launch surfaces](#launch-surfaces) · [payload scheme](#payload-scheme) · [client state](#client-state-and-control-semantics) · [auth](#auth-model) · [Mini App launch entrypoints](#mini-app-launch-entrypoints) · [frontend main page](#frontend-main-page) · [public pulse](#public-pulse-privacy-and-freshness).

## Overview

The Mini App is the Telegram-native control panel for managing PharosWatchBot subscriptions, quiet hours, snooze state, and delivery health. It is served as a static Next.js route under `/pharoswatchbot/app/` and hosted at `https://pharos.watch/pharoswatchbot/app/`. The route is marked `noindex,nofollow`, disallowed in `robots.ts`, and omitted from the sitemap because it is an embedded tool, not SEO content.

Launch is private-chat scoped for the current phase: bot commands and alert delivery continue to work in groups, but Web App launch buttons are attached only to private-chat replies. Group, supergroup, and channel chats remain in command-only mode until a fresh admin verification path and group-scoped launch ownership model exist.

Unsigned browser **preview** is a permanent launch-guidance state. With no supported Telegram launch hint, it explains how to open the Mini App and makes zero session API calls; it exposes no subscription controls or mutation authority. It is not awaiting promotion to a browser control panel. A Telegram-indicated launch that never yields signed data remains the distinct missing/error state; when signed `tgWebAppData` is already present in the launch URL, the client starts `POST /api/telegram-mini-app/session` immediately in parallel with loading `telegram-web-app.js`, while SDK discovery continues independently so late-arriving WebApp chrome still binds cleanly (and the client still works when the SDK never loads). Signed `initData` validation is always the backend authorization boundary. `noindex` and robots exclusion govern discoverability, not access control.


## Personalized Recap Retirement

Personalized watchlist recaps are retired ([bot-side authority](./telegram-alerts.md#personalized-daily-recap)): Mini App controls and session state expose no recap preferences or delivery history; a stale `set-recap` operation fails schema validation before writes, and retired recap launch payloads follow the ordinary unknown-payload Home route.


## Launch Surfaces

The static control panel is `https://pharos.watch/pharoswatchbot/app/`. Web App buttons attach only in private chats; addressed commands/callbacks remain the group mutation surface with fresh admin checks. Private direct-link `chat_type="sender"` is the user's private settings context, not group authority.

| Surface | Owner / reconciliation |
| --- | --- |
| Persistent `Manage Alerts` menu | Five-minute Worker lane, 15-minute fresh-cache marker; Bot API failure/backoff can delay drift repair |
| Profile `Launch app`, preview/loading assets | BotFather; use [configured state and smoke tests](./runbooks/telegram-mini-app-operations.md#configured-state), not a duplicated feature checklist |
| Private command replies / quick-subscribe | `/start`, `/help`, `/presets`, `/settings`, `/list`, `/status`, `/why`, `/coverage`, `/set`, `/mute`, `/unmutehours`, `/timezone`, `/unsnooze`, `/pause`, `/health`, `/forget` attach context-aware buttons; quicksub uses `coin_<id>` |
| Direct `https://t.me/PharosWatchBot?startapp=<payload>` | Shared payload parser chooses view; signed `initData` still authorizes every API operation. Stale-auth relaunch preserves current panel/context |

Groups keep command/callback keyboards; no group Mini App mutation until fresh admin verification and group-scoped launch ownership exist.

## Payload Scheme

The shared parser in `shared/lib/telegram-mini-app-payloads.ts` owns `?startapp=` routing. This view parameter is not the bot's `/start` command parameter: the Worker parser intentionally accepts only command schemes. Both share `[A-Za-z0-9_-]`, normalize ASCII case to lowercase and emit lowercase/no-space tokens, but Mini App accepts up to 512 characters and bot `?start=` only 64.

| Payload | Initial view |
| --- | --- |
| absent / unknown / `home`, `watchlist`, `setup_recommended` | Home |
| `presets` | Home → Follow a preset |
| `preset_<id>` (allowlisted in `TELEGRAM_PRESET_IDS`), `preset_all` | Home → Preset detail or All stablecoins |
| `settings`, `quiet-hours`, `snooze`, `forget`, `health` | Home → Settings |
| `setup` | Home → Add coins for every user (Back returns to Home, the setup screen for new users). Onboarding's "Choose my own coins" button targets it |
| `coin_<id>`, `why_<id>`, `coverage_<id>` | Home → Coin detail (the in-app Why/Coverage panel and the `Send status to chat` row are retired; Coin detail renders one on-demand live risk header line) |
| allowlisted `pw1_landing_*` Mini App link token (`shared/lib/telegram-landing-links.ts`) | Home → Add coins for `pw1_landing_miniapp_setup`, otherwise Home |

The client has no tabs: Home is the root of a screen stack and every other screen (Coin detail, Add coins, Preset detail, Follow a preset, Settings) is pushed with Telegram's BackButton (or an inline Back fallback when the SDK omits `BackButton`, plus `Escape` on desktop); the SettingsButton pushes Settings on private sessions only and stays hidden in read-only group chats. An unfollowed catalog coin's detail is read-only for alert families (On/Off per family, no switches that would silently follow it), keeps Snooze enabled when covered by a preset or All stablecoins, and offers the MainButton "Customize SYM" (when covered) or "Follow SYM" (when uncovered); an ID absent from the catalog renders a read-only fallback with a "Browse coins" link. Signed `initData.start_param` outside the payload envelope is ignored as null, not a session rejection. Every payload is untrusted; only signed `initData` grants API authority.

`sample` is deliberately **not** a Mini App view: Home opens `https://t.me/PharosWatchBot?start=sample` through `openTelegramLink` for the private synthetic preview. `sub_*`/`status_*` likewise remain bot-command paths; Mini App never calls the Bot API.

`recommended-setup` is the fail-closed DEWS+depeg `usd-top25` mutation defined by `shared/lib/telegram-mini-app-contract.ts`; broader preset follows use `follow-preset`.

## Configuration Portability

Watchlist token export/import (legacy V1, `pw2` and `pw3` tokens) is retired in both the bot and the Mini App: the contract no longer admits `export-watchlist`, `preview-watchlist-import` or `confirm-watchlist-import` (they fail schema validation with no D1 access), and no token is issued or decoded. Use [bulk watchlist management](#bulk-watchlist-management) to add or remove up to 20 direct rows at once.

## Bulk Watchlist Management

The client's Add coins screen is one multi-select over the catalog: ticking an unfollowed coin stages an addition, unticking a followed coin stages a removal, and the MainButton ("Add N coins", "Remove N coins" or "Save N changes") submits a single proof-bearing `apply-bulk-watchlist` request in one round-trip, then offers Undo in the snackbar. Bulk edits apply at most 20 direct additions/removals, rejecting empty, duplicate, overlapping or oversized selections. Adds default to DEWS+depeg; removals affect selected direct rows only, never materialize preset/global inheritance.

When Undo or a session refresh replaces subscriptions, Add coins discards draft additions already followed and draft removals already absent. Other unsaved changes remain in the draft, and a failed apply retains it for retry.

Every Contract v10 private session and mutation snapshot exposes `directStateProof: { preferenceGeneration, directFingerprint }` (`null` for read-only groups) derived from the same transactional DB batch as `subscriptions[]`. `directFingerprint` hashes a versioned canonical sequence of all stored direct rows (including dormant launch-only and inert rows: 6 enable bits, 6 override bits, normalized tunings, raw snooze timestamp, plus `subscriberExists` to distinguish an absent subscriber from generation 0). `apply-bulk-watchlist` re-reads direct state once, requires unchanged generation plus `directFingerprint`, classifies direct presence by own enabled live families (so adding a snooze-only, explicit-off override-only, or dormant row enables defaults while preserving any existing coin snooze and recording its exact pre-image for undo), commits every row with one generation transition in a bounded batch, and returns actual `bulkResult` counts, best-effort post-commit `sourceImpact`, and a server-signed `undo` (suppressed if the post-write snapshot generation drifted). Drift returns `409 stale-bulk-preview`; never retry automatically — instead the client triggers a read-only session refresh so Home updates and Add coins reconciles its draft cleanly. Without a proof the client keeps the draft and sends no request.

The eight-second undo (a snackbar action) requires an HMAC-SHA256 authenticated server-issued token (`undo-v1-<expiresAt>-<64hex>`, 60-second server-side TTL with exclusive expiry, signed with an undo-specific HKDF-SHA256 key derived from the bot token, bound to user, chat, contract version, post-edit generation, current direct state, restore rows, and removals, verified across bot-token rotation overlap; unkeyed `preview-v1-...` tokens are rejected with `409 stale-bulk-preview`). Restore full removed/overwritten rows (six flags, override markers, tuning, validated snooze) and remove newly added rows; intervening intent or expiry makes undo stale. Undo stays disabled while any mutation is in flight, retains its expiry, is never queued behind a generation-advancing write, and clears once idle if a newer state revision supersedes its proof. Single removal uses the same contract: keep only server-derived `undo` for the toast, submit `undo-bulk-watchlist`, never reconstruct a `set-coin` patch from rendered state. Invalid/stale undo changes nothing; no auto-retry.

Preset edits keep at least one DEWS/depeg/safety family enabled; the final switch is disabled and Preset detail points users to Unfollow. A non-null `depegStepBps` enables depeg unless that same patch explicitly disables it; Worker guarantees the semantics, not only frontend.

`subscriptions[]` includes enabled flags, marked overrides and snooze-only rows, hiding all-disabled/unmarked/unsnoozed residue. Reserve and freeze are per-coin/global on/off only. No reserve/freeze threshold is exposed.

## Seam Rules

[Architecture §9](./telegram-architecture.md#9-mini-app-surface) owns dependency prohibitions and the implementation roster. Mini App routes do not receive webhook updates or call the Bot API. Subscription SQL stays in existing State helpers, group writes stay denied, and no analytics/counter/cooldown write precedes valid signed auth. Capability/schema/body rejection is pre-write; frontend preview or version negotiation grants no mutation authority.

## Contract And Catalog Versioning

`shared/lib/telegram-mini-app-contract.ts` owns operation/DTO schemas, error codes, contract version and opaque revision. Both Worker and client import it; never mirror a literal version or schema. The optional server-derived removal `undo` snapshot reuses the bounded bulk undo contract.

Tuning schemas consume the shared preference vocabulary in `shared/types/status/telegram.ts`; settings callback maps and inverses live in `shared/lib/telegram-alert-families.ts`. These are representation authorities, not a contract-version change: callback codes/order and historical fixture bytes remain stable. Nullable Mini App tuning still means enabled default/any, never the settings keyboard's Off action.

Contract **v10** builds on v9's `presets[].memberIds` with four coordinated capabilities:

- **Auth clocks:** `viewer.mutationAuthExpiresAt` (`authDate + 301` for private launches; `null` for groups) plus envelope-level `serverNowSec` (outside `state` so `stateRevision` remains deterministic). The client tracks remaining write time against a monotonic clock (re-evaluated on `visibilitychange`) and transitions cleanly to `Reopen to edit` on expiry with no `<60s` pre-expiry countdown banner.
- **Preset relaunch tokens:** `preset_<id>` (allowlisted against `TELEGRAM_PRESET_IDS`) and `preset_all` preserve Preset detail and All stablecoins screens across stale-auth relaunches.
- **Single-RTT proof-bearing `apply-bulk-watchlist`:** `state.directStateProof` pairs with `apply-bulk-watchlist`, returning `bulkResult` (`adds`, `removes`, `unchanged`, `sourceImpact`) and generation-checked `undo` in one round-trip.
- **Scoped on-demand live risk context (`contextRequest` on `POST /api/telegram-mini-app/session`):** requires matching `mini_app_contract=10` and `mini_app_catalog`, rejects group/channel launches with `403 not-private` before chat-owned reads, enforces an independent 1-second `mini-app:context` cooldown, emits no duplicate `mini_app_session_valid` telemetry, and returns a separate `{ contractVersion, catalogVersion, serverNowSec, context }` envelope with per-source discriminated `Provenance` (`status: "ok" | "stale" | "unavailable"`, `source`, `assessedAt`, `observedAt`, `generation`, `budgetSec`, `reason` on non-`ok`). Two kinds exist: `{ kind: "coins", stablecoinIds }` (1–20 unique selectable IDs: canonical `depeg_events_with_provenance` excluding superseded active incident events and dated by confirmed `sync-stablecoins` cron output, plus per-coin observed `price` under the consumer admission budget, strictly pointer-pinned scoped `dews` rows, `safety` with `partialEvidence` and per-asset quarantine, and server-derived `pegStatus` `"on-peg" | "off-peg" | "not-monitored" | "unavailable"` plus signed `currentDirection`) and `{ kind: "presets" }` (single strict market-cap resolution under the consumer admission budget returning `{ id, memberCount, topSymbols }`). Live context loads asynchronously after initial preferences render and appears only in three restrained slots: Home status strip + conditional `Off peg now` (max 3 rows, state-first `Your coins` sort; `Live peg status unavailable.` when non-`ok`, silent when `ok` with 0 active depegs), one quiet header text line on Coin detail (retiring `Send status to chat`), and one summary line per preset on Follow a preset (falling back silently to the description when non-`ok`).

Deploy the Worker before Pages, except for a catalog-version change, which ships Pages and the Worker together. The Worker rejects unversioned requests, incompatible contract versions and retired bulk preview/confirm operations with `409 contract-version-mismatch`. Existing disabled rows are not automatically restored because intent cannot be recovered from those rows.

The searchable coin catalog is projected by `scripts/build-data/build-client-registry.mjs` into `shared/data/stablecoins/coins.telegram-mini-app.generated.json`. Each slim entry carries `rank`, its 1-based position in `canonical-order.json` (the curated market-cap order); the client sorts search results and followed coins by it and never displays it as a statistic. Catalog **v3** separates wrapper variants from yield-bearing coins and carries per-coin alert capability flags: `variant` (`typeof coin.variantOf === "string"`, so Add coins' default "Largest by market cap" list filters out wrapper variants while keeping standalone yield-bearing stablecoins visible and search still finds variants), `yieldBearing` (`flags.yieldBearing === true`), `liveReserves` (`projectLiveReserveAdapter(coin) !== undefined`, respecting `liveReservesConfig.suspended`), and `freezeTracked` (membership in `BLACKLIST_TRACKED_STABLECOIN_IDS` from `shared/lib/blacklist-contract-specs.ts`, the pure declarative contract spec upstream of `coins.worker-runtime.generated.json` so clean-checkout generation has zero bootstrap cycle). NAV-token entries carry an optional `pegLabel` from `getHeroPegLabel()` (e.g. "USDe NAV") so the client does not render the raw peg code as a subtitle. Coin detail renders non-blocking muted hints from these fields: `"Pre-launch: alerts start once tracked live"` in the header when `status === "pre-launch"`, `"No live reserve feed configured"` on Reserve drift when `liveReserves === false`, and `"No issuer freeze tracking configured"` on Freezes when `freezeTracked === false` (switches remain enabled). `shared/lib/telegram-mini-app-catalog.ts` combines that slim asset with the shared preset definitions and derives a sorted semantic compatibility version (`computeTelegramMiniAppCatalogVersion`): coins are sorted deterministically by ASCII `stablecoinId` (never market-cap `rank` order or locale-dependent sort) and hashed as `[3, rows([stablecoinId, symbol, status, variant, yieldBearing, liveReserves, freezeTracked]), sortedPresetIds]` with `fnv1a32Hex` to emit `catalog-v3-<hash>`. Routine `rank`, display-name, peg-label, or preset-copy updates roll silently with fingerprinted Pages assets without forcing hard `409 catalog-version-mismatch` mid-session interrupts; changes to coin eligibility/IDs, symbols, statuses, capability flags, or preset IDs still invalidate stale clients safely. The slim catalog is bundled into the fingerprinted static Mini App JavaScript, so it is cached with the Pages asset instead of being returned by every signed API call. Because that semantic compatibility version is compiled into both bundles, any semantic catalog change must ship Pages and the Worker in the same release. The repository does not currently define a fixed byte budget for this registry-sized artifact.

Clients advertise `mini_app_contract` and `mini_app_catalog` query parameters. A matching Worker returns `{ contractVersion, catalogVersion, serverNowSec, stateRevision, state }`; `state` contains only viewer/subscriber/preset/subscription/health/proof data and never the immutable catalog. The client validates the compact envelope and both versions before attaching its bundled catalog.

Version skew returns `409 contract-version-mismatch` or `409 catalog-version-mismatch` before auth cooldown, mutation burst, analytics, or persistence writes. The client does not replay a rejected mutation. It stores only the non-identifying target-version pair in `sessionStorage` and reloads the fingerprinted static bundle at most once for that target (returning immediately without flashing an error toast or error haptic); a repeated mismatch enters a terminal update-required banner with a `Reopen` MainButton (`openTelegramLink` + `close`).

## Client State And Control Semantics

Switches, pickers and chips commit on change and display server-confirmed state. Bulk watchlist edits remain drafts until the user taps Add, Remove or Save. Results, errors, Undo, inline Refresh for ambiguous write failures, and the stale-auth "Not saved: …" intent (keyed by monotonic ID so repeating an unsaved edit re-shows the snackbar) appear in one fixed bottom snackbar so they stay visible wherever the user scrolled; success hides itself, errors stay until dismissed, and ticking rate-limit countdowns suppress `aria-live` chatter while keeping polite start/end announcements. Bulk apply and single-coin removal emit a single snackbar notice carrying their Undo action. Visible copy says "preset" (not "group") to match the landing page and `/list` and avoid confusion with Telegram group chats, and uses scope-based silence labels: Pause (whole chat), Snooze (one coin), Off (one family switch), and Quiet hours (silent delivery). Each state has at most one primary action identified by a typed action kind (`reopen`, `retry`, `setup`, `open-chat`, `resume`, `follow-coin`, `follow-preset`, `apply-bulk`), rendered in the Telegram MainButton (`Follow USD Top 25`, `Resume alerts`, `Open PharosWatchBot chat` via `?start=status` when Telegram blocks delivery, `Follow SYM` / `Customize SYM`, `Follow PRESET`, `Add N coins`, `Reopen to edit`, `Reopen`, `Try again`) with in-place `setParams` updates so label or activity changes do not flicker; inline fallback buttons render only where no MainButton carries that action (including an inline `Resume` chip on Home whenever paused and the MainButton is held by `open-chat` or `reopen`, and a bot link fallback when neither `openTelegramLink` nor `close` is available).

The shell mutation coordinator (`use-mini-app-mutations.ts`) owns a 3-state lane (`idle` → `inflight` → `inflight+queued`) with at most one write in flight per signed launch. Only `set-coin` (same coin) and `follow-preset` (same preset) coalesce; all other operations (`remove-coin`, snooze/pause, `unfollow-preset`, bulk watchlist, `recommended-setup`, `undo-bulk-watchlist`, `set-quiet-hours`, `set-timezone`, `set-global*`, `unsubscribe-all`, `forget-me`) never coalesce. Rendered switch/picker values stay strictly at server-confirmed truth (R2 — zero optimistic flips). While a `set-coin` or `follow-preset` write is in flight, sibling controls on that same entity stay interactive with per-control saving (`aria-busy` spinner) and queued cues, folding rapid consecutive taps against the last intended value; navigating away keeps queued work attached to its original entity while disabling writes to other entities with a saving cue until the lane drains. On confirmed success, the returned snapshot installs once and any queued target diffs against it (including override markers and cleared tuning) into at most one residual compound patch; on any error (`401`, `409`, `429`, `5xx`, timeout, network), stale session, account change, unmount, or `forget-me`, queued work is discarded immediately with zero auto-replay. Ambiguous write failures (`5xx`, timeout, network drop, or malformed success payload) surface `"Couldn't confirm this change."` with an inline `Refresh` snackbar action. Monotonic request/write epochs serialize visibility refreshes against writes so an older read can never overwrite a newer confirmed write snapshot.

Coin tuning **Minimum level** (`Alert (36+)`, `Warning (56+)`, `Danger (76+)`) and **Alert at** (`Start and recovery`, `Each 1% step`, `Each 2.5% step`, `Each 5% step`) keep their family enabled with null meaning the default, and establish the per-coin override rather than suppressing inherited alerts. The misleading per-coin Safety direction picker is retired: live Safety alerts fire only for severe downgrades, and legacy `upgrade-only` rows surface a single recovery chip ("Live downgrade alerts are off" → "Turn on", writing `safetyMode: null`). Only an explicit `alertTypes: { family: false }` turns a family Off, including when the same patch carries null tuning. Bot callback token `0` remains Off and is not the Mini App domain representation of Default/Any.

`follow-preset` edits replace explicitly supplied family flags; omitted flags retain the followed preset's value (or start disabled for a new follow). The Store merges field-presence flags against the current row inside the transaction, so interleaved partial edits cannot restore omitted flags from a stale read. A non-null depeg step enables depeg unless the patch explicitly sets depeg false; disabling depeg clears its step. At least one preset family must remain enabled; use Unfollow to remove the last one. This invariant is checked against that same transaction row before any subscriber or preset write. The preset update, subscriber activity and preference-generation transition commit atomically without altering direct/local rows. Command `/subscribe` remains additive and unions families.

Bulk edits and direct-removal undo capture direct flags/overrides/tuning, raw coin snoozes, presets and preference generation in one SQL statement snapshot. A later preference write makes the generation-guarded apply/removal fail rather than pairing older settings with a newer generation. Undo restores snoozes from that same capture. Empty retained subscribers remain distinct from absent subscribers.

`remove-coin` also deletes a stored row whose coin has left the registry, without an undo.

Successful `forget-me` is terminal for the open client: retained state and undo are cleared, signed reads/writes and refreshes are revoked, and native Back/Settings/Main buttons are hidden and detached. Captured late callbacks cannot dispatch; only Close remains.

Every successful session read or mutation also records the response `stateRevision` and the local receive time. If a later session refresh fails, the last confirmed state stays visible but the shell enters an explicit stale mode: it shows the refresh time, disables all mutations, and requires a successful **Try again** before editing becomes available again. The opaque revision is bookkeeping and is not shown. Stale data is never silently presented as current, and a failed refresh never discards a user's readable settings.

Watcher status uses enabled global/direct/preset families, not row existence: retained empty subscribers have no enabled alerts. Indefinite pause and timed snooze suppress the active heading; timed snoozes expire at the shared client `nowSec` deadline. Delivery history remains visible independently.

Delivery health shows separate latest successful alert and command-reply clocks; neither is evidence that the other lane succeeded. Settings always renders both clocks ("Not yet" when unobserved). A failed diagnostics read is unavailable (`health.diagnosticsAvailable: false`), distinct from a missing row, and Settings renders both clocks as `—` with an explicit unavailable footer. Late diagnostic writes do not move these clocks backward or clear a newer failure. Equal-second failures remain visible even beside a successful reply/delivery; the full reconciliation rule is owned by [State / persistence](./telegram-architecture.md#7-state--persistence).

Stale-auth relaunch encodes the visible screen: Coin detail → `coin_<id>`, Preset detail → `preset_<id>`, All stablecoins → `preset_all`, Settings → `settings`, Add coins → `setup`, Follow a preset → `presets`, anything else → `home`.

Time zone sits above Quiet hours under Schedule with a one-tap "Use this device's time zone" helper when unset and one native picker (suggested zones then every IANA zone). Null shows "UTC (not set)"; choosing UTC persists `"UTC"`. Quiet hours are a switch plus From/To pickers that disable the colliding opposite hour and save on change; a pick that would make start equal end is also rejected in the snackbar before any request.

Quiet-hours OFF retains the saved start/end. Enabling with both hours omitted atomically reuses a valid saved window, defaulting to 22–07 only when unconfigured or invalid. Supplying hours is an explicit window update (an omitted counterpart keeps its documented default; the effective pair must still differ), distinct from an enabled-state toggle; timezone interpretation is unchanged.

## Effective Alert Source

Coin rows and Coin detail show, per live family, what will actually reach the chat, derived from the session payload with no extra reads (`familyCoverage` / `coinCoverage` in `src/app/pharoswatchbot/app/format.ts`). The helper mirrors the `/list` precedence (**per-coin > group > all stablecoins**, see [`telegram-alerts.md`](./telegram-alerts.md)) and uses the `alertOverrides` markers rather than reading every zero flag as an opt-out:

- **On**: the coin's own row enables the family.
- **On via PRESET / All stablecoins**: no own flag, and a followed preset whose `memberIds` include the coin (DEWS, depeg and safety only) or the matching All stablecoins family covers it.
- **Off (override)**: the family is off with its override marker set while a preset or All stablecoins is known to cover it ("Off for SYM. PRESET would cover it.").
- **Can't be checked**: a covering preset's `memberIds` is `null`; the client claims neither coverage nor an off override, coin rows say "X can't be checked" rather than "No alerts", and Coin detail renders trailing `—` with no switch.
- **Off**: nothing covers it.

Coin detail renders On and On via as switched on. Turning an inherited family off sends `alertTypes: { family: false }`, which writes the override marker and disables it for that coin only; per-coin tuning pickers appear only for families the coin enables itself. Removing a coin that remains covered by a preset or All stablecoins renders as a neutral "Use PRESET settings for SYM" reset row whose confirmation warns that custom changes for that coin are removed. Following and unfollowing a preset changes `telegram_preset_subscriptions` plus the subscriber row's activity and preference-generation markers in `telegram_subscribers`; direct/local coin rows in `telegram_subscriptions` remain unchanged.

## Auth Model

`validateTelegramMiniAppInitData` in `worker/src/telegram/mini-app/mini-app-auth.ts` owns Telegram HMAC validation and timing-safe comparison. Require signed hash, auth date and user; untrusted browser fields or launch hints are not identity. Try current bot token then configured previous token for overlap ([secret rotation](./runbooks/telegram-webhook.md#secret-rotation)); outbound sends use current token only.

Freshness windows:

- **Reads:** signed `auth_date` within 24h for session and scoped context reads.
- **Writes:** signed `auth_date` within five minutes. One launch may make multiple edits with the same `initData`; no rolling refresh or one-shot replay claim is allowed. Never persist raw `initData`.
- **Expired launch is terminal on the client:** Telegram never refreshes `initData` inside a running Mini App, so any `stale-auth` (a session read past 24 hours, a write past five minutes, or a server state with `mutationBlockReason = "stale-auth"`) puts the shell in one reopen state: a "Reopen to edit" banner, and the native MainButton reads "Reopen to edit" (relaunch via `openTelegramLink` preserving current panel/coin/insight; inline button only when no MainButton exists), and a Close action calls `webApp.close()`. Edit expiry alone keeps refreshing readable state (signed reads stay valid for 24 hours), and stale-data or error banners still show beside it. A `stale-auth` on a session or context read ends the session. It disables further signed reads and stops the visibility auto-refresh and Try again from resending the same `initData`, and then the reopen banner replaces every other status banner. Private-chat controls stay readable and tappable rather than greyed out; an edit attempted in this state is never sent and its intent stays visible in the snackbar ("Not saved: …") instead of being discarded.
- **Invalid launch:** A `401 validation-error` or other non-expiry 401 on any signed request clears retained settings and edit controls, stops signed requests and offers a fresh launch. A `400 validation-error` rejects only that request.
- **Telemetry:** signed stale rejections record one aggregate event per expired `initData` and surface (keyed by the first 16 hex characters of the signed `hash` in the per-user command-cooldown cache, held for 7 days to match short-lived chat cache retention), so counts measure incidents, not client retries. Every retry still returns `401 stale-auth`; the dedupe gates only the telemetry write. Reads use `mini_app_session_invalid`; writes use `mini_app_mutation_denied`, failure `stale-auth` and normalized `mutationActionDetail`, not raw operation kind.
- **Burst admission:** 12 schema/signature-valid attempts per user in an anchored 30-second window beginning with first admission, not wall-clock buckets. Excess returns 429 with identical integer `retryAfterSec`/`Retry-After`. Disable writes with visible non-live countdown and one polite announcement at start/end; keep reads available and require explicit action afterward, never replay.
- **Budget retention:** burst is independent of profile ownership, domain idempotency and webhook dedupe. `/forget` deletes subscriber/watchlist state and all raw chat-keyed cache entries, including legacy burst keys, but cannot reset the remaining admission budget. D1 stores only a bot-token HMAC of user plus a short epoch, count and original window clock; the current/previous epoch lookup preserves the anchored deadline across an epoch boundary. An anonymous identity serves only that <=30-second window, never a cross-window profile identifier, and neither forgetting nor rejected attempts extends it. Expired anonymous rows have no admission authority or cross-window identity and are physically pruned by the existing daily bounded cache cleanup; this is not a 30-second physical-deletion guarantee.
- **Body/auth order:** both endpoints cap bodies at 16 KiB using declared length and bounded streams before JSON/schema/HMAC. Rejected body/JSON/schema never touches D1. [Ingress runbook](./runbooks/telegram-webhook.md#preauth-ingress-abuse-controls) owns early limiter interpretation.
- **Privacy:** exact embedded route/descendants omit Google Analytics, page views/events/Web Vitals and GA/Tag Manager CSP origins while permitting Telegram bridge; public landing retains normal configured analytics. First-party usage aggregates are signed-auth-only and identifier-free; the adoption funnel (launch campaign/placement, session-to-first-mutation latency) is retired and writes nothing. Preauth rejection writes nothing.
  The `telegram_subscribers.first_follow_at` milestone is still claimed inside the same Store mutation transaction (including bulk generation guards); off-only, snooze-only, stale/no-op and failed changes do not set it.
- **Groups:** group/supergroup/channel stay read-only, visibly directing users to `/settings@PharosWatchBot` in the group. A signed `chat` object with invalid JSON or non-private `chat.type` (anything other than `"private"` or `"sender"`) likewise forces read-only (`canMutatePrivateChat = false`).

Theme normalization belongs to `telegram-theme.ts` / `applyTelegramTheme()`: preserve compliant host colors and minimally mix hostile colors to AA text/button/snackbar-action `4.5:1` and controls/switch-off/borders/focus/snackbar-ring `3:1`, while syncing native header, background, and bottom-bar colors. `.pharos-mini-app` scopes semantic tokens to that palette (including `ForgottenView` and `PreviewState`) and computes hardware and Telegram content safe areas separately (`max(env(safe-area-inset-*), hardware) + content`) so iOS never double-counts insets. CSS seeds dark `--background` before bridge; invalid/absent anchors clear stale inline values and retain fallback. Viewport, safe-area and focus offsets remain independent.

## BotFather Operator Checklist

BotFather-owned items (Main Mini App URL, profile launch toggle, preview screenshots, loading-screen icon, loading background color) are not reconciled by Worker code. The current configured state plus deploy-time smoke tests live in the [BotFather runbook](./runbooks/telegram-mini-app-operations.md#botfather-configuration). Verify quarterly or after a BotFather UI change.

## Debugging Workflow

Real-device inspection paths for triaging Mini App issues:

- **Telegram Desktop Beta** — `Settings → Advanced → Experimental settings → Enable webview inspecting`, then right-click → Inspect inside the Mini App for full Chrome DevTools.
- **Telegram macOS Beta** — 5-tap the Settings icon → Debug Menu → Debug Mini Apps.
- **Android USB** — Telegram Settings → double-long-press the version label → Enable WebView Debug, then attach `chrome://inspect/#devices`.
- **iOS Safari** — cable to a Mac and use Safari's Develop menu → device list.
- **Eruda toggle** — appending `?debug=eruda` to the Mini App URL loads Eruda from CDN when `NODE_ENV !== "production"`. Use this when you need an in-Telegram console without changing code. The toggle is no-op in production builds.

For incident triage, use the [complete Telegram runbook hub](./telegram-alerts.md#runbooks) rather than DevTools. Mini App-specific entry points:

- [Auth failures](./runbooks/telegram-mini-app-operations.md#auth-failures) — `mini_app_session_invalid` spikes.
- [Preset resolution failure](./runbooks/telegram-delivery.md#preset-resolution-failure) — `presetFailure` / `presetQueryFailures` rising.
- [Ingress/setup incidents](./runbooks/telegram-webhook.md#setup-state) — setup wizard does not progress.
- [Group admin gate rollback](./runbooks/telegram-webhook.md#group-admin-gate-rollback) — flipping the group admin gate from hard to soft.

## Test Fixtures

`shared/test-utils/telegram-mini-app-state.ts` owns session-state builders for frontend and shared contract tests; mutable-state fixtures omit its catalog.

Before a release that changes Mini App layout, theme, auth, or mutations, an operator verifies a real Telegram session:

1. Open a populated private session on current Telegram iOS, Android, and Desktop in light and dark appearance.
2. Visit Home, Coin detail, Add coins, Preset detail and Settings through the BackButton; use VoiceOver or TalkBack on one mobile client and keyboard-only navigation on Desktop with visible focus.
3. Repeat one mobile pass with the OS large-text setting and reduced motion enabled; rotate once and inspect top/bottom controls on a device with safe-area insets.
4. On Desktop, check browser/WebView zoom at 200% and confirm controls reflow without horizontal page scrolling or hidden focused controls.
5. Verify group read-only copy with edits disabled, and the single stale-auth reopen state (MainButton "Reopen to edit", Close, no Retry, unsaved edits shown as intent). Use a non-production test subscriber for the destructive forgotten-state check.

Record the Telegram/client version, OS/device, appearance, assistive setting, and result in the release handoff. These are operator checks; CI does not report them as automated passes.

## Mini App Launch Entrypoints

[Launch surfaces](#launch-surfaces) is the single inventory for Worker-reconciled and BotFather-owned entrypoints. [Payload scheme](#payload-scheme) owns view routing; the [BotFather runbook](./runbooks/telegram-mini-app-operations.md#smoke-tests) owns operator configuration and real-client launch tests.

## Frontend Main Page

`src/app/pharoswatchbot/page.tsx` serves public `/pharoswatchbot/` using the shared feature shell, linked from Tools and the homepage status strip. `/telegram` and descendants redirect to canonical matching paths. It explains the bot, verbatim samples for the five live families, one-tap setup, the low-noise policy (live versus daily Changes message, the per-chat daily cap, Fewer like this, quiet hours and pause), the Mini App with its screenshot carousel, public digest/community channels, a compact command card (typed-only commands collapsed) and the FAQ, which carries the reliability and privacy answers. Policy numbers in the copy (daily live-alert cap, Changes hour, live freeze threshold, dispatch cadence, alert TTL) derive from `shared/lib/telegram-delivery-policy.ts`. The command card renders every variant from `TELEGRAM_COMMAND_REFERENCE` (the BotFather registration source); `command-manual.test.tsx` fails if the page and the menu drift, and `page.test.tsx` fails if retired features (recap, launch alerts, Presets tab, export/import, retired commands) reappear in the copy or JSON-LD. Visible FAQ/setup/application metadata must agree with page copy, not become an independent behavior inventory.

The page reads `/_site-data/telegram-pulse` for public watcher counts/top follows/history only; it never calls mutating bot APIs and exposes no operational Mini App/queued-delivery counters. Unavailable pulse renders `—`, never retained counts; loading/unavailable states are named polite status regions with busy state. Samples derive verbatim from `shared/lib/telegram-alert-samples.ts`.

The recommended `pw1_landing_setup` link opens the bot's onboarding card, whose first button follows the 25 largest USD stablecoins (`usd-top25`, DEWS and depeg) in one tap; nothing is subscribed until that tap. Landing CTAs are plain `t.me` links; no click beacon or funnel attribution is recorded. Component order/layout is owned by the route, not mirrored here.

## Public Pulse Privacy And Freshness

The public pulse keeps the exact `activeWatchers` total visible by product decision, because it is the primary adoption signal on the public page. Low-cardinality supporting metrics are more sensitive while the bot is small: nonzero values below 5 are suppressed for daily new/churn/reactivation deltas, pending deliveries when available, and lifecycle-history delta fields. Suppressed fields are listed in `privacy.suppressedFields`; consumers should omit those tiles instead of rendering zero. Mini App session/mutation/denied/replay counters and first-mutation latency are no longer part of the public payload; operators read Mini App usage from `telegram_usage_daily`.

Pulse publication reuses heavy public sections on a 15-minute cadence, but only within the same UTC day.

Publication is ordered so the heavy-section reuse marker can never claim work that was not durably published: the snapshot cache write commits first, and only then does the marker advance. A failed snapshot write surfaces as an `error` outcome on the `telegram-pulse-snapshot` scheduled sidecar (with `snapshotPublished: false` and the write error preserved in the cron metadata) instead of being swallowed; a failed marker write after a successful snapshot write degrades the sidecar and leaves the marker behind so the next run recomputes the heavy sections.

`quality.status` is `partial` when a non-critical public telemetry loader failed. Absent pulse `quality` is `unknown`, never `complete`. Public copy stays generic and never includes raw D1 or provider errors; Access-gated `/api/status` keeps field-level Telegram telemetry diagnostics for operators. Unavailable telemetry takes precedence over privacy suppression: if `pendingDeliveries` cannot be loaded, the response returns `pendingDeliveries: null` and lists `pendingDeliveries` in `quality.unavailableFields`, not in `privacy.suppressedFields`.

A failed refresh keeps the retained pulse (counts, chart, dates, telemetry badge); the shared `deriveDataHealth`/`useFreshnessBoundary`/`DataHealthBanner` path ages it from `currentSnapshotAt ?? updatedAt` against `FRONTEND_API_QUERY_DESCRIPTORS.telegramPulse.producerIntervalMs` and warns only past the stale band (ADR-42); receipt time seeds only the first assessment. Each animated scalar (`activeWatchers`, `coinSubscriptions`) and its accessible text render only while the current snapshot carries a finite value absent from `quality.unavailableFields`; because `useCountUp` keeps its last display on null, the rendered output is gated too, so a partial snapshot never resurrects a prior count. Explicit zero renders. The telemetry badge describes snapshot coverage, not refresh success. Rankings/history check `quality.unavailableFields` before rows; empty placeholders require successful reads.

Freshness is split deliberately:

- `currentSnapshotAt` / `updatedAt` describe the current aggregate pulse, refreshed on the 5-minute Telegram pulse cadence.
- `lifecycleHistoryUpdatedAt` describes the latest persisted daily lifecycle snapshot. `historySource` is always `snapshot`; unavailable snapshot history is reported through `quality.unavailableFields` rather than reconstructed from current subscriber cohorts.
- `lifecycleHistoryEverySeconds=900` documents the lifecycle snapshot refresh cadence.
- Heavy public pulse sections (`topCoins` and lifecycle history) are reused for up to 15 minutes when the cached pulse is valid. The current aggregate counts still refresh on the 5-minute pulse cadence, and pending-delivery count can reuse the dispatch lane's pending-capacity snapshot.

The public chart contains at most 90 completed UTC days of persisted lifecycle snapshots. Daily subscribe, unsubscribe, and reactivation counts come from transition events captured when subscription state changes; the current partial UTC day is never presented as finalized history.

Live opt-ins include every alert family, but historical snapshot writes retain only the daily table's supported columns: reserve/freeze family counts and the all-types conjunction are not persisted. One fixed ordered column/value list drives insert, update and bindings; adding a live family does not silently expand historical storage.

Pulse snapshot publication is generation-fenced: an older build cannot replace a newer generation. Lifecycle-event/preset read failure publishes affected fields as null in `quality.unavailableFields`, never synthetic zero.
