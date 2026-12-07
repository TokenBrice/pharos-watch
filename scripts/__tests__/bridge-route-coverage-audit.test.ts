import { describe, expect, it } from "vitest";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { buildBridgeRouteCoverageAudit } from "../lib/bridge-route-coverage-audit";

function fixture(routes: NonNullable<NonNullable<StablecoinMeta["bridgeRouteRisk"]>["routes"]>): StablecoinMeta {
  return {
    id: "fixture",
    symbol: "FIX",
    name: "Fixture",
    status: "active",
    contracts: [
      { chain: "ethereum", address: "0xaaa", decimals: 18 },
      { chain: "base", address: "0xbbb", decimals: 18 },
    ],
    bridgeRouteRisk: {
      tier: "external-lock-mint",
      summary: "Reviewed multi-deployment route fixture.",
      reviewedAt: "2026-07-13",
      reviewer: "Pharos",
      confidence: "verified",
      sources: [{ label: "Docs", url: "https://example.com" }],
      routes,
    },
  } as unknown as StablecoinMeta;
}

describe("bridge-route coverage audit", () => {
  it("reports honest complete and unresolved registry coverage", () => {
    const audit = buildBridgeRouteCoverageAudit(ACTIVE_STABLECOINS, "2026-07-13T00:00:00.000Z");
    expect(audit.summary).toMatchObject({
      missingProfiles: 0,
      incompleteRouteProfiles: 0,
      invalidEvidenceProfiles: 0,
      coverageTheaterProfiles: 0,
    });
    expect(audit.summary.reviewedProfiles).toBe(audit.summary.applicableMultiDeploymentCoins);
    expect(audit.summary.reviewedRoutes + audit.summary.unresolvedRoutes).toBe(audit.summary.routes);
  });

  it("keeps every reviewed route on a listed deployment with evidence and a verified controller pairing", () => {
    const reviewedRoutes = ACTIVE_STABLECOINS.flatMap((coin) =>
      (coin.bridgeRouteRisk?.routes ?? [])
        .filter((route) => route.reviewDisposition === "reviewed")
        .map((route) => ({ coin, route })),
    );
    // Non-vacuity: without authored reviewed routes the sweep below proves nothing.
    expect(reviewedRoutes.length).toBeGreaterThan(0);
    for (const { coin, route } of reviewedRoutes) {
      const label = `${coin.id}/${route.id}`;
      expect(
        coin.contracts?.some(
          (contract) =>
            contract.chain === route.destinationChain &&
            contract.address.toLowerCase() === route.contractAddress.toLowerCase(),
        ),
        label,
      ).toBe(true);
      expect([route.scope, route.routeClass, route.issuanceModel, route.semantics], label).not.toContain("unknown");
      expect(route.sources?.length, label).toBeGreaterThan(0);
      expect(
        route.sources!.every((source) => source.label.trim().length > 0 && /^https:\/\//.test(source.url)),
        label,
      ).toBe(true);
      expect(
        route.observedAt != null
          ? /^\d{4}-\d{2}-\d{2}$/.test(route.observedAt) || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(route.observedAt)
          : Number.isInteger(route.observedBlock) && route.observedBlock! > 0,
        label,
      ).toBe(true);
      expect(Boolean(route.controllerChain), label).toBe(Boolean(route.controllerAddress));
    }
  });

  it("keeps genuinely unresolved routes honest without fabricated evidence", () => {
    const routes = ["ethereum", "base"].map((chain, index) => ({
      id: chain,
      destinationChain: chain,
      contractAddress: index === 0 ? "0xaaa" : "0xbbb",
      protocol: "unresolved route",
      issuanceModel: "unknown" as const,
      routeClass: "unknown" as const,
      riskTier: "opaque-or-unknown" as const,
      semantics: "unknown" as const,
      scope: "unknown" as const,
      reviewDisposition: "unresolved" as const,
      reviewNote: "The route semantics and scope remain unresolved.",
    }));
    const coin = fixture(routes);
    const audit = buildBridgeRouteCoverageAudit([coin], "2026-07-13T00:00:00.000Z");
    expect(audit.summary).toMatchObject({
      unresolvedRoutes: 2,
      invalidEvidenceProfiles: 0,
      coverageTheaterProfiles: 0,
    });
    for (const route of coin.bridgeRouteRisk!.routes!) {
      expect(route.sources).toBeUndefined();
      expect(route.observedAt).toBeUndefined();
      expect(route.observedBlock).toBeUndefined();
      expect(route.controllerChain).toBeUndefined();
      expect(route.controllerAddress).toBeUndefined();
    }
  });

  it("rejects mechanically copied all-global profile rows", () => {
    const coin = fixture([
      {
        id: "ethereum",
        destinationChain: "ethereum",
        contractAddress: "0xaaa",
        protocol: "profile-reviewed route",
        issuanceModel: "bridge-representation",
        routeClass: "third-party",
        riskTier: "external-lock-mint",
        semantics: "lock-mint",
        scope: "global",
        reviewDisposition: "reviewed",
        observedAt: "2026-07-13",
      },
      {
        id: "base",
        destinationChain: "base",
        contractAddress: "0xbbb",
        protocol: "profile-reviewed route",
        issuanceModel: "bridge-representation",
        routeClass: "third-party",
        riskTier: "external-lock-mint",
        semantics: "lock-mint",
        scope: "global",
        reviewDisposition: "reviewed",
        observedAt: "2026-07-13",
      },
    ]);
    const audit = buildBridgeRouteCoverageAudit([coin], "2026-07-13T00:00:00.000Z");

    expect(audit.summary.completeRouteProfiles).toBe(0);
    expect(audit.summary.invalidEvidenceProfiles).toBe(1);
    expect(audit.summary.coverageTheaterProfiles).toBe(1);
  });

  it("rejects native deployments mislabeled as bridge representations", () => {
    const coin = fixture([
      {
        id: "ethereum",
        destinationChain: "ethereum",
        contractAddress: "0xaaa",
        protocol: "Issuer",
        issuanceModel: "bridge-representation",
        routeClass: "native",
        riskTier: "issuer-native-burn-mint",
        semantics: "native-mint",
        scope: "canonical",
        reviewDisposition: "reviewed",
        observedAt: "2026-07-13",
        sources: [{ label: "Docs", url: "https://example.com" }],
      },
      {
        id: "base",
        destinationChain: "base",
        contractAddress: "0xbbb",
        protocol: "unresolved route",
        issuanceModel: "unknown",
        routeClass: "unknown",
        riskTier: "opaque-or-unknown",
        semantics: "unknown",
        scope: "unknown",
        reviewDisposition: "unresolved",
        reviewNote: "The route semantics and scope remain unresolved.",
      },
    ]);
    const audit = buildBridgeRouteCoverageAudit([coin], "2026-07-13T00:00:00.000Z");

    expect(audit.invalidEvidenceProfiles[0]?.reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining("native deployment is mislabeled"),
        expect.stringContaining("native-mint semantics conflict"),
      ]),
    );
    expect(audit.summary.unresolvedRouteProfiles).toBe(1);
  });
});
