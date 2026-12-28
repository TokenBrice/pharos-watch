import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { HOMEPAGE_TOP_CORE_STABLECOINS } from "@/lib/stablecoin-static-data";

const previewMock = vi.hoisted(() => ({
  getHomepageOverviewPreview: vi.fn<() => { rows: readonly { id: string; name: string; symbol: string }[] } | null>(() => null),
}));

vi.mock("@/components/homepage/home-alt-client", () => ({ HomeAltClient: () => null }));
vi.mock("@/components/homepage/home-alt-hero", () => ({ HomeAltHero: () => null }));
vi.mock("@/components/homepage/home-blog-banner", () => ({ HomeBlogBanner: () => null }));
vi.mock("@/components/homepage/home-media-strip", () => ({ HomeApiStrip: () => null, HomeMediaStrip: () => null }));
vi.mock("@/lib/homepage-static-snapshot", () => ({
  getHomepageHeroSnapshot: vi.fn(async () => null),
  getHomepageOverviewPreview: previewMock.getHomepageOverviewPreview,
}));
vi.mock("@/lib/homepage-evidence", () => ({
  HomepageEvidenceProvider: ({ children }: { children: React.ReactNode }) => children,
}));

import HomePage from "@/app/page";

function extractJsonLdNodes(html: string): Record<string, unknown>[] {
  return Array.from(
    html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>(.*?)<\/script>/gs),
    (match) => JSON.parse(match[1]) as Record<string, unknown> | Record<string, unknown>[],
  ).flatMap((parsed) => (Array.isArray(parsed) ? parsed : [parsed]));
}

describe("homepage ItemList JSON-LD", () => {
  it("aligns ItemList with SSR preview rows, emits raster images, and scopes WebApplication to /", async () => {
    previewMock.getHomepageOverviewPreview.mockReturnValueOnce({ rows: HOMEPAGE_TOP_CORE_STABLECOINS });
    const nodes = extractJsonLdNodes(renderToStaticMarkup(await HomePage()));
    const collection = nodes.find((node) => node["@type"] === "CollectionPage");
    const itemList = nodes.find((node) => node["@type"] === "ItemList");
    const webApp = nodes.find((node) => node["@type"] === "WebApplication");

    expect(collection).toMatchObject({ name: "Pharos Watch", url: "https://pharos.watch/" });
    expect(webApp).toMatchObject({
      "@id": "https://pharos.watch#webapp",
      url: "https://pharos.watch/",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    });
    expect(itemList).toBeDefined();
    expect(String(itemList?.name)).not.toMatch(/Top \d+ .* by Market Cap/i);
    expect(itemList?.name).toBe("20 Core Stablecoins Tracked by Pharos");
    expect(itemList?.itemListOrder).toBe("https://schema.org/ItemListUnordered");
    const elements = itemList?.itemListElement as Array<{ item: { image?: string } }>;
    expect(itemList?.numberOfItems).toBe(elements.length);
    for (const el of elements) {
      if (el.item.image) expect(el.item.image).not.toMatch(/\.svg(?:[?#]|$)/i);
    }
  });

  it("matches the 8 static directory links when the dated preview is withheld", async () => {
    previewMock.getHomepageOverviewPreview.mockReturnValueOnce(null);
    const nodes = extractJsonLdNodes(renderToStaticMarkup(await HomePage()));
    const itemList = nodes.find((node) => node["@type"] === "ItemList");
    expect(itemList?.name).toBe("8 Core Stablecoins Tracked by Pharos");
    expect(itemList?.numberOfItems).toBe(8);
  });
});
