import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { scanForUnusedCode } from "../ci/check-unused-code";
import { describe, expect, it, vi, afterEach } from "vitest";
import { findThreats } from "../ci/check-safe-browsing";
import {
  collectScriptEntrypointErrors,
} from "../ci/check-script-entrypoints.ts";
import { createTempRepoTracker } from "./helpers/test-state";

const CHECKER = resolve(process.cwd(), "scripts/ci/check-unused-code.ts");
const TSX_LOADER = resolve(process.cwd(), "node_modules/tsx/dist/loader.mjs");

const unusedFixtures = createTempRepoTracker("pharos-unused-code");
afterEach(unusedFixtures.cleanup);

/** The scanner resolves aliases from `vitest.config.ts` and audits the allowlist, so fixtures supply both. */
const SCAFFOLD: Record<string, string> = {
  "vitest.config.ts":
    'import path from "node:path";\n' +
    "export default {\n" +
    "  resolve: {\n" +
    "    alias: {\n" +
    '      "@": path.resolve(__dirname, "src"),\n' +
    '      "@shared": path.resolve(__dirname, "shared"),\n' +
    "    },\n" +
    "  },\n" +
    "};\n",
  "src/test/setup.ts": "export {};\n",
  "shared/data/safety-score-v9/evaluation-build-manifest-v1.ts":
    "export const SAFETY_SCORE_V9_EVALUATION_BUILD_MANIFEST = { id: 1 };\n",
  "src/components/chart-primitives/data-table.tsx": "export const ChartDataTable = 1;\n",
};

function writeFixture(
  files: Record<string, string>,
  scaffold: Record<string, string> = SCAFFOLD,
): string {
  const workspace = unusedFixtures.makeRoot();
  for (const [relativePath, contents] of Object.entries({ ...scaffold, ...files })) {
    const absolute = join(workspace, relativePath);
    mkdirSync(resolve(absolute, ".."), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return workspace;
}

/** Scan a fixture in-process: the CLI's pipeline, without a child process per case. */
function runChecker(
  files: Record<string, string>,
  args: string[] = [],
  scaffold: Record<string, string> = SCAFFOLD,
): { status: number; output: string } {
  return scanForUnusedCode({ root: writeFixture(files, scaffold), argv: args });
}

/** The suite's single real-process invocation: it spawns the actual CLI. */
function runCheckerCli(
  files: Record<string, string>,
  args: string[] = [],
  scaffold: Record<string, string> = SCAFFOLD,
): { status: number; output: string } {
  const root = writeFixture(files, scaffold);
  try {
    const output = execFileSync(process.execPath, ["--import", TSX_LOADER, CHECKER, ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
  }
}

describe("check-unused-code export resolution", () => {
  it("credits a named use that reaches the declaring module through a wildcard re-export", () => {
    // `used` is imported from the barrel, never from its declaring module. The
    // scan must follow `export *` back to the owner, while the sibling export
    // that nothing imports is still reported.
    const { status, output } = runCheckerCli({
      "shared/owner.ts": "export const used = 1;\nexport const neverImported = 2;\n",
      "shared/barrel.ts": 'export * from "./owner";\n',
      "src/app/page.tsx": 'import { used } from "../../shared/barrel";\nexport const entry = used;\n',
    });

    expect(output).toContain("shared/owner.ts :: neverImported");
    expect(output).not.toContain("shared/owner.ts :: used");
    expect(status).toBe(1);
  });

  it("credits package-consumed exports without exempting unused workspace exports", () => {
    const { status, output } = runChecker({
      "package.json": JSON.stringify({ workspaces: ["shared/local", "worker"] }),
      "shared/local/package.json": JSON.stringify({
        name: "@fixture/local", exports: { "./public": "./public.ts" },
      }),
      "worker/package.json": JSON.stringify({ name: "stablecoin-api" }),
      "shared/local/public.ts": "export const used = 1;\nexport const neverImported = 2;\n",
      "src/app/page.tsx": 'import { used } from "@fixture/local/public";\n' +
        'import "ordinary-third-party";\nimport "stablecoin-api/private";\nexport default function Page() { return used; }\n',
    }, ["--skip-allowlist-audit"], { "vitest.config.ts": SCAFFOLD["vitest.config.ts"] });

    expect(output).toContain("shared/local/public.ts :: neverImported");
    expect(output).not.toContain("shared/local/public.ts :: used");
    expect(output).not.toContain("shared/local/public.ts (");
    expect(status).toBe(1);
  });

  it("does not silently externalize an unexported workspace subpath", () => {
    expect(() => runChecker({
      "package.json": JSON.stringify({ workspaces: ["shared/local"] }),
      "shared/local/package.json": JSON.stringify({
        name: "@fixture/local", exports: { "./public": "./public.ts" },
      }),
      "shared/local/public.ts": "export const value = 1;\n",
      "src/app/page.tsx": 'import { value } from "@fixture/local/private";\nexport default function Page() { return value; }\n',
    }, ["--skip-allowlist-audit"])).toThrow(/Unresolved workspace export @fixture\/local\/private/);
  });

});

describe("check-unused-code production reachability", () => {
  const minimalScaffold = { "vitest.config.ts": SCAFFOLD["vitest.config.ts"] };
  const skipAudit = ["--skip-allowlist-audit"];

  it("reports test-only exports as informational with 0-local-use count and keeps namespace details opt-in", () => {
    const root = writeFixture({
      "src/app/page.ts": 'import * as ns from "@/lib/a"; import { prod } from "@/lib/b"; consume(ns, prod);',
      "src/lib/a.ts": "export const a = 1;",
      "src/lib/b.ts": "export const seam = 1;\nexport const zeroLocal = 2;\nexport const prod = seam + 1;\n",
      "src/lib/__tests__/b.test.ts": 'import { seam, zeroLocal } from "../b";\nexport const check = [seam, zeroLocal];\n',
    }, minimalScaffold);
    const scan = (...args: string[]) => scanForUnusedCode({
      root, argv: [...skipAudit, ...args], io: { out: vi.fn(), err: vi.fn() },
    });
    expect(scan()).toMatchObject({
      status: 0,
      output: expect.stringContaining("Test-only exports (informational): 2 total, 1 declared with 0 local uses."),
    });
    expect(scan().output).not.toContain(" -> ");
    expect(scan("--verbose").output).toContain("src/app/page.ts -> src/lib/a.ts");
    expect(JSON.parse(scan("--json").output)).toMatchObject({
      status: 0,
      testOnlyExportCount: 2,
      zeroLocalUseTestOnlyCount: 1,
    });
    expect(scan("--help")).toMatchObject({ status: 0, output: expect.stringContaining("Usage:") });
    expect(() => scan("--bogus")).toThrow();
  });

  it("resolves local export aliases and ignores shadowed parameters/locals in zero-local-use counts", () => {
    const root = writeFixture({
      "src/app/page.ts": 'import { prod, ProdChild, ExprChild, type RuntimeSchemaType } from "@/lib/seams"; export const out = [prod(1), ProdChild, ExprChild]; export type OutType = RuntimeSchemaType;',
      "src/lib/seams.ts": [
        "const internalUsed = 10;",
        "const internalUnused = 20;",
        "class InternalBase {}",
        "export { internalUsed as usedAlias, internalUnused as unusedAlias, InternalBase as BaseAlias };",
        "export class DirectBase {}",
        "export class ProdChild extends DirectBase {}",
        "export const ExprChild = class extends InternalBase {};",
        "export const RuntimeSchema = { parse: (v: unknown) => v };",
        "export type RuntimeSchemaType = typeof RuntimeSchema;",
        "export const shadowedByParam = 30;",
        "export const shadowedByLocal = 40;",
        "export const shorthandUsed = 50;",
        "export function prod(shadowedByParam: number) {",
        "  const shadowedByLocal = shadowedByParam + 1;",
        "  const obj = { shorthandUsed };",
        "  return internalUsed + shadowedByLocal + obj.shorthandUsed + Number(new ProdChild() instanceof ExprChild);",
        "}",
      ].join("\n"),
      "src/lib/__tests__/seams.test.ts":
        'import { usedAlias, unusedAlias, BaseAlias, DirectBase, RuntimeSchema, shadowedByParam, shadowedByLocal, shorthandUsed } from "../seams";\n' +
        "export const all = [usedAlias, unusedAlias, BaseAlias, DirectBase, RuntimeSchema, shadowedByParam, shadowedByLocal, shorthandUsed];\n",
    }, minimalScaffold);

    const result = scanForUnusedCode({
      root,
      argv: [...skipAudit, "--json"],
      io: { out: vi.fn(), err: vi.fn() },
    });
    expect(JSON.parse(result.output)).toMatchObject({
      status: 0,
      testOnlyExportCount: 8,
      // unusedAlias + shadowedByParam + shadowedByLocal have 0 genuine local uses;
      // usedAlias, shorthandUsed, DirectBase/BaseAlias (class extends), and RuntimeSchema (typeof query) are used locally.
      zeroLocalUseTestOnlyCount: 3,
    });
  });

  it("fails allowlist audit on missing blind-spot consumers and invalid or missing DEBT_MODULES metadata", () => {
    const root = writeFixture({
      "src/app/page.ts": "export const live = 1;\n",
      "src/lib/blind.ts": "export const blind = 1;\n",
      "src/lib/debt-bad-date.ts": "export const a = 1;\n",
      "src/lib/debt-padded-date.ts": "export const d = 1;\n",
      "src/lib/debt-missing-meta.ts": "export const b = 1;\n",
      "src/lib/debt-ok.ts": "export const c = 1;\n",
    }, minimalScaffold);

    const failing = scanForUnusedCode({
      root,
      argv: [],
      io: { out: vi.fn(), err: vi.fn() },
      allowlist: {
        scannerBlindSpotModules: {
          "src/lib/blind.ts": { reason: "Dynamic consumer", consumer: "src/lib/nonexistent-consumer.ts" },
        },
        debtModules: {
          "src/lib/debt-bad-date.ts": { reason: "Pending cleanup", reviewBy: "2027-02-30" },
          "src/lib/debt-padded-date.ts": { reason: "Padded date", reviewBy: " 2027-01-01 " },
          "src/lib/debt-missing-meta.ts": { reason: "Missing date/decision", permanentDecision: "   " },
          "src/lib/debt-ok.ts": { reason: "Bounded debt", reviewBy: "2027-06-30" },
        },
        scannerBlindSpotExports: {},
        debtExports: {},
      },
    });
    expect(failing.status).toBe(1);
    expect(failing.output).toContain("src/lib/blind.ts — declared consumer does not exist: src/lib/nonexistent-consumer.ts");
    expect(failing.output).toContain("src/lib/debt-bad-date.ts — invalid reviewBy date in DEBT (expected YYYY-MM-DD): 2027-02-30");
    expect(failing.output).toContain("src/lib/debt-padded-date.ts — invalid reviewBy date in DEBT (expected YYYY-MM-DD):  2027-01-01 ");
    expect(failing.output).toContain("src/lib/debt-missing-meta.ts — missing reviewBy or permanentDecision in DEBT");
    expect(failing.output).not.toContain("src/lib/debt-ok.ts");

    const passing = scanForUnusedCode({
      root,
      argv: [],
      io: { out: vi.fn(), err: vi.fn() },
      allowlist: {
        scannerBlindSpotModules: {
          "src/lib/blind.ts": { reason: "Dynamic consumer", consumer: "src/app/page.ts" },
        },
        debtModules: {
          "src/lib/debt-bad-date.ts": { reason: "Permanent waiver", permanentDecision: "DEC-20261228-1" },
          "src/lib/debt-padded-date.ts": { reason: "Normalized date", reviewBy: "2027-01-01" },
          "src/lib/debt-missing-meta.ts": { reason: "Bounded debt", reviewBy: "2027-03-01" },
          "src/lib/debt-ok.ts": { reason: "Bounded debt", reviewBy: "2027-06-30" },
        },
        scannerBlindSpotExports: {},
        debtExports: {},
      },
    });
    expect(passing.status).toBe(0);
    expect(passing.output).toContain("Allowlist audit: all entries valid");
  });

  it("reports test-only modules and exports, narrowed opaque barrels and dead vendored UI", () => {
    // Tests are not consumers: a module whose only importers are test files is
    // dead product code, and a non-test barrel that only tests import must not
    // transitively vouch for what it re-exports.
    const { status, output } = runChecker(
      {
        "src/lib/test-only-helper.ts": "export const helper = 1;\n",
        "src/lib/__tests__/helper.test.ts":
          'import { helper } from "../test-only-helper";\n\ntest("helper", () => helper);\n',
        "src/lib/test-only-barrel.ts": 'export { victimValue } from "../../shared/victim";\n',
        "src/lib/__tests__/barrel.test.ts":
          'import { victimValue } from "../test-only-barrel";\n\ntest("victim", () => victimValue);\n',
        "shared/victim.ts": "export const victimValue = 1;\n",
        "src/app/page.tsx": 'export const load = () => import("@/lib/barrel");\n',
        "scripts/maintenance/restore.ts": 'import(new URL("../../worker/scripts/lib/reader.ts", import.meta.url).href);',
        "worker/scripts/lib/reader.ts": "export const read = 1;",
        "src/lib/barrel.ts": 'export { exposed } from "./owner";\n',
        "src/lib/owner.ts": "export const exposed = 1, hidden = 2, testOnly = 3;\n",
        "src/lib/__tests__/owner.test.ts": 'import { testOnly } from "../owner";\n',
        "src/components/ui/orphan.tsx": "export const Orphan = 1;\n",
      },
      skipAudit,
      minimalScaffold,
    );

    expect(output).toContain("src/lib/test-only-helper.ts (only referenced by tests or test fixtures)");
    expect(output).toContain("src/lib/test-only-barrel.ts (only referenced by tests or test fixtures)");
    expect(output).toContain(
      "shared/victim.ts (only referenced from modules that are not production-reachable)",
    );
    expect(output).toMatch(/orphan\.tsx \(unreferenced[^]*owner\.ts :: hidden\n[^]*Test-only exports \(informational\): 1 total, 1 declared with 0 local uses\.\n/);
    expect(output).not.toMatch(/reader\.ts|:: (exposed|testOnly)|grew above/);
    expect(status).toBe(1);
  });

  it("keeps a production import and re-export chain from a framework root live", () => {
    const { status, output } = runChecker(
      {
        "src/app/page.tsx":
          'import { chainValue } from "@/lib/chain-entry";\n' +
          'import { ChainWidget } from "@/components/chain-widget";\n' +
          "export default function Page() {\n  return <ChainWidget value={chainValue} />;\n}\n",
        "src/lib/chain-entry.ts": 'export { chainValue } from "../../shared/chain-owner";\n',
        "shared/chain-owner.ts": "export const chainValue = 1;\n",
        "src/components/chain-widget.tsx":
          'import { chainValue } from "../../shared/chain-owner";\n' +
          "export function ChainWidget({ value }: { value: number }) {\n  return value + chainValue;\n}\n",
      },
      skipAudit,
      minimalScaffold,
    );

    expect(output).toContain("No dead internal modules or unused named exports found.");
    expect(status).toBe(0);
  });
});

const checker = resolve(process.cwd(), "scripts/ci/check-phishing-signatures.ts");

function runPhishingChecker(html: string, chunk?: string, relScript = "_next/static/chunks/app/page.js") {
  const cwd = mkdtempSync(resolve(tmpdir(), "pharos-phishing-signatures-"));
  const outDir = resolve(cwd, "out");
  mkdirSync(outDir, { recursive: true });
  if (chunk) {
    const target = resolve(outDir, relScript);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, chunk);
  }
  writeFileSync(resolve(outDir, "index.html"), html);
  try {
    return execFileSync(process.execPath, [checker], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("check-phishing-signatures", () => {
  const kit = 'try { const params = new URLSearchParams(window.location.hash.slice(1)); window.__PHAROS_TOKEN__ = params.get("token"); history.replaceState(null, "", location.pathname); } catch (error) {}';

  it.each([
    '<script data-src="inline-metadata">',
    '<script data-note=" src = not-an-attribute">',
    '<!-- <script src="/ignored.js"> --><script>',
    '<script>console.log("<!-- benign legacy marker");</script><script>',
    "<script>",
  ])("scans inline scripts after %s", (open) => {
    const end = open === "<script>" ? "</script >" : "</script>";
    expect(() => runPhishingChecker(`<html><body>${open}${kit}${end}</body></html>`))
      .toThrow(/Inline-script phishing-kit signatures detected/);
  });

  it.each([
    ['window.__PHAROS_TOKEN__ = value', "token-shaped-window-global", "_next/static/chunks/app/page.js"],
    ['new URLSearchParams(location.hash.slice(1)).get("access_token")', "hash-credential-read", "portfolio-bootstrap.js"],
    ['wallet.request({method:"eth_sendTransaction",params:[{data:"0xa22cb465"}]})', "wallet-approval-request", "_next/static/build/_buildManifest.js"],
    ['history.replaceState(null, "", "/"); const verify = 1;', "history-replacestate-near-credential", "_next/static/inline/a.js"],
    ['history.replaceState(null, "", "/"); const token = 1;', "history-replacestate-near-credential", "data-bootstrap.js"],
  ])("blocks %s in emitted JS (%s)", (chunk, signature, relScript) => {
    expect(() => runPhishingChecker("", chunk, relScript)).toThrow(signature);
  });

  it("allows routing, Telegram init data and normal wallet sign-in", () => {
    expect(runPhishingChecker("", 'new URLSearchParams(window.location.hash).get("tgWebAppData");history.replaceState({key:1},"");wallet.request({method:"personal_sign"})'))
      .toContain("JS files scanned: 1");
  });

  it.each([
    `<script src="/bundle.js">${kit}</script>`,
    '<!-- <script>window.__PHAROS_TOKEN__ = "comment-only";</script> --><script src="/bundle.js"></script>',
  ])("ignores external scripts and comments: %s", { tags: ["nightly"] }, (html) => {
    expect(() => runPhishingChecker(`<html><body>${html}</body></html>`)).not.toThrow();
  });
});

describe("Safe Browsing provider boundary", () => {
  it("times out a stalled provider request", async () => {
    const stalledFetch = vi.fn((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      })) as unknown as typeof fetch;

    await expect(findThreats("fixture-key", stalledFetch, 5)).rejects.toThrow();
  });

  it("accepts the provider's documented empty-object clean response", async () => {
    const cleanFetch = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({}));
    await expect(findThreats("fixture-key", cleanFetch)).resolves.toEqual([]);
    expect(cleanFetch).toHaveBeenCalledOnce();
    const { threatEntries } = JSON.parse(String(cleanFetch.mock.calls[0][1]?.body)).threatInfo;
    const urls = threatEntries.map(({ url }: { url: string }) => url);
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls.length).toBeGreaterThanOrEqual(20);
    expect(urls.length).toBeLessThanOrEqual(500);
    expect(urls).toEqual(expect.arrayContaining([
      "https://pharos.watch/stablecoin/usdt-tether/", "https://pharos.watch/pharoswatchbot/app/",
      "https://pharos.watch/api/key-pickup/", "https://pharos.watch/docs/", "https://pharosville.pharos.watch/", "https://api.pharos.watch/api/health",
    ]));
  });

  it.each([
    { matches: "bad" },
    { error: { code: 403, message: "Permission denied" } },
    { status: "unavailable" },
    { matches: [], error: { code: 500, message: "Provider failure" } },
  ])("rejects malformed, error or unknown HTTP-200 envelopes: %j", async (payload) => {
    const fetchImpl = vi.fn(async () => Response.json(payload)) as unknown as typeof fetch;

    await expect(findThreats("fixture-key", fetchImpl)).rejects.toThrow();
  });

  it("returns validated threat matches instead of reporting a clean verdict", async () => {
    const match = {
      threat: { url: "https://pharos.watch/" },
      threatType: "SOCIAL_ENGINEERING",
      platformType: "ANY_PLATFORM",
      cacheDuration: "300s",
    };
    const fetchImpl = vi.fn(async () => Response.json({ matches: [match] })) as unknown as typeof fetch;

    await expect(findThreats("fixture-key", fetchImpl)).resolves.toEqual([match]);
  });

  it("rejects HTTP failures instead of reporting them clean", async () => {
    const fetchImpl = vi.fn(async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch;

    await expect(findThreats("fixture-key", fetchImpl)).rejects.toThrow("Safe Browsing API error 503");
  });
});

const { makeRoot, cleanup } = createTempRepoTracker("pharos-script-entrypoints");

function fixtureRoot(): string {
  const root = makeRoot();
  for (const directory of [
    "scripts/ci",
    "scripts/maintenance",
    "scripts/build-data",
    "docs",
    ".github/scripts",
    ".github/workflows",
    ".github/actions",
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  writeFileSync(join(root, "package.json"), "{}\n");
  return root;
}

describe("script entrypoint validation", () => {
  afterEach(cleanup);

  it("checks unreferenced .mts scripts and command targets inside .mts consumers", () => {
    const root = fixtureRoot();
    writeFileSync(join(root, "scripts/maintenance/orphan.mts"), "export {};");
    mkdirSync(join(root, ".github/artifacts"));
    writeFileSync(join(root, ".github/artifacts/l.json"), '"scripts/maintenance/orphan.mts"');
    writeFileSync(join(root, "scripts/ci/runner.mts"), 'const command = "node ' + 'scripts/maintenance/missing.mts";');
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { run: "node " + "scripts/ci/runner.mts" } }));
    expect(collectScriptEntrypointErrors({ root }).errors).toEqual([
      "scripts/ci/runner.mts:1: stale script entrypoint `scripts/maintenance/missing.mts`",
      "scripts/maintenance/orphan.mts: unreferenced script — wire it into package.json/CI or delete it",
    ]);
  });

  it("accepts .mts reference consumers, extensionless references and retained operator policy", () => {
    const root = fixtureRoot();
    mkdirSync(join(root, "scripts/lib"), { recursive: true });
    writeFileSync(join(root, "scripts/maintenance/operator.mts"), "export {};");
    writeFileSync(join(root, "scripts/ci/runner.mts"), 'const retained = "scripts/maintenance/operator";');
    writeFileSync(join(root, "scripts/lib/policy.mts"), 'const retained = ["scripts/ci/runner.mts"];');
    expect(collectScriptEntrypointErrors({ root }).errors).toEqual([]);
  });

});
