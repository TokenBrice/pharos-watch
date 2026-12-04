import { ESLint, RuleTester } from "eslint";
import { describe, expect, it, afterAll, afterEach } from "vitest";
import tsParser from "@typescript-eslint/parser";
import { mkdtempSync, rmSync, symlinkSync, mkdirSync, writeFileSync, globSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, matchesGlob } from "node:path";
import eslintConfig from "../../eslint.config.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { readTypedLintPatterns } from "../ci/run-changed-eslint.ts";

const eslint = new ESLint({ cache: false, cwd: process.cwd(), overrideConfigFile: "eslint.config.mjs" });
// DependencyAudit-1 regression: fs-filename is intentionally off globally;
// regex and timing rules must still fire on every linted runtime surface.
const SECURITY_PROBE = `import { readFileSync } from "node:fs";
const target = process.argv[2] ?? "data.json";
const content = readFileSync(target, "utf8");
const unsafe = /(a+)+$/;
const dynamic = new RegExp(target);
const secret = process.env.PROBE_TOKEN ?? "";
if (secret === content) console.log("match");
console.log(unsafe, dynamic);
`;
const RETAINED_SECURITY_RULES = [
  "security/detect-unsafe-regex",
  "security/detect-non-literal-regexp",
  "security/detect-possible-timing-attacks",
];
const UNSAFE_RULES = [
  "@typescript-eslint/no-unsafe-assignment",
  "@typescript-eslint/no-unsafe-member-access",
  "@typescript-eslint/no-unsafe-call",
  "@typescript-eslint/no-unsafe-argument",
  "@typescript-eslint/no-unsafe-return",
];
const UNSAFE_EXTERNAL_DATA = `
function consume(value: string): number {
  return value.length;
}

export function decode(raw: string) {
  const payload = JSON.parse(raw);
  consume(payload);
  payload.value;
  payload.run();
  return payload;
}
`;
const REVIEWED_UNKNOWN_DECODER = `
export function decode(raw: string): string {
  const payload: unknown = JSON.parse(raw);
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("value" in payload) ||
    typeof payload.value !== "string"
  ) {
    throw new TypeError("Expected an object with a string value");
  }
  return payload.value;
}
`;

describe("ESLint config ratchets", () => {

  it("registers inherited React Hooks rules for CommonJS sources", async () => {
    const config = await eslint.calculateConfigForFile("scripts/__commonjs-probe.cjs");
    expect(config.plugins["react-hooks"]).toBeDefined();
    expect(config.rules["react-hooks/preserve-manual-memoization"][0]).toBe(2);
  });

  it("does not lint frozen compiled compatibility readers", async () => {
    expect(await eslint.isPathIgnored("worker/src/api/__tests__/fixtures/pr-b-mint-burn-readers.cjs")).toBe(true);
  });

  // .mts was outside the old scripts/**/*.{mjs,ts} carve-out; retain both sides.
  it.each([
    "scripts/lib/__security-probe.mts",
    "scripts/__security-probe.mjs",
    "scripts/__security-probe.ts",
    "worker/src/__security-probe.ts",
    "src/lib/__security-probe.ts",
    "shared/lib/__security-probe.ts",
  ])("disables fs-filename while retaining regex and timing rules: %s", async (filePath) => {
    const [result] = await eslint.lintText(SECURITY_PROBE, { filePath });
    const ruleIds = result.messages.map((message) => message.ruleId);
    expect(ruleIds, `${filePath} must not report the fs-filename rule`).not.toContain(
      "security/detect-non-literal-fs-filename",
    );
    for (const ruleId of RETAINED_SECURITY_RULES) {
      expect(ruleIds, `${filePath} must still report ${ruleId}`).toContain(ruleId);
    }
  });

  // Type-aware parsing only needs the probe member's own type graph. The full
  // tsconfig.typecheck.json project (~2,300 files) is covered by `lint:typed`;
  // this probe keeps identical compilerOptions over a single-file project.
  it("blocks unsafe external-data operations while permitting a reviewed unknown decoder", async () => {
    const typedEslint = new ESLint({
      cache: false,
      cwd: process.cwd(),
      overrideConfigFile: "eslint.typed.config.mjs",
      overrideConfig: {
        languageOptions: {
          parserOptions: {
            project: "./tsconfig.eslint-ratchet.json",
            tsconfigRootDir: process.cwd(),
            // Watch programs typecheck lintText's input, not the on-disk source, even in CI.
            disallowAutomaticSingleRunInference: true,
          },
        },
      },
    });
    // Reuse an existing project member for scope/type information without changing the source tree.
    const filePath = "src/lib/utils.ts";
    const [unsafeResult] = await typedEslint.lintText(UNSAFE_EXTERNAL_DATA, { filePath });
    const [safeResult] = await typedEslint.lintText(REVIEWED_UNKNOWN_DECODER, { filePath });

    expect(unsafeResult).toBeDefined();
    expect(safeResult).toBeDefined();

    const unsafeMessages = unsafeResult?.messages ?? [];
    for (const ruleId of UNSAFE_RULES) {
      expect(
        unsafeMessages.some((message) => message.ruleId === ruleId && message.severity === 2),
        `${ruleId} must reject its unsafe operation`,
      ).toBe(true);
    }
    expect(safeResult?.messages.filter((message) => message.severity === 2)).toEqual([]);
  }, 60_000);

  const guard = 'typeof p === "object" && p !== null && !Array.isArray(p)';
  const styleProbes: Array<{ rule: string; name: string; source: string; count: number; filePath?: string }> = [
    ...([
      ["text pair", 'export const A = () => <p className="text-amber-700 dark:text-amber-400">x</p>;', 2],
      ["opacity tint", 'export const c = "bg-red-500/10 border-red-500/30";', 2],
      ["arbitrary opacity", 'export const c = "bg-amber-500/[0.06]";', 1],
      ["side border", 'export const c = "border-l-sky-500/70";', 1],
      ["important", 'export const c = "!fill-rose-400 text-emerald-700!";', 2],
      ["neutral hue", 'export const c = "text-slate-700";', 1],
      ["template chunk", "export const c = `hover:${'x'} bg-emerald-500 px-2`;", 1],
      ["route file", 'export const c = "text-red-700";', 1, "src/app/__state-colour-fixture.tsx"],
      ["lib class constant", 'export const c = "text-red-700";', 1, "src/lib/__state-colour-fixture.ts"],
    ] satisfies Array<[string, string, number, string?]>).map(([name, source, count, filePath]) => ({
      rule: "pharos/no-raw-palette-colour", name, source, count,
      filePath: filePath ?? "src/components/__state-colour-fixture.tsx",
    })),
    ...([
      ["plain", 'export const A = () => <p className="text-[11px]">x</p>;'],
      ["variant", 'export const A = () => <p className="sm:text-[10.5px]">x</p>;'],
      ["leading important", 'export const A = () => <p className="!text-[11px]">x</p>;'],
      ["variant important", 'export const A = () => <p className="md:!text-[11px]">x</p>;'],
      ["trailing important", 'export const A = () => <p className="text-[11px]!">x</p>;'],
      ["arbitrary variant", "export const c = `[&_h2]:text-[10px] font-medium`;"],
      ["route file", 'export const c = "text-[12px]";', "src/app/__type-scale-fixture.tsx"],
      ["lib class constant", 'export const c = "text-[11px]";', "src/lib/__type-scale-fixture.ts"],
    ] satisfies Array<[string, string, string?]>).map(([name, source, filePath]) => ({
      rule: "pharos/no-arbitrary-text-px", name, source, count: 1,
      filePath: filePath ?? "src/components/__type-scale-fixture.tsx",
    })),
    ...([
      ["arbitrary", 'export const A = () => <p className="z-[100]">x</p>;'],
      ["arbitrary variant", 'export const A = () => <p className="sm:z-[5]">x</p>;'],
      ["important", 'export const A = () => <p className="!z-[70]">x</p>;'],
      ["numeric above 10", 'export const A = () => <p className="fixed z-50">x</p>;'],
      ["variant numeric above 10", "export const c = `sm:z-20 flex`;"],
      ["route file", 'export const c = "z-40";', "src/app/__z-index-fixture.tsx"],
    ] satisfies Array<[string, string, string?]>).map(([name, source, filePath]) => ({
      rule: "pharos/no-arbitrary-z-index", name, source, count: 1,
      filePath: filePath ?? "src/components/__z-index-fixture.tsx",
    })),
    ...([
      ["arbitrary", 'export const A = () => <p className="rounded-[3px]">x</p>;', 1],
      ["side arbitrary", "export const c = `rounded-t-[3px] border`;", 1],
      ["bare", 'export const A = () => <p className="rounded border">x</p>;', 1],
      ["variant bare", 'export const c = "md:rounded px-2";', 1],
      ["named steps pass", 'export const c = "rounded-sm rounded-t-xs rounded-full";', 0],
      ["prose passes", 'export const c = "Scores are rounded to one decimal.";', 0],
      ["bare beside capitalised arbitrary value", 'export const c = "rounded border data-[state=Open]:bg-muted bg-[#FFF]";', 1],
      ["variable shorthand", "export const c = `rounded-(--r) rounded-t-(--r)`;", 2],
      ["lib class constant", 'export const c = "rounded-[2px]";', 1, "src/lib/__radius-fixture.ts"],
      ["shadcn primitive passes", 'export const c = "rounded-[2px]";', 0, "src/components/ui/__radius-fixture.tsx"],
    ] satisfies Array<[string, string, number, string?]>).map(([name, source, count, filePath]) => ({
      rule: "pharos/no-arbitrary-radius", name, source, count,
      filePath: filePath ?? "src/components/__radius-fixture.tsx",
    })),
    ...([
      ["bare foreground", 'export const A = () => <p className="text-frost-blue">x</p>;', 1],
      ["bare brand-accent foreground", 'export const c = "text-brand-accent hover:text-brand-accent text-brand-accent/80";', 3],
      ["arbitrary css-var frost-blue and brand-accent", 'export const c = "text-[var(--frost-blue)] text-[var(--brand-accent)] hover:text-[var(--brand-accent)]/80";', 3],
      ["hover and group-hover", 'export const c = "hover:text-frost-blue group-hover:text-frost-blue";', 2],
      ["opacity and important", 'export const c = "text-frost-blue/80 !text-frost-blue text-frost-blue!";', 3],
      ["template chunk", "export const c = `focus:text-frost-blue ${'x'}`;", 1],
      ["shared module", 'export const c = "text-frost-blue";', 1, "shared/lib/__frost-fixture.ts"],
      ["dark-qualified passes", 'export const c = "dark:text-frost-blue sm:dark:hover:text-frost-blue/80 dark:text-brand-accent dark:text-[var(--brand-accent)] dark:text-[var(--frost-blue)]";', 0],
      ["brand-accent-text and non-text utilities pass", 'export const c = "border-frost-blue/30 bg-frost-blue/10 bg-brand-accent/10 ring-brand-accent text-brand-accent-text";', 0],
      ["test file passes", 'export const c = "text-frost-blue";', 0, "src/components/__tests__/__frost-fixture.test.tsx"],
    ] satisfies Array<[string, string, number, string?]>).map(([name, source, count, filePath]) => ({
      rule: "pharos/no-bare-frost-blue-text", name, source, count,
      filePath: filePath ?? "src/components/__frost-fixture.tsx",
    })),
    ...([
      ["Worker guard and parser copies", 4, "worker/src/lib/__helper-copy-fixture.ts"],
      ["frontend guard copy", 2, "src/lib/__helper-copy-fixture.ts"],
      ["canonical guards pass", 0, "shared/lib/type-guards.ts"],
      ["shared/types local guards pass", 0, "shared/types/__helper-copy-fixture.ts"],
      ["shared/contracts guards pass", 0, "shared/contracts/__helper-copy-fixture.ts"],
      ["canonical parsers pass", 2, "worker/src/lib/json-parse.ts"],
      ["pinned evaluator input passes", 0, "shared/lib/safety-score-v9/policy.ts"],
      ["test files pass", 0, "worker/src/lib/__tests__/__helper-copy-fixture.test.ts"],
      ["renamed declaration", 1, undefined, `function isObject(p: unknown) { return ${guard}; }`],
      ["renamed arrows", 2, undefined, 'let record = p => !Array.isArray(p) && !!p && "object" == typeof p; var obj = function(p) { return null != p && typeof p === "object" && !Array.isArray(p); };'],
      ["conditional record", 4, undefined, ["p", "(p as object)!", "<object>p", "p!"].map((p, i) => `const read${i} = p => ${guard} ? ${p} : null;`).join("\n")],
      ["array-accepting guard", 0, undefined, 'const record = p => typeof p === "object" && p !== null;'],
      ["extra conjunct", 0, undefined, `const record = p => ${guard} && "id" in p;`],
    ] satisfies Array<[string, number, string?, string?]>).map(([name, count, filePath, source]) => ({
      rule: "pharos/no-local-helper-copies", name, count, filePath: filePath ?? "src/lib/__helper-copy-fixture.ts",
      source: source ?? `function isRecord() {} let parseJson = () => null; var tryParseJson = function () {}; const record = p => ${guard};`,
    })),
    ...([
      ["G1-a/b/c/e", 'export const a = tryParseJson(x) ?? {}, b = parseJsonObject(x) || [], c = parseJsonStringArray(x), r = fetch(u, { redirect: "error" as const }), g = (p: Promise<number>) => p.catch(() => 0); export function f() { try { return 1; } catch { return []; } }', 6],
      ["G1-b ok", "export const c = parseJsonStringArray(x);", 0, "worker/src/lib/json-parse.ts"],
      ["G1-c ok", "function hasInvalid() { try { return 0; } catch { return true; } } export const x = xs.some(() => { try { return 0; } catch { return true; } });", 0],
      ["G1-d ui", 'export const s = formatCurrency(v ?? 0), g = r ?? "NR";', 2, "src/lib/__f.ts"],
      ["G1-d prose", 'export const s = x ?? "None", g = y ?? "NR";', 0, "worker/src/cron/daily-digest/__f.ts"],
      ["G1 allow", "// pharos-allow-fail-open: bounded default\nexport const a = tryParseJson(x) ?? {};\n// pharos-allow-fail-open: bad\nexport const b = parseJsonObject(x) ?? {};", 1],
    ] satisfies Array<[string, string, number, string?]>).map(([name, source, count, filePath]) => ({
      rule: "pharos/no-fail-open-reads", name, source, count, filePath: filePath ?? "worker/src/lib/__f.ts",
    })),
    ...([
      ["dynamic map and spread fan-outs", "export const f = (xs: number[]) => [Promise.all(xs.map(async (x) => x)), Promise.all([g(), ...xs.map(async (x) => x)])];", 2],
      ["fixed tuple and bounded map pass", "export const f = (xs: number[]) => [Promise.all([g(), h()]), mapWithConcurrency(xs, 4, async (x) => x)];", 0],
      ["/api/ literal guard retained", 'export const r = fetch("/api/stablecoins");', 1],
      ["checkpoint passes", "export const f = (xs: number[]) => Promise.all(xs.map(async (x) => x));", 0, "worker/src/cron/reserve-adapters/reserve-checkpoint.ts"],
      ["other cron passes", "export const f = (xs: number[]) => Promise.all(xs.map(async (x) => x));", 0, "worker/src/cron/__fan-out-fixture.ts"],
    ] satisfies Array<[string, string, number, string?]>).map(([name, source, count, filePath]) => ({
      rule: "no-restricted-syntax", name, source, count,
      filePath: filePath ?? "worker/src/cron/reserve-adapters/__fan-out-fixture.ts",
    })),
  ];

  it.each(styleProbes)("$rule rejects $name", async ({ rule, source, count, filePath }) => {
    const [result] = await eslint.lintText(source, { filePath });
    expect(result.messages.filter((message) => message.ruleId === rule)).toHaveLength(count);
  });
});

RuleTester.describe = describe;
RuleTester.it = it;
const plugin = eslintConfig.find((config) => config.plugins?.pharos)?.plugins?.pharos;
const rule = plugin?.rules?.["contracts-imports"];
if (!rule) throw new Error("ESLint configuration must register pharos/contracts-imports");
const tester = new RuleTester({ languageOptions: { parser: tsParser } });
const consumer = resolve("src/consumer.ts");
const contract = resolve("shared/contracts/value.ts");
const fixtureRoot = mkdtempSync(join(tmpdir(), "pharos-eslint-contracts-"));
const contractsLink = join(fixtureRoot, "wire-contracts");
symlinkSync(resolve("shared/contracts"), contractsLink, "dir");
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));

tester.run("pharos/contracts-imports", rule, {
  valid: [
    ...["api-meta", "api-keys", "request-source"].flatMap((subpath) => [
      { code: `import { Value } from "@pharos/contracts/${subpath}";`, filename: consumer },
      { code: `import type { Value } from "@pharos/contracts/${subpath}";`, filename: consumer },
      { code: `export { Value } from "@pharos/contracts/${subpath}";`, filename: resolve("scripts/consumer.ts") },
      { code: `const value = import("@pharos/contracts/${subpath}");`, filename: resolve("worker/src/consumer.ts") },
      { code: `const value = require("@pharos/contracts/${subpath}");`, filename: resolve("functions/consumer.ts") },
      { code: `import Value = require("@pharos/contracts/${subpath}");`, filename: consumer },
      { code: `type Value = import("@pharos/contracts/${subpath}").Value;`, filename: consumer },
    ]),
    { code: 'import { z } from "zod";', filename: contract },
    { code: 'import { Value } from "./api-keys";', filename: contract },
    { code: 'export { Value } from "./api-meta";', filename: contract },
    { code: 'const value = import(`./api-meta`);', filename: contract },
    { code: 'const value = require("./api-meta");', filename: contract },
    { code: 'import { Value } from "../api-meta";', filename: resolve("shared/contracts/internal/value.ts") },
    { code: 'import { Value } from "../contracts-other/value";', filename: consumer },
    { code: 'import { describe } from "vitest"; import { Value } from "@pharos/contracts/api-meta";', filename: resolve("shared/contracts/__tests__/public-api.test.ts") },
  ],
  invalid: [
    ...[
      "@pharos/contracts",
      "@pharos/contracts/private",
      "@pharos/contracts/api-meta/private",
      "@pharos/contracts/api-meta.ts",
      "@pharos/contracts/package.json",
      "@shared/contracts",
      "@shared/contracts/api-meta",
      "@shared/types/../contracts/api-meta",
      "../shared/contracts/api-meta",
      "shared/contracts/api-meta",
      resolve("shared/contracts/api-meta.ts"),
      new URL("../../shared/contracts/api-meta.ts", import.meta.url).href,
    ].flatMap((specifier) => [
      `import type { Value } from ${JSON.stringify(specifier)};`,
      `export { Value } from ${JSON.stringify(specifier)};`,
      `export * from ${JSON.stringify(specifier)};`,
      `const value = import(${JSON.stringify(specifier)});`,
      `const value = require(${JSON.stringify(specifier)});`,
      `import Value = require(${JSON.stringify(specifier)});`,
      `type Value = import(${JSON.stringify(specifier)}).Value;`,
    ]).map((code) => ({ code, filename: consumer, errors: [{ messageId: "public" }] })),
    ...["src/consumer.ts", "worker/src/consumer.ts", "functions/consumer.ts"].flatMap((filename) =>
      ["api-meta.ts", "api-meta", "private/missing.ts"].flatMap((subpath) => {
        const specifier = `${filename.startsWith("worker/") ? "../../" : "../"}node_modules/@pharos/contracts/${subpath}`;
        return [
          `import { Value } from ${JSON.stringify(specifier)};`,
          `export * from ${JSON.stringify(specifier)};`,
          `const value = import(${JSON.stringify(specifier)});`,
          `const value = require(${JSON.stringify(specifier)});`,
          `import Value = require(${JSON.stringify(specifier)});`,
        ].map((code) => ({ code, filename: resolve(filename), errors: [{ messageId: "public" }] }));
      })),
    ...["api-meta.ts", "api-meta", "private/missing.ts"].map((subpath) => ({
      code: `import { Value } from ${JSON.stringify(join(contractsLink, subpath))};`,
      filename: consumer,
      errors: [{ messageId: "public" }],
    })),
    { code: 'const value = import(`@shared/contracts/api-meta`);', filename: consumer, errors: [{ messageId: "public" }] },
    {
      code: 'import { Value } from "../../node_modules/@pharos/contracts/api-meta.ts";',
      filename: contract,
      errors: [{ messageId: "dependency" }],
    },
    { code: 'const value = require(`@pharos/contracts/private`);', filename: consumer, errors: [{ messageId: "public" }] },
    ...[
      "../lib/value", "../types/value", "../data/value", "../../src/value", "../../worker/src/value",
      "@shared/lib/value", "@pharos/contracts/api-meta", "zod/v4", "node:fs", "react",
    ].flatMap((specifier) => [
      `import { Value } from ${JSON.stringify(specifier)};`,
      `export * from ${JSON.stringify(specifier)};`,
      `const value = import(${JSON.stringify(specifier)});`,
      `const value = require(${JSON.stringify(specifier)});`,
    ]).map((code) => ({ code, filename: contract, errors: [{ messageId: "dependency" }] })),
    ...[
      "const value = import(path);",
      "const value = import(`./${name}`);",
      "const value = require(path);",
      "const value = require(`./${name}`);",
    ].map((code) => ({ code, filename: contract, errors: [{ messageId: "dynamic" }] })),
  ],
});

const sharedTypesRule = plugin?.rules?.["shared-types-imports"];
if (!sharedTypesRule) throw new Error("ESLint configuration must register pharos/shared-types-imports");
const sharedTypesFilename = resolve("shared/types/value.ts");

tester.run("pharos/shared-types-imports", sharedTypesRule, {
  valid: [
    { code: 'import { StablecoinListResponseSchema } from "@shared/types/core";', filename: resolve("src/allowed.ts") },
    { code: 'import type { Value } from "@shared/lib/value";', filename: resolve("shared/types/__tests__/value.ts") },
    { code: 'import type { Value } from "../lib/value";', filename: resolve("shared/types/value.test.ts") },
    { code: 'import type { Value } from "./value";', filename: sharedTypesFilename },
    { code: 'import type { Value } from "../../lib-other/value";', filename: sharedTypesFilename },
    { code: 'import { z } from "zod";', filename: resolve("shared/contracts/api-meta.ts") },
    { code: 'import { Value } from "./api-keys";', filename: resolve("shared/contracts/request-source.ts") },
  ],
  invalid: [
    ...[
      'import { StablecoinListResponseSchema, type StablecoinData } from "@shared/types";',
      'import type { StablecoinData } from "@shared/types";',
      'export * from "@shared/types";',
    ].map((code) => ({ code, filename: resolve("src/rejected.ts"), errors: [{ messageId: "broad" }] })),
    ...[
      'import type { PricingSourceKey } from "../lib/pricing-source-registry";',
      'import type { Value } from "@shared/lib/value";',
      'import { Value } from "@shared/lib";',
      'export { Value } from "@shared/lib/value";',
      'export type { Value } from "../lib/value";',
      'export * from "../lib/value";',
    ].map((code) => ({ code, filename: sharedTypesFilename, errors: [{ messageId: "dependency" }] })),
    ...[
      'import type { Value } from "../lib/value";',
      'export { Value } from "@shared/lib/value";',
      'export * from "../lib/value";',
    ].map((code) => ({ code, filename: resolve("shared/contracts/api-meta.ts"), errors: [{ messageId: "dependency" }] })),
  ],
});

const root = resolve(".");
const temporary: string[] = [];

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "pharos-lint-selection-"));
  temporary.push(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  writeFileSync(join(cwd, ".gitignore"), "node_modules\n.cache\n");
  const config = (files: string) => `export default [{ files: ["${files}"], rules: { "no-debugger": "error" } }];\n`;
  writeFileSync(join(cwd, "eslint.config.mjs"), config("**/*.js"));
  writeFileSync(join(cwd, "unchanged invalid.js"), "debugger;\n");
  writeFileSync(join(cwd, "good.js"), "export const good = true;\n");
  writeFileSync(join(cwd, "eslint.typed.config.mjs"), config("**/*.ts"));
  mkdirSync(join(cwd, "shared/lib"), { recursive: true });
  writeFileSync(join(cwd, "shared/lib/bad.ts"), "debugger;\n");
  writeFileSync(join(cwd, "bad.ts"), "debugger;\n");
  git("add", ".");
  git("commit", "-qm", "baseline");
  const base = git("rev-parse", "HEAD").trim();
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"), "dir");
  const run = (args: string[] = [], extraEnv: Record<string, string> = {}) => spawnSync(process.execPath, [
    "--import", join(root, "node_modules/tsx/dist/loader.mjs"),
    join(root, "scripts/ci/run-changed-eslint.ts"), ...args,
  ], { cwd, encoding: "utf8", env: { ...process.env, PR_BASE_SHA: "", PR_HEAD_SHA: "", GITHUB_BASE_SHA: "", GITHUB_HEAD_SHA: "", ...extraEnv } });
  return { cwd, git, base, run };
}

describe("lint:changed CLI selection", () => {
  afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("lints explicit unchanged paths with whitespace despite an empty PR range", () => {
    const { run, base } = fixture();
    const result = run(["--file", "good.js", "--file", "unchanged invalid.js"], { PR_BASE_SHA: base, PR_HEAD_SHA: base });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("no-debugger");
  });

  it("applies the typed config only inside the lint:typed globs", () => {
    const { run, cwd } = fixture();
    for (const spelling of ["shared/lib/bad.ts", "./shared/lib/bad.ts", join(cwd, "shared/lib/bad.ts")]) {
      const result = run(["--typed", "--file", spelling, "--file", "bad.ts"]);
      expect([result.status, result.stdout], spelling).toEqual([1, expect.stringMatching(/1 file\(s\)[^]*no-debugger/)]);
    }
  });

  it("includes untracked and staged invalid files in bare local selection", () => {
    const { cwd, git, run } = fixture();
    writeFileSync(join(cwd, "new invalid.js"), "debugger;\n");
    expect(run().status).toBe(1);
    git("add", "new invalid.js");
    expect(run().status).toBe(1);
    expect(run(["--staged"]).status).toBe(1);
  });
});

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const patterns = readTypedLintPatterns();
const intendedRoots = ["worker/src", "functions", "src/lib", "src/hooks"];

describe("typed lint file scope", () => {
  it.each(intendedRoots)("covers TypeScript and TSX throughout %s", (root) => {
    // Probe both extensions even where the current tree has no TSX source.
    for (const extension of ["ts", "tsx"]) {
      for (const relativePath of [`scope-probe.${extension}`, `nested/scope-probe.${extension}`]) {
        const path = `${root}/${relativePath}`;
        expect(patterns.some((pattern) => matchesGlob(path, pattern)), `Missing typed-lint scope: ${path}`).toBe(true);
      }
    }

    for (const path of globSync(`${root}/**/*.{ts,tsx}`, { cwd: REPO_ROOT })) {
      expect(patterns.some((pattern) => matchesGlob(path, pattern)), `Uncovered typed-lint file: ${path}`).toBe(true);
    }
  });

  it("fails closed without lint:typed globs", () => {
    expect(() => readTypedLintPatterns(resolve(REPO_ROOT, "worker/package.json"))).toThrow(/No typed-lint globs/);
    const quotedConfigOnly = join(mkdtempSync(join(tmpdir(), "pharos-typed-scope-")), "package.json");
    writeFileSync(quotedConfigOnly, JSON.stringify({ scripts: { "lint:typed": "eslint --config \"eslint.typed.config.mjs\"" } }));
    expect(() => readTypedLintPatterns(quotedConfigOnly)).toThrow(/No typed-lint globs/);
  });
});
