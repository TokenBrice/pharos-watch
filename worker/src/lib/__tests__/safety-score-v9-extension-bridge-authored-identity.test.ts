import { describe, expect, it, afterEach, vi } from "vitest";
import { V9_CANDIDATE_POLICY_V1, loadV9MethodologyPolicy } from "@shared/lib/safety-score-v9/policy";
import { domainDigest } from "@shared/lib/safety-score-v9/primitives";
import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import { BridgeRouteRiskProfileSchema } from "@shared/types/stablecoin-meta-control-schemas";
import type { V9AllocationScopeIdentityReview } from "@shared/types/safety-score-v9-allocation";
import type { BridgeRouteControl, BridgeRouteDeployment, BridgeRouteRiskProfile } from "@shared/types/stablecoin-meta-control-schemas";
import usdatRisk from "@shared/data/stablecoins/domains/risk-review/usdat-saturn.json";
import xgldRisk from "@shared/data/stablecoins/domains/risk-review/xgld-unitas.json";
import {
  V9NegativeIncidentReviewSchema,
  V9_LANE_ADMIN_EVENT_FAMILY_VALUES,
  V9LaneIncidentCertificateSchema,
  type V9LaneAdminEventFamily,
  type V9LaneIncidentScreeningResult,
  type V9LaneIncidentCertificate,
} from "@shared/types/safety-score-v9-incidents";
import { buildSafetyScoreV9BaselineExtension } from "../safety-score-v9/extension";
import { adaptBridgeReview } from "../safety-score-v9/extension-bridge";
import { buildAllocationScopeIdentityReview } from "../safety-score-v9/extension-wrapper-reviews";
import { DEPLOYMENT_SUPPLY_CENSUS_BOUND_SHARE } from "../safety-score-v9/extension-supply";
import { routeSafetyScoreV9NegativeIncidentReviews } from "../safety-score-v9/extension-incidents";
import type { V9ExtensionRegistryMeta } from "../safety-score-v9/extension-shared";
import { createAssetBuildContext } from "../safety-score-v9/fact-set-context";
import { buildWrapperLocalFacts } from "../safety-score-v9/fact-set-wrapper";
import { normalizeSafetyScoreV9CompilerInput } from "../safety-score-v9/native-input";
import {
  compileSafetyScoreV9FactSetFromFixedInput,
  compileSafetyScoreV9FactSetFromNormalizedInput,
} from "../safety-score-v9/fact-set";
import { normalizeFixedInput } from "../report-cards-fixed-input";
import { makeV9FixedInput, makeV9TwoAssetFixedInput, v9Status } from "../../test-helpers/v9-fixed-input";
import { alphaMeta, metaMap, reviewedResearchMeta } from "./safety-score-v9-fact-set.test-support";
import { keccak256, toHex } from "viem/utils";
import { sha256HexFromBytes } from "@shared/lib/sha256";
import type { ChainRpcConfig } from "../chain-registry";
import * as evmRpc from "../evm-rpc";
import {
  LANE_ADMIN_EVENT_MAX_LOG_PAGES,
  screenLaneAdminEvents,
  screenLaneAdminEventsBatch,
  type LaneAdminEventEmitter,
  type LaneAdminEventScreeningTarget,
} from "../safety-score-v9/bridge-lane-admin-events";
import {
  LANE_ADMIN_EVENT_SCREENING_POLICY_DIGEST,
  LANE_ADMIN_EVENT_TOPICS,
  laneIncidentCertificateScreeningSetId,
} from "@shared/lib/safety-score-v9/lane-screening-derivation";
import { decodeEvmHexBytes } from "../safety-score-v9/supply-observation-primitives";
import { makeChainRpcConfig, makeChainRpcs, registryRpcEndpoint } from "../../test-helpers/chain-rpc-fixtures.test-support";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import {
  LANE_INCIDENT_CERTIFICATE_MAX_WINDOWS_PER_GROUP,
  laneIncidentCertificateCacheKey,
  loadLaneIncidentCertificate,
  loadLaneIncidentCertificates,
  persistLaneIncidentCertificates,
  resolveLaneIncidentCertificateMaxAgeSec,
  type LaneIncidentCertificateRead,
} from "../safety-score-v9/lane-incident-certificate-store";
import { readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  SupplyAttributionJournalV1Schema,
  computeSupplyAttributionJournalIdV1,
  createSupplyAttributionJournalV1,
  type SupplyAttributionJournalV1Payload,
} from "@shared/lib/safety-score-v9-supply-attribution-journal";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import {
  SUPPLY_ATTRIBUTION_JOURNAL_STORE_MAX_ROWS_PER_ASSET,
  SUPPLY_ATTRIBUTION_JOURNAL_STORE_RETENTION_SEC,
  appendSupplyAttributionJournalV1,
  loadSupplyAttributionJournalByIdV1,
} from "../safety-score-v9/supply-attribution-journal-store";

const CLOCK = Date.parse("2026-10-07T14:00:00Z") / 1_000;
const SOURCE = { label: "Fixture review", url: "https://example.com/review" };
const BASE_ROUTE = "base:0x3333333333333333333333333333333333333333";
const ASSET_ID = "fixture-authored-bridge";

function route(id: string, overrides: Partial<BridgeRouteDeployment> = {}): BridgeRouteDeployment {
  const separator = id.indexOf(":");
  const chain = id.slice(0, separator);
  return {
    id,
    destinationChain: chain,
    contractAddress: id.slice(separator + 1),
    protocol: "Fixture transfer rail",
    issuanceModel: "native-issuance",
    routeClass: "native",
    riskTier: "single-chain-or-native",
    semantics: "native-mint",
    scope: "canonical",
    reviewDisposition: "reviewed",
    observedAt: "2026-10-01",
    sources: [SOURCE],
    ...overrides,
  };
}

function bridgeControl(overrides: Partial<BridgeRouteControl> = {}): BridgeRouteControl {
  return {
    id: "fixture-bridge-control",
    label: "Fixture structured bridge controller",
    routeRefs: [BASE_ROUTE],
    capabilities: ["bridge-mint"],
    controllerChain: "base",
    controllerAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    authorityType: "contract",
    sources: [SOURCE],
    ...overrides,
  };
}

function bridgeProfile(
  routes: BridgeRouteDeployment[],
  overrides: Partial<BridgeRouteRiskProfile> = {},
): BridgeRouteRiskProfile {
  return {
    tier: "issuer-native-burn-mint",
    summary: "The fixture has reviewed native and transfer-rail deployments.",
    reviewedAt: "2026-10-01",
    reviewer: "Fixture reviewer",
    confidence: "verified",
    sources: [SOURCE],
    routes,
    ...overrides,
  };
}

function meta(overrides: Partial<V9ExtensionRegistryMeta> = {}): V9ExtensionRegistryMeta {
  return { id: ASSET_ID, mechanismArchetype: "fiat-cash", ...overrides };
}

function supplyByRoute(routes: readonly BridgeRouteDeployment[]) {
  return Object.fromEntries(
    [...new Set(routes.map((candidate) => candidate.destinationChain))].map((chain) => [
      chain,
      { current: 10_000_000, circulatingPrevDay: 10_000_000, circulatingPrevWeek: 10_000_000, circulatingPrevMonth: 10_000_000 },
    ]),
  );
}

function compileFixture(metadata: V9ExtensionRegistryMeta, clockSec = CLOCK) {
  const routes = metadata.bridgeRouteRisk?.routes ?? [];
  const fixed = makeV9FixedInput({
    assetId: metadata.id,
    clockSec,
    chainSupplyByChain: supplyByRoute(routes),
  });
  const extension = buildSafetyScoreV9BaselineExtension(fixed, {
    metaById: new Map([[metadata.id, metadata]]),
  });
  const compiled = compileSafetyScoreV9FactSetFromNormalizedInput(normalizeFixedInput(fixed), extension);
  return { extension, compiled };
}

function adapt(metadata: V9ExtensionRegistryMeta, supplyReview: NonNullable<Parameters<typeof adaptBridgeReview>[1]> | null = null, inc: Parameters<typeof adaptBridgeReview>[7] = []) {
  return adaptBridgeReview(metadata, supplyReview, 2, new ReviewEvidenceBuilder(metadata.id, CLOCK), CLOCK, undefined, [], inc);
}

function laneControlKey(controlIds: string[]): string {
  return `bridge-meta:${ASSET_ID}:${domainDigest(
    "safety-score-v9.structured-bridge-route-control-key.v1",
    { controlIds: [...controlIds].sort(), routeId: BASE_ROUTE },
  ).slice(0, 20)}`;
}

const NEGATIVE_REVIEW = V9NegativeIncidentReviewSchema.parse({
  reviewId: "fixture-negative-authored-identity",
  assetId: ASSET_ID,
  scope: { kind: "control", controlKey: "mint-meta:fixture-authored-bridge:controller" },
  reviewedAt: "2026-10-07T14:00:00Z",
  reviewer: "Fixture researcher",
  windowStartSec: Date.parse("2024-01-01T00:00:00Z") / 1_000,
  windowEndSec: CLOCK,
  conclusion: "no-known-incident",
  searchedSurfaces: [
    { kind: "issuer-status", url: "https://example.com/issuer-status", finding: "Issuer status and announcements searched for this asset and chain; no known control incident." },
    { kind: "explorer-events", url: "https://example.com/explorer-events", finding: "Exact deployment's displayed events tab shows no Pause/EmergencyStop events; paused()=false at pinned block 123 with timestamp 2026-10-07T13:00:00Z. Displayed tab is bounded, not a lifetime log census." },
    { kind: "incident-tracker", url: "https://example.com/incident-tracker", finding: "DefiLlama hacks, rekt.news and rail-provider security disclosures searched by issuer, asset, rail and chain; no known affected control." },
  ],
  sources: [
    { label: "Primary status", url: "https://example.com/issuer-status", observedAt: "2026-10-07T14:00:00Z", location: "Status archive", excerpt: "Operational" },
    { label: "Exact explorer and pinned emergency read", url: "https://example.com/explorer-events", observedAt: "2026-10-07T14:00:00Z", location: "Creation timestamp 2024-01-01; events tab; block 123", excerpt: "No displayed emergency event; paused=false." },
    { label: "Incident and rail searches", url: "https://example.com/incident-tracker", observedAt: "2026-10-07T14:00:00Z", location: "Issuer/asset/rail/chain search results", excerpt: "No known affected control found." },
  ],
});

describe("Safety Score v9 authored bridge-control identity", () => {
  it("keys a single-control lane by its authored id without touching the digest control key", () => {
    const metadata = meta({ bridgeRouteRisk: bridgeProfile([route(BASE_ROUTE)], { controls: [bridgeControl()] }) });
    const adapted = adapt(metadata);
    expect(adapted.controls).toHaveLength(1);
    const control = adapted.controls[0]!;
    expect(control.authoredControlId).toBe("fixture-bridge-control");
    expect(control).not.toHaveProperty("authoredControlIds");
    expect(control.deploymentKey).toBe(BASE_ROUTE);
    // Gap ids embed `controlKey`; the aggregate digest payload and truncation are unchanged.
    expect(control.controlKey).toBe(laneControlKey(["fixture-bridge-control"]));
  });

  it("keys a merged lane by `*` and publishes the canonical contributor set", () => {
    const metadata = meta({
      bridgeRouteRisk: bridgeProfile([route(BASE_ROUTE)], {
        controls: [
          bridgeControl({ id: "fixture-zeta-control" }),
          bridgeControl({ id: "fixture-alpha-control", controllerAddress: "0xcccccccccccccccccccccccccccccccccccccccc" }),
        ],
      }),
    });
    const control = adapt(metadata).controls[0]!;
    expect(control.authoredControlId).toBe("*");
    expect(control.authoredControlIds).toEqual(["fixture-alpha-control", "fixture-zeta-control"]);
    // A merged lane's digest covers the contributor set, never one control.
    expect(control.controlKey).not.toBe(laneControlKey(["fixture-alpha-control"]));
    expect(control.controlKey).toBe(laneControlKey(["fixture-alpha-control", "fixture-zeta-control"]));
  });

  it("leaves digest-only control forms without authored identity", () => {
    const fallback = adapt(meta({ bridgeRouteRisk: bridgeProfile([route(BASE_ROUTE, {
      issuanceModel: "bridge-representation",
      routeClass: "third-party",
      riskTier: "external-lock-mint",
      semantics: "lock-mint",
      scope: "peripheral",
    })]) })).controls[0]!;
    expect(fallback.controlKey.startsWith("bridge-meta:")).toBe(true);
    expect(fallback.authoredControlId).toBeUndefined();
    expect(fallback.authoredControlIds).toBeUndefined();

    const supplyReview: NonNullable<Parameters<typeof adaptBridgeReview>[1]> = {
      selectedBridgeRoutes: [{
        deploymentRouteKey: "unmatched-chain:fixture:producer-uuid-a",
        supplyUsd: 2_000_000,
        supplyShare: 0.2,
        reviewState: "unmatched",
      }],
      selectedRouteSupplyShare: 0,
      unknownRouteSupplyShare: 0.2,
      unreviewedRouteSupplyShare: 0,
      failureDomains: [],
    };
    const supplyControl = adapt(meta({ bridgeRouteRisk: bridgeProfile([route(BASE_ROUTE)]) }), supplyReview)
      .controls.find((control) => control.controlKey.startsWith("bridge-supply:"));
    expect(supplyControl).toBeDefined();
    expect(supplyControl!.authoredControlId).toBeUndefined();
    expect(supplyControl!.authoredControlIds).toBeUndefined();
  });

  it("keeps authored ids stable across producer supply-key churn and compiles gap ids unchanged", () => {
    const build = (producerRouteKey: string) => {
      const metadata = meta({
        bridgeRouteRisk: bridgeProfile([route(BASE_ROUTE)], { controls: [bridgeControl()] }),
      });
      const supplyReview: NonNullable<Parameters<typeof adaptBridgeReview>[1]> = {
        selectedBridgeRoutes: [{
          deploymentRouteKey: producerRouteKey,
          supplyUsd: 2_000_000,
          supplyShare: 0.2,
          reviewState: "unmatched",
        }],
        selectedRouteSupplyShare: 0,
        unknownRouteSupplyShare: 0.2,
        unreviewedRouteSupplyShare: 0,
        failureDomains: [],
      };
      const adapted = adapt(metadata, supplyReview);
      const { compiled } = compileFixture(metadata);
      return {
        adapted: adapted.controls.find((control) => control.controlKey.startsWith("bridge-meta:"))!,
        producer: adapted.controls.find((control) => control.controlKey.startsWith("bridge-supply:"))!,
        gaps: compiled.assets[0]!.gaps.map((gap) => gap.gapId),
      };
    };
    const first = build("unmatched-chain:fixture:producer-uuid-a");
    const second = build("unmatched-chain:fixture:producer-uuid-b");
    // The producer recomputation changes digest identity for its own row...
    expect(first.producer.controlKey).not.toBe(second.producer.controlKey);
    // ...while the authored tuple and every compiled gap id stay identical.
    expect(first.adapted.authoredControlId).toBe("fixture-bridge-control");
    expect(second.adapted.authoredControlId).toBe("fixture-bridge-control");
    expect(first.adapted.controlKey).toBe(second.adapted.controlKey);
    expect(first.gaps).toEqual(second.gaps);
    expect(first.gaps.some((gapId) => gapId.includes("fixture-bridge-control"))).toBe(false);
  });

  it("keeps negative incident review matching keyed on the digest control key", () => {
    const { compiled } = compileFixture(meta({ bridgeRouteRisk: bridgeProfile([route(BASE_ROUTE)], { controls: [bridgeControl()] }) }));
    const control = compiled.assets[0]!.controls.find((row) => row.controlKey.startsWith(`bridge-meta:${ASSET_ID}:`))!;
    expect(control.authoredControlId).toBe("fixture-bridge-control");
    const exact = V9NegativeIncidentReviewSchema.parse({ ...NEGATIVE_REVIEW, scope: { kind: "control", controlKey: control.controlKey } });
    expect(routeSafetyScoreV9NegativeIncidentReviews([control], ASSET_ID, CLOCK, [exact], [])[0]!.incidentState).toBe("none");
    // A review naming the authored tuple is not the digest key and matches nothing.
    const authored = {
      ...NEGATIVE_REVIEW,
      reviewId: "fixture-negative-authored-id",
      scope: { kind: "control" as const, controlKey: `${ASSET_ID}:${BASE_ROUTE}:fixture-bridge-control` },
    };
    expect(routeSafetyScoreV9NegativeIncidentReviews([control], ASSET_ID, CLOCK, [authored], [])[0]!.incidentState).toBe("unknown");
  });

  it("fails closed on census upper bounds that are unreviewed or at the documentation bar", () => {
    const representationRoute = route("base:0x4444444444444444444444444444444444444444", {
      issuanceModel: "bridge-representation",
      routeClass: "third-party",
      riskTier: "external-lock-mint",
      semantics: "lock-mint",
      scope: "peripheral",
    });
    const metadata = meta({ bridgeRouteRisk: bridgeProfile([representationRoute]) });
    type SupplyReview = NonNullable<Parameters<typeof adaptBridgeReview>[1]>;
    const supplyReview = (row: SupplyReview["selectedBridgeRoutes"][number]): SupplyReview => ({
      selectedBridgeRoutes: [row],
      selectedRouteSupplyShare: 0,
      unknownRouteSupplyShare: row.supplyShare,
      unreviewedRouteSupplyShare: 0,
      failureDomains: [],
    });
    // Only a selected-reviewed row can carry a bound. A lane that hands over any
    // other row fails the asset here instead of travelling as sub-material evidence.
    expect(() => adapt(metadata, supplyReview({
      deploymentRouteKey: "unmatched-chain:fixture:producer-uuid-a",
      supplyUsd: 50_000,
      supplyShare: DEPLOYMENT_SUPPLY_CENSUS_BOUND_SHARE / 2,
      reviewState: "unmatched",
      evidenceKind: "upper-bound",
    }))).toThrow(/is not a selected-reviewed row/);
    // At the materiality bar a bound is no proof of immateriality: the share
    // datum stays required, so the asset is rejected rather than admitted below bar.
    expect(() => adapt(metadata, supplyReview({
      deploymentRouteKey: representationRoute.id,
      supplyUsd: 200_000,
      supplyShare: DEPLOYMENT_SUPPLY_CENSUS_BOUND_SHARE,
      reviewState: "selected-reviewed",
      evidenceKind: "upper-bound",
    }))).toThrow(/not below the 0\.1 documentation bar/);
    // Strictly below the bar the reviewed bound is admitted as a bound: the route
    // control keeps a missing exact share instead of a spot value.
    const admitted = adapt(metadata, supplyReview({
      deploymentRouteKey: representationRoute.id,
      supplyUsd: 90_000,
      supplyShare: DEPLOYMENT_SUPPLY_CENSUS_BOUND_SHARE / 2,
      reviewState: "selected-reviewed",
      evidenceKind: "upper-bound",
    }));
    expect(admitted.controls).toEqual([
      expect.objectContaining({ deploymentKey: representationRoute.id, materialSupplyShare: null }),
    ]);
    expect(admitted.review.routes).toEqual([
      expect.objectContaining({ tier: "external-lock-mint" }),
    ]);
  });
});

describe("reviewed bridge representation allocation identity", () => {
  const CLOCK = Date.parse("2026-10-02T00:00:00Z") / 1_000;
  const NATIVE_ADDRESS = "0x1111111111111111111111111111111111111111";
  const BRIDGE_ADDRESS = "0x3333333333333333333333333333333333333333";
  const SOURCE = { label: "Exact representation code", url: "https://example.com/bridge-code" };

  function fixture(changeRoute?: (route: BridgeRouteDeployment) => void | false, proxy = false) {
    const fixed = makeV9TwoAssetFixedInput({ clockSec: CLOCK });
    const meta = reviewedResearchMeta("2026-10-01");
    meta.variantKind = "strategy-vault";
    meta.variantOf = "beta";
    meta.contracts = [
      { chain: "ethereum", address: NATIVE_ADDRESS, decimals: 18 },
      { chain: "base", address: BRIDGE_ADDRESS, decimals: 18 },
    ];
    const upgrade = meta.mintAuthority!.upgradeability!;
    upgrade.deploymentRefs = [`ethereum:${NATIVE_ADDRESS}`];
    upgrade.observedAt = "2026-10-01";
    upgrade.observedBlock = 123;
    const bridgeIdentity: V9AllocationScopeIdentityReview["deployments"][number] = proxy
      ? { codeKind: "proxy", chain: "base", address: BRIDGE_ADDRESS,
        implementation: "0x4444444444444444444444444444444444444444", observedAtSec: CLOCK - 100, block: 456, sourceUrl: SOURCE.url }
      : { codeKind: "immutable", chain: "base", address: BRIDGE_ADDRESS,
        observedAtSec: CLOCK - 100, block: 456, sourceUrl: SOURCE.url };
    const route = meta.bridgeRouteRisk!.routes![1]!;
    route.observedAt = "2026-10-01";
    route.observedBlock = 456;
    route.sources = [SOURCE];
    route.deploymentIdentity = bridgeIdentity;
    if (changeRoute?.(route) === false) meta.bridgeRouteRisk!.routes!.pop();
    const extension = buildSafetyScoreV9BaselineExtension(fixed, {
      metaById: metaMap(meta, alphaMeta({ id: "beta" })),
    });
    const wrapper = structuredClone(extension.assets.find((row) => row.assetId === "alpha")!);
    const asset = structuredClone(compileSafetyScoreV9FactSetFromFixedInput(fixed, extension).assets
      .find((row) => row.assetId === "alpha")!);
    asset.economicControlReview.mint.status = v9Status("missing", "v9.control.mint-review");
    asset.economicControlReview.mint.upgrade = { state: "immutable", controlKey: null };
    // Independently authored accounting proof must cover both roots even when the
    // retained bridge row is unavailable; copying an incomplete roster would hide the gate.
    wrapper.wrapperLocalReviews = [{
      kind: "accounting", mechanism: "fixed-face-accounting", assetId: "alpha", reviewer: "Fixture reviewer",
      identity: { assetId: "alpha", registeredDeploymentKeys: [`ethereum:${NATIVE_ADDRESS}`, `base:${BRIDGE_ADDRESS}`],
        deployments: [
          { codeKind: "immutable", chain: "ethereum", address: NATIVE_ADDRESS,
            observedAtSec: CLOCK, block: 123, sourceUrl: upgrade.sources[0]!.url },
          bridgeIdentity,
        ] },
      reviewedAt: new Date(CLOCK * 1_000).toISOString(), observedAtSec: CLOCK, expiresAtSec: CLOCK + 100,
      rationale: "Both exact registered roots implement fixed-face accounting without a NAV oracle.",
      sources: [...upgrade.sources, SOURCE], observations: [{ sourceUrl: SOURCE.url, description: "Exact pinned representation code." }],
    }];
    const build = () => {
      const context = createAssetBuildContext(normalizeSafetyScoreV9CompilerInput(fixed), extension, wrapper, "a".repeat(64));
      const facts = buildWrapperLocalFacts(context, asset);
      if (facts.applicability !== "wrapper") throw new Error("Expected wrapper facts");
      return { context, facts };
    };
    return { meta, wrapper, build };
  }

  it("keeps existing bridge sidecars valid without requiring identity curation", () => {
    expect(BridgeRouteRiskProfileSchema.safeParse(usdatRisk.bridgeRouteRisk).success).toBe(true);
    expect(BridgeRouteRiskProfileSchema.safeParse(xgldRisk.bridgeRouteRisk).success).toBe(true);
  });

  it("preserves native-only unscoped single-deployment identity admission", () => {
    const fixed = makeV9TwoAssetFixedInput({ clockSec: CLOCK });
    const meta = reviewedResearchMeta("2026-10-01");
    delete meta.bridgeRouteRisk;
    meta.contracts = [{ chain: "ethereum", address: NATIVE_ADDRESS, decimals: 18 }];
    meta.mintAuthority!.upgradeability!.observedAt = "2026-10-01";
    meta.mintAuthority!.upgradeability!.observedBlock = 123;
    const extension = buildSafetyScoreV9BaselineExtension(fixed, { metaById: metaMap(meta, alphaMeta({ id: "beta" })) });
    expect(extension.assets.find((row) => row.assetId === "alpha")!.allocationScopeIdentityReview).toEqual({
      assetId: "alpha", registeredDeploymentKeys: [`ethereum:${NATIVE_ADDRESS}`],
      deployments: [{ codeKind: "immutable", chain: "ethereum", address: NATIVE_ADDRESS, observedAtSec: CLOCK,
        block: 123, sourceUrl: meta.mintAuthority!.upgradeability!.sources[0]!.url }],
    });
  });

  it("canonicalizes the implementation of a current reviewed proxy deployment", () => {
    const { meta } = fixture(undefined, true);
    const route = meta.bridgeRouteRisk!.routes![1]!;
    route.observedAt = "2026-10-02T00:00:00Z";
    if (route.deploymentIdentity?.codeKind !== "proxy") throw new Error("Expected proxy identity fixture");
    route.deploymentIdentity.implementation = "0xABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD";

    expect(buildAllocationScopeIdentityReview(meta, CLOCK).deployments).toContainEqual({
      codeKind: "proxy", chain: "base", address: BRIDGE_ADDRESS,
      implementation: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
      observedAtSec: CLOCK - 100, block: 456, sourceUrl: SOURCE.url,
    });
  });

  it("admits a reviewed representation only while its observation is current", () => {
    const { meta } = fixture();
    const maxAgeSec = V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.reviewedResearchMaxAgeSec;
    const admitsBridge = (clockSec: number) =>
      buildAllocationScopeIdentityReview(meta, clockSec).deployments.some((deployment) => deployment.chain === "base");
    // The route is observed at CLOCK and its identity 100 seconds earlier.
    expect([CLOCK - 1, CLOCK, CLOCK - 100 + maxAgeSec, CLOCK - 99 + maxAgeSec].map(admitsBridge))
      .toEqual([false, true, true, false]);
  });

  it("quarantines a route ID that contradicts its destination deployment", () => {
    const input = fixture((route) => { route.id = `arbitrum:${BRIDGE_ADDRESS}`; });
    expect(input.wrapper.admissionQuarantine).toMatchObject({
      code: "fact-build-failed",
      message: expect.stringContaining("route-deployment-identity-mismatch"),
    });
    expect(input.wrapper.allocationScopeIdentityReview).toBeUndefined();
  });

  it("lapses/retires bridge profiles", () => {
    const u = "unknown" as const, k = BASE_ROUTE, bp = bridgeProfile, ad = (br: typeof wp, i: Parameters<typeof adapt>[2] = []) => adapt(meta({ bridgeRouteRisk: br }), null, i);
    const rr = route(k, { issuanceModel: u, routeClass: u, riskTier: "opaque-or-unknown", semantics: u, scope: u, reviewDisposition: "retired", retiredReason: "Retired route", sources: undefined, observedAt: undefined });
    const wp = bp([rr], { retired: { reviewedAt: "2026-10-07", reviewer: "r", reason: "Retired profile" } }), st = ad(bp([route(k)], { reviewedAt: "2020-01-01", controls: [bridgeControl()] }));
    const incidentRoute = route(k, { issuanceModel: "bridge-representation", routeClass: "third-party", riskTier: "external-lock-mint", semantics: "lock-mint", scope: "peripheral" });
    const incidents = [{ domain: "control", scope: { kind: "deployment", deploymentKey: k }, posture: { controlKinds: ["bridge"], incidentState: "active" } }] as unknown as Parameters<typeof adapt>[2];
    const ic = ad(bp([incidentRoute], { reviewedAt: "2020-01-01" }), incidents).controls[0];
    // Structured controls on a lapsed profile keep the incident but drop reviewed cap/claim semantics.
    const sc = ad(bp([incidentRoute], { reviewedAt: "2020-01-01", controls: [bridgeControl()] }), incidents).controls;
    expect(sc.map((control) => [control.deploymentKey, control.capSemantics.kind, control.claimImpairment])).toEqual([[k, u, u]]);
    expect([wp, { ...wp, retired: { ...wp.retired!, reviewedAt: "2025-01-01" } }, bp([{ ...rr, retiredReason: undefined }])].map((x) => BridgeRouteRiskProfileSchema.safeParse(x).success)).toEqual([true, false, false]);
    expect([st.controls.length, st.review.lapsedReview, st.review.status.observationState, ad(wp).review.status.observationState, ad(bp([rr])).review.routes[0]?.lapsedReview, ic?.capSemantics.kind, ic?.claimImpairment]).toEqual([0, true, "stale", "missing", true, u, u]);
  });

  it("enforces per-route bridge observedAt clocks across controls, pooled groups, and native shortcuts", () => {
    const pinSec = Date.parse("2026-10-08T10:41:35Z") / 1_000, staleSec = pinSec + V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.reviewedResearchMaxAgeSec + 1;
    const eth = "ethereum:0x1111111111111111111111111111111111111111";
    const nativeRoute = route(eth);
    const pinnedRoute = route(BASE_ROUTE, {
      issuanceModel: "bridge-representation", routeClass: "canonical",
      riskTier: "canonical-rollup-bridge", semantics: "lock-mint", scope: "peripheral",
      observedAt: "2026-10-08T10:41:35Z",
    });
    const ctrl = (asset: ReturnType<typeof compileFixture>["extension"]["assets"][number]) =>
      asset.controlReview && "controls" in asset.controlReview
        ? asset.controlReview.controls.find((c) => c.deploymentKey === BASE_ROUTE) : undefined;
    // 1. Ordinary bridge route: withhold before pin while preserving observed supply; admit at pin.
    const md = meta({ bridgeRouteRisk: bridgeProfile([nativeRoute, pinnedRoute]) });
    expect(BridgeRouteRiskProfileSchema.safeParse(md.bridgeRouteRisk).success).toBe(true);
    const before = compileFixture(md, pinSec - 1).extension.assets[0]!, atPin = compileFixture(md, pinSec).extension.assets[0]!;
    expect(before.supplyReview?.selectedBridgeRoutes.find((r) => r.deploymentRouteKey === BASE_ROUTE)).toMatchObject({ reviewState: "selected-unresolved", supplyShare: 0.5 });
    expect([ctrl(before)?.capSemantics.kind, ctrl(before)?.claimImpairment, ctrl(before)?.materialSupplyShare, before.economicControlReview?.bridge.routes.length]).toEqual(["unknown", "unknown", 0.5, 0]);
    expect(atPin.supplyReview?.selectedBridgeRoutes.find((r) => r.deploymentRouteKey === BASE_ROUTE)).toMatchObject({ reviewState: "selected-reviewed", supplyShare: 0.5 });
    expect([ctrl(atPin)?.capSemantics.kind, ctrl(atPin)?.claimImpairment, ctrl(atPin)?.materialSupplyShare, atPin.economicControlReview?.bridge.routes.length]).toEqual(["unbounded", "unbounded", 0.5, 1]);
    // 2. Structured bridge control: gate cap/claim on route clock (future + stale) while retaining controlKey/authoredControlId.
    const smd = meta({ bridgeRouteRisk: bridgeProfile([nativeRoute, pinnedRoute], { reviewedAt: "2026-10-08", controls: [bridgeControl()] }) });
    const sBefore = compileFixture(smd, pinSec - 1).extension.assets[0]!, sAtPin = compileFixture(smd, pinSec).extension.assets[0]!;
    const sStale = adaptBridgeReview(meta({ bridgeRouteRisk: bridgeProfile([nativeRoute, { ...pinnedRoute, observedAt: "2024-01-01" }], { reviewedAt: "2026-10-08", controls: [bridgeControl()] }) }), null, 2, new ReviewEvidenceBuilder(ASSET_ID, pinSec), pinSec);
    expect([ctrl(sBefore)?.controlKey, ctrl(sBefore)?.authoredControlId, ctrl(sBefore)?.capSemantics.kind, ctrl(sBefore)?.claimImpairment]).toEqual([ctrl(sAtPin)?.controlKey, "fixture-bridge-control", "unknown", "unknown"]);
    expect([ctrl(sAtPin)?.capSemantics.kind, ctrl(sAtPin)?.claimImpairment]).toEqual(["unbounded", "unbounded"]);
    expect([sStale.controls[0]?.authoredControlId, sStale.controls[0]?.capSemantics.kind, sStale.controls[0]?.claimImpairment, sStale.review.routes[0]]).toEqual(["fixture-bridge-control", "unknown", "unknown", { controlKey: sStale.controls[0]?.controlKey, tier: "opaque-or-unknown", lapsedReview: true }]);
    // 3. Pooled representation group retains lapsedReview: true when member observations expire.
    const repRoute = route(BASE_ROUTE, { representationId: "pool-a", issuanceModel: "wrapped-representation", routeClass: "third-party", riskTier: "external-lock-mint", semantics: "lock-mint", scope: "peripheral", observedAt: "2026-10-08T10:41:35Z" });
    const gSupply = { selectedBridgeRoutes: [{ deploymentRouteKey: `representation-group:${ASSET_ID}:pool-a`, supplyUsd: 50, supplyShare: 0.05, reviewState: "selected-reviewed" as const, reviewedRouteKind: "controlled" as const }], selectedRouteSupplyShare: 1, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0, failureDomains: [] };
    const gStale = adaptBridgeReview(meta({ bridgeRouteRisk: bridgeProfile([nativeRoute, repRoute], { reviewedAt: new Date(staleSec * 1_000).toISOString().slice(0, 10) }) }), gSupply, 2, new ReviewEvidenceBuilder(ASSET_ID, staleSec), staleSec);
    expect(gStale.review.routes).toEqual([{ controlKey: gStale.controls[0]!.controlKey, tier: "opaque-or-unknown", lapsedReview: true }]);
    // 4. Native-only shortcut requires current native evidence (future-pinned native route cannot get not-applicable).
    const nBefore = compileFixture(meta({ bridgeRouteRisk: bridgeProfile([nativeRoute, route(BASE_ROUTE, { observedAt: "2026-10-08T10:41:35Z" })]) }), pinSec - 1).extension.assets[0]!;
    expect(nBefore.economicControlReview?.bridge.status).toMatchObject({ applicability: { state: "required" }, observationState: "bounded-unknown" });
  });
});

const CHAIN = "ethereum";
const SUBJECT = `ethereum:0x${"11".repeat(20)}`;
const OAPP = `0x${"33".repeat(20)}`;
const ENDPOINT = `0x${"44".repeat(20)}`;
const CODE_OAPP = "0x6001";
const CODE_ENDPOINT = "0x6002";
const SCREENING_CLOCK = 1_793_294_244;
const FINALIZED_NUMBER = 1_000;
const FROZEN_POLICY_DIGEST = "1140d33cfdafa7e85b863a7d40686f17409b85f60ec444c8e187d4ee27f127ab";
const word = (value: bigint): `0x${string}` => `0x${value.toString(16).padStart(64, "0")}`;
const quantity = (value: number): string => `0x${value.toString(16)}`;
const runtimeSha = (code: string): string => sha256HexFromBytes(decodeEvmHexBytes(code)!);
const headerAt = (number: number) => ({ number, hash: word(BigInt(number)), timestamp: SCREENING_CLOCK - 1_000 + number });
const rawHeaderAt = (number: number) => ({
  number: quantity(number),
  hash: word(BigInt(number)),
  timestamp: quantity(headerAt(number).timestamp),
});

type FixtureLog = {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  blockHash: string;
  transactionHash: string;
  logIndex: string;
  removed: boolean;
};

function laneLog(address: string, family: string, blockNumber: number, logIndex = 0): FixtureLog {
  const topic0 = LANE_ADMIN_EVENT_TOPICS.find((topic) => topic.family === family)!.topic0;
  return {
    address,
    topics: [topic0, word(1n)],
    data: "0x",
    blockNumber: quantity(blockNumber),
    blockHash: headerAt(blockNumber).hash,
    transactionHash: word(BigInt(7_000 + blockNumber)),
    logIndex: quantity(logIndex),
    removed: false,
  };
}

function emitter(address: string, families: V9LaneAdminEventFamily[], code = address === OAPP ? CODE_OAPP : CODE_ENDPOINT): LaneAdminEventEmitter {
  return { address: address as `0x${string}`, expectedRuntimeCodeSha256: runtimeSha(code), families };
}

interface HarnessOptions {
  logs?: FixtureLog[];
  codes?: Record<string, string>;
  finalizedNumber?: number;
  logsOverride?: (range: { fromBlock: number; toBlock: number }) => evmRpc.EvmRpcBatchDetailedResult | null;
}

function harness(options: HarnessOptions = {}) {
  const finalized = headerAt(options.finalizedNumber ?? FINALIZED_NUMBER);
  const codes = options.codes ?? { [OAPP]: CODE_OAPP, [ENDPOINT]: CODE_ENDPOINT };
  const logCalls: Array<{ fromBlock: number; toBlock: number }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  vi.spyOn(evmRpc, "fetchEvmBlockHeader").mockImplementation(async (_chainId, blockNumberOrTag) => (
    blockNumberOrTag === "finalized" ? finalized : null
  ));
  vi.spyOn(evmRpc, "fetchEvmRpcBatchDetailed").mockImplementation(async (_chainId, calls) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      const first = calls[0]!;
      if (first.method === "eth_getBlockByNumber") {
        return {
          results: calls.map((call) => call.method === "eth_getBlockByNumber"
            ? rawHeaderAt(Number.parseInt(String(call.params[0]), 16))
            : codes[String(call.params[0]).toLowerCase()] ?? "0x"),
          errors: [],
        };
      }
      if (first.method !== "eth_getLogs") throw new Error(`Unexpected RPC method ${first.method}`);
      const filter = first.params[0] as { address: string | string[]; fromBlock: string; toBlock: string };
      const addresses = new Set((Array.isArray(filter.address) ? filter.address : [filter.address]).map((entry) => entry.toLowerCase()));
      const fromBlock = Number.parseInt(filter.fromBlock, 16);
      const toBlock = Number.parseInt(filter.toBlock, 16);
      logCalls.push({ fromBlock, toBlock });
      if (options.logsOverride) return options.logsOverride({ fromBlock, toBlock });
      return {
        results: [(options.logs ?? []).filter((log) => {
          const blockNumber = Number.parseInt(log.blockNumber, 16);
          return addresses.has(log.address.toLowerCase()) && blockNumber >= fromBlock && blockNumber <= toBlock;
        })],
        errors: [],
      };
    } finally {
      inFlight -= 1;
    }
  });
  return { logCalls, maxInFlight: () => maxInFlight };
}

function spanRpcs(maxLogBlockSpan: number) {
  return new Map([[CHAIN, {
    ...makeChainRpcConfig({ chainId: CHAIN, rpcUrls: [`https://${CHAIN}.example`] }),
    endpoints: [{ ...registryRpcEndpoint(`https://${CHAIN}.example`), maxLogBlockSpan }],
  }]]);
}

/** Refuses pages wider than 5,000 blocks, so each refused page is narrowed once. */
function refuseWidePages(toBlock: number) {
  return harness({
    finalizedNumber: toBlock,
    logsOverride: ({ fromBlock: pageFrom, toBlock: pageTo }) => (pageTo - pageFrom + 1 > 5_000
      ? { results: [undefined], errors: [{ index: 0, code: -32005, message: "block range is too wide" }] }
      : { results: [[]], errors: [] }),
  });
}

function target(emitters: readonly LaneAdminEventEmitter[], overrides: Partial<LaneAdminEventScreeningTarget> = {}): LaneAdminEventScreeningTarget {
  return { subjectDeploymentKey: SUBJECT, fromBlock: 900, toBlock: FINALIZED_NUMBER, emitters, ...overrides };
}

function options(chainRpcs: Map<string, ChainRpcConfig> = makeChainRpcs([CHAIN]), observedAtSec = SCREENING_CLOCK + 60) {
  return { chainRpcs, observedAtSec };
}

function admitted(result: V9LaneIncidentScreeningResult) {
  if (result.outcome !== "admitted") throw new Error(`Expected an admitted certificate, got ${JSON.stringify(result)}`);
  return result.certificate;
}


describe("frozen lane admin-event topic list", () => {
  it("maps every emitted family to exactly one ABI topic0", () => {
    expect(LANE_ADMIN_EVENT_TOPICS.map((topic) => topic.family).sort()).toEqual([...V9_LANE_ADMIN_EVENT_FAMILY_VALUES].sort());
    expect(new Set(LANE_ADMIN_EVENT_TOPICS.map((topic) => topic.topic0)).size).toBe(LANE_ADMIN_EVENT_TOPICS.length);
    for (const topic of LANE_ADMIN_EVENT_TOPICS) {
      expect(topic.signature.startsWith(`${topic.family}(`), topic.family).toBe(true);
      expect(topic.topic0, topic.family).toBe(keccak256(toHex(topic.signature)));
    }
  });

  it("publishes one frozen screening-policy digest", () => {
    expect(LANE_ADMIN_EVENT_SCREENING_POLICY_DIGEST).toBe(FROZEN_POLICY_DIGEST);
  });
});

describe("pinned multi-emitter lane screening", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits a clean certificate for the screened emitters and dense counts", async () => {
    harness();
    const oapp = emitter(OAPP, ["Paused", "PeerSet"]);

    const certificate = admitted(await screenLaneAdminEvents(target([oapp]), options()));

    expect(certificate.finding).toBe("no-material-admin-event");
    expect(certificate.evidenceClass).toBe("explorer-events");
    expect(certificate.subjectDeploymentKey).toBe(SUBJECT);
    expect(certificate.fromBlock).toBe(900);
    expect(certificate.toBlock).toBe(FINALIZED_NUMBER);
    expect(certificate.toBlockHash).toBe(headerAt(FINALIZED_NUMBER).hash);
    expect(certificate.windowStartSec).toBe(headerAt(900).timestamp);
    expect(certificate.windowEndSec).toBe(headerAt(FINALIZED_NUMBER).timestamp);
    expect(certificate.observedAtSec).toBe(SCREENING_CLOCK + 60);
    expect(certificate.screeningPolicyDigest).toBe(FROZEN_POLICY_DIGEST);
    expect(certificate.logDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(certificate.certificateId).toBe(`lane-cert:${CHAIN}:${OAPP}:900-${FINALIZED_NUMBER}:${certificate.logDigest.slice(0, 12)}`);
    expect(certificate.emitters).toEqual([{
      address: OAPP,
      expectedRuntimeCodeSha256: runtimeSha(CODE_OAPP),
      runtimeCodeSha256: runtimeSha(CODE_OAPP),
      families: ["Paused", "PeerSet"],
    }]);
    expect(certificate.screenedTopics.map((topic) => topic.family)).toEqual(["Paused", "PeerSet"]);
    expect(certificate.eventCounts).toEqual({ Paused: 0, PeerSet: 0 });
    expect(certificate.materialEvents).toBeUndefined();
    expect(V9LaneIncidentCertificateSchema.safeParse(certificate).success).toBe(true);
  });

  it("attributes a material event to its exact emitter across a multi-emitter lane", async () => {
    const log = laneLog(ENDPOINT, "DelegateSet", 950, 3);
    harness({ logs: [log] });
    const emitters = [emitter(OAPP, ["Paused"]), emitter(ENDPOINT, ["DelegateSet", "SendLibrarySet"])];

    const first = admitted(await screenLaneAdminEvents(target(emitters), options()));
    const second = admitted(await screenLaneAdminEvents(target(emitters), options()));

    expect(first.finding).toBe("material-event");
    expect(first.eventCounts).toEqual({ DelegateSet: 1, Paused: 0, SendLibrarySet: 0 });
    expect(first.screenedTopics.map((topic) => topic.family)).toEqual(["DelegateSet", "Paused", "SendLibrarySet"]);
    expect(first.emitters).toHaveLength(2);
    expect(first.materialEvents).toEqual([{
      address: ENDPOINT,
      family: "DelegateSet",
      transactionHash: log.transactionHash,
      blockNumber: 950,
      logIndex: 3,
    }]);
    expect(second.logDigest).toBe(first.logDigest);
    expect(second.certificateId).toBe(first.certificateId);
  });

  it("fails closed when any emitter's runtime code differs from its reviewed hash", async () => {
    const { logCalls } = harness({ codes: { [OAPP]: CODE_OAPP, [ENDPOINT]: "0x6009" } });

    const result = await screenLaneAdminEvents(target([emitter(OAPP, ["Paused"]), emitter(ENDPOINT, ["DelegateSet"])]), options());

    expect(result).toMatchObject({ outcome: "failed", failureReason: "code-hash-mismatch" });
    expect(result).not.toHaveProperty("certificate");
    expect(logCalls).toHaveLength(0);
  });

  it("fails closed when an emitter has no runtime code", async () => {
    harness({ codes: { [OAPP]: "0x", [ENDPOINT]: CODE_ENDPOINT } });

    expect(await screenLaneAdminEvents(target([emitter(OAPP, ["Paused"]), emitter(ENDPOINT, ["DelegateSet"])]), options()))
      .toMatchObject({ outcome: "failed", failureReason: "missing-controller" });
  });

  it("fails closed when a later log page cannot be read", async () => {
    const chainRpcs = spanRpcs(10);
    const { logCalls } = harness({
      logsOverride: ({ fromBlock }) => (fromBlock <= 909 ? { results: [[]], errors: [] } : null),
    });

    const result = await screenLaneAdminEvents(target([emitter(OAPP, ["Paused"])], { fromBlock: 900, toBlock: 919 }), options(chainRpcs));

    expect(result).toMatchObject({ outcome: "failed", failureReason: "rpc-unavailable" });
    expect(result).not.toHaveProperty("certificate");
    expect(logCalls).toEqual([{ fromBlock: 900, toBlock: 909 }, { fromBlock: 910, toBlock: 919 }]);
  });

  it("fails closed instead of certifying a partial prefix when the page budget is exhausted", async () => {
    // A provider that refuses 10,000-block pages narrows the served span to
    // 5,000, so a 216,000-block bootstrap cannot be read within 32 pages.
    const chainRpcs = spanRpcs(10_000);
    const fromBlock = 900;
    const toBlock = fromBlock + 216_000 - 1;
    const { logCalls } = refuseWidePages(toBlock);

    const result = await screenLaneAdminEvents(
      target([emitter(OAPP, ["Paused"])], { fromBlock, toBlock }),
      options(chainRpcs, SCREENING_CLOCK + 300_000),
    );

    expect(result).toMatchObject({ outcome: "failed", failureReason: "read-budget-exhausted" });
    expect(result).not.toHaveProperty("certificate");
    expect(logCalls).toHaveLength(LANE_ADMIN_EVENT_MAX_LOG_PAGES);
    expect(logCalls[logCalls.length - 1]).toEqual({ fromBlock: 150_900, toBlock: 155_899 });
  });

  it("certifies a complete read that spends the full page budget after a range refusal", async () => {
    const chainRpcs = spanRpcs(10_000);
    const fromBlock = 900;
    // One refused 10,000-block page plus 31 five-thousand-block pages is exactly
    // the 32-page budget, yet it reads the whole planned window.
    const toBlock = fromBlock + 31 * 5_000 - 1;
    const { logCalls } = refuseWidePages(toBlock);

    const certificate = admitted(await screenLaneAdminEvents(
      target([emitter(OAPP, ["Paused"])], { fromBlock, toBlock }),
      options(chainRpcs, SCREENING_CLOCK + 300_000),
    ));

    expect(certificate.toBlock).toBe(toBlock);
    expect(certificate.windowEndSec).toBe(headerAt(toBlock).timestamp);
    expect(logCalls).toHaveLength(LANE_ADMIN_EVENT_MAX_LOG_PAGES);
  });

  it("uses the producer's admitted finalized head instead of a second finalized read", async () => {
    harness({ finalizedNumber: FINALIZED_NUMBER });
    const lagging = { ...headerAt(FINALIZED_NUMBER - 3) };
    vi.mocked(evmRpc.fetchEvmBlockHeader).mockResolvedValue(lagging);

    const certificate = admitted(await screenLaneAdminEvents(
      target([emitter(OAPP, ["Paused"])], { fromBlock: FINALIZED_NUMBER, toBlock: FINALIZED_NUMBER }),
      { ...options(), finalizedHead: headerAt(FINALIZED_NUMBER) },
    ));

    expect(certificate.fromBlock).toBe(FINALIZED_NUMBER);
    expect(certificate.toBlock).toBe(FINALIZED_NUMBER);
  });

  it("fails closed when the provider refuses the log range beyond the split budget", async () => {
    harness({
      logsOverride: () => ({ results: [undefined], errors: [{ index: 0, code: -32005, message: "block range is too wide" }] }),
    });

    const result = await screenLaneAdminEvents(target([emitter(OAPP, ["Paused"])], { fromBlock: 900, toBlock: 901 }), options());

    expect(result).toMatchObject({ outcome: "failed", failureReason: "pruned-range" });
    expect(result).not.toHaveProperty("certificate");
  });

  it("fails closed on a log emitted for a family its emitter did not declare", async () => {
    harness({ logs: [laneLog(OAPP, "DelegateSet", 950)] });

    const result = await screenLaneAdminEvents(
      target([emitter(OAPP, ["Paused"]), emitter(ENDPOINT, ["DelegateSet"])]),
      options(),
    );

    expect(result).toMatchObject({ outcome: "failed", failureReason: "malformed-read" });
    expect(result).not.toHaveProperty("certificate");
  });

  it("fails closed when the pinned range end is not finalized or is ahead of the producer clock", async () => {
    const { logCalls } = harness();
    expect(await screenLaneAdminEvents(target([emitter(OAPP, ["Paused"])], { toBlock: FINALIZED_NUMBER + 1 }), options()))
      .toMatchObject({ outcome: "failed", failureReason: "non-finalized-head" });
    expect(logCalls).toHaveLength(0);
    expect(await screenLaneAdminEvents(target([emitter(OAPP, ["Paused"])]), options(makeChainRpcs([CHAIN]), SCREENING_CLOCK - 1)))
      .toMatchObject({
        outcome: "failed",
        failureReason: "non-finalized-head",
        detail: `window-end-in-future:${headerAt(FINALIZED_NUMBER).timestamp}>${SCREENING_CLOCK - 1}`,
      });
  });

  it("refuses chains without an EVM endpoint", async () => {
    harness();
    const tron = new Map([[CHAIN, { ...makeChainRpcConfig({ chainId: CHAIN, rpcUrls: [`https://${CHAIN}.example`] }), type: "tron" as const }]]);

    expect(await screenLaneAdminEvents(target([emitter(OAPP, ["Paused"])]), options(tron)))
      .toMatchObject({ outcome: "failed", failureReason: "unsupported-chain" });
    expect(await screenLaneAdminEvents(target([emitter(OAPP, ["Paused"])]), options(new Map())))
      .toMatchObject({ outcome: "failed", failureReason: "unsupported-chain" });
  });

  it("screens a batch of lanes sequentially in input order", async () => {
    const { maxInFlight } = harness();
    const secondSubject = `ethereum:0x${"22".repeat(20)}`;

    const results = await screenLaneAdminEventsBatch([
      target([emitter(OAPP, ["Paused"])]),
      target([emitter(OAPP, ["PeerSet"])], { subjectDeploymentKey: secondSubject }),
    ], options());

    expect(results.map((result) => result.outcome)).toEqual(["admitted", "admitted"]);
    expect(results.map((result) => admitted(result).subjectDeploymentKey)).toEqual([SUBJECT, secondSubject]);
    expect(maxInFlight()).toBe(1);
  });
});

const fixtures = createLatestSchemaFixtureTracker();

const NOW = Date.parse("2026-10-29T12:00:00.000Z") / 1_000;
const LANE = "ethereum:0x1111111111111111111111111111111111111111";
const OTHER_LANE = "base:0x3333333333333333333333333333333333333333";
const EMITTER = "0x2222222222222222222222222222222222222222";
const TOPIC0 = "0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0";
const SHA256 = "a".repeat(64);
const BLOCK_HASH = `0x${"b".repeat(64)}`;

function certificate(input: {
  fromBlock: number;
  toBlock: number;
  windowStartSec: number;
  windowEndSec: number;
}): V9LaneIncidentCertificate {
  return V9LaneIncidentCertificateSchema.parse({
    schemaVersion: 1,
    certificateId: `lane-cert:${input.fromBlock}-${input.toBlock}`,
    evidenceClass: "explorer-events",
    subjectDeploymentKey: LANE,
    ...input,
    toBlockHash: BLOCK_HASH,
    observedAtSec: input.windowEndSec + 60,
    screeningPolicyDigest: SHA256,
    logDigest: SHA256,
    emitters: [{
      address: EMITTER,
      expectedRuntimeCodeSha256: SHA256,
      runtimeCodeSha256: SHA256,
      families: ["OwnershipTransferred"],
    }],
    screenedTopics: [{
      family: "OwnershipTransferred",
      topic0: TOPIC0,
      signature: "OwnershipTransferred(address,address)",
    }],
    eventCounts: { OwnershipTransferred: 0 },
    finding: "no-material-admin-event",
  });
}

function chain(): V9LaneIncidentCertificate[] {
  return [
    certificate({ fromBlock: 100, toBlock: 200, windowStartSec: NOW - 4_000, windowEndSec: NOW - 3_000 }),
    certificate({ fromBlock: 201, toBlock: 300, windowStartSec: NOW - 2_999, windowEndSec: NOW - 2_000 }),
  ];
}

function rows(...certificates: V9LaneIncidentCertificate[]) {
  return certificates.map((certificate) => ({ certificate, contributorControlIds: ["fixture-owner"] }));
}

function certificateTarget() {
  return { deploymentKey: LANE, screeningSetId: laneIncidentCertificateScreeningSetId({
    ...chain()[0], contributorControlIds: ["fixture-owner"],
  }) };
}

function load(db: D1Database) {
  return loadLaneIncidentCertificate(db, certificateTarget(), { nowSec: NOW });
}

function expectCurrent(read: LaneIncidentCertificateRead) {
  expect(read.state).toBe("current");
  if (read.state !== "current") throw new Error(`Expected a current lane certificate, got ${read.state}`);
  return read;
}

describe("lane incident certificate store", () => {
  afterEach(() => fixtures.closeAll());

  it("rejects invalid key components and clocks", async () => {
    const input = { ...chain()[0], contributorControlIds: ["fixture-owner"] };
    for (const fromBlock of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => laneIncidentCertificateCacheKey({ ...input, fromBlock })).toThrow("non-negative safe integer");
    }
    expect(() => laneIncidentCertificateCacheKey({ ...input, subjectDeploymentKey: "bad|lane" })).toThrow("separator");
    await expect(loadLaneIncidentCertificate(mockD1(), certificateTarget(), { nowSec: -1 })).rejects.toThrow("clock");
  });

  it.each(["bad", "9007199254740992-0000000000000001"])("rejects malformed window key %s", async (window) => {
    const key = `lane-incident-certificate:v1|${LANE}|${certificateTarget().screeningSetId}|${window}|0000000000000001-0000000000000002`;
    const db = mockD1([{ match: "SELECT key FROM cache WHERE key >=", rows: [{ key }] }]);
    expect(await load(db)).toMatchObject({
      state: "malformed-row", cacheKey: key, detail: "cache key is not a lane incident certificate identity",
    });
  });

  it("fails closed when a scanned row disappears", async () => {
    const key = laneIncidentCertificateCacheKey({ ...chain()[0], contributorControlIds: ["fixture-owner"] });
    const db = mockD1([
      { match: "SELECT key FROM cache WHERE key >=", rows: [{ key }] },
      { match: "SELECT key, value, updated_at FROM cache WHERE key IN", rows: [] },
    ]);
    expect(await load(db)).toMatchObject({
      state: "malformed-row", cacheKey: key, detail: expect.stringContaining("disappeared"),
    });
  });

  it("ignores newer foreign sets", async () => {
    const { db } = fixtures.open();
    const [current] = chain();
    const foreign = { ...chain()[1], screeningPolicyDigest: "f".repeat(64), toBlock: 999 };
    await persistLaneIncidentCertificates(db, rows(current, foreign), NOW);
    expect(expectCurrent(await load(db)).certificate).toEqual(current);
    expect((await loadLaneIncidentCertificate(db, { ...certificateTarget(), screeningSetId: "0".repeat(64) }, { nowSec: NOW })).state).toBe("missing");
  });
  it("round trips a canonical row", async () => {
    const { db, sqlite } = fixtures.open();
    const [first] = chain();
    await expect(persistLaneIncidentCertificates(db, rows(first), NOW))
      .resolves.toEqual({ written: 1, pruned: 0 });

    const row = sqlite.prepare("SELECT key, value, updated_at FROM cache").get() as {
      key: string;
      value: string;
      updated_at: number;
    };
    expect(row.key).toBe(laneIncidentCertificateCacheKey({ ...first, contributorControlIds: ["fixture-owner"] }));
    expect(row.updated_at).toBe(NOW);
    expect(JSON.parse(row.value)).toEqual(first);

    const read = expectCurrent(await load(db));
    expect(read.certificate).toEqual(first);
    expect(read.coveredFromSec).toBe(NOW - 4_000);
    expect(read.coveredThroughSec).toBe(NOW - 3_000);
    expect(read.windowCount).toBe(1);
    expect(read.expiresAtSec).toBe(NOW - 3_000 + 2_592_000);
    expect((await loadLaneIncidentCertificate(db, certificateTarget(), { nowSec: NOW - 4_000 })).state).toBe("future-window");
  });

  it("reports contiguous coverage", async () => {
    const { db } = fixtures.open();
    const [first, second] = chain();
    await persistLaneIncidentCertificates(db, rows(first, second), NOW);

    const read = expectCurrent(await load(db));
    expect(read.certificate).toEqual(second);
    expect(read.coveredFromSec).toBe(NOW - 4_000);
    expect(read.coveredThroughSec).toBe(NOW - 2_000);
    expect(read.windowCount).toBe(2);
  });

  it("rejects unscreened gaps", async () => {
    const { db } = fixtures.open();
    const [first] = chain();
    const afterGap = certificate({
      fromBlock: 202,
      toBlock: 400,
      windowStartSec: NOW - 1_999,
      windowEndSec: NOW - 1_000,
    });
    await persistLaneIncidentCertificates(db, rows(first, afterGap), NOW);

    const read = await load(db);
    expect(read).toEqual(expect.objectContaining({ state: "coverage-gap", gapFromBlock: 200, gapToBlock: 202, certificate: afterGap }));
  });

  it.each([3_600, 2_592_000])("expires after budget %i without re-dating", async (maxAgeSec) => {
    const { db, sqlite } = fixtures.open();
    const raw = structuredClone(V9_CANDIDATE_POLICY_V1.policy);
    raw.semantic.evidence.laneIncidentCertificateMaxAgeSec = maxAgeSec;
    const policy = maxAgeSec === 3_600 ? loadV9MethodologyPolicy(raw, NOW) : undefined;
    expect(resolveLaneIncidentCertificateMaxAgeSec(policy, NOW)).toBe(maxAgeSec);
    const only = certificate({
      fromBlock: 100,
      toBlock: 200,
      windowStartSec: NOW - maxAgeSec - 1_000,
      windowEndSec: NOW - maxAgeSec,
    });
    await persistLaneIncidentCertificates(db, rows(only), NOW);
    const before = sqlite.prepare("SELECT value, updated_at FROM cache").get();

    const atBoundary = expectCurrent(await loadLaneIncidentCertificate(db, certificateTarget(), { nowSec: NOW, policy }));
    expect(atBoundary.expiresAtSec).toBe(NOW);

    const expired = await loadLaneIncidentCertificate(db, certificateTarget(), { nowSec: NOW + 1, policy });
    expect(expired).toMatchObject({ state: "expired", expiredBySec: 1, expiresAtSec: NOW });
    expect(sqlite.prepare("SELECT value, updated_at FROM cache").get()).toEqual(before);
  });

  it("rejects malformed stored values", async () => {
    const { db, sqlite } = fixtures.open();
    const [only] = chain();
    const key = laneIncidentCertificateCacheKey({ ...only, contributorControlIds: ["fixture-owner"] });
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");

    insert.run(key, JSON.stringify({ schemaVersion: 1 }), NOW);
    const invalidSchema = await load(db);
    expect(invalidSchema).toMatchObject({ state: "malformed-row", cacheKey: key });
    for (const [value, detail] of [
      ["{not json", "not valid JSON"],
      [JSON.stringify(only), "not canonical"],
      [stableJsonStringifyV1({ ...only, toBlock: 201 }), "does not match"],
    ]) {
      sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(value, key);
      expect(await load(db))
        .toMatchObject({ state: "malformed-row", cacheKey: key, detail: expect.stringContaining(detail) });
    }
  });

  it("throws on failed D1 reads", async () => {
    const db = mockD1([{
      match: "SELECT key FROM cache WHERE key >=",
      rows: [],
      throwError: new Error("d1 unavailable"),
    }]);
    await expect(load(db))
      .rejects.toThrow("d1 unavailable");
  });

  it("rejects invalid and conflicting writes", async () => {
    const { db, sqlite } = fixtures.open();
    const [only] = chain();
    const broken = { ...only, toBlockHash: "0x1234" } as unknown as V9LaneIncidentCertificate;
    await expect(persistLaneIncidentCertificates(db, rows(broken), NOW)).rejects.toThrow();
    await expect(persistLaneIncidentCertificates(db, rows(only, { ...only, logDigest: "c".repeat(64) }), NOW))
      .rejects.toThrow("Conflicting");
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cache").get()).toEqual({ count: 0 });
  });

  it("reports missing lanes in batch reads", async () => {
    const { db } = fixtures.open();
    const [first] = chain();
    await persistLaneIncidentCertificates(db, rows(first), NOW);

    const reads = await loadLaneIncidentCertificates(db, [certificateTarget(), { ...certificateTarget(), deploymentKey: OTHER_LANE }], { nowSec: NOW });
    expect(reads.get(LANE)?.state).toBe("current");
    expect(reads.get(OTHER_LANE)).toEqual({ state: "missing", deploymentKey: OTHER_LANE });
  });

  it("prunes oldest contiguous windows", async () => {
    const { db } = fixtures.open();
    const windows = Array.from({ length: LANE_INCIDENT_CERTIFICATE_MAX_WINDOWS_PER_GROUP + 2 }, (_, index) =>
      certificate({
        fromBlock: 100 + index * 100,
        toBlock: 200 + index * 100,
        windowStartSec: NOW - 10_000 + index * 1_000,
        windowEndSec: NOW - 9_000 + index * 1_000,
      }),
    );
    for (const [index, window] of windows.entries()) {
      const result = await persistLaneIncidentCertificates(db, rows(window), NOW);
      if (index >= LANE_INCIDENT_CERTIFICATE_MAX_WINDOWS_PER_GROUP) expect(result.pruned).toBe(1);
    }

    const read = expectCurrent(await load(db));
    expect(read.windowCount).toBe(LANE_INCIDENT_CERTIFICATE_MAX_WINDOWS_PER_GROUP);
    expect(read.coveredFromSec).toBe(windows[2]?.windowStartSec);
    expect(read.certificate).toEqual(windows[windows.length - 1]);
  });

  it("prunes oldest adjacent-block windows with distinct timestamps and keeps rows across a block gap", async () => {
    const { db, sqlite } = fixtures.open();
    // Producer chains fromBlock = prior.toBlock + 1 with strictly advancing
    // per-block timestamps (windowStartSec = prior.windowEndSec + 12).
    const adjacent = Array.from({ length: LANE_INCIDENT_CERTIFICATE_MAX_WINDOWS_PER_GROUP + 2 }, (_, index) =>
      certificate({
        fromBlock: 100 + index * 101,
        toBlock: 200 + index * 101,
        windowStartSec: NOW - 10_000 + index * 1_012,
        windowEndSec: NOW - 9_000 + index * 1_012,
      }),
    );
    for (const [index, window] of adjacent.entries()) {
      const result = await persistLaneIncidentCertificates(db, rows(window), NOW);
      expect(result.pruned).toBe(index >= LANE_INCIDENT_CERTIFICATE_MAX_WINDOWS_PER_GROUP ? 1 : 0);
    }

    const read = expectCurrent(await load(db));
    expect(read.windowCount).toBe(LANE_INCIDENT_CERTIFICATE_MAX_WINDOWS_PER_GROUP);
    expect(read.coveredFromSec).toBe(adjacent[2]?.windowStartSec);
    expect(read.certificate).toEqual(adjacent[adjacent.length - 1]);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cache").get()).toEqual({
      count: LANE_INCIDENT_CERTIFICATE_MAX_WINDOWS_PER_GROUP,
    });

    // A skipped block keeps every row so the coverage gap stays visible.
    const last = adjacent[adjacent.length - 1]!;
    const afterGap = certificate({
      fromBlock: last.toBlock + 2,
      toBlock: last.toBlock + 102,
      windowStartSec: last.windowEndSec + 12,
      windowEndSec: last.windowEndSec + 1_012,
    });
    expect(await persistLaneIncidentCertificates(db, rows(afterGap), NOW)).toEqual({ written: 1, pruned: 0 });
    expect(await load(db)).toMatchObject({ state: "coverage-gap", gapFromBlock: last.toBlock, gapToBlock: afterGap.fromBlock });
  });

});

const DIGEST = "a".repeat(64);
const MIGRATION = readGzipTextFixture(
  join(process.cwd(), "worker/src/test-helpers/migration-fixtures/0223_safety_score_v9_supply_attribution_journal.sql.gz"),
);

function openDb(): { sqlite: DatabaseSync; db: D1Database } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION);
  return { sqlite, db: createSqliteD1(sqlite) };
}

function record(
  attemptId: string,
  completedAtSec: number,
  overrides: Partial<SupplyAttributionJournalV1Payload> = {},
) {
  return createSupplyAttributionJournalV1({
    schemaVersion: 1,
    lane: "supply-attribution",
    assetId: "wm-m0",
    attemptId,
    sourceId: "wm.reviewed-deployment-unit-partition.v1",
    sourceOriginClass: "onchain-observation",
    baseInputGenerationId: `report-cards-input:v1:${DIGEST}`,
    sourceGeneration: "report-cards:v8:fixture",
    registryFingerprint: DIGEST,
    routeInventoryDigest: DIGEST,
    attemptCode: "supply-attribution.collector.attempted",
    admissionCode: "supply-attribution.admission.accepted",
    fallbackCode: "supply-attribution.fallback.not-used",
    attemptedAtSec: completedAtSec - 1,
    completedAtSec,
    scoringClockSec: completedAtSec,
    sourceObservedAtSec: completedAtSec - 1,
    failedRouteId: null,
    contentSha256: DIGEST,
    ...overrides,
  });
}

describe("Safety Score V9 supply attribution journal store", () => {
  it("persists immutable attempts and loads only the latest bounded prior rows", async () => {
    const { sqlite, db } = openDb();
    try {
      const first = record("supply-attribution:1", 100);
      const second = record("supply-attribution:2", 200, {
        admissionCode: "supply-attribution.admission.rejected-stale",
        fallbackCode: "supply-attribution.fallback.aggregate-only",
        rejectionCode: "safe-block-unavailable",
        sourceObservedAtSec: null,
        failedRouteId: null,
        contentSha256: null,
      });
      const third = record("supply-attribution:3", 300);
      await expect(
        appendSupplyAttributionJournalV1(db, [third, first, second], 400),
      ).resolves.toEqual({ accepted: 3, assets: 1 });
      await expect(
        loadSupplyAttributionJournalByIdV1(db, ["wm-m0"], 250),
      ).resolves.toEqual({ "wm-m0": [first, second] });
      await expect(
        appendSupplyAttributionJournalV1(db, [third], 401),
      ).resolves.toEqual({ accepted: 1, assets: 1 });
      expect(
        sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM safety_score_v9_supply_attribution_journal",
          )
          .get(),
      ).toEqual({ count: 3 });

      const { journalId: _journalId, ...secondPayload } = second;
      const conflicting = createSupplyAttributionJournalV1({
        ...secondPayload,
        admissionCode:
          "supply-attribution.admission.rejected-reconciliation",
        rejectionCode: "packet-reconciliation-failed",
      });
      await expect(
        appendSupplyAttributionJournalV1(db, [conflicting], 402),
      ).rejects.toThrow(/UNIQUE constraint failed/);
    } finally {
      sqlite.close();
    }
  });

  it("loads immutable V1 rows written before leaf diagnostics", async () => {
    const { sqlite, db } = openDb();
    try {
      const current = record("supply-attribution:legacy", 100, {
        admissionCode: "supply-attribution.admission.rejected-stale",
        fallbackCode: "supply-attribution.fallback.aggregate-only",
        rejectionCode: "safe-block-unavailable",
        sourceObservedAtSec: null,
        contentSha256: null,
      });
      const {
        journalId: _journalId,
        rejectionCode: _rejectionCode,
        ...legacyPayload
      } = current;
      const legacy = SupplyAttributionJournalV1Schema.parse({
        ...legacyPayload,
        journalId: computeSupplyAttributionJournalIdV1(legacyPayload),
      });
      const payloadJson = JSON.stringify(legacy);
      sqlite
        .prepare(
          `INSERT INTO safety_score_v9_supply_attribution_journal (
             journal_id, schema_version, lane, asset_id, attempt_id,
             attempted_at, completed_at, source_id, admission_code,
             fallback_code, payload_json, payload_bytes, recorded_at
           ) VALUES (?, 1, 'supply-attribution', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          legacy.journalId,
          legacy.assetId,
          legacy.attemptId,
          legacy.attemptedAtSec,
          legacy.completedAtSec,
          legacy.sourceId,
          legacy.admissionCode,
          legacy.fallbackCode,
          payloadJson,
          new TextEncoder().encode(payloadJson).byteLength,
          101,
        );

      await expect(
        loadSupplyAttributionJournalByIdV1(db, ["wm-m0"], 200),
      ).resolves.toEqual({ "wm-m0": [legacy] });
    } finally {
      sqlite.close();
    }
  });

  it("rejects new writes that bypass the exact rejection leaf factory guard", async () => {
    const { sqlite, db } = openDb();
    try {
      const current = record("supply-attribution:missing-leaf", 100, {
        admissionCode: "supply-attribution.admission.rejected-stale",
        fallbackCode: "supply-attribution.fallback.aggregate-only",
        rejectionCode: "safe-block-unavailable",
        sourceObservedAtSec: null,
        contentSha256: null,
      });
      const {
        journalId: _journalId,
        rejectionCode: _rejectionCode,
        ...legacyPayload
      } = current;
      const synthesizedWithoutLeaf = SupplyAttributionJournalV1Schema.parse({
        ...legacyPayload,
        journalId: computeSupplyAttributionJournalIdV1(legacyPayload),
      });

      await expect(
        appendSupplyAttributionJournalV1(
          db,
          [synthesizedWithoutLeaf],
          200,
        ),
      ).rejects.toThrow(/exact leaf code/);
      expect(
        sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM safety_score_v9_supply_attribution_journal",
          )
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      sqlite.close();
    }
  });

  it("prunes by per-asset count and retention", async () => {
    const { sqlite, db } = openDb();
    try {
      const capped = Array.from(
        { length: SUPPLY_ATTRIBUTION_JOURNAL_STORE_MAX_ROWS_PER_ASSET + 1 },
        (_, index) =>
          record(
            `supply-attribution:cap:${String(index).padStart(2, "0")}`,
            100 + index,
          ),
      );
      await appendSupplyAttributionJournalV1(db, capped, 1_000);
      expect(
        sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM safety_score_v9_supply_attribution_journal",
          )
          .get(),
      ).toEqual({
        count: SUPPLY_ATTRIBUTION_JOURNAL_STORE_MAX_ROWS_PER_ASSET,
      });

      const currentNow =
        1_000 + SUPPLY_ATTRIBUTION_JOURNAL_STORE_RETENTION_SEC + 1;
      await appendSupplyAttributionJournalV1(
        db,
        [record("supply-attribution:current", currentNow)],
        currentNow,
      );
      expect(
        sqlite
          .prepare(
            "SELECT attempt_id FROM safety_score_v9_supply_attribution_journal",
          )
          .all(),
      ).toEqual([{ attempt_id: "supply-attribution:current" }]);
    } finally {
      sqlite.close();
    }
  });

  it("rejects inactive assets and future records before writing", async () => {
    const { sqlite, db } = openDb();
    try {
      const { journalId: _journalId, ...payload } = record(
        "supply-attribution:inactive",
        100,
      );
      const inactive = createSupplyAttributionJournalV1({
        ...payload,
        assetId: "not-a-tracked-asset",
      });
      await expect(
        appendSupplyAttributionJournalV1(db, [inactive], 200),
      ).rejects.toThrow(/inactive asset/);
      await expect(
        appendSupplyAttributionJournalV1(
          db,
          [record("supply-attribution:future", 201)],
          200,
        ),
      ).rejects.toThrow(/future record/);
      expect(
        sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM safety_score_v9_supply_attribution_journal",
          )
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      sqlite.close();
    }
  });
});
