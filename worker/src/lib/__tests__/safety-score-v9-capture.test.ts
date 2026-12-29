import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVE_STABLECOINS, ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { sha256Hex } from "@shared/lib/sha256";
import { mockD1, sqlMarker } from "@shared/test-utils/mock-d1";
import {
  SAFETY_SCORE_V9_CACHE_KEYS,
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY,
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY,
} from "@shared/types/safety-score-cache-keys";
import { summarizeRedemptionGenerationSkew } from "../safety-score-v9/capture";
import { captureSafetyScoreV9PegProvenanceById } from "../safety-score-v9/peg-provenance";
import { assessReserveFetchFreshness } from "../live-reserves/store-snapshot-state";
import { makeRedemptionWriteRecord } from "./redemption-backstops-store.test-support";
import type * as SnapshotModule from "../report-cards-snapshot";
import { buildNativeSafetyScoreV9Capture } from "./safety-score-v9-capture.test-support";
import {
  CHILD, G5_ANCHOR_ID, G5_R1_QUARANTINED_DEX_ID, G5_R2_ERRATUM_ID, G5_R3_DUST_SUSPENDED_ID,
  G5_R4_FOREIGN_PROVIDER_ID, makeV9CaptureFixtureSources, OBSERVED_REFERENCE, observedParent, pegRow,
  runInheritance, V9_CAPTURE_TEST_RUN, wrapperMeta, type TestMeta,
} from "./fixtures/safety-score-v9-g5-fixtures";
import type { runG5PipelineHarness } from "./safety-score-v9-publication-input.test-support";
import { decodeSafetyScoreCaptureArchiveObject, safetyScoreCaptureArchiveKey } from "../safety-score-v9/capture-archive-contract";
import { buildSafetyScoreV9BaselineExtensionFromNormalizedInput } from "../safety-score-v9/extension";
import { parseNativeV9InputCacheArtifact } from "../safety-score-v9/native-input";
import { parseSafetyScoreV9Publication } from "../safety-score-v9/publication-codec";
import { parseSafetyScoreV9PublicationReplayCapture } from "../safety-score-v9/publication-replay-capture";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { PEG_SCORE_LOOKBACK_SEC, computePegScore, computePremiumWeightedPegScore } from "@shared/lib/peg-score";
import type { DepegEvent, PegSummaryCoin } from "@shared/types/peg";
import { evaluateV9FactSet } from "@shared/lib/safety-score-v9/evaluate-set";
import { makeDepegRow } from "../../test-helpers/__shared/fixtures";
import { makeV9Extension, makeV9FixedInput } from "../../test-helpers/v9-fixed-input";
import { compileSafetyScoreV9FactSet } from "./safety-score-v9-fact-set.test-support";

const mocks = vi.hoisted(() => ({ inputs: vi.fn(), peg: vi.fn(), dexGeneration: vi.fn() }));
vi.mock("../report-cards-snapshot-inputs", () => ({ loadReportCardsSnapshotInputs: mocks.inputs }));
vi.mock("../peg-analytics", () => ({ derivePegAnalyticsSnapshot: mocks.peg }));
vi.mock("../peg-analytics-cache", () => ({ publishPegAnalyticsCache: vi.fn(async () => true) }));
vi.mock("../report-card-evidence-journal-store", () => ({ loadReportCardEvidenceJournalByIdV1: vi.fn(async () => ({})) }));
vi.mock("../collateral-drift", () => ({ summarizeCollateralDriftFromLiveReserveMap: () => ({ fallbackCoins: [] }) }));
vi.mock("../report-cards-snapshot", async (original) => ({...(await original<typeof SnapshotModule>()), loadExactDexPublicationGeneration: mocks.dexGeneration }));
const RUN = V9_CAPTURE_TEST_RUN;
const captureNow = (db = mockD1()) => buildNativeSafetyScoreV9Capture(db);
const fxCacheDb = (rates: string, meta: string, updated_at = RUN) => mockD1([{ match: "SELECT key, value, updated_at FROM cache WHERE key IN",
  rows: [{ key: "fx-rates", value: rates, updated_at }, { key: "fx-rates-meta", value: meta, updated_at }] }]);

/** Installs the capture sources and returns the live inputs, so a case can corrupt them in place. */
function fixture(scoringClock: number, fetchedAt = RUN - 48 * 3600 + 60, metadataValid = true, runAt = RUN): ReturnType<typeof mocks.inputs> {
  const sources = makeV9CaptureFixtureSources(scoringClock, fetchedAt, metadataValid, runAt);
  mocks.inputs.mockResolvedValue(sources.inputs);
  mocks.peg.mockResolvedValue(sources.peg);
  return sources.inputs;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dexGeneration.mockResolvedValue({ generationId: "dex-liquidity-1790000000", updatedAt: 1790000000 });
});
it.each([
  ["verified at the capture clock", '{"peggedGOLD":4000}', '{"peggedGOLD":4000}', 0, true],
  ["verified one second after capture", '{"peggedGOLD":4000}', '{"peggedGOLD":4000}', 1, false],
  ["digest mismatch", '{"peggedGOLD":4000}', "{}", 0, false],
  ["empty rates with matching digest", "{}", "{}", 0, false],
] as const)("checks independent bullion against the FX generation (%s)", async (_label, rates, digestInput, offset, admitted) => {
  fixture(RUN);
  const gold = { observation: { pegKey: "peggedGOLD", source: "gold-api.com", cadence: "intraday",
    usdPerUnit: 4_000, observedAtSec: RUN - 60 }, generation: "bullion:fixture", preCloseUsdPerUnit: 3_990 };
  const meta = JSON.stringify({ ratesSha256: sha256Hex(digestInput), directMetalReferences: { peggedGOLD: gold } });
  const { input } = await captureNow(fxCacheDb(rates, meta, RUN + offset));
  expect(input.directMetalReferences).toEqual(admitted ? { peggedGOLD: gold } : {});
});

it("keeps a missing bullion field distinct from a published empty map and an unreadable source", async () => {
  fixture(RUN);
  const rates = '{"peggedGOLD":4000}';
  for (const directMetalReferences of [undefined, {}]) {
    const { input } = await captureNow(fxCacheDb(rates, JSON.stringify({ ratesSha256: sha256Hex(rates), directMetalReferences })));
    expect(input.directMetalReferences).toEqual(directMetalReferences);
  }
  // Undecodable metadata is unreadable evidence, not a legacy producer that omits the field.
  for (const meta of ["{", "[]"]) expect((await captureNow(fxCacheDb(rates, meta))).input.directMetalReferences).toEqual({});
  const db = mockD1([{ match: "SELECT key, value, updated_at FROM cache WHERE key IN", rows: [], throwError: "read failed" }]);
  expect((await captureNow(db)).input.directMetalReferences).toEqual({});
});

it.each([false, true])("preserves the EUR summary only on legacy FX generations (admission enabled: %s)", async (enabled) => {
  const sources = fixture(RUN);
  if (enabled) sources.stablecoinsCached.payload.fxReferenceObservations = {};
  const id = "eurc-circle";
  const eventClock = RUN - 60;
  const row = pegRow({ id, pegCurrency: "EUR", pegType: "peggedEUR", pegScore: null, currentDeviationBps: -15,
    currentPriceUnavailable: false, priceSource: "coingecko", priceObservedAtMode: "upstream",
    pegReference: { valueUsd: 1.1, source: "fx", contributorCount: 0, asOf: RUN } });
  mocks.peg.mockResolvedValue({ nowSec: RUN, pegDataById: new Map([[id, row]]), eventsByCoin: new Map(),
    admittedPegById: new Map(), lastAffectedAtById: new Map([[id, eventClock]]) });
  const { input } = await captureNow();
  expect(input.pegDataById[id]?.currentDeviationBps).toBe(enabled ? null : row.currentDeviationBps);
  expect(input.pegDataById[id]?.pegReference).toEqual(enabled ? null : row.pegReference);
  expect(input.pegEvidenceById?.[id]).toEqual({ lastAffectedAtSec: eventClock, ...(enabled ? { admittedDeviationBps: null } : {}) });
});

type CaptureInputs = ReturnType<typeof makeV9CaptureFixtureSources>["inputs"];
it.each<[string, (inputs: CaptureInputs) => void, string]>([
  ["a DEX clock past the scoring clock", (inputs) => { inputs.inputFreshness.dexLiquidity.updatedAt = RUN + 1; }, `DEX liquidity producer timestamp ${RUN + 1} is later than scoring clock ${RUN}`],
  ["DEX freshness from another generation", (inputs) => { inputs.inputFreshness.dexLiquidity.updatedAt = RUN - 1; }, `DEX freshness ${RUN - 1} does not match active generation ${RUN}`],
  ["an active asset without a DEX row", (inputs) => { delete inputs.dexLiquiditySnapshot.map["usdc-circle"]; }, "no in-memory DEX row for usdc-circle"],
  ["a DEX row without its methodology", (inputs) => { inputs.dexLiquiditySnapshot.map["usdc-circle"]!.methodologyVersion = " "; }, "no persisted DEX methodology for usdc-circle"],
])("refuses to capture %s", async (_label, corrupt, message) => {
  corrupt(fixture(RUN));
  await expect(captureNow()).rejects.toThrow(message);
});

it("withholds only malformed chain-split provenance and names the asset", async () => {
  const asset = (id: string, observedAt: number) => ({ id, supplySource: "coingecko-fallback", circulating: { peggedUSD: 5 }, chainCirculating: { Ethereum: { current: 5 } },
    chainPartition: { basis: "onchain-share", observedAt, onchainUsd: 5, ratio: 1, admission: "entered" } });
  fixture(RUN).stablecoinsCached.payload.peggedAssets = [asset("usdc-circle", RUN + 1), asset("usdt-tether", RUN)];
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { input } = await captureNow();
  const logged = warn.mock.calls.map(([line]) => JSON.parse(line));
  warn.mockRestore();
  expect(Object.keys(input.chainSplitProvenanceById!)).toEqual(["usdt-tether"]);
  expect(input.chainCirculatingById["usdc-circle"]).toEqual({ Ethereum: { current: 5 } });
  expect(logged).toContainEqual(expect.objectContaining({ event: "v9-capture-chain-split-provenance-rejected", metadata: { assetIds: ["usdc-circle"] } }));
});

describe("V9 consumed reserve scoring-clock admission", () => {
  // 10.26: evidence fresh at the run's assessment is carried until the run's
  // own output budget (8h, covered below), so 61s past its fetch budget stays current.
  it("rechecks Mento capacity at the Safety clock after a market reopening", async () => {
    const id = "chfm-mento";
    const reopened = Date.parse("2026-11-15T23:00:00Z") / 1000;
    const observed = reopened - 60;
    const loaded = fixture(reopened, observed, true, observed);
    mocks.dexGeneration.mockResolvedValueOnce({ generationId: `dex-liquidity-${observed}`, updatedAt: observed });
    // The producer assessed these reserves in the last minute of the closure.
    const entry = { ...makeRedemptionWriteRecord(), stablecoinId: id, updatedAt: observed,
      routeStatus: "open", routeStatusSource: "onchain", freshnessKind: "same-run-onchain",
      sourceTimestamp: observed, settlementDelaySec: 60, capacityKind: "documented-bound",
      resolutionState: "resolved", immediateCapacityUsd: null, immediateCapacityRatio: null };
    loaded.redemptionBackstopMap[id] = entry;
    const { input } = await captureNow();
    expect(input.redemptionBackstopMap[id]).toMatchObject({ score: null, routeStatus: "unknown", resolutionState: "missing-capacity", updatedAt: observed });
    expect(input.redemptionBackstopMap["iusd-infinifi"]).toBeDefined();
  });
  it.each([[59, "current"], [60, "current"], [61, "current"]] as const)("reassesses 47h59m evidence %s seconds later as %s", async (delta, state) => {
    const id = "iusd-infinifi";
    fixture(RUN + delta).liveReserveProvenanceMap.set(id, { source: "fixture", fetchedAt: RUN, attemptId: "later" });
    const { input } = await captureNow();
    expect(input.v9PublicationInputHealth.redemption).toMatchObject({ state, generationId: "redemption:actual", updatedAtSec: RUN });
    expect(input.inputFreshness.redemptionBackstops.ageSeconds).toBe(delta);
    expect(input.liveReserveProvenanceMap[id].attemptId).toBe("later");
    expect(summarizeRedemptionGenerationSkew(input)).toMatchObject({
      skewSec: delta, redemptionGenerationId: "redemption:actual", affectedAssetCount: 1, differingReserveAttempts: 1,
    });
    expect(Object.keys(input.redemptionBackstopMap).length).toBe(state === "current" ? 1 : 0);
  });
  it("uses unavailable for incompatible bindings while retaining actual run diagnostics", async () => {
    fixture(RUN + 1, RUN - 60, false);
    const { input } = await captureNow();
    expect(input.v9PublicationInputHealth.redemption).toMatchObject({ state: "unavailable", generationId: "redemption:actual", updatedAtSec: RUN });
  });
  it("holds mode-less v1 input unavailable, then admits a newly sealed v2 run", async () => {
    const loaded = fixture(RUN + 1, RUN - 60);
    loaded.redemptionSnapshotProvenance.runMetadata.reserveViewSchemaVersion = 1;
    delete loaded.redemptionSnapshotProvenance.runMetadata.consumedReserveInputs["iusd-infinifi"].freshness.freshnessMode;
    const old = await captureNow();
    expect(old.input.v9PublicationInputHealth.redemption.state).toBe("unavailable");
    expect(old.input.redemptionBackstopMap).toEqual({});
    fixture(RUN + 1, RUN - 60);
    const current = await captureNow();
    expect(current.input.v9PublicationInputHealth.redemption.state).toBe("current");
    expect(current.input.redemptionBackstopMap["iusd-infinifi"]).toBeDefined();
  });
  it.each([[8 * 3600, "current"], [8 * 3600 + 1, "stale"]] as const)("preserves output expiry at %s seconds", async (delta, state) => {
    fixture(RUN + delta, RUN - 60);
    const { input } = await captureNow();
    expect(input.v9PublicationInputHealth.redemption.state).toBe(state);
  });
  it("quarantines only the asset whose consumed reserve evidence lost admission", async () => {
    const loaded = fixture(RUN + 1, RUN - 60);
    const other = ACTIVE_STABLECOINS.find((coin) => coin.id !== "iusd-infinifi" && coin.liveReservesConfig && !coin.liveReservesConfig.suspended)!;
    const base = loaded.redemptionBackstopMap["iusd-infinifi"];
    const otherInput = { ...base.reserveInput, stablecoinId: other.id, configFingerprint: computeLiveReserveConfigFingerprint(other.liveReservesConfig!) };
    const census = loaded.redemptionSnapshotProvenance.runMetadata.consumedReserveInputs;
    census[other.id] = otherInput;
    loaded.redemptionBackstopMap[other.id] = { ...base, stablecoinId: other.id, reserveInput: otherInput };
    // The first asset's binding is internally consistent but its source freshness was never verified.
    const unverified = { ...base.reserveInput, freshness: { ...base.reserveInput.freshness, freshnessMode: "unverified" } };
    census["iusd-infinifi"] = unverified;
    loaded.redemptionBackstopMap["iusd-infinifi"] = { ...base, reserveInput: unverified };
    const { input } = await captureNow();
    expect(input.v9PublicationInputHealth.redemption.state).toBe("current");
    expect(Object.keys(input.redemptionBackstopMap)).toEqual([other.id]);
    expect(input.inputFreshness.redemptionBackstops.stale).toBe(false);
    expect(input.pipelineGapByAssetId?.["iusd-infinifi"]).toEqual([expect.objectContaining({
      verdict: expect.objectContaining({ scope: expect.objectContaining({ pillar: "exit", factorKey: "capacity" }),
        proof: expect.objectContaining({ rejectionCode: "redemption-reserve-input-freshness-unverified", sourceGenerationId: "redemption:actual" }) }),
    })]);
    expect(input.pipelineGapByAssetId?.[other.id]).toBeUndefined();
  });

  it("still holds the cohort when a quarantined DEX row carries another methodology", async () => {
    const loaded = fixture(RUN + 1, RUN - 60);
    loaded.dexLiquiditySnapshot = {
      latestUpdatedAt: RUN,
      map: Object.fromEntries(ACTIVE_STABLECOINS.filter((coin) => coin.id !== "usdc-circle").map((coin) => [coin.id, { methodologyVersion: "1.0" }])),
      quarantined: { "usdc-circle": { reason: "invalid-coverage-evidence", methodologyVersion: "2.0" } },
    };

    // A rejected row's own version still participates in the single-methodology
    // publication guard; a mixed publication is a producer-level defect.
    await expect(captureNow()).rejects.toThrow(/spans 2 DEX methodologies/);
  });

  it("retains separately sealed Reservoir redemption evidence without upgrading undated composition", async () => {
    const loaded = fixture(RUN + 1, RUN - 60);
    const assetId = "rusd-reservoir";
    const sourceTimestamp = RUN - 60;
    const reserveInput = {
      ...loaded.redemptionBackstopMap["iusd-infinifi"].reserveInput,
      stablecoinId: assetId,
      configFingerprint: computeLiveReserveConfigFingerprint(ACTIVE_META_BY_ID.get(assetId)!.liveReservesConfig!),
      freshness: assessReserveFetchFreshness({ fetchedAt: RUN - 59, attemptId: "success", metadata: { freshnessMode: "unverified" } }, RUN, 172800),
      redemptionCapacityEvidence: { sourceTimestamp, blockNumber: 26164363, outputAssetKeys: ["usdc-circle"] },
    };
    loaded.redemptionBackstopMap = { [assetId]: {
      ...loaded.redemptionBackstopMap["iusd-infinifi"], stablecoinId: assetId, reserveInput,
      sourceMode: "dynamic", freshnessKind: "same-run-onchain", capacityKind: "live-direct",
      sourceTimestamp, liveHolderEligibility: "any-holder",
    } };
    loaded.redemptionSnapshotProvenance.runMetadata.consumedReserveInputs = { [assetId]: reserveInput };
    const { input } = await captureNow();
    expect(input.redemptionStale).toBe(false);
    expect(input.redemptionBackstopMap[assetId]?.reserveInput?.freshness.freshnessMode).toBe("unverified");
    expect(input.pipelineGapByAssetId?.[assetId]).toBeUndefined();
    expect(input.liveReserveMap[assetId]).toBeUndefined();
  });
});

describe("V9 lender-book capture availability provenance", () => {
  it.each([false, true])("does not count availability markers as reserve observations (real reserve: %s)", async (hasReserve) => {
    const clockSec = RUN + 60;
    const observedAtSec = RUN - 3600;
    const loaded = fixture(clockSec);
    if (hasReserve) {
      loaded.liveReserveProvenanceMap.set("kpkusdcprime-kpk", { source: "erc4626-single-asset", fetchedAt: observedAtSec });
    }
    const { input } = await captureNow();
    const marker = input.liveReserveProvenanceMap["kpkusdcyield-kpk"];
    expect(marker).toMatchObject({ source: "morpho-lender-book:capture-availability", fetchedAt: 0, lenderBookObservation: { status: "unavailable", reason: "missing-observation", acquiredAtSec: clockSec } });
    if (hasReserve) {
      expect(input.liveReserveProvenanceMap["kpkusdcprime-kpk"]).toMatchObject({ source: "erc4626-single-asset", fetchedAt: observedAtSec, lenderBookObservation: { status: "unavailable", reason: "missing-observation" } });
    }
    // Exercise the real aggregate source compiler without unrelated asset facts.
    const extension = buildSafetyScoreV9BaselineExtensionFromNormalizedInput({ ...input, activeAssetIds: [] }, { registryFingerprint: input.registryFingerprint });
    expect(extension.sources.liveReserves.observedAtSec).toBe(hasReserve ? observedAtSec : 0);
    expect(loaded.liveReserveProvenanceMap.has("kpkusdcyield-kpk")).toBe(false);
  });
});

describe("Safety Score V9 capture — reviewed 1:1 wrapper peg observation inheritance", () => {
  const inherit = (child = pegRow(), parent = observedParent(), meta?: Record<string, TestMeta>) => runInheritance([child, parent], meta).get(CHILD)!;
  it("retains the legacy wrapper summary until an explicit clock or reference rejection withholds it", () => {
    const legacyParent = observedParent({ priceObservedAt: undefined, priceObservedAtMode: undefined });
    const child = inherit(undefined, legacyParent);
    expect(child).toMatchObject({ currentDeviationBps: -5, priceSource: "protocol-redeem", priceObservedAtMode: "upstream" });
    expect(child).not.toHaveProperty("priceObservedAt");
    expect(inherit(undefined, observedParent({ priceObservedAt: null })).currentDeviationBps).toBeNull();
    expect(inherit(pegRow({ priceObservedAt: null }), legacyParent).currentDeviationBps).toBeNull();
    expect(inherit(pegRow({ admittedDeviationBps: null })).currentDeviationBps).toBeNull();
  });
  it("publishes the parent's admitted observation for a nominal pure-wrapper row", () => {
    const child = inherit();
    expect(child).toMatchObject({ currentDeviationBps: -5, priceSource: "coingecko", priceObservedAt: 1_774_651_720, priceObservedAtMode: "upstream" });
    expect(child.pegReference).toEqual(OBSERVED_REFERENCE);
    expect(child).not.toHaveProperty("currentPriceUnavailable");
    expect(child).not.toHaveProperty("nominalPriceReference");
    // The fact-set admission gate (`isObservedPrice`) now admits the row, so a
    // current peg fact exists instead of the cause-A nominal rejection.
    expect(isObservedPrice(child)).toBe(true);
    // The wrapper's own adverse history is retained, never overwritten.
    expect(child.eventCount).toBe(2);
    expect(child.worstDeviationBps).toBe(-189);
  });

  it("leaves the row nominal when the tracked parent has no admitted observation", () => {
    const nominalParent = observedParent({ currentDeviationBps: null, currentPriceUnavailable: true, pegReference: null, priceSource: "protocol-par", priceObservedAtMode: "nominal_reference" });
    const child = inherit(undefined, nominalParent); expect(child.currentDeviationBps).toBeNull();
    expect(child).toMatchObject({ currentPriceUnavailable: true, priceSource: "protocol-par" });
    expect(isObservedPrice(child)).toBe(false);
  });

  it("does not inherit across an unobserved intermediate wrapper (one hop only)", () => {
    const bridgeNominal = observedParent({ id: "wm-m0", currentDeviationBps: null, currentPriceUnavailable: true, pegReference: null });
    const result = runInheritance([pegRow(), bridgeNominal, observedParent({ id: "grandparent" })], { [CHILD]: wrapperMeta({ variantOf: "wm-m0", pegReferenceId: "wm-m0" }) });
    expect(result.get(CHILD)!.currentDeviationBps).toBeNull();
    expect(result.get(CHILD)!.currentPriceUnavailable).toBe(true);
  });

  it.each([
    ["an asset without a reviewed wrapper relationship", { [CHILD]: wrapperMeta({ variantOf: undefined, pegReferenceId: undefined }) }],
    ["a non-pure wrapper", { [CHILD]: wrapperMeta({ variantKind: "savings-passthrough" }) }],
    ["a self-referencing parent", { [CHILD]: wrapperMeta({ variantOf: CHILD, pegReferenceId: CHILD }) }],
    ["a mismatched variantOf", { [CHILD]: wrapperMeta({ variantOf: "other-parent" }) }],
  ])("leaves a nominal row untouched for %s", (_label, meta) => {
    const child = inherit(undefined, undefined, meta as Record<string, TestMeta>);
    expect(child.currentDeviationBps).toBeNull();
    expect(child.currentPriceUnavailable).toBe(true);
    expect(child.priceSource).toBe("protocol-par");
  });

  it("requires the same non-blank peg type and currency", () => {
    const child = inherit(pegRow({ pegType: "peggedPHP", pegCurrency: "PHP" }));
    expect(child.currentDeviationBps).toBeNull();
    expect(child.currentPriceUnavailable).toBe(true);
  });

  it("keeps an already observed child row as published", () => {
    const observedChild = pegRow({
      currentDeviationBps: -12,
      currentPriceUnavailable: undefined,
      priceSource: "coingecko",
      priceObservedAtMode: "upstream",
      nominalPriceReference: undefined,
    });
    const child = inherit(observedChild);
    expect(child).toEqual(observedChild);
  });

  it("does not rewrite pure-NAV rows", () => {
    const child = inherit(undefined, undefined, {
      [CHILD]: wrapperMeta({ flags: { backing: "rwa-backed", pegCurrency: "USD", governance: "centralized", yieldBearing: false, rwa: true, navToken: true } }),
    });
    expect(child.currentPriceUnavailable).toBe(true);
  });
});

// Stubbed upstream capture loaders (snapshot-inputs, peg-analytics, journals, DEX gen)
// plus one injected foreign provider review; real downstream capture -> peg-provenance
// seed -> full-cohort normalizeNativeV9Input -> subset compile -> schema -> R2 archive decode.
describe("G5 Safety Score V9 runtime guard (#2305)", () => {
  let g5: Awaited<ReturnType<typeof runG5PipelineHarness>>;

  beforeAll(async () => {
    // Scope the injected foreign provider review strictly to G5 so earlier tests read the real runtime asset.
    vi.resetModules();
    vi.doMock("@shared/data/safety-score-v9/incident-runtime-v1.generated.json", async (original) => {
      const mod = await original<{ default: { schemaVersion: 1; digest: string; brotli: string } }>();
      const { decodeIncidentRuntime, renderIncidentRuntime } = await import("../../../../scripts/lib/safety-score-v9-incident-runtime");
      const decoded = decodeIncidentRuntime(mod.default);
      return {
        default: JSON.parse(renderIncidentRuntime({
          ...decoded,
          negativeReviews: [...decoded.negativeReviews, {
            reviewId: "g5-foreign-unreadable-ccip", assetId: "zz-foreign-ccip",
            scope: { kind: "provider", providerKey: "chainlink-ccip", surface: "dvn-set", coveredRoutes: [{ assetId: "zz-foreign-ccip", routeId: "ethereum:0x0" }] },
            reviewedAt: "2026-10-01", windowStartSec: 1_700_000_000, windowEndSec: 1_790_000_000, sources: [["a".repeat(64), "https://example.com/foreign"]],
          }],
        })),
      };
    });
    const { runG5PipelineHarness: runG5 } = await import("./safety-score-v9-publication-input.test-support");
    g5 = await runG5({
      db: mockD1(),
      setSources: (sources, dexAt) => {
        mocks.dexGeneration.mockResolvedValueOnce({ generationId: `dex-liquidity-${dexAt}`, updatedAt: dexAt });
        mocks.inputs.mockResolvedValueOnce(sources.inputs);
        mocks.peg.mockResolvedValueOnce(sources.peg);
      },
    });
  });

  afterAll(() => {
    vi.doUnmock("@shared/data/safety-score-v9/incident-runtime-v1.generated.json");
    vi.resetModules();
  });

  it.each([
    ["R1: quarantined DEX row yields excluded unavailable exit while cohort stays complete and anchor scores", () => {
      // R8/ADR-35 + R1/R2: the quarantined DEX row keeps an evidence-free slot so
      // the cohort stays complete and exit reads unavailable evidence, not zero liquidity.
      const { dexAt, captureOut, fullNormalized, pipeline, parsedPub } = g5;
      expect(fullNormalized.activeAssetIds.length).toBe(ACTIVE_STABLECOINS.length);
      expect(fullNormalized.baseInputGenerationId).toBe(captureOut.input.baseInputGenerationId);
      expect(Object.keys(fullNormalized.dexLiqMap).sort()).toEqual(fullNormalized.activeAssetIds);
      expect(fullNormalized.dexLiqMap[G5_R1_QUARANTINED_DEX_ID]).toEqual({ updatedAt: dexAt });
      expect(fullNormalized.pipelineGapByAssetId?.[G5_R1_QUARANTINED_DEX_ID]?.[0]?.verdict.proof.rejectionCode).toMatch(/dex|coverage/i);
      const r1Ev = pipeline.evaluatedSet.assets.find((a) => a.assetId === G5_R1_QUARANTINED_DEX_ID)!;
      const r1Card = parsedPub.cards.find((c) => c.id === G5_R1_QUARANTINED_DEX_ID)!;
      expect(r1Ev.exit).toMatchObject({ score: null, aggregationDisposition: "excluded-a-b", primaryRouteKey: null });
      expect(r1Ev.exit.reasons.length).toBeGreaterThan(0);
      expect(r1Card.pillars.exit).toMatchObject({ score: null, aggregationDisposition: "excluded-a-b", evidenceLevel: "insufficient" });
      expect(r1Card.breakdowns?.exit).toMatchObject({ evaluatedScore: null, primaryRoute: null });
      expect(r1Card.partialEvidence?.excludedPillars).toContain("exit");
      expect(parsedPub.cards.find((c) => c.id === G5_ANCHOR_ID)!.pillars.exit.score).toBeGreaterThan(0);
    }],
    ["R2: clockless disputed erratum propagates through peg-provenance enrichment into compiled fact set and card", () => {
      const { fullNormalized, pipeline, parsedPub } = g5;
      expect(fullNormalized.pegProvenanceById[G5_R2_ERRATUM_ID]).toMatchObject({
        classes: { "audit-excluded": { eventCount: 1 } },
        legacyInclusive: { result: { scoredEventCount: 0, excludedEventCount: 1, pegScore: 100 } },
      });
      expect(pipeline.fixedInput.pegProvenanceById[G5_R2_ERRATUM_ID]?.classes["audit-excluded"].eventCount).toBe(1);
      expect(pipeline.compiledFacts.assets.find((a) => a.assetId === G5_R2_ERRATUM_ID)!.peg).toMatchObject({
        status: { observationState: "known" }, pegScore: 100, activeDepeg: false,
      });
      expect(parsedPub.cards.find((c) => c.id === G5_R2_ERRATUM_ID)!.pegMultiplier).toBe(1);
    }],
    ["R3: dust DEX beside a reviewed suspended channel scores exit 0, not unknown", () => {
      const r3Ev = g5.pipeline.evaluatedSet.assets.find((a) => a.assetId === G5_R3_DUST_SUSPENDED_ID)!;
      expect(r3Ev.exit.score).toBe(0);
      expect(r3Ev.exit.reasons).toContain("no-viable-exit-path");
      expect(r3Ev.exit.routes.some((r) => r.routeSuspension !== undefined)).toBe(true);
    }],
    ["R4: foreign unreadable provider review isolates lane without quarantining asset", () => {
      expect(g5.pipeline.quarantines.some((q) => q.assetId === G5_R4_FOREIGN_PROVIDER_ID)).toBe(false);
      expect(g5.pipeline.bridgeJoinDiagnostics.find((d) => d.assetId === G5_R4_FOREIGN_PROVIDER_ID)?.incidentClosureFailures).toContainEqual(
        expect.objectContaining({ providerKey: "chainlink-ccip", code: "provider-incident-disclosures-unreadable", foreignAssetIds: ["zz-foreign-ccip"] }),
      );
    }],
    ["R5: accepted capture archive object round-trips through decodeSafetyScoreCaptureArchiveObject and recovers cards and delta", async () => {
      const { archive, parsedPub } = g5;
      expect(archive.archiveResult.status).toBe("written");
      expect(archive.key).toBe(safetyScoreCaptureArchiveKey(parsedPub.publishedAtSec, parsedPub.publicationGenerationId));
      const decoded = decodeSafetyScoreCaptureArchiveObject(archive.index, archive.bytes);
      expect(decoded).toMatchObject({
        schemaVersion: 1, generationId: parsedPub.publicationGenerationId, publishedAt: parsedPub.publishedAtSec,
        methodologyVersion: parsedPub.policyVersion, policyDigest: parsedPub.policy.semanticDigest,
        evaluationBuildDigest: parsedPub.evaluationBuildDigest,
        base: { key: SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY },
        delta: { key: SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY },
        cards: { key: SAFETY_SCORE_V9_CACHE_KEYS.publication },
      });
      expect(await parseSafetyScoreV9Publication(decoded.cards.value)).toEqual(parsedPub);
      const recoveredBase = await parseNativeV9InputCacheArtifact(decoded.base.value);
      expect(recoveredBase.input.baseInputGenerationId).toBe(parsedPub.baseInputGenerationId);
      const replayedDelta = await parseSafetyScoreV9PublicationReplayCapture(decoded.delta.value, recoveredBase.input);
      expect(replayedDelta.publicationGenerationId).toBe(parsedPub.publicationGenerationId);
      expect(replayedDelta.fixedInput.pegProvenanceById[G5_R2_ERRATUM_ID]?.classes["audit-excluded"].eventCount).toBe(1);
      expect(() => decodeSafetyScoreCaptureArchiveObject({ ...archive.index, object_sha256: "0".repeat(64) }, archive.bytes)).toThrow(/capture-archive-sha256-mismatch/);
      expect(() => decodeSafetyScoreCaptureArchiveObject({ ...archive.index, r2_key: "captures/safety-score-v9-accepted/wrong.json" }, archive.bytes))
        .toThrow(/capture-archive-index-identity-mismatch/);
    }],
  ] as const)("%s", async (_label, run) => { await run(); });
});

const CLOCK_SEC = Date.UTC(2026, 10, 16, 2) / 1000;
const ASSET_ID = "usdt-tether";
const DAY = 86_400;
const PREMIUM_WEIGHT = V9_CANDIDATE_POLICY_V1.policy.semantic.formula.pegPremiumWeight;
const TRACKING_START_SEC = CLOCK_SEC - 1_400 * DAY;

function depegEvent(overrides: Partial<DepegEvent> & Pick<DepegEvent, "id" | "peakDeviationBps" | "startedAt" | "endedAt">): DepegEvent {
  return { stablecoinId: ASSET_ID, symbol: "USDT", pegType: "peggedUSD", direction: overrides.peakDeviationBps > 0 ? "above" : "below", startPrice: 1, peakPrice: 1, recoveryPrice: null, pegReference: 1, source: "live", ...overrides } as DepegEvent;
}

/** A synthetic event set: two audit-eligible opens, two audit-excluded opens, one closed event. */
function events(): DepegEvent[] {
  return [
    // Open premium (+1619) — the any-direction peak, but never a discount.
    depegEvent({ id: 1, peakDeviationBps: 1_619, startedAt: CLOCK_SEC - 3 * DAY, endedAt: null }),
    // Open discount (-1200) — the only audit-eligible below-peg open event.
    depegEvent({ id: 2, peakDeviationBps: -1_200, startedAt: CLOCK_SEC - 10 * DAY, endedAt: null }),
    // Audit-excluded opens must feed neither map, however large.
    depegEvent({ id: 3, peakDeviationBps: 3_000, startedAt: CLOCK_SEC - 20 * DAY, endedAt: null, provenance: { auditVerdict: "disputed", pegScoreEligible: false } }),
    depegEvent({ id: 4, peakDeviationBps: -5_000, startedAt: CLOCK_SEC - 30 * DAY, endedAt: null, provenance: { auditVerdict: "false_positive", pegScoreEligible: false } }),
    // Closed premium, so premium weighting changes the score.
    depegEvent({ id: 5, peakDeviationBps: 2_000, startedAt: CLOCK_SEC - 61 * DAY, endedAt: CLOCK_SEC - 30 * DAY }),
  ];
}

const UNPRICED = { currentDeviationBps: null, currentPriceUnavailable: true, pegReference: null };

function directionalPegRow(pegScore: number | null): PegSummaryCoin {
  return {
    id: ASSET_ID, symbol: "USDT", name: "Tether", pegType: "peggedUSD", pegCurrency: "USD", governance: "centralized",
    currentDeviationBps: -8,
    pegScore,
    pegPct: 99.9, severityScore: 99.9, spreadPenalty: 0, eventCount: 5, worstDeviationBps: -5_000, activeDepeg: true,
    lastEventAt: CLOCK_SEC - 3 * DAY,
    trackingSpanDays: 1_400,
    historyCoverage: { startedAt: TRACKING_START_SEC, source: "audited-replay", status: "verified" },
    methodologyVersion: "6.098",
  };
}

function loadCapture(pegDataById: Map<string, PegSummaryCoin>, eventsByCoin: Map<string, DepegEvent[]>, clockSec = CLOCK_SEC, cachedPrices: Record<string, unknown>[] = [], agedOut: Record<string, unknown>[] = [], trackingAnchorById?: Map<string, number>, lastAdmittedDeviations?: Record<string, { deviationBps: number; observedAtSec: number }>) {
  mocks.dexGeneration.mockResolvedValue({ generationId: `dex-liquidity-${clockSec}`, updatedAt: clockSec });
  mocks.inputs.mockResolvedValue({
    stablecoinsCached: { kind: "ok", updatedAt: clockSec, payload: { peggedAssets: [] } },
    dexLiquiditySnapshot: { latestUpdatedAt: clockSec, map: Object.fromEntries(ACTIVE_STABLECOINS.map((coin) => [coin.id, { methodologyVersion: "1.0" }])) },
    redemptionBackstopMap: {},
    redemptionSnapshotProvenance: { runId: undefined, latestUpdatedAt: undefined, methodologyVersion: undefined, runMetadata: {} },
    liveReserveMap: new Map(), liveReserveProvenanceMap: new Map(), liquidityStale: false, redemptionStale: true,
    inputFreshness: { dexLiquidity: { updatedAt: clockSec, ageSeconds: 0, stale: false }, redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true } },
    v9PublicationInputHealth: { dex: { state: "current" }, redemption: { state: "unavailable" }, liveReserves: { state: "unavailable", coverageRatio: null } },
  });
  mocks.peg.mockResolvedValue({ nowSec: clockSec, pegDataById, eventsByCoin, trackingAnchorById, lastAdmittedDeviations });
  return captureNow(mockD1([{ match: "FROM price_cache", rows: cachedPrices }, { match: sqlMarker("safety-score-v9:aged-out-depeg-events"), rows: agedOut }]));
}

/** A row whose public score is exactly what its event set computes at the captured anchor. */
function consistentPegData(captureEvents: DepegEvent[]) {
  const publicScore = computePegScore(captureEvents, TRACKING_START_SEC, CLOCK_SEC).pegScore;
  return { pegDataById: new Map([[ASSET_ID, directionalPegRow(publicScore)]]), eventsByCoin: new Map([[ASSET_ID, captureEvents]]), publicScore };
}

const scoredPegRow = (id: string, pegCurrency: string, score: ReturnType<typeof computePegScore>): PegSummaryCoin =>
  ({ ...directionalPegRow(score.pegScore), ...score, id, pegCurrency, pegType: `pegged${pegCurrency}` });

/** The active-depeg cap the evaluator applies to a captured asset. */
function activeDepegCap(input: Awaited<ReturnType<typeof loadCapture>>["input"], { id: assetId, pegScore, activeDepeg }: PegSummaryCoin, clockSec = CLOCK_SEC) {
  const fixed = makeV9FixedInput({ assetId, clockSec, pegScore, activeDepeg,
    activeDepegPeakBps: input.activeDepegPeakBpsById[assetId], safetyScoreV9DirectionalPeg: input.safetyScoreV9DirectionalPeg });
  const extension = makeV9Extension({ assetId, registryFingerprint: fixed.registryFingerprint, clockSec });
  return evaluateV9FactSet(compileSafetyScoreV9FactSet(fixed, extension), V9_CANDIDATE_POLICY_V1)
    .assets[0]!.trace.caps.find((item) => item.source === "active-depeg")?.limit;
}

describe("Safety Score V9 directional peg capture", () => {
  it.each([
    { assetId: "mai-qidao", pegCurrency: "USD", pegType: "peggedUSD", peak: -1917, cap: 49 },
    { assetId: "eurs-stasis", pegCurrency: "EUR", pegType: "peggedEUR", peak: -1200, cap: null },
  ] as const)("carries only an established discount from capture to the cap for $assetId", async ({ assetId, pegCurrency, pegType, peak, cap }) => {
    const openEvent = depegEvent({
      id: cap === null ? 91050 : 90748,
      stablecoinId: assetId, pegType, peakDeviationBps: peak, endedAt: null,
      startedAt: cap === null ? Date.UTC(2026, 10, 14, 12) / 1000 : 1_785_190_593,
      priceCoverage: cap === null ? null : { intervals: [], lastObservationKind: "blind", lastTrustedObservationAt: null, gapStartedAt: 1_791_040_635 },
    });
    const score = computePegScore([openEvent], TRACKING_START_SEC, CLOCK_SEC, pegCurrency);
    const row = scoredPegRow(assetId, pegCurrency, score);
    const { input } = await loadCapture(new Map([[assetId, row]]), new Map([[assetId, [openEvent]]]));
    expect(input.safetyScoreV9DirectionalPeg!.activeDiscountPeakBpsById[assetId] ?? null).toBe(cap === null ? null : -peak);
    expect(activeDepegCap(input, row) ?? null).toBe(cap);
  });

  it.each([true, false])("witnesses a same-second metals cap only with explicit admission (%s)", async (admitted) => {
    const clockSec = Date.UTC(2026, 10, 13, 22) / 1000;
    const assetId = "paxg-paxos";
    const point = depegEvent({ id: 1, stablecoinId: assetId, pegType: "peggedGOLD", startedAt: clockSec,
      endedAt: null, peakDeviationBps: -1500,
      ...(admitted ? { admittedCoverage: [{ fromSec: clockSec, toSec: clockSec + 1 }] }
        : { priceCoverage: { intervals: [[clockSec, clockSec]], lastTrustedObservationAt: clockSec, gapStartedAt: null } }),
    });
    const score = computePegScore([point], TRACKING_START_SEC, clockSec, "GOLD");
    const row = scoredPegRow(assetId, "GOLD", score);
    const { input } = await loadCapture(new Map([[assetId, row]]), new Map([[assetId, [point]]]), clockSec);
    const peak = admitted ? 1500 : undefined;
    expect(input.activeDepegPeakBpsById[assetId]).toBe(peak);
    expect(input.safetyScoreV9DirectionalPeg?.activeDiscountPeakBpsById[assetId]).toBe(peak);
    expect(activeDepegCap(input, row, clockSec)).toBe(admitted ? 49 : undefined);
  });

  it("splits the any-direction witness from the discount-only cap input", async () => {
    const captureEvents = events();
    const fixture = consistentPegData(captureEvents);
    const { input } = await loadCapture(fixture.pegDataById, fixture.eventsByCoin);

    // Audit-excluded opens (3000/5000 bps) are neither witnesses nor caps.
    expect(input.activeDepegPeakBpsById[ASSET_ID]).toBe(1_619);
    const directionalPeg = input.safetyScoreV9DirectionalPeg!;
    expect(directionalPeg.premiumWeight).toBe(PREMIUM_WEIGHT);
    // The open premium appears only in the any-direction map.
    expect(directionalPeg.activeDiscountPeakBpsById[ASSET_ID]).toBe(1_200);
    expect(directionalPeg.pegScoreById[ASSET_ID]).toBe(computePremiumWeightedPegScore(captureEvents, TRACKING_START_SEC, CLOCK_SEC, PREMIUM_WEIGHT));
    expect(directionalPeg.pegScoreById[ASSET_ID]).not.toBe(fixture.publicScore);
  });

  it("carries the last penalty of an open depeg that lost its trusted price", async () => {
    const sinceSec = CLOCK_SEC - 30 * DAY;
    const lost = depegEvent({ id: 1, peakDeviationBps: -900, startedAt: sinceSec - DAY, endedAt: null, priceCoverage: {
      intervals: [[sinceSec - DAY, sinceSec]], lastTrustedObservationAt: sinceSec, gapStartedAt: sinceSec, lastObservationKind: "blind",
    } });
    const fixture = consistentPegData([lost]);
    const { input } = await loadCapture(fixture.pegDataById, fixture.eventsByCoin);
    const unkept = input.safetyScoreV9DirectionalPeg!.pegScoreById[ASSET_ID]!;
    expect(unkept).toBe(fixture.publicScore);
    expect(input.pegEvidenceById![ASSET_ID]).toEqual({ activeDiscountEventId: 1, keptPenalty: { pegScore: unkept - 18, sinceSec } });
  });

  it.each([
    ["a EUR coin without a price", "EUR", UNPRICED],
    ["an ARS coin without a price", "ARS", UNPRICED],
    ["a quote older than 30 minutes", "USD", { priceObservedAt: CLOCK_SEC - 1_801 }],
    ["a cached quote", "USD", { priceSource: "cached" }],
    ["a clockless quote", "USD", { priceObservedAt: null, priceObservedAtMode: "unknown" }],
  ] as const)("never scores a blind open depeg above its last admitted quote with %s", async (_label, pegCurrency, lost) => {
    const observedAtSec = CLOCK_SEC - 2_400, deviationBps = -900;
    const open = depegEvent({ id: 1, pegType: `pegged${pegCurrency}`, peakDeviationBps: deviationBps, startedAt: CLOCK_SEC - 30 * DAY, endedAt: null });
    const score = (at: number, live?: number) => computePremiumWeightedPegScore([open], TRACKING_START_SEC, at, PREMIUM_WEIGHT, pegCurrency, live)!;
    const load = (pegScore: number | null, held: boolean, cached: Record<string, unknown>[] = []) => loadCapture(new Map([[ASSET_ID, { ...directionalPegRow(pegScore), pegCurrency, pegType: `pegged${pegCurrency}`,
      currentDeviationBps: deviationBps, priceSource: "coingecko", priceObservedAt: CLOCK_SEC - 60, priceObservedAtMode: "upstream", ...lost }]]),
    new Map([[ASSET_ID, [open]]]), CLOCK_SEC, cached, [], undefined, held ? { [ASSET_ID]: { deviationBps, observedAtSec } } : undefined);
    const lastAdmitted = score(observedAtSec, deviationBps);
    expect(score(CLOCK_SEC)).toBeGreaterThan(lastAdmitted);
    const { input, v9PegProvenanceSource } = await load(computePegScore([open], TRACKING_START_SEC, CLOCK_SEC, pegCurrency, deviationBps).pegScore, true);
    expect(input.pegEvidenceById?.[ASSET_ID]?.keptPenalty?.pegScore ?? input.safetyScoreV9DirectionalPeg!.pegScoreById[ASSET_ID]).toBeLessThanOrEqual(lastAdmitted);
    expect(v9PegProvenanceSource.heldDeviationBpsById).toEqual(new Map([[ASSET_ID, deviationBps]]));
    if (pegCurrency !== "USD") return;
    // Before the first publish of the held deviation, the dated price cache still dates a USD coin's last quote.
    const rollout = await load(computePegScore([open], TRACKING_START_SEC, CLOCK_SEC, pegCurrency).pegScore, false,
      [{ asset_id: ASSET_ID, price: 0.91, updated_at: observedAtSec, observed_at: observedAtSec, observed_at_mode: "upstream", source: "coingecko" }]);
    expect(rollout.input.pegEvidenceById?.[ASSET_ID]?.keptPenalty?.pegScore).toBeLessThanOrEqual(lastAdmitted);
  });

  it("dates the penalty of closed depegs at the last cached price of a coin without one", async () => {
    const recent = depegEvent({ id: 1, peakDeviationBps: -900, startedAt: CLOCK_SEC - 300 * DAY, endedAt: CLOCK_SEC - 270 * DAY });
    const fixture = consistentPegData([recent]);
    const observedAt = CLOCK_SEC - 200 * DAY;
    const kept = async (agedOut: DepegEvent[] = [], anchorSec?: number) => (await loadCapture(fixture.pegDataById, fixture.eventsByCoin, CLOCK_SEC,
      [{ asset_id: ASSET_ID, price: 1, updated_at: CLOCK_SEC, observed_at: observedAt }],
      agedOut.map((event) => makeDepegRow({ id: event.id, peak_deviation_bps: event.peakDeviationBps, started_at: event.startedAt, ended_at: event.endedAt })),
      anchorSec === undefined ? undefined : new Map([[ASSET_ID, anchorSec]]))).input.pegEvidenceById?.[ASSET_ID]?.keptPenalty;
    expect(await kept()).toBeUndefined();
    Object.assign(fixture.pegDataById.get(ASSET_ID)!, { currentDeviationBps: null, currentPriceUnavailable: true });
    expect(await kept()).toEqual({ sinceSec: observedAt, pegScore: computePremiumWeightedPegScore([recent], TRACKING_START_SEC, observedAt, PREMIUM_WEIGHT) });
    // Depegs and tracked days that have left today's four years still count as of the last price.
    const agedOut = [1_500, 1_700].map((days, index) => depegEvent({ id: 2 + index, peakDeviationBps: -5_000, startedAt: CLOCK_SEC - (days + 60) * DAY, endedAt: CLOCK_SEC - days * DAY }));
    const windowStartSec = observedAt - PEG_SCORE_LOOKBACK_SEC;
    expect((await kept(agedOut, windowStartSec - DAY))!.pegScore).toBe(computePremiumWeightedPegScore([recent, agedOut[0]!], windowStartSec, observedAt, PREMIUM_WEIGHT));
    expect((await kept(agedOut, windowStartSec - DAY))!.pegScore).toBeLessThan((await kept())!.pegScore);
  });

  it("classifies a discount by sign only, never by the direction label", async () => {
    const captureEvents = [
      // bean-beanstalk precedent: "above" with a negative peak is a discount.
      depegEvent({ id: 1, direction: "above", peakDeviationBps: -900, startedAt: CLOCK_SEC - 2 * DAY, endedAt: null }),
      // "below" with a positive peak is a premium and must not cap.
      depegEvent({ id: 2, direction: "below", peakDeviationBps: 1_300, startedAt: CLOCK_SEC - 3 * DAY, endedAt: null }),
    ];
    const fixture = consistentPegData(captureEvents);
    const { input } = await loadCapture(fixture.pegDataById, fixture.eventsByCoin);

    expect(input.activeDepegPeakBpsById[ASSET_ID]).toBe(1_300);
    expect(input.safetyScoreV9DirectionalPeg!.activeDiscountPeakBpsById[ASSET_ID]).toBe(900);
  });

  it("keys the discount map by every witness id, including assets outside the peg rows", async () => {
    // A configured-reference parent needs no scored peg row of its own, and a
    // premium-only asset still records the observed "no discount" as null.
    const open = (id: number, peakDeviationBps: number, stablecoinId = ASSET_ID) => depegEvent({ id, stablecoinId, peakDeviationBps, startedAt: CLOCK_SEC - 5 * DAY, endedAt: null });
    const fixture = consistentPegData([open(1, -1_200)]);
    const eventsByCoin = new Map(fixture.eventsByCoin).set("extra-parent", [open(6, -800, "extra-parent"), open(4, -300, "extra-parent"), open(2, -800, "extra-parent")]).set("extra-premium", [open(3, 900, "extra-premium")]);
    const { input } = await loadCapture(fixture.pegDataById, eventsByCoin);

    expect(input.activeDepegPeakBpsById).toEqual({ [ASSET_ID]: 1_200, "extra-parent": 800, "extra-premium": 900 });
    const discounts = input.safetyScoreV9DirectionalPeg!.activeDiscountPeakBpsById;
    expect(Object.keys(discounts).sort()).toEqual(Object.keys(input.activeDepegPeakBpsById).sort());
    expect(discounts).toEqual({ [ASSET_ID]: 1_200, "extra-parent": 800, "extra-premium": null });
    // The deepest open discount is named, and the oldest id settles a tie.
    expect(input.pegEvidenceById?.["extra-parent"]?.activeDiscountEventId).toBe(2);
    // The extra assets are not captured peg rows, so they carry no score entry.
    expect(Object.keys(input.safetyScoreV9DirectionalPeg!.pegScoreById)).toEqual([ASSET_ID]);
  });

  it("rescores an open wrapper depeg on the deviation it inherits from its parent", async () => {
    const wrapperId = "wm-m0", parentId = "m-m0", deviationBps = -900;
    const open = depegEvent({ id: 1, stablecoinId: wrapperId, peakDeviationBps: deviationBps, startedAt: CLOCK_SEC - 30 * DAY, endedAt: null });
    const own = computePegScore([open], TRACKING_START_SEC, CLOCK_SEC, "USD");
    const priced = computePegScore([open], TRACKING_START_SEC, CLOCK_SEC, "USD", deviationBps);
    expect(priced.pegScore).toBeLessThan(own.pegScore!);
    const { input } = await loadCapture(new Map([
      [wrapperId, { ...scoredPegRow(wrapperId, "USD", own), ...UNPRICED }],
      [parentId, { ...scoredPegRow(parentId, "USD", computePegScore([], TRACKING_START_SEC, CLOCK_SEC, "USD", deviationBps)), currentDeviationBps: deviationBps,
        pegReference: OBSERVED_REFERENCE, priceSource: "coingecko", priceObservedAt: CLOCK_SEC - 60, priceObservedAtMode: "upstream" }],
    ]), new Map([[wrapperId, [open]]]));
    expect(input.pegDataById[wrapperId]).toMatchObject({ currentDeviationBps: deviationBps, pegScore: priced.pegScore, activeDepeg: true });
  });

  it("fails closed when the captured row does not reproduce the public score", async () => {
    const captureEvents = events();
    const tampered = new Map([[ASSET_ID, directionalPegRow(42)]]);
    await expect(loadCapture(tampered, new Map([[ASSET_ID, captureEvents]]))).rejects.toThrow(/recomputes peg score .* the captured peg row reports 42/);
  });

  it("threads live context to V9 incident census and provenance for FX closed-session onset", async () => {
    const assetId = "eurs-stasis", closedOnset = Date.UTC(2026, 10, 14, 12) / 1000, clockSec = Date.UTC(2026, 10, 16, 14) / 1000;
    const open = depegEvent({ id: 91051, stablecoinId: assetId, pegType: "peggedEUR", startedAt: closedOnset, endedAt: null, peakDeviationBps: -1200, priceCoverage: null });
    const score = computePegScore([open], TRACKING_START_SEC, clockSec, "EUR", -1200);
    const row: PegSummaryCoin = {
      ...scoredPegRow(assetId, "EUR", score),
      currentDeviationBps: -1200, priceSource: "coingecko", priceObservedAt: clockSec - 60, priceObservedAtMode: "upstream",
    };
    const { input, v9PegProvenanceSource } = await loadCapture(new Map([[assetId, row]]), new Map([[assetId, [open]]]), clockSec);
    expect(input.activeDepegPeakBpsById[assetId]).toBe(1200);
    expect(input.safetyScoreV9DirectionalPeg?.activeDiscountPeakBpsById[assetId]).toBe(1200);
    const prov = captureSafetyScoreV9PegProvenanceById({ clockSec, pegDataById: input.pegDataById }, v9PegProvenanceSource);
    expect(prov[assetId]?.eventCount).toBe(1);
    expect(activeDepegCap(input, row, clockSec)).toBe(49);
  });
});
