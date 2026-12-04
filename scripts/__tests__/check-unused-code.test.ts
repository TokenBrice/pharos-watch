import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scanForUnusedCode } from "../ci/check-unused-code";
import { describe, expect, it, vi, afterEach } from "vitest";
import { findThreats } from "../ci/check-safe-browsing";
import {
  collectScriptEntrypointErrors,
} from "../ci/check-script-entrypoints.ts";
import { createTempRepoTracker } from "./helpers/test-state";

const CHECKER = resolve(process.cwd(), "scripts/ci/check-unused-code.ts");
const TSX_LOADER = resolve(process.cwd(), "node_modules/tsx/dist/loader.mjs");

let workspace: string | undefined;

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
  workspace = mkdtempSync(join(tmpdir(), "pharos-unused-code-"));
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
  return scanForUnusedCode({ root: writeFixture(files, scaffold), argv: args, testOnlyExportBaseline: 0 });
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
    expect(output).toMatch(/orphan\.tsx \(unreferenced[^]*owner\.ts :: hidden\n[^]*: 1 \(shrink-only baseline 0\)\.\n[^]*grew above/);
    expect(output).not.toMatch(/:: (exposed|testOnly)/);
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

function runPhishingChecker(html: string) {
  const cwd = mkdtempSync(resolve(tmpdir(), "pharos-phishing-signatures-"));
  mkdirSync(resolve(cwd, "out"));
  writeFileSync(resolve(cwd, "out/index.html"), html);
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
  it("scans executable inline scripts even when they carry data-src attributes", () => {
    expect(() =>
      runPhishingChecker(
        `<html><body><script data-src="inline-metadata">try { const params = new URLSearchParams(window.location.hash.slice(1)); window.__PHAROS_TOKEN__ = params.get("token"); history.replaceState(null, "", location.pathname); } catch (error) {}</script></body></html>`,
      ),
    ).toThrow(/Inline-script phishing-kit signatures detected/);
  });

  it("scans inline scripts when src-like text appears inside another attribute value", () => {
    expect(() =>
      runPhishingChecker(
        `<html><body><script data-note=" src = not-an-attribute">try { const params = new URLSearchParams(window.location.hash.slice(1)); window.__PHAROS_TOKEN__ = params.get("token"); history.replaceState(null, "", location.pathname); } catch (error) {}</script></body></html>`,
      ),
    ).toThrow(/Inline-script phishing-kit signatures detected/);
  });

  // Nightly tier: these two pass-path guards (no false positive on an external
  // src or comment-only markup) run nightly only; the real `out/` scan in
  // scripts/maintenance/run-pages-release-checks.ts never contains such markup.
  // The detection and comment-parsing cases below stay on PR.
  it("continues to skip external script tags that use a real src attribute", { tags: ["nightly"] }, () => {
    expect(() =>
      runPhishingChecker(
        `<html><body><script src="/bundle.js">try { const params = new URLSearchParams(window.location.hash.slice(1)); window.__PHAROS_TOKEN__ = params.get("token"); history.replaceState(null, "", location.pathname); } catch (error) {}</script></body></html>`,
      ),
    ).not.toThrow();
  });

  it("ignores commented fake external scripts before scanning real inline scripts", () => {
    expect(() =>
      runPhishingChecker(
        `<html><body><!-- <script src="/ignored.js"> --><script>try { const params = new URLSearchParams(window.location.hash.slice(1)); window.__PHAROS_TOKEN__ = params.get("token"); history.replaceState(null, "", location.pathname); } catch (error) {}</script></body></html>`,
      ),
    ).toThrow(/Inline-script phishing-kit signatures detected/);
  });

  it("does not scan script-looking markup that only appears inside HTML comments", { tags: ["nightly"] }, () => {
    expect(() =>
      runPhishingChecker(
        `<html><body><!-- <script>window.__PHAROS_TOKEN__ = "comment-only";</script> --><script src="/bundle.js"></script></body></html>`,
      ),
    ).not.toThrow();
  });

  it("scans executable inline scripts after legacy comment markers inside prior scripts", () => {
    expect(() =>
      runPhishingChecker(
        `<html><body><script>console.log("<!-- benign legacy marker");</script><script>try { const params = new URLSearchParams(window.location.hash.slice(1)); window.__PHAROS_TOKEN__ = params.get("token"); history.replaceState(null, "", location.pathname); } catch (error) {}</script></body></html>`,
      ),
    ).toThrow(/Inline-script phishing-kit signatures detected/);
  });

  it("detects inline phishing signatures when script end tags contain browser-accepted spacing", () => {
    expect(() =>
      runPhishingChecker(
        `<html><body><script>try { const params = new URLSearchParams(window.location.hash.slice(1)); window.__PHAROS_TOKEN__ = params.get("token"); history.replaceState(null, "", location.pathname); } catch (error) {}</script ></body></html>`,
      ),
    ).toThrow(/Inline-script phishing-kit signatures detected/);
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

  it("rejects malformed success payloads instead of reporting them clean", async () => {
    const malformedFetch = vi.fn(async () => Response.json({ matches: "bad" })) as unknown as typeof fetch;

    await expect(findThreats("fixture-key", malformedFetch)).rejects.toThrow();
  });

  it("accepts the provider's documented empty-object clean response", async () => {
    const cleanFetch = vi.fn(async () => Response.json({})) as unknown as typeof fetch;

    await expect(findThreats("fixture-key", cleanFetch)).resolves.toEqual([]);
  });

  it.each([
    { error: { code: 403, message: "Permission denied" } },
    { status: "unavailable" },
    { matches: [], error: { code: 500, message: "Provider failure" } },
  ])("rejects HTTP-200 error or unknown envelopes: %j", async (payload) => {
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
