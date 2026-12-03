import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DOC_GROUPS, PUBLIC_DOCS, preparePublicDocMarkdown, stripMarkdownComments } from "../public-docs";

const DOC_SOURCES = PUBLIC_DOCS.map(({ source }) =>
  readFileSync(new URL(`../../../docs/${source}`, import.meta.url), "utf8"),
);

const PROTECTED_SEGMENT = /```[\s\S]*?```|`[^`\n]*`|https?:\/\/[^\s)<>]+/g;

describe("PUBLIC_DOCS registry", () => {
  it("keeps every published doc uniquely addressable and grouped", () => {
    for (const field of ["slug", "source", "title", "summary"] as const) {
      const values = PUBLIC_DOCS.map((doc) => doc[field]);
      expect(new Set(values).size, `duplicate PUBLIC_DOCS ${field}`).toBe(PUBLIC_DOCS.length);
    }
    for (const doc of PUBLIC_DOCS) {
      expect(DOC_GROUPS).toContain(doc.group);
    }
  });

  it("redacts published prose and preserves code and URLs", () => {
    for (const body of DOC_SOURCES) {
      const rendered = preparePublicDocMarkdown(body, { absoluteLinks: true });
      expect(rendered).not.toMatch(/\]\((?:\.\.?\/|[^:/)#]+\.md)/);
      expect(rendered).not.toMatch(/\]\([^)\n]*\s[^)\n]*\)|^#{1,6}.*\b(\w+) \1\b/im);
      expect(rendered.replace(PROTECTED_SEGMENT, "")).not.toMatch(/<!--|-->|agents\/|AGENTS\.md|\.claude|TODO|FIXME|runbook/i);
      for (const segment of stripMarkdownComments(body).match(PROTECTED_SEGMENT) ?? []) expect(rendered).toContain(segment);
    }
  });

  it("removes matched, reassembled, nested and unclosed comments outside code", () => {
    const keep = "\\` 100 `<!-- k -->`\na `\n \n\n# H `x`\n- ```\n  <!-- in -->\n  ```\n";
    expect(preparePublicDocMarkdown(
      "\\` <!-- `c` https://a.co -->100<!<!-- a -->--b--><!-- x <!-- y --> `<!-- k -->`\na `\n \n<!-- d -->\n# H `x`\n- ```\n  <!-- in -->\n  ```\n<!-- e -->",
    )).toBe(keep);
    const fenced = "```\nx ``` y\n<!-- a\n```\n~~~\n<!-- b\n~~~\n`<!-- c`\n## K";
    expect(stripMarkdownComments(`${fenced}<!-- eof`)).toBe(fenced);
  });

  it("strips agent navigation from HTML but not agent Markdown", () => {
    const navigated = DOC_SOURCES.filter((body) => body.includes("> **Agent navigation**"));
    expect(navigated.length).toBeGreaterThan(0);
    for (const body of navigated) {
      expect(preparePublicDocMarkdown(body, { stripTitle: true, stripAgentNavigation: true })).not.toContain("Agent navigation");
      expect(preparePublicDocMarkdown(body, { absoluteLinks: true })).toContain("Agent navigation");
    }
  });
});
