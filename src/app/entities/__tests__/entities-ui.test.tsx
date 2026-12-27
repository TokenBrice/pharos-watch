// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEntityHubData, buildEntityHubJsonLd, getEntityDirectoryPayload } from "@/lib/entities/hub-model";
import { generateMetadata as generateEntityMetadata } from "../[slug]/page";
import EntitiesPage from "../page";
import { EntitiesDirectoryClient } from "../client";
import { EntityHeaderCard } from "@/components/entities/entity-header-card";
import { EntityExposuresTable } from "@/components/entities/entity-exposures-table";
import { EntityIndirectExposuresSection } from "@/components/entities/entity-indirect-exposures-section";
import { EntityOracleFeedsSection } from "@/components/entities/entity-oracle-feeds-section";
import { EntityBorrowMarketsSection } from "@/components/entities/entity-borrow-markets-section";
import { installMatchMediaMock } from "@/test-utils/frontend";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import type { CoinState } from "@shared/lib/coin-state";
import {
  makeEntityBorrowMarketRow,
  makeEntityOracleFeed,
  makeEntitySortPayload,
  SAMPLE_ENTITY_EXPOSURE_ROWS,
  SAMPLE_ENTITY_INDIRECT_ROWS,
} from "@/test/fixtures/entities";

const mocks = vi.hoisted(() => ({
  useStablecoins: vi.fn(),
  useReportCardsV9Table: vi.fn(),
  useCoinStates: vi.fn(),
  replaceParams: vi.fn(),
}));
let currentSearch = "";

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());
vi.mock("next/image", () => ({ default: ({ alt, src }: { alt: string; src: string }) => <img alt={alt} src={src} /> }));
vi.mock("@/hooks/use-stablecoins", () => ({ useStablecoins: mocks.useStablecoins }));
vi.mock("@/hooks/api-hooks", () => ({ useReportCardsV9Table: mocks.useReportCardsV9Table }));
vi.mock("@/hooks/use-coin-states", () => ({ useCoinStates: mocks.useCoinStates }));
vi.mock("@/hooks/use-url-filters", () => ({
  useUrlFilters: () => ({ searchParams: new URLSearchParams(currentSearch), isReady: true, replaceParams: mocks.replaceParams }),
}));

const REAL_PAYLOAD = getEntityDirectoryPayload();

beforeEach(() => {
  currentSearch = "";
  for (const m of Object.values(mocks)) m.mockReset();
  installMatchMediaMock();
  mocks.replaceParams.mockImplementation((update: (p: URLSearchParams) => void) => {
    const p = new URLSearchParams(currentSearch); update(p); currentSearch = p.toString();
  });
  mocks.useStablecoins.mockReturnValue({ data: { peggedAssets: [] }, isLoading: false, isError: false });
  mocks.useReportCardsV9Table.mockReturnValue({ data: undefined, isLoading: false, isError: false });
  mocks.useCoinStates.mockReturnValue({ byId: new Map<string, readonly CoinState[]>(), liveReady: true, clockReady: true });
});

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe("Entities directory", () => {
  it("renders Bulkhead census, Counterparties default, registry-only toggle, deck filter, group banner, and search", () => {
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    const { rerender } = render(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    const hero = screen.getByRole("group", { name: "Verified direct custody bulkhead plan" });
    expect([
      within(hero).getByText("51 of 62").textContent,
      within(hero).getByText(`${REAL_PAYLOAD.bulkhead.undisclosedShareLinkCount} of ${REAL_PAYLOAD.bulkhead.verifiedLinkCount}`).textContent,
      screen.getByRole("button", { name: /^Counterparties \(/ }).getAttribute("aria-pressed"),
    ]).toEqual(["51 of 62", `${REAL_PAYLOAD.bulkhead.undisclosedShareLinkCount} of ${REAL_PAYLOAD.bulkhead.verifiedLinkCount}`, "true"]);

    const hiddenZero = REAL_PAYLOAD.entries.filter((e) => e.kind !== "protocol-network" && e.activeDirectCoinCount + e.activeBorrowMarketCoinCount + e.sharedOracleFeedCount === 0).length;
    expect(screen.getByRole("button", { name: `Show registry-only (${hiddenZero})` })).toBeTruthy();

    fireEvent.click(within(hero).getAllByRole("button", { name: /EU MiCA EMI \/ credit/i })[0]!);
    rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    expect([new URLSearchParams(currentSearch).get("perimeter"), scrollSpy.mock.calls.length > 0]).toEqual(["eu-mica-emi-or-credit", true]);

    currentSearch = "";
    rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    const search = screen.getByRole("searchbox");
    for (const [q, match] of [["USDC", /Circle|BNY/i], ["MiCA", /Banking Circle S\.A\./i], ["Federal Bank", /Anchorage Digital Bank/i], ["Société Générale", /Societe Generale-FORGE/i]] as const) {
      fireEvent.change(search, { target: { value: q } });
      rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
      expect(within(screen.getByRole("table")).getAllByRole("link", { name: match }).length).toBeGreaterThan(0);
    }

    const group = REAL_PAYLOAD.corporateGroups.find((g) => g.memberCount >= 2)!;
    currentSearch = `?group=${encodeURIComponent(group.groupId)}`;
    rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    const banner = screen.getByRole("region", { name: "Corporate group rollup" });
    expect(banner.textContent).toContain(group.ringFencingNote);
    fireEvent.click(within(banner).getByRole("button", { name: "Clear group" }));
    rerender(<EntitiesDirectoryClient payload={REAL_PAYLOAD} />);
    expect(screen.queryByRole("region", { name: "Corporate group rollup" })).toBeNull();
  });

  it("keeps unavailable supply LAST in both sort directions, labels partial coverage, and reports feed errors", () => {
    mocks.useStablecoins.mockReturnValue({
      data: { peggedAssets: [makeStablecoin({ id: "c-a", circulating: { peggedUSD: 5e8 } }), makeStablecoin({ id: "c-c", circulating: { peggedUSD: 1.2e9 } })] },
      isLoading: false, isError: false,
    });
    const payload = makeEntitySortPayload(REAL_PAYLOAD.bulkhead);
    const { rerender } = render(<EntitiesDirectoryClient payload={payload} />);
    const names = () => within(screen.getByRole("table")).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[0]!.textContent!.split(" ")[0]);
    expect([names(), screen.getByText("1/2 complete").textContent]).toEqual([["Beta", "Alpha", "Gamma"], "1/2 complete"]);
    fireEvent.click(screen.getByRole("button", { name: /Exposed coin supply/i }));
    rerender(<EntitiesDirectoryClient payload={payload} />);
    expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
    mocks.useStablecoins.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    rerender(<EntitiesDirectoryClient payload={payload} />);
    expect(screen.getByRole("status").textContent).toContain("Live supply failed to load");
  });

  it("exposes indexable entity hubs visibly outside DisclosurePanel without flooding noindex links", () => {
    render(<EntitiesPage />);
    const hubSection = screen.getByRole("heading", { name: /Primary issuers, custodians & shared protocol hubs/i }).closest("section")!;
    expect(hubSection.closest("details")).toBeNull();
    expect(within(hubSection).getByRole("link", { name: "Circle US (LLC)" })).toBeTruthy();
    expect(within(hubSection).queryByRole("link", { name: "KK Yap & Associates" })).toBeNull();
  });
});

describe("Entity detail hub", () => {
  it("renders neutral perimeter, separate Not affiliated with block, group filter with includeEmpty, and ADR-28 supply", () => {
    const bc = buildEntityHubData("banking-circle-sa")!;
    const circle = buildEntityHubData("circle-internet-financial-llc")!;
    const { container, unmount } = render(<EntityHeaderCard data={bc} />);
    expect(container.querySelector("[data-regulatory-perimeter]")?.className).not.toContain("state-positive");
    expect([screen.getByText("LU · Luxembourg"), screen.queryByText("Canonical legal name"), screen.queryByText("Tracked roles"), screen.queryByText("$0")]).toEqual([expect.anything(), null, null, null]);
    expect([screen.getByText("Not affiliated with"), screen.getByRole("link", { name: /Circle US \(LLC\)/i })]).toHaveLength(2);
    unmount();

    mocks.useStablecoins.mockReturnValue({ data: { peggedAssets: [{ id: bc.activeDirectCoinIds[0], circulating: { peggedUSD: 1.2e8 } }] }, isLoading: false, isError: false });
    const cView = render(<EntityHeaderCard data={circle} />);
    expect(screen.getByRole("link", { name: "Circle Internet Group" }).getAttribute("href")).toBe("/entities/?group=group%3Acircle&includeEmpty=true");
    cView.unmount();

    render(<EntityHeaderCard data={bc} />);
    expect(screen.getByText(`1/${bc.activeDirectCoinIds.length} known`)).toBeTruthy();

    const protocolEntry = REAL_PAYLOAD.entries.find((entry) => entry.kind === "protocol-network")!;
    const protocolJsonLd = buildEntityHubJsonLd(buildEntityHubData(protocolEntry.id)!);
    expect(protocolJsonLd).toMatchObject({
      "@type": "WebPage",
      "@id": `https://pharos.watch/entities/${protocolEntry.id}/#webpage`,
      isPartOf: { "@id": "https://pharos.watch#website" },
      dateModified: expect.stringMatching(/^\d{4}-\d{2}-\d{2}/),
      about: { "@type": "SoftwareApplication", name: protocolEntry.legalName },
    });
    expect(buildEntityHubJsonLd(bc)).toMatchObject({
      "@type": "WebPage",
      about: { "@type": "Organization", name: bc.entity.legalName },
    });
  });

  it("keeps every entity description within 160 chars without mid-word ellipsis truncation", async () => {
    for (const entry of REAL_PAYLOAD.entries) {
      const meta = await generateEntityMetadata({ params: Promise.resolve({ slug: entry.id }) });
      const description = String(meta.description ?? "");
      expect(description.length, entry.id).toBeLessThanOrEqual(160);
      expect(description.includes("..."), entry.id).toBe(false);
    }
  });

  it("resets direct exposures on sort and same-count search changes", () => {
    const rows = Array.from({ length: 26 }, (_, i) => ({ ...SAMPLE_ENTITY_EXPOSURE_ROWS[0]!, coinId: String(i) }));
    render(<EntityExposuresTable entityName="Test" rows={rows} screenerHref={null} screenerCustodyHref={null} hasOtherSections={false} />);
    const next = screen.getByLabelText("Go to next page");
    fireEvent.click(next);
    expect(next.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "USD" } });
    expect(next.hasAttribute("disabled")).toBe(false);
    fireEvent.click(next);
    fireEvent.click(screen.getByText("Stablecoin"));
    expect(next.hasAttribute("disabled")).toBe(false);
  });

  it("renders exposures role filter, Protocol rail label, indirect firewall, oracle disclosure, and borrow market filters", () => {
    mocks.useStablecoins.mockReturnValue({ data: { peggedAssets: [{ id: "usdc-circle", circulating: { peggedUSD: 5e10 } }] }, isLoading: false, isError: false });
    mocks.useCoinStates.mockReturnValue({
      byId: new Map<string, readonly CoinState[]>([["usdc-circle", [{ kind: "depeg", deviationBps: -180, ddrTier: null, ddrMethodologyVersion: null }]]]),
      liveReady: true, clockReady: true,
    });
    const exp = render(
      <EntityExposuresTable entityName="Test" entityRoles={["lending-protocol"]} rows={SAMPLE_ENTITY_EXPOSURE_ROWS} screenerHref="/screener/?entities=test" screenerCustodyHref="/screener/?custodians=test" hasOtherSections={false} />,
    );
    expect([screen.getByRole("link", { name: "Open in Screener" }).getAttribute("href"), screen.getByRole("link", { name: "Custody coins in Screener" }).getAttribute("href")]).toEqual(["/screener/?entities=test", "/screener/?custodians=test"]);
    expect([screen.getByText("Depeg"), screen.getByText("Pre-launch"), screen.getByText("80.0%"), screen.getByText("Not applicable"), screen.getAllByText("Protocol rail").length]).toEqual([expect.anything(), expect.anything(), expect.anything(), expect.anything(), 1]);
    fireEvent.click(screen.getByRole("button", { name: "Oracle (1)" }));
    expect(within(screen.getAllByRole("rowgroup")[1]!).queryByText("USDC")).toBeNull();
    exp.unmount();

    const ind = render(<EntityIndirectExposuresSection entityName="Morpho" rows={SAMPLE_ENTITY_INDIRECT_ROWS} />);
    expect([screen.getByText("Non-custody · informational"), screen.getByText("Borrower collateral"), screen.queryByText("Custodian")]).toEqual([expect.anything(), expect.anything(), null]);
    ind.unmount();

    const orc = render(<EntityOracleFeedsSection entityName="Chainlink" feeds={[makeEntityOracleFeed(1, 10), ...Array.from({ length: 17 }, (_, i) => makeEntityOracleFeed(i + 2))]} />);
    expect([screen.getByText("ETH / USD"), screen.getByText("Show 3 more shared feeds"), screen.getByText("+2 more coins"), screen.getByText("P18 / USD")]).toHaveLength(4);
    orc.unmount();

    render(<EntityBorrowMarketsSection entityName="Morpho" rows={[...Array.from({ length: 10 }, (_, i) => makeEntityBorrowMarketRow(i, "ethereum")), ...Array.from({ length: 4 }, (_, i) => makeEntityBorrowMarketRow(i + 10, "base"))]} />);
    expect([screen.getAllByText("WBTC").length > 0, screen.getAllByText("Vault contract").length > 0, screen.getAllByText("+1 more asset").length > 0, screen.getByText("Pre-launch")]).toEqual([true, true, true, expect.anything()]);
    fireEvent.click(screen.getByRole("button", { name: "Base (4)" }));
    expect(screen.getByText("Showing 4 of 14 market records")).toBeTruthy();
  });
});
