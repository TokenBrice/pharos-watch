// Type-aware ESLint lane (separate from the fast `npm run lint`).
//
// The default lint is intentionally NOT type-aware (no parserOptions.project) so
// it stays fast and cache-friendly. This lane blocks floating/misused promises
// across runtime backend code and unsafe `any` propagation at external-data
// boundaries, including the frontend library and hook surfaces.
//
// The two tsconfigs are referenced explicitly because the worker is excluded
// from the root tsconfig (D1 type conflicts) and has its own.
import { matchesGlob, relative, resolve } from "node:path";
import ts from "typescript";
import tseslint from "typescript-eslint";
import security from "eslint-plugin-security";

const TYPED_RULES = {
  "@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: true, ignoreIIFE: true }],
  "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: false }],
};

const UNSAFE_BOUNDARY_RULES = {
  "@typescript-eslint/no-unsafe-assignment": "error",
  "@typescript-eslint/no-unsafe-member-access": "error",
  "@typescript-eslint/no-unsafe-call": "error",
  "@typescript-eslint/no-unsafe-argument": "error",
  "@typescript-eslint/no-unsafe-return": "error",
};

export const TYPED_LINT_WORKER_FILES = ["worker/src/**/*.{ts,tsx}"];

export const TYPED_LINT_ROOT_FILES = [
  "shared/lib/**/*.ts",
  "shared/contracts/**/*.ts",
  "functions/**/*.{ts,tsx}",
  "src/lib/**/*.{ts,tsx}",
  "src/hooks/**/*.{ts,tsx}",
];

export const TYPED_LINT_PATTERNS = [
  ...TYPED_LINT_WORKER_FILES,
  ...TYPED_LINT_ROOT_FILES,
];

export const TYPED_LINT_IGNORES = [
  "**/__tests__/**",
  "**/__mocks__/**",
  "**/test-helpers/**",
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*.spec.ts",
  "**/*.generated.ts",
  "**/*.d.*.ts",
];

// Build a single production program per target on first use. Start from lint
// roots and ambient declarations; TypeScript still follows their entire import
// graph. In particular, Worker tests remain in tsc but need no ESLint program.
function typedProject(project, files, rules) {
  let programs;
  const parser = {
    ...tseslint.parser,
    parseForESLint(source, options) {
      // Preserve watch-mode and lintText overrides (including the ratchet probe).
      if (options.disallowAutomaticSingleRunInference || options.project !== project) {
        return tseslint.parser.parseForESLint(source, options);
      }
      if (!programs) {
        const config = ts.getParsedCommandLineOfConfigFile(resolve(import.meta.dirname, project), {}, {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic(error) { throw new Error(String(error.messageText)); },
        });
        if (config.errors.length) {
          throw new Error(ts.formatDiagnostics(config.errors, {
            getCanonicalFileName: (path) => path,
            getCurrentDirectory: () => import.meta.dirname,
            getNewLine: () => "\n",
          }));
        }
        const roots = config.fileNames.filter((name) => {
          const path = relative(import.meta.dirname, name).replaceAll("\\", "/");
          return /\.d\.[cm]?ts$|\.d\.[^./]+\.[cm]?ts$/.test(name) || (files.some((glob) => matchesGlob(path, glob))
            && !TYPED_LINT_IGNORES.some((glob) => matchesGlob(path, glob)));
        });
        const host = ts.createCompilerHost(config.options, true);
        host.jsDocParsingMode = ts.JSDocParsingMode.ParseForTypeInfo;
        programs = [ts.createProgram(roots, config.options, host)];
      }
      // Editor buffers and autofix passes may differ from the disk snapshot.
      if (programs[0].getSourceFile(options.filePath)?.text !== source) {
        return tseslint.parser.parseForESLint(source, { ...options, disallowAutomaticSingleRunInference: true });
      }
      return tseslint.parser.parseForESLint(source, { ...options, project: false, programs });
    },
  };
  return {
    files,
    ignores: TYPED_LINT_IGNORES,
    languageOptions: { parser, parserOptions: { project, tsconfigRootDir: import.meta.dirname } },
    plugins: { "@typescript-eslint": tseslint.plugin, security },
    rules,
  };
}

export default tseslint.config(
  // Security directives belong to fast lint. Resolve them without counting them as unused.
  { linterOptions: { reportUnusedDisableDirectives: "off" } },
  typedProject("./worker/tsconfig.json", TYPED_LINT_WORKER_FILES, TYPED_RULES),
  {
    files: [
      "worker/src/{lib,api,cron,telegram,handlers,routes}/**/*.{ts,tsx}",
      "worker/src/{index,index.heavy,router}.ts",
    ],
    ignores: TYPED_LINT_IGNORES,
    rules: UNSAFE_BOUNDARY_RULES,
  },
  typedProject("./tsconfig.typecheck.json", TYPED_LINT_ROOT_FILES, { ...TYPED_RULES, ...UNSAFE_BOUNDARY_RULES }),
  {
    // Older browsers can return void from the fullscreen APIs. Allow only
    // this compatibility hook to guard the returned promises before .catch.
    files: ["src/hooks/use-browser-fullscreen.ts"],
    rules: {
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: false, checksConditionals: false }],
    },
  },
);
