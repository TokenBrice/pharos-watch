# Security Governance

Durable rules and roadmap for keeping pharos.watch trusted by browsers and free of classifier-driven warnings. Reactive playbooks live in `docs/incident-response/`.

## Rules

### Token-in-URL discipline

**Rule:** Tokens, magic links, verification codes, and any single-use credential MUST NOT travel in URL query strings or path segments. URL fragment (`#…`) is acceptable only when the consuming page is route-scoped (not the apex or any non-credential route).

**Why:** A token in a URL query is sent in `Referer` headers, logged by CDNs, indexed by crawlers, and shown to anyone with the URL bar. URL fragments are not sent to servers, but anything that *reads* a fragment-token via inline script is structurally indistinguishable from a credential-harvesting phishing kit (see next rule).

**Apply:** No page currently consumes email-verification fragments. Supporter-key reveal and `PendingApiKeyRecovery` keep unsaved tokens in memory only, never localStorage/sessionStorage. `stripQueryVerificationTokenFromUrl` in `src/lib/api-key-verification-url.ts` removes legacy query tokens before analytics, never admits them as credentials. Do not emit `#verify=...` or `?verify=...`; any separately approved fragment consumer must use a raw token on its scoped route, avoiding a URL-parameter signature.

### Operator-initiated API key pickup

`/api/key-pickup/` is the scoped allowance for redeeming a code from an operator-initiated partner key email. Keep the form in that route, isolated from the `/api/` landing page. It takes a single text field and has no email or password field. The code is submitted in the JSON body. The URL carries no code or token in any segment, query, or fragment. The pickup client does not inspect URL payloads or rewrite history.

Cloudflare Access gates grant creation. A valid single-use code is required for redemption, so the public pickup endpoint does not introduce anonymous issuance. Keep the page excluded from analytics and the sitemap, disallowed in robots.txt, and marked `noindex, nofollow` in HTML and response headers. Unsaved API keys remain in browser memory only.

### Inline-script discipline in root layouts

**Rule:** The root `src/app/layout.tsx` (and any nested layout that ships to multiple routes) MUST NOT contain inline executable `<script>` JSX, including `next/script` blocks with `strategy="beforeInteractive"`. Sole exception: non-executable JSON-LD data scripts (`type="application/ld+json"`) whose content is deterministic structured metadata — the only shape the ESLint guard permits. Analytics and theme bootstrapping stay outside layout files: GA runs from the `GoogleAnalytics` client component (gtag stub installed in an effect, external `gtag/js` scheduled immediately in the effect at idle with a two-second deadline/post-paint fallback, without a window `load` gate) and theme bootstrapping comes from `next-themes` inside `src/components/providers.tsx`.

**Why:** Root-layout scripts ship to every static HTML page. Reading credential fragments, storing token-shaped window globals and rewriting history together resemble credential-harvesting code regardless of intent. The [immutable incident rationale](https://github.com/TokenBrice/pharos-watch/blob/e4e09b34e3b43baadd656471b973c686b34c1c27/docs/security-governance.md#inline-script-discipline-in-root-layouts) preserves the classifier incident; prevention belongs in runtime/layout boundaries, not a copied incident diary.

**Apply:** Enforced by ESLint (`no-restricted-syntax` rule scoped to `src/app/**/layout.{ts,tsx}`) and at build time by `npm run check:phishing-signatures` (see [CI guardrails](#ci-guardrails)).

## CI guardrails

| Check | When it runs | Catches |
|---|---|---|
| [Security (CodeQL & Zizmor)](../.github/workflows/security.yml) | Zizmor on workflow/action/Dependabot PRs; CodeQL and Zizmor Mondays and manual dispatch | JavaScript/TypeScript `security-extended` findings under the [analysis config](../.github/codeql/codeql-config.yml) and fail-fast GitHub Actions workflow security findings |
| `check:phishing-signatures` | Pages artifact validation after build | inline scripts that combine history changes with credentials, parse fragments, use token-shaped window globals or match the `try{location.hash…replaceState}` pattern, plus the chunk checks below |
| ESLint `no-restricted-syntax` (layout files) | every `npm run lint` | `<Script strategy="beforeInteractive">` and inline `<script>` JSX in any `src/app/**/layout.{ts,tsx}` |
| `check:safe-browsing` | monthly GitHub scheduled workflow + manual dispatch | Google threat matches across public hubs, coin details, docs, the Mini App, PharosVille and the public API |

The [artifact scanner](../scripts/ci/check-phishing-signatures.ts) inspects emitted JS across `out/` (root/public and `out/_next/static/`). Webpack chunks check token globals, hash credential reads and wallet approvals; `out/_next/static/inline/*.js` and `out/data-bootstrap.js` run the full inline-script suite (including `history.replaceState` heuristics).

Safe Browsing response admission is fail-closed: only Google's documented `{}` clean response or a schema-validated `matches` envelope is accepted. Error envelopes and unknown top-level fields are API failures even with HTTP 200, never clean verdicts. Threat matches remain a non-clean result; HTTP and deadline failures remain API failures.

The pinned Gitleaks runner (`node --import tsx scripts/ci/run-gitleaks.ts --worktree`, or `--range`) runs its configuration self-test before scanning. `.gitleaks.toml` owns reviewed, rule-scoped public-identifier exceptions; `.gitleaksignore` owns commit-pinned historical fingerprints. Public CDN download tokens are capabilities: new exceptions require evidence that the issuer publicly links the exact URL, with both value and owning path matched (`condition = "AND"`). Never exempt a whole source line or an identifier shape. The runner's self-tests require public identifiers to pass while adjacent synthetic AWS and generic credentials remain detectable.

A dedicated `pharos-api-key` rule detects live Pharos API-key tokens (`ph_live_` shape, `keywords = ["ph_live_"]`), so a bare bearer token with no `api_key=` label is still caught. Its exceptions are exact-value only: the canonical synthetic fixture pair stays allowlisted by value and owning test path for both key rules, and one global allowlist pins the exact four placeholder tokens reused in documentation and component fixtures — any other `ph_live_` value fails everywhere. The self-test's `pharos` scan group requires a non-allowlisted token on every control line to report `pharos-api-key`, with a clean control that uses the allowlisted placeholder.

Historical fingerprints remain commit/path/rule/source-line identities even after source cleanup or relocation. Remove one only after the trusted scanner with the candidate ignore file proves a full-history scan clean; a scan with that fingerprint still active is not removal evidence. Worktree scanning omits deleted bodies and scans added/untracked bytes without source-path identity, so path-scoped public exceptions may not apply there. Record that limitation rather than broadening the policy.

For committed local readiness, use `node --import tsx scripts/ci/run-gitleaks.ts --local-trusted --base=<full-base-sha> --head=<full-head-sha>`. The scanner snapshots the frozen base's scanner, transitive local helpers, configuration and ignore policy into a temporary directory outside the checkout, then runs the trusted `--range` and `--tree` passes before the frozen head's `--range --candidate-policy --trusted-root` check. Candidate scanning is skipped only when its scanner/helpers/policy exactly match the trusted snapshot; a weaker candidate policy never replaces either trusted pass. Full history must be available locally. Temporary inputs are removed on success or failure; the author checkout's files, HEAD, index and refs stay untouched.

`--range` reads a renamed file in full under its new path, and a binary file as text. `--tree` checks combined-diff resolution lines and whole binary results from merge commits in `base..head` under their file paths (paths Gitleaks skips are read without one); CI also checks GitHub's synthetic PR merge commit. `GITLEAKS_FULL_HISTORY=1` makes `--range` cover all commits and merges. The local mode proves the requested committed range, not an uncreated synthetic merge or uncommitted edits. Outputs stay redacted. Exits: `0` clean, `1` findings, `2` invalid arguments or unavailable scan/setup prerequisites. Tooling can call `runLocalTrustedGitleaks({ baseSha, headSha, repoRoot })` from `scripts/ci/run-gitleaks.ts`, which returns `{ ok, exitCode, summary }`.

The PR secrets job snapshots the trusted base scanner and policy before candidate checkout, so candidate code cannot influence it. [PR outcomes and transport](./testing-ci-pipeline.md#pr-outcomes-and-transport) owns the scan sequence and required outcomes.

A parity caller with a synthetic merge can pass `mergeSha`. Only the checkout used for merge-resolution scanning changes: the range stays `baseSha..headSha`, and candidate scanner/helpers/policy still come from `headSha`. The merge commit must exist in the supplied repository; the range is not scanned again.

Reviewed capability exceptions, public-identifier values, owning paths and issuer-link evidence live only in `.gitleaks.toml`. New or relocated exceptions must preserve exact rule/value/path predicates and public-only, mixed-line AWS and mixed-line generic-credential self-tests for each admitted pair. Do not copy the exception roster into documentation or exempt base58, hash, UUID, review-ID or prose shapes.

Policy and self-test changes needed by a release must land on `main` in a separate PR first: preflight trusts base policy and scans original branch commits, so later fixture/prose edits cannot erase a historical finding.

## Monitoring

### Google Search Console

Verified property: `pharos.watch` (Domain property). Owner: `me@tokenbrice.com`.

**Do this once:** in Search Console → Settings → User Preferences, confirm email notifications are enabled. Google emails the verified contact the moment a security issue is logged. The May 12 flag would have been caught same-day if notifications had been on.

**Routine check:** Security & Manual Actions → Security Issues. Currently the only source that names the specific flagged URL and the exact category (deceptive vs malware vs unwanted software).

### Safe Browsing direct lookup

`npm run check:safe-browsing` submits the [curated public URLs](../scripts/ci/check-safe-browsing.ts) in one [Safe Browsing v4 lookup](https://developers.google.com/safe-browsing/v4/lookup-api) (up to 500 URLs). Requires `GOOGLE_SAFE_BROWSING_API_KEY` env var. The `safe-browsing` job in [Production Canaries](../.github/workflows/production-canaries.yml) runs it monthly (the 1st, 07:17 UTC) and also supports manual dispatch (`scope=safe-browsing`). A threat match is treated as an incident trigger and should be triaged through `docs/incident-response/safe-browsing-flag.md`.

To get a key: https://console.cloud.google.com/apis/library/safebrowsing.googleapis.com

## CSP posture

Production HTML CSP is a strict, static, nonce-free policy enforced by `functions/_middleware.ts` and mirrored in `public/_headers`:

```
script-src 'self' https://www.googletagmanager.com/gtag/js https://challenges.cloudflare.com/turnstile/v0/api.js
frame-src https://challenges.cloudflare.com
```

Postbuild (`scripts/maintenance/mark-export-scripts.ts`) externalizes executable inline `<script>` tags to `/_next/static/inline/<hash>.js` (shared head/theme scripts deduplicated, the first one preloaded after `<meta charset>`; per-page Next/Fizz chunks coalesced before `</body>`). Non-executable JSON blocks (`application/ld+json`, `application/json` for `/data-bootstrap.js?v=2`) stay inline under CSP3. Postbuild fails closed on any remaining inline script, `nonce`, ambiguous tag, or unsupported `type`, writing `{"v":2,"releaseSalt":"<hex>"}` to `out/__pharos_csp.json` over all HTML, Markdown twins, `_headers`, `shared/lib/site-csp.ts`, `functions/` sources, `GITHUB_SHA` when set, and any release marker.

Middleware decodes `url.pathname` once and rejects malformed/non-canonical percent-encoding (`/%61dmin/`, `/admin%2F`, `/pharoswatchbot/%61pp/`) with `404` `no-store` before redirects, gates, or cache keys. On GET/HEAD it applies static CSP without body decoding and loads `releaseSalt` from `/__pharos_csp.json` (4 KiB cap, isolate-cached, 404 publicly) to key POP `caches.default` under `https://edge-cache.internal/${releaseSalt}/${hostBucket}/${format}${pathname}` (`public|ops|miniapp`, `html|md`) with weak variant `ETag` (`W/"<tag>-<hostBucket>-<format>"`) and `304` support, reapplying CSP, `X-Frame-Options`, and `X-Robots-Tag` on every hit.

All HTML and Markdown responses send `CDN-Cache-Control: no-store` and `Cloudflare-CDN-Cache-Control: no-store` so outer CDN never serves stale HTML referencing rotated `/_next/static/inline/<hash>.js` chunks across deploys/rollbacks; public 200 responses send `Cache-Control: public, max-age=0, must-revalidate` (plus `Vary: Accept, Accept-Encoding` on negotiable routes). Errors (`404`, non-200), `/admin*`, `/admin-api*`, `/api/admin*`, `/ops*`, `/api/key-pickup*`, `/share/scorecard*`, and `ops` host bypass `caches.default` and overwrite `Cache-Control` (`private, no-store` for ops/admin/key-pickup, including non-HTML bodies; `no-store` for errors and HTML 200 scorecards). Scorecard PNG 200s keep `public, max-age=31536000, immutable` and HTML 304s pass origin headers through; neither enters the release-salt POP cache. Missing manifests bypass caching under static CSP.

**Operator pre-activation gate (Cloudflare Zone JSD):** Before activating nonce-free `script-src 'self'` on `pharos.watch`, confirm whether WAF/bot rules depend on Cloudflare auto-injected JavaScript Detection (`__CF$cv$params`), then either disable auto-injected JSD on the zone or migrate to Cloudflare's external JSD API script and verify zero CSP violations on a proxied zone host (`pages.dev` does not show zone JSD injection).

`public/_routes.json` uses one broad `/*` include so static routes pass through middleware, keeping only static asset prefixes excluded (Cloudflare rejects overlapping splats). `public/_headers` omits script `'unsafe-inline'`, so a middleware miss fails closed.

Keep [public RSC/static exclusions](./frontend-runtime-and-seo.md#runtime-host-and-env-rules) narrow: blanket text/PNG/JSON rules bypass operator gates or artifact handlers.

`shared/lib/site-csp.ts` owns the static CSP policy for middleware, `public/_headers`, and the local export server. It also owns the HTML prefixes that receive `noindex, follow`. Under DEC-20261229-4 (OD-C15), `pharos.watch` and `api.pharos.watch` share the two-year `SITE_HSTS` value of `max-age=63072000; includeSubDomains; preload`. The API applies it to ordinary, badge and MCP responses and their preflights. All API subdomains must support HTTPS. `npm run check:site-csp-sync` checks these policies and pinned third-party script origins. Regenerate managed CSP lines with `npx --no-install tsx scripts/ci/check-site-csp-sync.ts --write`.

Cloudflare Email Obfuscation is off for `pharos.watch` `/cemetery` and `/cemetery/` only (2026-10-27 Configuration Rule): `email-decode.min.js` throws on Cemetery SVG grave anchors. Other routes keep the zone default; do not widen the rule.

Keep `style-src 'unsafe-inline'` unless style emission is separately authorized. Never re-add script `'unsafe-inline'`; externalize scripts in postbuild instead.

Route exception: `/pharoswatchbot/app/` (Telegram Mini App) permits `'self' https://telegram.org/js/telegram-web-app.js https://challenges.cloudflare.com/turnstile/v0/api.js`, drops Google script/image/connect origins, and sets `frame-ancestors https://telegram.org https://*.telegram.org`. Do not broaden.

Operator host (`OPS_UI_ORIGIN`, default `ops.pharos.watch`) drops Google origins, keeps Turnstile, and stays `no-store` outside `caches.default`.

All variants pin Turnstile to `https://challenges.cloudflare.com/turnstile/v0/api.js` and keep `frame-src https://challenges.cloudflare.com`. Check DevTools after rollout for CSP violations (no report endpoint); verify analytics and sessions separately.

## Browser session gate

`SiteSession`, mounted by `providers.tsx`, is inert unless `NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK=true` and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` is nonempty. Its effect creates the external Turnstile script element, like the analytics component: keeping executable scripts out of shared layouts preserves the inline-script discipline above. The widget uses `action: "site-data"`, `appearance: "interaction-only"` and explicit rendering.

With the flag and public key on, a non-script preconnect hint uses the already CSP-allowed challenge origin, and the provider's first client effect starts the script without idle scheduling, in parallel with the session chunk requested at provider-module evaluation; a valid stored expiry skips script loading until the renewal window. Navigation-relative User Timing marks `pharos-session-script` (script insertion), `pharos-session-token` (token received) and `pharos-session-ready` (accepted session response) stay in browser memory, without beacons or storage. Separately, the first `ready` state in a document sends the parameterless GA4 `site_session_ready` event through the analytics gate ([Privacy](./privacy-page.md#website-analytics)).

The module singleton shares one attempt sequence, backs off one then two seconds between attempts, and caps all attempts (including renewals) at three per page view, with a 15-second deadline per attempt. It posts the single-use challenge token only in the JSON body of same-origin `POST /_site-data/session` with same-origin credentials. No token enters a URL, persistent browser storage or logs. Only a local expiry derived from the browser-session lifetime at acquisition is stored in guarded localStorage, so server/browser clock differences do not reject a valid session; the session cookie is HttpOnly. Visible tabs check for renewal every minute and on visibility changes when less than 24 hours remain.

Renewal runs in the background: reads with a valid session proceed immediately, and failed renewal preserves that session without showing a notice. Same-origin `/_site-data/` reads without a local expiry wait up to three seconds for Turnstile, then coalesce behind one live probe: a `2xx` response (cookie-only sessions or runtime `observe` rollback) unblocks waiting and subsequent reads, whereas a hinted `401` latches refusal so waiting and subsequent reads reject locally with `SiteSessionRequiredError` (no further `/_site-data/` requests, keeping build-time dated evidence and zero retry storms).

A Turnstile session landing while a probe is in flight supersedes it, wakes waiters, and retries the original read once if the superseded probe returns a hinted `401`; a later session clears the latch and refetches active queries once. Stale-session and bootstrap hinted `401`s invalidate expiry, wait once, and retry once. Only an actual hinted rejection with unavailable acquisition shows the reload notice; challenge failure alone leaves `observe` reads without a notice, and no further attempts run past the cap ([Privacy](./privacy-page.md#browser-security-session)).

The shared token helper trims signing keys in both mint and verify, treats blank keys as absent, and rejects empty session IDs or lifetimes above the token kind's limit (7 days for browser sessions, 15 minutes for automation).

All detailed `site_session_gate` events share a 60-event cap per isolate per UTC minute, including valid decisions sampled at 1 in 16. The first decision in the next active minute emits one `site_session_gate_summary` for the completed window, with its minute and exact unsampled counts per outcome and mode; isolate recycle discards unflushed counters.

Turnstile replay detection is eventually consistent, so one solved challenge submitted concurrently can mint more than one session; the per-network budget bounds the effect.

## Positive trust signals (already shipped)

These are already in the build; documented here so they aren't accidentally regressed.

- JSON-LD `Organization` (`sameAs`: X, GitHub, Telegram, Wikidata) and `Person` (TokenBrice; `sameAs`: X, GitHub, Farcaster) nodes — gives classifiers verifiable third-party identity backing.
- `MIT` license declaration in repo root; the about page identifies the license and links to the repository.
- Strict CSP for non-script directives: `default-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `form-action 'self'`.
- Standard security headers: HSTS preload, X-Content-Type-Options nosniff, X-Frame-Options DENY, Referrer-Policy strict-origin-when-cross-origin, Permissions-Policy denying camera/mic/geo/payment/usb.
- No anonymous credential issuance: keys are operator-issued apart from donor claims, which require SIWE proof of a graded public donation. Issuance, re-issue and revocation follow the [Partner API key issuance runbook](./runbooks/partner-key-issuance.md); the retired self-serve lane's drain record is preserved in [deployment process](./deployment-process.md#self-serve-key-incident-rollback).
- Open-source repository (https://github.com/TokenBrice/pharos-watch) with public commit history.

## Related docs

- `docs/incident-response/safe-browsing-flag.md` — playbook when a flag is active.
