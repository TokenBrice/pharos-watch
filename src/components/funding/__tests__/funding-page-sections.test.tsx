// @vitest-environment jsdom

import { expectNoRole, expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { CostBreakdown, DonorList, FundingFaq, FundingHero, SupportCtas } from "../funding-page-sections";
import type { CostLineItem, Donation } from "@shared/lib/funding/schema";
import type { DonationSummary, MonthlyFunding } from "@shared/lib/funding/helpers";

const NOW = Math.floor(Date.UTC(2026, 4, 10) / 1000);
const summary = (patch: Partial<DonationSummary> = {}): DonationSummary => ({
  currentMonthCommunityUsd: 300, currentMonthFounderUsd: 0, lifetimeCommunityUsd: 300, lifetimeFounderUsd: 0, lifetimeCommunityDonorCount: 2, lifetimeRevenueUsd: 0, ...patch,
});
const month = (monthKey: string, communityUsd: number, costUsd: number | null, isCurrent = false, revenueUsd = 0): MonthlyFunding => ({
  monthKey, label: new Date(`${monthKey}-01T00:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }), communityUsd, revenueUsd, costUsd, isCurrent,
});
const MONTHS = [month("2026-03", 80, null), month("2026-04", 427.5, 1710), month("2026-05", 300, 1540, true)];
const donation = (tx_hash: string, patch: Partial<Donation> = {}): Donation => ({
  chain: "ethereum", tx_hash, block_timestamp: NOW - 60, from_address: "0x1", display: tx_hash, kind: "community",
  asset_symbol: "ETH", token_address: null, amount_decimal: 0.1, usd_at_receipt: 300, price_note: "coingecko-historical-2026-05-10", ...patch,
});
const heroRows = () => within(screen.getByText("Who covers it").parentElement!);

describe("FundingHero", () => {
  it("measures coverage against each month's own cost and names who covers the rest", () => {
    render(<FundingHero summary={summary()} months={MONTHS} monthlyCostUsd={1540} founderUsd={8800} ledgerUpdatedAt={NOW} />);
    // 300 / 1540 this month; 427.5 / 1710 for April, never against today's cost.
    for (const text of ["19%", "Community, Apr 2026", "25%", "$8,800", "2 supporters"]) expect(heroRows().getByText(text)).toBeTruthy();
    expectText(/Funding never buys a score/);
    expect(screen.getByRole("link", { name: "Support Pharos" }).getAttribute("href")).toBe("#how-to-support");
    // A closed month without a recorded cost stays unavailable in the figures table.
    expect(within(screen.getByRole("rowheader", { name: "Mar 2026" }).closest("tr")!).getAllByText("—")).toHaveLength(2);
    expectRole("rowheader", { name: "May 2026 (so far)" });
  });

  it("keeps a small positive share visible and shows cold-start copy before any donation", () => {
    const { unmount } = render(<FundingHero summary={summary({ currentMonthCommunityUsd: 1.24 })} months={MONTHS} monthlyCostUsd={178} founderUsd={0} ledgerUpdatedAt={NOW} />);
    // Uses the current month's recorded cost ($1,540) rather than next month's recurring $178.
    expect(heroRows().getByText("<1%")).toBeTruthy();
    unmount();
    render(<FundingHero summary={summary({ currentMonthCommunityUsd: 0, lifetimeCommunityUsd: 0, lifetimeCommunityDonorCount: 0 })} months={[]} monthlyCostUsd={1540} founderUsd={0} ledgerUpdatedAt={NOW} />);
    for (const text of ["Tracking begins", "Be the first", /starts with the first community donation/]) expectText(text);
  });

  it("shows partner-key revenue as its own line and stacks it atop donations in the chart when present", () => {
    const monthsWithRevenue = [...MONTHS.slice(0, 2), month("2026-05", 50, 200, true, 150)];
    const { unmount } = render(<FundingHero summary={summary({ lifetimeRevenueUsd: 150 })} months={monthsWithRevenue} monthlyCostUsd={200} founderUsd={0} ledgerUpdatedAt={NOW} />);
    expect(heroRows().getByText("API revenue since launch")).toBeTruthy();
    expect(heroRows().getByText("$150")).toBeTruthy();
    expectText("Donations and API revenue by month");
    const mayRow = within(screen.getByRole("rowheader", { name: "May 2026 (so far)" }).closest("tr")!);
    for (const text of ["$50", "$150", "$200", "100%"]) expect(mayRow.getByText(text)).toBeTruthy();
    unmount();
    render(<FundingHero summary={summary()} months={MONTHS} monthlyCostUsd={1540} founderUsd={0} ledgerUpdatedAt={NOW} />);
    expectNoText("API revenue since launch");
    expectNoRole("columnheader", { name: "API revenue" });
  });
});

describe("CostBreakdown", () => {
  it("splits paid infrastructure by share, keeps $0 lines and one-time spend apart", () => {
    const items: CostLineItem[] = [
      { label: "Contractor", category: "team", usd_per_month: 1500 },
      { label: "Brice", category: "team", usd_per_month: 0 },
      { label: "Small", category: "infra", usd_per_month: 0.4 },
      { label: "Big", category: "infra", usd_per_month: 99.6, mark: "/media/big.svg" },
      { label: "Sponsor", category: "infra", usd_per_month: 0, sponsor: { logo: "/media/s.svg", url: "https://s.example", blurb: "Thank you, Sponsor.", announcement: "/blog/s/" } },
    ];
    render(
      <CostBreakdown
        items={items}
        oneTime={[{ label: "Redesign", usd: 5800, paid_by: "founder" }]}
        founderTransfers={[donation("0xfounder", { kind: "founder", display: "tokenbrice.eth", usd_at_receipt: 10000 })]}
        lastReviewedAt={NOW}
      />,
    );
    const share = screen.getByRole("img", { name: /infrastructure cost: Big 100%, Small <1%/ });
    // The sponsored line never reappears as a paid share.
    expect(share.getAttribute("aria-label")).not.toContain("Sponsor");
    for (const text of ["$100 / month", "$1,500 / month", "$5,800", "$10,000", "Direct treasury transfer", /Costs reviewed/]) expectText(text);
    const free = within(screen.getByText("Covered at no cost").closest("section")!);
    expect(free.getByText("Thank you, Sponsor.")).toBeTruthy();
    expect(free.getByText("Brice")).toBeTruthy();
  });
});

describe("DonorList", () => {
  it("hides founder rows and shows an empty state without a table", () => {
    const { unmount } = render(<DonorList donations={[donation("alice.eth"), donation("founder", { kind: "founder" }), donation("revenue", { kind: "revenue" })]} lastUpdatedAt={NOW} />);
    expectText("alice.eth");
    expectNoText("founder");
    expectNoText("revenue");
    unmount();
    render(<DonorList donations={[]} lastUpdatedAt={NOW} />);
    expectText(/No community donations yet/);
    expectNoRole("table");
  });

  it("keeps cents on sub-dollar receipts and never renders an unpriced donation as zero", () => {
    render(
      <DonorList
        donations={[
          donation("0xcents", { usd_at_receipt: 0.06 }),
          donation("0xsubcent", { usd_at_receipt: 0.004 }),
          // An observed zero-dollar receipt is a value, not an unpriced row.
          donation("0xzerovalue", { usd_at_receipt: 0, price_note: "stablecoin-1-to-1" }),
          donation("0xunpriced", { usd_at_receipt: 0, price_note: "manual-token-not-priced" }),
        ]}
        lastUpdatedAt={NOW}
      />,
    );
    for (const text of ["$0.06", "<$0.01", "$0.00", "—"]) expect(screen.getAllByText(text)).toHaveLength(1);
    expectNoText("$0");
  });

  it("folds earlier rows, supports switching to Largest, and counts rows in the footer", () => {
    const rows = Array.from({ length: 25 }, (_, i) =>
      donation(`0x${i}`, { block_timestamp: NOW - i * 60, display: `donor-${i}`, usd_at_receipt: i === 20 ? 2500 : 10 }),
    );
    render(<DonorList donations={rows} lastUpdatedAt={NOW} />);
    expectText("Show 15 earlier donations");
    expectText("25 donations in the public ledger, newest first.");
    expect(screen.getAllByRole("row")).toHaveLength(27);
    fireEvent.click(screen.getByRole("button", { name: "Largest" }));
    expectText("25 donations in the public ledger, largest first.");
    expect(within(screen.getAllByRole("row")[1]).getByText("donor-20")).toBeTruthy();
  });
});

describe("SupportCtas and FundingFaq", () => {
  it("exposes #direct-wallet with QR, ledger cost anchors, and A/B-grade eligibility", () => {
    const closes = Date.parse("2027-01-11T09:59:00Z") / 1000;
    const { rerender } = render(<SupportCtas nowSec={closes - 1} items={[{ label: "CoinGecko API", category: "infra", usd_per_month: 129 }]} />);
    const walletCard = document.getElementById("direct-wallet");
    expect(walletCard).not.toBeNull();
    expect(walletCard!.textContent).toMatch(/A- or B-grade stablecoin/i);
    expect(walletCard!.textContent).toMatch(/not Giveth or ETH/i);
    expect(screen.getByAltText(/QR code for pharos-watch\.eth/)).toBeTruthy();
    expectText("1 month of CoinGecko API");
    expect(screen.getByRole("link", { name: "Donate in the Winter Round" }).getAttribute("href"))
      .toBe("https://www.giveth.io/project/pharos-watch:-transparent-stablecoins-analytics?roundId=239");
    expect(screen.getByText("January 11, 2027 at 09:59 UTC").getAttribute("datetime")).toBe("2027-01-11T09:59:00Z");
    expectText(/Direct wallet transfers do not count toward matching/);
    expect(screen.getByRole("link", { name: "Set up Giveth support" }).getAttribute("href")).not.toContain("roundId");
    rerender(<SupportCtas nowSec={closes} />);
    expectNoRole("link", { name: "Donate in the Winter Round" });
    expectRole("link", { name: "Set up Giveth support" });
    expect(document.getElementById("direct-wallet")).not.toBeNull();
  });

  it("renders FundingFaq via the shared FaqSection disclosures with inline API links", () => {
    render(<FundingFaq />);
    const details = document.querySelectorAll("details");
    expect(details.length).toBeGreaterThanOrEqual(6);
    expect(screen.getByRole("link", { name: "See the API page" }).getAttribute("href")).toMatch(/^\/api\/?#supporter-key$/);
    expect(screen.getByRole("link", { name: "partner key" }).getAttribute("href")).toMatch(/^\/api\/?#partner-access$/);
  });
});
