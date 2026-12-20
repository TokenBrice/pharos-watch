# App Router

- Keep pages, layouts, route handlers, metadata and local UI with their route. Use the [docs index](../../docs/README.md) to find unmatched page specs.
- Default to Server Components. Add client boundaries only for browser state, effects or interaction. Check [chrome and loading](../../docs/frontend-runtime-and-seo.md#chrome-and-loading) when changing layouts.
- Colocate page tests. Shared sitemap and page robots contracts live in `src/app/__tests__/`. The crawl smoke suite is `scripts/__tests__/smoke-ui-runners.test.ts`.
- Prove rendering and export with `npm run build`. Run `npm run seo:check` for Pages or SEO and `npm run check:sensitive-page-copy` plus `npm run check:site-csp-sync` for sensitive or host-policy routes.
