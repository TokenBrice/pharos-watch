import { describe, expect, it, vi } from "vitest";
import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import {
  buildPreLaunchStablecoinJsonLd,
  buildStablecoinBreadcrumbItems,
  buildStablecoinDatasetJsonLd,
} from "@/lib/stablecoin-detail-json-ld";

vi.mock("@shared/lib/stablecoins/registry", () => ({
  TRACKED_META_BY_ID: new Map([["usdc-circle", { symbol: "USDC" }]]),
}));

vi.mock("@/lib/peg-landing", () => ({
  buildPegLandingUrl: (peg: string) => (peg === "USD" ? "/stablecoins/usd/" : null),
}));

describe("buildStablecoinDatasetJsonLd", () => {
  it("omits dateModified unless an explicit source date is provided", () => {
    const coin = makeStablecoinMeta();
    const withoutDate = buildStablecoinDatasetJsonLd(coin);
    const withDate = buildStablecoinDatasetJsonLd(coin, { dateModified: "2026-05-13T00:00:00.000Z" });

    expect(withoutDate).not.toHaveProperty("dateModified");
    expect(withDate.dateModified).toBe("2026-05-13T00:00:00.000Z");
  });

  it("describes an active tokenized fund as a fund profile, never a stablecoin", () => {
    const jsonLd = buildStablecoinDatasetJsonLd(makeStablecoinMeta({ id: "buidl-blackrock", name: "BlackRock USD Fund", symbol: "BUIDL" }));
    expect(jsonLd.name).toBe("BlackRock USD Fund Tokenized Fund Profile");
    expect(jsonLd.description).toContain("tokenized fund");
    expect(jsonLd.description).toContain("not a stablecoin and carries no Safety Score");
    expect(jsonLd.keywords).not.toContain("stablecoin");
  });

  it("denominates a non-NAV fund record in its currency", async () => {
    const { TRACKED_META_BY_ID } = await vi.importActual<typeof import("@shared/lib/stablecoins/registry")>("@shared/lib/stablecoins/registry");
    expect(buildStablecoinDatasetJsonLd(TRACKED_META_BY_ID.get("buidl-blackrock")!).description)
      .toContain("(BUIDL), a Centralized (CeFi) Real-World Asset Backed tokenized fund denominated in US Dollar. Pharos");
  });

  it("emits each ISIN as a PropertyValue on the coin entity only", () => {
    const contracts = Array.from({ length: 10 }, (_, i) => ({ chain: `c${i}`, address: `0x${i}` }));
    const coin = makeStablecoinMeta({ identifiers: { isin: ["FR0014015LD3"], wikidata: "Q1" }, contracts, genius: { issuerEntity: "Pax N.A." } } as never);
    const jsonLd = buildStablecoinDatasetJsonLd(coin);
    const about = jsonLd.about as Record<string, unknown>;
    const isinIdentifier = { "@type": "PropertyValue", propertyID: "ISIN", value: "FR0014015LD3" };

    expect(jsonLd.keywords).toContain(isinIdentifier.value);
    expect(jsonLd.about.identifier).toContainEqual(isinIdentifier);
    expect(jsonLd.identifier).not.toContainEqual(isinIdentifier);
    expect(JSON.stringify(about).match(/contract:/g)).toHaveLength(8);
    expect(JSON.stringify(jsonLd.identifier)).not.toContain("contract:");
    expect(about).toMatchObject({ sameAs: ["https://www.wikidata.org/wiki/Q1"], disambiguatingDescription: "TEST issued by Pax N.A." });
    expect(jsonLd.mentions).toMatchObject([{ "@type": "Organization", name: "Pax N.A." }]);
    expect(JSON.stringify(buildStablecoinDatasetJsonLd(makeStablecoinMeta()))).not.toContain('"ISIN"');
  });

  it.each([undefined, "quarantined", "delisted"] as const)(
    "declares a raster logo as image and mainEntityOfPage.primaryImageOfPage without Dataset.isPartOf (status %s)",
    (status) => {
      const coin = makeStablecoinMeta({ status });
      const jsonLd = buildStablecoinDatasetJsonLd(coin, { logoPath: "/logos/coin.png" });
      const logoUrl = "https://pharos.watch/logos/coin.png";

      expect(jsonLd.image).toBe(logoUrl);
      expect(jsonLd).not.toHaveProperty("isPartOf");
      expect(jsonLd.mainEntityOfPage).toMatchObject({
        "@type": "WebPage",
        url: jsonLd.url,
        mainEntity: { "@id": `${jsonLd.url}#stablecoin` },
        primaryImageOfPage: { "@type": "ImageObject", contentUrl: logoUrl },
      });
    },
  );

  it("replaces .svg logos with raster PNG fallbacks in Dataset and pre-launch JSON-LD", () => {
    const usdt = buildStablecoinDatasetJsonLd(
      makeStablecoinMeta({ id: "usdt-tether", name: "Tether", symbol: "USDT" }),
      { logoPath: "/logos/1-usdt.svg" },
    );
    expect(usdt.image).toMatch(/^https:\/\/pharos\.watch\/og\/v2\/image-[a-f0-9]+\.png$/);
    expect(usdt.mainEntityOfPage).toMatchObject({
      primaryImageOfPage: { contentUrl: usdt.image },
    });

    const synthetic = buildStablecoinDatasetJsonLd(makeStablecoinMeta(), { logoPath: "/logos/coin.svg" });
    expect(synthetic.image).toBe("https://pharos.watch/pharos-mark.png");

    const [preLaunchPage, preLaunchThing] = buildPreLaunchStablecoinJsonLd(
      makeStablecoinMeta({ status: "pre-launch" }),
      { logoPath: "/logos/coin.svg" },
    );
    expect(preLaunchThing).toMatchObject({ image: "https://pharos.watch/pharos-mark.png" });
    expect(preLaunchPage).toMatchObject({
      primaryImageOfPage: { contentUrl: "https://pharos.watch/pharos-mark.png" },
    });
  });

  it("keeps the WebPage imageless when the coin has no logo", () => {
    const jsonLd = buildStablecoinDatasetJsonLd(makeStablecoinMeta());
    expect(jsonLd).not.toHaveProperty("isPartOf");
    expect(jsonLd.mainEntityOfPage).not.toHaveProperty("primaryImageOfPage");
    expect(jsonLd).not.toHaveProperty("image");
  });

  it("limits the asset sameAs to provider identity URLs, never catalog links", () => {
    const links = [
      { label: "Website", url: "https://tether.to/" },
      { label: "Transparency", url: "https://tether.to/en/transparency/?tab=reports" },
      { label: "USDT0", url: "https://usdt0.to/" },
    ];
    const coin = makeStablecoinMeta({
      id: "usdt-tether",
      name: "Tether",
      symbol: "USDT",
      geckoId: "tether",
      llamaId: "1",
      cmcSlug: "tether",
      links,
      proofOfReserves: { type: "attestation", url: "https://tether.to/en/transparency" },
    });
    const jsonLd = buildStablecoinDatasetJsonLd(coin);
    const about = jsonLd.about as Record<string, unknown>;

    expect(about.sameAs).toEqual([
      "https://www.coingecko.com/en/coins/tether",
      "https://defillama.com/stablecoin/1",
      "https://coinmarketcap.com/currencies/tether/",
    ]);
    for (const link of links) expect(about.sameAs).not.toContain(link.url);
    // Dataset identity stays the Pharos landing page and the catalog links remain source data.
    expect(jsonLd.sameAs).toEqual([jsonLd.url]);
    expect(coin.links).toEqual(links);
    expect(jsonLd.citation).toEqual(["https://tether.to/en/transparency"]);
    expect(jsonLd.license).toBe("https://creativecommons.org/licenses/by/4.0/");
    // The full Organization ships once from the root layout; Datasets carry its summary.
    expect(jsonLd.creator).toEqual({ "@type": "Organization", "@id": "https://pharos.watch#organization", name: expect.any(String), url: "https://pharos.watch/" });
    expect(jsonLd.publisher).toEqual(jsonLd.creator);
    expect(jsonLd.distribution).toMatchObject([{ contentUrl: `${jsonLd.url}index.md` }]);
    expect(about["@id"]).toBe(`${jsonLd.url}#stablecoin`);
  });

  it.each([["usdt-tether", 0, 1], ["susdt-spark", 0, 1], ["buidl-blackrock", 0, 0], ["wylds-hastra", 0, 0], ["usdt-tether", "frozen", 0],
    ["usdt-tether", "pre-launch", 0], ["usdt-tether", "quarantined", 0], ["usdt-tether", "delisted", 0]] as const)("Q55582088: %s %s", (id, status, eligible) => {
    const coin = makeStablecoinMeta({ id, status: status || undefined });
    expect("additionalType" in (status === "pre-launch" ? buildPreLaunchStablecoinJsonLd(coin)[1] : buildStablecoinDatasetJsonLd(coin).about)).toBe(!!eligible);
  });

  it.each([["MakerDAO / Sky Protocol governance", "", []], ["Monerium hf", "Monerium ehf", ["Monerium hf"]],
    ["Paxos Digital Singapore Pte. Ltd.", "Paxos Issuance Europe Oy", ["Paxos Digital Singapore Pte. Ltd.", "Paxos Issuance Europe Oy"]]])(
    "issuers: %s + %s", (issuerEntity, authorizedEntity, names) => {
      const jsonLd = buildStablecoinDatasetJsonLd(makeStablecoinMeta({ genius: { issuerEntity }, mica: authorizedEntity ? { status: "authorized", authorizedEntity } : undefined } as never));
      expect([jsonLd.mentions?.map((n) => n.name) ?? [], jsonLd.about.disambiguatingDescription])
        .toEqual([names, names.length ? `TEST issued by ${names.join(" and ")}.` : undefined]);
    });

  it("omits the Thing sameAs when no provider identity exists, keeping Dataset identity", () => {
    const links = [{ label: "Website", url: "https://example.com/" }];
    const coin = makeStablecoinMeta({ id: "bare-coin", links });
    const jsonLd = buildStablecoinDatasetJsonLd(coin);
    expect(jsonLd.about).not.toHaveProperty("sameAs");
    expect(jsonLd.sameAs).toEqual([jsonLd.url]);
    expect(coin.links).toEqual(links);

    const [, preLaunchThing] = buildPreLaunchStablecoinJsonLd(makeStablecoinMeta({
      id: "bare-pre-launch",
      status: "pre-launch",
      links,
    }));
    expect(preLaunchThing).not.toHaveProperty("sameAs");
  });
});

describe("buildPreLaunchStablecoinJsonLd", () => {
  it("dates the WebPage by its newest day-precision milestone", () => {
    const coin = makeStablecoinMeta({
      status: "pre-launch",
      milestones: [
        { date: "2026-08-12", type: "milestone", title: "Beta" },
        { date: "2026-10", type: "milestone", title: "Fuzzy month" },
        { date: "2026-10-16", type: "announcement", title: "Update" },
      ],
    });
    expect(buildPreLaunchStablecoinJsonLd(coin)[0]).toHaveProperty("dateModified", "2026-10-16");
    expect(buildPreLaunchStablecoinJsonLd(makeStablecoinMeta({ status: "pre-launch" }))[0]).not.toHaveProperty("dateModified");
  });

  it("drops planned and begin-after-launch copy for a launched row", () => {
    const [webPage] = buildPreLaunchStablecoinJsonLd(makeStablecoinMeta({
      status: "pre-launch",
      launchPhase: "launched",
      launchDate: "2026-10-15",
    }));
    expect(webPage.name).toMatch(/Stablecoin Status & Tracking$/);
    expect(webPage.description).toContain("launched Oct 15, 2026");
    expect(webPage.description).toContain("unavailable, not zero");
    expect(webPage.description).not.toMatch(/Planned|begin only after launch|Pre-launch/);
  });

  it("declares the logo on the WebPage and the stablecoin Thing", () => {
    const [webPage, thing] = buildPreLaunchStablecoinJsonLd(
      makeStablecoinMeta({ status: "pre-launch" }),
      { logoPath: "/logos/coin.png" },
    );

    expect(webPage).toMatchObject({
      "@type": "WebPage",
      primaryImageOfPage: { "@type": "ImageObject", contentUrl: "https://pharos.watch/logos/coin.png" },
    });
    expect(webPage).toHaveProperty("url");
    expect(thing).toMatchObject({ "@type": "Thing", image: "https://pharos.watch/logos/coin.png" });
  });

  it("uses only provider identity URLs on the pre-launch Thing", () => {
    const [, thing] = buildPreLaunchStablecoinJsonLd(makeStablecoinMeta({
      status: "pre-launch",
      geckoId: "tether",
      links: [
        { label: "Website", url: "https://tether.to/" },
        { label: "USDT0", url: "https://usdt0.to/" },
      ],
    }));
    expect((thing as { sameAs?: string[] }).sameAs).toEqual(["https://www.coingecko.com/en/coins/tether"]);
  });
});

describe("buildStablecoinBreadcrumbItems", () => {
  it.each([undefined, "frozen", "quarantined", "delisted"] as const)(
    "puts the peg hub in the middle crumb (status %s)",
    (status) => {
      const coin = makeStablecoinMeta({ status });
      expect(buildStablecoinBreadcrumbItems(coin)[1]).toEqual({ name: "US Dollar Stablecoins", url: "/stablecoins/usd/" });
    },
  );

  it("falls back to the Stablecoins index without a built peg hub, and keeps Upcoming for pre-launch", () => {
    const base = makeStablecoinMeta();
    const noHub = makeStablecoinMeta({ flags: { ...base.flags, pegCurrency: "HKD" } });
    expect(buildStablecoinBreadcrumbItems(noHub)[1]).toEqual({ name: "Stablecoins", url: "/stablecoins/" });
    expect(buildStablecoinBreadcrumbItems(makeStablecoinMeta({ status: "pre-launch" }))[1])
      .toEqual({ name: "Upcoming", url: "/upcoming/" });
    expect(buildStablecoinBreadcrumbItems(base)).toHaveLength(3);
    expect(buildStablecoinBreadcrumbItems(base)[2].name).toBe(`${base.name} (${base.symbol})`);
  });

  it("names a launched-awaiting-data profile's published phase, not Upcoming", () => {
    const launched = makeStablecoinMeta({ status: "pre-launch", launchPhase: "launched" });
    expect(buildStablecoinBreadcrumbItems(launched)[1]).toEqual({
      name: "Launched – awaiting data",
      url: "/upcoming/",
    });
  });
});
