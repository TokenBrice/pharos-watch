import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { CliUsageError } from "../lib/cli-args.mjs";
import { EDITORIAL_POLICY } from "@shared/lib/editorial-style";
import { compactEditorialPrompt, runEditorialCli } from "../maintenance/editorial-cli";
import { assertMonotonicPolicyVersion, loadBaselinePolicyFromGit, renderModule, validatePolicy } from "../maintenance/generate-editorial-style";
import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { CaseStudyContentSchema, MethodologyContentSchema, WeeklyContentSchema } from "@shared/types/editorial-content";
import type { CaseStudy, MethodologyChangelogDetailBlock, SummaryHref } from "@shared/types/editorial-content";
import { buildPrStaticCheckPlan, STRUCTURAL_CHECKS } from "../maintenance/run-pr-static-checks";
import { validateMethodologyVersion } from "../lib/editorial-content";
import { buildMethodologyVersionArtifacts } from "../build-data/generate-methodology-versions";
import {
  checkEditorialContent,
  collectMethodologyDiaryViolations,
  editorialPolicyMonotonicityIssues,
  extractEditorialViolationRule,
  scanMethodologyDiaryTokens,
} from "../ci/check-editorial-content";
import * as geo from "../maintenance/run-geo-citation-benchmark";
import { mechanismExplainerIssues } from "../../src/lib/mechanism-explainers/editorial-check";
import { withTempRepo } from "./helpers/test-state";
import {
  checkHomepageHealthCopy,
  collectHomepageCopyFiles,
  findHomepageHealthCopy,
  isHomepageCopyPath,
} from "../ci/check-homepage-health-copy";
import { join } from "node:path";
import { checkSensitivePageCopy, collectSensitiveCopyFindings } from "../ci/check-sensitive-page-copy";

const load = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
describe("methodology declaration validation", () => {
  const entry = (version: string, effectiveAt: number) => ({ version, effectiveAt, title: "", date: "", summary: "", impact: [], commits: [], reconstructed: false });

  it("rejects 5.9 -> 5.90 as a numerically equal version", () => {
    const declare = (next: string) => () => validateMethodologyVersion({ currentVersion: next, changelogPath: "/eq/", changelog: [entry("5.9", 1), entry(next, 2)] });
    expect(declare("5.90")).toThrow(/numerically equal v5\.9\b/);
    expect(declare("5.91")).not.toThrow();
  });

  it("validates current/latest and activation chronology in any runtime mode, including production", () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(() => validateMethodologyVersion({ currentVersion: "1.0", changelogPath: "/drift/", changelog: [entry("2.0", 1000)] })).toThrow(/version drift/i);
      expect(() => validateMethodologyVersion({ currentVersion: "2.0", changelogPath: "/chronology/", changelog: [entry("2.0", 1000), entry("1.9", 2000)] })).toThrow(/activation chronology drift/i);
      expect(() => validateMethodologyVersion({ currentVersion: "2.0", changelogPath: "/valid/", changelog: [entry("2.0", 2000), entry("1.9", 1000)] })).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
    for (const a of buildMethodologyVersionArtifacts()) expect(readFileSync(a.path, "utf8")).toBe(a.contents);
    const release = MethodologyContentSchema.parse(load("shared/data/methodology-changelogs/pricing-pipeline/v1.json"))[0];
    withTempRepo("mv", {
      "shared/data/methodology-changelogs/pricing-pipeline/v1.json": JSON.stringify([release, release]),
    }, (d) => expect(() => buildMethodologyVersionArtifacts(d)).toThrow(/numerically equal/));
  });
});

describe("editorial authoring", () => {
  it("compiles the canonical JSON and keeps all prompts compact", () => {
    const policy = validatePolicy(readFileSync("shared/data/editorial-policy.json", "utf8"));
    expect(policy).toEqual(EDITORIAL_POLICY);
    expect(renderModule(policy)).toBe(readFileSync("shared/lib/editorial-style.generated.ts", "utf8"));
    for (const { id } of policy.registers) {
      expect(Buffer.byteLength(JSON.stringify(compactEditorialPrompt(id)))).toBeLessThan(2000);
    }
  });

  it("distinguishes usage, hard findings, advisory feedback and help", () => {
    using output = vi.spyOn(console, "log").mockImplementation(() => {});
    using help = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    expect(runEditorialCli(["scan", "--file", "missing", "--help"])).toBe(0);
    expect(help).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    expect(() => runEditorialCli(["scan", "--register", "weekly", "--register", "weekly"])).toThrow(CliUsageError);
    const lastJson = () => JSON.parse(output.mock.lastCall![0]);
    expect(runEditorialCli(["prompt", "--register", "ai-summary", "--json"])).toBe(0);
    const prompt = lastJson();
    expect(prompt.register).toBe("coin-summary");
    expect(prompt.hard).toContain("no-clause-dash");
    expect(prompt.advisory).toContain("no-corrective-cleft");
    withTempRepo("editorial", { "a.json": '{"—":[{"title":"A — B"}]}', "b.md": "Delve into the market." }, (dir) => {
      const scan = (file: string) => runEditorialCli(["scan", "--register", "weekly", "--field", "draft", "--json", "--file", join(dir, file)]);
      expect(scan("a.json")).toBe(1);
      expect(lastJson()).toMatchObject({ hard: 1, findings: [{ field: "draft.—[0].title", ruleId: "no-clause-dash" }] });
      expect(scan("b.md")).toBe(0);
      expect(lastJson().advisory).toBeGreaterThan(0);
    });
  });

  it("enforces fail-closed policy version monotonicity against PR_BASE_SHA and isolates non-git fixtures", () => {
    const basePolicyRaw = readFileSync("shared/data/editorial-policy.json", "utf8");
    const basePolicy = validatePolicy(basePolicyRaw);
    const bumpedVersion = `${Math.floor(Number(basePolicy.version)) + 1}.0`;
    const unbumpedEdit = JSON.stringify({ ...basePolicy, oneLineDirective: `${basePolicy.oneLineDirective} (edited)` }, null, 2);
    const bumpedEdit = JSON.stringify({ ...basePolicy, version: bumpedVersion, oneLineDirective: `${basePolicy.oneLineDirective} (edited)` }, null, 2);

    // Non-git temp fixture without editorial-policy.json is skipped cleanly even when PR_BASE_SHA is set.
    withTempRepo("editorial-policy-nongit", { "README.md": "fixture\n" }, (dir) => {
      expect(editorialPolicyMonotonicityIssues(dir, "deadbeef")).toEqual([]);
      expect(loadBaselinePolicyFromGit(dir, { explicitBase: "" })).toBeNull();
      expect(() => loadBaselinePolicyFromGit(dir, { explicitBase: "deadbeef" })).toThrow(/not a git checkout/);
    });

    // Newly initialized git repo with unborn HEAD or absent policy returns null for implicit HEAD.
    withTempRepo("editorial-policy-unborn", { "README.md": "fixture\n" }, (dir) => {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.test");
      expect(loadBaselinePolicyFromGit(dir, { explicitBase: "" })).toBeNull();
      git("add", "README.md");
      git("commit", "-qm", "no policy yet");
      expect(loadBaselinePolicyFromGit(dir, { explicitBase: "" })).toBeNull();
    });

    withTempRepo("editorial-policy-git", {
      "shared/data/editorial-policy.json": basePolicyRaw,
    }, (dir) => {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.test");
      git("add", "shared/data/editorial-policy.json");
      git("commit", "-qm", "base");
      const baseSha = git("rev-parse", "HEAD").trim();

      // 1. Unbumped semantic edit against PR_BASE_SHA fails closed.
      writeFileSync(join(dir, "shared/data/editorial-policy.json"), unbumpedEdit);
      const unbumpedIssues = editorialPolicyMonotonicityIssues(dir, baseSha);
      expect(unbumpedIssues).toEqual([expect.stringContaining("[editorial-policy-version]")]);
      const loadedBase = loadBaselinePolicyFromGit(dir, { explicitBase: baseSha });
      expect(loadedBase).toEqual(basePolicy);
      expect(() => assertMonotonicPolicyVersion(loadedBase!, validatePolicy(unbumpedEdit))).toThrow(/require a version above/);

      // 2. Bumped semantic edit against PR_BASE_SHA passes.
      writeFileSync(join(dir, "shared/data/editorial-policy.json"), bumpedEdit);
      expect(editorialPolicyMonotonicityIssues(dir, baseSha)).toEqual([]);
      expect(() => assertMonotonicPolicyVersion(loadedBase!, validatePolicy(bumpedEdit))).not.toThrow();

      // 3. Unreadable base policy blob or git inspection error fails closed for both explicit base and implicit HEAD.
      const failingShow = vi.fn((cmd: string, args: readonly string[], options?: unknown) => {
        if (args[0] === "ls-tree") return "shared/data/editorial-policy.json\n";
        if (args[0] === "show") throw new Error("blob missing in shallow clone");
        return execFileSync(cmd, args, options as Parameters<typeof execFileSync>[2]);
      }) as unknown as typeof execFileSync;
      const failingLsTree = vi.fn(() => {
        throw new Error("corrupt git object database");
      }) as unknown as typeof execFileSync;
      expect(editorialPolicyMonotonicityIssues(dir, baseSha, failingShow)).toEqual([
        expect.stringMatching(/\[editorial-policy-version\].*Unable to read base policy/),
      ]);
      expect(() => loadBaselinePolicyFromGit(dir, { explicitBase: baseSha, execGit: failingShow })).toThrow(
        /Failed to read shared\/data\/editorial-policy\.json/,
      );
      expect(() => loadBaselinePolicyFromGit(dir, { explicitBase: "", execGit: failingShow })).toThrow(
        /Failed to read shared\/data\/editorial-policy\.json/,
      );
      expect(() => loadBaselinePolicyFromGit(dir, { explicitBase: "", execGit: failingLsTree })).toThrow(
        /Failed to inspect shared\/data\/editorial-policy\.json/,
      );
      expect(editorialPolicyMonotonicityIssues(dir, "0".repeat(40))).toEqual([
        expect.stringMatching(/\[editorial-policy-version\].*Unable to inspect base policy/),
      ]);

      // 4. Deleting editorial-policy.json when base has it fails closed.
      rmSync(join(dir, "shared/data/editorial-policy.json"));
      expect(editorialPolicyMonotonicityIssues(dir, baseSha)).toEqual([
        expect.stringMatching(/\[editorial-policy-version\].*missing in HEAD/),
      ]);
    });
  });
});

describe("authored editorial JSON", () => {
  it("keeps inferred recursive readonly views, six weights and internal-path hrefs", () => {
    const weights = { kind: "weights", values: ["1", "2", "3", "4", "5", "6"] } as const;
    const nested = { kind: "section", heading: "Nested", blocks: [weights] } as const satisfies MethodologyChangelogDetailBlock;
    expectTypeOf(nested).toMatchTypeOf<MethodologyChangelogDetailBlock>();
    expectTypeOf<Extract<MethodologyChangelogDetailBlock, { kind: "section" }>["blocks"]>().toEqualTypeOf<readonly MethodologyChangelogDetailBlock[]>();
    expectTypeOf<Extract<MethodologyChangelogDetailBlock, { kind: "weights" }>["values"]>().toEqualTypeOf<readonly [string, string, string, string, string, string]>();
    expectTypeOf<CaseStudy["lead"]>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<SummaryHref>().toEqualTypeOf<`/${string}`>();
    expectTypeOf<"https://example.com">().not.toMatchTypeOf<SummaryHref>();
    const entry = { version: "1.0", title: "Title", date: "2026-10-19", effectiveAt: 0, summary: "Summary", impact: [], commits: [], reconstructed: false };
    const mover = { assetId: "coin", fromGrade: "B", toGrade: "A", reason: "New backing evidence" };
    expect(MethodologyContentSchema.parse([{ ...entry, movers: [mover] }])[0].movers).toEqual([mover]);
    expect(MethodologyContentSchema.safeParse([{ ...entry, movers: [{ ...mover, reason: undefined }] }]).success).toBe(false);
    expect(MethodologyContentSchema.parse([{ ...entry, detail: [nested] }])[0].detail).toEqual([nested]);
    expect(MethodologyContentSchema.safeParse([{ ...entry, detail: [{ ...nested, unexpected: true }] }]).success).toBe(false);
    for (const values of [weights.values.slice(1), [...weights.values, "7"]]) {
      expect(MethodologyContentSchema.safeParse([{ ...entry, detail: [{ ...nested, blocks: [{ ...weights, values }] }] }]).success).toBe(false);
    }
    const weekly = WeeklyContentSchema.parse(load("src/data/changelogs/2026-08-02.json"));
    expect(WeeklyContentSchema.safeParse({ ...weekly, summary: [{ ...weekly.summary[0], href: "//example.com" }] }).success).toBe(false);
  });

  it("gates authored prose, preserves verbatim labels and ratchets legacy findings", async () => {
    const notices = (title: string, message: string, status?: string) => JSON.stringify({ status, notices: [{ title, message }] });
    const weekly = WeeklyContentSchema.parse(load("src/data/changelogs/2026-08-23.json"));
    const history = MethodologyContentSchema.parse(load("shared/data/methodology-changelogs/depeg-dews/v6.json"));
    const bad = "Supply — fell.";
    history[0].summary = bad;
    await withTempRepo("pharos-editorial-content", {
      "data/ai-summaries.json": JSON.stringify({
        demo: { title: bad, text: "Delve into the market." },
        ranked: { title: "T", text: "Exit is the weakest pillar on the {{grade}} card." },
        rested: { title: "T", text: "The exit pillar of the {{grade}} card rests on one route." },
        dated: { title: "T", text: "The pool was empty on 22 December 2026. Claims end on January 8, 2027.", updatedAt: "2026-12-23", factsAsOf: "2026-12-07" },
        month: { title: "T", text: "At the November 2026 examination. The year closes in December 2026.", updatedAt: "2026-12-23", factsAsOf: "2026-10-19" },
      }),
      "shared/data/annotations/coins/demo.json": JSON.stringify([{ label: bad, quoted: true, note: bad }, { label: bad }]),
      "shared/data/methodology-changelogs/depeg-dews/v6.json": JSON.stringify(history),
      "src/data/changelogs/2026-08-23.json": JSON.stringify({
        ...weekly, headline: "a".repeat(121) + bad, fieldNotes: bad,
        summary: Array(10).fill({ tag: "design", label: "New", description: "a".repeat(221) }),
      }),
      "shared/data/stablecoins/coins/demo.json": "{}",
      "shared/data/stablecoins/coins/hard.json": notices("Paused — act now", "Redeem — soon."),
      "shared/data/stablecoins/coins/advisory.json": notices("T", "Delve into the landscape.", "active"),
      "shared/data/stablecoins/coins/frozen.json": notices("Paused — act now", "Redeem — soon.", "frozen"),
      "shared/data/stablecoins/coins/bad.json": "{",
      "shared/data/stablecoins/coins/long.json": JSON.stringify({
        notices: [{ title: "t".repeat(81), message: "m".repeat(501) }, {}, {}, {}],
      }),
      "public/datasets/stablecoin-cemetery.json": "{\"rows\":[]}",
      "shared/lib/methodology-versions/registry.generated.ts": "export {};",
      "shared/data/methodology-changelogs/index.ts": "export {};",
      "src/data/changelogs/index.ts": "export {};",
      "src/lib/case-studies/index.ts": 'import"./usdc-svb-2023.json";',
      "src/lib/case-studies/usdc-svb-2023.json": JSON.stringify({ ...(load("src/lib/case-studies/usdc-svb-2023.json") as object), subtitle: bad }),
      "src/data/blog/posts/a.md": bad, "src/data/blog/index.ts": `const BLOG_POSTS=[{slug:"a",title:"${bad}"}];`,
      "src/lib/mechanism-explainers/x.ts": `const content={h:"${bad}"};`, "data/failure-scenarios.json": '{"c":{"thesis":"low-risk"}}',
      "shared/data/dead-stablecoins.json": `[{"id":"x","epitaph":"obituary","obituary":"${bad}"}]`,
      "src/lib/compare-pages.ts": 'const COMPARISON_EDITORIAL={a:{intro:"low-risk"}};',
      "src/lib/case-studies/nested/prose.ts": "export {};",
      "src/lib/case-studies/nested/unregistered.json": "{}",
      "src/lib/case-studies/__mocks__/prose.ts": "export {};",
      "src/lib/case-studies/node_modules/prose.ts": "export {};",
      "src/lib/case-studies/__tests__/ignored.json": "not JSON",
      "src/lib/case-studies/.hidden/ignored.json": "not JSON",
      "src/lib/case-studies/.ignored.json": "not JSON",
      "src/lib/case-studies/ignored.md": "Not authored JSON content.",
      "src/app/dependency-map/content.json": readFileSync("src/app/dependency-map/content.json", "utf8"),
      "src/lib/dependency-exposure-content.json": readFileSync("src/lib/dependency-exposure-content.json", "utf8"),
    }, async (cwd) => {
      const issues = await checkEditorialContent(cwd);
      const hard = issues.filter((issue) => issue.includes("[no-clause-dash]")).join("\n");
      const all = issues.join("\n");
      for (const k of ["demo.title", "[0].note", "[1].label", ".summary", ":headline", ":fieldNotes", "svb-2023.json:subtitle", "a.md:body", "a.title", "x.ts:h", "x.obituary"]) expect(hard).toContain(k);
      expect(all).toContain("c.thesis"); expect(all).toContain("a.intro"); expect(all).not.toContain("x.epitaph");
      expect(issues.filter((issue) => issue.includes("[no-pillar-ranking]")).map((issue) => issue.split(" ")[0])).toEqual(["data/ai-summaries.json:ranked.text"]);
      expect(issues.filter((issue) => issue.includes("[fact-date]"))).toEqual(["dated", "month"].map((id, i) => `data/ai-summaries.json:${id}.factsAsOf [fact-date] The text states a fact of ${["2026-12-22", "2026-11"][i]}`));
      expect(hard).not.toContain("[0].label");
      expect(hard).not.toContain(".impact[");
      for (const rule of ["headline-length", "summary-count", "label-length", "description-length", "stale-editorial-allowance"]) {
        expect(issues.some((issue) => issue.includes(`[${rule}]`))).toBe(true);
      }
      for (const path of ["nested/prose.ts", "__mocks__/prose.ts", "node_modules/prose.ts"]) {
        expect(issues).toContain(`src/lib/case-studies/${path}: Prose must be authored as JSON, not TypeScript`);
      }
      expect(issues).toContain("src/lib/case-studies/nested/unregistered.json: Content source is not registered");
      expect(issues.some((issue) => issue.includes("ignored"))).toBe(false);
      const coinIssues = issues.filter((issue) => issue.startsWith("shared/data/stablecoins/"));
      expect(coinIssues.filter((issue) => issue.startsWith("shared/data/stablecoins/coins/bad.json: SyntaxError"))).toHaveLength(1);
      expect(coinIssues.filter((issue) => issue.includes("long.json"))).toHaveLength(3);
      expect(coinIssues.filter((issue) => !issue.includes("bad.json") && !issue.includes("long.json"))).toEqual(["title", "message"].map((field) => `shared/data/stablecoins/coins/hard.json:notices[0].${field} [no-clause-dash] —`));
    });
    expect(geo.evaluateOfflineReadiness()).toMatchObject({ status: "pass", totalQueries: 75, routesValid: 75 });
    for (const r of [await geo.collectGa4AiReferrals({ env: {} }), await geo.collectCloudflareAiCrawlers({ env: {} })]) expect(r.reason).toBe("missing-credentials");
    expect(geo.AI_CRAWLER_USER_AGENTS).not.toContain("Google-Extended");
    const zoneTag = "a".repeat(32);
    const counts = Object.fromEntries(geo.AI_CRAWLER_USER_AGENTS.map((_, i) => [`c${i}`, [200, 401, 404].map((edgeResponseStatus) => ({ count: 1, dimensions: { edgeResponseStatus } }))]));
    const cf = await geo.collectCloudflareAiCrawlers({ env: { CLOUDFLARE_ZONE_ID: zoneTag, CLOUDFLARE_ZONE_ANALYTICS_READ: "t" }, fetchImpl: async (_, init) => {
      expect(JSON.parse(String(init?.body)).query).toContain('edgeResponseContentTypeName: "md"');
      return Response.json({ data: { viewer: { zones: [{ zoneTag, ...counts, mdType: [], mdPath: [] }] } } });
    } });
    expect(cf.crawlers.find((row) => row.crawler === "ChatGPT-User")?.statusCounts).toEqual({ 200: 1, 401: 1, other: 1 });
    expect(geo.UNOBSERVABLE_AI_ROBOTS_DIRECTIVES).toEqual(["Google-Extended", "Applebot-Extended"]);
    const ga4Env = { GA4_PROPERTY_ID: "123", GA4_ACCESS_TOKEN: "tok" };
    const badEnv = await geo.collectGa4AiReferrals({ env: ga4Env, fetchImpl: async () => Response.json({}) });
    const ga4 = (rowCount: number, value = "1") => geo.collectGa4AiReferrals({ env: ga4Env, fetchImpl: async () => Response.json({ dimensionHeaders: [{ name: "sessionSource" }, { name: "landingPagePlusQueryString" }], metricHeaders: [{ name: "sessions" }, { name: "engagedSessions" }, { name: "screenPageViews" }], rowCount, rows: [{ dimensionValues: [{ value: "chatgpt.com" }, { value: "/" }], metricValues: [{ value }, { value: "1" }, { value: "1" }] }] }) });
    const [trunc, short, badMetric, ok] = [await ga4(10_000), await ga4(2), await ga4(1, "bad"), await ga4(1)];
    expect([short.status, short.totalSessions, ok.totalSessions]).toEqual(["unavailable", null, 1]);
    expect([badEnv.reason, trunc.reason, short.reason, badMetric.reason]).toEqual(["ga4-invalid-envelope", "ga4-result-truncated", "ga4-row-count-mismatch", "ga4-invalid-metric-value"]);
  });

  it("wires authored JSON validation into the owning structural guard", () => {
    const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
    expect(packageJson.scripts["check:structural"]).toBe("node --import tsx scripts/maintenance/run-pr-static-checks.ts --structural");
    expect(STRUCTURAL_CHECKS).toContain("check:editorial-content");
    expect(packageJson.scripts["check:editorial-content"]).toContain("scripts/ci/check-editorial-content.ts");
    for (const path of [
      "shared/data/methodology-changelogs/safety-score/v10.json",
      "src/data/changelogs/2026-08-02.json",
      "src/lib/case-studies/usdc-svb-2023.json",
      "src/app/dependency-map/content.json",
      "src/lib/mechanism-explainers/fiat-backed.ts",
      "shared/lib/selector/why-keys.ts",
      "src/app/screener/picker/page.tsx",
      "src/components/selector/selector-wizard.tsx",
      "scripts/fixtures/selector-editorial-examples.md",
    ]) {
      expect(buildPrStaticCheckPlan([path], { group: "guards" }).commands.map((command) => command.name), path).toContain("check:editorial-content");
    }
  });

  it("ratchets methodology R1 patch-diary mentions shrink-only across content and sections", () => {
    expect(collectMethodologyDiaryViolations()).toEqual([]);

    withTempRepo("pharos-methodology-r1-missing", { "README.md": "ok\n" }, (dir) => {
      expect(collectMethodologyDiaryViolations(dir, {})).toEqual([
        expect.stringContaining("[methodology-r1-diary] Required methodology prose scan target is missing"),
      ]);
    });

    const baseFiles = {
      "src/lib/methodology-content/sample.ts": [
        `export const SAMPLE = {`,
        `  id: "sample-v1.0",`,
        `  href: "/methodology/scoring-changelog/archive/v9/#scoring-v9-1",`,
        `  text: "Grandfathered rule from v4.2 stays allowed.",`,
        `};`,
      ].join("\n"),
      "src/app/methodology/sections/sample-section.tsx": [
        `export function SampleSection() {`,
        `  return <section id="sample-v2.0"><a href="/docs/v3.0">Current rule since v5.1.</a></section>;`,
        `}`,
      ].join("\n"),
      "src/app/methodology/sections/sample-section.test.tsx": `export const ignored = "Since v9.9 test fixture";\n`,
      "src/lib/dependency-exposure-content.json": JSON.stringify({
        title: "Dependency Exposure",
        markdownParagraphs: ["Current rules without version history."],
      }),
    };
    const baseline = {
      "src/lib/methodology-content/sample.ts": ["v4.2"],
      "src/app/methodology/sections/sample-section.tsx": ["since v5.1"],
    };

    // Quoted id/href keys stay exempt just like unquoted identifier keys.
    expect(scanMethodologyDiaryTokens("sample.ts", 'export const Q = { "id": "version-v4.1", "href": "/methodology/v4.1" };')).toEqual([]);
    expect(extractEditorialViolationRule('src/lib/methodology-content/sample.ts: [methodology-r1-diary] New version diary mention "v4.2"')).toBe("methodology-r1-diary");
    expect(extractEditorialViolationRule("shared/data/stablecoins/coins/hard.json:notices[0].title [no-clause-dash] —")).toBe("no-clause-dash");
    expect(extractEditorialViolationRule("src/lib/case-studies/demo.json:sections[12].lead[0] [headline-length] too long")).toBe("headline-length");
    expect(extractEditorialViolationRule("shared/data/stablecoins/coins/bad.json: SyntaxError")).toBe("editorial-content");

    withTempRepo("pharos-methodology-r1", baseFiles, (dir) => {
      expect(collectMethodologyDiaryViolations(dir, baseline)).toEqual([]);

      // Adding a diary mention inside Dependency Exposure JSON fails.
      writeFileSync(
        join(dir, "src/lib/dependency-exposure-content.json"),
        JSON.stringify({ title: "Dependency Exposure", markdownParagraphs: ["Since v7.99, exposure weights changed."] }),
      );
      expect(collectMethodologyDiaryViolations(dir, baseline)).toEqual([
        expect.stringContaining('src/lib/dependency-exposure-content.json: [methodology-r1-diary] New version diary mention "since v7.99"'),
      ]);
      writeFileSync(join(dir, "src/lib/dependency-exposure-content.json"), baseFiles["src/lib/dependency-exposure-content.json"]);

      // Adding a new diary mention in either directory fails.
      writeFileSync(
        join(dir, "src/lib/methodology-content/sample.ts"),
        `${baseFiles["src/lib/methodology-content/sample.ts"]}\nexport const NEW = "Since v7.99 adds a diary note.";\n`,
      );
      expect(collectMethodologyDiaryViolations(dir, baseline)).toEqual([
        expect.stringContaining('src/lib/methodology-content/sample.ts: [methodology-r1-diary] New version diary mention "since v7.99"'),
      ]);

      // Duplicating an existing grandfathered token also fails (multiset check).
      writeFileSync(
        join(dir, "src/lib/methodology-content/sample.ts"),
        `${baseFiles["src/lib/methodology-content/sample.ts"]}\nexport const DUP = "Another v4.2 mention.";\n`,
      );
      expect(collectMethodologyDiaryViolations(dir, baseline)).toEqual([
        expect.stringContaining('src/lib/methodology-content/sample.ts: [methodology-r1-diary] New version diary mention "v4.2"'),
      ]);

      // Removing a grandfathered mention requires shrinking the baseline.
      writeFileSync(join(dir, "src/lib/methodology-content/sample.ts"), `export const SAMPLE = "Current rule without version prefix.";\n`);
      expect(collectMethodologyDiaryViolations(dir, baseline)).toEqual([
        expect.stringContaining('src/lib/methodology-content/sample.ts: [stale-methodology-r1-allowance] Remove retired diary baseline entry "v4.2"'),
      ]);
    });
  });

  it("validates weekly metadata without normalizing authored values", () => {
    const input = load("src/data/changelogs/2026-08-02.json");
    const parsed = WeeklyContentSchema.parse(input);
    expect(parsed).toEqual(input);
    expect(WeeklyContentSchema.safeParse({ ...parsed, dateRange: { from: "2026-02-30", to: "2026-07-27" } }).success).toBe(false);
    expect(WeeklyContentSchema.safeParse({ ...parsed, dateRange: { from: "2026-10-08", to: "2026-10-08" } }).success).toBe(false);
    expect(WeeklyContentSchema.safeParse({ ...parsed, dateRange: { from: "2026-07-26", to: "2026-08-01" } }).success).toBe(false);
    expect(WeeklyContentSchema.safeParse({ ...parsed, summary: [{ ...parsed.summary[0], href: "https://example.com" }] }).success).toBe(false);
    expect(WeeklyContentSchema.safeParse({ ...parsed, stats: { totalCommits: 0 } }).success).toBe(false);
    expect(WeeklyContentSchema.safeParse({ ...parsed, fieldNotes: Array(81).fill("word").join(" ") }).success).toBe(false);
  });

  it("validates case metadata and section identity without changing prose", () => {
    const input = load("src/lib/case-studies/usdc-svb-2023.json");
    const parsed = CaseStudyContentSchema.parse(input);
    expect(parsed).toEqual(input);
    expect(CaseStudyContentSchema.safeParse({ ...parsed, outcome: "recovered" }).success).toBe(false);
    expect(CaseStudyContentSchema.safeParse({ ...parsed, sections: [parsed.sections[0], parsed.sections[0]] }).success).toBe(false);
    expect(CaseStudyContentSchema.safeParse({ ...parsed, metaDescription: "x".repeat(161) }).success).toBe(false);
  });

  it("preserves section-id acceptance with an unambiguous linear-time validator", () => {
    const study = CaseStudyContentSchema.parse(load("src/lib/case-studies/usdc-svb-2023.json"));
    const section = study.sections[0];
    // eslint-disable-next-line security/detect-unsafe-regex -- Legacy acceptance oracle; only bounded inputs are matched.
    const originalPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
    const alphabet = ["a", "0", "-", "A", "_", " ", "\n", "\r", "\u2028", "\u2029"];
    let candidates = [""];
    const accepts = (id: string) => CaseStudyContentSchema.safeParse({ ...study, sections: [{ ...section, id }] }).success;
    for (let length = 0; length <= 3; length++) {
      for (const id of candidates) expect(accepts(id), JSON.stringify(id)).toBe(originalPattern.test(id));
      candidates = candidates.flatMap((prefix) => alphabet.map((character) => prefix + character));
    }
    expect(accepts("a-0-b1")).toBe(true);
    expect(accepts(`a${"-".repeat(10_000)}b`)).toBe(false);
  });

});

describe("mechanism explainer guard", () => {
  const PREFIX = "src/lib/mechanism-explainers: ";
  type DraftContent = Record<string, {
    archetype: string;
    representativeCoins: { coinId: string; note: string }[];
    whatToWatch: string[];
  }>;
  const content = (): DraftContent => ({
    tbill: {
      archetype: "tbill",
      representativeCoins: [{ coinId: "ustb-superstate", note: "NAV-accreting short-duration Treasury fund share." }],
      whatToWatch: [],
    },
    "synthetic-delta-neutral": {
      archetype: "synthetic-delta-neutral",
      representativeCoins: [],
      whatToWatch: ["DEWS skips NAV wrappers."],
    },
  });
  const world = (edit: (draft: ReturnType<typeof content>) => void = () => {}) => {
    const draft = content();
    edit(draft);
    return { archetypes: ["tbill"], content: draft };
  };

  it("passes on the authored sources", () => {
    expect(mechanismExplainerIssues()).toEqual([]);
  });

  it.each([
    ["a content/archetype mismatch", world((draft) => { draft.tbill.archetype = "cdp"; }), [`${PREFIX}tbill content declares archetype cdp`]],
    ["an untracked representative coin", world((draft) => { draft.tbill.representativeCoins = [...draft.tbill.representativeCoins, { coinId: "ghost-coin", note: "" }]; }), [`${PREFIX}tbill representative coin ghost-coin is not tracked`]],
    ["a coin resolving to another archetype", { ...world(), resolveArchetype: () => "cdp" }, [`${PREFIX}tbill representative coin ustb-superstate resolves to cdp`]],
    ["a quarterly claim without a quarterly mechanism", {
      archetypes: ["rwa-credit-fund"],
      content: { ...content(), "rwa-credit-fund": { archetype: "rwa-credit-fund", representativeCoins: [{ coinId: "ustb-superstate", note: "Quarterly redemptions." }], whatToWatch: [] } },
      resolveArchetype: () => "rwa-credit-fund",
    }, [`${PREFIX}ustb-superstate claims quarterly redemptions without a reviewed quarterly mechanism`]],
    ["a full DEWS coverage claim", world((draft) => { draft.tbill.whatToWatch = ["DEWS gives full coverage of venues."]; }), [`${PREFIX}tbill DEWS bullet claims full coverage: DEWS gives full coverage of venues.`]],
    ["an archetype with no NAV wrapper", { ...world(), activeNavMembers: [] }, [`${PREFIX}synthetic-delta-neutral has no active NAV wrapper to qualify DEWS coverage`]],
    ["a NAV bullet that overstates coverage", world((draft) => { draft["synthetic-delta-neutral"].whatToWatch = ["DEWS covers every wrapper."]; }), [`${PREFIX}synthetic-delta-neutral DEWS bullet overstates coverage: DEWS covers every wrapper.`]],
    ["a NAV archetype with no DEWS bullet", world((draft) => { draft["synthetic-delta-neutral"].whatToWatch = ["Watch redemption terms."]; }), [`${PREFIX}synthetic-delta-neutral DEWS bullet no longer names the NAV exception`]],
  ])("flags %s", (_name, overrides, expected) => {
    expect(mechanismExplainerIssues(overrides)).toEqual(expected);
  });
});

const CALM_HOMEPAGE = {
  "src/app/page.tsx": "export default function Page() { return <main>Updating</main>; }",
  "src/components/homepage/home-alt-hero.tsx": "export const Hero = () => <p>Market pulse</p>;",
  "src/components/homepage/home-section-error-boundary.tsx": "export const notice = 'temporarily unavailable';",
  "src/components/home-alt-mini-cards/peg-health-card.tsx": "export const Card = () => <p>Peg data</p>;",
};

describe("homepage health copy guard", () => {
  it("validates required sources, calm copy, warnings, callouts, and path scoping", () => {
    withTempRepo("pharos-homepage-copy", {}, (cwd) => expect(() => checkHomepageHealthCopy({ cwd })).toThrow());
    withTempRepo("pharos-homepage-copy", CALM_HOMEPAGE, (cwd) => {
      const out: string[] = [];
      expect(checkHomepageHealthCopy({ cwd, stdout: { write: (t) => out.push(t) }, stderr: { write: () => { throw new Error("unexpected"); } } })).toBe(0);
      expect([out.join("").includes("3 files scanned"), findHomepageHealthCopy(collectHomepageCopyFiles(cwd), cwd)]).toEqual([true, []]);
    });
    withTempRepo("pharos-homepage-copy", {
      ...CALM_HOMEPAGE,
      "src/app/page.tsx": "export const notice = 'Data quality warning';",
      "src/components/homepage/home-alt-hero.tsx": "export const Hero = () => <p>Data is stale</p>;",
    }, (cwd) => {
      expect(findHomepageHealthCopy(collectHomepageCopyFiles(cwd), cwd)).toEqual([
        { file: "src/app/page.tsx", match: "Data quality warning" },
        { file: "src/components/homepage/home-alt-hero.tsx", match: ">Data is stale<" },
      ]);
      expect(checkHomepageHealthCopy({ cwd, stdout: { write: () => { throw new Error("unexpected"); } }, stderr: { write: () => {} } })).toBe(1);
    });
    const added = ["src/components/home-alt-mini-cards/callout.tsx", "src/components/homepage/homepage-client-view-model.ts"];
    withTempRepo("pharos-homepage-copy", { ...CALM_HOMEPAGE, ...Object.fromEntries(added.map((f) => [f, "export const warning = 'Data quality warning';"])) }, (cwd) => {
      expect([collectHomepageCopyFiles(cwd).length, findHomepageHealthCopy(collectHomepageCopyFiles(cwd), cwd).map(({ file }) => file)]).toEqual([5, added]);
    });
    for (const f of ["src/app/page.tsx", "src/components/homepage/home-alt-hero.tsx", "src/components/homepage/homepage-title.tsx", "src/components/homepage/homepage-client-view-model.ts", "src/components/home-alt-mini-cards/peg-health-card.tsx", "scripts/ci/check-homepage-health-copy.ts", "scripts/lib/homepage-copy-policy.mjs"]) expect(isHomepageCopyPath(f), f).toBe(true);
    for (const f of ["src/components/stablecoin-directory/stablecoin-table.tsx", "src/components/homepage/home-section-error-boundary.tsx", "src/components/home-alt-mini-cards/fixture.json", "src/components/home-alt-mini-cards/__tests__/emblem.tsx", "src/components/homepage/home-hero.test.tsx", "src/components/home-alt-hero.tsx", "src/components/homepage/nested/home-alt-hero.tsx", "src/app/depeg/page.tsx"]) expect(isHomepageCopyPath(f), f).toBe(false);
  });
});

describe("sensitive page copy", () => {
  it("reports scanned count and enforces comment exclusion, multiline detection, and line numbers", () => {
    withTempRepo("pharos-sensitive-copy", {
      "pages/first.tsx": "export const copy = 'Funding information';", "pages/nested/second.css": ".safe { color: white; }",
      "pages/__tests__/ignored.tsx": "export const copy = 'connect wallet';", "pages/ignored.json": '{"copy":"connect wallet"}', "outside/page.tsx": "export const copy = 'connect wallet';",
    }, (cwd) => {
      const out: string[] = [], err: string[] = [];
      expect(checkSensitivePageCopy({ roots: ["pages", "missing"], cwd, stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } })).toBe(0);
      expect([out.join("").includes("2 files scanned"), err]).toEqual([true, []]);
    });
    withTempRepo("pharos-sensitive-copy", { "pages/page.tsx": "// connect wallet is forbidden\nconst first = 'connect wallet';\nconst second = `claim\nyour tokens`;" }, (cwd) => {
      expect(collectSensitiveCopyFindings([join(cwd, "pages/page.tsx")], cwd)).toMatchObject([
        { file: "pages/page.tsx", line: 2, id: "connect-wallet", term: "connect wallet" },
        { file: "pages/page.tsx", line: 3, id: "claim-or-airdrop", term: "claim your tokens" },
      ]);
      const err: string[] = [];
      expect(checkSensitivePageCopy({ roots: ["pages"], cwd, stdout: { write: () => { throw new Error("unexpected"); } }, stderr: { write: (t) => err.push(t) } })).toBe(1);
      expect(err.join("")).toContain("pages/page.tsx:2 [connect-wallet]");
      expect(err.join("")).toContain("pages/page.tsx:3 [claim-or-airdrop]");
    });
  });
});
