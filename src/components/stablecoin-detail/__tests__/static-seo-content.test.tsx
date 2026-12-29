// @vitest-environment jsdom
import { expectNoRole, expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { RailSafetySummary } from "../rail-safety-summary";
import { cleanup, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StablecoinAiSummary } from "@shared/types/editorial";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import * as blacklistStatus from "@shared/lib/blacklist-status";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { projectBlacklistabilityClientSummary } from "@/lib/stablecoin-detail-blacklistability-client";
import { STABLECOIN_HISTORICAL_CONTEXT } from "@/lib/stablecoin-detail-historical-context";

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());
const mockGetSnapshotSafetyAssessment = vi.hoisted(() => vi.fn<(id: string) => { grade: string; score: number | null; bucket: string } | null>(() => null));
vi.mock("@/lib/safety-grade-snapshot", async (original) => ({ ...await original<object>(), getSnapshotSafetyAssessment: mockGetSnapshotSafetyAssessment }));
vi.mock("@/lib/datasets/public-dataset-current", () => ({ PUBLIC_DATASET_CURRENT_DATE: "2026-10-19", PUBLIC_DATASET_CURRENT_EXPORTS: { "scores-latest": { rows: [] } } }));
const mockRedemptionConfigs = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock("@shared/lib/redemption-backstop-configs", () => ({ REDEMPTION_BACKSTOP_CONFIGS: mockRedemptionConfigs, COMPACT_REDEMPTION_FEE_TERMS: {} }));

const { StablecoinDetailSeoContent: Profile, StablecoinFirstFoldAnswer, renderStablecoinFaqAnswer } = await import("../static-seo-content");
const { buildFirstFoldSafetySummary, buildStablecoinFaqItems: buildFaq } = await import("@/lib/stablecoin-profile-copy");
const { FaqSection } = await import("@/components/faq-section");

const get = (id: string) => TRACKED_META_BY_ID.get(id)!;
const coin: StablecoinMeta = {
  id: "test-dollar", name: "Test Dollar", symbol: "TSTD",
  flags: { governance: "centralized-dependent", backing: "rwa-backed", pegCurrency: "USD", yieldBearing: false, rwa: true, navToken: false },
  collateral: "Cash, Treasury bills, and overnight repos.",
  pegMechanism: "Primary market mint and redeem arbitrage plus secondary market liquidity.",
  jurisdiction: { country: "United States", regulator: "NYDFS", license: "Limited Purpose Trust" },
  proofOfReserves: { type: "independent-audit", provider: "Example Auditor", url: "https://example.com/reserves" },
  contracts: [
    { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 6 },
    { chain: "base", address: "0x0000000000000000000000000000000000000002", decimals: 6 },
    { chain: "solana", address: "So11111111111111111111111111111111111111112", decimals: 6 },
  ],
  infrastructures: ["m0"],
};

const summary: StablecoinAiSummary = {
  title: "Test Dollar profile",
  text: "The profile summary uses {{term:money-market-fund}}MMFs{{/term}} and stays specific. Extra detail should stay short enough for the static block.",
  updatedAt: "2026-05-02", authoredBy: "ai", model: "claude-opus-4-7",
  reviewedBy: "@TokenBrice", reviewedAt: "2026-05-02", factsAsOf: "2026-05-02",
};

function renderFaqJsonLd(items: ReturnType<typeof buildFaq>, title?: string) {
  const view = render(<FaqSection items={items} title={title} includeJsonLd collapsed />);
  const script = view.container.querySelector('script[type="application/ld+json"]');
  return { ...view, jsonLd: script ? JSON.parse(script.textContent!) : null, script };
}

describe("StablecoinDetailSeoContent", () => {
  it.each([
    ["stusd-stoneyield", /USDC strategy positions/, "identified holdings"],
    ["msusd-metronome", /Covered by debt \(figures from the issuer\) and Without backing/, "msUSD's reserve review findings"],
  ])("describes %s without an allocation in the FAQ and JSON-LD", (id, pattern, subject) => {
    const { jsonLd } = renderFaqJsonLd(buildFaq(get(id)));
    const answer = screen.getByText(pattern).textContent;
    expect(answer).toContain(subject);
    expect(answer).not.toContain("%");
    if (id === "msusd-metronome") expect(answer).toContain("Reserve evidence: reviewed collateral eligibility with no verified msUSD allocation.");
    expect(jsonLd.mainEntity[2].acceptedAnswer.text).toBe(answer);
  });

  it("dates the USDU composition and qualifies unresolved allocations in FAQ JSON-LD", () => {
    const { jsonLd, unmount } = renderFaqJsonLd(buildFaq(get("usdu-usdu-finance")));
    const answer = screen.getByText(/85\.1% Self-referential claim \(Curve LP in USDU\/EURU and USDU\/CHFU pools/).textContent;
    expect(answer).toContain("Pharos records USDU's reserves as of Dec 23, 2026");
    expect(answer).toMatch(/14\.9% Self-referential claim \(Morpho USDU Core vault shares\)/);
    expect(jsonLd.mainEntity[2].acceptedAnswer.text).toBe(answer);
    unmount();

    const { jsonLd: unresolved } = renderFaqJsonLd(buildFaq(get("pht-pht")));
    expect(unresolved.mainEntity[2].acceptedAnswer.text).toContain("Reserve evidence: a reserve review with unresolved allocation.");
  });

  it.each([
    ["alusd-alchemix", /scoped reserve report.*37\.3% InfiniFi siUSD position/],
    ["lisusd-lista", /scoped reserve report.*94\.3% slisBNB/],
    ["nusd-nexus", /nominal pool balances for NUSD.*56\.7% USDT in the Ethereum Synapse nexus pool/],
    ["satusd-river", /gross product deposits for satUSD.*62\.5% Prime Vault custodial BTC collateral/],
    ["xo-exodus", /XO's reserve review findings.*Unresolved whole-token reserve composition/],
    ["avusd-avant", /avUSD's reserve review findings.*Unresolved whole-token reserve composition/],
    ["dusd-alto", /DUSD's reviewed outside collateral.*99\.9% frxUSD.*under 0\.1% ETH.*under 0\.1% Syrup USDC.*under 0\.1% sUSDe/],
    ["usd0-usual", /82\.9% Self-referential claim \(U0R bUSD0 Zero Rate Vault\)/],
  ])("describes the reviewed backing evidence for %s", (id, expected) => {
    render(<FaqSection items={buildFaq(get(id))} collapsed />);
    expectText(expected);
  });

  it("keeps historical editorial answers and references in the profile and FAQ JSON-LD", () => {
    const usdc = { ...coin, id: "usdc-circle", name: "USD Coin", symbol: "USDC" };
    const context = STABLECOIN_HISTORICAL_CONTEXT[usdc.id]!;
    const items = buildFaq(usdc);
    expect(items.at(-1)).toEqual({ question: "Has USDC depegged?", answer: context.faq.answer });
    const html = renderToString(<Profile coin={usdc} />);
    expect(html).toContain(context.faq.answer);
    expect(html).toContain('href="/depeg/usdc-2023-03-11/"');
    expect(html).toContain('href="/learn/case-studies/usdc-svb-2023/"');
    const faqHtml = renderToString(<FaqSection items={items} includeJsonLd collapsed />);
    const jsonLd = JSON.parse(faqHtml.match(/<script[^>]*>(.*?)<\/script>/)![1]);
    expect(jsonLd.mainEntity.at(-1)).toEqual({ "@type": "Question", name: context.faq.question, acceptedAnswer: { "@type": "Answer", text: context.faq.answer } });
    expect(renderToString(<Profile coin={usdc} afterDossier />)).not.toContain(context.profileHeading);
    expect(buildFaq(coin).some((i) => i.question === context.faq.question)).toBe(false);
    expect(renderToString(<Profile coin={coin} />)).not.toContain(context.profileHeading);
  });

  it("scopes Possible freeze controls, withholds assertive live-claim prose, and labels NAV denomination", () => {
    const status = vi.spyOn(blacklistStatus, "getResolvedBlacklistStatus").mockReturnValue("possible");
    const reviewed = { ...coin, blacklistabilityReview: { reviewedStatus: "possible" as const, evidence: "Reviewed controls", reviewer: "test", reviewedAt: "2026-10-19" } };
    try {
      const items = buildFaq(reviewed);
      expect(items[1].answer).toContain("on its material deployments");
      expect(items[3].answer).toContain("on material deployments");
      expect(projectBlacklistabilityClientSummary(reviewed)?.statusNote).toContain("on its material deployments");
    } finally { status.mockRestore(); }

    const { container, unmount } = render(<Profile coin={coin} summary={{
      ...summary, text: "The {{grade}} overall grade is set by the exit pillar.",
      claimTokens: [{ token: "grade", placeholder: "{{grade}}", source: "report-card.grade", factsAsOf: "2026-05-02" }],
    }} />);
    expect(container.textContent).toContain("The current Safety Score and live assessment are available on the interactive page.");
    expect(container.textContent).not.toMatch(/N\/A overall grade|set by the exit pillar/);
    expect(container.textContent).toContain("reviewed by @TokenBrice on May 2, 2026");
    expect(container.textContent).toContain(coin.collateral);
    unmount();

    const nav = render(<Profile coin={{ ...coin, id: "test-nav-dollar", name: "Test NAV Dollar", symbol: "nTSTD", flags: { ...coin.flags, yieldBearing: true, navToken: true } }} />);
    expect(screen.getByText("Denomination").nextElementSibling?.textContent).toBe("US Dollar-denominated NAV");
    expect(nav.container.textContent).toContain("yield-bearing token with US Dollar-denominated NAV");
  });

  it("renders one hidden h1 plus a visible static profile with taxonomy links, facts, and frozen archive variant", () => {
    const { container, unmount } = render(<Profile coin={coin} summary={summary} />);
    const headings = container.querySelectorAll("h1");
    expect(headings).toHaveLength(1);
    expect(headings[0]?.textContent).toContain("Test Dollar (TSTD) stablecoin analytics");
    expectRole("heading", { name: "About TSTD" });
    expect(screen.getByText("Governance").nextElementSibling?.textContent).toBe("CeFi-Dependent");
    expect(screen.getByText("Backing").nextElementSibling?.textContent).toBe("Real-World Asset Backed");
    expect(screen.getByText("Peg").nextElementSibling?.textContent).toBe("US Dollar");
    expect(container.textContent).not.toMatch(/static profile|registry profile fields|Static metadata says|\{\{term:/);

    for (const [name, href] of [
      ["Browse CeFi-Dependent stablecoins", "/stablecoins/governance/cefi-dependent/"],
      ["Browse Real-World Asset Backed stablecoins", "/stablecoins/backing/rwa/"],
      ["Browse US Dollar stablecoins", "/stablecoins/usd/"],
      ["Browse M0 infrastructure stablecoins", "/stablecoins/infrastructure/m0/"],
      ["Reserve source", "https://example.com/reserves"],
      ["View Ethereum chain profile", "/chains/ethereum/"],
      ["View Base chain profile", "/chains/base/"],
      ["View Solana chain profile", "/chains/solana/"],
      ["Compare TSTD", "/compare/#coins=test-dollar"],
      ["Telegram alerts", "/pharoswatchbot/#getting-started"],
      ["Digest RSS", "/feed/digest.xml"],
      ["API access", "/api/"],
    ]) expect(screen.getByRole("link", { name }).getAttribute("href")).toBe(href);

    for (const text of [
      "Cash, Treasury bills, and overnight repos.",
      "Primary market mint and redeem arbitrage plus secondary market liquidity.",
      "United States / NYDFS / Limited Purpose Trust",
      "3 deployments tracked across Ethereum, Base, and Solana.",
      "AI summary / Updated May 2, 2026",
      "The profile summary uses MMFs and stays specific",
      "AI summary · drafted by claude-opus-4-7 · reviewed by @TokenBrice on May 2, 2026 · facts as of May 2, 2026",
      "As of Oct 19, 2026, Pharos had not published a Safety Score grade for TSTD",
      "/subscribe dews,depeg,safety test-dollar",
      "From Pharos's reviewed coin profile.",
      "the summary above was last updated May 2, 2026",
    ]) expect(container.textContent).toContain(text);
    expectText(/Independent Report by Example Auditor/);
    expectRole("heading", { name: "Is TSTD safe?" });
    unmount();

    const frozen = render(<Profile coin={{ ...coin, status: "frozen", frozenAt: "2026-05-01" }} summary={summary} />);
    expect(frozen.container.querySelector("h1")?.textContent).toContain("Test Dollar (TSTD) frozen stablecoin archive");
    expectText(/Test Dollar is a frozen Pharos archive, not a current safety endorsement/);
    expectNoRole("link", { name: "Telegram alerts" });
    expectText(/This record preserves static and historical context/);
  });

  it.each([
    ["a7a5-old-vector", /Prohibited or revoked.*Restricted.*U\.S\. sanctions/],
    ["xsgd-straitsx", /Monetary Authority of Singapore Major Payment Institution.*jurisdiction.*MiCA review/],
    ["gusd-gemini", /NYDFS.*United States/],
    ["jpyc-jpyc", /Japan Financial Services Agency.*MiCA review.*Out of Scope/],
    ["usdp-paxos", /“OCC”.*United States/],
    ["susde-ethena", /Non-payment token.*MiCA review.*Out of Scope/],
  ])("renders reviewed standing for %s", (id, expected) => {
    const { answer } = buildFaq(get(id)).find((item) => item.question.endsWith("regulated?"))!;
    expect(answer).toMatch(expected);
    expect(answer).toContain("Pharos's Dec 18, 2026 GENIUS Act review");
    render(<p>{renderStablecoinFaqAnswer(answer)}</p>);
    expect(screen.getByRole("link").getAttribute("href")).toBe("/compliance/");
  });

  it("dates Paxos oversight and explains the peg", () => {
    const items = buildFaq(get("usdp-paxos"));
    expect(items.find(({ question }) => question.includes("dollar peg"))?.answer)
      .toMatch(/one USDP for one U.S. dollar.*NYDFS.*OCC.*trust-by-name\.pdf.*25379/);
  });

  it("builds the FAQ and FAQPage JSON-LD", () => {
    const items = buildFaq(coin);
    expect(items[0].question).toBe("What is Test Dollar (TSTD)?");
    expect(items[4].answer).toContain("no GENIUS Act or MiCA review");
    expect(items[0].answer).toContain("Primary market mint and redeem arbitrage");
    expect(items[1].answer).toContain("Pharos had not published a Safety Score grade for TSTD");
    expect(items[1].answer).toContain("makes no overall safety call");
    expect(items[1].answer).not.toMatch(/\bis safe\b|grades TSTD/);
    expect(items[2].answer).toContain("Real-World Asset Backed");
    expect(items[2].answer).toContain("Cash, Treasury bills, and overnight repos");
    expect(items[2].answer).toContain("Example Auditor");
    expect(items[3].answer).toContain("freeze");

    const { script } = renderFaqJsonLd(items, "TSTD quick answers");
    const fold = screen.getByText("TSTD quick answers").closest("details");
    expect(fold?.open).toBe(false);
    expect(fold?.querySelector("summary")?.textContent).toContain(String(items.length));
    expect(script?.textContent).toContain('"FAQPage"');
    expect(script?.textContent).toContain("Can TSTD be frozen or blacklisted?");
  });

  it.each([
    { grade: "A-", score: 88, bucket: "safe", lead: "As of Oct 19, 2026, Pharos grades TSTD A- (88/100) on its Safety Score.", band: "upper band, which does not rule out losses." },
    { grade: "C+", score: 55, bucket: "neutral", lead: "Pharos grades TSTD C+ (55/100)", band: "middle-band grade" },
    { grade: "F", score: 12, bucket: "risky", lead: "Pharos grades TSTD F (12/100)", band: "flags significant structural risk" },
    { grade: "B", score: null, bucket: "safe", lead: "Pharos grades TSTD B on its Safety Score.", band: null },
  ])("tiers and dates the $grade FAQ and JSON-LD independently of a changing live grade", ({ grade, score, bucket, lead, band }) => {
    mockGetSnapshotSafetyAssessment.mockReturnValue({ grade, score, bucket });
    try {
      const items = buildFaq(coin);
      const answer = items[1].answer;
      expect(answer).toContain(lead);
      if (band) expect(answer).toContain(band);
      if (grade === "A-") expect(answer).toContain("Pharos classifies its backing as Real-World Asset Backed, with Independent Report from Example Auditor.");
      expect(answer).not.toMatch(/latest published rating|scores-latest|Static metadata/i);

      const content = (liveGrade: string) => <>
        <RailSafetySummary items={[{ key: "safety", label: "Safety", primary: liveGrade, secondary: null, href: "#report-card", colorClass: "" }]} />
        <FaqSection items={items} includeJsonLd collapsed />
      </>;
      const { container, rerender } = render(content("D"));
      rerender(content("C-"));
      expectRole("link", { name: "C-" });
      expect(screen.getByText(answer).textContent).toContain("As of Oct 19, 2026");
      const jsonLd = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent!);
      expect(jsonLd.mainEntity[1].acceptedAnswer.text).toBe(answer);
      const firstFold = renderToString(<StablecoinFirstFoldAnswer coin={coin} />);
      const expectedGrade = score !== null ? `${grade} (${score}/100)` : grade;
      expect(firstFold).toContain(`As of 2026-10-19, Test Dollar (TSTD) holds a Pharos Safety Score of ${expectedGrade}.`);
      expect(firstFold).toContain("Example Auditor");
      expect(firstFold).not.toMatch(/nosnippet/);
      expect(renderToString(<StablecoinFirstFoldAnswer coin={{ ...coin, status: "frozen" }} />)).toBe("");
      const frozenAnswer = buildFaq({ ...coin, status: "frozen", frozenAt: "2026-05-01" })[1].answer;
      expect(frozenAnswer).toContain("frozen Pharos archive");
      expect(frozenAnswer).not.toContain("Safety Score grade");
    } finally { mockGetSnapshotSafetyAssessment.mockReturnValue(null); }
  });

  describe("redemption quick answer", () => {
    const reviewedRoute = {
      routeFamily: "offchain-issuer", accessModel: "issuer-api", settlementModel: "days", executionModel: "offchain-request",
      outputAssetType: "physical-commodity-delivery",
      physicalCommodityDelivery: { commodity: "XAU", deliverableOuncesPerToken: 1, minimumDeliveryTokens: 430, deliveryTermsUnbounded: true, feeModel: { bps: 0, flatUsd: 0, deliveryUsd: 0 }, sameNotionalEligible: false },
      capacityModel: { kind: "supply-full" }, costModel: { kind: "dynamic-or-unclear", feeBpsMin: 12.5, feeBpsMax: 55 },
      docs: [{ label: "Terms", url: "https://example.com", supports: ["access"] }],
      holderEligibility: "verified-customer", reviewedAt: "2026-09-21",
    };

    function getRedeemAnswer(route: Record<string, unknown>, now = "2026-10-25T00:00:00Z", target = coin) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(now));
      mockRedemptionConfigs[target.id] = route;
      const items = buildFaq(target);
      return { items, answer: items.find((i) => i.question.startsWith("How do you redeem"))?.answer };
    }

    afterEach(() => { for (const id of Object.keys(mockRedemptionConfigs)) delete mockRedemptionConfigs[id]; vi.useRealTimers(); });

    it("never pattern-matches route notes and states each coin's reviewed qualification", () => {
      const issuerRoute = { ...reviewedRoute, routeFamily: "offchain-issuer", settlementModel: "same-day", outputAssetType: "stable-single", physicalCommodityDelivery: undefined,
        costModel: { kind: "fee-bps", feeBps: 0, feeDescription: "Issuer fee only; client costs remain separate." }, notes: ["Completed-payout timing is not bounded."], reviewedAt: "2026-10-20" };
      expect(getRedeemAnswer(issuerRoute).answer).toContain("Settlement is same-day.");
      const qualified = (id: string) => getRedeemAnswer(issuerRoute, undefined, get(id)).answer!;
      expect(qualified("thbill-theo")).toContain("Theo's documentation states T+1 and its product page T+0; Pharos adopts neither as a bound.");
      expect(qualified("chfau-allunity")).toContain("within five business days after documentation is fully received and verified");
      expect(qualified("usdpt-western-union")).toContain("publish no redemption completion timeframe");
      for (const id of ["thbill-theo", "chfau-allunity", "usdpt-western-union", "rlusd-ripple"]) expect(qualified(id)).not.toMatch(/same-day|multiple days/);

      const usdz = getRedeemAnswer({ ...issuerRoute, holderEligibility: "any-holder" }, undefined, get("usdz-anzen"));
      expect(usdz.answer).toBeUndefined();
      const usdzSafety = usdz.items.find((i) => i.question === "Is USDz safe?")!.answer;
      expect(usdzSafety).toContain("is a frozen Pharos archive");
      expect(usdzSafety).not.toContain("any holder can use");

      const { items, answer } = getRedeemAnswer(issuerRoute, undefined, get("usdgo-osl"));
      expect(answer).toMatch(/^Under the route Pharos reviewed, onboarded Anchorage Digital Bank clients can redeem USDGO for US dollars at par/);
      expect(answer).toContain("Completed-payout timing is not bounded by the reviewed sources");
      expect(answer).not.toMatch(/discretion|Oct 20|same-day|no percentage redemption fee|ESMA|GENIUS/);
      const { jsonLd } = renderFaqJsonLd(items);
      expect(jsonLd.mainEntity.find((item: { name: string }) => item.name === "How do you redeem USDGO?").acceptedAnswer.text)
        .toContain("Sources: Anchorage covered stablecoin terms, fee schedule, and reserve examination.");
      render(<p>{renderStablecoinFaqAnswer(answer!)}</p>);
      expect(screen.getByRole("link", { name: "fee schedule" }).getAttribute("href")).toBe("https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-service-fee-schedule");
    });

    it("answers from a current reviewed route without implying that the reader qualifies", () => {
      const { items, answer } = getRedeemAnswer(reviewedRoute);
      expect(answer).toBe(
        "TSTD redeems for physical metal. Pharos lists direct access as “Verified customers (reviewed 2026-09-21)”. " +
        "The redemption minimum is 430 TSTD (reviewed 2026-09-21). The reviewed terms do not establish a payout deadline. " +
        "Whether a given holder qualifies is set by the route's own terms, not by this summary.",
      );
      expect(answer).not.toMatch(/\byou can\b/i);
      expect(items[1].answer).toContain("direct redemption is limited to customers the issuer has verified");
    });

    it("withholds eligibility and settlement claims for a suspended redemption route", () => {
      const { items, answer } = getRedeemAnswer({ ...reviewedRoute, routeStatus: "suspended", holderEligibility: "any-holder" });
      expect(answer).toBe("Pharos records the reviewed redemption route for TSTD as suspended.");
      expect(items[1].answer).toContain("its reviewed redemption route is suspended");
    });

    it("keeps reviewer jargon out of registry fee notes and cites only readable access docs", async () => {
      const { REDEMPTION_BACKSTOP_CONFIGS: configs, COMPACT_REDEMPTION_FEE_TERMS: compact } = await vi.importActual<typeof import("@shared/lib/redemption-backstop-configs")>("@shared/lib/redemption-backstop-configs");
      const jargon = /\b(telemetry|notional|producer|runbook|same-run|fallback|dwellir|pinned|probe[sd]?|payout cardinality|outputAssets|machine-readable|scored|(not|is) modeled|rpc)\b|0x[\da-f]{40}|https?:/i;
      const answerFor = (id: string) => getRedeemAnswer(configs[id], "2026-12-27T00:00:00Z", get(id)).answer;
      const bases = Object.keys(configs).map((id) => answerFor(id)?.split("Fee basis — ")[1]?.split(" Sources: ")[0]);
      const notes = Object.entries(configs).flatMap(([id, c]) => [c.costModel.feeDescription, compact[id]?.feeBasis]);
      expect([...bases, ...notes].filter((note) => note && jargon.test(note))).toEqual([]);
      expect(bases.filter(Boolean).length).toBeGreaterThan(200);
      for (const id of ["audf-forte", "idrx-idrx"]) expect(answerFor(id)).toContain("“Verified customers (reviewed ");

      const docs = (url: string) => [{ label: "T", url, supports: ["access"] }];
      const route = { ...reviewedRoute, docs: docs("https://explorer.example/api/v2/0x1") };
      expect(getRedeemAnswer(route).answer).toContain("Pharos has not linked a public source for who qualifies.");
      expect(getRedeemAnswer({ ...route, v9RouteReviewTerms: { docs: docs("https://example.com"), reviewedAt: "2026-10-01" } }).answer).toContain("“Verified customers (reviewed 2026-10-01)”");
    });

    it("withholds unresolved non-fiat payouts, expired reviews, and frozen records", () => {
      const unresolved = getRedeemAnswer({ ...reviewedRoute, outputAssetType: "bluechip-collateral", outputAssets: undefined, physicalCommodityDelivery: undefined, unresolvedOutputAssetKeys: ["fiat:USD", "stablecoin:identity-unspecified", "physical:XAU"], unresolvedOutputDisposition: "reviewed-external" }).answer;
      expect(unresolved).toContain("TSTD redeems for an unresolved output asset");
      expect(unresolved).not.toContain("blue-chip crypto collateral");

      expect(getRedeemAnswer({ ...reviewedRoute, outputAssetType: "stable-single", outputAssets: undefined, physicalCommodityDelivery: undefined, unresolvedOutputAssetKeys: ["fiat:MXN"], unresolvedOutputDisposition: "reviewed-external" }).answer).not.toContain("unresolved output asset");
      expect(getRedeemAnswer(reviewedRoute, "2028-01-01T00:00:00Z").answer).toBeUndefined();
      expect(getRedeemAnswer({ ...reviewedRoute, reviewedAt: "2026-10-25" }, "2026-10-25T00:00:00Z", { ...coin, status: "frozen", frozenAt: "2026-05-01" }).answer).toBeUndefined();
    });
  });

  it("leads backing answer with dated reserve mix, handles absent/live proof, and folds after-dossier/sparse/ISIN rows", () => {
    const backed = {
      ...coin,
      reserves: [{ name: "Overnight reverse repo", pct: 60.04, risk: "very-low" }, { name: "Treasury bills", pct: 30, risk: "very-low" }, { name: "Bank deposits", pct: 7, risk: "low" }, { name: "Money-market funds", pct: 2.96, risk: "low" }, { name: "Idle cash", pct: 0, risk: "low" }],
      reserveReview: { reviewedAt: "2026-09-30", reviewer: "test", confidence: "verified", sources: [{ label: "R", url: "https://example.com" }], rationale: "r", compositionBasis: "b", compositionAsOf: "2026-08-31", scope: "issuer-wide", knownUnknownExposure: "none", knownUnknownExposurePct: 0 },
      proofOfReserves: { ...coin.proofOfReserves!, latestReport: { periodEnd: "2026-08-31" } },
    } as unknown as StablecoinMeta;
    expect(buildFaq(backed)[2].answer).toBe(
      "Pharos records TSTD's reserves as of Aug 31, 2026 as 60% Overnight reverse repo, 30% Treasury bills, 7% Bank deposits, and 1 smaller holding. " +
      "Reserve evidence: Independent Report by Example Auditor, latest period ending Aug 31, 2026. Pharos classifies the backing as Real-World Asset Backed.",
    );

    const noProof = { ...coin, proofOfReserves: undefined };
    const { container, rerender } = render(<Profile coin={noProof} />);
    expect(container.textContent).toContain("No proof-of-reserves report listed.");
    expect(buildFaq(noProof)[2].answer).toContain("Reserve evidence: no proof-of-reserves report listed.");
    expect(buildFaq(noProof)[2].answer).not.toMatch(/Audit|Examination/);

    const live = { ...coin, proofOfReserves: undefined, liveReservesConfig: {} } as unknown as StablecoinMeta;
    rerender(<Profile coin={live} includeHeading={false} afterDossier />);
    expect(container.textContent).not.toContain("No proof-of-reserves report listed");
    expect(container.textContent).toContain("Pharos tracks a live reserve feed in Reserves.");
    expect(screen.getByRole("link", { name: "Reserves" }).getAttribute("href")).toBe("#reserves");
    expect(buildFaq(live)[2].answer).toContain("Reserve evidence: a live reserve feed.");

    rerender(<Profile coin={coin} includeHeading={false} afterDossier />);
    const fold = container.querySelector("details");
    expect(fold?.open).toBe(false);
    expect(fold?.querySelector("summary #stablecoin-static-profile-title")?.textContent).toBe("About TSTD");
    expect(fold?.textContent).toContain("Cash, Treasury bills, and overnight repos.");
    expect(fold?.textContent).toContain("in the dossier above");
    expectNoText(/Next actions|Answer first/);

    rerender(<Profile coin={{ ...coin, collateral: undefined, pegMechanism: undefined, jurisdiction: undefined, contracts: [] }} />);
    for (const label of ["Collateral", "Peg mechanism", "Jurisdiction", "Contracts", "ISIN"]) expectNoText(label);
    expect(container.textContent).not.toMatch(/not (specified|disclosed)|No contract deployments/);

    rerender(<Profile coin={{ ...coin, identifiers: { isin: ["FR0014015LD3"] } }} />);
    expect(screen.getByText("ISIN").nextElementSibling?.textContent).toBe("FR0014015LD3");
    expect(screen.getByText("Primary contract").nextElementSibling?.textContent).toBe(`Ethereum: ${coin.contracts![0].address}`);
    rerender(<Profile coin={{ ...coin, launchDate: "2026-09-01", milestones: [{ date: "2026-08-20", type: "milestone", title: "Went live", description: "Not reviewed." }] }} afterDossier />);
    expect([screen.queryByText("Primary contract"), screen.getByText("Launched").nextElementSibling?.textContent]).toEqual([null, "Sep 1, 2026"]);
    expect(container.querySelector("ol")?.textContent).toBe("Aug 20, 2026 · Went liveNot reviewed.");
  });

  it.each([["examination", "Examination"], ["audit", "Audit"], ["unknown", "Independent Report"], [null, "Independent Report"]] as const)(
    "names the reviewed reserve engagement (%s) across visible and FAQ text",
    (method, label) => {
      const latestReport = method ? { periodEnd: "2026-08-31", publishedAt: "2026-09-05", assuranceMethod: method, scope: "assets-and-liabilities" as const, liabilityReconciliation: "full" as const, reviewer: "test", confidence: "verified" as const, sources: [{ label: "Report", url: "https://example.com/report" }] } : undefined;
      const stated: StablecoinMeta = { ...coin, proofOfReserves: { ...coin.proofOfReserves!, ...(latestReport ? { latestReport } : {}) } };
      const { container } = render(<Profile coin={stated} />);
      expect(container.textContent).toContain(`${label} by Example Auditor`);
      expect(screen.getByRole("link", { name: "Reserve source" }).getAttribute("href")).toBe("https://example.com/reserves");
      const items = buildFaq(stated);
      expect(items[2].answer).toContain(`Reserve evidence: ${label} by Example Auditor`);
      if (label === "Independent Report") expect(items[2].answer).not.toContain("Independent Audit");
      const faq = renderFaqJsonLd(items);
      expectText(items[2].answer);
      expect(faq.script?.textContent).toContain(items[2].answer);
    },
  );
});

describe("same-ticker disambiguation and variant relationships", () => {
  it("lists other tracked records sharing the ticker and renders nothing for a unique ticker", async () => {
    const { getSameTickerStablecoins } = await import("@/lib/stablecoin-profile-peers");
    const { SameTickerStablecoins, firstOneLinerClause } = await import("../same-ticker-stablecoins");
    const { formatCoinDisplayLabel } = await import("@shared/lib/metadata-copy");
    const { TRACKED_STABLECOINS } = await import("@shared/lib/stablecoins/registry");
    const [first, ...rest] = TRACKED_STABLECOINS.filter((c) => c.symbol.toLowerCase() === "usdf");
    expect(rest.length).toBeGreaterThan(0);
    expect(getSameTickerStablecoins(first!).map((o) => o.id)).toEqual(rest.map((o) => o.id));
    expect(getSameTickerStablecoins({ ...first!, id: "usdf-variant-fixture", variantOf: first!.id, variantKind: "pure-wrapper" } as StablecoinMeta).map((o) => o.id)).toEqual(rest.map((o) => o.id));

    const { unmount } = render(<SameTickerStablecoins coin={first!} />);
    expectRole("heading", { name: `Other coins using the ${first!.symbol} ticker` });
    for (const other of rest) expect(screen.getByRole("link", { name: formatCoinDisplayLabel(other) }).getAttribute("href")).toBe(`/stablecoin/${other.id}/`);
    expect(firstOneLinerClause("Alpha is a dollar token, backed by bills; redeemable daily.")).toBe("Alpha is a dollar token");
    expect(renderToString(<StablecoinFirstFoldAnswer coin={first!} />)).toContain("Not to be confused with:");
    unmount();
    // Any status: peers named distinctly, inactive ones flagged; unverified reserves never named; unrated never graded.
    const bar = (id: string) => renderToString(<StablecoinFirstFoldAnswer coin={get(id)} />).replace(/<[^>]+>/g, "");
    expect(bar("gusd-gemini") + bar("susd-solayer") + bar("usdx-axis")).toMatch(/Gate USD \(GUSD\) \(delisted\).*sUSD \(Synthetix\) \(frozen\).*USDX \(Kava\)/);
    expect(renderToString(<Profile coin={get("gusd-gate")} />)).toMatch(/confused with:.*gusd-gemini/);
    const verdict = (id: string) => buildFirstFoldSafetySummary(get(id));
    for (const id of ["euri-banking-circle", "a7a5-old-vector"]) expect(verdict(id)).toMatch(/^As of 2026-10-19, Pharos had not published a Safety Score grade for .*\(no independently verified public reserve report\)/);
    for (const id of ["ctusd-citrea", "uusd-anything-labs", "usda-alpha-partner", "cgusd-cygnus-finance", "usdrf-realfi"]) {
      const v = verdict(id);
      expect(v).toMatch(/undisclosed or unverified reserve allocation \(no proof-of-reserves report listed\)/);
      expect(v).not.toMatch(/is backed by|a live reserve feed/);
    }
    expect(verdict("fusd-finchain")).toMatch(/50\.3% Finloop.*Dec 25, 2026.*exposure fully unresolved/);
    expect(verdict("zaru-blocktower")).toMatch(/53\.8% ZAR money-market fund.*Nov 30, 2026.*exposure fully unresolved/);
    expect(verdict("nusd-nexus")).toMatch(/56\.7% USDT.*nominal pool balances as of Aug 20, 2026 \(a scoped reserve report\)/);
    expect(verdict("satusd-river")).toMatch(/62\.5% Prime Vault.*gross product deposits as of Sep 29, 2026 \(a scoped reserve report\)/);
    expect(buildFaq(get("usdf-falcon"))[1].question).toBe("Is Falcon USDf safe?");
    expect(renderToString(<StablecoinFirstFoldAnswer coin={get("usdf-falcon")} />)).toContain("Is <!-- -->Falcon USDf<!-- --> safe?");

    expect(render(<SameTickerStablecoins coin={{ ...coin, symbol: "ZZUNIQUEZZ" }} />).container.innerHTML).toBe("");
  });

  it("names parent and sibling entities and renders active-peer off-ramp links on quarantined profiles", async () => {
    const { getDisplayedVariantSiblings } = await import("@/lib/stablecoin-profile-peers");
    const { formatCoinDisplayLabel } = await import("@shared/lib/metadata-copy");
    const usnSavings = get("susn-noon");
    const usnParent = get(usnSavings.variantOf!);
    const usn = render(<Profile coin={usnSavings} />);
    expect(screen.getByRole("link", { name: `View ${formatCoinDisplayLabel(usnParent)} parent asset` }).textContent).toBe(formatCoinDisplayLabel(usnParent));
    expect(usn.container.querySelectorAll(`a[href="/stablecoin/${usnParent.id}/"]`)).toHaveLength(1);
    usn.unmount();

    const usdsVariant = get("stusds-sky");
    const usdsParent = get(usdsVariant.variantOf!);
    const siblings = getDisplayedVariantSiblings(usdsVariant);
    expect(siblings.length).toBeGreaterThan(0);
    const usds = render(<Profile coin={usdsVariant} />);
    expect(screen.getByRole("link", { name: `View ${formatCoinDisplayLabel(usdsParent)} parent asset` }).textContent).toBe(formatCoinDisplayLabel(usdsParent));
    for (const sibling of siblings) {
      const link = screen.getByRole("link", { name: `View related ${sibling.name} (${sibling.symbol}) variant` });
      expect([link.textContent, link.getAttribute("href")]).toEqual([`${sibling.name} (${sibling.symbol})`, `/stablecoin/${sibling.id}/`]);
    }
    const siblingHrefs = screen.getAllByRole("link", { name: /variant$/ }).map((l) => l.getAttribute("href"));
    expect(new Set(siblingHrefs).size).toBe(siblingHrefs.length);
    usds.unmount();

    const quarantined: StablecoinMeta = { ...coin, status: "quarantined", listingStatusReview: { changedAt: "2026-11-15", reason: "Price and supply feeds temporarily suspended pending review." } };
    const { container } = render(<Profile coin={quarantined} activePeers={[{ id: "usdc-circle", symbol: "USDC", name: "USD Coin" }, { id: "usdt-tether", symbol: "USDT", name: "Tether" }]} />);
    expect(container.textContent).toContain("Active peers");
    expect(screen.getByRole("link", { name: /USDC/i }).getAttribute("href")).toBe("/stablecoin/usdc-circle/");
    expect(screen.getByRole("link", { name: /USDT/i }).getAttribute("href")).toBe("/stablecoin/usdt-tether/");
    expect(screen.getByRole("link", { name: /Browse active peers/i }).getAttribute("href")).toBe("/stablecoins/usd/");
    expect(container.querySelector("h1:not(.sr-only)")?.textContent).toBe("Test Dollar (TSTD)");
    cleanup();

    const jpysc = get("jpysc-sbi-startale");
    const delisted = render(<Profile coin={jpysc} activePeers={[{ id: "jpyc-jpyc", symbol: "JPYC", name: "JPY Coin" }]} />);
    const headings = delisted.container.querySelectorAll("h1");
    expect([headings.length, headings[0]?.className.includes("sr-only"), headings[0]?.textContent]).toEqual([1, false, "JPYSC"]);
    expect(delisted.container.textContent).not.toMatch(/#\d+|listing policy 2\.0|JPYSC \(JPYSC\)/i);
    expect(delisted.container.textContent).toContain("out of scope under the Pharos listing policy.");
    expect(screen.getByRole("link", { name: "Listing policy" }).getAttribute("href")).toBe("/docs/listing-policy/");
    expect(screen.getByText(/^Effective 2026-11-24/).matches("div[data-nosnippet]")).toBe(true);
    expect(screen.getByRole("link", { name: /JPYC/ }).getAttribute("href")).toBe("/stablecoin/jpyc-jpyc/");
    expect(screen.getByRole("link", { name: /Browse active peers/i }).getAttribute("href")).toBe("/stablecoins/jpy/");
    expect(buildFaq(jpysc)[1].answer).not.toMatch(/#\d+|listing policy 2\.0/i);
  });

  it("describes tokenized funds without Safety Score promises and routes eligible Telegram alerts only", () => {
    const claimed: StablecoinAiSummary = {
      ...summary,
      text: "The {{grade}} overall grade reflects T-bill collateral.",
      claimTokens: [{ token: "grade", placeholder: "{{grade}}", source: "report-card.grade", factsAsOf: "2026-05-02" }],
    };
    const buidl = get("buidl-blackrock");
    const items = buildFaq(buidl);
    expect(items[1].answer).toContain("tokenized fund");
    expect(items[1].answer).toContain("does not assign fund shares a stablecoin Safety Score letter grade");
    const buidlView = render(<Profile coin={buidl} summary={claimed} />);
    expect(buidlView.container.querySelector("h1")?.textContent).toContain("tokenized fund profile");
    expect(buidlView.container.querySelector("h1")?.textContent).not.toContain("stablecoin analytics");
    expect(buidlView.container.textContent).toContain("Tokenized fund — not a stablecoin; not Safety-graded");
    expect(buidlView.container.textContent).not.toContain("The current Safety Score and live assessment are available on the interactive page.");
    expect(buidlView.container.textContent).toContain("/subscribe dews,depeg buidl-blackrock");
    expect(buidlView.container.textContent).not.toContain("/subscribe dews,depeg,safety buidl-blackrock");
    buidlView.unmount();

    const eutbl = get("eutbl-spiko");
    const eutblView = render(<Profile coin={eutbl} summary={claimed} />);
    expect(eutblView.container.textContent).not.toContain("The current Safety Score and live assessment are available on the interactive page.");
    expect(eutblView.container.textContent).not.toContain("/subscribe dews");
    expect(eutblView.container.textContent).not.toContain("Alert command:");
    expectNoRole("link", { name: "Telegram alerts" });
    eutblView.unmount();

    const reusd = get("reusd-re-protocol");
    const reusdView = render(<Profile coin={reusd} summary={claimed} />);
    expect(reusdView.container.textContent).toContain("/subscribe reserve reusd-re-protocol");
    expect(reusdView.container.textContent).not.toContain("/subscribe dews");
    reusdView.unmount();

    const susde = get("susde-ethena");
    const susdeView = render(<Profile coin={susde} />);
    expect(susdeView.container.textContent).toMatch(/\/subscribe safety(,reserve)? susde-ethena/);
    expect(susdeView.container.textContent).not.toContain("/subscribe dews");
    susdeView.unmount();

    const frozen = render(<Profile coin={get("msy-main-street")} summary={claimed} />);
    expect(frozen.container.querySelector("h1")?.textContent).toContain("frozen stablecoin archive");
    expect(frozen.container.textContent).not.toContain("The current Safety Score and live assessment are available on the interactive page.");
  });
});
