import { describe, expect, it } from "vitest";
import type { BridgeRouteRiskProfile } from "@shared/types/stablecoin-meta-control-schemas";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import syzusdRiskReview from "@shared/data/stablecoins/domains/risk-review/syzusd-yuzu.json";
import xautRiskReview from "@shared/data/stablecoins/domains/risk-review/xaut-tether.json";
import xdaiRiskReview from "@shared/data/stablecoins/domains/risk-review/xdai-gnosis.json";
import {
  CURATED_AGGREGATE_ESCROW_RESIDUALS,
  selectCuratedAggregateOnchainSupplyProbeContracts,
} from "@shared/lib/onchain-supply-probe";
import {
  SafetyScoreV9DeploymentSupplyCensusBindingSchema,
  SafetyScoreV9DeploymentSupplyCensusSchema,
} from "@shared/types/safety-score-v9-deployment-supply-census";
import { REVIEWED_DEPLOYMENT_CATALOG } from "../../test-helpers/reviewed-deployment-catalog.test-support";
import type { ReportCardsFixedInput } from "../report-cards-fixed-input";
import { adaptBridgeReview } from "../safety-score-v9/extension-bridge";
import {
  type V9ExtensionRegistryMeta,
} from "../safety-score-v9/extension-shared";
import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import {
  buildSafetyScoreV9SupplyAdmission,
  diagnoseSafetyScoreV9NullSupplyReviewOutcome,
  safetyScoreV9RouteSupplyShare as routeSupplyShare,
  V9_DEPLOYMENT_SUPPLY_SHARE_REQUIRES_REVIEWED_ESCROW,
} from "../safety-score-v9/extension-supply";
import { deploymentSupplyCensusTargets } from "../safety-score-v9/deployment-supply-census";
import { transferMaterialScope } from "../safety-score-v9/extension-access-lookthrough";
import { safetyScoreV9ChainAllocation, safetyScoreV9ChainRows } from "../safety-score-v9/supply-attribution";
import { deriveXautRepresentationGroupSupplyAttribution } from "../safety-score-v9/xaut-supply-attribution-contract";
import { makeV9FixedInput, makeXautObservation, v9TestClockSec } from "../../test-helpers/v9-fixed-input";
import { CURATED_NATIVE_SINGLE_ROUTE_SUPPLY_ATTRIBUTION } from "../safety-score-v9/curated-single-route-supply";
import { ISSUE_1683_COMPACT_GRADES_ROWS } from "../../../../scripts/lib/doc-sync/report-cards-evidence-log";
const buildSupplyReview = (...args: Parameters<typeof buildSafetyScoreV9SupplyAdmission>) => buildSafetyScoreV9SupplyAdmission(...args).review;

function supplyRoute(routeId: string, chainId: string, contractAddress: string, currentSupplyUsd: number) {
  return { routeId, chainId, contractAddress, currentSupplyUsd };
}

function fixedInputStub(chainCirculating: Record<string, { current: number }>): ReportCardsFixedInput {
  return { chainCirculatingById: { alpha: chainCirculating } } as unknown as ReportCardsFixedInput;
}

type BridgeRoutes = NonNullable<BridgeRouteRiskProfile["routes"]>;
const profile = (routes: BridgeRoutes): BridgeRouteRiskProfile => ({ routes } as BridgeRouteRiskProfile);
const reviewedProfile = (routes: BridgeRoutes, clockSec: number, extra: Record<string, unknown> = {}): BridgeRouteRiskProfile =>
  ({ ...profile(routes), reviewedAt: new Date(clockSec * 1000).toISOString().slice(0, 10), confidence: "verified", sources: [], ...extra } as unknown as BridgeRouteRiskProfile);

const ADDR_1 = "0x0000000000000000000000000000000000000001";
const ADDR_2 = "0x0000000000000000000000000000000000000002";
const ADDR_3 = "0x0000000000000000000000000000000000000003";
const XAUT_ETH_ROUTE = "ethereum:0x68749665ff8d2d112fa859aa293f07a622782f38";
const XAUT_GROUP_KEY = "representation-group:xaut-tether:xaut0-omnichain";
const XAUT_DOMAINS = ["contract:ethereum:0xb9c2321bb7d0db468f570d10a424d1cc8efd696c", "protocol:xaut0-omnichain"];

const ETH_ROUTE = {
  id: "ethereum:native", reviewDisposition: "reviewed", routeClass: "native",
  issuanceModel: "native-issuance", failureDomainKeys: ["chain:Ethereum"],
} as unknown as BridgeRoutes[number];

function deploymentRoute(destinationChain: string, contractAddress: string, reviewDisposition = "reviewed") {
  return { id: `${destinationChain}:${contractAddress}`, destinationChain, contractAddress, reviewDisposition } as BridgeRoutes[number];
}

function nativeShareClasses(): BridgeRoutes {
  return [ETH_ROUTE, { ...ETH_ROUTE, id: "ethereum:class-i" }].map((route) => ({ ...route, semantics: "native-mint" }));
}

type SupplyReview = NonNullable<ReturnType<typeof buildSupplyReview>>;

function expectCompletePartition(review: SupplyReview) {
  expect(review.selectedRouteSupplyShare).toBe(1);
  expect(review.unknownRouteSupplyShare).toBe(0);
  expect(review.unreviewedRouteSupplyShare).toBe(0);
}

function expectAmbiguousChain(review: SupplyReview, chain: string) {
  expect(review.selectedBridgeRoutes).toEqual([{
    deploymentRouteKey: `ambiguous-chain:alpha:${chain}`, supplyUsd: 100, supplyShare: 1, reviewState: "unmatched",
  }]);
  expect(review.unknownRouteSupplyShare).toBe(1);
}

function deploymentPacketInput(
  assetId: string,
  deployments: ReturnType<typeof supplyRoute>[],
  chainRows: Record<string, { current: number }> = {},
): ReportCardsFixedInput {
  return {
    chainCirculatingById: { [assetId]: chainRows },
    safetyScoreV9SupplyAttributionById: { [assetId]: { model: "reviewed-deployment-unit-partition-v1", deployments } },
  } as unknown as ReportCardsFixedInput;
}

function xautGroupInput(groupUsd: number, routeIds: string[]): ReportCardsFixedInput {
  return {
    chainCirculatingById: { "xaut-tether": {} },
    safetyScoreV9SupplyAttributionById: {
      "xaut-tether": {
        model: "canonical-lock-mint-group-partition-v2",
        assetId: "xaut-tether",
        canonical: { routeId: XAUT_ETH_ROUTE, chainId: "ethereum", currentSupplyUsd: 100 - groupUsd },
        representationGroup: {
          deploymentRouteKey: XAUT_GROUP_KEY, representationId: "xaut0-omnichain", routeIds,
          riskTier: "external-lock-mint", failureDomainKeys: XAUT_DOMAINS, currentSupplyUsd: groupUsd,
        },
      },
    },
  } as unknown as ReportCardsFixedInput;
}

function adaptAlpha(
  bridgeRouteRisk: BridgeRouteRiskProfile,
  review: ReturnType<typeof buildSupplyReview>,
  clockSec: number,
  rows?: Record<string, { current: number }>,
  metaExtra: Record<string, unknown> = {},
  routeCount = 1,
  censusDiagnostics?: Parameters<typeof adaptBridgeReview>[6],
) {
  const meta = { id: "alpha", bridgeRouteRisk, ...metaExtra } as unknown as V9ExtensionRegistryMeta;
  return adaptBridgeReview(meta, review, routeCount, new ReviewEvidenceBuilder("alpha", clockSec), clockSec, rows, censusDiagnostics);
}

describe("buildSafetyScoreV9SupplyAdmission review", () => {
  function expectNativeCoverage(bridge: ReturnType<typeof adaptAlpha>) {
    expect(bridge.review.status.applicability.state).toBe("not-applicable");
    expect(bridge.controls).toEqual([]);
    expect(bridge.review.diagnostics?.reviewedNativeCoverage.complete).toBe(true);
  }

  it("classifies null-review producer outcomes without synthesizing supply", () => {
    const base = {
      activeAssetIds: ["alpha"], aggregateCirculatingById: {},
      chainCirculatingById: { alpha: { Ethereum: { current: 60 }, "Future Network": { current: 40 } } },
      supplyAttributionJournalById: {},
    } as unknown as ReportCardsFixedInput;
    const withPatch = (patch: Record<string, unknown>) => ({ ...base, ...patch }) as unknown as ReportCardsFixedInput;
    const diagnose = (fixedInput: ReportCardsFixedInput, bridgeObservationState: "missing" | "stale" | "bounded-unknown" | "known", chainInputStale = false) =>
      diagnoseSafetyScoreV9NullSupplyReviewOutcome({ fixedInput, assetId: fixedInput.activeAssetIds[0]!, bridgeObservationState, reviewRouteCount: 2, chainInputStale });
    const ambiguous = { state: "ambiguous-route-join", responsibility: "integration-missing" };
    const noRows = { chainRowCount: 0, canonicalizationFailureCount: 0, reviewRouteCount: 2, attributionRejectionCode: null };

    expect(diagnose(base, "missing")).toEqual({
      state: "missing-profile", responsibility: "integration-missing",
      chainRowCount: 2, canonicalizationFailureCount: 1, reviewRouteCount: 2, attributionRejectionCode: null,
    });
    expect(diagnose(base, "bounded-unknown")).toMatchObject(ambiguous);
    expect(diagnose(withPatch({
      supplyAttributionJournalById: { alpha: [{ completedAtSec: 9_900, admissionCode: "supply-attribution.admission.rejected-route-inventory", rejectionCode: "route-inventory-unavailable" }] },
    }), "bounded-unknown")).toMatchObject({ ...ambiguous, attributionRejectionCode: "route-inventory-unavailable" });
    expect(diagnose(base, "stale")).toMatchObject({ state: "stale-review", responsibility: "producer-failed" });

    expect(diagnose(withPatch({
      supplyAttributionJournalById: {
        alpha: [
          { completedAtSec: 9_800, admissionCode: "supply-attribution.admission.accepted" },
          { completedAtSec: 9_900, admissionCode: "supply-attribution.admission.rejected-stale", rejectionCode: "safe-block-unavailable" },
        ],
      },
    }), "known")).toEqual({
      state: "stale-review", responsibility: "producer-failed",
      chainRowCount: 2, canonicalizationFailureCount: 1, reviewRouteCount: 2, attributionRejectionCode: "safe-block-unavailable",
    });

    const missingGeneration = withPatch({ activeAssetIds: ["wm-m0"], chainCirculatingById: { "wm-m0": {} } });
    expect(diagnose(missingGeneration, "bounded-unknown")).toEqual({
      state: "generation-outcome-missing", responsibility: "producer-failed",
      ...noRows,
    });

    const address = "0x437cc33344a0b27a429f795ff6b469c72698b291";
    expect(diagnose({
      ...missingGeneration,
      ...deploymentPacketInput("wm-m0", [supplyRoute(`ethereum:${address}`, "ethereum", address, 100)]),
      supplyAttributionJournalById: { "wm-m0": [{ completedAtSec: 9_900, admissionCode: "supply-attribution.admission.accepted" }] },
    } as unknown as ReportCardsFixedInput, "bounded-unknown")).toMatchObject({
      ...ambiguous, attributionRejectionCode: null,
    });

    const wmRejected = (admissionCode: string, rejectionCode: string) => ({
      ...missingGeneration,
      supplyAttributionJournalById: { "wm-m0": [{ completedAtSec: 9_900, admissionCode, rejectionCode }] },
    }) as unknown as ReportCardsFixedInput;
    expect(diagnose(wmRejected("supply-attribution.admission.rejected-upstream", "chain-rpc-unavailable"), "bounded-unknown")).toEqual({
      state: "attribution-rpc-rejection", responsibility: "producer-failed",
      ...noRows, attributionRejectionCode: "chain-rpc-unavailable",
    });
    for (const rejectionCode of ["deployment-identity-unavailable", "deployment-identity-authored-withholding"]) {
      expect(diagnose(wmRejected("supply-attribution.admission.rejected-identity-drift", rejectionCode), "bounded-unknown")).toMatchObject({
        ...ambiguous, attributionRejectionCode: rejectionCode,
      });
    }

    // No per-chain rows, no runtime partition owed, nothing rejected: cause is absent partition.
    expect(diagnose(withPatch({ chainCirculatingById: { alpha: {} } }), "bounded-unknown")).toEqual({
      state: "unpartitioned-aggregate", responsibility: "integration-missing",
      ...noRows,
    });
  });

  it("joins a reviewed deployment packet by exact wM route ID and retains zero supply", () => {
    const wmProfile = REVIEWED_DEPLOYMENT_CATALOG["wm-m0"]!.bridgeRouteRisk as BridgeRouteRiskProfile;
    const supplyUsdByChain: Record<string, number> = { ethereum: 86_613_000, arbitrum: 88_000, base: 70_000, plume: 0, solana: 249_000 };
    const fixedInput = deploymentPacketInput(
      "wm-m0", wmProfile.routes!.map((r) => supplyRoute(r.id, r.destinationChain, r.contractAddress, supplyUsdByChain[r.destinationChain]!)),
    );
    const review = buildSupplyReview(fixedInput, "wm-m0", wmProfile)!;
    expect(review.selectedBridgeRoutes).toHaveLength(5);
    expectCompletePartition(review);
    expect(review.selectedBridgeRoutes.find((r) => r.deploymentRouteKey.startsWith("plume:")))
      .toMatchObject({ supplyUsd: 0, supplyShare: 0, reviewState: "selected-reviewed" });
  });

  it("keeps same-chain contracts separate when direct route identity is available", () => {
    const routes = [ADDR_1, ADDR_2].map((addr) => deploymentRoute("ethereum", addr));
    const fixedInput = deploymentPacketInput("alpha", routes.map((r, i) => supplyRoute(r.id, "ethereum", r.contractAddress, i === 0 ? 60 : 40)));
    const review = buildSupplyReview(fixedInput, "alpha", profile(routes))!;
    expect(review.selectedBridgeRoutes.map((r) => r.deploymentRouteKey)).toEqual(routes.map((r) => r.id));
    expect(review.selectedBridgeRoutes.map((r) => r.supplyShare)).toEqual([0.6, 0.4]);
  });

  it("fails closed when a direct packet is partial or mismatched", () => {
    const routes = [ETH_ROUTE, deploymentRoute("base", ADDR_2)];
    const fixedInput = deploymentPacketInput("alpha", [supplyRoute(ETH_ROUTE.id, "ethereum", "native", 100)], { ethereum: { current: 100 } });
    expect(buildSupplyReview(fixedInput, "alpha", profile(routes))).toBeNull();
  });

  it.each(["duplicate-route", "wrong-chain", "wrong-contract"] as const)(
    "rejects a full-cardinality deployment packet with %s",
    (mutation) => {
      const routes = [
        { ...ETH_ROUTE, destinationChain: "ethereum", contractAddress: "native" },
        { ...ETH_ROUTE, id: "base:0x02", destinationChain: "base", contractAddress: "0x02" },
      ];
      const deployments = [supplyRoute("ethereum:native", "ethereum", "native", 60), supplyRoute("base:0x02", "base", "0x02", 40)];
      const fixed = deploymentPacketInput("alpha", deployments);
      expect(buildSupplyReview(fixed, "alpha", profile(routes))?.selectedBridgeRoutes).toMatchObject([
        { deploymentRouteKey: "base:0x02", supplyShare: 0.4 },
        { deploymentRouteKey: "ethereum:native", supplyShare: 0.6 },
      ]);
      if (mutation === "duplicate-route") deployments[1] = { ...deployments[0]!, currentSupplyUsd: 40 };
      else if (mutation === "wrong-chain") deployments[1]!.chainId = "arbitrum";
      else deployments[1]!.contractAddress = "0x03";
      expect(buildSupplyReview(fixed, "alpha", profile(routes))).toBeNull();
    },
  );

  it("reports an unreviewed deployment route as unresolved instead of reviewed supply", () => {
    const routes = [
      { ...ETH_ROUTE, destinationChain: "ethereum", contractAddress: "native" },
      deploymentRoute("base", ADDR_2, "unreviewed"),
    ];
    const fixed = deploymentPacketInput("alpha", [
      supplyRoute("ethereum:native", "ethereum", "native", 60),
      supplyRoute(`base:${ADDR_2}`, "base", ADDR_2, 40),
    ]);
    const review = buildSupplyReview(fixed, "alpha", profile(routes))!;
    expect(review.selectedBridgeRoutes).toEqual([
      { deploymentRouteKey: `base:${ADDR_2}`, supplyUsd: 40, supplyShare: 0.4, reviewState: "selected-unresolved" },
      { deploymentRouteKey: "ethereum:native", supplyUsd: 60, supplyShare: 0.6, reviewState: "selected-reviewed", reviewedRouteKind: "native" },
    ]);
    expect(review.selectedRouteSupplyShare).toBe(0.6);
    expect(review.unknownRouteSupplyShare).toBe(0);
    expect(review.unreviewedRouteSupplyShare).toBeCloseTo(0.4, 12);
  });

  it("returns null without supply rows and without routes on a multi-chain asset", () => {
    expect(buildSupplyReview(fixedInputStub({}), "alpha", undefined)).toBeNull();
    expect(buildSupplyReview(fixedInputStub({ ethereum: { current: 60 }, tron: { current: 40 } }), "alpha", undefined)).toBeNull();
    // No clock on the aggregate.
    const lost = (id: string) => ({ chainCirculatingById: { [id]: { Arbitrum: { current: 60 } } }, aggregateCirculatingById: { [id]: { circulating: { peggedUSD: 100 }, observedAtSec: null } } }) as never;
    expect(buildSupplyReview(lost("usdai-usd-ai"), "usdai-usd-ai", ACTIVE_META_BY_ID.get("usdai-usd-ai")!.bridgeRouteRisk)).toBeNull();
    // The chain of a lost row stays known.
    expect(safetyScoreV9ChainAllocation(lost("pyusd-paypal"), "pyusd-paypal").chainRows).toMatchObject({ cardano: { current: 0 } });
    // DefiLlama lists the coin, so its rows are lost also when another source gives a dated total.
    expect(safetyScoreV9ChainAllocation({ chainCirculatingById: {}, aggregateCirculatingById: { "gho-aave": { circulating: { peggedUSD: 100 }, observedAtSec: 1 } } } as never, "gho-aave").chainRows)
      .toMatchObject({ ethereum: { current: 0 }, "unlocated-supply": { current: 100 } });
    // A coin with one contract keeps its whole supply there.
    expect(safetyScoreV9ChainAllocation(lost("usdai-usd-ai"), "usdk-kast").chainRows).toEqual({});
    expect(safetyScoreV9ChainAllocation({ ...lost("usdk-kast") as object, chainCirculatingById: {} } as never, "usdk-kast").chainRows).toEqual({ solana: { current: 100 } });
  });

  it("does not substitute yzUSD chain rows for aggregate-only syzUSD supply", () => {
    const fixedInput = {
      chainCirculatingById: { "syzusd-yuzu": {}, "yzusd-yuzu": { Monad: { current: 23.75 }, Plasma: { current: 45_340_664.5 } } },
      aggregateCirculatingById: {
        "syzusd-yuzu": { circulating: { peggedUSD: 48_488_933 } },
        "yzusd-yuzu": { circulating: { peggedUSD: 45_340_688.25 } },
      },
    } as unknown as ReportCardsFixedInput;
    expect(safetyScoreV9ChainRows(fixedInput, "syzusd-yuzu")).toEqual({});
    expect(buildSupplyReview(fixedInput, "syzusd-yuzu", syzusdRiskReview.bridgeRouteRisk as BridgeRouteRiskProfile)!.unknownRouteSupplyShare).toBe(1);
  });

  it("reconciles per-chain supply onto single reviewed routes and buckets the rest", () => {
    const review = buildSupplyReview(
      fixedInputStub({ ethereum: { current: 60 }, tron: { current: 25 }, base: { current: 15 } }),
      "alpha",
      profile([ETH_ROUTE, { id: "tron:bridge", reviewDisposition: "unreviewed" } as unknown as BridgeRoutes[number]]),
    )!;
    expect(review.selectedBridgeRoutes.map((r) => r.deploymentRouteKey)).toEqual(["ethereum:native", "tron:bridge", "unmatched-chain:alpha:base"]);
    expect(review.selectedBridgeRoutes.find((r) => r.reviewState === "unmatched")).toMatchObject({ deploymentRouteKey: "unmatched-chain:alpha:base", supplyShare: 0.15 });
    expect(review.selectedBridgeRoutes.find((r) => r.deploymentRouteKey === "ethereum:native")).toMatchObject({ reviewState: "selected-reviewed", reviewedRouteKind: "native" });
    expect(review.selectedBridgeRoutes.find((r) => r.deploymentRouteKey === "tron:bridge")).not.toHaveProperty("reviewedRouteKind");
    expect(review.selectedRouteSupplyShare).toBeCloseTo(0.6, 6);
    expect(review.unknownRouteSupplyShare).toBeCloseTo(0.15, 6);
    expect(review.unreviewedRouteSupplyShare).toBeCloseTo(0.25, 6);
    expect(review.failureDomains).toContainEqual({ kind: "bridge-route", key: "chain:Ethereum" });
    expect(routeSupplyShare(review, "ethereum:native")).toBeCloseTo(0.6, 6);
    expect(routeSupplyShare(review, "unknown:route")).toBeNull();
    expect(routeSupplyShare(null, "ethereum:native")).toBeNull();
  });

  it("collapses a two-route chain aggregate into one chain-level unmatched row", () => {
    const review = buildSupplyReview(
      fixedInputStub({ tempo: { current: 100 } }),
      "alpha",
      profile([
        { id: "tempo:0x20c000000000000000000000e09a4cfec804f102", reviewDisposition: "unresolved" },
        { id: "tempo:0x20c000000000000000000000383a23bacb546ab9", reviewDisposition: "unresolved" },
      ] as unknown as BridgeRoutes),
    )!;
    expectAmbiguousChain(review, "tempo");
  });

  it("normalizes captured display names to route chain ids", () => {
    const review = buildSupplyReview(
      fixedInputStub({ Ethereum: { current: 60 }, "OP Mainnet": { current: 25 }, BSC: { current: 15 } }),
      "alpha",
      profile([
        ETH_ROUTE,
        { id: "optimism:bridge", reviewDisposition: "reviewed" } as unknown as BridgeRoutes[number],
        { id: "bsc:bridge", reviewDisposition: "reviewed" } as unknown as BridgeRoutes[number],
      ]),
    )!;
    expect(review.selectedBridgeRoutes.map((r) => r.deploymentRouteKey)).toEqual(["bsc:bridge", "ethereum:native", "optimism:bridge"]);
    expect(review.selectedRouteSupplyShare).toBe(1);
    expect(review.unknownRouteSupplyShare).toBe(0);
  });

  it("keeps chains with multiple route rows unknown rather than splitting supply", () => {
    const review = buildSupplyReview(
      fixedInputStub({ ethereum: { current: 100 } }), "alpha", profile([ETH_ROUTE, { ...ETH_ROUTE, id: "ethereum:wormhole" }]),
    )!;
    expectAmbiguousChain(review, "ethereum");
  });

  it("resolves an exact canonical native partition like the same reviewed asset without rows", () => {
    const clockSec = v9TestClockSec();
    const bridgeRouteRisk = reviewedProfile([], clockSec, { tier: "single-chain-or-native" });
    const contracts = [{ chain: "ethereum", address: "0x01" }];
    const meta = { id: "alpha", bridgeRouteRisk, contracts } as unknown as V9ExtensionRegistryMeta;
    const rows = { Ethereum: { current: 100 } };
    const review = buildSupplyReview(fixedInputStub(rows), "alpha", bridgeRouteRisk, { meta })!;
    const exact = adaptAlpha(bridgeRouteRisk, review, clockSec, rows, { contracts });
    const absent = adaptAlpha(bridgeRouteRisk, null, clockSec, undefined, { contracts });

    expect(review).toMatchObject({
      selectedRouteSupplyShare: 1, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0,
      selectedBridgeRoutes: [{ supplyUsd: 100, supplyShare: 1, reviewState: "selected-reviewed", reviewedRouteKind: "native" }],
    });
    expectNativeCoverage(exact);
    expect(exact.review.status.applicability.state).toBe(absent.review.status.applicability.state);

    const foreign = buildSupplyReview(fixedInputStub({ Base: { current: 100 } }), "alpha", bridgeRouteRisk, { meta })!;
    const foreignBridge = adaptAlpha(bridgeRouteRisk, foreign, clockSec, undefined, { contracts });
    expect(foreign.unknownRouteSupplyShare).toBe(1);
    expect(foreignBridge.controls).toMatchObject([{ deploymentKey: "unmatched-chain:alpha:base", materialSupplyShare: 1 }]);
    expect(foreignBridge.review.status.applicability.state).toBe("required");
  });

  it("attributes same-chain reviewed native share classes without inventing a within-chain split", () => {
    const clockSec = v9TestClockSec();
    const bridgeRouteRisk = reviewedProfile(nativeShareClasses(), clockSec);
    const rows = { Ethereum: { current: 100 } };
    const review = buildSupplyReview(fixedInputStub(rows), "alpha", bridgeRouteRisk)!;
    const bridge = adaptAlpha(bridgeRouteRisk, review, clockSec, rows);

    expect(review.selectedBridgeRoutes).toMatchObject([{ supplyUsd: 100, supplyShare: 1, reviewState: "selected-reviewed", reviewedRouteKind: "native" }]);
    expect(review.unknownRouteSupplyShare).toBe(0);
    expect(review.selectedRouteSupplyShare).toBe(1);
    expect(routeSupplyShare(review, "ethereum:native")).toBeNull();
    expect(routeSupplyShare(review, "ethereum:class-i")).toBeNull();
    expectNativeCoverage(bridge);
  });

  it.each(["bridge", "unreviewed"] as const)(
    "keeps a material same-chain aggregate unknown when one candidate is %s",
    (candidateKind) => {
      const clockSec = v9TestClockSec();
      const candidate = candidateKind === "bridge"
        ? { ...ETH_ROUTE, id: "ethereum:bridge", routeClass: "third-party", issuanceModel: "wrapped-representation", semantics: "lock-mint", riskTier: "external-lock-mint" }
        : { ...ETH_ROUTE, id: "ethereum:unreviewed", semantics: "native-mint", reviewDisposition: "unreviewed" };
      const bridgeRouteRisk = reviewedProfile([{ ...ETH_ROUTE, semantics: "native-mint" }, candidate] as BridgeRoutes, clockSec);
      const review = buildSupplyReview(fixedInputStub({ Ethereum: { current: 100 } }), "alpha", bridgeRouteRisk)!;
      const bridge = adaptAlpha(bridgeRouteRisk, review, clockSec);

      expectAmbiguousChain(review, "ethereum");
      expect(bridge.controls).toContainEqual(expect.objectContaining({
        deploymentKey: "ambiguous-chain:alpha:ethereum", materialSupplyShare: 1, authority: expect.objectContaining({ model: "unknown" }),
      }));
      expect(bridge.review.status.applicability.state).toBe("required");
      expect(bridge.review.status.observationState).toBe("bounded-unknown");
    },
  );

  it("does not use native share-class labels to erase a referenced bridge control", () => {
    const bridgeRouteRisk = {
      ...profile(nativeShareClasses()),
      controls: [{ routeRefs: ["ethereum:class-i"], capabilities: ["bridge-mint"] }],
    } as unknown as BridgeRouteRiskProfile;
    const review = buildSupplyReview(fixedInputStub({ Ethereum: { current: 100 } }), "alpha", bridgeRouteRisk)!;
    expectAmbiguousChain(review, "ethereum");
    expect(review.selectedRouteSupplyShare).toBe(0);
  });

  it("pools uncanonicalized labels and scopes unmatched failure domains to the asset", () => {
    const fixed = fixedInputStub({ ethereum: { current: 80 }, "Future Chain": { current: 12 }, future_chain: { current: 8 } });
    const alpha = buildSupplyReview(fixed, "alpha", profile([ETH_ROUTE]))!;
    const beta = buildSupplyReview({ ...fixed, chainCirculatingById: { beta: fixed.chainCirculatingById.alpha } }, "beta", profile([ETH_ROUTE]))!;

    expect(alpha.selectedBridgeRoutes.find((r) => r.reviewState === "unmatched")).toEqual({
      deploymentRouteKey: "unmatched-chain-label-pool:alpha", reviewState: "unmatched", supplyShare: 0.2, supplyUsd: 20,
    });
    expect(beta.selectedBridgeRoutes.find((r) => r.reviewState === "unmatched")?.deploymentRouteKey).toBe("unmatched-chain-label-pool:beta");
    expect(alpha.failureDomains).toContainEqual({ kind: "bridge-route", key: "unmatched-chain-label-pool:alpha" });
    expect(beta.failureDomains).toContainEqual({ kind: "bridge-route", key: "unmatched-chain-label-pool:beta" });
    expect(alpha.failureDomains).not.toContainEqual({ kind: "bridge-route", key: "unmatched-chain-label-pool:beta" });
  });

  const xautProfile = xautRiskReview.bridgeRouteRisk as BridgeRouteRiskProfile;
  const xautGroupRouteIds = () => xautProfile.routes!.filter((r) => r.representationId === "xaut0-omnichain").map((r) => r.id).sort();

  it("conserves aggregate-only XAUT across free canonical supply and the XAUt0 lock/mint pool", () => {
    const aggregateSupplyUsd = 2_480_000_000;
    const partition = deriveXautRepresentationGroupSupplyAttribution({
      aggregateSupplyUsd, registryFingerprint: "a".repeat(64), scoringClockSec: 1_774_000_000, observation: makeXautObservation({ clockSec: 1_774_000_000 }),
    });
    expect(partition).not.toBeNull();
    expect(partition!.canonical.currentSupplyUsd + partition!.representationGroup.currentSupplyUsd).toBe(aggregateSupplyUsd);

    const fixedInput = {
      chainCirculatingById: { "xaut-tether": {} },
      aggregateCirculatingById: { "xaut-tether": { circulating: { peggedGOLD: aggregateSupplyUsd }, observedAtSec: 1_774_000_000 } },
      safetyScoreV9SupplyAttributionById: { "xaut-tether": partition! },
    } as unknown as ReportCardsFixedInput;
    const review = buildSupplyReview(fixedInput, "xaut-tether", xautProfile)!;
    expect(review.selectedBridgeRoutes).toHaveLength(2);
    expect(review.selectedBridgeRoutes).toContainEqual(expect.objectContaining({
      deploymentRouteKey: XAUT_ETH_ROUTE, reviewState: "selected-reviewed", reviewedRouteKind: "native",
    }));
    expect(review.selectedBridgeRoutes).toContainEqual(expect.objectContaining({
      deploymentRouteKey: XAUT_GROUP_KEY, reviewState: "selected-reviewed", reviewedRouteKind: "controlled",
    }));
    expectCompletePartition(review);
    expect(review.selectedBridgeRoutes.reduce((sum, r) => sum + r.supplyUsd, 0)).toBe(aggregateSupplyUsd);
    expect(review.selectedBridgeRoutes.filter((r) => r.deploymentRouteKey.includes("xaut0-omnichain"))).toHaveLength(1);
    expect(review.failureDomains).toEqual(XAUT_DOMAINS.map((key) => ({ kind: "bridge-route", key })));
  });

  it.each([
    [9.99, "selected-reviewed", 1, 0],
    [10, "selected-unresolved", 0.9, 0.1],
  ] as const)("classifies a representation group with %s percent supply at the materiality boundary", (groupUsd, reviewState, selectedShare, unreviewedShare) => {
    const review = buildSupplyReview(xautGroupInput(groupUsd, xautGroupRouteIds()), "xaut-tether", xautProfile)!;
    expect(review.selectedBridgeRoutes.find((r) => r.deploymentRouteKey.startsWith("representation-group:")))
      .toMatchObject({ reviewState, supplyShare: groupUsd / 100 });
    expect(review.selectedRouteSupplyShare).toBe(selectedShare);
    expect(review.unknownRouteSupplyShare).toBe(0);
    expect(review.unreviewedRouteSupplyShare).toBe(unreviewedShare);
  });

  it("fails closed when a representation-group packet omits one reviewed route", () => {
    expect(buildSupplyReview(xautGroupInput(10, xautGroupRouteIds().slice(0, -1)), "xaut-tether", xautProfile)).toBeNull();
  });

  it("preserves the measured pool and emits one lapsed row when a representation-group member is retired", () => {
    const clockSec = Date.parse("2026-12-23T11:18:04Z") / 1_000;
    const retired = structuredClone(xautProfile);
    const member = retired.routes!.find((route) => route.representationId === "xaut0-omnichain")!;
    Object.assign(member, { reviewDisposition: "retired", retiredReason: "Retired member route for pooled lapse parity", scope: "unknown", routeClass: "unknown", issuanceModel: "unknown", semantics: "unknown", riskTier: "opaque-or-unknown" });
    delete member.observedAt;
    delete member.sources;
    const input = { ...xautGroupInput(4.85, xautGroupRouteIds()), clockSec } as unknown as ReportCardsFixedInput;
    const review = buildSupplyReview(input, "xaut-tether", retired)!;
    expect(review.selectedBridgeRoutes.find((r) => r.deploymentRouteKey === XAUT_GROUP_KEY)?.supplyShare).toBeCloseTo(0.0485, 8);
    const adapted = adaptBridgeReview({ id: "xaut-tether", bridgeRouteRisk: retired } as unknown as V9ExtensionRegistryMeta, review, 2, new ReviewEvidenceBuilder("xaut-tether", clockSec), clockSec);
    expect(adapted.controls).toHaveLength(1);
    expect(adapted.controls[0]?.materialSupplyShare).toBeCloseTo(0.0485, 8);
    expect(adapted.review.routes).toEqual([{ controlKey: adapted.controls[0]!.controlKey, tier: "opaque-or-unknown", lapsedReview: true }]);
  });
});

describe("provider-origin HyperEVM supply identity", () => {
  const identities = [
    ["usdt-tether", "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb"],
    ["usde-ethena", "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34"],
    ["m-m0", "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b"],
    ["frxusd-frax", "0x80eede496655fb9047dd39d9f418d5483ed600df"],
    ["rusd-reservoir", "0x866d66f64fb81461903e1e38d998e747ecf35e78"],
    ["bold-liquity", "0x84533b1512a3a23f0c9668d88fdf86feffdbb11a"],
    ["feusd-felix", "0x02c6a2fa58cc01a18b8d9e00ea48d65e4df26c70"],
    ["usdxl-last", "0xca79db4b49f608ef54a5cb813fbed3a6387bc645"],
    ["usdm-monetrix", "0xe2d2959f89b6389deb624bf076fe7d9e5401f377"],
    ["usdv-delpho", "0x8c6eb3c8d1fddc752684274fb4a3eb98dbe9cd26"],
    ["usdp-parallel", "0xbe65f0f410a72bec163dc65d46c83699e957d588"],
  ] as const;

  const input = (assetId: string, label = "Hyperliquid L1"): ReportCardsFixedInput => ({
    chainCirculatingById: { [assetId]: { Ethereum: { current: 80 }, [label]: { current: 20 } } },
    safetyScoreV9SupplyAttributionById: {},
  } as unknown as ReportCardsFixedInput);

  const canonicalRoute = (id: string): BridgeRoutes[number] => ({
    ...ETH_ROUTE, id, routeClass: "canonical", issuanceModel: "bridge-representation",
  });
  const routes = (address: string) => [
    ETH_ROUTE, canonicalRoute(`hyperevm:${address}`), canonicalRoute("hyperliquid:core-token"),
  ];

  for (const [title, label] of [
    ["joins the provider EVM observation for %s without changing its amount", "Hyperliquid L1"],
    ["also joins the raw SDK hyperliquid chain label for %s", "hyperliquid"],
  ] as const) {
    it.each(identities)(title, (assetId, address) => {
      const fixed = input(assetId, label);
      const review = buildSupplyReview(fixed, assetId, profile(routes(address)))!;
      expect(routeSupplyShare(review, `hyperevm:${address}`)).toBe(0.2);
      if (label === "Hyperliquid L1") {
        expect(routeSupplyShare(review, "hyperliquid:core-token")).toBeNull();
        expect(review.selectedBridgeRoutes.reduce((sum, r) => sum + r.supplyUsd, 0)).toBe(100);
      }
      expect(fixed.chainCirculatingById[assetId]![label]!.current).toBe(20);
      expect(transferMaterialScope(fixed, assetId, ACTIVE_META_BY_ID.get(assetId)!, null, undefined, review).materialDeploymentKeys)
        .toContain(`hyperevm:${address}`);
    });
  }

  it("keeps USDC's genuine HyperCore provider row on HyperCore", () => {
    const review = buildSupplyReview(input("usdc-circle"), "usdc-circle", profile(routes("0xevm")));
    expect(routeSupplyShare(review, "hyperliquid:core-token")).toBe(0.2);
    expect(routeSupplyShare(review, "hyperevm:0xevm")).toBeNull();
  });

  it.each(identities)("does not invent a split between competing EVM routes for %s", (assetId, address) => {
    const competing = [...routes(address), canonicalRoute("hyperevm:second")];
    const review = buildSupplyReview(input(assetId), assetId, profile(competing))!;
    expect(routeSupplyShare(review, `hyperevm:${address}`)).toBeNull();
    expect(review.selectedBridgeRoutes).toContainEqual({
      deploymentRouteKey: `ambiguous-chain:${assetId}:hyperevm`, supplyUsd: 20, supplyShare: 0.2, reviewState: "unmatched",
    });
  });

  it.each(identities)("requires the exact catalog deployment identity for %s", (assetId, address) => {
    const meta = ACTIVE_META_BY_ID.get(assetId)!;
    const review = buildSupplyReview(input(assetId), assetId, profile(routes(address)), {
      meta: { ...meta, contracts: meta.contracts?.filter(c => c.chain !== "hyperevm") },
    });
    expect(routeSupplyShare(review, "hyperliquid:core-token")).toBe(0.2);
    expect(routeSupplyShare(review, `hyperevm:${address}`)).toBeNull();
  });
});

describe("curated native single-route supply attribution", () => {
  const XDAI_PROFILE = xdaiRiskReview.bridgeRouteRisk as unknown as BridgeRouteRiskProfile;
  const XDAI_ROUTE_ID = "gnosis:0xe91d153e0b41518a2ce8dd3d7944fa863463a97d";
  const XDAI_AGGREGATE_USD = 56_937_503.6252543;

  const xdaiFixedInput = (overrides: { chainRows?: Record<string, { current: number }>; aggregate?: Record<string, unknown> | null } = {}): ReportCardsFixedInput => ({
    chainCirculatingById: { "xdai-gnosis": overrides.chainRows ?? {} },
    aggregateCirculatingById: {
      "xdai-gnosis": overrides.aggregate === undefined ? { circulating: { peggedUSD: XDAI_AGGREGATE_USD }, observedAtSec: null } : overrides.aggregate,
    },
  } as unknown as ReportCardsFixedInput);

  const xdaiReview = (overrides?: Parameters<typeof xdaiFixedInput>[0], prof = XDAI_PROFILE) =>
    buildSupplyReview(xdaiFixedInput(overrides), "xdai-gnosis", prof);

  it("attributes the published aggregate to the single reviewed xdai-gnosis route", () => {
    const review = xdaiReview()!;
    expect(review.selectedBridgeRoutes).toEqual([{
      deploymentRouteKey: XDAI_ROUTE_ID, supplyUsd: XDAI_AGGREGATE_USD, supplyShare: 1,
      reviewState: "selected-reviewed", reviewedRouteKind: "controlled",
    }]);
    expectCompletePartition(review);
    expect(review.failureDomains).toEqual([...(XDAI_PROFILE.routes![0]!.failureDomainKeys ?? [])].sort().map((key) => ({ kind: "bridge-route", key })));
    expect(routeSupplyShare(review, CURATED_NATIVE_SINGLE_ROUTE_SUPPLY_ATTRIBUTION["xdai-gnosis"]!.routeId)).toBe(1);
  });

  it("feeds materialSupplyShare 1 into every xdai bridge control via the attribution review", () => {
    const clockSec = v9TestClockSec();
    const meta = { id: "xdai-gnosis", mechanismArchetype: "crypto-backed", bridgeRouteRisk: XDAI_PROFILE } as unknown as V9ExtensionRegistryMeta;
    const review = xdaiReview();
    for (const [inputReview, expectedShare] of [[null, null], [review, 1]] as const) {
      const adapted = adaptBridgeReview(meta, inputReview, 1, new ReviewEvidenceBuilder("xdai-gnosis", clockSec), clockSec);
      expect(adapted.controls.length).toBeGreaterThan(0);
      expect(adapted.controls.every((c) => c.materialSupplyShare === expectedShare)).toBe(true);
    }
  });

  it("lets observed chain rows win over the curated attribution", () => {
    const review = xdaiReview({ chainRows: { gnosis: { current: 123 } }, aggregate: { circulating: { peggedUSD: 123 } } })!;
    expect(review.selectedBridgeRoutes).toHaveLength(1);
    expect(review.selectedBridgeRoutes[0]).toMatchObject({ deploymentRouteKey: XDAI_ROUTE_ID, supplyUsd: 123 });
  });

  it("fails closed when the profile route inventory does not match the curated entry", () => {
    const route = XDAI_PROFILE.routes![0]!;
    for (const routes of [
      [route, { ...route, id: "ethereum:0x00000000000000000000000000000000000000aa" }],
      [{ ...route, id: "gnosis:0x00000000000000000000000000000000000000bb" }],
      [{ ...route, reviewDisposition: "unresolved" as const }],
    ]) {
      expect(xdaiReview(undefined, { ...XDAI_PROFILE, routes } as BridgeRouteRiskProfile)).toBeNull();
    }
  });

  it("fails closed without a finite positive published aggregate", () => {
    for (const aggregate of [null, { circulating: { peggedUSD: 0 }, observedAtSec: null }]) {
      expect(xdaiReview({ aggregate })).toBeNull();
    }
  });

  it("does not attribute assets outside the curated table", () => {
    const fixedInput = {
      chainCirculatingById: { alpha: {} },
      aggregateCirculatingById: { alpha: { circulating: { peggedUSD: XDAI_AGGREGATE_USD }, observedAtSec: null } },
    } as unknown as ReportCardsFixedInput;
    expect(buildSupplyReview(fixedInput, "alpha", XDAI_PROFILE)).toBeNull();
  });
});

describe("escrow and unmatched-supply evidence log citations (#1683)", () => {
  const rows = ISSUE_1683_COMPACT_GRADES_ROWS;
  const row = (id: string) => rows.find((entry) => entry.stablecoinId === id)!;

  it("carries nonmaterial-bridge-supply-unmatched on exactly reUSD, sUSN and nOPAL", () => {
    for (const id of ["reusd-re-protocol", "susn-noon", "nopal-nest", "susde-ethena"]) {
      expect(row(id).ratingStatus, id).toBe("rated");
      expect(row(id).partialEvidence, id).toBeNull();
    }
    for (const id of ["reusd-re-protocol", "susn-noon", "nopal-nest"]) {
      expect(row(id).reasonCodes, id).toContain("nonmaterial-bridge-supply-unmatched");
    }
    expect(row("susde-ethena").reasonCodes.filter((code) => code.includes("bridge-supply"))).toEqual([]);
  });

  it("pins sUSN's ten-leg probe (Sophon, Sui in escrow residual)", () => {
    const probe = selectCuratedAggregateOnchainSupplyProbeContracts(ACTIVE_META_BY_ID.get("susn-noon")!)!;
    expect(probe.map(({ contract }) => contract.chain)).toEqual([
      "ethereum", "zksync", "starknet", "hyperevm", "base", "citrea", "berachain", "tac", "solana", "bsc",
    ]);
    expect(CURATED_AGGREGATE_ESCROW_RESIDUALS["susn-noon"]).toEqual({
      escrowAddress: "0xe24a3dc889621612422a64e6388927901608b91d",
      unattributedChainLabel: "sUSN unattributed bridge escrow",
    });
  });

  it("omits a single-route selected-unresolved chain from unmatchedRowIdentities", () => {
    const clockSec = v9TestClockSec();
    const chainRows = { Base: { current: 100 } };
    const bridgeRouteRisk = reviewedProfile([{ id: "base:0x1", reviewDisposition: "unresolved" } as unknown as BridgeRoutes[number]], clockSec);
    const review = buildSupplyReview(fixedInputStub(chainRows), "alpha", bridgeRouteRisk)!;
    const adapted = adaptAlpha(bridgeRouteRisk, review, clockSec, chainRows);
    expect(review.selectedBridgeRoutes).toEqual([{ deploymentRouteKey: "base:0x1", supplyUsd: 100, supplyShare: 1, reviewState: "selected-unresolved" }]);
    expect(review.unreviewedRouteSupplyShare).toBe(1);
    expect(adapted.review.diagnostics?.unmatchedRowIdentities).toEqual([]);
    expect(adapted.review.diagnostics?.unprovenRouteJoins).toEqual([{
      deploymentRouteKey: "base:0x1", reviewState: "selected-unresolved", reviewedRouteKind: null, supplyShare: 1,
      joinedControlKeys: [expect.any(String)], joinedControlSemanticsResolved: false, joinedControlSupplyShare: 1,
    }]);
  });

  it("keeps a subthreshold census residual out of both diagnostic lists beside a named failed join", () => {
    const clockSec = v9TestClockSec(), pinAt = clockSec - 60;
    const chainRows = { Ethereum: { current: 91 }, Base: { current: 5 }, Arbitrum: { current: 4 } };
    const bridgeRouteRisk = reviewedProfile([
      { ...ETH_ROUTE, id: `ethereum:${ADDR_1}`, destinationChain: "ethereum", contractAddress: ADDR_1 },
      { ...deploymentRoute("base", ADDR_2), issuanceModel: "bridge-representation" },
      { ...deploymentRoute("arbitrum", ADDR_3), issuanceModel: "bridge-representation" },
    ], clockSec);
    const contracts = [
      { chain: "ethereum", address: ADDR_1, decimals: 18 },
      { chain: "base", address: ADDR_2, decimals: 18 },
      { chain: "arbitrum", address: ADDR_3, decimals: 18 },
    ];
    const meta = { id: "alpha", bridgeRouteRisk, contracts } as unknown as V9ExtensionRegistryMeta;
    expect(deploymentSupplyCensusTargets({ assetIds: ["alpha"], metaById: new Map([["alpha", meta]]), chainCirculatingById: { alpha: chainRows } })).toEqual([{
      assetId: "alpha", gapRoutes: 0, reviewedRoutes: 3, rosterRoutes: 3, evmRoutes: 3, evmChains: ["arbitrum", "base", "ethereum"],
    }]);
    const censusRow = (chainId: string, tokenAddress: string, raw: string, usd: number, share: number) => ({
      routeId: `${chainId}:${tokenAddress}`, chainId, tokenAddress, readKind: "evm-total-supply" as const,
      pin: { kind: "evm-header" as const, blockNumber: 1, blockHash: `0x${"d".repeat(64)}`, blockTimeSec: pinAt, runtimeCodeSha256: "e".repeat(64) },
      decimals: 18, totalSupplyRaw: raw, referencePriceUsd: 1, referencePriceObservedAtSec: pinAt,
      supplyUsdUpper: usd, shareUpper: share, evidenceKind: "upper-bound" as const,
    });
    const census = SafetyScoreV9DeploymentSupplyCensusSchema.parse({
      model: "deployment-supply-census-v1", observedAtSec: clockSec,
      deployments: [
        censusRow("arbitrum", ADDR_3, "4000000000000000000", 4, 0.04),
        censusRow("base", ADDR_2, "500000000000000000", 0.5, 0.005),
        censusRow("ethereum", ADDR_1, "91000000000000000000", 91, 0.91),
      ],
      conservation: { aggregateSupplyUsd: 100, measuredSupplyUsd: 95.5, measuredShareSum: 0.955, relativeTolerance: 1e-12, absoluteToleranceUsd: 1e-6, rosterComplete: true, conserved: true },
      rejected: [],
    });
    const flat = (current: number) => ({ current, circulatingPrevDay: current, circulatingPrevWeek: current, circulatingPrevMonth: current });
    const capture = makeV9FixedInput({
      assetId: "alpha", clockSec,
      chainSupplyByChain: { Ethereum: flat(91), Base: flat(5), Arbitrum: flat(4) },
      aggregateCirculating: { peggedUSD: 100 }, supplyObservedAtSec: pinAt,
    });
    const fixedInput = {
      ...capture,
      safetyScoreV9DeploymentSupplyCensusById: { alpha: census },
      safetyScoreV9DeploymentSupplyCensusBinding: SafetyScoreV9DeploymentSupplyCensusBindingSchema.parse({
        generationId: "g", registryFingerprint: capture.registryFingerprint, sourceBaseInputGenerationId: capture.baseInputGenerationId,
      }),
    } as unknown as ReportCardsFixedInput;
    const admission = buildSafetyScoreV9SupplyAdmission(fixedInput, "alpha", bridgeRouteRisk);
    const review = admission.review!;
    const adapted = adaptAlpha(bridgeRouteRisk, review, clockSec, chainRows, { contracts }, 3, admission.censusDiagnostics);
    const byKey = new Map(review.selectedBridgeRoutes.map((r) => [r.deploymentRouteKey, r]));
    expect(byKey.get("ambiguous-chain:alpha:base")).toMatchObject({ reviewState: "unmatched", supplyUsd: 4.5 });
    expect(review.unknownRouteSupplyShare).toBeCloseTo(0.045, 9);
    expect(review.unreviewedRouteSupplyShare).toBe(0);
    expect(adapted.review.diagnostics?.unmatchedRowIdentities).toEqual([]);
    expect(adapted.review.diagnostics?.unprovenRouteJoins).toEqual([{
      deploymentRouteKey: `base:${ADDR_2}`, reviewState: "selected-reviewed", reviewedRouteKind: "controlled", supplyShare: 0.005,
      joinedControlKeys: [expect.any(String)], joinedControlSemanticsResolved: false, joinedControlSupplyShare: null,
    }]);
    expect(adapted.review.diagnostics?.deploymentSupplyCensus).toEqual([
      { deploymentRouteKey: `ethereum:${ADDR_1}`, code: V9_DEPLOYMENT_SUPPLY_SHARE_REQUIRES_REVIEWED_ESCROW },
    ]);
  });
});
