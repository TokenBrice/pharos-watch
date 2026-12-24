---
name: Pharos
description: Stablecoin intelligence as a calm, dense instrument — a lighthouse that watches every peg.
tokens:
  primitives:
    ":root":
      "--p-neutral-50": "oklch(0.985 0 0)"
      "--p-neutral-200": "oklch(0.922 0 0)"
      "--p-neutral-300": "oklch(0.870 0 0)"
      "--p-neutral-400": "oklch(0.708 0 0)"
      "--p-neutral-500": "oklch(0.556 0 0)"
      "--p-neutral-950": "oklch(0.145 0 0)"
      "--p-neutral-975": "oklch(0.085 0.015 260)"
      "--p-blue-400": "oklch(0.640 0.172 248)"
      "--p-blue-500": "oklch(0.588 0.220 264)"
      "--p-green-500": "oklch(0.620 0.153 155)"
      "--p-amber-300": "oklch(0.828 0.170 84)"
      "--p-amber-500": "oklch(0.720 0.148 84)"
      "--p-amber-700": "oklch(0.540 0.110 84)"
      "--p-orange-500": "oklch(0.700 0.180 50)"
      "--p-red-400": "oklch(0.704 0.187 22)"
      "--p-red-500": "oklch(0.640 0.220 27)"
      "--p-red-600": "oklch(0.577 0.235 27)"
      "--p-frost-blue": "#4bc4de"
      "--p-text-3xs": "0.625rem"
      "--p-text-2xs": "0.6875rem"
      "--p-text-xs": "0.75rem"
      "--p-text-sm": "0.875rem"
      "--p-text-base": "1rem"
      "--p-text-lg": "1.125rem"
      "--p-text-xl": "1.25rem"
      "--p-text-2xl": "1.5rem"
      "--p-text-3xl": "1.875rem"
      "--p-text-4xl": "2.25rem"
      "--p-text-5xl": "3rem"
      "--p-tracking-eyebrow": "0.08em"
  semantic:
    ":root":
      "--surface-base": "oklch(0.968 0.002 260)"
      "--surface-raised": "oklch(0.97 0.002 260)"
      "--surface-overlay": "oklch(1 0 0)"
      "--text-primary": "var(--p-neutral-950)"
      "--text-secondary": "oklch(0.4 0.009 260)"
      "--text-tertiary": "oklch(0.52 0.007 260)"
      "--border-default": "oklch(0.895 0.004 260)"
      "--border-subtle": "oklch(0.935 0.003 260)"
      "--border-strong": "oklch(0.835 0.005 260)"
      "--skeleton-base": "light-dark(oklch(0.925 0.003 260), oklch(0.255 0.004 260))"
      "--skeleton-highlight": "light-dark(oklch(0.965 0.002 260), oklch(0.315 0.005 260))"
      "--brand-accent": "var(--p-frost-blue)"
      "--section-rule": "oklch(0.82 0.012 255 / 0.4)"
      "--severity-healthy": "var(--p-green-500)"
      "--severity-mild": "light-dark(var(--p-amber-700), var(--p-amber-300))"
      "--severity-moderate": "var(--p-orange-500)"
      "--severity-severe": "light-dark(var(--p-red-600), var(--p-red-400))"
      "--state-positive-text": "light-dark(var(--color-emerald-700), var(--color-emerald-400))"
      "--state-positive-text-bright": "light-dark(var(--color-emerald-700), var(--color-emerald-300))"
      "--state-positive-text-strong": "light-dark(var(--color-emerald-800), var(--color-emerald-200))"
      "--state-positive-text-ink": "light-dark(var(--color-emerald-950), var(--color-emerald-100))"
      "--state-positive-solid": "var(--color-emerald-500)"
      "--state-positive-subtle": "color-mix(in oklab, var(--state-positive-solid) 10%, transparent)"
      "--state-positive-border": "color-mix(in oklab, var(--state-positive-solid) 30%, transparent)"
      "--state-warn-text": "light-dark(var(--color-amber-700), var(--color-amber-400))"
      "--state-warn-text-bright": "light-dark(var(--color-amber-700), var(--color-amber-300))"
      "--state-warn-text-strong": "light-dark(var(--color-amber-800), var(--color-amber-200))"
      "--state-warn-text-ink": "light-dark(var(--color-amber-950), var(--color-amber-100))"
      "--state-warn-solid": "var(--color-amber-500)"
      "--state-warn-subtle": "color-mix(in oklab, var(--state-warn-solid) 10%, transparent)"
      "--state-warn-border": "color-mix(in oklab, var(--state-warn-solid) 30%, transparent)"
      "--state-danger-text": "light-dark(var(--color-red-700), var(--color-red-400))"
      "--state-danger-text-bright": "light-dark(var(--color-red-700), var(--color-red-300))"
      "--state-danger-text-strong": "light-dark(var(--color-red-800), var(--color-red-200))"
      "--state-danger-text-ink": "light-dark(var(--color-red-950), var(--color-red-100))"
      "--state-danger-solid": "var(--color-red-500)"
      "--state-danger-subtle": "color-mix(in oklab, var(--state-danger-solid) 10%, transparent)"
      "--state-danger-border": "color-mix(in oklab, var(--state-danger-solid) 30%, transparent)"
      "--state-info-text": "light-dark(var(--color-sky-700), var(--color-sky-400))"
      "--state-info-text-bright": "light-dark(var(--color-sky-700), var(--color-sky-300))"
      "--state-info-text-strong": "light-dark(var(--color-sky-800), var(--color-sky-200))"
      "--state-info-text-ink": "light-dark(var(--color-sky-950), var(--color-sky-100))"
      "--state-info-solid": "var(--color-sky-500)"
      "--state-info-subtle": "color-mix(in oklab, var(--state-info-solid) 10%, transparent)"
      "--state-info-border": "color-mix(in oklab, var(--state-info-solid) 30%, transparent)"
      "--meter-neutral-fill": "light-dark(var(--p-neutral-500), #858585)"
      "--meter-track-bg": "light-dark(var(--p-neutral-200), #1f1f21)"
      "--meter-track-border": "light-dark(var(--p-neutral-300), #2a2a2d)"
      "--brand-accent-text": "light-dark(var(--color-sky-700), var(--brand-accent))"
      "--psi-band-opacity": "0.1"
      "--dews-radar-spoke": "oklch(0.54 0.01 260 / 0.22)"
      "--dews-radar-calm-boundary": "oklch(0.5 0.01 260 / 0.28)"
      "--dews-radar-band-ring-opacity": "0.42"
      "--dews-radar-outer-ring-opacity": "0.48"
      "--dews-radar-calm-dot-bloom": "oklch(0.34 0.01 260 / 0.12)"
      "--dews-radar-calm-dot-core": "oklch(0.3 0.01 260 / 0.36)"
      "--mechanism-fiat-cash": "oklch(0.67 0.17 252)"
      "--mechanism-tbill": "oklch(0.65 0.21 295)"
      "--mechanism-cdp": "oklch(0.75 0.13 212)"
      "--mechanism-synthetic-delta-neutral": "oklch(0.68 0.122 182)"
      "--mechanism-algorithmic": "oklch(0.7 0.18 15)"
      "--mechanism-rwa-credit-fund": "oklch(0.7 0.15 50)"
      "--mechanism-commodity-claim": "oklch(0.72 0.13 88)"
      "--mechanism-ucits-trs-fund": "oklch(0.64 0.16 332)"
      "--mechanism-shared-reserve": "oklch(0.65 0.15 145)"
      "--mechanism-protocol-position": "oklch(0.64 0.16 274)"
      "--interactive-hover": "oklch(0.95 0.005 260)"
      "--interactive-active": "oklch(0.91 0.005 260)"
      "--control-pill-bg": "oklch(1 0 0 / 0.78)"
      "--control-pill-border": "oklch(0.87 0.01 255 / 0.78)"
      "--control-pill-active-bg": "var(--interactive-active)"
      "--control-pill-active-text": "var(--text-primary)"
      "--control-pill-active-ring": "oklch(0.19 0.01 255 / 0.3)"
      "--chart-grid-opacity": "0.12"
      "--chart-series-blue": "light-dark(#0284c7, #4bc4de)"
      "--chart-series-green": "light-dark(#059669, #3bcc87)"
      "--chart-series-amber": "light-dark(#b45309, #f59e0b)"
      "--chart-series-cyan": "light-dark(#0e7490, #22d3ee)"
      "--chart-series-slate": "light-dark(#475569, #94a3b8)"
      "--chart-primary": "var(--chart-series-blue)"
      "--chart-negative": "light-dark(var(--p-red-500), var(--p-red-400))"
      "--chart-stage-bg": "oklch(0.995 0.003 260 / 0.78)"
      "--chart-stage-border": "oklch(0.9 0.008 255 / 0.82)"
      "--chart-stage-shadow": "inset 0 1px 0 oklch(1 0 0 / 0.78)"
      "--elevation-rest": "0 1px 2px oklch(0 0 0 / 6%), 0 8px 20px oklch(0 0 0 / 4%)"
      "--elevation-raised": "0 2px 6px oklch(0 0 0 / 7%), 0 14px 32px oklch(0 0 0 / 8%)"
      "--card-bg": "var(--surface-overlay)"
      "--card-border": "var(--border-default)"
      "--card-shadow": "none"
      "--card-shadow-hover": "var(--elevation-rest)"
      "--card-shell-bg": "none"
      "--card-shell-highlight": "none"
      "--panel-header-bg": "oklch(0.985 0.004 255 / 0.7)"
      "--table-header-bg": "var(--surface-raised)"
      "--table-row-hover": "var(--interactive-hover)"
      "--table-row-stripe": "oklch(0.97 0.003 260 / 60%)"
      "--table-border": "var(--border-subtle)"
      "--table-header-shadow": "inset 0 -1px 0 oklch(0.85 0.008 255 / 0.78)"
      "--table-sticky-column-bg": "oklch(0.995 0.003 260 / 0.95)"
      "--table-sticky-column-shadow": "10px 0 20px oklch(0 0 0 / 0.05)"
      "--code-surface-bg": "oklch(0.19 0.01 255)"
      "--code-surface-fg": "oklch(0.97 0 0)"
      "--code-surface-muted": "oklch(0.72 0.005 260)"
      "--code-surface-border": "oklch(1 0 0 / 10%)"
      "--motion-duration-fast": "160ms"
      "--motion-duration-base": "220ms"
      "--motion-ease-standard": "cubic-bezier(0.22, 1, 0.36, 1)"
      "--motion-duration-slow": "600ms"
      "--motion-duration-entrance": "400ms"
      "--motion-ease-spring": "cubic-bezier(0.34, 1.56, 0.64, 1)"
      "--motion-ease-decelerate": "cubic-bezier(0, 0, 0.2, 1)"
      "--theme-transition-duration": "200ms"
    ".dark":
      "--surface-base": "oklch(0.16 0.004 260)"
      "--surface-raised": "oklch(0.215 0.003 260)"
      "--surface-overlay": "oklch(0.2 0.003 260)"
      "--text-primary": "var(--p-neutral-50)"
      "--text-secondary": "oklch(0.76 0.006 260)"
      "--text-tertiary": "var(--p-neutral-400)"
      "--border-default": "oklch(1 0 0 / 12%)"
      "--border-subtle": "oklch(1 0 0 / 8%)"
      "--border-strong": "oklch(1 0 0 / 18%)"
      "--mechanism-fiat-cash": "oklch(0.74 0.138 252)"
      "--mechanism-tbill": "oklch(0.74 0.150 295)"
      "--mechanism-cdp": "oklch(0.8 0.12 212)"
      "--mechanism-synthetic-delta-neutral": "oklch(0.76 0.12 182)"
      "--mechanism-algorithmic": "oklch(0.76 0.144 15)"
      "--mechanism-rwa-credit-fund": "oklch(0.78 0.14 50)"
      "--mechanism-commodity-claim": "oklch(0.8 0.12 88)"
      "--mechanism-ucits-trs-fund": "oklch(0.75 0.14 332)"
      "--mechanism-shared-reserve": "oklch(0.76 0.13 145)"
      "--mechanism-protocol-position": "oklch(0.75 0.14 274)"
      "--section-rule": "oklch(1 0 0 / 0.14)"
      "--interactive-hover": "oklch(0.245 0.006 260)"
      "--interactive-active": "oklch(0.275 0.008 260)"
      "--control-pill-bg": "oklch(1 0 0 / 0.05)"
      "--control-pill-border": "oklch(1 0 0 / 0.1)"
      "--control-pill-active-bg": "var(--interactive-active)"
      "--control-pill-active-text": "var(--text-primary)"
      "--control-pill-active-ring": "oklch(1 0 0 / 0.24)"
      "--chart-grid-opacity": "0.08"
      "--chart-stage-bg": "oklch(1 0 0 / 0.03)"
      "--chart-stage-border": "oklch(1 0 0 / 0.08)"
      "--chart-stage-shadow": "inset 0 1px 0 oklch(1 0 0 / 0.05)"
      "--dews-radar-spoke": "oklch(1 0 0 / 0.12)"
      "--dews-radar-calm-boundary": "oklch(1 0 0 / 0.16)"
      "--dews-radar-band-ring-opacity": "0.25"
      "--dews-radar-outer-ring-opacity": "0.35"
      "--dews-radar-calm-dot-bloom": "oklch(1 0 0 / 0.06)"
      "--dews-radar-calm-dot-core": "oklch(1 0 0 / 0.28)"
      "--elevation-rest": "0 1px 2px oklch(0 0 0 / 30%), 0 10px 30px oklch(0 0 0 / 22%)"
      "--elevation-raised": "0 2px 6px oklch(0 0 0 / 32%), 0 18px 44px oklch(0 0 0 / 28%)"
      "--card-bg": "oklch(0.2 0.003 260)"
      "--card-border": "oklch(1 0 0 / 0.105)"
      "--card-shadow": "none"
      "--card-shadow-hover": "none"
      "--card-shell-bg": "none"
      "--card-shell-highlight": "none"
      "--panel-header-bg": "oklch(0.225 0.004 260)"
      "--table-row-stripe": "oklch(1 0 0 / 4%)"
      "--table-header-shadow": "inset 0 -1px 0 oklch(1 0 0 / 0.08)"
      "--table-sticky-column-bg": "oklch(0.205 0.01 255 / 0.96)"
      "--table-sticky-column-shadow": "12px 0 24px oklch(0 0 0 / 0.28)"
    "@theme inline":
      "--color-state-positive-solid": "var(--state-positive-solid)"
      "--color-state-warn-solid": "var(--state-warn-solid)"
      "--color-state-danger-solid": "var(--state-danger-solid)"
      "--color-state-info-solid": "var(--state-info-solid)"
      "--color-meter-neutral": "var(--meter-neutral-fill)"
      "--color-meter-track": "var(--meter-track-bg)"
      "--color-meter-track-border": "var(--meter-track-border)"
      "--color-brand-accent": "var(--brand-accent)"
      "--color-brand-accent-text": "var(--brand-accent-text)"
---

# Design System: Pharos

## 1. Overview

**Creative North Star: "The Lighthouse Watch"**

A calm, dense instrument for crypto-native stablecoin research. Pharos earns trust through verifiable facts, precision and completeness. Discovery surfaces breathe; analytics keep a composed workbench; power-user surfaces compress. Light is the default, with the same hierarchy in dark mode.

**Brand mark vs. drawn identity.** The avatar-scale mark is a circular star/beacon emblem, not a miniature lighthouse. The drawn lighthouse/nautical identity remains part of the product. Do not reconcile these deliberately different scales of identity.

[Design context](docs/design-language.md#context) owns intent. The CSS files in [src/styles/tokens](src/styles/tokens/) supply the token frontmatter and [reference tables](#css-token-reference). Run `node --import tsx scripts/maintenance/generate-design-docs.ts --check` to detect drift and use `--execute` to refresh both. Edit the narrative by hand.

**Key Characteristics:**

- Light-default, full dark theme; one hierarchy in both.
- Frost-blue beam/brand emphasis, neutral chrome, semantic data colors.
- Flat surfaces at rest; mono tabular figures; fixed type scale.
- Global top navigation, full-width workbench, spacious/compact density.
- Color reinforced by structure, text or iconography.

## 2. Colors

### Primary

Frost-blue (`--brand-accent`) lights the primary chart stroke and drawn nautical identity. Methodology-family scrollspy and the mobile drawer have explicit navigation accents; the global top nav and detail pill tabs remain neutral.

### Secondary (data sequence)

Use `CHART_PALETTE` from `src/lib/chart-colors.ts` for sequences, never UI chrome.

### Tertiary (semantic state ramp)

Severity, PSI, DEWS and grades use their own published scales from `shared/lib/classification.ts`, not an interchangeable local ramp. Grade B is info-blue (`REPORT_CARD_GRADE_COLORS` / `REPORT_CARD_GRADE_RANGE_METADATA` in `shared/lib/classification/grades.ts`): sound, not top-tier. That grade exception is not a state-chip or control color.

### Neutral

Layer `--surface-base`, `--surface-raised` and `--surface-overlay` in that order. Frame flat cards with `--border-default` and use `--border-subtle` for inner dividers. Retain the informational contrast floor (`text-muted-foreground/70`). Selected controls pair `--control-pill-active-bg` with `--control-pill-active-text` and `--control-pill-active-ring`. For mild peg deviation use `--severity-mild`. Operational warnings use the separate `--state-warn-text` role.

### Named Rules

**The One Beam Rule.** Frost-blue is selective signal, not decoration, a general background or a gradient. The Cemetery's drawn beam is the explicit gradient exception; that route uses frost on the recorded-deaths figure and beam only.

**The Semantic-Color Rule.** Saturation encodes a risk band, data series or the beam. Inactive controls never take a full-saturation accent; every state remains readable without color.

## 3. Typography

Bricolage Grotesque is the tracked display face (`--font-bricolage` → `--font-display`). UI uses the system sans; the legacy `--font-geist-sans` name does not load Geist. Figures use JetBrains Mono through `--font-geist-mono`.

Newsreader, Georgia and Courier are authored-editorial, Cemetery, AI-summary and route-error carve-outs, not general analytics fonts. The Cemetery drawing itself keeps sans signposts and mono figures; its Newsreader belongs to the heading, epitaphs and record cards. Licensed ABC Whyte files are local-only, never referenced by clean builds.

### Hierarchy

Use `.pharos-page-title` for route titles, `.pharos-display` / `.pharos-section-title` for section headings, the sans token for UI/body, and `.pharos-numeric` for figures. `.pharos-label` (legacy `.pharos-kicker`) is sentence-case sans with normal tracking. `.pharos-eyebrow` is the one uppercase register: at most one short route/hero eyebrow, with `tracking-eyebrow`. [Type scale](docs/design-tokens.md#type-scale) owns sizes and usage.

### Named Rules

**The Tabular-Figure Rule.** Data columns use `.pharos-numeric` with `tabular-nums slashed-zero`; proportional figures must not disturb alignment.

**The Three-Register Rule.** Core analytics uses Bricolage display, system sans labels/prose and JetBrains Mono figures. Mono does not carry labels or prose. Use scale utilities, not arbitrary pixel text sizes.

**The Fixed-Scale Rule.** Viewport changes layout, not heading size. Use fixed rem steps; digest/editorial display is the fluid-type carve-out. Bound long prose to 65–75ch.

## 4. Elevation

### Shadow Vocabulary

Card hover uses `--elevation-rest` through `--card-shadow-hover`. Overlays and chart tooltips use `--elevation-raised`. Sticky table columns use `--table-sticky-column-shadow`.

### Named Rules

**The Flat-By-Default Rule.** Cards rest as fill plus hairline border, without shadow. Reserve depth for hover and overlays. Never nest cards; use an unframed band or divider for inner hierarchy.

## 5. Components

Every interactive component needs default, hover, focus-visible, active, disabled and loading states. Reuse the utilities imported by `src/app/globals.css` and `src/components/ui/` primitives; route-local styling must not change low-level primitives.

### Navigation — Top Nav (signature; replaced the sidebar)

Desktop has a global top bar, neutral selected menu, global search and full-width content; never restore the left watch-column sidebar. `src/lib/nav-config.ts` owns menu contents. The mobile drawer owns its frost accent. Detail `LongformScrollspyNav` uses neutral pill tabs; methodology-family longform may use the frost-lit rail recipe.

### Cards (`.pharos-card-shell`)

Use the shared overlay fill, hairline border and `rounded-xl` shell. `.pharos-interactive-card` adds hover-only lift on hover-capable devices; pair focus treatment with `.pharos-focus-ring`. Accent stripes do not decorate card chrome; existing data-driven severity, hero-metric and notice indicators are explicit exceptions.

### Controls — Pills, Segmented Switches & Flat Buttons (`.pharos-control-pill`, `.pharos-segmented`, `Button`)

Interactive controls standardize on three families: `.pharos-control-pill` for multi-select filter/action chips, `.pharos-segmented` (with `.pharos-segmented-item`) for mutually exclusive mode/range/tab switches, and flat `Button` (outline without resting shadow). `.pharos-toggle-pill` and solid-ink active sort pills are retired; non-interactive chart legends (`.pharos-chart-legend-chip`) render borderless swatch + label rows so they never look like clickable controls. On/selected state uses `--control-pill-active-bg`, `--control-pill-active-text` and a hairline `--control-pill-active-ring`, never solid ink or frost. [Control Pills](docs/design-language.md#control-pills) owns primitive selection and pressed/group semantics.

### Tables (the workbench)

Compose `src/components/table/` primitives and shared table shells/toolbars. Figures align right and use mono; headers expose sorting, rows retain a keyboard path and nested links remain operable. Responsive autofit sheds low-priority columns with a visible reveal control, not inaccessible data. [Tables and Charts](docs/design-language.md#tables-and-charts) owns unavailable values, exports and raw-table exceptions.

### Inputs

Translucent fill, hairline border, shared radius and `.pharos-focus-ring`. Search belongs in the established toolbar/command-palette workflow; do not invent a route-local modal.

### Signature Surfaces & the Drawn Metaphor

Draw a metaphor only when every shape encodes a published field. Keep underlying exact data accessible and deterministic geometry separate from rendering. [Data Visualization](docs/data-visualization.md#scene-kit) owns the shared scene kit, encodings, equivalent data surfaces and reduced-motion rules.

### Homepage Composition (signature surface: the locked triage layout)

The Live Tape sits below navigation, followed by the Market Pulse Hero and the Market Pulse Grid. [Homepage](docs/homepage.md#route-shape) owns the full band order, responsive composition and density. Hero figures are neutral ink unless a semantic scale or an explicit route exception supplies color.

### Motion

Motion conveys state, not page-load choreography. `semantic.css` owns timing/easing. Standard motion decelerates without overshoot; `--motion-ease-spring` is restricted to `.pharos-chip-animate-in` and `.pharos-grade-pop`. Every animation has a reduced-motion alternative that leaves all facts visible.

## 6. Do's and Don'ts

### Do:

- Use semantic tokens, shared classification scales and the fixed type hierarchy.
- Keep exact values, unknown states, freshness and methodology reachable.
- Draw only data-backed metaphors, with equivalent accessible information.
- Preserve keyboard access, visible focus, both themes and reduced motion.

### Don't:

- Use purple gradients, glassmorphism, gradient text or buzzword-driven Web3 marketing.
- Substitute corporate-fintech sterility, generic SaaS KPI grids, or a reskinned analytics clone for Pharos's authored workbench.
- Soften data with mascots or chunky illustrations; soften discovery layout instead.
- Decorate chrome with frost, colored side stripes, nested cards or resting shadows.
- Introduce serif outside authored carve-outs, fluid analytics headings or proportional data columns.

## CSS token reference

The tables preserve CSS references. The `.dark` rules override defaults from `:root`. The browser selects the active branch of `light-dark()`.

<!-- GENERATED-START: design-tokens -->
<!-- Generated by scripts/maintenance/generate-design-docs.ts. Edit the CSS token sheets. -->

### primitives.css · `:root`

| Token | CSS value |
| --- | --- |
| `--p-neutral-50` | `oklch(0.985 0 0)` |
| `--p-neutral-200` | `oklch(0.922 0 0)` |
| `--p-neutral-300` | `oklch(0.870 0 0)` |
| `--p-neutral-400` | `oklch(0.708 0 0)` |
| `--p-neutral-500` | `oklch(0.556 0 0)` |
| `--p-neutral-950` | `oklch(0.145 0 0)` |
| `--p-neutral-975` | `oklch(0.085 0.015 260)` |
| `--p-blue-400` | `oklch(0.640 0.172 248)` |
| `--p-blue-500` | `oklch(0.588 0.220 264)` |
| `--p-green-500` | `oklch(0.620 0.153 155)` |
| `--p-amber-300` | `oklch(0.828 0.170 84)` |
| `--p-amber-500` | `oklch(0.720 0.148 84)` |
| `--p-amber-700` | `oklch(0.540 0.110 84)` |
| `--p-orange-500` | `oklch(0.700 0.180 50)` |
| `--p-red-400` | `oklch(0.704 0.187 22)` |
| `--p-red-500` | `oklch(0.640 0.220 27)` |
| `--p-red-600` | `oklch(0.577 0.235 27)` |
| `--p-frost-blue` | `#4bc4de` |
| `--p-text-3xs` | `0.625rem` |
| `--p-text-2xs` | `0.6875rem` |
| `--p-text-xs` | `0.75rem` |
| `--p-text-sm` | `0.875rem` |
| `--p-text-base` | `1rem` |
| `--p-text-lg` | `1.125rem` |
| `--p-text-xl` | `1.25rem` |
| `--p-text-2xl` | `1.5rem` |
| `--p-text-3xl` | `1.875rem` |
| `--p-text-4xl` | `2.25rem` |
| `--p-text-5xl` | `3rem` |
| `--p-tracking-eyebrow` | `0.08em` |

### semantic.css · `:root`

| Token | CSS value |
| --- | --- |
| `--surface-base` | `oklch(0.968 0.002 260)` |
| `--surface-raised` | `oklch(0.97 0.002 260)` |
| `--surface-overlay` | `oklch(1 0 0)` |
| `--text-primary` | `var(--p-neutral-950)` |
| `--text-secondary` | `oklch(0.4 0.009 260)` |
| `--text-tertiary` | `oklch(0.52 0.007 260)` |
| `--border-default` | `oklch(0.895 0.004 260)` |
| `--border-subtle` | `oklch(0.935 0.003 260)` |
| `--border-strong` | `oklch(0.835 0.005 260)` |
| `--skeleton-base` | `light-dark(oklch(0.925 0.003 260), oklch(0.255 0.004 260))` |
| `--skeleton-highlight` | `light-dark(oklch(0.965 0.002 260), oklch(0.315 0.005 260))` |
| `--brand-accent` | `var(--p-frost-blue)` |
| `--section-rule` | `oklch(0.82 0.012 255 / 0.4)` |
| `--severity-healthy` | `var(--p-green-500)` |
| `--severity-mild` | `light-dark(var(--p-amber-700), var(--p-amber-300))` |
| `--severity-moderate` | `var(--p-orange-500)` |
| `--severity-severe` | `light-dark(var(--p-red-600), var(--p-red-400))` |
| `--state-positive-text` | `light-dark(var(--color-emerald-700), var(--color-emerald-400))` |
| `--state-positive-text-bright` | `light-dark(var(--color-emerald-700), var(--color-emerald-300))` |
| `--state-positive-text-strong` | `light-dark(var(--color-emerald-800), var(--color-emerald-200))` |
| `--state-positive-text-ink` | `light-dark(var(--color-emerald-950), var(--color-emerald-100))` |
| `--state-positive-solid` | `var(--color-emerald-500)` |
| `--state-positive-subtle` | `color-mix(in oklab, var(--state-positive-solid) 10%, transparent)` |
| `--state-positive-border` | `color-mix(in oklab, var(--state-positive-solid) 30%, transparent)` |
| `--state-warn-text` | `light-dark(var(--color-amber-700), var(--color-amber-400))` |
| `--state-warn-text-bright` | `light-dark(var(--color-amber-700), var(--color-amber-300))` |
| `--state-warn-text-strong` | `light-dark(var(--color-amber-800), var(--color-amber-200))` |
| `--state-warn-text-ink` | `light-dark(var(--color-amber-950), var(--color-amber-100))` |
| `--state-warn-solid` | `var(--color-amber-500)` |
| `--state-warn-subtle` | `color-mix(in oklab, var(--state-warn-solid) 10%, transparent)` |
| `--state-warn-border` | `color-mix(in oklab, var(--state-warn-solid) 30%, transparent)` |
| `--state-danger-text` | `light-dark(var(--color-red-700), var(--color-red-400))` |
| `--state-danger-text-bright` | `light-dark(var(--color-red-700), var(--color-red-300))` |
| `--state-danger-text-strong` | `light-dark(var(--color-red-800), var(--color-red-200))` |
| `--state-danger-text-ink` | `light-dark(var(--color-red-950), var(--color-red-100))` |
| `--state-danger-solid` | `var(--color-red-500)` |
| `--state-danger-subtle` | `color-mix(in oklab, var(--state-danger-solid) 10%, transparent)` |
| `--state-danger-border` | `color-mix(in oklab, var(--state-danger-solid) 30%, transparent)` |
| `--state-info-text` | `light-dark(var(--color-sky-700), var(--color-sky-400))` |
| `--state-info-text-bright` | `light-dark(var(--color-sky-700), var(--color-sky-300))` |
| `--state-info-text-strong` | `light-dark(var(--color-sky-800), var(--color-sky-200))` |
| `--state-info-text-ink` | `light-dark(var(--color-sky-950), var(--color-sky-100))` |
| `--state-info-solid` | `var(--color-sky-500)` |
| `--state-info-subtle` | `color-mix(in oklab, var(--state-info-solid) 10%, transparent)` |
| `--state-info-border` | `color-mix(in oklab, var(--state-info-solid) 30%, transparent)` |
| `--meter-neutral-fill` | `light-dark(var(--p-neutral-500), #858585)` |
| `--meter-track-bg` | `light-dark(var(--p-neutral-200), #1f1f21)` |
| `--meter-track-border` | `light-dark(var(--p-neutral-300), #2a2a2d)` |
| `--brand-accent-text` | `light-dark(var(--color-sky-700), var(--brand-accent))` |
| `--psi-band-opacity` | `0.1` |
| `--dews-radar-spoke` | `oklch(0.54 0.01 260 / 0.22)` |
| `--dews-radar-calm-boundary` | `oklch(0.5 0.01 260 / 0.28)` |
| `--dews-radar-band-ring-opacity` | `0.42` |
| `--dews-radar-outer-ring-opacity` | `0.48` |
| `--dews-radar-calm-dot-bloom` | `oklch(0.34 0.01 260 / 0.12)` |
| `--dews-radar-calm-dot-core` | `oklch(0.3 0.01 260 / 0.36)` |
| `--mechanism-fiat-cash` | `oklch(0.67 0.17 252)` |
| `--mechanism-tbill` | `oklch(0.65 0.21 295)` |
| `--mechanism-cdp` | `oklch(0.75 0.13 212)` |
| `--mechanism-synthetic-delta-neutral` | `oklch(0.68 0.122 182)` |
| `--mechanism-algorithmic` | `oklch(0.7 0.18 15)` |
| `--mechanism-rwa-credit-fund` | `oklch(0.7 0.15 50)` |
| `--mechanism-commodity-claim` | `oklch(0.72 0.13 88)` |
| `--mechanism-ucits-trs-fund` | `oklch(0.64 0.16 332)` |
| `--mechanism-shared-reserve` | `oklch(0.65 0.15 145)` |
| `--mechanism-protocol-position` | `oklch(0.64 0.16 274)` |
| `--interactive-hover` | `oklch(0.95 0.005 260)` |
| `--interactive-active` | `oklch(0.91 0.005 260)` |
| `--control-pill-bg` | `oklch(1 0 0 / 0.78)` |
| `--control-pill-border` | `oklch(0.87 0.01 255 / 0.78)` |
| `--control-pill-active-bg` | `var(--interactive-active)` |
| `--control-pill-active-text` | `var(--text-primary)` |
| `--control-pill-active-ring` | `oklch(0.19 0.01 255 / 0.3)` |
| `--chart-grid-opacity` | `0.12` |
| `--chart-series-blue` | `light-dark(#0284c7, #4bc4de)` |
| `--chart-series-green` | `light-dark(#059669, #3bcc87)` |
| `--chart-series-amber` | `light-dark(#b45309, #f59e0b)` |
| `--chart-series-cyan` | `light-dark(#0e7490, #22d3ee)` |
| `--chart-series-slate` | `light-dark(#475569, #94a3b8)` |
| `--chart-primary` | `var(--chart-series-blue)` |
| `--chart-negative` | `light-dark(var(--p-red-500), var(--p-red-400))` |
| `--chart-stage-bg` | `oklch(0.995 0.003 260 / 0.78)` |
| `--chart-stage-border` | `oklch(0.9 0.008 255 / 0.82)` |
| `--chart-stage-shadow` | `inset 0 1px 0 oklch(1 0 0 / 0.78)` |
| `--elevation-rest` | `0 1px 2px oklch(0 0 0 / 6%), 0 8px 20px oklch(0 0 0 / 4%)` |
| `--elevation-raised` | `0 2px 6px oklch(0 0 0 / 7%), 0 14px 32px oklch(0 0 0 / 8%)` |
| `--card-bg` | `var(--surface-overlay)` |
| `--card-border` | `var(--border-default)` |
| `--card-shadow` | `none` |
| `--card-shadow-hover` | `var(--elevation-rest)` |
| `--card-shell-bg` | `none` |
| `--card-shell-highlight` | `none` |
| `--panel-header-bg` | `oklch(0.985 0.004 255 / 0.7)` |
| `--table-header-bg` | `var(--surface-raised)` |
| `--table-row-hover` | `var(--interactive-hover)` |
| `--table-row-stripe` | `oklch(0.97 0.003 260 / 60%)` |
| `--table-border` | `var(--border-subtle)` |
| `--table-header-shadow` | `inset 0 -1px 0 oklch(0.85 0.008 255 / 0.78)` |
| `--table-sticky-column-bg` | `oklch(0.995 0.003 260 / 0.95)` |
| `--table-sticky-column-shadow` | `10px 0 20px oklch(0 0 0 / 0.05)` |
| `--code-surface-bg` | `oklch(0.19 0.01 255)` |
| `--code-surface-fg` | `oklch(0.97 0 0)` |
| `--code-surface-muted` | `oklch(0.72 0.005 260)` |
| `--code-surface-border` | `oklch(1 0 0 / 10%)` |
| `--motion-duration-fast` | `160ms` |
| `--motion-duration-base` | `220ms` |
| `--motion-ease-standard` | `cubic-bezier(0.22, 1, 0.36, 1)` |
| `--motion-duration-slow` | `600ms` |
| `--motion-duration-entrance` | `400ms` |
| `--motion-ease-spring` | `cubic-bezier(0.34, 1.56, 0.64, 1)` |
| `--motion-ease-decelerate` | `cubic-bezier(0, 0, 0.2, 1)` |
| `--theme-transition-duration` | `200ms` |

### semantic.css · `.dark`

| Token | CSS value |
| --- | --- |
| `--surface-base` | `oklch(0.16 0.004 260)` |
| `--surface-raised` | `oklch(0.215 0.003 260)` |
| `--surface-overlay` | `oklch(0.2 0.003 260)` |
| `--text-primary` | `var(--p-neutral-50)` |
| `--text-secondary` | `oklch(0.76 0.006 260)` |
| `--text-tertiary` | `var(--p-neutral-400)` |
| `--border-default` | `oklch(1 0 0 / 12%)` |
| `--border-subtle` | `oklch(1 0 0 / 8%)` |
| `--border-strong` | `oklch(1 0 0 / 18%)` |
| `--mechanism-fiat-cash` | `oklch(0.74 0.138 252)` |
| `--mechanism-tbill` | `oklch(0.74 0.150 295)` |
| `--mechanism-cdp` | `oklch(0.8 0.12 212)` |
| `--mechanism-synthetic-delta-neutral` | `oklch(0.76 0.12 182)` |
| `--mechanism-algorithmic` | `oklch(0.76 0.144 15)` |
| `--mechanism-rwa-credit-fund` | `oklch(0.78 0.14 50)` |
| `--mechanism-commodity-claim` | `oklch(0.8 0.12 88)` |
| `--mechanism-ucits-trs-fund` | `oklch(0.75 0.14 332)` |
| `--mechanism-shared-reserve` | `oklch(0.76 0.13 145)` |
| `--mechanism-protocol-position` | `oklch(0.75 0.14 274)` |
| `--section-rule` | `oklch(1 0 0 / 0.14)` |
| `--interactive-hover` | `oklch(0.245 0.006 260)` |
| `--interactive-active` | `oklch(0.275 0.008 260)` |
| `--control-pill-bg` | `oklch(1 0 0 / 0.05)` |
| `--control-pill-border` | `oklch(1 0 0 / 0.1)` |
| `--control-pill-active-bg` | `var(--interactive-active)` |
| `--control-pill-active-text` | `var(--text-primary)` |
| `--control-pill-active-ring` | `oklch(1 0 0 / 0.24)` |
| `--chart-grid-opacity` | `0.08` |
| `--chart-stage-bg` | `oklch(1 0 0 / 0.03)` |
| `--chart-stage-border` | `oklch(1 0 0 / 0.08)` |
| `--chart-stage-shadow` | `inset 0 1px 0 oklch(1 0 0 / 0.05)` |
| `--dews-radar-spoke` | `oklch(1 0 0 / 0.12)` |
| `--dews-radar-calm-boundary` | `oklch(1 0 0 / 0.16)` |
| `--dews-radar-band-ring-opacity` | `0.25` |
| `--dews-radar-outer-ring-opacity` | `0.35` |
| `--dews-radar-calm-dot-bloom` | `oklch(1 0 0 / 0.06)` |
| `--dews-radar-calm-dot-core` | `oklch(1 0 0 / 0.28)` |
| `--elevation-rest` | `0 1px 2px oklch(0 0 0 / 30%), 0 10px 30px oklch(0 0 0 / 22%)` |
| `--elevation-raised` | `0 2px 6px oklch(0 0 0 / 32%), 0 18px 44px oklch(0 0 0 / 28%)` |
| `--card-bg` | `oklch(0.2 0.003 260)` |
| `--card-border` | `oklch(1 0 0 / 0.105)` |
| `--card-shadow` | `none` |
| `--card-shadow-hover` | `none` |
| `--card-shell-bg` | `none` |
| `--card-shell-highlight` | `none` |
| `--panel-header-bg` | `oklch(0.225 0.004 260)` |
| `--table-row-stripe` | `oklch(1 0 0 / 4%)` |
| `--table-header-shadow` | `inset 0 -1px 0 oklch(1 0 0 / 0.08)` |
| `--table-sticky-column-bg` | `oklch(0.205 0.01 255 / 0.96)` |
| `--table-sticky-column-shadow` | `12px 0 24px oklch(0 0 0 / 0.28)` |

### semantic.css · `@theme inline`

| Token | CSS value |
| --- | --- |
| `--color-state-positive-solid` | `var(--state-positive-solid)` |
| `--color-state-warn-solid` | `var(--state-warn-solid)` |
| `--color-state-danger-solid` | `var(--state-danger-solid)` |
| `--color-state-info-solid` | `var(--state-info-solid)` |
| `--color-meter-neutral` | `var(--meter-neutral-fill)` |
| `--color-meter-track` | `var(--meter-track-bg)` |
| `--color-meter-track-border` | `var(--meter-track-border)` |
| `--color-brand-accent` | `var(--brand-accent)` |
| `--color-brand-accent-text` | `var(--brand-accent-text)` |

<!-- GENERATED-END: design-tokens -->
