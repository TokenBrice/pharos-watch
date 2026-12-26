// @vitest-environment jsdom

import { act, fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupFrontendTest, createNextLinkMock, installMatchMediaMock, renderWithQueryClient } from "@/test-utils/frontend";
import { makeReportCardsV9Response, makeV9Card } from "@/test/fixtures/safety-score-v9";
import { makeReportCardsV9PartialCard, makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { ApiFetchError, SiteSessionRequiredError } from "@/lib/api";
import type { SafetyScoresPreview } from "@/lib/safety-grade-snapshot";

const mocks = vi.hoisted(() => ({ useReportCardsV9: vi.fn(), useStablecoins: vi.fn(), freshnessNotices: vi.fn((_props: unknown) => null) }));
vi.mock("@/hooks/api-hooks", () => ({ useReportCardsV9Table: mocks.useReportCardsV9 }));
vi.mock("@/hooks/use-stablecoins", () => ({ useStablecoinMcaps: mocks.useStablecoins }));
vi.mock("next/link", async () => createNextLinkMock());
vi.mock("@/components/safety-scores/report-card-mini-v9", () => ({
  ReportCardMiniV9: ({ card }: { card: { id: string } }) => <div data-testid="v9-card">{card.id}</div>,
}));
vi.mock("@/components/query-freshness-notices", () => ({ QueryFreshnessNotices: (props: unknown) => mocks.freshnessNotices(props) }));

import { ReportCardsV9Client } from "./v9-client";
import { SafetyScoresLiveIsland as Island } from "./live-island";
import { SafetyScoresContentLoadingState as Loading } from "./loading-state";

const query = (data: unknown, extra: Record<string, unknown> = {}) => ({
  data, isLoading: false, error: null, dataUpdatedAt: 1, meta: null, refetch: vi.fn(), ...extra,
});

const PREVIEW_PUBLISHED_AT_SEC = Date.parse("2026-10-27T08:00:00Z") / 1000;
function expectMediaScopedMapPreloads(html: string) {
  const links = html.match(/<link\b[^>]*rel="preload"[^>]*>/gi) ?? [];
  const mapLinks = links.filter((tag) => tag.includes("/safety-scores/map.webp"));
  expect(mapLinks).toHaveLength(2);
  expect(mapLinks.some((tag) =>
    tag.includes('href="/safety-scores/map.webp?w=400"')
    && tag.includes('media="(max-width: 639px)"')
    && /fetchPriority="high"/i.test(tag),
  )).toBe(true);
  expect(mapLinks.some((tag) =>
    tag.includes('href="/safety-scores/map.webp"')
    && tag.includes('media="(min-width: 640px)"')
    && /fetchPriority="high"/i.test(tag),
  )).toBe(true);
  expect(mapLinks.every((tag) => tag.includes('media="'))).toBe(true);
}

function makePreview(overrides: Partial<SafetyScoresPreview> = {}): SafetyScoresPreview {
  return {
    kind: "safety-grade-preview",
    rows: [
      { id: "asset-a", name: "Asset A", symbol: "AAA", href: "/stablecoin/asset-a/", grade: "A", score: 90, provisional: false, gradeHoldRawGrade: null },
      { id: "asset-b", name: "Asset B", symbol: "BBB", href: "/stablecoin/asset-b/", grade: "B", score: 75, provisional: true, gradeHoldRawGrade: null },
    ],
    shownCount: 2, eligibleRatedCount: 2,
    publicationCompleteness: { expectedCount: 2, ratedCount: 2, notRatedCount: 0, pipelineGapCount: 0 },
    publicationHealth: { schemaVersion: 2, status: "current", acceptedPublicationGenerationId: "v9-publication-1", acceptedAtSec: PREVIEW_PUBLISHED_AT_SEC, attemptedAtSec: PREVIEW_PUBLISHED_AT_SEC, heldSinceSec: null, reasons: [] },
    identity: overrides.identity ?? {
      model: "v9", schemaVersion: 1, methodologyVersion: "9.0", evaluationBuildDigest: "b".repeat(64),
      baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`, publicationGenerationId: "v9-publication-1",
      policyId: "safety-score-v9", policyDigest: "a".repeat(64),
    },
    publishedAtSec: PREVIEW_PUBLISHED_AT_SEC, capturedAtSec: PREVIEW_PUBLISHED_AT_SEC + 300,
    snapshotDate: "2026-10-27", expiresAtSec: Date.parse("2026-10-30T00:00:00Z") / 1000,
    ...overrides,
  };
}

async function render(ui: Parameters<typeof rtlRender>[0]) {
  let result!: ReturnType<typeof rtlRender>;
  await act(async () => {
    result = renderWithQueryClient(ui, new QueryClient());
    await import("@/components/safety-scores/report-card-mini-v9");
  });
  return result;
}

const renderClient = (initialPreview?: SafetyScoresPreview) =>
  initialPreview === undefined ? render(<ReportCardsV9Client />) : render(<ReportCardsV9Client initialPreview={initialPreview} />);
const usdcCard = () => makeV9Card({ id: "usdc-circle", grade: "A", score: 90 });
const usdtCard = () => makeV9Card({ id: "usdt-tether", grade: "B", score: 75 });
const noSupply = () => mocks.useStablecoins.mockReturnValue(query(undefined));

function mockCards(cards: ReturnType<typeof makeV9Card>[], respOverrides: Parameters<typeof makeReportCardsV9Response>[0] = {}, queryOverrides: Record<string, unknown> = {}) {
  const response = makeReportCardsV9Response({ ...respOverrides, cards });
  mocks.useReportCardsV9.mockReturnValue(query(response, queryOverrides));
  return response;
}

async function renderWithCards(cards: ReturnType<typeof makeV9Card>[], respOverrides?: Parameters<typeof makeReportCardsV9Response>[0], initialPreview?: SafetyScoresPreview) {
  mockCards(cards, respOverrides);
  return render(<ReportCardsV9Client initialPreview={initialPreview} />);
}

const renderPreview = () => renderClient(makePreview());
const holdPreviewClock = () => vi.useFakeTimers({ toFake: ["Date"], now: (PREVIEW_PUBLISHED_AT_SEC + 600) * 1000 });
const getMatrixRows = () => within(screen.getByTestId("safety-scores-matrix-table")).getAllByTestId("safety-matrix-row");

function expectPreviewFacts() {
  expect(screen.getAllByText("Grades as of 2026-10-27")).toHaveLength(1);
  expect(screen.getByText("Top 2 of 2 rated active stablecoins by Safety Score")).toBeTruthy();
  expect(document.querySelector('a[href="/stablecoin/asset-a/"]')).not.toBeNull();
  expect(document.querySelector('a[href="/stablecoin/asset-b/"]')).not.toBeNull();
  expect(screen.getByText("90/100")).toBeTruthy();
}

describe("ReportCardsV9Client", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/safety-scores/");
    mockCards([makeV9Card({ id: "asset-a", grade: "A", score: 90 }), makeV9Card({ id: "asset-b", grade: "B", score: 75 })]);
    mocks.useStablecoins.mockReturnValue(query({ mcaps: { "asset-a": 2_500_000_000, "asset-b": 500_000_000 }, updatedAt: 1 }));
  });

  afterEach(cleanupFrontendTest);

  it("shows loading placeholders until live grid cards resolve when opened in grid view", async () => {
    window.history.replaceState(null, "", "/safety-scores/?view=grid");
    renderWithQueryClient(<ReportCardsV9Client />, new QueryClient());
    expect(screen.getAllByLabelText("Loading safety card")).toHaveLength(2);
    expect(await screen.findAllByTestId("v9-card")).toHaveLength(2);
    expect(screen.queryByText(/Ratings are held at the last verified snapshot/)).toBeNull();
  });

  it("defaults to the sortable Matrix Table with all columns and toggles to Grid view", async () => {
    await renderClient();
    const table = screen.getByTestId("safety-scores-matrix-table");
    expect(within(table).getAllByTestId("safety-matrix-row")).toHaveLength(2);
    for (const col of [/Coin/, /Grade \/ Score/, /Backing/, /Exit/, /Control/, /Top Driver \/ Cap/, /MCap/, /Peg/]) {
      expect(within(table).getByRole("columnheader", { name: col })).toBeTruthy();
    }
    expect(screen.queryByTestId("v9-card")).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: "Grid" })[0]);
    expect(window.location.search).toContain("view=grid");
    expect(await screen.findAllByTestId("v9-card")).toHaveLength(2);
    expect(screen.queryByTestId("safety-scores-matrix-table")).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: "Table" })[0]);
    expect(window.location.search).not.toContain("view=");
    expect(screen.getByTestId("safety-scores-matrix-table")).toBeTruthy();
  });

  it("supports inline search, URL filter sync, column sorting, and compare selection", async () => {
    await renderWithCards([
      usdcCard(),
      usdtCard(),
      makeV9Card({ id: "eurs-stasis", grade: "C", score: 60 }),
    ]);

    const searchInput = screen.getByLabelText(/Search safety scores/);
    const jump = screen.getByRole("link", { name: "Find a coin" });
    expect(searchInput.closest(jump.getAttribute("href")!)?.getAttribute("tabindex")).toBe("-1");
    fireEvent.change(searchInput, { target: { value: "tether" } });
    expect(window.location.search).toContain("q=tether");
    expect(getMatrixRows()).toHaveLength(1);
    expect(getMatrixRows()[0].textContent).toContain("USDT");

    fireEvent.change(searchInput, { target: { value: "" } });
    expect(getMatrixRows()).toHaveLength(3);

    const table = screen.getByTestId("safety-scores-matrix-table");
    fireEvent.click(within(table).getByLabelText(/Select USD Coin \(USDC\) to compare/));
    fireEvent.click(within(table).getByLabelText(/Select Tether \(USDT\) to compare/));
    expect(window.location.search).toContain("compare=usdc-circle");
    expect(within(screen.getByTestId("safety-compare-bar")).getByRole("link", { name: /Compare 2 coins/ }).getAttribute("href"))
      .toBe("/compare/?coins=usdc-circle,usdt-tether");

    fireEvent.click(within(table).getByRole("button", { name: "Sort by Grade / Score" }));
    expect(window.location.search).toContain("dir=asc");
    expect(getMatrixRows()[0].textContent).toContain("EURS");
  });

  it("hydrates active grade, peg, sort, search, density, compare, and view state from URL query params", async () => {
    window.history.replaceState(null, "", "/safety-scores/?grade=B&peg=usd&sort=backing&dir=asc&view=grid&q=usdt&density=spacious&compare=usdc-circle,usdt-tether");
    await renderWithCards([usdcCard(), usdtCard()]);
    expect(await screen.findAllByTestId("v9-card")).toHaveLength(1);
    expect(screen.getByTestId("v9-card").textContent).toBe("usdt-tether");
    expect((screen.getByLabelText(/Search safety scores/) as HTMLInputElement).value).toBe("usdt");
    expect(within(screen.getByTestId("safety-compare-bar")).getByRole("link", { name: /Compare 2 coins/ })).toBeTruthy();
  });

  it("filters the matrix when clicking a grade segment in SafetyGradeDistributionBar", async () => {
    await renderClient();
    expect(getMatrixRows()).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: /Filter by grade B/ })[0]);
    expect(window.location.search).toContain("grade=B");
    expect(getMatrixRows()).toHaveLength(1);
    expect(getMatrixRows()[0].textContent).toContain("asset-b");

    fireEvent.click(screen.getAllByRole("button", { name: /Filter by grade B/ })[0]);
    expect(window.location.search).not.toContain("grade=");
    expect(getMatrixRows()).toHaveLength(2);
  });

  it("paginates large sets and displays Page X of Y controls", async () => {
    await renderWithCards(Array.from({ length: 55 }, (_, i) => makeV9Card({ id: `coin-${String(i).padStart(3, "0")}`, grade: "B", score: 75 - (i % 10) })));
    expect(getMatrixRows()).toHaveLength(48);
    expect(screen.getAllByText("Page 1 of 2").length).toBeGreaterThan(0);

    fireEvent.click(screen.getAllByRole("button", { name: "Go to next page" })[0]);
    expect(getMatrixRows()).toHaveLength(7);
    expect(screen.getAllByText("Page 2 of 2").length).toBeGreaterThan(0);
  });

  it("never leaks raw (A) or (B) cause codes in the scoring note and uses Control for compact pillar sort", async () => {
    await renderClient();
    expect(document.body.textContent).not.toMatch(/\(A\)|\(B\)/);
    expect(document.body.textContent).toContain("Unavailable data feeds and public data awaiting curation do not score.");
    expect(screen.getAllByRole("button", { name: "Control" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Econ. Control" })).toBeNull();
  });

  it.each(["loading", "failed"])("keeps the hero map without numeric stats while ratings are %s", async (state) => {
    mocks.useReportCardsV9.mockReturnValue(query(undefined, { isLoading: state === "loading", error: state === "failed" ? new Error("Ratings unavailable") : null }));
    const html = renderToStaticMarkup(<ReportCardsV9Client />);
    expectMediaScopedMapPreloads(html);
    expect(html.match(/<img\b[^>]*src="\/safety-scores\/map\.webp"/g)).toHaveLength(1);
    const { container } = await renderClient();
    const hero = screen.getByRole("group", { name: "Ecosystem safety overview" });
    const image = hero.querySelector("img")!;
    expect([image.getAttribute("src"), image.getAttribute("fetchPriority"), image.getAttribute("loading")]).toEqual(["/safety-scores/map.webp", "high", "eager"]);
    expect(container.querySelectorAll('img[src="/safety-scores/map.webp"]')).toHaveLength(1);
    expect(hero.textContent).not.toMatch(/[0-9]/);
    if (state === "loading") expect(hero.querySelectorAll("[data-slot=skeleton]").length).toBeGreaterThan(0);
    else {
      expect(hero.querySelector("[data-slot=skeleton], .animate-pulse")).toBeNull();
      expect(hero.textContent).not.toContain("Ecosystem read");
    }
  });

  it.each([
    ["empty", []],
    ["unrated", [makeV9Card({ id: "nr", score: null, grade: "NR" })]],
    ["pipeline gaps", [makeReportCardsV9PipelineGapCard("control", "A", { id: "gap" })]],
  ] as const)("hides hero stat slots for loaded %s ratings", async (_state, cards) => {
    const { container } = await renderWithCards([...cards]);
    const hero = screen.getByRole("group", { name: "Ecosystem safety overview" });
    expect(container.querySelectorAll('img[src="/safety-scores/map.webp"]')).toHaveLength(1);
    const image = hero.querySelector("img")!;
    expect([image.getAttribute("fetchPriority"), image.getAttribute("loading")]).toEqual(["high", "eager"]);
    expect(hero.querySelector("[data-slot=skeleton], .animate-pulse")).toBeNull();
    expect(hero.textContent).not.toMatch(/Ecosystem read|Ecosystem avg|Supply in A\/B|By asset count|[0-9]/);
  });

  it("keeps the high-priority PNG preview when the WebP derivative is missing or fails", async () => {
    await renderClient();
    const preview = screen.getByRole("link", { name: "Open the Safety Score Map" });
    const image = preview.querySelector("img")!;
    expect([image.getAttribute("src"), image.getAttribute("fetchPriority")]).toEqual(["/safety-scores/map.webp", "high"]);
    expect(preview.querySelector('picture > source[srcset="/safety-scores/map.webp?w=400"]')).not.toBeNull();
    expect(preview.querySelectorAll("img")).toHaveLength(1);

    fireEvent.error(image);
    expect([image.getAttribute("src"), image.getAttribute("fetchPriority"), image.getAttribute("alt")]).toEqual(["/safety-scores/map.png", "high", ""]);
    expect(preview.querySelector("picture > source")).toBeNull();
    expect(preview.querySelectorAll("img")).toHaveLength(1);
    expect(preview.textContent).not.toContain("Full market map");

    fireEvent.error(image);
    expect(preview.querySelector("img")).toBeNull();
    expect(preview.textContent).toContain("Full market map");
  });

  it.each(["held", "current"] as const)("distinguishes a %s publication from its age while retaining ratings", async (status) => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const nowSec = Math.floor(Date.now() / 1000);
    const response = mockCards([usdcCard()], { updatedAt: nowSec - 7_200 }, { dataUpdatedAt: nowSec * 1000 });
    if (status === "held") Object.assign(response.publicationHealth, {
      status, heldSinceSec: nowSec - 60, attemptedAtSec: nowSec,
      reasons: [{ code: "assessment-failed", detail: "internal assessment detail" }],
    });
    await renderClient();
    act(() => vi.advanceTimersByTime(50)); // Hydrate before the age crossing.
    expect(Boolean(screen.queryByText(/Ratings are held/))).toBe(status === "held");
    expect(document.body.textContent).not.toMatch(/assessment-failed|internal assessment detail|Safety Scores as of/i);
    act(() => vi.advanceTimersByTime(950));
    expect(screen.getByText(/Safety Scores as of .*UTC/)).toBeTruthy();
    expect(Boolean(screen.queryByText(/Ratings are held/))).toBe(status === "held");
    expect(getMatrixRows()[0].textContent).toContain("USDC");
  });

  it("filters technical gaps separately from NR while retaining rated partial cards", async () => {
    await renderWithCards([
      makeReportCardsV9PartialCard("exit", "B", { id: "partial", score: 75 }),
      makeReportCardsV9PipelineGapCard("control", "A", { id: "gap" }),
      makeV9Card({ id: "nr", score: null, grade: "NR" }),
    ]);
    for (const [label, expected] of [["Pipeline gap (1)", "gap"], ["NR (1)", "nr"], ["B (1)", "partial"]] as const) {
      fireEvent.click(screen.getAllByRole("button", { name: label })[0]);
      expect(getMatrixRows()).toHaveLength(1);
      expect(getMatrixRows()[0].textContent).toContain(expected);
    }
  });

  it("labels non-USD non-commodity pegs as other pegs and keeps peg filter usable without supply", async () => {
    const { unmount } = await renderWithCards([usdcCard(), makeV9Card({ id: "eurs-stasis", grade: "B", score: 75 })]);
    fireEvent.click(screen.getAllByRole("button", { name: "Other pegs" })[0]);
    expect(getMatrixRows()).toHaveLength(1);
    expect(getMatrixRows()[0].textContent).toContain("EURS");
    expect(screen.getByText(/· other peg/)).toBeTruthy();
    unmount();

    noSupply();
    await renderWithCards([usdcCard(), usdtCard()]);
    fireEvent.click(screen.getAllByRole("button", { name: "USD" })[0]);
    expect(getMatrixRows()).toHaveLength(2);
    expect(screen.queryByText(/No coins match this filter/)).toBeNull();
  });

  it("shows Safety Score unavailable without legacy engine fallback or V9/V10 labels", async () => {
    mocks.useReportCardsV9.mockReturnValue(query(undefined, { error: new Error("Ratings unavailable") }));
    await renderClient();
    const alertText = screen.getByRole("alert").textContent ?? "";
    expect(alertText).toContain("Safety Score ratings are temporarily unavailable");
    expect(alertText).toContain("Legacy ratings are not used as a fallback");
    expect(alertText).not.toMatch(/V8|V9|V10/);
  });

  it.each(["loading", "failed"])("keeps ratings visible when the independent supply query is %s", async (state) => {
    mocks.useStablecoins.mockReturnValue(query(undefined, {
      isLoading: state === "loading", isPending: state === "loading", error: state === "failed" ? new Error("Supply unavailable") : null,
    }));
    await renderClient();
    expect(getMatrixRows()).toHaveLength(2);
    expect(screen.getAllByText("Supply unavailable")).toHaveLength(2);
    expect(screen.queryByRole("img", { name: /by supply/ })).toBeNull();
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("labels partial supply headlines and renders observed zero dollars without zero-denominator %", async () => {
    mocks.useStablecoins.mockReturnValue(query({ mcaps: { "asset-a": 100, "asset-b": null }, updatedAt: 1 }));
    const { unmount } = await renderClient();
    expect(getMatrixRows()).toHaveLength(2);
    expect(screen.getByText("Known supply in A/B")).toBeTruthy();
    expect(screen.getByText(/1\/2 rated assets observed/)).toBeTruthy();
    expect(screen.queryByText("Supply in A/B")).toBeNull();
    expect(screen.getByText("By known supply")).toBeTruthy();
    expect(screen.getByText("$100.00 · 1 of 2 rated")).toBeTruthy();
    expect(screen.getByText(/Supply unavailable for 1 rated asset: excluded, not counted as zero/)).toBeTruthy();
    unmount();

    mocks.useStablecoins.mockReturnValue(query({ mcaps: { "asset-a": 0, "asset-b": 0 }, updatedAt: 1 }));
    await renderClient();
    expect(screen.getByText("$0.00")).toBeTruthy();
    expect(screen.queryByText("0%")).toBeNull();
    expect(getMatrixRows()).toHaveLength(2);
  });

  it("preserves focus and map fallback through live handoff", async () => {
    holdPreviewClock();
    mocks.useReportCardsV9.mockReturnValue(query(undefined, { isLoading: true }));
    noSupply();
    const preview = makePreview();
    const page = () => <Island initialPreview={preview}><Loading preview={preview} /></Island>;

    const html = renderToStaticMarkup(page());
    expectMediaScopedMapPreloads(html);
    expect(html).toContain("Grades as of 2026-10-27");
    expect(html).toContain('href="/stablecoin/asset-a/"');
    mocks.useReportCardsV9.mockClear();
    const { container, rerender } = renderWithQueryClient(page(), new QueryClient());
    const previewJump = screen.getByRole("link", { name: "View grades" }).getAttribute("href");
    const link = screen.getByText("Asset A").closest("a")!;
    const image = container.querySelector("img")!;
    fireEvent.error(image);
    link.focus();
    const flush = container.innerHTML;
    await act(() => import("./v9-client"));
    expect(mocks.useReportCardsV9).toHaveBeenCalled();
    expect(container.innerHTML).toBe(flush);
    expect(document.activeElement).toBe(link);
    expect(container.querySelector("img")).toBe(image);
    expectPreviewFacts();
    expect(screen.getByRole("group", { name: "Ecosystem safety overview" }).textContent).not.toMatch(/[0-9]/);

    image.closest("a")!.focus();
    mockCards([makeV9Card({ id: "asset-a", grade: "C", score: 55 })], { updatedAt: PREVIEW_PUBLISHED_AT_SEC });
    rerender(page());
    expect(screen.getByRole("link", { name: "Find a coin" }).getAttribute("href")).toBe(previewJump);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Open the Safety Score Map" }));
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/safety-scores/map.png");
    expect(screen.queryByText("Grades as of 2026-10-27")).toBeNull();
    expect(getMatrixRows()).toHaveLength(1);
  });

  it("keeps focus on the preview coin link when a paused ratings request resumes", async () => {
    holdPreviewClock();
    const preview = makePreview();
    mocks.useReportCardsV9.mockReturnValue(query(undefined, { isPending: true, fetchStatus: "paused" }));
    const { rerender } = await renderClient(preview);
    const link = screen.getByText("Asset A").closest("a")!;
    link.focus();
    mocks.useReportCardsV9.mockReturnValue(query(undefined, { isPending: true, isLoading: true, fetchStatus: "fetching" }));
    rerender(<ReportCardsV9Client initialPreview={preview} />);
    expect(document.activeElement).toBe(link);
  });

  it.each([new SiteSessionRequiredError("/ratings", 401, null), new ApiFetchError("/ratings", 401, null), new Error("Ratings unavailable")])(
    "retains the preview on %s", async (error) => {
      mocks.freshnessNotices.mockClear();
      holdPreviewClock();
      mocks.useReportCardsV9.mockReturnValue(query(undefined, { error }));
      await renderPreview();
      expectPreviewFacts();
      expect(screen.queryByRole("alert")).toBeNull();
      if (error instanceof SiteSessionRequiredError) expect(mocks.freshnessNotices).not.toHaveBeenCalled();
      else expect(mocks.freshnessNotices).toHaveBeenCalledWith(expect.objectContaining({ error, onRetry: expect.any(Function) }));
    },
  );

  it.each([
    ["empty publication", [], PREVIEW_PUBLISHED_AT_SEC, {}, true],
    ["admitted live downgrade", [makeV9Card({ id: "asset-a", grade: "F", score: 30 })], PREVIEW_PUBLISHED_AT_SEC + 600, {}, false],
    ["refetch failure with accepted live data", [makeV9Card({ id: "asset-a", grade: "C", score: 55 })], PREVIEW_PUBLISHED_AT_SEC + 600, { error: new Error("Refetch failed") }, false],
  ] as const)("supersedes the build preview on %s", async (_label, cards, updatedAt, queryExtra, expectEmpty) => {
    mockCards([...cards], { updatedAt }, queryExtra);
    await renderPreview();
    expect(screen.queryByText("Grades as of 2026-10-27")).toBeNull();
    if (expectEmpty) expect(screen.getByText(/No coins match this filter/)).toBeTruthy();
    else expect(getMatrixRows()).toHaveLength(1);
  });

  it("keeps the grade qualifiers when live data replaces the preview", async () => {
    await renderWithCards([{ ...usdtCard(), provisional: true, gradeHold: { rawGrade: "B+", heldFromGenerationId: "gen-prev" } }]);
    expect(getMatrixRows()[0]!.textContent).toMatch(/Provisional.*Grade held/);
  });

  it("keeps the dated preview when the live publication is older, and lets a changed methodology win", async () => {
    holdPreviewClock();
    const older = mockCards([makeV9Card({ id: "asset-a", grade: "C", score: 55 })], { updatedAt: PREVIEW_PUBLISHED_AT_SEC - 600 });
    const { unmount } = await renderPreview();
    expectPreviewFacts();
    unmount();

    mocks.useReportCardsV9.mockReturnValue(query({
      ...older,
      safetyScoreIdentity: { ...older.safetyScoreIdentity, methodologyVersion: "9.1" },
      methodology: { ...older.methodology, version: "9.1" },
    }));
    await renderPreview();
    expect(screen.queryByText(/Grades as of 2026-10-27/)).toBeNull();
    expect(getMatrixRows()).toHaveLength(1);
  });

  it.each([
    ["loading", 1000], ["paused", 1000], ["failed", 1000], ["failed", 2_147_484_647],
  ] as const)("expires a mounted preview while ratings remain %s (%i ms before expiry)", async (state, delay) => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const preview = makePreview();
    vi.setSystemTime(new Date(preview.expiresAtSec * 1000 - delay));
    mocks.useReportCardsV9.mockReturnValue(query(undefined, {
      isLoading: state === "loading", isPending: state !== "failed", error: state === "failed" ? new Error("Ratings unavailable") : null,
    }));
    noSupply();
    await renderClient(preview);
    act(() => vi.advanceTimersByTime(0));
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), Math.min(delay, 2_147_483_647));
    act(() => vi.advanceTimersByTime(delay - 1));
    expectPreviewFacts();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText(/Grades as of 2026-10-27/)).toBeNull();
    if (state !== "loading") expect(screen.getByRole("alert").textContent).toContain("Legacy ratings are not used as a fallback");
    vi.useRealTimers();
  });

  it("drops an expired preview after hydration and falls back to the neutral unavailable state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-31T00:00:00Z"));
    mocks.useReportCardsV9.mockReturnValue(query(undefined));
    noSupply();
    await renderPreview();
    act(() => { vi.advanceTimersByTime(0); });
    expect(screen.queryByText(/Grades as of 2026-10-27/)).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Legacy ratings are not used as a fallback");
    vi.useRealTimers();
  });

  it("gates the Compact/Spacious density toggle to desktop table view (>= 1024px)", async () => {
    installMatchMediaMock(false);
    const { unmount } = await renderClient();
    for (const [role, name] of [["radiogroup", "Table density"], ["radio", "Compact rows"], ["radio", "Spacious rows"]] as const) {
      expect(screen.getAllByRole(role, { name }).length).toBeGreaterThan(0);
    }
    fireEvent.click(screen.getAllByRole("radio", { name: "Spacious rows" })[0]);
    expect(window.location.search).toContain("density=spacious");
    unmount();

    installMatchMediaMock(true);
    await renderClient();
    for (const [role, name] of [["radiogroup", "Table density"], ["radio", "Compact rows"], ["radio", "Spacious rows"]] as const) {
      expect(screen.queryByRole(role, { name })).toBeNull();
    }
    mocks.useReportCardsV9.mockReturnValue(query(undefined, { error: new Error("Ratings unavailable") }));
    mocks.freshnessNotices.mockClear();
    holdPreviewClock();
    await renderPreview();
    expect(mocks.freshnessNotices).toHaveBeenCalledWith(expect.objectContaining({ hasData: false }));
    vi.useRealTimers();
  });

  it("filters untracked compare URL IDs before applying the compare slot cap", async () => {
    window.history.replaceState(null, "", "/safety-scores/?compare=fake1,fake2,fake3,fake4,fake5,usdc-circle,usdt-tether");
    await renderWithCards([usdcCard(), usdtCard()]);
    expect(screen.getByRole("link", { name: /Compare 2 coins/i }).getAttribute("href")).toContain("usdc-circle");
  });
});
