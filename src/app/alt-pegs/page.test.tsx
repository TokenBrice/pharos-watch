import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PEG_HUB_PAGES, type PegTaxonomyPage } from "@/lib/peg-taxonomy";
import AltPegsPage, { metadata as altPegsMetadata } from "./page";

vi.mock("next/dynamic", () => ({ default: () => () => <div id="alt-pegs-client" /> }));
vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

describe("AltPegsPage static peg directory", () => {
  it("links every non-USD hub once in the regional directory before the client", () => {
    expect(altPegsMetadata.title).toBe("Non-USD Stablecoins: EUR, GBP, JPY, Gold & Regional Pegs");
    const html = renderToStaticMarkup(<AltPegsPage />);
    expect(html).toContain("<h1");
    expect(html).toContain("Non-USD Stablecoins</h1>");
    const client = html.indexOf("alt-pegs-client");
    const regions = html.slice(html.indexOf("alt-peg-regions-heading"), client);
    for (const page of PEG_HUB_PAGES) {
      const link = `href="${page.href}"`;
      expect(html.split(link).length - 1, page.slug).toBe(page.value === "USD" ? 0 : 1);
      if (page.value !== "USD") {
        expect(regions).toContain(link);
      }
    }
    expect(regions).toContain("· Upcoming");
    expect(html.indexOf("Where can I compare")).toBeGreaterThan(client);
  });

  it("omits the section when no peg hub projects", () => {
    const pages = PEG_HUB_PAGES as PegTaxonomyPage[];
    const saved = pages.splice(0);
    try {
      expect(renderToStaticMarkup(<AltPegsPage />)).not.toContain("alt-peg-regions-heading");
    } finally {
      pages.push(...saved);
    }
  });
});
