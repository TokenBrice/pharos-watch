import { describe, it, expect } from "vitest";
import {
  detectDefiLlamaContractFillDefaultPrices,
  detectDefiLlamaListFillDefaultPrices,
  hasDepegAuthoritativeSource,
  isReplaySafePriceSource,
} from "@shared/lib/pricing-source-policy";
import {
  resolveContractFillLineageGroup,
  validateFallbackPriceCandidate,
  validatePrimaryPriceCandidate,
  validatePublishedAssetPrice,
} from "../price-publish-policy";
import type { PriceValidationContext } from "../price-validation";
import { hasPublishableCurrentPrice } from "../price-publication-state";
import { midDivergenceBps, pricesAgreeWithinBps } from "../price-divergence";

const severe = "severe_downside_requires_corroboration";
const weak = "weak_fallback_depeg_requires_corroboration";
const exactPar = "exact_par_list_price_requires_corroboration";
const fillReason = "list_fill_default_requires_corroboration";
const continuity = "open_confirmed_depeg_continuity";
const USD_CONTEXT: PriceValidationContext = {
  pegClass: "usd",
  pegType: "peggedUSD",
  navToken: false,
  tracked: true,
};

describe("fiat upper-band publication", () => {
  it.each([
    ["reviewed-range premium", 1.23, "kraken", { kraken: 1.23, binance: 1.231 }, true],
    ["exact boundary", 1.19, "kraken", { kraken: 1.19, binance: 1.19 }, true],
    ["lone price", 1.23, "kraken", undefined, false],
    ["different magnitude", 1.23, "kraken", { kraken: 1.23, binance: 1.48 }, false],
    ["different magnitudes around the candidate", 1.23, "kraken+binance", { kraken: 1.225, binance: 1.235 }, false],
    ["selected price lacks direct support", 1.23, "coingecko", { kraken: 1.23, binance: 1.23 }, false],
    ["same family", 1.23, "coingecko", { coingecko: 1.23, "coingecko-low-volume": 1.23 }, false],
    ["list aggregators only", 1.23, "coingecko", { coingecko: 1.23, "defillama-list": 1.23 }, false],
    ["converted vote", 1.23, "kraken", { kraken: 1.23, "coingecko-native-implied": 1.23 }, false],
    ["potential venue mirror", 1.23, "kraken", { kraken: 1.23, "cg-ticker": 1.23 }, false],
    ["stale pool clock", 1.23, "kraken", { kraken: 1.23, "curve-dex": 1.23 }, false],
  ] as const)("evaluates %s", (_name, ratio, source, quotes, accepted) => {
    const par = 0.2;
    const candidatePrices = quotes && Object.fromEntries(Object.entries(quotes).map(([key, value]) => [key, value * par]));
    const now = Math.floor(Date.now() / 1000);
    const fiatPremiumEvidence = Object.fromEntries(Object.entries(candidatePrices ?? {}).map(([key, priceUsd]) => [key, {
      priceUsd,
      observedAtSec: now - (key === "curve-dex" ? 6_000 : 60),
      upstreamKeys: [`venue:${key === "cg-ticker" ? "kraken" : key}`],
    }]));
    const decision = validatePrimaryPriceCandidate({
      price: par * ratio, source, confidence: "high", candidatePrices, fiatPremiumEvidence,
      validationContext: { ...USD_CONTEXT, pegClass: "fiat_fx", pegType: "peggedREAL" },
      validationReferences: { rates: { peggedREAL: par }, type: "fresh", updatedAt: null },
    });
    expect(decision).toEqual({
      accepted, reason: accepted ? "corroborated_fiat_premium" : "fiat_upper_band_requires_corroboration",
    });
  });
});

const jump = "temporal_jump_requires_corroboration";
const lists = "coingecko+defillama-list";
const prev = (price: number) => ({ ...priceRow(price, "pyth", "high"), observedAt: null });
const priceRow = (price: number, source: string, confidence: "fallback" | "low" | "single-source" | "high") => ({ price, source, confidence, agreeSources: source.split("+") });

describe("validatePrimaryPriceCandidate — severe downside with directional corroboration", () => {
  it("requires disjoint upstreams for severe downside even when two source names agree", () => {
    const pool = "ethereum:0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";
    const input = {
      price: 0.45, source: "bitstamp", confidence: "high" as const,
      agreeSources: ["bitstamp", "curve-onchain"],
      candidatePrices: { bitstamp: 0.45, "curve-onchain": 0.45 },
      validationContext: USD_CONTEXT,
    };
    expect(validatePrimaryPriceCandidate(input).accepted).toBe(true);
    expect(validatePrimaryPriceCandidate({
      ...input,
      upstreamKeysBySource: { bitstamp: ["venue:bitstamp"], "curve-onchain": [pool, "venue:bitstamp"] },
    })).toMatchObject({ accepted: false, reason: severe });
    expect(validatePrimaryPriceCandidate({
      ...input, confidence: "low", source: "coinbase", agreeSources: ["coinbase"],
      candidatePrices: { coinbase: 0.45, "curve-onchain": 0.36 },
      upstreamKeysBySource: { coinbase: ["venue:coinbase"], "curve-onchain": [pool, "venue:bitstamp"] },
    }).accepted).toBe(true);
  });

  it("does not let the native CG-dependent leg bypass severe-downside or temporal-jump guards", () => {
    expect(validatePrimaryPriceCandidate({
      ...priceRow(0.38, "hive-native-cg", "single-source"), candidatePrices: { "hive-native-cg": 0.38, coingecko: 0.39 },
      validationContext: { ...USD_CONTEXT, stablecoinId: "hbd-hive" },
    })).toMatchObject({ accepted: false, reason: severe });
    expect(validatePrimaryPriceCandidate({
      ...priceRow(0.7, "hive-native-cg", "single-source"),
      validationContext: { ...USD_CONTEXT, stablecoinId: "hbd-hive" },
      previousTrustedPrice: { ...priceRow(1, "coingecko", "single-source"), observedAt: null },
    })).toMatchObject({ accepted: false, reason: jump });
  });
  const severeCases: Array<[string, Omit<Parameters<typeof validatePrimaryPriceCandidate>[0], "validationContext">, boolean, string?]> = [
    ["rejects uncorroborated AZND exact-pool severe downside", priceRow(0.38, "curve-thin-onchain", "fallback"), false, severe],
    ["rejects uncorroborated AZND exact-pool temporal jump", { ...priceRow(0.7, "curve-thin-onchain", "fallback"), previousTrustedPrice: prev(1) }, false, jump],
    ["rejects severe downside with single source", priceRow(0.38, "pyth", "low"), false, severe],
    ["keeps VUSD dex-promoted subject to severe-downside corroboration", { ...priceRow(0.38, "dex-promoted", "single-source"), candidatePrices: { "dex-promoted": 0.38 } }, false, severe],
    ["accepts severe downside when 2+ candidate sources confirm", { ...priceRow(0.38, "pyth", "low"), candidatePrices: { coingecko: 0.39, pyth: 0.38, "defillama-list": 0.51 } }, true],
    ["rejects severe downside when only correlated list aggregators corroborate", { ...priceRow(0.38, lists, "low"), candidatePrices: { coingecko: 0.39, "defillama-list": 0.38 } }, false, severe],
    ["accepts corroborated severe downside despite large jump from previous trusted price", { ...priceRow(0.1525, lists, "low"), candidatePrices: { coingecko: 0.1525, "defillama-list": 0.1524, pyth: 0.151, "dex-promoted": 1.0007 }, previousTrustedPrice: prev(1.0007) }, true],
    ["rejects severe downside when only 1 candidate source is severe", { ...priceRow(0.45, "pyth", "low"), candidatePrices: { coingecko: 0.92, pyth: 0.45 } }, false, severe],
    ["allows exempt sources without candidatePrices", priceRow(0.3, "pool-tvl-weighted", "low"), true],
    ["allows high confidence with 2+ agree sources", priceRow(0.35, "coingecko+pyth", "high"), true],
    ["rejects severe downside corroborated only by CoinGecko paths", { ...priceRow(0.38, "coingecko+coingecko-onchain-address", "high"), candidatePrices: { coingecko: 0.38, "coingecko-onchain-address": 0.38 } }, false, severe],
    ["allows when previous trusted price was also severe downside", { ...priceRow(0.38, "pyth", "low"), previousTrustedPrice: { ...priceRow(0.4, "coingecko", "low"), observedAt: null } }, true],
    ["does not trigger directional corroboration for non-severe prices", { ...priceRow(0.85, "pyth", "low"), candidatePrices: { coingecko: 0.3, pyth: 0.85 } }, true],
  ];

  it.each(severeCases)("%s", (label, input, accepted, reason) => {
    const id = label.includes("AZND") ? "aznd-mu-digital" : label.includes("VUSD") ? "vusd-virtue" : undefined;
    const decision = validatePrimaryPriceCandidate({ ...input, validationContext: id ? { ...USD_CONTEXT, stablecoinId: id } : USD_CONTEXT });
    expect(decision).not.toHaveProperty("confidenceCap");
    expect(decision).not.toHaveProperty("publicationReason");
    expect(decision.accepted).toBe(accepted);
    if (reason) expect(decision.reason).toBe(reason);
  });
});

describe("validatePublishedAssetPrice — candidatePrices as a separate argument", () => {
  it.each([true, false])("enforces severe-downside corroboration (with candidatePrices: %s)", (withCandidates) => {
    const decision = validatePublishedAssetPrice({
      asset: { price: 0.38, priceSource: "pyth", priceConfidence: "low", agreeSources: ["pyth"] },
      ...(withCandidates ? { candidatePrices: { coingecko: 0.39, pyth: 0.38, "defillama-list": 0.51 } } : {}),
      validationContext: USD_CONTEXT,
    });
    expect(decision.accepted).toBe(withCandidates);
    if (!withCandidates) expect(decision.reason).toBe(severe);
  });
});

describe("DefiLlama exact-reference and fill defaults", () => {
  const FILL = 0.9990120985638516;
  const LIST_FILL = { value: FILL, upstreamSource: "defillama" };
  const CONTRACT_FILL = 0.99987355779;

  const list = "defillama-list", contract = "defillama-contract";
  const listQuote = (price: number, listFillDefault?: typeof LIST_FILL) => () =>
    validatePrimaryPriceCandidate({ ...priceRow(price, list, "single-source"), listFillDefault, validationContext: USD_CONTEXT });
  const published = (price: number, priceSource: string, priceListFillDefault?: typeof LIST_FILL) => () =>
    validatePublishedAssetPrice({ asset: { price, priceSource, priceConfidence: priceSource.includes("+") ? "high" : "single-source",
      agreeSources: priceSource.split("+"), priceListFillDefault }, validationContext: USD_CONTEXT });
  const fallback = (price: number, corroborated = false) => () => validateFallbackPriceCandidate({
    ...priceRow(price, contract, "fallback"), validationContext: USD_CONTEXT,
    ...(price === FILL && { listFillDefault: LIST_FILL }),
    ...(price === CONTRACT_FILL && { contractFillDefault: { value: price } }),
    ...(corroborated && { agreeSources: [contract, "coinmarketcap"] }),
  });
  it.each([
    ["sole list exact-par", listQuote(1), false, exactPar],
    ["retained list exact-par", published(1, "defillama"), false, exactPar],
    ["sole contract exact-par", fallback(1), false, exactPar],
    ["corroborated exact-par", () => validatePrimaryPriceCandidate({
      ...priceRow(1, lists, "high"), validationContext: USD_CONTEXT,
    }), true, undefined],
    ["non-reference list quote", listQuote(.999), true, undefined],
    ["sole list fill default", listQuote(FILL, LIST_FILL), false, fillReason],
    ["retained list fill default", published(FILL, "defillama", LIST_FILL), false, fillReason],
    ["cg-attributed list fill", published(FILL, "coingecko", { value: FILL, upstreamSource: "coingecko" }), false, fillReason],
    ["contract at list fill default", fallback(FILL), false, fillReason],
    ["corroborated list fill", published(FILL, lists, LIST_FILL), true, undefined],
    ["unflagged list price", listQuote(FILL), true, undefined],
    ["uncorroborated contract fill", fallback(CONTRACT_FILL), false, "contract_fill_default_requires_corroboration"],
    ["corroborated contract fill", fallback(CONTRACT_FILL, true), true, undefined],
  ])("evaluates %s", (_label, run, accepted, reason) => {
    const decision = run();
    expect(decision.accepted).toBe(accepted);
    if (reason) expect(decision.reason).toBe(reason);
  });

  it("applies exact-reference checks to non-USD pegs and detects list/contract fill defaults", () => {
    const phpContext: PriceValidationContext = { stablecoinId: "test-php", pegCurrency: "PHP", pegType: "peggedPHP", pegClass: "fiat_fx", navToken: false, tracked: true };
    const references = { rates: { peggedPHP: 0.01755 }, type: "fresh" as const, updatedAt: 1_800_000_000 };
    expect(validatePrimaryPriceCandidate({ ...priceRow(0.01755, "defillama-list", "single-source"), validationContext: phpContext, validationReferences: references })).toMatchObject({ accepted: false, reason: exactPar });
    expect(validatePrimaryPriceCandidate({ ...priceRow(0.0175, "defillama-list", "single-source"), validationContext: phpContext, validationReferences: references }).accepted).toBe(true);
    const listRows = (n: number, price: number) => Array.from({ length: n }, (_, i) => ({ id: `list-${i}`, price }));
    expect(detectDefiLlamaListFillDefaultPrices(listRows(5, FILL))).toEqual(new Set([FILL]));
    expect(detectDefiLlamaListFillDefaultPrices(listRows(4, 0.999520515794015)).size).toBe(0);
    const contractRows = (ids: string[], tokenKey?: string) => ids.map((id) => ({ id, price: CONTRACT_FILL, lineageGroup: resolveContractFillLineageGroup(id), tokenKey }));
    expect(detectDefiLlamaContractFillDefaultPrices(contractRows(["nusd-nexus", "usdu-usdu-finance"]))).toEqual(new Set([CONTRACT_FILL]));
    expect(detectDefiLlamaContractFillDefaultPrices(contractRows(["rwausdi-multipli", "m-m0", "nusd-nexus", "usdu-usdu-finance"]))).toEqual(new Set([CONTRACT_FILL]));
    expect(resolveContractFillLineageGroup("ausd-agora")).not.toBe(resolveContractFillLineageGroup("usdc-circle"));
    for (const related of [
      contractRows(["usdc-circle", "iusd-initia"]),
      contractRows(["m-m0", "wm-m0", "mantrausd-mantra"]),
      contractRows(["pyusd-paypal", "pyusdx-moonpay"]),
      contractRows(["gho-aave", "stkgho-umbrella-aave"]),
      contractRows(["nusd-nexus", "usdu-usdu-finance"], "ethereum:0xshared"),
    ]) {
      expect(detectDefiLlamaContractFillDefaultPrices(related).size).toBe(0);
    }
  });
});

describe("validatePrimaryPriceCandidate — weak fallback fixed-peg depegs", () => {
  it("accepts a legacy exact-pool display route without granting depeg authority", () => {
    const decision = validatePrimaryPriceCandidate({
      ...priceRow(0.01621, "uniswap-v3-exact", "fallback"),
      validationContext: { stablecoinId: "test-php", pegCurrency: "PHP", pegType: "peggedPHP", pegClass: "fiat_fx", navToken: false, tracked: true },
      validationReferences: { rates: { peggedPHP: 0.01755 }, type: "fresh", updatedAt: Math.floor(Date.now() / 1000) },
    });
    expect(decision.accepted).toBe(true);
    expect(hasDepegAuthoritativeSource(["uniswap-v3-exact"])).toBe(false);
    expect(isReplaySafePriceSource("uniswap-v3-exact")).toBe(false);
  });

  const weakCases: Array<[string, "primary" | "fallback", Omit<Parameters<typeof validatePrimaryPriceCandidate>[0], "validationContext">, boolean, string?]> = [
    ["rejects depeg-sized address-provider quote", "primary", priceRow(0.9459920248, "coingecko-onchain-address", "single-source"), false, weak],
    ["accepts Jupiter plus CoinGecko", "fallback", { ...priceRow(.75, "jupiter", "fallback"), candidatePrices: { coingecko: .75 } }, true],
    ["rejects Jupiter plus Orca", "fallback", { ...priceRow(.75, "jupiter", "fallback"), candidatePrices: { "orca-dex": .75 } }, false],
    ["rejects Jupiter plus CG onchain", "fallback", { ...priceRow(.75, "jupiter", "fallback"), candidatePrices: { "coingecko-onchain-address": .75 } }, false],
    ["accepts near-peg address-provider quote", "primary", priceRow(0.99967, "coingecko-onchain-address", "single-source"), true],
    ["allows exact DefiLlama contract fallback", "primary", priceRow(0.9459920248, "defillama-contract", "single-source"), true],
    ["allows depeg-sized hard-source quotes", "primary", priceRow(0.9459920248, "pyth", "single-source"), true],
    ["accepts severe exact-address fallback corroborated by independent quote", "fallback", { ...priceRow(0.3904, "dexscreener-exact", "fallback"), candidatePrices: { coingecko: 0.390247, "dexscreener-exact": 0.3904 } }, true],
    ["withholds a CoinMarketCap-only quote 5% or more from par", "fallback", priceRow(1.0847, "coinmarketcap", "fallback"), false, weak],
    ["rejects severe fallback evidence from list aggregators only", "fallback", { ...priceRow(0.3904, "coinmarketcap", "fallback"), candidatePrices: { coingecko: 0.390247, "defillama-list": 0.3903, coinmarketcap: 0.3904 } }, false, severe],
    ["does not use severe candidate evidence to admit non-severe fallback", "fallback", { ...priceRow(0.94, "dexscreener-exact", "fallback"), candidatePrices: { coingecko: 0.390247, pyth: 0.3904, "dexscreener-exact": 0.94 } }, false, weak],
  ];

  it.each(weakCases)("%s", (_name, mode, input, accepted, reason) => {
    const decision = (mode === "primary" ? validatePrimaryPriceCandidate : validateFallbackPriceCandidate)({ ...input, validationContext: USD_CONTEXT });
    expect(decision.accepted).toBe(accepted);
    if (reason) expect(decision.reason).toBe(reason);
  });
});

describe("open confirmed depeg continuity", () => {
  type ContinuityExtra = Pick<Parameters<typeof validatePrimaryPriceCandidate>[0], "previousTrustedPrice" | "upstreamKeysBySource">;
  const cases: Array<[string, "primary" | "fallback", number, string, "high" | "single-source" | "fallback", Record<string, number>, "above" | "below" | null | undefined, boolean, string, boolean, ContinuityExtra?]> = [
    ["pmUSD-like primary list aggregators publish low", "primary", 0.40765, lists, "single-source", { coingecko: 0.4078, "defillama-list": 0.4075 }, "below", true, continuity, true],
    ["pmUSD-like fallback list aggregators publish low", "fallback", 0.408, "defillama-contract", "fallback", { coingecko: 0.4078, "defillama-contract": 0.408 }, "below", true, continuity, true],
    ["weak-fallback 5-50% dead zone (below) publishes low", "fallback", 0.75, "dexscreener-exact", "fallback", { "dexscreener-exact": 0.75, coingecko: 0.76 }, "below", true, continuity, true],
    ["weak fallback with agreeing independent family", "fallback", 1.1, "dexscreener-exact", "fallback", { "dexscreener-exact": 1.1, coingecko: 1.105 }, "above", true, "within_reference_band", false],
    ["deepening temporal jump from par publishes low", "primary", 0.408, lists, "single-source", { coingecko: 0.408, "defillama-list": 0.4075 }, "below", true, continuity, true, { previousTrustedPrice: prev(1) }],
    ["already-corroborated hard severe downside keeps normal acceptance", "primary", 0.408, "coingecko+curve-onchain", "high", { coingecko: 0.408, "curve-onchain": 0.4075 }, "below", true, "within_reference_band", false],
    ["no open event keeps severe downside withheld", "primary", 0.408, lists, "single-source", { coingecko: 0.408, "defillama-list": 0.4075 }, null, false, severe, false],
    ["unavailable open event state keeps dead zone withheld", "fallback", 0.75, "dexscreener-exact", "fallback", { "dexscreener-exact": 0.75, coingecko: 0.76 }, undefined, false, weak, false],
    ["single family CG+CG-onchain stays withheld", "fallback", 0.408, "coingecko-onchain-address", "fallback", { coingecko: 0.408, "coingecko-onchain-address": 0.4075 }, "below", false, severe, false],
    ["single family DL list+contract stays withheld", "fallback", 0.408, "defillama-contract", "fallback", { "defillama-list": 0.408, "defillama-contract": 0.4075 }, "below", false, severe, false],
    ["shared upstream identity stays withheld", "primary", 0.408, lists, "single-source", { coingecko: 0.408, "defillama-list": 0.4075 }, "below", false, severe, false, { upstreamKeysBySource: { coingecko: ["pool:shared"], "defillama-list": ["pool:shared"] } }],
    ["inter-family spread > 500 bps stays withheld", "primary", 0.4, "coingecko", "single-source", { coingecko: 0.4, "defillama-list": 0.43 }, "below", false, severe, false],
    ["direction mismatch stays withheld", "fallback", 1.1, "dexscreener-exact", "fallback", { "dexscreener-exact": 1.1, coingecko: 1.11 }, "below", false, weak, false],
    ["recovery temporal jump toward peg stays withheld", "primary", 0.9, lists, "single-source", { coingecko: 0.9, "defillama-list": 0.901 }, "below", false, jump, false, { previousTrustedPrice: prev(0.4) }],
    ["recovery jump to par on open above stays withheld", "primary", 1, lists, "single-source", { coingecko: 1, "defillama-list": 1 }, "above", false, jump, false, { previousTrustedPrice: prev(1.3) }],
  ];

  it.each(cases)("%s", (_name, mode, price, source, confidence, candidatePrices, openDir, accepted, reason, lowCap, extra) => {
    const decision = (mode === "primary" ? validatePrimaryPriceCandidate : validateFallbackPriceCandidate)({
      price, source, confidence, agreeSources: source.split("+"), candidatePrices,
      openConfirmedDepeg: openDir ? { direction: openDir } : openDir,
      validationContext: USD_CONTEXT, ...extra,
    });
    expect(decision).toEqual({
      accepted, reason,
      ...(reason === severe && { withheldSevereQuote: expect.objectContaining({ price, source, reason }) }),
      ...(lowCap ? { confidenceCap: "low", publicationReason: "open-confirmed-depeg-continuity" } : {}),
    });
  });
});

describe("price-publication-state", () => {
  const at = 1_800_000_000;
  it.each([
    [1, "coingecko", { priceObservedAt: at }, true],
    [0, "coingecko", { priceObservedAt: at }, false],
    [Number.NaN, "coingecko", { priceObservedAt: at }, false],
    [1, "missing", { priceObservedAt: at }, false],
    [1, "coingecko", {}, false],
    [1, "coingecko-onchain-address", { priceUpdatedAt: at }, true],
    [1, "dexpaprika-address", { priceSyncedAt: at + 1 }, true],
  ] as const)("checks %s from %s against %j", (price, priceSource, clock, ok) => {
    expect(hasPublishableCurrentPrice({ price, priceSource, ...clock })).toBe(ok);
  });
});

describe("price-divergence", () => {
  it("computes symmetric mid-price divergence in basis points", () => {
    expect(midDivergenceBps(1, 1.01)).toBeCloseTo(99.50248756, 8);
    expect(midDivergenceBps(1.01, 1)).toBeCloseTo(99.50248756, 8);
  });

  it("checks agreement against a bps threshold", () => {
    expect(pricesAgreeWithinBps(1, 1.004, 50)).toBe(true);
    expect(pricesAgreeWithinBps(1, 1.008, 50)).toBe(false);
  });

  it("fails closed when the midpoint is invalid", () => {
    expect(midDivergenceBps(1, -1)).toBe(Number.POSITIVE_INFINITY);
    expect(pricesAgreeWithinBps(1, -1, 10_000)).toBe(false);
    expect(pricesAgreeWithinBps(Number.POSITIVE_INFINITY, 1, 10_000)).toBe(false);
  });
});
