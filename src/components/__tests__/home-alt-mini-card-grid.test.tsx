// @vitest-environment jsdom

import { installMatchMediaMock, renderWithQueryClient } from "@/test-utils/frontend";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeAltMiniCardGrid } from "@/components/homepage/home-alt-mini-card-grid";
import { DailyDigestCard } from "@/components/home-alt-mini-cards/daily-digest-card";
import type { HomepageSnapshot } from "@shared/types/homepage";

vi.mock("@/components/home-alt-mini-cards/active-depegs-card", () => ({ ActiveDepegsCard: () => <div data-testid="active-depegs-card" /> }));
vi.mock("@/components/home-alt-mini-cards/mint-burn-card", () => ({ MintBurnCard: () => <div data-testid="mint-burn-card" /> }));
vi.mock("@/components/home-alt-mini-cards/peg-health-card", () => ({ PegHealthCard: () => <div data-testid="peg-health-card" /> }));
vi.mock("@/components/home-alt-mini-cards/psi-band-card", () => ({ PsiBandCard: () => <div data-testid="psi-band-card" /> }));
vi.mock("@/components/home-alt-mini-cards/recent-freezes-card", () => ({ RecentFreezesCard: () => <div data-testid="recent-freezes-card" /> }));
vi.mock("@/components/home-alt-mini-cards/supply-moves-card", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/home-alt-mini-cards/supply-moves-card")>()),
  SupplyMovesCard: () => <div data-testid="supply-moves-card" />,
}));
vi.mock("@/lib/fonts/digest", () => ({ digestDisplay: { className: "digest-font" } }));

const snapshotState = vi.hoisted(() => ({
  data: undefined as Partial<HomepageSnapshot> | undefined,
  isLoading: false,
  error: null as Error | null,
  dataUpdatedAt: 0,
  refetch: vi.fn(async () => ({})),
}));
vi.mock("@/hooks/api-hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/api-hooks")>()),
  useHomepageSnapshot: () => snapshotState,
}));
vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

const clients: QueryClient[] = [];
const edition = { digestTitle: "Current headline", editionNumber: 400, generatedAt: 1_700_000_000, slug: "2023-11-14" };
const promo = {
  latest: { ...edition, excerpt: "Current excerpt." },
  previousEditions: [{ ...edition, digestTitle: "Previous headline", editionNumber: 399 }, { ...edition, digestTitle: "Earlier headline", editionNumber: 398 }],
};

function renderWithClient(ui: React.ReactElement) {
  const view = renderWithQueryClient(ui);
  clients.push(view.client);
  return view;
}

const freshMeta = { updatedAt: 1_700_000_000, assessedAt: 1_700_000_000, ageSeconds: 0, freshBudgetSec: 1800, degradedBudgetSec: 7200, status: "fresh" as const, source: "test", reason: null, warning: null };
const unkMeta = { ...freshMeta, updatedAt: null, ageSeconds: null, status: "unknown" as const, reason: "unavailable" };
const makePulseSnapshot = (pulse: Partial<NonNullable<HomepageSnapshot["pulse"]>>): Partial<HomepageSnapshot> => ({
  psi: { data: { score: 92, band: "BEDROCK", computedAt: 1_700_000_000 }, meta: freshMeta },
  incidents: { data: pulse.activeDepegs ? { activeDepegCount: pulse.activeDepegs.activeCount } : null, meta: freshMeta },
  pulse: { activeDepegs: null, pegHealth: null, mintBurn: { data: null, meta: unkMeta }, supplyMoves: null, freezable: { freezableShare: null, coverage: "unavailable", freezeCount24h: null, blacklistMeta: unkMeta }, ...pulse },
});

beforeEach(() => { installMatchMediaMock(false); });
afterEach(() => {
  Object.assign(snapshotState, { data: undefined, isLoading: false, error: null, dataUpdatedAt: 0 });
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("HomeAltMiniCardGrid locked layout (Q6/Q7)", () => {
  it("mounts only the locked desktop bento", () => {
    installMatchMediaMock(true);
    const view = renderWithClient(<HomeAltMiniCardGrid />);
    expect(screen.queryByTestId("mobile-pulse-kpi-grid")).toBeNull();
    const rows = screen.getByTestId("desktop-pulse-bento").querySelectorAll(":scope > div.grid");
    expect(rows).toHaveLength(2);
    const cards = (i: number) => [...rows[i].children].map((el) => el.getAttribute("data-testid"));
    expect(cards(0).slice(0, 2)).toEqual(["active-depegs-card", "peg-health-card"]);
    expect(cards(1)).toEqual(["supply-moves-card", "recent-freezes-card"]);
    expect(screen.getAllByTestId("active-depegs-card")).toHaveLength(1);
    expect(screen.queryByText("Daily Digest")).toBeNull();
    view.unmount();
  });

  it("renders a dense mobile 2x3 KPI grid with neutral unavailable placeholders", () => {
    renderWithClient(<HomeAltMiniCardGrid />);
    const mobile = screen.getByTestId("mobile-pulse-kpi-grid");
    const tiles = within(mobile).getAllByRole("link");
    expect(tiles).toHaveLength(6);
    expect(screen.queryByTestId("desktop-pulse-bento")).toBeNull();
    for (const text of ["Active depegs", "Peg health", "Stability Index", "Mint / Burn", "Biggest move (7d)", "Freezable supply", "Updating"]) expect(mobile.textContent).toContain(text);
    expect([tiles[4]!.textContent, tiles[5]!.textContent].every((t) => t?.includes("—"))).toBe(true);
    expect(tiles[5]!.textContent).not.toMatch(/0 freezes/);
  });

  it("renders populated Biggest move (7d) and Freezable supply mobile tiles with authoritative counts and singular/plural wording", () => {
    const link = (name: RegExp) => within(screen.getByTestId("mobile-pulse-kpi-grid")).getByRole("link", { name });
    snapshotState.data = makePulseSnapshot({
      supplyMoves: { evaluated: true, upCount: 5, downCount: 1, peak: { symbol: "FDUSD", pctChange: -60 } },
      freezable: { freezableShare: 82.4, coverage: "complete", freezeCount24h: 1, blacklistMeta: freshMeta },
    });
    const first = renderWithClient(<HomeAltMiniCardGrid />);
    expect([link(/Biggest move/).getAttribute("href"), link(/Biggest move/).textContent]).toEqual(["/flows/", expect.stringMatching(/-60\.0%.*FDUSD · 5↑ 1↓/)]);
    expect([link(/Freezable/).getAttribute("href"), link(/Freezable/).textContent]).toEqual(["/freezewatch/", expect.stringMatching(/82%.*1 freeze 24h/)]);
    first.unmount();
    snapshotState.data = makePulseSnapshot({ freezable: { freezableShare: 82.4, coverage: "complete", freezeCount24h: 24, blacklistMeta: freshMeta } });
    const second = renderWithClient(<HomeAltMiniCardGrid />);
    expect(link(/Freezable/).textContent).toContain("24 freezes 24h");
    second.unmount();
    snapshotState.data = makePulseSnapshot({ freezable: { freezableShare: 82.4, coverage: "partial", freezeCount24h: null, blacklistMeta: unkMeta } });
    renderWithClient(<HomeAltMiniCardGrid />);
    expect(link(/Freezable/).textContent).not.toMatch(/0 freezes/);
    expect(link(/Freezable/).textContent).toMatch(/Observed supply|Tracked supply/);
  });

  it("distinguishes evaluated zero supply moves from withheld baselines on mobile", () => {
    const moveTile = () => within(screen.getByTestId("mobile-pulse-kpi-grid")).getByRole("link", { name: /Biggest move/ }).textContent;
    snapshotState.data = makePulseSnapshot({ supplyMoves: { evaluated: true, upCount: 0, downCount: 0, peak: null } });
    const flat = renderWithClient(<HomeAltMiniCardGrid />);
    expect(moveTile()).toMatch(/0%.*No 7d moves/);
    flat.unmount();
    snapshotState.data = makePulseSnapshot({ supplyMoves: { evaluated: false, upCount: 0, downCount: 0, peak: null } });
    renderWithClient(<HomeAltMiniCardGrid />);
    expect(moveTile()).toMatch(/—.*Updating/);
  });

  it("renders split >30d, reference notes, partial flow subtotals, and withholds expired FX/horizon pulse fields on mobile", () => {
    const tile = (name: RegExp) => within(screen.getByTestId("mobile-pulse-kpi-grid")).getByRole("link", { name }).textContent;
    snapshotState.data = makePulseSnapshot({
      activeDepegs: { activeCount: 3, hasLongRunning: true, recentCount: 2, hasOpenIncidents: true, lead: { symbol: "USDT", pegCurrency: "USD", bps: -50.4, referenceNote: null, evidence: "unconfirmed", isLongRunning: false } },
      mintBurn: { data: { band: "MINTING", netFlow24hUsd: null, netFlow24hSubtotal: { valueUsd: 5_000_000, included: 3, total: 4 }, has24hActivity: true }, meta: freshMeta },
    });
    const v = renderWithClient(<HomeAltMiniCardGrid />);
    expect(tile(/Active depegs/)).toMatch(/3· 2 recent.*USDT ↓50 bps.*Recovery unconfirmed/);
    expect(tile(/Mint \/ Burn/)).toContain("+$5.0M (3/4)");
    snapshotState.data = makePulseSnapshot({
      activeDepegs: { activeCount: 1, hasLongRunning: true, recentCount: 0, hasOpenIncidents: true, lead: { symbol: "DAI", pegCurrency: "USD", bps: -2500, referenceNote: null, evidence: "unconfirmed", isLongRunning: true } },
      mintBurn: { data: { band: "NEUTRAL", netFlow24hUsd: null, netFlow24hSubtotal: null, has24hActivity: null }, meta: freshMeta },
    });
    v.rerender(<QueryClientProvider client={v.client}><HomeAltMiniCardGrid /></QueryClientProvider>);
    expect(tile(/Active depegs/)).toMatch(/1· all >30d.*>30d · DAI ↓2500 bps.*Recovery unconfirmed/);
    expect(tile(/Mint \/ Burn/)).toContain("Activity unavailable");
    snapshotState.data = makePulseSnapshot({ activeDepegs: { activeCount: 1, hasLongRunning: false, recentCount: 1, hasOpenIncidents: true, lead: { symbol: "EURC", pegCurrency: "EUR", bps: null, referenceNote: "Reference not yet updated", evidence: "unconfirmed", isLongRunning: false } } });
    v.rerender(<QueryClientProvider client={v.client}><HomeAltMiniCardGrid /></QueryClientProvider>);
    expect(tile(/Active depegs/)).toContain("Reference not yet updated");
    expect(tile(/Active depegs/)).not.toContain("Near par");
    vi.useFakeTimers(); vi.setSystemTime(2_000_000); snapshotState.refetch.mockClear();
    snapshotState.data = makePulseSnapshot({ observedAtSec: 1999, nextExpiryAtMs: 2_000_000, activeDepegs: { activeCount: 1, hasLongRunning: false, recentCount: 1, hasOpenIncidents: true, lead: { symbol: "EURC", pegCurrency: "EUR", bps: -120, referenceNote: null, evidence: "outside", isLongRunning: false, referenceExpiryAtMs: 2_000_000 } } });
    v.rerender(<QueryClientProvider client={v.client}><HomeAltMiniCardGrid /></QueryClientProvider>);
    act(() => { vi.advanceTimersByTime(0); });
    expect([tile(/Active depegs/)?.includes("Reference not yet updated"), tile(/Active depegs/)?.includes("120 bps"), snapshotState.refetch.mock.calls.length]).toEqual([true, false, 1]);
    // Peg health outlives an earlier lead expiry, then is withheld whole while refetches keep returning the same snapshot.
    const pegHealth = { coinsAtPeg: 77, totalTracked: 88, medianDeviationBps: 9, buckets: { healthy: 1, mild: 0, moderate: 0, severe: 0 }, referenceExpiryAtMs: 2_005_000 };
    const show = (expiry: number) => { snapshotState.data = makePulseSnapshot({ observedAtSec: 1999, nextExpiryAtMs: 2_000_000, pegHealth: { ...pegHealth, referenceExpiryAtMs: expiry } }); v.rerender(<QueryClientProvider client={v.client}><HomeAltMiniCardGrid /></QueryClientProvider>); return tile(/Peg health/); };
    expect(show(2_005_000)).toMatch(/77\/88.*9 bps/);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect([tile(/Peg health/), show(2_005_000), show(3_000_000)]).toEqual(["Peg health—Updating", "Peg health—Updating", expect.stringContaining("77/88")]);
    vi.useRealTimers();
  });
});

describe("DailyDigestCard full-width editorial strip", () => {
  it("renders the latest edition and dated prior archive leaves without clipping", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.push(client);
    client.setQueryData(["digest-promo"], promo);
    render(<QueryClientProvider client={client}><DailyDigestCard /></QueryClientProvider>);

    expect(screen.getByRole("heading", { name: "Daily Digest" })).toBeTruthy();
    expect(screen.getByText(/Current headline/).textContent).toBe("#400: Current headline");
    expect(screen.getByText(/Previous headline/).textContent).toBe("Nov 14, 2023 · #399: Previous headline");
    expect(screen.getByText(/Earlier headline/).textContent).toBe("Nov 14, 2023 · #398: Earlier headline");
    expect(screen.getByText("Current excerpt.")).toBeTruthy();
  });

  it("keeps unavailable current copy and blank prior leaves without fabricating archive titles", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.push(client);
    client.setQueryData(["digest-promo"], { latest: null, previousEditions: [] });
    render(<QueryClientProvider client={client}><DailyDigestCard /></QueryClientProvider>);

    expect(screen.getByText("Read the latest edition on Telegram")).toBeTruthy();
    expect(screen.queryByText(/Previous headline/)).toBeNull();
    expect(screen.getByRole("link", { name: "Read on Telegram" })).toBeTruthy();
  });
});
