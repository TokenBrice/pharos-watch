import { expect, it } from "vitest";
import { checkAgentGuides } from "../ci/check-agent-guides.ts";
import { withTempRepo } from "./helpers/test-state";

const guides = { "AGENTS.md": "# Scope", "CLAUDE.md": "@AGENTS.md", "CONTRIBUTING.md": "[rules](AGENTS.md#scope)" };

it("includes hidden subtrees, checks byte boundaries and leaves ruling IDs alone", () => {
  withTempRepo("guides-", {
    ...guides,
    "AGENTS.md": "# Scope\nDEC-20261220-1 `DEC-YYYYMMDD-N`".padEnd(6144),
    ".github/workflows/AGENTS.md": "[root](../../AGENTS.md#scope) `AGENTS.md#scope`".padEnd(2560),
    "node_modules/lib/AGENTS.md": "Ignore 2026-12-20",
  }, (root) => expect(checkAgentGuides(root)).toEqual({ violations: [], warnings: [], scannedFiles: 4 }));
});

it("emits byte limits and dated directives as advisory warnings while keeping generated rules blocking", () => {
  withTempRepo("guides-", {
    ...guides,
    "AGENTS.md": "# Scope\n<!-- BEGIN:nextjs-agent-rules -->".padEnd(6143) + "é",
    "a/b/AGENTS.md": "Stop on 2026-12-20".padEnd(2559) + "é",
  }, (root) => {
    const result = checkAgentGuides(root);
    expect(result.violations.map((v) => v.rule)).toEqual(["nextjs"]);
    expect(result.warnings.map((w) => w.rule)).toEqual(["size", "size", "date"]);
  });
});

it("catches missing guides, paths, fragments and repository escapes across guide types", () => {
  withTempRepo("guides-", {
    "CLAUDE.md": "`docs/missing.ts` [outside](../outside)",
    "CONTRIBUTING.md": "[bad](docs/a.md#bad) [web](https://example.org)",
    "docs/a.md": "# Good",
    "docs/AGENTS.md": "[missing](gone.md) `docs/a.md#bad` `./a.md#good` `src/missing/`",
  }, (root) => expect(checkAgentGuides(root).violations.map((v) => v.file)).toEqual([
    "AGENTS.md", "CLAUDE.md", "CLAUDE.md", "CONTRIBUTING.md", "docs/AGENTS.md", "docs/AGENTS.md", "docs/AGENTS.md",
  ]));
});

it("ignores citations in quoted tilde fences and resumes after the matching close", () => {
  withTempRepo("guides-", {
    ...guides,
    "CLAUDE.md": "> ~~~~md\n> [bad](missing.md)\n> ~~~\n> `docs/hidden.ts`\n> ~~~~\n`docs/missing.ts`",
  }, (root) => expect(checkAgentGuides(root).violations).toEqual([
    { file: "CLAUDE.md", rule: "reference", line: 6, message: "docs/missing.ts: missing path" },
  ]));
});
