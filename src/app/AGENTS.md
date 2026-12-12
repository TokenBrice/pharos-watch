# App Router Agent Notes

Applies to `src/app/` route entrypoints, layouts, metadata, and route-local UI.

## Read First

- Read the owning page spec returned by the router; use [the docs index](../../docs/README.md) only to locate an unmatched route.
- [Frontend runtime and SEO](../../docs/frontend-runtime-and-seo.md): [chrome/loading](../../docs/frontend-runtime-and-seo.md#chrome-and-loading), [runtime host/env](../../docs/frontend-runtime-and-seo.md#runtime-host-and-env-rules), [metadata/crawl](../../docs/frontend-runtime-and-seo.md#metadata-and-crawl-ownership)

## Invariants

- Preserve static export (`next.config.ts`); full render proof requires a build/export (`npm run build`), not typechecking alone.
- Keep server components by default; introduce a client boundary only for browser state, effects, or interaction.
- Keep public-route membership and crawl policy aligned across `src/lib/public-route-inventory.ts`, `src/app/sitemap.ts`, `src/app/robots.ts`, and `public/_headers`.
- Next.js 16 differs from prior versions: read the matched App Router guide in `node_modules/next/dist/docs/` before using framework APIs.

## Entrypoints & generation

- `src/app/` owns App Router pages, layouts, route handlers, metadata, and `src/app/globals.css`; route-specific behavior stays with its owning page spec.
- Generated route families flow from their registries into the public inventory and sitemap; do not maintain a second route roster.

## Tests

- Keep route-specific tests colocated under `src/app/`; shared sitemap and route contracts, including page-level robots metadata, live in `src/app/__tests__/`. `scripts/__tests__/smoke-ui-runners.test.ts` covers `robots.txt` crawl checks.

## Common checks

- Pages/SEO: `npm run seo:check`; full render/export: `npm run build`.
- Sensitive or host-policy routes: `npm run check:sensitive-page-copy` and `npm run check:site-csp-sync`.
