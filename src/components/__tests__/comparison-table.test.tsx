import { makePegSummaryCoin } from "@/test-utils/peg-summary-fixtures";
import { FX_REOPEN_QUOTE_AT, makeFxCurrentPeg } from "@shared/test-utils/boundary-contract-vectors.test-support";
import { getQuoteMatchedNavPriceReference } from "@/lib/nav-price-reference";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ComparisonTable } from "@/components/compare/comparison-table";
import { makeChainGapGuard, makeStablecoin } from "@shared/test-utils/stablecoin";
import type { ComparisonCoinEntry } from "@/lib/compare-derive";
import { computeRecentPegStats } from "@shared/lib/peg-score";
import { makeReportCardsV9Card, makeReportCardsV9Pillars, makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { loadClientStablecoinDetail } from "@shared/lib/stablecoins/client-detail";
import { CLIENT_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/client-registry";

afterEach(() => vi.restoreAllMocks());

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

const currentPeg = {
  currentDeviationBps: null, pegReference: null, pegReferenceUnavailable: false,
  currentPriceUnavailable: false, primaryTrust: "unusable", dexPriceCheck: null,
} as const;

function makeCoin(id = "test", symbol = "TST"): ComparisonCoinEntry {
  return {
    id,
    symbol,
    name: symbol,
    data: makeStablecoin({
      id, symbol, name: symbol, circulating: { peggedUSD: 100e9 },
      supplyChangeBaselines: { week: { observedAt: 1_788_048_000, circulatingUsd: 98e9, circulatingNative: null } },
    }),
    meta: {
      id,
      name: symbol,
      symbol,
      flags: {
        backing: "rwa-backed",
        pegCurrency: "USD",
        governance: "centralized",
        yieldBearing: false,
        rwa: true,
        navToken: false,
      },
      blacklistStatus: true,
      launchDate: "2018-01-01",
      reserves: [{ name: "Treasury bills", pct: 80, risk: "very-low" }],
    },
    pegDetails: {
      pegScore: 95,
      currentDeviationBps: 2,
      activeDepeg: false,
      recent90d: {
        windowDays: 90, observedDays: 90, coverageLimited: false, pegPct: 99.8,
        incidentCount: 1, thresholdCrossingCount: 1, worstDeviationBps: 42,
      },
      eventCount: 3,
      trackingSpanDays: 900,
      worstDeviationBps: 42,
      priceConfidence: "high",
      consensusSources: ["source-a", "source-b"],
    },
    liquidity: {
      liquidityScore: 80,
      effectiveTvlUsd: 1_000_000_000,
      totalVolume24hUsd: 250_000_000,
      poolCount: 12,
      chainCount: 4,
      liquidityEvidenceClass: "measured",
      concentrationHhi: 0.4,
    },
    redemption: {
      score: 88,
      routeFamily: "offchain-issuer",
      routeStatus: "operational",
      holderEligibility: "verified-customer",
      settlementModel: "same-day",
      immediateCapacityUsd: 500_000_000,
      feeBps: 10,
    },
    flow: {
      netFlow24hUsd: 1_000_000,
      netFlow7dUsd: 20_000_000,
      netFlow30dUsd: 1_240_000_000,
      netFlow90dUsd: 2_000_000_000,
      pressureShiftState: "stable",
      pressureShiftScore: 8,
    },
    yield: {
      apy30d: 4.5,
      excessYield: 0.8,
      pharosYieldScore: 72,
      yieldStability: 0.9,
      yieldSource: "Issuer yield",
      sourceTvlUsd: 900_000_000,
    },
    stress: { band: "CALM", score: 12 },
    safetyCard: makeReportCardsV9Card({
      score: 84,
      grade: "A-",
      pillars: makeReportCardsV9Pillars({ backing: 90, exit: 88, control: 42 }),
      evidence: { level: "adequate", freshness: "stale", reasons: [] },
    }),
  } as unknown as ComparisonCoinEntry;
}

function renderCoins(...coins: ComparisonCoinEntry[]) {
  return renderToStaticMarkup(<ComparisonTable coins={coins} logos={{}} />);
}

function metricRows(html: string, label: string) {
  return (html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? []).filter((row) => row.includes(label));
}

function metricRow(html: string, label: string): string | undefined {
  return metricRows(html, label)[0];
}

describe("ComparisonTable", () => {
  it("shows the same multisig label before and after loading control details", async () => {
    const meta = CLIENT_ACTIVE_STABLECOINS.find((coin) => coin.mintAuthorityStatus === "multisig-mint")!;
    const coin = { ...makeCoin(meta.id, meta.symbol), meta };
    const before = metricRow(renderCoins(coin), "Mint authority");
    expect(before).toContain("Multisig mint");
    const detail = (await loadClientStablecoinDetail(meta.id))!;
    expect(metricRow(renderCoins({ ...coin, meta: detail }), "Mint authority")).toEqual(before);
  });

  it.each([2, 3, 5])("keeps the last of %i assets in the matrix and hints when sideways scrolling is needed", (count) => {
    const coins = Array.from({ length: count }, (_, i) => makeCoin(`coin-${i}`, `TST${i}`));
    const last = coins[count - 1];
    last.data.price = 0.9876;
    const html = renderToStaticMarkup(<ComparisonTable coins={coins} />);
    expect(html.includes("Swipe sideways")).toBe(count > 2);
    expect(html.split("</thead>")[0]).toContain(`>${last.symbol}<`);
    expect(metricRow(html, ">Price<")).toContain("$0.9876");
    expect(html.match(/aria-label="Safety grade A-, score 84"/g)).toHaveLength(count);
    expect(metricRow(html, ">Top driver<")).toContain(`href="/stablecoin/${last.id}/#report-card"`);
  });

  it.each([
    ["usdu-usdu-finance", "Self-referential claim (Curve LP in USDU/EURU and USDU/CHFU pools (CurveSeedAdapterV1)) 85% · 4 slices"],
    ["alusd-alchemix", "InfiniFi siUSD position (Ethereum MYT) 37% of scoped reserve report"],
    ["lisusd-lista", "slisBNB-backed Lista Lending loans 94% of scoped reserve report"],
    ["nusd-nexus", "USDT in the Ethereum Synapse nexus pool 57% of nominal pool balances"],
    ["satusd-river", "Prime Vault custodial BTC collateral (bfBTC on BNB Chain, uniBTC on Base and BOB) 63% of gross product deposits"],
    ["xo-exodus", "Allocation unavailable"],
    ["stusd-stoneyield", "Selected holdings only"],
    ["dusd-alto", "frxUSD held by the DUSD USMs, credit-line pool share and mint markets 100% of reviewed outside collateral"],
    ["avusd-avant", "Allocation unavailable"],
  ])("uses the reviewed reserve scope in the %s cell", async (id, label) => {
    const meta = (await loadClientStablecoinDetail(id))!;
    const coin = { ...makeCoin(meta.id, meta.symbol), meta };
    const html = renderCoins(coin);
    expect(metricRow(html, "Largest reserve exposure")).toContain(label);
  });

  it("does not frame unequal directional activity as a universal best value", () => {
    const minting = makeCoin("usdt", "USDT");
    const burning = makeCoin("usdc", "USDC");
    burning.flow = { ...burning.flow!, netFlow24hUsd: -2_000_000, pressureShiftScore: -28 };
    const html = renderCoins(minting, burning);
    expect(html).toContain("+$1.00M");
    expect(html).toContain("-$2.00M");
    expect(html).not.toMatch(/\bbest\b/i);
  });

  it("leads Overview with coin state and mutes an unpriced Peg Score", () => {
    const halted = makeCoin("iusd-initia", "iUSD");
    halted.coinStates = [{ kind: "critical", notice: { type: "danger", title: "Initia chain halted" } }];
    halted.pegDetails = { ...halted.pegDetails!, pegScore: 100, currentPriceUnavailable: true };
    const calm = makeCoin("usdc-circle", "USDC");
    calm.coinStates = [];
    const unknown = makeCoin("usdt-tether", "USDT");
    const html = renderCoins(halted, calm, unknown);
    const firstRow = metricRow(html, 'scope="row"');
    for (const text of ["Current state", "Critical notice · Initia chain halted", ">None<", "No comparable data available"]) expect(firstRow).toContain(text);
    const stateRow = (coin: ComparisonCoinEntry) => metricRow(renderCoins(coin), 'scope="row"');
    for (const gap of [
      { stress: null }, { pegDetails: null }, { pegDetails: makePegSummaryCoin({ currentPriceUnavailable: true }) },
      { pegDetails: makePegSummaryCoin({ pegReferenceUnavailable: true }) }, { pegDetails: makePegSummaryCoin({ currentDeviationBps: null }) },
    ]) {
      expect(stateRow({ ...calm, ...gap })).toContain("No comparable data available");
    }
    expect(stateRow({ ...calm, pegDetails: null, stress: null,
      meta: { ...calm.meta, flags: { ...calm.meta.flags, navToken: true } } })).toContain(">None<");
    const pegScore = metricRow(html, "Peg Score");
    expect(pegScore?.match(/>no usable current price</g)).toHaveLength(1);
    for (const text of ["100/100", "95/100"]) expect(pegScore).toContain(text);
  });

  it("keeps a pipeline-gap card out of the withheld top-driver chip", () => {
    const coin = makeCoin("xmd", "XMD");
    coin.safetyCard = makeReportCardsV9PipelineGapCard();
    const html = renderCoins(coin);
    expect(html).toContain("Pipeline gap");
    expect(html).toContain("No Safety Score published");
    expect(html).not.toContain("Score withheld");
    const driverRow = metricRow(html, "Top driver");
    expect(driverRow).toContain("No comparable data available");
    expect(driverRow).not.toContain("Required evidence is withheld");
  });

  it("labels unwired evidence freshness honestly in both evidence and driver rows", () => {
    const coin = makeCoin();
    coin.safetyCard = {
      ...coin.safetyCard!,
      evidence: { level: "limited", freshness: "unknown", reasons: [] },
    };
    const html = renderCoins(coin);
    expect(html).toContain("Limited · Freshness not assessed");
    expect(html).toContain("Evidence age not assessed");
    expect(html).not.toContain("Evidence age unknown");
  });

  it("pairs current deviation and confidence with the displayed quote despite stale analytics", () => {
    const coin = makeCoin("usdc-circle", "USDC");
    coin.data.price = 0.8;
    coin.data.priceConfidence = "fallback";
    coin.data.currentPeg = { ...currentPeg, currentDeviationBps: -2000 };
    const html = renderCoins(coin);
    expect(html).toContain("-2000 bps");
    expect(html).toContain("Fallback");
    expect(metricRow(html, "Sources checked")).toContain("0 sources");
  });

  it("counts only checks on the displayed quote", () => {
    const coin = makeCoin();
    const depth = () => metricRow(renderCoins(coin), "Sources checked");
    expect(depth()).toContain("—");
    coin.data = makeStablecoin({
      currentPeg, priceSource: "coingecko", consensusSources: ["coingecko"], priceConfidence: "single-source",
      priceObservedAt: 9, priceObservedAtMode: "upstream", priceChecks: [{ kind: "jupiter", source: "jupiter",
        mint: "m", blockId: 1, liquidityUsd: 1e6, priceUsd: 0.98, observedAt: 9, checkedAt: 10, freshnessBudgetSec: 60, agrees: false }],
    });
    expect(depth()).toContain("2 sources");
    coin.data.currentPeg = undefined;
    coin.data.priceSyncedAt = 11;
    expect(depth()).toContain(">1 source<");
    coin.data.price = null;
    expect(depth()).toContain("—");
  });

  it("keeps the fixed EUR quote in USD when the quote-matched summary rejects its legacy reference", () => {
    const coin = makeCoin("eurc-circle", "EURC");
    coin.meta.flags.pegCurrency = "EUR";
    const rejected = makeFxCurrentPeg("stale-reference", null);
    coin.data = { ...coin.data, id: coin.id, pegType: "peggedEUR", price: 1.122, priceSource: "coingecko",
      priceObservedAt: FX_REOPEN_QUOTE_AT,
      currentPeg: { ...rejected, referenceAdmission: undefined, admittedDeviationBps: undefined } };
    coin.pegDetails = { ...makePegSummaryCoin({ id: coin.id, price: 1.122, priceObservedAt: FX_REOPEN_QUOTE_AT }), ...rejected };
    const html = renderCoins(coin);
    expect(metricRow(html, "Price")).toContain("$1.1220");
    expect(html).toContain("Reference not yet updated");
  });

  it.each([
    ["admitted", FX_REOPEN_QUOTE_AT, "€1.1000"],
    ["stale-reference", FX_REOPEN_QUOTE_AT, "$1.2100"],
    ["admitted", FX_REOPEN_QUOTE_AT - 60, "$1.2100"],
  ] as const)("matches NAV pricing to the quote clock and %s FX evidence", (status, quoteAt, expected) => {
    const coin = makeCoin("eutbl-spiko", "EUTBL");
    coin.meta.flags = { ...coin.meta.flags, pegCurrency: "EUR", navToken: true };
    coin.data = { ...coin.data, pegType: "peggedEUR", price: 1.21, priceObservedAt: quoteAt, currentPeg };
    const peer = {
      ...makePegSummaryCoin({ pegCurrency: "EUR", pegType: "peggedEUR", priceObservedAt: FX_REOPEN_QUOTE_AT, price: 1.1 }),
      ...makeFxCurrentPeg(status, status === "admitted" ? 0 : null),
    };
    coin.navPriceReference = getQuoteMatchedNavPriceReference("EUR", quoteAt, [peer]);
    expect(metricRow(renderCoins(coin), "Price")).toContain(expected);
  });

  it("uses the observed USD price without a published per-coin conversion", () => {
    const coin = makeCoin("idrx-idrx", "IDRX");
    coin.meta.flags.pegCurrency = "IDR";
    coin.data = { ...coin.data, pegType: "peggedIDR", priceSource: "coingecko", price: 0.0000551640254 };
    const html = renderCoins(coin);
    expect(metricRow(html, "Price")).toContain("$0.00005516");
  });

  const occupancyRow = (html: string) => metricRow(html, "Time at peg · up to 90d");

  it("qualifies a two-day 100% occupancy with its basis, partial coverage and caveat", () => {
    const nowSec = 1_800_000_000;
    const recent = computeRecentPegStats([], nowSec - 2 * 86_400, nowSec)!;
    expect(recent).toMatchObject({ pegPct: 100, observedDays: 2, coverageLimited: true });
    const coin = makeCoin("usdt", "USDT");
    coin.pegDetails = { ...coin.pegDetails!, recent90d: recent };
    const html = renderCoins(coin);
    const row = occupancyRow(html);
    expect(row).toContain("100.00%");
    expect(row).toContain('100.00%<span class="text-muted-foreground" title="Based on 2d · Partial 90-day coverage"> · 2d<span class="sr-only"> of partial 90-day coverage</span></span>');
    expect(row).not.toContain("block text-muted-foreground");
    expect(html).not.toContain("At peg · 90d");
    const describedBy = row?.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(describedBy).toBeTruthy();
    expect(html).toContain(`id="${describedBy}" class="mt-0.5 block text-xs font-normal text-muted-foreground">Time at peg is a record-derived estimate, not proof of recovery or continuous observation. Tracking closure can leave unobserved time.</span>`);
  });

  it.each([
    ["full window", 90, 99.8, "99.80%", null],
    ["fractional positive basis", 0.4, 100, "100.00%", "&lt;1d"],
    ["blind window", 0, null, "—", "0d"],
    ["measured zero occupancy", 30, 0, "0.00%", "30d"],
  ] as const)("renders %s occupancy and limited coverage basis", (_, observedDays, pegPct, value, basis) => {
    const coin = makeCoin("usdt", "USDT");
    const recent90d = { ...coin.pegDetails!.recent90d!, observedDays, pegPct, coverageLimited: basis !== null };
    coin.pegDetails = { ...coin.pegDetails!, recent90d };
    const row = occupancyRow(renderCoins(coin));
    expect(row).toContain(value);
    if (basis) expect(row).toContain(`title="Based on ${basis} · Partial 90-day coverage"> · ${basis}`);
    else expect(row).not.toMatch(/Based on|Partial 90-day coverage/);
    if (pegPct == null) expect(row).not.toMatch(/100\.00%|>0\.00%/);
  });

  it("keeps missing recent stats a dash without a basis", () => {
    const coin = makeCoin("usdt", "USDT");
    coin.pegDetails = { ...coin.pegDetails!, recent90d: null };
    const row = occupancyRow(renderCoins(coin));
    expect(row).toContain("—");
    expect(row).not.toContain("Based on");
  });

  it.each([
    ["unusable price", null, false, false],
    ["NAV token", null, true, false],
    ["below event floor", 500, false, true],
    ["observed near peg", 2, false, false],
  ] as const)("reports incident absence without a peg verdict for %s", (_, currentDeviationBps, nav, depegEventCoverageLimited) => {
    const coin = makeCoin();
    coin.meta.flags.navToken = nav;
    coin.pegDetails = { ...coin.pegDetails!, currentDeviationBps, depegEventCoverageLimited };
    const row = metricRow(renderCoins(coin), "Open recorded incident");
    expect(row).toContain(">No<");
    expect(row).not.toContain("At peg");
  });

  it.each([true, null])("distinguishes an open incident from missing event coverage (%s)", (active) => {
    const coin = makeCoin();
    coin.pegDetails = active === null ? null : { ...coin.pegDetails!, activeDepeg: active };
    const row = metricRow(renderCoins(coin), "Open recorded incident");
    expect(row).toContain(active === null ? "—" : ">Yes<");
    expect(row).not.toContain(">No<");
  });

  it("keeps missing current supply unavailable instead of $0 or a -100% change", () => {
    const coin = makeCoin("usdt", "USDT");
    coin.data.circulatingPrevWeek = { peggedUSD: 98e9 };
    coin.data.circulating = {};
    const missing = renderCoins(coin);
    const contraction = /-100\.0+%|-100%/;
    expect(missing).not.toContain("$0.00");
    expect(missing).not.toMatch(contraction);
    coin.data.supplyChangeBaselines = undefined;
    coin.data.circulating = { peggedUSD: 0 };
    const zero = renderCoins(coin);
    expect(zero).toContain("$0.00");
    expect(zero).toMatch(contraction);
  });

  it.each([
    { currency: "EUR", pegType: "peggedEUR", price: 1.1 },
    { currency: "GOLD", pegType: "peggedGOLD", price: 3300 },
  ] as const)("names valuation-only $currency movement as USD market-cap change", ({ currency, pegType, price }) => {
    const coin = makeCoin();
    coin.meta.flags.pegCurrency = currency;
    // A fixed native balance revalues by 10% in USD; no token issuance.
    const baseline = { circulatingUsd: 1000, observedAt: 1_788_048_000, circulatingNative: null };
    coin.data = { ...coin.data, pegType, price, circulating: { [pegType]: 1100 },
      supplyChangeBaselines: { day: baseline, week: baseline, month: baseline } };
    const html = renderCoins(coin);
    for (const window of ["24h", "7d", "30d"]) {
      expect(metricRow(html, `Market-cap change · ${window}`)).toContain("+10.00%");
    }
    expect(html).toContain("USD-valued circulation, not token counts or price returns");
    expect(html).not.toContain("Supply change ·");
  });

  it("withholds market cap and its deltas when current supply is a partial-coverage remainder", () => {
    const coin = makeCoin();
    coin.data = { ...coin.data, supplyChainGuard: makeChainGapGuard(true) };
    const html = renderCoins(coin);
    const marketCap = metricRow(html, ">Market cap<");
    expect(marketCap).toContain("No comparable data available");
    expect(marketCap).not.toContain("$100");
    const rows = metricRows(html, "Market-cap change ·");
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toContain("No comparable data available");
      expect(row).not.toContain("%");
    }
  });

  it.each([
    [undefined, "+25.00%"], [{}, "No comparable data available"], [{ week: null }, "No comparable data available"],
  ] as const)("distinguishes omitted and withheld weekly market caps (%j)", (supplyChangeBaselines, expected) => {
    const coin = makeCoin();
    coin.data = { ...coin.data, supplyChangeBaselines, circulatingPrevDay: {}, circulatingPrevMonth: {},
      circulatingPrevWeek: { peggedUSD: 80_000_000_000 } };
    const html = renderCoins(coin);
    const rows = metricRows(html, "Market-cap change ·");
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.includes("7d"))).toContain(expected);
    for (const row of rows.filter((row) => !row.includes("7d"))) expect(row).toContain("No comparable data available");
  });

  it("does not report an unassessed binding cap as 'None' for non-rated cards", () => {
    const notRated = makeCoin("usdt", "USDT");
    notRated.safetyCard = makeReportCardsV9Card({ score: null });
    const pipelineGap = makeCoin("usdc", "USDC");
    pipelineGap.safetyCard = makeReportCardsV9PipelineGapCard("control", "A", { id: "usdc" });

    const html = renderCoins(notRated, pipelineGap);

    const row = metricRow(html, "Binding cap");
    expect(row).not.toContain(">None<");
    expect(row?.match(/No comparable data available/g)).toHaveLength(2);
    expect(html).toContain("Pipeline gap");
    expect(html).toContain("No Safety Score published");
  });

  it("keeps 'None' for a rated card without a binding cap", () => {
    const coin = makeCoin("usdt", "USDT");
    const row = metricRow(renderCoins(coin), "Binding cap");
    expect(row).toContain(">None<");
  });

  it("resolves variant parents and scored dependencies to reader-facing labels", () => {
    const coin = makeCoin("savings-usdt", "SUSDT");
    coin.meta = { ...coin.meta, variantOf: "usdt-tether", variantKind: "savings-passthrough" };
    coin.safetyCard = {
      ...coin.safetyCard!,
      dependencies: {
        ...coin.safetyCard!.dependencies,
        serial: [{
          upstreamAssetId: "usdc-circle", score: 84, ratingStatus: "rated",
          partialEvidence: null, causeGapRefs: [], limitedEvidenceCauses: [], blocked: false,
        }],
        basket: [],
      },
    };

    const html = renderCoins(coin);

    const variantRow = metricRow(html, "Variant relationship");
    expect(variantRow).toContain("Savings variant of Tether (USDT)");
    expect(variantRow).not.toContain("usdt-tether");
    const dependencyRow = metricRow(html, "Scored dependencies");
    expect(dependencyRow).toContain("USDC");
    expect(dependencyRow).not.toContain("usdc-circle");
  });

  it("names an untracked variant parent without exposing its id", () => {
    const coin = makeCoin("savings-unknown", "SUNK");
    coin.meta = { ...coin.meta, variantOf: "unknown-parent", variantKind: "savings-passthrough" };
    const row = metricRow(renderCoins(coin), "Variant relationship");
    expect(row).toContain("Savings variant of an untracked asset");
    expect(row).not.toContain("unknown-parent");
  });

  it("renders sticky page header, section jumps, Differences only control, SafetyGradeBadge, and semantic DEWS styles", () => {
    const a = makeCoin("usdc-circle", "USDC");
    const b = makeCoin("usdt-tether", "USDT");
    b.stress = {
      band: "WARNING",
      score: 68,
      signals: {},
      computedAt: 1_788_048_000,
      methodologyVersion: "2.0",
    };
    const html = renderCoins(a, b);
    expect(html).toContain("Differences only");
    expect(html).toContain('aria-label="Jump to comparison section"');
    expect(html).toContain('href="#compare-section-overview"');
    expect(html).toContain('href="#compare-section-exit"');
    expect(html).toContain('aria-label="Safety grade A-, score 84"');
    expect(html).toContain("Warning");
    expect(html).toContain("68");
    expect(html).not.toContain("Exact V10 pillars");
  });
});
