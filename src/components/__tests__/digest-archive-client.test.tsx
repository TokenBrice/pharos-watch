// @vitest-environment jsdom

import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DigestArchiveClient } from "@/components/digest/digest-archive-client";
import { DIGEST_BY_DATE, DIGEST_CORRECTIONS } from "@/lib/digest-registry";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { FRESHNESS_RATIOS } from "@shared/lib/status-thresholds";
import type { DailyDigestResponse, DigestContentEntry } from "@shared/types/digest";

const { useDigestArchiveMock, useDigestSnapshotMock, useUrlFiltersMock, bannerMode } = vi.hoisted(() => ({
  useDigestArchiveMock: vi.fn(),
  useDigestSnapshotMock: vi.fn((): { data?: unknown; isLoading: boolean } => ({ isLoading: false })),
  useUrlFiltersMock: vi.fn(),
  bannerMode: { real: false },
}));

vi.mock("@/hooks/api-hooks", () => ({
  useDigestArchive: useDigestArchiveMock,
  useDigestSnapshot: useDigestSnapshotMock,
}));

vi.mock("@/hooks/use-url-filters", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/use-url-filters")>(),
  useUrlFilters: useUrlFiltersMock,
}));

vi.mock("next/font/local", () => ({
  default: () => ({ className: "mock-local-font", variable: "--mock-local-font" }),
}));
vi.mock("@/components/stale-data-banner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/stale-data-banner")>();
  return {
    StaleDataBanner: (props: Parameters<typeof actual.StaleDataBanner>[0]) =>
      bannerMode.real ? <actual.StaleDataBanner {...props} /> : null,
  };
});
vi.mock("@/components/query-error-notice", () => ({
  QueryErrorNotice: ({ hasData }: { hasData?: boolean }) => (hasData ? null : <p>Query error notice</p>),
}));

vi.mock("@/lib/digest", () => ({
  digestMonthKey: (ts: number) => new Date(ts * 1000).toISOString().slice(0, 7),
  formatDigestMonthLabel: (key: string) => key,
  buildDigestTriggerRecord: () => ({
    total: 0, hit: 0, missed: 0, expired: 0, pending: 0, unavailable: 0, resolved: 0,
    hitRate: null, buckets: [], unclassifiedCount: 0,
  }),
  EDITORIAL_BODY_STYLE: {},
  EDITORIAL_META_STYLE: {},
  formatDigestTriggerRate: () => "—",
  parseDigestParagraph: (paragraph: string) => ({ headerText: null, bodyText: paragraph }),
  splitDigestParagraphs: (text: string | null) => text ? [text] : [],
  getDigestBodyParagraphs: ({ digest }: { digest: string }) => [digest],
}));

function digest(generatedAt: number, digestTitle: string) {
  return {
    generatedAt,
    digestType: "daily" as const,
    digestTitle,
    digestText: "Archive copy",
    digestExtended: null,
    editionNumber: null,
    psiScore: null,
    psiBand: null,
    totalMcapUsd: null,
    riskSignal: null,
  };
}

const leadEdition: DigestContentEntry = {
  date: "2026-08-31",
  generatedAt: Date.parse("2026-08-31T00:30:00Z") / 1000,
  digestType: "daily",
  title: "Build-time lead",
  text: "Captured edition text",
  extended: "",
  editionNumber: 42,
};

const liveRiskContent: Pick<DailyDigestResponse, "riskSignal" | "riskTape" | "nextTriggers"> = {
  riskSignal: { kind: "depeg", stablecoinId: "pmusd-raac", symbol: "PMUSD", bps: -5284, mcapUsd: null, severity: "critical" },
  riskTape: [{ id: "depegs", label: "Depegs", value: "1 active", tone: "critical" }],
  nextTriggers: [{ id: "pmusd", label: "PMUSD recovery", metric: "depeg-bps", comparator: "lte", thresholdLabel: "100 bps",
    rationale: "Watch the peg", detail: "PMUSD returns within 100 bps." }],
};

function mockArchive(overrides: Record<string, unknown> = {}, searchParams = new URLSearchParams()) {
  useDigestArchiveMock.mockReturnValue({
    data: undefined, isLoading: true, dataUpdatedAt: 0, error: null, refetch: vi.fn(), meta: null,
    ...overrides,
  });
  useUrlFiltersMock.mockReturnValue({
    searchParams, setParam: vi.fn(), replaceParams: vi.fn(),
  });
}

afterEach(() => {
  window.history.replaceState(null, "", "/");
  bannerMode.real = false;
  vi.useRealTimers();
});

describe("DigestArchiveClient build-time lead", () => {
  it.each([
    ["2026-08-25", "2026-08-30", "August 25, 2026 – August 30, 2026"],
    [undefined, undefined, "Published August 31, 2026"],
    ["2026-08-29", "2026-08-28", "Published August 31, 2026"],
    ["2026-08-25", "2026-09-01", "Published August 31, 2026"],
  ])("uses only ordered observed weekly bounds (%s to %s)", (weekStart, weekEnd, expected) => {
    mockArchive({
      data: { digests: [{
        ...digest(leadEdition.generatedAt, "Recap"), digestType: "weekly",
        digestExtended: "Actual editions were read.", weekStart, weekEnd,
      }] },
      isLoading: false,
    });
    render(<DigestArchiveClient />);
    expect(screen.getByText(expected)).toBeTruthy();
  });

  it("opens the exact corrected edition with coin links on load and restores it with history", () => {
    const date = "2026-03-01";
    const corrected = DIGEST_BY_DATE.get(date)!;
    const correction = DIGEST_CORRECTIONS.get(date)!;
    const entry = { ...digest(corrected.generatedAt, corrected.title), digestText: corrected.text, digestExtended: corrected.extended };
    mockArchive({ data: { digests: [{ ...entry, digestType: "weekly", digestTitle: "Same-day recap" }, entry] }, isLoading: false });
    useDigestSnapshotMock.mockReturnValue({
      isLoading: false,
      data: { depegEvents: [{ stablecoinId: "kau-kinesis", symbol: "KAU" }] },
    });
    const open = (hash: string, event: string) => act(() => {
      window.history.replaceState(null, "", `/digest/${hash}`);
      window.dispatchEvent(new Event(event));
    });
    open(`#date=${date}`, "hashchange");
    render(<DigestArchiveClient corrections={{ [date]: correction }} />);
    const article = screen.getByRole("article", { name: corrected.title });
    expect(article.textContent).toContain("KAU printed two depegs within hours of each other");
    expect(article.textContent).not.toContain(corrected.text);
    expect(article.querySelector('a[href^="/stablecoin/kau-"]')).toBeTruthy();
    expect(screen.getByRole("complementary", { name: "Editorial correction" }).textContent).toContain(correction.text);
    expect(screen.getByText("The data behind this digest")).toBeTruthy();
    open("#date=2026-01-01", "hashchange");
    expect(screen.getByText("This edition is unavailable in the digest archive.")).toBeTruthy();
    open(`#date=${date}`, "popstate");
    expect(screen.getByRole("article", { name: corrected.title })).toBeTruthy();
  });

  it("renders the dated seed during loading and after a failed initial refresh", () => {
    mockArchive();
    const view = render(<DigestArchiveClient initialLead={leadEdition} />);
    expect(screen.getByRole("heading", { name: "Build-time lead" })).toBeTruthy();
    expect(screen.getByText("August 31, 2026")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Continue reading/ }).getAttribute("href")).toBe("/digest#date=2026-08-31");

    mockArchive({ isLoading: false, error: new Error("Offline") });
    view.rerender(<DigestArchiveClient initialLead={leadEdition} />);
    expect(screen.getByRole("heading", { name: "Build-time lead" })).toBeTruthy();
    expect(screen.getByText("Query error notice")).toBeTruthy();
    expect(screen.queryByText(/Critical depeg:/)).toBeNull();
  });

  it("enriches exact-match lead in place and replaces atomically on same-day rerun", () => {
    mockArchive();
    const view = render(<DigestArchiveClient initialLead={leadEdition} />);
    const paragraph = screen.getByText("Captured edition text");

    mockArchive({ data: { digests: [{ ...digest(leadEdition.generatedAt, "Live title"), ...liveRiskContent }] }, isLoading: false });
    view.rerender(<DigestArchiveClient initialLead={leadEdition} />);
    expect(screen.getByRole("heading", { name: "Build-time lead" })).toBeTruthy();
    expect(screen.getByText("Captured edition text")).toBe(paragraph);
    const pill = screen.getByText(/Critical depeg: PMUSD -5,284 bps/);
    expect(paragraph.compareDocumentPosition(pill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pill.closest("a")?.getAttribute("href")).toMatch(/^\/stablecoin\/pmusd-raac\/?$/);

    // Same-day rerun (newer generatedAt) replaces title & copy atomically.
    mockArchive({ data: { digests: [{ ...digest(leadEdition.generatedAt + 60, "Rerun title"), digestText: "Rerun copy", ...liveRiskContent }] }, isLoading: false });
    view.rerender(<DigestArchiveClient initialLead={leadEdition} />);
    expect(screen.getByRole("heading", { name: "Rerun title" })).toBeTruthy();
    expect(screen.getByText("Rerun copy")).toBeTruthy();
  });

  it("leaves every live edition in the archive when the seed is missing", () => {
    mockArchive({ data: { digests: [digest(leadEdition.generatedAt, "Live edition")] }, isLoading: false });
    render(<DigestArchiveClient />);
    expect(screen.getByRole("link", { name: /Live edition/ })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Continue reading/ })).toBeNull();
  });

  it("replaces an older seed with a newer live edition and orders archive above trigger record", () => {
    const olderLead = { ...leadEdition, date: "2026-08-30", generatedAt: leadEdition.generatedAt - 86400 };
    mockArchive({ data: { digests: [digest(olderLead.generatedAt, "Seed archive row")] }, isLoading: false });
    const view = render(<DigestArchiveClient initialLead={olderLead} />);
    const newerAt = leadEdition.generatedAt;
    mockArchive({ data: { digests: [
      { ...digest(newerAt, "Newer live edition"), ...liveRiskContent },
      { ...digest(olderLead.generatedAt, "Same-day weekly"), digestType: "weekly", digestExtended: "Weekly body." },
      digest(olderLead.generatedAt, "Seed archive row"),
    ] }, isLoading: false });
    view.rerender(<DigestArchiveClient initialLead={{ ...leadEdition, date: "2026-09-01", generatedAt: newerAt, title: "Newer seed" }} />);
    expect(screen.getByRole("heading", { name: "Newer live edition" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Continue reading/ }).getAttribute("href")).toBe("/digest#date=2026-08-31");
    expect(screen.getByRole("link", { name: /Seed archive row/ })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Newer live edition/ })).toBeNull();
    expect(screen.getByRole("link", { name: /Same-day weekly/ })).toBeTruthy();
    expect(screen.getByText(/Critical depeg: PMUSD -5,284 bps/)).toBeTruthy();
    const archiveSection = screen.getByRole("region", { name: "Digest archive list" });
    const triggerHeading = screen.getByText("Trigger record");
    expect(archiveSection.compareDocumentPosition(triggerHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("DigestArchiveClient archive filtering, UTC dates, risk badges & coverage", () => {
  it("renders UTC dates, defaults to newest non-lead month, and auto-selects All months for search/weekly", () => {
    const leadAt = Date.parse("2026-11-01T00:30:00Z") / 1000;
    const octAt = Date.parse("2026-10-31T00:30:00Z") / 1000;
    const sepWeekly = Date.parse("2026-09-28T08:00:00Z") / 1000;
    const digests = [
      digest(leadAt, "Lead edition"),
      digest(octAt, "October daily"),
      { ...digest(sepWeekly, "September recap"), digestType: "weekly" as const },
    ];
    mockArchive({ data: { digests }, isLoading: false });
    const view = render(<DigestArchiveClient initialLead={{ ...leadEdition, date: "2026-11-01", generatedAt: leadAt, title: "Lead edition" }} />);
    expect(screen.getByText("Showing 1 archive entry.")).toBeTruthy();
    const octLink = screen.getByRole("link", { name: /October daily/i });
    expect(octLink.getAttribute("href")).toBe("/digest#date=2026-10-31");
    expect(octLink.textContent).toContain("OCT 31");

    // Search auto-selects All months and includes the lead edition in explicit search results.
    mockArchive({ data: { digests }, isLoading: false }, new URLSearchParams("q=edition"));
    view.rerender(<DigestArchiveClient initialLead={{ ...leadEdition, date: "2026-11-01", generatedAt: leadAt, title: "Lead edition" }} />);
    expect((screen.getByLabelText("Filter by month") as HTMLSelectElement).value).toBe("all");
    expect(screen.getByRole("link", { name: /Lead edition/ })).toBeTruthy();

    // Weekly filter auto-selects All months across months.
    mockArchive({ data: { digests }, isLoading: false }, new URLSearchParams("view=weekly"));
    view.rerender(<DigestArchiveClient initialLead={{ ...leadEdition, date: "2026-11-01", generatedAt: leadAt, title: "Lead edition" }} />);
    expect((screen.getByLabelText("Filter by month") as HTMLSelectElement).value).toBe("all");
    expect(screen.getByRole("link", { name: /September recap/ })).toBeTruthy();
  });

  it("renders below-peg risk signals with a negative bps sign", () => {
    mockArchive({
      data: {
        digests: [
          digest(Date.parse("2026-08-31T00:30:00Z") / 1000, "Latest digest"),
          {
            ...digest(Date.parse("2026-08-30T00:30:00Z") / 1000, "Below-peg digest"),
            riskSignal: { kind: "depeg", symbol: "PMUSD", bps: -5284, mcapUsd: null, severity: "critical" },
          },
        ],
      },
      isLoading: false,
    });
    render(<DigestArchiveClient />);
    expect(screen.getAllByText("PMUSD -5284 bps").length).toBeGreaterThan(0);
    expect(screen.queryByText("PMUSD +5284 bps")).toBeNull();
  });

  it.each([
    [0, { complete: false, observedCount: 0, unavailableCount: 2 }, "Mcap unavailable", false],
    [100e9, { complete: false, observedCount: 1, unavailableCount: 1 }, "$100B*", true],
    [100e9, undefined, "$100B*", true],
    [0, { complete: true, observedCount: 2, unavailableCount: 0 }, "$0", false],
  ])("qualifies supply concisely with a single table-level coverage note", (totalMcapUsd, supplyCoverage, label, expectsNote) => {
    mockArchive({
      data: { digests: [
        digest(Date.parse("2026-08-31T00:30:00Z") / 1000, "Latest digest"),
        { ...digest(Date.parse("2026-08-30T00:30:00Z") / 1000, "Supply evidence"), totalMcapUsd, supplyCoverage },
      ] },
      isLoading: false,
    });
    render(<DigestArchiveClient />);
    const link = screen.getByRole("link", { name: /Supply evidence/i });
    expect(link.textContent).toContain(label);
    expect(link.textContent).not.toContain("Known mcap subtotal");
    if (supplyCoverage?.observedCount === 0) expect(link.textContent).not.toContain("$0");
    if (expectsNote) expect(screen.getByText(/Known mcap subtotal where full-universe/)).toBeTruthy();
    else expect(screen.queryByText(/Known mcap subtotal where full-universe/)).toBeNull();
  });
});

describe("DigestArchiveClient retention and health", () => {
  it("ages an empty generation through a failed refetch, crosses its public budget, then recovers", () => {
    bannerMode.real = true;
    vi.useFakeTimers();
    const t0 = Date.parse("2026-10-20T12:00:00Z");
    vi.setSystemTime(t0);
    const sourceAt = Math.floor(t0 / 1000) - 3600;
    const meta = { updatedAt: sourceAt, ageSeconds: 3600, status: "fresh" as const };
    mockArchive({ data: { digests: [] }, isLoading: false, dataUpdatedAt: t0, meta });
    const view = render(<DigestArchiveClient />);
    act(() => { vi.advanceTimersByTime(50); });
    expect(screen.getByText("No digests yet. Check back tomorrow.")).toBeTruthy();
    expect(screen.queryByText("Showing an older snapshot")).toBeNull();

    mockArchive({ data: { digests: [] }, isLoading: false, dataUpdatedAt: t0, error: new Error("Offline"), meta });
    view.rerender(<DigestArchiveClient />);
    expect(screen.getByText("No digests yet. Check back tomorrow.")).toBeTruthy();
    expect(screen.queryByText("Query error notice")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(FRESHNESS_RATIOS.DEGRADED * API_FRESHNESS_MAX_AGE_SEC.digestArchive * 1000);
    });
    expect(screen.getByText("Showing an older snapshot")).toBeTruthy();

    const recoveredAt = Date.now();
    mockArchive({
      data: { digests: [] }, isLoading: false, dataUpdatedAt: recoveredAt,
      meta: { updatedAt: Math.floor(recoveredAt / 1000), ageSeconds: 0, status: "fresh" as const },
    });
    view.rerender(<DigestArchiveClient />);
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByText("Showing an older snapshot")).toBeNull();
  });

  it("keeps retained edition links through a failed refetch and shows error only when nothing retained", () => {
    const digests = [
      digest(Date.parse("2026-08-31T00:30:00Z") / 1000, "Latest digest"),
      digest(Date.parse("2026-08-30T00:30:00Z") / 1000, "Archived digest"),
    ];
    mockArchive({ data: { digests }, isLoading: false, dataUpdatedAt: 1, error: new Error("Offline") });
    const view = render(<DigestArchiveClient initialLead={leadEdition} />);
    expect(screen.getByRole("link", { name: /Archived digest/i }).getAttribute("href")).toBe("/digest#date=2026-08-30");
    expect(screen.queryByText("Query error notice")).toBeNull();

    mockArchive({ data: undefined, isLoading: false, error: new Error("Offline") });
    view.rerender(<DigestArchiveClient />);
    expect(screen.getByText("Query error notice")).toBeTruthy();
  });
});
