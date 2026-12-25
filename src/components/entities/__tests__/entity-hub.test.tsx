// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildEntityHubData, type EntityBorrowMarketRow, type EntityExposedCoinRow, type EntityUnifiedCoinRow } from "@/lib/entities/hub-model";
import { EntityHeaderCard } from "@/components/entities/entity-header-card";
import { EntityExposuresTable } from "@/components/entities/entity-exposures-table";
import { EntityIndirectExposuresSection } from "@/components/entities/entity-indirect-exposures-section";
import { EntityOracleFeedsSection } from "@/components/entities/entity-oracle-feeds-section";
import { EntityBorrowMarketsSection } from "@/components/entities/entity-borrow-markets-section";
import type { CanonicalOracleFeedEntry } from "@shared/types/entities";
import type { CoinState } from "@shared/lib/coin-state";

const {
  useStablecoinsMock,
  useReportCardsV9TableMock,
  useCoinStatesMock,
} = vi.hoisted(() => ({
  useStablecoinsMock: vi.fn(),
  useReportCardsV9TableMock: vi.fn(),
  useCoinStatesMock: vi.fn(),
}));

vi.mock("@/hooks/use-stablecoins", () => ({
  useStablecoins: useStablecoinsMock,
}));

vi.mock("@/hooks/api-hooks", () => ({
  useReportCardsV9Table: useReportCardsV9TableMock,
}));

vi.mock("@/hooks/use-coin-states", () => ({
  useCoinStates: useCoinStatesMock,
}));

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

function setDefaultLiveMocks(overrides?: {
  stablecoins?: Record<string, unknown>;
  reportCards?: Record<string, unknown>;
  coinStates?: Map<string, readonly CoinState[]>;
}) {
  useStablecoinsMock.mockReturnValue({
    data: {
      peggedAssets: [
        { id: "usdc-circle", circulating: { peggedUSD: 50_000_000_000 } },
        { id: "eurc-circle", circulating: { peggedUSD: 250_000_000 } },
      ],
    },
    isLoading: false,
    isError: false,
    ...overrides?.stablecoins,
  });
  useReportCardsV9TableMock.mockReturnValue({
    data: undefined,
    isLoading: false,
    isError: false,
    ...overrides?.reportCards,
  });
  useCoinStatesMock.mockReturnValue({
    byId: overrides?.coinStates ?? new Map<string, readonly CoinState[]>(),
    liveReady: true,
    clockReady: true,
  });
}

afterEach(() => {
  useStablecoinsMock.mockReset();
  useReportCardsV9TableMock.mockReset();
  useCoinStatesMock.mockReset();
});

describe("EntityHeaderCard", () => {
  it("renders Banking Circle disambiguation for Circle with neutral perimeter badge and no duplicate legal name", () => {
    setDefaultLiveMocks({
      stablecoins: { data: { peggedAssets: [] }, isLoading: false, isError: false },
    });

    const data = buildEntityHubData("banking-circle-sa");
    expect(data).not.toBeNull();
    const { container } = render(<EntityHeaderCard data={data!} />);

    // Neutral perimeter badge — never state-positive green
    const perimeterBadge = container.querySelector("[data-regulatory-perimeter]");
    expect(perimeterBadge).not.toBeNull();
    expect(perimeterBadge?.className).not.toContain("state-positive");
    expect(screen.getByText("LU · Luxembourg")).toBeTruthy();

    // Identical displayName and legalName should omit Canonical legal name block
    expect(screen.queryByText("Canonical legal name")).toBeNull();
    // Dropped Tracked roles KPI
    expect(screen.queryByText("Tracked roles")).toBeNull();

    // Banking Circle is NOT affiliated with Circle (and has no corporate group siblings)
    expect(screen.getByText("Not affiliated with")).toBeTruthy();
    expect(screen.queryByText(/group sibling/i)).toBeNull();
    expect(screen.getByRole("link", { name: /Circle US \(LLC\)/i })).toBeTruthy();

    // ADR-28: unavailable combined supply renders "—", never "$0"
    expect(screen.getByText("Combined supply of linked coins")).toBeTruthy();
    expect(screen.getByText(/Non-additive across entities; not a custody share/)).toBeTruthy();
    expect(screen.queryByText("$0")).toBeNull();
  });

  it("links corporate group filter, shows sibling active counts, and discloses partial live supply", () => {
    const circleData = buildEntityHubData("circle-internet-financial-llc");
    expect(circleData).not.toBeNull();
    const bankingCircleData = buildEntityHubData("banking-circle-sa");
    expect(bankingCircleData).not.toBeNull();
    const firstBankingCoinId = bankingCircleData!.activeDirectCoinIds[0];

    setDefaultLiveMocks({
      stablecoins: {
        data: {
          peggedAssets: [
            { id: firstBankingCoinId, circulating: { peggedUSD: 120_000_000 } },
          ],
        },
      },
    });

    const { unmount } = render(<EntityHeaderCard data={circleData!} />);

    const groupLink = screen.getByRole("link", { name: "Circle Internet Group" });
    expect(groupLink.getAttribute("href")).toBe("/entities/?group=group%3Acircle");
    expect(screen.getByText("Not affiliated with")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Banking Circle S\.A\./i })).toBeTruthy();

    unmount();

    render(<EntityHeaderCard data={bankingCircleData!} />);
    expect(
      screen.getByText(`1/${bankingCircleData!.activeDirectCoinIds.length} known`),
    ).toBeTruthy();
  });
});

describe("EntityExposuresTable", () => {
  const sampleRows: readonly EntityUnifiedCoinRow[] = [
    {
      coinId: "usdc-circle",
      symbol: "USDC",
      name: "USD Coin",
      href: "/stablecoin/usdc-circle/",
      status: "active",
      isTokenizedFund: false,
      surfaces: ["custody-provider", "genius-issuer"],
      confidence: "verified",
      hasCustodySurface: true,
      custodySharePct: 80,
      custodyShareBasis: "explicit-provider-share",
      custodyWholeBookSingleProvider: false,
      micaStatus: "authorized",
      geniusStatus: "official-application-pending",
    },
    {
      coinId: "eurc-circle",
      symbol: "EURC",
      name: "Euro Coin",
      href: "/stablecoin/eurc-circle/",
      status: "pre-launch",
      isTokenizedFund: false,
      surfaces: ["oracle-provider"],
      confidence: "probable",
      hasCustodySurface: false,
      custodySharePct: null,
      custodyShareBasis: "unmeasured",
      custodyWholeBookSingleProvider: false,
      micaStatus: null,
      geniusStatus: null,
    },
  ];

  it("filters by role pill, omits Share undisclosed on non-custody rows, and surfaces coin state + Screener links", () => {
    const depegState: CoinState = {
      kind: "depeg",
      deviationBps: -180,
      ddrTier: null,
      ddrMethodologyVersion: null,
    };
    setDefaultLiveMocks({
      coinStates: new Map<string, readonly CoinState[]>([["usdc-circle", [depegState]]]),
    });

    render(
      <EntityExposuresTable
        entityName="Test Entity"
        rows={sampleRows}
        screenerHref="/screener/?entities=test-entity"
        screenerCustodyHref="/screener/?custodians=test-entity"
        hasOtherSections={false}
      />,
    );

    // Screener actions live beside the exposures heading
    expect(screen.getByRole("link", { name: "Open in Screener" }).getAttribute("href")).toBe(
      "/screener/?entities=test-entity",
    );
    expect(screen.getByRole("link", { name: "Custody coins in Screener" }).getAttribute("href")).toBe(
      "/screener/?custodians=test-entity",
    );

    // CoinStateChip surfaces depeg, fallback lifecycle surfaces Pre-launch, and Probable badge appears
    expect(screen.getByText("Depeg")).toBeTruthy();
    expect(screen.getByText("Pre-launch")).toBeTruthy();
    expect(screen.getByText("Probable")).toBeTruthy();

    // Custody row shows explicit share; non-custody row never prints "Share undisclosed"
    expect(screen.getByText("80.0%")).toBeTruthy();
    expect(screen.queryByText(/Share undisclosed/i)).toBeNull();
    expect(screen.getByText("Not applicable")).toBeTruthy();

    // Role filter narrows table to Oracle rows only
    fireEvent.click(screen.getByRole("button", { name: "Oracle (1)" }));
    const tbody = screen.getAllByRole("rowgroup")[1];
    expect(within(tbody).queryByText("USDC")).toBeNull();
    expect(within(tbody).getByText("EURC")).toBeTruthy();
  });
});

describe("EntityIndirectExposuresSection", () => {
  it("renders non-custody informational indirect rows", () => {
    const rows: readonly EntityExposedCoinRow[] = [
      {
        coinId: "bbqusdc-steakhouse-v2",
        symbol: "bbqUSDC",
        name: "Steakhouse High Yield USDC",
        href: "/stablecoin/bbqusdc-steakhouse-v2/",
        status: "active",
        isTokenizedFund: false,
        surfaces: ["custody-provider"],
        roles: ["lending-protocol"],
        exposureLayer: "borrower-collateral",
        confidence: "verified",
        sharePct: null,
        shareBasis: "unmeasured",
        wholeBookSingleProvider: false,
        micaStatus: null,
        geniusStatus: null,
      },
    ];

    render(<EntityIndirectExposuresSection entityName="Morpho" rows={rows} />);
    expect(screen.getByText("Indirect & look-through references")).toBeTruthy();
    expect(screen.getByText("Non-custody · informational")).toBeTruthy();
    expect(screen.getByText("Borrower collateral")).toBeTruthy();
    expect(screen.getByText("bbqUSDC")).toBeTruthy();
  });
});

describe("EntityOracleFeedsSection", () => {
  it("discloses feeds beyond 15 and overflow coins beyond 8 with pair labels and explorer links", () => {
    const makeFeed = (idx: number, activeCoinCount = 2): CanonicalOracleFeedEntry => {
      const hex = idx.toString(16).padStart(40, "0");
      return {
        feedKey: `feed:ethereum:0x${hex}`,
        chain: "ethereum",
        address: `0x${hex}`,
        providerEntityId: "chainlink",
        coinIds: Array.from({ length: activeCoinCount }, (_, c) => `coin-${idx}-${c}`),
        activeCoinIds: Array.from({ length: activeCoinCount }, (_, c) => `coin-${idx}-${c}`),
        rawProviders: ["Chainlink"],
        pairLabel: idx === 1 ? "ETH / USD" : `PAIR${idx} / USD`,
      };
    };

    const feeds = [
      makeFeed(1, 10),
      ...Array.from({ length: 17 }, (_, i) => makeFeed(i + 2, 2)),
    ];

    render(<EntityOracleFeedsSection entityName="Chainlink" feeds={feeds} />);

    expect(screen.getByText("ETH / USD")).toBeTruthy();
    expect(screen.getByText("Show 3 more shared feeds")).toBeTruthy();
    expect(screen.getByText("+2 more coins")).toBeTruthy();
    // 18th feed stays reachable inside static HTML disclosure
    expect(screen.getByText("PAIR18 / USD")).toBeTruthy();
    // Explorer contract link exists
    const explorerLink = screen.getByTitle("0x0000000000000000000000000000000000000001");
    expect(explorerLink.getAttribute("href")).toBe(
      "https://etherscan.io/address/0x0000000000000000000000000000000000000001",
    );
  });
});

describe("EntityBorrowMarketsSection", () => {
  it("renders collateral asset names with overflow disclosure, explorer links, and filters when >12 rows", () => {
    const makeRow = (idx: number, chain: "ethereum" | "base"): EntityBorrowMarketRow => ({
      coinId: `coin-${idx}`,
      symbol: `USD${idx}`,
      name: `Test Dollar ${idx}`,
      href: `/stablecoin/coin-${idx}/`,
      status: idx === 0 ? "pre-launch" : "active",
      record: {
        coinId: `coin-${idx}`,
        protocolEntityId: "morpho",
        exposureKind: "lender-vault-collateral-book",
        chain,
        vaultOrMarketAddress: `0x${(idx + 1).toString(16).padStart(40, "a")}`,
        measurementBasis: "eligible-menu-only",
        asOf: "2026-12-22",
        scoringRole: "non-scoring-informational",
        collateralClasses: chain === "ethereum" ? ["btc-wrapper", "eth-lst"] : ["stablecoin"],
        collateralAssets: [
          { label: "WBTC", collateralClass: "btc-wrapper", sharePct: null },
          { label: "wstETH", collateralClass: "eth-lst", sharePct: null },
          { label: "cbBTC", collateralClass: "btc-wrapper", sharePct: null },
          { label: "sUSDe", collateralClass: "yield-bearing-stable", sharePct: null },
          { label: "PT-sUSDe", collateralClass: "principal-token", sharePct: null },
        ],
      },
    });

    const rows: EntityBorrowMarketRow[] = [
      ...Array.from({ length: 10 }, (_, i) => makeRow(i, "ethereum")),
      ...Array.from({ length: 4 }, (_, i) => makeRow(i + 10, "base")),
    ];

    render(<EntityBorrowMarketsSection entityName="Morpho" rows={rows} />);

    // Renders collateral asset names rather than "Share undisclosed"
    expect(screen.getAllByText("WBTC").length).toBeGreaterThan(0);
    expect(screen.getAllByText("wstETH").length).toBeGreaterThan(0);
    expect(screen.getAllByText("+1 more asset").length).toBeGreaterThan(0);
    expect(screen.getAllByText("PT-sUSDe").length).toBeGreaterThan(0);
    expect(screen.queryByText(/^Share undisclosed$/i)).toBeNull();
    expect(screen.getByText("Pre-launch")).toBeTruthy();

    // Chain filter works when >12 rows
    fireEvent.click(screen.getByRole("button", { name: "Base (4)" }));
    expect(screen.getByText("Showing 4 of 14 market records")).toBeTruthy();
  });
});
