import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { generateSitemapDates, lifecycleChangeLogArgs } from "../maintenance/generate-sitemap-dates.ts";
import { loadPerCoinStablecoinEntries } from "../lib/stablecoin-catalog-sources";
import {
  collectFailureScenarioPublicationDates,
  collectStablecoinDetailDates,
  parseStablecoinContentDatesFromDiff,
  STABLECOIN_DETAIL_CONTENT_REVISED_AT,
  STABLECOIN_DIFF_COMMIT_MARKER,
} from "../lib/sitemap-detail-dates";
import { GIT_DATE_SCAN_PATHS, SITEMAP_COMMIT_DERIVED_SOURCE_PATHS } from "../lib/sitemap-source-paths.mts";
import { COMPARISON_EVIDENCE_PILOT_SLUGS } from "../../src/lib/presentation-pilots.mjs";
import { BLOG_POSTS } from "../../src/data/blog";
import { getIndexableChainIds } from "../../src/lib/chain-indexing";
import { PEG_HUB_PEGS, PEG_HUB_SLUGS } from "../../src/lib/peg-landing";
import { PUBLIC_ROUTE_FAMILY_PATHS } from "../../src/lib/public-route-inventory";
import { ALL_STABLECOIN_TAXONOMY_PAGES } from "../../src/lib/stablecoin-taxonomy";

const generator = vi.hoisted(() => ({
  gitLog: "",
  diffLog: "",
  gitLogArgs: [] as string[],
  fetches: [] as string[],
  scenarioLog: "",
  scenarioFiles: {} as Record<string, string>,
  lifecycleDate: "",
  mtime: new Date("2026-01-01T00:00:00.000Z"),
  written: null as Record<string, string> | null,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: vi.fn((file: string, args: readonly string[], options?: { input?: string }) => {
      if (file !== "git") return actual.execFileSync(file, args, options as never);
      if (args[0] === "config") return String(Boolean(generator.scenarioLog));
      if (args.includes("--raw")) {
        return args.includes("--format=") ? ":1 1 d e M\tcoin" :
          ":1 1 0 a A\tnew\n:1 1 b 0 D\told\n:1 1 a c M\tdata/failure-scenarios.json";
      }
      if (args[0] === "--no-lazy-fetch") return options!.input!.replace(/\n/g, " missing\n");
      if (args[0] === "-c" && args[1] === "fetch.negotiationAlgorithm=noop" && args[2] === "fetch") {
        generator.fetches.push(options!.input!);
        return "";
      }
      if (args[0] === "cat-file") {
        return options!.input!.split("\0").filter(Boolean).map((spec) => {
          const body = generator.scenarioFiles[spec.split(":")[0]];
          return body ? `blob\0${body}\0` : `${spec} missing\0`;
        }).join("");
      }
      if (args[0] === "log" && args.includes("--format=%H %aI")) return generator.scenarioLog;
      if (args[0] === "log" && args.some((arg) => arg.startsWith("-G"))) return generator.lifecycleDate;
      if (args[0] === "log" && args.includes("-U0")) return generator.diffLog;
      if (args[0] === "log") {
        generator.gitLogArgs = [...args];
        return generator.gitLog;
      }
      return actual.execFileSync(file, args, options as never);
    }),
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // Every stat reports the scenario's checkout time; real type bits remain.
    statSync: vi.fn((path: string, options?: object) => {
      const stats = actual.statSync(path, options as never);
      if (stats) Object.assign(stats, { mtime: generator.mtime, mtimeMs: generator.mtime.getTime() });
      return stats;
    }),
  };
});

vi.mock("../lib/git-history.mts", () => ({ assertFullGitHistory: () => {} }));

vi.mock("../lib/generated-artifacts", async (original) => ({
  ...await original<typeof import("../lib/generated-artifacts")>(),
  syncGeneratedArtifacts: ({ artifacts }: { artifacts: { path: string; contents: string }[] }) => {
    const json = artifacts.find((artifact) => artifact.path.endsWith("sitemap-dates.json"));
    generator.written = json ? (JSON.parse(json.contents) as Record<string, string>) : null;
  },
}));

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const FLOOR_DATE = "2026-01-01T00:00:00.000Z";
const SIDECAR_EDIT_DATE = "2026-09-21T00:00:00.000Z";
const RESERVES_SIDECAR_PREFIX = "shared/data/stablecoins/domains/reserves/";

const entries = loadPerCoinStablecoinEntries(REPO_ROOT);

const reservesSidecars = new Set(
  entries.flatMap((entry) => (entry.sidecarFiles ?? []).filter((file) => file.startsWith(RESERVES_SIDECAR_PREFIX))),
);

describe("stablecoin detail sitemap dates", () => {
  it("advances exactly the pages whose reserves sidecar is the newest source", () => {
    const edited = new Set([...reservesSidecars].map((file) => join(REPO_ROOT, file)));
    const dates = collectStablecoinDetailDates(
      entries,
      (absolutePath) => (edited.has(absolutePath) ? SIDECAR_EDIT_DATE : FLOOR_DATE),
      FLOOR_DATE,
      REPO_ROOT,
    );

    const advanced = entries.filter((entry) => dates[`/stablecoin/${entry.id}/`] === SIDECAR_EDIT_DATE);
    expect(advanced.map((entry) => entry.id)).toEqual(
      entries
        .filter((entry) => (entry.sidecarFiles ?? []).some((file) => reservesSidecars.has(file)))
        .map((entry) => entry.id),
    );
    expect(advanced.length).toBeGreaterThan(0);
    expect(advanced.length).toBeLessThan(entries.length);
  });

  it("keeps one page per catalog coin, floored by the explicit content revision date", () => {
    const dates = collectStablecoinDetailDates(entries, () => FLOOR_DATE, SIDECAR_EDIT_DATE, REPO_ROOT);

    expect(Object.keys(dates).sort()).toEqual(entries.map((entry) => `/stablecoin/${entry.id}/`).sort());
    expect(new Set(Object.values(dates))).toEqual(new Set([SIDECAR_EDIT_DATE]));
  });

  it("moves only the edited coin once its own source postdates the content revision", () => {
    const [edited] = entries;
    const laterEdit = new Date(Date.parse(STABLECOIN_DETAIL_CONTENT_REVISED_AT) + 86_400_000).toISOString();
    const editedFile = join(REPO_ROOT, edited.file);
    const dates = collectStablecoinDetailDates(
      entries,
      (absolutePath) => (absolutePath === editedFile ? laterEdit : FLOOR_DATE),
      STABLECOIN_DETAIL_CONTENT_REVISED_AT,
      REPO_ROOT,
    );

    expect(dates[`/stablecoin/${edited.id}/`]).toBe(laterEdit);
    const others = new Set(entries.slice(1).map((entry) => dates[`/stablecoin/${entry.id}/`]));
    expect(others).toEqual(new Set([STABLECOIN_DETAIL_CONTENT_REVISED_AT]));
  });

  it("dates a dossier from what its scenario publishes, never from draft-only edits", () => {
    const approved = (title: string) => ({ title, review: { status: "approved" } });
    const draft = (title: string) => ({ title, review: { status: "draft" } });
    const scenarioDates = collectFailureScenarioPublicationDates([
      // Newest first: a is withdrawn, c gets a draft-only edit, d only reorders keys, e is removed.
      { date: "2026-11-04T00:00:00Z", scenarios: { a: draft("a"), b: approved("b"), c: draft("c2"), d: { review: { status: "approved" }, title: "d" } } },
      { date: "2026-10-12T00:00:00Z", scenarios: { a: approved("a"), b: approved("b"), c: draft("c1"), d: approved("d"), e: approved("e") } },
      { date: "2026-10-08T00:00:00Z", scenarios: { a: approved("a"), c: draft("c1"), d: approved("d"), e: approved("e") } },
    ]);
    expect(scenarioDates).toEqual({ a: "2026-11-04T00:00:00Z", b: "2026-10-12T00:00:00Z", d: "2026-10-08T00:00:00Z", e: "2026-11-04T00:00:00Z" });
  });

  it("pins the shared-content revision to a valid, explicit UTC date", () => {
    expect(STABLECOIN_DETAIL_CONTENT_REVISED_AT).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    expect(Number.isFinite(Date.parse(STABLECOIN_DETAIL_CONTENT_REVISED_AT))).toBe(true);
  });

  it("ignores internal-only fallbackRpcUrl and compliance reviewedAt diffs while tracking content edits", () => {
    const diff = [
      `${STABLECOIN_DIFF_COMMIT_MARKER}2026-12-25T16:28:54+01:00`,
      "diff --git a/shared/data/stablecoins/domains/compliance/usdc-circle.json b/shared/data/stablecoins/domains/compliance/usdc-circle.json",
      "--- a/shared/data/stablecoins/domains/compliance/usdc-circle.json",
      "+++ b/shared/data/stablecoins/domains/compliance/usdc-circle.json",
      "@@ -10,1 +10,2 @@",
      "-    ]",
      "+    ],",
      '+    "reviewedAt": "2026-12-25"',
      "diff --git a/shared/data/stablecoins/coins/usdp-parallel.json b/shared/data/stablecoins/coins/usdp-parallel.json",
      "--- a/shared/data/stablecoins/coins/usdp-parallel.json",
      "+++ b/shared/data/stablecoins/coins/usdp-parallel.json",
      "@@ -20,0 +21,1 @@",
      '+    "fallbackRpcUrl": "https://rpc.example.invalid"',
      "diff --git a/shared/data/stablecoins/coins/swap-same-hunk.json b/shared/data/stablecoins/coins/swap-same-hunk.json",
      "@@ -10,2 +10,2 @@",
      '-    "address": "0xAAA",',
      '-    "address": "0xBBB"',
      '+    "address": "0xBBB",',
      '+    "address": "0xAAA"',
      "diff --git a/shared/data/stablecoins/coins/swap-two-hunks.json b/shared/data/stablecoins/coins/swap-two-hunks.json",
      "@@ -10,1 +10,1 @@",
      '-    "address": "0xAAA"',
      '+    "address": "0xBBB"',
      "@@ -30,1 +30,1 @@",
      '-    "address": "0xBBB"',
      '+    "address": "0xAAA"',
      `${STABLECOIN_DIFF_COMMIT_MARKER}2026-12-10T10:00:00+00:00`,
      "diff --git a/shared/data/stablecoins/domains/compliance/usdc-circle.json b/shared/data/stablecoins/domains/compliance/usdc-circle.json",
      "@@ -5,1 +5,1 @@",
      '-    "status": "unknown",',
      '+    "status": "authorized",',
    ].join("\n");
    const parsed = parseStablecoinContentDatesFromDiff(diff);
    expect(parsed.contentDates.get("shared/data/stablecoins/domains/compliance/usdc-circle.json")).toBe("2026-12-10T10:00:00+00:00");
    expect(parsed.contentDates.has("shared/data/stablecoins/coins/usdp-parallel.json")).toBe(false);
    expect(parsed.skippedOnlyPaths.has("shared/data/stablecoins/coins/usdp-parallel.json")).toBe(true);
    expect(parsed.contentDates.get("shared/data/stablecoins/coins/swap-same-hunk.json")).toBe("2026-12-25T16:28:54+01:00");
    expect(parsed.contentDates.get("shared/data/stablecoins/coins/swap-two-hunks.json")).toBe("2026-12-25T16:28:54+01:00");
  });
});

const GIT_MARKER = "--PHAROS-SITEMAP-COMMIT--";
const BASE_COMMIT = "2026-02-01T00:00:00+00:00";
const LATER_COMMIT = "2026-09-30T12:00:00+00:00";
const SCHEMA_PATH = "shared/types/editorial-content.ts";
const STUDY_PATH = "src/lib/case-studies/usdc-svb-2023.json";
const BLOG_INDEX_PATH = "src/data/blog/index.ts";
const BLOG_RENDERER_PATH = "src/app/blog/[slug]/page.tsx";
const CHAIN_CONTENT_PATH = "src/app/chains/static-chain-content.ts";
const PEG_TAXONOMY_PATH = "src/lib/peg-taxonomy.ts";
const TAXONOMY_PAGE_PATH = "src/app/stablecoins/taxonomy-page.tsx";
const ROOT_PAGE_PATH = "src/app/page.tsx";
const LAYOUT_PATH = "src/app/layout.tsx";

async function scannedHistoryFiles(): Promise<string[]> {
  const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  // Every path with history, including deleted shared renderers the generator still dates.
  const history = String(execFileSync("git", ["log", "--format=", "--name-only", "--no-renames", "--", ...GIT_DATE_SCAN_PATHS], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  }));
  return [...new Set(history.split("\n").filter(Boolean))];
}

/** Newest-first `git log --name-only` output: `edited` files at LATER, the rest at BASE. */
function gitLogFor(files: readonly string[], edited: readonly string[] = []): string {
  const rest = files.filter((file) => !edited.includes(file));
  const commits = edited.length > 0 ? [[LATER_COMMIT, edited] as const, [BASE_COMMIT, rest] as const] : [[BASE_COMMIT, rest] as const];
  return commits.map(([date, paths]) => `${GIT_MARKER}${date}\n\n${paths.join("\n")}\n`).join("\n");
}

function runGenerator(gitLog: string, mtime = "2026-10-27T09:00:00.000Z", catalog = entries): Record<string, string> {
  generator.gitLog = gitLog;
  generator.mtime = new Date(mtime);
  generator.written = null;
  generateSitemapDates({ freshGitDateIndex: true, entries: catalog });
  expect(generator.written).not.toBeNull();
  return generator.written!;
}

function changedRoutes(before: Record<string, string>, after: Record<string, string>): string[] {
  return Object.keys(after).filter((route) => after[route] !== before[route]).sort();
}

describe("generated sitemap dates are independent of checkout time", () => {
  let files: string[] = [];
  let baseline!: Record<string, string>;
  const moved = (edited: string[]) => changedRoutes(baseline, runGenerator(gitLogFor(files, edited)));

  beforeAll(async () => {
    files = await scannedHistoryFiles();
    baseline = runGenerator(gitLogFor(files), "2026-03-01T00:00:00.000Z");
  });

  it("ignores a commit marked `Sitemap-Date: unchanged` when Git dates are read", async () => {
    const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const { tmpdir } = await import("node:os");
    const repo = mkdtempSync(join(tmpdir(), "sitemap-date-marker-"));
    const git = (args: readonly string[], date?: string) =>
      String(execFileSync("git", args, {
        cwd: repo,
        encoding: "utf-8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.invalid",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.invalid",
          ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
        },
      }));
    try {
      git(["init", "-q"]);
      mkdirSync(join(repo, "src/app"), { recursive: true });
      const commit = (contents: string, message: string, date: string) => {
        writeFileSync(join(repo, ROOT_PAGE_PATH), contents);
        git(["add", "-A"]);
        git(["commit", "-q", "-m", message], date);
      };
      commit("content", "feat: write the page", BASE_COMMIT);
      commit("refactored", "refactor: move an import\n\nSitemap-Date: unchanged\n", LATER_COMMIT);
      // The exact arguments the generator passes to Git, run against real history.
      const marked = git(generator.gitLogArgs);
      // Git prints UTC as `Z`, so compare the clock without its zone suffix.
      expect(marked).toContain(`${GIT_MARKER}${BASE_COMMIT.slice(0, 19)}`);
      expect(marked).not.toContain(LATER_COMMIT.slice(0, 19));

      commit("rewritten", "feat: rewrite the page\n\nThe line Sitemap-Date: unchanged inside a sentence is not the marker.\n", "2026-10-01T00:00:00+00:00");
      expect(git(generator.gitLogArgs)).toContain(`${GIT_MARKER}2026-10-01T00:00:00`);

      git(["mv", ROOT_PAGE_PATH, "src/app/moved.tsx"]);
      git(["commit", "-q", "-m", "move page"], "2026-10-02T00:00:00+00:00");
      expect(git(generator.gitLogArgs).split(GIT_MARKER)[1].trim().split("\n").filter(Boolean).slice(1)).toEqual(["src/app/moved.tsx"]);

      // The hub's lifecycle read sees a top-level `status` edit, not a nested one.
      const coinFile = "shared/data/stablecoins/coins/x.json";
      mkdirSync(join(repo, "shared/data/stablecoins/coins"), { recursive: true });
      for (const [status, nested, day] of [["active", "a", "02"], ["frozen", "a", "03"], ["frozen", "b", "04"]]) {
        writeFileSync(join(repo, coinFile), JSON.stringify({ id: "x", status, review: { status: nested } }, null, 2));
        git(["add", "-A"]);
        git(["commit", "-q", "-m", "data: edit x"], `2026-10-${day}T00:00:00+00:00`);
      }
      expect(git(lifecycleChangeLogArgs([coinFile]))).toContain("2026-10-03T00:00:00");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("declares and scans the shared case-study schema", () => {
    expect(SITEMAP_COMMIT_DERIVED_SOURCE_PATHS).toContain(SCHEMA_PATH);
    expect(files).toContain(SCHEMA_PATH);
    expect(generator.gitLogArgs).toContain(SCHEMA_PATH);
    for (const root of GIT_DATE_SCAN_PATHS) {
      expect(SITEMAP_COMMIT_DERIVED_SOURCE_PATHS.some((source) => source === root || source === `${root}/**`)).toBe(true);
      expect(generator.gitLogArgs).toContain(root);
    }
  });

  it("produces identical output for two different checkout times", () => {
    const second = runGenerator(gitLogFor(files));
    expect(second).toEqual(baseline);
    expect(baseline["/learn/case-studies/usdc-svb-2023/"]).toBe(BASE_COMMIT);
  });

  it("fails closed when a tracked route source has no Git history", () => {
    const withoutHub = files.filter((file) => file !== "src/app/learn/case-studies/page.tsx");
    expect(() => runGenerator(gitLogFor(withoutHub))).toThrow(
      /No Git history for src\/app\/learn\/case-studies\/page\.tsx/,
    );
  });

  it("advances only the edited study and the hub for a single case-study edit", () => {
    const edited = runGenerator(gitLogFor(files, [STUDY_PATH]));
    expect(changedRoutes(baseline, edited)).toEqual(["/learn/case-studies/", "/learn/case-studies/usdc-svb-2023/"]);
    expect(edited["/learn/case-studies/usdc-svb-2023/"]).toBe(LATER_COMMIT);
  });

  it("advances every case-study detail page for a shared schema edit", () => {
    const edited = runGenerator(gitLogFor(files, [SCHEMA_PATH]));
    const changed = changedRoutes(baseline, edited);
    expect(changed.length).toBeGreaterThan(1);
    expect(changed.every((route) => /^\/learn\/case-studies\/[^/]+\/$/.test(route))).toBe(true);
    expect(changed).not.toContain("/learn/case-studies/");
  });

  it("does not re-stamp blog posts for a registry or site-wide metadata edit", () => {
    for (const path of [BLOG_INDEX_PATH, "src/lib/page-metadata.ts"]) {
      const edited = runGenerator(gitLogFor([...files, path], [path]));
      expect(changedRoutes(baseline, edited).filter((route) => /^\/blog\/[^/]+\/$/.test(route))).toEqual([]);
    }
  });

  it("dates each post from its own markdown and metadata, not template edits, and derives hub dates from content", () => {
    const olderPost = BLOG_POSTS.find((post) => post.datePublished < "2026-09-30")!;
    expect(moved([`src/data/blog/posts/${olderPost.slug}.md`])).toEqual([`/blog/${olderPost.slug}/`]);
    expect(moved([BLOG_RENDERER_PATH])).toEqual([]);
    expect(moved(["src/app/chains/[chain]/client.tsx"])).toEqual([]);
    expect(moved(["src/lib/mechanism-explainers/cdp.ts"])).toEqual(["/learn/mechanisms/", "/learn/mechanisms/cdp/"]);
    const aboutEdited = runGenerator(gitLogFor([...files, "src/components/about/about-page-content.tsx"], ["src/components/about/about-page-content.tsx"]));
    expect(aboutEdited["/about/"]).toBe(LATER_COMMIT);
    const preLaunchEntry = entries.find((entry) => entry.coin.status === "pre-launch")!;
    expect(moved([preLaunchEntry.file])).toContain("/upcoming/");
  });

  it("ignores test-only edits and moves comparisons only for the sources they display", () => {
    expect(moved(["src/app/compare/[slug]/page.test.tsx", "src/app/compliance/fixture.test-support.ts"])).toEqual([]);
    const compliance = ["/compliance/", "/compliance/genius-act/", "/compliance/mica/"];
    expect(moved(["shared/data/stablecoins/domains/compliance/eurq-quantoz.json"])).toEqual(expect.arrayContaining(compliance));
    expect(moved(["shared/lib/compliance-regime-state.ts"])).toEqual(compliance);
    expect(moved(["shared/lib/redemption-backstop-configs/index.ts"])).toEqual([...COMPARISON_EVIDENCE_PILOT_SLUGS].map((slug) => `/compare/${slug}/`).sort());

    const sidecar = (domain: string) => `shared/data/stablecoins/domains/${domain}/usdt-tether.json`;
    expect(moved([sidecar("mint-authority")]).filter((route) => route.startsWith("/compare/"))).toEqual([]);

    const displayed = moved([sidecar("reserves")]);
    expect(displayed).toContain("/compare/usdt-tether-vs-usdc-circle/");
    expect(displayed.every((route) => ["/stablecoin/usdt-tether/", "/freezewatch/usdt/"].includes(route) || /^\/compare\/[^/]*usdt-tether[^/]*\/$/.test(route))).toBe(true);
  });

  it("moves FreezeWatch sub-hubs for their own coin records and freeze-free for any risk review", () => {
    const usdc = moved(["shared/data/stablecoins/coins/usdc-circle.json"]);
    expect(usdc).toContain("/freezewatch/usdc/");
    expect(usdc).not.toContain("/freezewatch/usdt/");
    expect(moved(["shared/data/stablecoins/domains/risk-review/buck-bucket-protocol.json"])).toContain("/stablecoins/freeze-free/");
  });

  it("moves a dossier for its own scenario change and the hub for that coin's lifecycle edit", () => {
    const [coin] = entries;
    const [newer, older] = ["a".repeat(40), "b".repeat(40)];
    const scenarioCommit = "2026-11-04T00:00:00+00:00";
    Object.assign(generator, {
      scenarioLog: `${newer} ${scenarioCommit}\n${older} ${BASE_COMMIT}\n`,
      scenarioFiles: { [newer]: JSON.stringify({ [coin.id]: { review: { status: "draft" } } }), [older]: JSON.stringify({ [coin.id]: { review: { status: "approved" } } }) },
      lifecycleDate: `${LATER_COMMIT}\n`,
    });
    try {
      const edited = runGenerator(gitLogFor(files));
      expect(changedRoutes(baseline, edited)).toEqual(["/learn/scenarios/", `/learn/scenarios/${coin.id}/`, `/stablecoin/${coin.id}/`]);
      expect(edited[`/stablecoin/${coin.id}/`]).toBe(scenarioCommit);
      expect(edited["/learn/scenarios/"]).toBe(LATER_COMMIT);
      expect(generator.fetches).toEqual(["c\na\nb\n", "d\ne\n", "d\ne\n"]);
      delete generator.scenarioFiles[older];
      expect(() => runGenerator(gitLogFor(files))).toThrow(/Incomplete scenario history/);
    } finally {
      Object.assign(generator, { fetches: [], scenarioLog: "", scenarioFiles: {}, lifecycleDate: "" });
    }
  });

  it("gives the root route its own Git date", () => {
    expect(baseline["/"]).toBe(BASE_COMMIT);

    // A sibling src/app edit must not move the root; only page.tsx owns it.
    const layoutEdit = runGenerator(gitLogFor(files, [LAYOUT_PATH]));
    expect(layoutEdit["/"]).toBe(BASE_COMMIT);

    const rootEdit = runGenerator(gitLogFor(files, [ROOT_PAGE_PATH]));
    expect(rootEdit["/"]).toBe(LATER_COMMIT);
    expect(changedRoutes(baseline, rootEdit)).toEqual(["/"]);
  });

  it.each([
    ["chain profile", CHAIN_CONTENT_PATH, () => getIndexableChainIds().map((chainId) => `/chains/${chainId}/`)],
    ["peg hub", PEG_TAXONOMY_PATH, () => PEG_HUB_PEGS.flatMap((peg) => (PEG_HUB_SLUGS[peg] ? [`/stablecoins/${PEG_HUB_SLUGS[peg]}/`] : []))],
    ["taxonomy cohort page", TAXONOMY_PAGE_PATH, () => ALL_STABLECOIN_TAXONOMY_PAGES.map((page) => page.href)],
  ])("advances every %s for its shared-source edit", (_family, source, expected) => {
    const edited = runGenerator(gitLogFor(files, [source]));
    const changed = changedRoutes(baseline, edited);
    expect(changed).toEqual(expected().sort());
    expect(changed.every((route) => edited[route] === LATER_COMMIT)).toBe(true);
  });

  it("dates every chain, peg-hub and taxonomy route in the public route inventory", () => {
    const { chains, pegHubs, taxonomies } = PUBLIC_ROUTE_FAMILY_PATHS;
    expect([...chains, ...pegHubs, ...taxonomies].filter((path) => !(path in baseline))).toEqual([]);
  });

  it("derives chain, peg-hub and taxonomy routes from the supplied per-coin entries", () => {
    const template = entries[0]!;
    const makeEntry = (
      id: string,
      overrides: Omit<Partial<typeof template.coin>, "flags"> & { flags?: Partial<typeof template.coin.flags> } = {},
    ) => ({
      ...template,
      id,
      coin: {
        ...template.coin,
        ...overrides,
        id,
        flags: { ...template.coin.flags, ...overrides.flags },
      },
    });
    const syntheticEntries = [
      makeEntry("a-usd", { status: "active", contracts: [{ chain: "ethereum", address: "0x1", decimals: 6 }], flags: { pegCurrency: "USD", backing: "algorithmic", governance: "decentralized" } }),
      makeEntry("b-usd", { status: "active", contracts: [{ chain: "ethereum", address: "0x2", decimals: 6 }], flags: { pegCurrency: "USD", backing: "rwa-backed", governance: "centralized" } }),
      makeEntry("c-usd", { status: "active", contracts: [{ chain: "ethereum", address: "0x3", decimals: 6 }, { chain: "arbitrum", address: "0x4", decimals: 6 }], flags: { pegCurrency: "USD", backing: "rwa-backed", governance: "centralized" } }),
      makeEntry("d-inr-1", { status: "pre-launch", contracts: [{ chain: "arbitrum", address: "0x5", decimals: 6 }], flags: { pegCurrency: "INR" } }),
      makeEntry("d-inr-2", { status: "pre-launch", contracts: [{ chain: "arbitrum", address: "0x6", decimals: 6 }], flags: { pegCurrency: "INR" } }),
      makeEntry("d-other-1", { status: "pre-launch", contracts: [], flags: { pegCurrency: "OTHER" } }),
      makeEntry("d-other-2", { status: "pre-launch", contracts: [], flags: { pegCurrency: "OTHER" } }),
    ];

    const result = runGenerator(gitLogFor(files), undefined, syntheticEntries);

    expect(Object.keys(result).filter((route) => route.startsWith("/chains/"))).toEqual(["/chains/", "/chains/ethereum/"]);
    expect(result["/stablecoins/usd/"]).toBe(BASE_COMMIT);
    expect(result["/stablecoins/inr/"]).toBe(BASE_COMMIT);
    expect(result["/stablecoins/other/"]).toBeUndefined();
    expect(result["/stablecoins/eur/"]).toBeUndefined();
    expect(result["/stablecoins/backing/algorithmic/"]).toBe(BASE_COMMIT);
    expect(result["/stablecoins/backing/rwa/"]).toBe(BASE_COMMIT);
    expect(result["/stablecoins/backing/crypto/"]).toBeUndefined();
  });

  it("ignores server-only mint-authority-proofs companions even when absent from history or newly edited", () => {
    const daiProof = "shared/data/stablecoins/domains/mint-authority-proofs/dai-makerdao.json";
    const daiMint = "shared/data/stablecoins/domains/mint-authority/dai-makerdao.json";
    const withoutProofs = files.filter((file) => !file.startsWith("shared/data/stablecoins/domains/mint-authority-proofs/"));
    expect(runGenerator(gitLogFor(withoutProofs))).toEqual(baseline);
    const postFloorCommit = "2026-11-15T12:00:00+00:00";
    const logWithDate = (edited: string) =>
      `${GIT_MARKER}${postFloorCommit}\n\n${edited}\n\n${GIT_MARKER}${BASE_COMMIT}\n\n${files.filter((f) => f !== edited).join("\n")}\n`;
    expect(changedRoutes(baseline, runGenerator(logWithDate(daiProof)))).toEqual([]);
    const mintEdited = runGenerator(logWithDate(daiMint));
    expect(changedRoutes(baseline, mintEdited)).toEqual(["/stablecoin/dai-makerdao/"]);
    expect(mintEdited["/stablecoin/dai-makerdao/"]).toBe(postFloorCommit);
  });
});
