import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";

import { collectLinkViolations, collectNavigationBlockViolations, collectPolicyViolations, collectSkillReferenceViolations, collectSourcePathViolations, declaresSymbol } from "../ci/check-verified-doc-links.ts";
import { createTempRepoTracker } from "./helpers/test-state";

const { cleanup, makeRoot, writeText } = createTempRepoTracker("pharos-doc-navigation");

afterEach(cleanup);

describe("verified documentation navigation blocks", () => {
  it("rejects a 400-line fixture without a top navigation block", () => {
    const root = makeRoot();
    writeText(root, "docs/large.md", Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n"));

    expect(collectNavigationBlockViolations([`${root}/docs/large.md`], root)).toEqual([
      "docs/large.md: docs at or above 400 lines or 50 KB must include a top `> **Agent navigation**` block (docs/README.md#documentation-rules)",
    ]);
  });

  it("accepts a qualifying fixture with the navigation block near the top", () => {
    const root = makeRoot();
    writeText(root, "docs/large.md", ["# Large Doc", "", "> **Agent navigation** — Overview · Details.", ...Array(397).fill("content")].join("\n"));

    expect(collectNavigationBlockViolations([`${root}/docs/large.md`], root)).toEqual([]);
  });

  it("rejects a 50 KB fixture even when it has fewer than 400 lines", () => {
    const root = makeRoot();
    writeText(root, "docs/wide.md", `# Wide Doc\n\n${"x".repeat(50 * 1024)}`);

    expect(collectNavigationBlockViolations([`${root}/docs/wide.md`], root)).toEqual([
      "docs/wide.md: docs at or above 400 lines or 50 KB must include a top `> **Agent navigation**` block (docs/README.md#documentation-rules)",
    ]);
  });
});

describe("rendered documentation links", () => {
  it("validates angle-delimited, titled and reference links against actual headings", () => {
    const root = makeRoot();
    writeText(root, "docs/target.md", "# A & B\n\n# A & B");
    writeText(root, "docs/source.md", '[one](<target.md#a--b> "Title")\n\n[two][ref]\n\n[ref]: target.md#a--b-1 "Title"');
    expect(collectLinkViolations([`${root}/docs/source.md`], root)).toEqual([]);
    writeText(root, "docs/source.md", "[bad](target.md#a-b)\n\n[missing][ref]\n\n[ref]: absent.md");
    const errors = collectLinkViolations([`${root}/docs/source.md`], root);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('missing heading anchor "#a-b"');
    expect(errors[1]).toContain("target file does not exist");
  });

  it("rejects canonical public docs URLs whose source is not published", () => {
    const root = makeRoot();
    writeText(root, "docs/mint-authority-scoring.md", "# Mint Authority Scoring");
    writeText(root, "docs/source.md", "[private](https://pharos.watch/docs/mint-authority-scoring/#scoring)");
    expect(collectLinkViolations([`${root}/docs/source.md`], root)).toEqual([
      'docs/source.md -> https://pharos.watch/docs/mint-authority-scoring/#scoring: unknown public documentation slug "mint-authority-scoring"',
    ]);
  });

  it("rejects canonical public docs URLs with missing heading anchors", () => {
    const root = makeRoot();
    writeText(root, "docs/depeg-detection.md", "# Depeg Detection\n\n## Stage 2 -- Confirmation");
    writeText(root, "docs/source.md", "[bad](https://pharos.watch/docs/depeg-detection/#stage-2-confirmation)");
    expect(collectLinkViolations([`${root}/docs/source.md`], root)).toEqual([
      'docs/source.md -> https://pharos.watch/docs/depeg-detection/#stage-2-confirmation: missing heading anchor "#stage-2-confirmation" in docs/depeg-detection.md',
    ]);
  });

  it("accepts registered public docs URLs with renderer-compatible anchors or no fragment", () => {
    const root = makeRoot();
    writeText(root, "docs/depeg-detection.md", "# Depeg Detection\n\n## Stage 2 -- Confirmation");
    writeText(root, "docs/source.md", [
      "[valid](https://pharos.watch/docs/depeg-detection/#stage-2----confirmation)", "[page](https://pharos.watch/docs/depeg-detection/)",
      "[query](https://pharos.watch/docs/depeg-detection/?ref=guide#stage-2----confirmation)",
      "[no trailing slash](https://pharos.watch/docs/depeg-detection#stage-2----confirmation)",
    ].join("\n"));
    expect(collectLinkViolations([`${root}/docs/source.md`], root)).toEqual([]);
  });

  it("checks public anchors after title removal without changing relative-link anchors", () => {
    const root = makeRoot();
    writeText(root, "docs/depeg-detection.md", "# Repeated\n\n## Repeated");
    writeText(root, "docs/source.md", [
      "[relative](depeg-detection.md#repeated-1)", "[public](https://pharos.watch/docs/depeg-detection/#repeated)",
      "[removed title](https://pharos.watch/docs/depeg-detection/#repeated-1)",
    ].join("\n"));
    expect(collectLinkViolations([`${root}/docs/source.md`], root)).toEqual([
      'docs/source.md -> https://pharos.watch/docs/depeg-detection/#repeated-1: missing heading anchor "#repeated-1" in docs/depeg-detection.md',
    ]);
  });

  it("leaves other HTTPS URLs external", () => {
    const root = makeRoot();
    writeText(root, "docs/source.md", [
      "[external](https://example.com/docs/unknown/#missing)", "[other Pharos page](https://pharos.watch/methodology/#missing)",
      "[different host](https://pharos.watch.example.com/docs/unknown/#missing)",
    ].join("\n"));
    expect(collectLinkViolations([`${root}/docs/source.md`], root)).toEqual([]);
  });

});

describe("documentation source paths", () => {
  it("ratchets raw public targets by identity and count while allowing public sources", () => {
    const old = "[private](./architecture.md) `worker/src/old.ts`";
    const blob = "https://github.com/TokenBrice/pharos-watch/blob/main/docs/testing.md";
    const current = `${old} [again](./architecture.md) [public](./dews.md#x) [private](${blob}) scripts/new.ts`;
    expect(collectPolicyViolations("docs/dews.md", current, old).map((v) => v.split(": ")[1]))
      .toEqual(["R4 private link", "R4 GitHub blob", "R4 internal path"]);
  });
  it("exempts appendix history and ignores fenced paths and versions without hiding later citations", () => {
    const text = "## v1.0\n~~~md\n`src/fake.ts` Since v2.0\n~~~\n#### Added v3.0\nSince v3.1 `./scripts/missing.ts`";
    const root = makeRoot();
    writeText(root, "docs/sub/a.md", text);
    expect(collectPolicyViolations("docs/sub/a.md", text, "## v1.0")).toHaveLength(2);
    expect(collectPolicyViolations("docs/process/a-appendix.md", text)).toEqual([]);
    expect(collectSourcePathViolations([`${root}/docs/sub/a.md`], root)).toEqual(["docs/sub/a.md:6: scripts/missing.ts does not exist"]);
  });
  it("checks current paths, suffixes and placeholders within the supplied root", () => {
    const root = makeRoot();
    writeText(root, "src/present.ts", "");
    writeText(root, "docs/source.md", "`src/present.ts:12:3` `src/missing.ts#section` `src/*.ts` `src/<name>.ts`");
    expect(collectSourcePathViolations([`${root}/docs/source.md`], root)).toEqual(["docs/source.md:1: src/missing.ts does not exist"]);
  });

  it("resolves historical references in the supplied repository, not the checkout", () => {
    const root = makeRoot();
    writeText(root, "src/historical.ts", "export {};");
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "fixture"], { cwd: root });
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    writeText(root, "docs/source.md", `\`git:${revision}:src/historical.ts\` \`git:${revision}:src/absent.ts\``);
    expect(collectSourcePathViolations([`${root}/docs/source.md`], root)).toEqual([`docs/source.md:1: ${revision}:src/absent.ts does not exist`]);
  });

  it("checks the scripts, artifact ids and symbol homes a skill cites", () => {
    const root = makeRoot();
    writeText(root, "shared/types/custody.ts", "import { MOVED_VALUES } from \"./reserves\";\n// LEGACY_VALUES\nexport const CUSTODY_MODEL_VALUES = [];\nexport function readCustody() {}");
    const skill = `${root}/.agents/skills/example/SKILL.md`;
    writeText(root, ".agents/skills/example/SKILL.md", [
      "Run `npm run check:known`, `npm run check:renamed` and `npm run deploy`; in `worker`, `npm run deploy`.",
      "`npm run check:generated-artifacts -- --only=known-artifact,gone-artifact` or `--only lost-artifact`",
      "`CUSTODY_MODEL_VALUES` in `shared/types/custody.ts`, `readCustody()` in `shared/types/custody.ts`.",
      "`MOVED_VALUES` in `shared/types/custody.ts`, `LEGACY_VALUES` in `shared/types/custody.ts`, `gone()` in `shared/types/custody.ts`.",
      "`vitest.config.mts` and `.ci/absent.json`",
    ].join("\n"));
    const catalog = { npmScripts: new Set(["check:known", "check:generated-artifacts"]), workerScripts: new Set(["deploy"]), artifactIds: new Set(["known-artifact"]) };
    expect(collectSkillReferenceViolations([skill], root, catalog)).toEqual([
      ".agents/skills/example/SKILL.md:1: npm run check:renamed is not a package script",
      ".agents/skills/example/SKILL.md:2: --only=gone-artifact is not a generated artifact id",
      ".agents/skills/example/SKILL.md:2: --only=lost-artifact is not a generated artifact id",
      ".agents/skills/example/SKILL.md:4: MOVED_VALUES is not declared in shared/types/custody.ts",
      ".agents/skills/example/SKILL.md:4: LEGACY_VALUES is not declared in shared/types/custody.ts",
      ".agents/skills/example/SKILL.md:4: gone is not declared in shared/types/custody.ts",
    ]);
    expect(collectSourcePathViolations([skill], root)).toEqual([
      ".agents/skills/example/SKILL.md:5: vitest.config.mts does not exist",
      ".agents/skills/example/SKILL.md:5: .ci/absent.json does not exist",
    ]);
  });

  it.each<[string, string, boolean, string?]>([
    ["export async function* gen() {}", "gen", true], ["export default abstract class Box {}", "Box", true],
    ["interface A {}\nconst enum Mode {}", "Mode", true], ["export const { a, b: renamed } = src;", "renamed", true],
    ['{ "timeoutMinutes": 5 }', "timeoutMinutes", true, "lanes.json"], ["const total = meta.limit + 1;", "limit", false],
    ['/* const hidden = 1; */ const s = "const hidden = 2";', "hidden", false], ["export const VALUES_EXTRA = [];", "VALUES", false],
  ])("declaresSymbol(%j, %s) is %s", (source, symbol, expected, path) => {
    expect(declaresSymbol(source, symbol, path)).toBe(expected);
  });
});

it("allows absent registered bootstrap leaves without exempting adjacent paths or authored docs", () => {
  const root = makeRoot();
  writeText(root, "docs/source.md", [
    "`shared/data/stablecoins/coins.generated.json` `src/generated/docs-metadata.json`",
    "`shared/data/stablecoins/fake.generated.json` `docs/api-reference.md`",
  ].join("\n"));
  expect(collectSourcePathViolations([`${root}/docs/source.md`], root)).toEqual([
    "docs/source.md:2: shared/data/stablecoins/fake.generated.json does not exist",
    "docs/source.md:2: docs/api-reference.md does not exist",
  ]);
});

it("decodes local links and checks paths again in a fresh invocation", () => {
  const root = makeRoot();
  const files = [`${root}/docs/source.md`];
  writeText(root, "docs/target file.md", "# Héllo");
  writeText(root, "docs/source.md", "[target](target%20file.md?x=1#h%C3%A9llo)");
  expect(collectLinkViolations(files, root)).toEqual([]);
  writeText(root, "docs/target file.md", "# Renamed");
  expect(collectLinkViolations(files, root)).toEqual([expect.stringContaining("missing heading anchor")]);
});
