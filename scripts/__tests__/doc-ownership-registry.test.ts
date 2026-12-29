import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  collectMarkdownReferences,
  mergeMarkdownSectionRanges,
  parseMarkdownSections,
  resolveMarkdownSectionRange,
} from "../lib/doc-markdown.mts";
import { getVerifiedDocFiles } from "../lib/doc-files.mts";
import {
  DECLARED_TEST_OWNERSHIP,
  PATH_FAMILIES,
  RUNBOOK_INDEX,
  createOwnershipGlobMatcher,
  unmatchedOwnershipGlobs,
  type DocOwnershipRegistry,
} from "../lib/doc-ownership-registry.mts";
import { buildPrImportGraph, selectImportGraphTests } from "../lib/pr-import-graph.mts";
import { assertExecutableTestFiles } from "../lib/critical-ownership.mts";
import { assertRunbookIndexComplete, collectRunbookIndex } from "../maintenance/generate-runbook-index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const ownership = JSON.parse(readFileSync(resolve(REPO_ROOT, "docs/doc-ownership.json"), "utf8")) as DocOwnershipRegistry;
const mappings = ownership.mappings ?? [];
const trackedFiles = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
const tracked = (glob: string) => trackedFiles.filter(createOwnershipGlobMatcher(glob));

describe("Markdown section ranges", () => {
  it("uses renderer slugs, UTF-8 source, nested sections, and global duplicate headings", () => {
    const content = "# Guide\n\n## Café\né😀\n### Child\nnested\n## Café\nsecond\n# End\n";
    const document = parseMarkdownSections(content);
    expect([...document.sections.keys()]).toEqual([...collectMarkdownReferences(content).anchors]);
    const first = resolveMarkdownSectionRange(document, "café");
    expect(first).toEqual({ startLine: 2, endLine: 6, start: content.indexOf("## Café"), end: content.lastIndexOf("## Café") });
    const section = content.slice(first.start, first.end);
    expect(section).toBe("## Café\né😀\n### Child\nnested\n");
    expect(Buffer.byteLength(section, "utf8")).toBeGreaterThan(section.length);
    const second = resolveMarkdownSectionRange(document, "café-1");
    expect(content.slice(second.start, second.end)).toBe("## Café\nsecond\n");
    const child = resolveMarkdownSectionRange(document, "child");
    expect(content.slice(child.start, child.end)).toBe("### Child\nnested\n");
  });

  it("ignores backtick and tilde fenced headings and supports renderer setext headings", () => {
    const content = "# Guide\n## Real\n```md\n## Fake\n```\n~~~md\n# Also fake\n~~~\nText\n## Next\nend\n\nSetext\n======\nlast";
    const document = parseMarkdownSections(content);
    expect([...document.sections.keys()]).toEqual(["guide", "real", "next", "setext"]);
    const range = resolveMarkdownSectionRange(document, "real");
    expect(content.slice(range.start, range.end)).toBe("## Real\n```md\n## Fake\n```\n~~~md\n# Also fake\n~~~\nText\n");
    const setext = resolveMarkdownSectionRange(document, "setext");
    expect(content.slice(setext.start, setext.end)).toBe("Setext\n======\nlast");
    expect(() => resolveMarkdownSectionRange(document, "fake")).toThrow("Missing Markdown anchor: #fake");
  });

  it("scans formatted headings, link targets and images outside code only", () => {
    const content = [
      "# **Café** [__docs__](a(b)) `__id__` ###", "![label](image.png \"title\") ``[skip](a)``",
      "~~~~", "~~~", "## Fake", "[skip](b)", "~~~~", "```", "![skip](c)", "```",
      "## Same", "### Same", "###### Same",
    ].join("\r\n");
    const refs = collectMarkdownReferences(content);
    expect([...refs.anchors]).toEqual(["café-docs-__id__", "same", "same-1", "same-2"]);
    expect(refs.links).toEqual(["a(b)", "image.png"]);
    expect(parseMarkdownSections(content).sections.get("same")?.start).toBe(content.indexOf("## Same"));
  });

  it("unions overlapping and adjacent sections without mutating source ranges", () => {
    const document = parseMarkdownSections("# Guide\n## One\none\n### Child\nchild\n## Two\ntwo\n# End\n");
    const one = resolveMarkdownSectionRange(document, "one");
    const child = resolveMarkdownSectionRange(document, "child");
    const two = resolveMarkdownSectionRange(document, "two");
    const original = { ...one };
    expect(mergeMarkdownSectionRanges([two, child, one, one])).toEqual([{ ...one, end: two.end, endLine: two.endLine }]);
    expect(one).toEqual(original);
    expect(mergeMarkdownSectionRanges([child, document.whole, two])).toEqual([document.whole]);
    expect(mergeMarkdownSectionRanges([])).toEqual([]);
  });
});

describe("doc-ownership registry integrity", () => {
  it("rejects dead mapping, testOwnership and runbook globs", () => {
    expect(unmatchedOwnershipGlobs(ownership, trackedFiles)).toEqual([]);
    const api = PATH_FAMILIES.find((family) => family.id === "worker-api-auth")!;
    expect(unmatchedOwnershipGlobs({ mappings: [{ ...api, sources: api.sourceGlobs }] }, trackedFiles)).toEqual([]);
    expect(unmatchedOwnershipGlobs({ mappings: [{ id: "dead", label: "Dead", risk: "low", sources: ["missing/**"] }] }, trackedFiles))
      .toEqual(["dead: missing/**"]);
    const book = RUNBOOK_INDEX[0];
    expect(unmatchedOwnershipGlobs({ runbooks: [{ ...book, sources: ["missing/**"] }] }, trackedFiles))
      .toEqual([`${book.path}: missing/**`]);
  });

  it("resolves one optional contract document and renderer anchor per family", () => {
    for (const { id, doc } of mappings) {
      if (doc === undefined) continue;
      expect(typeof doc, id).toBe("string");
      const [path, anchor, extra] = doc.split("#");
      expect(extra, doc).toBeUndefined();
      expect(anchor, doc).not.toBe("");
      expect(path, id).toMatch(/\.md$/);
      expect(trackedFiles, id).toContain(path);
      if (anchor) {
        const { anchors } = collectMarkdownReferences(readFileSync(resolve(REPO_ROOT, path), "utf8"));
        expect(anchors.has(anchor), doc).toBe(true);
      }
    }
  });

  it("assigns a specific family to every flat Worker library module", () => {
    const matchers = PATH_FAMILIES.filter((family) => family.tier === "specific")
      .flatMap((family) => family.sourceGlobs.map(createOwnershipGlobMatcher));
    expect(tracked("worker/src/lib/*.ts").filter((file) => !matchers.some((match) => match(file)))).toEqual([]);
  });

  it("routes runbooks from operational sources without matching incidental yield references", () => {
    const books = (path: string) => RUNBOOK_INDEX.filter((book) =>
      book.sources?.some((glob) => createOwnershipGlobMatcher(glob)(path))).map((book) => book.path);
    for (const book of RUNBOOK_INDEX) expect(book.sources?.length, book.path).toBeGreaterThan(0);
    expect(books("shared/lib/yield-scoring.ts")).toEqual([]);
    expect(books("shared/data/stablecoins/coins/yusd-aegis.json")).toEqual([]);
    expect(books("worker/src/cron/sync-yield-supplemental.ts")).toEqual(["docs/runbooks/yield-supplemental-snapshot.md"]);
    expect(books("worker/src/cron/yield-sync/benchmarks.ts")).toEqual(["docs/runbooks/yield-benchmark-fallback-stale.md"]);
  });

  it("keeps reading-bloat fields out of the slim ownership registry", () => {
    expect(ownership).not.toHaveProperty("refSets");
    expect(ownership).not.toHaveProperty("baseDocs");
    expect(ownership).not.toHaveProperty("coreRules");
    expect(ownership).not.toHaveProperty("skills");
    for (const mapping of mappings) {
      expect(mapping, mapping.id).not.toHaveProperty("reading");
      expect(mapping, mapping.id).not.toHaveProperty("requiredRefSets");
      expect(mapping, mapping.id).not.toHaveProperty("alsoRead");
      expect(mapping, mapping.id).not.toHaveProperty("rules");
      expect(mapping, mapping.id).not.toHaveProperty("hints");
    }
  });

  it("authors only exceptional checks, leaving baseline selectors authoritative", () => {
    for (const mapping of mappings) {
      for (const command of mapping.checks ?? []) {
        expect(command, mapping.id).not.toMatch(/\bvitest\b/);
        expect(command, mapping.id).not.toMatch(/^npm run (?:lint:changed|typecheck(?::worker)?|check:(?:stablecoin-data|site-csp-sync|cron-sync|cron-connections|migrations|doc-sync|generated-artifacts))(?: |$)/);
      }
    }
    expect(mappings.find((mapping) => mapping.id === "stablecoin-registry")?.checks)
      .toContain("npm run check:failure-scenarios");
  });

  it("scopes filesystem checks to CI, Pages and style inputs", () => {
    const owners = (path: string) => DECLARED_TEST_OWNERSHIP
      .filter(({ sources }) => sources.some((glob) => createOwnershipGlobMatcher(glob)(path)))
      .flatMap(({ tests }) => tests);
    expect(owners(".github/workflows/pull-request-checks.yml")).toContain("scripts/__tests__/ci-workflow-scope.test.ts");
    expect(owners("functions/_middleware.ts")).toContain("functions/__tests__/pages-routes.test.ts");
    for (const path of ["src/app/globals.css", "src/styles/tokens/primitives.css", "src/styles/tokens/semantic.css"]) {
      expect(owners(path)).toContain("src/lib/__tests__/design-invariants.test.ts");
    }
    expect(owners("scripts/ci/check-worker-migrations.ts").join(" ")).not.toMatch(/probe-page-performance|report-build-size|analyze-web-vitals/);
  });

  it("declares literal owners only for pairs outside the static import graph", () => {
    const testFiles = [...new Set(DECLARED_TEST_OWNERSHIP.flatMap((entry) => entry.tests))];
    const graph = buildPrImportGraph({ cwd: REPO_ROOT, testFiles });
    const redundant: string[] = [];
    const files = new Set(trackedFiles);
    for (const { sources, tests } of DECLARED_TEST_OWNERSHIP) {
      for (const source of sources) {
        if (!files.has(source)) continue;
        const imported = new Set(selectImportGraphTests(graph, [source]));
        for (const test of tests) if (imported.has(test)) redundant.push(`${source} -> ${test}`);
      }
    }
    expect(redundant).toEqual([]);
  });

  it("keeps declared testOwnership inputs live and their tests executable", () => {
    expect(DECLARED_TEST_OWNERSHIP.length).toBeGreaterThanOrEqual(45);
    for (const entry of DECLARED_TEST_OWNERSHIP) {
      const label = entry.tests.join(", ");
      expect(entry.sources.length, label).toBeGreaterThan(0);
      for (const glob of entry.sources) expect(tracked(glob), `${label}: ${glob}`).not.toHaveLength(0);
      expect(() => assertExecutableTestFiles(entry.tests, { cwd: REPO_ROOT })).not.toThrow();
    }
  });

  it("maintains complete, valid runbook index metadata and anchors", () => {
    const entries = collectRunbookIndex(ownership);
    expect(entries).toHaveLength(RUNBOOK_INDEX.length);
    expect(entries.length).toBeGreaterThanOrEqual(26);
    assertRunbookIndexComplete(entries, getVerifiedDocFiles(REPO_ROOT).map((p) => relative(REPO_ROOT, p)));
    for (const entry of entries) {
      expect(existsSync(resolve(REPO_ROOT, entry.path)), entry.path).toBe(true);
      if (entry.anchor) {
        const anchors = collectMarkdownReferences(readFileSync(resolve(REPO_ROOT, entry.path), "utf8")).anchors;
        expect(anchors.has(entry.anchor), `${entry.path}#${entry.anchor}`).toBe(true);
      }
    }
  });
});
