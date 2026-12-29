import { describe, expect, it, vi } from "vitest";
import {
  API_ACCESS_PAGE_PATH,
  PUBLIC_HUB_ROUTES,
  getPublicHubDefaultLabel,
} from "@shared/lib/public-hub-routes";
import {
  EXACT_EXPORTED_MARKDOWN_ROUTES,
  MARKDOWN_ROUTE_PREFIXES,
  isExportedMarkdownFamilyRoute,
  isNegotiableMarkdownRoute,
} from "@shared/lib/markdown-route-policy";
import { PUBLIC_PRIMARY_ROUTES, PUBLIC_REFERENCE_ROUTES } from "@/lib/public-route-inventory";
import { getRouteCapabilities } from "@/lib/route-capabilities";
import { NAV_ITEMS, QUICK_NAV_ITEMS } from "@/lib/nav-config";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { buildHistoryEvidence, presentHistoryEvidence } from "@/lib/incident-history-view-model";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

describe("PUBLIC_HUB_ROUTES projections", () => {
  it("projects sitemap, markdown policy, capabilities, and nav labels consistently", () => {
    expect(PUBLIC_PRIMARY_ROUTES.map(([path]) => path)).toContain("/");
    expect(PUBLIC_REFERENCE_ROUTES.map(([path]) => path)).toContain(API_ACCESS_PAGE_PATH);

    // Exact Markdown twins vs untwinned shells & prefixes
    expect(EXACT_EXPORTED_MARKDOWN_ROUTES.has("/about/")).toBe(true);
    expect(EXACT_EXPORTED_MARKDOWN_ROUTES.has("/learn/")).toBe(true);
    expect(MARKDOWN_ROUTE_PREFIXES.slice(0, 5)).toEqual([
      "/methodology/",
      "/stablecoin/",
      "/changelog/",
      "/digest/",
      "/docs/",
    ]);
    expect(isNegotiableMarkdownRoute("/")).toBe(false);
    expect(isNegotiableMarkdownRoute("/digest/")).toBe(false);
    expect(isNegotiableMarkdownRoute("/digest/2026-09-06/")).toBe(true);
    expect(isExportedMarkdownFamilyRoute("/digest/2026-09-06/")).toBe(false);
    expect(isExportedMarkdownFamilyRoute("/freezewatch/")).toBe(false);
    expect(isExportedMarkdownFamilyRoute("/freezewatch/usdt/")).toBe(true);
    expect(isNegotiableMarkdownRoute("/api/key-pickup/")).toBe(false);
    expect(isNegotiableMarkdownRoute("/pharoswatchbot/app/")).toBe(false);

    // Capabilities projection
    expect(getRouteCapabilities("/").home).toBe(true);
    expect(getRouteCapabilities("/yield/").mobileBottomNav).toBe(true);
    expect(getRouteCapabilities("/api/reference/").feedback).toBe(false);
    expect(getRouteCapabilities("/pharoswatchbot/app/settings").chromeless).toBe(true);

    // Nav labels preserved (OD-C13: per-surface overrides intact)
    expect(getPublicHubDefaultLabel("/yield/")).toBe("Yield Intelligence");
    expect(QUICK_NAV_ITEMS.find((item) => item.href === "/yield/")?.label).toBe("Yield");
    expect(NAV_ITEMS.find((item) => item.href === "/yield/")?.label).toBe("Yield Intelligence");
    expect(Object.keys(PUBLIC_HUB_ROUTES).length).toBeGreaterThan(40);
  });
});

describe("createStaticSlugRoute", () => {
  it("rejects duplicate slugs when building the default map", () => {
    expect(() =>
      createStaticSlugRoute({
        paramKey: "slug",
        pages: [
          { slug: "dup", title: "A", description: "A", href: "/a/" },
          { slug: "dup", title: "B", description: "B", href: "/b/" },
        ],
        render: () => null,
      }),
    ).toThrow(/Duplicate static slug "dup"/);
  });

  it("supports lazy getPage lookup, built-in noindex fallback, and custom renderMissing", async () => {
    const route = createStaticSlugRoute({
      paramKey: "id",
      pages: ["alpha", "beta"],
      getSlug: (id) => id,
      getPage: (id) => (id === "alpha" ? { name: "Alpha" } : undefined),
      metadata: (page) => ({ title: page.name }),
      missingTitle: "Item Not Found",
      renderMissing: (id) => `missing:${id}`,
      render: (page, id) => `${id}:${page.name}`,
    });

    expect(route.generateStaticParams()).toEqual([{ id: "alpha" }, { id: "beta" }]);
    expect(await route.generateMetadata({ params: Promise.resolve({ id: "alpha" }) })).toEqual({ title: "Alpha" });
    expect(await route.generateMetadata({ params: Promise.resolve({ id: "unknown" }) })).toEqual({
      title: "Item Not Found",
      robots: { index: false },
    });
    expect(await route.Page({ params: Promise.resolve({ id: "alpha" }) })).toBe("alpha:Alpha");
    expect(await route.Page({ params: Promise.resolve({ id: "unknown" }) })).toBe("missing:unknown");
  });
});

describe("buildHistoryEvidence & presentHistoryEvidence", () => {
  it("treats empty transitions with null completeness as a failed read (R2)", () => {
    const evidence = buildHistoryEvidence({
      historyData: { transitions: [], hasMore: null },
      historyError: null,
    });
    expect(evidence).toMatchObject({ source: "history", state: "error", completeness: "unknown" });
    const presentation = presentHistoryEvidence(evidence);
    expect(presentation.isReadFailed).toBe(true);
    expect(presentation.isComplete).toBe(false);
    expect(presentation.banner).toMatchObject({ role: "alert", title: "History read failed" });
  });

  it("produces clean presentation for complete ready history", () => {
    const evidence = buildHistoryEvidence({
      historyData: { transitions: [{ id: 1 }], hasMore: false },
      historyError: null,
    });
    expect(evidence).toMatchObject({ source: "history", state: "ready", completeness: "complete" });
    const presentation = presentHistoryEvidence(evidence);
    expect(presentation.isComplete).toBe(true);
    expect(presentation.isCautionTone).toBe(false);
    expect(presentation.banner).toBeNull();
    expect(presentation.badgeLabel).toBe("Full history");
  });
});
