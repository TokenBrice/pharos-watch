// @vitest-environment jsdom

import { createHash } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { HomeApiStrip } from "../homepage/home-api-strip";
import { HomeMediaStrip } from "../homepage/home-media-strip";
import { lazy, Suspense, type ComponentType } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeAltClient } from "@/components/homepage/home-alt-client";
import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { buildHomepageOverviewPreview, getHomepageOverviewPreview } from "@/lib/homepage-static-snapshot";

vi.mock("next/dynamic", () => ({
  default: (loader: () => Promise<ComponentType>) => {
    const Component = lazy(() => loader().then((defaultExport) => ({ default: defaultExport })));
    return function DynamicLeaf(props: Record<string, unknown>) {
      return <Suspense fallback={null}><Component {...props} /></Suspense>;
    };
  },
}));
vi.mock("@/components/homepage/home-alt-mini-card-grid", () => ({ HomeAltMiniCardGrid: () => <div data-testid="mini-cards" /> }));
vi.mock("@/components/homepage/home-alt-rankings-section", () => ({
  HomeAltRankingsSection: ({ titleId }: { titleId: string }) => <h2 id={titleId}>Loaded rankings</h2>,
}));
vi.mock("@/components/homepage/home-alt-ddr-overview", () => ({
  HomeAltDdrOverview: () => <h2 id="ddr-overview-title" data-testid="ddr">DDR overview</h2>,
}));
vi.mock("@/components/homepage/home-alt-yield-overview", () => ({
  HomeAltYieldOverview: () => <h2 id="yield-overview-title" data-testid="yield">Yield overview</h2>,
}));
vi.mock("@/components/homepage/home-alt-status-telegram", () => ({
  HomeAltStatusTelegram: () => <h2 id="home-alt-status-telegram-title" data-testid="status">Status</h2>,
}));
vi.mock("@/components/homepage/home-alt-upcoming-horizon-constellation", () => ({
  HomeAltUpcomingHorizonConstellation: () => <h2 id="upcoming-horizon-constellation-title" data-testid="horizon">Horizon</h2>,
}));
vi.mock("@/components/home-alt-mini-cards/daily-digest-card", () => ({
  DailyDigestCard: () => <h2 id="daily-digest-title" data-testid="digest">Daily Digest</h2>,
}));
vi.mock("@/components/homepage/shortcuts-section", () => ({ ShortcutsSection: () => <div data-testid="shortcuts">Shortcuts</div> }));

const intersections: Array<() => void> = [];
const scrollIntoView = vi.fn();
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
beforeEach(() => {
  intersections.length = 0;
  scrollIntoView.mockReset();
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
    writable: true,
  });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) {
      intersections.push(() => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    observe() {}
    disconnect() {}
    unobserve() {}
  });
});
afterEach(() => {
  cleanup();
  if (originalScrollIntoView) {
    Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
  } else {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

vi.mock("@/lib/api-partners", () => ({ API_PARTNERS: [{ name: "API", logoSrc: "/api.png" }] }));
vi.mock("@/lib/media-appearances", () => ({ MEDIA_APPEARANCES: [{ host: "Media", href: "/episode", hostLogoSrc: "/media.png" }] }));

it("preserves the server HTML of both credibility strips", () => {
  const html = renderToStaticMarkup(<><HomeApiStrip /><HomeMediaStrip /></>);
  expect(createHash("sha256").update(html).digest("hex")).toBe("370b714f5fb09f9d5995bbbf51ea67d9f4a5d75321f18e3b0b23ca24247d90f4");
});

describe("HomeAltClient", () => {
  it("renders bands in the locked Q6 triage order with blog banner below pulse and yield ahead of horizon and DDR", async () => {
    render(
      <HomeAltClient blogBanner={<div data-testid="blog-banner">Blog</div>}>
        <div data-testid="media">Seen on</div>
      </HomeAltClient>,
    );
    await act(async () => intersections.forEach((intersect) => intersect()));
    const ordered = [
      await screen.findByTestId("mini-cards"),
      screen.getByTestId("blog-banner"),
      await screen.findByRole("region", { name: "Loaded rankings" }),
      await screen.findByTestId("digest"),
      await screen.findByTestId("yield"),
      await screen.findByTestId("horizon"),
      await screen.findByTestId("ddr"),
      screen.getByTestId("shortcuts"),
      screen.getByTestId("media"),
      await screen.findByTestId("status"),
    ];
    for (let i = 0; i < ordered.length - 1; i += 1) {
      expect(ordered[i]!.compareDocumentPosition(ordered[i + 1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("keeps rankings unmounted until the real lazy boundary intersects", async () => {
    render(<HomeAltClient />);
    expect(screen.queryByRole("heading", { name: "Loaded rankings" })).toBeNull();
    expect(screen.queryByTestId("mini-cards")).toBeNull();
    expect(intersections.length).toBeGreaterThan(0);
    await act(async () => intersections.forEach((intersect) => intersect()));
    expect(await screen.findByRole("region", { name: "Loaded rankings" })).toBeTruthy();
    expect(await screen.findByTestId("mini-cards")).toBeTruthy();
  });

  it.each(["home-alt-rankings", "home-alt-rankings-title"])("force-mounts only rankings for #%s", async (id) => {
    window.history.replaceState(null, "", `/#${id}`);
    render(<HomeAltClient />);
    const rankings = await screen.findByRole("region", { name: "Loaded rankings" });
    expect(rankings.firstElementChild?.classList.contains("min-h-[1230px]")).toBe(true);
    for (const id of ["mini-cards", "horizon", "ddr", "yield", "status"]) expect(screen.queryByTestId(id)).toBeNull();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
  });

  it.each([
    ["daily-digest-title", "digest"],
    ["upcoming-horizon-constellation-title", "horizon"],
    ["ddr-overview-title", "ddr"],
    ["yield-overview-title", "yield"],
    ["home-alt-status-telegram-title", "status"],
    ["%79ield-overview-title", "yield"],
  ])("mounts and scrolls only the section containing #%s", async (id, testId) => {
    window.history.replaceState(null, "", `/#${id}`);
    render(<HomeAltClient />);
    const target = await screen.findByTestId(testId);
    expect(scrollIntoView.mock.contexts).toContain(target);
    expect(screen.queryByRole("heading", { name: "Loaded rankings" })).toBeNull();
    expect(screen.queryByTestId("mini-cards")).toBeNull();
    for (const other of ["digest", "horizon", "ddr", "yield", "status"]) {
      if (other !== testId) expect(screen.queryByTestId(other)).toBeNull();
    }
  });

  it.each(["data", "unknown-section", "%E0%A4%A", ""])("does not force-mount panels for unrelated #%s", (id) => {
    window.history.replaceState(null, "", `/#${id}`);
    render(<HomeAltClient />);
    expect(screen.queryByRole("heading", { name: "Loaded rankings" })).toBeNull();
    for (const testId of ["mini-cards", "horizon", "ddr", "yield", "status"]) {
      expect(screen.queryByTestId(testId)).toBeNull();
    }
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("ranks 20 dated core supply rows with separate clocks", () => {
    const core = Array.from({ length: 23 }, (_, i) => ({ id: `c${i}`, name: `N${i}`, symbol: `S${i}` }));
    const rows = core.map(({ id }, i) => ({
      id, circulatingUsd: i === 22 ? 0 : 1e9 * (30 - i), supplyUnavailableReason: i ? null : "missing",
      supplyProvenance: i === 1 ? {} : { supplySource: "s", supplyObservedAt: null, supplyChainGuard: null },
    }));
    const at = { asOfISO: "2026-11-07T08:00:46.000Z" };
    expect(buildHomepageOverviewPreview({ _meta: at, rows: rows.slice(0, 21) }, core, null)).toBeNull();
    const preview = buildHomepageOverviewPreview({ _meta: at, rows }, core, { grades: new Map([["c2", { grade: "A", provisional: false }]]), publishedAtSec: 1794035866 });
    render(<HomeAltClient overviewPreview={preview} />);
    const table = screen.getByTestId("homepage-overview-static");
    expect(table.querySelectorAll("tbody tr")).toHaveLength(20);
    expect(table.querySelector("tbody tr")?.textContent).toBe("1N2 S2$28.00BA");
    expect(table.textContent).toMatch(/Top 20 of 21 .*Supply as of 2026-11-07 08:00 UTC.*Grades as of\u00a02026-11-07 07:17 UTC/);
  });
  it("keeps dated supply and withholds grades for held or mismatched Safety publications", () => {
    const display = PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"]._meta.displayProjection;
    const health = display.safety.publicationHealth;
    const current = { ...health };
    vi.spyOn(Date, "now").mockReturnValue(display.capturedAtSec * 1000);
    const admitted = getHomepageOverviewPreview()!;
    expect(admitted.safetyPublishedAtSec).toBe(display.safety.publishedAtSec);
    const withoutGrades = admitted.rows.map((row) => ({ ...row, grade: null, provisional: false }));
    for (const fields of [
      { acceptedPublicationGenerationId: "other" },
      { status: "held", heldSinceSec: health.attemptedAtSec, reasons: [{ code: "dex-stale" }] },
    ]) {
      try {
        Object.assign(health, fields);
        expect(getHomepageOverviewPreview()).toMatchObject({ rows: withoutGrades, safetyPublishedAtSec: null });
      } finally {
        Object.assign(health, current);
      }
    }
  });

});
