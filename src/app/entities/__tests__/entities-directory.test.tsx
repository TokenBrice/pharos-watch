// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getEntityDirectoryPayload, type EntityDirectoryPayload } from "@/lib/entities/hub-model";
import { EntitiesDirectoryClient } from "../client";
import { installMatchMediaMock } from "@/test-utils/frontend";
import { makeStablecoin } from "@shared/test-utils/stablecoin";

const mocks = vi.hoisted(() => ({
  useStablecoins: vi.fn(),
  useReportCardsV9Table: vi.fn(),
  replaceParams: vi.fn(),
}));

let currentSearch = "";

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

vi.mock("next/image", () => ({
  default: ({ alt, src }: { alt: string; src: string }) => <img alt={alt} src={src} />,
}));

vi.mock("@/hooks/use-stablecoins", () => ({
  useStablecoins: mocks.useStablecoins,
}));

vi.mock("@/hooks/api-hooks", () => ({
  useReportCardsV9Table: mocks.useReportCardsV9Table,
}));

vi.mock("@/hooks/use-url-filters", () => ({
  useUrlFilters: () => ({
    searchParams: new URLSearchParams(currentSearch),
    isReady: true,
    replaceParams: mocks.replaceParams,
  }),
}));

const REAL_PAYLOAD = getEntityDirectoryPayload();

function makeMinimalPayloadForSort(): EntityDirectoryPayload {
  const mkEntry = (
    id: string,
    displayName: string,
    activeDirectCoinIds: string[],
    opts?: { corporateGroupId?: string; corporateGroupName?: string },
  ) => ({
    id,
    href: `/entities/${id}/`,
    displayName,
    legalName: `${displayName} LLC`,
    kind: "legal-entity" as const,
    jurisdiction: "US",
    jurisdictionName: "United States",
    regulatoryPerimeter: "us-federal-bank-or-trust" as const,
    roles: ["custodian" as const],
    corporateGroupId: opts?.corporateGroupId ?? null,
    corporateGroupName: opts?.corporateGroupName ?? null,
    activeDirectCoinIds,
    activeDirectCoinCount: activeDirectCoinIds.length,
    totalDirectCoinCount: activeDirectCoinIds.length,
    activeDirectCustodianCoinCount: activeDirectCoinIds.length,
    activeDirectCustodianExplicitShareCount: 0,
    activeBorrowMarketCoinCount: 0,
    indirectCoinCount: 0,
    sharedOracleFeedCount: 0,
    micaAuthorizedCoinCount: 0,
    geniusSignalCoinCount: 0,
    searchTerms: `${displayName.toLowerCase()} ${activeDirectCoinIds.join(" ")}`,
  });

  return {
    entries: [
      mkEntry("alpha-custody", "Alpha Custody", ["coin-a", "coin-b"]),
      mkEntry("beta-custody", "Beta Custody", ["coin-c"]),
      mkEntry("gamma-custody", "Gamma Custody", ["coin-missing"]),
    ],
    coinMetaById: {
      "coin-a": ["ALP", "Alpha Dollar"],
      "coin-b": ["BET", "Beta Dollar"],
      "coin-c": ["GAM", "Gamma Dollar"],
      "coin-missing": ["MIS", "Missing Supply Coin"],
    },
    corporateGroups: [],
    jurisdictions: [{ code: "US", name: "United States" }],
    latestReviewedAt: "2026-12-25",
    bulkhead: REAL_PAYLOAD.bulkhead,
  };
}

beforeEach(() => {
  currentSearch = "";
  for (const mock of Object.values(mocks)) mock.mockReset();
  installMatchMediaMock();
  mocks.replaceParams.mockImplementation((update: (params: URLSearchParams) => void) => {
    const params = new URLSearchParams(currentSearch);
    update(params);
    currentSearch = params.toString();
  });
  mocks.useStablecoins.mockReturnValue({ data: { peggedAssets: [] }, isLoading: false });
  mocks.useReportCardsV9Table.mockReturnValue({ data: undefined, isLoading: false });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("EntitiesDirectoryClient", () => {
  it("defaults to Counterparties tab, hides zero-exposure entries behind opt-in, and renders Bulkhead Plan verified counts", () => {
    render(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);

    // Bulkhead Plan hero verified census counts (51 of 62).
    const hero = screen.getByRole("group", { name: "Verified direct custody bulkhead plan" });
    expect(within(hero).getByText("51 of 62")).toBeTruthy();
    expect(within(hero).getByText("Active assets sharing a verified direct custodian")).toBeTruthy();
    expect(
      within(hero).getByText(
        `${REAL_PAYLOAD.bulkhead.undisclosedShareLinkCount} of ${REAL_PAYLOAD.bulkhead.verifiedLinkCount}`,
      ),
    ).toBeTruthy();

    // Default Counterparties tab active, with zero-exposure registry-only count named.
    const counterpartiesTab = screen.getByRole("button", { name: /^Counterparties \(/ });
    expect(counterpartiesTab.getAttribute("aria-pressed")).toBe("true");

    const hiddenZeroCount = REAL_PAYLOAD.entries.filter(
      (entry) =>
        entry.kind !== "protocol-network" &&
        entry.activeDirectCoinCount === 0 &&
        entry.activeBorrowMarketCoinCount === 0 &&
        entry.sharedOracleFeedCount === 0,
    ).length;
    expect(hiddenZeroCount).toBeGreaterThan(0);
    expect(
      screen.getByRole("button", { name: `Show registry-only (${hiddenZeroCount})` }),
    ).toBeTruthy();
    expect(
      screen.getByText(`Registry-only entities with no active coin exposure (${hiddenZeroCount})`),
    ).toBeTruthy();
  });

  it("matches multi-token search queries for USDC, MiCA, and Federal Bank", () => {
    const { rerender } = render(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    const searchInput = screen.getByRole("searchbox");

    // "USDC" on default Counterparties tab matches USDC counterparties (e.g. Circle / BNY).
    fireEvent.change(searchInput, { target: { value: "USDC" } });
    rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    expect(new URLSearchParams(currentSearch).get("q")).toBe("USDC");
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row").length).toBeGreaterThan(1);
    expect(screen.queryByText("No canonical entities match the active filters.")).toBeNull();

    // "MiCA" matches EU MiCA EMI / credit entities.
    fireEvent.change(searchInput, { target: { value: "MiCA" } });
    rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    expect(within(screen.getByRole("table")).getByRole("link", { name: /Banking Circle S\.A\./i })).toBeTruthy();

    // Multi-word "Federal Bank" matches US federal bank / trust entities.
    fireEvent.change(searchInput, { target: { value: "Federal Bank" } });
    rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    expect(within(screen.getByRole("table")).getByRole("link", { name: /Anchorage Digital Bank/i })).toBeTruthy();
  });

  it("sorts unavailable exposed supply LAST in both desc and asc directions and labels partial coverage", () => {
    mocks.useStablecoins.mockReturnValue({
      data: {
        peggedAssets: [
          makeStablecoin({ id: "coin-a", circulating: { peggedUSD: 500_000_000 } }),
          // coin-b deliberately omitted so Alpha Custody has partial 1/2 known supply
          makeStablecoin({ id: "coin-c", circulating: { peggedUSD: 1_200_000_000 } }),
          // coin-missing omitted so Gamma Custody has unavailable (null) supply
        ],
      },
      isLoading: false,
    });

    const payload = makeMinimalPayloadForSort();
    const { rerender } = render(<EntitiesDirectoryClient payload={payload} />);

    const getBodyRowNames = () =>
      within(screen.getByRole("table"))
        .getAllByRole("row")
        .slice(1)
        .map((row) => within(row).getAllByRole("cell")[0]!.textContent ?? "");

    // Default sort is supply desc: Beta ($1.2B) -> Alpha ($500M, 1/2 known) -> Gamma (—, last!)
    expect(getBodyRowNames().map((t) => t.split(" ")[0])).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(screen.getByText("1/2 known")).toBeTruthy();

    // Toggle supply sort to asc: Alpha ($500M) -> Beta ($1.2B) -> Gamma (—, STILL last!)
    fireEvent.click(screen.getByRole("button", { name: /Exposed coin supply/i }));
    rerender(<EntitiesDirectoryClient payload={payload} />);
    expect(new URLSearchParams(currentSearch).get("dir")).toBe("asc");
    expect(getBodyRowNames().map((t) => t.split(" ")[0])).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("renders the corporate group ring-fencing rollup banner and clears it cleanly", () => {
    const targetGroup = REAL_PAYLOAD.corporateGroups.find((g) => g.memberCount >= 2)!;
    currentSearch = `?group=${encodeURIComponent(targetGroup.groupId)}`;

    const { rerender } = render(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);

    const banner = screen.getByRole("region", { name: "Corporate group rollup" });
    expect(within(banner).getByText(targetGroup.name)).toBeTruthy();
    expect(within(banner).getByText(targetGroup.ringFencingNote)).toBeTruthy();

    fireEvent.click(within(banner).getByRole("button", { name: "Clear group" }));
    rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    expect(screen.queryByRole("region", { name: "Corporate group rollup" })).toBeNull();
  });

  it("filters the directory when clicking a Bulkhead Plan regulatory deck", () => {
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    const { rerender } = render(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    const hero = screen.getByRole("group", { name: "Verified direct custody bulkhead plan" });
    const micaDeckButton = within(hero).getByRole("button", { name: /EU MiCA EMI \/ credit/i });

    fireEvent.click(micaDeckButton);
    rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);

    expect(new URLSearchParams(currentSearch).get("perimeter")).toBe("eu-mica-emi-or-credit");
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  });
});
