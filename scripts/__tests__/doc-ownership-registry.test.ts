import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  collectMarkdownReferences,
  mergeMarkdownSectionRanges,
  parseMarkdownSections,
  requiresDocNavigation,
  resolveMarkdownSectionRange,
  type MarkdownSections,
} from "../lib/doc-markdown.mts";
import { getVerifiedDocFiles } from "../lib/doc-files.mts";
import { PATH_FAMILIES, unmatchedOwnershipGlobs, createOwnershipGlobMatcher, enumerateDocReferences, type DocReference, type DocOwnershipRegistry } from "../lib/doc-ownership-registry.mts";
import { assertExecutableTestFiles } from "../lib/critical-ownership.mts";
import { hasDeployImpact } from "../lib/deploy-impact.mts";
import { editOwnership } from "../maintenance/doc-ownership-edit.ts";
import { parseArchitectureAdrs } from "../lib/architecture-adrs.mts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const COVERAGE_ROOTS = ["data/", "public/", "src/", "shared/", "worker/", "functions/", "scripts/", "docs/", ".github/"];
const SPECIFIC_COVERAGE_THRESHOLD = 80;

type OwnershipRegistry = DocOwnershipRegistry & { exclusions?: { sources: string[] }[] };
const ownership = JSON.parse(readFileSync(resolve(REPO_ROOT, "docs/doc-ownership.json"), "utf8")) as OwnershipRegistry;
const mappings = ownership.mappings ?? [], exclusions = ownership.exclusions ?? [];
const trackedFiles = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
const matcherCache = new Map<readonly string[], (f: string) => boolean>();
const documentCache = new Map<string, MarkdownSections>();
const readRepo = (p: string) => readFileSync(resolve(REPO_ROOT, p), "utf8");
const matchesAny = (f: string, patterns: readonly string[]): boolean => {
  let m = matcherCache.get(patterns);
  if (!m) { const ms = patterns.map(createOwnershipGlobMatcher); m = (x) => ms.some((fn) => fn(x)); matcherCache.set(patterns, m); }
  return m(f);
};
const markdownDocument = (p: string): MarkdownSections => {
  let d = documentCache.get(p);
  if (!d) { d = parseMarkdownSections(readRepo(p)); documentCache.set(p, d); }
  return d;
};
const tracked = (glob: string) => trackedFiles.filter(createOwnershipGlobMatcher(glob));
const collectFailure = (failures: string[], label: string, fn: () => void) => {
  try { fn(); } catch (e) { failures.push(`${label}: ${e instanceof Error ? e.message : String(e)}`); }
};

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

  it("preserves the legacy join-without-final-newline section budget convention", () => {
    const document = parseMarkdownSections("# Guide\n## One\né\n## Two\nlast\n");
    const range = resolveMarkdownSectionRange(document, "one");
    const legacy = document.lines.slice(range.startLine, range.endLine).join("\n");
    expect(legacy).toBe("## One\né");
    expect(Buffer.byteLength(legacy)).toBe(9);
    expect(Buffer.byteLength(document.content.slice(range.start, range.end))).toBe(10);
    const last = resolveMarkdownSectionRange(document, "two");
    expect(document.lines.slice(last.startLine, last.endLine).join("\n")).toBe("## Two\nlast\n");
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

describe("ownership reference enumeration", () => {
  it("retains every selector mode, required ref and runbook label for downstream consumers", () => {
    const runbook: DocReference = { path: "docs/runbooks/selector.md",
      runbook: { label: "Selector recovery", kind: "procedure" } };
    const mapping = {
      docs: ["default.md"], background: ["background.md"], required: [{ path: "required.md" }],
      reading: [{ sources: ["src/**"], local: [runbook], contract: [{ path: "contract.md" }],
        required: [{ path: "selector-required.md", anchor: "rule" }] }],
    };
    expect(enumerateDocReferences(mapping)).toEqual([
      { path: "default.md" }, { path: "required.md" }, runbook, { path: "contract.md" },
      { path: "selector-required.md", anchor: "rule" }, { path: "background.md" },
    ]);
    expect(enumerateDocReferences(mapping, { includeBackground: false }).map((reference) => reference.path))
      .toEqual(["default.md", "required.md", runbook.path, "contract.md", "selector-required.md"]);
  });
});

describe("doc-ownership registry integrity", () => {
  it("rejects dead mapping, selector and test globs, including derived endpoints", () => {
    expect(unmatchedOwnershipGlobs(ownership, trackedFiles)).toEqual([]);
    const api = PATH_FAMILIES.find((family) => family.id === "worker-api-auth")!;
    expect(unmatchedOwnershipGlobs({ mappings: [{ ...api, sources: api.sourceGlobs }] }, trackedFiles)).toEqual([]);
    expect(api.required).toEqual(ownership.refSets?.integrity);
    expect(() => enumerateDocReferences({ docs: [], requiredRefSets: ["missing"] })).toThrow("missing");
  });

  it("edits one ownership array without reformatting the rest or accepting typos", () => {
    const text = readRepo("docs/doc-ownership.json");
    const id = "agent-hooks-process";
    const item = { sources: ["scripts/lib/doc-markdown.mts"], local: [{ path: "docs/README.md" }] };
    const added = editOwnership(text, id, "reading", item, true);
    expect(editOwnership(added.result, id, "reading", item, false).result).toBe(text);
    expect(() => editOwnership(text, id, "reading", { ...item, typo: [] }, true)).toThrow();
    expect(() => editOwnership(text, id, "sources", "scripts/lib/doc-markdown.mts", true)).toThrow("already exists");
    expect(unmatchedOwnershipGlobs(editOwnership(text, id, "sources", "missing/**", true).updated, trackedFiles))
      .toEqual([id + ": missing/**"]);
  });

  it("keeps unconditional root guidance and hints out of the routing model", () => {
    expect(ownership).not.toHaveProperty("baseDocs");
    expect(ownership).not.toHaveProperty("coreRules");
    for (const mapping of mappings) expect(mapping, mapping.id).not.toHaveProperty("hints");
  });

  it("authors only exceptional checks, leaving baseline selectors authoritative", () => {
    for (const mapping of mappings) {
      for (const command of mapping.checks ?? []) {
        expect(command, mapping.id).not.toMatch(/^npm run (?:lint:changed|typecheck(?::worker)?|check:(?:stablecoin-data|site-csp-sync|cron-sync|cron-connections|migrations|doc-sync|generated-artifacts))(?: |$)/);
      }
    }
    expect(mappings.find((mapping) => mapping.id === "stablecoin-registry")?.checks)
      .toContain("npm run check:failure-scenarios");
  });

  it("selects every owned scoring source instead of falling back to the broad publication roster", () => {
    const scoring = mappings.find((mapping) => mapping.id === "safety-score-v9");
    expect(scoring).toBeDefined();
    const owned = trackedFiles.filter((file) => matchesAny(file, scoring!.sources));
    expect(owned.length).toBeGreaterThan(0);
    for (const file of owned) {
      expect(scoring!.reading?.some((selector) => matchesAny(file, selector.sources)), file).toBe(true);
    }
  });

  it("keeps distinct scoring-document inputs explicitly selected by their existing owners", () => {
    for (const file of [
      "docs/safety-score-map.md", "docs/process/report-cards-appendix.md",
      "docs/report-cards.md", "docs/process/report-cards-evidence-log.md",
    ]) {
      const owner = mappings.find((mapping) =>
        mapping.tier !== "fallback" && matchesAny(file, mapping.sources) &&
        mapping.reading?.some((selector) => matchesAny(file, selector.sources)),
      );
      expect(owner, file).toBeDefined();
    }
  });

  it.each([
    ["pricing-pipeline", ["worker/src/lib/stablecoin-publication-coverage.ts"], [
      { path: "docs/process/pricing-pipeline-appendix.md", anchor: "active-price-coverage-health" },
    ]],
    ["pricing-pipeline", ["docs/process/supply-snapshot-appendix.md"], [
      { path: "docs/supply-snapshot.md", anchor: "coverage-decisions" },
      { path: "docs/architecture.md", anchor: "adr-8" },
    ]],
    ["about-page", ["LICENSE", "src/lib/about-principles-content.ts"], []],
  ] as const)("routes %s sources to their selected owner sections", (id, files, docs) => {
    const owner = mappings.find((mapping) => mapping.id === id);
    expect(owner).toBeDefined();
    for (const file of files) {
      expect(matchesAny(file, owner!.sources), file).toBe(true);
      const selector = owner!.reading?.find((entry) => matchesAny(file, entry.sources));
      for (const doc of docs) expect(selector?.local).toContainEqual(doc);
    }
    if (id === "pricing-pipeline") expect(owner!.required).toContainEqual({ path: "docs/architecture.md", anchor: "adr-3" });
  });

  it("keeps Functions in CI check ownership while selecting runtime and applicable proxy contracts", () => {
    const policy = mappings.find((mapping) => mapping.id === "validation-ci-policy");
    expect(policy?.sources).toContain("functions/**");
    expect(policy?.checks).toContain("npx vitest run scripts/__tests__");
    const generic = policy?.reading?.find((selector) => selector.sources.includes("functions/**"));
    expect(generic?.local).toContainEqual({ path: "docs/frontend-runtime-and-seo.md", anchor: "pages-function-endpoints" });
    expect(generic?.local).toContainEqual({ path: "docs/worker-infrastructure.md", anchor: "http-request-handling-entry" });
    const refs = enumerateDocReferences(policy!);
    expect(refs).toEqual(expect.arrayContaining([
      { path: "docs/operator-origin-access.md", anchor: "pages-functions-proxy" },
      { path: "docs/process/worker-infrastructure-appendix.md", anchor: "site-data-auth" },
      { path: "docs/deployment-process.md", anchor: "ci-deploy-sequence" },
    ]));
    expect(policy?.background).toContainEqual({ path: "docs/testing.md", anchor: "ci-pipeline" });
  });

  const references: Array<{ path: string; anchor?: string }> = [
    ...mappings.flatMap((mapping) => [...enumerateDocReferences(mapping), ...(mapping.alsoRead ?? []).map((path) => ({ path }))]),
  ];

  it.each([...new Set(references.map((reference) => reference.path))])("keeps document, scoped context, and anchors present: %s", (path) => {
    expect(path).not.toMatch(/\s/);
    expect(existsSync(resolve(REPO_ROOT, path)), path).toBe(true);
    const isMarkdown = path.endsWith(".md");
    const fileReferences = references.filter((reference) => reference.path === path);
    const needsAnchors = fileReferences.some((reference) => reference.anchor);
    // Anchorless markdown only needs its text, never a renderer pass.
    const document = isMarkdown && needsAnchors ? markdownDocument(path) : null;
    const content = document?.content ?? readFileSync(resolve(REPO_ROOT, path), "utf8");
    // rehype-slug ids every heading, so section keys are the anchor set.
    const anchors = needsAnchors
      ? document ? new Set(document.sections.keys()) : collectMarkdownReferences(content).anchors
      : new Set<string>();
    const bounded = isMarkdown && requiresDocNavigation(content);
    for (const reference of fileReferences) {
      if (reference.anchor) expect(anchors.has(reference.anchor), `${path}#${reference.anchor}`).toBe(true);
      if (bounded) expect(reference.anchor, `${path} requires a bounded anchor`).toBeTruthy();
    }
  });
  it("routes every verified doc, every active ADR and no tombstone through a primary or background reference", () => {
    const routed = mappings.flatMap((m) => enumerateDocReferences(m)), routedDocs = new Set(routed.map((r) => r.path));
    const unrouted = getVerifiedDocFiles(REPO_ROOT).map((p) => relative(REPO_ROOT, p)).filter((p) => p.startsWith("docs/") && !routedDocs.has(p));
    expect(unrouted, "Every verified doc needs a docs/background/reading/required owner, not just a source glob").toEqual([]);
    const anchors = new Set(routed.filter((r) => r.path === "docs/architecture.md").map((r) => r.anchor));
    const adrs = parseArchitectureAdrs(readFileSync(resolve(REPO_ROOT, "docs/architecture.md"), "utf8"));
    const ids = new Set(adrs.map((a) => a.id));
    expect(Array.from({ length: Math.max(51, ...ids) }, (_, i) => i + 1).filter((n) => (n < 11 || n > 18) && !ids.has(n)), "missing ADR IDs").toEqual([]);
    expect(adrs.filter((a) => !a.tombstone && !anchors.has(`adr-${a.id}`)).map((a) => a.id), "unrouted active ADRs").toEqual([]);
    expect(adrs.filter((a) => a.tombstone && anchors.has(`adr-${a.id}`)).map((a) => a.id), "routed tombstones").toEqual([]);
    for (const [file, req] of [["functions/api/admin/[[path]].ts", ["adr-4", "adr-48"]], ["worker/src/cron/stability-index.ts", ["adr-45"]], ["worker/src/lib/fx-admission-coverage.ts", ["adr-45"]], [".github/workflows/deploy-cloudflare.yml", ["adr-6"]]] as const) {
      const hit = new Set(mappings.filter((m) => matchesAny(file, m.sources)).flatMap((m) => enumerateDocReferences(m)).filter((r) => r.path === "docs/architecture.md").map((r) => r.anchor));
      for (const a of req) expect(hit.has(a), `${file} -> ${a}`).toBe(true);
    }
  });
  it("reports primary Markdown sections over their advisory 25KB budget", () => {
    const domainIds = ["live-reserves", "yield-intelligence", "homepage", "about-page", "coverage-page", "start-page", "feedback-pipeline", "compliance", "worker-admin-api"];
    const failures: string[] = [], warnings = new Set<string>();
    const check = (label: string, fn: () => void) => collectFailure(failures, label, fn);
    for (const m of mappings) {
      const isNew = domainIds.includes(m.id);
      if (isNew) check(m.id, () => expect(m.checks ?? [], m.id).toEqual([]));
      for (const r of enumerateDocReferences(m, { includeBackground: false })) {
        if (!r.path.endsWith(".md")) continue;
        if (isNew) check(m.id, () => expect(r.anchor, m.id).toBeTruthy());
        const key = r.path + (r.anchor ? `#${r.anchor}` : "");
        let bytes: number | undefined;
        check(key, () => {
          const doc = markdownDocument(r.path), range = resolveMarkdownSectionRange(doc, r.anchor);
          bytes = Buffer.byteLength(doc.lines.slice(range.startLine, range.endLine).join("\n"));
        });
        if (bytes !== undefined && bytes > 25_000) warnings.add(`${key}: ${bytes} B > 25000 B section budget`);
      }
    }
    for (const w of warnings) console.warn(`[doc-budget] ${w}`);
    expect(failures, failures.join("\n")).toEqual([]);
  });
  it("collects every failing assertion instead of stopping at the first", () => {
    const failures: string[] = [];
    collectFailure(failures, "oversized-a", () => expect(30_000, "a").toBeLessThanOrEqual(25_000));
    collectFailure(failures, "missing-b", () => { throw new Error("ENOENT: docs/missing.md"); });
    collectFailure(failures, "oversized-c", () => expect(26_000, "c").toBeLessThanOrEqual(25_000));
    collectFailure(failures, "fits-d", () => expect(1_000, "d").toBeLessThanOrEqual(25_000));
    expect(failures).toHaveLength(3);
    expect(failures.map((f) => f.split(":")[0])).toEqual(["oversized-a", "missing-b", "oversized-c"]);
    expect(failures[1]).toContain("docs/missing.md");
  });
  it("keeps declared invariant inputs live and their tests executable", () => {
    for (const m of mappings) {
      for (const d of m.testOwnership ?? []) {
        expect(d.sources.length, m.id).toBeGreaterThan(0);
        for (const s of d.sources) expect(tracked(s), `${m.id}: ${s}`).not.toHaveLength(0);
        expect(() => assertExecutableTestFiles(d.tests, { cwd: REPO_ROOT })).not.toThrow();
      }
    }
  });
  it.each(["live-reserves", "dex-liquidity", "worker-infrastructure", "report-cards", "pricing-pipeline", "supply-snapshot"])(
    "reports the current %s contract against its advisory 40KB budget with a navigable appendix",
    (name) => {
      const contract = readRepo(`docs/${name}.md`), appendixPath = `docs/process/${name}-appendix.md`, appendix = readRepo(appendixPath);
      const bytes = Buffer.byteLength(contract, "utf8");
      if (bytes >= 40_000) console.warn(`[doc-budget] docs/${name}.md: ${bytes} B >= 40000 B contract budget`);
      expect(collectMarkdownReferences(contract).links.some((l) => l.includes(appendixPath.slice(5)))).toBe(true);
      expect(appendix).toMatch(/^> \*\*Agent navigation\*\*/m);
    },
  );
  it("reports fallback-inclusive coverage while enforcing honest specific coverage", () => {
    const inScope = trackedFiles.filter((f) => COVERAGE_ROOTS.some((r) => f.startsWith(r)) || hasDeployImpact([f]));
    const spec = mappings.filter((m) => m.tier !== "fallback").map((m) => (f: string) => matchesAny(f, m.sources));
    const fb = mappings.filter((m) => m.tier === "fallback").map((m) => (f: string) => matchesAny(f, m.sources));
    const excl = exclusions.map((e) => (f: string) => matchesAny(f, e.sources));
    let specCount = 0;
    const fallbackOnly: string[] = [], uncovered: string[] = [];
    for (const f of inScope) {
      if (spec.some((fn) => fn(f)) || (!hasDeployImpact([f]) && excl.some((fn) => fn(f)))) specCount += 1;
      else (fb.some((fn) => fn(f)) ? fallbackOnly : uncovered).push(f);
    }
    const specPct = (specCount / inScope.length) * 100, fbPct = ((inScope.length - uncovered.length) / inScope.length) * 100;
    console.info(`doc-ownership coverage: specific ${specPct.toFixed(2)}%; fallback-inclusive ${fbPct.toFixed(2)}% (${fallbackOnly.length} fallback-only, ${uncovered.length} uncovered)`);
    expect(specPct, `Fallback-only files:\n${fallbackOnly.join("\n")}\n\nUncovered files:\n${uncovered.join("\n")}`).toBeGreaterThanOrEqual(SPECIFIC_COVERAGE_THRESHOLD);
    expect(uncovered).toEqual([]);
  });
  it("owns every skill input", () => {
    const failures: string[] = [];
    for (const { skill, sources } of ownership.skills ?? []) {
      if (!existsSync(resolve(REPO_ROOT, ".agents/skills", skill, "SKILL.md"))) failures.push(skill);
      for (const s of sources) {
        const files = tracked(s);
        if (!files.length) failures.push(`${skill}: ${s}`);
        failures.push(...files.filter((f) => !mappings.some((m) => matchesAny(f, m.sources))));
      }
    }
    expect(failures).toEqual([]);
  });
});
