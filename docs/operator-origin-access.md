# Operator Origin Access Setup

> **Agent navigation** — Grep the heading you need instead of reading wholesale: Purpose · Repo-Side Changes · Worker route declarations · CORS allowlist · Runtime origin bindings · Pages Functions Proxy · Proxy contract · Pages project bindings needed now · Cloudflare Account Setup And Recovery · Recommended Cloudflare Values · Verification · Recovery.

Runbook for the operator-origin split that now fronts `/admin/`, `/admin-api/`, and browser admin calls with Access-protected ops hosts while leaving `/status/` public and read-only.

---

## Purpose

Current repo-side state:

- the Worker is attached to `api.pharos.watch`, `site-api.pharos.watch`, and `ops-api.pharos.watch`
- browser CORS allows both `pharos.watch` and `ops.pharos.watch`
- `/admin/`, `/admin/pipeline/`, `/admin/reliability/`, `/admin/crons/`, `/admin/actions/`, `/admin/comms/`, and `/admin/history/` serve route-based operator workspaces on `ops.pharos.watch`; `/admin-api/` serves private API management there. Public hosts are blocked by Pages host-gate functions and return non-indexed `404` responses.
- `/admin/*` and `/admin-api/*` static fallback headers are `no-store`; the host gates enforce origin and noindex while the outer middleware applies the final GET/HEAD HTML policy and CDN `no-store` so stale pre-hydration operator shells cannot persist in shared caches.
- `/status/` is public and read-only on both the public and ops hosts
- `functions/_middleware.ts` keeps the public site off the ops origin that hosts the admin proxy: on `ops.pharos.watch` (`OPS_UI_ORIGIN`) it serves only `/admin`, `/admin-api`, `/api/admin/*`, `/status`, `/__pharos_release.json` and `/cdn-cgi` (each with descendants), plus the `/_next/*` and `/_site-data/*` passthroughs and the static assets `public/_routes.json` excludes from Functions. The internal `/__pharos_csp.json` returns 404. Any other `GET`/`HEAD` gets a `302` to the same path and query on `https://pharos.watch`; a temporary redirect keeps a path-list mistake out of caches. Other methods and the public host are unaffected. Ops-host HTML also omits Google analytics origins from its CSP ([CSP posture](./security-governance.md#csp-posture)).
- same-origin Pages Functions proxy `/api/admin/*` from `ops.pharos.watch` to `ops-api.pharos.watch` with Access service-token headers

Still true:

- Cloudflare Access remains the intended human-entry gate for the operator UI and operator API
- the UI treats Access as one operator gate and does not infer or display read-only/mutating roles from unverified browser-visible identity claims
- scripts and automation should use `ops-api.pharos.watch` plus Access service-token headers
- `isAccessProtectedAdminHost()` in `worker/src/lib/auth.ts` recognizes only `ops-api.pharos.watch`, so `*.workers.dev` preview hosts return `404` on admin paths even when presented with an Access JWT; `workers_dev = false` and `preview_urls = false` (both enforced by `check:worker-config`) disable the public Worker's `*.workers.dev` route and version previews
- same-origin `/api/admin/*` smoke on `ops.pharos.watch` may require a bootstrapped `CF_Authorization` session cookie even when the same CI token can reach the UI shell; a token-backed HTML response alone does not guarantee that Pages Functions receives `Cf-Access-Jwt-Assertion`

---

## Repo-Side Changes

### Worker route declarations

`worker/wrangler.toml` now declares three custom-domain routes:

- `api.pharos.watch`
- `site-api.pharos.watch`
- `ops-api.pharos.watch`

Deploying the Worker will attach the script to all three hostnames.
If the operator API hostname still does not resolve afterward, finish the custom-domain side in Cloudflare before treating it as live.

### CORS allowlist

`CORS_ORIGIN` is a comma-separated Worker allowlist; it must include `https://ops.pharos.watch` so the Access-protected operator UI can call the Worker. The checked-in value lives in `worker/wrangler.toml` `[vars]`; [CORS Headers](process/worker-infrastructure-appendix.md#cors-headers) owns parsing, origin echo/omission, `Vary: Origin`, the no-`Origin` fallback and preflight `403` behavior.

### Runtime origin bindings

The shared binding manifest now lives in `shared/lib/env-contract.ts`, and the worker / Pages runtime key groupings are derived from it.

<!-- ENV-CONTRACT:OPERATOR-ORIGIN-ACCESS:BEGIN -->
Current origin/access binding ownership derived from `shared/lib/env-contract.ts`:

| Binding | Worker | Pages ops | Pages site-data | Purpose |
| --- | --- | --- | --- | --- |
| `DB` | required | - | required | Primary D1 binding for worker reads/writes; Pages uses it for optional site-data telemetry and required atomic Picker/dated-scorecard write quotas. |
| `SOCIAL_PREVIEWS` | - | - | required | Pages binding to the permanent pharos-social-previews bucket for immutable discovery images and sealed dated scorecards; no object-expiry lifecycle. |
| `SITE_API_SHARED_SECRET` | optional | - | required | Shared secret for Pages `/_site-data/*` -> Worker `site-api` authentication via `X-Pharos-Site-Proxy-Secret`. |
| `CF_ACCESS_TEAM_DOMAIN` | optional | required | - | Cloudflare Access team domain used to verify Access JWTs on worker admin requests and the Pages ops proxy. |
| `CF_ACCESS_OPS_API_AUD` | optional | - | - | Cloudflare Access audience for worker-side `ops-api.pharos.watch` JWT verification. |
| `CF_ACCESS_OPS_UI_PROXY_CLIENT_ID` | optional | - | - | Access service-token client ID of the Pages ops proxy (the Pages `OPS_API_SERVICE_TOKEN_ID` value). When set, only that token's forwarded operator email becomes the admin audit actor and any other service token is recorded as `service:<client ID>`; when unset, a forwarded email is recorded as `<email> via service:<client ID>`. |
| `CF_ACCESS_OPS_READ_ONLY_CLIENT_IDS` | optional | - | - | Comma-separated Access service-token client IDs (monitoring or probe tokens that never mutate) refused with `403` on mutating `ops-api.pharos.watch` methods before routing; unset applies no restriction. |
| `OPS_UI_ORIGIN` | reserved | optional | optional | Ops UI origin override; reserved on the worker and active on Pages host-gating / same-origin checks. |
| `OPS_API_ORIGIN` | reserved | optional | - | Ops API origin override; reserved on the worker and active on the Pages admin proxy upstream hop. |
| `CF_ACCESS_OPS_UI_AUD` | reserved | required | - | Cloudflare Access audience used by the Pages ops proxy to verify the inbound UI JWT. |
| `OPS_API_SERVICE_TOKEN_ID` | - | required | - | Pages-managed Access service-token client ID used on the server-to-server hop to `ops-api.pharos.watch`. |
| `OPS_API_SERVICE_TOKEN_SECRET` | - | required | - | Pages-managed Access service-token client secret used on the server-to-server hop to `ops-api.pharos.watch`. |
| `SITE_ORIGIN` | - | - | optional | Site origin override used by the Pages `/_site-data/*` proxy when classifying production hosts. |
| `SITE_API_ORIGIN` | - | - | required | Site-data upstream origin; production Pages hosts require `https://site-api.pharos.watch`. |
| `SITE_API` | - | - | optional | Optional Pages service binding to stablecoin-api for /_site-data reads, dated scorecards and selector snapshots; retains the canonical site-api URL, secret and public-fetch fallback when absent. |
| `SELECTOR_SNAPSHOT_IP_HASH_SECRET` | - | - | required | Dedicated HMAC pepper for selector-snapshot IP rate-limit and daily-quota keys; raw IP addresses are never stored. |
<!-- ENV-CONTRACT:OPERATOR-ORIGIN-ACCESS:END -->

When auditing Cloudflare bindings before deploy, query `getRuntimeEnvKeys(runtime, status)` or `getRuntimeActiveEnvKeys(runtime)` from `shared/lib/env-contract.ts`, using `worker`, `pagesOps`, or `pagesSiteData`. The proxy modules do not export eager inventory snapshots. The same binding name can be reserved on one runtime and active on another; for example `OPS_API_ORIGIN` and `CF_ACCESS_OPS_UI_AUD` are worker-reserved but Pages-active.

For same-origin `/_site-data/*` and server-recomputed selector snapshots, configure `SITE_API_SHARED_SECRET`; every Pages host requires the exact HTTPS `SITE_API_ORIGIN=https://site-api.pharos.watch`. Any other value (including `api.pharos.watch`) makes the site-data proxy fail closed with HTTP `500` before secrets are attached. The selector-snapshot Pages Function uses those same bindings to recompute share artifacts from schema-validated canonical API sources; missing or failing source access makes snapshot creation fail closed. Bind `DB` for attribution and selector quota writes, and configure the dedicated `SELECTOR_SNAPSHOT_IP_HASH_SECRET` HMAC pepper. The engineering contract lives in [Worker Infrastructure: Site-Data Auth](process/worker-infrastructure-appendix.md#site-data-auth).

Build-time and release-time fetchers in `scripts/lib/sync-from-api.ts` attach `SITE_API_SHARED_SECRET` only to direct reads of `SITE_API_ORIGIN`; `SITE_API_SHARED_SECRET_TRUSTED_ORIGINS` is the comma-separated allowlist that extends that egress set, normally for preview Worker runs. An entry is honoured only when it parses as an HTTPS origin whose hostname ends in `.workers.dev`, so the variable cannot redirect the secret to an arbitrary host. It is a build-side egress control only: it does not grant any origin access to the Worker or Pages runtimes, which keep their own fail-closed checks. A read that carries the shared secret never also carries `X-API-Key`, and `/_site-data/*` reads carry neither. They send `Origin` and, on trusted session origins with `SITE_SESSION_SIGNING_KEY` configured, a signed automation session in both the header and cookie. Direct requests include a session header only with a signing key and an independently trusted session origin. Allowlisting a `.workers.dev` origin for the shared secret does not authorize session forwarding. Enforcement requires a valid session.

---

## Pages Functions Proxy

### Website-data sessions

`POST /_site-data/session` is handled by `functions/_site-data/session.ts`; the static segment takes precedence over `[[path]].ts` under [Pages route specificity](https://developers.cloudflare.com/pages/functions/routing/#route-specificity). It uses the lane's `Origin` / `Referer` admission and only issues sessions on the request hosts `pharos.watch` and `ops.pharos.watch`; Pages aliases and hash hosts return `404`. Other methods return `405` with `Allow: POST`.

The endpoint requires Pages secrets `SITE_SESSION_SIGNING_KEY` and `TURNSTILE_SECRET_KEY` (`500` when missing), accepts at most 4 KiB of JSON with a nonempty string `token` (`413` for overflow, `400` for invalid input), and limits attempts to 10 per minute per client network per isolate. IPv6 callers share a /64 bucket; missing or invalid addresses share an unknown bucket. Limiter keys are hashed; state is bounded to 5,000 keys, resets on recycle, and is not a global quota. Exhaustion returns `429` with `Retry-After: 60`.

Turnstile siteverify receives the secret, token and `CF-Connecting-IP` as form fields. Issuance requires `success === true`, the request hostname and action `site-data`; rejection returns `403`. Transport, HTTP, malformed-response and 10-second deadline failures return `503` with `Retry-After: 60`. The deadline includes bounded response-body consumption. Success returns an empty `204`, `X-Pharos-Session-Expires` (Unix seconds), and `__Secure-pharos-session` with `Path=/_site-data; Secure; HttpOnly; SameSite=Strict; Max-Age=604800`. Every endpoint response carries `Cache-Control: no-store` and `X-Robots-Tag: noindex, nofollow`.

For allowlisted GET reads, the Pages proxy forwards only the session cookie value as `X-Pharos-Site-Session`; automation uses the same cookie. The Worker authenticates the token. Client session-header, proxy-secret, client-IP, API-key and `CF-Access-*` headers are excluded; the proxy injects its own secret and edge-provided client IP. Worker `X-Pharos-Session` hints and `Retry-After` survive the response proxy. Session issuance does not change page middleware or existing token-free proxy admission; Worker enforcement owns the session requirement.

Server-side selector recomputation and the Worker's authenticated site-health probe attach short-lived automation tokens from `SITE_SESSION_SIGNING_KEY`; without a key they retain the existing proxy-secret-only requests.

### Operator proxy

- `functions/api/admin/[[path]].ts`
- same-origin admin requests from `ops.pharos.watch` to `/api/admin/*`
- Pages Functions forwarding to `ops-api.pharos.watch`
- service-token auth from Pages Functions to the operator API host

The current proxy now fails closed on its own trust boundary:

- it verifies the inbound UI Access token against `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_OPS_UI_AUD`
- it accepts the first non-empty token from `Cf-Access-Jwt-Assertion`, `cf-access-token`, or the `CF_Authorization` cookie and signature-verifies it as a UI application JWT with a valid email claim
- it rejects browser requests whose `Sec-Fetch-Site` is present and is neither `same-origin` nor `none`, so a cross-site page or navigation cannot drive audited GET actions with the operator's Access session; an absent header means a non-browser client, which cannot present that session
- it additionally requires same-origin `Origin` evidence for mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`)
- it still injects the Pages-managed service token pair only on the server-to-server hop to `ops-api.pharos.watch`

### Proxy contract

- Allowed upstream paths are limited to admin routes and shared dynamic-admin matchers exported from `shared/lib/api-endpoints/` (for example `/api/api-keys/:id/update`).
- HTTP method rules are enforced through the shared endpoint validators (`validateEndpointMethod()` in the proxy and `validateRouteMatchMethod()` in the Worker router, both backed by `validateAllowedEndpointMethods()`), so the proxy returns `405` with `Allow` when a caller uses the wrong verb for an otherwise valid admin route.
- The proxy verifies the inbound UI Access token before the upstream fetch. Missing or invalid Access token evidence (`Cf-Access-Jwt-Assertion`, `cf-access-token`, or `CF_Authorization`) returns `401`.
- Every browser request is checked against `Sec-Fetch-Site` after JWT verification: `same-origin` and `none` (user-initiated navigation) pass, while `cross-site`, `same-site`, and any other value return `403` before the upstream fetch. Requests without the header (server-side automation, `npm run test:smoke-ops`) are unaffected; they cannot obtain the operator's Access session.
- Mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) additionally require an `Origin` matching `OPS_UI_ORIGIN`; missing, foreign, malformed or non-HTTP(S) origins return `403`. Only `POST` reaches this check: method validation rejects `PUT`, `PATCH` and `DELETE` with `405` and the endpoint's actual `Allow` methods (typically `POST`).
- The proxy forwards only `Accept`, `Content-Type`, `Idempotency-Key`, `X-Request-Id`, and `X-Pharos-Admin` from the browser request. After signature-verifying the UI Access JWT and normalizing its email claim, it injects that verified value as `Cf-Access-Authenticated-User-Email` for durable audit attribution; a browser-supplied actor header is ignored. It also adds `CF-Access-Client-Id` and `CF-Access-Client-Secret` from Pages env itself, so browser callers never supply server-to-server credentials. The Worker believes that forwarded email only when the verified service-token `common_name` equals its `CF_ACCESS_OPS_UI_PROXY_CLIENT_ID`, which must be set to the same value as Pages `OPS_API_SERVICE_TOKEN_ID`; other service tokens are recorded as `service:<client ID>`, and tokens listed in `CF_ACCESS_OPS_READ_ONLY_CLIENT_IDS` (monitoring or probe tokens that never mutate) cannot mutate. Full rules: [Admin Auth And Idempotency](./api-reference-admin.md#admin-auth-and-idempotency).
- The proxy reflects only `Allow`, `Cache-Control`, `Content-Type`, `Idempotency-Key`, `Retry-After`, `Warning`, `X-Data-Age`, `X-Execution-Certainty`, `X-Idempotency-Conflict`, `X-Idempotent-Replay`, and `X-Request-Id` back to the browser. This preserves replay/certainty semantics without opening arbitrary upstream headers. A final policy decorator forces `private, no-store`, both CDN-specific no-store headers, `noindex`, and response security headers on every early or upstream return. Upstream `public` cache directives cannot survive the operator boundary.
- Request bodies are capped incrementally at 128 KiB, including when `Content-Length` is absent or understated; oversized requests return `413`. Upstream responses are buffered under the shared 24 MiB proxy cap before returning to the browser; oversized or unreadable upstream responses return `502`.
- Failure policy is explicit:
  - `404` for non-ops origins or non-allowlisted paths
  - `401` for missing or invalid UI JWT
  - `403` for a non-same-origin `Sec-Fetch-Site` browser request, or a mutating request without same-origin `Origin`
  - `405` for method mismatch
  - `413` when the request body exceeds 128 KiB
  - `500` when the Pages-side service token pair or UI JWT verification bindings are not configured
  - `504` when the upstream fetch hits the proxy timeout budget
  - `502` when the upstream fetch fails, its buffered response exceeds 24 MiB, or Cloudflare Access responds with an auth redirect from `ops-api`

### Pages project bindings needed now

Provision the required Pages ops and site-data bindings from the [runtime binding authority](#runtime-origin-bindings), including the Access service-token pair and UI JWT verification settings before deploying the ops frontend.

`SELECTOR_SNAPSHOTS` remains the Picker/social-post/Safety Map KV namespace. `DB` is optional for site-data telemetry but mandatory for atomic Picker and dated-scorecard creation quotas; ordinary site-data reads continue without telemetry, while those writes fail closed without DB. Public preview history and sealed dated editions use the separate permanent `SOCIAL_PREVIEWS` R2 binding ([OG storage and publication](./og-images.md#dated-scorecards)).

Optional `SITE_API` binding setup, transport guarantees and rollback: [Pages Site API Service Binding](#pages-site-api-service-binding).

Optional active overrides (invalid, opaque or non-HTTP(S) origins fall back to production defaults):

- `OPS_UI_ORIGIN`
- `SITE_ORIGIN`

`OPS_API_ORIGIN` is optional but not an override: it is pinned to the canonical `https://ops-api.pharos.watch`, and any other value is a fatal `ops-api-origin-invalid` configuration error that makes ops-host `/api/admin/*` requests return `500`.

Set the required Pages bindings before deploying the ops-host frontend, otherwise `/api/admin/*` will fail closed with a configuration error.

---

## Pages Site API Service Binding

Pages runtime bindings are dashboard-managed; the repository has no Pages Wrangler config. To enable the optional private website-data hop, open **Workers & Pages → stablecoin-dashboard → Settings → Bindings → Add → Service binding**, set **Variable name** to `SITE_API`, select **Service** `stablecoin-api` (default fetch entrypoint), save, and redeploy the Pages project. Configure production and preview separately when both should use it, retaining the matching `SITE_API_SHARED_SECRET` and canonical `SITE_API_ORIGIN` in each environment. [Cloudflare's service-binding setup](https://developers.cloudflare.com/pages/functions/bindings/#service-bindings) requires redeployment for a changed binding to take effect.

Without `SITE_API`, `/_site-data/*` retains its existing URL-fetch transport. A configured binding does not relax host/origin/method/path/secret checks, and a binding failure is an upstream error, not permission to retry through public HTTP. Removing the binding and redeploying restores the URL transport. The ops proxy, selector recomputation, and telemetry mutation transports are unchanged.

Both transports address the canonical `https://site-api.pharos.watch/api/...` URL, carry the same secret, and retain the shared 10-second deadline through body consumption, 24 MiB response cap, manual redirects and `pages-upstream-*` attribution. Forwarded `Age`, `Date` and CORS-exposed freshness/Safety Score fields retain the original assessment, budget and generation. No second cache, timestamp re-stamping, freshness reassessment or schema-admission change is introduced; unavailable and settled-stale evidence remains visible.

## Cloudflare Account Setup And Recovery

These steps are for fresh provisioning or recovery of account-bound configuration. Existing production releases use the standard [deployment process](./deployment-process.md); do not replay raw Wrangler upload/promotion commands from this runbook.

### 1. Confirm the standard Worker deployment

Run the normal main-branch release flow in [Deployment Process](./deployment-process.md). After a successful Worker deployment, confirm:

- `api.pharos.watch` continues to serve the current Worker
- `site-api.pharos.watch` remains attached to the same Worker script
- `ops-api.pharos.watch` is attached to the same Worker script

If `ops-api.pharos.watch` does not resolve on a fresh account or after accidental zone removal, restore the Worker custom-domain/DNS configuration in Cloudflare, then rerun the standard release and verification below.

### 2. Add the operator Pages custom domain

Current Pages project:

- `stablecoin-dashboard`

Add:

- `ops.pharos.watch`

Recommended target:

- the same Pages project as `pharos.watch` for now

Reason:

- lowest migration cost for this static-export repo
- the current split can branch behavior by hostname before any separate-project split is needed

### 3. Create the Access application for the operator UI

Create a Cloudflare Access self-hosted application for:

- `https://ops.pharos.watch/*`

Recommended policy baseline:

- allow only the operator identity group/list
- require MFA
- set a short session duration

### 4. Create the Access application for the operator API origin

Create a second Access self-hosted application for:

- `https://ops-api.pharos.watch/*`

This app protects the admin API host used by the Pages Functions proxy.

### 5. Create service tokens

Create at least one Access service token for:

- Pages Functions -> `ops-api.pharos.watch`
- explicit operator diagnostics or admin scripts, when needed

The Pages Functions proxy already uses the service token pair; create a separate
short-lived token only when operator tooling needs direct Access-protected origin
access.

### Service-token ownership and rotation

#### Pages -> `ops-api` service token

- owner: Cloudflare Pages project `stablecoin-dashboard` production secrets `OPS_API_SERVICE_TOKEN_ID` / `OPS_API_SERVICE_TOKEN_SECRET`
- rotation sequence:
  1. create a new Access service token for `https://ops-api.pharos.watch/*`
  2. update the Pages project production secrets with the new client id / secret
  3. deploy the Pages project so `/api/admin/*` starts using the new token
  4. validate same-origin `https://ops.pharos.watch/api/admin/status` through `npm run test:smoke-ops` or an equivalent authenticated smoke
  5. revoke the old token only after the new token-backed proxy path is confirmed working
- rollback:
  - restore the previous Pages secrets if the new token fails before the old token is revoked
  - if the old token was already revoked, mint another replacement token and repeat the sequence

#### Operator `smoke-ops` service token

- owner: the operator's secure credential store; export
  `OPS_SMOKE_CF_ACCESS_CLIENT_ID` / `OPS_SMOKE_CF_ACCESS_CLIENT_SECRET` only
  for the explicit diagnostic command
- diagnostic contract:
  - direct `ops-api.pharos.watch` smoke uses the raw service-token headers
  - same-origin `ops.pharos.watch/api/admin/*` smoke first tries the raw token path, then retries with any `CF_Authorization` cookie returned by the Access-protected UI host
  - transient `502`/`504` same-origin proxy responses are retried up to twice
  - interactive-only Access redirects or unavailable proxy-session cookies are reported as a skipped same-origin assertion rather than a deployment gate
- rotation sequence:
  1. create a new Access service token scoped for diagnostics against `ops.pharos.watch` / `ops-api.pharos.watch`
  2. update the operator credential store with the new client id / secret
  3. run `npm run test:smoke-ops` with the new credentials
  4. revoke the old token only after the diagnostic succeeds
- rollback:
  - restore the prior operator credentials if the new token fails and the old token still exists
  - otherwise create another diagnostic token before revoking anything else

### 6. Record the Access values

Capture and store:

- team domain
- UI application AUD
- API application AUD
- service-token client id
- service-token client secret

These are the values the current service-token flow and any later Access-aware enforcement work may need in runtime env.

### 7. Add API-host HTTP to HTTPS redirects

At the Cloudflare zone/rules layer for `pharos.watch`, add edge redirects so:

- `http://api.pharos.watch/...` -> `https://api.pharos.watch/...`
- `http://site-api.pharos.watch/...` -> `https://site-api.pharos.watch/...`

Contract:

- return `308`
- preserve host, path, and query
- upgrade only the scheme
- fire before Worker auth or application logic responds

Repo smoke coverage for this contract lives in `npm run test:smoke-transport`.

### 8. Rotate the site-data shared secret

When `SITE_API_SHARED_SECRET` changes, use a 24-hour overlap window:

1. Copy the retiring current value into `SITE_API_SHARED_SECRET_PREVIOUS`.
2. Deploy the new current value everywhere that emits `X-Pharos-Site-Proxy-Secret`.
3. Keep both values configured for 24 hours so the worker can accept either secret during the cutover.
4. Remove `SITE_API_SHARED_SECRET_PREVIOUS` after the overlap window ends.

Pages proxy code and smoke tooling continue emitting only the current secret throughout the rotation.

### 9. Maintain the WAF rate-limiting rule

The deployed account posture is owned by `scripts/ci/cloudflare-account-state-manifest.json`, not by the older policy proposals in feature runbooks. The zone's free plan has one rate-limiting slot. It is occupied by `api-rate-limit-ip`, deliberately **disabled**, with no rule-order constraints. It therefore provides no active edge throttling; keyed API limits, Telegram pre-auth bindings, webhook deduplication, and Mini App quotas are enforced in the Worker/application layer.

Read the exact disabled-rule expression, characteristics, threshold and action in [`cloudflare-account-state-manifest.json`](../scripts/ci/cloudflare-account-state-manifest.json). This manifest is the drift authority; do not maintain a second literal WAF configuration here.
Any enablement, exception, exact-path replacement, or plan upgrade is an account-state change: verify current plan capabilities, update the manifest and drift fixtures in the same review, then verify the rule ID and matches under Cloudflare Security Events. Do not describe a proposed rule in a feature policy file as deployed state.

---

### 10. Monitor Cloudflare account-state drift

`scripts/ci/cloudflare-account-state-manifest.json` is the committed, secret-free
expectation for the account-bound configuration that this repository does not
deploy: the active zone, Pages project and production binding names/types,
custom domains, Access applications, WAF rules, zone browser-cache settings, heavy-Worker retirement state and permanent social-preview R2 binding, lifecycle and lock rules.
It includes the expected shared D1 database ID, but no account/zone IDs or secret values.

The weekly **Weekly Validation** workflow's `compare-account-state` job runs
`npm run check:cloudflare-account-state` with two read-only repository secrets:
`CLOUDFLARE_ACCOUNT_STATE_DRIFT_API_TOKEN` for account resources and zone discovery,
and `CLOUDFLARE_ZONE_ANALYTICS_READ` for the two zone-setting GETs. The latter
must include **Zone → Zone Settings → Read** for `pharos.watch`; Analytics Read
alone is insufficient. The CLI loads the ignored root `.env.local` only at direct
runtime outside CI, without overriding exported variables. Imports never load it.
The script derives account/zone IDs from the zone lookup, performs only
Cloudflare API `GET` requests, and reports resource names, public binding types
and differing policy fields—never token values, account/zone IDs or Pages secrets.

Create a dedicated read-only API token for this check. It needs the minimum
read access for zone lookup, Pages project/domains, Access applications,
Worker domains/settings/subdomains/routes, Workflows, zone WAF/rulesets and
**Account → Workers R2 Storage → Read** for bucket lifecycle and lock rules. Do not reuse a deployment or
cache-purge token. If either GitHub secret is absent, the workflow fails before
making a network request and names the required secret. Unreadable, missing or
malformed cache-setting evidence fails rather than implying a healthy policy. Intentional account
changes must update the manifest and its fixture tests in the same review;
Terraform/OpenTofu import remains owner-gated and out of scope.

Production `SOCIAL_PREVIEWS` must identify `pharos-social-previews`, whose lifecycle must contain no enabled object-deletion rule under any prefix. The shared read-only guard in `scripts/lib/cloudflare-pages-r2.ts` rejects missing or mismatched bindings and unreadable or malformed lifecycle evidence. An absent or empty rules list, disabled deletion or abort-multipart-only rules are compatible. The trusted publisher performs the binding and lifecycle checks before S3 object operations. The weekly comparison also verifies the bucket's lock rules and fails if it cannot read them. [Social-preview prerequisites](./deployment-process.md#social-preview-storage-prerequisites) own operator setup, credential scope and activation ordering.

The manifest pins the operator-selected zone browser-cache settings, checked through the named
zone-settings endpoints.
The independent Production Canaries transport job also runs
`node scripts/ci/check-live-api-cache-policy.mjs` with `SITE_SESSION_SIGNING_KEY` to sign the automation session required under enforcement for same-origin probes. Its
bounded public GETs cover exempt direct API responses and same-origin
`/_site-data` with `Origin`/`Referer` and the automation session header and cookie when configured. It compares live `Cache-Control` with
`shared/lib/api-cache-profiles.ts`: browser `max-age` equals the profile value
(origin miss) or the greater of the profile value and manifest floor (edge hit); edge `s-maxage`, stale-while-revalidate and
`no-store` remain unchanged. Missing headers, failed/redirected/non-JSON
responses and directive drift fail with endpoint/profile evidence. This is
representative response evidence, not proof about every route or Cache Rule.
The accepted 60-second floor still lifts 10-second realtime/per-coin browser
profiles; do not lengthen producer budgets or relabel retained generations.
The JSON-only cache-policy canary does not cover PNG OG responses: before
accepting this policy, retain real uncached and cached `/api/og/v2/scorecard/:id`
headers (`Cache-Control`, `Age`, `CF-Cache-Status`, and `X-Pharos-Scorecard`),
including a near-expiry publication. A lifted
TTL is not compliant merely because origin tests pass; [OG image caching](./og-images.md)
owns the origin TTL bound, and correcting the external floor requires the
explicit policy change below.
A future **Respect Existing Headers** choice needs an explicit manifest/fixture
update (floor zero) and successful direct/proxied response checks.

---

## Recommended Cloudflare Values

### Hostnames

- public UI: `pharos.watch`
- operator UI: `ops.pharos.watch`
- public API: `api.pharos.watch`
- website data API: `site-api.pharos.watch`
- operator API: `ops-api.pharos.watch`

### Access posture

- `ops.pharos.watch`: human identities only
- `ops-api.pharos.watch`: human identities plus service-token access

### Session policy

- UI session duration is manifest-owned and set by the Zero Trust policy
- MFA should be enforced for all human operators
- owner: Cloudflare Zero Trust Access application policy for `https://ops.pharos.watch/*`
- `scripts/ci/cloudflare-account-state-manifest.json`, its fixtures, and the Zero Trust policy must change together when that duration changes
- repo code does not invalidate or shorten an active Cloudflare Access session; logout/session-duration changes must be made in the Zero Trust policy, not in the Pages or Worker codepaths

---

## Verification

### Worker route verification

After deploy:

```bash
curl -i https://ops-api.pharos.watch/api/health
```

Expected before Access is attached:

- a normal Worker response from the same script as `api.pharos.watch`

If the hostname does not resolve:

- finish the custom-domain / DNS side in Cloudflare for `ops-api.pharos.watch`
- then retry the verification check

Expected after Access is attached:

- an Access challenge/redirect when unauthenticated

### UI domain verification

After adding `ops.pharos.watch` to the Pages project:

```bash
curl -I https://ops.pharos.watch/
curl -I https://ops.pharos.watch/admin/
```

Expected before Access is attached:

- `/` returns `302` to `https://pharos.watch/`; `/admin/` returns the operator shell

Expected after Access is attached:

- an Access challenge/redirect when unauthenticated

### CORS verification

After Worker deploy:

```bash
curl -i https://api.pharos.watch/api/health \
  -H 'Origin: https://ops.pharos.watch'
```

Expected:

- `Access-Control-Allow-Origin: https://ops.pharos.watch`
- `Vary: Origin`

### Transport verification

After the zone-level redirect rule is configured:

```bash
npm run test:smoke-transport
```

Expected:

- `http://api.pharos.watch/...` returns `308` to the matching `https://api.pharos.watch/...`
- `http://site-api.pharos.watch/...` returns `308` to the matching `https://site-api.pharos.watch/...`
- no plaintext HTTP request reaches Worker auth or app handlers anymore

### Operator smoke verification

Run `npm run test:smoke-ops` alongside the checks above to verify the live operator boundary. These checks do not validate workspace layout or accessibility.

---

## Recovery

Treat the operator host split as permanent infrastructure. For a code or artifact regression, use the standard Worker or Pages rollback path in [Deployment Process](./deployment-process.md) and preserve the `ops.pharos.watch` / `ops-api.pharos.watch` host, CORS, and Access boundaries. For an account-configuration failure, restore the affected custom domain, Access application, policy, or service token using the provisioning and rotation steps above, then rerun the operator smoke checks.
