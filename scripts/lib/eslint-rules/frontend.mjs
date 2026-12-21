export const frontendRules = {
  "no-arbitrary-text-px": {
    meta: {
      type: "suggestion",
      schema: [],
      messages: {
        px: "Arbitrary font size {{value}}: use the type scale (text-3xs 10px, text-2xs 11px, text-xs … text-5xl) or a shared utility (docs/design-tokens.md#type-scale).",
      },
    },
    create(context) {
      // Class tokens such as `text-[11px]`, `sm:text-[10.5px]` or the
      // important forms `md:!text-[11px]` / `text-[11px]!` inside any string
      // or template chunk; text-[clamp(...)]/rem display sizes stay legal.
      const pattern = /(?:^|[\s:"'`])(!?text-\[[\d.]+px\]!?)/g;
      function check(node, text) {
        if (typeof text !== "string") return;
        for (const match of text.matchAll(pattern)) context.report({ node, messageId: "px", data: { value: match[1] } });
      }
      return {
        Literal: (node) => check(node, node.value),
        TemplateElement: (node) => check(node, node.value.cooked),
      };
    },
  },
  "no-arbitrary-radius": {
    meta: {
      type: "suggestion",
      schema: [],
      messages: {
        radius: "Arbitrary or bare radius {{value}}: use the radius scale (rounded-xs 2px, rounded-sm 4px, rounded-md, rounded-lg, rounded-xl, rounded-2xl, rounded-full) per the radius rule in docs/design-tokens.md.",
      },
    },
    create(context) {
      // `rounded-[3px]`, `rounded-t-[3px]` and the bare `rounded` / `rounded-t`
      // (an unnamed 4px) inside any string or template chunk, with variants
      // and important forms. Prose ("rounded display scores") has capitals or
      // sentence punctuation that class lists never carry, so bare words there
      // are not classes. String checks, not a regex, keep it linear.
      const sides = new Set(["t", "r", "b", "l", "s", "e", "x", "y", "tl", "tr", "bl", "br", "ss", "se", "es", "ee"]);
      const isSide = (part) => part === "" || (part.startsWith("-") && sides.has(part.slice(1)));
      function classify(token) {
        const core = token.slice(token.lastIndexOf(":") + 1).replace(/^!/, "").replace(/!$/, "");
        if (!core.startsWith("rounded")) return null;
        const rest = core.slice("rounded".length);
        // `rounded-[3px]` and the v4 variable shorthand `rounded-(--r)`.
        if (rest.endsWith("]") || rest.endsWith(")")) {
          const bracket = rest.indexOf(rest.endsWith("]") ? "-[" : "-(");
          return bracket >= 0 && isSide(rest.slice(0, bracket)) ? "arbitrary" : null;
        }
        return isSide(rest) ? "bare" : null;
      }
      function check(node, text) {
        if (typeof text !== "string") return;
        // Arbitrary values (`data-[state=Open]`, `bg-[#FFF]`) are not prose.
        const words = text.replace(/\[[^\]]*\]|\([^)]*\)/g, "").split(/\s+/);
        const prose = words.some((word) => /[A-Z]|[.?]$/.test(word) || (word.endsWith("!") && !classify(word)));
        for (const token of text.split(/\s|["'`]/)) {
          const kind = token && classify(token);
          if (kind === "arbitrary" || (kind === "bare" && !prose)) {
            context.report({ node, messageId: "radius", data: { value: token } });
          }
        }
      }
      return {
        Literal: (node) => check(node, node.value),
        TemplateElement: (node) => check(node, node.value.cooked),
      };
    },
  },
  "no-arbitrary-z-index": {
    meta: {
      type: "suggestion",
      schema: [],
      messages: {
        z: "Arbitrary or page-level z-index {{value}}: use a named layer (z-chrome, z-chrome-dock, z-chrome-header, z-progress, z-regime, z-modal, z-toast, z-skip) or a local z-0..z-10 (docs/design-tokens.md).",
      },
    },
    create(context) {
      // `z-[…]` and numeric `z-N` above 10, with variants and important forms.
      const pattern = /(?:^|[\s:"'`])(!?-?z-(?:\[[^\]\s]*\]|\d+)!?)(?![\w-])/g;
      function check(node, text) {
        if (typeof text !== "string") return;
        for (const match of text.matchAll(pattern)) {
          const digits = /^!?-?z-(\d+)!?$/.exec(match[1]);
          if (digits && Number(digits[1]) <= 10) continue;
          context.report({ node, messageId: "z", data: { value: match[1] } });
        }
      }
      return {
        Literal: (node) => check(node, node.value),
        TemplateElement: (node) => check(node, node.value.cooked),
      };
    },
  },
  "no-raw-palette-colour": {
    meta: {
      type: "suggestion",
      schema: [],
      messages: {
        raw: "Raw palette colour {{value}}: use a UI-state utility (text-state-warn, bg-state-danger-subtle, border-state-info, bg-state-positive-solid/15 …) or, for a classification scale, the palette in shared/lib/classification.ts (docs/design-tokens.md#ui-state-utilities).",
      },
    },
    create(context) {
      // Colour utilities on a Tailwind palette hue step (`text-amber-700`,
      // `dark:bg-red-500/10`, `border-l-sky-500/70`, `!fill-rose-400`) inside
      // any string or template chunk; arbitrary `[color:var(--x)]` stays legal.
      // Per-token test (variants stripped) keeps the pattern linear.
      const pattern =
        /^!?(?:text|bg|border(?:-[trblxy])?|ring|ring-offset|fill|stroke|from|to|via|outline|decoration|divide|shadow|accent|caret|placeholder)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-(?:50|[1-9]00|950)(?:\/|!|$)/;
      function check(node, text) {
        if (typeof text !== "string") return;
        for (const token of text.split(/\s|["'`]/)) {
          if (token && pattern.test(token.slice(token.lastIndexOf(":") + 1))) {
            context.report({ node, messageId: "raw", data: { value: token } });
          }
        }
      }
      return {
        Literal: (node) => check(node, node.value),
        TemplateElement: (node) => check(node, node.value.cooked),
      };
    },
  },
  "no-bare-frost-blue-text": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        bare: "Bare frost-blue foreground {{value}} fails WCAG AA on light surfaces (1.96:1): use text-brand-accent-text (5.93:1 light / 8.84:1 dark) or qualify with dark: on dark-only surfaces.",
      },
    },
    create(context) {
      // Foreground text utilities on frost-blue / brand-accent (`text-frost-blue`,
      // `text-brand-accent`, `text-[var(--brand-accent)]`, `hover:text-frost-blue`,
      // `text-frost-blue/80`, `!text-frost-blue`) fail WCAG AA contrast on light
      // surfaces. Explicit `dark:`-prefixed variants stay legal.
      const corePattern = /^!?text-(?:frost-blue|brand-accent|\[var\(--(?:frost-blue|brand-accent)\)\])(?:\/|!|$)/;
      function check(node, text) {
        if (typeof text !== "string") return;
        for (const token of text.split(/\s|["'`]/)) {
          if (!token) continue;
          const lastColon = token.lastIndexOf(":");
          const core = token.slice(lastColon + 1);
          if (!corePattern.test(core)) continue;
          const variants = lastColon >= 0 ? token.slice(0, lastColon).split(":") : [];
          if (variants.includes("dark")) continue;
          context.report({ node, messageId: "bare", data: { value: token } });
        }
      }
      return {
        Literal: (node) => check(node, node.value),
        TemplateElement: (node) => check(node, node.value.cooked),
      };
    },
  },
};
