import { describe, expect, it } from "vitest";
import { resolveYieldSourceUrl } from "../yield-source-links";
import { LENDING_PROTOCOL_ALLOWLIST, LENDING_PROTOCOL_LABELS } from "../yield-config/yield-config-lending-protocols";
import { resolveYieldRowSafety } from "@shared/lib/yield-opportunity-risk";
import { classifyYieldSourceFreshness, qualifyYieldEvidence, scoreYieldPys } from "../yield-ranking-helpers";
import { makeYieldRanking } from "@shared/test-utils/yield-ranking-fixtures";
import { buildYieldRankChangeAttribution } from "../yield-rank-attribution";

// DL pool UUIDs are assembled so fixture literals don't read as secrets.
const djedLiqwidPool = ["4a0746b8", "61f7", "40b2", "9378", "80e902aec4f9"].join("-");
const apyusdKaminoPool = ["675dcb0e", "d8d7", "5930", "93d6", "ccde2777466c"].join("-");

describe("resolveYieldSourceUrl", () => {
  it("prefers curated protocol links for discovered lending sources", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "lusd-liquity",
        sourceKey: "aave-v3:lusd",
        yieldSource: "Aave v3",
      }),
    ).toBe("https://app.aave.com/");
  });

  it("falls back to an app link from stablecoin metadata when present", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "sdusd-dtrinity",
        sourceKey: "pool-dstake",
        yieldSource: "dTRINITY dStake (sdUSD)",
      }),
    ).toBe("https://app.dtrinity.org/");
  });

  it("links a pinned native DL pool to its issuer rather than DeFiLlama", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "susde-ethena",
        sourceKey: "66985a81-9c51-46ca-9977-42b4fe7bc6df",
        yieldSource: "Ethena staking (sUSDe)",
      }),
    ).toBe("https://ethena.fi/");
  });

  it("links a discovered DL lending pool to its venue rather than DeFiLlama", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "djed-coti",
        sourceKey: djedLiqwidPool,
        yieldSource: "Liqwid",
        venueProtocol: "liqwid",
      }),
    ).toBe("https://app.liqwid.finance/");
  });

  it("names a DL pool's venue by its project before the row label", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "apyusd-apyx",
        sourceKey: apyusdKaminoPool,
        yieldSource: "Apyx apyUSD vault",
        venueProtocol: "kamino-lend",
      }),
    ).toBe("https://app.kamino.finance/");
  });

  it("keeps an unmapped DL venue on DeFiLlama instead of the issuer app", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "usdc-circle",
        sourceKey: djedLiqwidPool,
        yieldSource: "Unmapped venue",
        venueProtocol: "unmapped-venue",
      }),
    ).toBe(`https://defillama.com/yields/pool/${djedLiqwidPool}`);
  });

  it("ignores inherited object keys as venue or label names", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "nonexistent-coin",
        sourceKey: djedLiqwidPool,
        yieldSource: "constructor",
        venueProtocol: "__proto__",
      }),
    ).toBe(`https://defillama.com/yields/pool/${djedLiqwidPool}`);
  });

  it("returns null when no curated link and no metadata link exists", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "nonexistent-coin",
        sourceKey: "unknown-pool",
        yieldSource: "Unknown Protocol",
      }),
    ).toBeNull();
  });

  it("matches prefixed protocol labels before falling back to coin metadata", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "usdc-circle",
        sourceKey: "protocol-api:morpho-vault:ethereum:0xabc",
        yieldSource: "Morpho: Gauntlet USDC Prime",
      }),
    ).toBe("https://app.morpho.org/");
  });

  it("matches chain-qualified labels emitted by chain-aware source keys", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "usdc-circle",
        sourceKey: "aave-v3-onchain:base",
        yieldSource: "Aave v3 (base)",
      }),
    ).toBe("https://app.aave.com/");
  });

  it("preserves a structured linked alternative's child-owned source link", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "usde-ethena",
        sourceKey: "linked-variant:srusde-strata:structured-wrapper",
        yieldSource: "Strata senior USDe tranche",
      }),
    ).toBe("https://strata.markets");
  });

  it("does not trust a linked child that is unrelated to the requested parent", () => {
    expect(
      resolveYieldSourceUrl({
        stablecoinId: "usdt-tether",
        sourceKey: "linked-variant:yvusdc-yearn:price-derived",
        yieldSource: "Unmapped wrapper source",
      }),
    ).not.toContain("yearn.fi");
  });

  it("selects Ethereum savings by key without mislinking Gnosis or a non-pool source", () => {
    const params = { stablecoinId: "zchf-frankencoin", yieldSource: "Frankencoin" };
    const ethereumSavingsPool = ["8b427366", "7bfb", "4c61", "88be", "8dc004fdc3da"].join("-");
    const gnosisSavingsPool = ["75ff7280", "15a9", "4111", "9b68", "25254d741529"].join("-");
    expect(resolveYieldSourceUrl({ ...params, sourceKey: ethereumSavingsPool }))
      .toBe("https://app.frankencoin.com/savings?chain=ethereum");
    expect(resolveYieldSourceUrl({ ...params, yieldSource: "Frankencoin Savings", sourceKey: gnosisSavingsPool }))
      .toBe(`https://defillama.com/yields/pool/${gnosisSavingsPool}`);
    expect(resolveYieldSourceUrl({ ...params, sourceKey: "price-derived" })).toBe("https://frankencoin.com");
  });

  it("preserves the linked child's pinned instrument link but identifies its other pools separately", () => {
    const params = { stablecoinId: "usdc-circle", yieldSource: "Yearn v3 USDC vault" };
    expect(resolveYieldSourceUrl({
      ...params,
      sourceKey: "linked-variant:yvusdc-yearn:7d89af7a-24c9-4292-aa38-7c71b05fbd6d",
    })).toBe("https://yearn.fi/v3/1/0xbe53a109b494e5c9f97b9cd39fe969be68bf6204");
    expect(resolveYieldSourceUrl({
      ...params,
      sourceKey: "linked-variant:yvusdc-yearn:a306885c-001e-4479-9ae8-459a56527bc1",
    })).toBe("https://defillama.com/yields/pool/a306885c-001e-4479-9ae8-459a56527bc1");
    expect(resolveYieldSourceUrl({
      ...params,
      stablecoinId: "usdt-tether",
      sourceKey: "linked-variant:yvusdc-yearn:7d89af7a-24c9-4292-aa38-7c71b05fbd6d",
    })).not.toContain("yearn.fi");
  });

  it("resolves real Pendle fixed-yield labels to the selected market and chain", () => {
    expect(resolveYieldSourceUrl({
      stablecoinId: "nonexistent-coin",
      sourceKey: "protocol-api:pendle:ethereum:0x0bef762d2094ac80821c657dea6783fc43435292",
      yieldSource: "Pendle fixed yield: Axis USDx",
    })).toBe("https://app.pendle.finance/trade/markets/0x0bef762d2094ac80821c657dea6783fc43435292/swap?view=pt&chain=ethereum");
  });

  it.each([
    "protocol-api:pendle:ethereum:0x123",
    "protocol-api:pendle:ethereum&other=value:0x0bef762d2094ac80821c657dea6783fc43435292",
    "66985a81-9c51-46ca-9977-42b4fe7bc6df/extra",
  ])("does not manufacture an instrument URL from malformed key %s", (sourceKey) => {
    expect(resolveYieldSourceUrl({
      stablecoinId: "nonexistent-coin",
      sourceKey,
      yieldSource: "Unmapped source",
    })).toBeNull();
  });

  it("keeps weighted groups on their owner app rather than inventing a single pool", () => {
    expect(resolveYieldSourceUrl({
      stablecoinId: "sdusd-dtrinity",
      sourceKey: "defillama-weighted:dtrinity-sdusd",
      yieldSource: "dTRINITY dStake (sdUSD)",
    })).toBe("https://app.dtrinity.org/");
  });

  it("keeps the issuer fallback for a non-pool source", () => {
    expect(resolveYieldSourceUrl({
      stablecoinId: "usde-ethena",
      sourceKey: "price-derived",
      yieldSource: "Price-derived",
    })).toBe("https://ethena.fi/");
  });

  it("covers every allowlisted lending protocol label with a curated source URL", () => {
    for (const protocol of LENDING_PROTOCOL_ALLOWLIST) {
      const label = LENDING_PROTOCOL_LABELS[protocol];
      expect(label).toBeTruthy();
      expect(
        resolveYieldSourceUrl({
          stablecoinId: "nonexistent-coin",
          sourceKey: `${protocol}:test`,
          yieldSource: label,
        }),
      ).toMatch(/^https?:\/\//);
    }
  });
});

const evidence = {
  evidenceClass: "direct-onchain" as const,
  sourceFreshness: "fresh" as const,
  benchmarkFreshness: "healthy" as const,
  referenceBenchmarkFreshness: "healthy" as const,
  sourceDepthRatio: 0.1,
  observationCount30d: 9,
  apyBase: 5,
  apyReward: null,
  warnings: ["yield-spike", "safety-unrated", "opportunity-evidence-missing"],
};
const scoreInput = {
  apy30d: 5, safetyScore: 80, apyVarianceScore: 0, scalingFactor: 8,
  benchmarkRate: 4.2, benchmarkCurrency: "USD", usdBenchmarkRate: 4.2, sourceRiskPenalty: 1.2,
};

function safety(yieldType: "nav-appreciation" | "lending-opportunity", underlyingSafety = { score: 80, grade: "A-" }) {
  return resolveYieldRowSafety({
    yieldType, underlyingSafety, defaultSafetyScore: 40, ratedProvenance: "cached-publish",
    sourceRisk: { venueProtocol: "aave-v3", sourceRiskPenalty: 1.2 }, sourceTvlUsd: 1_000_000,
  });
}

describe("normalized yield qualification and final scoring", () => {
  it("keeps the price-derived anchor through exactly 45 days", () => {
    const input = { dataSource: "price-derived", sourceKey: "price-derived", sourceAgeSeconds: 60 };
    expect(classifyYieldSourceFreshness({ ...input, comparisonAnchorAgeSeconds: 45 * 86400 })).toBe("fresh");
    expect(classifyYieldSourceFreshness({ ...input, comparisonAnchorAgeSeconds: 45 * 86400 + 1 })).toBe("stale");
  });
  it.each(["nav-appreciation", "lending-opportunity"] as const)("consumes canonical %s safety without changing warning order", yieldType => {
    const resolution = safety(yieldType);
    const result = qualifyYieldEvidence({ ...evidence, safety: resolution });
    expect(result).toEqual({ evidenceCompleteness: 1, scoreQualification: "rated",
      warnings: ["yield-spike"], evidenceNullReason: null });
    const scored = scoreYieldPys({ ...scoreInput, safetyScore: resolution.safetyScore, nullReason: result.evidenceNullReason });
    expect(scored.pharosYieldScore).toBeGreaterThan(0);
    expect(scored.pysNullReason).toBeNull();
    expect(scored.components.sourceRiskPenalty).toBe(1.2);
    expect(evidence.warnings).toEqual(["yield-spike", "safety-unrated", "opportunity-evidence-missing"]);
  });

  it.each(["healthy", "degraded", "stale"] as const)("qualifies %s benchmark evidence before scoring", benchmarkFreshness => {
    const result = qualifyYieldEvidence({ ...evidence, safety: safety("nav-appreciation"), benchmarkFreshness });
    expect(result.scoreQualification).toBe(benchmarkFreshness === "healthy" ? "rated" : benchmarkFreshness === "degraded" ? "estimated" : "NR");
    const scored = scoreYieldPys({ ...scoreInput, nullReason: result.evidenceNullReason });
    expect(scored.pysNullReason).toBe(benchmarkFreshness === "stale" ? "benchmark-stale" : null);
    expect(scored.pharosYieldScore === null).toBe(benchmarkFreshness === "stale");
  });

  it("preserves unavailable variance, negative APY and legitimately rounded zero", () => {
    expect(scoreYieldPys({ ...scoreInput, apyVarianceScore: null, nullReason: null }))
      .toMatchObject({ pharosYieldScore: null, pysNullReason: "missing-inputs" });
    expect(scoreYieldPys({ ...scoreInput, apy30d: -1, nullReason: null }))
      .toMatchObject({ pharosYieldScore: null, pysNullReason: "apy-non-positive" });
    expect(scoreYieldPys({ ...scoreInput, apy30d: 0.001, benchmarkRate: 0.001, usdBenchmarkRate: 0.001, nullReason: null }))
      .toMatchObject({ pharosYieldScore: 0, pysNullReason: null });
  });

  it("keeps default safety estimated and appends only missing safety warnings", () => {
    const resolution = resolveYieldRowSafety({ yieldType: "nav-appreciation", underlyingSafety: undefined,
      defaultSafetyScore: 40, sourceRisk: null, sourceTvlUsd: null, ratedProvenance: "cached-publish" });
    const result = qualifyYieldEvidence({ ...evidence, safety: resolution, sourceDepthRatio: null,
      observationCount30d: null, warnings: ["data-stale", "benchmark-degraded"] });
    expect(result).toEqual({ evidenceCompleteness: 0.4286, scoreQualification: "estimated",
      evidenceNullReason: null, warnings: ["data-stale", "benchmark-degraded", "safety-unrated"] });
    expect(scoreYieldPys({ ...scoreInput, safetyScore: resolution.safetyScore, nullReason: result.evidenceNullReason }).pharosYieldScore).toBeGreaterThan(0);
  });

  it("preserves caller-admitted publish-time safety and explicit null-reason priority", () => {
    const publishedSafetyScore = 52;
    const scored = scoreYieldPys({ ...scoreInput, safetyScore: publishedSafetyScore, nullReason: null });
    expect(scored.components.riskPenalty).toBe(2.45);
    expect(scored.pharosYieldScore).toBeGreaterThan(0);
    expect(scoreYieldPys({ ...scoreInput, apy30d: -1, nullReason: "safety-unrated" }))
      .toMatchObject({ pharosYieldScore: null, pysNullReason: "safety-unrated" });
    const result = qualifyYieldEvidence({ ...evidence, safety: safety("nav-appreciation"),
      sourceFreshness: "stale", referenceBenchmarkFreshness: "stale" });
    expect(result.evidenceNullReason).toBe("source-stale");
    expect(scoreYieldPys({ ...scoreInput, nullReason: result.evidenceNullReason }))
      .toMatchObject({ pharosYieldScore: null, pysNullReason: "source-stale" });
  });
});

const priorMove = { previousRank: 15, rankDelta: 12, primaryDriver: "apy" as const };

describe("publication rank attribution", () => {
  it("clears old movement when the next publication measures unchanged rank", () => {
    const row = makeYieldRanking({ publishedRank: 3, liveRank: 3, rankChangeAttribution: priorMove });
    expect(buildYieldRankChangeAttribution({
      originalRow: row, hydratedRow: row, previousRank: 3,
      safetyChanged: false, methodologyChanged: false, comparison: "publication",
    })).toBeNull();
  });

  it("attributes a move once and preserves it during unchanged hydration only", () => {
    const originalRow = makeYieldRanking({ publishedRank: 3, pharosYieldScore: 30 });
    const hydratedRow = makeYieldRanking({ publishedRank: 1, liveRank: 1, pharosYieldScore: 40 });
    const attribution = buildYieldRankChangeAttribution({
      originalRow, hydratedRow, previousRank: 3,
      safetyChanged: false, methodologyChanged: false, comparison: "publication",
    });
    expect(attribution).toMatchObject({ previousRank: 3, rankDelta: 2, pysDelta: 10 });
    const published = { ...hydratedRow, rankChangeAttribution: attribution };
    expect(buildYieldRankChangeAttribution({
      originalRow: published, hydratedRow: published, previousRank: 1,
      safetyChanged: false, methodologyChanged: false,
    })).toEqual(attribution);
    expect(buildYieldRankChangeAttribution({
      originalRow: published,
      hydratedRow: { ...published, liveRank: 2, pharosYieldScore: 35 },
      previousRank: 1, safetyChanged: true, methodologyChanged: false,
    })).toMatchObject({ previousRank: 3, rankDelta: 1, previousPys: 30, pysDelta: 5 });
    expect(buildYieldRankChangeAttribution({
      originalRow: published, hydratedRow: published, previousRank: 1,
      safetyChanged: false, methodologyChanged: false, comparison: "publication",
    })).toBeNull();
    expect(buildYieldRankChangeAttribution({
      originalRow: published, hydratedRow: published, previousRank: null,
      safetyChanged: false, methodologyChanged: false,
    })).toBeNull();
  });

  it("does not attribute a rank move to an unchanged source depth level", () => {
    const originalRow = makeYieldRanking({
      publishedRank: 4,
      pharosYieldScore: 40,
      sourceRisk: { sourceDepthRatio: 0.012, sourceRiskPenalty: 1 },
    });
    const hydratedRow = makeYieldRanking({
      liveRank: 2,
      pharosYieldScore: 30,
      sourceRisk: { sourceDepthRatio: 0.012, sourceRiskPenalty: 1 },
    });
    const attribution = buildYieldRankChangeAttribution({
      originalRow, hydratedRow, previousRank: 4, safetyChanged: false, methodologyChanged: false,
    });
    expect(attribution?.primaryDriver).toBe("apy");
    expect(attribution?.driverContributions?.tvlDepth).toBeNull();
  });

  it("does not attribute a peer-driven move to an unchanged APY", () => {
    const originalRow = makeYieldRanking({ publishedRank: 1, pharosYieldScore: 60, currentApy: 4, apy30d: 4 });
    const hydratedRow = makeYieldRanking({ liveRank: 2, pharosYieldScore: 60, currentApy: 4, apy30d: 4 });
    const attribution = buildYieldRankChangeAttribution({
      originalRow, hydratedRow, previousRank: 1, safetyChanged: false, methodologyChanged: false,
    });
    expect(attribution).toMatchObject({
      previousRank: 1,
      rankDelta: -1,
      pysDelta: 0,
      primaryDriver: null,
      driverContributions: { apy: null },
    });
  });

  it("does not attribute an unchanged source penalty, but measures a changed multiplier", () => {
    const originalRow = makeYieldRanking({ publishedRank: 2, sourceRisk: { sourceRiskPenalty: 1.2 } });
    const hydratedRow = makeYieldRanking({ liveRank: 1, sourceRisk: { sourceRiskPenalty: 1.2 } });
    const params = { originalRow, hydratedRow, previousRank: 2, safetyChanged: false, methodologyChanged: false };
    const unchanged = buildYieldRankChangeAttribution(params);
    expect(unchanged?.primaryDriver).not.toBe("source-risk");
    expect(unchanged?.driverContributions?.sourceRisk).toBeNull();
    const changed = buildYieldRankChangeAttribution({
      ...params, hydratedRow: { ...hydratedRow, sourceRisk: { sourceRiskPenalty: 1.1 } },
    });
    expect(changed?.primaryDriver).toBe("source-risk");
    expect(changed?.driverContributions?.sourceRisk).toBe(-0.1);
  });
});
