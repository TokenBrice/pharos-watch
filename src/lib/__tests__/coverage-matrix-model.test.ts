import { describe, expect, it } from "vitest";
import complianceAsset from "@shared/data/stablecoins/coins.compliance.generated.json";
import type { StablecoinClientMeta } from "@shared/types/stablecoin-client-meta";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import {
  buildCoverageMatrixModel,
  type CoverageMatrixModelInput,
  type CoverageMatrixQueryKey,
} from "@/lib/coverage-matrix-model";
import { makeReportCardsV9Response, makeV9Card } from "@/test/fixtures/safety-score-v9";
import { makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { makeChainGapGuard } from "@shared/test-utils/stablecoin";

/**
 * Field-checked partial: a renamed or reshaped production field fails to
 * compile here instead of silently arriving as `undefined` (TS10-06).
 */
type DeepPartial<T> = T extends readonly (infer U)[]
  ? DeepPartial<U>[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

type QueryPayload<K extends CoverageMatrixQueryKey> = NonNullable<CoverageMatrixModelInput[K]["data"]>;

type MatrixInputOverrides = {
  [K in CoverageMatrixQueryKey]?: DeepPartial<QueryPayload<K>>;
} & {
  activeStablecoins?: readonly StablecoinClientMeta[];
  errors?: Partial<Record<CoverageMatrixQueryKey, unknown>>;
};

const DEFAULT_PAYLOADS: { [K in CoverageMatrixQueryKey]: DeepPartial<QueryPayload<K>> } = {
  stablecoins: { peggedAssets: [] },
  pegSummary: { summary: {}, coins: [] },
  dexLiquidity: {},
  redemptionBackstops: { coins: {} },
  yieldRankings: { rankings: [] },
  mintBurnFlows: { gauge: {}, hourly: [], coins: [] },
  reportCards: makeReportCardsV9Response({ cards: [] }),
};

function makeMatrixInput({ activeStablecoins, errors, ...payloads }: MatrixInputOverrides = {}): CoverageMatrixModelInput {
  const resources = Object.fromEntries(
    (Object.keys(DEFAULT_PAYLOADS) as CoverageMatrixQueryKey[]).map((key) => {
      const error = errors?.[key] ?? null;
      return [
        key,
        {
          data: error ? undefined : (payloads[key] ?? DEFAULT_PAYLOADS[key]),
          dataUpdatedAt: 7,
          error,
          meta: { updatedAt: 7, ageSeconds: 0, status: "fresh" as const },
        },
      ];
    }),
  ) as unknown as CoverageMatrixModelInput;
  return activeStablecoins ? { ...resources, activeStablecoins } : resources;
}

function trackedMeta(id: string): StablecoinClientMeta {
  const meta = CLIENT_TRACKED_META_BY_ID.get(id);
  if (!meta) throw new Error(`untracked stablecoin fixture: ${id}`);
  return meta;
}

const tracked = (...ids: string[]) => ids.map(trackedMeta);
const matrix = (overrides?: MatrixInputOverrides) => buildCoverageMatrixModel(makeMatrixInput(overrides));
const cards = (...cards: ReturnType<typeof makeReportCardsV9Response>["cards"]) =>
  makeReportCardsV9Response({ cards });

const assets = (...peggedAssets: NonNullable<DeepPartial<QueryPayload<"stablecoins">>["peggedAssets"]>) => ({ peggedAssets });
const usdAsset = (id: string, peggedUSD: number) => ({ id, circulating: { peggedUSD } });
const usdcAsset = (peggedUSD: number) => ({ ...usdAsset("usdc-circle", peggedUSD), name: "USD Coin", symbol: "USDC" });
const usdcSources = () => ({ id: "usdc-circle", consensusSources: ["CoinGecko", "DefiLlama", "Pyth"] });
const usdcCoverage = () => ({
  dexLiquidity: { "usdc-circle": { coverageClass: "primary" as const } },
  yieldRankings: { rankings: [{ id: "usdc-circle" }] },
  mintBurnFlows: { gauge: {}, hourly: [], coins: [{ stablecoinId: "usdc-circle", coverage: { status: "full" as const } }] },
  reportCards: cards(makeV9Card({ id: "usdc-circle", score: 90 })),
});

const featureSummary = (model: ReturnType<typeof matrix>, key: string) =>
  model.featureSummaries.find((summary) => summary.feature.key === key);
const supplyFor = (ids: readonly string[], cap: number) => assets(...ids.map((id) => usdAsset(id, cap)));

describe("buildCoverageMatrixModel", () => {
  it("preserves published safety membership and excludes technical gaps from known reach", () => {
    const ids = ["usdc-circle", "usdt-tether", "dai-makerdao", "lusd-liquity"];
    const input = makeMatrixInput({
      activeStablecoins: ids.map(trackedMeta),
      stablecoins: supplyFor(ids, 100),
      reportCards: cards(
        makeV9Card({ id: ids[0], score: 0, ratingStatus: "rated" }),
        makeV9Card({ id: ids[1], score: null, ratingStatus: "not-rated" }),
        makeReportCardsV9PipelineGapCard("control", "A", { id: ids[2] }),
      ),
    });
    const model = buildCoverageMatrixModel(input);
    expect(model.rows.map((row) => row.statuses.safety.kind)).toEqual(["rated", "nr", "data-unavailable", "data-unavailable"]);
    expect(model.rows[2].statuses.safety.detail).toContain("single-pillar-pipeline-gap");
    expect(featureSummary(model, "safety")).toMatchObject({
      availableCount: 1, totalCount: 2, coveragePct: 50, mcapSharePct: 50,
      breakdown: [
        { key: "rated", label: "rated", count: 1 },
        { key: "nr", label: "NR", count: 1 },
        { key: "data-unavailable", label: "data n/a", count: 2 },
      ],
    });
    input.reportCards = { data: undefined, dataUpdatedAt: 0, error: new Error("unavailable"), meta: null };
    const unavailable = buildCoverageMatrixModel(input);
    expect(unavailable.rows.every((row) => row.statuses.safety.kind === "data-unavailable")).toBe(true);
    expect(featureSummary(unavailable, "safety")).toMatchObject({
      availableCount: 0, totalCount: 0, coveragePct: null, mcapSharePct: null,
    });
    expect(featureSummary(unavailable, "reserves")).toMatchObject({
      availableCount: 0,
      totalCount: 0,
      coveragePct: null,
      marketCapComplete: false,
      breakdown: expect.arrayContaining([
        { key: "data-unavailable", label: "data n/a", count: ids.length },
      ]),
    });

    // Tokenized funds resolve to not-graded and are excluded from Safety count and market-cap denominators.
    const fundModel = matrix({
      activeStablecoins: tracked("usdc-circle", "buidl-blackrock"),
      stablecoins: assets(usdAsset("usdc-circle", 100), usdAsset("buidl-blackrock", 900)),
      reportCards: cards(
        makeV9Card({ id: "usdc-circle", score: 85, ratingStatus: "rated" }),
        makeV9Card({ id: "buidl-blackrock", score: null, ratingStatus: "not-rated", reasonCodes: ["tokenized-fund-not-graded"] }),
      ),
    });
    expect(fundModel.rows.map((row) => row.statuses.safety.kind)).toEqual(["rated", "not-graded"]);
    expect(featureSummary(fundModel, "safety")).toMatchObject({
      availableCount: 1, totalCount: 1, coveragePct: 100, mcapSharePct: 100, marketCapComplete: false,
      coverageLabel: "100% of gradable coins",
      breakdown: expect.arrayContaining([{ key: "not-graded", label: "not graded", count: 1 }]),
    });
  });

  it("joins compliance profiles onto compact registry rows and aggregates assessed coverage", () => {
    const model = matrix({
      stablecoins: assets(usdAsset("usdc-circle", 1_000)),
    });
    const profiles = new Map(complianceAsset.map((entry) => [entry.id, entry]));

    for (const key of ["mica", "genius"] as const) {
      const assessedRows = model.rows.filter((row) => profiles.get(row.id)?.[key]);
      expect(assessedRows.length).toBeGreaterThan(0);
      for (const row of model.rows) {
        const profile = profiles.get(row.id);
        const expectedKind = key === "mica" ? profile?.mica?.status : profile?.genius?.authorizationStatus;
        expect(row.statuses[key].kind, `${row.id}: ${key}`).toBe(expectedKind ?? "unassessed");
        expect(row.statuses[key].available).toBe(expectedKind !== undefined);
      }
      expect(featureSummary(model, key)).toMatchObject({
        availableCount: assessedRows.length,
        totalCount: model.rows.length,
        coveragePct: (assessedRows.length / model.rows.length) * 100,
        mcapSharePct: 100,
      });
    }
  });

  it("builds the pure coverage matrix model from query snapshots", () => {
    const model = matrix({
      stablecoins: assets(usdcAsset(1_000)),
      pegSummary: {
        summary: {},
        coins: [
          { ...usdcSources(), priceConfidence: "high" },
        ],
      },
      ...usdcCoverage(),
      activeStablecoins: tracked("usdc-circle"),
    });

    expect(model.rows).toHaveLength(1);
    expect(model.rows[0]).toMatchObject({
      id: "usdc-circle",
      marketCapUsd: 1_000,
      statuses: {
        dependency: {
          kind: "resolved-none",
          available: true,
        },
        mintAuthority: {
          kind: "issuer-or-backend-mint",
          available: true,
        },
      },
    });
    expect(model.sourceDepthProgress).toMatchObject({
      totalCount: 1,
      atTargetCount: 1,
      exactTwoCount: 0,
      belowTargetCount: 0,
    });
    expect(model.pricingSources).toEqual([
      { name: "CoinGecko", count: 1 },
      { name: "DefiLlama", count: 1 },
      { name: "Pyth", count: 1 },
    ]);
    expect(model.unavailableFeatures).toEqual([]);
    expect(model.isInitialDataLoading).toBe(false);
    expect(model.isStablecoinDataUnavailable).toBe(false);
    expect(model.dataAsOfMs).toBe(7_000);
    expect(model.staleQueries.every((query) => query.hasData)).toBe(true);
  });

  it("uses reviewed FreezeWatch status before stale V9 freeze exposure", () => {
    const model = matrix({
      stablecoins: {
        peggedAssets: [
          { id: "lusd-liquity", name: "Liquity USD", symbol: "LUSD", circulating: { peggedUSD: 1_000 } },
        ],
      },
      reportCards: cards(
        makeV9Card({
          id: "lusd-liquity",
          accessPosture: { ...makeV9Card().accessPosture, freezeExposure: "possible" },
        }),
      ),
      activeStablecoins: tracked("lusd-liquity"),
    });

    expect(model.rows[0]?.statuses.blacklist.kind).toBe("no");
  });

  it("uses published V9 live-reserve provenance for the reserve headline", () => {
    const model = matrix({
      reportCards: cards(makeV9Card({ id: "usdt-tether", backingFromLiveReserves: true })),
      activeStablecoins: tracked("usdt-tether"),
    });

    expect(model.rows[0]?.statuses.reserves.kind).toBe("live");
    expect(featureSummary(model, "reserves")).toMatchObject({
      availableCount: 1,
      totalCount: 1,
      coveragePct: 100,
    });
  });

  it("classifies dependency-map roles from live report-card graph edges", () => {
    const model = matrix({
      reportCards: cards(
        makeV9Card({ id: "usdc-circle", score: 90 }),
        makeV9Card({
          id: "dai-makerdao",
          score: 80,
          dependencies: {
            serial: [{ upstreamAssetId: "usdc-circle", score: 90, ratingStatus: 90 === null ? "not-rated" as const : "rated" as const, partialEvidence: null, causeGapRefs: [], limitedEvidenceCauses: 90 === null ? ["U" as const] : [], blocked: false }],
            basket: [],
            cycleBlocked: false,
            reasonCodes: [],
          },
        }),
        makeV9Card({
          id: "usdt-tether",
          score: 85,
          dependencies: {
            serial: [],
            basket: [{ upstreamAssetId: "untracked", weight: 0.2, score: null, ratingStatus: null === null ? "not-rated" as const : "rated" as const, partialEvidence: null, causeGapRefs: [], limitedEvidenceCauses: null === null ? ["U" as const] : [], boundedUnknown: true }],
            cycleBlocked: false,
            reasonCodes: [],
          },
        }),
      ),
      activeStablecoins: [
        trackedMeta("usdc-circle"),
        { ...trackedMeta("dai-makerdao"), hasAuthoredDependencyEvidence: true },
        { ...trackedMeta("usdt-tether"), hasAuthoredDependencyEvidence: true },
      ],
    });

    const dependencyKindById = new Map(model.rows.map((row) => [row.id, row.statuses.dependency.kind]));
    expect(dependencyKindById.get("usdc-circle")).toBe("upstream");
    expect(dependencyKindById.get("dai-makerdao")).toBe("dependent");
    expect(dependencyKindById.get("usdt-tether")).toBe("unmapped-gap");
  });

  it("distinguishes authored evidence gaps from resolved coins with no dependencies", () => {
    const model = matrix({
      reportCards: cards(makeV9Card({ id: "usdc-circle", score: 90 }), makeV9Card({ id: "usdt-tether", score: 85 })),
      activeStablecoins: [
        { ...trackedMeta("usdc-circle"), hasAuthoredDependencyEvidence: true },
        { ...trackedMeta("usdt-tether"), hasAuthoredDependencyEvidence: false },
      ],
    });

    expect(model.rows.find((row) => row.id === "usdc-circle")?.statuses.dependency).toMatchObject({
      kind: "unmapped-gap",
      label: "Gap",
      available: false,
    });
    expect(model.rows.find((row) => row.id === "usdt-tether")?.statuses.dependency).toMatchObject({
      kind: "resolved-none",
      label: "No deps",
      available: true,
    });
    expect(featureSummary(model, "dependency")?.breakdown)
      .toContainEqual({ key: "gaps", label: "gaps", count: 1 });
  });

  it("joins published coverage reasons even when authored evidence is absent", () => {
    const model = matrix({
      reportCards: cards(
        makeV9Card({
  id: "usdc-circle",
  score: 90,
  dependencyCoverage: [{
    upstreamLabel: "Unverified reserve token",
    upstreamAssetId: null,
    share: null,
    reason: "unreviewed-dependency-relationships",
    sourceAsOf: null,
    identityVerified: false,
  }],
}),
      ),
      activeStablecoins: [{ ...trackedMeta("usdc-circle"), hasAuthoredDependencyEvidence: false }],
    });
    const status = model.rows[0].statuses.dependency;
    expect(status.kind).toBe("unmapped-gap");
    expect(status.detail).toContain("unreviewed-dependency-relationships");
  });

  it("does not claim dependency evidence for an asset absent from the publication", () => {
    const model = matrix({
      reportCards: cards(makeV9Card({ id: "usdc-circle", score: 90 })),
      activeStablecoins: [
        trackedMeta("usdc-circle"),
        { ...trackedMeta("usdt-tether"), hasAuthoredDependencyEvidence: false },
      ],
    });
    const status = model.rows.find((row) => row.id === "usdt-tether")!.statuses.dependency;
    expect(status.kind).toBe("unmapped-gap");
    expect(status.detail).toBe("No live dependency-map edge was resolved.");
    expect(status.detail).not.toContain("Dependency evidence exists");
  });

  it("selects widest/narrowest/mostConcentrated features consistently with featureSummaries", () => {
    const model = matrix({
      stablecoins: assets(
        usdcAsset(5_000),
        { id: "dai-makerdao", name: "Dai", symbol: "DAI", circulating: { peggedUSD: 2_000 } },
        { id: "usdt-tether", name: "Tether", symbol: "USDT", circulating: { peggedUSD: 1_000 } },
      ),
      pegSummary: {
        summary: {},
        coins: [
          { ...usdcSources(), priceConfidence: "high" },
          { id: "dai-makerdao", consensusSources: ["CoinGecko"], priceConfidence: "low" },
        ],
      },
      ...usdcCoverage(),
      activeStablecoins: tracked("usdc-circle", "dai-makerdao", "usdt-tether"),
    });

    const summaries = model.featureSummaries;
    const knownSummaries = summaries.filter((summary) => summary.coveragePct != null);
    const concentration = (s: (typeof summaries)[number]) => (s.mcapSharePct ?? 0) - (s.coveragePct ?? 0);

    expect(model.widestFeature?.coveragePct).toBe(Math.max(...knownSummaries.map((s) => s.coveragePct ?? 0)));
    expect(model.narrowestFeature?.coveragePct).toBe(Math.min(...knownSummaries.map((s) => s.coveragePct ?? 0)));
    expect(concentration(model.mostConcentratedFeature!)).toBe(Math.max(...summaries.map(concentration)));
  });

  it("marks coins absent from the stablecoins payload as market-cap unavailable, not $0", () => {
    const model = matrix({
      stablecoins: assets(usdAsset("usdc-circle", 1_000)),
      activeStablecoins: tracked("usdc-circle", "dai-makerdao"),
    });

    expect(model.rows.find((row) => row.id === "usdc-circle")).toMatchObject({
      marketCapUsd: 1_000,
      marketCapAvailable: true,
    });
    expect(model.rows.find((row) => row.id === "dai-makerdao")).toMatchObject({
      marketCapUsd: 0,
      marketCapAvailable: false,
    });
  });

  it("admits only complete supply amounts into cap numerators, denominators and source depth", () => {
    const sources = (id: string) => ({ id, consensusSources: ["a", "b", "c"] });
    const model = matrix({
      activeStablecoins: tracked("usdc-circle", "dai-makerdao", "usdt-tether"),
      stablecoins: assets(
        usdAsset("usdc-circle", 500),
        // Sub-materiality gap: the amount is complete even though changes across it are withheld.
        { ...usdAsset("dai-makerdao", 300), supplyChainGuard: makeChainGapGuard() },
        // Published partial-chain remainder: a bounded subtotal, not the asset's cap.
        { ...usdAsset("usdt-tether", 1_000), supplyChainGuard: makeChainGapGuard(true) },
      ),
      pegSummary: { coins: [sources("usdc-circle"), sources("dai-makerdao"), sources("usdt-tether")] },
    });

    expect(model.rows.map(({ id, marketCapUsd, marketCapAvailable }) => ({ id, marketCapUsd, marketCapAvailable }))).toEqual([
      { id: "usdc-circle", marketCapUsd: 500, marketCapAvailable: true },
      { id: "dai-makerdao", marketCapUsd: 300, marketCapAvailable: true },
      { id: "usdt-tether", marketCapUsd: 0, marketCapAvailable: false },
    ]);
    expect(featureSummary(model, "price")).toMatchObject({
      availableCount: 3,
      totalCount: 3,
      coveredMcapUsd: 800,
      marketCapObservedCount: 2,
      marketCapComplete: false,
      mcapSharePct: 100,
    });
    expect(featureSummary(model, "price")?.shareLabel).toContain("(known market cap)");
    expect(model.sourceDepthProgress).toMatchObject({ totalCount: 3, atTargetCount: 3, marketCapComplete: false, atTargetMcapPct: 100 });
  });

  it("marks redemption coverage as Data n/a when the redemption feed is unavailable", () => {
    const error = new Error("redemption feed unavailable");
    const model = matrix({
      stablecoins: assets(usdcAsset(1_000)),
      reportCards: { cards: [], dependencyGraph: { edges: [] } },
      errors: { redemptionBackstops: error },
      activeStablecoins: tracked("usdc-circle"),
    });

    expect(model.rows[0].statuses.redemption).toMatchObject({
      kind: "data-unavailable",
      label: "Data n/a",
      available: false,
    });
    expect(model.unavailableFeatures).toEqual(["redemption"]);
    expect(featureSummary(model, "redemption")?.coveragePct).toBeNull();
    expect(model.narrowestFeature?.feature.key).not.toBe("redemption");
    expect(model.isInitialDataLoading).toBe(false);
    expect(model.staleQueries.find((query) => query.preset === "redemptionBackstops")).toMatchObject({
      error,
      hasData: false,
    });
  });

  it("keeps impaired redemption rows out of strong coverage", () => {
    const model = matrix({
      stablecoins: assets(usdcAsset(1_000)),
      redemptionBackstops: {
        coins: {
          "usdc-circle": {
            stablecoinId: "usdc-circle",
            resolutionState: "resolved",
            routeStatus: "paused",
            routeStatusReason: "Issuer paused primary redemption while reserves are reconciled.",
            routeFamily: "offchain-issuer",
            modelConfidence: "medium",
            capacitySemantics: "immediate-bounded",
            score: 65,
          },
        },
      },
      reportCards: { cards: [], dependencyGraph: { edges: [] } },
      activeStablecoins: tracked("usdc-circle"),
    });

    expect(model.rows[0].statuses.redemption).toMatchObject({
      kind: "impaired",
      label: "Impaired",
      available: false,
      detail: "Issuer paused primary redemption while reserves are reconciled.",
    });
    const redemptionSummary = featureSummary(model, "redemption");
    expect(redemptionSummary).toMatchObject({
      availableCount: 0,
      coveragePct: 0,
    });
    expect(redemptionSummary?.breakdown.find((item) => item.key === "impaired")).toMatchObject({
      label: "impaired",
      count: 1,
    });
  });

  it.each([
    { sources: undefined, total: 0, below: 0, exactTwo: 0, atTarget: 0, pct: null },
    { sources: [], total: 1, below: 1, exactTwo: 0, atTarget: 0, pct: 0 },
    { sources: ["CoinGecko", "DefiLlama"], total: 1, below: 1, exactTwo: 1, atTarget: 0, pct: 0 },
    { sources: ["CoinGecko", "DefiLlama", "Pyth"], total: 1, below: 0, exactTwo: 0, atTarget: 1, pct: 100 },
  ])("counts source depth only when observed: $sources", ({ sources, total, below, exactTwo, atTarget, pct }) => {
    const model = matrix({
      activeStablecoins: tracked("usdc-circle"),
      stablecoins: assets(usdAsset("usdc-circle", 100)),
      pegSummary: { coins: [{ id: "usdc-circle", consensusSources: sources }] },
    });
    expect(model.sourceDepthProgress).toMatchObject({
      totalCount: total, belowTargetCount: below, exactTwoCount: exactTwo,
      atTargetCount: atTarget, atTargetPct: pct, atTargetMcapPct: pct,
    });
  });

  it("cannot name a cap-skew winner without any observed cap shares", () => {
    const model = matrix({
      activeStablecoins: tracked("usdc-circle"),
      pegSummary: { coins: [{ id: "usdc-circle", consensusSources: ["CoinGecko", "DefiLlama", "Pyth"] }] },
    });
    expect(model.featureSummaries.every((summary) => summary.mcapSharePct == null)).toBe(true);
    expect(model.mostConcentratedFeature).toBeNull();
    expect(model.widestFeature).not.toBeNull();
    expect(model.narrowestFeature).not.toBeNull();
  });

  it("selects cap skew only from measured candidates in a mixed availability universe", () => {
    const model = matrix({
      activeStablecoins: tracked("usdc-circle", "dai-makerdao"),
      stablecoins: assets(usdAsset("usdc-circle", 100)),
      pegSummary: { coins: [{ id: "usdc-circle", consensusSources: ["CoinGecko", "DefiLlama", "Pyth"] }] },
      errors: { dexLiquidity: new Error("DEX unavailable") },
    });
    expect(model.featureSummaries.some((summary) => summary.mcapSharePct == null)).toBe(true);
    expect(model.mostConcentratedFeature?.mcapSharePct).not.toBeNull();
    const measured = model.featureSummaries.filter((summary) => summary.coveragePct != null && summary.mcapSharePct != null);
    expect(model.mostConcentratedFeature!.mcapSharePct! - model.mostConcentratedFeature!.coveragePct!).toBe(
      Math.max(...measured.map((summary) => summary.mcapSharePct! - summary.coveragePct!)),
    );
  });

  it("excludes unavailable and NAV-only prices from source-depth denominators", () => {
    const coin = trackedMeta("usdc-circle");
    const stablecoins = assets(usdAsset(coin.id, 1_000));

    const unavailable = matrix({ stablecoins, errors: { pegSummary: new Error("price outage") }, activeStablecoins: [coin] });
    expect(unavailable.sourceDepthProgress).toMatchObject({
      totalCount: 0,
      atTargetCount: 0,
      belowTargetCount: 0,
      atTargetPct: null,
      atTargetMcapPct: null,
    });

    const navOnly = matrix({
      stablecoins,
      activeStablecoins: [{ ...coin, flags: { ...coin.flags, navToken: true } }],
    });
    expect(navOnly.sourceDepthProgress).toMatchObject({
      totalCount: 0,
      belowTargetCount: 0,
      atTargetPct: null,
      atTargetMcapPct: null,
    });
  });

  it("publishes the same Price denominator in the snapshot row and source-depth tile", () => {
    const ids = ["usdc-circle", "dai-makerdao", "usdt-tether", "lusd-liquity", "susdt-spark"];
    const model = matrix({
      activeStablecoins: ids.map(trackedMeta),
      stablecoins: assets(
        usdAsset("usdc-circle", 500),
        usdAsset("dai-makerdao", 300),
        usdAsset("usdt-tether", 1_000),
        usdAsset("lusd-liquity", 100),
        usdAsset("susdt-spark", 5_000),
      ),
      pegSummary: {
        coins: [
          { id: "usdc-circle", consensusSources: ["a", "b", "c"] },
          { id: "dai-makerdao", consensusSources: ["a"] },
          { id: "usdt-tether" },
        ],
      },
    });

    const priceSummary = featureSummary(model, "price");
    expect(priceSummary).toMatchObject({
      availableCount: 1,
      totalCount: 3,
      mcapSharePct: (500 / 900) * 100,
    });
    expect(priceSummary?.coveragePct).toBeCloseTo(100 / 3, 10);
    // Two known rows sit outside the shared denominator, so both the Price row
    // and the tile qualify their cap share as known market cap.
    expect(priceSummary?.marketCapComplete).toBe(false);
    expect(model.sourceDepthProgress).toMatchObject({
      totalCount: 3,
      atTargetCount: 1,
      belowTargetCount: 2,
      marketCapComplete: false,
      atTargetMcapPct: (500 / 900) * 100,
    });
  });

  it("treats a flagged current-price failure as uncovered at zero source depth", () => {
    const model = matrix({
      activeStablecoins: tracked("usdc-circle"),
      stablecoins: assets(usdAsset("usdc-circle", 100)),
      pegSummary: {
        coins: [{ id: "usdc-circle", consensusSources: ["a", "b", "c"], currentPriceUnavailable: true }],
      },
    });

    expect(model.rows[0].statuses.price).toMatchObject({
      kind: "missing",
      available: false,
      detail: "No observed market price is available for this asset.",
    });
    expect(model.rows[0].statuses.price.sourceCount).toBeUndefined();
    expect(model.sourceDepthProgress).toMatchObject({
      totalCount: 1,
      atTargetCount: 0,
      belowTargetCount: 1,
      atTargetPct: 0,
      atTargetMcapPct: 0,
    });
    expect(featureSummary(model, "price")).toMatchObject({
      availableCount: 0,
      totalCount: 1,
      coveragePct: 0,
    });
  });
});
