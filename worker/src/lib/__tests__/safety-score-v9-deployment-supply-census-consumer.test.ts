import { afterEach, describe, expect, it } from "vitest";
import type { BridgeRouteRiskProfile } from "@shared/types/stablecoin-meta-control-schemas";
import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import { adaptBridgeReview } from "../safety-score-v9/extension-bridge";
import type { V9ExtensionRegistryMeta } from "../safety-score-v9/extension-shared";
import {
  buildSafetyScoreV9SupplyAdmission,
  safetyScoreV9RouteSupplyShare,
  V9_DEPLOYMENT_SUPPLY_SHARE_REQUIRES_REVIEWED_ESCROW,
  buildSafetyScoreV9SupplyReview,
  type ReviewedProviderRowExclusionRow,
} from "../safety-score-v9/extension-supply";
import type { SafetyScoreV9CompilerInput } from "../safety-score-v9/native-input";
import {
  deploymentSupplyCensusMaxAgeSec,
  SafetyScoreV9DeploymentSupplyCensusSchema,
  type SafetyScoreV9DeploymentSupplyCensus,
  type V9DeploymentSupplyCensusRow,
} from "@shared/types/safety-score-v9-deployment-supply-census";
import type { V9FactGapV3, V9AssetFactsV3 } from "@shared/types/safety-score-v9-facts";
import type { V9EconomicControlAssetFacts } from "@shared/lib/safety-score-v9/control-primitives";
import type { SafetyScoreV9FactSetExtensionV2 } from "../safety-score-v9/fact-set-schema";
import {
  classifyV9DocumentationGap,
  type V9DocumentationAssetFacts,
} from "@shared/lib/safety-score-v9/documentation";
import { provenNullShareDeploymentBound, unresolvedDeploymentCohort } from "@shared/lib/safety-score-v9/control-bridge-join";
import { evaluateV9EconomicControl } from "@shared/lib/safety-score-v9/control";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { createV9FactGapV3 } from "@shared/lib/safety-score-v9/reasons";
import {
  boundedUnknown,
  makeDeploymentControl,
  makeEconomicControlArgs,
  makeEconomicControlFacts,
  makeSupplyPartition,
  requiredKnown,
  FRAX_PROVIDER_ROW_EXCLUSION_FIXTURE,
  noBridgeReview,
  noMintReview,
  noOracleReview,
} from "@shared/lib/__tests__/safety-score-v9-fixtures.test-support";
import { compileNativeV3FactSet, coreFixture } from "@shared/lib/__tests__/safety-score-v9-facts.fixture-support";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { makeV9FixedInput, v9CoinMaxReviewedAtSec } from "../../test-helpers/v9-fixed-input";
import {
  deriveNativeV9BaseInputGenerationId,
  normalizeSafetyScoreV9CompilerInput,
} from "../safety-score-v9/native-input";
import { buildSafetyScoreV9ReplayArtifact } from "../../../scripts/replay-safety-score-v9";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import type { CensusShareBoundaryRows, RecordedCensusGeneration } from "./safety-score-v9-supply-observation.test-support";
import { evaluateV9FactSet } from "@shared/lib/safety-score-v9/evaluate-set";
import { computeV9FactSetDigest } from "@shared/lib/safety-score-v9/facts";
import { compileSafetyScoreV9FactSetFromFixedInput } from "../safety-score-v9/fact-set";
import { materialityFixture } from "./safety-score-v9-fact-set.test-support";
import { ReviewedProviderRowExclusionSchema } from "@shared/types/safety-score-v9-supply-attribution";
import { SafetyScoreV9ReviewedTransferFactSchema } from "@shared/types/safety-score-v9-transfer-overlays";
import { buildSafetyScoreV9BaselineExtension } from "../safety-score-v9/extension";

const CLOCK_SEC = 1_793_294_244;
const ASSET_ID = "census-fixture";
const AGGREGATE_USD = 100;
const ETH_ROUTE = `ethereum:0x${"a".repeat(40)}`;
const ETH_SECOND_ROUTE = `ethereum:0x${"b".repeat(40)}`;
const BASE_ROUTE = `base:0x${"c".repeat(40)}`;
const BLOCK_HASH = `0x${"d".repeat(64)}`;
const CODE_HASH = "e".repeat(64);
const REGISTRY_FINGERPRINT = "9".repeat(64);
const BASE_INPUT_GENERATION_ID = `report-cards-input:v1:${"8".repeat(64)}`;
const CENSUS_GENERATION_ID = `safety-score-v9-deployment-supply-census:v1:${"7".repeat(64)}`;

function profile(): BridgeRouteRiskProfile {
  return {
    reviewedAt: new Date(CLOCK_SEC * 1000).toISOString().slice(0, 10),
    confidence: "verified",
    sources: [],
    routes: [
      { id: ETH_ROUTE, reviewDisposition: "reviewed", issuanceModel: "bridge-representation" },
      { id: ETH_SECOND_ROUTE, reviewDisposition: "reviewed", issuanceModel: "bridge-representation" },
      { id: BASE_ROUTE, reviewDisposition: "reviewed", issuanceModel: "bridge-representation" },
    ],
  } as unknown as BridgeRouteRiskProfile;
}

function row(routeId: string, shareUpper: number, pinAtSec = CLOCK_SEC - 60) {
  const chainId = routeId.slice(0, routeId.indexOf(":"));
  const tokenAddress = routeId.slice(routeId.indexOf(":") + 1);
  return {
    routeId,
    chainId,
    tokenAddress,
    readKind: "evm-total-supply" as const,
    pin: {
      kind: "evm-header" as const,
      blockNumber: 21_000_000,
      blockHash: BLOCK_HASH,
      blockTimeSec: pinAtSec,
      runtimeCodeSha256: CODE_HASH,
    },
    decimals: 18,
    totalSupplyRaw: "1000000",
    referencePriceUsd: 1,
    referencePriceObservedAtSec: pinAtSec,
    supplyUsdUpper: shareUpper * AGGREGATE_USD,
    shareUpper,
    evidenceKind: "upper-bound" as const,
  };
}

function packet(overrides: Partial<SafetyScoreV9DeploymentSupplyCensus> = {}): SafetyScoreV9DeploymentSupplyCensus {
  return {
    model: "deployment-supply-census-v1",
    observedAtSec: CLOCK_SEC - 60,
    deployments: [row(ETH_ROUTE, 0.005), row(ETH_SECOND_ROUTE, 0.37), row(BASE_ROUTE, 0.001)],
    conservation: {
      aggregateSupplyUsd: AGGREGATE_USD,
      measuredSupplyUsd: 37.6,
      measuredShareSum: 0.376,
      relativeTolerance: 1e-12,
      absoluteToleranceUsd: 0.000001,
      rosterComplete: true,
      conserved: true,
    },
    rejected: [],
    ...overrides,
  } as SafetyScoreV9DeploymentSupplyCensus;
}

function fixedInput(census: SafetyScoreV9DeploymentSupplyCensus | undefined): SafetyScoreV9CompilerInput {
  return {
    clockSec: CLOCK_SEC,
    registryFingerprint: REGISTRY_FINGERPRINT,
    baseInputGenerationId: BASE_INPUT_GENERATION_ID,
    aggregateCirculatingById: {
      [ASSET_ID]: { circulating: { peggedUSD: AGGREGATE_USD }, observedAtSec: CLOCK_SEC - 60 },
    },
    chainCirculatingById: { [ASSET_ID]: { ethereum: { current: 80 }, base: { current: 20 } } },
    safetyScoreV9SupplyAttributionById: {},
    ...(census === undefined ? {} : {
      safetyScoreV9DeploymentSupplyCensusById: { [ASSET_ID]: census },
      safetyScoreV9DeploymentSupplyCensusBinding: {
        generationId: CENSUS_GENERATION_ID,
        registryFingerprint: REGISTRY_FINGERPRINT,
        sourceBaseInputGenerationId: BASE_INPUT_GENERATION_ID,
      },
    }),
  } as unknown as SafetyScoreV9CompilerInput;
}

function review(census: SafetyScoreV9DeploymentSupplyCensus | undefined) {
  return buildSafetyScoreV9SupplyAdmission(fixedInput(census), ASSET_ID, profile());
}

const expectNoUpperBoundRoute = (result: { selectedBridgeRoutes: Array<{ evidenceKind?: string }> } | null | undefined) =>
  expect(result!.selectedBridgeRoutes.some((route) => route.evidenceKind === "upper-bound")).toBe(false);

describe("deployment supply census admission", () => {
  it("admits only sub-bar deployments as upper-bound rows and keeps the chain residual", () => {
    const { review: result, censusDiagnostics } = review(packet());
    const byKey = new Map(result!.selectedBridgeRoutes.map((route) => [route.deploymentRouteKey, route]));
    // 0.005 < 0.01 documents through the partition bound, never through a share.
    expect(byKey.get(ETH_ROUTE)).toMatchObject({ evidenceKind: "upper-bound", supplyShare: 0.005 });
    expect(byKey.get(BASE_ROUTE)).toMatchObject({ evidenceKind: "upper-bound", supplyShare: 0.001 });
    // 0.37 >= 0.01 has no reviewed escrow rule or exact read: no row, datum required.
    expect(byKey.has(ETH_SECOND_ROUTE)).toBe(false);
    // The unmeasured siblings keep one ambiguous residual identical to the
    // pre-census chain row, so no unmeasured deployment is narrowed to zero.
    expect(byKey.get(`ambiguous-chain:${ASSET_ID}:ethereum`)).toMatchObject({
      reviewState: "unmatched",
      supplyShare: 0.8 - 0.005,
    });
    expect(byKey.get(`ambiguous-chain:${ASSET_ID}:base`)).toMatchObject({
      reviewState: "unmatched",
      supplyShare: 0.2 - 0.001,
    });
    // The partition still reconciles to the whole.
    const rowShare = result!.selectedBridgeRoutes.reduce((sum, route) => sum + route.supplyShare, 0);
    expect(rowShare).toBeCloseTo(1, 9);
    expect(censusDiagnostics).toEqual([
      { deploymentRouteKey: ETH_SECOND_ROUTE, code: V9_DEPLOYMENT_SUPPLY_SHARE_REQUIRES_REVIEWED_ESCROW },
    ]);
  });

  const mkConservation = (measuredSupplyUsd: number, measuredShareSum: number) => ({
    aggregateSupplyUsd: AGGREGATE_USD, measuredSupplyUsd, measuredShareSum,
    relativeTolerance: 1e-12, absoluteToleranceUsd: 0.000001, rosterComplete: true, conserved: true,
  });

  it("admits 0.099999 as an upper bound and requires the datum at exactly 0.10", () => {
    const { review: below } = review(packet({
      deployments: [row(ETH_ROUTE, 0.099999), row(ETH_SECOND_ROUTE, 0), row(BASE_ROUTE, 0.05)],
      conservation: mkConservation(9.9999 + 0 + 5, 0.099999 + 0 + 0.05),
    }));
    const belowRows = new Map(below!.selectedBridgeRoutes.map((r) => [r.deploymentRouteKey, r]));
    expect(belowRows.get(ETH_ROUTE)).toMatchObject({ evidenceKind: "upper-bound", supplyShare: 0.099999 });
    expect(belowRows.get(ETH_ROUTE)?.supplyShare).toBeLessThan(0.1);
    expect(belowRows.get(BASE_ROUTE)).toMatchObject({ evidenceKind: "upper-bound", supplyShare: 0.05 });
    expect(safetyScoreV9RouteSupplyShare(below, ETH_ROUTE)).toBeNull();
    expect(safetyScoreV9RouteSupplyShare(below, BASE_ROUTE)).toBeNull();

    const { review: atBar, censusDiagnostics: atBarDiagnostics } = review(packet({
      deployments: [row(ETH_ROUTE, 0.1), row(ETH_SECOND_ROUTE, 0), row(BASE_ROUTE, 0.001)],
      conservation: mkConservation(10 + 0 + 0.1, 0.101),
    }));
    expect(atBar!.selectedBridgeRoutes.some((r) => r.deploymentRouteKey === ETH_ROUTE)).toBe(false);
    expect(atBarDiagnostics).toContainEqual({ deploymentRouteKey: ETH_ROUTE, code: V9_DEPLOYMENT_SUPPLY_SHARE_REQUIRES_REVIEWED_ESCROW });
  });

  it("keeps an exact single-route provider share when a sub-material census bound is no tighter", () => {
    const input = {
      ...fixedInput(packet({ deployments: [row(ETH_ROUTE, 0.05), row(ETH_SECOND_ROUTE, 0.91), row(BASE_ROUTE, 0.04)], conservation: mkConservation(100, 1) })),
      chainCirculatingById: { [ASSET_ID]: { ethereum: { current: 96 }, base: { current: 4 } } },
    } as SafetyScoreV9CompilerInput;
    const { review: result } = buildSafetyScoreV9SupplyAdmission(input, ASSET_ID, profile());
    const byKey = new Map(result!.selectedBridgeRoutes.map((r) => [r.deploymentRouteKey, r]));
    expect(byKey.get(ETH_ROUTE)).toMatchObject({ evidenceKind: "upper-bound", supplyShare: 0.05 });
    expect(safetyScoreV9RouteSupplyShare(result, ETH_ROUTE)).toBeNull();
    expect(byKey.get(BASE_ROUTE)?.evidenceKind).toBeUndefined();
    expect(safetyScoreV9RouteSupplyShare(result, BASE_ROUTE)).toBeCloseTo(0.04, 12);
  });

  it("rejects census admission when provider chain rows do not conserve to aggregate supply", () => {
    const input = {
      ...fixedInput(packet({ deployments: [row(ETH_ROUTE, 0.05), row(ETH_SECOND_ROUTE, 0.37), row(BASE_ROUTE, 0.001)], conservation: mkConservation(42.1, 0.421) })),
      chainCirculatingById: { [ASSET_ID]: { ethereum: { current: 90 }, base: { current: 30 } } },
    } as SafetyScoreV9CompilerInput;
    const { review: result, censusDiagnostics } = buildSafetyScoreV9SupplyAdmission(input, ASSET_ID, profile());
    expect(result!.selectedBridgeRoutes.some((r) => r.evidenceKind === "upper-bound")).toBe(false);
    expect(censusDiagnostics).toEqual([{ deploymentRouteKey: null, code: "census-rejected:conservation-breach" }]);
  });

  it("keeps a bound out of every control share join, deployment or global scope", () => {
    const { review: result } = review(packet());
    // No control can take a bound as its material supply share; the bound only
    // reaches the scorer through the reconciled partition.
    expect(safetyScoreV9RouteSupplyShare(result, ETH_ROUTE)).toBeNull();
    expect(safetyScoreV9RouteSupplyShare(result, BASE_ROUTE)).toBeNull();
    expect(safetyScoreV9RouteSupplyShare(result, ETH_SECOND_ROUTE)).toBeNull();
  });

  it("serves the one declared per-source census window, not the capture window", () => {
    const observedAtSec = CLOCK_SEC - 5_399;
    const { review: within, censusDiagnostics: withinDiagnostics } = review(packet({
      observedAtSec,
      deployments: [row(ETH_ROUTE, 0.005, observedAtSec - 60)],
    }));
    expect(within!.selectedBridgeRoutes.some((route) => route.evidenceKind === "upper-bound")).toBe(true);
    expect(withinDiagnostics).not.toContainEqual({
      deploymentRouteKey: null,
      code: "census-rejected:observation-stale",
    });

    const { review: beyond, censusDiagnostics: beyondDiagnostics } = review(packet({
      observedAtSec: CLOCK_SEC - 5_401,
      deployments: [row(ETH_ROUTE, 0.005, CLOCK_SEC - 5_401 - 60)],
    }));
    expect(beyond!.selectedBridgeRoutes.some((route) => route.evidenceKind === "upper-bound")).toBe(false);
    expect(beyondDiagnostics).toContainEqual({
      deploymentRouteKey: null,
      code: "census-rejected:observation-stale",
    });
  });

  it("rejects a packet dated after the capture clock", () => {
    const { review: result, censusDiagnostics } = review(packet({ observedAtSec: CLOCK_SEC + 1 }));
    expectNoUpperBoundRoute(result);
    expect(censusDiagnostics).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:future-dated-pin" },
    ]);
  });

  it("rejects a bound whose route is not in the reviewed inventory", () => {
    const unreviewedRoute = `base:0x${"f".repeat(40)}`;
    const { review: result, censusDiagnostics } = review(packet({
      deployments: [row(unreviewedRoute, 0.005)],
      conservation: { ...packet().conservation, measuredSupplyUsd: 0.5, measuredShareSum: 0.005 },
    }));
    expectNoUpperBoundRoute(result);
    expect(censusDiagnostics).toEqual([
      { deploymentRouteKey: unreviewedRoute, code: "census-rejected:route-unreviewed" },
    ]);
  });

  it("admits a census captured under the previous prepare cycle's base input", () => {
    // Production shape: the census run binds the source it measured (10:17's
    // base id); the publication that reads it is prepared one cycle later, so
    // its own base id differs. The carrier generation was admitted by its
    // source clock, so the packet is evidence for this roster, not for the
    // producer's base id.
    const bound = fixedInput(packet());
    const nextCycle = {
      ...bound,
      baseInputGenerationId: `report-cards-input:v1:${"3".repeat(64)}`,
    } as SafetyScoreV9CompilerInput;
    const { review: admitted, censusDiagnostics } = buildSafetyScoreV9SupplyAdmission(
      nextCycle,
      ASSET_ID,
      profile(),
    );
    expect(admitted!.selectedBridgeRoutes.some((route) => route.evidenceKind === "upper-bound")).toBe(true);
    expect(censusDiagnostics.some((entry) => entry.code.startsWith("census-rejected:"))).toBe(false);
  });

  it("rejects an unbound census map and one built under another roster", () => {
    const bound = fixedInput(packet());
    const unbound = { ...bound, safetyScoreV9DeploymentSupplyCensusBinding: undefined };
    const { review: unboundReview, censusDiagnostics: unboundDiagnostics } =
      buildSafetyScoreV9SupplyAdmission(unbound, ASSET_ID, profile());
    expect(unboundReview!.selectedBridgeRoutes.some((route) => route.evidenceKind === "upper-bound")).toBe(false);
    expect(unboundDiagnostics).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:generation-unbound" },
    ]);

    const foreignRoster = {
      ...bound,
      safetyScoreV9DeploymentSupplyCensusBinding: {
        ...bound.safetyScoreV9DeploymentSupplyCensusBinding!,
        registryFingerprint: "0".repeat(64),
      },
    };
    const { review: mismatched, censusDiagnostics: mismatchedDiagnostics } = buildSafetyScoreV9SupplyAdmission(
      foreignRoster,
      ASSET_ID,
      profile(),
    );
    expect(mismatched!.selectedBridgeRoutes.some((route) => route.evidenceKind === "upper-bound")).toBe(false);
    expect(mismatchedDiagnostics).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:generation-mismatch" },
    ]);
  });

  it("returns an expired bound to required with a named rejection", () => {
    const { review: result, censusDiagnostics } = review(packet({
      observedAtSec: CLOCK_SEC - 5_401,
      deployments: [row(ETH_ROUTE, 0.005, CLOCK_SEC - 5_461), row(ETH_SECOND_ROUTE, 0.37, CLOCK_SEC - 5_461),
        row(BASE_ROUTE, 0.001, CLOCK_SEC - 5_461)],
    }));
    expectNoUpperBoundRoute(result);
    expect(censusDiagnostics).toContainEqual({
      deploymentRouteKey: null,
      code: "census-rejected:observation-stale",
    });
    // The ordinary lane still publishes its own rows: nothing is carried forward.
    expect(result!.selectedBridgeRoutes.map((route) => route.deploymentRouteKey)).toEqual([
      `ambiguous-chain:${ASSET_ID}:ethereum`,
      BASE_ROUTE,
    ]);
  });

  it("refuses a packet that cannot claim conservation", () => {
    const { review: result, censusDiagnostics } = review(packet({
      conservation: {
        ...packet().conservation,
        rosterComplete: false,
        conserved: false,
      },
    }));
    expectNoUpperBoundRoute(result);
    expect(censusDiagnostics).toContainEqual({
      deploymentRouteKey: null,
      code: "census-rejected:roster-incomplete",
    });
  });

  it("leaves the replay lane byte-identical when no census packet is present", () => {
    const { review: withoutCensus, censusDiagnostics } = review(undefined);
    expect(withoutCensus!.selectedBridgeRoutes.some((route) => route.evidenceKind === "upper-bound")).toBe(false);
    expect(censusDiagnostics).toEqual([]);
  });

  it("forwards per-deployment packet rejections into the diagnostic band", () => {
    const { censusDiagnostics } = review(packet({
      deployments: [row(BASE_ROUTE, 0.001)],
      conservation: {
        aggregateSupplyUsd: AGGREGATE_USD,
        measuredSupplyUsd: 0.1,
        measuredShareSum: 0.001,
        relativeTolerance: 1e-12,
        absoluteToleranceUsd: 0.000001,
        rosterComplete: true,
        conserved: true,
      },
      rejected: [{ routeId: ETH_ROUTE, code: "census-rejected:observation-stale" }],
    }));
    expect(censusDiagnostics).toContainEqual({
      deploymentRouteKey: ETH_ROUTE,
      code: "census-rejected:observation-stale",
    });
  });

  it.each([
    ["missing", undefined],
    ["zero", { circulating: { peggedUSD: 0 }, observedAtSec: CLOCK_SEC - 60 }],
  ] as const)("names an unavailable denominator read, never a breach, when the aggregate is %s", (_label, aggregate) => {
    const base = fixedInput(packet());
    const input = {
      ...base,
      aggregateCirculatingById: aggregate === undefined ? {} : { [ASSET_ID]: aggregate },
    } as SafetyScoreV9CompilerInput;
    const { review: result, censusDiagnostics } = buildSafetyScoreV9SupplyAdmission(input, ASSET_ID, profile());
    expectNoUpperBoundRoute(result);
    expect(censusDiagnostics).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:read-unavailable" },
    ]);
  });

  it("keeps the producer's unavailable denominator read as the only reason", () => {
    const { review: result, censusDiagnostics } = review(packet({
      deployments: [],
      conservation: { ...packet().conservation, rosterComplete: false, conserved: false },
      rejected: [{ routeId: null, code: "census-rejected:read-unavailable" }],
    }));
    expectNoUpperBoundRoute(result);
    expect(censusDiagnostics).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:read-unavailable" },
    ]);
  });

  it("keeps conservation-breach for a packet bounded against another denominator", () => {
    const { review: result, censusDiagnostics } = review(packet({
      conservation: { ...packet().conservation, aggregateSupplyUsd: AGGREGATE_USD * 2 },
    }));
    expectNoUpperBoundRoute(result);
    expect(censusDiagnostics).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:conservation-breach" },
    ]);
  });

  it("publishes recorded rejections for an asset whose supply review is null", () => {
    const meta = { id: ASSET_ID, bridgeRouteRisk: profile() } as unknown as V9ExtensionRegistryMeta;
    const bound = fixedInput(packet());
    // No per-chain rows, so no supply review exists to carry the diagnostics.
    const input = {
      ...bound,
      chainCirculatingById: {},
      safetyScoreV9DeploymentSupplyCensusBinding: {
        ...bound.safetyScoreV9DeploymentSupplyCensusBinding!,
        registryFingerprint: "0".repeat(64),
      },
    } as SafetyScoreV9CompilerInput;
    const rejected = buildSafetyScoreV9SupplyAdmission(input, ASSET_ID, profile());
    expect(rejected.review).toBeNull();
    const bridge = adaptBridgeReview(
      meta, null, 0, new ReviewEvidenceBuilder(ASSET_ID, CLOCK_SEC), CLOCK_SEC, undefined, rejected.censusDiagnostics,
    );
    expect(bridge.review.diagnostics?.deploymentSupplyCensus).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:generation-mismatch" },
    ]);

    // The next build for the same asset has no packet, so nothing is carried over.
    const cleared = {
      ...fixedInput(undefined),
      chainCirculatingById: {},
      aggregateCirculatingById: {},
    } as SafetyScoreV9CompilerInput;
    const withoutPacket = buildSafetyScoreV9SupplyAdmission(cleared, ASSET_ID, profile());
    expect(withoutPacket.review).toBeNull();
    const noBand = adaptBridgeReview(
      meta, null, 0, new ReviewEvidenceBuilder(ASSET_ID, CLOCK_SEC), CLOCK_SEC, undefined, withoutPacket.censusDiagnostics,
    );
    expect(noBand.review.diagnostics?.deploymentSupplyCensus).toBeUndefined();
  });
});

/**
 * SA-6 end-to-end proof of v10.38 census admission through SA-3's consumer.
 *
 * Fixtures come from p-census SA-2a's recorded RPC generation
 * (`rpc-generation.json.gz`, verbatim request bodies plus the rows the
 * reader produced at a pinned header) and its deterministic 1% boundary
 * generation (`share-boundary-rows.json.gz`, exact integer reads). The tests build
 * the C4 packet the way SA-5 does — rows plus row-derived conservation — and
 * never import a p-census module.
 */

const SUPPLY_POLICY = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
const recordedGeneration = readGzipJsonFixture<RecordedCensusGeneration>(
  new URL("./fixtures/deployment-supply-census-evm/rpc-generation.json.gz", import.meta.url),
);
const shareBoundaryRows = readGzipJsonFixture<CensusShareBoundaryRows>(
  new URL("./fixtures/deployment-supply-census-evm/share-boundary-rows.json.gz", import.meta.url),
);
const RECORDED_CLOCK_SEC = recordedGeneration.clockSec;
const BOUNDARY_CLOCK_SEC = shareBoundaryRows.policy.documentationImmaterialSharePct === 1
  ? shareBoundaryRows.documents.pin.blockTimeSec + 60
  : 0;
const BOUNDARY_ROUTE = shareBoundaryRows.documents.routeId;
const BREACH_ROUTE = `movement:0x${"c".repeat(64)}`;
const USDC_ASSET = "usdc-circle";

type SupplyReview = NonNullable<SafetyScoreV9FactSetExtensionV2["assets"][number]["supplyReview"]>;

const compiledBase = compileNativeV3FactSet(coreFixture());
const baseDocumentationFacts = compiledBase.assets.find((asset) => asset.assetId === "alpha")!;

interface PacketOptions {
  readonly aggregateSupplyUsd: number;
  readonly observedAtSec: number;
  readonly rosterComplete?: boolean;
  readonly conserved?: boolean;
  readonly rejected?: SafetyScoreV9DeploymentSupplyCensus["rejected"];
}

function packetFromRows(
  rows: readonly V9DeploymentSupplyCensusRow[],
  options: PacketOptions,
): SafetyScoreV9DeploymentSupplyCensus {
  return {
    model: "deployment-supply-census-v1",
    observedAtSec: options.observedAtSec,
    deployments: [...rows],
    conservation: {
      aggregateSupplyUsd: options.aggregateSupplyUsd,
      measuredSupplyUsd: rows.reduce((sum, row) => sum + row.supplyUsdUpper, 0),
      measuredShareSum: rows.reduce((sum, row) => sum + row.shareUpper, 0),
      relativeTolerance: SUPPLY_POLICY.conservationRelativeTolerance,
      absoluteToleranceUsd: SUPPLY_POLICY.conservationAbsoluteToleranceUsd,
      rosterComplete: options.rosterComplete ?? true,
      conserved: options.conserved ?? true,
    },
    rejected: [...(options.rejected ?? [])],
  };
}

function profileWithRoutes(routeIds: readonly string[]): BridgeRouteRiskProfile {
  return {
    routes: routeIds.map((id) => ({
      id,
      reviewDisposition: "reviewed",
      issuanceModel: "bridge-representation",
    })),
  } as unknown as BridgeRouteRiskProfile;
}

function chainSupply(current: number) {
  return { current, circulatingPrevDay: current, circulatingPrevWeek: current, circulatingPrevMonth: current };
}

function boundFixedInput(options: {
  assetId: string;
  clockSec: number;
  aggregateUsd: number;
  chains: Record<string, number>;
  packet?: SafetyScoreV9DeploymentSupplyCensus;
}) {
  const base = makeV9FixedInput({
    assetId: options.assetId,
    clockSec: options.clockSec,
    aggregateCirculating: { peggedUSD: options.aggregateUsd },
    chainSupplyByChain: Object.fromEntries(
      Object.entries(options.chains).map(([chain, current]) => [chain, chainSupply(current)]),
    ),
  });
  return {
    ...base,
    ...(options.packet === undefined
      ? {}
      : {
          safetyScoreV9DeploymentSupplyCensusById: { [options.assetId]: options.packet },
          safetyScoreV9DeploymentSupplyCensusBinding: {
            generationId: `safety-score-v9-deployment-supply-census:v1:${"1".repeat(64)}`,
            registryFingerprint: base.registryFingerprint,
            sourceBaseInputGenerationId: base.baseInputGenerationId,
          },
        }),
  };
}

interface BoundCaptureBase {
  readonly registryFingerprint: string;
  readonly baseInputGenerationId: string;
  readonly [field: string]: unknown;
}

function bindCensus(
  capture: BoundCaptureBase,
  packet: SafetyScoreV9DeploymentSupplyCensus,
) {
  return {
    ...capture,
    safetyScoreV9DeploymentSupplyCensusById: { [USDC_ASSET]: packet },
    safetyScoreV9DeploymentSupplyCensusBinding: {
      generationId: `safety-score-v9-deployment-supply-census:v1:${"2".repeat(64)}`,
      registryFingerprint: capture.registryFingerprint,
      sourceBaseInputGenerationId: capture.baseInputGenerationId,
    },
  };
}

function factsFromReview(review: SupplyReview) {
  const supply = makeSupplyPartition({
    routes: review.selectedBridgeRoutes.map((row) => ({
      deploymentRouteKey: row.deploymentRouteKey,
      supplyShare: row.supplyShare,
      supplyUsd: row.supplyUsd,
      reviewState: row.reviewState,
      ...(row.reviewedRouteKind === undefined ? {} : { reviewedRouteKind: row.reviewedRouteKind }),
      ...(row.evidenceKind === undefined ? {} : { evidenceKind: row.evidenceKind }),
    })),
  });
  const control = makeDeploymentControl("bridge:recorded", "bridge", {
    scope: "deployment",
    deploymentKey: BOUNDARY_ROUTE,
    economicLossScope: "deployment",
    materialSupplyShare: null,
    status: boundedUnknown("control.recorded"),
  });
  return {
    control,
    facts: makeEconomicControlFacts([control], {
      assetId: "census-boundary",
      supply,
      controlStatus: requiredKnown("controls"),
    }),
  };
}

function materialityGap(controlKey: string) {
  return createV9FactGapV3({
    gapId: `census-boundary:gap:control:${controlKey}:incidentState`,
    reasonCode: "unresolved-control-identity",
    ownerDomain: "control",
    policyRuleId: `control.${controlKey}`,
    observationState: "bounded-unknown",
    responsibility: "unresearched",
    path: { kind: "local-component", componentKey: `control:${controlKey}` },
    message: "Deployment materiality is not yet measured.",
    causeProof: { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] },
    causeScope: {
      pillar: "control",
      componentKey: `control:${controlKey}`,
      factorKey: "incidentState",
      routeKey: null,
      exposureId: null,
      requiredDatum: `${controlKey}:materialSupplyShare`,
    },
  });
}

function documentationFacts(facts: V9EconomicControlAssetFacts, gap: V9FactGapV3): V9DocumentationAssetFacts {
  return {
    assetId: facts.assetId,
    archetype: facts.archetype,
    controlStatus: facts.controlStatus,
    controls: [...facts.controls],
    gaps: [gap],
    supply: {
      ...baseDocumentationFacts.supply,
      selectedBridgeRoutes: facts.supply.selectedBridgeRoutes,
      selectedRouteSupplyShare: facts.supply.selectedRouteSupplyShare,
      unknownRouteSupplyShare: facts.supply.unknownRouteSupplyShare,
      unreviewedRouteSupplyShare: facts.supply.unreviewedRouteSupplyShare,
    },
    economicControlReview: baseDocumentationFacts.economicControlReview,
    reserveExposures: [],
    exitRoutes: [],
  };
}

const recordedRows = recordedGeneration.census.rows;
const boundaryDocumentsRow = shareBoundaryRows.documents;
const boundaryRequiredRow = shareBoundaryRows.required;
const recordedPacket = packetFromRows(recordedRows, {
  aggregateSupplyUsd: recordedGeneration.aggregateSupplyUsd,
  observedAtSec: RECORDED_CLOCK_SEC,
});
const boundaryPacket = packetFromRows([boundaryDocumentsRow], {
  aggregateSupplyUsd: boundaryDocumentsRow.supplyUsdUpper / boundaryDocumentsRow.shareUpper,
  observedAtSec: BOUNDARY_CLOCK_SEC,
});
const atBarPacket = packetFromRows([boundaryRequiredRow], {
  aggregateSupplyUsd: boundaryRequiredRow.supplyUsdUpper / boundaryRequiredRow.shareUpper,
  observedAtSec: BOUNDARY_CLOCK_SEC,
});

describe("v10.38 deployment supply census admission (end to end)", () => {
  it("admits a recorded sub-bar bound as a reconciled partition the documentation class reads", () => {
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.parse(boundaryPacket)).toEqual(boundaryPacket);

    const input = boundFixedInput({
      assetId: "census-boundary",
      clockSec: BOUNDARY_CLOCK_SEC,
      aggregateUsd: boundaryPacket.conservation.aggregateSupplyUsd,
      chains: { ethereum: boundaryPacket.conservation.aggregateSupplyUsd },
      packet: boundaryPacket,
    });
    const { review: admitted, censusDiagnostics } = buildSafetyScoreV9SupplyAdmission(
      input,
      "census-boundary",
      profileWithRoutes([BOUNDARY_ROUTE]),
    );
    const review = admitted!;
    const rows = new Map(review.selectedBridgeRoutes.map((row) => [row.deploymentRouteKey, row]));
    expect(rows.get(BOUNDARY_ROUTE)).toMatchObject({ evidenceKind: "upper-bound", reviewState: "selected-reviewed" });
    expect(rows.get(BOUNDARY_ROUTE)!.supplyShare).toBeCloseTo(0.009999, 12);
    // Everything the census did not measure stays in one ambiguous residual, so
    // the partition reconciles to the whole without narrowing a sibling to zero.
    expect(rows.get("ambiguous-chain:census-boundary:ethereum")).toMatchObject({ reviewState: "unmatched" });
    expect(review.selectedBridgeRoutes.reduce((sum, row) => sum + row.supplyShare, 0)).toBeCloseTo(1, 9);
    expect(censusDiagnostics).toEqual([]);
    // The bound is never a share a control can price directly.
    expect(safetyScoreV9RouteSupplyShare(review, BOUNDARY_ROUTE)).toBeNull();

    const { control, facts } = factsFromReview(review);
    const bound = provenNullShareDeploymentBound(facts, control);
    expect(bound).toBeCloseTo(0.009999, 12);
    expect(bound!).toBeLessThan(0.01);
    // Price-neutral: no share is written onto the control.
    expect(control.materialSupplyShare).toBeNull();

    // The documentation predicate reads the same bound and the same partition.
    const gap = materialityGap(control.controlKey);
    const classification = classifyV9DocumentationGap(
      V9_CANDIDATE_POLICY_V1,
      documentationFacts(facts, gap),
      gap,
    );
    expect(classification).toMatchObject({
      reason: "immaterial-deployment",
      threshold: { kind: "known-share-pct", value: 0.01, evidenceKind: "upper-bound" },
    });

    // The same census partition never gives a global-scope control a share datum.
    const globalControl = makeDeploymentControl("bridge:global", "bridge", {
      scope: "global",
      deploymentKey: BOUNDARY_ROUTE,
      economicLossScope: "global-claim",
      materialSupplyShare: null,
      status: boundedUnknown("control.global"),
    });
    const globalFacts = makeEconomicControlFacts([globalControl], {
      assetId: "census-boundary",
      supply: facts.supply,
    });
    expect(provenNullShareDeploymentBound(globalFacts, globalControl)).toBeNull();
    const globalGap = materialityGap(globalControl.controlKey);
    expect(classifyV9DocumentationGap(
      V9_CANDIDATE_POLICY_V1,
      documentationFacts(globalFacts, globalGap),
      globalGap,
    )).toBeNull();

    // The scorer's own binding predicate agrees: the deployment is non-binding.
    const evaluated = evaluateV9EconomicControl(makeEconomicControlArgs({
      facts,
      bridge: { status: requiredKnown("bridge"), routes: [{ controlKey: control.controlKey, tier: "issuer-native-burn-mint" }] },
    }));
    expect(evaluated.reasons.map((reason) => reason.code)).not.toContain("runtime-bridge-materiality-unavailable");
    expect(evaluated.reasons.map((reason) => reason.code)).not.toContain("selected-bridge-route-unresolved");
  });

  it("isolates the scorer read: the same control without the census datum stays required", () => {
    const input = boundFixedInput({
      assetId: "census-boundary",
      clockSec: BOUNDARY_CLOCK_SEC,
      aggregateUsd: boundaryPacket.conservation.aggregateSupplyUsd,
      chains: { ethereum: boundaryPacket.conservation.aggregateSupplyUsd },
    });
    const { review: admitted, censusDiagnostics } = buildSafetyScoreV9SupplyAdmission(
      input,
      "census-boundary",
      profileWithRoutes([BOUNDARY_ROUTE]),
    );
    const review = admitted!;
    expect(review.selectedBridgeRoutes.some((row) => row.evidenceKind === "upper-bound")).toBe(false);
    expect(censusDiagnostics).toEqual([]);

    const { control, facts } = factsFromReview(review);
    expect(provenNullShareDeploymentBound(facts, control)).toBe(1);
    const evaluated = evaluateV9EconomicControl(makeEconomicControlArgs({
      facts,
      bridge: { status: requiredKnown("bridge"), routes: [{ controlKey: control.controlKey, tier: "issuer-native-burn-mint" }] },
    }));
    expect(evaluated.reasons.map((reason) => reason.code)).toContain("runtime-bridge-materiality-unavailable");
  });

  it("proves 1% immaterial for control materiality while keeping the 1% documentation bar strict", () => {
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.parse(atBarPacket)).toEqual(atBarPacket);
    expect(atBarPacket.deployments[0]!.shareUpper).toBeGreaterThanOrEqual(0.01);
    expect(atBarPacket.deployments[0]!.shareUpper).toBeLessThan(0.1);
    const agg = atBarPacket.conservation.aggregateSupplyUsd;
    const { review: admitted, censusDiagnostics } = buildSafetyScoreV9SupplyAdmission(
      boundFixedInput({ assetId: "census-boundary", clockSec: BOUNDARY_CLOCK_SEC, aggregateUsd: agg, chains: { ethereum: agg }, packet: atBarPacket }),
      "census-boundary", profileWithRoutes([BOUNDARY_ROUTE]),
    );
    const review = admitted!;
    expect(review.selectedBridgeRoutes.find((row) => row.deploymentRouteKey === BOUNDARY_ROUTE)).toMatchObject({ evidenceKind: "upper-bound", reviewState: "selected-reviewed" });
    expect(safetyScoreV9RouteSupplyShare(review, BOUNDARY_ROUTE)).toBeNull();
    expect(censusDiagnostics).toEqual([]);

    const { control, facts } = factsFromReview(review);
    expect(control.materialSupplyShare).toBeNull();
    expect(provenNullShareDeploymentBound(facts, control)).toBeCloseTo(atBarPacket.deployments[0]!.shareUpper, 12);
    const gap = materialityGap(control.controlKey);
    expect(classifyV9DocumentationGap(V9_CANDIDATE_POLICY_V1, documentationFacts(facts, gap), gap)).toBeNull();

    const evaluated = evaluateV9EconomicControl(makeEconomicControlArgs({
      facts, bridge: { status: requiredKnown("bridge"), routes: [{ controlKey: control.controlKey, tier: "issuer-native-burn-mint" }] },
    }));
    const codes = evaluated.reasons.map((r) => r.code);
    expect(codes).not.toContain("runtime-bridge-materiality-unavailable");
    expect(codes).not.toContain("selected-bridge-route-unresolved");
  });

  it("requires the datum at the 10% materiality bar and admits 9.99% only as an upper bound", () => {
    const runAt = (shareUpper: number) => {
      const adm = buildSafetyScoreV9SupplyAdmission(
        boundFixedInput({
          assetId: "census-boundary", clockSec: BOUNDARY_CLOCK_SEC, aggregateUsd: 1_000_000_000, chains: { ethereum: 1_000_000_000 },
          packet: packetFromRows([{ ...boundaryRequiredRow, supplyUsdUpper: shareUpper * 1_000_000_000, shareUpper }], { aggregateSupplyUsd: 1_000_000_000, observedAtSec: BOUNDARY_CLOCK_SEC }),
        }),
        "census-boundary", profileWithRoutes([BOUNDARY_ROUTE]),
      );
      const { control, facts } = factsFromReview(adm.review!);
      const evaluated = evaluateV9EconomicControl(makeEconomicControlArgs({
        facts, bridge: { status: requiredKnown("bridge"), routes: [{ controlKey: control.controlKey, tier: "external-lock-mint" }] },
      }));
      return { adm, evaluated };
    };

    const sub = runAt(0.0999);
    expect(sub.adm.censusDiagnostics).toEqual([]);
    expect(safetyScoreV9RouteSupplyShare(sub.adm.review, BOUNDARY_ROUTE)).toBeNull();
    expect(sub.evaluated.reasons.map((r) => r.code)).not.toContain("runtime-bridge-materiality-unavailable");
    expect(sub.evaluated.structuralFailures).toContainEqual(expect.objectContaining({ kind: "peripheral-bridge", binding: false, materialSharePct: null }));

    const at = runAt(0.1);
    expect(at.adm.review!.selectedBridgeRoutes.some((row) => row.evidenceKind === "upper-bound")).toBe(false);
    expect(at.adm.censusDiagnostics).toContainEqual({ deploymentRouteKey: BOUNDARY_ROUTE, code: V9_DEPLOYMENT_SUPPLY_SHARE_REQUIRES_REVIEWED_ESCROW });
    expect(at.evaluated.reasons.map((r) => r.code)).toContain("runtime-bridge-materiality-unavailable");
  });

  it("returns every deployment datum to required when the recorded bound is expired", () => {
    const expiredClock = RECORDED_CLOCK_SEC + deploymentSupplyCensusMaxAgeSec() + 1;
    const expiredInput = boundFixedInput({
      assetId: USDC_ASSET,
      clockSec: expiredClock,
      aggregateUsd: recordedGeneration.aggregateSupplyUsd,
      chains: recordedGeneration.chainSupplyUsdByChainId,
      packet: recordedPacket,
    });
    const profile = profileWithRoutes(recordedRows.map((row) => row.routeId));
    const expiredAdmission = buildSafetyScoreV9SupplyAdmission(expiredInput, USDC_ASSET, profile);
    const expired = expiredAdmission.review!;
    // The packet is still a valid generation; only its clock is past the window.
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.parse(recordedPacket)).toEqual(recordedPacket);
    expect(expiredAdmission.censusDiagnostics).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:observation-stale" },
    ]);
    expect(expired.selectedBridgeRoutes.some((row) => row.evidenceKind === "upper-bound")).toBe(false);
    // No carry-forward, no re-dating: the review is the ordinary lane's review.
    const current = buildSafetyScoreV9SupplyReview(
      boundFixedInput({
        assetId: USDC_ASSET,
        clockSec: expiredClock,
        aggregateUsd: recordedGeneration.aggregateSupplyUsd,
        chains: recordedGeneration.chainSupplyUsdByChainId,
      }),
      USDC_ASSET,
      profile,
    )!;
    expect(expired).toEqual(current);
  });

  it("admits recorded <10% bounds when chains conserve to aggregate and rejects ≥10% or non-conserving chains", () => {
    const profile = profileWithRoutes(recordedRows.map((row) => row.routeId));
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.parse(recordedPacket)).toEqual(recordedPacket);
    const baseRow = recordedRows.find((row) => row.chainId === "base")!;
    const ethRow = recordedRows.find((row) => row.chainId === "ethereum")!;
    expect(baseRow.shareUpper).toBeGreaterThanOrEqual(0.01);
    expect(baseRow.shareUpper).toBeLessThan(0.1);
    expect(ethRow.shareUpper).toBeGreaterThanOrEqual(0.1);

    const mkIn = (chains: Record<string, number>, packet?: typeof recordedPacket) =>
      boundFixedInput({ assetId: USDC_ASSET, clockSec: RECORDED_CLOCK_SEC, aggregateUsd: recordedGeneration.aggregateSupplyUsd, chains, packet });
    const conserved = buildSafetyScoreV9SupplyAdmission(mkIn({ ethereum: 55_000_000_000, base: 20_000_000_000 }, recordedPacket), USDC_ASSET, profile);
    expect(conserved.review!.selectedBridgeRoutes.find((r) => r.deploymentRouteKey === baseRow.routeId)).toMatchObject({ evidenceKind: "upper-bound", reviewState: "selected-reviewed" });
    expect(safetyScoreV9RouteSupplyShare(conserved.review, baseRow.routeId)).toBeNull();
    expect(conserved.review!.selectedBridgeRoutes.some((r) => r.deploymentRouteKey === ethRow.routeId && r.evidenceKind === "upper-bound")).toBe(false);
    expect(conserved.censusDiagnostics).toEqual([{ deploymentRouteKey: ethRow.routeId, code: V9_DEPLOYMENT_SUPPLY_SHARE_REQUIRES_REVIEWED_ESCROW }]);

    const withCensusAdmission = buildSafetyScoreV9SupplyAdmission(mkIn(recordedGeneration.chainSupplyUsdByChainId, recordedPacket), USDC_ASSET, profile);
    expect(withCensusAdmission.review!.selectedBridgeRoutes.some((r) => r.evidenceKind === "upper-bound")).toBe(false);
    expect(withCensusAdmission.censusDiagnostics).toEqual([{ deploymentRouteKey: null, code: "census-rejected:conservation-breach" }]);
    expect(withCensusAdmission.review!).toEqual(buildSafetyScoreV9SupplyReview(mkIn(recordedGeneration.chainSupplyUsdByChainId), USDC_ASSET, profile)!);
  });

  it("rejects the usdcx-movement 100.4% conservation breach and admits no row", () => {
    const breach = packetFromRows([], {
      aggregateSupplyUsd: 1_000_000_000,
      observedAtSec: RECORDED_CLOCK_SEC,
      rosterComplete: true,
      conserved: false,
      rejected: [{ routeId: BREACH_ROUTE, code: "census-rejected:conservation-breach" }],
    });
    // A breach is representable: declared totals are still the packet's own rows.
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.parse(breach)).toEqual(breach);
    const { review: admitted, censusDiagnostics } = buildSafetyScoreV9SupplyAdmission(
      boundFixedInput({
        assetId: "census-breach",
        clockSec: RECORDED_CLOCK_SEC,
        aggregateUsd: 1_000_000_000,
        chains: { ethereum: 1_100_000_000 },
        packet: breach,
      }),
      "census-breach",
      profileWithRoutes([`ethereum:0x${"d".repeat(40)}`]),
    );
    const review = admitted!;
    expect(review.selectedBridgeRoutes.some((row) => row.evidenceKind === "upper-bound")).toBe(false);
    expect(censusDiagnostics).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:conservation-breach" },
      { deploymentRouteKey: BREACH_ROUTE, code: "census-rejected:conservation-breach" },
    ]);
  });

  it("leaves a capture without a census map unchanged through replay normalization", () => {
    // The census is an accepted enrichment: the base-input identity must not move
    // when a capture gains it, so a capture that never carried the map replays as-is.
    const capture = boundFixedInput({
      assetId: USDC_ASSET,
      clockSec: RECORDED_CLOCK_SEC,
      aggregateUsd: recordedGeneration.aggregateSupplyUsd,
      chains: recordedGeneration.chainSupplyUsdByChainId,
    });
    const enriched = bindCensus(capture, recordedPacket);
    expect(normalizeSafetyScoreV9CompilerInput(capture).safetyScoreV9DeploymentSupplyCensusById).toBeUndefined();
    expect(normalizeSafetyScoreV9CompilerInput(enriched).safetyScoreV9DeploymentSupplyCensusById)
      .toEqual({ [USDC_ASSET]: recordedPacket });
    expect(deriveNativeV9BaseInputGenerationId(enriched as never))
      .toBe(deriveNativeV9BaseInputGenerationId(capture as never));
    expect(ACTIVE_META_BY_ID.has(USDC_ASSET)).toBe(true);
  });

  it("replays the same candidate with and without the non-admitting recorded packet", () => {
    // The replay scores the live registry's USDC, whose reviews curation moves
    // forward, so it runs a day past the newest one; the recorded generation
    // moves by the same offset, keeping every age the census was read at.
    const clockSec = v9CoinMaxReviewedAtSec(USDC_ASSET) + 86_400;
    const shift = (sec: number) => sec + clockSec - RECORDED_CLOCK_SEC;
    const packet: SafetyScoreV9DeploymentSupplyCensus = {
      ...recordedPacket,
      observedAtSec: shift(recordedPacket.observedAtSec),
      deployments: recordedPacket.deployments.map((row) => ({
        ...row,
        pin: { ...row.pin, blockTimeSec: shift(row.pin.blockTimeSec) },
        referencePriceObservedAtSec: shift(row.referencePriceObservedAtSec),
      })),
    };
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.parse(packet)).toEqual(packet);
    const capture = boundFixedInput({
      assetId: USDC_ASSET,
      clockSec,
      aggregateUsd: recordedGeneration.aggregateSupplyUsd,
      chains: recordedGeneration.chainSupplyUsdByChainId,
    });
    const enriched = bindCensus(capture, packet);
    const artifactOf = (value: unknown) => buildSafetyScoreV9ReplayArtifact({
      fixedInput: value,
      publishedAtSec: clockSec + 10,
    });
    const baseline = artifactOf(capture);
    const replay = artifactOf(enriched);
    // Every published scoring surface is identical; only the reasoned census
    // band (and the content digests that cover it) is new.
    const scoringSurface = (candidate: unknown): Record<string, unknown> => {
      const {
        factSetDigest: _factSetDigest,
        publicationGenerationId: _publicationGenerationId,
        resultDigest: _resultDigest,
        ...surface
      } = candidate as Record<string, unknown>;
      return surface;
    };
    expect(scoringSurface(replay.pipeline.candidate)).toEqual(scoringSurface(baseline.pipeline.candidate));
    const band = replay.pipeline.bridgeJoinDiagnostics.find((row) => row.assetId === USDC_ASSET);
    expect(band?.deploymentSupplyCensus).toEqual([
      { deploymentRouteKey: null, code: "census-rejected:conservation-breach" },
    ]);
    expect(baseline.pipeline.bridgeJoinDiagnostics
      .find((row) => row.assetId === USDC_ASSET)?.deploymentSupplyCensus).toBeUndefined();
  });
});

const threshold = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality.deploymentMaterialSharePct / 100;
const materiality = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality;
const fullCeiling = materiality.unresolvedDeploymentFullCeilingSharePct / 100;
const evaluate = (
  share: number | null,
  mutate?: (asset: V9AssetFactsV3) => void,
) => {
  const fixture = materialityFixture(share);
  const compiled = compileSafetyScoreV9FactSetFromFixedInput(fixture.fixed, fixture.extension);
  const facts = JSON.parse(JSON.stringify(compiled)) as typeof compiled;
  const mint = facts.assets[0]!.economicControlReview.mint;
  mint.status = {
    ...mint.status,
    applicability: { state: "not-applicable", policyRuleId: "v9.control.mint-review", gapId: null, rationale: "Reviewed immutable issuance fixture." },
    observationState: "known",
    evidenceRefIds: [...facts.assets[0]!.controlStatus.evidenceRefIds],
    gapIds: [],
  };
  mint.reconciliation = "not-applicable";
  mint.upgrade = { state: "immutable", controlKey: null };
  mint.factorStatuses = {};
  mutate?.(facts.assets[0]!);
  const referencedGapIds = new Set<string>();
  const collectGapIds = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "gaps") continue;
      if (key === "gapIds" && Array.isArray(child)) {
        for (const id of child) if (typeof id === "string") referencedGapIds.add(id);
      } else if (key === "gapId" && typeof child === "string") referencedGapIds.add(child);
      else collectGapIds(child);
    }
  };
  collectGapIds(facts.assets[0]);
  facts.assets[0]!.gaps = facts.assets[0]!.gaps.filter((gap) => referencedGapIds.has(gap.gapId));
  const digested = { ...facts, v9FactSetDigest: computeV9FactSetDigest(facts) };
  return { facts: digested.assets[0]!, result: evaluateV9FactSet(digested, V9_CANDIDATE_POLICY_V1).assets[0]! };
};

// Keep the fixture's reviewed bridge resolved so only the newly inventoried
// deployment, not an unrelated reviewed authority question, sizes the cohort.
const evaluateCapturedInventory = (share: number | null, mutate?: (asset: V9AssetFactsV3) => void) =>
  evaluate(share, (asset) => {
    const reviewedBridge = asset.controls.find((control) => control.deploymentKey.startsWith("base:"))!;
    reviewedBridge.authority = { authorityKey: "base:reviewed-bridge", model: "contract", threshold: null };
    reviewedBridge.status = { ...reviewedBridge.status, observationState: "known", gapIds: [] };
    if (reviewedBridge.factorStatuses) delete reviewedBridge.factorStatuses.authority;
    mutate?.(asset);
  });

describe("unresolved deployment share pricing", () => {

  it("keeps the aggregate demotion when an unresolved control lies outside the admitted cohort", () => {
    const { result } = evaluateCapturedInventory(0.1, (asset) => {
      const template = asset.controls.find((control) => control.deploymentKey.startsWith("polygon:"))!;
      asset.controls.push({
        ...template, controlKey: "unknown:root", scope: "global", economicLossScope: "unknown",
        materialSupplyShare: null,
        factorStatuses: { ...template.factorStatuses, economicLossScope: template.status },
      });
    });
    expect(result.scoreInput.pillars.control.evidenceLevel).toBe("limited");
    expect(result.control.reasons).toContainEqual(expect.objectContaining({
      code: "unresolved-control-identity", controlKey: null, path: "controls",
    }));
    expect(result.trace.caps.map((cap) => cap.kind)).not.toContain("reason:unresolved-control-identity");
  });

  it("retains a verified adverse minter on the same unresolved deployment", () => {
    const scenario = (incidentState: "active" | "none") => evaluateCapturedInventory(0.1, (asset) => {
      const template = asset.controls.find((control) => control.deploymentKey.startsWith("polygon:"))!;
      asset.controls.push({
        ...template, controlKey: "mint:adverse-satellite", controlKind: "mint", capabilities: ["mint"],
        status: { ...template.status, observationState: "known", gapIds: [] },
        authority: { authorityKey: "mint:adverse-satellite", model: "multisig", threshold: { required: 2, total: 3 } },
        capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
        incidentState, failureDomains: [{ kind: "mint-control", key: "mint:adverse-satellite" }],
      });
    }).result;
    const healthy = scenario("none");
    const adverse = scenario("active");
    expect(adverse.trace.structuralSignals).toContainEqual(expect.objectContaining({
      kind: "active-control-incident", materialSharePct: 10, economicLossScope: "deployment",
      failureDomainKeys: ["mint-control:mint:adverse-satellite"],
    }));
    expect(adverse.trace.deploymentAdjustments).toContainEqual(expect.objectContaining({
      exposureShare: 0.1,
    }));
    expect(adverse.trace.deploymentAdjustedScore).toBeLessThan(healthy.trace.deploymentAdjustedScore!);
  });



  it.each(["unknown-share", "unadmitted-partition", "missing-row", "stale-control"] as const)(
    "retains bounded uncertainty without a whole-coin ceiling for %s when other chain supply is known",
    (failure) => {
      const { result } = evaluate(threshold / 2, (asset) => {
        const control = asset.controls.find((row) => row.deploymentKey.startsWith("polygon:"))!;
        if (failure === "unknown-share") control.materialSupplyShare = null;
        if (failure === "stale-control") {
          const evidence = asset.evidence.find((row) => row.evidenceId === control.status.evidenceRefIds[0])!;
          const staleEvidence = {
            ...evidence,
            evidenceId: "alpha:research:stale-deployment-control",
            freshness: { state: "stale" as const, ageSec: Math.max(1, evidence.freshness.ageSec), maxAgeSec: 0 },
          };
          asset.evidence.push(staleEvidence);
          control.status.evidenceRefIds = [staleEvidence.evidenceId];
          control.status.observationState = "stale";
        }
        if (failure === "unadmitted-partition") {
          asset.supply.status.observationState = "bounded-unknown";
          asset.supply.status.gapIds = [...control.status.gapIds];
        }
        if (failure === "missing-row") {
          asset.supply.selectedBridgeRoutes = asset.supply.selectedBridgeRoutes.filter(
            (row) => row.deploymentRouteKey !== control.deploymentKey,
          );
        }
      });
      expect(result.scoreInput.pillars.control.reasons.map((reason) => reason.code)).toContain("unresolved-control-identity");
      expect(result.trace.caps.map((cap) => cap.kind)).not.toContain("reason:unresolved-control-identity");
    },
  );

  it.each([fullCeiling, fullCeiling + 0.01, null])("keeps material or unknown share %s bounded at component level, not as a named cap", (share) => {
    const { result } = evaluate(share);
    expect(result.scoreInput.pillars.control.reasons.map((reason) => reason.code)).toContain("unresolved-control-identity");
    expect(result.trace.caps.map((cap) => cap.kind)).not.toContain("reason:unresolved-control-identity");
    expect(result.control.components).toContainEqual(expect.objectContaining({
      cause: "U", scoringDisposition: "bounded-uncertainty",
    }));
  });


  it("publishes and proportionally prices a compromised minority minter without penalizing a healthy one", () => {
    const scenario = (incident: "active" | "none", global = false) => evaluate(0.09, (asset) => {
      const template = asset.controls.find((row) => row.deploymentKey.startsWith("polygon:"))!;
      const status = { ...template.status, observationState: "known" as const, gapIds: [] };
      const root = {
        ...template, controlKey: "mint:root", deploymentKey: asset.supply.selectedBridgeRoutes.find((row) => row.reviewedRouteKind === "native")!.deploymentRouteKey,
        controlKind: "mint" as const, capabilities: ["mint" as const],
        status, scope: "global" as const, economicLossScope: "global-claim" as const,
        materialSupplyShare: null, capSemantics: { kind: "bounded" as const, bound: { amount: 0.1, unit: "supply-fraction" as const } },
        claimImpairment: "bounded" as const, incidentState: "none" as const,
        authority: { authorityKey: "mint:root", model: "multisig" as const, threshold: { required: 2, total: 3 } },
        delaySec: 86_400, failureDomains: [{ kind: "mint-control" as const, key: "mint:root" }],
      };
      root.factorStatuses = {};
      const satellite = {
        ...root, controlKey: "mint:satellite", deploymentKey: template.deploymentKey,
        scope: global ? "global" as const : "deployment" as const,
        economicLossScope: global ? "global-claim" as const : "deployment" as const,
        materialSupplyShare: global ? null : 0.09, incidentState: incident,
        failureDomains: [{ kind: "mint-control" as const, key: "mint:satellite" }],
      };
      asset.controls = [root, satellite];
      asset.economicControlReview.mint = {
        ...asset.economicControlReview.mint, status, controlKey: root.controlKey,
        reconciliation: "not-applicable", supervision: "none", upgrade: { state: "immutable", controlKey: null },
      };
      asset.economicControlReview.mint.factorStatuses = {};
      asset.economicControlReview.bridge = {
        ...asset.economicControlReview.bridge, status: { ...asset.economicControlReview.bridge.status,
          applicability: { state: "not-applicable", policyRuleId: "v9.control.bridge-review", gapId: null, rationale: "Native mint deployments." },
          observationState: "known", gapIds: [] }, routes: [],
      };
      asset.economicControlReview.bridge.factorStatuses = {};
      asset.supply.selectedBridgeRoutes = asset.supply.selectedBridgeRoutes.map((row) => ({
        ...row, reviewState: "selected-reviewed", reviewedRouteKind: "native",
      }));
      asset.supply.selectedRouteSupplyShare = 1;
      asset.supply.unknownRouteSupplyShare = 0;
      asset.supply.unreviewedRouteSupplyShare = 0;
    });
    const healthy = scenario("none").result;
    const compromised = scenario("active").result;
    expect(compromised.control.components).toContainEqual(expect.objectContaining({
      componentKey: "mint", posture: "compromised", binding: false,
      controlKeys: ["mint:satellite"],
    }));
    expect(compromised.trace.structuralSignals).toContainEqual(expect.objectContaining({
      kind: "active-control-incident", severity: "critical", materialSharePct: 9, economicLossScope: "deployment",
    }));
    expect(compromised.trace.deploymentAdjustments).toContainEqual(expect.objectContaining({ exposureShare: 0.09 }));
    // An independent cap may mask the charge in finalScore; the exposure
    // adjustment itself must still price the compromised deployment.
    expect(compromised.trace.deploymentAdjustedScore).toBeLessThan(healthy.trace.deploymentAdjustedScore!);
    expect(compromised.control.score).toBe(healthy.control.score);
    const global = scenario("active", true).result;
    expect(global.control.score).toBeLessThan(healthy.control.score!);
    expect(global.control.score).toBe(25);
    expect(global.trace.caps).not.toContainEqual(expect.objectContaining({ kind: "signal:active-control-incident:critical" }));
  });
});

const original = [structuredClone(FRAX_PROVIDER_ROW_EXCLUSION_FIXTURE)] as ReviewedProviderRowExclusionRow[];
let authoredExclusions: ReviewedProviderRowExclusionRow[] = structuredClone(original);
const exclusionProfile = { routes: [{ id: "ethereum:native", reviewDisposition: "reviewed", routeClass: "native", issuanceModel: "native-issuance" }] } as unknown as BridgeRouteRiskProfile;
function input() {
  return {
    clockSec: original[0]!.reviewedAtSec + 1,
    aggregateCirculatingById: { "frax-frax": { circulating: { peggedUSD: 100 } } },
    chainCirculatingById: { "frax-frax": { Ethereum: { current: 70 }, Fraxtal: { current: 10 }, Optimism: { current: 20 } } },
  } as unknown as SafetyScoreV9CompilerInput;
}
async function build(fixedInput = input(), risk = exclusionProfile) {
  return buildSafetyScoreV9SupplyReview(fixedInput, "frax-frax", risk, {
    providerRowExclusionReviews: authoredExclusions,
  })!;
}
function cohort(review: NonNullable<SafetyScoreV9FactSetExtensionV2["assets"][number]["supplyReview"]>) {
  return unresolvedDeploymentCohort({ assetId: "frax-frax", supply: {
    ...review, status: { applicability: { state: "required" }, observationState: "known" },
  } } as unknown as V9EconomicControlAssetFacts, []).share;
}

async function consumer({
  clockSec = original[0]!.reviewedAtSec + 1,
  ownLegacyDeployment = false,
  foreignCatalogDeployment = false,
  additionalProviderLabel = false,
} = {}) {
  const native = ACTIVE_META_BY_ID.get("frax-frax")!.contracts!.find((contract) => contract.chain === "ethereum")!;
  const nativeKey = `ethereum:${native.address}`;
  const source = { label: "Fixture primary evidence", url: "https://example.com/identity" };
  const risk: BridgeRouteRiskProfile = {
    tier: "single-chain-or-native", confidence: "verified", summary: "Fixture native issuance census.",
    reviewer: "Fixture reviewer", reviewedAt: "2026-10-01", sources: [source],
    routes: [{
      id: nativeKey, destinationChain: "ethereum", contractAddress: native.address,
      protocol: "Fixture native issuance", issuanceModel: "native-issuance", routeClass: "native",
      riskTier: "single-chain-or-native", semantics: "native-mint", scope: "canonical",
      reviewDisposition: "reviewed", observedAt: "2026-10-01", sources: [source],
    }],
  };
  const meta: V9ExtensionRegistryMeta = {
    id: "frax-frax", mechanismArchetype: "fiat-cash", bridgeRouteRisk: risk,
    contracts: [native, ...(ownLegacyDeployment ? [{
      chain: "fraxtal", address: "0xff000000000000000000000000000000000001fd", decimals: 18,
    }] : []), ...(foreignCatalogDeployment ? [{
      chain: "fraxtal", address: original[0]!.contractAddress, decimals: 18,
    }] : [])],
  };
  const row = (current: number) => ({ current, circulatingPrevDay: current, circulatingPrevWeek: current, circulatingPrevMonth: current });
  const fixed = makeV9FixedInput({
    assetId: meta.id, clockSec,
    chainSupplyByChain: { Ethereum: row(additionalProviderLabel ? 80 : 90), Fraxtal: row(10),
      ...(additionalProviderLabel ? { fraxtal: row(10) } : {}) },
  });
  await build(fixed as SafetyScoreV9CompilerInput, risk);
  const transfer = SafetyScoreV9ReviewedTransferFactSchema.parse({
    assetId: meta.id, reviewedAt: "2026-10-01", reviewer: "Fixture reviewer",
    deployments: [{ chainId: "ethereum", contractOrTokenId: native.address, scope: "canonical",
      posture: "permissionless", evidence: "Exact native token has no transfer restrictions.", sources: [source] }],
  });
  const extension = buildSafetyScoreV9BaselineExtension(fixed, {
    metaById: new Map([[meta.id, meta]]), reviewedTransferFacts: new Map([[meta.id, transfer]]),
    providerRowExclusionReviews: authoredExclusions,
  });
  return { fixed, extension, facts: compileSafetyScoreV9FactSetFromFixedInput(fixed, extension).assets[0]! };
}

describe("reviewed attribution-only provider-row exclusion", () => {
  afterEach(() => {
    authoredExclusions = structuredClone(original);
  });

  it("admits verified FRAX identity and removes only its unresolved numerator over the unchanged aggregate", async () => {
    expect(ReviewedProviderRowExclusionSchema.safeParse(original[0]).success).toBe(true);
    const fixed = input();
    const snapshot = JSON.stringify(fixed);
    const admitted = await build(fixed);
    authoredExclusions = [];
    const baseline = await build(fixed);
    expect(cohort(baseline)).toBeCloseTo(0.3);
    expect(cohort(admitted)).toBeCloseTo(0.2);
    const { providerRowExclusions, ...unchanged } = admitted;
    expect(unchanged).toEqual(baseline);
    expect(providerRowExclusions).toEqual([expect.objectContaining({ supplyShare: 0.1, deploymentRouteKey: "unmatched-chain:frax-frax:fraxtal" })]);
    expect(JSON.stringify(fixed)).toBe(snapshot);
    expect(fixed.aggregateCirculatingById["frax-frax"]).toEqual({ circulating: { peggedUSD: 100 } });
    expect(admitted.selectedBridgeRoutes.find(row => row.deploymentRouteKey.endsWith(":optimism"))!.supplyShare).toBe(0.2);
  });

  it("uses the admitted cohort consistently through the asset control evaluator across the full-ceiling threshold", async () => {
    const fixed = input();
    fixed.chainCirculatingById["frax-frax"] = { Ethereum: { current: 80 }, Fraxtal: { current: 10 }, Optimism: { current: 10 } };
    const supply = await build(fixed);
    const controls = supply.selectedBridgeRoutes.filter(row => row.reviewState === "unmatched").map(row =>
      makeDeploymentControl(`bridge:${row.deploymentRouteKey}`, "bridge", {
        deploymentKey: row.deploymentRouteKey, scope: "deployment", economicLossScope: "deployment",
        materialSupplyShare: row.supplyShare, status: boundedUnknown(row.deploymentRouteKey),
      }));
    const facts = {
      ...makeEconomicControlFacts(controls), assetId: "frax-frax", controlStatus: boundedUnknown("controls"),
      supply: { ...supply, status: requiredKnown("supply") },
    };
    const review = { assetId: facts.assetId, mint: noMintReview(), oracle: noOracleReview(), bridge: noBridgeReview() };
    const admitted = evaluateV9EconomicControl({ facts: facts, ...review, policy: V9_CANDIDATE_POLICY_V1 });
    const { providerRowExclusions: _exclusions, ...baselineSupply } = facts.supply;
    const baseline = evaluateV9EconomicControl({ facts: { ...facts, supply: baselineSupply }, ...review, policy: V9_CANDIDATE_POLICY_V1 });
    expect(unresolvedDeploymentCohort(facts, controls).share).toBeCloseTo(0.1);
    expect(unresolvedDeploymentCohort({ ...facts, supply: baselineSupply }, controls).share).toBeCloseTo(0.2);
    expect(baseline.reasons).toContainEqual(expect.objectContaining({ code: "unresolved-control-identity", path: "controls", controlKey: null }));
    expect(admitted.reasons).not.toContainEqual(expect.objectContaining({ code: "unresolved-control-identity", path: "controls", controlKey: null }));
    expect(admitted.controlFacts).toEqual(baseline.controlFacts);
  });

  it.each([false, true])("excludes foreign supply from bridge numerators, retaining genuine rows (unreviewed route: %s)", async (unreviewed) => {
    const fixed = input();
    const foreignUsd = unreviewed ? 16 : 10.09;
    fixed.chainCirculatingById["frax-frax"] = { Ethereum: { current: 98 - foreignUsd }, Fraxtal: { current: foreignUsd }, Optimism: { current: 2 } };
    const risk = { ...exclusionProfile, confidence: "verified", reviewedAt: "2026-10-01", routes: [
      ...exclusionProfile.routes!, ...(unreviewed ? [{
        id: `fraxtal:${original[0]!.contractAddress}`, contractAddress: original[0]!.contractAddress,
        reviewDisposition: "unreviewed", routeClass: "canonical", issuanceModel: "bridge-representation", riskTier: "opaque-or-unknown",
      }] : []),
    ] } as BridgeRouteRiskProfile;
    const supply = await build(fixed, risk);
    const { providerRowExclusions: _exclusions, ...baselineSupply } = supply;
    const meta = { id: "frax-frax", bridgeRouteRisk: risk } as V9ExtensionRegistryMeta;
    const adapt = (review: NonNullable<SafetyScoreV9FactSetExtensionV2["assets"][number]["supplyReview"]>) =>
      adaptBridgeReview(meta, review, 3, new ReviewEvidenceBuilder(meta.id, fixed.clockSec), fixed.clockSec);
    const baselineBridge = adapt(baselineSupply);
    const admittedBridge = adapt(supply);
    const controls = baselineBridge.controls.map(overlay => makeDeploymentControl(overlay.controlKey, overlay.controlKind, {
      ...overlay, status: boundedUnknown(overlay.controlKey),
    }));
    const facts = {
      ...makeEconomicControlFacts(controls), assetId: meta.id, controlStatus: boundedUnknown("controls"),
      supply: { ...supply, status: requiredKnown("supply") },
    };
    const review = { assetId: meta.id, mint: noMintReview(), oracle: noOracleReview(), bridge: baselineBridge.review };
    const baseline = evaluateV9EconomicControl({ facts: { ...facts, supply: { ...baselineSupply, status: requiredKnown("supply") } }, ...review, policy: V9_CANDIDATE_POLICY_V1 });
    const admitted = evaluateV9EconomicControl({ facts: facts, ...review, policy: V9_CANDIDATE_POLICY_V1 });
    expect(baseline.reasons).toContainEqual(expect.objectContaining({
      code: unreviewed ? "runtime-bridge-materiality-unavailable" : "material-bridge-supply-unmatched",
    }));
    expect(admitted.reasons).not.toContainEqual(expect.objectContaining({ code: "material-bridge-supply-unmatched", path: "bridge:supply" }));
    expect(admitted.reasons).not.toContainEqual(expect.objectContaining({ code: "runtime-bridge-materiality-unavailable" }));
    expect(admittedBridge.review.status.observationState).toBe("known");
    expect(admittedBridge.review.diagnostics?.unprovenRouteJoins).toEqual([]);
    expect(admittedBridge.controls).toEqual(unreviewed ? baselineBridge.controls :
      baselineBridge.controls.filter((control) => control.deploymentKey !== "unmatched-chain:frax-frax:fraxtal"));
    expect(unresolvedDeploymentCohort(facts, facts.controls).share).toBeCloseTo(0.02);
    expect(facts.supply.unknownRouteSupplyShare).toBeCloseTo(unreviewed ? 0.02 : 0.1209);
    expect(facts.supply.unreviewedRouteSupplyShare).toBeCloseTo(unreviewed ? 0.16 : 0);
    expect(facts.supply.selectedBridgeRoutes.find(row => row.deploymentRouteKey.endsWith(":optimism"))).toMatchObject({ supplyShare: 0.02, supplyUsd: 2 });
  });

  it.each([
    ["label mismatch", { providerChainLabel: "fraxtal" }],
    ["target mismatch", { belongsToAssetId: "usdc-circle" }],
    ["contract mismatch", { contractAddress: "0xff000000000000000000000000000000000001fd" }],
    ["future review", { reviewedAtSec: original[0]!.reviewedAtSec + 2 }],
    ["expired review", { expiresAtSec: original[0]!.reviewedAtSec + 1 }],
  ])("ignores %s with a byte-identical absent-record outcome", async (_name, patch) => {
    Object.assign(authoredExclusions[0]!, patch);
    const rejected = JSON.stringify(await build());
    authoredExclusions = [];
    expect(rejected).toBe(JSON.stringify(await build()));
  });

  it("quarantines malformed proof with the exact evidence path", async () => {
    authoredExclusions[0]!.reviewer = "";
    await expect(build()).rejects.toMatchObject({
      name: "ReviewedRegistryEntryError",
      path: "supplyAttribution.providerRowExclusionReviews.0.reviewer",
    });
  });

  it("does not renormalise a provider partition that differs from the aggregate", async () => {
    const fixed = input();
    fixed.aggregateCirculatingById["frax-frax"] = { circulating: { peggedUSD: 120 }, observedAtSec: null };
    const rejected = JSON.stringify(await build(fixed));
    authoredExclusions = [];
    expect(rejected).toBe(JSON.stringify(await build(fixed)));
    expect(fixed.aggregateCirculatingById["frax-frax"]).toEqual({ circulating: { peggedUSD: 120 }, observedAtSec: null });
  });

  it("admits a policy-tolerated conservation tail without renormalising facts or the aggregate denominator", async () => {
    const fixed = input();
    const aggregate = 100 + 1e-8;
    fixed.aggregateCirculatingById["frax-frax"] = { circulating: { peggedUSD: aggregate }, observedAtSec: null };
    const captured = JSON.stringify(fixed);
    const admitted = await build(fixed);
    expect(cohort(admitted)).toBeCloseTo(0.2);
    expect(admitted.providerRowExclusions![0]!.supplyShare).toBe(10 / aggregate);
    const { providerRowExclusions: _exclusions, ...unchanged } = admitted;
    authoredExclusions = [];
    expect(unchanged).toEqual(await build(fixed));
    expect(JSON.stringify(fixed)).toBe(captured);
  });

  it("removes only the foreign synthetic control and its consumer-visible factor/deployment gaps", async () => {
    const admitted = await consumer();
    const foreignKey = "unmatched-chain:frax-frax:fraxtal";
    expect(admitted.facts.controls.some((control) => control.deploymentKey === foreignKey)).toBe(false);
    expect(admitted.facts.gaps.some((gap) => gap.path.kind === "deployment-control" && gap.path.deploymentKey === foreignKey)).toBe(false);
    expect(admitted.facts.gaps.some((gap) => gap.causeScope?.exposureId === foreignKey)).toBe(false);
    expect(admitted.facts.accessReview.transfer.status.observationState).toBe("known");
    expect(admitted.facts.gaps.some((gap) => gap.gapId === "frax-frax:gap:access:transfer")).toBe(false);
    expect(admitted.fixed.aggregateCirculatingById["frax-frax"]!.circulating).toEqual({ peggedUSD: 100 });
    authoredExclusions = [];
    const baseline = await consumer();
    const foreign = baseline.facts.controls.find((control) => control.deploymentKey === foreignKey)!;
    expect(foreign.factorStatuses).toMatchObject({
      authority: { observationState: "missing" }, capAuthority: { observationState: "missing" },
      claimImpairment: { observationState: "missing" }, incidentState: { observationState: "missing" },
    });
    expect(baseline.facts.gaps.some((gap) => gap.path.kind === "deployment-control" && gap.path.deploymentKey === foreignKey)).toBe(true);
    expect(baseline.facts.accessReview.transfer.status.observationState).not.toBe("known");
  });

  it.each([
    ["expired", { expiresAtSec: original[0]!.reviewedAtSec + 1 }],
    ["future", { reviewedAtSec: original[0]!.reviewedAtSec + 2 }],
    ["different row label", { providerChainLabel: "fraxtal" }],
    ["different contract", { contractAddress: "0xff000000000000000000000000000000000001fd" }],
  ])("retains foreign control and transfer gaps when the exclusion is %s", async (_name, patch) => {
    Object.assign(authoredExclusions[0]!, patch);
    const { facts } = await consumer();
    expect(facts.controls.some((control) => control.deploymentKey === "unmatched-chain:frax-frax:fraxtal")).toBe(true);
    expect(facts.accessReview.transfer.status.observationState).not.toBe("known");
  });

  it("does not exclude a second same-chain provider label or an unobserved own LFRAX deployment", async () => {
    const aliases = await consumer({ additionalProviderLabel: true });
    expect(aliases.facts.controls.some((control) => control.deploymentKey === "unmatched-chain:frax-frax:fraxtal")).toBe(true);
    expect(aliases.facts.accessReview.transfer.status.observationState).not.toBe("known");
    const legacy = await consumer({ ownLegacyDeployment: true });
    expect(legacy.extension.assets[0]!.supplyReview!.providerRowExclusions).toHaveLength(1);
    expect(legacy.facts.accessReview.transfer.status.observationState).not.toBe("known");
    expect(legacy.facts.gaps.some((gap) => gap.gapId === "frax-frax:gap:access:transfer")).toBe(true);
  });

  it("excludes only the exact admitted foreign contract from the transfer catalog census", async () => {
    const foreign = await consumer({ foreignCatalogDeployment: true });
    expect(foreign.facts.accessReview.transfer.status.observationState).toBe("known");
    const both = await consumer({ foreignCatalogDeployment: true, ownLegacyDeployment: true });
    expect(both.facts.accessReview.transfer.status.observationState).not.toBe("known");
  });

  it("retains an asset's own same-chain legacy deployment instead of excluding its route", async () => {
    const legacyProfile = { routes: [...exclusionProfile.routes!, { id: "fraxtal:0xff000000000000000000000000000000000001fd", reviewDisposition: "unreviewed", routeClass: "canonical", issuanceModel: "bridge-representation" }] } as unknown as BridgeRouteRiskProfile;
    const retained = await build(input(), legacyProfile);
    expect(retained.providerRowExclusions).toBeUndefined();
    expect(cohort(retained)).toBeCloseTo(0.3);
    expect(retained.selectedBridgeRoutes.find(row => row.deploymentRouteKey.includes("0xff"))).toMatchObject({ supplyUsd: 10, supplyShare: 0.1, reviewState: "selected-unresolved" });
  });
});
