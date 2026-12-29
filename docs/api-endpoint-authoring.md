# API Endpoint Authoring

Use this checklist when adding or changing a Worker API endpoint. The route registry is centralized; do not hand-roll endpoint metadata. Read the affected `docs/api-reference.md` section; its `public-endpoints` block is generated, not hand-authored.

For `/api/` and `/api/reference/`, see [API pages](./api-page.md).

## Source Of Truth

| Concern | Source |
| --- | --- |
| Path builders and constrained dynamic templates/matchers | `shared/lib/api-endpoints/paths.ts` (`DYNAMIC_API_PATHS`) |
| Endpoint metadata, methods, auth/cache/site-data flags | `shared/lib/api-endpoints/definitions.ts` |
| Anonymous publication throttle membership by public/site lane | `ANONYMOUS_THROTTLE_LANES` in `shared/lib/api-endpoints/definitions.ts`; HTTP gates and artifact metadata use `isAnonymousThrottlePath()` |
| Query bounds | `shared/lib/api-endpoints/queries.ts`; history windows remain in `shared/lib/api-query-history.ts` |
| Dynamic path family policy and dependencies | `shared/lib/api-endpoints/dynamic.ts` |
| Method validation helpers | `shared/lib/api-endpoints/validation.ts` |
| Worker route registry | `worker/src/routes/registry.ts` |
| Public route bindings | `worker/src/routes/public-routes.ts` |
| Admin and ops route bindings | `worker/src/routes/admin-routes.ts` |
| Messaging route bindings | `worker/src/routes/messaging-routes.ts` |
| Dynamic route bindings | `worker/src/routes/dynamic-routes.ts` |
| Frontend API helpers | `src/hooks/api-hooks.ts`, `src/hooks/use-api-query.ts`, `src/lib/api.ts` |
| Frontend API query descriptors | `src/lib/api-query-descriptors.ts` is the single declaration table for public-frontend paths, query keys, polling/freshness policy, response mode, and cached lazy schema loaders; admin surfaces use the twin table `src/lib/admin-api-query-descriptors.ts`, which carries no `responseMode` and polls on the generic one-minute ops budget. `src/hooks/api-hooks.ts` derives plain-versus-meta execution from each descriptor's `responseMode`. |
| Public contract | `docs/api-reference.md` affected endpoint section |
| Public OpenAPI/Postman artifact metadata | `scripts/lib/public-api-artifact-catalog.ts` |
| Public response wire schemas | `scripts/lib/public-api-response-schemas.ts` composes body contracts with typed freshness from `shared/contracts/api-meta.ts` (`@pharos/contracts/api-meta`); map responses reserve `_meta` separately from asset values. Frontend schemas validate after metadata extraction in `src/lib/api.ts`. |

Use the shared definitions and dynamic descriptors for endpoint inventories, path builders for construction, and Worker bindings for dispatch. [Worker Infrastructure](./worker-infrastructure.md#http-request-handling) and `worker/src/handlers/http/` retain CORS, auth, maintenance and action-lifecycle semantics, not a second endpoint inventory.

Route dependencies hydrate only fields consumed by HTTP handlers; queued actions do not hydrate their scheduled executor's credentials. The digest trigger only persists intent, while scheduled digest builders retain generation and delivery credentials. Mint/burn freshness settings are not threaded through route contexts or status probes.

`RegimeBar`'s registered `useStabilityIndex()` validates rendered PSI fields with the small stability contract, keeping classic Zod out of the all-route graph while caching the full payload. The detail page retains its full lazy schema.

## Implementation Checklist

Read the affected endpoint's section in [API Reference](./api-reference.md#public-endpoints), not the full generated endpoint inventory. This checklist applies to every handler; [Auth And Lanes](#auth-and-lanes) selects its authentication authority. Origin/CSP changes additionally require [Security Governance](./security-governance.md#csp-posture) and [Operator Origin Access](./operator-origin-access.md#repo-side-changes).

1. Add/update schema-free path helpers in `shared/lib/api-endpoints/paths.ts`. For constrained dynamic routes, derive builders, definition templates and descriptor patterns from `DYNAMIC_API_PATHS`; retain canonical-ID admission in the Worker handler. Pass schema-owned wire versions explicitly; never import response contracts.
2. Add an endpoint definition in `shared/lib/api-endpoints/definitions.ts` with the correct base metadata: method set, `adminRequired`, `mutatingAdmin`, `cacheBypass`, probe metadata, dependency hints, and status-page action metadata. Factory defaults differ by surface: public `GET` routes are public-API protected and website-data allowed; public `POST` routes use `publicPostExempt` or `publicPostOptional` (MCP), both with website-data access denied and caching bypassed; admin routes are public-API exempt and website-data denied. Set `publicApiAccess` or `siteDataAccess` only when the endpoint deliberately overrides its factory default.
3. Bind the endpoint key to a handler in the appropriate `worker/src/routes/*-routes.ts` file, or add a dynamic route only when the path family cannot be represented as a static endpoint.
4. Keep handler code under `worker/src/api/` and return through shared response helpers (`jsonResponse`, `errorResponse`, cache helpers) so status codes, CORS, and freshness behavior remain consistent.
5. If the endpoint reads cache data, decide whether it should emit `_meta`, `X-Data-Age`, and `Warning` through `createCacheHandler()` or route-specific freshness injection.
6. If the public frontend consumes the endpoint, add one typed entry to `FRONTEND_API_QUERY_DESCRIPTORS` and retain a narrow public hook when call-site ergonomics require one. Admin/ops surfaces instead get one entry in `ADMIN_API_QUERY_DESCRIPTORS` (`src/lib/admin-api-query-descriptors.ts`), bound by a one-line `useRegisteredAdminQuery()` hook; that table has no `responseMode`, keeps schemas eager, and polls on the generic one-minute ops budget. Choose `responseMode` (`plain`, `meta`, or `static`) in the frontend descriptor; the hook/query-option wrappers derive transport behavior from it. Keep response schemas behind `createLazySchema()` except for deliberately small global-shell validators. For cron-backed data, default to `staleTime = producer interval` and `refetchInterval = 2x producer interval`; document intentional exceptions such as health/status probes or faster UI polling over slow snapshots.
   Admin polling adds the `ops-proxy` query-key scope, defaults to zero retries, and resolves path thunks inside each fetch so clock-derived windows remain current; explicit enabled/retry overrides win.
7. For public integration endpoints, author the endpoint narrative once in `PUBLIC_API_ARTIFACT_INPUTS` in `scripts/lib/public-api-artifact-catalog.ts`, using absolute public documentation URLs. This keyed metadata table must cover `PublicApiEndpointKey`, derived from every non-admin GET definition except site-only transports. Its insertion order preserves OpenAPI order; `referenceOrder` selects reference order. The reference generator retains supplemental-route notes and source-backed examples. Regenerate OpenAPI, Postman and the `public-endpoints` block; never edit generated output by hand. Edit only applicable hand-authored contract sections in `docs/api-reference.md`. Internal site-only transports belong in `docs/worker-infrastructure.md`; admin contracts belong in `docs/api-reference-admin.md`.
8. For integration-facing public `GET` routes, give the artifact catalogue entry a canonical `responseSchema` from `scripts/lib/public-api-response-schemas.ts`; new entries without one fail closed. Read numeric query bounds from the shared query contracts in both handlers and artifacts, preserving the endpoint's parser and error semantics. Anonymous publication throttling is selected by endpoint policy for each HTTP lane; the artifact builder derives the public 429 declaration from that policy.
9. Add or update handler tests in `worker/src/api/__tests__/`. Include critical suites in `npm run test:critical-contracts` only when they belong on the critical path. Set `strictContract: true` in `shared/lib/api-endpoints/definitions.ts` for frontend-critical routes: `worker/src/api/__tests__/router-contract.test.ts` checks every strict path with `getRouteMatch()` without executing handlers. Its registry/method sweep uses sentinel public handlers and unauthenticated admin requests; dedicated tests must prove payload shape, authenticated behavior, freshness and handler failures.
   Public smoke paths/assertions derive from strict metadata excluding `publicApiAccess: "site-only"`; router-contract coverage still includes those routes.
   Browser public probes intersect the registered public probe cohort with site-data admission. Keyed-only routes such as full DEX liquidity history remain in server self-checks and keyed post-deploy sweeps; an operator's Access session does not authorize the public API-key lane.

## Auth And Lanes

Use the [surface split](./api-reference.md#surface-split) and [public API auth](./api-reference.md#public-api-auth) contracts for external versus website reads; do not expose an internal transport by copying a public default.

- Internal site-only GET transports set `publicApiAccess: "site-only"`. Browser-facing transports retain `siteDataAccess: "allowed"`, while build-only `/api/stablecoin-detail-snapshot-inputs` sets `siteDataAccess: "denied"`. The public host returns `404` even with an API key. Use the existing credentialed site/preview gates, omit public/admin/manual probe metadata, and do not enroll these routes in public OpenAPI/Postman artifacts. See [Compact website transports](./worker-infrastructure.md#compact-website-transports).

Admin route authentication follows [Admin Auth And Idempotency](./api-reference-admin.md#admin-auth-and-idempotency).

The registry requires a binding for every static endpoint. Admin bindings check the verified Access verdict, `Sec-Fetch-Site` and the mutation header `X-Pharos-Admin: 1` before loading a handler. The router owns uncaught errors and applies `no-store` to admin responses on every method. Use the registered route in tests of those policies.

For `mutatingAdmin` endpoints the endpoint key names the idempotency action. `worker/src/routes/admin-idempotency.ts` owns POST-only overrides for mixed paths, dynamic actions and replay redaction. The dependency extractors in `worker/src/routes/dependency-hydrators.ts` determine the context field types.

## Validation Commands

Run the focused checks for route metadata changes:

```bash
npm run check:doc-sync
npm run check:verified-doc-links
npm run check:generated-artifacts
npm run test:critical-contracts
```

For worker behavior changes, also run:

```bash
npm run typecheck:worker
```

Before pushing endpoint changes, run focused authoring checks; [Pre-push readiness](./testing.md#pre-push-readiness) owns local feedback versus hosted readiness.
