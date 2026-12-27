// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { KeyLinksCard } from "@/components/stablecoin-detail/key-links-card";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";

const meta = {
  id: "test-usd",
  name: "Test USD",
  symbol: "TUSD",
  flags: {
    governance: "centralized",
    backing: "rwa-backed",
    pegCurrency: "USD",
    yieldBearing: false,
    rwa: false,
  },
  links: [
    { label: "Website", url: "https://example.com" },
    { label: "Docs", url: "https://docs.example.com" },
  ],
  proofOfReserves: {
    type: "independent-audit",
    provider: "Deloitte",
    url: "https://example.com/reserves",
  },
} as unknown as StablecoinMeta;

const LATEST_REPORT = {
  periodEnd: "2026-08-31",
  publishedAt: "2026-09-05",
  scope: "assets-and-liabilities",
  liabilityReconciliation: "full",
  reviewer: "test",
  confidence: "verified",
  sources: [{ label: "Report", url: "https://example.com/report" }],
};

function withReport(assuranceMethod: string | null) {
  return {
    ...meta,
    proofOfReserves: {
      ...meta.proofOfReserves!,
      ...(assuranceMethod ? { latestReport: { ...LATEST_REPORT, assuranceMethod } } : {}),
    },
  } as StablecoinMeta;
}

const reservesHref = () => screen.getByRole("link", { name: /View reserves/ }).getAttribute("href");

describe("KeyLinksCard", () => {
  // Without a latest report the storage type may not assert an audit.
  it.each([["examination", "Examination"], ["audit", "Audit"], ["unknown", "Independent Report"], [null, "Independent Report"]])(
    "renders the curated links and names the reviewed assurance method (%s)", (method, label) => {
      render(<KeyLinksCard meta={withReport(method)} />);
      expect(screen.getByRole("heading", { name: "Key links" })).toBeTruthy();
      for (const { label: name, url } of meta.links!) expect(screen.getByRole("link", { name }).getAttribute("href")).toBe(url);
      expect(screen.getByText(`${label} by Deloitte`)).toBeTruthy();
      expect(reservesHref()).toBe("https://example.com/reserves");
    },
  );

  it("drops the attestation block without a proof, and the card without links too", () => {
    const { container, rerender } = render(<KeyLinksCard meta={{ ...meta, proofOfReserves: undefined }} />);
    expect(screen.queryByText("Proof of Reserves")).toBeNull();
    expect(screen.getByRole("link", { name: "Website" })).toBeTruthy();
    rerender(<KeyLinksCard meta={{ ...meta, links: [], proofOfReserves: undefined }} />);
    expect(container.firstChild).toBeNull();
  });

  it("bounds verbose proof-of-reserves provider notes and folds the full prose", () => {
    const provider =
      "Deloitte LLP (independent CPA examination covering segregated Treasury accounts and cash balances held at regulated U.S. custodians as reported monthly across Circle reserve disclosures). Additional disclosures cover overnight reverse repo agreements.";
    const { container } = render(<KeyLinksCard meta={{ ...meta, proofOfReserves: { ...meta.proofOfReserves!, provider } }} />);
    expect(container.textContent).toContain("Attestation notes");
    expect(container.querySelector("details[data-module-fold]")?.textContent).toContain(provider);
  });

  it("links a resolved attestor and indexable issuer to /entities/[slug]/ alongside the external reserves report", () => {
    const { rerender } = render(
      <KeyLinksCard
        meta={{
          ...meta,
          id: "usdt-tether",
          attestorEntityId: "deloitte-and-touche-llp",
          issuerEntities: [{ id: "tether-international-sa-de-cv", displayName: "Tether International" }],
        }}
      />,
    );
    const entityLink = screen.getByRole("link", { name: "Deloitte" });
    expect(entityLink.getAttribute("href")).toMatch(/^\/entities\/deloitte-and-touche-llp\/?$/);
    expect(screen.getByRole("link", { name: /Tether International/ }).getAttribute("href")).toMatch(/^\/entities\/tether-international-sa-de-cv\/?$/);
    expect(reservesHref()).toBe("https://example.com/reserves");

    rerender(<KeyLinksCard meta={{ ...meta, attestorEntityId: undefined, issuerEntities: undefined }} />);
    expect(screen.queryByRole("link", { name: "Deloitte" })).toBeNull();
    expect(screen.getByText("Independent Report by Deloitte")).toBeTruthy();
    expect(reservesHref()).toBe("https://example.com/reserves");
  });
});
