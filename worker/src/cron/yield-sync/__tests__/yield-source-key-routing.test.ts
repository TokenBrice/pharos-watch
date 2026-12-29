import { describe, expect, it, vi } from "vitest";
import {
  SOMNIALEND_RESERVE,
  type SupplementalSourceFamilyKey,
  REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY,
  getSupplementalFamilyStaleThresholdSec,
  resolveYieldSourceKeyRoute,
} from "../../../lib/yield-config/family-registry";
import { buildYieldSourceRisk, resolveYieldVenueProtocol } from "../source-risk";
import type { EvaluatedYieldSource } from "../evaluation";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { appendPoolFamilyYieldSources } from "../resolve-pools";
import { getSupplementalCandidateFamily, loadSupplementalSourceFamilies } from "../sources-supplemental";
import { DIRECT_PROTOCOL_API_STRATEGIES } from "../../../lib/yield-config/yield-config-rate-sources";
import { resolveEvidenceClass } from "../candidate-assessment";

const sourceRow = (sourceKey: string, venueProtocol: string) => ({ sourceKey, venueProtocol, family: null, chain: null });

/**
 * Audit R-080: the prefix-routing consumers (the venue resolver,
 * `inferVenueChain`, `getSupplementalCandidateFamily`) derive from one table.
 * This locks the prefix -> {protocol, family, chain-segment} mapping so the
 * functions cannot drift apart again.
 */
describe("yield source-key routing table", () => {
  it("derives ordered family membership, required caches and routes from one registry", () => {
    expect(REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS).toEqual(SUPPLEMENTAL_SOURCE_FAMILY_KEYS);
    expect(REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS).not.toContain("roycoDawn");
    for (const family of Object.keys(SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY) as SupplementalSourceFamilyKey[]) {
      const entry = SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[family];
      expect(getSupplementalFamilyStaleThresholdSec(family)).toBe(
        family === "pendle" ? 48 * 3600 : family === "morpho" ? 8 * 3600 : 6 * 3600,
      );
      expect(entry.fetchCadenceSec).toBe(family === "pendle" ? 24 * 3600 : null);
      for (const route of entry.routes) {
        expect(resolveYieldSourceKeyRoute(`${route.prefix}registry-fixture`)).toEqual({ ...route, family });
      }
    }
  });

  it.each([0n, 1n, 3n, 17n])("admits priced SomniaLend reserves with flags %s", async (flags) => {
    const { stablecoinId: id, symbol, assetAddress, venue } = SOMNIALEND_RESERVE;
    const startSec = Math.floor(Date.now() / 1000);
    const value = JSON.stringify({ peggedAssets: [{ id, symbol, price: 0.8, priceSource: "coingecko", priceObservedAt: startSec }] });
    const db = mockD1([{ match: "FROM cache", rows: [{ value, updated_at: startSec }] }]);
    const reply = (result: unknown, i = 0) => ({ jsonrpc: "2.0", id: i + 1, result });
    const head = reply({ number: "0x1", timestamp: "0x" + (startSec - 5).toString(16), hash: "0x" + "a".repeat(64) });
    const word = (n: bigint) => n.toString(16).padStart(64, "0");
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      const reserve = Array(15).fill(0n);
      reserve[0] = flags << 56n | 18n << 48n;
      reserve[2] = 5n * 10n ** 24n;
      reserve[8] = BigInt(venue.aToken);
      for (const body of [head, [
        "0x13a7", "0x" + reserve.map(word).join(""),
        ...[BigInt(assetAddress), 18n, 18n, 25n * 10n ** 22n].map(n => "0x" + word(n)),
      ].map(reply), head]) fetch.mockResolvedValueOnce(Response.json(body));
      const { candidates } = await loadSupplementalSourceFamilies({ db, startSec, chainRpcs: new Map(), families: ["aaveV3"] });
      if (flags !== 1n) return expect(candidates).toEqual([]);
      expect(candidates[0].yield).toMatchObject({ venueProtocol: "somnialend", sourceObservedAt: startSec - 5, sourceTvlUsd: 200000 });
      for (const score of [49, 50, 51, 101, NaN]) {
        const resolved: [] = [];
        appendPoolFamilyYieldSources({ resolved, dlPools: [], supplementalCandidates: candidates, safetySnapshotAvailable: score !== 51,
          safetyScores: new Map([[id, { score, grade: "C" }]]), stablecoinSupplyById: new Map([[id, 1e7]]), stablecoinSupplyMapState: "ok" });
        expect(resolved).toHaveLength(score === 50 ? 1 : 0);
      }
    } finally {
      fetch.mockRestore();
    }
  });

  const cases: Array<{
    sourceKey: string;
    venueProtocol: string;
    family: string | null;
    chain: string | null;
  }> = [
    { sourceKey: "protocol-api:morpho-vault:ethereum:0xabc", venueProtocol: "morpho-blue", family: "morpho", chain: "ethereum" },
    { sourceKey: "protocol-api:pendle:arbitrum:0xdef", venueProtocol: "pendle", family: "pendle", chain: "arbitrum" },
    { sourceKey: "protocol-api:yearn:ethereum:0x111", venueProtocol: "yearn", family: "yearnKong", chain: "ethereum" },
    { sourceKey: "protocol-api:kong:base:0x222", venueProtocol: "kong", family: "yearnKong", chain: "base" },
    { sourceKey: "protocol-api:k3:ethereum:0x333", venueProtocol: "k3", family: "yearnKong", chain: "ethereum" },
    { sourceKey: "protocol-api:beefy:optimism:0x444", venueProtocol: "beefy", family: "beefy", chain: "optimism" },
    { sourceKey: "protocol-api:vaults-fyi:base:0x777", venueProtocol: "vaults-fyi", family: null, chain: "base" },
    { sourceKey: "protocol-api:compound-v3-supply:ethereum:0x555", venueProtocol: "compound-v3", family: "compoundV3", chain: "ethereum" },
    { sourceKey: "somnialend-onchain:somnia:0x123", venueProtocol: "somnialend", family: "aaveV3", chain: "somnia" },
    { sourceKey: "sparklend-onchain:ethereum:0x123", venueProtocol: "sparklend", family: "aaveV3", chain: "ethereum" },
    { sourceKey: "hyperlend-onchain:hyperevm:0x123", venueProtocol: "hyperlend-pooled", family: "aaveV3", chain: "hyperevm" },
    { sourceKey: "aave-v3-onchain:base:0x666", venueProtocol: "aave-v3", family: "aaveV3", chain: "base" },
    { sourceKey: "royco-dawn:ethereum:tranche-1", venueProtocol: "royco-dawn", family: "roycoDawn", chain: "ethereum" },
    // B29: standalone first-party readers — no chain segment, no supplemental family.
    sourceRow("protocol-api:yearn:ybold", "yearn"),
    sourceRow("protocol-api:bima-susbd", "bima"),
    sourceRow("protocol-api:etherfuse-cetes-current-issuance", "etherfuse"),
    sourceRow("protocol-api:hashnote-usyc", "hashnote"),
    sourceRow("protocol-api:ondo-usdy-oracle", "ondo-yield-assets"),
    sourceRow("protocol-api:ondo-usdy-continuous-oracle", "ondo-yield-assets"),
    sourceRow("protocol-api:midas-mmev-nav-oracle", "midas-rwa"),
    sourceRow("protocol-api:re-protocol-reusd", "re-protocol"),
    sourceRow("protocol-api:zys-zephyr-protocol", "zephyr-protocol"),
    sourceRow("onchain:scrvusd-curve:scrvusd-current-rate", "curve-llamalend"),
    sourceRow("onchain:lusd-liquity", "liquity-v1"),
    sourceRow("onchain:bold-liquity", "liquity-v2"),
    sourceRow("onchain:bd-basedollar", "base-dollar"),
    sourceRow("onchain:earnusd-lido", "mellow-core"),
    sourceRow("onchain:aa-falconx-mev-capital", "pareto-credit"),
    sourceRow("onchain:usdm-monetrix", "monetrix-usdm"),
  ];

  it.each(cases)(
    "routes $sourceKey to the correct protocol, family, and chain segment",
    ({ sourceKey, venueProtocol, family, chain }) => {
      const route = resolveYieldSourceKeyRoute(sourceKey);
      expect(route).not.toBeNull();
      expect(route?.venueProtocol).toBe(venueProtocol);
      expect(route?.family).toBe(family);
      expect(buildYieldSourceRisk({
        source: { sourceKey, dataSource: "protocol-api", sourceRiskPenalty: 1 } as EvaluatedYieldSource,
        provenance: null,
        isBest: true,
      }).venueChain).toBe(chain);

      // The public consumers stay in lockstep with the table.
      expect(resolveYieldVenueProtocol({ sourceKey })).toBe(venueProtocol);
      expect(getSupplementalCandidateFamily(sourceKey)).toBe(family);
    },
  );

  it("routes every emitted first-party protocol-api source key", () => {
    // B29: these keys are emitted by the adapter registry; an unrouted key loses
    // venue attribution and can never reach evidence completeness 1.
    for (const { sourceKey } of Object.values(DIRECT_PROTOCOL_API_STRATEGIES)) {
      expect(resolveYieldSourceKeyRoute(sourceKey), sourceKey).not.toBeNull();
    }
    // The three `onchain:<coinId>` readers are part of the same set.
    expect(resolveYieldSourceKeyRoute("onchain:lusd-liquity")).not.toBeNull();
    expect(resolveYieldSourceKeyRoute("onchain:bold-liquity")).not.toBeNull();
    expect(resolveYieldSourceKeyRoute("onchain:bd-basedollar")).not.toBeNull();
  });

  it.each([
    ["protocol-api:vaults-fyi:base:0x777", "curated-observation"],
    ["protocol-api:bima-susbd", "direct-first-party"],
    ["protocol-api:etherfuse-cetes-current-issuance", "direct-first-party"],
  ])("preserves retained historical evidence class for %s", (sourceKey, evidenceClass) => {
    expect(resolveEvidenceClass({
      currentApy: 4,
      apyBase: 4,
      apyReward: null,
      sourcePool: null,
      sourceTvlUsd: null,
      dataSource: "protocol-api",
      exchangeRate: null,
      sourceKey,
    })).toBe(evidenceClass);
  });

  it("never publishes the row's derivation method as a venue", () => {
    expect(resolveYieldVenueProtocol({ stablecoinId: "susdc-spark", sourceKey: "protocol-api:morpho-vault:ethereum:0xabc" })).toBe("morpho-blue");
    expect(resolveYieldVenueProtocol({ stablecoinId: "susdc-spark", sourceKey: "unrouted", project: "aave-v3" })).toBe("aave-v3");
    expect(resolveYieldVenueProtocol({ stablecoinId: "susdc-spark", sourceKey: "unrouted" })).toBe("spark-savings");
    for (const dataSource of ["price-derived", "rate-derived"]) {
      expect(resolveYieldVenueProtocol({
        sourceKey: `dl-list:${dataSource}`,
        venueProtocol: dataSource,
        stablecoinId: "usdc-circle",
      })).toBeNull();
      // A stored value from an earlier publication cannot reintroduce the token.
      expect(buildYieldSourceRisk({
        source: {
          sourceKey: "dl-list:usdc",
          dataSource,
          sourceRiskPenalty: 1,
          sourceRisk: { venueProtocol: dataSource },
        } as EvaluatedYieldSource,
        provenance: null,
        isBest: true,
      }).venueProtocol).toBeNull();
    }
    expect(resolveYieldVenueProtocol({ sourceKey: "dl-list:usdc", project: "rate-derived" })).toBeNull();
  });

  it("prefers existing risk chain, then explicit source chain, over routed chain", () => {
    const source = {
      sourceKey: "protocol-api:pendle:arbitrum:0xdef",
      dataSource: "protocol-api",
      sourceRiskPenalty: 1,
      venueChain: "base",
    } as EvaluatedYieldSource;
    expect(buildYieldSourceRisk({ source, provenance: null, isBest: true }).venueChain).toBe("base");
    expect(buildYieldSourceRisk({
      source: { ...source, sourceRisk: { venueChain: "ethereum" } as EvaluatedYieldSource["sourceRisk"] },
      provenance: null,
      isBest: true,
    }).venueChain).toBe("ethereum");
  });

  it("returns null for unmatched and empty source keys", () => {
    expect(resolveYieldSourceKeyRoute("dl-list:usdc")).toBeNull();
    expect(resolveYieldSourceKeyRoute(null)).toBeNull();
    expect(resolveYieldSourceKeyRoute(undefined)).toBeNull();
    expect(getSupplementalCandidateFamily("dl-list:usdc")).toBeNull();
    expect(getSupplementalCandidateFamily(null)).toBeNull();
  });
});
