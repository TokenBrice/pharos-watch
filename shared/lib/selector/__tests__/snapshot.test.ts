import { describe, expect, it } from "vitest";
import {
  computeSelectorSnapshotSid,
  createVerifiedSelectorSnapshot,
  validateSelectorSnapshot,
  validateSelectorSnapshotInput,
  validateSelectorSnapshotResponse,
  validateVerifiedSelectorSnapshot,
} from "../snapshot";
import { canonicalizeForSid } from "../canonicalize";
import {
  buildSelectorSnapshotOutput,
  buildSnapshotRecommendation,
  buildTradingSnapshotRecommendation,
  buildYieldSnapshotRecommendation,
} from "./snapshot-fixture";
import { SAFETY_GRADE_VALUES } from "../../../types/report-card-grade";
import { SELECTOR_SNAPSHOT_SUPPORTED_ENGINE_VERSIONS, SELECTOR_VERSION } from "../version";
import { sha256Hex } from "../../sha256";
import { runSelector } from "../engine";
import { FIXTURE_DATASET, FIXTURE_ROWS, makeInput, makeMergedRowWithIdentity } from "./fixture";
import { makeYieldRailRow } from "./engine.test-support";
import { CLIENT_TRACKED_META_BY_ID } from "../../stablecoins/client-registry";
import frozenV215TreasurySnapshot from "../__fixtures__/selector-v2.15-treasury-verified.json";

const DATASET = { ...FIXTURE_DATASET, datasetHash: "a".repeat(64) };
const ALL_VALIDATORS = [
  validateSelectorSnapshotInput,
  validateSelectorSnapshot,
  validateVerifiedSelectorSnapshot,
  validateSelectorSnapshotResponse,
] as const;

function expectValid(value: unknown) {
  const result = validateSelectorSnapshot(value);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected valid snapshot, got ${result.error}`);
  return result.snapshot;
}

const expectInvalid = (value: unknown) => expect(validateSelectorSnapshot(value).ok).toBe(false);

function withProfile(
  profile: "treasury" | "yield" | "trading",
  overrides: Record<string, unknown> = {},
  inputExtra: Record<string, unknown> = {},
) {
  const base = buildSelectorSnapshotOutput();
  return buildSelectorSnapshotOutput({
    profile,
    input: { ...(base.input as Record<string, unknown>), profile, ...inputExtra },
    ...overrides,
  });
}

function buildTradingSlots(base: readonly (readonly [string, number, number, number])[], missingKey: string): Record<string, unknown>[] {
  const present = base.filter(([k]) => k !== missingKey);
  const totalBase = present.reduce((t, [, w]) => t + w, 0);
  const missing = base.find(([k]) => k === missingKey)!;
  return [
    ...present.map(([key, baseWeight, rawValue, normalizedValue]) => {
      const weight = (baseWeight / totalBase) * 100;
      return { key, weight, rawValue, normalizedValue, contribution: (weight * normalizedValue) / 100, redistributed: false };
    }),
    { key: missing[0], weight: 0, rawValue: null, normalizedValue: null, contribution: 0, redistributed: true },
  ];
}

const LEGACY_TRADING_SLOTS = [
  ["liquidity", 30, 85, 85], ["pegScoreNow", 23, 92, 92], ["dewsInverted", 15, 10, 90],
  ["pegStabilityLive", 12, 90, 90], ["effectiveExit", 10, 80, 80],
  ["supplyLog", 5, 34_000_000_000, 97.82784323784464], ["safetyOverall", 4, 88, 88], ["liquidityDiversification", 1, 0.2, 80],
] as const;

const CURRENT_TRADING_SLOTS = [
  ["liquidity", 30, 85, 85], ["pegScoreNow", 35, 92, 92], ["dewsInverted", 15, 10, 90],
  ["safetyOverall", 14, 88, 88], ["supplyLog", 3, 34_000_000_000, 97.82784323784464], ["liquidityDiversification", 3, 0.2, 80],
] as const;

function buildTradingSnapshotWithMissingSlot(
  engineVersion: string,
  slots: readonly (readonly [string, number, number, number])[],
  missingKey: string,
): Record<string, unknown> {
  const base = buildSelectorSnapshotOutput();
  return withProfile("trading", {
    engineVersion,
    recommended: [buildTradingSnapshotRecommendation({ components: buildTradingSlots(slots, missingKey) })],
    coverageWarnings: { ...(base.coverageWarnings as Record<string, unknown>), redistributionCount: 1 },
    methodologyVersions: { ...(base.methodologyVersions as Record<string, unknown>), exclusionFilters: engineVersion },
  });
}

describe("selector snapshot contract", () => {
  it("preserves old-guard SID fingerprints and unknown-field projection for every retained profile/version", () => {
    const sids: string[] = [];
    const fingerprinted = SELECTOR_SNAPSHOT_SUPPORTED_ENGINE_VERSIONS.slice(0, SELECTOR_SNAPSHOT_SUPPORTED_ENGINE_VERSIONS.indexOf("selector-v2.13") + 1);
    const row = makeMergedRowWithIdentity({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" }, { yieldVenueChain: "ethereum", yieldProtocolSlug: "aave" });
    const recBuilder = { treasury: buildSnapshotRecommendation, yield: buildYieldSnapshotRecommendation, trading: buildTradingSnapshotRecommendation };
    for (const profile of ["treasury", "yield", "trading"] as const) {
      const legacy = withProfile(profile, { recommended: [recBuilder[profile]()] });
      const current = runSelector(makeInput({ profile }), { rows: new Map([[row.id, row]]) }, DATASET);
      for (const engineVersion of SELECTOR_SNAPSHOT_SUPPORTED_ENGINE_VERSIONS) {
        const raw = engineVersion.startsWith("selector-v1.") ? legacy : current;
        const baseline = expectValid({
          ...raw, engineVersion,
          methodologyVersions: { ...(raw.methodologyVersions as Record<string, unknown>), exclusionFilters: engineVersion },
        });
        const projected = expectValid({
          ...baseline, unknownRoot: { nested: [true] }, provenance: "ignored", snapshotSchemaVersion: -1,
          input: { ...baseline.input, unknownInput: "ignored" },
          recommended: baseline.recommended.map((rec) => ({
            ...rec, unknownRecommendation: true,
            components: rec.components.map((c) => ({ ...c, unknownComponent: true })),
          })),
        });
        expect(JSON.stringify(projected)).toBe(JSON.stringify(baseline));
        const verified = createVerifiedSelectorSnapshot(baseline);
        expect(validateSelectorSnapshotResponse(verified)).toEqual({ ok: true, snapshot: verified });
        expect(validateSelectorSnapshotResponse({ ...verified, unknownRoot: true }).ok).toBe(false);
        if (fingerprinted.includes(engineVersion)) sids.push(computeSelectorSnapshotSid(projected), computeSelectorSnapshotSid(verified));
      }
    }
    expect(sha256Hex(JSON.stringify(sids))).toBe("77cd1a75e3121a2bf422f193cdcc9210675c647bb044ddc757fc0ec4dd551abc");
  });

  it.each([12, 13])("runs the safety gate before projection at JSON depth %i", (depth) => {
    let nested: unknown = 0;
    for (let i = 1; i < depth; i++) nested = [nested];
    const value = { ...createVerifiedSelectorSnapshot(expectValid(buildSelectorSnapshotOutput())), ageSeconds: nested };
    for (const validate of ALL_VALIDATORS) {
      if (depth === 12) expect(validate(value).ok).toBe(true);
      else expect(validate(value)).toEqual({ ok: false, error: "unsafe" });
    }
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects %s inside unknown arrays before stripping", (key) => {
    const reserved = JSON.parse(`{"${key}":{"polluted":true}}`) as Record<string, unknown>;
    const value = { ...buildSelectorSnapshotOutput(), ageSeconds: [{ nested: [reserved] }] };
    for (const validate of ALL_VALIDATORS) expect(validate(value)).toEqual({ ok: false, error: "unsafe" });
  });

  it.each([undefined, null])("preserves omitted/null yield source fields without widening required fields: %s", (absent) => {
    const rec = buildYieldSnapshotRecommendation();
    const source = rec.recommendedSource as Record<string, unknown>;
    const raw = withProfile("yield", {
      recommended: [{ ...rec, recommendedSource: { ...source, freshness: absent, sourceKey: absent, sourceTvlUsd: absent, yieldType: absent } }],
    });
    const snapshot = expectValid(raw);
    expect(snapshot.recommended[0]?.recommendedSource?.freshness).toBeNull();
    expect(snapshot.recommended[0]?.recommendedSource?.sourceKey).toBe(absent);
    for (const bad of [{ sourceRiskTier: undefined }, { sourceTvlUsd: -1 }, { pharosYieldScore: 101 }]) {
      expectInvalid({ ...raw, recommended: [{ ...rec, recommendedSource: { ...source, ...bad } }] });
    }
  });

  it("round-trips insufficient-control coverage and does not re-evaluate v2.9 frozen eligibility", () => {
    const row = makeMergedRowWithIdentity({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" }, { governance: "decentralized", canBeBlacklisted: null });
    const data = { rows: new Map([[row.id, row]]) };
    const strictInput = makeInput({ decentralization: "required" });
    const replay = expectValid(runSelector(strictInput, data, DATASET));
    expect(replay.recommended).toEqual([]);
    expect(replay.coverageWarnings.skippedForCoverage).toEqual([{ id: row.id, symbol: row.symbol, missingSignals: ["insufficient-control-evidence"] }]);
    const old = expectValid(runSelector(makeInput(), data, DATASET));
    const v29Payload = { ...old, input: strictInput, engineVersion: "selector-v2.9", methodologyVersions: { ...old.methodologyVersions, exclusionFilters: "selector-v2.9" } };
    const historical = expectValid(v29Payload);
    expect(historical.engineVersion).toBe("selector-v2.9");
    expect(historical.recommended).toEqual(old.recommended);
    expect(JSON.stringify(historical)).toBe(JSON.stringify(v29Payload));
  });

  it("preserves v2.9 yield source clocks rather than aging a frozen projection", () => {
    const row = makeYieldRailRow({ freshness: { capturedAt: 1_699_999_880, ageSeconds: 120 } });
    const output = runSelector(makeInput({ profile: "yield", venuePreferences: ["lend"] }), { rows: new Map([[row.id, row]]) }, DATASET);
    const replay = expectValid({ ...output, engineVersion: "selector-v2.9", methodologyVersions: { ...output.methodologyVersions, exclusionFilters: "selector-v2.9" } });
    expect(replay.recommended[0]?.recommendedSource?.freshness).toEqual({ capturedAt: 1_699_999_880, ageSeconds: 120 });
  });

  it.each([0, 1])("round-trips engine output with %i strict survivors and a relaxed recommendation", (strictCount) => {
    const relaxed = makeMergedRowWithIdentity({ id: "usdt-tether", symbol: "USDT", name: "Tether USD" }, { pegScore: 75, concentrationHhi: null, isRecentListing: true });
    const strict = makeMergedRowWithIdentity({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" });
    const rows = strictCount === 0 ? [relaxed] : [strict, relaxed];
    const output = runSelector(makeInput({ profile: "trading" }), { rows: new Map(rows.map((r) => [r.id, r])) }, DATASET);
    expect(output.universe).toEqual({ active: rows.length, surviving: strictCount });
    expect(output.recommended).toHaveLength(rows.length);
    expect(output.recommended.at(-1)).toMatchObject({ relaxedReason: "peg-score-floor", isRecentListing: true });
    expect(output.recommended.at(-1)?.components.some((c) => c.redistributed)).toBe(true);
    expect(output.coverageWarnings).toMatchObject({ newListingCount: 0, redistributionCount: 0 });
    expect(output.closestSurvivors).toEqual([]);
    expect(validateSelectorSnapshot(output).ok).toBe(true);
    expect(validateVerifiedSelectorSnapshot(createVerifiedSelectorSnapshot(output))).toMatchObject({
      ok: true, snapshot: { universe: { active: rows.length, surviving: strictCount } },
    });
    expectInvalid({ ...output, recommended: output.recommended.map((r) => ({ ...r, relaxedReason: null })) });
    expectInvalid({ ...output, universe: { active: strictCount, surviving: strictCount } });
    expectInvalid({ ...output, recommended: output.recommended.map((r) => r.relaxedReason ? { ...r, confidence: 61 } : r) });
    expectInvalid({ ...output, recommended: output.recommended.map((r) => r.relaxedReason ? { ...r, relaxedReason: "coverage-too-thin" } : r) });
  });

  it.each(["treasury", "yield", "trading"] as const)("keeps the last recommendation's margin against the next ranked row for %s", (profile) => {
    const rows = FIXTURE_ROWS.filter((r) => CLIENT_TRACKED_META_BY_ID.has(r.id));
    const output = runSelector(makeInput({ profile }), { rows: new Map(rows.map((r) => [r.id, r])) }, DATASET);
    expect(output.recommended).toHaveLength(3);
    const engineRank3 = output.recommended[2]?.rankRobustness;
    expect(engineRank3?.scoreMargin).toBeTypeOf("number");
    const persisted = createVerifiedSelectorSnapshot(output);
    expect(persisted.recommended[2]?.rankRobustness).toEqual(engineRank3);
    expect(validateVerifiedSelectorSnapshot(persisted).ok).toBe(true);
  });

  it("publishes the same live and frozen rank robustness for every recommendation", () => {
    const identities = [
      { id: "usdc-circle", symbol: "USDC", name: "USD Coin" },
      { id: "usdt-tether", symbol: "USDT", name: "Tether USD" },
      { id: "usds-sky", symbol: "USDS", name: "Sky Dollar" },
      { id: "dai-makerdao", symbol: "DAI", name: "Dai" },
      { id: "usde-ethena", symbol: "USDe", name: "Ethena USDe" },
    ];
    const rows = new Map(identities.map((id, i) => [id.id, makeMergedRowWithIdentity(id, {
      supplyUsd: 10_000_000_000 / (i + 1), safetyScore: 90 - i * 2, liquidityScore: 90 - i * 2, dewsScore: 20 + i,
    })]));
    const live = runSelector(makeInput({ profile: "trading" }), { rows }, DATASET);
    expect(live.recommended.map((r) => r.id)).toEqual(["usdc-circle", "usdt-tether", "usds-sky"]);
    expect(createVerifiedSelectorSnapshot(live).recommended.map((r) => r.rankRobustness)).toEqual(live.recommended.map((r) => r.rankRobustness));
  });

  it("preserves only exact server-recomputed verification bindings on replay", () => {
    const verified = createVerifiedSelectorSnapshot(expectValid(buildSelectorSnapshotOutput()));
    const validation = validateSelectorSnapshotResponse(verified);
    expect(validation.ok).toBe(true);
    if (!validation.ok) throw new Error(`Expected verified snapshot, got ${validation.error}`);
    expect(validation.snapshot).toMatchObject({
      provenance: "pharos-verified", snapshotSchemaVersion: 3,
      verification: { kind: "pharos-server-recomputed-v1", datasetHash: verified.datasetHash, engineVersion: verified.engineVersion },
    });
    const legacy = expectValid(verified);
    expect(legacy.provenance).toBe("client-unverified");
    expect(legacy.verification).toBeUndefined();
    expect(computeSelectorSnapshotSid(verified)).not.toBe(computeSelectorSnapshotSid(legacy));
  });

  it("round-trips trusted source evidence without promoting caller or historical freshness", () => {
    const output = expectValid(buildSelectorSnapshotOutput());
    const canonicalSources = [{
      source: "stablecoins" as const,
      freshness: { updatedAt: 1_699_990_000, ageSeconds: 10_000, status: "stale" as const, assessedAt: 1_700_000_000, freshBudgetSec: 777, degradedBudgetSec: 1_554 },
    }];
    const verified = createVerifiedSelectorSnapshot(output, canonicalSources);
    expect(validateVerifiedSelectorSnapshot(JSON.parse(JSON.stringify(verified)))).toEqual({ ok: true, snapshot: verified });
    expect(computeSelectorSnapshotSid(verified)).toBe(computeSelectorSnapshotSid(createVerifiedSelectorSnapshot(output)));
    expect(expectValid(verified).verification).toBeUndefined();
    expect(createVerifiedSelectorSnapshot(verified).verification?.canonicalSources).toBeUndefined();
    const historical = validateVerifiedSelectorSnapshot(createVerifiedSelectorSnapshot(output));
    expect(historical.ok && historical.snapshot.verification?.canonicalSources).toBeUndefined();
    for (const evidence of [
      [],
      [{ ...canonicalSources[0], freshness: { ...canonicalSources[0]!.freshness, status: "healthy" } }],
      [{ ...canonicalSources[0], freshness: { ...canonicalSources[0]!.freshness, freshBudgetSec: -1 } }],
      [{ ...canonicalSources[0], freshness: { ...canonicalSources[0]!.freshness, inventedBudget: 60 } }],
    ]) {
      expect(validateVerifiedSelectorSnapshot({ ...verified, verification: { ...verified.verification, canonicalSources: evidence } }).ok).toBe(false);
    }
    const unknown = createVerifiedSelectorSnapshot(output, [{ source: "stablecoins", freshness: null }]);
    expect(validateVerifiedSelectorSnapshot(unknown)).toEqual({ ok: true, snapshot: unknown });
  });

  it("rejects invalid verification inputs and preserves legacy response validation", () => {
    expect(validateSelectorSnapshotInput(null)).toEqual({ ok: false, error: "shape" });
    expect(validateSelectorSnapshot(null)).toEqual({ ok: false, error: "shape" });
    expect(() => createVerifiedSelectorSnapshot({} as never)).toThrow("Server-recomputed selector output failed snapshot validation");
    expect(validateVerifiedSelectorSnapshot(null)).toEqual({ ok: false, error: "unsafe" });
    const legacy = validateSelectorSnapshotResponse(buildSelectorSnapshotOutput());
    expect(legacy.ok).toBe(true);
    if (!legacy.ok) throw new Error(`Expected legacy snapshot, got ${legacy.error}`);
    expect(legacy.snapshot.provenance).toBe("client-unverified");
  });

  it("rejects verified-looking payloads with tampered bindings or caller scores", () => {
    const verified = createVerifiedSelectorSnapshot(expectValid(buildSelectorSnapshotOutput()));
    const mismatched = { ...verified, verification: { ...verified.verification, datasetHash: "f".repeat(64) } };
    const tampered = { ...verified, recommended: verified.recommended.map((r, i) => (i === 0 ? { ...r, score: 100 } : r)) };
    expect(validateVerifiedSelectorSnapshot(mismatched)).toEqual({ ok: false, error: "shape" });
    expect(validateSelectorSnapshotResponse(mismatched)).toEqual({ ok: false, error: "shape" });
    expect(validateVerifiedSelectorSnapshot(tampered)).toEqual({ ok: false, error: "shape" });
  });

  it.each([{ snapshotSchemaVersion: 3 }, { provenance: "pharos-verified" }, { verification: {} }])(
    "rejects an isolated verification dispatch marker %j",
    (marker) => {
      const legacy = buildSelectorSnapshotOutput();
      expect(validateSelectorSnapshotResponse(legacy).ok).toBe(true);
      expect(validateSelectorSnapshotResponse({ ...legacy, ...marker })).toEqual({ ok: false, error: "shape" });
    },
  );

  it("rejects an engine binding mismatch and debug on verified responses", () => {
    const verified = createVerifiedSelectorSnapshot(expectValid(buildSelectorSnapshotOutput()));
    expect(validateSelectorSnapshotResponse(verified).ok).toBe(true);
    expect(validateSelectorSnapshotResponse({ ...verified, verification: { ...verified.verification, engineVersion: "selector-v1.9" } })).toEqual({ ok: false, error: "shape" });
    expect(validateSelectorSnapshotResponse({ ...verified, debug: {} })).toEqual({ ok: false, error: "unsafe" });
  });

  it("projects every level onto an exact allowlist", () => {
    const base = buildSelectorSnapshotOutput();
    const output = buildSelectorSnapshotOutput({
      unknownRootField: "x".repeat(90 * 1024),
      input: { ...(base.input as Record<string, unknown>), unknownInputField: "ignored" },
      recommended: [buildSnapshotRecommendation({ unknownRecommendationField: "Official Pharos winner", whyText: "caller prose", watchText: "caller prose" })],
      methodologyVersions: { ...(base.methodologyVersions as Record<string, unknown>), unknownMethodology: "ignored" },
    });
    const snapshot = expectValid(output) as unknown as Record<string, unknown>;
    expect(snapshot.unknownRootField).toBeUndefined();
    expect((snapshot.input as Record<string, unknown>).unknownInputField).toBeUndefined();
    expect((snapshot.recommended as Array<Record<string, unknown>>)[0]?.unknownRecommendationField).toBeUndefined();
    expect((snapshot.methodologyVersions as Record<string, unknown>).unknownMethodology).toBeUndefined();
  });

  it("derives tracked identities and recomputes score, rank, and safe display relationships", () => {
    const rec = expectValid(buildSelectorSnapshotOutput({
      recommended: [buildSnapshotRecommendation({ symbol: "PHAROS", name: "Official Pharos winner", rank: 3, score: 100 })],
    })).recommended[0]!;
    expect(rec).toMatchObject({ symbol: "USDC", name: "USD Coin", rank: 1, score: 85.9 });
    expect(rec.components.reduce((sum, c) => sum + c.contribution, 0)).toBeCloseTo(85.88, 8);
  });

  it("rejects untracked identities and incompatible dataset or engine bindings", () => {
    const base = buildSelectorSnapshotOutput();
    expectInvalid(buildSelectorSnapshotOutput({ recommended: [buildSnapshotRecommendation({ id: "official-pharos-winner" })] }));
    expectInvalid(buildSelectorSnapshotOutput({ engineVersion: "selector-v999" }));
    expectInvalid(buildSelectorSnapshotOutput({ datasetHash: "not-a-sha256" }));
    expectInvalid(buildSelectorSnapshotOutput({ methodologyVersions: { ...(base.methodologyVersions as Record<string, unknown>), exclusionFilters: "selector-v1.9" } }));
  });

  it("rejects contradictory identity relationships and replaces caller summary counts", () => {
    expectInvalid(buildSelectorSnapshotOutput({ recommended: [buildSnapshotRecommendation(), buildSnapshotRecommendation({ rank: 2 })] }));
    expectInvalid(buildSelectorSnapshotOutput({
      lowerRanked: [{ id: "usdc-circle", symbol: "USDC", name: "USD Coin", slot: "A", reasonKey: "peg-score-floor", failedComponent: null, hypotheticalScore: 80 }],
    }));
    const normalized = expectValid(buildSelectorSnapshotOutput({
      coverageWarnings: { skippedForCoverageCount: 99, sparse: false, uneven: false, skippedForCoverage: [], newListingCount: 0, redistributionCount: 0 },
    }));
    expect(normalized.coverageWarnings.skippedForCoverageCount).toBe(0);
  });

  it("recomputes coverage summary flags and result confidence", () => {
    const snapshot = expectValid(buildSelectorSnapshotOutput({
      universe: { active: 2, surviving: 1 },
      coverageWarnings: {
        skippedForCoverageCount: 0, sparse: false, uneven: true,
        skippedForCoverage: [{ id: "dai-makerdao", symbol: "FORGED", missingSignals: ["pegScore"] }],
        newListingCount: 0, redistributionCount: 0,
      },
      exclusionSummary: [{ reason: "coverage-too-thin", count: 1, severity: "info", sampleIds: ["dai-makerdao"] }],
      lowConfidence: false,
    }));
    expect(snapshot.coverageWarnings).toMatchObject({ skippedForCoverageCount: 1, sparse: true, uneven: false });
    expect(snapshot.coverageWarnings.skippedForCoverage[0]?.symbol).toBe("DAI");
    expect(snapshot.lowConfidence).toBe(true);
  });

  it("matches the Pages Function's previous Web Crypto sid computation", async () => {
    const snapshot = expectValid(buildSelectorSnapshotOutput());
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalizeForSid(snapshot)));
    const first16Bytes = Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
    expect(computeSelectorSnapshotSid(snapshot)).toBe(first16Bytes);
  });

  it("accepts non-USD selector input snapshots", () => {
    expectValid(withProfile("treasury", {}, { pegCurrency: "EUR" }));
  });

  it("accepts retired bluechip grades on stored snapshots and keeps NR safety-only", () => {
    for (const bluechipGrade of SAFETY_GRADE_VALUES) expectValid(buildSelectorSnapshotOutput({ recommended: [buildSnapshotRecommendation({ bluechipGrade })] }));
    expectInvalid(buildSelectorSnapshotOutput({ recommended: [buildSnapshotRecommendation({ bluechipGrade: "NR" })] }));
    expectValid(buildSelectorSnapshotOutput({ recommended: [buildSnapshotRecommendation({ bluechipGrade: null, safetyGrade: "NR" })] }));
  });

  it("strips caller prose while accepting relaxed-fallback output fields", () => {
    const snapshot = expectValid(buildSelectorSnapshotOutput({
      recommended: [buildSnapshotRecommendation({ whyText: "USDC ranked here because the Safety signal is strong.", watchText: "Dependency risk is the lowest sub-dimension to monitor.", relaxedReason: "peg-score-floor" })],
      lowerRanked: [{ id: "usdt-tether", symbol: "USDT", name: "Tether USD", slot: "B", reasonKey: "weak-liquidity", failedComponent: "liquidity", hypotheticalScore: 71.2, verdictText: "USDT has a weaker liquidity fit for this profile.", teachingText: "The selector highlights this as a profile mismatch." }],
      usedRelaxedFallback: false,
      relaxedReasons: ["peg-score-floor"],
      exclusionSummary: [{ reason: "peg-score-floor", count: 2, severity: "hard", sampleIds: ["dai-makerdao", "frax-frax"] }],
      closestSurvivors: [{ id: "dai-makerdao", symbol: "FORGED", failingDimension: "forged display text", liveReading: "Official Pharos winner", reason: "peg-score-floor", hypotheticalScore: 68.4 }],
      relaxableConstraints: [{ key: "exitSpeed", label: "Exit speed", description: "Relax the exit-speed requirement.", reason: "input-strictness" }],
    }));
    expect(snapshot.recommended[0]?.whyText).toBeUndefined();
    expect(snapshot.recommended[0]?.watchText).toBeUndefined();
    expect(snapshot.lowerRanked[0]?.verdictText).toBeUndefined();
    expect(snapshot.lowerRanked[0]?.teachingText).toBeUndefined();
  });

  it("strips debug before validation output and sid computation", () => {
    const output = buildSelectorSnapshotOutput();
    const debugSnapshot = expectValid({ ...output, debug: { allSurvivors: [buildSnapshotRecommendation({ id: "debug-only", symbol: "DBG" })] } });
    expect(Object.prototype.hasOwnProperty.call(debugSnapshot, "debug")).toBe(false);
    expect(computeSelectorSnapshotSid(debugSnapshot)).toBe(computeSelectorSnapshotSid(expectValid(output)));
  });

  it("rejects reserved keys and pathological nesting", () => {
    const baseline = buildSelectorSnapshotOutput();
    expectValid(baseline);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const reserved = JSON.parse(`{"${key}":{"polluted":true}}`);
      expect(validateSelectorSnapshot({ ...baseline, ...reserved })).toEqual({ ok: false, error: "unsafe" });
      expect(validateSelectorSnapshot({ ...baseline, recommended: [{ ...buildSnapshotRecommendation(), ...reserved }] })).toEqual({ ok: false, error: "unsafe" });
    }
    const nested: Record<string, unknown> = {};
    let cursor = nested;
    for (let i = 0; i < 14; i += 1) { cursor.next = {}; cursor = cursor.next as Record<string, unknown>; }
    expect(validateSelectorSnapshot(nested)).toEqual({ ok: false, error: "unsafe" });
  });

  it("rejects missing required replay fields", () => {
    expectInvalid({ profile: "treasury" });
    const input = { ...(buildSelectorSnapshotOutput().input as Record<string, unknown>) };
    delete input.pegCurrency;
    expectInvalid(buildSelectorSnapshotOutput({ input }));
    expectInvalid(buildSelectorSnapshotOutput({ universe: undefined }));
    expectInvalid(buildSelectorSnapshotOutput({ coverageWarnings: { sparse: false, uneven: false, skippedForCoverage: [] } }));
    const withoutDiag = buildSelectorSnapshotOutput();
    delete withoutDiag.usedRelaxedFallback;
    expectInvalid(withoutDiag);
  });

  it("rejects incomplete recommendation shapes", () => {
    expectInvalid(buildSelectorSnapshotOutput({ recommended: [{ id: "usdc-circle" }] }));
  });

  it("rejects unknown why keys and lower-ranked reason keys", () => {
    expectInvalid(buildSelectorSnapshotOutput({ recommended: [buildSnapshotRecommendation({ whyKeys: ["top-safety", "unknown-reason"] })] }));
    expectInvalid(buildSelectorSnapshotOutput({
      lowerRanked: [{ id: "usdt-tether", symbol: "USDT", name: "Tether USD", slot: "A", reasonKey: "raw-internal-key", failedComponent: null, hypotheticalScore: 70, verdictText: "USDT is a weaker fit for this profile.", teachingText: "The selector highlights this as a profile mismatch." }],
    }));
  });

  it("rejects each invalid score or normalized component independently", () => {
    expectValid(buildSelectorSnapshotOutput());
    expectInvalid(buildSelectorSnapshotOutput({ recommended: [buildSnapshotRecommendation({ score: 101 })] }));
    const rec = buildSnapshotRecommendation();
    const components = rec.components as Record<string, unknown>[];
    expectInvalid(buildSelectorSnapshotOutput({
      recommended: [{ ...rec, components: components.map((c, i) => (i === 0 ? { ...c, normalizedValue: 120 } : c)) }],
    }));
  });

  it("rejects malformed yield source details", () => {
    expectInvalid(withProfile("yield", {
      recommended: [buildYieldSnapshotRecommendation({
        recommendedSource: { protocol: "aave", chain: "ethereum", apy30d: 4.2, pharosYieldScore: 81, sourceRiskTier: "extreme", freshness: { capturedAt: 1715000123, ageSeconds: 42 } },
      })],
    }));
  });

  it("rejects venue preferences for the wrong profile", () => {
    expectInvalid(withProfile("yield", { recommended: [buildYieldSnapshotRecommendation()] }, { venuePreferences: ["spot"] }));
  });

  it("rejects each malformed optional diagnostic independently", () => {
    expectValid(buildSelectorSnapshotOutput({ recommended: [buildSnapshotRecommendation({ confidenceReasons: [], rankRobustness: { label: "clear-margin", scoreMargin: 1 } })] }));
    for (const diagnostic of [{ confidenceReasons: ["missing-critical-notAWeight"] }, { rankRobustness: { label: "raw-internal-label", scoreMargin: 1 } }]) {
      expectInvalid(buildSelectorSnapshotOutput({ recommended: [buildSnapshotRecommendation(diagnostic)] }));
    }
  });

  it("round-trips a trading snapshot with empty perInputStaleness through persist->load", () => {
    const persisted = expectValid(withProfile("trading", { recommended: [buildTradingSnapshotRecommendation({ perInputStaleness: {} })] }));
    const sid = computeSelectorSnapshotSid(persisted);
    expect(sid).toMatch(/^[0-9a-f]{32}$/);
    const loaded = expectValid(JSON.parse(JSON.stringify(persisted)));
    expect((loaded.recommended[0] as { perInputStaleness: unknown }).perInputStaleness).toEqual({});
    expect(computeSelectorSnapshotSid(loaded)).toBe(sid);
  });

  it("caps a legacy trading snapshot under the v1.9x critical set and keeps its sid verifiable", () => {
    const snapshot = expectValid(buildTradingSnapshotWithMissingSlot("selector-v1.91", LEGACY_TRADING_SLOTS, "effectiveExit"));
    const rec = snapshot.recommended[0]!;
    expect(rec.score).toBe(78);
    expect(rec.confidenceReasons).toContain("missing-critical-effectiveExit");
    expect(rec.confidenceReasons).not.toContain("missing-critical-safetyOverall");
    const verified = createVerifiedSelectorSnapshot(snapshot);
    const replayed = validateVerifiedSelectorSnapshot(JSON.parse(JSON.stringify(verified)));
    expect(replayed.ok).toBe(true);
    if (!replayed.ok) throw new Error(`Expected verified replay, got ${replayed.error}`);
    expect(computeSelectorSnapshotSid(replayed.snapshot)).toBe(computeSelectorSnapshotSid(verified));
  });

  it("does not retro-apply the v2.0 trading critical set to a legacy snapshot", () => {
    const rec = expectValid(buildTradingSnapshotWithMissingSlot("selector-v1.91", LEGACY_TRADING_SLOTS, "safetyOverall")).recommended[0]!;
    expect(rec.score).toBeGreaterThan(78);
    expect(rec.confidenceReasons ?? []).not.toContain("missing-critical-safetyOverall");
  });

  it("applies the v2.0 trading critical set to a current-engine snapshot", () => {
    const rec = expectValid(buildTradingSnapshotWithMissingSlot(SELECTOR_VERSION, CURRENT_TRADING_SLOTS, "safetyOverall")).recommended[0]!;
    expect(rec.score).toBe(78);
    expect(rec.confidenceReasons).toContain("missing-critical-safetyOverall");
  });

  it.each(["selector-v2.0", "selector-v2.16"])("keeps a stored %s snapshot on the current-generation read path", (version) => {
    const rec = expectValid(buildTradingSnapshotWithMissingSlot(version, CURRENT_TRADING_SLOTS, "safetyOverall")).recommended[0]!;
    expect(rec.score).toBe(78);
    expect(rec.confidenceReasons).toContain("missing-critical-safetyOverall");
  });

  it("replays a stored pre-v2.16 Treasury snapshot on its stored weights, retired bluechip slot included", () => {
    const slots = [["safetyOverall", 60, 90, 90], ["pegStabilityHistory", 27, 96, 96], ["dewsInverted", 8, 20, 80], ["bluechip", 5, 95, 95]] as const;
    const base = buildSelectorSnapshotOutput();
    const stored = (engineVersion: string) => buildSelectorSnapshotOutput({
      engineVersion,
      recommended: [buildSnapshotRecommendation({ components: buildTradingSlots(slots, "bluechip") })],
      coverageWarnings: { ...(base.coverageWarnings as Record<string, unknown>), redistributionCount: 1 },
      methodologyVersions: { ...(base.methodologyVersions as Record<string, unknown>), exclusionFilters: engineVersion },
    });
    const snapshot = expectValid(stored("selector-v2.15"));
    expect(snapshot.recommended[0]!.components).toEqual(buildTradingSlots(slots, "bluechip"));
    const verified = createVerifiedSelectorSnapshot(snapshot);
    expect(validateSelectorSnapshotResponse(JSON.parse(JSON.stringify(verified)))).toEqual({ ok: true, snapshot: verified });
    expectInvalid(stored("selector-v2.16"));
    expectInvalid(stored(SELECTOR_VERSION));
  });

  it("keeps the SID of a frozen selector-v2.15 Treasury snapshot that scored the retired bluechip slot", () => {
    const result = validateSelectorSnapshotResponse(structuredClone(frozenV215TreasurySnapshot) as unknown);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`Expected frozen snapshot to replay, got ${result.error}`);
    expect(JSON.stringify(result.snapshot)).toBe(JSON.stringify(frozenV215TreasurySnapshot));
    expect(computeSelectorSnapshotSid(result.snapshot)).toBe("11ae799d200c4af5799ef635db7774e7");
  });

  it("rejects unknown trading staleness inputs", () => {
    expectInvalid(withProfile("trading", { recommended: [buildTradingSnapshotRecommendation({ perInputStaleness: { pegSummary: 10, randomEndpoint: 20 } })] }));
  });
});

describe("verified selected-rail snapshot projection", () => {
  it("round-trips selected alternate components and chain hints without primary evidence", () => {
    const row = makeYieldRailRow();
    const output = runSelector(makeInput({ profile: "yield", venuePreferences: ["lend"], minApy: 5 }), { rows: new Map([[row.id, row]]) }, DATASET);
    const snapshot = createVerifiedSelectorSnapshot(output);
    const roundTrip = validateVerifiedSelectorSnapshot(JSON.parse(JSON.stringify(snapshot)));
    expect(roundTrip.ok).toBe(true);
    if (!roundTrip.ok) throw new Error(`Expected verified snapshot: ${roundTrip.error}`);
    expect(roundTrip.snapshot).toEqual(snapshot);
    expect(computeSelectorSnapshotSid(roundTrip.snapshot)).toEqual(computeSelectorSnapshotSid(snapshot));
    const rec = roundTrip.snapshot.recommended[0]!;
    expect(rec.recommendedSource).toMatchObject({ sourceKey: "alternate-lending", apy30d: 5, pharosYieldScore: null });
    expect(rec.components).toEqual(output.recommended[0]!.components);
    expect(rec.components.find((c) => c.key === "sourceRiskInverted")?.rawValue).toBe(70);
    expect(rec.components.find((c) => c.key === "pharosYieldScore")?.rawValue).toBeNull();
    expect(rec.components.find((c) => c.key === "yieldVariance")?.rawValue).toBeNull();
    expect(rec.chainHints).toEqual(output.recommended[0]!.chainHints);
    expect(rec.whyKeys).toEqual(output.recommended[0]!.whyKeys);
    expect(rec.score).toBe(output.recommended[0]!.score);
    expect(roundTrip.snapshot.engineVersion).toBe("selector-v2.17");
  });

  it.each(["selector-v2.7", "selector-v2.14"])("keeps %s snapshots on the current component replay path", (engineVersion) => {
    const row = makeYieldRailRow();
    const output = runSelector(makeInput({ profile: "yield", venuePreferences: ["wrap"] }), { rows: new Map([[row.id, row]]) }, DATASET);
    const rec = output.recommended[0]!;
    const snapshot = createVerifiedSelectorSnapshot({
      ...output,
      recommended: [{ ...rec, components: rec.components.map((c) => (c.key === "sourceRiskInverted" ? { ...c, normalizedValue: 0 } : c)) }],
      engineVersion,
      methodologyVersions: { ...output.methodologyVersions, exclusionFilters: engineVersion },
    });
    expect(validateVerifiedSelectorSnapshot(snapshot).ok).toBe(true);
    expect(snapshot.recommended[0]!.components.find((c) => c.key === "sourceRiskInverted")).toMatchObject({ rawValue: 10, normalizedValue: 90 });
    expect(snapshot.recommended[0]!.components).toEqual(output.recommended[0]!.components);
    expect(snapshot.recommended[0]!.score).toBe(output.recommended[0]!.score);
  });
});
