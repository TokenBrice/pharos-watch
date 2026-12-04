# Design Token System

Pharos uses a 3-layer design token architecture that separates raw values from meaning from usage.

## Architecture

```
┌───────────────────────────────────────────────────────┐
│  Component Tokens  (card, table, chart, code surface) │  ← Components reference these
├───────────────────────────────────────────────────────┤
│  Semantic Tokens   (surfaces, text, severity)         │  ← Purpose-driven aliases
├───────────────────────────────────────────────────────┤
│  Primitives        (color scales, spacing, type)      │  ← Raw, theme-agnostic values
└───────────────────────────────────────────────────────┘
```

### Layer 1: Primitives (`src/styles/tokens/primitives.css`)

Raw values with no semantic meaning. Do not reference directly in components unless a documented local visualization intentionally needs a primitive ramp before a semantic token exists.

- **Values:** `primitives.css` owns the color-ramp stops that semantic tokens consume, the frost-blue brand accent, and the type-scale and eyebrow-tracking primitives. It defines only stops with a consumer: add one alongside the semantic token that needs it. Read that file for exact stops and names rather than extending a copied catalog. See [Type scale](#type-scale) for selection.
- **Radius** — Tailwind's named `rounded-*` steps; there is no radius primitive. Usage rule: chips, pills, avatars and dots `rounded-full`; buttons, inputs, selects and other controls `rounded-md`; top-level cards, panels, shells and dialogs `rounded-xl`; surfaces nested inside a card or panel (callouts, inner tiles, notices, stat boxes) `rounded-lg`, one step below their parent; inline tags, badges, `kbd` and inline code `rounded-sm`; table, image and chart wrappers inherit their container. Use the named steps only: ESLint `pharos/no-arbitrary-radius` bans `rounded-[…]` and the bare `rounded` (write `rounded-sm`) in `src/components/`, `src/app/` and `src/lib/`, with the type-scale rule's editorial carve-outs and the shadcn `src/components/ui/` primitives exempt. Nested tiles use `.pharos-inset`.

Naming: `--p-{category}-{value}` (e.g., `--p-blue-500`, `--p-text-xs`)

### Layer 2: Semantic Tokens (`src/styles/tokens/semantic.css`)

Purpose-driven aliases that map primitives to meaning. These switch between light and dark mode.

Choose semantic roles by meaning: surfaces/text/borders for hierarchy; [UI state utilities](#ui-state-utilities) for operational status; the `--severity-*` peg-deviation scale for CSS consumers. PSI, DEWS and score bands have no CSS colour tokens: their colours come from `shared/lib/classification.ts`. `semantic.css` also owns brand, mechanism accents, interactive states, chart series and stages, motion and elevation. Read its definitions for exact families and theme values.

#### Contrast and interaction baseline

- Metadata and helper text must remain readable on pale surfaces. Use semantic text roles, not unscoped light palette stops; dark-only surfaces are explicit exceptions.
- Keyboard focus uses full-opacity `focus-visible:ring-ring` in `.pharos-focus-ring`, source-list links, prose links and the Digest archive controls. The design-invariant suite checks every ring in that scope, resolves the actual `--ring` and surface aliases in both themes and requires at least 3:1 against base (`--background`), card (`--card`) and raised (`--surface-raised`) surfaces.
- The high and single-source confidence labels require at least 4.5:1 against base and card surfaces in both themes. Their shared classification entries use emerald-700 and amber-700 in light mode and retain the 400 stops in dark mode; tests read the Pharos palette overrides rather than stock Tailwind values. Source calculations do not replace rendered focus/clipping and tinted/hover-background checks.
- Navigable tables retain native row semantics; link/button roles belong on controls inside cells, not `tr`, `TableRow` or `InteractiveTableRow`. The design-invariant scan checks these row elements throughout `src/**/*.tsx` for role overrides, static tab stops and key handlers, with a narrow exception for the directory's active virtual-cursor tabindex. Cursor props supplied by `useRowCursor().getRowProps` retain the same roving pattern. After rows shrink, keyboard navigation continues from the bounded visible cursor.
- DEWS radar guides use theme-tuned `--dews-radar-*` tokens; dark mode must not make spokes disappear.
- Surface and border ladder: light mode pairs cool-stone `--surface-base` (`oklch(0.968 0.002 260)`) with flat `#fff` cards (`--surface-overlay`), `--border-default` (`oklch(0.895 0.004 260)`) card/chrome borders, and `--border-subtle` (`oklch(0.935 0.003 260)`) internal dividers/row rules with zero resting card shadows. Dark mode lifts `--muted`, `--accent` and `--secondary` to `oklch(0.255 0.004 260)` above `L=0.20` cards (`--surface-raised` stays authoritative in `semantic.css`). Shimmer placeholders use theme-paired `--skeleton-base` / `--skeleton-highlight` (`light-dark()`).
- Dense controls use `--control-pill-*`. `.pharos-control-pill-active` / `.pharos-control-pill[aria-pressed="true"]`, active `.pharos-segmented-item` (`[aria-pressed="true"]`, `[aria-selected="true"]`, `[aria-current="page"]`), and `.pharos-pill-tab-active` share elevated-neutral active fill, primary text and a hairline ring; never solid ink or a local `.dark` hex override. `.pharos-toggle-pill` is retired. Navigation's frost-lit rail is separate.
- Secondary mode/view/window switches use `.pharos-segmented` with `.pharos-segmented-item`, selection exposed through `aria-pressed` / `aria-selected` / `aria-current="page"`; `ControlPillToggle` supports `variant="segmented"`.
- Sticky chrome anchors to `--sticky-header-bottom` (`calc(env(safe-area-inset-top) + 3px + 3.5rem)`) for interior sub-bars and page-level sticky table headers, alongside `--table-header-top` for legacy sticky scroll padding. `--mobile-utility-safe-offset` applies through `max-width: 1023px` (matching the `<lg` bottom navigation bar).
- Fixed/portalled surfaces choose named `@theme` layers in `globals.css`: chrome → chrome dock → chrome header → progress → regime → modal → toast/skip. Do not invent numeric `z-[…]`; menus, popovers and tooltips share the modal layer. Both site headers (mobile `Header`, desktop `TopNav`) sit on `z-chrome-header` at rest (with `TopNav` elevating to `z-modal` while a section menu or Appearance disclosure is open so `RegimeBar` on `z-regime` never overlaps it), so page-level sticky bars on `z-chrome` (section tabs, scrollspy rails) pin below them and never cover an open nav panel. Fixed or sticky rules in CSS modules use the same layers through `var(--z-index-*)` (the `@theme static` block always emits them); numeric `z-index` there stays local: `0`–`10`, or higher only inside a container that sets `isolation: isolate`.
- Inner chart canvases use `--chart-stage-*`, distinct from the outer card shell.

#### UI state utilities

UI/operational status (jobs, stale/degraded pills, notices, validation and toasts) uses the `semantic.css` vocabulary, exposed as Tailwind utilities. Theme colors resolve through `light-dark()`.

| Tone | Hue | Typical use |
| --- | --- | --- |
| `positive` | emerald | succeeded, healthy, verified |
| `warn` | amber | stale, degraded, needs review, caution banners |
| `danger` | red | failed, error, unavailable |
| `info` | sky | running, pending, provisional, informational |

| Utility | Select for |
| --- | --- |
| `text-state-{tone}` | Standard status text |
| `text-state-{tone}-bright` | Text on a tint |
| `text-state-{tone}-strong` | Callout body copy |
| `text-state-{tone}-ink` | Callout headings |
| `bg-state-{tone}-subtle` / `border-state-{tone}` | Tinted state surface / border |
| `{bg,border,text,fill,stroke,ring,…}-state-{tone}-solid[/N]` | Solid state hue with optional opacity |

- The `-solid` colour is a theme colour (`--color-state-{tone}-solid`), so it takes any utility and opacity modifier; the other roles are fixed utilities without modifiers.
- Neutral state keeps the existing neutral tokens (`text-muted-foreground`, `bg-muted/30`, `border-border/60`). Grey score bars and their track use `bg-meter-neutral`, `bg-meter-track` and `border-meter-track-border`; help glyphs and in-card links that carry the brand accent as text use `text-brand-accent-text` (sky-700 on light, frost blue on dark). `SEVERITY_TONE_CLASS` in `src/lib/severity-tone.ts` composes these utilities for pill/banner/text/bar slots under the keys `ok`, `caution` (amber), `danger` (red), `neutral`, `info`, `sky` and `rose`; it never uses the words "watch" or "alert", which name DEWS bands (yellow and amber). Query-error notices (`NOTICE_TONE_COLORS`) and data-health banners (`DATA_HEALTH_COLORS`) use the same `state-warn` / `state-danger` utilities.
- State utilities are not for classification scales. A colour chosen by a data band, grade, tier or category (peg-deviation severity, score tiers, PSI/DEWS bands, chain health, coverage/feature palettes, mechanism or event categories) belongs to `shared/lib/classification.ts` or the documented engine that owns it (`src/lib/severity-colors.ts`).
- `light-dark()` resolves against `color-scheme`: `:root` sets `light` and `.dark` sets `dark` (next-themes also sets it inline on `<html>`). A subtree with its own `color-scheme` (the Telegram mini-app follows the Telegram theme) resolves these tokens against that scheme, not the `.dark` class.
- ESLint `pharos/no-raw-palette-colour` bans raw palette colour classes (`text-amber-700`, `bg-red-500/10`, `border-l-sky-500/70` …) in `src/components/`, `src/app/` and `src/lib/`, except the editorial carve-outs (cemetery, digest, timeline/tape, blog, depeg event briefings, AI summaries, error/404 pages, the Daily Digest card), the Telegram mini-app (own `color-scheme`). Classification scales (grades, bands, deviation ramps, chain health, feature identity, provenance, score tiers…) live as static class maps in `shared/lib/classification/`, which the rule does not lint; import them rather than re-spelling hues. Nothing is grandfathered: there is no bulk-suppression ledger, so every new raw hue fails `npm run lint`.

#### Hex Companion Variables

DOM SVG and Recharts paths rendered by the browser can use CSS variables. Literal values remain necessary for JS/runtime or external-renderer paths that cannot resolve the CSS cascade; those read the runtime maps under [JS Token Maps](#js-token-maps). No `-hex` companion token is currently defined: add one to `semantic.css` only when a CSS consumer and a non-CSS consumer both need the same colour, and pair it with a CSS reader in the same change.

Primary chart series colors in `src/lib/chart-colors.ts` (`CHART_BLUE`, `CHART_GREEN`, `CHART_AMBER`, `CHART_CYAN`, `CHART_SLATE`, `USDT_GREEN`, `USDC_BLUE`) resolve through theme-paired `light-dark()` tokens (`--chart-series-blue`, `--chart-series-green`, `--chart-series-amber`, `--chart-series-cyan`, `--chart-series-slate` in `semantic.css`) so series maintain at least 3:1 contrast on both light `#fff` cards and dark `L=0.20` cards. Remaining literal hex slots in `chart-colors.ts` serve multi-series categorical palettes, while `THREAT_BAND_HEX` re-exports the shared classification palette. `severity-colors.ts` emits Tailwind classes; severity colours are consumed through the `--severity-*` CSS variables (no `-hex` companion is read). Runtime exports do not each have a CSS companion.

### Layer 3: Component Tokens (in `semantic.css`)

Add component tokens only when a component's purpose cannot be expressed by an existing semantic role. `semantic.css` owns card fill/border/elevation, table headers/rows/sticky-column treatment and the code-surface family. Code surfaces deliberately remain dark in both themes; they are not ordinary cards.

## Type scale

The `--p-text-*` primitives are the single source for Tailwind's `text-*` sizes: a `@theme` block in `globals.css` maps each one, so `text-xs` and `var(--p-text-xs)` cannot drift.

| Utility | Size | Line height | Use |
| --- | --- | --- | --- |
| `text-3xs` | 10px | 14px | Dense chart, legend and axis annotations; the smallest badges and table meta |
| `text-2xs` | 11px | 16px | Compact chips, table meta, uppercase eyebrows |
| `text-xs` | 12px | 16px | Labels (`.pharos-label`), captions, `.pharos-meta` |
| `text-sm` | 14px | 20px | Body and UI text |
| `text-base` … `text-5xl` | 16–48px | Tailwind defaults | Titles and display (`.pharos-section-title`, `.pharos-page-title`) |

- Arbitrary pixel sizes (`text-[11px]`, `sm:text-[10.5px]`) are banned in `src/components/`, `src/app/` and `src/lib/` by the ESLint rule `pharos/no-arbitrary-text-px`. Nothing is grandfathered. A new violation fails `npm run lint`; never reintroduce an `eslint-suppressions.json` ledger or run `--suppress-rule` to absorb new violations.
- Map `text-[10px]` → `text-3xs`, `text-[11px]` → `text-2xs`, `text-[12px]` → `text-xs`, `text-[13px]` / `text-[15px]` → the nearest step (`text-xs`/`text-sm`, `text-sm`/`text-base`) unless a tight cell layout needs a reviewed exception. `text-[clamp(...)]` and rem display sizes on editorial/hero titles stay legal.
- One positive tracking step exists: `tracking-eyebrow` (`--p-tracking-eyebrow`, 0.08em), for uppercase eyebrows only. Sentence-case labels use normal tracking; titles use `tracking-tight`.

### Label and figure utilities

| Utility | Face | Treatment | Use |
| --- | --- | --- | --- |
| `.pharos-label` | sans | 12px, 600, sentence case, muted, normal tracking | Section labels, card kickers, stat/field labels (`dt`), group headings |
| `.pharos-kicker` | — | Legacy name of `.pharos-label` (same rule) | Rename to `.pharos-label` when touched |
| `.pharos-eyebrow` | sans | 11px, 600, UPPERCASE, `tracking-eyebrow`, muted | At most one short route/hero eyebrow above a title |
| `.pharos-numeric` | JetBrains Mono | `tabular-nums slashed-zero` | Figures, tickers, addresses, codes, timestamps |

Labels never use mono; mono never carries a label or prose. Write label strings in sentence case in source ("Top contributors", not "TOP CONTRIBUTORS" or "Top Contributors"); acronyms and tickers keep their capitals.

`.pharos-page-title`, `.pharos-display` and `.pharos-section-title` set `text-wrap: balance`; `.pharos-lead`, `.pharos-page-lead` (18–20px editorial subtitle) and `.pharos-page-deck` (16px deck under every `FeaturePageShell` H1) set `text-wrap: pretty`.

## Bridge Layer (`src/app/globals.css`)

`globals.css` bridges shadcn variables to semantic roles (`--background` → `--surface-base`, `--foreground` → `--text-primary`, `--card` → `--surface-overlay`). Use those bridge variables in existing components; do not edit `src/components/ui/` primitives to bypass them. Shared shell polish and layout coordination such as `--mobile-utility-safe-offset` live here too, not in route-local token copies.

## Utilities

Authored shell utilities live in `src/app/globals.css` under `@layer components`. They are not tokens (they consume tokens through `@apply` + `var(...)`), but they are referenced often enough from product code to be worth indexing here:

- `pharos-control-pill` — canonical multi-select filter/action chip shell (`src/app/globals.css`). Use for filter chips, binary toggles, lens pills, and dense secondary action surfaces. See [`design-language.md`](design-language.md#control-pills) for the visual contract.
- `pharos-segmented` / `pharos-segmented-item` — canonical mutually exclusive mode, time-range, and section-tab switch track (`src/app/globals.css`).
- `pharos-hero-kpi` — canonical rail-page hero KPI figure utility (`tabular-nums slashed-zero` display metric in neutral ink, replacing copied `HERO_KPI_VALUE_CLASS` strings).

Label and figure utilities are indexed under [Type scale](#label-and-figure-utilities). Other shared utilities (`pharos-card-shell`, `pharos-focus-ring`, `pharos-interactive-card`, `pharos-chart-stage`, `pharos-table-shell`, etc.) are catalogued in [`design-language.md`](design-language.md#shared-utility-classes).

## JS Token Maps

Use `src/lib/chart-colors.ts` for runtime chart colors and heights, and `src/lib/chart-theme.ts` for axis, grid and tooltip-surface values, `src/lib/severity-colors.ts` for severity/score Tailwind class helpers, and `shared/lib/classification.ts` for published bands and category descriptors. These source exports are the inventory.

Runtime-only palettes need not acquire a CSS twin without a CSS consumer.

## Usage Guidelines

### Do

- Reference semantic tokens in CSS/Tailwind: `var(--surface-base)`, `var(--text-secondary)`
- Import `chart-colors.ts` or shared classification palettes for Recharts colors; `severity-colors.ts` supplies Tailwind classes.
- Use the bridge vars (`--background`, `--card`, etc.) in existing code — no rush to migrate
- Add new component tokens to `semantic.css` when needed
- Reuse the live navigation, base shimmer, chip-entry and standard toast utilities in `globals.css` and their owning components; do not add unused alternate motion or shell recipes.

### Don't

- Reference primitives (`--p-blue-500`) directly in components, except when a documented local visualization intentionally needs a primitive ramp before a semantic token exists
- Hardcode hex values in chart components — use the runtime maps (`PEG_BAND_HEX` belongs to `shared/lib/classification.ts`). The market-cap delta colors in `src/components/chart-primitives/mcap-chart.tsx` are an intentional local exception.
- Edit shadcn/ui primitives in `src/components/ui/` to use tokens
- Define one-off color variables in individual component files. Exception: isometric scenes keep a local atmospheric layer in `src/components/scene/scene-tokens.module.css` (sea, earth, rock, the lighthouse, hairlines, light and dark), plus each scene's art direction. These tokens encode materials, never data ([Data Visualization: Scene Kit](./data-visualization.md#scene-kit)).

### Adding a New Token

1. If it's a raw color/spacing value → add to `primitives.css`
2. If it maps a primitive to a purpose → add to `semantic.css` `:root`, using `light-dark(light, dark)` for a colour that differs by theme (a `.dark` override only for non-colour values such as shadows, gradients or opacities)
3. If a non-CSS chart/runtime consumer needs it → add a `-hex` companion in `semantic.css` AND update the JS token map
4. If it's scoped to one component type → add as a component token in `semantic.css`
