import { hasVolatileAmount } from "@shared/lib/metadata-copy";
import { describe, expect, it } from "vitest";
import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import { ACTIVE_IDS, TRACKED_META_BY_ID, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import {
  buildPageMetadata,
  composeDescription,
  getPageSocialPreview,
} from "@/lib/page-metadata";
import {
  ACTIVE_DESCRIPTION_HOOK,
  buildStablecoinDetailDescription,
  buildStablecoinDetailMetadata,
  getLatestDatedMilestoneDate,
  stripSymbolFromQualifier,
} from "@/lib/stablecoin-profile-metadata";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { isStablecoinTitleTreatment } from "@/lib/stablecoin-title-cohort";
import { formatFuzzyDate, isLaunchedAwaitingData } from "@/lib/pre-launch";

const TREATMENT_ID = "usdc-circle", CONTROL_ID = "usdt-tether";
const titleOf = (coin: StablecoinMeta) => buildStablecoinDetailMetadata(coin).title as string;
const descriptionOf = (coin: StablecoinMeta) => buildStablecoinDetailMetadata(coin).description as string;
const testCoin = (overrides: Partial<StablecoinMeta> = {}): StablecoinMeta =>
  makeStablecoinMeta({ id: CONTROL_ID, symbol: "TSTX", name: "Test Dollar", ...overrides });
const trackedCoin = (id: string): StablecoinMeta => TRACKED_META_BY_ID.get(id)!;

describe("composeDescription", () => {
  it("appends whole sentences in priority order and skips any that do not fit", () => {
    expect(composeDescription(["Alpha one.", `${"x".repeat(40)}.`, null, "Beta."], 20)).toBe("Alpha one. Beta.");
  });

  it("takes the first alternative of a part that fits", () => {
    expect(composeDescription([["A sentence that is too long.", "Short one."], "Tail."], 16)).toBe("Short one. Tail.");
  });

  it("cuts at a word boundary without an ellipsis only when nothing fits", () => {
    const description = composeDescription(["alpha beta gamma delta"], 15);
    expect(description).toBe("alpha beta");
    expect(description.endsWith("…")).toBe(false);
  });
});

describe("hasVolatileAmount", () => {
  it.each([
    "live in an institution-only beta with ~HK$527k circulating",
    "backed by ETH and BTC, with a 5M USDC PSM",
    "holding $1.2B in reserves",
    "the fund's AUM is reported monthly",
  ])("flags %j", (text) => {
    expect(hasVolatileAmount(text)).toBe(true);
  });

  it.each([
    "NAV-pegged to $1 and backed by U.S. Treasuries",
    "redeemable 1:1 for USD",
    "each token redeemable for 1 gram of 24K physical gold",
    "an SEC-registered fund with a stable $1.00 NAV",
  ])("keeps %j", (text) => {
    expect(hasVolatileAmount(text)).toBe(false);
  });
});

describe("active profile titles", () => {
  it("routes both former cohort arms to control after the revert", () => {
    expect(isStablecoinTitleTreatment(TREATMENT_ID)).toBe(false);
    expect(isStablecoinTitleTreatment(CONTROL_ID)).toBe(false);
  });

  it("keeps former treatment ids on the control title chain and honors curated brand", () => {
    expect(titleOf(testCoin({ id: TREATMENT_ID, brand: "Acme" }))).toBe("TSTX (Acme) Stablecoin Safety Score & Risk Profile");
    expect(titleOf(testCoin({ id: TREATMENT_ID, name: "Test Dollar Issued By A Long Name Trust" })))
      .toBe("TSTX Risk Profile: Peg, Liquidity & Safety");
    expect([
      titleOf(trackedCoin("usdc-circle")),
      titleOf(trackedCoin("usdg-paxos")),
      titleOf(trackedCoin("eurcv-societe-generale-forge")),
      titleOf(trackedCoin("gdlr-doma")),
    ]).toEqual([
      "USDC (Circle) Stablecoin Risk Profile",
      "USDG (Paxos) Stablecoin Safety Score & Risk Profile",
      "EURCV (SG-FORGE) Stablecoin Risk Profile",
      "GDLR (Doma) Stablecoin Safety Score & Risk Profile",
    ]);
  });

  it("keeps former treatment NAV tokens on the control title chain", () => {
    const nav = testCoin({ id: TREATMENT_ID, brand: "Acme", flags: { ...testCoin().flags, navToken: true } });
    expect(titleOf(nav)).toBe("TSTX (Acme) Stablecoin Safety Score & Risk Profile");
  });

  it("keeps the qualifier on shared tickers, mid-name repeats and strategy vaults", () => {
    expect(titleOf(testCoin({ id: TREATMENT_ID, symbol: "USDU", brand: "Acme" }))).toContain("USDU (Test Dollar)");
    const t = (id: string) => titleOf(trackedCoin(id)).split(":")[0];
    expect(["usdu-usdu-finance", "frax-frax", "gtusdcp-gauntlet", "pusd-polaris"].map(t)).toEqual(["USDU (USDU Finance) Stablecoin Risk Profile", "FRAX (Legacy Frax Dollar) Stablecoin Risk Profile", "gtUSDCp (Gauntlet USDC Prime)", "USDp Stablecoin (Polaris)"]);
  });

  it.each([
    { name: "Test Dollar", expected: "TSTX (Test Dollar) Stablecoin Risk Profile" },
    { name: "TSTX", brand: "Acme", expected: "TSTX (Acme) Stablecoin Safety Score & Risk Profile" },
    { name: "TSTX", expected: "TSTX Stablecoin Safety Score & Risk Profile" },
  ])("fits the control title for $name within the shorter budget ($expected)", ({ expected, ...coin }) => {
    expect(titleOf(testCoin(coin))).toBe(expected);
  });

  it.each([["Ethena USDe", "USDe", "Ethena"], ["COPM by Minteo", "COPM", "Minteo"], ["XO Cash", "XO", null], ["defi.money", "MONEY", "defi.money"], ["Legacy Frax Dollar", "FRAX", "Legacy Frax Dollar"]])(
    "strips ticker repeats from %s", (name, symbol, expected) => expect(stripSymbolFromQualifier(name, symbol)).toBe(expected));

  it("titles savings wrappers for the parent's yield, falling back to parent brand on shared tickers", () => {
    expect(titleOf(trackedCoin("susn-noon"))).toBe("sUSN (Noon): Staked USN Yield & Risk");
    expect(titleOf(trackedCoin("sdai-sky"))).toBe("sDAI (MakerDAO): DAI Savings Yield & Risk");
  });
});

describe("active profile descriptions", () => {

  it("never cuts a series, keeps facts beside a tighter hook, and names only verified attestors", () => {
    const d = (id: string) => descriptionOf(trackedCoin(id));
    expect(d("usx-solstice")).toContain("Treasuries, and delta-neutral hedged positions.");
      expect(d("frax-frax") + d("lisusd-lista")).toMatch(/liquidity\. Safety Score, reserves & freeze risk\..*PSM\. Safety Score & reserves\./);
    expect(d("usdt-tether")).toContain("short-term U.S. Treasuries.");
    expect(d("srusd-reservoir") + d("dusd-dialectic") + d("cadc-cad-coin") + d("euri-banking-circle")).not.toMatch(/RWA\.|entry\.|Trust\.|Ernst/);
  });

  it("withholds volatile market-amount claims from profile descriptions", () => {
    const volatile = descriptionOf(testCoin({ oneLiner: "TSTX is live with ~HK$527k circulating." }));
    expect(volatile).not.toMatch(/HK\$527k|\blive\b/i);
  });
});

describe("pre-launch metadata", () => {
  const milestones = [
    { date: "2026-09-01", type: "announcement", title: "Announced" },
    { date: "2026-10-05", type: "milestone", title: "Beta opened" },
    { date: "2026-11", type: "milestone", title: "Fuzzy month" },
  ] satisfies StablecoinMeta["milestones"];

  it("uses the phase-aware title ladder and keeps issuer brand before dropping it", () => {
    expect(titleOf(testCoin({ status: "pre-launch", launchPhase: "beta", brand: "Acme" })))
      .toBe("TSTX Stablecoin (Acme): Beta Access & Status");
    expect(titleOf(testCoin({ status: "pre-launch", launchPhase: "announced", name: "TSTX" })))
      .toBe("TSTX Stablecoin: Launch Date & Status");
    expect(titleOf(trackedCoin("rusd-revolut"))).toBe("USDR (Revolut USD Stablecoin): Launch Date & Status");
    expect(titleOf(trackedCoin("rgbp-revolut"))).toBe("GBPR (Revolut GBP Stablecoin): Launch Date & Status");
    expect(titleOf(trackedCoin("plnq-quantoz"))).toBe("PLNQ Stablecoin (Quantoz): Launch Date & Status");
    expect(titleOf(trackedCoin("hkd-hsbc"))).toBe("RCHKD (HSBC RedCoin): Launch Date & Status");
    expect(titleOf(trackedCoin("eur-qivalis"))).toBe("EURqi (Qivalis Euro): Beta Access & Status");
    expect(titleOf(trackedCoin("fiusd-sygnum"))).toBe("FIUSD (Sygnum FIUSD Liquidity Fund Token) Profile");
  });

  it("leads with the target and newest dated milestone without inferring dates", () => {
    const coin = testCoin({ status: "pre-launch", launchPhase: "announced", launchDate: "2026-08-01", oneLiner: "TSTX is Acme's planned dollar stablecoin.", milestones, expectedLaunchDate: "2026-Q4" });
    expect(getLatestDatedMilestoneDate(coin)).toBe("2026-10-05");
    expect(descriptionOf(coin)).toMatch(/^Target launch Q4 2026\. Latest milestone on Oct 5, 2026\. TSTX/);
    expect(descriptionOf(coin)).not.toContain("Aug");
    expect(descriptionOf(testCoin({ status: "pre-launch", oneLiner: "TSTX is planned." }))).toBe("TSTX is planned.");
  });

  it("titles a launched row for status, not launch intent, and drops the target", () => {
    const launched = testCoin({ status: "pre-launch", launchPhase: "launched", launchDate: "2026-10-05", expectedLaunchDate: "2026-Q3", oneLiner: "TSTX is Acme's dollar stablecoin.", milestones });
    expect(titleOf(launched)).toBe("TSTX Stablecoin (Test Dollar): Status & Tracking");
    expect(descriptionOf(launched)).toMatch(/^Launched Oct 5, 2026\. Tracking pending\. TSTX/);
    expect(descriptionOf(launched)).not.toContain("Q3");
    expect(descriptionOf(testCoin({ status: "pre-launch", launchPhase: "launched", launchDate: "2026-10-05" }))).not.toContain("pre-launch");
  });

  it("keeps launch dates and milestones inside the opening 140 characters", () => {
    for (const coin of TRACKED_STABLECOINS.filter((c) => c.status === "pre-launch")) {
      const opening = descriptionOf(coin).slice(0, 140);
      const launched = isLaunchedAwaitingData(coin);
      if (launched) expect(opening, coin.id).toMatch(/^Launched .*Tracking pending/);
      for (const date of [launched ? coin.launchDate : coin.expectedLaunchDate, getLatestDatedMilestoneDate(coin)]) {
        if (date) expect(opening, coin.id).toContain(formatFuzzyDate(date));
      }
    }
  });
});

describe("inactive profile metadata", () => {
  it("titles by identity and peg and leads with the clause-trimmed one-liner", () => {
    const jpysc = trackedCoin("jpysc-sbi-startale");
    expect(titleOf(jpysc)).toBe("JPYSC (SBI): Japanese Yen Token Profile & Status");
    expect(descriptionOf(jpysc)).toMatch(/closed-loop.*public Ethereum deposits and withdrawals are scheduled for January 6, 2027\./i);

    const quarantined = testCoin({
      status: "quarantined",
      oneLiner: "TSTX is Acme's tokenized dollar money-market share token, a fund share rather than a fixed-par stablecoin with daily NAV redemption.",
      listingStatusReview: { changedAt: "2026-09-30", reason: "permitted runtime sources do not provide a positive circulating supply" },
    });
    expect(titleOf(quarantined)).toBe("TSTX (Test Dollar): USD Token Profile & Status");
    const lead = "TSTX is Acme's tokenized dollar money-market share token. Pharos ";
    expect(descriptionOf(quarantined)).toContain(lead + "quarantined");
    // A contrast or series continuation is never cut; an earlier clause is tried before the identity sentence.
    const contrast = testCoin({ status: "delisted", oneLiner: "TSTX is Acme's tokenized dollar money-market share token, redeemable daily at NAV through Acme, not a fixed-par stablecoin backed by cash, KYC only." });
    expect(descriptionOf(contrast)).toContain(lead + "delisted");
    expect(descriptionOf(trackedCoin("bfusd-binance"))).toContain("BFUSD is a Binance account product redeemable inside Binance against USD stablecoins. Pharos delisted");
    expect(descriptionOf(trackedCoin("hlscope-hamilton-lane"))).toMatch(/^HLSCOPE is Hamilton Lane's SCOPE .* for qualified purchasers\. Pharos/);
    expect(titleOf(trackedCoin("gldon-ondo"))).toBe("GLDon: Token Profile & Status | ISIN VGG7001ABQ63");

    const delisted = testCoin({ status: "delisted", name: "TSTX", listingStatusReview: { changedAt: "2026-09-30", reason: "Out of scope." } });
    expect(titleOf(delisted)).toBe("TSTX: US Dollar Token Profile & Status");
    for (const coin of TRACKED_STABLECOINS.filter((candidate) => candidate.status === "delisted" || candidate.status === "quarantined")) {
      expect(titleOf(coin), coin.id).not.toMatch(/Listing Status|\b(\S+) \(\1\)/);
      const desc = descriptionOf(coin);
      expect(desc.length, coin.id).toBeLessThanOrEqual(158);
      expect(desc, coin.id).toContain(`Pharos ${coin.status}`);
      expect(desc, coin.id).not.toContain("not Safety-graded");
    }
  });
});

describe("frozen profile metadata", () => {
  it("claims no Pharos tracking window and never repeats a name as its own symbol", () => {
    for (const coin of TRACKED_STABLECOINS.filter((candidate) => candidate.status === "frozen")) {
      const description = descriptionOf(coin);
      expect(description, coin.id).not.toContain("tracked by Pharos through");
      expect(description, coin.id).not.toContain("freeze date");
      expect(description, coin.id).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      if (coin.name.trim().toLowerCase() === coin.symbol.trim().toLowerCase()) {
        expect(description, coin.id).not.toContain(`${coin.name} (${coin.symbol})`);
      }
    }
  });

  it("drops the redundant parenthetical and keeps the epitaph", () => {
    const coin = trackedCoin("usdkg-gold-dollar");
    expect(descriptionOf(coin)).toBe(
      `Historical data and obituary for USDKG, a now-defunct stablecoin that died in Oct 2026. ${coin.obituary?.epitaph}`,
    );
  });
});

describe("tracked profile metadata invariants", () => {
  it("keeps every profile within the snippet budgets, in whole sentences, with no grade in the title", () => {
    const intent: Partial<Record<NonNullable<StablecoinMeta["variantKind"]>, RegExp>> = {
      "strategy-vault": /Vault/, "risk-absorption": /Loss/, "bond-maturity": /Bond Maturity/, "savings-passthrough": /Yield/,
    };
    const titles = new Set<string>();
    const symbols = TRACKED_STABLECOINS.map((coin) => coin.symbol.toLowerCase());
    for (const coin of TRACKED_STABLECOINS) {
      const title = titleOf(coin);
      expect(titles.has(title.toLowerCase()), coin.id).toBe(false);
      titles.add(title.toLowerCase());
      const symbol = coin.symbol.toLowerCase();
      if (symbols.indexOf(symbol) !== symbols.lastIndexOf(symbol)) expect(title, coin.id).toContain("(");
      const description = descriptionOf(coin);
      expect(description.endsWith("…"), coin.id).toBe(false);
      expect(description.length, coin.id).toBeLessThanOrEqual(180);
      expect(description, coin.id).not.toMatch(/Live peg score| on \d+ chains/);
      expect(title, coin.id).not.toMatch(/Safety Score [A-F]/);
      expect(description, coin.id).not.toMatch(/Safety Score [A-F][+-]?(?:\s|[.(])/);
      expect(description.length, coin.id).toBeGreaterThanOrEqual(110);
      expect(title.length, coin.id).toBeLessThanOrEqual(coin.status === "frozen" ? 61 : 51);
      const isin = coin.identifiers?.isin?.[0];
      if (isin) {
        expect(title, coin.id).toContain(isin);
        expect(description, coin.id).toContain(`ISIN ${isin}.`);
      }
      const topic = coin.variantKind && intent[coin.variantKind];
      if (topic && ACTIVE_IDS.has(coin.id)) expect(title, coin.id).toMatch(topic);
    }
  });

  it("gives active graded profiles ticker-free qualifiers and 110-158c descriptions, >=95% with a risk hook", () => {
    const coins = [...ACTIVE_IDS].filter((id) => !isTokenizedFundId(id)).map(trackedCoin);
    const missing = coins.filter((coin) => ![ACTIVE_DESCRIPTION_HOOK, "Safety Score & reserves."].some((hook) => descriptionOf(coin).includes(hook))).map((coin) => coin.id);
    expect(missing.length, missing.join()).toBeLessThanOrEqual(coins.length * 0.05);
    for (const coin of coins) {
      const description = descriptionOf(coin);
      expect(description.length >= 110 && description.length <= 158 && !/attestations.*attestations/.test(description), coin.id).toBe(true);
      // A cut lead never leaves "B, and C" of its series behind.
      const lead = description.split(" Safety Score")[0]!.slice(0, -1);
      if (coin.oneLiner?.startsWith(lead)) expect(coin.oneLiner.slice(lead.length), coin.id).not.toMatch(/^, [^,;]*, (and|or) /);
      const inner = /^\S+ \(([^)]*)\)/.exec(titleOf(coin))?.[1];
      if (inner && inner !== coin.brand && inner !== coin.name) expect(stripSymbolFromQualifier(inner, coin.symbol), coin.id).toBe(inner);
    }
  });
});

describe("post-launch retention metadata", () => {
  it("names the launch month through day 60", () => {
    const coin = testCoin({ launchDate: "2026-09-08" });
    const retained = buildStablecoinDetailDescription(coin, "2026-11-07");
    expect(retained.length >= 110 && retained.length <= 158 && retained.includes("Launched Sep 2026.")).toBe(true);
    expect(buildStablecoinDetailDescription(coin, "2026-11-08")).not.toContain("Launched");
  });
});

describe("buildPageMetadata", () => {
  it.each(["website", "article"] as const)("emits the shared site identity and generic robots previews for %s pages", (ogType) => {
    const metadata = buildPageMetadata({ title: "T", description: "D", canonical: "/about/", ogType });
    expect(metadata.openGraph).toMatchObject({ siteName: "Pharos Watch", locale: "en_US", type: ogType });
    expect(metadata.twitter).toMatchObject({ site: "@PharosWatch", creator: "@TokenBrice" });
    expect(metadata.robots).toMatchObject({
      index: true,
      follow: true,
      "max-snippet": -1,
      "max-image-preview": "large",
      "max-video-preview": -1,
    });
  });

  it("advertises Markdown alternates for exact/subhub twins while excluding live dashboards and noindex app routes", () => {
    for (const path of ["/about/", "/api/", "/api/reference/", "/api/terms/", "/freezewatch/usdt/", "/depeg/archive/", "/depeg/usdc-2023-03-11/"]) {
      const meta = buildPageMetadata({ title: "T", description: "D", canonical: path });
      expect(meta.alternates?.types?.["text/markdown"], path).toEqual([{ title: "T (Markdown)", url: `${path}index.md` }]);
    }
    for (const path of ["/", "/api/key-pickup/", "/pharoswatchbot/app/", "/freezewatch/", "/depeg/"]) {
      const meta = buildPageMetadata({ title: "T", description: "D", canonical: path });
      expect(meta.alternates?.types, path).toBeUndefined();
    }
  });

  it("rejects a missing public destination instead of sharing the homepage", () => {
    expect(() => buildPageMetadata({
      title: "New profile", description: "A public profile.", canonical: "/stablecoin/unmapped-profile/",
    })).toThrow("Missing social preview");
  });

  it("keeps generic social copy explicit for nonpublic routes", () => {
    const metadata = buildPageMetadata({
      title: "Private workspace", description: "Private operational details.", canonical: "/admin/",
      robots: { index: false, follow: false },
    });
    expect(metadata.title).toBe("Private workspace");
    expect(metadata.openGraph).not.toMatchObject({ title: expect.stringContaining("Private") });
    expect(metadata.openGraph).not.toMatchObject({ description: expect.stringContaining("operational") });
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });

  it("keeps evergreen copy and selects the dated image only for active dossiers", () => {
    const home = buildPageMetadata({
      title: "Track 999 stablecoins", description: "999 coins currently tracked.", canonical: "/",
    });
    expect(home.title).toBe("Track 999 stablecoins");
    expect(home.description).toBe("999 coins currently tracked.");
    expect(home.openGraph).not.toMatchObject({ title: expect.stringContaining("999") });
    expect(home.openGraph).not.toMatchObject({ description: expect.stringContaining("999") });
    const usdc = buildStablecoinDetailMetadata(trackedCoin("usdc-circle"));
    const fallback = getPageSocialPreview("/stablecoin/usdc-circle/").url.slice("/og/v2/image-".length, -".png".length);
    const image = { url: `https://api.pharos.watch/api/og/v2/dossier/usdc-circle?fallback=${fallback}`,
      width: 1200, height: 630, type: "image/png", alt: "USD Coin (USDC) Safety Score scorecard, dated" };
    for (const social of [usdc.openGraph, usdc.twitter]) expect(social).toMatchObject({ images: [image] });
    for (const [path, metadata] of [
      ...["frozen", "quarantined", "delisted", "pre-launch"].map(status => {
        const coin = TRACKED_STABLECOINS.find(candidate => candidate.status === status)!;
        return [`/stablecoin/${coin.id}/`, buildStablecoinDetailMetadata(coin)] as const;
      }),
      ["/yield/coin/", buildPageMetadata({
        title: "Yield workbench", description: "Inspect yield history", canonical: "/yield/coin/",
      })],
    ] as const) {
      expect(metadata.openGraph).toMatchObject({ images: [{ url: getPageSocialPreview(path).url }] });
    }
    expect(getPageSocialPreview("/yield/coin/").url).toBe(getPageSocialPreview("/yield/").url);
    const buidl = buildStablecoinDetailMetadata(trackedCoin("buidl-blackrock"));
    expect(buidl.title).toContain("Tokenized Fund");
    expect(buidl.title).not.toContain("Safety Score");
    expect(buidl.openGraph).toMatchObject({ images: [{ url: getPageSocialPreview("/stablecoin/buidl-blackrock/").url }] });
  });
});
