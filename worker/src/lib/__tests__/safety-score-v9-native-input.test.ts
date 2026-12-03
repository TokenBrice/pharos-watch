import { describe, expect, it } from "vitest";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/constants";
import { computeRedemptionPayloadFingerprint } from "@shared/lib/report-cards-fixed-input-identity";
import { buildSafetyScoreV9InputIdentity } from "@shared/lib/safety-score-v9-input-identity";
import { computePegScore } from "@shared/lib/peg-score";
import type { LenderCollateralBacking } from "@shared/types/safety-score-v9-lender-book";
import { buildSafetyScoreV9PegProvenanceSummary, projectSafetyScoreV9PegScoreResult } from "../safety-score-v9/peg-provenance";
import { pegSummary } from "./safety-score-v9-peg-provenance.test-support";
import {
  buildNativeV9InputCacheEntry,
  computeNativeDexLiquidityPayloadFingerprint,
  deriveNativeV9BaseInputGenerationId,
  NATIVE_V9_INPUT_CACHE_KEY,
  NativeSafetyScoreV9InputSchema,
  NativeDexLiquidityRowSchema,
  normalizeNativeV9Input,
  parseNativeV9InputCacheArtifact,
  parseNativeV9InputCacheValue,
  parseSafetyScoreV9InputCacheValue,
  type NativeSafetyScoreV9Input,
  normalizeSafetyScoreV9CompilerInput,
  withNormalizedV9JournalProjections,
} from "../safety-score-v9/native-input";
import { parseReportCardsFixedInputCacheValue } from "../report-cards-fixed-input";
import {
  buildReportCardsFixedInputCacheEntry,
  createReportCardsFixedInput,
} from "../../test-helpers/report-cards-fixed-input";
import { createRuntimeGapVerdict } from "../safety-score-v9/fact-set-context";
import { createReportCardEvidenceJournalV1 } from "@shared/lib/report-card-evidence-journal";
import { captureReservePipelineGaps } from "../safety-score-v9/capture";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { makeV9TwoAssetFixedInput } from "../../test-helpers/v9-fixed-input";

function inputIdentity(input: Pick<NativeSafetyScoreV9Input, "methodologyVersion" | "baseInputGenerationId" | "sourceGeneration">) {
  return buildSafetyScoreV9InputIdentity({
    methodologyVersion: input.methodologyVersion, baseInputGenerationId: input.baseInputGenerationId,
    publicationGenerationId: input.sourceGeneration,
  });
}

const CLOCK_SEC = 1_783_891_200;
const DEX_UPDATED_AT = 1_783_891_100;
const SOURCE_GENERATION = `report-cards:${SAFETY_SCORE_METHODOLOGY_VERSION}:${CLOCK_SEC}`;
const LEGACY_IDS = ["usdc-circle", "usdt-tether"] as const;

function nativeDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const dexLiqMap = {
    "usdc-circle": { updatedAt: DEX_UPDATED_AT },
    "usdt-tether": { updatedAt: DEX_UPDATED_AT },
  };
  return {
    schemaVersion: 4,
    captureKind: "native-v9-inputs",
    capturedAt: new Date(CLOCK_SEC * 1_000).toISOString(),
    sourceGeneration: SOURCE_GENERATION,
    registryRevision: `sha256:${"c".repeat(64)}`,
    methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
    clockSec: CLOCK_SEC,
    updatedAt: CLOCK_SEC,
    liquidityStale: false,
    redemptionStale: true,
    inputFreshness: {
      dexLiquidity: { updatedAt: DEX_UPDATED_AT, ageSeconds: CLOCK_SEC - DEX_UPDATED_AT, stale: false },
      redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
    },
    v9PublicationInputHealth: {
      dex: { state: "current", generationId: `dex-liquidity-${DEX_UPDATED_AT}`, updatedAtSec: DEX_UPDATED_AT },
      redemption: { state: "not-applicable", generationId: null, updatedAtSec: null },
      liveReserves: { state: "available", coverageRatio: 1 },
    },
    pegDataById: {},
    activeDepegPeakBpsById: {},
    redemptionBackstopMap: {},
    liveReserveMap: {},
    liveReserveProvenanceMap: {},
    chainCirculatingById: {
      "usdc-circle": { ethereum: { current: 1_000 } },
    },
    aggregateCirculatingById: {},
    dexDeploymentSupplyCoverageById: {},
    liveToFallbackCoins: [],
    activeAssetIds: ["usdc-circle", "usdt-tether"],
    dexGenerationId: `dex-liquidity-${DEX_UPDATED_AT}`,
    redemptionGenerationId: "redemption-backstops-unavailable",
    dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(
      dexLiqMap,
      `dex-liquidity-${DEX_UPDATED_AT}`,
    ),
    redemptionPayloadFingerprint: computeRedemptionPayloadFingerprint({}, "redemption-backstops-unavailable"),
    registryFingerprint: "c".repeat(64),
    inputMethodologyVersions: {
      safetyScore: SAFETY_SCORE_METHODOLOGY_VERSION,
      dexLiquidity: ["1.0"],
      pegScore: [],
      redemptionBackstop: [],
    },
    dexLiqMap,
    ...overrides,
  };
}

function nativeInput(overrides: Record<string, unknown> = {}): NativeSafetyScoreV9Input {
  return normalizeNativeV9Input(nativeDraft(overrides));
}

function lenderCollateralBacking(): LenderCollateralBacking {
  return {
    schemaVersion: 1,
    status: "ok",
    reason: null,
    publicationGenerationId: "accepted-publication:previous",
    publishedAtSec: CLOCK_SEC - 60,
    policyDigest: "a".repeat(64),
    evaluationBuildDigest: "b".repeat(64),
    registryFingerprint: "c".repeat(64),
    maxAgeSec: 28_800,
    tokenToAssetId: {
      [`ethereum:0x${"2".repeat(40)}`]: "usdt-tether",
      [`ethereum:0x${"1".repeat(40)}`]: "usdc-circle",
    },
    byAssetId: {
      "usdt-tether": {
        assetId: "usdt-tether", backingScore: 80, cardSha256: "d".repeat(64),
        sourceCause: null, sourceGapIds: [],
      },
      "usdc-circle": {
        assetId: "usdc-circle", backingScore: 85, cardSha256: "e".repeat(64),
        sourceCause: "U", sourceGapIds: ["gap:a", "gap:z"],
      },
    },
  };
}

describe("native Safety Score V9 input", () => {
  it("v10.01 captures actual failed attempts but not missing configuration or superseded failures", () => {
    const rejected = createReportCardEvidenceJournalV1({
      schemaVersion: 1, lane: "reserve", assetId: "usdc-circle", attemptId: "attempt:failed", sourceId: "fixture:reserves",
      sourceOriginClass: "onchain-observation", attemptCode: "reserve.collector.attempted",
      admissionCode: "reserve.admission.rejected-upstream", fallbackCode: "reserve.fallback.unavailable",
      attemptedAtSec: CLOCK_SEC - 20, completedAtSec: CLOCK_SEC - 10,
      sourceTimestampSec: null, sourceBlock: null, contentSha256: null, sidecarMaterializationSha256: null,
    });
    const { journalId: _journalId, ...payload } = rejected;
    const absentConfiguration = createReportCardEvidenceJournalV1({
      ...payload, attemptId: "attempt:no-config", attemptCode: "reserve.collector.not-configured",
      admissionCode: "reserve.admission.not-evaluated",
    });
    const accepted = createReportCardEvidenceJournalV1({
      ...payload, attemptId: "attempt:accepted", completedAtSec: CLOCK_SEC - 5,
      admissionCode: "reserve.admission.accepted", fallbackCode: "reserve.fallback.not-used",
      contentSha256: "a".repeat(64),
    });
    const failures = captureReservePipelineGaps({ "usdc-circle": [rejected] }, new Map(), CLOCK_SEC);
    expect(failures["usdc-circle"]![0]!.verdict.proof).toMatchObject({
      cause: "A", sourceGenerationId: rejected.attemptId, observedAtSec: rejected.completedAtSec,
    });
    expect(captureReservePipelineGaps({ "usdc-circle": [absentConfiguration] }, new Map(), CLOCK_SEC)).toEqual({});
    expect(captureReservePipelineGaps({ "usdc-circle": [rejected, accepted] }, new Map(), CLOCK_SEC)).toEqual({});
    expect(captureReservePipelineGaps({ "usdc-circle": [rejected] }, new Map([["usdc-circle", []]]), CLOCK_SEC)).toEqual({});
  });
  it("v10.01 binds producer proof bytes into native identity and rejects forged capture clocks", () => {
    const failure = createRuntimeGapVerdict({
      assetId: "usdc-circle", scope: { pillar: "backing", componentKey: "reserve-composition",
        factorKey: null, routeKey: null, exposureId: null, requiredDatum: "reserve-composition" },
      sourceId: "fixture-reserve-reader", sourceGenerationId: "attempt:1", producerState: "producer-failed",
      observedAtSec: CLOCK_SEC, asOfSec: CLOCK_SEC, rejectionCode: "reader-failed", reason: "The reader failed.",
    });
    const baseline = nativeInput();
    expect(baseline.pipelineGapByAssetId).toBeUndefined();
    const captured = nativeInput({ pipelineGapByAssetId: { "usdc-circle": [failure] } });
    expect(captured.baseInputGenerationId).not.toBe(baseline.baseInputGenerationId);
    const changed = structuredClone(captured);
    changed.pipelineGapByAssetId!["usdc-circle"]![0]!.evidence.rejection!.reason = "Different captured failure.";
    expect(() => normalizeNativeV9Input(changed)).toThrow(/does not match payload/);
    const wrongClock = structuredClone(failure);
    wrongClock.evidence.freshness.ageSec++;
    expect(() => nativeInput({ pipelineGapByAssetId: { "usdc-circle": [wrongClock] } })).toThrow(/freshness clock/);
  });
  it("rejects independently mismatched writer identities", async () => {
    const input = nativeInput();
    const identity = inputIdentity(input);
    for (const change of [
      { methodologyVersion: "9.0" },
      { baseInputGenerationId: `report-cards-input:v1:${"f".repeat(64)}` },
      { publicationGenerationId: "another-publication" },
    ]) {
      const mismatched = buildSafetyScoreV9InputIdentity({ ...identity, ...change });
      await expect(buildNativeV9InputCacheEntry(input, mismatched)).rejects.toThrow(/does not match its capture identity/);
    }
  });

  it("rejects reader envelope generation and identity disagreement", async () => {
    const input = nativeInput();
    const identity = inputIdentity(input);
    const envelope = JSON.parse((await buildNativeV9InputCacheEntry(input, identity)).value);
    await expect(parseNativeV9InputCacheArtifact(JSON.stringify({
      ...envelope, sourceGeneration: "another-publication",
    }))).rejects.toThrow(/generation mismatch/);
    await expect(parseNativeV9InputCacheArtifact(JSON.stringify({
      ...envelope,
      safetyScoreIdentity: buildSafetyScoreV9InputIdentity({ ...identity, baseInputGenerationId: `report-cards-input:v1:${"f".repeat(64)}` }),
    }))).rejects.toThrow(/identity mismatch/);
  });

  it("stores only the base capture when nonempty provenance enrichment is supplied", async () => {
    const input = nativeInput({
      pegDataById: {
        "usdc-circle": {
          ...pegSummary([], CLOCK_SEC, CLOCK_SEC - 86_400, "6.098"),
          id: "usdc-circle", symbol: "USDC", name: "USD Coin",
        },
      },
    });
    const identity = inputIdentity(input);
    const enriched = {
      ...input,
      pegProvenanceById: {
        "usdc-circle": buildSafetyScoreV9PegProvenanceSummary({
          assetId: "usdc-circle", events: [], trackingStartSec: CLOCK_SEC - 86_400,
          clockSec: CLOCK_SEC,
          expectedLegacyInclusive: projectSafetyScoreV9PegScoreResult(computePegScore([], CLOCK_SEC - 86_400, CLOCK_SEC)),
        }),
      },
    };
    const stored = await buildNativeV9InputCacheEntry(enriched, identity);
    expect(stored.value).toBe((await buildNativeV9InputCacheEntry(input, identity)).value);
    await expect(parseNativeV9InputCacheValue(stored.value)).resolves.toEqual(input);
  });

  it("round-trips through the v2 envelope with a verified payload checksum", async () => {
    const input = nativeInput();
    const identity = inputIdentity(input);

    const entry = await buildNativeV9InputCacheEntry(input, identity);
    expect(entry.key).toBe(NATIVE_V9_INPUT_CACHE_KEY);
    const envelope = JSON.parse(entry.value) as Record<string, unknown>;
    expect(envelope.schemaVersion).toBe(2);
    expect(envelope.safetyScoreIdentity).toEqual(identity);

    const artifact = await parseNativeV9InputCacheArtifact(entry.value);
    expect(artifact.safetyScoreIdentity).toEqual(identity);
    expect(artifact.input).toEqual(input);
    expect(await parseNativeV9InputCacheValue(entry.value)).toEqual(input);
    expect(await parseSafetyScoreV9InputCacheValue(entry.value)).toEqual(input);

    // The stored checksum must actually gate the payload.
    const tampered = JSON.stringify({ ...envelope, payloadSha256: "f".repeat(64) });
    await expect(parseNativeV9InputCacheValue(tampered)).rejects.toThrow(/checksum mismatch/);

    const corruptLength = JSON.stringify({ ...envelope, uncompressedBytes: 1 });
    await expect(parseNativeV9InputCacheValue(corruptLength)).rejects.toThrow(
      "exceeds its declared uncompressed byte length",
    );
  });

  it("rejects malformed JSON before dispatching the cache envelope parser", async () => {
    await expect(parseSafetyScoreV9InputCacheValue('{"schemaVersion":2,')).rejects.toThrow(
      /Malformed V9 input cache envelope:/,
    );
  });

  describe("lender collateral backing admission", () => {
    it("rejects duplicate source gap IDs rather than silently deduplicating evidence", () => {
      const backing = lenderCollateralBacking();
      backing.byAssetId["usdc-circle"]!.sourceGapIds = ["gap:a", "gap:a"];
      expect(() => nativeInput({ lenderCollateralBacking: backing })).toThrow(
        /Source gap IDs must be unique and sorted/,
      );
    });

    it("canonicalizes row, token and gap ordering without changing the captured identity or source", () => {
      const backing = lenderCollateralBacking();
      const original = structuredClone(backing);
      const reordered = structuredClone(backing);
      reordered.tokenToAssetId = Object.fromEntries(Object.entries(reordered.tokenToAssetId).reverse());
      reordered.byAssetId = Object.fromEntries(Object.entries(reordered.byAssetId).reverse());
      reordered.byAssetId["usdc-circle"]!.sourceGapIds.reverse();

      const input = nativeInput({ lenderCollateralBacking: backing });
      const permuted = nativeInput({ lenderCollateralBacking: reordered });

      expect(permuted).toEqual(input);
      expect(input.baseInputGenerationId).not.toBe(nativeInput().baseInputGenerationId);
      expect(Object.keys(input.lenderCollateralBacking!.byAssetId)).toEqual(["usdc-circle", "usdt-tether"]);
      expect(Object.keys(input.lenderCollateralBacking!.tokenToAssetId)).toEqual([
        `ethereum:0x${"1".repeat(40)}`, `ethereum:0x${"2".repeat(40)}`,
      ]);
      expect(permuted.lenderCollateralBacking!.byAssetId["usdc-circle"]!.sourceGapIds).toEqual(["gap:a", "gap:z"]);
      expect(backing).toEqual(original);
      expect(reordered.byAssetId["usdc-circle"]!.sourceGapIds).toEqual(["gap:z", "gap:a"]);
    });

    it("preserves absent lender fields through normalization and the native cache round trip", async () => {
      const input = nativeInput();
      const identity = inputIdentity(input);
      const entry = await buildNativeV9InputCacheEntry(input, identity);
      const parsed = await parseSafetyScoreV9InputCacheValue(entry.value);
      expect(input).not.toHaveProperty("lenderCollateralBacking");
      expect(parsed).not.toHaveProperty("lenderCollateralBacking");
      expect(parsed).toEqual(input);
    });
  });

  it("refuses a v1 envelope on the native parser", async () => {
    await expect(
      parseNativeV9InputCacheValue(
        JSON.stringify({
          schemaVersion: 1,
          kind: "report-cards-fixed-input-exact",
          encoding: "gzip-base64",
          sourceGeneration: SOURCE_GENERATION,
          payloadSha256: "a".repeat(64),
          uncompressedBytes: 1,
          payload: "x",
        }),
      ),
    ).rejects.toThrow();
  });

  it("rejects every field the native capture drops", () => {
    for (const dropped of [
      { bluechipMap: {} },
      { resolvedBlacklistStatuses: { "usdc-circle": true } },
      { collateralDriftCoins: [] },
    ]) {
      expect(() => normalizeNativeV9Input(nativeDraft(dropped))).toThrow(/Malformed native V9 input/);
    }
  });

  it("requires the native chain circulating map", () => {
    const draft = nativeDraft();
    delete draft.chainCirculatingById;

    expect(() => normalizeNativeV9Input(draft)).toThrow(
      /Malformed native V9 input/,
    );
  });

  it("rejects a chain circulating bucket field outside `current`", () => {
    expect(() =>
      normalizeNativeV9Input(
        nativeDraft({
          chainCirculatingById: {
            "usdc-circle": { ethereum: { current: 1_000, circulatingPrevDay: 900 } },
          },
        }),
      ),
    ).toThrow(/Malformed native V9 input/);
  });

  it("rejects a v3 DEX row field outside the native exit-route projection", () => {
    expect(() =>
      normalizeNativeV9Input(
        nativeDraft({
          dexLiqMap: {
            "usdc-circle": { updatedAt: DEX_UPDATED_AT, liquidityScore: 80 },
            "usdt-tether": { updatedAt: DEX_UPDATED_AT },
          },
        }),
      ),
    ).toThrow(/Malformed native V9 input/);
  });

  it("inherits the canonical DEX observation-coverage count guard", () => {
    const dexLiqMap = {
      "usdc-circle": {
        updatedAt: DEX_UPDATED_AT,
        exitRouteObservations: [],
        exitRouteObservationCoverage: {
          status: "populated" as const,
          capabilityMatrixVersion: "fixture-v1",
          retainedPoolCount: 1,
          observationCount: 1,
          scoreEligibleObservationCount: 0,
          unsupportedPoolCount: 0,
          evidenceCounts: {},
          unsupportedReasons: {},
        },
      },
      "usdt-tether": { updatedAt: DEX_UPDATED_AT },
    };
    expect(() =>
      normalizeNativeV9Input(
        nativeDraft({
          dexLiqMap,
          dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(
            dexLiqMap,
            `dex-liquidity-${DEX_UPDATED_AT}`,
          ),
        }),
      ),
    ).toThrow(/coverage observation count does not match DEX observations/);
  });

  it("preserves complete ordered native issues for inconsistent coverage counters", () => {
    const result = NativeDexLiquidityRowSchema.safeParse({
      updatedAt: DEX_UPDATED_AT, exitRouteObservations: [],
      exitRouteObservationCoverage: {
        status: "populated", capabilityMatrixVersion: "fixture-v1", retainedPoolCount: 1,
        observationCount: 0, scoreEligibleObservationCount: 1, unsupportedPoolCount: 0,
        evidenceCounts: {}, unsupportedReasons: {},
      },
    });
    expect(result.success).toBe(false);
  });

  it("derives one generation id per payload regardless of field order", () => {
    const input = nativeInput();
    expect(input.baseInputGenerationId).toMatch(/^report-cards-input:v1:[a-f0-9]{64}$/);

    const permuted = Object.fromEntries(
      Object.entries(input as unknown as Record<string, unknown>).reverse(),
    ) as unknown as NativeSafetyScoreV9Input;
    expect(deriveNativeV9BaseInputGenerationId(permuted)).toBe(input.baseInputGenerationId);

    const reorderedMaps = {
      ...input,
      chainCirculatingById: { ...input.chainCirculatingById, "usdt-tether": {} },
    };
    expect(deriveNativeV9BaseInputGenerationId(reorderedMaps)).not.toBe(input.baseInputGenerationId);
  });

  it("ignores V9 enrichment fields so an enriched capture keeps its base identity", () => {
    const input = nativeInput();
    expect(
      deriveNativeV9BaseInputGenerationId({
        ...input,
        evidenceJournalById: { "usdc-circle": [] },
        pegProvenanceById: {},
      }),
    ).toBe(input.baseInputGenerationId);
  });

  it("changes the generation id when a consumed value changes", () => {
    const input = nativeInput();
    const moved = nativeInput({
      chainCirculatingById: { "usdc-circle": { ethereum: { current: 1_001 } } },
    });
    expect(moved.baseInputGenerationId).not.toBe(input.baseInputGenerationId);
  });

  it("keeps the schema strict about its own version and capture kind", () => {
    expect(NativeSafetyScoreV9InputSchema.safeParse(nativeDraft({ schemaVersion: 3 })).success).toBe(false);
    expect(
      NativeSafetyScoreV9InputSchema.safeParse(nativeDraft({ captureKind: "exact-publication-inputs" })).success,
    ).toBe(false);
  });

  it("still parses a retained v3 capture through the legacy parser", async () => {
    const legacy = createReportCardsFixedInput({
      captureKind: "exact-publication-inputs",
      activeAssetIds: [...LEGACY_IDS],
      capturedAt: new Date(CLOCK_SEC * 1_000).toISOString(),
      sourceGeneration: SOURCE_GENERATION,
      dexGenerationId: `dex-liquidity-${DEX_UPDATED_AT}`,
      redemptionGenerationId: "redemption-backstops-unavailable",
      registryRevision: `sha256:${"c".repeat(64)}`,
      methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
      clockSec: CLOCK_SEC,
      updatedAt: CLOCK_SEC,
      liquidityStale: false,
      redemptionStale: true,
      inputFreshness: {
        dexLiquidity: { updatedAt: DEX_UPDATED_AT, ageSeconds: CLOCK_SEC - DEX_UPDATED_AT, stale: false },
        redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
      },
      pegDataById: {},
      activeDepegPeakBpsById: {},
      dexLiqMap: Object.fromEntries(
        LEGACY_IDS.map((id) => [
          id,
          {
            liquidityScore: null,
            concentrationHhi: null,
            poolCount: 0,
            chainCount: 0,
            methodologyVersion: "1.0",
            updatedAt: DEX_UPDATED_AT,
          },
        ]),
      ),
      redemptionBackstopMap: {},
      bluechipMap: {},
      resolvedBlacklistStatuses: Object.fromEntries(LEGACY_IDS.map((id) => [id, false])),
      liveReserveMap: {},
      liveReserveProvenanceMap: {},
      chainCirculatingById: {},
      liveToFallbackCoins: [],
      dexDeploymentSupplyCoverageById: {},
      collateralDriftCoins: [],
    });
    const entry = await buildReportCardsFixedInputCacheEntry(legacy);

    const parsed = await parseReportCardsFixedInputCacheValue(entry.value);
    expect(parsed.schemaVersion).toBe(3);
    expect(parsed.baseInputGenerationId).toMatch(/^report-cards-input:v1:[a-f0-9]{64}$/);
    await expect(parseSafetyScoreV9InputCacheValue(entry.value)).resolves.toEqual(legacy);
    expect(legacy).not.toHaveProperty("lenderCollateralBacking");
    expect(parsed).not.toHaveProperty("lenderCollateralBacking");
  });
  describe("fail-closed consistency guards", () => {
    // The native capture is the deterministic-replay contract's payload: every
    // guard below is the only thing standing between a mis-assembled capture
    // and a published score derived from it. They were the module's largest
    // untested surface after the Wave-1 cutover.

    it("rejects duplicate active asset identities", () => {
      expect(() =>
        normalizeNativeV9Input(nativeDraft({ activeAssetIds: ["usdc-circle", "usdc-circle", "usdt-tether"] })),
      ).toThrow(/active asset identities contain duplicates/);
    });

    it("rejects a NAV price row on a non-NAV asset", () => {
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            navPriceById: {
              "usdc-circle": {
                priceUsd: 1,
                sourceId: "test",
                observedAtSec: CLOCK_SEC,
                confidence: "high",
              },
            },
          }),
        ),
      ).toThrow(/NAV price rows target non-NAV assets/);
    });

    it("rejects a DEX row set that does not cover exactly the active assets", () => {
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            dexLiqMap: { "usdc-circle": { updatedAt: DEX_UPDATED_AT } },
            dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(
              { "usdc-circle": { updatedAt: DEX_UPDATED_AT } },
              `dex-liquidity-${DEX_UPDATED_AT}`,
            ),
          }),
        ),
      ).toThrow(/DEX active rows mismatch/);
    });

    it("rejects a DEX payload fingerprint that does not match the payload", () => {
      expect(() =>
        normalizeNativeV9Input(nativeDraft({ dexPayloadFingerprint: "a".repeat(64) })),
      ).toThrow(/DEX payload fingerprint .* does not match payload/);
    });

    it("rejects a redemption payload fingerprint that does not match the payload", () => {
      expect(() =>
        normalizeNativeV9Input(nativeDraft({ redemptionPayloadFingerprint: "a".repeat(64) })),
      ).toThrow(/redemption payload fingerprint .* does not match payload/);
    });

    it("rejects an evidence journal record newer than the scoring clock", () => {
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            evidenceJournalById: {
              "usdc-circle": [
                {
                  assetId: "usdc-circle",
                  taskKey: "reserve-review",
                  completedAtSec: CLOCK_SEC + 60,
                  evidenceRefIds: [],
                },
              ],
            },
          }),
        ),
      ).toThrow(/Malformed native V9 input|later than the scoring clock/);
    });

    it("rejects an evidence journal keyed to an inactive asset", () => {
      expect(() =>
        normalizeNativeV9Input(nativeDraft({ evidenceJournalById: { "not-tracked": [] } })),
      ).toThrow(/Evidence journal targets inactive asset/);
    });

    it("rejects a supply-attribution journal keyed to an inactive asset", () => {
      expect(() =>
        normalizeNativeV9Input(nativeDraft({ supplyAttributionJournalById: { "not-tracked": [] } })),
      ).toThrow(/Supply attribution journal targets inactive asset/);
    });

    it("rejects a base generation id that does not match the payload", () => {
      const draft = nativeDraft();
      expect(() =>
        normalizeNativeV9Input({ ...draft, baseInputGenerationId: "report-cards-input:v1:" + "0".repeat(64) }),
      ).toThrow(/Malformed native V9 input|does not match payload/);
    });

    it("rejects DEX rows whose timestamps disagree with the DEX freshness generation", () => {
      const dexLiqMap = {
        "usdc-circle": { updatedAt: DEX_UPDATED_AT },
        "usdt-tether": { updatedAt: DEX_UPDATED_AT - 10 },
      };
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            dexLiqMap,
            dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(
              dexLiqMap,
              `dex-liquidity-${DEX_UPDATED_AT}`,
            ),
          }),
        ),
      ).toThrow(/DEX rows do not match the DEX freshness generation/);
    });

    it("rejects a DEX generation id that does not match the active-row generation", () => {
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            dexGenerationId: `dex-liquidity-${DEX_UPDATED_AT - 1}`,
            dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(
              { "usdc-circle": { updatedAt: DEX_UPDATED_AT }, "usdt-tether": { updatedAt: DEX_UPDATED_AT } },
              `dex-liquidity-${DEX_UPDATED_AT - 1}`,
            ),
          }),
        ),
      ).toThrow(/DEX generation .* does not match active-row generation/);
    });

    it("rejects an empty redemption map that claims current freshness", () => {
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            redemptionStale: false,
            inputFreshness: {
              dexLiquidity: { updatedAt: DEX_UPDATED_AT, ageSeconds: CLOCK_SEC - DEX_UPDATED_AT, stale: false },
              redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: false },
            },
          }),
        ),
      ).toThrow(/no redemption rows but marks redemption freshness as current/);
    });

    it("rejects a redemption generation id that is not producer-bound", () => {
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            redemptionGenerationId: "whatever",
            redemptionPayloadFingerprint: computeRedemptionPayloadFingerprint({}, "whatever"),
          }),
        ),
      ).toThrow(/redemption generation .* is not producer-bound/);
    });

    it("rejects top-level freshness flags that disagree with their lanes", () => {
      expect(() => normalizeNativeV9Input(nativeDraft({ liquidityStale: true }))).toThrow(
        /top-level freshness flags do not match lane freshness/,
      );
    });

    it("accepts the producer at the scoring clock and rejects negative schema ages", () => {
      const dexLiqMap = { "usdc-circle": { updatedAt: CLOCK_SEC }, "usdt-tether": { updatedAt: CLOCK_SEC } };
      const draft = nativeDraft({
        dexLiqMap,
        dexGenerationId: `dex-liquidity-${CLOCK_SEC}`,
        dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(dexLiqMap, `dex-liquidity-${CLOCK_SEC}`),
        inputFreshness: {
          dexLiquidity: { updatedAt: CLOCK_SEC, ageSeconds: 0, stale: false },
          redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
        },
      });
      expect(normalizeNativeV9Input(draft).inputFreshness.dexLiquidity.ageSeconds).toBe(0);
      expect(() => normalizeNativeV9Input(nativeDraft({
        inputFreshness: {
          dexLiquidity: { updatedAt: CLOCK_SEC + 1, ageSeconds: -1, stale: false },
          redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
        },
      }))).toThrow(/Malformed native V9 input at inputFreshness.dexLiquidity.ageSeconds/);
    });

    it("rejects a producer timestamp later than the scoring clock", () => {
      const updatedAt = CLOCK_SEC + 60;
      const dexLiqMap = {
        "usdc-circle": { updatedAt },
        "usdt-tether": { updatedAt },
      };
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            dexLiqMap,
            dexGenerationId: `dex-liquidity-${updatedAt}`,
            dexPayloadFingerprint: computeNativeDexLiquidityPayloadFingerprint(
              dexLiqMap,
              `dex-liquidity-${updatedAt}`,
            ),
            inputFreshness: {
              dexLiquidity: { updatedAt, ageSeconds: 0, stale: false },
              redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
            },
          }),
        ),
      ).toThrow(/later than scoring clock/);
    });

    it("rejects a lane age that does not match the clock-derived age", () => {
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            inputFreshness: {
              dexLiquidity: { updatedAt: DEX_UPDATED_AT, ageSeconds: 1, stale: false },
              redemptionBackstops: { updatedAt: null, ageSeconds: null, stale: true },
            },
          }),
        ),
      ).toThrow(/does not match clock-derived age/);
    });

    it("rejects supply attribution that targets an inactive asset", () => {
      const attribution = {
        model: "canonical-lock-mint-partition-v1",
        observedAtSec: CLOCK_SEC,
        currentSupplyUsdByChain: { ethereum: 1, arbitrum: 1 },
      };
      expect(normalizeNativeV9Input(nativeDraft({
        safetyScoreV9SupplyAttributionById: { "usdc-circle": attribution },
        aggregateCirculatingById: { "usdc-circle": { circulating: { peggedUSD: 2 }, observedAtSec: CLOCK_SEC } },
      })).safetyScoreV9SupplyAttributionById["usdc-circle"]).toEqual(attribution);
      expect(() =>
        normalizeNativeV9Input(
          nativeDraft({
            safetyScoreV9SupplyAttributionById: {
              "not-tracked": {
                model: "canonical-lock-mint-partition-v1",
                observedAtSec: CLOCK_SEC,
                currentSupplyUsdByChain: { ethereum: 1, arbitrum: 1 },
              },
            },
          }),
        ),
      ).toThrow(/targets inactive asset/);
    });
  });
});

/**
 * The publication runner skips the full input re-normalization when
 * `prepareFixedInput` reports that it layered the journal projections onto the
 * already-normalized input (the production composition in
 * `computeSafetyScoreV9`). The compiler is a deterministic function of its
 * normalized input, so byte-identical normalized input is the equivalence the
 * shortcut needs; the journal projections must still be validated.
 */
describe("Safety Score V9 prepared-input normalization", () => {
  it("v10.01 preserves generation-bound reader proofs through journal-only preparation", () => {
    const base = normalizeSafetyScoreV9CompilerInput(makeV9TwoAssetFixedInput());
    const failure = createRuntimeGapVerdict({
      assetId: "alpha", scope: { pillar: "backing", componentKey: "reserve-composition",
        factorKey: null, routeKey: null, exposureId: null, requiredDatum: "reserve-composition" },
      sourceId: "fixture-reserves", sourceGenerationId: "attempt:prepared-base",
      observedAtSec: base.clockSec, asOfSec: base.clockSec, producerState: "producer-failed",
      rejectionCode: "read-failed", reason: "The captured reader failed.",
    });
    const captured = normalizeSafetyScoreV9CompilerInput({
      ...base, baseInputGenerationId: undefined, pipelineGapByAssetId: { "alpha": [failure] },
    });
    const prepared = withNormalizedV9JournalProjections({ ...captured, evidenceJournalById: {} });
    expect(prepared.pipelineGapByAssetId).toEqual(captured.pipelineGapByAssetId);
    expect(prepared.baseInputGenerationId).toBe(captured.baseInputGenerationId);
    expect(prepared.baseInputGenerationId).not.toBe(base.baseInputGenerationId);
    expect(normalizeSafetyScoreV9CompilerInput(prepared)).toEqual(prepared);
  });
  it("yields byte-identical compiler input to the full re-normalization path", () => {
    const base = normalizeSafetyScoreV9CompilerInput(makeV9TwoAssetFixedInput());
    const prepared = {
      ...base,
      evidenceJournalById: { "alpha": [] },
      supplyAttributionJournalById: {},
    };

    const fullyRenormalized = normalizeSafetyScoreV9CompilerInput(prepared);
    const journalOnly = withNormalizedV9JournalProjections(prepared);

    expect(stableJsonStringifyV1(journalOnly)).toBe(stableJsonStringifyV1(fullyRenormalized));
    expect(journalOnly.baseInputGenerationId).toBe(base.baseInputGenerationId);
  });

  it("still rejects a malformed journal projection", () => {
    const base = normalizeSafetyScoreV9CompilerInput(makeV9TwoAssetFixedInput());

    expect(() =>
      withNormalizedV9JournalProjections({
        ...base,
        evidenceJournalById: { "alpha": [{ assetId: "alpha" }] } as never,
      }),
    ).toThrow();
  });

  it("applies the empty-journal default instead of dropping the projections", () => {
    const base = normalizeSafetyScoreV9CompilerInput(makeV9TwoAssetFixedInput());
    const withoutJournals = { ...base } as Record<string, unknown>;
    delete withoutJournals.evidenceJournalById;
    delete withoutJournals.supplyAttributionJournalById;

    const normalized = withNormalizedV9JournalProjections(withoutJournals as never);

    expect(normalized.evidenceJournalById).toEqual({});
    expect(normalized.supplyAttributionJournalById).toEqual({});
  });
});
