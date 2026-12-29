import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import security from "eslint-plugin-security";
import tsParser from "@typescript-eslint/parser";
import { pharos } from "./scripts/lib/eslint-rules/index.mjs";

// Register the main config's plugins (without enabling their rules) so inline
// `eslint-disable` comments for blocking rules in `src/` resolve cleanly here.
const sharedPlugins = Object.assign(
  {},
  ...nextVitals.map((config) => config.plugins ?? {}),
  ...nextTs.map((config) => config.plugins ?? {}),
  { security, pharos },
);

const DESIGN_TEST_IGNORES = ["**/__tests__/**", "**/*.test.{ts,tsx}", "**/*.spec.{ts,tsx}"];
const EDITORIAL_DESIGN_MODES = [
  { both: ["src/app/cemetery/**", "src/components/cemetery/**"] },
  {
    both: ["src/app/digest/**"],
    textRadius: ["src/components/digest/digest-*.tsx", "src/components/digest/daily-digest.tsx"],
    palette: ["src/components/digest/digest-*", "src/components/digest/daily-digest*"],
  },
  { both: ["src/components/home-alt-mini-cards/daily-digest-card.tsx"] },
  {
    textRadius: ["src/components/digest/editorial-masthead.tsx", "src/components/digest/editorial-colophon.tsx"],
    palette: ["src/components/digest/editorial-*"],
  },
  {
    both: ["src/app/timeline/**", "src/components/tape/**/!(tape-for-coin-teaser.tsx)"],
    textRadius: ["src/components/homepage/homepage-tape.tsx", "src/components/tape/tape-for-coin-teaser.tsx"],
    palette: ["src/components/homepage/homepage-tape*", "src/lib/tape-class-style.ts"],
  },
  {
    textRadius: ["src/app/depeg/[[]event[]]/**"],
    palette: ["src/app/depeg/[[]event[]]/**"],
  },
  { both: ["src/app/blog/**"] },
  { textRadius: ["src/components/ai-summary/ai-summary*.tsx"], palette: ["src/components/ai-summary/ai-summary*"] },
  { both: ["src/components/page-error-editorial.tsx", "src/app/not-found.tsx"] },
  { palette: ["src/app/pharoswatchbot/**", "src/app/**/error.tsx"] },
];
const editorialDesignIgnores = (capability) => [
  ...DESIGN_TEST_IGNORES,
  ...EDITORIAL_DESIGN_MODES.flatMap((mode) => [...(mode.both ?? []), ...(mode[capability] ?? [])]),
];

// Advisory-only aesthetic UI lint (OD-4). Exposed via `npm run lint:advisory`;
// intentionally excluded from PR `--max-warnings=0` blocking lint.
export default defineConfig([
  globalIgnores([".next/**", "out/**", "build/**", "coverage/**", ".cache/**", ".tmp/**", ".worktrees/**", "worktrees/**", "agents/**"]),
  {
    files: ["src/**/*.{ts,tsx,mts,cts}"],
    linterOptions: { reportUnusedDisableDirectives: "off" },
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: sharedPlugins,
  },
  {
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}", "src/lib/**/*.{ts,tsx}"],
    ignores: editorialDesignIgnores("textRadius"),
    rules: {
      "pharos/no-arbitrary-text-px": "warn",
      "pharos/no-arbitrary-radius": "warn",
    },
  },
  {
    files: ["src/components/ui/**/*.{ts,tsx}"],
    rules: { "pharos/no-arbitrary-radius": "off" },
  },
  {
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: {
      "pharos/no-arbitrary-z-index": "warn",
    },
  },
  {
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}", "src/lib/**/*.{ts,tsx}"],
    ignores: editorialDesignIgnores("palette"),
    rules: {
      "pharos/no-raw-palette-colour": "warn",
    },
  },
  {
    files: ["src/**/*.{ts,tsx,mts,cts}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: {
      "pharos/no-mono-uppercase-label": "warn",
    },
  },
  {
    files: ["src/components/**/*.{ts,tsx}"],
    ignores: DESIGN_TEST_IGNORES,
    rules: {
      "pharos/no-raw-svg": "warn",
    },
  },
]);
