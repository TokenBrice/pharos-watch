import { ESLint, RuleTester } from "eslint";
import { describe, expect, it, afterAll, afterEach } from "vitest";
import tsParser from "@typescript-eslint/parser";
import { mkdtempSync, rmSync, symlinkSync, mkdirSync, writeFileSync, globSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, matchesGlob } from "node:path";
import eslintConfig from "../../eslint.config.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { REVIEWED_TIGHTER_ADVISORY_BUDGETS } from "../ci/check-cron-schedule-sync.ts";
import { TIGHTER_ADVISORY_API_KEYS } from "../lib/eslint-rules/freshness-clock.mjs";
import { readTypedLintPatterns } from "../ci/run-changed-eslint.ts";
import { TYPED_LINT_PATTERNS } from "../../eslint.typed.config.mjs";

const eslint = new ESLint({ cache: false, cwd: process.cwd(), overrideConfigFile: "eslint.config.mjs" });
const advisoryEslint = new ESLint({ cache: false, cwd: process.cwd(), overrideConfigFile: "eslint.advisory.config.mjs" });
// DependencyAudit-1 regression: fs-filename is intentionally off globally;
// non-literal-regexp and possible-timing-attacks are disabled on scripts/**
// while unsafe-regex remains active everywhere and all three stay active on runtime paths.
const SECURITY_PROBE = `import { readFileSync } from "node:fs";
const target = process.argv[2] ?? "data.json";
const content = readFileSync(target, "utf8");
const unsafe = /(a+)+$/;
const dynamic = new RegExp(target);
const secret = process.env.PROBE_TOKEN ?? "";
if (secret === content) console.log("match");
console.log(unsafe, dynamic);
`;
const RUNTIME_SECURITY_RULES = ["unsafe-regex", "non-literal-regexp", "possible-timing-attacks"].map((r) => `security/detect-${r}`);
const SCRIPTS_DISABLED_SECURITY_RULES = ["non-literal-regexp", "possible-timing-attacks"].map((r) => `security/detect-${r}`);
const UNSAFE_RULES = ["assignment", "member-access", "call", "argument", "return"].map((r) => `@typescript-eslint/no-unsafe-${r}`);
const UNSAFE_EXTERNAL_DATA = `const consume = (value: string): number => value.length;
export function decode(raw: string) { const payload = JSON.parse(raw); consume(payload); payload.value; payload.run(); return payload; }`;
const REVIEWED_UNKNOWN_DECODER = `export function decode(raw: string): string {
  const payload: unknown = JSON.parse(raw);
  if (typeof payload !== "object" || payload === null || !("value" in payload) || typeof payload.value !== "string") throw new TypeError("bad");
  return payload.value;
}`;

describe("ESLint config ratchets", () => {

  it("registers inherited React Hooks rules for frontend CommonJS sources and scopes React/Next off worker and scripts", async () => {
    const frontendConfig = await eslint.calculateConfigForFile("src/__commonjs-probe.cjs");
    expect(frontendConfig.plugins["react-hooks"]).toBeDefined();
    expect(frontendConfig.rules["react-hooks/preserve-manual-memoization"][0]).toBe(2);

    for (const nonFrontend of ["scripts/__commonjs-probe.cjs", "scripts/ci/__probe.ts", "worker/src/api/__probe.ts", "worker/src/api/og.tsx"]) {
      const config = await eslint.calculateConfigForFile(nonFrontend);
      expect(config.rules["react-hooks/preserve-manual-memoization"]).toBeUndefined();
      expect(config.rules["react/jsx-key"]).toBeUndefined();
      expect(config.rules["@next/next/no-html-link-for-pages"]).toBeUndefined();
      expect(config.rules["jsx-a11y/alt-text"]).toBeUndefined();
    }
  });

  it("ignores arbitrary-extension TypeScript declaration stubs (*.d.*.ts)", async () => {
    expect(await eslint.isPathIgnored("shared/data/stablecoins/coins.generated.d.json.ts")).toBe(true);
    expect(await eslint.isPathIgnored("data/ai-summaries.d.json.ts")).toBe(true);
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
  ])("enforces scoped security rules while disabling fs-filename: %s", async (filePath) => {
    const [result] = await eslint.lintText(SECURITY_PROBE, { filePath });
    const ruleIds = result.messages.map((message) => message.ruleId);
    expect(ruleIds).not.toContain("security/detect-non-literal-fs-filename");
    if (filePath.startsWith("scripts/")) {
      expect(ruleIds).toContain("security/detect-unsafe-regex");
      for (const disabled of SCRIPTS_DISABLED_SECURITY_RULES) expect(ruleIds).not.toContain(disabled);
    } else {
      expect(ruleIds).toEqual(expect.arrayContaining(RUNTIME_SECURITY_RULES));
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
    const errors = async (code: string) => (await typedEslint.lintText(code, { filePath }))[0]!.messages
      .filter((message) => message.severity === 2).map((message) => message.ruleId);
    expect(await errors(UNSAFE_EXTERNAL_DATA)).toEqual(expect.arrayContaining(UNSAFE_RULES));
    expect(await errors(REVIEWED_UNKNOWN_DECODER)).toEqual([]);
  }, 60_000);

  const guard = 'typeof p === "object" && p !== null && !Array.isArray(p)';
  function probes(rule: string, defaultPath: string, rows: [name: string, source: string, count: number, filePath?: string][]) {
    return rows.map(([name, source, count, filePath = defaultPath]) => ({ rule, name, source, count, filePath }));
  }

  const component = "src/components/__probe.tsx";
  const cron = "worker/src/cron/__probe.ts";
  const styleProbes = [
    ...probes("pharos/no-dynamic-tailwind-classes", component, [
      ["interpolation", 'const A = <div className={cn(`hover:bg-${color}`, `text-${size}`, `border-${tone}`)} />;', 3],
      ["complete tokens", 'const A = <span className={`text-muted-foreground${ok ? " font-bold" : ""}`} />;', 0],
      ["static map", 'const A = <div className={ok ? "bg-success" : "bg-danger"} />;', 0],
    ]),
    ...probes("pharos/require-escape-reason", "shared/lib/__escape-fixture.ts", [
      ["unjustified eslint-disable", "// eslint-disable-next-line no-console\nconsole.log(1);", 1],
      ["short eslint-disable reason", "// eslint-disable-next-line no-console -- short\nconsole.log(1);", 1],
      ["justified eslint-disable", "// eslint-disable-next-line no-console -- operational CLI output\nconsole.log(1);", 0],
      ["block eslint-disable without reason", "/* eslint-disable no-console */\nconsole.log(1);", 1],
      ["blanket block eslint-disable without reason", "/* eslint-disable */\nconsole.log(1);", 1],
      ["blanket line eslint-disable without reason", "console.log(1); // eslint-disable-line", 1],
      ["self-targeted block eslint-disable", "/* eslint-disable pharos/require-escape-reason */\nconsole.log(1);", 1],
      ["self-targeted line eslint-disable", "console.log(1); // eslint-disable-line pharos/require-escape-reason", 1],
      ["self-targeted inline eslint config off", "/* eslint pharos/require-escape-reason: 'off' */\nconsole.log(1);", 1],
      ["self-targeted disable even with reason", "/* eslint-disable pharos/require-escape-reason -- trying to bypass */\nconsole.log(1);", 1],
      ["json-escaped inline eslint config off", '/* eslint "pharos\\/no-fail-open-reads": "\\u006fff" */\nconsole.log(1);', 1],
      ["json-escaped self-disable with reason", '/* eslint "pharos\\/require-escape-reason": 0 -- trying to bypass */\nconsole.log(1);', 1],
      ["numeric -0 inline eslint config", "/* eslint no-console: -0 */\nconsole.log(1);", 1],
      ["jsx inside .js file with blanket disable", "/* eslint-disable */\nexport const C = () => <div />;", 1, "src/components/__jsx-escape.js"],
      ["blanket disable hiding short SAFETY", "/* eslint-disable -- broad justification */\n// SAFETY: short\nconst q = 1;", 1],
      ["short SAFETY reason", "// SAFETY: short\nconst q = 1;", 1],
      ["justified SAFETY reason", "// SAFETY: closed union of static table names\nconst q = 1;", 0],
      ["short pharos-allow reason", "// pharos-allow-fail-open: bad\nconst q = 1;", 1],
      ["justified pharos-allow reason", "// pharos-allow-fail-open: bounded recovery default\nconst q = 1;", 0],
      ["test file exempt", "// eslint-disable-next-line no-console\nconsole.log(1);", 0, "shared/lib/__tests__/__escape-fixture.test.ts"],
    ]),
    ...probes("pharos/no-raw-table", component, [["table", "const a = <table/>;", 1]]),
    ...probes("pharos/no-bare-details", component, [
      ["component details", "const a = <details/>;", 1],
      ["route details", "const a = <details/>;", 1, "src/app/__probe.tsx"],
      ["replacement at a baselined wrapper path", "const a = <details/>;", 1, "src/components/disclosure-panel.tsx"],
    ]),
    ...probes("pharos/no-math-random", component, [["random", "Math.random();", 1]]),
    ...probes("pharos/require-polling-window", "src/hooks/use-fixture.ts", [
      ["raw times", "useQuery({staleTime: 30_000, refetchInterval: 60 * 1000});", 2],
      ["colocated app hook raw times", "useQuery({staleTime: 30_000, refetchInterval: 60 * 1000});", 2, "src/app/chains/[chain]/use-fixture.ts"],
      ["colocated component hook raw times", "useQuery({staleTime: 30_000, refetchInterval: 60 * 1000});", 2, "src/components/yield/use-fixture.ts"],
      ["derived", "useQuery({...getPollingWindow(interval)});", 0],
    ]),
    ...probes("pharos/no-nullable-supply-zero-fallback", "src/lib/a.ts", [
      ["historical and current", "const a = getPrevMonthRawOrNull(c) ?? 0, b = supply.getCirculatingRawOrNull(c) ?? 0;", 2],
    ]),
    ...probes("pharos/no-worker-module-env", cron, [
      ["env capture", "let cache; function run(env) {cache = env; return process.env.KEY;}", 2],
      ["per request", "function run(env) {const key = env.KEY; return key;}", 0],
    ]),
    ...probes("pharos/require-cron-result-helper", cron, [
      ["raw results", 'function run(){return {status:"error"}} const f = () => ({status:"degraded"});', 2],
      ["helper", 'const f = () => createCronResult({status:"degraded",metadata:{reason:"missing"}});', 0],
    ]),
    ...probes("pharos/no-unbounded-worker-fanout", "worker/src/lib/x.ts", [
      ["worker map", "Promise.all(rows.map(fetch)); Promise.all([f(), g()]);", 1],
    ]),
    ...probes("pharos/no-dynamic-shared-alias", "shared/lib/a.mts", [
      ["dynamic", 'void import("@shared/lib/b");', 1],
      ["static expression", 'void import("@shared/" + "lib/b");', 1, "shared/lib/a.cts"],
    ]),
    ...probes("no-restricted-imports", "shared/lib/safety-score-v9/score.ts", [
      ["composed scoring boundaries", 'import "./documentation"; import "@shared/lib/x"; import "worker/src/x";', 3],
      ["shared mts", 'import "@shared/lib/x";', 1, "shared/lib/a.mts"],
    ]),
    ...probes("no-restricted-syntax", "src/app/layout.tsx", [
      ["composed layout", 'const A = <script/>; fetch("/api/a");', 2],
    ]),
    ...probes("pharos/no-bare-frost-blue-text", "src/components/__frost-fixture.tsx", [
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
    ]),
    ...([
      ["Worker guard and parser copies", 4, "worker/src/lib/__helper-copy-fixture.ts"],
      ["frontend guard copy", 2, "src/lib/__helper-copy-fixture.ts"],
      ["canonical guards pass", 0, "shared/lib/type-guards.ts"],
      ["shared/types local guards pass", 0, "shared/types/__helper-copy-fixture.ts"],
      ["shared/contracts guards pass", 0, "shared/contracts/__helper-copy-fixture.ts"],
      ["canonical parsers pass", 2, "worker/src/lib/json-parse.ts"],
      ["evaluator policy rejects helper copies", 2, "shared/lib/safety-score-v9/policy.ts"],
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
    ...probes("pharos/no-fail-open-reads", "worker/src/lib/__f.ts", [
      ["G1-a/b/c/e", 'export const a = tryParseJson(x) ?? {}, b = parseJsonObject(x) || [], c = parseJsonStringArray(x), r = fetch(u, { redirect: "error" as const }), g = (p: Promise<number>) => p.catch(() => 0); export function f() { try { return 1; } catch { return []; } }', 6],
      ["G1-b ok", "export const c = parseJsonStringArray(x);", 0, "worker/src/lib/json-parse.ts"],
      ["G1-c ok", "function hasInvalid() { try { return 0; } catch { return true; } } export const x = xs.some(() => { try { return 0; } catch { return true; } });", 0],
      ["G1-d ui", 'export const s = formatCurrency(v ?? 0), g = r ?? "NR";', 2, "src/lib/__f.ts"],
      ["G1-d prose", 'export const s = x ?? "None", g = y ?? "NR";', 0, "worker/src/cron/daily-digest/__f.ts"],
      ["G1 functions", 'export const a = tryParseJson(x) ?? {}, r = fetch(u, { redirect: "error" });', 2, "functions/__f.ts"],
      ["G1-e shared", 'fetch(u, { redirect: "error" });', 1, "shared/lib/__f.ts"],
      ["G1 allow", "// pharos-allow-fail-open: bounded default\nexport const a = tryParseJson(x) ?? {};\n// pharos-allow-fail-open: bad\nexport const b = parseJsonObject(x) ?? {};", 1],
    ]),
    ...probes("pharos/freshness-clock-hygiene", "worker/src/cron/__g2.ts", [
      ["G2 clamp/advisory/header + allow", 'const a=Math.max(0,nowSec-r.updatedAt),b=Math.max(0,observedAt-prevObservedAt),c=Math.max(0,Date.now()-startedAtMs),e=API_FRESHNESS_MAX_AGE_SEC.stablecoins,f=API_FRESHNESS_MAX_AGE_SEC["mintBurnEvents"];\n// pharos-allow-freshness-clamp: telemetry\nconst d=Math.max(0,nowSec-q.createdAt),g=API_FRESHNESS_MAX_AGE_SEC.mintBurnEvents,i=API_FRESHNESS_MAX_AGE_SEC["mintBurnEvents"],h={"X-Data-Freshness":"stale"};', 4],
      ["G2 trailing waiver on prev line rejects clamp", "const prev = 1; // pharos-allow-freshness-clamp: telemetry display only\nconst age = Math.max(0, nowSec - row.updatedAt);", 1],
      ["G2 trailing waiver on prev line rejects advisory", "const prev = 1; // pharos-allow-freshness-clamp: telemetry display only\nconst max = API_FRESHNESS_MAX_AGE_SEC.stablecoins;", 1],
      ["G2 standalone leading waiver allows clamp", "const prev = 1;\n// pharos-allow-freshness-clamp: telemetry display only\nconst age = Math.max(0, nowSec - row.updatedAt);", 0],
      ["G2 standalone leading waiver allows advisory", "const prev = 1;\n// pharos-allow-freshness-clamp: telemetry display only\nconst max = API_FRESHNESS_MAX_AGE_SEC.stablecoins;", 0],
      ["G2 header set/append", 'headers.set("X-Data-Freshness", "stale"); headers.append("x-data-freshness", "STALE");', 2],
      ["G2 frontend clamp", "export const age = Math.max(0, nowSec - row.updatedAt);", 1, "src/lib/__g2.ts"],
      ["G2 frontend advisory ok", "export const max = API_FRESHNESS_MAX_AGE_SEC.stablecoins;", 0, "src/lib/__g2.ts"],
      ["G2 api advisory ok", "export const max = API_FRESHNESS_MAX_AGE_SEC.stablecoins;", 0, "worker/src/api/__g2.ts"],
      ["G2 canonical freshness authority ok", "export const age = Math.max(0, nowSec - row.updatedAt);", 0, "shared/lib/api-freshness-age.ts"],
      ["G2 evaluator exit rejects freshness clamps", "export const age = Math.max(0, nowSec - row.updatedAt);", 1, "worker/src/lib/safety-score-v9/fact-set-exit.ts"],
      ["G2 canonical stale header ok", 'export const h = { "X-Data-Freshness": "stale" };', 0, "worker/src/lib/api-freshness-headers.ts"],
      ["G2 test exempt", 'export const age = Math.max(0, nowSec - row.updatedAt), h = { "X-Data-Freshness": "stale" };', 0, "worker/src/cron/__tests__/__g2.test.ts"],
    ]),
    ...probes("pharos/no-unbounded-worker-fanout", "worker/src/cron/reserve-adapters/__fan-out-fixture.ts", [
      ["dynamic map and spread fan-outs", "export const f = (xs: number[]) => [Promise.all(xs.map(async (x) => x)), Promise.all([g(), ...xs.map(async (x) => x)])];", 2],
      ["fixed tuple and bounded map pass", "export const f = (xs: number[]) => [Promise.all([g(), h()]), mapWithConcurrency(xs, 4, async (x) => x)];", 0],
    ]),
    ...probes("no-restricted-syntax", "worker/src/cron/reserve-adapters/__fan-out-fixture.ts", [
      ["/api/ literal guard retained", 'export const r = fetch("/api/stablecoins");', 1],
      ["other cron passes", "export const f = (xs: number[]) => Promise.all(xs.map(async (x) => x));", 0, "worker/src/cron/__fan-out-fixture.ts"],
    ]),
  ];

  // OD-4: the 6 purely aesthetic UI rules live in eslint.advisory.config.mjs as non-blocking warnings.
  const advisoryProbes = [
    ...probes("pharos/no-mono-uppercase-label", component, [
      ["heading", 'const A = <h2 className="uppercase font-mono"/>;', 1],
      ["figure", 'const A = <span className="uppercase font-mono">USD</span>;', 0],
    ]),
    ...probes("pharos/no-raw-svg", component, [["svg", "const a = <svg/>;", 1]]),
    ...probes("pharos/no-raw-palette-colour", "src/components/__state-colour-fixture.tsx", [
      ["text pair", 'export const A = () => <p className="text-amber-700 dark:text-amber-400">x</p>;', 2],
      ["opacity tint", 'export const c = "bg-red-500/10 border-red-500/30";', 2],
      ["arbitrary opacity", 'export const c = "bg-amber-500/[0.06]";', 1],
      ["side border", 'export const c = "border-l-sky-500/70";', 1],
      ["important", 'export const c = "!fill-rose-400 text-emerald-700!";', 2],
      ["neutral hue", 'export const c = "text-slate-700";', 1],
      ["template chunk", "export const c = `hover:${'x'} bg-emerald-500 px-2`;", 1],
      ["route file", 'export const c = "text-red-700";', 1, "src/app/__state-colour-fixture.tsx"],
      ["lib class constant", 'export const c = "text-red-700";', 1, "src/lib/__state-colour-fixture.ts"],
    ]),
    ...probes("pharos/no-arbitrary-text-px", "src/components/__type-scale-fixture.tsx", [
      ["plain", 'export const A = () => <p className="text-[11px]">x</p>;', 1],
      ["variant", 'export const A = () => <p className="sm:text-[10.5px]">x</p>;', 1],
      ["leading important", 'export const A = () => <p className="!text-[11px]">x</p>;', 1],
      ["variant important", 'export const A = () => <p className="md:!text-[11px]">x</p>;', 1],
      ["trailing important", 'export const A = () => <p className="text-[11px]!">x</p>;', 1],
      ["arbitrary variant", "export const c = `[&_h2]:text-[10px] font-medium`;", 1],
      ["route file", 'export const c = "text-[12px]";', 1, "src/app/__type-scale-fixture.tsx"],
      ["lib class constant", 'export const c = "text-[11px]";', 1, "src/lib/__type-scale-fixture.ts"],
    ]),
    ...probes("pharos/no-arbitrary-z-index", "src/components/__z-index-fixture.tsx", [
      ["arbitrary", 'export const A = () => <p className="z-[100]">x</p>;', 1],
      ["arbitrary variant", 'export const A = () => <p className="sm:z-[5]">x</p>;', 1],
      ["important", 'export const A = () => <p className="!z-[70]">x</p>;', 1],
      ["numeric above 10", 'export const A = () => <p className="fixed z-50">x</p>;', 1],
      ["variant numeric above 10", "export const c = `sm:z-20 flex`;", 1],
      ["route file", 'export const c = "z-40";', 1, "src/app/__z-index-fixture.tsx"],
    ]),
    ...probes("pharos/no-arbitrary-radius", "src/components/__radius-fixture.tsx", [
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
    ]),
  ];

  it.each(styleProbes)("$rule rejects $name", async ({ rule, source, count, filePath }) => {
    const [result] = await eslint.lintText(source, { filePath });
    expect(result.messages.filter((message) => message.ruleId === rule)).toHaveLength(count);
  });

  it("keeps pharos/freshness-clock-hygiene advisory keys synced with REVIEWED_TIGHTER_ADVISORY_BUDGETS", () => {
    expect([...TIGHTER_ADVISORY_API_KEYS].sort()).toEqual(
      Object.values(REVIEWED_TIGHTER_ADVISORY_BUDGETS).map((entry) => entry.apiFreshnessKey).sort(),
    );
  });

  it.each(advisoryProbes)("$rule warns in advisory config without blocking PR lint ($name)", async ({ rule, source, count, filePath }) => {
    const [blocking] = await eslint.lintText(source, { filePath });
    expect(blocking.messages.filter((message) => message.ruleId === rule)).toEqual([]);
    const [advisory] = await advisoryEslint.lintText(source, { filePath });
    const hits = advisory.messages.filter((message) => message.ruleId === rule);
    expect(hits).toHaveLength(count);
    for (const hit of hits) expect(hit.severity).toBe(1);
  });
});

RuleTester.describe = describe;
RuleTester.it = it;
const plugin = eslintConfig.find((config) => config.plugins?.pharos)?.plugins?.pharos;
const pharos = (name: string) => plugin?.rules?.[name] ?? expect.fail(`ESLint configuration must register pharos/${name}`);
const at = (filename: string, ...codes: string[]) => codes.map((code) => ({ code, filename: resolve(filename) }));
const bad = (messageId: string, filename: string, ...codes: string[]) =>
  at(filename, ...codes).map((c) => ({ ...c, errors: [{ messageId }] }));
const forms = (specifiers: string[], ...templates: string[]) =>
  specifiers.flatMap((s) => templates.map((t) => t.replace("$", JSON.stringify(s))));
const [IMPORT, TYPE, EXPORT, STAR, DYNAMIC, REQUIRE, EQUALS, TYPEOF] = [
  "import { Value } from $;", "import type { Value } from $;", "export { Value } from $;", "export * from $;",
  "const value = import($);", "const value = require($);", "import Value = require($);", "type Value = import($).Value;",
];
const tester = new RuleTester({ languageOptions: { parser: tsParser } });
const consumer = resolve("src/consumer.ts");
const contract = resolve("shared/contracts/value.ts");
const fixtureRoot = mkdtempSync(join(tmpdir(), "pharos-eslint-contracts-"));
const contractsLink = join(fixtureRoot, "wire-contracts");
symlinkSync(resolve("shared/contracts"), contractsLink, "dir");
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));
const contractFiles = ["api-meta.ts", "api-meta", "private/missing.ts"];

tester.run("pharos/contracts-imports", pharos("contracts-imports"), {
  valid: [
    ...["api-meta", "api-keys", "request-source"].flatMap((subpath) => {
      const s = [`@pharos/contracts/${subpath}`];
      return [...at(consumer, ...forms(s, IMPORT, TYPE, EQUALS, TYPEOF)), ...at("scripts/consumer.ts", ...forms(s, EXPORT)),
        ...at("worker/src/consumer.ts", ...forms(s, DYNAMIC)), ...at("functions/consumer.ts", ...forms(s, REQUIRE))];
    }),
    ...at(contract, 'import { z } from "zod";', 'import { Value } from "./api-keys";', 'export { Value } from "./api-meta";',
      "const value = import(`./api-meta`);", 'const value = require("./api-meta");'),
    ...at("shared/contracts/internal/value.ts", 'import { Value } from "../api-meta";'),
    ...at(consumer, 'import { Value } from "../contracts-other/value";'),
    ...at("shared/contracts/__tests__/public-api.test.ts", 'import { describe } from "vitest"; import { Value } from "@pharos/contracts/api-meta";'),
  ],
  invalid: [
    ...bad("public", consumer, ...forms([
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
    ], TYPE, EXPORT, STAR, DYNAMIC, REQUIRE, EQUALS, TYPEOF)),
    ...["src/consumer.ts", "worker/src/consumer.ts", "functions/consumer.ts"].flatMap((filename) => bad("public", filename, ...forms(
      contractFiles.map((subpath) => `${filename.startsWith("worker/") ? "../../" : "../"}node_modules/@pharos/contracts/${subpath}`),
      IMPORT, STAR, DYNAMIC, REQUIRE, EQUALS))),
    ...bad("public", consumer, ...forms(contractFiles.map((subpath) => join(contractsLink, subpath)), IMPORT),
      "const value = import(`@shared/contracts/api-meta`);", "const value = require(`@pharos/contracts/private`);"),
    ...bad("dependency", contract, 'import { Value } from "../../node_modules/@pharos/contracts/api-meta.ts";', ...forms([
      "../lib/value", "../types/value", "../data/value", "../../src/value", "../../worker/src/value",
      "@shared/lib/value", "@pharos/contracts/api-meta", "zod/v4", "node:fs", "react",
    ], IMPORT, STAR, DYNAMIC, REQUIRE)),
    ...bad("dynamic", contract, "const value = import(path);", "const value = import(`./${name}`);",
      "const value = require(path);", "const value = require(`./${name}`);"),
  ],
});

tester.run("pharos/shared-types-imports", pharos("shared-types-imports"), {
  valid: [
    ...at("src/allowed.ts", 'import { StablecoinListResponseSchema } from "@shared/types/core";'),
    ...at("shared/types/__tests__/value.ts", 'import type { Value } from "@shared/lib/value";'),
    ...at("shared/types/value.test.ts", 'import type { Value } from "../lib/value";'),
    ...at("shared/types/value.ts", 'import type { Value } from "./value";', 'import type { Value } from "../../lib-other/value";'),
    ...at("shared/contracts/api-meta.ts", 'import { z } from "zod";'),
    ...at("shared/contracts/request-source.ts", 'import { Value } from "./api-keys";'),
  ],
  invalid: [
    ...bad("broad", "src/rejected.ts", 'import { StablecoinListResponseSchema, type StablecoinData } from "@shared/types";',
      'import type { StablecoinData } from "@shared/types";', 'export * from "@shared/types";'),
    ...bad("dependency", "shared/types/value.ts",
      'import type { PricingSourceKey } from "../lib/pricing-source-registry";',
      'import type { Value } from "@shared/lib/value";',
      'import { Value } from "@shared/lib";',
      'export { Value } from "@shared/lib/value";',
      'export type { Value } from "../lib/value";',
      'export * from "../lib/value";'),
    ...bad("dependency", "shared/contracts/api-meta.ts",
      'import type { Value } from "../lib/value";', 'export { Value } from "@shared/lib/value";', 'export * from "../lib/value";'),
  ],
});

// ADR-2 boundary rules (scripts/lib/eslint-rules/architecture.mjs).
tester.run("pharos/require-shared-alias", pharos("require-shared-alias"), {
  valid: at("src/a/b.ts", 'import x from "@shared/lib/x";', 'import x from "../lib/x";'),
  invalid: [
    ...bad("alias", "src/a.ts", ...forms(["../shared/lib/x"], IMPORT, DYNAMIC, REQUIRE, EQUALS, TYPEOF)),
    ...bad("alias", "worker/src/a.ts", 'export * from "../../shared/lib/x";'),
  ],
});
tester.run("pharos/frontend-dynamic-import-boundaries", pharos("frontend-dynamic-import-boundaries"), {
  valid: at("src/a.ts", ...forms(["./x"], DYNAMIC, REQUIRE, TYPEOF), 'import x from "../worker/src/x";'),
  invalid: bad("worker", "scripts/a.ts", ...forms(["../worker/src/x"], DYNAMIC, REQUIRE, EQUALS, TYPEOF), 'import("worker/src/lib/x");'),
});
const lib = "worker/src/lib/a.ts";
tester.run("pharos/worker-import-boundaries", pharos("worker-import-boundaries"), {
  valid: [
    ...at("worker/src/lib/__tests__/a.test.ts", 'import { x } from "../../cron/x";'),
    ...at("worker/src/api/__tests__/a.test.ts", 'import { x } from "../../cron/x";'),
  ],
  invalid: [
    ...bad("workerFrontend", lib, ...forms(["@/lib/x"], IMPORT, REQUIRE, TYPEOF)),
    ...bad("apiCron", "worker/src/api/a.ts", 'import { x } from "../cron/x";'),
    ...bad("apiCron", "worker/src/cron/a.ts", 'import type { X } from "../api/x";'),
    ...bad("libCron", lib, ...forms(["../cron/x"], TYPE, TYPEOF),
      'import { type X } from "../cron/x";', 'export type { X } from "../cron/x";', 'import type C = require("../cron/x");',
      'import { x, type Y } from "../cron/x";', 'export { x } from "../cron/x";',
      'export * from "../cron/x";', 'const x = import("../cron/x");', 'import "../cron/x";', 'require("../cron/x");',
      'const y = import("../cron/" + "sync-redemption-backstops");', 'const z = import(`../cron/${"x"}`);'),
  ],
});
tester.run("pharos/no-zero-coercing-supply-helpers", pharos("no-zero-coercing-supply-helpers"), {
  valid: at("src/a.ts", "getPrevMonthRawOrNull(c);", 'supply["getPrevDayRawOrNull"](c);'),
  invalid: ["getCirculatingRaw", "getPrevDayRaw", "getPrevWeekRaw", "getPrevMonthRaw", "sumPegBuckets"]
    .flatMap((n) => bad("unavailable", "src/a.ts", `${n}(c);`, `supply["${n}"](c);`)),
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
    expect(result.stdout).toContain("unchanged invalid.js");
    expect(result.stdout).toContain("no-debugger");
  });

  it("applies the typed config only inside the lint:typed globs", () => {
    const { run, cwd } = fixture();
    for (const spelling of ["shared/lib/bad.ts", "./shared/lib/bad.ts", join(cwd, "shared/lib/bad.ts")]) {
      const result = run(["--typed", "--file", spelling, "--file", "bad.ts"]);
      expect(result.stdout).toContain(join(cwd, "shared/lib/bad.ts"));
      expect([result.status, result.stdout], spelling).toEqual([1, expect.stringMatching(/1 file\(s\)[^]*no-debugger/)]);
    }
  });

  it("includes untracked and staged invalid files in bare local selection", () => {
    const { cwd, git, run } = fixture();
    writeFileSync(join(cwd, "new invalid.js"), "debugger;\n");
    expect(run()).toMatchObject({ status: 1, stdout: expect.stringContaining("new invalid.js") });
    git("add", "new invalid.js");
    expect(run()).toMatchObject({ status: 1, stdout: expect.stringContaining("new invalid.js") });
    expect(run(["--staged"])).toMatchObject({ status: 1, stdout: expect.stringContaining("new invalid.js") });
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

  it("keeps shared TYPED_LINT_PATTERNS synced with package.json lint:typed globs", () => {
    expect([...TYPED_LINT_PATTERNS]).toEqual(patterns);
  });

  it("fails closed without lint:typed globs", () => {
    expect(() => readTypedLintPatterns(resolve(REPO_ROOT, "worker/package.json"))).toThrow(/No typed-lint globs/);
    const quotedConfigOnly = join(mkdtempSync(join(tmpdir(), "pharos-typed-scope-")), "package.json");
    writeFileSync(quotedConfigOnly, JSON.stringify({ scripts: { "lint:typed": "eslint --config \"eslint.typed.config.mjs\"" } }));
    expect(() => readTypedLintPatterns(quotedConfigOnly)).toThrow(/No typed-lint globs/);
  });
});
