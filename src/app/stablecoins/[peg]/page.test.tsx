// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { classifySupplyAmountCoverage, parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { getRelatedPegHubs, PEG_HUB_PAGES, PEG_TAXONOMY_PAGES, PEG_TAXONOMY_PAGE_BY_SLUG, PRE_LAUNCH_PEG_TAXONOMY_PAGES } from "@/lib/peg-taxonomy";
import { buildPegAtAGlanceRows } from "@/lib/peg-hub-content";
import PegPage from "./page";

vi.mock("./client", () => ({
  PegLandingClient: ({ pegCurrency }: { pegCurrency: string }) => <div data-testid="peg-client">peg client {pegCurrency}</div>,
}));

const renderPeg = async (peg: string) => renderToStaticMarkup(await PegPage({ params: Promise.resolve({ peg }) }));
const atAGlanceCap = () => {
  const usd = PEG_TAXONOMY_PAGE_BY_SLUG.get("usd")!;
  return buildPegAtAGlanceRows(usd.value, usd.coins).rows.length;
};

describe("PegPage", () => {
  it("renders currency-specific context, top coins, and conversion links", async () => {
    const page = PEG_TAXONOMY_PAGE_BY_SLUG.get("usd")!;
    const html = await renderPeg("usd");
    expect(html).toContain("USD pegs are the deepest settlement layer");
    expect(html).toContain(`Pharos currently maps ${page.coins.length} tracked stablecoins`);
    for (const coin of page.topCoins) expect(html).toContain(`${coin.name} (${coin.symbol})`);
    for (const text of [`${page.shortLabel} risk review starts with`, "Compare leaders", ">Alerts<", "peg client USD"]) {
      expect(html).toContain(text);
    }
  });

  it("leads with a one-line deck and the live table, folding the intro and directory below", async () => {
    const page = PEG_TAXONOMY_PAGE_BY_SLUG.get("usd")!;
    const html = await renderPeg("usd");
    expect(html).toContain(page.description);
    expect(html).toContain(`About ${page.shortLabel} stablecoins`);
    expect(html.indexOf("USD pegs are the deepest settlement layer")).toBeGreaterThan(html.indexOf("<details"));
    expect(html.indexOf("peg client USD")).toBeLessThan(html.indexOf("Stablecoin directory"));
    expect(html.split("USD pegs are the deepest settlement layer").length - 1).toBe(1);
  });

  it("uses compact titles with currency codes and singles out one-coin hubs", () => {
    const eur = PEG_TAXONOMY_PAGE_BY_SLUG.get("eur")!;
    expect(eur.title).toBe(`Euro (EUR) Stablecoins: ${eur.coins.length} Tracked`);
    for (const metal of ["Gold", "Silver"]) expect(PEG_TAXONOMY_PAGE_BY_SLUG.get(metal.toLowerCase())?.title).toBe(`${metal} Stablecoins and Tokenized ${metal}`);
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
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("h1")?.textContent).toBe(eur.title);
    const table = doc.querySelector('table[aria-labelledby="peg-at-a-glance"]');
    expect(table?.textContent).toContain("MiCA status");
    for (const label of ["Dated supply rank", "Safety Score", "Reserve evidence"]) expect(table?.textContent).toContain(label);
    expect(table?.querySelectorAll("tbody tr").length).toBe(Math.min(eur.coins.length, cap));
    expect(table?.textContent).not.toMatch(/\$\d/);
    const upcoming = doc.getElementById("peg-upcoming")?.closest("section");
    expect(eur.upcomingCoins.length).toBeGreaterThan(0);
    for (const c of eur.upcomingCoins) expect(upcoming?.querySelector(`a[href^="/stablecoin/${c.id}"]`), c.id).not.toBeNull();
    const pairs = doc.getElementById("peg-comparisons")?.closest("section");
    expect([...(pairs?.querySelectorAll("li a") ?? [])].map((l) => l.textContent).sort()).toEqual(["EURC vs EUR0", "EURC vs EURCV", "EURC vs EURE", "EURC vs EURS"]);
    expect(doc.getElementById("peg-former")?.closest("section")?.querySelectorAll("li").length).toBeGreaterThan(0);
    expect(html.indexOf("peg client EUR")).toBeLessThan(html.indexOf("peg-at-a-glance"));
    expect(eur.coins.length).toBeLessThanOrEqual(cap);
    expect(html).not.toContain("Stablecoin directory");
    expect(html).toContain("Swipe sideways for more columns");
    const faq = [...doc.querySelectorAll('script[type="application/ld+json"]')].map((s) => JSON.parse(s.textContent ?? "{}")).find((i) => i["@type"] === "FAQPage");
    expect(faq?.mainEntity).toHaveLength(3);
    expect(faq.mainEntity.slice(1).every((e: { name: string }) => e.name.includes(eur.shortLabel))).toBe(true);
    expect(doc.getElementById("peg-at-a-glance-editions")?.textContent).toContain("A reserve evidence dash");
    const answers = [...doc.querySelectorAll("section details p")].map((p) => p.textContent);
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
    const doc = new DOMParser().parseFromString(await renderPeg("usd"), "text/html");
    const directory = [...doc.querySelectorAll("h2")].find((h2) => h2.textContent === "Stablecoin directory")?.closest("section");
    expect(usd.coins.length).toBeGreaterThan(cap);
    expect(directory?.textContent).toContain(`Browse the other ${usd.coins.length - cap} tracked ${usd.shortLabel} stablecoins`);
    const linked = new Set([...(directory?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href")));
    expect(linked.size).toBe(usd.coins.length - cap);
    const displayed = new Set(buildPegAtAGlanceRows(usd.value, usd.coins).rows.map((r) => r.id));
    expect(linked).toEqual(new Set(usd.coins.filter((c) => !displayed.has(c.id)).map((c) => `/stablecoin/${c.id}`)));
  });

  it("links every peg hub from peers and dates MYRC’s reserve evidence", async () => {
    const html = await renderPeg("usd");
    expect(html).toContain("More stablecoin hubs");
    expect(html).not.toContain("tracked coins</span>");
    const inbound = PEG_HUB_PAGES.flatMap(getRelatedPegHubs);
    for (const page of PEG_HUB_PAGES) expect(inbound, page.slug).toContain(page);
    for (const slug of ["usd", "eur", "gold"]) expect(inbound.filter((p) => p.slug === slug).length).toBeGreaterThan(1);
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
    const preLaunchIntros: Record<string, string> = {
      pln: "Polish zloty stablecoins target one PLN per token. These profiles cover reserve plans and launch progress for projects awaiting active market tracking",
      aed: "UAE dirham stablecoins target one AED per token. These profiles cover planned launches and tokens already issued but still awaiting active market tracking",
    };
    expect(PRE_LAUNCH_PEG_TAXONOMY_PAGES.map((p) => p.slug)).toEqual(expect.arrayContaining(["pln", "aed"]));
    for (const page of PRE_LAUNCH_PEG_TAXONOMY_PAGES) {
      expect(page.preLaunchOnly).toBe(true);
      expect(page.coins).toEqual(page.upcomingCoins.filter((c) => c.launchPhase !== "launched"));
      expect(page.title).toContain(`${page.coins.length} Upcoming`);
      expect(page.title, page.slug).not.toContain("Ranked by Risk");
      expect(PEG_TAXONOMY_PAGES.some((a) => a.slug === page.slug)).toBe(false);
      const html = await renderPeg(page.slug);
      expect(html).toContain(page.intro);
      if (preLaunchIntros[page.slug]) expect(html).toContain(preLaunchIntros[page.slug]);
      expect(html).not.toMatch(/1 announced projects|peg client|Compare leaders|live table above|Stablecoin directory|How to use this directory/);
      const doc = new DOMParser().parseFromString(html, "text/html");
      const schema = [...doc.querySelectorAll('script[type="application/ld+json"]')].flatMap((s) => JSON.parse(s.textContent!)).find((n) => n["@type"] === "ItemList");
      expect(schema.numberOfItems).toBe(page.upcomingCoins.length);
      for (const c of page.upcomingCoins) {
        expect(JSON.stringify(schema.itemListElement)).toContain(`/stablecoin/${c.id}/`);
        const list = c.launchPhase === "launched" ? doc.getElementById("peg-launched") : doc.getElementById("peg-upcoming")?.parentElement;
        expect(list?.nextElementSibling?.querySelector(`a[href^="/stablecoin/${c.id}"]`), c.id).toBeTruthy();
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
