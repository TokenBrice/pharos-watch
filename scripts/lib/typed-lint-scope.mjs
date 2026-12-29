// Canonical type-aware ESLint scope globs and TypeScript declaration matcher.
// Kept dependency-free so static-check planners and changed-file lint selectors
// never eagerly import `typescript` or `typescript-eslint`.

export const TYPED_LINT_WORKER_FILES = ["worker/src/**/*.{ts,tsx}"];

export const TYPED_LINT_ROOT_FILES = [
  "shared/lib/**/*.ts",
  "shared/contracts/**/*.ts",
  "functions/**/*.{ts,tsx}",
  "src/lib/**/*.{ts,tsx}",
  "src/hooks/**/*.{ts,tsx}",
  "src/app/**/use-*.{ts,tsx}",
  "src/components/**/use-*.{ts,tsx}",
];

export const TYPED_LINT_PATTERNS = [
  ...TYPED_LINT_WORKER_FILES,
  ...TYPED_LINT_ROOT_FILES,
];

export const TYPED_LINT_TEST_IGNORES = [
  "**/__tests__/**",
  "**/__mocks__/**",
  "**/test-helpers/**",
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*.spec.ts",
];

export const TYPED_LINT_IGNORES = [
  ...TYPED_LINT_TEST_IGNORES,
  "**/*.generated.ts",
  "**/*.d.*.ts",
];

/**
 * Matches TypeScript declaration files: standard `.d.ts`/`.d.mts`/`.d.cts` and
 * arbitrary-extension `.d.<ext>.ts` stubs. Executable `.d.<ext>.mts`/`.cts`
 * files are intentionally excluded because TypeScript only recognizes `.ts` for
 * arbitrary-extension declarations.
 */
export const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$|\.d\.[^/]+\.ts$/;

/**
 * Maps an arbitrary-extension declaration stub (e.g. `foo.d.json.ts`,
 * `theme.d.module.css.ts`, or `foo.d.bar.d.json.ts`) to its paired runtime
 * asset (`foo.json`, `theme.module.css`, `foo.d.bar.json`). Standard
 * `.d.ts`/`.d.mts`/`.d.cts` declarations and non-declaration files return null.
 */
export function pairedRuntimeAssetForDeclaration(file) {
  if (!file.endsWith(".ts") || /\.d\.[cm]?ts$/.test(file)) return null;
  const slashIndex = file.lastIndexOf("/");
  const base = file.slice(slashIndex + 1);
  const markerIndex = base.lastIndexOf(".d.");
  if (markerIndex <= 0) return null;
  const ext = base.slice(markerIndex + 3, -3);
  if (!ext) return null;
  return `${file.slice(0, slashIndex + 1 + markerIndex)}.${ext}`;
}
