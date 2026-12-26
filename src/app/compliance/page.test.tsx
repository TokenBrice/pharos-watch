import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import CompliancePage, { metadata } from "./page";
import MicaCompliancePage from "./mica/page";
import GeniusActCompliancePage from "./genius-act/page";

vi.mock("./client", () => ({ ComplianceClient: () => <div data-testid="compliance-client" /> }));

describe("CompliancePage summary copy", () => {
  it("reports truthful in-scope MiCA share, GENIUS active signals, and folded methodology disclosure", () => {
    const html = renderToStaticMarkup(<CompliancePage />);

    expect(html).toContain("MiCA Authorized");
    expect(html).toMatch(/2027-01-08[\s\S]*2027-01-18[\s\S]*Regulatory Change Ledger/);
    const dates = [...html.matchAll(/<time dateTime="([\d-]+)"/g)].map((match) => match[1]);
    expect(dates).toHaveLength(8);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(html).toMatch(/\d+% of \d+ in-scope/);
    expect(html).toMatch(/of \d+ active stablecoins assessed for MiCA/);
    expect(html).toContain("GENIUS Active Signals");
    expect(html).toMatch(/href="\/compliance\/?\?regime=genius#data"/);
    expect(html).not.toMatch(/href="\/compliance\/?\?regime=genius&amp;status=[^"]+#data"/);
    for (const retired of ["Authorized share of active MiCA rows", "Assessed regime rows", "EU-assessed", "none is a legal approval"]) expect(html).not.toContain(retired);

    // Bounded server-owned regime summaries link into both dedicated hubs.
    expect(html).toMatch(/href="\/compliance\/mica\/?"[\s\S]*href="\/compliance\/genius-act\/?"/);
    expect(html).toMatch(/\d+ of \d+ in-scope active stablecoins hold MiCA authorization/);
    expect(html).toContain('<ul aria-label="MiCA-authorized stablecoins"');

    const detailsStart = html.indexOf("<details");
    expect(detailsStart).toBeGreaterThan(-1);
    expect(html.indexOf("How to read status")).toBeGreaterThan(detailsStart);
    expect(html.indexOf("GENIUS regime state")).toBeGreaterThan(detailsStart);

    const description = String(metadata.description);
    expect(description).toMatch(/of \d+ in-scope active stablecoins \(\d+ assessed\) hold MiCA authorization/);
    expect(metadata.title).toBe("Stablecoin Compliance Tracker: MiCA & GENIUS Act");
  });
});

describe("regime hubs", () => {
  const mica = renderToStaticMarkup(<MicaCompliancePage />);
  const genius = renderToStaticMarkup(<GeniusActCompliancePage />);

  it("pins white papers, Dataset URNs and GENIUS pathway bands", () => {
    for (const [id, url] of Object.entries({ eurq: "quantoz.com/resources", eurw: "Newrails%20EURW", eurcv: "2026/12/EURCV", usdcv: "2026/12/USDCV" })) {
      expect(/<a href="([^"]+)"[^>]*>White paper</.exec(mica.slice(mica.indexOf(`/stablecoin/${id}-`)))?.[1]).toContain(url);
    }
    for (const [slug, html] of [["mica", mica], ["genius-act", genius]]) {
      const dataset = JSON.parse(/ld\+json">(\{[^<]*"Dataset"[^<]*)</.exec(html)![1]!);
      expect(dataset).toMatchObject({ identifier: [{ value: `urn:pharos:dataset:compliance-${slug}` }], sameAs: expect.stringMatching(`/compliance/${slug}/$`) });
      expect("dateModified" in dataset).toBe(slug !== "mica");
    }
    expect(genius.slice(genius.indexOf("compliance-genius-watch"))).toMatch(/rowgroup"[^>]*>(?:IDI|Federal|State|Foreign|Pathway unresolved)/);
    expect(mica).toMatch(/href="\/entities\/[a-z0-9-]+\/?"/);
    expect(genius).toMatch(/href="\/entities\/[a-z0-9-]+\/?"/);
  });
});
