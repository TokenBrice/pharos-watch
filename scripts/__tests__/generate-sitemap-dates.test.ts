import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { generateSitemapDates, lifecycleChangeLogArgs } from "../maintenance/generate-sitemap-dates.ts";
import { loadPerCoinStablecoinEntries } from "../lib/stablecoin-catalog-sources";
import {
  collectFailureScenarioPublicationDates,
  collectStablecoinDetailDates,
  STABLECOIN_DETAIL_CONTENT_REVISED_AT,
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
  gitLogArgs: [] as string[],
  /** `<sha> <date>` lines and per-sha contents of the scenario file; none by default. */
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
    execFileSync: vi.fn((file: string, args: readonly string[], options?: object) => {
      if (file === "git" && args[0] === "show") return generator.scenarioFiles[args[1]!.split(":")[0]!];
      if (file === "git" && args[0] === "log" && args.includes("--format=%H %aI")) return generator.scenarioLog;
      if (file === "git" && args[0] === "log" && args.some((arg) => arg.startsWith("-G"))) return generator.lifecycleDate;
      if (file === "git" && args[0] === "log") {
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

vi.mock("../lib/generated-artifacts", () => ({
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
});

const GIT_MARKER = "--PHAROS-SITEMAP-COMMIT--";
const BASE_COMMIT = "2026-02-01T00:00:00+00:00";
const LATER_COMMIT = "2026-09-30T12:00:00+00:00";
const SCHEMA_PATH = "shared/types/editorial-content.ts";
const STUDY_PATH = "src/lib/case-studies/usdc-svb-2023.json";
const BLOG_INDEX_PATH = "src/data/blog/index.ts";
const BLOG_RENDERER_PATH = "src/app/blog/[slug]/page.tsx";
const BLOG_POST_PATHS = BLOG_POSTS.map((post) => `src/data/blog/posts/${post.slug}.md`);
const CHAIN_CONTENT_PATH = "src/app/chains/static-chain-content.ts";
const PEG_TAXONOMY_PATH = "src/lib/peg-taxonomy.ts";
const TAXONOMY_PAGE_PATH = "src/app/stablecoins/taxonomy-page.tsx";
const ROOT_PAGE_PATH = "src/app/page.tsx";
const LAYOUT_PATH = "src/app/layout.tsx";

async function scannedHistoryFiles(): Promise<string[]> {
  const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  // Every path with history, including deleted shared renderers the generator still dates.
  const history = String(execFileSync("git", ["log", "--format=", "--name-only", "--", ...GIT_DATE_SCAN_PATHS], {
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

async function runGenerator({ gitLog, mtime }: { gitLog: string; mtime: string }): Promise<Record<string, string>> {
  generator.gitLog = gitLog;
  generator.mtime = new Date(mtime);
  generator.written = null;
  generateSitemapDates({ freshGitDateIndex: true, entries });
  expect(generator.written).not.toBeNull();
  return generator.written!;
}

function changedRoutes(before: Record<string, string>, after: Record<string, string>): string[] {
  return Object.keys(after).filter((route) => after[route] !== before[route]).sort();
}

describe("generated sitemap dates are independent of checkout time", () => {
  let files: string[] = [];
  let baseline!: Record<string, string>;

  beforeAll(async () => {
    files = await scannedHistoryFiles();
    // One baseline serves every scenario: the output must not depend on the
    // checkout time, so scenarios only need the routes their edit moves.
    baseline = await runGenerator({ gitLog: gitLogFor(files), mtime: "2026-03-01T00:00:00.000Z" });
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

  it("declares and scans the shared case-study schema", async () => {
    expect(SITEMAP_COMMIT_DERIVED_SOURCE_PATHS).toContain(SCHEMA_PATH);
    expect(files).toContain(SCHEMA_PATH);
    expect(generator.gitLogArgs).toContain(SCHEMA_PATH);
    for (const root of GIT_DATE_SCAN_PATHS) {
      expect(SITEMAP_COMMIT_DERIVED_SOURCE_PATHS.some((source) => source === root || source === `${root}/**`)).toBe(true);
      expect(generator.gitLogArgs).toContain(root);
    }
  });

  it("produces identical output for two different checkout times", async () => {
    const second = await runGenerator({ gitLog: gitLogFor(files), mtime: "2026-10-27T09:00:00.000Z" });
    expect(second).toEqual(baseline);
    expect(baseline["/learn/case-studies/usdc-svb-2023/"]).toBe(BASE_COMMIT);
  });

  it("fails closed when a tracked route source has no Git history", async () => {
    const withoutHub = files.filter((file) => file !== "src/app/learn/case-studies/page.tsx");
    await expect(runGenerator({ gitLog: gitLogFor(withoutHub), mtime: "2026-10-27T09:00:00.000Z" })).rejects.toThrow(
      /No Git history for src\/app\/learn\/case-studies\/page\.tsx/,
    );
  });

  it("advances only the edited study and the hub for a single case-study edit", async () => {
    const edited = await runGenerator({ gitLog: gitLogFor(files, [STUDY_PATH]), mtime: "2026-10-27T09:00:00.000Z" });
    expect(changedRoutes(baseline, edited)).toEqual(["/learn/case-studies/", "/learn/case-studies/usdc-svb-2023/"]);
    expect(edited["/learn/case-studies/usdc-svb-2023/"]).toBe(LATER_COMMIT);
  });

  it("advances every case-study detail page for a shared schema edit", async () => {
    const edited = await runGenerator({ gitLog: gitLogFor(files, [SCHEMA_PATH]), mtime: "2026-10-27T09:00:00.000Z" });
    const changed = changedRoutes(baseline, edited);
    expect(changed.length).toBeGreaterThan(1);
    expect(changed.every((route) => /^\/learn\/case-studies\/[^/]+\/$/.test(route))).toBe(true);
    expect(changed).not.toContain("/learn/case-studies/");
  });

  it("does not re-stamp blog posts for a registry or site-wide metadata edit", async () => {
    const registryEdit = await runGenerator({
      gitLog: gitLogFor(files, [BLOG_INDEX_PATH]),
      mtime: "2026-10-27T09:00:00.000Z",
    });
    expect(changedRoutes(baseline, registryEdit).filter((route) => /^\/blog\/[^/]+\/$/.test(route))).toEqual([]);

    const metadataPath = "src/lib/page-metadata.ts";
    const metadataEdit = await runGenerator({
      gitLog: gitLogFor([...files, metadataPath], [metadataPath]),
      mtime: "2026-10-27T09:00:00.000Z",
    });
    expect(changedRoutes(baseline, metadataEdit).filter((route) => /^\/blog\/[^/]+\/$/.test(route))).toEqual([]);
  });

  it("dates each post from its own markdown and the shared renderer only", async () => {
    const editedPost = BLOG_POST_PATHS[0];
    const postEdit = await runGenerator({
      gitLog: gitLogFor(files, [editedPost]),
      mtime: "2026-10-27T09:00:00.000Z",
    });
    expect(changedRoutes(baseline, postEdit)).toEqual([`/blog/${BLOG_POSTS[0].slug}/`]);

    const rendererEdit = await runGenerator({
      gitLog: gitLogFor(files, [BLOG_RENDERER_PATH]),
      mtime: "2026-10-27T09:00:00.000Z",
    });
    expect(changedRoutes(baseline, rendererEdit).sort()).toEqual(
      BLOG_POSTS.map((post) => `/blog/${post.slug}/`).sort(),
    );
  });

  it("ignores test-only edits and moves comparisons only for the sources they display", async () => {
    const moved = async (edited: string[]) => changedRoutes(baseline, await runGenerator({ gitLog: gitLogFor(files, edited), mtime: "2026-10-27T09:00:00.000Z" }));
    expect(await moved(["src/app/compare/[slug]/page.test.tsx", "src/app/compliance/fixture.test-support.ts"])).toEqual([]);
    const compliance = ["/compliance/", "/compliance/genius-act/", "/compliance/mica/"];
    expect(await moved(["shared/data/stablecoins/domains/compliance/eurq-quantoz.json"])).toEqual(expect.arrayContaining(compliance));
    expect(await moved(["shared/lib/compliance-regime-state.ts"])).toEqual(compliance);
    expect(await moved(["shared/lib/redemption-backstop-configs/index.ts"])).toEqual([...COMPARISON_EVIDENCE_PILOT_SLUGS].map((slug) => `/compare/${slug}/`).sort());

    const sidecar = (domain: string) => `shared/data/stablecoins/domains/${domain}/usdt-tether.json`;
    const profileOnly = await runGenerator({ gitLog: gitLogFor(files, [sidecar("mint-authority")]), mtime: "2026-10-27T09:00:00.000Z" });
    expect(changedRoutes(baseline, profileOnly).filter((route) => route.startsWith("/compare/"))).toEqual([]);

    const displayed = changedRoutes(baseline, await runGenerator({ gitLog: gitLogFor(files, [sidecar("reserves")]), mtime: "2026-10-27T09:00:00.000Z" }));
    expect(displayed).toContain("/compare/usdt-tether-vs-usdc-circle/");
    expect(displayed.every((route) => ["/stablecoin/usdt-tether/", "/freezewatch/usdt/"].includes(route) || /^\/compare\/[^/]*usdt-tether[^/]*\/$/.test(route))).toBe(true);
  });

  it("moves FreezeWatch sub-hubs for their own coin records and freeze-free for any risk review", async () => {
    const moved = async (edited: string[]) => changedRoutes(baseline, await runGenerator({ gitLog: gitLogFor(files, edited), mtime: "2026-10-27T09:00:00.000Z" }));
    const usdc = await moved(["shared/data/stablecoins/coins/usdc-circle.json"]);
    expect(usdc).toContain("/freezewatch/usdc/");
    expect(usdc).not.toContain("/freezewatch/usdt/");
    expect(await moved(["shared/data/stablecoins/domains/risk-review/buck-bucket-protocol.json"])).toContain("/stablecoins/freeze-free/");
  });

  it("moves a dossier for its own scenario change and the hub for that coin's lifecycle edit", async () => {
    const [coin] = entries;
    const [newer, older] = ["a".repeat(40), "b".repeat(40)];
    const scenarioCommit = "2026-11-04T00:00:00+00:00";
    Object.assign(generator, {
      scenarioLog: `${newer} ${scenarioCommit}\n${older} ${BASE_COMMIT}\n`,
      scenarioFiles: { [newer]: JSON.stringify({ [coin.id]: { review: { status: "draft" } } }), [older]: JSON.stringify({ [coin.id]: { review: { status: "approved" } } }) },
      lifecycleDate: `${LATER_COMMIT}\n`,
    });
    try {
      const edited = await runGenerator({ gitLog: gitLogFor(files), mtime: "2026-10-27T09:00:00.000Z" });
      expect(changedRoutes(baseline, edited)).toEqual(["/learn/scenarios/", `/learn/scenarios/${coin.id}/`, `/stablecoin/${coin.id}/`]);
      expect(edited[`/stablecoin/${coin.id}/`]).toBe(scenarioCommit);
      expect(edited["/learn/scenarios/"]).toBe(LATER_COMMIT);
    } finally {
      Object.assign(generator, { scenarioLog: "", scenarioFiles: {}, lifecycleDate: "" });
    }
  });

  it("gives the root route its own Git date", async () => {
    expect(baseline["/"]).toBe(BASE_COMMIT);

    // A sibling src/app edit must not move the root; only page.tsx owns it.
    const layoutEdit = await runGenerator({
      gitLog: gitLogFor(files, [LAYOUT_PATH]),
      mtime: "2026-10-27T09:00:00.000Z",
    });
    expect(layoutEdit["/"]).toBe(BASE_COMMIT);

    const rootEdit = await runGenerator({
      gitLog: gitLogFor(files, [ROOT_PAGE_PATH]),
      mtime: "2026-10-27T09:00:00.000Z",
    });
    expect(rootEdit["/"]).toBe(LATER_COMMIT);
    expect(changedRoutes(baseline, rootEdit)).toEqual(["/"]);
  });

  it.each([
    ["chain profile", CHAIN_CONTENT_PATH, () => getIndexableChainIds().map((chainId) => `/chains/${chainId}/`)],
    ["peg hub", PEG_TAXONOMY_PATH, () => PEG_HUB_PEGS.flatMap((peg) => (PEG_HUB_SLUGS[peg] ? [`/stablecoins/${PEG_HUB_SLUGS[peg]}/`] : []))],
    ["taxonomy cohort page", TAXONOMY_PAGE_PATH, () => ALL_STABLECOIN_TAXONOMY_PAGES.map((page) => page.href)],
  ])("advances every %s for its shared-source edit", async (_family, source, expected) => {
    const edited = await runGenerator({ gitLog: gitLogFor(files, [source]), mtime: "2026-10-27T09:00:00.000Z" });
    const changed = changedRoutes(baseline, edited);
    expect(changed).toEqual(expected().sort());
    expect(changed.every((route) => edited[route] === LATER_COMMIT)).toBe(true);
  });

  it("dates every chain, peg-hub and taxonomy route in the public route inventory", () => {
    const { chains, pegHubs, taxonomies } = PUBLIC_ROUTE_FAMILY_PATHS;
    expect([...chains, ...pegHubs, ...taxonomies].filter((path) => !(path in baseline))).toEqual([]);
  });

  it("derives chain, peg-hub and taxonomy routes from the supplied per-coin entries", async () => {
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

    generator.gitLog = gitLogFor(files);
    generator.mtime = new Date("2026-10-27T09:00:00.000Z");
    generator.written = null;
    generateSitemapDates({ freshGitDateIndex: true, entries: syntheticEntries });
    const result = generator.written!;

    expect(Object.keys(result).filter((route) => route.startsWith("/chains/"))).toEqual(["/chains/", "/chains/ethereum/"]);
    expect(result["/stablecoins/usd/"]).toBe(BASE_COMMIT);
    expect(result["/stablecoins/inr/"]).toBe(BASE_COMMIT);
    expect(result["/stablecoins/other/"]).toBeUndefined();
    expect(result["/stablecoins/eur/"]).toBeUndefined();
    expect(result["/stablecoins/backing/algorithmic/"]).toBe(BASE_COMMIT);
    expect(result["/stablecoins/backing/rwa/"]).toBe(BASE_COMMIT);
    expect(result["/stablecoins/backing/crypto/"]).toBeUndefined();
  });
});
