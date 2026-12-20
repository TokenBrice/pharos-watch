# Frontend

- Preserve static export. Read the matching [runtime and SEO](../docs/frontend-runtime-and-seo.md) section for chrome, loading or host changes. For any crawl impact, even in a leaf component, check [metadata ownership](../docs/frontend-runtime-and-seo.md#metadata-and-crawl-ownership).
- Align `src/lib/public-route-inventory.ts`, `src/app/sitemap.ts`, `src/app/robots.ts` and `public/_headers`. Generated route families flow from registries.
- Use shared hooks and `src/lib/api.ts` for API reads. Show display bounds explicitly, for example “Top N of M”.
- Start visual work with [design context](../docs/design-language.md#context). For tokens read [usage guidelines](../docs/design-tokens.md#usage-guidelines) and the relevant layer.
- Refresh docs metadata and sitemap dates with `npm run bootstrap:generated:history`. Use `npm run bootstrap:generated` for static coin and command palette projections. Consume these through `src/lib/stablecoin-static-data.ts` and `src/lib/command-palette-search-data.ts`.
