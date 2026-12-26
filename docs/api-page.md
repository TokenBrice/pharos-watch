# API Access And Reference Pages

Public `/api/` is the static Access document; `/api/reference/` is the separate static Reference document. Their route entrypoints own metadata/shell; route-local modules render offers, navigation, wallet check and reference. `docs/api-reference.md` is the HTTP authority, rendered at build time, not a separately published `/docs/` page. Retired `/about/api/` and `/docs/api-reference/` aliases redirect directly to `/api/reference/`.

## Route Shape

Each static document renders only its own panel. `ApiTabs` uses crawlable links with `aria-current`. After hydration, legacy `/api/#reference` and child fragments resolve on `/api/reference/` with section, subsection and endpoint IDs intact. Access fragments stay on `/api/` or return there from Reference. Use direct canonical links and native hashchange behavior without inline CSP exceptions.

Structured-data documentation and catalog URLs use `API_REFERENCE_URL` from `shared/lib/public-api-contract.ts`. Existing `/api/#webapi` and `/api/#data-catalog` entity IDs stay stable; they identify entities, not the current document location.

## `/api/` Shell Contract

`FeaturePageShell` orders Access content as follows.

1. Supporter and team-plan offers in equal-height cards with two inset tier rows, facts and bottom-aligned CTAs.
2. "Free, no key" with grades curl, citable MIT data at `/datasets/` and live badges.
3. Integration previews using the claim list's `scores-latest` grade and score, reviewed dossier and GENIUS regime constant. Other market fields are illustrative.
4. "What you can rely on" covering published methodology, per-response provenance, MIT code and data, public uptime and change notice.
5. Free Safety Score badges (`API_PAGE_ANCHORS.badges`), separate from plans. The top-coin picker updates Markdown/HTML embeds. Non-default picks lazily fetch keyless `GET /api/safety-grades` for CSP-safe `data:` SVG previews.
6. Claim workflow and developer resources.

The header pairs the release-derived "Used by" roster with build-time coverage (active stablecoins, contract deployments, chains, compliance dossiers and Safety Score methodology version) without navigation pills or hardcoded counts. Reference covers integration guidance, artifacts and all public non-admin sections. Only Reference carries the visible FAQ and matching FAQPage schema.

### Anchors

`API_PAGE_ANCHORS` in `shared/lib/public-api-contract.ts` owns supporter-key, partner-access, integration-preview, claim, badges and developer-resources IDs. Change constants/callers atomically; funding, Worker errors and `/feedback/` redirect depend on them. The retired feedback route lands at `/api/#partner-access`, not a public key-request form.

### Private channel

`shared/lib/public-api-contract.ts` owns Telegram-primary/X-secondary handles, URLs, reply window and partner template. Partner requests, lost/leaked supporter tokens and record-removal requests stay private, never in Feedback GitHub issues. `/api/` hides global feedback triggers and publishes no API-access email. Delete request messages after issuance/rotation; anti-impersonation copy never asks for wallet credentials or DM payment.

### Partner key pickup

Operators can send partner, commercial, and institutional key deliveries from the API Management workspace. Cloudflare Email Service sends from the outbound-only `keys@mail.pharos.watch` address. Inbound requests continue through the private Telegram and X channels. No inbound API-access email is published.

The email directs the recipient to the static `/api/key-pickup/` page. The page accepts a single pickup code and submits it in JSON to `POST /api/key-pickup/redeem` on the public API host. The code (seven days, or 72 hours for a rotation) travels separately from the URL, and a successful pickup emails the recipient a notice without the key. The page reveals the key once and keeps unsaved credentials in browser memory through the same recovery used by supporter claims. The pickup route is excluded from analytics and crawl discovery. Operators can still issue and rotate keys with immediate reveal. The [operator runbook](./runbooks/partner-key-issuance.md) covers both paths.

### Partner key terms

Use policy (owner decisions 2026-11-21): supporter keys are personal use, meaning not reselling the data and not powering a paid service; commercial and institutional keys carry no use or redistribution restriction beyond the license credit; newsrooms and researchers at for-profit organizations use a team plan like any other team (citing the free MIT datasets needs no key); access requests use private DMs, and uptime is published on `/status/`.
Use ops-limit constants for published default rates and monthly volumes, never the validation ceiling as capacity: free partners (`plan: "free_partner"`, non-commercial open-source public goods and academic research with attribution) `60`/min plus `500,000` requests/month (core reads + contract resolver + 22 MCP tools and coin/digest/snapshot URN resources; 3 tools and 4 public datasets also work without a key), commercial (`plan: "commercial"`) `120`/min (higher on request) plus `1,000,000`/month (all endpoints + Compliance API + Risk-Gate + all 24 MCP tools and compliance URN datasets), institutional (`plan: "institutional"`) `600`/min (higher on request) plus `5,000,000`/month (everything in Commercial plus priority integration and custom coverage onboarding); volumes count per UTC calendar month and apply from `API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC` (January 1, 2027).
The reply window is a service commitment, not a contractual SLA or uptime promise; breaking changes to keyed routes get `API_BREAKING_CHANGE_NOTICE_DAYS` (`30`) days' notice, and `/api/terms/` publishes the access terms. Commercial pricing reads `COMMERCIAL_API_KEY_USD_PER_MONTH` (`$250`), `COMMERCIAL_API_KEY_USD_PER_QUARTER` (`$675`), `COMMERCIAL_API_KEY_USD_PER_YEAR` (`$2,500`), and `COMMERCIAL_API_KEY_EVAL_DAYS` (`14`), and institutional pricing reads `INSTITUTIONAL_API_KEY_USD_PER_MONTH` (`$1,000`) and `INSTITUTIONAL_API_KEY_USD_PER_YEAR` (`$10,000`) from `shared/lib/public-api-contract.ts`, paid in stablecoins only to the published funding addresses, never to an address sent by direct message. Name partners only through the consented roster under Social proof (name and logo only without written blurb sign-off). Operator-issued keys remain internal tier standard (with explicit `api_keys.plan`, NULL fail-closed on paid endpoints) and protected-cache isolate fast path; ops authentication is not a public key. Issuance, delivery, renewal and revocation follow the [partner-key runbook](./runbooks/partner-key-issuance.md).

### Qualifying coins

`DONOR_KEY_QUALIFYING_STABLECOINS` in `shared/lib/funding/donor-eligibility.ts` is the reviewed `(chain, token contract)` authority. Page names/grade groups derive from build-time `scores-latest` via `getSnapshotSafetyAssessment`, stamped with snapshot date, not hardcoded tickers. Bridged/look-alike contracts never qualify by symbol. A/B including modifiers is in-band; absent grade is unavailable, not does not count. Only confirmed all-outside-band copy may say none qualify; unavailable eligibility must not invite a donation as certain. Live claim rechecks independently.

### Wallet check

The build validates the full [funding ledger](./funding-page.md#data-model) and passes one row per receipt to `DonorWalletCheck`. Each row carries only the sender, chain, token address, asset symbol, kind, receipt USD and a ledger ordinal for display. Matching stays local. The advisory check requests live free `GET /api/safety-grades` only after the first check. It never signs or posts a claim. Injected provider access occurs only on user action; missing provider/rejection is recoverable. `resolveDonorWalletGrades` invalidates retained grades on failed refresh, and a held publication means no grades.

`checkDonorWallet` uses canonical eligibility helpers: eligible is inclusive threshold; short requires current grades and proof that unavailable rows could not reach it; unconfirmed covers loading/failure/hold or potentially qualifying unknown rows, never a false shortfall. No donations means none in the dated committed ledger, not no later transfer. Announce results in a pre-mounted polite status region and always state the claim checks again when signing.

### Social proof

Use `summarizeDonations().lifetimeCommunityDonorCount`, the same full population as Funding, never a displayed/capped donor count. The header "Used by" row and the homepage API strip read `API_PARTNERS` (`src/lib/api-partners.ts`): teams that agreed to be named, alphabetical, with local marks under `public/partners/`. Logos state usage, never endorsement or rating input; on desktop the row shares the coverage-facts line, so it adds no height above the offers.

### One Beam exception

`/api/` renders no One Beam hero metric. Both offers must land in the first desktop viewport; a metric band would push them below the fold. This is the route-owned exception to [feature-page heroes](./design-language.md#feature-page-heroes).

## Retired Self-Serve Lane

Request/verify/admin-decision routes are unregistered; unknown-path auth behavior and remaining self-serve key authentication belong to [API reference](./api-reference.md). Production D1 no longer contains the four retired issuance tables. The Worker still checks `api_key_self_serve_revocations` for revoked self-serve key prefixes. Do not roll back to a Worker that requires the dropped tables.

## Supporter Key Claim Contract

One key per eligible externally-owned sender wallet; direct donations count only after reconciliation into the committed ledger. Receipt-date USD valuation and the ECB reference rate for non-USD fiat coins follow [Funding](./funding-page.md#data-model). Pool/Giveth/exchange withdrawals, partner-key revenue rows (`kind: "revenue"`) and unsupported smart-contract signatures do not qualify. Founder qualifying rows may count. [Funding](./funding-page.md#data-model) owns ledger approval/pricing; [API reference](./api-reference.md) owns request/auth and error details.

Use `DONOR_API_KEY_MIN_USD` (inclusive threshold), donor rate, donor monthly volume (`DONOR_API_KEY_MONTHLY_REQUEST_QUOTA`, lowered from `200,000` to `100,000` for every supporter key before `2027-01-01` enforcement and stated in the claim terms and `/api/terms/`; the signed SIWE statement is unchanged so in-flight claims keep byte equality across the release) and reviewed deployments from shared constants. Current non-held accepted Safety Score A/B-band grades determine claim-time eligibility; missing/NR/out-of-band do not count, and missing/unavailable/held publication pauses with 503. Supporter keys are for personal, non-commercial use; the signed message states it and commercial products use a partner key (honor system, not enforced).
Each counted `DONOR_API_KEY_MIN_USD` buys `DONOR_API_KEY_DAYS_PER_MIN_USD` days, pro rata, credited once per donation by `creditDonorKey` (`shared/lib/funding/donor-eligibility.ts`) and recorded in `api_key_donor_transfer_credits` for transfers with a discriminator and in `api_key_donor_credits` for donations without one or marked `legacy_credit`, in the same batch that sets the expiry: the first claim runs from the claim time, and re-signing an active expiring key adds newly counted donations from the later of server claim-processing time and the current expiry, so a lapsed key restarts when the server processes the claim (`200` `extended`, no token). Wallets whose counted donations before `DONOR_API_KEY_TERMS_START_SEC` (00:00 UTC on the day after the release) reach the minimum get the original no-expiry key on their first claim, and keys claimed before the terms changed keep theirs.
Re-signing never clears an expiry: newly counted donations extend it pro rata as for any wallet, and an operator clears it by hand when a wallet meets the no-expiry terms only after its first claim. Revoked, orphaned, no-expiry and non-donor-tier claims stay terminal. Later grade changes never shorten issued access or uncredit a donation, and re-signing never rotates a key. Lost/leaked token or removal needs operator wallet verification/private rotation or deletion. Public copy states every-Sunday ledger updates and the reconciliation date, not instant claims.

`src/components/api-access/donor-key-claim.tsx` uses injected-wallet account request, route/domain-pinned SIWE with short expiry, personal_sign and public claim endpoint. No wallet library or automatic wallet interaction. Rejection/account change recover. Distinct validation, forbidden, conflict, rate and unavailable responses remain actionable; already-claimed/revoked recovery points privately.

The shared one-time token panel reveals plaintext once with copy/focus handling. Pending unsaved token stays in browser memory across internal/back/palette navigation via `PendingApiKeyRecovery`; successful copy/acknowledgment clears it. Recovery copy errors belong to the affected token and disappear when it leaves recovery; late copy results for a token no longer in recovery are ignored. Warn before unload; never persist tokens in localStorage/sessionStorage.

### Activation And Rollback Acceptance

`DONOR_KEY_CLAIMS_OPEN` is shared by Worker/Pages. Paused Worker rejects before body read; Pages replaces signing with a paused notice while retaining terms. Apply additive migrations `0238_api_key_donor_claims.sql`, `0305_api_key_donor_credits.sql` and `0308_api_key_donor_transfer_credits.sql` before a compatible enabled Worker with `DONOR_KEY_CLAIM_RATE_LIMIT`, then matching Pages.

Before announcing, acceptance identifies both deployed versions and the accepted non-held publication, maps counted donations to its A/B grades and proves a live eligible-wallet claim. Confirm stored donor tier and expiry, ten successful protected requests in one fixed-minute bucket then 429, replay 409, free-grades no-key success and protected-data no-key rejection. Blog/release copy is not acceptance evidence. Pause by shipping the constant, never rolling back to a Worker without donor tier while donor keys exist. The SIWE statement is built by both deployments; after a statement change, a page built before it fails byte equality until the matching Pages release is live. Retain additive claim table on rollback.

## Reference Tab Contract

Render canonical reference minus admin sections, preserving section/subsection/endpoint-directory anchors and quickstart. Lane guidance separates external `https://api.pharos.watch` plus `X-API-Key`, website `/_site-data/*`, and Access-protected ops hosts. No-key classifications derive from canonical endpoint registry, including anonymous publication reads and separately authenticated Telegram exceptions; examples run from servers/scripts, not browser-key exposure.

Malformed percent-encoded initial fragments are ignored for alignment without rewriting the URL; desktop and mobile navigation remain usable.

The MCP preview opens on a keyless example: a `curl` `POST` to the hosted MCP endpoint calling `get_safety_grades` without `X-API-Key`; the client-config tabs show keyed setups, and Access/Terms/Reference copy states the live 24 MCP tools, 4 exempt public URN datasets, keyed URN resources, and 100% documented OpenAPI 3.1 specification (`DEC-20261225-6 D9`). `public/.well-known/mcp/server-card.json` follows the MCP Server Card v1 schema (`experimental-ext-server-card`): `$schema` must be exactly `https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json` even though that host does not serve it yet, `repository` is an object and `headers` is a `KeyValueInput` array. Its `X-API-Key` description states the plan split: 3 keyless tools and public URN datasets, 22 tools plus coin/digest/snapshot URN resources for Supporter and Free partner keys, all 24 tools and compliance URN datasets for Commercial and Institutional.

Keep the exemption roster only in canonical [Public API Auth](./api-reference.md#public-api-auth); the FAQ links there and Quick facts does not repeat it. The free-grades example remains onboarding guidance, not an exhaustive no-key list. FAQ answer links render through the reference panel's existing inline Markdown renderer; JSON-LD answers retain link text without Markdown syntax or destinations.

The indexable `/datasets/` hub (`src/app/datasets/page.tsx`, `DEC-20261226-12`) links five MIT datasets. Top Stablecoins, Safety Scores, Depeg History and Mechanism Distribution offer latest JSON/CSV/NDJSON, permanent dated archive URLs and Sheets CSV. Stablecoin Cemetery offers JSON/CSV/RSS. The hub includes observation dates, URNs, `CiteThisPage` and DataCatalog, Dataset and BreadcrumbList JSON-LD.

Shared descriptors supply artifact and download links. Schema uses public URLs and full nested catalog identity. `DataCatalog.dataset` contains only Datasets. OpenAPI and Postman `CreativeWork` nodes link via `isPartOf`. `WebAPI` uses `documentation`, `termsOfService` and `availableChannel` (`ServiceChannel.serviceUrl` = public API host), never `endpointUrl`. Catalog, cemetery, coverage and compliance Datasets use `PHAROS_DATA_LICENSE_URL` (SPDX MIT). Editorial Markdown profiles keep CC BY 4.0.

Reference distinguishes MIT exports from CC BY 4.0 prose and snapshots from live API. Keep IDs and downloads stable, with `sameAs`/`url` targeting `/api/reference/#dataset-<topic>`. Cards show MIT, `_meta.asOfISO` and methodology. Missing values stay unavailable. Cemetery's `Copy citation` control cites the canonical card and dated JSON. The FAQ uses `COMMERCIAL_API_KEY_USD_PER_MONTH` and never advertises closed issuance or public-feedback key requests.

## Parsing And Rendering Contract

`src/lib/api-reference-doc.ts` owns the supported Markdown subset. If canonical prose adds a structure, extend parser/render tests together rather than silently dropping it. Long inline tokens wrap at narrow widths; fenced blocks scroll independently. Do not keep a second parser-construct inventory here.

## Update Rules

Change anchor/channel/template constants once, then dependent Pages, Worker messages and generators. HTTP changes update API reference first; route copy remains presentation/navigation. Access/terms changes include both documents, Funding pointers and claim/rollback acceptance. Route moves include redirects, sitemap and architecture.
