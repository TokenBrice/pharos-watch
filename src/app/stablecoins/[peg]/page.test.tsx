// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { classifySupplyAmountCoverage, parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import {
  getRelatedPegHubs,
  PEG_HUB_PAGES,
  PEG_TAXONOMY_PAGES,
  PEG_TAXONOMY_PAGE_BY_SLUG,
  PRE_LAUNCH_PEG_TAXONOMY_PAGES,
} from "@/lib/peg-taxonomy";
import { buildPegAtAGlanceRows } from "@/lib/peg-hub-content";
import PegPage from "./page";

vi.mock("./client", () => ({
  PegLandingClient: ({ pegCurrency }: { pegCurrency: string }) => (
    <div data-testid="peg-client">peg client {pegCurrency}</div>
  ),
}));

async function renderPeg(peg: string) {
  return renderToStaticMarkup(await PegPage({ params: Promise.resolve({ peg }) }));
}

function atAGlanceCap() {
  const usd = PEG_TAXONOMY_PAGE_BY_SLUG.get("usd")!;
  return buildPegAtAGlanceRows(usd.value, usd.coins).rows.length;
}

describe("PegPage", () => {
  it("renders currency-specific context, top coins, and conversion links", async () => {
    const page = PEG_TAXONOMY_PAGE_BY_SLUG.get("usd")!;
    const html = await renderPeg("usd");

    expect(html).toContain("USD pegs are the deepest settlement layer");
    expect(html).toContain(`Pharos currently maps ${page.coins.length} tracked stablecoins`);
    for (const coin of page.topCoins) {
      expect(html).toContain(`${coin.name} (${coin.symbol})`);
    }
    expect(html).toContain(`${page.shortLabel} risk review starts with`);
    expect(html).toContain("Compare leaders");
    expect(html).toContain(">Alerts<");
    expect(html).toContain("peg client USD");
  });

  it("leads with a one-line deck and the live table, folding the intro and directory below", async () => {
    const page = PEG_TAXONOMY_PAGE_BY_SLUG.get("usd")!;
    const html = await renderPeg("usd");

    expect(html).toContain(page.description);
    expect(html).toContain(`About ${page.shortLabel} stablecoins`);
    const detailsStart = html.indexOf("<details");
    expect(html.indexOf("USD pegs are the deepest settlement layer")).toBeGreaterThan(detailsStart);
    expect(html.indexOf("peg client USD")).toBeLessThan(html.indexOf("Stablecoin directory"));
    // The authored market context appears once, not again in the directory blurb.
    expect(html.split("USD pegs are the deepest settlement layer").length - 1).toBe(1);
  });

  it("uses compact titles with currency codes and singles out one-coin hubs", () => {
    const eur = PEG_TAXONOMY_PAGE_BY_SLUG.get("eur")!;
    expect(eur.title).toBe(`Euro (EUR) Stablecoins: ${eur.coins.length} Tracked`);
    for (const metal of ["Gold", "Silver"]) {
      expect(PEG_TAXONOMY_PAGE_BY_SLUG.get(metal.toLowerCase())?.title).toBe(`${metal} Stablecoins and Tokenized ${metal}`);
    }
    for (const page of PEG_HUB_PAGES) {
      if (!page.preLaunchOnly && page.coins.length === 1) expect(page.title.startsWith(`${page.coins[0].symbol}: `)).toBe(true);
      expect(page.title.length, page.slug).toBeLessThanOrEqual(51);
      expect(page.description.length, page.slug).toBeGreaterThanOrEqual(110);
      expect(page.description.length, page.slug).toBeLessThanOrEqual(180);
    }
  });

  it("renders the dated at-a-glance table, upcoming and former lists on a currency hub", async () => {
    const cap = atAGlanceCap();
    const eur = PEG_TAXONOMY_PAGE_BY_SLUG.get("eur")!;
    const html = await renderPeg("eur");
    const document = new DOMParser().parseFromString(html, "text/html");

    expect(document.querySelector("h1")?.textContent).toBe(eur.title);
    const table = document.querySelector('table[aria-labelledby="peg-at-a-glance"]');
    expect(table?.textContent).toContain("MiCA status");
    for (const label of ["Dated supply rank", "Safety Score", "Reserve evidence"]) expect(table?.textContent).toContain(label);
    expect(table?.querySelectorAll("tbody tr").length).toBe(Math.min(eur.coins.length, cap));
    expect(table?.textContent).not.toMatch(/\$\d/);

    const upcoming = document.getElementById("peg-upcoming")?.closest("section");
    expect(eur.upcomingCoins.length).toBeGreaterThan(0);
    for (const coin of eur.upcomingCoins) {
      expect(upcoming?.querySelector(`a[href^="/stablecoin/${coin.id}"]`), coin.id).not.toBeNull();
    }
    const pairs = document.getElementById("peg-comparisons")?.closest("section");
    expect([...(pairs?.querySelectorAll("li a") ?? [])].map((link) => link.textContent).sort())
      .toEqual(["EURC vs EUR0", "EURC vs EURCV", "EURC vs EURE", "EURC vs EURS"]);
    const former = document.getElementById("peg-former")?.closest("section");
    expect(former?.querySelectorAll("li").length).toBeGreaterThan(0);
    expect(html.indexOf("peg client EUR")).toBeLessThan(html.indexOf("peg-at-a-glance"));
    // The table already links every member, so the chip directory is omitted rather than repeated.
    expect(eur.coins.length).toBeLessThanOrEqual(cap);
    expect(html).not.toContain("Stablecoin directory");
    expect(html).toContain("Swipe sideways for more columns");
    const faq = [...document.querySelectorAll('script[type="application/ld+json"]')]
      .map((script) => JSON.parse(script.textContent ?? "{}")).find((item) => item["@type"] === "FAQPage");
    expect(faq?.mainEntity).toHaveLength(3);
    expect(faq.mainEntity.slice(1).every((entry: { name: string }) => entry.name.includes(eur.shortLabel))).toBe(true);
    expect(document.getElementById("peg-at-a-glance-editions")?.textContent).toContain("A reserve evidence dash");
    const answers = [...document.querySelectorAll("section details p")].map((p) => p.textContent);
    for (const entry of faq.mainEntity) expect(answers).toContain(entry.acceptedAnswer.text);
  });

  it.each(["usd", "brl"])("ranks the full %s cohort by comparable supply joined on ID", (slug) => {
    const page = PEG_TAXONOMY_PAGE_BY_SLUG.get(slug)!;
    const snapshot = PUBLIC_DATASET_CURRENT_EXPORTS["top-stablecoins"];
    const amounts = new Map(snapshot.rows.filter((row) => row.circulatingUsd !== null
      && classifySupplyAmountCoverage(parseSupplyObservationProvenance(row.supplyProvenance).provenance) === "complete")
      .map((row) => [row.id, row.circulatingUsd!]));
    const ranked = page.coins.filter((coin) => amounts.has(coin.id))
      .sort((a, b) => amounts.get(b.id)! - amounts.get(a.id)!);
    const table = buildPegAtAGlanceRows(page.value, page.coins);
    expect(table.supplyAsOfISO).toBe(snapshot._meta.asOfISO);
    expect(table.comparableCount).toBe(ranked.length);
    expect(table.rows.map((row) => [row.id, row.supplyRank])).toEqual([
      ...ranked.map((coin, i) => [coin.id, i + 1]),
      ...page.coins.filter((coin) => !amounts.has(coin.id)).map((coin) => [coin.id, null]),
    ].slice(0, 24));
  });

  it("keeps tokenized funds out of the MXN cohort and links them from a labelled footnote", async () => {
    const mxn = PEG_TAXONOMY_PAGE_BY_SLUG.get("mxn")!;
    expect(mxn.coins.length).toBeGreaterThan(0);
    expect(mxn.trackedFunds.length).toBeGreaterThan(0);
    const html = await renderPeg("mxn");
    const footnote = html.match(/Tracked tokenized funds on the Mexican Peso peg, excluded from this stablecoin cohort[^]*?<\/p>/)?.[0];
    for (const fund of mxn.trackedFunds) {
      expect(mxn.coins.some((coin) => coin.id === fund.id)).toBe(false);
      expect(footnote).toContain(`href="/stablecoin/${fund.id}`);
    }
  });

  it("limits the USD chip directory to members past the at-a-glance table", async () => {
    const cap = atAGlanceCap();
    const usd = PEG_TAXONOMY_PAGE_BY_SLUG.get("usd")!;
    const html = await renderPeg("usd");
    const document = new DOMParser().parseFromString(html, "text/html");
    const directory = Array.from(document.querySelectorAll("h2")).find((h2) => h2.textContent === "Stablecoin directory")
      ?.closest("section");

    expect(usd.coins.length).toBeGreaterThan(cap);
    expect(directory?.textContent).toContain(`Browse the other ${usd.coins.length - cap} tracked ${usd.shortLabel} stablecoins`);
    const linked = new Set(Array.from(directory?.querySelectorAll("a") ?? []).map((a) => a.getAttribute("href")));
    expect(linked.size).toBe(usd.coins.length - cap);
    const displayed = new Set(buildPegAtAGlanceRows(usd.value, usd.coins).rows.map((row) => row.id));
    expect(linked).toEqual(new Set(usd.coins.filter((coin) => !displayed.has(coin.id)).map((coin) => `/stablecoin/${coin.id}`)));
  });

  it("links every peg hub from peers and dates MYRC’s reserve evidence", async () => {
    const html = await renderPeg("usd");
    expect(html).toContain("More stablecoin hubs");
    expect(html).not.toContain("tracked coins</span>");
    const inbound = PEG_HUB_PAGES.flatMap(getRelatedPegHubs);
    for (const page of PEG_HUB_PAGES) expect(inbound, page.slug).toContain(page);
    for (const slug of ["usd", "eur", "gold"]) {
      expect(inbound.filter((page) => page.slug === slug).length).toBeGreaterThan(1);
    }
    expect(PEG_TAXONOMY_PAGE_BY_SLUG.get("myr")?.intro).toContain("October 2026 reserve examination");
  });

  it("links the three BRL exits to their sources and the live comparison", async () => {
    const html = await renderPeg("brl");
    const block = new DOMParser().parseFromString(html, "text/html").getElementById("brl-comparison")?.closest("section");
    expect(block?.textContent).toContain("wBRL vs BRZ vs BRL1");
    expect(block?.querySelectorAll('a[href^="https://"]')).toHaveLength(3);
    expect(block?.querySelector('a[href$="#coins=wbrl-ripio,brz-transfero,brl1-brl1"]')).not.toBeNull();
  });

  it("counts only future launches and links launched projects separately", async () => {
    for (const page of PRE_LAUNCH_PEG_TAXONOMY_PAGES) {
      expect(page.preLaunchOnly).toBe(true);
      expect(page.coins).toEqual(page.upcomingCoins.filter((coin) => coin.launchPhase !== "launched"));
      expect(page.title).toContain(`${page.coins.length} Upcoming`);
      expect(page.title, page.slug).not.toContain("Ranked by Risk");
      expect(PEG_TAXONOMY_PAGES.some((active) => active.slug === page.slug)).toBe(false);

      const html = await renderPeg(page.slug);
      expect(html).not.toMatch(/1 announced projects|peg client|Compare leaders|live table above|Stablecoin directory|How to use this directory/);
      const doc = new DOMParser().parseFromString(html, "text/html");
      const schema = [...doc.querySelectorAll('script[type="application/ld+json"]')]
        .flatMap((script) => JSON.parse(script.textContent!)).find((n) => n["@type"] === "ItemList");
      expect(schema.numberOfItems).toBe(page.upcomingCoins.length);
      for (const coin of page.upcomingCoins) {
        expect(JSON.stringify(schema.itemListElement)).toContain(`/stablecoin/${coin.id}/`);
        const list = coin.launchPhase === "launched" ? doc.getElementById("peg-launched") : doc.getElementById("peg-upcoming")?.parentElement;
        expect(list?.nextElementSibling?.querySelector(`a[href^="/stablecoin/${coin.id}"]`), coin.id).toBeTruthy();
      }
    }
  });

  it("omits target dates after all launches", async () => {
    const p = PEG_TAXONOMY_PAGE_BY_SLUG.get("hkd")!;
    vi.spyOn(PEG_TAXONOMY_PAGE_BY_SLUG, "get").mockReturnValueOnce({
      ...p, coins: [], topCoins: [], upcomingCoins: p.upcomingCoins.filter((c) => c.launchPhase === "launched"),
    });
    expect(await renderPeg("hkd")).not.toMatch(/0 announced|What do target launch/);
  });
});
