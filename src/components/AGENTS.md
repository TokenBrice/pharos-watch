# Reusable components

- Leave shadcn primitives in `src/components/ui/` untouched unless explicitly required. Utilities and tokens come from `src/app/globals.css` and `src/styles/tokens/`.
- Use `src/components/table/` for product tables. See [composition and exceptions](../../docs/design-language.md#tables-and-charts).
- For charts and data displays read [encoding](../../docs/data-visualization.md#encoding), [accessibility](../../docs/data-visualization.md#accessibility) and the affected interaction section.
- Test interaction, semantics and visualization changes beside the component or in `src/components/__tests__/`.
