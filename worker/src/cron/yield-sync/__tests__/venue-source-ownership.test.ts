import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import type * as TrackedUtilsModule from "@shared/lib/tracked-stablecoin-utils";
import type * as StablecoinRegistryModule from "@shared/lib/stablecoins/registry";

vi.mock("@shared/lib/tracked-stablecoin-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof TrackedUtilsModule>();
  const registry = await vi.importActual<typeof StablecoinRegistryModule>("@shared/lib/stablecoins/registry");
  return {
    ...actual,
    // Small cohort exercising K3 sBOLD hold, Wave 3B custom Tier-1 readers,
    // and Steakhouse EURCV linked-variant projection without walking the full catalog.
    ACTIVE_YIELD_BEARING_STABLECOINS: [
      "sbold-k3-capital",
      "fxsave-f-x-protocol",
      "asusdf-astherus",
      "susd1plus-lorenzo",
      "steakeurcv-steakhouse",
    ].map((id) => registry.TRACKED_META_BY_ID.get(id)!),
  };
});
vi.mock("../sources-optional", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sources-optional")>();

  return {
    ...actual,
    TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID: new Map(),
    STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY: [],
  };
});
vi.mock("../state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state")>();

  return {
    ...actual,
    getPriceDerivedApy: vi.fn(async () => null),
  };
});

import { DAY_SECONDS } from "@shared/lib/time-constants";
import { computeApyFromRate } from "../../yield-helpers";
import { resolveYieldSources } from "../resolve";
import { resolveTrackedYieldSources } from "../resolve-observations";
import { evaluateYieldSourcesCooperative } from "../evaluation";
import { buildYieldSourceRisk } from "../source-risk";
import { getPriceDerivedApy } from "../state";
import type { ResolvedYieldEntry } from "../types";
import { baseEvaluationInput, freshUsdBenchmark } from "../../__tests__/yield-evaluation.test-support";

const START_SEC = 1_783_641_600;

async function resolveOnChain(
  onChainRates: Map<string, { rate: number; sourceObservedAt: number; sourceTvlUsd?: number | null }> = new Map(),
  previousRates: Array<{ stablecoin_id: string; exchange_rate: number; recorded_at: number }> = [],
): Promise<ResolvedYieldEntry[]> {
  const db = previousRates.length > 0
    ? mockD1([{ match: "pharos:yield-sync:tier1-previous-rate", rows: previousRates }])
    : mockD1();
  const { resolved } = await resolveTrackedYieldSources({
    db,
    startSec: START_SEC,
    sevenDaysAgoSec: START_SEC - 7 * DAY_SECONDS,
    onChainRates,
    safetyScores: new Map(),
    riskFreeRates: {
      ...baseEvaluationInput().riskFreeRates,
      USD: freshUsdBenchmark(START_SEC),
      EUR: { ...freshUsdBenchmark(START_SEC), key: "EUR" as const, currency: "EUR" },
    },
  });
  return resolved;
}

async function evaluate(entries: ResolvedYieldEntry[], ids: string[]) {
  return evaluateYieldSourcesCooperative(baseEvaluationInput({
    resolved: entries,
    startSec: START_SEC,
    safetyScores: new Map(ids.map((id) => [id, { score: 80, grade: "B+" }])),
    stablecoinSupplyById: new Map(ids.map((id) => [id, 10_000_000])),
    riskFreeRates: {
      ...baseEvaluationInput().riskFreeRates,
      USD: freshUsdBenchmark(START_SEC),
      EUR: { ...freshUsdBenchmark(START_SEC), key: "EUR" as const, currency: "EUR" },
    },
  }), { yieldToEventLoop: () => Promise.resolve() });
}

function hasSource(entries: ResolvedYieldEntry[], stablecoinId: string, sourceKey: string): boolean {
  return entries.some((entry) => entry.id === stablecoinId && entry.yield?.sourceKey === sourceKey);
}

beforeEach(() => {
  vi.mocked(getPriceDerivedApy).mockClear();
  vi.mocked(getPriceDerivedApy).mockResolvedValue(null);
});

it.each([
  "0x23346b04a7f55b8760e5860aa5a77383d63491cd",
  "0x0000000000000000000000000000000000000001",
])("withholds K3 sBOLD vault %s before projecting it onto BOLD", async (sourcePool) => {
  const startSec = Date.parse("2026-11-26T01:00:00Z") / 1000;
  vi.mocked(getPriceDerivedApy).mockResolvedValue({ apy: 8, sourceObservedAt: startSec, comparisonAnchorObservedAt: startSec - 14 * DAY_SECONDS });
  const { resolved } = await resolveYieldSources({
    db: mockD1(), startSec, sevenDaysAgoSec: startSec - 7 * DAY_SECONDS,
    onChainRates: new Map(), safetyScores: new Map(), safetySnapshotAvailable: true,
    riskFreeRates: baseEvaluationInput().riskFreeRates,
    stablecoinSupplyById: new Map([["bold-liquity", 10_000_000]]), stablecoinSupplyMapState: "ok",
    supplementalCandidates: [{ stablecoinId: "sbold-k3-capital", symbol: "sBOLD", yield: {
      sourceKey: `protocol-api:k3:ethereum:${sourcePool}`, currentApy: 8, apyBase: 8, apyReward: null, sourcePool,
      exchangeRate: null, sourceTvlUsd: 2_000_000, dataSource: "protocol-api", yieldType: "lending-vault",
    } }],
  });
  expect(getPriceDerivedApy).toHaveBeenCalledWith(expect.anything(), "sbold-k3-capital", undefined);
  expect(resolved.some(({ id, yield: source }) =>
    source && (id === "sbold-k3-capital" || source.sourceKey.includes("linked-variant:sbold-k3-capital:"))
  )).toBe(false);
});

describe("Wave 3B custom Tier-1 readers and linked variants", () => {
  it("preserves unavailable venue TVL and reviewed venue attribution on custom Tier-1 readers", async () => {
    const rates = new Map([
      ["fxsave-f-x-protocol", { sourceObservedAt: START_SEC, rate: 1.135097512685157128, sourceTvlUsd: null }],
      ["asusdf-astherus", { sourceObservedAt: START_SEC, rate: 1.07324500978628294 }],
      ["susd1plus-lorenzo", { sourceObservedAt: START_SEC, rate: 1.03559329 }],
    ]);
    const previousRates = [
      { stablecoin_id: "fxsave-f-x-protocol", exchange_rate: 1.1348705, recorded_at: START_SEC - 7 * DAY_SECONDS },
      { stablecoin_id: "asusdf-astherus", exchange_rate: 1.0731, recorded_at: START_SEC - 7 * DAY_SECONDS },
      { stablecoin_id: "susd1plus-lorenzo", exchange_rate: 1.0354, recorded_at: START_SEC - 7 * DAY_SECONDS },
    ];
    const resolved = await resolveOnChain(rates, previousRates);

    // Readers without native on-chain USD TVL keep venue TVL unavailable, never zero.
    for (const [id, rate, previous] of [
      ["fxsave-f-x-protocol", 1.135097512685157128, 1.1348705],
      ["asusdf-astherus", 1.07324500978628294, 1.0731],
      ["susd1plus-lorenzo", 1.03559329, 1.0354],
    ] as const) {
      expect(resolved.find((entry) => entry.id === id && entry.yield?.dataSource === "onchain")?.yield, id)
        .toMatchObject({
          exchangeRate: rate,
          currentApy: computeApyFromRate(rate, previous, 7),
          sourceTvlUsd: null,
          sourcePool: null,
        });
    }

    // A measured on-chain row exists for fxsave, so price-derived fallback is not consulted.
    expect(vi.mocked(getPriceDerivedApy).mock.calls.some(([, calledId]) => calledId === "fxsave-f-x-protocol")).toBe(false);

    // Rows must retain their reviewed venue attribution rather than dropping
    // to unknown / PYS-neutral.
    const evaluated = (await evaluate(resolved, ["fxsave-f-x-protocol"])).evaluatedSources;
    const fxsaveSource = evaluated.find((s) => s.id === "fxsave-f-x-protocol" && s.dataSource === "onchain")!;
    expect(buildYieldSourceRisk({ source: fxsaveSource, provenance: { sourceAgeSeconds: 300 }, isBest: true }))
      .toMatchObject({ venueProtocol: "fx-protocol", venueRiskTier: "medium" });
  });

  it("lists the Steakhouse EURCV vault once under EURCV", async () => {
    const parent = "eurcv-societe-generale-forge";
    const { resolved } = await resolveYieldSources({
      db: mockD1([{ match: "pharos:yield-sync:tier1-previous-rate",
        rows: [{ stablecoin_id: "steakeurcv-steakhouse", exchange_rate: 1.02, recorded_at: START_SEC - 7 * DAY_SECONDS }] }]),
      startSec: START_SEC, sevenDaysAgoSec: START_SEC - 7 * DAY_SECONDS,
      onChainRates: new Map([["steakeurcv-steakhouse", { rate: 1.020578, sourceObservedAt: START_SEC, sourceTvlUsd: 164_730_639 }]]),
      safetyScores: new Map([[parent, { score: 70, grade: "B" }]]), safetySnapshotAvailable: true, riskFreeRates: baseEvaluationInput().riskFreeRates,
      stablecoinSupplyById: new Map([[parent, 400_000_000]]), stablecoinSupplyMapState: "ok",
    });
    expect(resolved.flatMap(({ id, yield: source }) => id === parent ? [source?.sourceKey] : [])).toEqual(["linked-variant:steakeurcv-steakhouse:onchain:steakeurcv-steakhouse"]);
    expect(hasSource(resolved, "steakeurcv-steakhouse", "onchain:steakeurcv-steakhouse")).toBe(true);
  });
});
