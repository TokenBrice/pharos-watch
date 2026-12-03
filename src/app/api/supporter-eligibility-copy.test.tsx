// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DonorKeyQualifyingCoin } from "@/lib/donor-key-qualifying-coins";
import {
  API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA,
  API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA,
  API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA,
  DONOR_API_KEY_MONTHLY_REQUEST_QUOTA,
} from "@shared/lib/ops-limits";
import { ApiOfferCards } from "./api-offer-cards";
import { ApiPreviewTabs } from "./api-preview-tabs";
import { getApiCoverageFacts } from "./api-landing-data";
import { SupporterClaimSteps } from "./supporter-claim-steps";
import ApiTermsPage from "./terms/page";
import { HEADLINE_STABLECOIN_COUNT } from "@/lib/universe-vocabulary";
import { ACTIVE_STABLECOINS, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";

// The claim transaction and wallet lookup are independent of this static grade copy.
vi.mock("@/components/api-access/donor-key-claim", () => ({ DonorKeyClaim: () => null }));
vi.mock("./donor-wallet-check", () => ({ DonorWalletCheck: () => null }));

const unavailable: DonorKeyQualifyingCoin = { label: "USDC", stablecoinId: "usdc-circle", grade: null, score: null, status: "unavailable" };
const outsideBand: DonorKeyQualifyingCoin = { label: "USDT", stablecoinId: "usdt-tether", grade: "C", score: 50, status: "outside-band" };
const counting: DonorKeyQualifyingCoin = { label: "DAI", stablecoinId: "dai-maker", grade: "B", score: 75, status: "counts" };

const CASES = [
  { label: "all unavailable", coins: [unavailable], verdict: "unconfirmed" },
  { label: "mixed outside-band and unavailable", coins: [outsideBand, unavailable], verdict: "unconfirmed" },
  { label: "all explicit outside-band", coins: [outsideBand], verdict: "ineligible" },
  { label: "at least one counting asset", coins: [counting, unavailable, outsideBand], verdict: "eligible" },
] as const;

describe.each(["offer", "claim"] as const)("Supporter %s eligibility copy", (surface) => {
  it.each(CASES)("preserves the evidence state for $label", ({ coins, verdict }) => {
    if (surface === "offer") {
      render(<ApiOfferCards coins={coins} gradesAsOf="2026-10-09" supporterCount={0} />);
    } else {
      render(<SupporterClaimSteps coins={coins} gradesAsOf="2026-10-09" donations={[]} chainNames={{}} ledgerReconciledDate="2026-10-09" />);
    }
    const summary = surface === "offer"
      ? within(document.getElementById("supporter-key")!).getByText(/Counts toward the key:|No listed stablecoin/)
      : screen.getByText(/Send \$\d+ or more|No listed stablecoin/);

    if (verdict === "unconfirmed") {
      expect(summary.textContent).toMatch(/confirmed.*grades are unavailable/i);
      expect(summary.textContent).not.toMatch(/No listed stablecoin (has an A or B grade|counts at its current grade)/i);
    } else if (verdict === "ineligible") {
      expect(summary.textContent).toMatch(/No listed stablecoin (has an A or B grade|counts at its current grade)/i);
      expect(summary.textContent).not.toMatch(/grades are unavailable/i);
    } else {
      expect(summary.textContent).toMatch(/Counts toward the key:|Send \$\d+ or more/);
      expect(summary.textContent).not.toMatch(/No listed stablecoin/);
      if (surface === "offer") expect(summary.textContent).toContain("DAI");
    }
  });
});

describe("Supporter offer empty universe", () => {
  it("does not invent unavailable grades when no assets are listed", () => {
    render(<ApiOfferCards coins={[]} gradesAsOf="2026-10-09" supporterCount={0} />);
    const summary = within(document.getElementById("supporter-key")!).getByText(/No listed stablecoin/);

    expect(summary.textContent).not.toMatch(/grades are unavailable/i);
    expect(summary.textContent).not.toMatch(/Counts toward the key:/i);
  });
});

describe("Published tier quotas", () => {
  it("states monthly volumes on both surfaces and links the API terms", () => {
    render(<ApiOfferCards coins={[counting]} gradesAsOf="2026-10-09" supporterCount={0} />);
    const offer = document.body.textContent ?? "";
    for (const quota of [
      DONOR_API_KEY_MONTHLY_REQUEST_QUOTA,
      API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA,
      API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA,
      API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA,
    ]) {
      expect(offer).toContain(`${quota.toLocaleString("en-US")} requests/month`);
    }
    expect(offer).toContain("$675/qtr");
    expect(offer).toContain("$2,500/yr");
    expect(offer).toContain("14-day evaluation key");

    cleanup();
    render(
      <SupporterClaimSteps coins={[counting]} gradesAsOf="2026-10-09" donations={[]} chainNames={{}} ledgerReconciledDate="2026-10-09" />,
    );
    const claim = document.body.textContent ?? "";
    expect(claim).toContain(`${DONOR_API_KEY_MONTHLY_REQUEST_QUOTA.toLocaleString("en-US")} requests per month`);
    expect(screen.getByRole("link", { name: "API terms" }).getAttribute("href")).toMatch(/^\/api\/terms\/?$/);

    cleanup();
    render(<ApiTermsPage />);
    const terms = document.body.textContent ?? "";
    expect(DONOR_API_KEY_MONTHLY_REQUEST_QUOTA).toBe(100_000);
    expect(terms).toContain("Last updated: December 1, 2026");
    expect(terms).toContain("200,000 requests per month published on November 20, 2026 to 100,000 requests per month");
    expect(terms).toContain("5,000,000 requests per month");
    expect(terms).toContain("plan_upgrade_required");

    cleanup();
    render(<ApiPreviewTabs examples={{ asOfDate: "d", riskGateResponse: '"A+"', complianceResponse: "", badge: null }} />);
    expect(screen.getByRole("tab", { name: "Risk-Gate", selected: true })).toBeTruthy();
    expect(document.body.textContent).toContain('"A+"');
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    expect(document.querySelector("pre")?.textContent).toMatch(/^curl -X POST(?!.*X-API-Key).*get_safety_grades/s);
  });

  it("counts active non-fund stablecoins and their contracts and chains for API landing coverage", () => {
    const facts = getApiCoverageFacts();
    const activeNonFunds = ACTIVE_STABLECOINS.filter((coin) => !isTokenizedFundId(coin.id));
    const expectedChains = new Set<string>();
    let expectedDeployments = 0;
    for (const coin of activeNonFunds) {
      for (const contract of [...(coin.contracts ?? []), ...(coin.tradedContracts ?? [])]) {
        expectedDeployments += 1;
        expectedChains.add(contract.chain);
      }
    }
    const allTrackedDeployments = TRACKED_STABLECOINS.reduce(
      (sum, coin) => sum + (coin.contracts?.length ?? 0) + (coin.tradedContracts?.length ?? 0),
      0,
    );
    expect(facts.stablecoins).toBe(HEADLINE_STABLECOIN_COUNT);
    expect(facts.stablecoins).toBe(activeNonFunds.length);
    expect(facts.deployments).toBe(expectedDeployments);
    expect(facts.deployments).toBeLessThan(allTrackedDeployments);
    expect(facts.chains).toBe(expectedChains.size);
  });
});
