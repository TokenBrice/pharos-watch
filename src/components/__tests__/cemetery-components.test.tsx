// @vitest-environment jsdom
import { useEffect } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAUSE_META, CAUSE_ORDER, type CauseOfDeath } from "@shared/lib/cause-of-death";
import { CEMETERY_ENTRIES, type CemeteryEntry } from "@shared/lib/cemetery-merged";
import atlasManifest from "@/lib/cemetery-logo-atlas.generated.json";
import { toPlotLogoAtlas } from "@/lib/cemetery-plot-map-input";
import { buildCemeteryRegisterRows, buildRegisterFilterOptions, type CemeteryRegisterRow } from "@/lib/cemetery-register";
import { buildCemeteryStats, type CemeteryStats, type CemeteryStatsInput } from "@/lib/cemetery-stats";
import { CemeteryCauses } from "../cemetery/cemetery-causes";
import { CemeteryContext } from "../cemetery/cemetery-context";
import { CemeteryHero } from "../cemetery/cemetery-hero";
import { CemeteryKeyFacts } from "../cemetery/cemetery-key-facts";
import { CemeteryRegister } from "../cemetery/cemetery-register";
import { REGISTER_FOLD_COUNT } from "../cemetery/cemetery-register-model";
import { CemeterySelectionProvider, useCemeterySelection, type CemeterySelectionContextValue } from "../cemetery/cemetery-selection-context";
import { getPortraitAspectRatio } from "../cemetery/plot-map-portrait-aspect";

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());
vi.mock("@/lib/fonts/digest", () => ({ digestDisplay: { className: "digest-font" } }));

const norm = (s: string | null | undefined) => (s ?? "").replace(/\u00a0/g, " ");
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const visit = (path: string) => window.history.replaceState(null, "", path);
const deathRecords = (rows: [string, string, string, CauseOfDeath, string, number | null | undefined][]): CemeteryStatsInput[] =>
  rows.map(([id, name, symbol, causeOfDeath, deathDate, peakMcap]) => ({ id, name, symbol, causeOfDeath, deathDate, peakMcap, pegCurrency: "USD" }));

describe("CemeteryCauses", () => {
  const ENTRIES = deathRecords([
    ["abn-1", "Abandoned One", "ABN1", "abandoned", "2026-08-27", 60e6], ["abn-2", "Abandoned Two", "ABN2", "abandoned", "2025-06", null],
    ["cpf-1", "Counterparty One", "CPF1", "counterparty-failure", "2024-01-15", 60e6], ["alg-1", "Algorithmic One", "ALG1", "algorithmic-failure", "2022-05-09", 1.08e9],
    ["reg-1", "Regulatory One", "REG1", "regulatory", "2023-02-13", null],
  ]);
  const renderCauses = () => render(<CemeteryCauses stats={buildCemeteryStats(ENTRIES)} />);
  const col = (c: HTMLElement, cause: string) => c.querySelector<HTMLElement>(`#cause-${cause}`)!;

  it("prints every definition, count, share and peak sub-line including unrecorded peaks", () => {
    const { container } = renderCauses();
    for (const cause of CAUSE_ORDER) expect(within(col(container, cause)).getAllByText(CAUSE_META[cause].definition).length).toBeGreaterThan(0);
    const abandoned = norm(col(container, "abandoned").textContent), regulatory = norm(col(container, "regulatory").textContent);
    expect(abandoned).toContain("40% of deaths · 5% of recorded peak");
    expect(abandoned).toContain("Median peak $60.0M · largest ABN1 $60.0M · 1 not recorded");
    expect(regulatory).toContain("20% of deaths · peak not recorded");
    expect(regulatory).toContain("No recorded peak · 1 not recorded");
  });

  it("draws both strip rows in the same cause order and names every segment in the aria-label", () => {
    renderCauses();
    const [deaths, peak] = screen.getAllByRole("img");
    const causes = (bar: HTMLElement) => Array.from(bar.querySelectorAll("[data-cause]"), (s) => s.getAttribute("data-cause"));
    expect([causes(deaths), causes(peak)]).toEqual([["abandoned", "counterparty-failure", "algorithmic-failure", "regulatory"], ["abandoned", "counterparty-failure", "algorithmic-failure"]]);
    const deathsLabel = deaths.getAttribute("aria-label") ?? "", peakLabel = peak.getAttribute("aria-label") ?? "";
    for (const c of CAUSE_ORDER) expect(deathsLabel).toContain(CAUSE_META[c].label);
    for (const t of ["Abandoned 2 (40%)", "Liquidity Drain 0 (0%)"]) expect(deathsLabel).toContain(t);
    for (const t of ["$1.2B across 3 of 5 records", "Algorithmic Failure $1.1B (90%)", "Liquidity Drain no records", "Regulatory not recorded"]) expect(peakLabel).toContain(t);
    const body = document.body.textContent ?? "";
    expect(body).toContain("few large coins");
    expect(body).not.toMatch(/few large failures|destroyed|wiped/i);
  });
});

describe("CemeteryContext", () => {
  const entry = (id: string, causeOfDeath: CauseOfDeath, deathDate: string, ov: Partial<CemeteryEntry> = {}): CemeteryEntry => ({
    id, name: `Coin ${id}`, symbol: id.toUpperCase(), pegCurrency: "USD", causeOfDeath, deathDate, peakMcap: 10_000_000, obituary: "Obituary.", sourceUrl: "https://example.com/", sourceLabel: "Example", ...ov,
  });
  const FIXTURE: CemeteryEntry[] = [
    entry("a", "algorithmic-failure", "2018-03", { mechanismArchetype: "algorithmic" }), entry("b", "abandoned", "2021-06", { peakMcap: undefined, mechanismArchetype: "cdp" }),
    entry("c", "abandoned", "2021-09-14", { mechanismArchetype: "cdp" }), entry("d", "counterparty-failure", "2022-02", { archivedDataAvailable: true }),
    entry("e", "abandoned", "2022-05-02", { archivedDataAvailable: true, peakMcap: undefined }), entry("f", "regulatory", "2022-07", { mechanismArchetype: "fiat-cash" }),
  ];

  it("templates route, precision, peak and catalog figures from the stats", () => {
    const body = renderToStaticMarkup(<CemeteryContext stats={buildCemeteryStats(FIXTURE)} caseStudies={[]} />).replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
    for (const frag of ["Tracked, then frozen (2)", "Curated (4)", "precise to the day for 2 records and to the month for 4", "2 of 6 not recorded, never counted as zero", "nothing is recorded for 2019–2020", "2 of the 3 records in 2022 so far are coins Pharos tracked live"]) {
      expect(body).toContain(frag);
    }
  });
});

describe("CemeteryHero", () => {
  const rows = buildCemeteryRegisterRows(CEMETERY_ENTRIES), stats = buildCemeteryStats(CEMETERY_ENTRIES), asOf = stats.asOf.date, atlas = toPlotLogoAtlas(atlasManifest);
  beforeEach(() => vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }))));
  const renderHero = () => {
    const view = render(<CemeterySelectionProvider knownIds={rows.map((r) => r.id)}><CemeteryHero rows={rows} stats={stats} asOf={asOf} atlas={atlas} portraitAspectRatio={getPortraitAspectRatio(rows, asOf)} /></CemeterySelectionProvider>);
    return { ...view, plan: screen.getByRole("group", { name: "Stablecoin Cemetery plot map" }) };
  };

  it("gives every grave one focusable, uniquely identified element with its full reading", () => {
    const { plan } = renderHero(), ids = within(plan).getAllByRole("button").map((g) => g.id);
    expect([ids.length, new Set(ids).size, new Set(ids)]).toEqual([CEMETERY_ENTRIES.length, CEMETERY_ENTRIES.length, new Set(CEMETERY_ENTRIES.map((e) => `grave-${e.id}`))]);
    const ust = within(plan).getByRole("button", { name: "TerraUSD (UST), algorithmic failure, died May 2022, peak $18.8B" });
    expect([ust.id, ust.getAttribute("aria-pressed"), ust.getAttribute("href")]).toEqual(["grave-ust-terrausd-2022-05", "false", "#ust-terrausd-2022-05"]);
  });

  it("keeps the desktop plan within its 3,500-node budget", () => {
    expect(renderHero().plan.querySelectorAll("*").length).toBeLessThanOrEqual(3500);
  });

  it("exposes the interactive whisper and Find a coin jump link in the hero", () => {
    renderHero();
    expect(screen.getByText("Click any stone for its obituary · click a cause sign to zoom")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Find a coin/ }).getAttribute("href")).toBe("#register");
  });

  it("pans by era and re-centers the pinned or focused grave when section zoom closes", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.stubGlobal("scrollBy", vi.fn());
    HTMLElement.prototype.scrollIntoView ??= vi.fn();
    const frame = renderHero().container.querySelector("[data-plot-frame]")!, bar = () => screen.queryByRole("group", { name: "Pan headland by year" });
    const roundTrip = (leave: () => unknown = () => press("Whole cemetery")) => {
      press(/^Algorithmic Failure: \d+ graves/);
      expect([frame.scrollLeft, bar()]).toEqual([0, null]);
      leave();
      return frame.scrollLeft;
    };
    fireEvent.click(within(bar()!).getByRole("button", { name: "2022" }));
    const era = frame.scrollLeft;
    expect([era > 0, roundTrip()]).toEqual([true, 0]);
    const ust = document.getElementById("grave-ust-terrausd-2022-05")!;
    const focused = roundTrip(() => { ust.focus(); fireEvent.keyDown(ust, { key: "Escape" }); });
    fireEvent.click(ust);
    expect([focused > 0, frame.scrollLeft, roundTrip()]).toEqual([true, focused, focused]);
  });
});

describe("CemeteryKeyFacts", () => {
  const DATASET_META = { schemaVersion: "1.1", sourceChecksumShort: "55a1b478" };
  const RECORDED_DEATHS = deathRecords([["a", "Coin A", "AAA", "abandoned", "2026-08-27", 1e6], ["b", "Coin B", "BBB", "regulatory", "2024-03", 2e6]]);
  const makeStats = (ov: Partial<CemeteryStats> = {}, keyFacts: Partial<CemeteryStats["keyFacts"]> = {}): CemeteryStats => ({
    ...buildCemeteryStats(RECORDED_DEATHS),
    asOf: { date: "2026-08-27", year: 2026, month: 8, day: 27, precision: "day", label: "Aug 27, 2026", monthLabel: "Aug 2026" },
    updatedAt: "2026-09-23",
    keyFacts: {
      trailing12: { startMonth: "2025-09", endMonth: "2026-08", months: 12, total: 39, tracked: 20, curated: 19 },
      prior12: { startMonth: "2024-09", endMonth: "2025-08", months: 12, total: 20, tracked: 2, curated: 18 },
      curatedTrend: { trailing: 19, prior: 18, direction: "flat" },
      topTwo: { ids: ["busd", "ust"], symbols: ["BUSD", "UST"], names: ["Binance USD", "TerraUSD"], peaks: [23.5e9, 18.7e9], sum: 42.2e9, share: 0.711, recordedTotal: 59.4e9, knownCount: 103, total: 113 },
      medianPeak: { value: 48.8e6, knownCount: 103 }, atLeastOneBillionCount: 5, trackedCount: 24, ...keyFacts,
    },
    ...ov,
  });
  const renderFacts = (stats = makeStats()) => render(<CemeteryKeyFacts stats={stats} datasetMeta={DATASET_META} />);
  const cellFor = (label: string) => screen.getByText(label).parentElement!;

  it("renders the four figures and sub-lines from the stats", () => {
    const { container } = renderFacts();
    expect(screen.getByRole("heading", { level: 2, name: "Key facts" })).toBeTruthy();
    expect(Array.from(container.querySelectorAll("dt"), (dt) => dt.textContent)).toEqual(["12 months to Aug 2026", "Held by two coins", "Median peak", "Tracked before death"]);
    for (const [label, headline, detail] of [
      ["12 months to Aug 2026", "39", "20 of these were coins Pharos tracked live (2 in the prior 12 months). Curated records: 19 vs 18."],
      ["Held by two coins", "71.1%", "BUSD and UST: $42.2B of $59.4B combined peak (103 of 113 recorded)."],
      ["Median peak", "$48.8M", "Half of the 103 records with a recorded peak peaked below this. 5 peaked at $1B or more."],
    ]) { const w = within(cellFor(label)); expect(w.getByText(headline)).toBeTruthy(); expect(w.getByText(detail)).toBeTruthy(); }
    const tracked = within(cellFor("Tracked before death"));
    expect(tracked.getByText("24")).toBeTruthy();
    expect(tracked.getByRole("link", { name: "Show the 24 tracked-archive records in the register" }).getAttribute("href")).toBe("/cemetery/?record=tracked#register");
  });

  it("names the recorded-peak cohort behind the median, not the whole death population", () => {
    renderFacts(buildCemeteryStats([...RECORDED_DEATHS, { id: "c", name: "Coin C", symbol: "CCC", causeOfDeath: "abandoned", deathDate: "2025-01", peakMcap: undefined, pegCurrency: "USD" }]));
    expect(screen.getByText("Half of the 2 records with a recorded peak peaked below this. 0 peaked at $1B or more.")).toBeTruthy();
    expect(screen.queryByText(/Half of the recorded deaths/)).toBeNull();
  });

  it("hides the top-two cell when fewer than two peaks are recorded", () => {
    const { container } = renderFacts(makeStats({}, { topTwo: null }));
    expect([screen.queryByText("Held by two coins"), container.querySelectorAll("dt").length]).toEqual([null, 3]);
  });

  it("prints a missing median as not recorded, never as zero", () => {
    renderFacts(makeStats({}, { medianPeak: { value: null, knownCount: 0 } }));
    const median = cellFor("Median peak");
    expect(median.textContent).toContain("not recorded");
    expect(median.textContent).not.toContain("$0");
  });

  it.each([["2026-09-23", "Latest record added Sep 23, 2026 · "], [null, ""]])("prints the freshness rail without a coverage claim (updatedAt=%s)", (updatedAt, added) => {
    const { container } = renderFacts(makeStats({ updatedAt }));
    expect(norm(container.querySelector("#key-facts p")?.textContent)).toBe(`${added}Latest recorded death Aug 27, 2026 · Dataset schema 1.1 · source checksum 55a1b478`);
    expect(container.textContent).not.toMatch(/through/i);
  });
});

describe("CemeteryRegister", () => {
  const FIXTURE_COUNT = 30;
  const fixture = (i: number): CemeteryEntry => ({
    id: `coin-${i}`, name: `Coin ${i}`, symbol: `C${i}`, pegCurrency: "USD", causeOfDeath: "abandoned",
    deathDate: `${2025 - Math.floor(i / 12)}-${String(12 - (i % 12)).padStart(2, "0")}`,
    peakMcap: (i + 1) * 1_000_000, epitaph: `Epitaph ${i}`, obituary: `Obituary text ${i}.`, sourceUrl: `https://example.com/${i}`, sourceLabel: `Source ${i}`,
  });
  const OVERRIDES: Record<number, Partial<CemeteryEntry>> = {
    0: { symbol: "USDX", name: "Stables Labs USDX" }, 1: { symbol: "USDX", name: "Kava USDX" },
    2: { causeOfDeath: "regulatory", pegCurrency: "EUR", archivedDataAvailable: true },
    3: { epitaph: "The magic ran out", obituary: "A needle hidden only in the obituary." },
    5: { peakMcap: undefined }, 28: { causeOfDeath: "algorithmic-failure", peakMcap: undefined },
  };
  const ENTRIES: CemeteryEntry[] = Array.from({ length: FIXTURE_COUNT }, (_, i) => ({ ...fixture(i), ...OVERRIDES[i] }));
  const ROWS = buildCemeteryRegisterRows(ENTRIES);
  let selection: CemeterySelectionContextValue | null = null;
  function Probe() { const v = useCemeterySelection(); useEffect(() => { selection = v; }); return null; }
  function Harness({ entries = ENTRIES, rows = ROWS }: { entries?: CemeteryEntry[]; rows?: CemeteryRegisterRow[] }) {
    return <CemeterySelectionProvider knownIds={rows.map((r) => r.id)}><CemeteryRegister rows={rows} filterOptions={buildRegisterFilterOptions(buildCemeteryStats(entries), rows)} /><Probe /></CemeterySelectionProvider>;
  }
  const mainRowIds = (root: ParentNode = document) => [...root.querySelectorAll<HTMLTableRowElement>("#register tbody tr[id]:not([data-detail])")].map((r) => r.id);
  const mainRow = (id: string) => document.getElementById(id)!;
  const sortOf = (label: string) => screen.getByRole("button", { name: `Sort by ${label}` }).closest("th")!.getAttribute("aria-sort");
  const autopsyOf = (id: string) => document.getElementById(`autopsy-${id}`) as HTMLTableRowElement;
  const statusText = () => document.querySelector("#register p[role='status']")?.textContent ?? "";

  beforeEach(() => { vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; }); Element.prototype.scrollIntoView = vi.fn(); });
  afterEach(() => { selection = null; visit("/"); vi.unstubAllGlobals(); vi.clearAllMocks(); });

  describe("server render", () => {
    const realRows = buildCemeteryRegisterRows(CEMETERY_ENTRIES);
    const staticHost = () => {
      const host = document.createElement("div");
      host.innerHTML = renderToString(<Harness entries={CEMETERY_ENTRIES} rows={realRows} />);
      return host;
    };

    it("renders every record, the first 25 in full and the rest as compact folded rows that work without JS", () => {
      const host = staticHost();
      const main = [...host.querySelectorAll<HTMLTableRowElement>("tr[id]:not([data-detail])")];
      expect(main.map((r) => r.id)).toEqual(realRows.map((r) => r.id));
      const [full, folded] = [main.slice(0, REGISTER_FOLD_COUNT), main.slice(REGISTER_FOLD_COUNT)];
      expect(full.some((r) => r.hasAttribute("data-folded"))).toBe(false);
      for (const row of full) {
        const detail = row.nextElementSibling as HTMLTableRowElement;
        expect([detail.id, detail.hasAttribute("data-detail") && detail.hidden]).toEqual([`autopsy-${row.id}`, true]);
      }
      expect([host.querySelectorAll("tr[data-detail]").length, folded.every((r) => r.hasAttribute("data-folded")), host.querySelectorAll("tr[data-folded]").length])
        .toEqual([REGISTER_FOLD_COUNT, true, CEMETERY_ENTRIES.length - REGISTER_FOLD_COUNT]);
      realRows.slice(REGISTER_FOLD_COUNT).forEach((rec, i) => {
        const row = folded[i];
        expect([row.querySelectorAll("td").length, row.querySelector(`a[href="${rec.sourceUrl}"]`) !== null]).toEqual([1, true]);
        expect(row.textContent).toContain(rec.name);
        expect(row.textContent).toContain(rec.obituary);
      });
      expect([host.querySelector("#register")?.hasAttribute("data-enhanced"), host.innerHTML.includes("↗")]).toEqual([false, false]);
    });

    it("links tracked archive names to their profile in the static HTML, full and folded rows alike", () => {
      const host = staticHost();
      expect(realRows.filter((r) => r.tracked).length).toBeGreaterThan(0);
      for (const row of realRows) {
        const link = host.querySelector(`tr[id="${row.id}"] a[href^="/stablecoin/${row.id}"]`);
        expect(link !== null, row.id).toBe(row.tracked);
        if (link) expect(link.textContent).toBe(row.name);
      }
    });

    it("hydrates the static HTML without a mismatch, then applies the URL filters", async () => {
      visit("/cemetery/?cause=regulatory");
      const element = <Harness />, container = document.createElement("div");
      container.innerHTML = renderToString(element);
      expect(mainRowIds(container)).toHaveLength(FIXTURE_COUNT);
      const errors: unknown[] = [];
      const root = hydrateRoot(container, element, { onRecoverableError: (e) => errors.push(e) });
      try {
        await waitFor(() => expect(mainRowIds(container)).toEqual(["coin-2"]));
        expect([errors, container.querySelector("#register")?.hasAttribute("data-enhanced")]).toEqual([[], true]);
      } finally { await act(() => root.unmount()); }
    });
  });

  it("reveals a folded record: clears the filters that exclude it, unfolds, expands and focuses", () => {
    visit("/cemetery/?cause=regulatory&foo=bar");
    render(<Harness />);
    expect(mainRowIds()).toEqual(["coin-2"]);
    act(() => selection!.revealRecord("coin-28", "hash"));
    expect([
      window.location.search, window.location.hash, mainRowIds().length, mainRow("coin-28").hasAttribute("data-folded"),
      autopsyOf("coin-28").hidden,
      document.activeElement?.getAttribute("aria-label"), statusText(),
    ]).toEqual(["?foo=bar", "#coin-28", FIXTURE_COUNT, false, false, "Close autopsy for Coin 28 (C28)", "Filters cleared to show C28."]);
    expect(mainRow("coin-28").scrollIntoView).toHaveBeenCalled();
  });

  it("exposes the sort on the headers and keeps unrecorded peaks last in both directions", () => {
    render(<Harness />);
    expect([sortOf("Died"), sortOf("Peak market cap")]).toEqual(["descending", "none"]);
    press("Sort by Peak market cap");
    expect([sortOf("Peak market cap"), sortOf("Died"), new URLSearchParams(window.location.search).get("sort"), mainRowIds()[0], mainRowIds().slice(-2)])
      .toEqual(["descending", "none", "peak", "coin-29", ["coin-5", "coin-28"]]);
    press("Sort by Peak market cap");
    expect([sortOf("Peak market cap"), mainRowIds()[0], mainRowIds().slice(-2)]).toEqual(["ascending", "coin-0", ["coin-5", "coin-28"]]);
  });

  it("counts filtered matches against the register total without claiming the total matched", () => {
    visit("/cemetery/?cause=regulatory");
    render(<Harness />);
    expect([screen.getByText("Showing 1 matching of 30 records"), screen.queryByText("Showing 1 of 30 matching")]).toEqual([expect.anything(), null]);
  });

  it.each([false, true])("debounces counts without overwriting a later reveal (reveal=%s)", (reveal) => {
    vi.useFakeTimers();
    try {
      visit("/cemetery/?q=USDX");
      render(<Harness />);
      const tick = (ms: number) => act(() => vi.advanceTimersByTime(ms));
      tick(300);
      expect(statusText()).toBe("");
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "C2" } });
      const opened = "Opened autopsy for Coin 2 (C2).";
      if (reveal) act(() => selection!.revealRecord("coin-2", "chart"));
      tick(299); expect(statusText()).toBe(reveal ? opened : "");
      tick(1); expect(statusText()).toBe(reveal ? opened : "Showing 11 matching of 30 records.");
      tick(1200); expect(statusText()).toBe(reveal ? opened : "Showing 11 matching of 30 records.");
    } finally { vi.useRealTimers(); }
  });

  it("prints the shared peg label instead of the raw peg enum", () => {
    const entries: CemeteryEntry[] = [{ ...fixture(0), id: "peg-var", pegCurrency: "VAR" }, { ...fixture(1), id: "peg-other", pegCurrency: "OTHER" }, { ...fixture(2), id: "peg-usd", pegCurrency: "USD" }];
    render(<Harness entries={entries} rows={buildCemeteryRegisterRows(entries)} />);
    const varRow = mainRow("peg-var");
    expect([within(varRow).getByText("Variable"), within(varRow).queryByText("VAR"), within(mainRow("peg-other")).getByText("Other"), within(mainRow("peg-usd")).getByText("US Dollar")])
      .toEqual([expect.anything(), null, expect.anything(), expect.anything()]);
    press("Open autopsy for Coin 0 (C0)");
    const autopsy = autopsyOf("peg-var");
    expect([within(autopsy).getByText("Variable"), within(autopsy).queryByText("VAR")]).toEqual([expect.anything(), null]);
  });

  it("prints the derived facts in an expanded autopsy", () => {
    render(<Harness />);
    press("Open autopsy for Coin 2 (C2)");
    const autopsy = within(autopsyOf("coin-2"));
    for (const t of ["Regulatory", "Oct 2025", "(month precision)", "$3.0M", "Tracked archive: frozen detail page"]) expect(autopsy.getByText(t)).toBeTruthy();
    expect(autopsy.getByRole("link", { name: /Archived data/ }).getAttribute("href")).toBe("/stablecoin/coin-2/");
  });

  it("activates rows only for plain primary clicks, ignoring selections elsewhere on the page", () => {
    render(<Harness />);
    const row = mainRow("coin-2"), autopsy = autopsyOf("coin-2");
    for (const opts of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }]) {
      fireEvent.click(row, opts);
      expect(autopsy.hidden).toBe(true);
    }
    const sel = window.getSelection()!, range = document.createRange();
    range.selectNodeContents(screen.getByRole("heading", { name: "Every documented death" }));
    sel.addRange(range);
    try {
      fireEvent.click(row); expect(autopsy.hidden).toBe(false);
      sel.removeAllRanges();
      range.selectNodeContents(within(row).getByText("Coin 2"));
      sel.addRange(range);
      fireEvent.click(row); expect(autopsy.hidden).toBe(false);
    } finally { sel.removeAllRanges(); }
  });
});
