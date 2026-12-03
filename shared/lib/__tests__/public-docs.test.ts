import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DOC_GROUPS, PUBLIC_DOCS, preparePublicDocMarkdown } from "../public-docs";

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
      expect(rendered.replace(PROTECTED_SEGMENT, "")).not.toMatch(/<!--|agents\/|AGENTS\.md|\.claude|TODO|FIXME|runbook/i);
      for (const segment of body.match(PROTECTED_SEGMENT) ?? []) expect(rendered).toContain(segment);
    }
  });

  it("removes matched, reassembled, nested and unclosed comments outside code", () => {
    const rendered = preparePublicDocMarkdown(
      "| <!-- marker -->100<!<!-- first -->--second--><!-- nested <!-- text --> | `<!-- example -->`<!-- unfinished",
    );
    expect(rendered).toBe("| 100 | `<!-- example -->`");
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
