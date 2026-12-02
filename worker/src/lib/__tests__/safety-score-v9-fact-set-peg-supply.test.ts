import { describe, expect, it } from "vitest";
import { SUPPLEMENTAL_RESTORE_MAX_AGE_SEC } from "@shared/lib/supply";
import { buildPeg, buildSupply } from "../safety-score-v9/fact-set-peg-supply";
import { makeV9Extension, makeV9FixedInput } from "../../test-helpers/v9-fixed-input";
import { factBuilderContext } from "./safety-score-v9-fact-builders.test-support";
import { createReportCardsFixedInput } from "../../test-helpers/report-cards-fixed-input";
import { getPegReferenceEvidence } from "../safety-score-v9/reference-evidence";

const ctxFor = (opts?: Parameters<typeof makeV9FixedInput>[0]) => factBuilderContext(makeV9FixedInput(opts));
const gapCodes = (c: ReturnType<typeof factBuilderContext>) => [...c.gaps.values()];

describe("direct peg fact builder", () => {
  it.each([{ ageSec: 500, state: "known" }, { ageSec: 501, state: "stale" }])("retains observed magnitude and applies the freshness boundary at age $ageSec", ({ ageSec, state }) => {
    const clockSec = makeV9FixedInput().clockSec;
    const c = ctxFor({ clockSec, currentDeviationBps: -123, pegObservedAtSec: clockSec - ageSec, lastEventAt: clockSec - 1, pegScore: 88 });
    const res = buildPeg(c);
    expect(res).toMatchObject({ status: { observationState: state }, referenceKind: "fiat", referenceKey: "USD", currentDeviationBps: 123, pegScore: 88, activeDepeg: false, activeDepegBps: null });
    expect(c.evidence.get(res.status.evidenceRefIds[0]!)).toMatchObject({
      observedAtSec: clockSec - ageSec, sourceGenerationId: c.extension.sources.peg.generationId,
      freshness: { state: state === "known" ? "current" : "stale", ageSec, maxAgeSec: 500 },
    });
  });

  it.each([true, undefined])("does not hide an explicit current-price failure behind a quiet history: %s", (currentPriceUnavailable) => {
    const { baseInputGenerationId: _base, ...draft } = makeV9FixedInput({ currentDeviationBps: null, eventCount: 0, worstDeviationBps: null, lastEventAt: null, activeDepeg: false });
    const id = draft.activeAssetIds[0]!;
    const c = factBuilderContext(createReportCardsFixedInput({ ...draft, pegDataById: { ...draft.pegDataById, [id]: { ...draft.pegDataById[id]!, currentPriceUnavailable } } }));
    const peg = buildPeg(c);
    expect(peg.status.observationState).toBe(currentPriceUnavailable ? "bounded-unknown" : "known");
    expect(peg.currentDeviationBps).toBe(currentPriceUnavailable ? null : 0);
    if (currentPriceUnavailable) expect(gapCodes(c)).toContainEqual(expect.objectContaining({ causeProof: expect.objectContaining({ cause: "A", producerState: "producer-failed", rejectionCode: "peg-current-price-unavailable" }) }));
    else expect(c.gaps.size).toBe(0);
  });

  it("does not replace an absent peg observation with neutral peg values", () => {
    const c = ctxFor({ omitPegRow: true });
    expect(buildPeg(c)).toMatchObject({ status: { observationState: "missing" }, pegScore: null, currentDeviationBps: null, activeDepeg: null, activeDepegBps: null });
    expect(gapCodes(c)).toContainEqual(expect.objectContaining({ reasonCode: "missing-peg-input" }));
  });

  it.each([[undefined, "known"], [null, "missing"], [-78_622, "stale"]] as const)("uses the summary clock only when the quote clock is absent (%s)", (quoteOffset, state) => {
    const fixed = makeV9FixedInput({ clockSec: 1_800_000_000, currentDeviationBps: -123, pegScore: 88 });
    const c = factBuilderContext(fixed);
    const row = c.fixedInput.pegDataById[c.asset.assetId]!;
    row.priceSource = "coingecko";
    if (quoteOffset === undefined) delete row.priceObservedAt;
    else row.priceObservedAt = quoteOffset === null ? null : fixed.clockSec + quoteOffset;
    c.extension.sources.peg.observedAtSec = fixed.clockSec - 300;
    const res = buildPeg(c);
    expect(res.status.observationState).toBe(state);
    expect(res.currentDeviationBps).toBe(quoteOffset === null ? null : 123);
    if (state === "known") expect(c.evidence.get(res.status.evidenceRefIds[0]!)?.observedAtSec).toBe(fixed.clockSec - 300);
    else expect(gapCodes(c)).toContainEqual(expect.objectContaining({ reasonCode: "missing-peg-input" }));
  });

  it.each([[undefined, 97], [null, 88], [-1, 97], [0, 88], [1, 88]] as const)("uses the captured endpoint or the legacy event start at the quiet-history cutoff (%s)", (offset, expected) => {
    const c = ctxFor({ pegScore: 88 });
    const cutoff = c.fixedInput.clockSec - 94_672_800;
    c.fixedInput.pegDataById[c.asset.assetId]!.lastEventAt = cutoff - 239 * 86_400;
    if (offset !== undefined) c.fixedInput.pegEvidenceById = { [c.asset.assetId]: { lastAffectedAtSec: offset === null ? null : cutoff + offset } };
    expect(buildPeg(c).pegScore).toBe(expected);
  });

  it.each(["history-only", "empty", "held"] as const)("handles a scheduled summary with a %s evidence map", (gen) => {
    const c = ctxFor({ clockSec: 1_800_000_000, currentDeviationBps: -300, pegScore: 91 });
    const id = c.asset.assetId;
    const row = c.fixedInput.pegDataById[id]!;
    row.pegCurrency = "EUR";
    row.lastEventAt = c.fixedInput.clockSec - 1;
    const history = { lastAffectedAtSec: c.fixedInput.clockSec - 1 };
    c.fixedInput.pegEvidenceById = gen === "empty" ? {} : {
      [id]: gen === "history-only" ? history : { ...history, referenceAdmission: {
        status: "held-closed-session", reason: "reference-market-closed", kind: "fx", source: "openExchangeRates", cadence: "intraday",
        referenceObservedAtSec: c.fixedInput.clockSec - 3600, quoteObservedAtSec: row.priceObservedAt!, decisionAtSec: c.fixedInput.clockSec, budgetSec: 21_600, sessionOpenedAtSec: null, generation: "fixture-fx", policyVersion: 1,
      } },
    };
    expect(getPegReferenceEvidence(c.fixedInput, id)).toEqual(gen === "history-only" ? undefined : gen === "empty" ? {} : c.fixedInput.pegEvidenceById[id]);
    expect(buildPeg(c)).toMatchObject({ status: { observationState: gen === "history-only" ? "known" : "bounded-unknown" }, currentDeviationBps: gen === "history-only" ? 300 : null, pegScore: 91 });
  });

  it.each([[21, "known", 100], [22, "bounded-unknown", null]] as const)("revalidates a fresh EUR admission across the Friday close (capture hour %s)", (hour, state, deviation) => {
    const obs = Date.UTC(2026, 10, 13, 21, 59) / 1000;
    const clockSec = Date.UTC(2026, 10, 13, hour, hour === 21 ? 59 : 1) / 1000;
    const c = ctxFor({ clockSec, currentDeviationBps: -500, pegObservedAtSec: obs });
    const id = c.asset.assetId;
    Object.assign(c.fixedInput.pegDataById[id]!, { pegCurrency: "EUR", pegReference: { source: "fx", valueUsd: 1.2, asOf: obs, contributorCount: 1 } });
    c.fixedInput.pegEvidenceById = { [id]: { admittedDeviationBps: 100, referenceAdmission: {
      status: "admitted", reason: "live-reference", kind: "fx", source: "openExchangeRates", cadence: "intraday",
      referenceObservedAtSec: obs - 60, quoteObservedAtSec: obs, decisionAtSec: obs, budgetSec: 21_600, sessionOpenedAtSec: null, generation: "friday-fx", policyVersion: 1,
    } } };
    expect(buildPeg(c)).toMatchObject({ status: { observationState: state }, currentDeviationBps: deviation });
  });

  it("withholds the quiet floor when a newer blind incident follows the older proven endpoint", () => {
    const clockSec = 1_795_000_000;
    const c = ctxFor({ clockSec, pegScore: 54, lastEventAt: 1_791_009_048 });
    c.fixedInput.pegEvidenceById = { [c.asset.assetId]: { lastAffectedAtSec: clockSec - 1_200 * 86_400, lastUncertainAffectedAtSec: 1_791_295_299 } };
    expect(buildPeg(c).pegScore).toBe(54);
  });

  it.each([
    ["chainlink-nav", 4 * 86_400, "known", 4 * 86_400], ["chainlink-nav+coingecko", 14_743, "known", 4 * 86_400],
    ["chainlink-nav+coingecko", 4 * 86_400 + 1, "stale", 4 * 86_400], ["superstate-liquidity", 4 * 86_400, "known", 4 * 86_400],
    ["jpmorgan-nav", 5 * 86_400, "known", 5 * 86_400], ["chainlink-nav+coingecko-low-volume", 1_801, "stale", 1_800],
    ["coingecko-low-volume", 1_801, "stale", 1_800], ["chainlink-nav+unregistered-feed", 1_801, "stale", 1_800],
  ] as const)("applies issuer NAV-oracle peg freshness budget for %s at age %is", (src, ageSec, state, maxAgeSec) => {
    const c = ctxFor({ clockSec: 1_800_000_000, currentDeviationBps: 0, pegObservedAtSec: 1_800_000_000 - ageSec, pegScore: 100 });
    c.extension.sources.peg.maxAgeSec = 1_800;
    c.fixedInput.pegDataById[c.asset.assetId]!.priceSource = src;
    const res = buildPeg(c);
    expect(res.status.observationState).toBe(state);
    expect(c.evidence.get(res.status.evidenceRefIds[0]!)?.freshness).toMatchObject({ maxAgeSec, ageSec });
  });

  it("withholds measured peg values when their reference is unresolved", () => {
    const fixed = makeV9FixedInput({ currentDeviationBps: -200, lastEventAt: makeV9FixedInput().clockSec - 1 });
    const ext = makeV9Extension({ registryFingerprint: fixed.registryFingerprint });
    ext.assets[0]!.pegReference = { referenceKind: "other", referenceKey: "unresolved:peg-reference:missing-parent", failureDomains: [] };
    const c = factBuilderContext(fixed, ext);
    expect(buildPeg(c)).toMatchObject({ status: { observationState: "bounded-unknown" }, pegScore: null, currentDeviationBps: null });
    expect(gapCodes(c)).toContainEqual(expect.objectContaining({ reasonCode: "missing-applicable-peg" }));
  });
});

describe("direct supply fact builder", () => {
  it.each<{ buckets: Record<string, number>; expectedUsd: number | null; state: "missing" | "known" }>([
    { buckets: {}, expectedUsd: null, state: "missing" },
    { buckets: { peggedUSD: 0 }, expectedUsd: 0, state: "known" },
    { buckets: { peggedUSD: 80, peggedEUR: 20 }, expectedUsd: 100, state: "known" },
  ])("distinguishes aggregate absence, measured zero and USD bucket sums: $buckets", ({ buckets, expectedUsd, state }) => {
    const c = ctxFor({ chainSupplyByChain: {}, aggregateCirculating: buckets });
    const res = buildSupply(c);
    expect(res).toMatchObject({ circulatingUsd: expectedUsd, circulatingUnits: null, referencePriceUsd: null, chainDistribution: null, status: { observationState: state }, selectedBridgeRoutes: [], selectedRouteSupplyShare: null });
    if (expectedUsd === null) expect(gapCodes(c)).toContainEqual(expect.objectContaining({ reasonCode: "missing-pillar-evidence" }));
    else {
      expect(res.sourceKind).toBe("aggregate-circulating");
      expect(c.evidence.get(res.status.evidenceRefIds[0]!)).toMatchObject({ sourceId: "report-cards-aggregate-circulating", disposition: "observed" });
    }
  });

  it.each([{ excessAgeSec: 0, state: "known" }, { excessAgeSec: 1, state: "stale" }])("uses the original aggregate observation clock at the carry-forward ceiling plus $excessAgeSec", ({ excessAgeSec, state }) => {
    const clockSec = SUPPLEMENTAL_RESTORE_MAX_AGE_SEC + makeV9FixedInput().clockSec;
    const observedAtSec = clockSec - SUPPLEMENTAL_RESTORE_MAX_AGE_SEC - excessAgeSec;
    const c = ctxFor({ clockSec, chainSupplyByChain: {}, aggregateCirculating: { peggedUSD: 123 }, supplyObservedAtSec: observedAtSec });
    const res = buildSupply(c);
    expect(res).toMatchObject({ circulatingUsd: 123, status: { observationState: state } });
    expect(c.evidence.get(res.status.evidenceRefIds[0]!)).toMatchObject({ observedAtSec, freshness: { maxAgeSec: SUPPLEMENTAL_RESTORE_MAX_AGE_SEC } });
  });

  it("rejects a bridge partition that does not conserve the published aggregate", () => {
    const fixed = makeV9FixedInput({ chainSupplyByChain: {}, aggregateCirculating: { peggedUSD: 100 } });
    const ext = makeV9Extension({ registryFingerprint: fixed.registryFingerprint });
    ext.assets[0]!.supplyReview = {
      selectedBridgeRoutes: [{ deploymentRouteKey: "ethereum:fixture", supplyUsd: 99, supplyShare: 1, reviewState: "selected-reviewed", reviewedRouteKind: "controlled" }],
      selectedRouteSupplyShare: 1, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0, failureDomains: [],
    };
    expect(() => buildSupply(factBuilderContext(fixed, ext))).toThrow(/Aggregate bridge supply rows do not conserve/);
  });
});
