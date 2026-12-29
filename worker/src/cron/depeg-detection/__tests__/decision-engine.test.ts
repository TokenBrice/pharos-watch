import { resolveDepegBasis } from "../../../lib/peg-reference-admission/basis";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import { seedOpenEvent } from "../../__tests__/detect-depegs.test-support";
import { persistDepegCommands } from "../persistence";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PegAssetBase } from "@shared/types/price";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { REFERENCE_CLOSURE_HOLD_BANDS_BPS } from "@shared/lib/depeg-config";
import { DEPEG_SUSTAINED_SINGLE_SOURCE_ONSET_SEC } from "@shared/lib/depeg-operational-config";
import { DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC } from "@shared/lib/depeg-closure";
import { buildConfirmationPlan } from "../../pending-depeg-confirmation";
import { collectConfirmationEvidence } from "../../pending-depeg-confirmation-evidence";
import { evaluatePromotionDecision } from "../../pending-depeg-confirmation-decision";
import { normalizePendingDepegRow } from "../../../lib/depeg-pending";
import { mockD1Strict } from "@shared/test-utils/mock-d1";
import { makePendingDepegRow } from "../../../test-helpers/pending-depeg-fixtures";
import { buildPrimaryConsensusResults } from "../../sync-stablecoins/enrich-prices-primary-consensus";
import { createEmptyPrimaryConsensusQuoteMaps } from "../../sync-stablecoins/enrich-prices-primary-provider-collection";
import type { PeggedAsset, PrimaryPriceResult } from "../../sync-stablecoins/enrich-prices-shared";
import { applyConsensusResults, createValidationContextResolver } from "../../sync-stablecoins/pricing";
import { normalizeStablecoinsPayload } from "../../sync-stablecoins/payload-normalize";
import { makeDepegRow } from "../../../test-helpers/__shared/fixtures";
import { admittedDepegRecoveryAt } from "../../../lib/depeg-admission";
import { decideDepegAsset, emitDepegDiagnostics } from "../decision-engine";
import type { DepegDetectionRow } from "../types";
import { assessDetectionReference, attachDetectionReferenceContext as attachReference, canPersistPeerEvents, detectionPrice, getTradedNativeEvidence, independentPrimaryTrustInput, sourceObservationClock } from "../../../lib/peg-reference-admission/reference-policy";
import {
  BRZ, D, T0, T0_60, T1, T1_60, T2, T3, USDT, cgDlAsset, cgUpAsset, makeAsset, makeDexRow,
  pool, proto, recWin, referenceState, tradedPair, twoProtos, upAt, usdPeg,
} from "./reference-fixtures";

function brlBenchmark(rate: number, observedAt: number) {
  return clockedBenchmark("peggedREAL", rate, observedAt);
}
const brlPeg = brlBenchmark(0.191895, T0_60);

const usdMeta: StablecoinMeta = {
  id: USDT, name: "Tether", symbol: "USDT", geckoId: "tether",
  flags: { backing: "rwa-backed", pegCurrency: "USD", governance: "centralized", yieldBearing: false, rwa: true, navToken: false },
};
const makeMeta = (id: string, symbol: string, pegCurrency: StablecoinMeta["flags"]["pegCurrency"] = "USD", extra: Partial<StablecoinMeta> = {}): StablecoinMeta => ({
  ...usdMeta, id, name: symbol, symbol, geckoId: symbol.toLowerCase(), flags: { ...usdMeta.flags, pegCurrency }, ...extra,
});
const brlMeta = makeMeta(BRZ, "BRZ", "BRL", { name: "Brazilian Digital Token" });
const chfMeta = makeMeta("vchf-vnx", "VCHF", "CHF", { name: "VNX Swiss Franc", geckoId: "vnx-swiss-franc" });
const goldMeta = makeMeta("vnxau-vnx", "VNXAU", "GOLD", { name: "VNX Gold", geckoId: "vnx-gold", commodityOunces: 0.0321507466 });
// Local copy of ZARm metadata; PSI membership guarded by sync-stablecoins/__tests__/supply-gap-reconciliation.test.ts.
const zarMeta: StablecoinMeta = {
  id: "zarm-mento", name: "Mento South African Rand", symbol: "ZARm", geckoId: "celo-south-african-rand",
  flags: { backing: "crypto-backed", pegCurrency: "ZAR", governance: "centralized-dependent", yieldBearing: false, rwa: false, navToken: false },
};
const silverMeta: StablecoinMeta = { ...goldMeta, id: "xagm-matrixdock", commodityOunces: 1, flags: { ...goldMeta.flags, pegCurrency: "SILVER" } };

const usdInput = { now: T0, meta: usdMeta, ...usdPeg };
const weekend = Date.UTC(2026, 10, 14, 12) / 1_000;
const fridayBrlClose = Date.UTC(2026, 10, 13, 21, 55) / 1_000;
const peerVenues = ["binance", "coinbase", "kraken"];

function clockedBenchmark(peg: string, value: number, observedAt: number, kind: "fx" | "fallback" = "fx") {
  const pegRates = { [peg]: value };
  const fx = referenceState(pegRates, observedAt);
  const referenceContext = attachReference(pegRates, [], new Map(), new Set(), fx, fx.repricingByPeg);
  return { referenceContext, pegRates, pegRateSources: { [peg]: kind }, pegRateCounts: { [peg]: 0 } };
}
const peerMetadata = (peers: PegAssetBase[], meta: StablecoinMeta) => new Map(peers.map(({ id }) => [id, meta]));

function makeExistingEvent(overrides: Partial<DepegDetectionRow> = {}): DepegDetectionRow {
  return {
    ...makeDepegRow({ id: 7, stablecoin_id: BRZ, symbol: "BRZ", peg_type: "peggedREAL", direction: "above", peak_deviation_bps: 180, started_at: T0 - 3600, start_price: 0.1909, peak_price: 0.191, peg_reference: 0.18765951 }),
    confirmation_sources: null, pending_reason: null, ...overrides,
  };
}
const makeUsdEvent = (overrides: Partial<DepegDetectionRow> = {}, pricing = true): DepegDetectionRow =>
  makeExistingEvent({ stablecoin_id: USDT, symbol: "USDT", peg_type: "peggedUSD", direction: "below", ...(pricing ? eventPrices(-200, 0.98) : {}), peg_reference: 1, ...overrides });

type DecIn = Parameters<typeof decideDepegAsset>[0];
const fixtures = setupSqliteFixtures(afterEach);
const decide = decideDepegAsset;
const runUsd0 = (asset: Partial<PegAssetBase> = {}, extra: Partial<DecIn> = {}) => decide({ ...usdInput, asset: makeAsset(asset), ...extra });
const runUsd = (asset: Partial<PegAssetBase> = {}, extra: Partial<DecIn> = {}) => decide({ ...usdInput, now: T1, asset: makeAsset(asset), ...extra });
const runBrl = (price: number, extra: Partial<DecIn> = {}, assetExtra: Partial<PegAssetBase> = {}) =>
  decide({ now: T1, asset: makeAsset({ ...brzAssetFields, price, ...assetExtra }), meta: brlMeta, ...brlPeg, ...extra });

const diag = (message: string, level: "warn" | "log" = "warn") => [{ level, message }];
const keptOpen = (sym: string, dir: "below" | "above", g: number, c: number, highTvl = false) =>
  diag(`[depeg] Kept ${sym} open despite primary recovery: pool challengers still show the ${dir} depeg (groups=${g}, corroborating=${c}, highTvl=${highTvl})`);
const closeCmd = (id: number, endedAt: number, closeReason: string, extra: Record<string, unknown> = {}) =>
  ({ type: "close-event", id, endedAt, recoveryPrice: null, closeReason, ...extra });

const brzAssetFields = { id: BRZ, symbol: "BRZ", pegType: "peggedREAL" } as const;
const brzNativeEvent = () => makeExistingEvent({ direction: "below", ...eventPrices(-242, 0.9758), peg_reference: 1 });
const brzAsset = (price: number, overrides: Partial<PegAssetBase> = {}) => makeAsset({ ...brzAssetFields, price, priceObservedAt: T0_60, priceObservedAtMode: "upstream", ...overrides });
const tradedQuote = (stablecoinId: string, geckoId: string, pegCurrency: string, price: number, updatedAt: number) =>
  ({ stablecoinId, geckoId, pegCurrency, price, updatedAt, derivation: tradedPair });
const brzQuote = (price: number, updatedAt = T0_60) => tradedQuote(BRZ, "brz", "BRL", price, updatedAt);

const recovery = (first: number, last = first) => ({ recovery_first_seen_at: first, recovery_last_seen_at: last });
const nativeRecovery = { recovery_evidence_source: "native", ...recovery(T0_60, T0) } as const;
function atPar(at: number) {
  return {
    ...recovery(at), last_trusted_price_at: at, price_coverage_gap_started_at: at,
    price_coverage_json: JSON.stringify({ intervals: [], atParIntervals: [[at, at]], lastObservationKind: "trusted-at-par" }),
  };
}
const pendingCommand = (payload: Record<string, unknown>) => ({ type: "upsert-pending", payload });
const unavailable = (reason: string) => ({ kind: "unavailable", reason });
const beginRecovery = (id: number, at: number) => ({ type: "begin-recovery", id, firstSeenAt: at, lastSeenAt: at });
const clearRecovery = (id: number) => ({ type: "clear-recovery", id });
const nativeBrl = (price: number, quote: number) =>
  runBrl(price, { existing: brzNativeEvent(), nativePegQuote: brzQuote(quote, T1_60) });

function eventPrices(peak_deviation_bps: number, start_price: number, peak_price = start_price) {
  return { peak_deviation_bps, start_price, peak_price };
}
function coinFields({ id, symbol }: StablecoinMeta, pegType: string) {
  return { id, symbol, pegType };
}
function eventCoin({ id, symbol }: StablecoinMeta, pegType: string) {
  return { stablecoin_id: id, symbol, peg_type: pegType };
}

describe("decideDepegAsset", () => {
  it("orders promoted DEX consensus by its oldest agreeing observation across polls and changes of venue", () => {
    const meta = makeMeta("alusd-alchemix", "alUSD"), at = T0 - 840;
    function published(now: number, clock: number, price = 1, other = "balancer") {
      const { id, symbol } = meta;
      const asset: PeggedAsset = { id, symbol, name: symbol, pegType: "peggedUSD", circulating: { ethereum: 5e6 } };
      const legs = ["fluid", other].map((protocol, i) => {
        const pricePoolKeys = [`ethereum:0x${String(i + 1).padStart(40, "0")}`];
        return { ...proto(protocol, price - i * 0.0001, 3e6, clock + i * 30), pricePoolKeys, upstreamKeys: pricePoolKeys };
      });
      const results = new Map<string, PrimaryPriceResult>();
      buildPrimaryConsensusResults({ candidates: [asset], quoteMaps: createEmptyPrimaryConsensusQuoteMaps(), nowSec: now,
        dexRows: new Map(), dexPriceSources: new Map([[id, legs]]), resolveDlListQuote: () => undefined,
        results, stats: { attempted: 0, high: 0, singleSource: 0, cgOnly: 0, low: 0 } });
      applyConsensusResults({ assets: [asset], primaryPriceResults: results, validationContexts: createValidationContextResolver(), syncStartSec: now, reason: "primary" });
      const mark = normalizeStablecoinsPayload({ peggedAssets: [asset] }, now).peggedAssets[0];
      expect(mark).toMatchObject({ priceObservedAt: clock, priceSyncedAt: now, priceObservedAtMode: "local_fetch", priceConfidence: "high" });
      expect(sourceObservationClock(mark)).toBeNull();
      return { now, asset: mark, meta, ...usdPeg };
    }
    const open = makeUsdEvent({ stablecoin_id: meta.id, symbol: meta.symbol });
    const off = published(T1, at, 0.98);
    expect(decide(off).commands).toMatchObject([pendingCommand({ seenAt: T1, quoteObservedAt: at })]);
    expect(decide({ ...off, existing: open }).priceCoverage?.lastTrustedObservationAt).toBe(at);
    expect(decide(published(T1, T1 - 1801, 0.98)).commands).toEqual([]);
    const first = published(T0, at);
    expect(first.asset.price).toBeCloseTo(0.99995, 6);
    expect(decide({ ...first, existing: open }).commands).toEqual([beginRecovery(7, at)]);
    const existing = { ...open, ...atPar(at), recovery_last_seen_at: T0 };
    for (const input of [published(T1, at), published(T1, at - 1), published(T1, at, 1, "curve"), off]) {
      expect(decide({ ...input, existing })).toMatchObject({ commands: [], seenEventIds: [7], priceCoverage: { lastTrustedObservationAt: at } });
    }
    const replay = { ...published(T1, at), existing };
    const curve = { volume24hUsd: 1e5, ...pool(0.95, 52e6, "curve", "ethereum", "curve", T1_60), pricePoolKeys: [`ethereum:0x${"3".repeat(40)}`] };
    for (const veto of [
      { challengerPools: [curve] },
      { dexRow: makeDexRow(0.95), protocolSources: twoProtos(0.95) },
      { nativePegQuote: { ...brzQuote(0.95, T1_60), stablecoinId: meta.id, pegCurrency: "USD" } },
    ]) {
      expect.soft(decide({ ...replay, ...veto })).toMatchObject({ commands: [clearRecovery(7)], priceCoverage: { lastTrustedObservationAt: at } });
    }
    for (const ignored of [{ tvlUsd: 250_000 }, { observedAt: T1 + 1 }, { protocol: "fluid" }]) {
      expect(decide({ ...replay, challengerPools: [{ ...curve, ...ignored }] }).commands, JSON.stringify(ignored)).toEqual([]);
    }
    expect(decide({ ...replay, existing: { ...existing, recovery_evidence_source: "dex" },
      challengerPools: [{ ...curve, tvlUsd: 250_000 }] }).commands).toEqual([clearRecovery(7)]);
    expect(decide({ ...published(T1, at + 900, 1, "curve"), existing }).commands).toMatchObject([{ type: "close-event", closeReason: "recovered-primary" }]);
  });

  it("does not build persistence from repeated polls of the same explicitly undated Kraken trade", () => {
    const asset = makeAsset({ price: 0.987, priceSource: "kraken", agreeSources: ["kraken"], priceObservedAt: null, priceUpdatedAt: null, priceObservedAtMode: "unknown" });
    for (const now of [T0, T0 + 900]) {
      const d = decide({ ...usdInput, now, asset: { ...asset, priceQuoteBasis: "last-trade" } });
      expect(d.observation).toEqual(unavailable("primary-unusable"));
      expect(d.commands).toEqual([]);
    }
    expect(decide({ ...usdInput, asset }).commands).toMatchObject([pendingCommand({ price: 0.987, bps: -130 })]);
  });

  it("EURC weekend replay holds until Sunday 23:00 UTC and retains recovery onset", () => {
    const pegRates = { peggedEUR: 1.10 }, fx = referenceState(pegRates, Date.UTC(2026, 10, 20, 18, 30) / 1000, false);
    fx.sources = { frankfurter: "ok" };
    const meta = makeMeta("eurc-circle", "EURC", "EUR"), referenceContext = attachReference(pegRates, [], new Map(), new Set(), fx);
    for (const [hour, minute, expected] of [[22, 15, false], [23, 1, true]] as const) {
      const now = Date.UTC(2026, 10, 22, hour, minute) / 1000;
      const asset = makeAsset({ ...coinFields(meta, "peggedEUR"), price: 1.067, priceSource: "coingecko", ...upAt(now - 60) });
      const d = decide({ now, asset, meta, pegRates, pegRateSources: { peggedEUR: "fx" }, pegRateCounts: {}, referenceContext });
      expect(d.commands).toMatchObject(expected ? [pendingCommand({ bps: -300 })] : []);
      expect(admittedDepegRecoveryAt({ ...makeUsdEvent(eventCoin(meta, "peggedEUR")),
        last_trusted_price_at: now-5400, price_coverage_json: '{"intervals":[]}',
        started_at: now-7200, ended_at: now+1800, close_reason: "recovered-primary", recovery_price: 1.1,
        recovery_peg_reference: 1.1, recovery_confirmed_first_in_band_at: expected ? now+900 : now-7200 })).toBe(expected ? now+900 : null);
    }
  });

  it("retains a dated reference hold only while the same market closure explains the coverage gap", () => {
    const close = Date.UTC(2026, 10, 13, 22) / 1000, now = close + 120;
    const existing = makeExistingEvent({
      started_at: close - 2000, direction: "below", peak_deviation_bps: -360, ...recovery(close - 120, close - 60),
      last_trusted_price_at: close - 60, price_coverage_gap_started_at: null,
      price_coverage_json: JSON.stringify({ intervals: [[close - 900, close - 60]], lastObservationKind: "trusted-off-peg" }),
    });
    const input = { now, existing, meta: brlMeta, ...brlBenchmark(0.19, close - 60), asset: brzAsset(0.19, { priceSource: "coinbase", priceObservedAt: now - 10 }) };
    const d = decide(input);
    expect(d.commands).toEqual([clearRecovery(existing.id)]);
    expect(d.referenceHold?.hold).toEqual({ reason: "reference-market-closed", declaredAtSec: now, lastTrustedAtSec: close - 60, lastTrustedPeakBps: -360 });
    const held = { ...existing, reference_hold_json: JSON.stringify(d.referenceHold), price_coverage_gap_started_at: now, price_coverage_json: JSON.stringify({ intervals: [[close - 900, close - 60]], lastObservationKind: "blind" }) };
    expect(decide({ ...input, existing: held, now: now + 300 }).referenceHold?.hold).toEqual({ ...d.referenceHold!.hold, refreshedAtSec: now + 300 });
    expect(decide({ ...input, existing: { ...held, peak_deviation_bps: -400 }, now: now + 300 }).referenceHold).toBeUndefined();
    const reopened = Date.UTC(2026, 10, 15, 22, 2) / 1000;
    const reopening = { ...input, now: reopened, asset: { ...input.asset, priceObservedAt: reopened - 10 } };
    expect(decide({ ...reopening, existing: held }).referenceHold).toBeUndefined();
    const rechecked = { ...held, reference_hold_json: JSON.stringify({ ...d.referenceHold, hold: { ...d.referenceHold!.hold, refreshedAtSec: reopened - 900 } }) };
    expect(decide({ ...reopening, existing: rechecked }).referenceHold?.hold).toEqual({ ...d.referenceHold!.hold, refreshedAtSec: reopened });
    expect(decide({ ...input, existing: held, asset: { ...input.asset, priceObservedAt: null } }).referenceHold).toBeUndefined();
  });

  it("recovers native cNGN event 90738 from two dated USD/NGN observations", () => {
    const meta = makeMeta("cngn-compliant-naira", "cNGN", "NGN"), now = Date.UTC(2026, 10, 18, 13) / 1000;
    const existing = makeExistingEvent({ id: 90738, stablecoin_id: meta.id, symbol: meta.symbol, peg_type: "peggedNGN", peg_reference: 1, direction: "below", start_price: 0.94, started_at: now - D });
    const poolKey = "ethereum:0x0000000000000000000000000000000000000001";
    const obs = (at: number, priceSource: string) => ({
      ...clockedBenchmark("peggedNGN", 0.0007, at - 120), meta, now: at, existing,
      asset: makeAsset({ ...coinFields(meta, "peggedNGN"), price: 0.0007, priceSource, ...upAt(at - 30) }),
      dexRow: { ...makeDexRow(0.0007, { updated_at: at }), stablecoin_id: meta.id, aggregateObservedAt: at - 30, pricePoolKeys: [poolKey], upstreamKeys: [poolKey, "venue:bitstamp"] },
      nativePegQuote: { stablecoinId: meta.id, geckoId: "compliant-naira", pegCurrency: "NGN", price: 1, updatedAt: at - 10, derivation: { kind: "conversion" as const, lineage: {} } },
    });
    expect(decide(obs(now, "coingecko-native-implied")).commands).toEqual([]);
    const undated = obs(now, "dex-promoted");
    expect(decide({ ...undated, dexRow: { ...undated.dexRow, upstreamKeys: [] } }).commands).toEqual([]);
    expect(decide(obs(now, "dex-promoted")).commands).toMatchObject([{ type: "begin-recovery", firstSeenAt: now - 120, lastSeenAt: now - 120, source: "native", usdObservedAt: now - 30 }]);
    const next = obs(now + 900, "dex-promoted");
    const prior = { ...existing, recovery_evidence_source: "native" as const, ...recovery(now - 120), recovery_usd_first_seen_at: now - 30, recovery_usd_observed_at: now - 30 };
    expect(decide({ ...next, existing: prior }).commands).toMatchObject([{ type: "close-event", closeReason: "recovered-native", recoveryPrice: 1, recoveryPegReference: 1 }]);
    // FX clock can advance min leg while USD trade stays fixed.
    const earlierFx = { ...prior, ...atPar(now - 1000), recovery_last_seen_at: now - 250 };
    const repeatWithUsdAt = (at: number) => decide({ ...next, existing: earlierFx, dexRow: { ...next.dexRow, aggregateObservedAt: at }, asset: { ...next.asset, priceObservedAt: at } });
    const repeat = repeatWithUsdAt(now - 30);
    expect(repeat.commands).toEqual([]);
    expect(repeat.priceCoverage?.lastTrustedObservationAt).toBe(now - 1000);
    expect(repeatWithUsdAt(now - 20).commands).toMatchObject([{ type: "continue-recovery", lastSeenAt: now - 20, usdObservedAt: now - 20 }]);
    expect(decide({ ...next, existing: { ...prior, recovery_usd_first_seen_at: null, recovery_usd_observed_at: null } }).commands).toMatchObject([{ type: "begin-recovery", usdObservedAt: now + 870 }]);
    expect(decide({ ...next, existing: prior, nativePegQuote: { ...next.nativePegQuote, derivation: tradedPair } }).commands).toEqual([{ type: "begin-recovery", id: 90738, firstSeenAt: now + 890, lastSeenAt: now + 890, source: "native" }]);
  });

  it.each([
    ["peer-divergence", 0.93, 1, true], ["cohort-wide", 0.70, 0.70, false], ["conversion", 0.93, 1, false],
    ["mirrored-pool", 0.93, 1, false], ["legacy-pool", 0.93, 1, false], ["outvoted-pool", 0.93, 1, false], ["open-benchmark-event", 0.93, 1, true],
  ] as const)("uses independent weekend evidence for %s", (scenario, price, peerPrice, pending) => {
    const now = weekend, asset = brzAsset(price, { priceSource: "coingecko", priceObservedAt: now - 60 });
    const peers = peerVenues.map((priceSource) => brzAsset(peerPrice, { id: priceSource, priceSource, priceObservedAt: now - 60 }));
    const pegRates = { peggedREAL: 1 };
    const referenceContext = attachReference(pegRates, [asset, ...peers], peerMetadata([...peers, asset], brlMeta), new Set(), null);
    referenceContext.rollbackSupportsPeerEvents = true;
    const d = decide({
      ...brlPeg, referenceContext, pegRates, asset, now, meta: brlMeta,
      existing: scenario === "open-benchmark-event" ? makeExistingEvent({ direction: "below", peak_deviation_bps: -250, started_at: now - D, peg_reference: 1.02, pending_reason: "confirmation-window" }) : undefined,
      nativePegQuote: scenario === "conversion" ? { ...brzQuote(0.93, now - 60), derivation: { kind: "conversion", lineage: {} } } : undefined,
      challengerPools: scenario === "conversion" ? undefined : [
        pool(price, 210_000, scenario === "legacy-pool" ? "unknown" : "curve", "ethereum", scenario === "legacy-pool" ? "legacy-challenger-pools" : scenario === "mirrored-pool" ? "coingecko" : "curve", now - 30),
        ...(scenario === "outvoted-pool" ? ["uniswap", "aerodrome"].map((p, i) => pool(1, i ? 25_000_000 : 5_000_000, p, "ethereum", p, now - 30)) : []),
      ],
    });
    if (scenario === "open-benchmark-event") {
      expect(d.commands).toMatchObject([{ type: "update-peak", peakDeviationBps: -700, peakPrice: 0.93, peakPegReference: 1, peakQuoteDomain: "usd", peakReceipt: expect.stringContaining('"basis":"peer-relative"') }]);
    } else if (pending) expect(d.commands).toMatchObject([pendingCommand({ pegReference: 1, reason: expect.stringContaining("low-confidence+peer-relative"), peerBasis: expect.stringContaining("coinbase") })]);
    else expect(d.commands).toEqual([]);
  });

  it.each([
    [T0_60, undefined, true, true],
    [T0_60 + 1, undefined, false, false],
    [T0_60, "", true, false],
    [T0_60, "kraken", true, true],
  ] as const)("admits a native witness at floor %i with onset venue %s", (floorAt, nativeOriginVenue, usable, independent) => {
    const asset = brzAsset(0.18, { priceSource: "coingecko" });
    const basis = resolveDepegBasis({
      ...brlPeg, now: T0, asset, meta: brlMeta, signal: null,
      native: getTradedNativeEvidence(brzQuote(0.98), T0), floorAt, nativeOriginVenue,
      threshold: 150, directEligible: false, peerEligible: false, preferPeer: false,
    });
    expect(basis.usableNative != null).toBe(usable);
    expect(basis.independentNative != null).toBe(independent);
    expect(basis.directAdmitted).toBe(false);
    expect(basis.peerMove).toBeNull();
  });

  it("keeps peer admission scoped to the explicit run, even with shared frozen rates", () => {
    const rates = Object.freeze({ peggedGOLD: 1 });
    const excluded = makeAsset({ id: "dgld-gold-token-sa", pegType: "peggedGOLD" });
    const referenceContext = attachReference(rates, [excluded], new Map(), new Set(), null);
    expect(referenceContext.groups.size).toBe(0);
    expect(canPersistPeerEvents({ referenceContext })).toBe(false);
    referenceContext.rollbackSupportsPeerEvents = true;
    expect(canPersistPeerEvents({ referenceContext })).toBe(true);
    expect(canPersistPeerEvents({})).toBe(false);
  });

  it("uses a fresh traded leg for local composites and counts a mirrored quote only once", () => {
    const source = "coingecko+okx", agreeSources = ["coingecko", "okx"];
    const asset = brzAsset(1, { id: "brl1-brl1", priceSource: source, priceConfidence: "high", agreeSources, priceObservedAtMode: "local_fetch" });
    expect(independentPrimaryTrustInput(asset)).toMatchObject({ agreeSources: ["okx"], priceConfidence: "single-source" });
    const quote = { source, price: 1, agreeSources, selectedSource: "okx", allPrices: { okx: 0.99 },
      observedAtModeBySource: { okx: "upstream" as const }, observedAtBySource: { okx: T0_60 } };
    expect(detectionPrice(asset, quote, T0)).toMatchObject({ priceSource: "okx", price: 0.99, priceObservedAt: T0_60 });
    expect(detectionPrice(asset, { ...quote, observedAtBySource: { okx: T0 + 1 } }, T0)).toBe(asset);
    expect(detectionPrice(asset, undefined, T0)).toBe(asset);
  });

  it("blocks shared Coinbase DEX veto for coingecko+gate while allowing disjoint pools", () => {
    const id = "fdusd-first-digital", meta = makeMeta(id, "FDUSD", "USD"), at = T0 - 30, src = ["coingecko", "gate"];
    const mk = (price: number) => detectionPrice(
      makeAsset({ id, symbol: "FDUSD", price, priceSource: "coingecko+gate", priceConfidence: "high", agreeSources: src, priceObservedAt: at, priceObservedAtMode: "local_fetch" }),
      { source: "coingecko+gate", price, agreeSources: src, upstreamKeysBySource: { gate: ["venue:gate", "venue:coinbase"] } }, T0,
    );
    const asset = mk(1);
    expect(asset).not.toHaveProperty("upstreamKeys");
    const existing = makeUsdEvent({ stablecoin_id: id, symbol: "FDUSD", started_at: T0 - 3600, recovery_primary_first_seen_at: T0 - 1000, recovery_primary_last_seen_at: T0 - 100, recovery_primary_observed_at: T0 - 1000 });
    const p = (proto: string, n: number, v: string) => {
      const k = `ethereum:0x${String(n).padStart(40, "0")}`;
      return { ...pool(0.95, 2_000_000, proto, "ethereum", "direct_api", at), pricePoolKeys: [k], upstreamKeys: [k, `venue:${v}`] };
    };
    const [shared, dis1, dis2] = [p("uniswap-v3", 1, "coinbase"), p("curve", 2, "bitstamp"), p("balancer", 3, "kraken")];
    expect(decide({ ...usdPeg, meta, now: T0, asset, existing, challengerPools: [shared, dis1] }).commands).toContainEqual(expect.objectContaining({ type: "close-event" }));
    expect(decide({ ...usdPeg, meta, now: T0, asset, existing, challengerPools: [dis1, dis2] }).commands).toContainEqual(expect.objectContaining({ type: "clear-recovery" }));
    expect(decide({ ...usdPeg, meta, now: T0, asset: mk(0.95) }).commands).toMatchObject([pendingCommand({ sourceKeys: ["coinbase", "coingecko", "gate"] })]);
  });

  it.each([["paxg-paxos", "PAXG", "GOLD"], ["eurc-circle", "EURC", "EUR"]] as const)(
    "%s weekend peers require a traded leg alongside Chainlink", (id, symbol, currency) => {
      const meta = makeMeta(id, symbol, currency), peg = "pegged" + currency, pegRates = { [peg]: 1 };
      const fields = { ...coinFields(meta, peg), ...upAt(weekend - 60) };
      const peers = ["coinbase", "binance", "bitstamp"].map(priceSource => makeAsset({ ...fields, id: priceSource, priceSource, price: 1 }));
      const referenceContext = attachReference(pegRates, peers, peerMetadata(peers, meta), new Set(), null);
      const check = (priceSource: string) => assessDetectionReference({ referenceContext, meta, pegRates, pegRateSources: {},
        now: weekend, signal: null, asset: makeAsset({ ...fields, priceSource, price: 0.93 }) });
      expect(check("coingecko+kraken+chainlink-market")).toMatchObject({ closed: true, peer: { reference: 1 } });
      expect(check("chainlink-market")?.peer).toBeNull();
    });

  it("opens on the calibrated BRL benchmark with a stable cohort and a separate native trade", () => {
    const now = weekend, at = now - 60, asset = brzAsset(0.81, { priceSource: "coingecko", ...upAt(at) });
    const peers = peerVenues.map((priceSource) => brzAsset(1, { id: priceSource, priceSource, ...upAt(at) }));
    const rates = brlBenchmark(1, fridayBrlClose), cohort = [asset, ...peers];
    rates.referenceContext = attachReference(rates.pegRates, cohort, peerMetadata(cohort, brlMeta), new Set(), referenceState(rates.pegRates, fridayBrlClose));
    const d = decide({ ...rates, asset, now, meta: brlMeta, nativePegQuote: brzQuote(0.97, at) });
    expect(d.commands).toMatchObject([pendingCommand({ direction: "below", price: 0.81, pegReference: 1, reason: expect.not.stringContaining("peer-relative") })]);
  });

  it("keeps the severe benchmark band for a thin cohort when calibration is lower", () => {
    const now = weekend, config = REFERENCE_CLOSURE_HOLD_BANDS_BPS.BRL, prev = config.weekend;
    Reflect.set(config, "weekend", 600);
    try {
      const d = decide({ ...brlBenchmark(1, fridayBrlClose), now, meta: brlMeta, asset: brzAsset(0.90, { priceObservedAt: now - 60 }), nativePegQuote: brzQuote(0.90, now - 60) });
      expect(d.commands).toMatchObject([pendingCommand({ reason: expect.stringContaining("native-origin"), seenAt: now, quoteObservedAt: now - 60 })]);
    } finally { Reflect.set(config, "weekend", prev); }
  });

  it.each(["sub-floor", "pre-reopen", "local-fetch", "in-session"])("orders lifecycle admission for %s", (scenario) => {
    const reopen = Date.UTC(2026, 10, 15, 23) / 1_000, now = scenario === "sub-floor" ? reopen - 3_600 : reopen + 60, pegRates = { peggedGOLD: 100 };
    const asset = makeAsset({ pegType: "peggedGOLD", price: 97.8, priceObservedAt: scenario === "pre-reopen" ? reopen - 60 : now - 10, priceObservedAtMode: scenario === "local-fetch" ? "local_fetch" : "upstream", priceUpdatedAt: now - 10, circulating: { ethereum: scenario === "sub-floor" ? 991_742 : 50_000_000 } });
    const meta = { ...goldMeta, commodityOunces: 1 }, fx = referenceState(pegRates, now - 30);
    const referenceContext = attachReference(pegRates, [], new Map(), new Set(), fx, fx.repricingByPeg);
    const nativePegQuote = scenario === "sub-floor" ? { stablecoinId: asset.id, geckoId: "test-gold", pegCurrency: "GOLD", price: 0.96, updatedAt: now - 10, derivation: tradedPair } : undefined;
    const d = decide({ now, asset, meta, referenceContext, pegRates, pegRateSources: { peggedGOLD: "fallback" }, pegRateCounts: {}, nativePegQuote, existing: makeExistingEvent({ peg_type: "peggedGOLD", direction: "below", peak_deviation_bps: -170, peg_reference: 99 }) });
    if (scenario === "in-session") expect(d.commands).toMatchObject([{ type: "update-peak", peakDeviationBps: -220, peakPegReference: 100, peakQuoteDomain: "usd" }, { type: "update-escalation", peakEscalatedAt: null, peakEscalationAnchorBps: 220, peakEscalationCandidateAt: null }]);
    else expect(d.commands).toEqual([]);
    if (scenario === "sub-floor") expect(d.observation).toEqual({ kind: "below-floor" });
  });

  it.each([
    ["mento-broker", undefined], ["protocol-redeem", "accrued-token"], ["protocol-redeem-cached-rate", "accrued-token"], ["protocol-redeem", undefined],
  ] as const)("withholds %s valuation (%s)", (source, parityQuoteUnit) => {
    const solayer = source !== "mento-broker", id = solayer ? "susd-solayer" : "xofm-mento", pegCurrency = solayer ? "USD" : "XOF", pegType = solayer ? "peggedUSD" : "peggedXOF";
    const meta: typeof usdMeta = { ...usdMeta, id, flags: { ...usdMeta.flags, pegCurrency } };
    const pricing = solayer ? usdPeg : clockedBenchmark(pegType, 0.0018, T0_60);
    const coin = { ...makeAsset({ id, pegType, price: solayer ? 1.181399598224652 : 0.0018 * 0.98, priceSource: source, ...upAt(T0 - 30) }), parityQuoteUnit };
    const input = { ...pricing, meta, now: T0 };
    for (const priceSource of [source, "cached"]) {
      const d = decide({ ...input, asset: { ...coin, priceSource, agreeSources: [source] } });
      expect(d.commands).toEqual([]);
      expect(d.observation?.kind).toBe("unavailable");
    }
    const traded = decide({ ...input, asset: coin, nativePegQuote: { stablecoinId: id, geckoId: id, pegCurrency, price: 0.97, updatedAt: T0 - 30, derivation: { kind: "traded-pair", lineage: { venue: "kraken", pair: `${coin.symbol}/${pegCurrency}` } } } });
    expect(traded.commands).toMatchObject([pendingCommand({ price: 0.97, pegReference: 1, nativeVenue: "kraken" })]);
  });

  it.each(["peggedGBP", "peggedUSD"])("withholds EURC at parity when the provider labels it %s", (pegType) => {
    const meta = makeMeta("eurc-circle", "USDT", "EUR");
    const asset = makeAsset({ id: meta.id, price: 1.1, pegType, priceObservedAtMode: "upstream", priceObservedAt: T0 });
    const d = decide({ ...clockedBenchmark("peggedGBP", 1.3, T0), now: T0, asset, meta });
    expect(d.commands).toEqual([]);
    expect(d.observation).toEqual(unavailable("invalid-reference"));
    const existing = makeUsdEvent({ stablecoin_id: meta.id, symbol: "EURC" }, false);
    expect(decide({ ...clockedBenchmark("peggedGBP", 1.3, T0), now: T0, asset, meta, existing })).toMatchObject({
      seenEventIds: [existing.id], observation: unavailable("invalid-reference"),
    });
  });

  it.each(["matched", "missing", "wrong-quote", "future-block", "wrong-generation", "prior-day"] as const)("uses the %s XAGm entitlement for event and peer pricing", (mode) => {
    const meta = silverMeta, pegRates = { peggedSILVER: 30 }, observedAt = T0 - 30;
    const asset = {
      ...makeAsset({ id: meta.id, pegType: "peggedSILVER", price: 29.95142466, priceSource: "kraken", priceObservedAtMode: "upstream", priceObservedAt: observedAt }),
      commodityEntitlement: mode === "missing" ? undefined : {
        source: "matrixdock-frs" as const, generation: mode === "wrong-generation" ? "other:123" : "ethereum:123", ozPerToken: 0.998380822,
        observedAtSec: mode === "future-block" ? T0 : mode === "prior-day" ? observedAt - D : observedAt - 60, quoteObservedAtSec: mode === "wrong-quote" ? observedAt - 60 : observedAt,
      },
    };
    const fx = referenceState(pegRates, T0_60), ctx = attachReference(pegRates, [asset], new Map([[asset.id, meta]]), new Set(), fx, fx.repricingByPeg);
    const input = { now: T0, meta, asset, pegRates, pegRateSources: { peggedSILVER: "fallback" as const }, pegRateCounts: {}, referenceContext: ctx };
    const d = decide(input), peer = ctx.groups.get("peggedSILVER")?.peers[0];
    if (mode === "matched") {
      expect(peer?.priceUsd).toBeCloseTo(30, 10);
      expect(d.observation).toEqual({ kind: "observed" });
      expect(d.commands).toEqual([]);
      expect(decide({ ...input, asset: { ...asset, price: 29 } }).commands).toMatchObject([pendingCommand({ pegReference: 29.95142466 })]);
    } else {
      expect(peer).toBeUndefined();
      expect(d.observation).toEqual(unavailable("invalid-reference"));
    }
  });

  it("requires quote-matched XAGm DEX evidence for legacy FX detection and peaks", () => {
    const now = Date.UTC(2026, 10, 18, 0, 3) / 1_000, quoteAt = now - 30, ozPerToken = 0.998380822, pegReference = 30 * ozPerToken, pegRates = { peggedSILVER: 30 };
    const fx = referenceState(pegRates, now - 1_000, false);
    fx.sources = { "gold-api.com": "ok" };
    const meta = { ...silverMeta, symbol: "XAGm" };
    const asset = {
      ...makeAsset({ ...coinFields(meta, "peggedSILVER"), price: pegReference * 0.95, priceSource: "coingecko", ...upAt(quoteAt) }),
      commodityEntitlement: { source: "matrixdock-frs" as const, generation: "ethereum:1250", ozPerToken, quoteObservedAtSec: quoteAt, observedAtSec: quoteAt - 60 },
    };
    const referenceContext = attachReference(pegRates, [asset], new Map([[asset.id, meta]]), new Set(), fx);
    const input = { now, meta, asset, pegRates, pegRateSources: { peggedSILVER: "fallback" as const }, pegRateCounts: {}, referenceContext };
    const existing = makeExistingEvent({ stablecoin_id: asset.id, symbol: asset.symbol, peg_type: "peggedSILVER", direction: "below", started_at: now - 3_600, last_trusted_price_at: now - 300, peak_deviation_bps: -200, start_price: pegReference * 0.98, peak_price: pegReference * 0.98, peg_reference: pegReference });
    const row = makePendingDepegRow({
      stablecoin_id: asset.id, symbol: asset.symbol, peg_type: "peggedSILVER",
      first_seen_at: now - 1_200, last_seen_at: quoteAt, peg_reference: pegReference,
    });
    const plan = buildConfirmationPlan({ ...input, db: mockD1Strict([]), row, pendingState: normalizePendingDepegRow(row),
      openSet: new Set(), nativePegQuote: undefined });
    if (plan.kind !== "ready") throw new Error("Expected an admitted silver reference");
    for (const poolAt of [now - 240, quoteAt]) {
      const ev = (price: number) => ({
        dexRow: makeDexRow(price, { stablecoin_id: asset.id, source_total_tvl: 8_000_000, updated_at: now - 10, aggregateObservedAt: poolAt }),
        protocolSources: ["curve", "uniswap"].map((p) => proto(p, price, 4_000_000, poolAt, p, { updatedAt: now - 10, aggregateObservedAt: poolAt })),
      });
      const matched = poolAt === quoteAt;
      expect(plan.allowsUsdObservation?.(pegReference, poolAt)).toBe(matched);
      expect(decide({ ...input, ...ev(pegReference) }).commands).toMatchObject(matched ? [] : [pendingCommand({ bps: -500, pegReference })]);
      expect(decide({ ...input, existing, ...ev(pegReference * 0.95) }).commands).toMatchObject(matched ? [{ type: "update-peak", peakDeviationBps: -500 }] : []);
    }
  });

  it.each([[-60, 0.90], [-60, 1.10], [0, 1.10], [30, 1.10], [60, 1.10]])("orders native peak and reversal against onset at %s/%s", (offset, price) => {
    const startedAt = 1_750_259_000, observedAt = startedAt + offset;
    const d = decide({
      now: T0, meta: brlMeta, ...brlPeg, asset: brzAsset(0.19),
      existing: makeExistingEvent({ quote_mode: "native-peg", direction: "below", peg_reference: 1, peak_deviation_bps: -200, started_at: startedAt, last_trusted_price_at: offset === 30 ? startedAt + 40 : null }),
      nativePegQuote: brzQuote(price, observedAt),
    });
    if (offset !== 60) expect(d.commands).toEqual([]);
    else expect(d.commands).toMatchObject([{ type: "close-event", endedAt: observedAt }, pendingCommand({ seenAt: T0, quoteObservedAt: observedAt })]);
  });

  it.each([97, 100])("adopts an independently traded closed metal median for price %s", (price) => {
    const now = weekend, meta = { ...goldMeta, commodityOunces: 1 }, pegRates = { peggedGOLD: 100 };
    const sample = (id: string, priceSource: string, v: number) => makeAsset({ id, priceSource, price: v, pegType: "peggedGOLD", ...upAt(now - 30) });
    const asset = sample(meta.id, "pyth", price), quotes = [asset, ...peerVenues.map((s) => sample(s, s, 100))];
    const referenceContext = attachReference(pegRates, quotes, peerMetadata(quotes, meta), new Set(), null, undefined, { peggedGOLD: 4 });
    const d = decide({ now, asset, meta, referenceContext, pegRates, pegRateSources: { peggedGOLD: "median" }, pegRateCounts: { peggedGOLD: 4 }, existing: price === 100 ? makeExistingEvent({ stablecoin_id: meta.id, peg_type: "peggedGOLD", direction: "below", started_at: now - 3_600, peg_reference: 100 }) : undefined });
    expect(d.commands.map(({ type }) => type)).toEqual([price === 97 ? "upsert-pending" : "begin-recovery"]);
  });

  it.each([0, 60, 900, 1201])("uses two original DEX clocks to advance recovery by %s seconds", async (advance) => {
    const firstSeenAt = T0, observedAt = firstSeenAt + advance;
    const observe = (at: number, existing: DepegDetectionRow) => decide({
      ...usdInput, now: at + 60, asset: makeAsset({ price: 1, priceSource: "coingecko", priceConfidence: "low", ...upAt(at) }),
      existing, dexRow: makeDexRow(1, { updated_at: at, aggregateObservedAt: at }), protocolSources: twoProtos(1, 1, 2_500_000, at, "uniswap"),
    });
    const start = observe(firstSeenAt, makeUsdEvent()).commands[0];
    expect(start).toMatchObject({ type: "begin-recovery", source: "dex", firstSeenAt });
    if (start.type !== "begin-recovery") throw new Error("Missing initial DEX observation");
    const d = observe(observedAt, makeUsdEvent({ ...recovery(start.firstSeenAt, start.lastSeenAt + 60), recovery_secondary_observed_at: start.lastSeenAt, recovery_evidence_source: start.source }));
    expect(d.commands).toMatchObject(advance === 1201 ? [{ type: "begin-recovery", firstSeenAt: observedAt, lastSeenAt: observedAt, source: "dex" }] : advance === 0 ? [] : advance === 60 ? [{ type: "continue-recovery", lastSeenAt: observedAt }]
      : [{ type: "close-event", closeReason: "recovered-dex", recoveryPegReference: 1 }]);
    if (advance === 1201) {
      const { db, sqlite } = fixtures.open();
      seedOpenEvent(sqlite, { id: start.id });
      await persistDepegCommands(db, d.commands, observedAt + 60);
      expect(sqlite.prepare("SELECT * FROM depeg_events").get()).toMatchObject({
        recovery_secondary_observed_at: observedAt, recovery_last_seen_at: observedAt + 60, recovery_evidence_source: "dex",
      });
    }
  });

  describe("original aggregate clocks", () => {
    const now = T0;
    it.each([null, now - 6 * 3600, now - 60])("separates affirmative evidence from vetoes at %s", (aggregateObservedAt) => {
      const fresh = aggregateObservedAt === now - 60;
      const sample = (price: number, dexPrice: number, authoritative = false) => ({
        ...usdInput, asset: makeAsset({ price, priceSource: authoritative ? "pyth" : "coingecko" }), existing: makeUsdEvent(),
        dexRow: makeDexRow(dexPrice, { updated_at: now - 30, aggregateObservedAt }),
        protocolSources: ["curve", "uniswap"].map((p) => proto(p, dexPrice, 2_500_000, now - 30, p, { aggregateObservedAt: now - 30 })),
      });
      for (const price of [0.992, null]) {
        const input = sample(0.992, 0.992);
        input.asset.price = price;
        input.dexRow.aggregateObservedAt = now - 30;
        expect(decide(input).deadBandNotice?.eventId).toBe(7);
      }
      const zarp = { ...sample(0.985106, 0.991964), meta: makeMeta(USDT, "USDT", "ZAR"), asset: makeAsset({ price: 0.985106, priceSource: "coingecko", pegType: "peggedZAR", priceObservedAt: now - 60, priceObservedAtMode: "upstream" }), ...clockedBenchmark("peggedZAR", 1, now - 60) };
      zarp.dexRow.aggregateObservedAt = now - 30;
      zarp.dexRow.source_total_tvl = 1605155;
      zarp.protocolSources.forEach((s, i) => { s.price = i ? 1.022914 : 0.984958; });
      expect(decide(zarp).deadBandNotice?.price).toBe(0.991964);
      for (const [dex_price_usd, notice] of [[1.007, false], [1.0075, false], [1.007501, true], [1.014999, true], [1.015, false], [1.016, false]] as const) {
        expect(Boolean(decide({ ...zarp, dexRow: { ...zarp.dexRow, dex_price_usd } }).deadBandNotice)).toBe(notice);
      }
      for (const [price, families, age, tvl] of [[0.992, 2, 30, 5e6], [0.992, 1, 30, 5e6], [0.992, 2, 2101, 5e6], [0.992, 2, 30, 999999], [1, 2, 30, 5e6], [0.98, 2, 30, 5e6]]) {
        const input = sample(price, price);
        input.protocolSources = input.protocolSources.slice(0, families).map((s, i) => ({ ...s, price: price === 0.992 ? [0.98, 1.02][i] : price, observedAt: now - age }));
        input.dexRow.source_total_tvl = tvl;
        const d = decide(input), notice = fresh && price === 0.992 && families === 2 && age === 30 && tvl === 5e6;
        expect(Boolean(d.deadBandNotice)).toBe(notice);
        if (notice) expect(d).toMatchObject({ commands: [], seenEventIds: [7], priceCoverage: { lastObservationKind: "blind" }, deadBandNotice: { eventId: 7, price, contributors: input.protocolSources.map(({ price: p, observedAt }) => expect.objectContaining({ price: p, observedAt })) } });
      }
      const recovery = decide(sample(1, 1));
      expect(recovery.observation).toEqual({ kind: "observed" });
      expect(recovery.commands.map((c) => c.type)).toEqual(fresh ? ["begin-recovery"] : []);
      expect(recovery.priceCoverage?.lastObservationKind).toBe(fresh ? "trusted-at-par" : "blind");
      expect(decide(sample(1.02, 1.02)).commands.map((c) => c.type)).toEqual(fresh ? ["close-event", "upsert-pending"] : []);
      expect(decide(sample(0.98, 0.98)).priceCoverage?.lastObservationKind).toBe(fresh ? "trusted-off-peg" : "blind");
      const veto = decide(sample(1, 0.98, true));
      expect(veto.commands).toEqual([]);
      expect(veto.priceCoverage?.lastObservationKind).toBe("blind");
      expect(decide({ ...sample(0.98, 1), existing: undefined }).commands).toEqual([]);
    });
  });

  it.each([{ priceSource: "pyth", priceObservedAtMode: "nominal_reference" as const }, { priceSource: "protocol-par" }])("does not open or recover an event from nominal evidence: %j", (prov) => {
    for (const price of [0.98, 1]) {
      for (const existing of [undefined, makeUsdEvent({}, false)]) {
        expect(runUsd0({ price, priceConfidence: "high", ...prov }, { existing }).commands).toEqual([]);
      }
    }
  });

  describe("observation outcome", () => {
    const usdEvent = (extra = {}) => makeUsdEvent(extra, false);

    it.each([["missing price", { price: null }], ["nominal price", { priceSource: "protocol-par", price: 1 }]] as const)("records %s as primary-unusable", (_label, overrides) => {
      for (const existing of [undefined, usdEvent(), usdEvent(recovery(T0_60))]) {
        for (const circulating of [{ ethereum: 0 }, {}] as Record<string, number>[]) {
          const d = runUsd0({ ...overrides, circulating }, { existing });
          const lost = existing && circulating.ethereum === 0;
          expect(d.observation).toEqual(lost ? { kind: "below-floor" } : unavailable("primary-unusable"));
          expect(d.commands).toMatchObject(lost ? [{ closeReason: "coverage-lost-supply" }] : existing?.recovery_first_seen_at ? [clearRecovery(7)] : []);
        }
      }
    });

    const unavailSupplyDiag = diag("[depeg] Kept live event for USDT open: current supply is unavailable, so the live-event floor cannot be assessed");
    const closedSupplyDiag = diag("[depeg] Closing live event for USDT: supply $1 is below the live-event floor", "log");
    it.each([
      ["unavailable supply without event (T0)", T0, {}, false, unavailable("supply-unavailable"), [], []],
      ["unavailable supply with event (T0)", T0, {}, true, unavailable("supply-unavailable"), [7], []],
      ["observed zero supply (T0)", T0, { ethereum: 0 }, true, { kind: "below-floor" }, [], [closeCmd(7, T0, "coverage-lost-supply")]],
      ["positive sub-floor supply (T1)", T1, { ethereum: 1 }, true, { kind: "below-floor" }, [], [closeCmd(7, T1, "coverage-lost-supply")], closedSupplyDiag],
      ["absent supply buckets (T1)", T1, {}, true, unavailable("supply-unavailable"), [7], [], unavailSupplyDiag],
      ["NaN supply buckets (T1)", T1, { ethereum: Number.NaN }, true, unavailable("supply-unavailable"), [7], [], unavailSupplyDiag],
      ["observed zero supply (T1)", T1, { ethereum: 0 }, true, { kind: "below-floor" }, [], [closeCmd(7, T1, "coverage-lost-supply")]],
    ] as const)("handles %s", (_label, now, circulating, withEvent, observation, seenEventIds, commands, diagnostics?) => {
      const d = (now === T0 ? runUsd0 : runUsd)({ circulating }, { existing: withEvent ? usdEvent() : undefined });
      expect([d.observation, d.seenEventIds, d.commands]).toEqual([observation, seenEventIds, commands]);
      if (diagnostics) expect(d.diagnostics).toEqual(diagnostics);
    });

    it.each([
      ["non-authoritative-reference", { peggedREAL: "median" as const }, { peggedREAL: 1 }, { peggedREAL: 0.19 }],
      ["invalid-reference", { peggedREAL: "median" as const }, { peggedREAL: 4 }, { peggedREAL: 0 }],
    ])("records the %s peg-signal rejection", (reason, pegRateSources, pegRateCounts, pegRates) => {
      expect(decide({ now: T0, asset: brzAsset(0.19), meta: brlMeta, pegRates, pegRateSources, pegRateCounts }).observation).toEqual({ kind: "unavailable", reason });
    });

    it("records a variable-peg rejection without a scheduled reference market", () => {
      const meta = makeMeta("fixture-var", "FVAR", "VAR");
      for (const [price, reason] of [[0.98, "non-authoritative-reference"], [null, "primary-unusable"]] as const) {
        expect(runUsd0({ ...coinFields(meta, ""), pegType: undefined, price }, { meta })).toMatchObject({ commands: [], observation: unavailable(reason) });
      }
    });

    it("records a native-domain event without a native quote as native-quote-unavailable", () => {
      const d = decide({ now: T0, asset: brzAsset(0.1876), meta: brlMeta, existing: makeExistingEvent({ peg_reference: 1, source: "live" }), pegRates: { peggedREAL: 0.18765951 }, pegRateSources: { peggedREAL: "median" }, pegRateCounts: { peggedREAL: 3 } });
      expect(d.observation).toEqual(unavailable("native-quote-unavailable"));
    });

    it.each([["at par", { price: 1 }], ["confirmation-required depeg", {}], ["stale (confirmation-required) price", { priceUpdatedAt: T0 - 30 * D }]])("counts a usable %s context as observed", (_label, overrides) => {
      expect(runUsd0(overrides).observation).toEqual({ kind: "observed" });
    });

    it("leaves untracked and NAV rows outside the census", () => {
      expect(runUsd0({}, { meta: undefined }).observation).toBeUndefined();
      expect(runUsd0({}, { meta: { ...usdMeta, flags: { ...usdMeta.flags, navToken: true } } }).observation).toBeUndefined();
    });
  });

  it("routes an authoritative small-cap depeg through pending confirmation", () => {
    const poolKey = "ethereum:0x0000000000000000000000000000000000000001";
    const d = decide({ ...usdInput, asset: { ...makeAsset(), upstreamKeys: [poolKey, "venue:coinbase"] } });
    expect(d.trackedCoinId).toBe(USDT);
    expect(d.commands).toHaveLength(1);
    expect(d.commands[0]).toMatchObject(pendingCommand({ stablecoinId: USDT, direction: "below", bps: -200, price: 0.98, pegReference: 1, reason: "confirmation-window", sourceKeys: ["coinbase", poolKey, "pyth"] }));
    expect(d.diagnostics).toEqual(diag("[depeg] Pending confirmation for USDT: -200bps (confirmation-window)", "log"));

    const existing = makeUsdEvent({ admitted_coverage_json: JSON.stringify([{ fromSec: T0 - 60, toSec: T0 + 1 }]) }, false);
    const flip = runUsd0({ price: 1.02 }, { existing });
    expect(flip.commands[0]).toMatchObject({ type: "close-event", recoveryPrice: null, closeReason: "superseded-direction" });
    expect(flip.admittedCoverage).toEqual([{ fromSec: T0 - 60, toSec: T0 }]);
  });

  it("uses run ordering for an unclocked USD primary and rejects a repeated upstream quote", () => {
    for (const clocked of [false, true]) {
      const clock = clocked ? { priceObservedAt: T0, priceObservedAtMode: "upstream" as const } : {};
      expect(runUsd0({ price: 1.02, ...clock }, { existing: makeUsdEvent({ started_at: T0 }) }).commands.map(({ type }) => type)).toEqual(clocked ? [] : ["close-event", "upsert-pending"]);
      expect(runUsd0({ price: 1, ...clock }, { existing: makeUsdEvent(recovery(T0 - 900, T0)) }).commands.map(({ type }) => type)).toEqual([]);
    }
  });

  it("logs pending diagnostics only when explicitly emitted", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const d = runUsd0({ circulating: { ethereum: 2_000_000_000 } });
      expect(d.commands).toHaveLength(1);
      expect(d.commands[0]).toMatchObject(pendingCommand({ stablecoinId: USDT, direction: "below", bps: -200, reason: "confirmation-window+large-cap" }));
      expect(d.diagnostics).toEqual(diag("[depeg] Pending confirmation for USDT: -200bps (confirmation-window+large-cap)", "log"));
      expect(logSpy).not.toHaveBeenCalled();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      emitDepegDiagnostics([...d.diagnostics, { level: "warn", message: "Withheld quote" }]);
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining(d.diagnostics[0].message));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Withheld quote"));
    } finally { logSpy.mockRestore(); infoSpy.mockRestore(); warnSpy.mockRestore(); }
  });

  it.each([["pyth", 90], ["coingecko", 90], ["coingecko", 30]] as const)("holds recovery from a stale or repeated %s quote aged %d seconds", (priceSource, age) => {
    const d = runUsd0({ price: 1, priceSource, priceObservedAt: T0 - age, priceObservedAtMode: "upstream" }, { existing: makeUsdEvent({ last_trusted_price_at: T0 - 60, ...recovery(T0 - 60, T0 - 30) }) });
    expect(d.commands).toEqual([]);
    expect(d.seenEventIds).toEqual([7]);
  });

  it.each<[string, Partial<PegAssetBase>, number, string]>([
    ["routes near-threshold market-cap weak-source severe moves to pending", { price: 0.975, circulating: { ethereum: 999_000_000 }, agreeSources: ["pyth"] }, -250, "confirmation-window+large-cap"],
    ["requires the confirmation window even with strong primary evidence", { price: 0.985, priceSource: "binance+pyth", priceConfidence: "high", agreeSources: ["binance", "pyth"], circulating: { ethereum: 999_000_000 } }, -150, "confirmation-window"],
    ["keeps same-family extreme moves pending even when two source labels agree", { price: 0.2, priceSource: "coingecko+coingecko-low-volume", priceConfidence: "high", agreeSources: ["coingecko", "coingecko-low-volume"], circulating: { ethereum: 20_000_000 } }, -8000, "confirmation-window+extreme-move+low-confidence"],
  ])("%s", (_title, asset, bps, reason) => {
    const d = runUsd0(asset);
    expect(d.commands).toHaveLength(1);
    expect(d.commands[0]).toMatchObject(pendingCommand({ stablecoinId: USDT, direction: "below", bps, reason }));
  });

  it("does not start confirmation when only the rounded value reaches the threshold", () => {
    expect(runUsd0({ price: 0.99005 }).commands).toEqual([]);
  });

  it("requires the confirmation window for independent multi-source extreme moves", () => {
    const d = runUsd0(cgDlAsset(0.2, T0_60, { id: "msusd-main-street", symbol: "msUSD", circulating: { ethereum: 20_000_000 } }), { meta: makeMeta("msusd-main-street", "msUSD", "USD", { name: "Main Street USD", geckoId: "main-street-usd" }) });
    expect(d.trackedCoinId).toBe("msusd-main-street");
    expect(d.commands).toHaveLength(1);
    expect(d.commands[0]).toMatchObject(pendingCommand({ stablecoinId: "msusd-main-street", direction: "below", bps: -8000, price: 0.2, reason: "confirmation-window+extreme-move+low-confidence" }));
    expect(d.diagnostics).toHaveLength(1);
  });

  it("suppresses a live mutation when the native quote shows recovery", () => {
    const d = decide({ now: T0, asset: brzAsset(0.190587), meta: brlMeta, nativePegQuote: brzQuote(0.995), ...brlBenchmark(0.18765951, T0_60) });
    expect(d.trackedCoinId).toBe(BRZ);
    expect(d.commands).toHaveLength(0);
    expect(d.diagnostics).toEqual(diag("[depeg] Suppressed live depeg mutation for BRZ: primary=156bps but BRL quote=-50bps"));
  });

  it.each([
    [22e6, 0.9758, -242, "confirmation-window+native-origin", undefined],
    [2e9, 0.9758, -242, "confirmation-window+large-cap+native-origin", undefined],
    [22e6, 0.2, -8000, "confirmation-window+extreme-move+native-origin", 60],
    [22e6, 0.2, -8000, null, 21_600], [22e6, 0.2, -8000, null, null],
    [22e6, 0.2, -8000, null, undefined], [22e6, 0.2, -8000, null, "par"],
  ] as const)("checks native opening at supply %s, price %s (%s bps), reason %s and DEX age %s", (gnosis, price, bps, reason, age) => {
    const row = { stablecoin_id: BRZ, updated_at: T0_60 };
    const d = decide({
      now: T0, meta: brlMeta, ...brlPeg, nativePegQuote: brzQuote(price),
      asset: brzAsset(0.191187, { priceSource: "coingecko", circulating: { gnosis } }),
      dexRow: age === undefined ? undefined : age === "par" ? makeDexRow(0.1919, { ...row, aggregateObservedAt: T0_60 })
        : makeDexRow(0.038379, { ...row, source_total_tvl: 2.5e6, aggregateObservedAt: age === null ? undefined : T0 - age }),
      protocolSources: age === undefined || age === "par" ? undefined : twoProtos(0.038379, 0.038379, 2.5e6, T0_60),
    });
    expect(d.trackedCoinId).toBe(BRZ);
    expect(d.seenEventIds).toEqual([]);
    expect(d.commands).toMatchObject(reason ? [pendingCommand({ stablecoinId: BRZ, direction: "below", bps, price, pegReference: 1, reason })] : []);
    expect(d.diagnostics).toEqual(reason ? diag(`[depeg] Pending native-peg confirmation for BRZ: ${bps}bps against BRL quote`, "log")
      : diag("[depeg] Withheld implausible BRL native quote for BRZ: reason=native-quote-extreme-move"));
  });

  it.each([60, 21_600, undefined])("requires fresh DEX support for an extreme native-quote veto at age %s", (age) => {
    const d = decide({
      now: T0, meta: brlMeta, ...brlPeg, asset: brzAsset(0.191895 * 1.03), nativePegQuote: brzQuote(0.2),
      dexRow: makeDexRow(0.038379, { stablecoin_id: BRZ, updated_at: T0_60, aggregateObservedAt: age == null ? undefined : T0 - age }),
      protocolSources: twoProtos(0.038379, 0.038379, 2_500_000, T0_60),
    });
    expect(d.commands.map(({ type }) => type)).toEqual(age === 60 ? [] : ["upsert-pending"]);
    expect(d.diagnostics.some(({ message }) => message.includes("Suppressed live depeg mutation"))).toBe(age === 60);
  });

  it("withholds an above-peg native quote instead of opening a pending row", () => {
    const eurMeta = makeMeta("ceur-celo", "EURm", "EUR", { name: "Celo EUR", geckoId: "celo-euro" });
    const d = decide({
      now: T0, meta: eurMeta, ...clockedBenchmark("peggedEUR", 1.16, T0_60),
      asset: makeAsset({ id: "ceur-celo", symbol: "EURm", price: 1.16, priceSource: "coingecko", priceObservedAt: T0_60, priceObservedAtMode: "upstream", pegType: "peggedEUR", circulating: { celo: 22_000_000 } }),
      nativePegQuote: tradedQuote("ceur-celo", "celo-euro", "EUR", 2.598389348610164, T0_60),
    });
    expect(d.commands).toEqual([]);
    expect(d.diagnostics).toEqual(diag("[depeg] Withheld implausible EUR native quote for EURm: reason=native-quote-above-peg-reference-band"));
  });

  it("keeps an existing event open when the native quote still supports it", () => {
    const d = decide({ now: T0, asset: brzAsset(0.18765951), meta: brlMeta, existing: makeExistingEvent(), nativePegQuote: brzQuote(1.02), ...brlBenchmark(0.18765951, T0_60) });
    expect(d.trackedCoinId).toBe(BRZ);
    expect(d.seenEventIds).toEqual([7]);
    expect(d.commands).toHaveLength(0);
    expect(d.diagnostics).toEqual(diag("[depeg] Kept BRZ open despite primary recovery: primary=0bps but BRL quote=200bps"));
  });

  it("recovers a native-domain row from its native quote under a nominal USD primary", () => {
    const d = decide({
      now: T1, meta: zarMeta, pegRates: { peggedZAR: 0.0552 }, pegRateSources: { peggedZAR: "fx" }, pegRateCounts: { peggedZAR: 4 },
      asset: makeAsset({ ...coinFields(zarMeta, "peggedZAR"), price: 0.0552, priceSource: "protocol-par", priceConfidence: null, priceObservedAt: null, priceUpdatedAt: null, priceObservedAtMode: "nominal_reference", circulating: { celo: 2_000_000 } }),
      existing: makeExistingEvent({ id: 7, ...eventCoin(zarMeta, "peggedZAR"), direction: "below", started_at: T1 - 3_600, ...eventPrices(-400, 0.96), peg_reference: 1, recovery_evidence_source: "native", ...recWin(T1) }),
      nativePegQuote: tradedQuote("zarm-mento", "celo-south-african-rand", "ZAR", 0.999, T1_60),
    });
    expect(d.commands).toMatchObject([closeCmd(7, T1, "recovered-native", { recoveryPrice: 0.999, recoveryPegReference: 1 })]);
  });

  it.each(["pyth", "coingecko"] as const)("admits a native-only USD-domain BRZ close (%s)", async priceSource => {
    const { db, sqlite } = fixtures.open();
    const existing = makeExistingEvent({ quote_mode: "usd", direction: "below", peg_reference: .19, ...nativeRecovery });
    seedOpenEvent(sqlite, { id: existing.id, ...eventCoin(brlMeta, "peggedREAL"), started_at: existing.started_at, peg_reference: .19 });
    const { commands } = runBrl(.18, { ...brlBenchmark(.19, T1_60), existing,
      nativePegQuote: brzQuote(1, T1_60) }, { priceSource, ...upAt(T1_60) });
    expect(commands).toMatchObject([closeCmd(7, T1, "recovered-native", { recoveryPegReference: null })]);
    await persistDepegCommands(db, commands);
    const row = await db.prepare("SELECT * FROM depeg_events").first<Parameters<typeof admittedDepegRecoveryAt>[0]>();
    expect(row).toMatchObject({ close_reason: "recovered-native", recovery_price: null, recovery_peg_reference: null });
    expect(admittedDepegRecoveryAt(row!)).toBe(T0_60);
  });

  type BrzCase = readonly [string, () => ReturnType<typeof decide>, (d: ReturnType<typeof decide>) => void];
  it.each<BrzCase>([
    ["closes native-peg event after sustained native recovery",
      () => runBrl(0.1919, { existing: makeExistingEvent({ ...brzNativeEvent(), ...nativeRecovery }), nativePegQuote: brzQuote(0.997, T1_60) }),
      (d) => expect(d.commands).toMatchObject([closeCmd(7, T1, "recovered-native", { recoveryPrice: 0.997, recoveryPegReference: 1 })])],
    ["holds native-peg event open when native quote is missing",
      () => runBrl(0.1919, { existing: brzNativeEvent() }),
      (d) => expect([d.seenEventIds, d.commands]).toEqual([[7], []])],
    ["does not supersede native event from opposite USD signal",
      () => nativeBrl(0.195, 0.9758),
      (d) => { expect(d.seenEventIds).toEqual([7]); expect(d.commands).not.toContainEqual(expect.objectContaining({ type: "close-event", closeReason: "superseded-direction" })); }],
    ["supersedes native-peg event when native quote reverses direction",
      () => nativeBrl(0.1919, 1.03),
      (d) => {
        expect(d.seenEventIds).toEqual([]);
        expect(d.commands).toEqual([
          closeCmd(7, T1_60, "superseded-direction"),
          expect.objectContaining({ type: "upsert-pending", payload: expect.objectContaining({ stablecoinId: BRZ, direction: "above", bps: 300, price: 1.03, pegReference: 1, reason: expect.stringContaining("native-origin") }) }),
        ]);
      }],
    ["updates native-peg peak from native quote domain",
      () => nativeBrl(0.1879, 0.97),
      (d) => expect(d.commands).toMatchObject([{ type: "update-peak", id: 7, peakDeviationBps: -300, peakPrice: 0.97, peakPegReference: 1, peakQuoteDomain: "native-peg", peakReceipt: expect.stringContaining('"venue":"bitso"') }])],
    ["updates native-peg peak when USD primary is inside trigger threshold",
      () => nativeBrl(0.19, 0.95),
      (d) => {
        expect([d.observation, d.seenEventIds]).toEqual([{ kind: "observed" }, [7]]);
        expect(d.commands).toContainEqual(expect.objectContaining({ type: "update-peak", id: 7, peakDeviationBps: -500, peakPrice: 0.95, peakPegReference: 1, peakQuoteDomain: "native-peg" }));
      }],
  ])("%s", (_title, run, check) => check(run()));

  it("keeps a live event when an untrusted primary reading reverses direction", () => {
    const d = runUsd({ price: 1.02, priceSource: "cached", priceConfidence: "low" }, { existing: makeUsdEvent() });
    expect(d.seenEventIds).toEqual([7]);
    expect(d.commands).toEqual([]);
    expect(d.diagnostics).toEqual(diag("[depeg] Kept live event for USDT (id=7) through confirm-required opposite reading: existing=below, primary=above (200bps)"));
  });

  it.each([
    ["preserves a live event when a thin fiat peg reference is not authoritative",
      () => runBrl(0.1919, { existing: makeExistingEvent(), pegRates: { peggedREAL: 0.191895 }, pegRateSources: { peggedREAL: "median" }, pegRateCounts: { peggedREAL: 2 } }),
      [7], [], diag("[depeg] Skipped live-state mutation for BRZ: thin BRL peg reference lacks FX fallback")],
    ["keeps an ongoing event open when only the aggregate DEX price disagrees",
      () => runUsd({}, { existing: makeUsdEvent({ started_at: 1_750_256_500 }), dexRow: makeDexRow(1.001, { source_pool_count: 5 }) }),
      [7], [], diag("[depeg] DEX disagrees with ongoing event for USDT: primary=-200bps vs DEX=10bps (event age 60min); keeping event open until the recovery path confirms resolution")],
    ["suppresses a new event when legacy USD rows have a confirming DEX protocol quorum",
      () => runUsd({ priceSource: "dex-promoted" }, { dexRow: makeDexRow(0.999), protocolSources: twoProtos(0.999, 1.001) }),
      [], [], diag("[depeg] Suppressed new event for USDT: primary=-200bps but DEX=10bps (2 pools, $5.0M TVL)", "log")],
    ["clears recovery progress when independent DEX protocols still show the depeg",
      () => runUsd({ price: 1.001 }, { existing: makeUsdEvent(recovery(1_750_259_500, T1_60)), dexRow: makeDexRow(0.98), protocolSources: twoProtos(0.98, 0.981) }),
      [7], [clearRecovery(7)], diag("[depeg] Kept USDT open despite primary recovery: primary recovery is contradicted by 2 DEX protocol group(s) still showing the below depeg")],
  ] as const)("%s", (_title, run, seen, commands, diagnostics) => {
    const d = run();
    expect(d.seenEventIds).toEqual(seen);
    expect(d.commands).toEqual(commands);
    expect(d.diagnostics).toEqual(diagnostics);
  });

  it("excludes the primary venue from the DEX recovery veto", () => {
    const [first, second] = twoProtos(0.98, 0.981);
    const check = (venue: string) => runUsd({ price: 1.001 }, {
      existing: makeUsdEvent(), dexRow: makeDexRow(0.98),
      protocolSources: [{ ...first, upstreamKeys: [`venue:${venue}`] }, second],
    });
    expect(check("binance").diagnostics[0]?.message).toContain("contradicted");
    expect(check("pyth").diagnostics).toEqual([]);
  });

  it("keeps a recovered reading open when DEX recovery lacks independent support", () => {
    const d = runUsd({ price: 1.001, priceSource: "cached", priceConfidence: "low" }, { existing: makeUsdEvent(), dexRow: makeDexRow(0.999, { source_pool_count: 1 }), protocolSources: [proto("curve", 0.999, 5_000_000)] });
    expect(d.seenEventIds).toEqual([7]);
    expect(d.commands).toEqual([]);
    expect(d.diagnostics).toEqual(diag("[depeg] Ignored aggregate DEX recovery for USDT: 1 corroborating protocol group(s), challenged=false; keeping event open until corroborated recovery appears"));
  });

  it.each([
    ["continues recovery after a recent confirming observation", { price: 1.001 }, {}, { type: "continue-recovery", id: 7, lastSeenAt: T1 }],
    ["clears recovery progress when the primary price returns to the depeg", {}, { peak_deviation_bps: -300, peak_price: 0.97 }, clearRecovery(7)],
  ] as const)("%s", (_title, asset, peak, command) => {
    const d = runUsd(asset, { existing: makeUsdEvent({ ...peak, ...recovery(1_750_259_800, T1_60) }) });
    expect(d.seenEventIds).toEqual([7]);
    expect(d.commands).toEqual([command]);
  });

  it("keeps an event open until the full recovery window elapses", () => {
    const tol = DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC;
    const ds = [tol - 1, tol, tol + 1].map((gap) => runUsd({ price: 1.001 }, { existing: makeUsdEvent(recovery(T1 - gap - 900, T1 - gap)) }));
    expect(ds[0]?.commands[0]?.type).toBe("close-event");
    expect(ds[1]?.commands[0]?.type).toBe("close-event");
    expect(ds[2]?.commands).toEqual([beginRecovery(7, T1)]);
  });

  it("clears a partial recovery when price returns to the deadband", () => {
    const partial = (price: number) => runUsd({ price }, { existing: makeUsdEvent({ recovery_first_seen_at: 1_750_259_500 }) });
    const d = partial(0.993);
    expect(d.seenEventIds).toEqual([7]);
    expect(d.commands).toEqual([clearRecovery(7)]);
    // An opposite-direction deadband reading clears the partial recovery without seeding escalation.
    const opposite = partial(1.007);
    expect(opposite).toMatchObject({ seenEventIds: [7], commands: [clearRecovery(7)] });
  });


  const audfMeta = makeMeta("audf-forte", "AUDF", "AUD", { name: "Forte AUD", geckoId: "forte-aud" });
  const vchfNow = 1_790_226_624;
  type PoolRecoveryCase = readonly [string, DecIn, number[], unknown[], ReturnType<typeof diag> | [] | undefined, string | undefined];

  it.each<PoolRecoveryCase>([
    ["keeps event open when high-TVL pool challenger contradicts primary recovery", {
      now: T2, ...usdPeg, meta: makeMeta("apxusd-apyx", "apxUSD"),
      asset: cgDlAsset(1.0006461557, T2 - 60, { id: "apxusd-apyx", symbol: "apxUSD" }),
      existing: makeUsdEvent({ id: 90089, stablecoin_id: "apxusd-apyx", symbol: "apxUSD", started_at: 1_780_437_028, ...eventPrices(-1059, 0.9892624763, 0.8938719491) }),
      challengerPools: [{ ...pool(0.952866583, 52e6, "curve"), observedAt: T2, volume24hUsd: 1e5 }],
    }, [90089], [], keptOpen("apxUSD", "below", 1, 0, true), "apxusd-apyx"],
    ["allows authoritative primary recovery when one small pool challenger disagrees", {
      now: T2, ...usdPeg, meta: usdMeta, asset: cgDlAsset(1.0006, T2 - 60),
      existing: makeUsdEvent({ id: 42, peak_deviation_bps: -250, started_at: 1_780_600_000 }),
      challengerPools: [pool(0.985, 250_000, "curve", "ethereum", "geckoterminal")],
    }, [42], [beginRecovery(42, T2)], undefined, undefined],
    ["allows primary recovery when two dormant diverging pools are outvoted by four at-peg pools", {
      now: vchfNow, meta: chfMeta, ...clockedBenchmark("peggedCHF", 1.2128709869131222, vchfNow - 60, "fx"),
      asset: cgDlAsset(1.2130161427, vchfNow - 60, { ...coinFields(chfMeta, "peggedCHF"), priceObservedAt: vchfNow - 60, priceObservedAtMode: "upstream", circulating: { ethereum: 5_000_000 } }),
      existing: makeExistingEvent({ id: 90792, ...eventCoin(chfMeta, "peggedCHF"), direction: "above", started_at: vchfNow - 6 * D, ...eventPrices(640, 1.2887194119), peg_reference: 1.2128709869131222 }),
      challengerPools: [
        pool(1.2887194119, 4_712_969.3671, "uniswap-v3", "celo"), pool(1.2745982598, 380_730.3996, "kongswap", "icp"),
        pool(1.2130161427, 524_244.1538, "icpswap", "icp"), pool(1.2211210441, 414_750.15, "raydium", "solana", "direct_api"),
        pool(1.2180939432, 184_761.4457, "aerodrome", "base", "direct_api"), pool(1.2000335351, 130_340.6422, "meteora", "solana"),
      ],
    }, [90792], [beginRecovery(90792, vchfNow - 60)], [], "vchf-vnx"],
    ["keeps gold-peg recovery open without original challenger observation times", {
      now: T3, meta: goldMeta, ...clockedBenchmark("peggedGOLD", 4285, T3 - 60, "fallback"),
      asset: cgUpAsset(137.80559627497053, T3 - 77, { ...coinFields(goldMeta, "peggedGOLD"), circulating: { ethereum: 6_063_570.880773928 } }),
      existing: makeExistingEvent({ id: 90760, ...eventCoin(goldMeta, "peggedGOLD"), direction: "below", started_at: 1_785_939_393, ...eventPrices(-178, 133.18916240810498, 133.36101778049144), peg_reference: 135.77096114706222, ...recWin(T3) }),
      challengerPools: [pool(137.508294070839, 263_932, "raydium", "solana", "direct_api"), pool(138.145893, 103_282, "aerodrome", "base", "direct_api")],
    }, [90760], [{ type: "continue-recovery", id: 90760, lastSeenAt: T3 - 77 }], [], undefined],
    ["keeps in-band soft-source event open when high-TVL challenger pool still shows depeg", {
      now: T3, ...usdPeg, meta: makeMeta("hollar-hydrated", "HOLLAR", "USD", { name: "Hydrated Dollar", geckoId: "hydrated-dollar" }),
      asset: cgUpAsset(0.9981523059225438, T3 - 77, { id: "hollar-hydrated", symbol: "HOLLAR", priceConfidence: "low", circulating: { hydration: 12_833_596.24937689 } }),
      existing: makeUsdEvent({ id: 90786, stablecoin_id: "hollar-hydrated", symbol: "HOLLAR", started_at: 1_787_695_308, ...eventPrices(-525, 0.947458), ...recWin(T3) }),
      challengerPools: [{ ...pool(0.9474579112, 11_916_235.7742, "hydration-dex", "hydration"), observedAt: T3, volume24hUsd: 1e5 }, pool(0.9474396418, 2_460_799.2408, "hydration-dex", "hydration"), pool(0.9474579112, 2_255_904.79, "hydration-dex", "hydration"), pool(0.947411, 746_895.7, "hydration-dex", "hydration")],
    }, [90786], [clearRecovery(90786)], keptOpen("HOLLAR", "below", 1, 0, true), undefined],
    ["keeps in-band soft-source event open when only one challenger group corroborates band", {
      now: T3, meta: audfMeta, ...clockedBenchmark("peggedAUD", 0.7067137809187279, T3 - 60, "fx"),
      asset: cgUpAsset(0.7030877342041957, T3 - 77, { ...coinFields(audfMeta, "peggedAUD"), circulating: { ethereum: 3_566_436.4980290816 } }),
      existing: makeExistingEvent({ id: 90777, ...eventCoin(audfMeta, "peggedAUD"), direction: "below", started_at: 1_786_944_681, ...eventPrices(-287, 0.9849393364193147, 0.699732524541874), peg_reference: 0.71128258 }),
      challengerPools: [pool(0.704981734354013, 111_651.66302719248, "curve", "ethereum", "dl")],
    }, [90777], [beginRecovery(90777, T3 - 77)], [], undefined],
  ])("%s", (_title, input, seenEventIds, commands, diagnostics, trackedCoinId) => {
    const d = decide(input);
    if (trackedCoinId) expect(d.trackedCoinId).toBe(trackedCoinId);
    expect([d.seenEventIds, d.commands]).toEqual([seenEventIds, commands]);
    if (diagnostics) expect(d.diagnostics).toEqual(diagnostics);
  });

  it.each(["clockless", "pre-reopen", "current"])("requires the %s challenger quote to pass its own FX admission for a recovery veto", (clock) => {
    const reopen = Date.UTC(2026, 10, 15, 22) / 1_000, now = reopen + 120, at = now - 30;
    const d = decide({
      ...brlBenchmark(1, now - 60), now, meta: brlMeta, asset: brzAsset(1, upAt(at)),
      existing: makeExistingEvent({ started_at: reopen - D, direction: "below", peak_deviation_bps: -300, peg_reference: 1, quote_mode: "usd" }),
      challengerPools: [{ volume24hUsd: 1e5, ...pool(0.97, 6_000_000, "curve", "ethereum", "dl", clock === "current" ? at : clock === "pre-reopen" ? reopen - 15 : undefined) }],
    });
    expect(d.commands.map((c) => c.type)).toEqual(clock === "current" ? [] : ["begin-recovery"]);
  });

  it.each([
    ["keeps an event open when the diverging pools are the majority against the recovered price", [], 1],
    ["keeps the diverging set decisive on a tie against corroborating pools", [pool(0.9995, 1e6, "orca", "solana")], 2],
  ] as const)("%s", (_title, additionalPools, corroboratingGroups) => {
    const d = decide({
      now: T2, meta: usdMeta, ...usdPeg, asset: cgDlAsset(1.0004, T2 - 60),
      existing: makeUsdEvent({ id: 42, direction: "above", started_at: T2 - 3_600, ...eventPrices(250, 1.025) }),
      challengerPools: [pool(1.02, 1e6, "curve", "ethereum", "geckoterminal"), pool(1.021, 1e6, "uniswap-v3"),
        pool(1.0005, 1e6, "raydium", "solana", "direct_api"), ...additionalPools],
    });
    expect(d).toMatchObject({ seenEventIds: [42], commands: [], diagnostics: keptOpen("USDT", "above", 2, corroboratingGroups) });
  });

  it.each([undefined, 1_790_231_400])("keeps soft-source recovery open with publication-only challenger time %s", (obsAt) => {
    const blastPool = (price: number, tvl: number, venue = "thruster-v3") => pool(price, tvl, venue, "blast", "cg_onchain", obsAt);
    const d = decide({
      now: T3, ...usdPeg, meta: makeMeta("usdb-blast", "USDB", "USD", { name: "USDB Blast" }),
      asset: cgUpAsset(0.9998628369821569, T3 - 107, { id: "usdb-blast", symbol: "USDB", circulating: { blast: 11_348_078.487122247 } }),
      existing: makeUsdEvent({ id: 90781, stablecoin_id: "usdb-blast", symbol: "USDB", direction: "above", started_at: 1_787_295_709, ...eventPrices(129, 1.0102326760456513, 1.0129092357526068), peg_reference: 0.999963, ...recWin(T3) }),
      challengerPools: [
        blastPool(0.995936075327477, 1_047_212.8546), blastPool(0.997280614842842, 290_687.4629), blastPool(0.999821125971321, 157_208.1985),
        blastPool(1.0007739191, 108_478.947, "monoswap-v3-blast"), blastPool(0.996110886724201, 103_778.0611, "blasterswap"),
      ],
    });
    expect(d).toMatchObject({ seenEventIds: [90781], commands: [{ type: "continue-recovery", id: 90781, lastSeenAt: T3 - 107 }], diagnostics: [] });
  });

  it.each([
    ["begins", null, null, false, ["begin-recovery"]], ["continues under 24 h", 3_600, 600, false, ["continue-recovery"]],
    ["closes at 24 h", 86_460, 600, false, ["close-event"]], ["begins DEX recovery with agreeing primary", null, null, "agreeing-dex", ["begin-recovery", "begin-recovery"]],
    ["continues primary recovery with only one fresh DEX family", 3_600, 600, "one-family", ["continue-recovery"]],
    ["finishes primary recovery with agreeing DEX", 86_460, 900, "agreeing-dex", ["close-event"]],
    ["stops on a pool veto", 3_600, 600, "pool", ["clear-recovery"]], ["stops on a stale liquid DEX lane", 3_600, 600, "dex", ["clear-recovery"]],
    ["stops on a fresh DEX outside the band", 3_600, 600, "band", ["clear-recovery"]], ["stops on a raw 50.4 bps DEX reading", 86_460, 600, "raw", ["clear-recovery"]],
    ["stops on an unclocked liquid FX DEX row", 86_460, 600, "unclocked-fx", ["clear-recovery"]], ["needs an upstream-dated quote", 3_600, 600, "local", ["clear-recovery"]],
  ] as const)("sustained single-source recovery %s", (_label, firstSeenAge, lastSeenAge, veto, expected) => {
    const now = T3, fx = veto === "unclocked-fx";
    const d = decide({
      now, meta: fx ? brlMeta : usdMeta, ...(fx ? brlBenchmark(0.191, now - 60) : usdPeg),
      asset: makeAsset({ price: fx ? 0.1909 : 0.999, pegType: fx ? "peggedREAL" : "peggedUSD", priceSource: "coingecko", priceConfidence: "single-source", priceObservedAtMode: veto === "local" ? "local_fetch" : "upstream", priceObservedAt: now - 60, circulating: { ethereum: 5_000_000 } }),
      existing: makeUsdEvent(firstSeenAge == null ? {} : recovery(now - firstSeenAge, now - (lastSeenAge ?? 0))),
      challengerPools: veto === "pool" ? [{ ...pool(0.98, 6e6, "curve"), observedAt: now, volume24hUsd: 1e5 }] : undefined,
      protocolSources: veto === "agreeing-dex" || veto === "one-family" ? (veto === "one-family" ? ["curve"] : ["curve", "uniswap"]).map((p) => proto(p, 0.999, 2_500_000, now - 120, p, { updatedAt: now - 60 })) : undefined,
      ...(veto === "dex" || veto === "band" || veto === "raw" || veto === "agreeing-dex" || veto === "one-family" || fx ? {
        dexRow: makeDexRow(fx ? 0.1909 : veto === "raw" ? 0.99496 : veto === "dex" || veto === "agreeing-dex" || veto === "one-family" ? 0.999 : 0.992,
          { updated_at: now - (veto === "dex" ? 7_200 : 60), aggregateObservedAt: fx ? null : now - (veto === "dex" ? 7_200 : 60) }),
      } : {}),
    });
    expect(d.commands.map(({ type }) => type)).toEqual(expected);
    if (veto === "agreeing-dex" && expected[0] === "begin-recovery") expect(d.commands[1]).toEqual({ type: "begin-recovery", id: 7, firstSeenAt: now - 60, lastSeenAt: now - 60, source: "dex" });
    if (expected[0] === "close-event") {
      expect(d.commands[0]).toMatchObject({ recoveryPrice: 0.999, recoveryPegReference: 1, closeReason: "recovered-primary" });
      expect(d.diagnostics).toEqual(diag("[depeg] Closing live event for USDT after 24 h of sustained single-source recovery", "log"));
    }
  });

  it.each([
    [134, goldMeta, { pegRates: { peggedGOLD: 4285 } }, unavailable("reference-market-closed"), []],
    [100, goldMeta, { pegRates: { peggedGOLD: 4285 } }, { kind: "observed" }, ["upsert-pending"]],
    [0.1919, brlMeta, brlPeg, unavailable("invalid-reference"), []],
  ] as const)("uses legacy closure policy only for benchmarks without reference evidence (price %s)", (price, meta, rates, observation, commands) => {
    const now = 1_794_758_400; // Sun 16:00 UTC
    const d = decide({ now, asset: makeAsset({ id: meta.id, symbol: meta.symbol, price, priceUpdatedAt: now, pegType: `pegged${meta.flags.pegCurrency}` }), meta, ...rates, pegRateSources: { peggedGOLD: "median", peggedREAL: "median" }, pegRateCounts: { peggedGOLD: 4, peggedREAL: 3 } });
    expect(d.observation).toEqual(observation);
    expect(d.commands.map((c) => c.type)).toEqual(commands);
  });

  function dusdInput(price: number, event: Partial<DepegDetectionRow>) {
    const meta = makeMeta("dusd-test", "DUSD");
    return {
      now: T2, ...usdPeg, meta,
      asset: cgUpAsset(price, T2 - 60, { id: meta.id, symbol: meta.symbol, circulating: { ethereum: 5_000_000 } }),
      existing: makeUsdEvent({ id: 55, stablecoin_id: meta.id, symbol: meta.symbol, started_at: T2 - D, ...event }),
    };
  }

  it("requires the challenger corroborating groups to outvote the diverging set", () => {
    const run = (corrob: ReturnType<typeof pool>[]) => decide({
      ...dusdInput(0.9995, { ...eventPrices(-300, 0.97), ...recWin(T2) }),
      challengerPools: [pool(0.985, 1e6, "curve"), pool(0.986, 1e6, "uniswap-v3"), ...corrob],
    });
    const base = [pool(0.9985, 1e6, "raydium", "solana", "direct_api"), pool(0.999, 1e6, "orca", "solana")];
    const tie = run(base);
    expect(tie.commands).toEqual([clearRecovery(55)]);
    expect(tie.diagnostics).toEqual(keptOpen("DUSD", "below", 2, 2));
    const outvoted = run([...base, pool(0.9975, 1e6, "meteora", "solana")]);
    expect(outvoted.commands).toEqual([clearRecovery(55)]);
    expect(outvoted.diagnostics).toEqual([]);
  });

  it("does not bypass a challenged aggregate DEX lane with the pool-challenger majority", () => {
    const d = decide({
      ...dusdInput(1.0005, { direction: "above", ...eventPrices(250, 1.025) }),
      dexRow: makeDexRow(1.0005, { stablecoin_id: "dusd-test", deviation_from_primary_bps: 5, source_pool_count: 3, source_total_tvl: 6_000_000, updated_at: T2 - 60, aggregateObservedAt: T2 - 60 }),
      protocolSources: [proto("curve", 1.0005, 3_000_000, T2 - 60, "dl"), proto("uniswap-v3", 1.0006, 3_000_000, T2 - 60, "cg_onchain")],
      challengerPools: [pool(1.02, 200_000, "curve", "ethereum", "dl"), pool(1.0004, 150_000, "uniswap-v3")],
    });
    expect(d.seenEventIds).toEqual([55]);
    expect(d.commands).toEqual([]);
    expect(d.diagnostics).toEqual(diag("[depeg] Ignored aggregate DEX recovery for DUSD: 2 corroborating protocol group(s), challenged=true; keeping event open until corroborated recovery appears"));
  });

  describe("Day-30+ escalation guards", () => {
    const t0 = Date.UTC(2026, 10, 18, 12) / 1_000, cAt = t0 - 30;
    const cov = (at: number) => ({ last_trusted_price_at: at, price_coverage_gap_started_at: null, price_coverage_json: JSON.stringify({ intervals: [[t0 - 31 * D, at]], lastObservationKind: "trusted-off-peg" }) });
    const auth = (now: number, price: number, extra: Partial<PegAssetBase> = {}) => makeAsset({ price, priceSource: "pyth", priceConfidence: "single-source", ...upAt(now - 30), ...extra });
    const escOf = (now: number, existing: DepegDetectionRow, price: number, extra?: Partial<PegAssetBase>) =>
      decide({ ...usdInput, now, existing, asset: auth(now, price, extra) }).commands.find((c) => c.type === "update-escalation");
    const uEsc = (a: number | null, c: number | null = null, e: number | null = null, s: number | null = c) =>
      ({ type: "update-escalation", id: 7, peakEscalatedAt: e, peakEscalationAnchorBps: a, peakEscalationCandidateAt: c, peakEscalationCandidateSeenAt: s });
    const cand = (at: number | null) => ({ peak_escalation_candidate_at: at, peak_escalation_candidate_seen_at: at });
    const agedUsd = (started_at: number, peak_deviation_bps: number, extra: Partial<DepegDetectionRow> = {}) => makeUsdEvent({ started_at, peak_deviation_bps, ...extra });
    const esc = (started_at: number, at: number) => ({ started_at, peak_deviation_bps: -700, peak_escalation_anchor_bps: 400, ...cand(at) });
    const armedBrl = (now: number, at: number, extra: Partial<DepegDetectionRow> = {}) =>
      makeExistingEvent({ quote_mode: "usd", direction: "below", peg_reference: 1, ...esc(now - 35 * D, at), ...cov(at), ...extra });
    const pythBrl = (now: number, price: number, extra: Partial<PegAssetBase> = {}) => brzAsset(price, { priceSource: "pyth", ...upAt(now - 30), ...extra });
    const coveredUsd = (at: number, extra: Partial<DepegDetectionRow> = {}) => makeUsdEvent({ ...esc(t0 - 35 * D, cAt), ...extra, ...cov(at) });
    const armed = coveredUsd(cAt);

    it("enforces clock, replay, gap, hydration, anchor, and sub-15m confirmation rules", () => {
      const unseeded = agedUsd(t0 - 31 * D, -400), local = { priceObservedAtMode: "local_fetch" as const };
      for (const extra of [local, { ...local, priceSource: "pyth+fluid-dex", priceConfidence: "high" as const }, { priceObservedAt: null }]) {
        expect(escOf(t0, unseeded, 0.93, extra)).toBeUndefined();
        expect(escOf(t0 + 900, armed, 0.93, extra)).toEqual(uEsc(400));
      }
      expect(escOf(t0 + 900, armed, 0.93, upAt(cAt))).toBeUndefined();
      expect(escOf(t0 + 3_600, armed, 0.93)).toEqual(uEsc(400, t0 + 3_570));
      expect(escOf(cAt + 1_230, coveredUsd(cAt + 960), 0.93)).toEqual(uEsc(400, cAt + 1_200));
      expect(escOf(cAt + 1_530, coveredUsd(cAt + 600), 0.93)).toEqual(uEsc(400, cAt + 1_500));
      expect(escOf(t0 + 890, armed, 0.93)).toEqual(uEsc(400, cAt, null, cAt + 890));
      expect(escOf(t0 + 1_780, coveredUsd(cAt + 890, { peak_escalation_candidate_seen_at: cAt + 890 }), 0.93)).toEqual(uEsc(700, null, cAt + 1_780));
      expect(escOf(t0, agedUsd(t0 - 35 * D, -400, { peak_escalation_anchor_bps: 400, ...cov(t0 - 930) }), 0.932)).toEqual(uEsc(400, cAt));
      expect(escOf(t0 + 900, coveredUsd(cAt, { carry_forward_escalation_anchor_bps: 1_000 }), 0.87)).toEqual(uEsc(1_000, t0 + 870));
      for (const price of [0.93, 0.999]) expect(escOf(t0 + 900, coveredUsd(cAt, { escalation_metadata_hydrated: false, carry_forward_escalation_anchor_bps: 1_000 }), price)).toEqual(uEsc(400));
      expect(escOf(t0, agedUsd(t0 - 35 * D, -200, { peak_escalation_anchor_bps: -100, ...cand(cAt - 900), ...cov(cAt - 900) }), 0.984)).toEqual(uEsc(160));
    });

    it("handles confirm-required, pre-Day-30, deadband, stale resets, and unhydrated fragments", () => {
      expect(escOf(t0, coveredUsd(t0 - 930, cand(null)), 0.93)).toEqual(uEsc(400, cAt));
      for (const price of [0.93, 0.9925, 0.999]) expect(escOf(t0 + 450, armed, price, { priceSource: "coingecko", priceConfidence: "low" })).toEqual(uEsc(400));
      expect(escOf(t0 + 900, { ...armed, ...cand(null) }, 0.93)).toEqual(uEsc(400, t0 + 870));
      const s0 = t0 - 30 * D - 60;
      expect(escOf(t0, agedUsd(s0, -400), 0.96, upAt(s0 + 30 * D))).toBeUndefined();
      expect(escOf(t0, makeUsdEvent({ ...esc(s0, cAt), ...cov(cAt) }), 0.994, upAt(t0 - 100))).toBeUndefined();
      const ev = agedUsd(t0 - 31 * D, -200);
      expect(escOf(t0, ev, 0.9925)).toEqual(uEsc(100));
      const seeded = { ...ev, peak_escalation_anchor_bps: 100, ...cov(cAt) };
      expect(escOf(t0 + 900, seeded, 0.964)).toEqual(uEsc(100, t0 + 870));
      expect(escOf(t0 + 1_800, { ...seeded, ...cand(t0 + 870), ...cov(t0 + 870) }, 0.964)).toEqual(uEsc(360, null, t0 + 1_770));
      const stale = { started_at: t0 - 5 * D, peak_deviation_bps: -300, peak_escalated_at: t0 - D, peak_escalation_anchor_bps: 450, ...cand(t0 - 600) };
      for (const price of [0.97, 0.999]) expect(escOf(t0, makeUsdEvent({ ...stale, incident_started_at: t0 - 5 * D }), price)).toEqual(uEsc(null));
      expect(escOf(t0, makeUsdEvent({ ...stale, ...cand(null) }), 0.97)).toBeUndefined();
      expect(escOf(t0, makeUsdEvent({ ...stale, ...cov(t0 - 30) }), 0.97)).toBeUndefined();
      expect(escOf(t0, agedUsd(t0 - 35 * D, -400, cov(t0 - 30)), 0.994, { priceObservedAt: t0 - 100 })).toBeUndefined();
      const frag = { ...esc(t0 - D, cAt), ...cov(cAt) };
      expect(escOf(t0 + 850, makeUsdEvent(frag), 0.97)).toEqual(uEsc(400));
      expect(escOf(t0 + 1_780, makeUsdEvent({ ...frag, incident_started_at: t0 - 40 * D, ...cand(null), ...cov(t0 + 820) }), 0.93)).toEqual(uEsc(400, t0 + 1_750));
      expect(escOf(cAt + 450, armed, 0.93, { circulating: {} })).toEqual(uEsc(400));
      expect(escOf(cAt, armed, 0.93, { circulating: {} })).toBeUndefined();
    });

    it("clears candidate on BRZ native veto, unavailable native quote, closure, peer basis, and at-par", () => {
      const brlDec = (now: number, existing: DepegDetectionRow, asset: PegAssetBase, ref: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
        decide({ now, meta: brlMeta, existing, asset, ...ref, ...extra } as DecIn);
      const armedOpen = () => armedBrl(t0, t0 - 930), emptyFx = () => ({ ...referenceState({ peggedREAL: 1 }, t0 - 60), observations: {} });
      const fxCtx = (rates: Record<string, number>) => ({ pegRates: rates, pegRateSources: { peggedREAL: "fx" as const }, pegRateCounts: { peggedREAL: 0 } });
      const armedUsdBrl = armedBrl(t0, cAt, { peg_reference: 0.191895 });
      const vetoTick = brlDec(t0 + 450, armedUsdBrl, pythBrl(t0 + 450, 0.191895 * 0.93), brlBenchmark(0.191895, t0 + 420), { nativePegQuote: brzQuote(0.99, t0 + 420) });
      expect(vetoTick.commands).toContainEqual(uEsc(400));
      expect(vetoTick.diagnostics[0]?.message).toContain("Suppressed live depeg mutation");
      expect(brlDec(t0 + 900, { ...armedUsdBrl, ...cand(null) }, pythBrl(t0 + 900, 0.191895 * 0.93), brlBenchmark(0.191895, t0 + 870)).commands).toContainEqual(uEsc(400, t0 + 870));
      const armedNative = armedBrl(t0, cAt, { quote_mode: undefined, start_price: 0.97, peak_price: 0.93 });
      for (const [now, expected] of [[cAt + 450, uEsc(400)], [cAt, undefined]] as const) {
        const d = brlDec(now, armedNative, brzAsset(0.191895, upAt(now - 30)), brlBenchmark(0.191895, now - 60));
        expect(d.observation).toEqual(unavailable("native-quote-unavailable"));
        expect(d.commands.find((c) => c.type === "update-escalation")).toEqual(expected);
      }
      expect(brlDec(weekend, armedBrl(weekend, weekend - 930), pythBrl(weekend, 0.7), brlBenchmark(1, fridayBrlClose)).commands).toContainEqual(uEsc(400));
      const subj = pythBrl(t0, 0.93, { priceSource: "coingecko" }), peers = peerVenues.map((priceSource) => pythBrl(t0, 1, { id: priceSource, priceSource })), peerRates = { peggedREAL: 1 };
      const referenceContext = attachReference(peerRates, [subj, ...peers], peerMetadata([subj, ...peers], brlMeta), new Set(), emptyFx());
      referenceContext.rollbackSupportsPeerEvents = true;
      expect(brlDec(t0, armedOpen(), subj, fxCtx(peerRates), { referenceContext, challengerPools: [pool(0.93, 210_000, "curve", "ethereum", "curve", t0 - 30)] }).commands).toContainEqual(uEsc(400));
      const noPeer = { peggedREAL: 1 };
      const noPeerContext = attachReference(noPeer, [], new Map(), new Set(), emptyFx());
      for (const np of [0.995, 0.93]) expect(brlDec(t0, armedOpen(), pythBrl(t0, 0.93), fxCtx(noPeer), { referenceContext: noPeerContext, nativePegQuote: brzQuote(np, t0 - 30) }).commands).toContainEqual(uEsc(400));
      expect(brlDec(t0, armedOpen(), pythBrl(t0, 0.99), brlBenchmark(1, t0 - 60)).commands).toContainEqual(uEsc(400));
    });
  });

  describe("24h sustained single-source onset rule (D11)", () => {
    const H24 = DEPEG_SUSTAINED_SINGLE_SOURCE_ONSET_SEC, db = mockD1Strict([]);
    const run2 = async (o: { age?: number; sinceAge?: number; minBps?: number; bps?: number; pegType?: string; pegRef?: number; meta?: StablecoinMeta; supply?: number; conf?: "single-source" | "fallback"; obsMode?: "upstream" | "local_fetch"; dexSources?: ReturnType<typeof proto>[]; pools?: ReturnType<typeof pool>[]; dexRow?: ReturnType<typeof makeDexRow>; unreadable?: boolean; excluded?: { price: number; tvlUsd: number; observedAt?: number }[]; clock?: number | null } = {}) => {
      const age = o.age ?? H24 + 60, since = T0 - (o.sinceAge ?? age), bps = o.bps ?? -266, pegRef = o.pegRef ?? 1, pegType = o.pegType ?? "peggedUSD", meta = o.meta ?? usdMeta, price = pegRef * (1 + bps / 10_000);
      const peer_basis_json = o.minBps === 0 ? null : JSON.stringify({ sustainedSingleSource: { sinceSeenAt: since, sinceObservedAt: since, lastSeenAt: T0_60, lastObservedAt: T0_60, minAbsBps: o.minBps ?? Math.abs(bps) } });
      const row = makePendingDepegRow({ id: 77, stablecoin_id: meta.id, symbol: meta.symbol, peg_type: pegType, direction: bps < 0 ? "below" : "above", first_seen_bps: bps, first_seen_at: T0 - age, first_price: price, last_seen_bps: bps, last_seen_at: T0_60, last_price: price, peak_seen_bps: bps, peak_price: price, peg_reference: pegRef, reason: "confirmation-window+low-confidence", peer_basis_json });
      const asset = cgUpAsset(price, T0_60, { id: meta.id, symbol: meta.symbol, pegType, priceConfidence: o.conf ?? "single-source", priceObservedAtMode: o.obsMode ?? "upstream", circulating: { ethereum: o.supply ?? 74e6 }, ...(o.clock !== undefined && { priceObservedAt: o.clock, priceUpdatedAt: T0_60 }) });
      const ref = pegType === "peggedUSD" ? usdPeg : clockedBenchmark(pegType, pegRef, T0_60);
      const plan = buildConfirmationPlan({ db, row, pendingState: normalizePendingDepegRow(row), asset, meta, ...ref, nativePegQuote: undefined, openSet: new Set(), now: T0 });
      if (plan.kind !== "ready") return null;
      const evidence = await collectConfirmationEvidence({
        ...plan, db, now: T0, coingeckoAllowed: false, coingeckoApiKey: undefined, signal: undefined, cexAllowed: false, cexPrices: null,
        dexPriceRows: o.dexRow ? new Map([[meta.id, o.dexRow]]) : new Map(),
        dexPriceSources: o.dexSources ? new Map([[meta.id, o.dexSources]]) : new Map(),
        poolChallengers: o.pools ? new Map([[meta.id, o.pools]]) : new Map(),
        unreadableChallengerCoins: o.unreadable ? new Set([meta.id]) : undefined,
        excludedDexQuotes: o.excluded ? new Map([[meta.id, o.excluded]]) : undefined,
      });
      return { plan, evidence, decision: evaluatePromotionDecision({ db, plan, evidence, now: T0 }) };
    };

    it("enforces 24h continuity, $50K fail-closed DEX readability, dust-pool immunity, and guards", async () => {
      const held = await run2({ age: 12 * 3600 });
      expect(held?.plan.sustainedSingleSourceOnsetEligible).toBe(true);
      expect(held?.decision).toMatchObject({ promoted: false, statements: [] });
      // Mid-window dip reset (sinceAge < 24h) holds instead of promoting at age > 24h.
      const dipped = await run2({ age: H24 + 60, sinceAge: 22 * 3600 });
      expect(dipped?.plan.sustainedSingleSourceOnsetReady).toBe(false);
      expect(dipped?.decision.promoted).toBe(false);
      // Promotes with no >=$50K pool, non-USD >=3%, or dust $3.90 / $20K pools.
      for (const cfg of [{}, { pegType: "peggedREAL", pegRef: 0.2, meta: brlMeta, bps: -320 }, { dexSources: [proto("dust", 1, 20_000, T0_60)] }, { pools: [pool(1, 3.9, "bluefin", "sui", "cg_onchain", T0_60)] }]) {
        expect((await run2(cfg))?.decision).toMatchObject({ promoted: true, statements: [expect.anything(), expect.anything(), expect.anything()] });
      }
      // Clockless or stale >=$50K pool is unreadable (ADR-28) rather than an at-par veto and blocks promotion.
      for (const cfg of [
        { pools: [pool(1, 80_000, "bluefin", "sui", "cg_onchain", undefined)] },
        { pools: [pool(1, 80_000, "satsuma", "citrea", "cg_onchain", T0 - 5_000)] },
        { dexRow: makeDexRow(0.97, { source_total_tvl: 80_000, updated_at: T0 - 5_000, aggregateObservedAt: T0 - 5_000 }) },
        { unreadable: true },
        // A stale $80K at-par leg the loader dropped still blocks beside a passing $230K aggregate.
        { excluded: [{ price: 1, tvlUsd: 80_000, observedAt: T0 - 5_000 }], dexRow: makeDexRow(0.97, { source_total_tvl: 230_000, updated_at: T0_60, aggregateObservedAt: T0_60 }) },
      ]) {
        const res = await run2(cfg);
        expect(res?.evidence.sustainedSingleSourceDexUnreadable).toBe(true);
        expect(res?.evidence.sustainedSingleSourceAtParPoolVeto).toBeUndefined();
        expect(res?.decision.promoted).toBe(false);
      }
      // Fresh >=$50K at-par pool vetoes; sub-threshold/supply/clock/missing-receipt blocked.
      for (const cfg of [
        { dexSources: [proto("satsuma", 0.999, 60_000, T0_60)] },
        { bps: 210, pools: [pool(0.999, 101_000, "satsuma", "citrea", "cg_onchain", T0_60)] },
        { minBps: 0 }, { bps: -144 }, { pegType: "peggedREAL", pegRef: 0.2, meta: brlMeta, bps: -250 },
        { supply: 500e6 }, { supply: 900_000 }, { conf: "fallback" as const }, { obsMode: "local_fetch" as const },
        // Hourly publication: a 60-minute-old pool still vetoes. A publication time never replaces a missing source clock.
        { pools: [pool(0.999, 101_000, "satsuma", "citrea", "cg_onchain", T0 - 3_600)] }, { excluded: [{ price: 0.999, tvlUsd: 80_000, observedAt: T0 - 4_500 }] },
        { clock: null }, { clock: T0 - 1_801 },
      ]) {
        const res = await run2(cfg);
        expect(res?.decision.promoted).toBe(false);
        expect(res?.decision.statements.length).toBeGreaterThan(0);
      }
    });

    it("keeps an unreadable candidate for 24h + 1200s from its receipt, then promotes on the first readable run", async () => {
      const unreadable = { unreadable: true }, window = H24 + DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC;
      for (const cfg of [{ age: 3 * 3600 }, { age: 12 * 3600 }, {}, { age: window }, { age: 40 * 3600, sinceAge: 20 * 3600 }]) {
        expect((await run2({ ...cfg, ...unreadable }))?.decision).toEqual({ promoted: false, statements: [] });
      }
      expect((await run2())?.decision.promoted).toBe(true);
      expect((await run2({ age: window + 1, ...unreadable }))?.decision.statements.length).toBeGreaterThan(0);
      // A positive at-par veto ends the extended window even beside unreadable evidence.
      expect((await run2({ age: 12 * 3600, ...unreadable, pools: [pool(1, 80_000, "satsuma", "citrea", "cg_onchain", T0_60)] }))?.decision.statements.length).toBeGreaterThan(0);
    });

    it("dates the detector's receipt only from the upstream source clock", () => {
      const observed = (over: Record<string, unknown>) => {
        const command = decide({ now: T0, asset: cgUpAsset(0.973, T0_60, { id: usdMeta.id, symbol: usdMeta.symbol, priceConfidence: "single-source", circulating: { ethereum: 74e6 }, ...over }), meta: usdMeta, ...usdPeg })
          .commands.find((entry) => entry.type === "upsert-pending");
        expect(command).toBeDefined();
        return command?.type === "upsert-pending" ? command.payload.sustainedSingleSourceObservedAt : null;
      };
      expect(observed({})).toBe(T0_60);
      for (const over of [{ priceObservedAt: null, priceUpdatedAt: T0_60 }, { priceObservedAt: T0 - 1_801, priceUpdatedAt: T0_60 }]) expect(observed(over)).toBeUndefined();
    });
  });
});
